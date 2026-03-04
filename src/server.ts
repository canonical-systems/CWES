import Redis from 'ioredis';
import { loadConfig } from './config';
import { BacklogDrainer } from './backlog';
import { executeStory } from './executor';

const config = loadConfig();

// Support both REDIS_CONNECTION_STRING (full rediss:// URL) and
// separate REDIS_HOST/PORT/PASSWORD env vars.
// ioredis accepts a URL string directly and enables TLS automatically
// for the 'rediss://' scheme — required for Azure Cache for Redis port 6380.
function createRedisClient(opts?: { maxRetriesPerRequest?: null }): Redis {
  const connStr = process.env.REDIS_CONNECTION_STRING;
  if (connStr) {
    return new Redis(connStr, { maxRetriesPerRequest: opts?.maxRetriesPerRequest ?? null } as any);
  }
  return new Redis({
    host: config.redis.host,
    port: config.redis.port,
    password: config.redis.password,
    maxRetriesPerRequest: opts?.maxRetriesPerRequest ?? null,
  });
}

const redis = createRedisClient({ maxRetriesPerRequest: null });
const publishRedis = createRedisClient();

let currentConcurrentExecutions = 0;
let isShuttingDown = false;

// Initialize BacklogDrainer
const backlogDrainer = new BacklogDrainer(
  publishRedis,
  config.backlog,
  {
    async enqueue(storyId: string, payload: any): Promise<void> {
      await publishRedis.rpush(
        config.queue.executionQueueName,
        JSON.stringify({ storyId, payload })
      );
    },
  }
);

/**
 * Main execution loop
 * Pulls jobs from Redis queue and executes them with concurrency control
 */
async function executionLoop(): Promise<void> {
  console.log('[CWES] Starting execution loop...');
  console.log(`[CWES] MAX_CONCURRENT_PER_REPLICA: ${config.concurrency.maxConcurrentPerReplica}`);

  while (!isShuttingDown) {
    try {
      // Check concurrency limit before polling queue
      if (currentConcurrentExecutions >= config.concurrency.maxConcurrentPerReplica) {
        console.log(
          `[CWES] At concurrency limit (${currentConcurrentExecutions}/${config.concurrency.maxConcurrentPerReplica}), waiting 1s...`
        );
        await new Promise(resolve => setTimeout(resolve, 1000));
        continue;
      }

      // BLPOP with 5 second timeout to allow periodic concurrency checks
      const result = await redis.blpop(config.queue.executionQueueName, 5);

      if (!result) {
        // Timeout, loop continues
        continue;
      }

      const [, jobData] = result;
      const job = JSON.parse(jobData);

      console.log(
        `[CWES] Dequeued job: ${job.storyId} (concurrent: ${currentConcurrentExecutions + 1}/${config.concurrency.maxConcurrentPerReplica})`
      );

      // Execute asynchronously with concurrency tracking
      currentConcurrentExecutions++;
      executeStoryWithTracking(job)
        .catch(error => {
          console.error(`[CWES] Unhandled error executing ${job.storyId}:`, error);
        });

    } catch (error) {
      console.error('[CWES] Error in execution loop:', error);
      // Brief pause before retrying
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }

  console.log('[CWES] Execution loop stopped');
}

// Bug #2065: max time a single story execution is allowed to run before
// the slot is force-released. Default 35 minutes — long enough for any
// legitimate story but short enough to recover from a hung Anthropic call.
const EXECUTION_TIMEOUT_MS =
  parseInt(process.env.CWES_EXECUTION_TIMEOUT_MS ?? '2100000', 10); // 35 min

/**
 * Execute a story and track concurrency.
 * Bug #2065 fix: race the execution against a timeout so a hung executeStory()
 * cannot permanently occupy a concurrency slot and stall the BLPOP loop.
 */
async function executeStoryWithTracking(job: any): Promise<void> {
  const timeoutPromise = new Promise<never>((_, reject) =>
    setTimeout(
      () => reject(new Error(`Story ${job.storyId} execution timed out after ${EXECUTION_TIMEOUT_MS / 60000} minutes`)),
      EXECUTION_TIMEOUT_MS
    )
  );

  try {
    await Promise.race([executeStory(job.storyId, job.payload, redis), timeoutPromise]);
  } catch (err) {
    // Log timeout or execution errors — both are non-fatal for the loop
    console.error(`[CWES] Story ${job.storyId} failed:`, err instanceof Error ? err.message : err);
    // Attempt to publish failure result so the runner can clean up its activeRuns entry
    try {
      const resultKey = job.payload?.runnerResultQueue;
      if (resultKey) {
        await publishRedis.lpush(resultKey, JSON.stringify({
          runId: job.payload?.runId ?? job.storyId,
          storyId: job.storyId,
          success: false,
          error: err instanceof Error ? err.message : String(err),
        }));
      }
    } catch (publishErr) {
      console.error(`[CWES] Failed to publish timeout failure for story ${job.storyId}:`, publishErr);
    }
  } finally {
    currentConcurrentExecutions--;
    console.log(
      `[CWES] Story ${job.storyId} slot released (concurrent: ${currentConcurrentExecutions}/${config.concurrency.maxConcurrentPerReplica})`
    );
  }
}

/**
 * Graceful shutdown handler
 */
function setupGracefulShutdown(): void {
  const shutdown = async (signal: string) => {
    console.log(`[CWES] Received ${signal}, starting graceful shutdown...`);
    isShuttingDown = true;

    // Stop accepting new jobs from backlog
    backlogDrainer.stop();

    // Wait for in-flight executions to complete (max 30s)
    const shutdownTimeout = 30000;
    const startTime = Date.now();
    
    while (currentConcurrentExecutions > 0) {
      const elapsed = Date.now() - startTime;
      if (elapsed > shutdownTimeout) {
        console.warn(
          `[CWES] Shutdown timeout reached with ${currentConcurrentExecutions} executions still running`
        );
        break;
      }
      
      console.log(
        `[CWES] Waiting for ${currentConcurrentExecutions} executions to complete...`
      );
      await new Promise(resolve => setTimeout(resolve, 1000));
    }

    // Close Redis connections
    await redis.quit();
    await publishRedis.quit();

    console.log('[CWES] Shutdown complete');
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

/**
 * Start the CWES service
 */
async function start(): Promise<void> {
  console.log('[CWES] Starting CWES service...');
  console.log('[CWES] Configuration:', JSON.stringify(config, null, 2));

  // Start backlog drainer (no-op if disabled)
  backlogDrainer.start();

  // Setup graceful shutdown
  setupGracefulShutdown();

  // Start execution loop
  await executionLoop();
}

// Start the service
start().catch(error => {
  console.error('[CWES] Fatal error:', error);
  process.exit(1);
});

export { backlogDrainer };
