import { randomUUID } from 'node:crypto';
import type { CascadeAffectedSummary } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { invalidateWorkspaceMembershipSnapshot } from '../auth/workspace-membership-context.js';
import { assertScopeAdmitted, refuseScope } from '../bootstrap/readiness.js';
import type { FileStorageAdmission } from '../files/file-admission.js';
import { formatCascadeConfirmationRefusal, previewCascadeImpact } from '../history/work-lineage.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { wakeDeletedWorkspaceStorageRemoval } from '../runtime/deleted-workspace-storages.js';
import { listStoragesOfDeletedWorkspacesOffMain } from '../runtime/worker-storage-binding-storage-ops.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { type CoreStorageClient, getCoreStorageClient } from '../storage/core-write-entry.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import {
  fileWorkerRemoveDeletedWorkspace,
  fileWorkerRemoveUnusedDeletionCopies,
  fileWorkerSealWorkspaceDeletionClosure,
} from '../storage/file-worker-client.js';
import type { WorkspaceEdgeEvidence } from '../storage/lifecycle-bindings-workspace.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { coreTarget, nanohostTarget, workspaceTarget } from '../storage/workspace-target.js';
import { notifyVaultEnding } from '../vault/vault-endings.js';
import {
  settleWorkerUsesOffMain,
  workerEndBarrier,
  workspaceWorkerUses,
} from '../vault/vault-stop-wishes.js';
import { remainingBackupIds } from './backup-removal.js';
import { settleInterruptedWorkspaceExports } from './export-service.js';
import type { DeletedWorkspace } from './file-operations.js';
import { readWorkspaceMemberStatusOffMain, throwWorkspaceError } from './workspace-provisioning.js';
import {
  captureWorkspaceBackupOffMain,
  withWorkspacePublisherGate,
} from './workspace-snapshot-service.js';
import {
  type CoreWorkspaceRegistryRecord,
  readCoreWorkspaceRegistryOffMain,
  workspaceStorageOperations,
} from './workspace-storage-operations.js';

async function requireOwnerOrAdminForLifecycle(
  dataRoot: string,
  workspaceId: string,
  caller: StorageCaller,
  ownerUserId: string,
  requireLiveActiveMember: boolean
): Promise<void> {
  if (caller.kind === 'core' || caller.isDeploymentAdministrator) {
    return;
  }
  if (caller.kind !== 'user' || caller.userId !== ownerUserId) {
    throw new OperationError(
      WORKSPACE_ACCESS_DENIED.code,
      WORKSPACE_ACCESS_DENIED.message,
      WORKSPACE_ACCESS_DENIED.status
    );
  }
  if (requireLiveActiveMember) {
    const member = await readWorkspaceMemberStatusOffMain(dataRoot, workspaceId, caller.userId);
    if (member?.status !== 'active') {
      throw new OperationError(
        WORKSPACE_ACCESS_DENIED.code,
        WORKSPACE_ACCESS_DENIED.message,
        WORKSPACE_ACCESS_DENIED.status
      );
    }
  }
}

type ArchiveWait = { readonly turnId: string; readonly deadline: string };
type ArchiveContinuationOptions = {
  readonly fileAdmission?: FileStorageAdmission | undefined;
  readonly signal?: AbortSignal | undefined;
};

// A wakeup is only a hint. The W4 original and current selection decide on every pass.
const waits = new WeakMap<CoreStorageClient, Map<string, () => void>>();

const FIRST_PAUSE_MS = 1_000;
const LONGEST_PAUSE_MS = 5 * 60_000;

/** The current selection decides whether Execution must wait, resume or stop. */
export type WorkspaceArchive = (
  workspaceId: string,
  generation: number,
  state: 'pending' | 'active' | 'archiving',
  registryRevision: number
) => void;

/** The archives and deletions that a running Core has to finish. */
interface UnfinishedWork {
  readonly workspaceArchive?: WorkspaceArchive | undefined;
  readonly shutdown: AbortSignal;
  readonly fileAdmission?: FileStorageAdmission | undefined;
  /** The next attempt of each Workspace that waits for one. */
  readonly next: Map<string, NodeJS.Timeout>;
  /** What runs now, whatever woke it. The file worker and the storage close after it. */
  readonly running: Set<Promise<unknown>>;
}
/** A process that only reads or repairs a Data Root has no entry, and then nothing runs by itself. */
const unfinished = new WeakMap<CoreStorageClient, UnfinishedWork>();

/** Only a decision made under the publisher gate can release a suspended delivery. */
function observeArchive(
  client: CoreStorageClient,
  record: CoreWorkspaceRegistryRecord,
  pending = false
): void {
  const { workspaceId, activeDbGeneration, lifecycleState, registryRevision } = record;
  if (
    activeDbGeneration === null ||
    (lifecycleState !== 'active' && lifecycleState !== 'archiving')
  )
    return;
  unfinished
    .get(client)
    ?.workspaceArchive?.(
      workspaceId,
      activeDbGeneration,
      pending ? 'pending' : lifecycleState,
      registryRevision
    );
}

/** Runs a part of the unfinished work, so that the stop of Core waits for its end. */
async function runUnfinished<T>(client: CoreStorageClient, part: () => Promise<T>): Promise<T> {
  const running = unfinished.get(client)?.running;
  const work = part();
  running?.add(work);
  try {
    return await work;
  } finally {
    running?.delete(work);
  }
}

/**
 * Lets the running Core go on with the archive or the deletion of a Workspace that something
 * interrupted. The registry decides what is left, so an unneeded call changes nothing.
 */
function goOnLater(client: CoreStorageClient, workspaceId: string, pauseMs = FIRST_PAUSE_MS): void {
  const work = unfinished.get(client);
  if (!work || work.shutdown.aborted) return;
  const { shutdown, fileAdmission, next } = work;
  clearTimeout(next.get(workspaceId));
  const run = async () => {
    next.delete(workspaceId);
    const isDone = await goOn(client, workspaceId, { fileAdmission, signal: shutdown });
    // A request can have asked for an earlier attempt meanwhile.
    if (!isDone && !next.has(workspaceId))
      goOnLater(client, workspaceId, Math.min(pauseMs * 2, LONGEST_PAUSE_MS));
  };
  next.set(workspaceId, setTimeout(run, pauseMs).unref());
}

/**
 * Waits for the end of the background work on archives and deletions, before the file worker and the
 * storage close. `shutdown` has aborted before this: then nothing wakes that work again, and what runs
 * begins no further step with files. The next start of Core goes on with the rest.
 */
export async function stopWorkspaceLifecycles(dataRoot: string): Promise<void> {
  // The entry stays, so that also a part that still runs sees the shutdown.
  const work = unfinished.get(getCoreStorageClient(dataRoot));
  if (!work) return;
  for (const timer of work.next.values()) clearTimeout(timer);
  await Promise.allSettled(work.running);
}

/**
 * Does once what is left of the archive or the deletion of one Workspace.
 *
 * @returns Whether a later attempt has nothing to do.
 */
async function goOn(
  client: CoreStorageClient,
  workspaceId: string,
  options: ArchiveContinuationOptions
): Promise<boolean> {
  const { dataRoot } = client;
  const read = async () => {
    // Use the original client here. A timer must never reopen a stopped Data Root.
    const query = { kind: 'registry', workspaceId } as const;
    const { ops } = workspaceStorageOperations;
    const current = await client.read(coreTarget(dataRoot), ops.coreRegistryRead, {
      ...{ caller: CORE_CALLER, query },
    });
    return current.kind === 'registry' ? current.record : null;
  };
  const attempt = async () => {
    if (options.signal?.aborted) return true;
    let record = await read();
    if (record?.lifecycleState === 'active') observeArchive(client, record);
    if (record?.lifecycleState === 'archiving')
      record = await finishArchive(dataRoot, record, CORE_CALLER, options);
    else if (record?.lifecycleState === 'archived' && record.deleteAfter)
      record = await continueArchiveDeletion(dataRoot, record, options);
    if (record?.lifecycleState === 'deleted')
      return !(await settleDeletedWorkspaces(dataRoot, workspaceId)).has(workspaceId);
    // Something still runs: the same wake or the next attempt goes on.
    if (record?.lifecycleState === 'archiving') return waits.get(client)?.has(workspaceId) ?? false;
    return !record?.deleteAfter;
  };
  try {
    // An attempt counts from its turn at the gate: the stop does not wait for others that hold it.
    return await withWorkspacePublisherGate(dataRoot, workspaceId, () =>
      runUnfinished(client, attempt)
    );
  } catch (error) {
    // The next start goes on with what the shutdown cut.
    if (options.signal?.aborted) return true;
    // A Turn that still ends wakes the archive itself.
    if (waits.get(client)?.has(workspaceId)) return true;
    logRedactedErrorCause('workspace_end_is_unfinished', error, { workspaceId });
    return false;
  }
}
function watchDrain(
  dataRoot: string,
  workspaceId: string,
  pending: readonly ArchiveWait[],
  fileAdmission?: FileStorageAdmission
) {
  const client = getCoreStorageClient(dataRoot);
  const active = waits.get(client) ?? new Map<string, () => void>();
  active.get(workspaceId)?.();
  const shutdown = unfinished.get(client)?.shutdown;
  if (!pending.length || shutdown?.aborted) return;
  waits.set(client, active);
  const deadline = pending.reduce((min, p) => Math.min(min, Date.parse(p.deadline)), Infinity);
  function stop() {
    clearTimeout(timer);
    shutdown?.removeEventListener('abort', stop);
    for (const unsubscribe of subscriptions) unsubscribe();
    if (active.get(workspaceId) === stop) active.delete(workspaceId);
  }
  function resume() {
    if (active.get(workspaceId) !== stop) return;
    stop();
    void goOn(client, workspaceId, { fileAdmission, signal: shutdown }).then((isDone) => {
      if (!isDone) goOnLater(client, workspaceId);
    });
  }
  const subscriptions = pending.map(({ turnId }) => client.onTurnStreamGrowth(turnId, resume));
  const timer = setTimeout(
    resume,
    Math.max(1, Math.min(2147483647, deadline - Date.now()))
  ).unref();
  active.set(workspaceId, stop);
  shutdown?.addEventListener('abort', stop, { once: true });
  return resume;
}

/** Archives the Workspace, or gives back its `archiving` record while the archive waits for work. */
async function finishArchive(
  dataRoot: string,
  record: CoreWorkspaceRegistryRecord,
  caller: StorageCaller,
  options?: ArchiveContinuationOptions
) {
  const { workspaceId, registryRevision, activeDbGeneration } = record;
  if (activeDbGeneration === null)
    throw new OperationError(
      'recovery_required',
      'Archiving Workspace has no selected database generation.',
      500
    );
  observeArchive(getCoreStorageClient(dataRoot), record);
  const measured = await measureWorkspaceDrainEvidenceOffMain(
    dataRoot,
    record,
    activeDbGeneration,
    options?.fileAdmission
  );
  if (!measured) return record;
  const { evidence, actorUserId, requestId } = measured;
  const client = getCoreStorageClient(dataRoot);
  const operation = record.deleteAfter
    ? workspaceStorageOperations.ops.lifecycleArchiveForDeletion
    : workspaceStorageOperations.ops.lifecycleArchiveFinish;
  // A Worker may have ended before Vault could record it. Do the write before the freeze.
  // Nothing runs any more, so an end that is still missing is a refusal and not a wait.
  const checkExternal = await requireWorkerEnds(dataRoot, record);
  const w5 = await client.withWorkspaceFreeze(workspaceId, async () => {
    await checkExternal();
    return client.write(coreTarget(dataRoot), operation, {
      caller,
      commit: {
        workspaceId,
        edgeId: 'W5',
        expectedRegistryRevision: registryRevision,
        requestId,
        actorUserId,
        deleteAfter: record.deleteAfter,
        evidence,
      },
    });
  });
  invalidateWorkspaceMembershipSnapshot(dataRoot, workspaceId);
  return w5.value.deleteAfter ? continueArchiveDeletion(dataRoot, w5.value, options) : w5.value;
}

// The selected Workspace is checked again by storage. Its suppliers have separate read views.
async function requireWorkerEnds(dataRoot: string, record: CoreWorkspaceRegistryRecord) {
  const { workspaceId, lifecycleState, deleteAfter } = record;
  const pending =
    lifecycleState === 'archiving'
      ? 'The archive is accepted and not finished yet. OpenKit goes on with it by itself. The same request tells how far it is.'
      : 'OpenKit cannot confirm all Worker ends for this Workspace.';
  const read = async () => {
    try {
      return await workspaceWorkerUses(dataRoot, workspaceId);
    } catch (cause) {
      throw new OperationError('recovery_required', pending, 409, { cause });
    }
  };
  let selected = await read();
  if (selected.uses.length && lifecycleState === 'archiving') {
    try {
      await settleWorkerUsesOffMain(dataRoot, selected.uses);
    } catch (cause) {
      throw new OperationError('recovery_required', pending, 409, { cause });
    }
    selected = await read();
  }
  const check = (uses: typeof selected.uses) =>
    workerEndBarrier(dataRoot, uses, record.activeDbGeneration).catch((cause) => {
      throw new OperationError('recovery_required', pending, 409, { cause });
    });
  const barrier = await check(selected.uses);
  if (barrier !== 'clear') {
    if (lifecycleState === 'archived' && !deleteAfter && barrier === 'unrecorded')
      throw new OperationError(
        'workspace_lifecycle_conflict',
        'Unarchive this Workspace so OpenKit can finish recording stopped Workers. Archive it again before deletion.',
        409
      );
    throw new OperationError('recovery_required', pending, 409);
  }
  return async () => {
    const uses = await selected.external().catch((cause) => {
      throw new OperationError('recovery_required', pending, 409, { cause });
    });
    if ((await check(uses)) !== 'clear')
      throw new OperationError('recovery_required', pending, 409);
  };
}

/** Gives back nothing while a Turn, other work or a Sandbox of the Workspace still runs. */
async function measureWorkspaceDrainEvidenceOffMain(
  dataRoot: string,
  record: { readonly workspaceId: string; readonly registryRevision: number },
  generation: number,
  fileAdmission?: FileStorageAdmission
): Promise<
  { evidence: WorkspaceEdgeEvidence; requestId: string; actorUserId: string } | undefined
> {
  const { workspaceId, registryRevision } = record;
  const client = getCoreStorageClient(dataRoot);
  const wsReadTarget = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  const {
    value: { waiting },
  } = await client.write(wsReadTarget, workspaceStorageOperations.ops.drainWorkspaceWork, {
    workspaceId,
    revision: registryRevision,
    caller: CORE_CALLER,
  });
  const resume = watchDrain(dataRoot, workspaceId, waiting, fileAdmission);
  const { actorUserId, requestId } = await client.read(
    coreTarget(dataRoot),
    workspaceStorageOperations.ops.archiveOriginRead,
    { caller: CORE_CALLER, workspaceId, revision: registryRevision }
  );
  const work = await client.read(wsReadTarget, workspaceStorageOperations.ops.drainWorkCensusRead, {
    workspaceId,
    caller: CORE_CALLER,
  });
  // An executor could finish after the drain write and before the subscription.
  if (waiting.length !== work.cancelling) resume?.();
  if (waiting.length > 0) return undefined;
  let unfinishedHosting = 0;
  assertScopeAdmitted(dataRoot, 'extension', 'nanohost');
  const hostStatus = await readCoreWorkspaceRegistryOffMain(dataRoot, { kind: 'nanohost-status' });
  if (hostStatus.kind !== 'nanohost-status' || hostStatus.status === 'unavailable') {
    throw new OperationError(
      'recovery_required',
      'The archive is accepted and not finished yet, because the records of the Host cannot be read. OpenKit goes on with it by itself.',
      409
    );
  }
  if (hostStatus.status === 'present') {
    const hostDb = nanohostTarget(dataRoot);
    const hosting = await client.read(
      hostDb,
      workspaceStorageOperations.ops.drainHostingCensusRead,
      { workspaceId, generation, caller: CORE_CALLER }
    );
    unfinishedHosting = hosting.unfinishedHosting;
  }
  if (work.unfinishedWork || unfinishedHosting) return undefined;
  return {
    requestId,
    actorUserId,
    evidence: {
      kind: 'drained',
      workspaceId,
      registryRevision,
      generation,
      unfinishedWork: work.unfinishedWork,
      unfinishedHosting,
      databaseClosed: true,
    },
  };
}

/** Answers a failure that no owner explains with what it means for the archive or the deletion. */
function throwUnfinished(error: unknown, message: string): never {
  try {
    throwWorkspaceError(error);
  } catch (known) {
    if (known instanceof OperationError) throw known;
    throw new OperationError('recovery_required', message, 409, { cause: known });
  }
}

type LifecycleRequest = {
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly deleteAfter?: boolean | undefined;
  readonly fileAdmission?: FileStorageAdmission | undefined;
  readonly signal?: AbortSignal | undefined;
};
type ArchiveWorkspaceRequest = LifecycleRequest & {
  readonly modelRole: 'coordinator' | 'worker' | 'other' | null;
  readonly confirmCascadeDigest?: string | undefined;
  readonly readWorkspaceConnectedChannels?:
    | ((workspaceId: string) => Promise<readonly string[] | null>)
    | undefined;
};
async function checkAttempt(
  dataRoot: string,
  input: LifecycleRequest,
  command: 'workspace.archive' | 'workspace.unarchive'
) {
  const { workspaceId, requestId, caller } = input;
  const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, { kind: 'registry', workspaceId });
  if (reg.kind !== 'registry' || !reg.record || caller.kind !== 'user')
    throw new OperationError(
      WORKSPACE_ACCESS_DENIED.code,
      WORKSPACE_ACCESS_DENIED.message,
      WORKSPACE_ACCESS_DENIED.status
    );
  await requireOwnerOrAdminForLifecycle(
    dataRoot,
    workspaceId,
    caller,
    reg.record.ownerUserId,
    reg.record.activeDbGeneration !== null && reg.record.lifecycleState !== 'deleted'
  );
  const attempt = await getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    workspaceStorageOperations.ops.archiveAttemptRead,
    { workspaceId, caller, command, requestId, deleteAfter: !!input.deleteAfter }
  );
  if (attempt.record.lifecycleState === 'restoring')
    throw new OperationError('workspace_lifecycle_conflict', 'Workspace is being restored.', 409);
  return {
    ...attempt,
    record: { ...attempt.record, lifecycleState: attempt.record.lifecycleState },
  };
}

/** Archives one Workspace off-Main through `W4 -> hold/checkpoint -> W5` (`workspace.archive`). */
export async function archiveWorkspaceOffMain(
  dataRoot: string,
  input: ArchiveWorkspaceRequest
): Promise<{
  readonly workspaceId: string;
  readonly deletionPending?: boolean;
  readonly state: 'active' | 'archiving' | 'archived' | 'deleted';
  readonly remainingBackupIds?: string[];
  readonly affected?: CascadeAffectedSummary | undefined;
}> {
  return withWorkspacePublisherGate(dataRoot, input.workspaceId, async () => {
    try {
      const reg = await checkAttempt(dataRoot, input, 'workspace.archive');
      if (reg.replayed)
        return {
          workspaceId: input.workspaceId,
          state: reg.record.lifecycleState,
          ...(reg.record.deleteAfter ? { deletionPending: true } : {}),
          ...(reg.record.lifecycleState === 'deleted'
            ? await remainingBackupIds(dataRoot, input.workspaceId)
            : {}),
        };
      if (reg.record.lifecycleState !== 'active' && reg.record.lifecycleState !== 'archiving') {
        throw new OperationError(
          'workspace_lifecycle_conflict',
          `Workspace in ${reg.record.lifecycleState} state cannot be archived.`,
          409
        );
      }

      const client = getCoreStorageClient(dataRoot);
      const core = coreTarget(dataRoot);
      let currentRecord: CoreWorkspaceRegistryRecord = reg.record;
      let archiveAffected: CascadeAffectedSummary | undefined;

      try {
        if (currentRecord.lifecycleState === 'active') {
          let w4: {
            readonly value: CoreWorkspaceRegistryRecord & {
              readonly affected?: CascadeAffectedSummary | undefined;
            };
          };
          const connectedChannelIds = input.readWorkspaceConnectedChannels
            ? await input.readWorkspaceConnectedChannels(input.workspaceId)
            : null;
          try {
            w4 = await client.withWorkspaceFreeze(input.workspaceId, async () => {
              observeArchive(client, currentRecord, true);
              try {
                const result = await client.write(
                  core,
                  workspaceStorageOperations.ops.lifecycleArchiveCommit,
                  {
                    caller: input.caller,
                    modelRole: input.modelRole,
                    ...(input.confirmCascadeDigest !== undefined
                      ? { confirmCascadeDigest: input.confirmCascadeDigest }
                      : {}),
                    connectedChannelIds,
                    commit: {
                      dataRoot,
                      workspaceId: input.workspaceId,
                      edgeId: 'W4',
                      expectedRegistryRevision: currentRecord.registryRevision,
                      deleteAfter: Boolean(input.deleteAfter),
                      requestId: input.requestId,
                    },
                  }
                );
                observeArchive(client, result.value);
                return result;
              } catch (error) {
                // A lost reply leaves delivery suspended until goOn reads the selected state.
                if (
                  error instanceof StorageOperationRefusalError ||
                  error instanceof OperationError ||
                  (error instanceof ControlStoreWorkerError && error.commit === 'not-committed')
                )
                  observeArchive(client, currentRecord);
                throw error;
              }
            });
          } catch (error) {
            if (
              (error instanceof StorageOperationRefusalError || error instanceof OperationError) &&
              error.code === 'cascade_confirmation_required'
            ) {
              const freshConnectedChannelIds = input.readWorkspaceConnectedChannels
                ? await input.readWorkspaceConnectedChannels(input.workspaceId)
                : null;
              const fresh = await previewCascadeImpact(
                dataRoot,
                { workspaceId: input.workspaceId, action: 'workspace.archive' },
                input.caller,
                input.signal,
                { connectedChannelIds: freshConnectedChannelIds }
              );
              const refusal = formatCascadeConfirmationRefusal({
                action: 'workspace.archive',
                affected: fresh.affected,
                confirmationDigest: fresh.confirmationDigest,
                isModelCaller: input.modelRole !== null,
              });
              throw new OperationError('cascade_confirmation_required', refusal.message, 409, {
                details: refusal.details,
                cause: error,
              });
            }
            throw error;
          }
          currentRecord = w4.value;
          archiveAffected = w4.value.affected;
        }

        if (currentRecord.lifecycleState === 'archiving')
          currentRecord = await finishArchive(dataRoot, currentRecord, input.caller, {
            fileAdmission: input.fileAdmission,
            signal: input.signal,
          });
      } catch (error) {
        if (error instanceof OperationError && error.code === 'cascade_confirmation_required') {
          throw error;
        }
        // A Turn that still ends wakes the archive itself.
        if (!waits.get(client)?.has(input.workspaceId)) goOnLater(client, input.workspaceId);
        if (
          currentRecord.lifecycleState === 'archiving' ||
          (error instanceof ControlStoreWorkerError && error.commit === 'unknown')
        ) {
          await notifyVaultEnding(dataRoot, {
            kind: 'workspace-closed',
            workspaceId: input.workspaceId,
            reason: 'archived',
            outcome: 'unknown',
          });
        }
        throwUnfinished(
          error,
          currentRecord.lifecycleState === 'archiving'
            ? 'The archive is accepted and not finished yet. OpenKit goes on with it by itself. The same request tells how far it is.'
            : 'OpenKit does not know whether the archive is accepted. The same request tells it, and accepts the archive if it is not.'
        );
      }
      if (
        currentRecord.lifecycleState !== 'archiving' &&
        currentRecord.lifecycleState !== 'archived' &&
        currentRecord.lifecycleState !== 'deleted'
      ) {
        throw new OperationError(
          'workspace_lifecycle_conflict',
          'Workspace archive did not reach Archived state.',
          409
        );
      }
      const isArchiving = currentRecord.lifecycleState === 'archiving';
      // A Turn that still ends wakes the archive itself.
      if (isArchiving ? !waits.get(client)?.has(input.workspaceId) : currentRecord.deleteAfter)
        goOnLater(client, input.workspaceId);
      await notifyVaultEnding(dataRoot, {
        kind: 'workspace-closed',
        workspaceId: input.workspaceId,
        reason: currentRecord.lifecycleState === 'deleted' ? 'deleted' : 'archived',
        outcome: isArchiving ? 'unknown' : 'stored',
      });
      return {
        workspaceId: input.workspaceId,
        state: currentRecord.lifecycleState,
        ...(currentRecord.deleteAfter ? { deletionPending: true } : {}),
        ...(currentRecord.lifecycleState === 'deleted'
          ? await remainingBackupIds(dataRoot, input.workspaceId)
          : {}),
        ...(archiveAffected ? { affected: archiveAffected } : {}),
      };
    } catch (error) {
      throwWorkspaceError(error);
    }
  });
}

/** Unarchives one Workspace off-Main through `W9` or `W6` (`workspace.unarchive`). */
export async function unarchiveWorkspaceOffMain(
  dataRoot: string,
  input: Omit<LifecycleRequest, 'deleteAfter'> & {
    readonly publishActiveWorkspace?: ((workspaceId: string) => Promise<void>) | undefined;
  }
): Promise<{
  readonly workspaceId: string;
  readonly state: 'active' | 'archiving' | 'archived' | 'deleted';
}> {
  const publishActivatedWorkspace = async (): Promise<void> => {
    if (!input.publishActiveWorkspace) return;
    try {
      await input.publishActiveWorkspace(input.workspaceId);
    } catch (cause) {
      refuseScope(dataRoot, {
        scope: 'workspace',
        id: input.workspaceId,
        check: 'recovery',
        cause,
      });
      throw new OperationError(
        'recovery_required',
        'Workspace unarchived, but runtime configuration refresh failed; scope is fenced until recovery.',
        409,
        { cause }
      );
    }
  };
  return withWorkspacePublisherGate(dataRoot, input.workspaceId, async () => {
    try {
      const reg = await checkAttempt(dataRoot, input, 'workspace.unarchive');
      if (reg.replayed) {
        if (reg.record.lifecycleState === 'active') {
          goOnLater(getCoreStorageClient(dataRoot), input.workspaceId);
          await publishActivatedWorkspace();
        }
        return { workspaceId: input.workspaceId, state: reg.record.lifecycleState };
      }
      if (reg.record.lifecycleState !== 'archiving' && reg.record.lifecycleState !== 'archived') {
        throw new OperationError(
          'workspace_lifecycle_conflict',
          `Workspace in ${reg.record.lifecycleState} state cannot be unarchived.`,
          409
        );
      }
      const edgeId = reg.record.lifecycleState === 'archiving' ? 'W9' : 'W6';
      const registryRevision = reg.record.registryRevision;
      const client = getCoreStorageClient(dataRoot);
      // W9 may be the first observer of a committed archive whose reply was lost.
      if (edgeId === 'W9') observeArchive(client, reg.record);
      const unarchived = await client.withWorkspaceFreeze(input.workspaceId, () =>
        client.write(coreTarget(dataRoot), workspaceStorageOperations.ops.lifecycleReopen, {
          caller: input.caller,
          commit: {
            dataRoot,
            workspaceId: input.workspaceId,
            edgeId,
            expectedRegistryRevision: registryRevision,
            deleteAfter: false,
            requestId: input.requestId,
          },
        })
      );
      waits.get(client)?.get(input.workspaceId)?.();
      if (unarchived.value.lifecycleState !== 'active') {
        throw new OperationError(
          'workspace_lifecycle_conflict',
          'Workspace unarchive did not reach Active state.',
          409
        );
      }
      observeArchive(client, unarchived.value);
      invalidateWorkspaceMembershipSnapshot(dataRoot, input.workspaceId);
      await publishActivatedWorkspace();
      return { workspaceId: input.workspaceId, state: unarchived.value.lifecycleState };
    } catch (error) {
      if (error instanceof ControlStoreWorkerError && error.commit === 'unknown')
        goOnLater(getCoreStorageClient(dataRoot), input.workspaceId);
      throwWorkspaceError(error);
    }
  });
}

/**
 * Permanently deletes an Archived Workspace off-Main (`workspace.delete`):
 * - Owner or current deployment administrator ONLY (SUP-WS-DELETE-RIGHTS-1222; member -> 403).
 * - Blocks when any legal hold exists in `evidence_bundles` or `workspace_quarantine_records` (RG-A3).
 * - Captures a final verified recovery backup before W8.
 * - Commits W8 (`Archived -> Deleted`) + Vault seal (RG-B5) + idempotent `workspace.delete` receipt + audit atomically.
 * - Refuses the Workspace scope immediately and reaps its Workspace directory on disk.
 */
type DirectDelete = {
  readonly caller: StorageCaller;
  readonly workspaceId: string;
  readonly expectedRegistryRevision: number;
  readonly confirmation: string;
  readonly requestId: string;
  readonly fileAdmission?: FileStorageAdmission | undefined;
  readonly signal?: AbortSignal | undefined;
};
type ArchiveDelete = Omit<DirectDelete, 'confirmation'>;

async function continueArchiveDeletion(
  dataRoot: string,
  record: CoreWorkspaceRegistryRecord,
  options?: ArchiveContinuationOptions
): Promise<CoreWorkspaceRegistryRecord> {
  const { workspaceId, registryRevision } = record;
  try {
    const { caller, requestId } = await getCoreStorageClient(dataRoot).read(
      coreTarget(dataRoot),
      workspaceStorageOperations.ops.deleteOriginRead,
      { workspaceId, revision: registryRevision, caller: CORE_CALLER }
    );
    await deleteUnderGate(
      dataRoot,
      {
        workspaceId,
        requestId,
        caller,
        expectedRegistryRevision: registryRevision,
        fileAdmission: options?.fileAdmission,
        signal: options?.signal,
      },
      true
    );
  } catch (error) {
    // W5 succeeded. Report a pending deletion only when that exact cut is still selected.
    const current = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId,
    });
    if (
      current.kind === 'registry' &&
      current.record?.lifecycleState === 'archived' &&
      current.record.registryRevision === registryRevision &&
      current.record.deleteAfter
    ) {
      console.warn('Workspace deletion remains pending.', workspaceId);
      logRedactedErrorCause('workspace_deletion_is_pending', error, { workspaceId });
      return current.record;
    }
    throw error;
  }
  const result = await readCoreWorkspaceRegistryOffMain(dataRoot, {
    kind: 'registry',
    workspaceId,
  });
  if (result.kind !== 'registry' || result.record?.lifecycleState !== 'deleted')
    throw new OperationError('recovery_required', 'Cannot confirm Workspace deletion.', 409);
  return result.record;
}

export async function deleteWorkspaceOffMain(
  dataRoot: string,
  input: DirectDelete
): Promise<{
  readonly workspaceId: string;
  readonly requestId: string;
  readonly status: 'deleted';
  readonly phase: 'deleted' | 'cleaned';
  readonly recoveryBackupId: string;
  readonly closureId: string;
  readonly retainedStaging: false;
  readonly remainingBackupIds?: string[];
}> {
  if (
    input.confirmation !==
    `permanently-delete-workspace:${input.workspaceId}:${input.expectedRegistryRevision}`
  ) {
    throw new OperationError(
      'invalid_request',
      'Workspace deletion confirmation does not match.',
      400
    );
  }

  return withWorkspacePublisherGate(dataRoot, input.workspaceId, async () => {
    try {
      return await deleteUnderGate(dataRoot, input, false);
    } catch (error) {
      // The deletion can be recorded although its answer was lost. A refusal changed nothing.
      if (!(error instanceof OperationError))
        goOnLater(getCoreStorageClient(dataRoot), input.workspaceId);
      throwUnfinished(
        error,
        'OpenKit does not know whether this Workspace is deleted. The same request tells it, and deletes the Workspace if it is not.'
      );
    }
  });
}

/**
 * Removes the remaining files and databases of deleted Workspaces. One that
 * cannot be removed keeps no other. Core tries again while it runs and whenever it starts, until it has
 * recorded that nothing is left.
 *
 * @returns The Workspaces of which something is left. `'kept'` marks a place that was empty once: what
 *   somebody put there later is not of the Workspace, and Core does not remove it.
 */
async function cleanUpDeletedWorkspaces(
  dataRoot: string,
  victims: readonly DeletedWorkspace[]
): Promise<ReadonlyMap<string, 'unfinished' | 'kept'>> {
  const left = new Map<string, 'unfinished' | 'kept'>();
  if (victims.length === 0) return left;
  const workspaceIds = victims.map(({ workspaceId }) => workspaceId);
  const client = getCoreStorageClient(dataRoot);
  // A large Workspace takes long, so Core begins no removal once it stops.
  const shutdown = unfinished.get(client)?.shutdown;
  const attempt = async (
    what: string,
    removal: Promise<unknown>,
    affected: readonly string[],
    end: 'unfinished' | 'kept' = 'unfinished'
  ) => {
    try {
      await removal;
    } catch (error) {
      console.warn('The cleanup of a deleted Workspace is not finished.', what, error);
      for (const workspaceId of affected) if (!left.has(workspaceId)) left.set(workspaceId, end);
    }
  };
  const core = coreTarget(dataRoot);
  const { goneWorkspacesRead, goneWorkspaceRecord } = workspaceStorageOperations.ops;
  const remove = async (victim: DeletedWorkspace, isGone: boolean) => {
    await fileWorkerRemoveDeletedWorkspace({ ...victim, isGone }, shutdown);
    if (isGone) return;
    const { workspaceId } = victim;
    await client.write(core, goneWorkspaceRecord, { caller: CORE_CALLER, workspaceId });
  };
  const removeAll = async () => {
    const gone = new Set(
      await client.read(core, goneWorkspacesRead, { caller: CORE_CALLER, workspaceIds })
    );
    for (const victim of victims) {
      const { workspaceId } = victim;
      const isGone = gone.has(workspaceId);
      await attempt(
        workspaceId,
        remove(victim, isGone),
        [workspaceId],
        isGone ? 'kept' : undefined
      );
    }
  };
  await attempt('places', removeAll(), workspaceIds);
  return left;
}

/**
 * Wakes the removal of the storages that the Workers of a deleted Workspace used on a Host. It goes
 * on by itself, so the answer to the person only tells whether anything is still there.
 */
async function isEveryStorageGone(dataRoot: string, workspaceId: string): Promise<boolean> {
  try {
    if ((await listStoragesOfDeletedWorkspacesOffMain(dataRoot, workspaceId)).length === 0)
      return true;
  } catch (error) {
    logRedactedErrorCause('deleted_workspace_storages_not_read', error, { workspaceId });
  }
  wakeDeletedWorkspaceStorageRemoval(dataRoot);
  return false;
}

async function deleteUnderGate(
  dataRoot: string,
  input: ArchiveDelete,
  chain: boolean
): Promise<{
  readonly workspaceId: string;
  readonly requestId: string;
  readonly status: 'deleted';
  readonly phase: 'deleted' | 'cleaned';
  readonly recoveryBackupId: string;
  readonly closureId: string;
  readonly retainedStaging: false;
  readonly remainingBackupIds?: string[];
}> {
  try {
    const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: input.workspaceId,
    });
    if (reg.kind !== 'registry' || !reg.record) {
      throw new OperationError(
        WORKSPACE_ACCESS_DENIED.code,
        WORKSPACE_ACCESS_DENIED.message,
        WORKSPACE_ACCESS_DENIED.status
      );
    }
    const isAlreadyDeleted = reg.record.lifecycleState === 'deleted';
    await requireOwnerOrAdminForLifecycle(
      dataRoot,
      input.workspaceId,
      input.caller,
      reg.record.ownerUserId,
      !isAlreadyDeleted
    );
    if (input.caller.kind !== 'user') {
      throw new OperationError(
        WORKSPACE_ACCESS_DENIED.code,
        WORKSPACE_ACCESS_DENIED.message,
        WORKSPACE_ACCESS_DENIED.status
      );
    }
    const deleteCaller = input.caller;
    const client = getCoreStorageClient(dataRoot);
    const core = coreTarget(dataRoot);

    // 1. Early authorized replay lookup BEFORE allocating IDs, entering freeze, or capturing files.
    if (!chain) {
      const attempt = await client.read(core, workspaceStorageOperations.ops.deleteAttemptRead, {
        caller: deleteCaller,
        workspaceId: input.workspaceId,
        expectedRegistryRevision: input.expectedRegistryRevision,
        requestId: input.requestId,
      });
      if (attempt.replayed && attempt.committed) {
        refuseScope(dataRoot, {
          scope: 'workspace',
          id: input.workspaceId,
          check: 'retired',
        });
        invalidateWorkspaceMembershipSnapshot(dataRoot, input.workspaceId);
        await notifyVaultEnding(dataRoot, {
          kind: 'workspace-closed',
          workspaceId: input.workspaceId,
          reason: 'deleted',
          outcome: 'stored',
        });
        const left = await cleanUpDeletedWorkspaces(dataRoot, [
          {
            edge: 'W8',
            dataRoot,
            workspaceId: input.workspaceId,
            retiredGeneration: attempt.committed.retiredGeneration,
            finalBackupId: attempt.committed.recoveryBackupId,
            finalManifestDigest: attempt.committed.finalManifestDigest,
            closureId: attempt.committed.closureId,
            closureDigest: attempt.committed.closureDigest,
          },
        ]);
        if (left.get(input.workspaceId) === 'unfinished') goOnLater(client, input.workspaceId);
        return {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          status: 'deleted',
          phase:
            (await isEveryStorageGone(dataRoot, input.workspaceId)) && left.size === 0
              ? 'cleaned'
              : 'deleted',
          recoveryBackupId: attempt.committed.recoveryBackupId,
          closureId: attempt.committed.closureId,
          retainedStaging: false,
          ...(await remainingBackupIds(dataRoot, input.workspaceId)),
        };
      }
    }

    const personal = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'personal-workspace',
      userId: reg.record.ownerUserId,
    });
    if (personal.kind === 'personal-workspace' && personal.workspaceId === input.workspaceId) {
      throw new OperationError(
        'quick_chat_not_shareable',
        'Personal Workspaces cannot be deleted.',
        409
      );
    }
    if (reg.record.lifecycleState !== 'archived' || reg.record.activeDbGeneration === null) {
      throw new OperationError(
        'workspace_lifecycle_conflict',
        'Workspace must be archived before permanent deletion.',
        409
      );
    }
    if (reg.record.registryRevision !== input.expectedRegistryRevision) {
      throw new OperationError('revision_conflict', 'Workspace revision conflict.', 409);
    }

    // Fail closed if an initialized NanoHost store is unavailable or still holds active hosting.
    assertScopeAdmitted(dataRoot, 'extension', 'nanohost');
    const hostStatus = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'nanohost-status',
    });
    if (hostStatus.kind !== 'nanohost-status' || hostStatus.status === 'unavailable') {
      throw new OperationError(
        'recovery_required',
        'NanoHost extension store is unavailable; Workspace deletion cannot prove storage coverage.',
        409
      );
    }
    if (hostStatus.status === 'present') {
      const hosting = await client.read(
        nanohostTarget(dataRoot),
        workspaceStorageOperations.ops.drainHostingCensusRead,
        {
          workspaceId: input.workspaceId,
          generation: reg.record.activeDbGeneration,
          caller: CORE_CALLER,
        }
      );
      if (hosting.unfinishedHosting > 0) {
        throw new OperationError(
          'workspace_lifecycle_conflict',
          'Workspace still has unfinished hosting participants.',
          409
        );
      }
    }

    // RG-A3: refuse deletion before taking any backup when any active legal hold exists.
    const wsTarget = await workspaceTarget(dataRoot, input.workspaceId, { access: 'read' });
    const holds = await client.read(wsTarget, workspaceStorageOperations.ops.deletionHoldCheck, {
      workspaceId: input.workspaceId,
      caller: CORE_CALLER,
    });
    if (holds.holdRecordIds.length > 0) {
      throw new OperationError(
        'workspace_deletion_blocked',
        'Workspace deletion is blocked by active legal holds.',
        409,
        { details: { holdRecordIds: holds.holdRecordIds } }
      );
    }

    const checkExternal = await requireWorkerEnds(dataRoot, reg.record);
    // 2. One freeze covers the last copy, the closure, W8 and the first removal.
    const deleteInputHash = chain
      ? `sha256:${sha256CanonicalJson({ workspaceId: input.workspaceId, deleteAfter: true })}`
      : sha256CanonicalJson({
          workspaceId: input.workspaceId,
          expectedRegistryRevision: input.expectedRegistryRevision,
        });
    const outcome = await client.withWorkspaceFreeze(
      input.workspaceId,
      async (freeze) => {
        // Re-verify registry inside the freeze; never rely on pre-freeze selection.
        const currentReg = await client.read(
          core,
          workspaceStorageOperations.ops.coreRegistryRead,
          {
            caller: CORE_CALLER,
            query: { kind: 'registry', workspaceId: input.workspaceId },
          }
        );
        if (
          currentReg.kind !== 'registry' ||
          !currentReg.record ||
          currentReg.record.lifecycleState !== 'archived' ||
          currentReg.record.activeDbGeneration === null
        ) {
          throw new OperationError(
            'workspace_lifecycle_conflict',
            'Workspace must remain archived throughout permanent deletion.',
            409
          );
        }
        if (currentReg.record.registryRevision !== input.expectedRegistryRevision) {
          throw new OperationError('revision_conflict', 'Workspace revision conflict.', 409);
        }
        await checkExternal();
        const closedGeneration = currentReg.record.activeDbGeneration;

        // An earlier attempt can have ended after it sealed its copies. This one takes its own.
        await fileWorkerRemoveUnusedDeletionCopies(
          {
            dataRoot,
            workspaceId: input.workspaceId,
            registryRevision: input.expectedRegistryRevision,
          },
          input.signal
        );

        // Allocate fresh independent IDs for this exact frozen cut (never reuse deterministic IDs).
        const recoveryBackupId = allocateEntityId('wsbak');
        const closureId = `wsc_${randomUUID()}`;

        const backupReport = await captureWorkspaceBackupOffMain(dataRoot, {
          caller: CORE_CALLER,
          workspaceId: input.workspaceId,
          backupId: recoveryBackupId,
          purpose: 'final',
          requestBinding: {
            command: chain ? 'workspace.archive' : 'workspace.delete',
            requestId: input.requestId,
            actorId: deleteCaller.userId,
            inputHash: deleteInputHash,
          },
          fileAdmission: input.fileAdmission,
          withinFreeze: freeze,
          signal: input.signal,
        });
        if (!backupReport.capture) {
          throw new OperationError(
            'recovery_required',
            'Workspace backup capture did not return capture metadata.',
            500
          );
        }
        const finalManifestDigest = backupReport.capture.manifestDigest;

        const closureRecords = await client.read(
          core,
          workspaceStorageOperations.ops.deletionClosureRecords,
          { caller: CORE_CALLER, workspaceId: input.workspaceId }
        );
        const { manifestDigest: closureDigest } = await fileWorkerSealWorkspaceDeletionClosure(
          {
            dataRoot,
            workspaceId: input.workspaceId,
            requestId: input.requestId,
            originalOwnerUserId: currentReg.record.ownerUserId,
            sourceRegistryRevision: input.expectedRegistryRevision,
            sourceGeneration: closedGeneration,
            closureId,
            cutoffTimestamp: new Date().toISOString(),
            recoveryBackupId,
            recoveryBackupManifestDigest: finalManifestDigest,
            core: closureRecords,
          },
          input.signal
        );

        await checkExternal();
        let committedBackupId: string = recoveryBackupId;
        let committedManifestDigest = finalManifestDigest;
        let committedClosureId = closureId;
        let committedClosureDigest = closureDigest;
        let committedRetiredGen = closedGeneration;

        try {
          await client.write(
            core,
            chain
              ? workspaceStorageOperations.ops.lifecycleArchiveDelete
              : workspaceStorageOperations.ops.lifecycleDeleteCommit,
            {
              caller: deleteCaller,
              del: {
                dataRoot,
                workspaceId: input.workspaceId,
                expectedRegistryRevision: input.expectedRegistryRevision,
                requestId: input.requestId,
                recoveryBackupId,
                recoveryBackupManifestDigest: finalManifestDigest,
                closureId,
                closureDigest,
                evidence: {
                  kind: 'closed',
                  workspaceId: input.workspaceId,
                  registryRevision: input.expectedRegistryRevision,
                  generation: closedGeneration,
                },
              },
            }
          );
        } catch (error) {
          if (!(error instanceof ControlStoreWorkerError) || error.commit !== 'unknown') {
            throw error;
          }
          // Ordered Core read-back under the SAME freeze for both chained and direct W8 lost replies.
          if (chain) {
            const result = await client.read(
              core,
              workspaceStorageOperations.ops.archiveAttemptRead,
              {
                caller: deleteCaller,
                command: 'workspace.archive',
                workspaceId: input.workspaceId,
                requestId: input.requestId,
                deleteAfter: true,
                cut: {
                  generation: closedGeneration,
                  revision: input.expectedRegistryRevision,
                  recoveryBackupId,
                  closureId,
                },
              }
            );
            if (
              !result.replayed ||
              result.record.lifecycleState !== 'deleted' ||
              result.record.registryRevision !== input.expectedRegistryRevision + 1 ||
              result.record.activeDbGeneration !== null
            ) {
              throw error;
            }
          } else {
            const result = await client.read(
              core,
              workspaceStorageOperations.ops.deleteAttemptRead,
              {
                caller: deleteCaller,
                workspaceId: input.workspaceId,
                expectedRegistryRevision: input.expectedRegistryRevision,
                requestId: input.requestId,
              }
            );
            if (
              !result.replayed ||
              !result.committed ||
              result.record.lifecycleState !== 'deleted' ||
              result.record.activeDbGeneration !== null
            ) {
              throw error;
            }
            committedBackupId = result.committed.recoveryBackupId;
            committedManifestDigest = result.committed.finalManifestDigest;
            committedClosureId = result.committed.closureId;
            committedClosureDigest = result.committed.closureDigest;
            committedRetiredGen = result.committed.retiredGeneration;
          }
        }

        refuseScope(dataRoot, {
          scope: 'workspace',
          id: input.workspaceId,
          check: 'retired',
        });
        invalidateWorkspaceMembershipSnapshot(dataRoot, input.workspaceId);
        await notifyVaultEnding(dataRoot, {
          kind: 'workspace-closed',
          workspaceId: input.workspaceId,
          reason: 'deleted',
          outcome: 'stored',
        });

        // W8 has committed. Reap only the verified retired root off-Main; a cleanup hold leaves it retired for a later attempt.
        const left = await cleanUpDeletedWorkspaces(dataRoot, [
          {
            edge: 'W8',
            dataRoot,
            workspaceId: input.workspaceId,
            retiredGeneration: committedRetiredGen,
            finalBackupId: committedBackupId,
            finalManifestDigest: committedManifestDigest,
            closureId: committedClosureId,
            closureDigest: committedClosureDigest,
          },
        ]);
        if (left.get(input.workspaceId) === 'unfinished') goOnLater(client, input.workspaceId);
        return {
          cleaned: (await isEveryStorageGone(dataRoot, input.workspaceId)) && left.size === 0,
          recoveryBackupId: committedBackupId,
          closureId: committedClosureId,
        };
      },
      { ...(input.signal ? { signal: input.signal } : {}) }
    );

    return {
      workspaceId: input.workspaceId,
      requestId: input.requestId,
      status: 'deleted',
      phase: outcome.cleaned ? 'cleaned' : 'deleted',
      recoveryBackupId: outcome.recoveryBackupId,
      closureId: outcome.closureId,
      retainedStaging: false,
      ...(await remainingBackupIds(dataRoot, input.workspaceId)),
    };
  } catch (error) {
    throwWorkspaceError(error);
  }
}

/**
 * Retires deleted Workspaces, and removes what is left of those whose deletion is recorded exactly.
 *
 * @returns The Workspaces for which a later attempt has something to do.
 */
async function settleDeletedWorkspaces(
  dataRoot: string,
  only?: string
): Promise<ReadonlySet<string>> {
  const answer = await readCoreWorkspaceRegistryOffMain(dataRoot, { kind: 'deleted-victims' });
  if (answer.kind !== 'deleted-victims') return new Set();
  const deleted: DeletedWorkspace[] = [];
  for (const victim of answer.victims) {
    const { workspaceId } = victim;
    if (only && workspaceId !== only) continue;
    refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'retired' });
    invalidateWorkspaceMembershipSnapshot(dataRoot, workspaceId);
    if (victim.kind === 'hold') {
      console.warn(
        'Deleted Workspace lacks a valid terminal original; holding root.',
        victim.workspaceId
      );
      continue;
    }
    deleted.push(
      victim.kind === 'w8'
        ? {
            edge: 'W8',
            dataRoot,
            workspaceId,
            retiredGeneration: victim.retiredGeneration,
            finalBackupId: victim.finalBackupId,
            finalManifestDigest: victim.finalManifestDigest,
            closureId: victim.closureId,
            closureDigest: victim.closureDigest,
          }
        : { edge: 'W3', dataRoot, workspaceId }
    );
  }
  const left = await cleanUpDeletedWorkspaces(dataRoot, deleted);
  wakeDeletedWorkspaceStorageRemoval(dataRoot);
  return new Set([...left].flatMap(([id, end]) => (end === 'unfinished' ? [id] : [])));
}

/**
 * Goes on with every archive and deletion that an earlier process left unfinished. What cannot be
 * finished now is tried again while Core runs, until `shutdown` ends that; without `shutdown` nothing
 * runs by itself.
 */
export async function recoverWorkspaceLifecyclesOffMain(
  dataRoot: string,
  shutdown?: AbortSignal,
  options?: {
    readonly fileAdmission?: FileStorageAdmission | undefined;
    readonly workspaceArchive?: WorkspaceArchive | undefined;
  }
): Promise<void> {
  // The stop can be over before the start comes to this work, and nobody would wait for it then.
  if (shutdown?.aborted) return;
  const client = getCoreStorageClient(dataRoot);
  const fileAdmission = options?.fileAdmission;
  if (shutdown)
    unfinished.set(client, {
      shutdown,
      fileAdmission,
      workspaceArchive: options?.workspaceArchive,
      next: new Map(),
      running: new Set(),
    });
  // The stop can arrive while Core still starts.
  await runUnfinished(client, async () => {
    for (const kind of ['delete-after-list', 'archiving-list'] as const) {
      const answer = await readCoreWorkspaceRegistryOffMain(dataRoot, { kind });
      if (answer.kind !== kind) continue;
      for (const { workspaceId, activeDbGeneration } of answer.records) {
        // Without a selected database only a person can say what this Workspace is.
        if (activeDbGeneration === null) continue;
        // One Workspace that fails keeps no other from its end.
        const isDone = await goOn(client, workspaceId, { fileAdmission, signal: shutdown });
        if (!isDone) goOnLater(client, workspaceId);
      }
    }
    if (shutdown?.aborted) return;
    for (const workspaceId of await settleDeletedWorkspaces(dataRoot))
      goOnLater(client, workspaceId);
    if (!shutdown?.aborted) await settleInterruptedWorkspaceExports(dataRoot);
  });
}
