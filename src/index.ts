/**
 * @canonical/cwes
 *
 * Canonical Work Execution Sessions — the story execution engine.
 *
 * Phase 0 scaffold: package structure established.
 * Phase 1 (Story 857): StoryExecutor will be moved here from App/backend/src/execution/
 * and CwesClientService will provide the integration layer.
 *
 * Usage (after Phase 1):
 *   import { StoryExecutor, CwesExecutionConfig } from '@canonical/cwes';
 */

export type { RunStatus, StoryExecutionResult, CwesExecutionConfig } from './types';
