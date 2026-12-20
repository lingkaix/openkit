import type { AdministratorCleanupReadResponse } from '@openkit/app-api-schemas';
import {
  ADMINISTRATOR_CLEANUP_MAX_BYTES,
  ADMINISTRATOR_CLEANUP_MAX_ENTRIES,
  ADMINISTRATOR_CLEANUP_SOURCE_OWNERS,
  AdministratorCleanupItemSchema,
  type AdministratorCleanupRuntimeItem,
} from '@openkit/protocol/retained';
import type { Actor } from '../auth/identity.js';
import {
  DeploymentAdminRequiredError,
  requireAdministratorOperation,
} from '../auth/operation-authorizer.js';
import { OperationError } from '../operation-error.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { StorageResult } from '../storage/core-write-ports.js';
import type { CoreDb } from '../storage/db.js';
import type { AdmittedNanoHostTransportStorage } from '../storage/nanohost-transport-owner.js';
/** Runtime sources in the public contract's stable order; deletion belongs to P12. */
export const runtimeSources = [
  'execution-attempt',
  'backend-session',
  'harness-handle',
  'sandbox-runtime',
  'worker-storage',
] as const;

/** The five runtime sources observed by this reader. */
export type RuntimeSource = (typeof runtimeSources)[number];
/** Public item branches restricted to the runtime sources. */
export type RuntimeCleanupItem = AdministratorCleanupRuntimeItem;
/** Runtime source coverage derived from the shared public contract. */
export type RuntimeSourceCoverage = Omit<
  AdministratorCleanupReadResponse['sources'][number],
  'source'
> & {
  source: RuntimeSource;
};
/** Runtime fragment; the public operation adds its deletion source and complete-response bound. */
export type RuntimeCleanupView = Omit<AdministratorCleanupReadResponse, 'items' | 'sources'> & {
  items: RuntimeCleanupItem[];
  sources: RuntimeSourceCoverage[];
};
/** Trusted invocation inputs, never caller-selected public options. */
export interface ReadRuntimeCleanupViewInput {
  /** Current administrator, Workspace and execution authority. */
  readonly coreDb: CoreDb;
  /** Selected NanoHost owner for all physical observations. */
  readonly nanoHostCleanupOwner?: StorageResult<
    'nanohost',
    Pick<AdmittedNanoHostTransportStorage['owner'], 'readSnapshot'>
  >;
  /** Original authenticated actor, not an ActorRef or retained eligibility result. */
  readonly actor: Actor | undefined;
  /** Trusted observation time; no live Host inspection follows from it. */
  readonly now: Date;
  /** Aggregate runtime item ceiling, within the shared public maximum. */
  readonly maxEntries: number;
  /** Whole-fragment UTF-8 JSON ceiling, within the shared public maximum. */
  readonly maxBytes: number;
}

/**
 * Reads bounded current cleanup observations without opening Workspaces or performing cleanup.
 *
 * @param input Current authority, trusted clock and admitted aggregate budgets.
 * @returns Five-source fragment with explicit unavailable or incomplete coverage.
 * @throws DeploymentAdminRequiredError when current administrator authority is absent.
 * @throws OperationError when authority storage or the Core snapshot is unavailable.
 * @throws RangeError when an internal budget cannot carry the required metadata or exceeds a cap.
 */
export async function readRuntimeCleanupView(
  input: ReadRuntimeCleanupViewInput
): Promise<RuntimeCleanupView> {
  requireCleanupAdministrator(input);
  requireCleanupBudgets(input);
  const params = {
    actor: input.actor,
    observedAt: input.now.toISOString(),
    maxEntries: input.maxEntries,
    maxBytes: input.maxBytes,
  };
  const native = input.nanoHostCleanupOwner;
  try {
    if (native?.state === 'ready' && input.maxEntries > 0) {
      const pair = await native.value.readSnapshot('nanohost.core-cleanup-view', [params]);
      if (pair.state === 'ready') return admitProjection(pair.value);
    }
    const core = await getControlStoreWorkerClient().readCoreSnapshotAtRoot(
      input.coreDb.dataRoot,
      'core.cleanup-view',
      params
    );
    if (core.state !== 'value') throw unavailable(core.state);
    return admitProjection(core.value);
  } finally {
    requireCleanupAdministrator(input);
  }
}

export type CleanupProjectionInput = Pick<
  ReadRuntimeCleanupViewInput,
  'actor' | 'maxEntries' | 'maxBytes'
> & { readonly observedAt: string };
export type CleanupProjection =
  | { kind: 'view'; view: RuntimeCleanupView }
  | { kind: 'denied' | 'unavailable' | 'budget' };

function admitProjection(result: CleanupProjection) {
  if (result.kind === 'denied') throw new DeploymentAdminRequiredError();
  if (result.kind === 'budget')
    throw new RangeError('The runtime cleanup byte budget cannot carry source coverage.');
  if (result.kind === 'view') return result.view;
  throw unavailable(result.kind);
}

/** Checks the existing authority owner without converting a denial into source availability. */
export function requireCleanupAdministrator(input: ReadRuntimeCleanupViewInput): void {
  try {
    requireAdministratorOperation(input.coreDb, input.actor, 'audit.read', input.now);
  } catch (error) {
    if (error instanceof DeploymentAdminRequiredError) throw error;
    throw unavailable(error);
  }
}

/** Keeps raw storage failures private while preserving the operation-level unavailable boundary. */
function unavailable(cause: unknown): OperationError {
  return new OperationError(
    'administrator_cleanup_unavailable',
    'Administrator cleanup authority storage is unavailable.',
    503,
    { cause }
  );
}

/** Rejects internal admission mistakes instead of silently expanding the public work envelope. */
export function requireCleanupBudgets(input: ReadRuntimeCleanupViewInput): void {
  if (
    !Number.isSafeInteger(input.maxEntries) ||
    input.maxEntries < 0 ||
    input.maxEntries > ADMINISTRATOR_CLEANUP_MAX_ENTRIES ||
    !Number.isSafeInteger(input.maxBytes) ||
    input.maxBytes <= 0 ||
    input.maxBytes > ADMINISTRATOR_CLEANUP_MAX_BYTES
  ) {
    throw new RangeError('Runtime cleanup budgets exceed their admitted bounds.');
  }
}

/** Unknown evidence reasons are shared contract values, not new cleanup states. */
type UnknownProofReason = Extract<RuntimeCleanupItem['evidence'], { kind: 'unknown' }>['reason'];
/** Private qualified Epoch observation; neither witnesses nor this comparison are public authority. */
export interface EpochObservation {
  readonly relation: 'same' | 'different' | 'unknown';
  readonly reason: UnknownProofReason;
}

/** Selects only the shared closed branch's target, owner state and source-defined proof facts. */
export function projectCleanupItem(
  epoch: EpochObservation | undefined,
  source: RuntimeSource,
  row: Record<string, unknown>,
  observedAt: string
): RuntimeCleanupItem {
  const sourceOwner = ADMINISTRATOR_CLEANUP_SOURCE_OWNERS[source];
  let target: Record<string, unknown>;
  let state: Record<string, unknown>;
  let reason: UnknownProofReason = 'missing';
  let recordedAt: unknown;
  switch (source) {
    case 'execution-attempt':
      target = {
        kind: source,
        attemptId: row.attempt_id,
        workspaceId: row.workspace_id,
        threadId: row.thread_id,
        turnId: row.turn_id,
        launchId: row.launch_id,
      };
      state = { phase: row.phase, disposition: row.disposition };
      if (row.disposition === 'unknown') reason = 'unavailable';
      break;
    case 'backend-session': {
      if (!epoch) throw new Error('Missing cleanup Epoch observation.');
      target = {
        kind: source,
        attemptId: row.attempt_id,
        workspaceId: row.workspace_id,
        threadId: row.thread_id,
        turnId: row.turn_id,
        launchId: row.launch_id,
      };
      state = {
        state: row.state,
        workspaceHandoffState: row.workspace_handoff_state,
        physicalCleanedAt: row.physical_cleaned_at,
        physicalEpochRelation: epoch.relation,
      };
      const cleaned = row.state === 'physical-cleaned' || row.state === 'cleaned';
      if (cleaned && typeof row.physical_cleaned_at === 'string') {
        // This immutable backend receipt remains a physical observation, not a product barrier.
        recordedAt = row.physical_cleaned_at;
      } else if (cleaned || row.physical_cleaned_at !== null) {
        reason = 'contradictory';
      } else if (epoch.relation === 'unknown') {
        reason = epoch.reason;
      } else if (epoch.relation === 'different') {
        reason = 'stale';
      }
      break;
    }
    case 'harness-handle':
      target = {
        kind: source,
        harnessHandleId: row.harness_handle_id,
        launchId: row.launch_id,
        workspaceId: row.workspace_id,
        threadId: row.thread_id,
      };
      state = {
        participantState: row.participant_state,
        turnOccupied: row.occupied_turn_id !== null,
        cleanupState: row.cleanup_state,
      };
      if (row.cleanup_state === 'unknown') reason = 'unavailable';
      // updated_at dates a row transition; it is not a separate session.close proof timestamp.
      break;
    case 'sandbox-runtime': {
      if (!epoch) throw new Error('Missing cleanup Epoch observation.');
      target = {
        kind: source,
        sandboxRuntimeId: row.sandbox_runtime_id,
        runtimeTargetId: row.runtime_target_id,
      };
      state = {
        lifecycleState: row.lifecycle_state,
        healthState: row.health_state,
        drainState: row.drain_state,
        cleanupState: row.cleanup_state,
        physicalEpochRelation: epoch.relation,
      };
      if (epoch.relation === 'unknown') reason = epoch.reason;
      else if (epoch.relation === 'different') reason = 'stale';
      else if (row.cleanup_state === 'unknown' || row.lifecycle_state === 'lost')
        reason = 'unavailable';
      // A comparison labels stored lineage; it does not synthesize a Sandbox cleanup receipt.
      break;
    }
    case 'worker-storage':
      target = {
        kind: source,
        storageRef: row.storage_ref,
        workspaceId: row.workspace_id,
        runtimeTargetId: row.runtime_target_id,
      };
      state = { state: row.state, revision: row.revision, purgedAt: row.purged_at };
      if (row.state === 'purged' && typeof row.purged_at === 'string' && row.unattached === 1) {
        recordedAt = row.purged_at;
      } else if (row.state === 'purged' || row.purged_at !== null) {
        reason = 'contradictory';
      } else if (row.state === 'unknown') reason = 'unavailable';
      break;
  }
  return AdministratorCleanupItemSchema.parse({
    source,
    sourceOwner,
    target,
    state,
    sourceUpdatedAt: row.updated_at,
    observedAt,
    evidence:
      recordedAt === undefined
        ? { kind: 'unknown', reason }
        : { kind: 'recorded', recordedAt, reference: target },
    nextInspection: { kind: 'source-record', sourceOwner, target },
  }) as RuntimeCleanupItem;
}
