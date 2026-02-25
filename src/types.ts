/**
 * Core CWES types — shared between the executor and CwesClientService.
 */

export interface CwesStoryItem {
  /** ADO work item ID (numeric string) */
  id: string;
  title: string;
  description?: string;
  acceptanceCriteria?: string;
}

export interface CwesRunContext {
  runId: string;
  repoPath: string;
  repoRemoteUrl?: string;
  targetBranch: string;
  adoProject?: string;
  adoPat?: string;
}

export type CwesExecutionProfile = 'budget' | 'balanced' | 'no_expense';

export interface CwesExecutionOptions {
  profile: CwesExecutionProfile;
  maxCostUsd?: number;
}
