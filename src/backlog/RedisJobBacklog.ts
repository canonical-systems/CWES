import { Redis } from 'ioredis';
import { IJobBacklog, JobBacklogItem } from './IJobBacklog';

/**
 * Redis-backed implementation of job backlog
 * Uses sorted sets (ZADD/ZRANGE/ZREM) with score = priority + enqueuedAt
 */
export class RedisJobBacklog implements IJobBacklog {
  private readonly keyPrefix = 'cwes:backlog:';

  constructor(private readonly redis: Redis) {}

  private getKey(lane: string): string {
    return `${this.keyPrefix}${lane}`;
  }

  /**
   * Calculate score for sorted set
   * Higher priority = lower score (processed first)
   * Within same priority, earlier enqueue time = lower score
   */
  private calculateScore(item: JobBacklogItem): number {
    // Priority is primary (multiply by large factor)
    // enqueuedAt is secondary (for FIFO within same priority)
    // Lower score = higher priority in sorted set
    return -item.priority * 1000000000 + item.enqueuedAt;
  }

  async enqueue(item: JobBacklogItem): Promise<void> {
    const key = this.getKey(item.lane);
    const score = this.calculateScore(item);
    const value = JSON.stringify(item);
    
    await this.redis.zadd(key, score, value);
  }

  async drain(lane: string, count: number): Promise<JobBacklogItem[]> {
    const key = this.getKey(lane);
    
    // Get items with lowest scores (highest priority)
    const items = await this.redis.zrange(key, 0, count - 1);
    
    if (items.length === 0) {
      return [];
    }

    // Remove the items we're draining
    await this.redis.zremrangebyrank(key, 0, items.length - 1);

    return items.map(item => JSON.parse(item) as JobBacklogItem);
  }

  async peek(lane: string, count: number): Promise<JobBacklogItem[]> {
    const key = this.getKey(lane);
    const items = await this.redis.zrange(key, 0, count - 1);
    return items.map(item => JSON.parse(item) as JobBacklogItem);
  }

  async count(lane: string): Promise<number> {
    const key = this.getKey(lane);
    return await this.redis.zcard(key);
  }

  async countAll(): Promise<number> {
    const keys = await this.redis.keys(`${this.keyPrefix}*`);
    if (keys.length === 0) return 0;

    let total = 0;
    for (const key of keys) {
      total += await this.redis.zcard(key);
    }
    return total;
  }
}
