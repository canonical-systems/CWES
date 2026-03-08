import Anthropic from '@anthropic-ai/sdk';
import { execSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export interface StoryExecutorConfig {
  apiKey?: string;
  model?: string;
  maxTurns?: number;
  agentTimeoutMs?: number;
  repoPath: string;
  repoRemoteUrl?: string;
  targetBranch: string;
  adoPat?: string;
}

export interface StoryExecutionOutcome {
  success: boolean;
  commitSha?: string;
  branch?: string;
  inputTokens: number;
  outputTokens: number;
  aiCostUsd: number;
  failureReason?: string;
  turnCount: number;
}

const AGENT_TIMEOUT_MS = 600_000;
const DEFAULT_MODEL = 'claude-sonnet-4-6';
const START_DELAY_MS = 10_000;
const COST_PER_M_INPUT = 3.0;
const COST_PER_M_OUTPUT = 15.0;

/**
 * Simple logger implementation for CWES package.
 * Avoids dependency on App/backend logger.
 */
const logger = {
  info: (message: string) => console.log(`[INFO] ${message}`),
  warn: (message: string) => console.warn(`[WARN] ${message}`),
  error: (message: string, error?: unknown) => {
    console.error(`[ERROR] ${message}`);
    if (error) console.error(error);
  },
  debug: (message: string) => console.log(`[DEBUG] ${message}`),
};

/**
 * Repo type detection result.
 */
type RepoType = 'rust-workspace' | 'rust' | 'typescript' | 'unknown';

/**
 * Result of running cargo check.
 */
interface CargoCheckResult {
  /** Whether cargo was available and the check actually ran. */
  ran: boolean;
  /** Whether the check passed (exit code 0). Only meaningful if ran=true. */
  success: boolean;
  /** Raw combined stdout+stderr output from cargo check. */
  output: string;
}

export class StoryExecutor {
  private readonly client: Anthropic;
  private readonly config: {
    model: string;
    agentTimeoutMs: number;
    repoPath: string;
    repoRemoteUrl?: string;
    targetBranch: string;
    adoPat: string;
    apiKey: string;
  };

  constructor(config: StoryExecutorConfig) {
    this.client = new Anthropic({
      apiKey: config.apiKey ?? process.env.ANTHROPIC_API_KEY,
    });
    this.config = {
      model: config.model ?? process.env.LLM_MODEL ?? DEFAULT_MODEL,
      agentTimeoutMs: config.agentTimeoutMs ?? AGENT_TIMEOUT_MS,
      repoPath: config.repoPath,
      repoRemoteUrl: config.repoRemoteUrl,
      targetBranch: config.targetBranch,
      adoPat: config.adoPat ?? process.env.ADO_PAT ?? '',
      apiKey: config.apiKey ?? process.env.ANTHROPIC_API_KEY ?? '',
    };
  }

  async execute(
    storyId: string,
    runId: string,
    storyTitle: string,
    storyDescription: string,
    acceptanceCriteria: string,
  ): Promise<StoryExecutionOutcome> {
    const branchName = `synaptic/story-${storyId}`;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let turnCount = 0;

    try {
      this.ensureRepo();
      this.setupBranch(branchName);
      await new Promise<void>(resolve => setTimeout(resolve, START_DELAY_MS));

      // Detect repo type for Rust-specific handling
      const repoType = this.detectRepoType();
      const isRustWorkspace = repoType === 'rust-workspace';
      logger.info(`Story ${storyId} — repo type detected: ${repoType}`);

      logger.info(`Story ${storyId} — Pass 1a Lead Dev: selecting context`);
      const repoTree = this.buildRepoTree();
      const contextResult = await this.runLeadDevAgent(
        storyTitle,
        storyDescription,
        acceptanceCriteria,
        repoTree,
      );
      totalInputTokens += contextResult.inputTokens;
      totalOutputTokens += contextResult.outputTokens;
      turnCount++;

      // For Rust workspace repos, always inject mandatory context files
      // regardless of what the Lead Dev selected
      let selectedFilePaths = contextResult.filePaths;
      if (isRustWorkspace) {
        selectedFilePaths = this.getMandatoryContextFiles(selectedFilePaths);
        logger.info(
          `Story ${storyId} — Rust workspace: mandatory context files injected (total: ${selectedFilePaths.length})`,
        );
      }

      const contextBlock = this.loadContextFiles(selectedFilePaths);
      logger.info(
        `Story ${storyId} — Lead Dev selected ${selectedFilePaths.length} files, approach: ${contextResult.approach}`,
      );

      // Build Rust workspace rules for injection into the Dev Agent system prompt
      const rustRules = isRustWorkspace ? this.getRustWorkspaceRules() : [];

      logger.info(`Story ${storyId} — Pass 1b Dev Agent: initial implementation`);
      const pass1 = await this.runDevAgentPass(
        storyId,
        storyTitle,
        storyDescription,
        acceptanceCriteria,
        contextBlock,
        contextResult.approach,
        null,
        rustRules,
        null,
      );
      totalInputTokens += pass1.inputTokens;
      totalOutputTokens += pass1.outputTokens;
      turnCount++;
      logger.info(
        `Story ${storyId} — Dev Agent Pass 1: ${pass1.files.length} files, "${pass1.summary}"`,
      );

      logger.info(`Story ${storyId} — Pass 2 Dev Agent: refinement`);
      const pass1OutputJson = JSON.stringify(
        { files: pass1.files, summary: pass1.summary },
        null,
        2,
      );
      const pass2 = await this.runDevAgentPass(
        storyId,
        storyTitle,
        storyDescription,
        acceptanceCriteria,
        contextBlock,
        contextResult.approach,
        pass1OutputJson,
        rustRules,
        null,
      );
      totalInputTokens += pass2.inputTokens;
      totalOutputTokens += pass2.outputTokens;
      turnCount++;
      logger.info(
        `Story ${storyId} — Dev Agent Pass 2: ${pass2.files.length} files refined`,
      );

      // Use Pass 2 output if it produced files; otherwise fall back to Pass 1
      const finalFiles = pass2.files.length > 0 ? [...pass2.files] : [...pass1.files];
      let finalSummary = pass2.files.length > 0 ? pass2.summary : pass1.summary;

      // Write the Pass 2 files to disk
      for (const file of finalFiles) {
        this.writeFile(storyId, file.path, file.content);
      }

      // ── Pass 2b: cargo check feedback loop ───────────────────────────────────
      // Runs only for Rust workspace repos when CARGO_CHECK_ENABLED=true.
      // Gracefully skips if cargo is not installed or the gate is off.
      if (isRustWorkspace && finalFiles.length > 0) {
        const cargoCheckEnabled = process.env.CARGO_CHECK_ENABLED === 'true';
        if (cargoCheckEnabled) {
          logger.info(`Story ${storyId} — Pass 2b: running cargo check`);
          const cargoCheckResult = this.runCargoCheck(storyId);

          if (!cargoCheckResult.ran) {
            // cargo not found — skip gracefully
            logger.warn(
              `Story ${storyId} — Pass 2b: cargo not available, skipping cargo check feedback loop`,
            );
          } else if (!cargoCheckResult.success) {
            // cargo check failed — feed errors back to Dev Agent
            logger.info(
              `Story ${storyId} — Pass 2b: cargo check failed, feeding compiler errors back to Dev Agent`,
            );
            const pass2bInputJson = JSON.stringify(
              { files: finalFiles, summary: finalSummary },
              null,
              2,
            );
            const pass2b = await this.runDevAgentPass(
              storyId,
              storyTitle,
              storyDescription,
              acceptanceCriteria,
              contextBlock,
              contextResult.approach,
              pass2bInputJson,
              rustRules,
              cargoCheckResult.output,
            );
            totalInputTokens += pass2b.inputTokens;
            totalOutputTokens += pass2b.outputTokens;
            turnCount++;
            logger.info(
              `Story ${storyId} — Dev Agent Pass 2b: ${pass2b.files.length} files after cargo-check fix`,
            );

            if (pass2b.files.length > 0) {
              // Overwrite with the corrected files
              for (const file of pass2b.files) {
                this.writeFile(storyId, file.path, file.content);
              }
              // Replace finalFiles contents in-place so the code-review sees the corrected version
              finalFiles.splice(0, finalFiles.length, ...pass2b.files);
              finalSummary = pass2b.summary || finalSummary;
            }
          } else {
            logger.info(`Story ${storyId} — Pass 2b: cargo check passed ✓`);
          }
        } else {
          logger.debug(
            `Story ${storyId} — CARGO_CHECK_ENABLED is not 'true', skipping cargo check feedback loop`,
          );
        }
      }

      logger.info(`Story ${storyId} — Pass 3: Code Review`);
      const review = await this.runCodeReviewer(
        storyId,
        storyTitle,
        storyDescription,
        acceptanceCriteria,
        finalFiles,
        finalSummary,
      );
      totalInputTokens += review.inputTokens;
      totalOutputTokens += review.outputTokens;
      turnCount++;
      logger.info(
        `Story ${storyId} — Code Review: ${review.verdict} — ${review.notes}`,
      );

      const wroteCode = finalFiles.length > 0;

      if (wroteCode) {
        const commitPrefix =
          review.verdict === 'REVISION_NEEDED'
            ? review.severity === 'high' ? '[ANDON] feat' : '[FLAG] feat'
            : 'feat';
        const commitMessage = `${commitPrefix}(story-${storyId}): ${finalSummary}`;
        this.commitAndPush(storyId, branchName, commitMessage);
      } else {
        logger.warn(`Story ${storyId} — Dev Agent produced no files (wroteCode=false)`);
      }

      if (review.verdict === 'REVISION_NEEDED') {
        this.logEscalation(
          storyId,
          storyTitle,
          review.notes,
          review.severity,
          pass1,
          pass2,
          finalFiles,
          finalSummary,
        );
      }

      const commitSha = this.getLatestCommitSha();
      const aiCostUsd = this.estimateCost(totalInputTokens, totalOutputTokens);
      logger.info(
        `Story ${storyId} complete: ${turnCount} passes, ` +
        `${totalInputTokens}+${totalOutputTokens} tokens, ` +
        `$${aiCostUsd.toFixed(4)}, commit=${commitSha}, ` +
        `wroteCode=${wroteCode}, verdict=${review.verdict}`,
      );

      return {
        success: wroteCode && review.verdict === 'APPROVED',
        commitSha,
        branch: branchName,
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        aiCostUsd,
        failureReason:
          review.verdict === 'REVISION_NEEDED'
            ? `${review.severity === 'high' ? 'ANDON' : 'FLAG'}: ${review.notes}`
            : undefined,
        turnCount,
      };
    } catch (error) {
      const failureReason = error instanceof Error ? error.message : String(error);
      logger.error(`Story ${storyId} failed: ${failureReason}`);
      return {
        success: false,
        failureReason,
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        aiCostUsd: this.estimateCost(totalInputTokens, totalOutputTokens),
        turnCount,
      };
    }
  }

  /**
   * Detect the type of repository.
   *
   * Checks for `[workspace]` in the root Cargo.toml to identify a Rust
   * workspace.  Falls back to plain `rust`, `typescript`, or `unknown`.
   */
  detectRepoType(): RepoType {
    const repoPath = this.config.repoPath;
    const cargoTomlPath = path.join(repoPath, 'Cargo.toml');

    if (fs.existsSync(cargoTomlPath)) {
      try {
        const content = fs.readFileSync(cargoTomlPath, 'utf8');
        // A Rust workspace Cargo.toml contains a [workspace] section
        if (content.includes('[workspace]')) {
          return 'rust-workspace';
        }
        return 'rust';
      } catch {
        return 'rust';
      }
    }

    const packageJsonPath = path.join(repoPath, 'package.json');
    if (fs.existsSync(packageJsonPath)) {
      return 'typescript';
    }

    return 'unknown';
  }

  /**
   * For Rust workspace repos, always inject these mandatory context files
   * into the set the Lead Dev selected — regardless of whether the Lead Dev
   * chose them or not.
   *
   * Files are always included in the list even if they don't exist on disk,
   * so the Dev Agent is aware of the expected workspace structure.
   */
  getMandatoryContextFiles(leadDevSelectedPaths: string[]): string[] {
    const mandatory = [
      'Cargo.toml',
      'core/src/lib.rs',
      'langs/java/Cargo.toml',
      'langs/java/src/plugin.rs',
    ];

    const merged = [...leadDevSelectedPaths];

    for (const mandatoryPath of mandatory) {
      if (!merged.includes(mandatoryPath)) {
        merged.push(mandatoryPath);
      }
    }

    return merged;
  }

  /**
   * Returns 7 non-negotiable rules for Rust workspace development.
   *
   * These are injected verbatim into the Dev Agent system prompt so the
   * model cannot ignore them.
   */
  getRustWorkspaceRules(): string[] {
    return [
      '1. Use correct package names as defined in each crate\'s Cargo.toml — never invent package names.',
      '2. Inherit workspace-level dependencies via `workspace = true` in member crate Cargo.toml files — do not duplicate version specifications.',
      '3. Import real crate names from the workspace — never use placeholder or fictional crate names.',
      '4. All new crates must be added to the `[workspace]` members list in the root Cargo.toml.',
      '5. Use workspace-relative paths for inter-crate dependencies (e.g. `path = "../other-crate"`).',
      '6. Respect the existing module structure — do not rename or restructure existing modules without explicit instruction.',
      '7. Ensure feature flags and conditional compilation attributes are consistent with the workspace-level Cargo.toml.',
    ];
  }

  /**
   * Run `cargo check --workspace --message-format short` inside the repo.
   *
   * - Returns `ran=false` if cargo is not installed (graceful skip).
   * - Returns `ran=true, success=false, output=<errors>` when the check fails.
   * - Returns `ran=true, success=true` when the check passes.
   *
   * CARGO_HOME defaults to `/tmp/cargo-home` (matches Dockerfile ENV).
   */
  private runCargoCheck(storyId: string): CargoCheckResult {
    // Probe whether cargo is available at all
    try {
      execSync('cargo --version', { stdio: 'pipe' });
    } catch {
      logger.warn(`Story ${storyId} — cargo not found in PATH, skipping cargo check`);
      return { ran: false, success: false, output: '' };
    }

    try {
      logger.info(`Story ${storyId} — running: cargo check --workspace --message-format short`);
      const result = spawnSync(
        'cargo',
        ['check', '--workspace', '--message-format', 'short'],
        {
          cwd: this.config.repoPath,
          encoding: 'utf8',
          timeout: 120_000,
          env: {
            ...process.env,
            // Use the value from the environment (set by the Dockerfile) or fall back
            CARGO_HOME: process.env.CARGO_HOME ?? '/tmp/cargo-home',
          },
        },
      );

      // Combine stdout and stderr — cargo check writes diagnostics to stderr
      const output = ((result.stdout as string) ?? '') + ((result.stderr as string) ?? '');

      if (result.status === 0) {
        return { ran: true, success: true, output: '' };
      }

      logger.warn(`Story ${storyId} — cargo check failed (exit ${result.status}):\n${output}`);
      return { ran: true, success: false, output: output.trim() };
    } catch (err) {
      logger.warn(`Story ${storyId} — cargo check threw an unexpected error: ${err}`);
      return { ran: false, success: false, output: '' };
    }
  }

  // ────────────────────────────────────────────────────────────────────────────
  // Private LLM helpers
  // ────────────────────────────────────────────────────────────────────────────

  private async runLeadDevAgent(
    title: string,
    description: string,
    acceptanceCriteria: string,
    repoTree: string,
  ): Promise<{ filePaths: string[]; approach: string; inputTokens: number; outputTokens: number }> {
    const systemPrompt = [
      'You are the Lead Developer agent. Given a user story and the repository directory tree,',
      'identify the minimal set of files needed to implement the story correctly.',
      '',
      'Select files that show: existing patterns to follow, files that will be modified,',
      'related types/interfaces, and test examples if tests are required.',
      '',
      'Respond with ONLY valid JSON — no markdown, no explanation:',
      '{"filePaths": ["path/from/repo/root", ...], "approach": "fast|balanced|economical", "rationale": "one sentence"}',
      '',
      'Max 15 files. Paths relative to repository root.',
    ].join('\n');

    const userPrompt = [
      `Repository structure:`,
      repoTree,
      ``,
      `Story: ${title}`,
      ``,
      `Description:`,
      description,
      ``,
      `Acceptance Criteria:`,
      acceptanceCriteria,
    ].join('\n');

    const response = await this.client.messages.create({
      model: this.config.model,
      max_tokens: 4096,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
    });

    const text = response.content.find(b => b.type === 'text')?.text ?? '{}';
    try {
      const cleaned = text.replace(/^```[a-z]*\n?/m, '').replace(/```\s*$/m, '').trim();
      const parsed = JSON.parse(cleaned);
      return {
        filePaths: Array.isArray(parsed.filePaths) ? parsed.filePaths : [],
        approach: typeof parsed.approach === 'string' ? parsed.approach : 'balanced',
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      };
    } catch {
      logger.warn('Lead Dev Agent returned non-JSON — proceeding with empty context');
      return {
        filePaths: [],
        approach: 'balanced',
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      };
    }
  }

  private async runDevAgentPass(
    storyId: string,
    title: string,
    description: string,
    acceptanceCriteria: string,
    contextBlock: string,
    approach: string,
    priorOutputJson: string | null,
    rustWorkspaceRules: string[],
    cargoCheckErrors: string | null,
  ): Promise<{
    files: Array<{ path: string; content: string }>;
    summary: string;
    inputTokens: number;
    outputTokens: number;
  }> {
    const isRefinement = priorOutputJson !== null && cargoCheckErrors === null;
    const isCargoCheckPass = cargoCheckErrors !== null;
    const passLabel = isCargoCheckPass
      ? 'Pass 2b (cargo check fix)'
      : isRefinement
        ? 'Pass 2 (Refinement)'
        : 'Pass 1';

    // Build the system prompt
    const systemLines = [
      `You are the Dev Agent implementing a user story.`,
      ``,
      `Approach: ${approach}`,
      ``,
      `Your job: implement the story and return ALL files as structured output.`,
      ``,
      `Return ONLY valid JSON — no markdown fences, no explanation outside the JSON:`,
      `{"files":[{"path":"relative/path/from/repo/root","content":"full file content here"},...], "summary":"brief description of what was implemented"}`,
      ``,
      `Rules:`,
      `- Paths must be relative to repository root`,
      `- Include complete file content — not diffs, not partial files`,
      `- If modifying an existing file, include the full modified content`,
      `- Only implement what the story explicitly requires — no scope creep`,
      `- Do not include files that are not being changed`,
    ];

    if (isRefinement) {
      systemLines.push('- This is a refinement pass — improve the initial implementation, fix any issues');
    }
    if (isCargoCheckPass) {
      systemLines.push('- This is a cargo compiler error fix pass — fix ALL compiler errors shown below');
    }

    if (rustWorkspaceRules.length > 0) {
      systemLines.push(
        '',
        '── Rust Workspace Non-Negotiable Rules ──────────────────────────────────',
        ...rustWorkspaceRules,
        '────────────────────────────────────────────────────────────────────────',
      );
    }

    const systemPrompt = systemLines.join('\n');

    // Build the user message
    const userLines = [
      `Implement the following user story:`,
      ``,
      `Story ID: ${storyId}`,
      `Title: ${title}`,
      ``,
      `Description:`,
      description || '(no description provided)',
    ];

    if (acceptanceCriteria) {
      userLines.push('', 'Acceptance Criteria:', acceptanceCriteria);
    }

    if (isCargoCheckPass && priorOutputJson) {
      // Pass 2b: show prior implementation + cargo errors
      userLines.push(
        '',
        '── Your Implementation (Pass 2) — Fix cargo compiler errors ────────────',
        priorOutputJson,
        '────────────────────────────────────────────────────────────────────────',
        '',
        '── cargo check --workspace --message-format short errors ───────────────',
        cargoCheckErrors!,
        '────────────────────────────────────────────────────────────────────────',
        '',
        'Fix ALL compiler errors above. Return the complete corrected implementation as JSON.',
      );
    } else if (isRefinement && priorOutputJson) {
      // Pass 2: show prior implementation for refinement
      userLines.push(
        '',
        '── Your Initial Implementation (Pass 1) — Review and refine this ───────',
        priorOutputJson,
        '────────────────────────────────────────────────────────────────────────',
        '',
        'Refine the implementation above. Fix bugs, improve quality, ensure all acceptance criteria are met. Return the complete refined implementation as JSON.',
      );
    } else {
      // Pass 1: show context files
      if (contextBlock) {
        userLines.push(
          '',
          '── Context Files (selected by Lead Developer) ──────────────────────────',
          contextBlock,
          '────────────────────────────────────────────────────────────────────────',
        );
      }
      userLines.push(
        '',
        'Context is pre-loaded above. Return ONLY the JSON object with all files to be written.',
      );
    }

    // Use streaming for large token budgets (SDK v0.39+ requires streaming for max_tokens > 16384)
    const stream = this.client.messages.stream({
      model: this.config.model,
      max_tokens: 32768,
      system: systemPrompt,
      messages: [{ role: 'user', content: userLines.join('\n') }],
    });
    const response = await stream.finalMessage();

    const text = response.content.find(b => b.type === 'text')?.text ?? '{}';
    try {
      const cleaned = text.replace(/^```[a-z]*\n?/m, '').replace(/```\s*$/m, '').trim();
      const parsed = JSON.parse(cleaned);
      return {
        files: Array.isArray(parsed.files)
          ? parsed.files.filter(
              (f: unknown): f is { path: string; content: string } =>
                f !== null &&
                typeof f === 'object' &&
                typeof (f as Record<string, unknown>).path === 'string' &&
                typeof (f as Record<string, unknown>).content === 'string',
            )
          : [],
        summary: typeof parsed.summary === 'string' ? parsed.summary : '',
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      };
    } catch {
      logger.warn(`Story ${storyId} — Dev Agent ${passLabel} returned non-JSON`);
      return {
        files: [],
        summary: '',
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      };
    }
  }

  private async runCodeReviewer(
    storyId: string,
    title: string,
    description: string,
    acceptanceCriteria: string,
    files: Array<{ path: string; content: string }>,
    summary: string,
  ): Promise<{
    verdict: 'APPROVED' | 'REVISION_NEEDED';
    notes: string;
    severity: 'low' | 'high';
    inputTokens: number;
    outputTokens: number;
  }> {
    const systemPrompt = [
      'You are the Code Reviewer. Review the implementation against the story requirements.',
      '',
      'Return ONLY valid JSON — no markdown, no explanation outside the JSON:',
      '{"verdict":"APPROVED","notes":"brief review notes","severity":"low"}',
      'or',
      '{"verdict":"REVISION_NEEDED","notes":"specific issues that must be addressed","severity":"low"|"high"}',
      '',
      'APPROVED if: all acceptance criteria are met, code follows sound patterns, no obvious bugs.',
      'REVISION_NEEDED if: acceptance criteria unmet, critical bugs present, or major quality issues.',
      '',
      'severity rules (only meaningful for REVISION_NEEDED):',
      '- "low": style, formatting, minor naming, non-functional preference — human should be aware but not blocked',
      '- "high": correctness errors, security issues, data integrity problems, algorithmic flaws, missing critical acceptance criteria — human must decide before story can proceed',
    ].join('\n');

    const filesBlock = files
      .map(f => {
        const content =
          f.content.length > 20_000
            ? f.content.slice(0, 20_000) + '\n[... truncated ...]'
            : f.content;
        return `=== ${f.path} ===\n${content}`;
      })
      .join('\n\n');

    const userPrompt = [
      `Story ID: ${storyId}`,
      `Title: ${title}`,
      '',
      'Description:',
      description || '(no description provided)',
      '',
      'Acceptance Criteria:',
      acceptanceCriteria || '(none specified)',
      '',
      `Implementation Summary: ${summary}`,
      '',
      '── Files Written ────────────────────────────────────────────────────────',
      filesBlock || '(no files written)',
      '────────────────────────────────────────────────────────────────────────',
      '',
      'Return your verdict as JSON.',
    ].join('\n');

    const response = await this.client.messages.create({
      model: this.config.model,
      max_tokens: 4096,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
    });

    const text = response.content.find(b => b.type === 'text')?.text ?? '{}';
    try {
      const cleaned = text.replace(/^```[a-z]*\n?/m, '').replace(/```\s*$/m, '').trim();
      const parsed = JSON.parse(cleaned);
      return {
        verdict: parsed.verdict === 'APPROVED' ? 'APPROVED' : 'REVISION_NEEDED',
        notes: typeof parsed.notes === 'string' ? parsed.notes : '',
        severity: parsed.severity === 'low' ? 'low' : 'high',
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      };
    } catch {
      logger.warn(
        `Story ${storyId} — Code Reviewer returned non-JSON, defaulting to REVISION_NEEDED/high`,
      );
      return {
        verdict: 'REVISION_NEEDED',
        notes: 'Code reviewer response parse error',
        severity: 'high',
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      };
    }
  }

  private logEscalation(
    storyId: string,
    title: string,
    reviewerNotes: string,
    severity: 'low' | 'high',
    pass1: { files: Array<{ path: string; content: string }>; summary: string },
    pass2: { files: Array<{ path: string; content: string }>; summary: string },
    finalFiles: Array<{ path: string; content: string }>,
    finalSummary: string,
  ): void {
    const escalation = {
      storyId,
      title,
      severity,
      reviewerNotes,
      timestamp: new Date().toISOString(),
      pass1: {
        summary: pass1.summary,
        fileCount: pass1.files.length,
        files: pass1.files.map(f => ({ path: f.path, chars: f.content.length })),
      },
      pass2: {
        summary: pass2.summary,
        fileCount: pass2.files.length,
        files: pass2.files.map(f => ({ path: f.path, chars: f.content.length })),
      },
      finalImplementation: {
        summary: finalSummary,
        fileCount: finalFiles.length,
        files: finalFiles.map(f => ({ path: f.path, chars: f.content.length })),
      },
    };

    if (severity === 'high') {
      logger.error(
        `Story ${storyId} — ANDON: high-severity revision needed. Human decision required before story can proceed.\n` +
        JSON.stringify(escalation, null, 2),
      );
    } else {
      logger.warn(
        `Story ${storyId} — FLAG: low-severity revision flagged. Review when convenient.\n` +
        JSON.stringify(escalation, null, 2),
      );
    }
  }

  private writeFile(storyId: string, filePath: string, content: string): void {
    const repoPath = this.config.repoPath;
    const absPath = path.resolve(repoPath, filePath);
    // Guard against path traversal
    if (!absPath.startsWith(path.resolve(repoPath))) {
      logger.warn(`Story ${storyId} — path traversal attempt blocked: ${filePath}`);
      return;
    }
    try {
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, content, 'utf8');
      logger.debug(`Story ${storyId} — wrote ${filePath} (${content.length} chars)`);
    } catch (err) {
      logger.error(`Story ${storyId} — failed to write ${filePath}: ${err}`);
    }
  }

  private commitAndPush(storyId: string, branchName: string, message: string): void {
    const repoPath = this.config.repoPath;
    // Write commit message to temp file to avoid shell metacharacter issues (Bug: $100 burn)
    const msgFile = path.join(repoPath, '.git', 'CWES_COMMIT_MSG');
    fs.writeFileSync(msgFile, message, 'utf-8');
    try {
      execSync(`git -C "${repoPath}" config user.email "cwes@canonical.systems"`, { stdio: 'pipe' });
      execSync(`git -C "${repoPath}" config user.name "CWES Executor"`, { stdio: 'pipe' });
      execSync(`git -C "${repoPath}" add -A`, { stdio: 'pipe' });
      execSync(`git -C "${repoPath}" commit -F "${msgFile}"`, { stdio: 'pipe' });

      // Story 1981 fix: pull from targetBranch (not branchName which doesn't exist remotely)
      const targetBranch = this.config.targetBranch ?? 'parallel-dev';
      try {
        execSync(`git -C "${repoPath}" pull --rebase origin ${targetBranch}`, {
          stdio: 'pipe',
          timeout: 30_000,
        });
      } catch {
        // Pull failed (network issue or branch mismatch) — proceed with push anyway
        logger.warn(`Story ${storyId} — pull --rebase origin ${targetBranch} failed, proceeding with push`);
      }

      // Bug #2067: delete stale remote branch before pushing to avoid non-fast-forward
      // rejection when a previous ANDON run left the branch on the remote with different history.
      try {
        execSync(`git -C "${repoPath}" push origin --delete ${branchName}`, {
          stdio: 'pipe',
          timeout: 30_000,
        });
        logger.info(`Story ${storyId} — deleted stale remote branch ${branchName}`);
      } catch {
        // Branch did not exist on remote — ignore
      }

      execSync(`git -C "${repoPath}" push -u origin ${branchName}`, {
        stdio: 'pipe',
        timeout: 60_000,
      });
      logger.info(`Story ${storyId} — committed and pushed ${branchName}`);
    } catch (err) {
      throw new Error(`Git commit/push failed for story ${storyId}: ${err}`);
    }
  }

  private ensureRepo(): void {
    if (fs.existsSync(path.join(this.config.repoPath, '.git'))) return;

    if (!this.config.repoRemoteUrl) {
      throw new Error(
        `Repository not found at ${this.config.repoPath} and no repoRemoteUrl configured`,
      );
    }

    logger.info(`Cloning repo to ${this.config.repoPath}...`);
    const parentDir = path.dirname(this.config.repoPath);
    fs.mkdirSync(parentDir, { recursive: true });
    const repoName = path.basename(this.config.repoPath);
    execSync(`git clone "${this.config.repoRemoteUrl}" "${repoName}"`, {
      cwd: parentDir,
      stdio: 'pipe',
      timeout: 120_000,
    });
    logger.info(`Repo cloned to ${this.config.repoPath}`);
  }

  private setupBranch(branchName: string): void {
    const repoPath = this.config.repoPath;
    const target = this.config.targetBranch;

    try {
      execSync(`git -C "${repoPath}" fetch origin`, { stdio: 'pipe', timeout: 30_000 });
      execSync(`git -C "${repoPath}" checkout ${target}`, { stdio: 'pipe' });
      execSync(`git -C "${repoPath}" reset --hard origin/${target}`, { stdio: 'pipe' });
      execSync(`git -C "${repoPath}" clean -fd`, { stdio: 'pipe' });

      try {
        execSync(`git -C "${repoPath}" checkout -b ${branchName}`, { stdio: 'pipe' });
      } catch {
        try {
          execSync(`git -C "${repoPath}" checkout ${branchName}`, { stdio: 'pipe' });
          execSync(`git -C "${repoPath}" reset --hard origin/${target}`, { stdio: 'pipe' });
        } catch {
          try {
            execSync(`git -C "${repoPath}" branch -D ${branchName}`, { stdio: 'pipe' });
          } catch {
            // Branch didn't exist — ignore
          }
          execSync(`git -C "${repoPath}" checkout -b ${branchName}`, { stdio: 'pipe' });
        }
      }
    } catch (err) {
      throw new Error(`Branch setup failed for ${branchName}: ${err}`);
    }
  }

  private getLatestCommitSha(): string {
    try {
      return execSync(`git -C "${this.config.repoPath}" rev-parse HEAD`, {
        encoding: 'utf8',
        stdio: 'pipe',
      }).trim();
    } catch {
      return 'unknown';
    }
  }

  private buildRepoTree(): string {
    const repoPath = this.config.repoPath;
    const lines: string[] = [];

    const walk = (dir: string, prefix: string, depth: number) => {
      if (depth > 4) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        const rel = path.relative(repoPath, path.join(dir, entry.name));
        lines.push(`${prefix}${entry.isDirectory() ? 'dir' : 'file'} ${rel}`);
        if (entry.isDirectory()) {
          walk(path.join(dir, entry.name), prefix + '  ', depth + 1);
        }
      }
    };

    // Walk well-known sub-trees; for Rust workspaces also walk the repo root
    for (const sub of ['App/backend/src', 'App/shared', 'packages', 'core', 'langs']) {
      const subPath = path.join(repoPath, sub);
      if (fs.existsSync(subPath)) {
        lines.push(`dir ${sub}`);
        walk(subPath, '  ', 1);
      }
    }

    // Always include the root Cargo.toml line if it exists
    if (fs.existsSync(path.join(repoPath, 'Cargo.toml'))) {
      if (!lines.some(l => l.includes('Cargo.toml'))) {
        lines.unshift('file Cargo.toml');
      }
    }

    return lines.join('\n');
  }

  private loadContextFiles(filePaths: string[]): string {
    const repoPath = this.config.repoPath;
    const blocks: string[] = [];

    for (const filePath of filePaths) {
      const absPath = path.resolve(repoPath, filePath);
      // Guard against path traversal
      if (!absPath.startsWith(path.resolve(repoPath))) continue;
      if (!fs.existsSync(absPath)) {
        blocks.push(`=== ${filePath} ===\n(file not found)`);
        continue;
      }
      try {
        let content = fs.readFileSync(absPath, 'utf8');
        if (content.length > 40_000) {
          content = content.slice(0, 40_000) + '\n[... truncated ...]';
        }
        blocks.push(`=== ${filePath} ===\n${content}`);
      } catch {
        blocks.push(`=== ${filePath} ===\n(could not read)`);
      }
    }

    return blocks.join('\n\n');
  }

  private estimateCost(inputTokens: number, outputTokens: number): number {
    return (
      (inputTokens * COST_PER_M_INPUT + outputTokens * COST_PER_M_OUTPUT) / 1_000_000
    );
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Standalone utility — used by RunDispatcher
// ────────────────────────────────────────────────────────────────────────────

/**
 * Fetch story details from an ADO adapter.
 * Returns safe defaults if the adapter or work-item ID is unavailable.
 */
export async function fetchStoryDetails(
  adoAdapter: any,
  adoWorkItemId: number | undefined,
  storyId: string,
): Promise<{ title: string; description: string; acceptanceCriteria: string }> {
  if (!adoAdapter || !adoWorkItemId) {
    return { title: `Story ${storyId}`, description: '', acceptanceCriteria: '' };
  }

  try {
    const workPackage = await adoAdapter.fetchWorkPackage(adoWorkItemId);
    return {
      title: workPackage.title ?? `Story ${storyId}`,
      description: workPackage.description ?? '',
      acceptanceCriteria: Array.isArray(workPackage.acceptanceCriteria)
        ? workPackage.acceptanceCriteria.join('\n')
        : (workPackage.acceptanceCriteria ?? ''),
    };
  } catch (err) {
    const logger = {
      warn: (msg: string) => console.warn(`[WARN] ${msg}`),
    };
    logger.warn(`Could not fetch story ${storyId} from ADO: ${err}`);
    return { title: `Story ${storyId}`, description: '', acceptanceCriteria: '' };
  }
}
