import express, { Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { getRedisClient, getPublishClient, isRedisConfigured, publish } from './queue/redis-client';
import { enqueueJob } from './queue/redis-queue';
import type { ExecutionJob } from './queue/redis-queue';
import { RedisQueueConsumer } from './queue/redis-queue';
import { StoryExecutor } from './executor/story-executor';
import type { StoryExecutorConfig } from './executor/story-executor';
import * as path from 'path';
import * as fs from 'fs';

const app = express();
app.use(express.json());

const PORT = parseInt(process.env.PORT ?? '3001', 10);
const WORKSPACE_DIR = process.env.WORKSPACE_DIR ?? '/tmp/cwes-workspaces';

// ── In-memory SSE stream registry ──────────────────────────────────────────
const sseClients = new Map<string, Response[]>();

function sendSseEvent(executionId: string, data: Record<string, unknown>): void {
  const clients = sseClients.get(executionId) ?? [];
  const payload = `data: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    try {
      res.write(payload);
    } catch {
      // client disconnected
    }
  }
}

// ── GET /health ─────────────────────────────────────────────────────────────
app.get('/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', service: 'cwes', timestamp: new Date().toISOString() });
});

// ── POST /execute ────────────────────────────────────────────────────────────
app.post('/execute', async (req: Request, res: Response) => {
  const {
    storyId,
    runId,
    title,
    description,
    acceptanceCriteria,
    repoPath: incomingRepoPath,
    targetBranch,
    repoRemoteUrl,
    adoProject,
    adoRepoId,
    config: incomingConfig,
  } = req.body as Partial<ExecutionJob & { config: StoryExecutorConfig }>;

  if (!storyId || !runId) {
    res.status(400).json({ error: 'storyId and runId are required' });
    return;
  }

  const executionId = uuidv4();
  const resolvedRepoPath =
    incomingRepoPath ??
    path.join(WORKSPACE_DIR, `${storyId}-${Date.now()}`);

  const job: ExecutionJob = {
    jobId: executionId,
    storyId: storyId!,
    runId: runId!,
    title: title ?? `Story ${storyId}`,
    description: description ?? '',
    acceptanceCriteria: acceptanceCriteria ?? '',
    repoPath: resolvedRepoPath,
    targetBranch: targetBranch ?? process.env.TARGET_BRANCH ?? 'main',
    workBranch: `synaptic/story-${storyId}`,
    repoRemoteUrl: repoRemoteUrl ?? process.env.REPO_REMOTE_URL ?? '',
    adoProject: adoProject ?? process.env.ADO_PROJECT ?? '',
    adoRepoId: adoRepoId ?? '',
    config: {
      repoPath: resolvedRepoPath,
      targetBranch: targetBranch ?? process.env.TARGET_BRANCH ?? 'main',
      apiKey: process.env.ANTHROPIC_API_KEY,
      model: process.env.LLM_MODEL,
      adoPat: process.env.ADO_PAT,
      repoRemoteUrl: repoRemoteUrl ?? process.env.REPO_REMOTE_URL,
      ...(incomingConfig ?? {}),
    },
  };

  if (isRedisConfigured()) {
    try {
      const redis = getRedisClient();
      await enqueueJob(redis, job);
      res.status(202).json({ executionId });
    } catch (err) {
      console.error('[server] Failed to enqueue job', err);
      res.status(500).json({ error: 'Failed to enqueue job' });
    }
  } else {
    // Fallback: run in-process when Redis is not configured
    res.status(202).json({ executionId });
    runJobInProcess(executionId, job);
  }
});

// ── GET /stream/:executionId  (SSE) ─────────────────────────────────────────
app.get('/stream/:executionId', (req: Request, res: Response) => {
  const { executionId } = req.params;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const clients = sseClients.get(executionId) ?? [];
  clients.push(res);
  sseClients.set(executionId, clients);

  req.on('close', () => {
    const remaining = (sseClients.get(executionId) ?? []).filter((c) => c !== res);
    if (remaining.length === 0) {
      sseClients.delete(executionId);
    } else {
      sseClients.set(executionId, remaining);
    }
  });
});

// ── In-process job runner (fallback / consumer path) ────────────────────────
async function runJobInProcess(executionId: string, job: ExecutionJob): Promise<void> {
  try {
    sendSseEvent(executionId, { type: 'started', jobId: job.jobId, storyId: job.storyId });

    // Ensure workspace directory exists
    fs.mkdirSync(path.dirname(job.repoPath), { recursive: true });

    const executor = new StoryExecutor(job.config);
    const outcome = await executor.execute(
      job.storyId,
      job.runId,
      job.title,
      job.description,
      job.acceptanceCriteria,
    );

    sendSseEvent(executionId, { type: 'completed', jobId: job.jobId, outcome });

    if (isRedisConfigured()) {
      const payload = JSON.stringify({
        jobId: job.jobId,
        storyId: job.storyId,
        runId: job.runId,
        workBranch: job.workBranch,
        adoProject: job.adoProject,
        adoRepoId: job.adoRepoId,
        success: outcome.success,
        outcome,
      });
      console.log(`[server] Publishing result to cwes:exec:result:${job.runId} (success=${outcome.success})`);
      await publish(`cwes:exec:result:${job.runId}`, payload).catch((e: unknown) => {
        console.error(`[server] Failed to publish result for runId=${job.runId}: ${e}`);
      });
      console.log(`[server] Published result for runId=${job.runId}`);

      // Persistent result queue: push to runner's dedicated list for reliable delivery
      if (job.runnerResultQueue) {
        const listClient = getPublishClient(); // reuse non-blocking publish client
        await listClient.rpush(job.runnerResultQueue, payload).catch((e: unknown) => {
          console.error(`[server] Failed to rpush result to ${job.runnerResultQueue}: ${e}`);
        });
        console.log(`[server] Pushed result to ${job.runnerResultQueue} for runId=${job.runId}`);
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    sendSseEvent(executionId, { type: 'failed', jobId: job.jobId, error: message });

    if (isRedisConfigured()) {
      const payload = JSON.stringify({
        jobId: job.jobId,
        storyId: job.storyId,
        runId: job.runId,
        workBranch: job.workBranch,
        adoProject: job.adoProject,
        adoRepoId: job.adoRepoId,
        success: false,
        error: message,
      });
      await publish(`cwes:exec:result:${job.runId}`, payload).catch((e: unknown) => {
        console.error(`[server] Failed to publish failure for runId=${job.runId}: ${e}`);
      });

      // Persistent result queue: push to runner's dedicated list for reliable delivery
      if (job.runnerResultQueue) {
        const listClient = getPublishClient(); // reuse non-blocking publish client
        await listClient.rpush(job.runnerResultQueue, payload).catch((e: unknown) => {
          console.error(`[server] Failed to rpush result to ${job.runnerResultQueue}: ${e}`);
        });
        console.log(`[server] Pushed result to ${job.runnerResultQueue} for runId=${job.runId}`);
      }
    }
  }
}

// ── Start Redis consumer (if configured) ────────────────────────────────────
function startConsumer(): void {
  if (!isRedisConfigured()) {
    console.log('[server] REDIS_CONNECTION_STRING not set — running in single-process mode');
    return;
  }

  try {
    const redis = getRedisClient();
    const consumer = new RedisQueueConsumer(redis, async (job) => {
      await runJobInProcess(job.jobId, job);
    });
    consumer.start().catch((err) => {
      console.error('[server] Consumer crashed', err);
      process.exit(1);
    });
  } catch (err) {
    console.error('[server] Failed to start Redis consumer', err);
    process.exit(1);
  }
}

// ── Bootstrap ────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`[server] CWES HTTP server listening on port ${PORT}`);
  startConsumer();
});

export { app };
