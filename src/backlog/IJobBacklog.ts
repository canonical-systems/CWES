/**
 * Job Backlog Interface
 * Layer 1 of the 3-layer job capacity model
 * Stories sit here before being dispatched to the execution queue
 */

export interface JobBacklogItem {
  storyId: string;
  lane: string;
  priority: number;
  enqueuedAt: number;
  payload: any;
}

export interface IJobBacklog {
  /**
   * Add a job to the backlog
   * @param item Job to enqueue
   * @returns Promise that resolves when job is added
   */
  enqueue(item: JobBacklogItem): Promise<void>;

  /**
   * Drain N items from the backlog for a specific lane
   * @param lane Lane identifier (e.g., 'csm', 'synaptic')
   * @param count Maximum number of items to drain
   * @returns Array of drained items
   */
  drain(lane: string, count: number): Promise<JobBacklogItem[]>;

  /**
   * Peek at the next N items without removing them
   * @param lane Lane identifier
   * @param count Number of items to peek
   * @returns Array of items
   */
  peek(lane: string, count: number): Promise<JobBacklogItem[]>;

  /**
   * Get count of items in backlog for a lane
   * @param lane Lane identifier
   * @returns Number of items
   */
  count(lane: string): Promise<number>;

  /**
   * Get count of all items across all lanes
   * @returns Total number of items
   */
  countAll(): Promise<number>;
}
