/**
 * @canonical/cwes — Core execution types
 *
 * These types are consumed by Synaptic (the runner host) and by CWES containers
 * that execute stories in isolated environments.
 */

/** Current status of an execution run */
export type RunStatus = 'pending' | 'running' | 'completed' | 'failed';

/** Outcome of executing a single story */
export interface StoryExecutionResult {
  success: boolean;
  storyId: string;
  commitSha?: string;
  branch?: string;
  inputTokens: number;
  outputTokens: number;
  aiCostUsd: number;
  failureReason?: string;
  turnCount: number;
}

/** Execution configuration for a CWES container */
export interface CwesExecutionConfig {
  /** Anthropic API key */
  apiKey?: string;
  /** Model to use for story execution */
  model?: string;
  /** Max agent turns per story */
  maxTurns?: number;
  /** Timeout per story in milliseconds */
  agentTimeoutMs?: number;
  /** Absolute path to the cloned repository */
  repoPath: string;
  /** Remote URL for cloning if repo is not already present */
  repoRemoteUrl?: string;
  /** Branch to create story branches from */
  targetBranch: string;
  /** ADO PAT for git auth and ADO API calls */
  adoPat?: string;
}
