import { BacklogDrainerConfig } from './backlog';

export interface CWESConfig {
  redis: {
    host: string;
    port: number;
    password?: string;
  };
  queue: {
    executionQueueName: string;
  };
  concurrency: {
    maxConcurrentPerReplica: number;
  };
  backlog: BacklogDrainerConfig;
}

export function loadConfig(): CWESConfig {
  const maxConcurrentPerReplica = parseInt(
    process.env.MAX_CONCURRENT_PER_REPLICA || '10',
    10
  );

  const backlogEnabled = process.env.BACKLOG_DRAINER_ENABLED === 'true';
  const drainIntervalMs = parseInt(
    process.env.BACKLOG_DRAIN_INTERVAL_MS || '5000',
    10
  );

  const drainRateCsm = parseInt(
    process.env.BACKLOG_DRAIN_RATE_CSM || '3',
    10
  );
  const drainRateSynaptic = parseInt(
    process.env.BACKLOG_DRAIN_RATE_SYNAPTIC || '5',
    10
  );

  return {
    redis: {
      host: process.env.REDIS_HOST || 'localhost',
      port: parseInt(process.env.REDIS_PORT || '6379', 10),
      password: process.env.REDIS_PASSWORD,
    },
    queue: {
      executionQueueName: 'cwes:execution:queue',
    },
    concurrency: {
      maxConcurrentPerReplica,
    },
    backlog: {
      enabled: backlogEnabled,
      drainIntervalMs,
      lanes: {
        csm: { drainRate: drainRateCsm },
        synaptic: { drainRate: drainRateSynaptic },
      },
    },
  };
}
