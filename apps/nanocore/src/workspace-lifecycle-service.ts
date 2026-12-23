import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { invalidateWorkspaceMembershipSnapshot } from './auth/identity-port.js';
import { assertScopeAdmitted, refuseScope } from './bootstrap/readiness.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from './operation-error.js';
import type { FileStorageAdmission } from './storage/artifacts/file-admission.js';
import { ControlStoreWorkerError } from './storage/control-store-worker-error.js';
import { type CoreStorageClient, getCoreStorageClient } from './storage/core-write-entry.js';
import {
  fileWorkerRemoveDeletedWorkspace,
  fileWorkerRemoveSecretsOfWorkspaces,
  fileWorkerRemoveUnusedDeletionCopies,
  fileWorkerSealWorkspaceDeletionClosure,
} from './storage/file-worker-client.js';
import type { DeletedWorkspace } from './storage/file-worker-protocol.js';
import type { WorkspaceEdgeEvidence } from './storage/lifecycle-bindings-workspace.js';
import { CORE_CALLER, type StorageCaller } from './storage/storage-caller.js';
import { coreTarget, nanohostTarget, workspaceTarget } from './storage/workspace-target.js';
import {
  type CoreWorkspaceRegistryRecord,
  readCoreWorkspaceRegistryOffMain,
  workspaceStorageOperations,
} from './storage-operations/workspace.js';
import { remainingBackupIds } from './workspace/backup-removal.js';
import { settleInterruptedWorkspaceExports } from './workspace/export-service.js';
import { readWorkspaceMemberStatusOffMain, throwWorkspaceError } from './workspace-provisioning.js';
import {
  captureWorkspaceBackupOffMain,
  withWorkspacePublisherGate,
} from './workspace-snapshot-service.js';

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
type ArchiveRevision = Pick<CoreWorkspaceRegistryRecord, 'workspaceId' | 'registryRevision'>;
type ArchiveContinuationOptions = {
  readonly fileAdmission?: FileStorageAdmission | undefined;
  readonly signal?: AbortSignal | undefined;
};

// A wakeup is only a hint. The W4 original and current selection decide on every pass.
const waits = new WeakMap<CoreStorageClient, Map<string, () => void>>();
const shutdownSignals = new WeakMap<CoreStorageClient, AbortSignal>();
function watchDrain(
  dataRoot: string,
  record: ArchiveRevision,
  pending: readonly ArchiveWait[],
  fileAdmission?: FileStorageAdmission
) {
  const { workspaceId, registryRevision } = record;
  const client = getCoreStorageClient(dataRoot);
  const active = waits.get(client) ?? new Map<string, () => void>();
  active.get(workspaceId)?.();
  const shutdown = shutdownSignals.get(client);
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
    void withWorkspacePublisherGate(dataRoot, workspaceId, async () => {
      if (shutdown?.aborted) return;
      // Use the original client here. A timer must never reopen a stopped Data Root.
      const current = await client.read(
        coreTarget(dataRoot),
        workspaceStorageOperations.ops.coreRegistryRead,
        { caller: CORE_CALLER, query: { kind: 'registry', workspaceId } }
      );
      if (
        shutdown?.aborted ||
        current.kind !== 'registry' ||
        current.record?.lifecycleState !== 'archiving' ||
        current.record.registryRevision !== registryRevision
      )
        return;
      await finishArchive(dataRoot, current.record, CORE_CALLER, {
        fileAdmission,
        signal: shutdown,
      });
    }).catch((error) => {
      if (!(error instanceof OperationError && error.code === 'workspace_lifecycle_conflict'))
        console.warn('Workspace archive is still pending.', workspaceId);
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
  const { evidence, actorUserId, requestId } = await measureWorkspaceDrainEvidenceOffMain(
    dataRoot,
    record,
    activeDbGeneration,
    options?.fileAdmission
  );
  const client = getCoreStorageClient(dataRoot);
  const operation = record.deleteAfter
    ? workspaceStorageOperations.ops.lifecycleArchiveForDeletion
    : workspaceStorageOperations.ops.lifecycleArchiveFinish;
  const w5 = await client.withWorkspaceFreeze(workspaceId, () =>
    client.write(coreTarget(dataRoot), operation, {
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
    })
  );
  invalidateWorkspaceMembershipSnapshot(dataRoot, workspaceId);
  return w5.value.deleteAfter ? continueArchiveDeletion(dataRoot, w5.value, options) : w5.value;
}

async function measureWorkspaceDrainEvidenceOffMain(
  dataRoot: string,
  record: { readonly workspaceId: string; readonly registryRevision: number },
  generation: number,
  fileAdmission?: FileStorageAdmission
): Promise<{ evidence: WorkspaceEdgeEvidence; requestId: string; actorUserId: string }> {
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
  const resume = watchDrain(dataRoot, record, waiting, fileAdmission);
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
  if (waiting.length > 0)
    throw new OperationError(
      'workspace_lifecycle_conflict',
      'Archive is waiting for an outstanding Turn effect.',
      409
    );
  let unfinishedHosting = 0;
  assertScopeAdmitted(dataRoot, 'extension', 'nanohost');
  const hostStatus = await readCoreWorkspaceRegistryOffMain(dataRoot, { kind: 'nanohost-status' });
  if (hostStatus.kind !== 'nanohost-status' || hostStatus.status === 'unavailable') {
    throw new OperationError(
      'recovery_required',
      'NanoHost extension store is unavailable; Workspace drain cannot be proved.',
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

type LifecycleRequest = {
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly requestId: string;
  readonly deleteAfter?: boolean | undefined;
  readonly fileAdmission?: FileStorageAdmission | undefined;
  readonly signal?: AbortSignal | undefined;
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
  input: LifecycleRequest
): Promise<{
  readonly workspaceId: string;
  readonly deletionPending?: boolean;
  readonly state: 'active' | 'archiving' | 'archived' | 'deleted';
  readonly remainingBackupIds?: string[];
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

      if (currentRecord.lifecycleState === 'active') {
        const w4 = await client.withWorkspaceFreeze(input.workspaceId, () =>
          client.write(core, workspaceStorageOperations.ops.lifecycleArchiveCommit, {
            caller: input.caller,
            commit: {
              dataRoot,
              workspaceId: input.workspaceId,
              edgeId: 'W4',
              expectedRegistryRevision: currentRecord.registryRevision,
              deleteAfter: Boolean(input.deleteAfter),
              requestId: input.requestId,
            },
          })
        );
        currentRecord = w4.value;
      }

      if (currentRecord.lifecycleState === 'archiving')
        currentRecord = await finishArchive(dataRoot, currentRecord, input.caller, {
          fileAdmission: input.fileAdmission,
          signal: input.signal,
        });
      if (
        currentRecord.lifecycleState !== 'archived' &&
        currentRecord.lifecycleState !== 'deleted'
      ) {
        throw new OperationError(
          'workspace_lifecycle_conflict',
          'Workspace archive did not reach Archived state.',
          409
        );
      }
      return {
        workspaceId: input.workspaceId,
        state: currentRecord.lifecycleState,
        ...(currentRecord.deleteAfter ? { deletionPending: true } : {}),
        ...(currentRecord.lifecycleState === 'deleted'
          ? await remainingBackupIds(dataRoot, input.workspaceId)
          : {}),
      };
    } catch (error) {
      throwWorkspaceError(error);
    }
  });
}

/** Unarchives one Workspace off-Main through `W9` or `W6` (`workspace.unarchive`). */
export async function unarchiveWorkspaceOffMain(
  dataRoot: string,
  input: Omit<LifecycleRequest, 'deleteAfter'>
): Promise<{
  readonly workspaceId: string;
  readonly state: 'active' | 'archiving' | 'archived' | 'deleted';
}> {
  return withWorkspacePublisherGate(dataRoot, input.workspaceId, async () => {
    try {
      const reg = await checkAttempt(dataRoot, input, 'workspace.unarchive');
      if (reg.replayed) return { workspaceId: input.workspaceId, state: reg.record.lifecycleState };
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
      invalidateWorkspaceMembershipSnapshot(dataRoot, input.workspaceId);
      return { workspaceId: input.workspaceId, state: unarchived.value.lifecycleState };
    } catch (error) {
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

  return withWorkspacePublisherGate(dataRoot, input.workspaceId, () =>
    deleteUnderGate(dataRoot, input, false)
  );
}

/**
 * Removes the stored secrets of deleted Workspaces and what is left at their places. One that
 * cannot be removed keeps no other. Core tries again whenever it starts, until it has recorded that
 * nothing is left.
 */
async function cleanUpDeletedWorkspaces(
  dataRoot: string,
  victims: readonly DeletedWorkspace[]
): Promise<boolean> {
  if (victims.length === 0) return true;
  let finished = true;
  const attempt = async (what: string, removal: Promise<unknown>) => {
    try {
      await removal;
    } catch (error) {
      console.warn('The cleanup of a deleted Workspace is not finished.', what, error);
      finished = false;
    }
  };
  const workspaceIds = victims.map(({ workspaceId }) => workspaceId);
  await attempt('stored secrets', fileWorkerRemoveSecretsOfWorkspaces(dataRoot, workspaceIds));
  const client = getCoreStorageClient(dataRoot);
  const core = coreTarget(dataRoot);
  const { goneWorkspacesRead, goneWorkspaceRecord } = workspaceStorageOperations.ops;
  const remove = async (victim: DeletedWorkspace, isGone: boolean) => {
    await fileWorkerRemoveDeletedWorkspace({ ...victim, isGone });
    if (isGone) return;
    const { workspaceId } = victim;
    await client.write(core, goneWorkspaceRecord, { caller: CORE_CALLER, workspaceId });
  };
  const removeAll = async () => {
    const gone = new Set(
      await client.read(core, goneWorkspacesRead, { caller: CORE_CALLER, workspaceIds })
    );
    for (const victim of victims)
      await attempt(victim.workspaceId, remove(victim, gone.has(victim.workspaceId)));
  };
  await attempt('places', removeAll());
  return finished;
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
        const cleaned = await cleanUpDeletedWorkspaces(dataRoot, [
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
        return {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          status: 'deleted',
          phase: cleaned ? 'cleaned' : 'deleted',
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

        // W8 has committed. Reap only the verified retired root off-Main; a cleanup hold leaves it retired for boot.
        const cleaned = await cleanUpDeletedWorkspaces(dataRoot, [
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
        return {
          cleaned,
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
 * Boot recovery for interrupted Workspace lifecycle transitions:
 * - Continues pending `Archived (delete_after = 1)` deletions under their original W4 identity.
 * - Settles `Archiving` -> `Archived` (`W5`) after a crash mid-archive.
 * - Retires every `Deleted` Workspace and reaps only verified committed W8/W3 victims off-Main.
 */
export async function recoverWorkspaceLifecyclesOffMain(
  dataRoot: string,
  shutdown?: AbortSignal,
  options?: { readonly fileAdmission?: FileStorageAdmission | undefined }
): Promise<void> {
  if (shutdown) shutdownSignals.set(getCoreStorageClient(dataRoot), shutdown);
  const continuationOptions: ArchiveContinuationOptions = {
    fileAdmission: options?.fileAdmission,
    signal: shutdown,
  };
  const pending = await readCoreWorkspaceRegistryOffMain(dataRoot, { kind: 'delete-after-list' });
  if (pending.kind === 'delete-after-list') {
    for (const record of pending.records) {
      try {
        await withWorkspacePublisherGate(dataRoot, record.workspaceId, () =>
          continueArchiveDeletion(dataRoot, record, continuationOptions)
        );
      } catch {
        // Isolate local failure per Workspace; preserve healthy Workspaces.
      }
    }
  }
  const archiving = await readCoreWorkspaceRegistryOffMain(dataRoot, { kind: 'archiving-list' });
  if (archiving.kind === 'archiving-list') {
    for (const record of archiving.records) {
      if (record.activeDbGeneration === null) continue;
      try {
        await finishArchive(dataRoot, record, CORE_CALLER, continuationOptions);
      } catch {
        // Leave for operator inspection if transition fails.
      }
    }
  }

  const deletedVictims = await readCoreWorkspaceRegistryOffMain(dataRoot, {
    kind: 'deleted-victims',
  });
  if (deletedVictims.kind === 'deleted-victims') {
    const deleted: DeletedWorkspace[] = [];
    for (const victim of deletedVictims.victims) {
      refuseScope(dataRoot, { scope: 'workspace', id: victim.workspaceId, check: 'retired' });
      if (victim.kind === 'hold') {
        console.warn(
          'Deleted Workspace lacks a valid terminal original; holding root.',
          victim.workspaceId
        );
        continue;
      }
      const { workspaceId } = victim;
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
    await cleanUpDeletedWorkspaces(dataRoot, deleted);
  }
  await settleInterruptedWorkspaceExports(dataRoot);
}
