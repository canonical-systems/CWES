/**
 * Shared types for planning tool adapters.
 * Supports ADO, Jira, Linear, Monday, Notion and future integrations.
 */

// ---------------------------------------------------------------------------
// Governance / Execution config read from the planning tool
// ---------------------------------------------------------------------------

export interface IPlanningAdapterConfig {
  governance?: {
    tier1_strategy?: {
      velocity?: number;
      autonomy?: number;
      reliability?: number;
      maintainability?: number;
    };
    tier2_gates?: {
      tests_evidence_required?: boolean;
      consensus_required?: boolean;
    };
  };
  execution?: {
    mode?: 'prototype' | 'rapid' | 'production';
  };
}

/**
 * Extended work package with optional governance config
 */
export interface IWorkPackageWithConfig {
  id: string;
  title: string;
  description: string;
  acceptanceCriteria?: string[];
  status?: string;
  assignee?: string;
  labels?: string[];
  config?: IPlanningAdapterConfig;
}

// ---------------------------------------------------------------------------
// Adapter metadata and validation
// ---------------------------------------------------------------------------

export interface AdapterMetadata {
  name: string;
  version: string;
  platform: string;
  supportedFeatures: string[];
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

export interface PlanningAdapter {
  fetchWorkPackage(epicId: string, config: AdapterConfig): Promise<unknown>;
  getMetadata(): AdapterMetadata;
  validateConfig(config: AdapterConfig): Promise<ValidationResult>;
}

// ---------------------------------------------------------------------------
// Infrastructure types (needed by base-adapter + server.ts)
// ---------------------------------------------------------------------------

export interface AdapterConfig {
  apiEndpoint: string;
  credentials: { type: 'pat'; token: string };
  containerId: string;
}

export class AdapterError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly retryable: boolean,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AdapterError';
  }
}

export interface ApiResponse<T = unknown> {
  data: T;
  statusCode: number;
  headers: Record<string, string>;
}

export interface RetryConfig {
  maxAttempts: number;
  initialDelayMs: number;
  backoffMultiplier: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxAttempts: 3,
  initialDelayMs: 1000,
  backoffMultiplier: 2,
  maxDelayMs: 30000,
};