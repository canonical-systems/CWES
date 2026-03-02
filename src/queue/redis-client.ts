import Redis from 'ioredis';

let redisInstance: Redis | null = null;

/**
 * Returns a singleton ioredis client.
 * Throws if REDIS_CONNECTION_STRING is not set.
 *
 * NOTE: This client may be used for blocking commands (BRPOP).
 * Do NOT use it for pub/sub publish — use getPublishClient() instead.
 */
export function getRedisClient(): Redis {
  if (!redisInstance) {
    const connectionString = process.env.REDIS_CONNECTION_STRING;
    if (!connectionString) {
      throw new Error('REDIS_CONNECTION_STRING environment variable is not set');
    }
    redisInstance = new Redis(connectionString);
  }
  return redisInstance;
}

// Dedicated client for PUBLISH — must not share with blocking BRPOP client.
let publishInstance: Redis | null = null;

export function getPublishClient(): Redis {
  if (!publishInstance) {
    const connectionString = process.env.REDIS_CONNECTION_STRING;
    if (!connectionString) {
      throw new Error('REDIS_CONNECTION_STRING environment variable is not set');
    }
    publishInstance = new Redis(connectionString);
  }
  return publishInstance;
}

/**
 * Returns true if REDIS_CONNECTION_STRING is configured.
 */
export function isRedisConfigured(): boolean {
  return !!process.env.REDIS_CONNECTION_STRING;
}

/**
 * Publish a message to a Redis channel.
 * Uses a dedicated connection so it never blocks on BRPOP.
 */
export async function publish(channel: string, message: string): Promise<void> {
  const client = getPublishClient();
  await client.publish(channel, message);
}

/**
 * Subscribe to a Redis channel. The callback is invoked for each message.
 * Returns the subscriber client (caller should keep a reference to unsubscribe later).
 */
export function subscribe(
  channel: string,
  callback: (message: string) => void,
): Redis {
  const connectionString = process.env.REDIS_CONNECTION_STRING;
  if (!connectionString) {
    throw new Error('REDIS_CONNECTION_STRING environment variable is not set');
  }
  // Subscriber connections must be dedicated — cannot share with publish/commands
  const subscriber = new Redis(connectionString);
  subscriber.subscribe(channel, (err) => {
    if (err) {
      console.error(`[redis-client] Failed to subscribe to channel "${channel}": ${err.message}`);
    }
  });
  subscriber.on('message', (_channel: string, message: string) => {
    if (_channel === channel) {
      callback(message);
    }
  });
  return subscriber;
}
