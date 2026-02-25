import Anthropic from '@anthropic-ai/sdk';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../utils/logger';
import { AzureDevOpsAdapter } from '../adapters/planning/azure-devops-adapter';

export interface StoryExecutorConfig {
  apiKey?: string;
  model?: string;
  maxTurns?: number; // retained for interface compatibility — not used in 3-pass model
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

const AGENT_TIMEOUT_MS = 600_000; // 10 minutes per story
const DEFAULT_MODEL = 'claude-sonnet-4-6';
const START_DELAY_MS = 10_000;

// Sonnet 4-6 pricing (per million tokens)
const COST_PER_M_INPUT = 3.0;
const COST_PER_M_OUTPUT = 15.0;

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
      await new Promise(resolve => setTimeout(resolve, START_DELAY_MS));

      const baseSha = this.getLatestCommitSha();

      // ── Pass 1a: Lead Dev — select context ───────────────────────────────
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
      );
      totalInputTokens += pass1.inputTokens;
      totalOutputTokens += pass1.outputTokens;
      turnCount++;
      logger.info(
        `Story ${storyId} — Dev Agent Pass 1: ${pass1.files.length} files, "${pass1.summary}"`,
      );

      // ── Pass 2: Dev Agent — refinement ───────────────────────────────────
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

      const wroteCode = finalFiles.length > 0;

      if (wroteCode) {
        // Always commit — per Prime Directive #2: never lose code
        let commitPrefix = 'feat';
        if (review.verdict === 'REVISION_NEEDED') {
          commitPrefix = review.severity === 'high' ? '[ANDON]' : '[FLAG]';
        }
        const commitMessage = review.verdict === 'REVISION_NEEDED'
          ? `${commitPrefix} feat(story-${storyId}): ${finalSummary}`
          : `feat(story-${storyId}): ${finalSummary}`;
        this.commitAndPush(storyId, branchName, commitMessage);
      } else {
        logger.warn(`Story ${storyId} — Dev Agent produced no files (wroteCode=false)`);
      }

      // Build escalation package if REVISION_NEEDED — all 3 pass versions for Lead + Architect
      if (review.verdict === 'REVISION_NEEDED') {
        this.logEscalation(storyId, storyTitle, review.notes, review.severity, pass1, pass2, finalFiles, finalSummary);
      }

      const commitSha = this.getLatestCommitSha();
      const aiCostUsd = this.estimateCost(totalInputTokens, totalOutputTokens);
      logger.info(
        `Story ${storyId} complete: ${turnCount} passes, ${totalInputTokens}+${totalOutputTokens} tokens, $${aiCostUsd.toFixed(4)}, commit=${commitSha}, wroteCode=${wroteCode}, verdict=${review.verdict}`,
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

  // ── Lead Dev Agent ────────────────────────────────────────────────────────

  private async runLeadDevAgent(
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

    const text = response.content.find(b => b.type === 'text')?.text ?? '{}';
    try {
      const cleaned = text.replace(/^```[a-z]*\n?/m, '').replace(/```\s*$/m, '').trim();
      const parsed = JSON.parse(cleaned);
      return {
        filePaths: Array.isArray(parsed.filePaths) ? parsed.filePaths : [],
        approach: parsed.approach ?? 'balanced',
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

  // ── Dev Agent — single-pass structured output ─────────────────────────────

  private async runDevAgentPass(
    storyId: string,
    title: string,
    description: string,
    acceptanceCriteria: string,
    contextBlock: string,
    approach: string,
    priorOutputJson: string | null,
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
        ``,
        `Refine the implementation above. Fix bugs, improve quality, ensure all acceptance criteria are met. Return the complete refined implementation as JSON.`,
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

    const text = response.content.find(b => b.type === 'text')?.text ?? '{}';
    try {
      const cleaned = text.replace(/^```[a-z]*\n?/m, '').replace(/```\s*$/m, '').trim();
      const parsed = JSON.parse(cleaned);
      return {
        files: Array.isArray(parsed.files)
          ? parsed.files.filter(
              (f: unknown) =>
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
    const safeMessage = message.replace(/"/g, "'");
    try {
      execSync(`git -C "${repoPath}" add -A`, { stdio: 'pipe' });
      execSync(`git -C "${repoPath}" commit -m "${safeMessage}"`, { stdio: 'pipe' });
      execSync(`git -C "${repoPath}" push origin ${branchName}`, {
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
        execSync(`git -C "${repoPath}" checkout ${branchName}`, { stdio: 'pipe' });
        execSync(`git -C "${repoPath}" reset --hard origin/${target}`, { stdio: 'pipe' });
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
 * Fetch story details from ADO and return title, description, and acceptance criteria.
 */
export async function fetchStoryDetails(
  adoAdapter: AzureDevOpsAdapter | null,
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
