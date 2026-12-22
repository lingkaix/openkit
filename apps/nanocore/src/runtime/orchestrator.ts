import { TurnStartValidationError } from '../operation-error.js';
import {
  applyPreparedHarnessLoginSelection,
  type PreparedHarnessLoginSelection,
} from './harness-login-selection.js';

export { TurnStartValidationError } from '../operation-error.js';

import {
  type GatewayConfig,
  resolveWorkspaceDataSourceReference,
  type UserConfig,
  type WorkspaceConfig,
} from '@openkit/config-schema';
import type { ActorRef, Turn, TurnSchema } from '@openkit/protocol';
import type { MaterializedWorkspaceRoot } from '@openkit/protocol/retained';
import type { z } from 'zod';
import type { AgentManifest } from '../agents/manifest.js';
import {
  type AgentReadiness,
  agentNotReadyMessage,
  computeReadiness,
  isAgentLaunchable,
} from '../agents/readiness.js';
import {
  type AgentSelectionDefaults,
  type AgentSelectionOverride,
  type AgentSelectionResult,
  selectAgent,
} from '../agents/selector.js';
import {
  type AgentSetupDiagnostic,
  type AgentSetupResolverDependencies,
  type ResolvedAgentSetup,
  readSupportedAgentSetupFeatures,
  resolveAgentSetup,
} from '../agents/setup-resolver.js';
import type { ProviderCredentialResolver, ProviderRegistry } from '../providers/registry.js';
import type { WorkspaceDb } from '../storage/db.js';
import {
  isSuppliedWorkspaceRepositoryRoot,
  WORKSPACE_REPOSITORY_SOURCE,
} from '../workspace/repository-source.js';
import type { IdempotentCommandReceipt } from './idempotent-command.js';
import type { TurnExecutor, TurnStartRuntimeContext } from './types.js';
import { assertSupportedWorkspaceSourceInputs } from './workspace-source-admission.js';

/** Minimal structural Turn history owner accepted by `startTurn`. */
export interface OrchestratorTurnStore {
  getDataRoot?: () => string | null;
  getWorkspace?: (workspaceId: string) => unknown;
  listThreadTurns(workspaceId: string, threadId: string): readonly Turn[];
  getTurnLineage(turn: Turn): { readonly launchId?: string | null } | null | undefined;
  createTurn(
    workspaceId: string,
    threadId: string,
    input: string,
    triggerActor: ActorRef,
    configVersion: number | null,
    options?: Record<string, unknown>
  ): Promise<Turn>;
  updateTurn(turnId: string, patch: Record<string, unknown>): Promise<unknown>;
  getTurnById(turnId: string): Turn;
}

/** Minimal structural writer for resolved AgentSetup ledger records. */
export interface AgentSetupLedgerWriter {
  recordResolvedAgentSetup(
    workspaceDb: WorkspaceDb,
    input: {
      readonly recordId: string;
      readonly workspaceId: string;
      readonly turnId: string;
      readonly requestId: string | null;
      readonly setup: ResolvedAgentSetup;
      readonly createdAt: string;
    }
  ): Promise<{ readonly id: string }>;
}

/**
 * Input for starting a turn through the minimal orchestrator.
 */
export interface StartTurnInput
  extends Pick<
    AgentSetupResolverDependencies,
    'providerCredentialConfigured' | 'subscriptionAccounts'
  > {
  /** Repeats live containment immediately before native submission after publication awaits. */
  assertAgentWorkAvailable?: () => void;
  /** Exact transient selection from the Scheduler preparation owner. */
  harnessLoginSelection?: PreparedHarnessLoginSelection;
  /** Original initiating command facts when this call creates the native Turn. */
  commandReceipt?: IdempotentCommandReceipt;
  /** Exact durable execution attempt for the accepted pending Turn. */
  attemptId?: string;
  /** Continues the exact Scheduler-owned Turn after acknowledged predecessor release. */
  /** Allows continuation of an already-running worker Turn when continuing its admitted lineage. */
  continueRunningWorkerTurn?: true;
  /**
   * Verified handoff for a release-refusal successor continuing an already-Running Turn with a new launch ID.
   * Requires matching original T1 launch, predecessor attempt/launch, release fence, and a distinct new launch ID.
   */
  releaseRefusalContinuation?: {
    readonly predecessorAttemptId: string;
    readonly predecessorLaunchId: string;
    readonly fenceRef: string;
    readonly verifyOriginalT1: () => boolean;
  };
  /** Scheduler-owned launch ID used when a lease already reserved lineage. */
  launchId?: string;
  /** Optional dependencies for tests and future orchestration expansion. */
  dependencies?: StartTurnDependencies;
  /** User input submitted for the turn. */
  input: string;
  /** Optional per-turn model override. */
  modelId?: string | null;
  /** Explicit submission preference; omission uses the composed Agent default at admission. */
  reasoningEffort?: z.infer<typeof TurnSchema>['reasoningEffort'];
  /** Optional per-turn Agent profile override. */
  profileId?: string | null;
  /** Provider registry used for readiness evaluation. */
  providerRegistry: ProviderRegistry;
  /** Gateway logical model catalog used for Agent composition. */
  gatewayConfig: GatewayConfig;
  /** Workspace composition applied to the selected Agent. */
  workspaceConfig?: WorkspaceConfig;
  /** Personal preferences applied after Workspace composition. */
  userConfig?: UserConfig;
  /** Request id for the command that accepted the turn. */
  requestId?: string | null;
  /** Scheduler-owned non-secret sandbox binding reference for worker-control auth. */
  sandboxBindingRef?: string;
  /** Exact preparation SessionCompatibilityKey committed to the execution attempt. */
  sessionCompatibilityKey?: string;
  /** Single Thread session plan carried by value from preparation to materialization. */
  sessionPlan?: import('./native-resume-selection.js').ExecutableThreadSessionPlan;
  /** History store for workspace and turn records. */
  store: OrchestratorTurnStore;
  /** Thread id that owns the turn. */
  threadId: string;
  /** Exact actor whose action triggered this turn. */
  triggerActor: ActorRef;
  /** Scheduler-owned turn id when a queue entry already reserved lineage. */
  turnId?: string;
  /** Runtime executor that performs the turn work. */
  turnExecutor: TurnExecutor;
  /** Optional per-request agent override. */
  agentId?: string | null;
  /** Resolved User, Workspace, or Server Agent fallback. */
  defaultAgentId?: string | null;
  /** Scoped Workspace reader factory; its native owner acknowledges setup before launch. */
  agentSetupLedger?: {
    /** Supplies a fresh admitted reader that this setup stage closes before launch. */
    openWorkspaceDb: () => WorkspaceDb;
    /** Existing physical publisher supplied at the already-owned scheduler composition boundary. */
    writer: AgentSetupLedgerWriter;
  };
  /** Available agent manifests. */
  agentManifests: AgentManifest[];
  /** Runtime config snapshot version captured for this turn. */
  configVersion?: number | null;
  /** Materialized workspace roots captured for this turn. */
  workspaceRoots?: MaterializedWorkspaceRoot[];
  /** Optional workspace data source catalog captured for sourceRef-backed roots. */
  workspaceDataSourceCatalog?: TurnStartRuntimeContext['workspaceDataSourceCatalog'];
  /** Optional Workspace MCP server catalog captured for the selected Agent. */
  workspaceMcpServerCatalog?: TurnStartRuntimeContext['workspaceMcpServerCatalog'];
  /** Optional root-id to sourceRef bindings captured for sourceRef-backed roots. */
  workspaceSourceRefs?: TurnStartRuntimeContext['workspaceSourceRefs'];
  /** Host-local working directory selected for worker startup. */
  workspaceCwd?: string | null;
  /** Exact retained-storage choice captured by scheduler admission. */
  workerStorageChoice?: TurnStartRuntimeContext['workerStorageChoice'];
  /** Workspace id that owns the thread. */
  workspaceId: string;
  /**
   * Optional callback after Turn and resolved setup are durable and before executor start.
   *
   * Callers that need a bounded acceptance signal must filter to the exact requested Turn.
   */
  onSubmissionSettled?: () => Promise<void>;
  onMaterialization?: () => void;
  onTurnCreated?: (turn: z.infer<typeof TurnSchema>) => void | Promise<void>;
}

/**
 * Injectable start-turn orchestration dependencies.
 */
export interface StartTurnDependencies {
  /** Resolver used to prove provider profile credentials before turn admission. */
  providerCredentialResolver?: ProviderCredentialResolver;
  /** Agent selector implementation. */
  selectAgent?: (
    defaults: AgentSelectionDefaults,
    override: AgentSelectionOverride,
    manifests: AgentManifest[]
  ) => AgentSelectionResult;
}

/**
 * Handle returned after a turn has been accepted for execution.
 */
export interface TurnHandle {
  /** Model id selected for this turn, if a per-turn override was supplied. */
  modelId: string | null;
  /** Computed readiness for the selected agent at acceptance time. */
  readiness: AgentReadiness;
  /** Created turn record. */
  turn: z.infer<typeof TurnSchema>;
  /** Selected agent manifest. */
  agent: AgentManifest;
  /** Blocking setup diagnostics discovered during resolution. */
  agentSetupDiagnostics: AgentSetupDiagnostic[];
  /** Resolved agent setup for the selected authored config, when available. */
  agentSetup: ResolvedAgentSetup | null;
  /** Durable resolved setup record id, when recorded. */
  agentSetupRecordId: string | null;
}

/**
 * Checks whether one Agent Manifest admits a logical model ID.
 *
 * @param manifest Agent manifest to inspect.
 * @param modelId Requested logical model ID.
 * @returns True when the Manifest admits the requested logical model.
 */
function manifestAllowsModel(manifest: AgentManifest, modelId: string): boolean {
  return (
    manifest.models.allowedLogicalModelIds === 'all' ||
    manifest.models.allowedLogicalModelIds.includes(modelId)
  );
}

/**
 * Ensures an explicitly selected Manifest admits the requested logical model.
 *
 * @param manifest Selected agent manifest.
 * @param modelId Requested model override.
 * @throws TurnStartValidationError when the selected manifest resolves another model.
 */
export function assertAgentManifestSupportsModel(
  manifest: AgentManifest,
  modelId?: string | null
): void {
  if (!modelId || manifestAllowsModel(manifest, modelId)) {
    return;
  }

  throw new TurnStartValidationError(
    'model_not_supported_by_agent',
    `Agent ${manifest.id} does not support model override: ${modelId}.`
  );
}

/**
 * Extracts catalog source references declared by the selected authored agent manifest.
 *
 * @param manifest Selected authored agent manifest.
 * @param workspaceRoots Materialized roots available for this turn.
 * @returns Root-id to sourceRef bindings for matching workspace inputs.
 */
export function workspaceSourceRefsFromAgentManifest(
  manifest: AgentManifest,
  workspaceRoots: MaterializedWorkspaceRoot[]
): Record<string, string> | undefined {
  assertSupportedWorkspaceSourceInputs(manifest);
  const inputs = manifest.workspace?.inputs ?? [];
  if (inputs.length === 0) {
    const attached = workspaceRoots.find(isSuppliedWorkspaceRepositoryRoot);
    return attached ? { [attached.id]: WORKSPACE_REPOSITORY_SOURCE } : undefined;
  }

  const rootIds = new Set(workspaceRoots.map((root) => root.id));
  const sourceRefs: Record<string, string> = {};

  for (const workspaceInput of inputs) {
    const id = typeof workspaceInput.id === 'string' ? workspaceInput.id : null;
    const sourceRef =
      typeof workspaceInput.sourceRef === 'string' ? workspaceInput.sourceRef : null;

    if (id && sourceRef && rootIds.has(id)) {
      sourceRefs[id] = sourceRef;
    }
  }

  return Object.keys(sourceRefs).length > 0 ? sourceRefs : undefined;
}

/**
 * Fails closed before turn creation when a workspace sourceRef cannot resolve.
 *
 * @param sourceRefs Root-id to sourceRef bindings selected for this turn.
 * @param workspaceRoots Materialized roots available for this turn.
 * @param catalog Optional workspace data source catalog.
 * @throws TurnStartValidationError when a matching sourceRef is unavailable.
 */
function assertWorkspaceSourceRefsReady(
  sourceRefs: Record<string, string>,
  workspaceRoots: MaterializedWorkspaceRoot[],
  catalog: StartTurnInput['workspaceDataSourceCatalog']
): void {
  for (const root of workspaceRoots) {
    const sourceRef = sourceRefs[root.id];

    if (!sourceRef) {
      continue;
    }

    if (!catalog) {
      throw new TurnStartValidationError(
        'workspace_data_source_blocked',
        `Workspace data source catalog required for sourceRef: ${sourceRef}`,
        409
      );
    }

    try {
      resolveWorkspaceDataSourceReference({
        access: root.access,
        catalog,
        slotKind: root.access === 'read-write' ? 'worktree' : 'input',
        sourceRef,
      });
    } catch (error) {
      throw new TurnStartValidationError(
        'workspace_data_source_blocked',
        error instanceof Error ? error.message : String(error),
        409
      );
    }
  }
}

/**
 * Starts a turn after resolving the active agent manifest.
 *
 * @param input Turn orchestration input.
 * @returns Accepted turn handle.
 * @throws Error when agent selection fails.
 */
export async function startTurn(input: StartTurnInput): Promise<TurnHandle> {
  input.store.getWorkspace?.(input.workspaceId);
  const defaultAgentId = input.defaultAgentId ?? null;
  const selectedAgentId = input.agentId;
  const override = selectedAgentId ? { agentId: selectedAgentId } : {};
  const selector = input.dependencies?.selectAgent ?? selectAgent;
  const selectedAgent = selector({ defaultAgentId }, override, input.agentManifests);

  if (!('id' in selectedAgent)) {
    throw new Error(selectedAgent.error.message);
  }
  assertAgentManifestSupportsModel(selectedAgent, input.modelId);

  const agentSetupResult = resolveAgentSetup(selectedAgent, {
    supportedRequiredFeatures: readSupportedAgentSetupFeatures(input.turnExecutor.executionBackend),
    gatewayConfig: input.gatewayConfig,
    providerRegistry: input.providerRegistry,
    providerCredentialConfigured: input.providerCredentialConfigured,
    subscriptionAccounts: input.subscriptionAccounts,
    ...(input.profileId !== undefined ? { selectedProfileId: input.profileId } : {}),
    ...(input.modelId !== undefined ? { requestedLogicalModelId: input.modelId } : {}),
    workspaceId: input.workspaceId,
    ...(input.workspaceConfig ? { workspaceConfig: input.workspaceConfig } : {}),
    ...(input.userConfig ? { userConfig: input.userConfig } : {}),
  });

  if (
    agentSetupResult.diagnostics.some(
      (diagnostic) => diagnostic.code === 'agent_setup.conflicting_skill_versions'
    )
  ) {
    throw new TurnStartValidationError(
      'conflict',
      'The composed Agent setup has conflicting exact Skill versions.',
      409
    );
  }
  if (agentSetupResult.diagnostics.length > 0) {
    throw new Error(
      agentSetupResult.diagnostics.map((diagnostic) => diagnostic.message).join('\n')
    );
  }

  if (input.harnessLoginSelection) {
    if (!agentSetupResult.setup) throw new Error('Login selection requires canonical Agent setup.');
    agentSetupResult.setup = applyPreparedHarnessLoginSelection(
      agentSetupResult.setup,
      input.harnessLoginSelection
    );
  }
  const readiness = computeReadiness(selectedAgent);
  if (!isAgentLaunchable(readiness)) {
    throw new TurnStartValidationError(
      'agent_not_ready',
      agentNotReadyMessage(selectedAgent.id, readiness.status),
      409
    );
  }
  const authoredWorkspaceSourceRefs = workspaceSourceRefsFromAgentManifest(
    selectedAgent,
    input.workspaceRoots ?? []
  );
  const workspaceSourceRefs = {
    ...(authoredWorkspaceSourceRefs ?? {}),
    ...(input.workspaceSourceRefs ?? {}),
  };
  assertWorkspaceSourceRefsReady(
    workspaceSourceRefs,
    input.workspaceRoots ?? [],
    input.workspaceDataSourceCatalog
  );
  const existing = input.turnId
    ? input.store
        .listThreadTurns(input.workspaceId, input.threadId)
        .find((candidate) => candidate.id === input.turnId)
    : undefined;
  const existingLineageLaunchId = existing
    ? (input.store.getTurnLineage(existing)?.launchId ?? null)
    : null;
  const validReleaseRefusalContinuation =
    input.releaseRefusalContinuation !== undefined &&
    input.attemptId !== undefined &&
    !!input.launchId &&
    input.releaseRefusalContinuation.fenceRef.startsWith('sandbox-release-refusal:') &&
    input.releaseRefusalContinuation.predecessorAttemptId !== input.attemptId &&
    input.launchId !== input.releaseRefusalContinuation.predecessorLaunchId &&
    existingLineageLaunchId === input.releaseRefusalContinuation.predecessorLaunchId &&
    input.releaseRefusalContinuation.verifyOriginalT1();
  const continuing =
    input.continueRunningWorkerTurn === true &&
    existing?.status === 'running' &&
    input.attemptId !== undefined &&
    !!input.launchId &&
    (input.releaseRefusalContinuation !== undefined
      ? validReleaseRefusalContinuation
      : existingLineageLaunchId === input.launchId);
  if (
    existing &&
    ((!continuing && existing.status !== 'pending') || existing.agentId !== selectedAgent.id)
  )
    throw new TurnStartValidationError(
      'recovery_required',
      'The reserved outcome Turn contradicts worker admission.',
      409
    );
  const reasoningEffort =
    input.reasoningEffort ?? agentSetupResult.setup?.manifest.models.reasoningEffort;
  const turn =
    existing ??
    (await input.store.createTurn(
      input.workspaceId,
      input.threadId,
      input.input,
      input.triggerActor,
      input.configVersion ?? null,
      {
        ...(input.turnId ? { turnId: input.turnId } : {}),
        agentId: selectedAgent.id,
        executorKind: 'worker',
        ...(input.turnExecutor.usesSandboxTurnAdmission ? { status: 'pending' as const } : {}),
        ...(input.commandReceipt ? { commandReceipt: input.commandReceipt } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      }
    ));
  if (existing && !continuing && !input.turnExecutor.usesSandboxTurnAdmission)
    await input.store.updateTurn(turn.id, { status: 'running' });
  let agentSetupRecordId: string | null = null;
  if (continuing) agentSetupRecordId = `ras_${turn.id}`;
  else if (agentSetupResult.setup && input.agentSetupLedger) {
    const workspaceDb = input.agentSetupLedger.openWorkspaceDb();
    try {
      agentSetupRecordId = (
        await input.agentSetupLedger.writer.recordResolvedAgentSetup(workspaceDb, {
          recordId: `ras_${turn.id}`,
          workspaceId: input.workspaceId,
          turnId: turn.id,
          requestId: input.requestId ?? null,
          setup: agentSetupResult.setup,
          createdAt: turn.startedAt ?? new Date().toISOString(),
        })
      ).id;
    } finally {
      workspaceDb.sqlite.close();
    }
  }

  await input.onTurnCreated?.(input.store.getTurnById(turn.id));
  input.assertAgentWorkAvailable?.();
  await input.turnExecutor.startTurn(input.store, turn.id, input.input, {
    ...(input.onMaterialization ? { onMaterialization: input.onMaterialization } : {}),
    ...(input.onSubmissionSettled ? { onSubmissionSettled: input.onSubmissionSettled } : {}),
    ...(input.attemptId ? { attemptId: input.attemptId } : {}),
    ...(input.launchId ? { launchId: input.launchId } : {}),
    ...(agentSetupResult.setup ? { agentSetup: agentSetupResult.setup } : {}),
    ...(input.harnessLoginSelection ? { harnessLoginSelection: input.harnessLoginSelection } : {}),
    requestId: input.requestId ?? null,
    ...(input.sessionCompatibilityKey
      ? { sessionCompatibilityKey: input.sessionCompatibilityKey }
      : {}),
    ...(input.sessionPlan ? { sessionPlan: input.sessionPlan } : {}),
    triggerActor: input.triggerActor,
    ...(input.sandboxBindingRef ? { sandboxBindingRef: input.sandboxBindingRef } : {}),
    ...(input.workspaceDataSourceCatalog
      ? { workspaceDataSourceCatalog: input.workspaceDataSourceCatalog }
      : {}),
    ...(input.workspaceMcpServerCatalog
      ? { workspaceMcpServerCatalog: input.workspaceMcpServerCatalog }
      : {}),
    workspaceRoots: input.workspaceRoots ?? [],
    ...(input.workerStorageChoice ? { workerStorageChoice: input.workerStorageChoice } : {}),
    ...(Object.keys(workspaceSourceRefs).length > 0 ? { workspaceSourceRefs } : {}),
    workspaceCwd: input.workspaceCwd ?? null,
  });

  return {
    modelId: agentSetupResult.setup?.logicalModels.preferredLogicalModelId ?? null,
    readiness,
    turn: input.store.getTurnById(turn.id),
    agent: selectedAgent,
    agentSetup: agentSetupResult.setup,
    agentSetupRecordId,
    agentSetupDiagnostics: agentSetupResult.diagnostics,
  };
}
