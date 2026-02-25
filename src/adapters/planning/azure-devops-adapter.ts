import * as azdev from 'azure-devops-node-api';
import { WorkItemTrackingApi } from 'azure-devops-node-api/WorkItemTrackingApi';
import { WorkItem } from 'azure-devops-node-api/interfaces/WorkItemTrackingInterfaces';
import { IPlanningAdapterConfig, IWorkPackageWithConfig } from './types';

export interface AzureDevOpsConfig {
  organizationUrl: string;
  personalAccessToken: string;
  project: string;
}

/**
 * Azure DevOps custom field mapping for Synaptic governance config
 */
const CUSTOM_FIELD_MAPPING = {
  'Custom.SynapticVelocity': 'governance.tier1_strategy.velocity',
  'Custom.SynapticAutonomy': 'governance.tier1_strategy.autonomy',
  'Custom.SynapticReliability': 'governance.tier1_strategy.reliability',
  'Custom.SynapticMaintainability': 'governance.tier1_strategy.maintainability',
  'Custom.SynapticTestsRequired': 'governance.tier2_gates.tests_evidence_required',
  'Custom.SynapticConsensusRequired': 'governance.tier2_gates.consensus_required',
  'Custom.SynapticExecutionMode': 'execution.mode',
} as const;

export class AzureDevOpsAdapter {
  private connection: azdev.WebApi;
  private config: AzureDevOpsConfig;

  constructor(config: AzureDevOpsConfig) {
    this.config = config;
    const authHandler = azdev.getPersonalAccessTokenHandler(config.personalAccessToken);
    this.connection = new azdev.WebApi(config.organizationUrl, authHandler);
  }

  /**
   * Accepted work item types for fetchWorkPackage
   */
  private static readonly ACCEPTED_WORK_ITEM_TYPES = new Set([
    'Epic',
    'Feature',
    'User Story',
    'Bug',
    'Task',
  ]);

  /**
   * Work item types that are themselves the atomic work unit (no child stories)
   */
  private static readonly LEAF_WORK_ITEM_TYPES = new Set(['Bug', 'Task']);

  /**
   * Fetch work package with governance configuration from custom fields.
   * Accepts: Epic, Feature, User Story, Bug, Task.
   * For Bug and Task types the item itself is the single work unit — a
   * synthetic single-story WorkPackage is returned.
   */
  async fetchWorkPackage(workItemId: number): Promise<IWorkPackageWithConfig> {
    const witApi: WorkItemTrackingApi = await this.connection.getWorkItemTrackingApi();

    // Fetch the work item with all fields
    const workItem: WorkItem = await witApi.getWorkItem(
      workItemId,
      undefined, // fields - fetch all
      undefined, // asOf
      undefined, // expand
      this.config.project
    );

    if (!workItem) {
      throw new Error(`Work item ${workItemId} not found`);
    }

    // Verify it is an accepted type
    const workItemType = workItem.fields?.['System.WorkItemType'] as string | undefined;
    if (!workItemType || !AzureDevOpsAdapter.ACCEPTED_WORK_ITEM_TYPES.has(workItemType)) {
      throw new Error(
        `Work item ${workItemId} has unsupported type "${workItemType}". ` +
        `Accepted types: ${[...AzureDevOpsAdapter.ACCEPTED_WORK_ITEM_TYPES].join(', ')}`
      );
    }

    // Extract governance config from custom fields
    const config = this.extractConfigFromCustomFields(workItem);

    // Resolve description — Bugs may store reproduction steps in a dedicated field
    const description = AzureDevOpsAdapter.LEAF_WORK_ITEM_TYPES.has(workItemType)
      ? (workItem.fields?.['Microsoft.VSTS.TCM.ReproSteps'] ||
         workItem.fields?.['System.Description'] || '')
      : (workItem.fields?.['System.Description'] || '');

    // Parse acceptance criteria from description or dedicated field
    const acceptanceCriteria = this.parseAcceptanceCriteria(workItem);

    const base: IWorkPackageWithConfig = {
      id: workItem.id?.toString() || '',
      title: workItem.fields?.['System.Title'] || '',
      description,
      acceptanceCriteria,
      status: workItem.fields?.['System.State'],
      assignee: workItem.fields?.['System.AssignedTo']?.displayName,
      labels: workItem.fields?.['System.Tags']?.split(';').map((t: string) => t.trim()) || [],
      config, // Attach parsed governance config
    };

    // For leaf types (Bug, Task) the item is its own single story — attach it
    // as a synthetic child so downstream consumers see a uniform shape.
    if (AzureDevOpsAdapter.LEAF_WORK_ITEM_TYPES.has(workItemType)) {
      (base as any).stories = [
        {
          id: base.id,
          title: base.title,
          description: base.description,
          acceptanceCriteria: base.acceptanceCriteria,
        },
      ];
    }

    return base;
  }

  /**
   * Extract and parse Synaptic governance config from ADO custom fields
   */
  private extractConfigFromCustomFields(workItem: WorkItem): IPlanningAdapterConfig | undefined {
    const fields = workItem.fields;
    if (!fields) {
      return undefined;
    }

    const config: IPlanningAdapterConfig = {};
    let hasAnyConfig = false;

    // Parse velocity (float 0.0-1.0)
    const velocity = this.parseFloat(fields['Custom.SynapticVelocity'], 0.0, 1.0);
    if (velocity !== undefined) {
      this.ensurePath(config, 'governance.tier1_strategy');
      config.governance!.tier1_strategy!.velocity = velocity;
      hasAnyConfig = true;
    }

    // Parse autonomy (float)
    const autonomy = this.parseFloat(fields['Custom.SynapticAutonomy']);
    if (autonomy !== undefined) {
      this.ensurePath(config, 'governance.tier1_strategy');
      config.governance!.tier1_strategy!.autonomy = autonomy;
      hasAnyConfig = true;
    }

    // Parse reliability (float)
    const reliability = this.parseFloat(fields['Custom.SynapticReliability']);
    if (reliability !== undefined) {
      this.ensurePath(config, 'governance.tier1_strategy');
      config.governance!.tier1_strategy!.reliability = reliability;
      hasAnyConfig = true;
    }

    // Parse maintainability (float)
    const maintainability = this.parseFloat(fields['Custom.SynapticMaintainability']);
    if (maintainability !== undefined) {
      this.ensurePath(config, 'governance.tier1_strategy');
      config.governance!.tier1_strategy!.maintainability = maintainability;
      hasAnyConfig = true;
    }

    // Parse tests_evidence_required (bool)
    const testsRequired = this.parseBoolean(fields['Custom.SynapticTestsRequired']);
    if (testsRequired !== undefined) {
      this.ensurePath(config, 'governance.tier2_gates');
      config.governance!.tier2_gates!.tests_evidence_required = testsRequired;
      hasAnyConfig = true;
    }

    // Parse consensus_required (bool)
    const consensusRequired = this.parseBoolean(fields['Custom.SynapticConsensusRequired']);
    if (consensusRequired !== undefined) {
      this.ensurePath(config, 'governance.tier2_gates');
      config.governance!.tier2_gates!.consensus_required = consensusRequired;
      hasAnyConfig = true;
    }

    // Parse execution mode (enum)
    const executionMode = this.parseExecutionMode(fields['Custom.SynapticExecutionMode']);
    if (executionMode !== undefined) {
      if (!config.execution) {
        config.execution = {};
      }
      config.execution.mode = executionMode;
      hasAnyConfig = true;
    }

    return hasAnyConfig ? config : undefined;
  }

  /**
   * Parse acceptance criteria from work item
   * Looks for numbered/bulleted lists or dedicated field
   */
  private parseAcceptanceCriteria(workItem: WorkItem): string[] | undefined {
    const fields = workItem.fields;
    if (!fields) {
      return undefined;
    }

    // Check for dedicated acceptance criteria field first
    const criteriaField = fields['Microsoft.VSTS.Common.AcceptanceCriteria'] || 
                          fields['Custom.AcceptanceCriteria'];
    
    if (criteriaField) {
      return this.parseHtmlListToCriteria(criteriaField);
    }

    // Fallback to parsing from description
    const description = fields['System.Description'];
    if (description && description.includes('Acceptance Criteria')) {
      return this.parseHtmlListToCriteria(description);
    }

    return undefined;
  }

  /**
   * Parse HTML or markdown lists into acceptance criteria array
   */
  private parseHtmlListToCriteria(html: string): string[] {
    const criteria: string[] = [];
    
    // Remove HTML tags and extract list items
    const cleaned = html
      .replace(/<li>/gi, '\n- ')
      .replace(/<\/li>/gi, '')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .trim();

    // Split by newlines and filter bullet points
    const lines = cleaned.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      // Match bullets: -, *, •, or numbers: 1., 2., etc.
      const match = trimmed.match(/^[-*•]|\d+\./);
      if (match) {
        const criterion = trimmed.replace(/^[-*•]\s*|\d+\.\s*/, '').trim();
        if (criterion) {
          criteria.push(criterion);
        }
      }
    }

    return criteria.length > 0 ? criteria : [];
  }

  /**
   * Parse float with optional min/max validation
   */
  private parseFloat(value: any, min?: number, max?: number): number | undefined {
    if (value === null || value === undefined || value === '') {
      return undefined;
    }

    const parsed = typeof value === 'number' ? value : parseFloat(value);
    
    if (isNaN(parsed)) {
      console.warn(`Invalid float value: ${value}`);
      return undefined;
    }

    // Validate bounds if provided
    if (min !== undefined && parsed < min) {
      console.warn(`Value ${parsed} below minimum ${min}, clamping`);
      return min;
    }
    if (max !== undefined && parsed > max) {
      console.warn(`Value ${parsed} above maximum ${max}, clamping`);
      return max;
    }

    return parsed;
  }

  /**
   * Parse boolean from various formats (true/false, 1/0, yes/no)
   */
  private parseBoolean(value: any): boolean | undefined {
    if (value === null || value === undefined || value === '') {
      return undefined;
    }

    if (typeof value === 'boolean') {
      return value;
    }

    const str = String(value).toLowerCase().trim();
    
    if (str === 'true' || str === '1' || str === 'yes' || str === 'on') {
      return true;
    }
    if (str === 'false' || str === '0' || str === 'no' || str === 'off') {
      return false;
    }

    console.warn(`Invalid boolean value: ${value}`);
    return undefined;
  }

  /**
   * Parse execution mode enum with validation
   */
  private parseExecutionMode(value: any): 'prototype' | 'rapid' | 'production' | undefined {
    if (value === null || value === undefined || value === '') {
      return undefined;
    }

    const str = String(value).toLowerCase().trim();
    
    if (str === 'prototype' || str === 'rapid' || str === 'production') {
      return str as 'prototype' | 'rapid' | 'production';
    }

    console.warn(`Invalid execution mode: ${value}. Must be 'prototype', 'rapid', or 'production'`);
    return undefined;
  }

  /**
   * Ensure nested object path exists
   */
  private ensurePath(config: IPlanningAdapterConfig, path: string): void {
    if (path === 'governance.tier1_strategy') {
      if (!config.governance) {
        config.governance = {};
      }
      if (!config.governance.tier1_strategy) {
        config.governance.tier1_strategy = {};
      }
    } else if (path === 'governance.tier2_gates') {
      if (!config.governance) {
        config.governance = {};
      }
      if (!config.governance.tier2_gates) {
        config.governance.tier2_gates = {};
      }
    }
  }

  /**
   * Post a comment on a work item.
   */
  async postWorkItemComment(
    workItemId: number,
    comment: string
  ): Promise<{ success: boolean; commentId?: number; error?: string }> {
    try {
      const witApi = await this.connection.getWorkItemTrackingApi();
      const result = await witApi.addComment(
        { text: comment },
        this.config.project,
        workItemId
      );
      return { success: true, commentId: result?.id };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { success: false, error };
    }
  }

  /**
   * Update the state field of a work item.
   * Returns the previous and new state on success.
   */
  async updateWorkItemState(
    workItemId: number,
    newState: string
  ): Promise<{ success: boolean; previousState?: string; newState?: string; error?: string }> {
    try {
      const witApi = await this.connection.getWorkItemTrackingApi();
      // Fetch current state first
      const current = await witApi.getWorkItem(workItemId, ['System.State']);
      const previousState = current?.fields?.['System.State'] as string | undefined;
      await witApi.updateWorkItem(
        [],
        [{ op: 'add', path: '/fields/System.State', value: newState }],
        workItemId,
        this.config.project
      );
      return { success: true, previousState, newState };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { success: false, error };
    }
  }

  /**
   * Return the IDs of all non-Closed direct child work items of an epic
   * (or any parent work item).  Returns an empty array if the parent has no
   * children yet rather than throwing.
   */
  async getChildStories(epicId: number): Promise<number[]> {
    try {
      const wiql = `SELECT [System.Id] FROM WorkItems WHERE [System.Parent] = ${epicId} AND [System.State] <> 'Closed'`;
      const items = await this.queryWorkItems(wiql);
      return items.map(item => item.id).filter((id): id is number => id != null);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      // Return empty array rather than throwing — epic may have no children yet
      console.warn(`getChildStories(${epicId}) failed: ${error}`);
      return [];
    }
  }

  /**
   * List work items by query
   */
  async queryWorkItems(wiql: string): Promise<WorkItem[]> {
    const witApi: WorkItemTrackingApi = await this.connection.getWorkItemTrackingApi();
    
    const queryResult = await witApi.queryByWiql(
      { query: wiql },
      { project: this.config.project } as any
    );

    if (!queryResult.workItems || queryResult.workItems.length === 0) {
      return [];
    }

    const ids = queryResult.workItems.map(wi => wi.id!);
    const workItems = await witApi.getWorkItems(ids, undefined, undefined, undefined, undefined, this.config.project as any);
    
    return workItems;
  }
}