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
  error: (message: string) => console.error(`[ERROR] ${message}`),
  debug: (message: string) => console.log(`[DEBUG] ${message}`),
};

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

  /**
   * Detects the repository type by inspecting Cargo.toml.
   * Returns 'rust-workspace' only when Cargo.toml contains a [workspace] section.
   */
  detectRepoType(repoPath: string): 'rust-workspace' | 'other' {
    const cargoTomlPath = path.join(repoPath, 'Cargo.toml');
    if (!fs.existsSync(cargoTomlPath)) {
      return 'other';
    }
    try {
      const content = fs.readFileSync(cargoTomlPath, 'utf-8');
      // Check for [workspace] section in Cargo.toml
      if (/^\[workspace\]/m.test(content)) {
        return 'rust-workspace';
      }
    } catch {
      // Cannot read file — treat as non-Rust
    }
    return 'other';
  }

  /**
   * Runs cargo check for Rust workspace repos when CARGO_CHECK_ENABLED=true.
   * Returns compiler errors if check fails, or null if skipped/passed.
   */
  private runCargoCheck(repoPath: string): string | null {
    const cargoCheckEnabled = process.env.CARGO_CHECK_ENABLED === 'true';
    const isRustWorkspace = this.detectRepoType(repoPath) === 'rust-workspace';

    if (!cargoCheckEnabled || !isRustWorkspace) {
      return null;
    }

    try {
      const checkResult = spawnSync('cargo', [
        'check', '--workspace', '--message-format', 'short'
      ], {
        cwd: repoPath,
        encoding: 'utf-8',
        env: {
          ...process.env,
          CARGO_HOME: process.env.CARGO_HOME ?? '/tmp/cargo-home',
        },
      });

      if (checkResult.error) {
        // cargo binary not found in PATH
        logger.warn('cargo not found — skipping cargo check');
        return null;
      }

      if (checkResult.status !== 0) {
        // Pass 2b: feed compiler errors back to Dev Agent
        return checkResult.stderr ?? null;
      }

      return null;
    } catch {
      logger.warn('cargo not found — skipping cargo check');
      return null;
    }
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
      await new Promise(resolve => setTimeout(resolve, START_DELAY_MS));

      // ── Pass 1a: Lead Dev — select context ───────────────────────────────
      logger.info(`Story ${storyId} — Pass 1a Lead Dev: selecting context`);
      const repoTree = this.buildRepoTree();
      const contextResult = await this.runLeadDevAgent(
        storyId,
        storyTitle,
        storyDescription,
        acceptanceCriteria,
        repoTree,
      );
      totalInputTokens += contextResult.inputTokens;
      totalOutputTokens += contextResult.outputTokens;
      turnCount++;

      const contextBlock = this.loadContextFiles(contextResult.filePaths);
      logger.info(
        `Story ${storyId} — Lead Dev selected ${contextResult.filePaths.length} files, approach: ${contextResult.approach}`,
      );

      // ── Pass 1b: Dev Agent — initial implementation ──────────────────────
      logger.info(`Story ${storyId} — Pass 1b Dev Agent: initial implementation`);
      const pass1 = await this.runDevAgentPass(
        storyId,
        storyTitle,
        storyDescription,
        acceptanceCriteria,
        contextBlock,
        contextResult.approach,
        null,
        null,
      );
      totalInputTokens += pass1.inputTokens;
      totalOutputTokens += pass1.outputTokens;
      turnCount++;
      logger.info(
        `Story ${storyId} — Dev Agent Pass 1: ${pass1.files.length} files, "${pass1.summary}"`,
      );

      // Write Pass 1 files so cargo check can inspect them
      for (const file of pass1.files) {
        this.writeFile(storyId, file.path, file.content);
      }

      // ── Pass 2b: cargo check (opt-in via CARGO_CHECK_ENABLED) ─────────────
      const cargoErrors = this.runCargoCheck(this.config.repoPath);
      if (cargoErrors) {
        logger.info(`Story ${storyId} — Pass 2b: cargo check found errors, feeding back to Dev Agent`);
      }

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
        cargoErrors,
      );
      totalInputTokens += pass2.inputTokens;
      totalOutputTokens += pass2.outputTokens;
      turnCount++;
      logger.info(
        `Story ${storyId} — Dev Agent Pass 2: ${pass2.files.length} files refined`,
      );

      // Use Pass 2 output if non-empty, else fall back to Pass 1
      const finalFiles = pass2.files.length > 0 ? pass2.files : pass1.files;
      const finalSummary = pass2.files.length > 0 ? pass2.summary : pass1.summary;

      // Bug #1753 — ANDON false-positive prevention: if both passes produced no files,
      // abort before invoking code reviewer to avoid REVISION_NEEDED → ANDON false-positive
      if (finalFiles.length === 0) {
        logger.warn(`Story ${storyId}: dev agent produced no files — aborting before code review`);
        return {
          success: false,
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          aiCostUsd: this.estimateCost(totalInputTokens, totalOutputTokens),
          failureReason: 'dev agent produced no files',
          turnCount,
        };
      }

      // Write files to disk — runner owns this, not the agent
      for (const file of finalFiles) {
        this.writeFile(storyId, file.path, file.content);
      }

      // ── Pass 3: Code Reviewer ─────────────────────────────────────────────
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

      // finalFiles.length > 0 guaranteed here (checked above)
      const wroteCode = true;

      let commitMessage: string;
      if (review.verdict === 'REVISION_NEEDED') {
        const commitPrefix = review.severity === 'high' ? '[ANDON]' : '[FLAG]';
        commitMessage = `${commitPrefix} feat(story-${storyId}): ${finalSummary}`;
      } else {
        commitMessage = `feat(story-${storyId}): ${finalSummary}`;
      }
      // Always commit — per Prime Directive #2: never lose code
      this.commitAndPush(storyId, branchName, commitMessage);

      // Build escalation package if REVISION_NEEDED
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
        `Story ${storyId} complete: ${turnCount} passes, ${totalInputTokens}+${totalOutputTokens} tokens, $${aiCostUsd.toFixed(4)}, commit=${commitSha}, verdict=${review.verdict}`,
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

  // ── JSON parse with regex fallback (Bug #1754) ────────────────────────────

  /**
   * Attempt JSON.parse; on failure, extract the outermost {...} via regex and retry.
   * If both attempts fail, log first 500 chars at error level and re-throw.
   */
  private parseJsonWithFallback(storyId: string, raw: string): unknown {
    try {
      return JSON.parse(raw);
    } catch (e) {
      const match = raw.match(/\{[\s\S]*\}/);
      if (match) {
        // May throw — caller's outer catch handles it
        return JSON.parse(match[0]);
      }
      logger.error(
        `Story ${storyId}: JSON parse failed. First 500 chars: ${raw.slice(0, 500)}`,
      );
      throw e;
    }
  }

  // ── Lead Dev Agent ────────────────────────────────────────────────────────

  private async runLeadDevAgent(
    storyId: string,
    title: string,
    description: string,
    acceptanceCriteria: string,
    repoTree: string,
  ): Promise<{ filePaths: string[]; approach: string; inputTokens: number; outputTokens: number }> {
    const systemPrompt = `You are the Lead Developer agent. Given a user story and the repository directory tree, identify the minimal set of files needed to implement the story correctly.

Select files that show: existing patterns to follow, files that will be modified, related types/interfaces, and test examples if tests are required.

Respond with ONLY valid JSON — no markdown, no explanation:
{"filePaths": ["path/from/repo/root", ...], "approach": "fast|balanced|economical", "rationale": "one sentence"}

Max 15 files. Paths relative to repository root.`;

    const userPrompt = `Repository structure:\n${repoTree}\n\nStory: ${title}\n\nDescription:\n${description}\n\nAcceptance Criteria:\n${acceptanceCriteria}`;

    const response = await this.client.messages.create({
      model: this.config.model,
      max_tokens: 4096,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
    });

    const rawResponse = response.content.find(b => b.type === 'text')?.text ?? '{}';
    try {
      const cleaned = rawResponse.replace(/^```[a-z]*\n?/m, '').replace(/```\s*$/m, '').trim();
      const parsed = this.parseJsonWithFallback(storyId, cleaned);
      const p = parsed as Record<string, unknown>;
      return {
        filePaths: Array.isArray(p.filePaths) ? (p.filePaths as string[]) : [],
        approach: typeof p.approach === 'string' ? p.approach : 'balanced',
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      };
    } catch {
      logger.warn(`Story ${storyId} — Lead Dev Agent returned non-JSON — proceeding with empty context`);
      return {
        filePaths: [],
        approach: 'balanced',
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      };
    }
  }

  // ── Dev Agent — single-pass structured output ─────────────────────────────

  private async runDevAgentPass(
    storyId: string,
    title: string,
    description: string,
    acceptanceCriteria: string,
    contextBlock: string,
    approach: string,
    priorOutputJson: string | null,
    cargoErrors: string | null,
  ): Promise<{
    files: Array<{ path: string; content: string }>;
    summary: string;
    inputTokens: number;
    outputTokens: number;
  }> {
    const isRefinement = priorOutputJson !== null;
    const passLabel = isRefinement ? 'Pass 2 (Refinement)' : 'Pass 1';

    const systemPrompt = `You are the Dev Agent implementing a user story in a TypeScript codebase.

Approach: ${approach}

Your job: implement the story and return ALL files as structured output.

Return ONLY valid JSON — no markdown fences, no explanation outside the JSON:
{"files":[{"path":"relative/path/from/repo/root","content":"full file content here"},...], "summary":"brief description of what was implemented"}

Rules:
- Paths must be relative to repository root
- Include complete file content — not diffs, not partial files
- If modifying an existing file, include the full modified content
- Only implement what the story explicitly requires — no scope creep
- Do not include files that are not being changed${isRefinement ? '\n- This is a refinement pass — improve the initial implementation, fix any issues' : ''}`;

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
      userLines.push(``, `Acceptance Criteria:`, acceptanceCriteria);
    }

    if (!isRefinement && contextBlock) {
      // Pass 1 only — include context files selected by Lead Dev
      userLines.push(
        ``,
        `── Context Files (selected by Lead Developer) ──────────────────────────`,
        contextBlock,
        `────────────────────────────────────────────────────────────────────────`,
      );
    }

    if (isRefinement && priorOutputJson) {
      // Pass 2 — send prior output for refinement (no context files to reduce token cost)
      userLines.push(
        ``,
        `── Your Initial Implementation (Pass 1) — Review and refine this ───────`,
        priorOutputJson,
        `────────────────────────────────────────────────────────────────────────`,
      );

      if (cargoErrors) {
        userLines.push(
          ``,
          `── Cargo Check Errors (Pass 2b) — Fix these compiler errors ─────────────`,
          cargoErrors,
          `────────────────────────────────────────────────────────────────────────`,
        );
      }

      userLines.push(
        ``,
        `Refine the implementation above. Fix bugs, improve quality, ensure all acceptance criteria are met.${
          cargoErrors ? ' Fix all cargo compiler errors listed above.' : ''
        } Return the complete refined implementation as JSON.`,
      );
    } else {
      userLines.push(
        ``,
        `Context is pre-loaded above. Return ONLY the JSON object with all files to be written.`,
      );
    }

    const response = await this.client.messages.create({
      model: this.config.model,
      max_tokens: 32768,
      system: systemPrompt,
      messages: [{ role: 'user', content: userLines.join('\n') }],
    });

    const rawResponse = response.content.find(b => b.type === 'text')?.text ?? '{}';
    try {
      const cleaned = rawResponse.replace(/^```[a-z]*\n?/m, '').replace(/```\s*$/m, '').trim();
      const parsed = this.parseJsonWithFallback(storyId, cleaned);
      const p = parsed as Record<string, unknown>;
      return {
        files: Array.isArray(p.files)
          ? (p.files as unknown[]).filter(
              (f: unknown) =>
                f !== null &&
                typeof f === 'object' &&
                typeof (f as Record<string, unknown>).path === 'string' &&
                typeof (f as Record<string, unknown>).content === 'string',
            ) as Array<{ path: string; content: string }>
          : [],
        summary: typeof p.summary === 'string' ? p.summary : '',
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

  // ── Code Reviewer ─────────────────────────────────────────────────────────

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
    const systemPrompt = `You are the Code Reviewer. Review the implementation against the story requirements.

Return ONLY valid JSON — no markdown, no explanation outside the JSON:
{"verdict":"APPROVED","notes":"brief review notes","severity":"low"}
or
{"verdict":"REVISION_NEEDED","notes":"specific issues that must be addressed","severity":"low"|"high"}

APPROVED if: all acceptance criteria are met, code follows sound patterns, no obvious bugs.
REVISION_NEEDED if: acceptance criteria unmet, critical bugs present, or major quality issues.

severity rules (only meaningful for REVISION_NEEDED):
- "low": style, formatting, minor naming, non-functional preference — human should be aware but not blocked
- "high": correctness errors, security issues, data integrity problems, algorithmic flaws, missing critical acceptance criteria — human must decide before story can proceed`;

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
      ``,
      `Description:`,
      description || '(no description provided)',
      ``,
      `Acceptance Criteria:`,
      acceptanceCriteria || '(none specified)',
      ``,
      `Implementation Summary: ${summary}`,
      ``,
      `── Files Written ────────────────────────────────────────────────────────`,
      filesBlock || '(no files written)',
      `────────────────────────────────────────────────────────────────────────`,
      ``,
      `Return your verdict as JSON.`,
    ].join('\n');

    const response = await this.client.messages.create({
      model: this.config.model,
      max_tokens: 4096,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
    });

    const rawResponse = response.content.find(b => b.type === 'text')?.text ?? '{}';
    try {
      const cleaned = rawResponse.replace(/^```[a-z]*\n?/m, '').replace(/```\s*$/m, '').trim();
      const parsed = this.parseJsonWithFallback(storyId, cleaned);
      const p = parsed as Record<string, unknown>;
      return {
        verdict: p.verdict === 'APPROVED' ? 'APPROVED' : 'REVISION_NEEDED',
        notes: typeof p.notes === 'string' ? p.notes : '',
        severity: p.severity === 'low' ? 'low' : 'high',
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

  // ── Escalation ────────────────────────────────────────────────────────────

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
        `Story ${storyId} — ANDON: high-severity revision needed. Human decision required before story can proceed.\n${JSON.stringify(escalation, null, 2)}`,
      );
    } else {
      logger.warn(
        `Story ${storyId} — FLAG: low-severity revision flagged. Review when convenient.\n${JSON.stringify(escalation, null, 2)}`,
      );
    }
  }

  // ── File writing ──────────────────────────────────────────────────────────

  private writeFile(storyId: string, filePath: string, content: string): void {
    const repoPath = this.config.repoPath;
    const absPath = path.resolve(repoPath, filePath);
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

  // ── Git operations ────────────────────────────────────────────────────────

  private commitAndPush(storyId: string, branchName: string, message: string): void {
    const repoPath = this.config.repoPath;
    try {
      execSync(`git -C "${repoPath}" add -A`, { stdio: 'pipe' });

      // Bug #1752 — use spawnSync args-array for git commit to handle newlines,
      // backticks, parens, and other special characters in commit messages verbatim
      // (execSync shell-string would break on those characters)
      const commitResult = spawnSync('git', ['-C', repoPath, 'commit', '-m', message], {
        encoding: 'utf-8',
        stdio: 'pipe',
      });
      if (commitResult.status !== 0) {
        throw new Error(`git commit failed: ${commitResult.stderr}`);
      }

      // Pull before push — merge failures happen locally, not on remote
      try {
        execSync(`git -C "${repoPath}" pull --rebase origin ${branchName}`, {
          stdio: 'pipe',
          timeout: 30_000,
        });
      } catch {
        // Remote branch doesn't exist yet — expected for new story branches
      }
      execSync(`git -C "${repoPath}" push -u origin ${branchName}`, {
        stdio: 'pipe',
        timeout: 60_000,
      });
      logger.info(`Story ${storyId} — committed and pushed ${branchName}`);
    } catch (err) {
      // Per Prime Directive #2 — never lose code. Files are on disk; surface the failure.
      throw new Error(`Git commit/push failed for story ${storyId}: ${err}`);
    }
  }

  // ── Repo setup ────────────────────────────────────────────────────────────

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
          // Branch exists locally — switch to it and reset to target base
          execSync(`git -C "${repoPath}" checkout ${branchName}`, { stdio: 'pipe' });
          execSync(`git -C "${repoPath}" reset --hard origin/${target}`, { stdio: 'pipe' });
        } catch {
          // Force-delete stale local branch ref and recreate clean from target
          try {
            execSync(`git -C "${repoPath}" branch -D ${branchName}`, { stdio: 'pipe' });
          } catch {
            /* ignore */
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

  // ── Repo tree ─────────────────────────────────────────────────────────────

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

    for (const sub of ['App/backend/src', 'App/shared', 'packages']) {
      const subPath = path.join(repoPath, sub);
      if (fs.existsSync(subPath)) {
        lines.push(`dir ${sub}`);
        walk(subPath, '  ', 1);
      }
    }

    return lines.join('\n');
  }

  // ── Context loading ───────────────────────────────────────────────────────

  private loadContextFiles(filePaths: string[]): string {
    const repoPath = this.config.repoPath;
    const blocks: string[] = [];

    for (const filePath of filePaths) {
      const absPath = path.resolve(repoPath, filePath);
      if (!absPath.startsWith(path.resolve(repoPath))) continue; // path traversal guard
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

  // ── Cost estimation ───────────────────────────────────────────────────────

  private estimateCost(inputTokens: number, outputTokens: number): number {
    return (inputTokens * COST_PER_M_INPUT + outputTokens * COST_PER_M_OUTPUT) / 1_000_000;
  }
}

/**
 * Fetch story details from ADO adapter.
 * Exported as a standalone utility function for RunDispatcher.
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
    logger.warn(`Could not fetch story ${storyId} from ADO: ${err}`);
    return { title: `Story ${storyId}`, description: '', acceptanceCriteria: '' };
  }
}
