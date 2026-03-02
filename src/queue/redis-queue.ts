import type Redis from 'ioredis';
import type { StoryExecutorConfig } from '../executor/story-executor';

/**
 * ExecutionJob — the payload enqueued into cwes:execution:queue.
 */
export interface ExecutionJob {
  jobId: string;
  storyId: string;
  runId: string;
  title: string;
  description: string;
  acceptanceCriteria: string;
  repoPath: string;
  targetBranch: string;
  workBranch: string;
  repoRemoteUrl: string;
  adoProject: string;
  adoRepoId: string;
  config: StoryExecutorConfig;
  runnerResultQueue?: string;
}

const QUEUE_KEY = 'cwes:execution:queue';

/**
 * Enqueue a job by LPUSH-ing it onto the queue.
 */
export async function enqueueJob(redis: Redis, job: ExecutionJob): Promise<void> {
  await redis.lpush(QUEUE_KEY, JSON.stringify(job));
}

const logger = {
  info: (msg: string) => console.log(`[INFO] ${msg}`),
  warn: (msg: string) => console.warn(`[WARN] ${msg}`),
  error: (msg: string, err?: unknown) => {
    console.error(`[ERROR] ${msg}`);
    if (err) console.error(err);
  },
};

export type JobProcessor = (job: ExecutionJob) => Promise<void>;

/**
 * RedisQueueConsumer — BLPOP-based consumer for the CWES execution queue.
 */
export class RedisQueueConsumer {
  private running = false;

  constructor(
    private readonly redis: Redis,
    private readonly processJob: JobProcessor,
  ) {}

  async start(): Promise<void> {
    this.running = true;
    logger.info('CWES consumer ready — listening on cwes:execution:queue');

    while (this.running) {
      try {
        // BRPOP blocks until a job arrives (timeout=0 means block indefinitely)
        const result = await this.redis.brpop(QUEUE_KEY, 0);
        if (result) {
          let job: ExecutionJob;
          try {
            job = JSON.parse(result[1]) as ExecutionJob;
          } catch (parseErr) {
            logger.error('Failed to parse job payload — skipping', parseErr);
            continue;
          }
          this.processJob(job).catch((err) =>
            logger.error(`Job ${job.jobId} failed`, err),
          );
        }
      } catch (err) {
        if (this.running) {
          logger.error('BRPOP error — retrying in 1s', err);
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        }
      }
    }
  }

  stop(): void {
    this.running = false;
  }
}
