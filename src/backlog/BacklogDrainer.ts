import { Redis } from 'ioredis';
import { IJobBacklog } from './IJobBacklog';
import { RedisJobBacklog } from './RedisJobBacklog';

export interface BacklogDrainerConfig {
  enabled: boolean;
  drainIntervalMs: number;
  lanes: {
    [lane: string]: {
      drainRate: number; // items per interval
    };
  };
}

export interface ExecutionQueueClient {
  enqueue(storyId: string, payload: any): Promise<void>;
}

/**
 * BacklogDrainer service
 * Periodically drains items from backlog and feeds them to execution queue
 * Currently stubbed (no-op when disabled) - stories go directly to execution queue
 */
export class BacklogDrainer {
  private backlog: IJobBacklog;
  private intervalHandle?: NodeJS.Timeout;
  private isRunning = false;

  constructor(
    private readonly redis: Redis,
    private readonly config: BacklogDrainerConfig,
    private readonly executionQueue: ExecutionQueueClient
  ) {
    this.backlog = new RedisJobBacklog(redis);
  }

  /**
   * Start the drainer service
   */
  start(): void {
    if (!this.config.enabled) {
      console.log('[BacklogDrainer] Disabled - stories will go directly to execution queue');
      return;
    }

    if (this.isRunning) {
      console.warn('[BacklogDrainer] Already running');
      return;
    }

    this.isRunning = true;
    console.log('[BacklogDrainer] Starting with config:', this.config);

    this.intervalHandle = setInterval(
      () => this.drainTick(),
      this.config.drainIntervalMs
    );
  }

  /**
   * Stop the drainer service
   */
  stop(): void {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = undefined;
    }
    this.isRunning = false;
    console.log('[BacklogDrainer] Stopped');
  }

  /**
   * Single drain tick - processes all configured lanes
   */
  private async drainTick(): Promise<void> {
    try {
      for (const [lane, laneConfig] of Object.entries(this.config.lanes)) {
        await this.drainLane(lane, laneConfig.drainRate);
      }
    } catch (error) {
      console.error('[BacklogDrainer] Error in drain tick:', error);
    }
  }

  /**
   * Drain items for a specific lane
   */
  private async drainLane(lane: string, rate: number): Promise<void> {
    const items = await this.backlog.drain(lane, rate);
    
    if (items.length === 0) {
      return;
    }

    console.log(`[BacklogDrainer] Draining ${items.length} items from ${lane} lane`);

    for (const item of items) {
      try {
        await this.executionQueue.enqueue(item.storyId, item.payload);
      } catch (error) {
        console.error(
          `[BacklogDrainer] Failed to enqueue ${item.storyId} from backlog:`,
          error
        );
        // Re-add to backlog on failure
        await this.backlog.enqueue(item);
      }
    }
  }

  /**
   * Get backlog statistics
   */
  async getStats(): Promise<{ [lane: string]: number }> {
    const stats: { [lane: string]: number } = {};
    
    for (const lane of Object.keys(this.config.lanes)) {
      stats[lane] = await this.backlog.count(lane);
    }

    return stats;
  }
}
