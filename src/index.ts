/**
 * @canonical/cwes — Containerized Work Execution Sessions
 *
 * Public API surface for the CWES execution engine.
 * Synaptic's RunDispatcher consumes this package via CwesClientService.
 */

export { StoryExecutor } from './executor/story-executor';
export type { StoryExecutorConfig, StoryExecutionOutcome } from './executor/story-executor';
export { fetchStoryDetails } from './executor/story-executor';
export type { CwesStoryItem, CwesRunContext } from './types';
