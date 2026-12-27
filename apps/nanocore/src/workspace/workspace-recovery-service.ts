import { isDeepStrictEqual } from 'node:util';
import type { WorkspaceRecoveryReport, WorkspaceSnapshotSelection } from '@openkit/app-api-schemas';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type {
  WorkspaceRestoreKnowledgeSchemaChange,
  WorkspaceRestoreVault,
  WorkspaceRetirementResponseSchema,
} from '@openkit/protocol/retained';
import type { z } from 'zod';
import {
  refuseScope,
  type ScopeAdmissionFailure,
  scopeAuthorityFailure,
  settleWorkspaceRecoveryScope,
} from '../bootstrap/readiness.js';
import type { FileStorageAdmission } from '../files/file-admission.js';
import { OperationError } from '../operation-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  fileWorkerFindWorkspaceDamage,
  fileWorkerInspectAndReverseWorkspaceRestore,
  fileWorkerListWorkspaceRestoreSlots,
  fileWorkerRetireWorkspaceRestoreSlot,
  fileWorkerVerifyKeptWorkspace,
  fileWorkerVerifyWorkspaceBackup,
} from '../storage/file-worker-client.js';
import type { UserStorageCaller } from '../storage/storage-caller.js';
import { coreTarget } from '../storage/workspace-target.js';
import {
  type WorkspaceRestoreCanonicalChoice,
  workspaceStorageOperations,
} from '../storage-operations/workspace.js';
import { withWorkspaceMembershipGate } from './workspace-provisioning.js';
import {
  admitReturned,
  keptWorkspaceOf,
  openRestored,
  placeRestore,
  type ReloadRestoredWorkspace,
  type RestoreAdmission,
  recheckRestore,
  restoreBudget,
  restorePrincipal,
  reverseRestore,
} from './workspace-restore-steps.js';
import {
  buildSnapshotReport,
  mapBackupWorkerError,
  requireAdministratorCaller,
  withWorkspacePublisherGate,
} from './workspace-snapshot-service.js';

/** How a person deals with a restore that stopped, or with a Workspace that Core cannot trust. */

interface RecoveryInput extends RestoreAdmission {
  readonly workspaceId: string;
  readonly selection: WorkspaceSnapshotSelection;
  readonly w7Revision?: number | undefined;
  readonly actorUserId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Exact attempt-pinned recovery input (never translated back to a bare selection). */
export interface ExactRecoveryAttemptInput extends RestoreAdmission {
  readonly workspaceId: string;
  readonly restoreOriginalKey: string;
  readonly w7Revision: number;
  readonly requestId: string;
  readonly signal?: AbortSignal | undefined;
}

/** Fresh choice reconstruction callback run under exclusion before continuing a stopped restore. */
export type ReconstructFreshRestoreChoice = (context: {
  readonly workspaceId: string;
  readonly backupId: string;
  readonly fromGeneration: number;
  readonly fromRevision: number;
  readonly acceptDamagedState?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}) => Promise<WorkspaceRestoreCanonicalChoice>;

type Restore = Awaited<ReturnType<typeof readRestore>>;

/** Reads what Core recorded about the restore that a person selected or pinned by exact attempt key. */
async function readRestore(
  dataRoot: string,
  input: RestoreAdmission & {
    readonly workspaceId: string;
    readonly selection?: WorkspaceSnapshotSelection | undefined;
    readonly w7Revision?: number | undefined;
    readonly actorUserId?: string | undefined;
    readonly restoreOriginalKey?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  }
) {
  const { workspaceId, selection, w7Revision, actorUserId, restoreOriginalKey, signal } = input;
  const { record, w7, w1, w2, isLatest, stoppedRequestId, pendingVaultConfirmation } =
    await getCoreStorageClient(dataRoot).read(
      coreTarget(dataRoot),
      workspaceStorageOperations.ops.restoreOriginalLookup,
      {
        ...restorePrincipal(input),
        query: {
          workspaceId,
          ...(selection !== undefined ? { selection } : {}),
          ...(w7Revision !== undefined ? { w7Revision } : {}),
          ...(actorUserId !== undefined ? { actorUserId } : {}),
          ...(restoreOriginalKey !== undefined ? { restoreOriginalKey } : {}),
        },
      },
      { signal }
    );
  if (!record) throw new OperationError('not_found', 'There is no such Workspace.', 404);
  if (!w7)
    throw new OperationError(
      'not_found',
      stoppedRequestId
        ? `No restore of this Workspace has this request or backup. The restore that is stopped has the request ${stoppedRequestId}.`
        : 'No restore of this Workspace has this request or backup, and no restore of it is stopped.',
      404
    );
  // Core closes a Workspace after a committed restore only for that restore, which is the last one.
  const failure =
    isLatest && record.lifecycleState !== 'restoring'
      ? recoveryFailure(dataRoot, workspaceId)
      : undefined;
  return { record, w7, w1, w2, isLatest, pendingVaultConfirmation, failure };
}

/**
 * Reads the restore that a request to finish or abandon it means. The first attempt binds the request
 * to that exact `(workspaceId, restoreOriginalKey, w7Revision)` before anything changes, while
 * keeping the acting administrator's `(caller.userId, requestId)` separate. (A-PRT-104)
 */
async function bindRestore(
  dataRoot: string,
  input: RestoreAdmission & {
    readonly workspaceId: string;
    readonly selection?: WorkspaceSnapshotSelection | undefined;
    readonly restoreOriginalKey?: string | undefined;
    readonly w7Revision?: number | undefined;
    readonly actorUserId?: string | undefined;
    readonly requestId: string;
    readonly signal?: AbortSignal | undefined;
  },
  operation:
    | typeof workspaceStorageOperations.ops.recoveryFinishRequest
    | typeof workspaceStorageOperations.ops.recoveryAbandonRequest
) {
  const client = getCoreStorageClient(dataRoot);
  const core = coreTarget(dataRoot);
  const { workspaceId, selection, restoreOriginalKey, w7Revision, requestId, signal } = input;
  const exactPinned = restoreOriginalKey !== undefined && w7Revision !== undefined;
  const replayProbe = exactPinned
    ? { ...restorePrincipal(input), workspaceId, requestId, restoreOriginalKey, w7Revision }
    : {
        ...restorePrincipal(input),
        workspaceId,
        selection,
        requestId,
        restoreOriginalKey: 'not-read-yet',
        w7Revision: 1,
      };
  const earlier = await client.findReplay(core, operation, replayProbe, { signal });
  const restore = earlier
    ? await readRestore(dataRoot, {
        ...restorePrincipal(input),
        recheck: input.recheck,
        workspaceId,
        restoreOriginalKey: earlier.value.restoreOriginalKey,
        w7Revision: earlier.value.w7Revision,
        signal,
      })
    : await readRestore(dataRoot, input);
  // A repeated action can still move files. Check the exact slot again under exclusion.
  const { unreadable } = await inspectKnownSlot(
    dataRoot,
    workspaceId,
    restore.w7.toRevision,
    signal
  );
  if (unreadable)
    throw new OperationError(
      'recovery_required',
      'The restore slot cannot be inspected. Everything is kept.',
      409
    );
  if (earlier) return restore;
  await input.recheck();
  await client.write(core, operation, {
    ...restorePrincipal(input),
    workspaceId,
    ...(exactPinned ? {} : { selection }),
    requestId,
    restoreOriginalKey: restore.w7.originalKey,
    w7Revision: restore.w7.toRevision,
  });
  return restore;
}

function recoveryFailure(dataRoot: string, workspaceId: string): ScopeAdmissionFailure | undefined {
  const failure = scopeAuthorityFailure(dataRoot, 'workspace', workspaceId);
  return failure?.check === 'recovery' ? failure : undefined;
}

function report(
  command: WorkspaceRecoveryReport['command'],
  { record }: Pick<Restore, 'record'>,
  selection: WorkspaceSnapshotSelection,
  state: Pick<WorkspaceRecoveryReport, 'disposition' | 'nextAction' | 'reason'>
): WorkspaceRecoveryReport {
  return {
    command,
    workspaceId: record.workspaceId,
    currentRevision: record.registryRevision,
    selection,
    droppedSourceMemberIds: [],
    restrictedRecovery: false,
    ...state,
  };
}

/** Tells whether the selected restore is done, undone or stopped, and why. It changes nothing. */
export async function inspectWorkspaceRecovery(
  dataRoot: string,
  input: RecoveryInput
): Promise<WorkspaceRecoveryReport> {
  requireAdministratorCaller(input.caller);
  // A restore that still runs holds this gate, so nothing here is stopped only because it is slow.
  return withWorkspacePublisherGate(dataRoot, input.workspaceId, async () => {
    try {
      const restore = await readRestore(dataRoot, input);
      const description = await describe(dataRoot, input, restore);
      await input.recheck();
      const current = await readRestore(dataRoot, input);
      if (!isDeepStrictEqual(current, restore))
        throw new OperationError('conflict', 'The restore changed during inspection.', 409);
      return report('inspect', restore, input.selection, description);
    } catch (error) {
      mapBackupWorkerError(error);
    }
  });
}

async function inspectKnownSlot(
  dataRoot: string,
  workspaceId: string,
  w7Revision: number,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const slots = await fileWorkerListWorkspaceRestoreSlots({ dataRoot }, signal);
  const slot = slots.find(
    (entry) => entry.workspaceId === workspaceId && entry.w7Revision === w7Revision
  );
  return { slot, unreadable: slot?.hasCandidate === null || slot?.hasPredecessor === null };
}

async function describe(
  dataRoot: string,
  { workspaceId, signal }: RecoveryInput,
  restore: Restore
): Promise<Pick<WorkspaceRecoveryReport, 'disposition' | 'nextAction' | 'reason'>> {
  const { record, w7, w1, w2, isLatest, pendingVaultConfirmation, failure } = restore;
  const { slot, unreadable } = await inspectKnownSlot(dataRoot, workspaceId, w7.toRevision, signal);
  if (unreadable)
    return {
      disposition: 'quarantined',
      nextAction: 'inspect',
      reason:
        'Core cannot inspect the restore slot. Everything is kept. Repair the storage and inspect again.',
    };
  if (w1) {
    if (!failure) {
      if (record.lifecycleState === 'restoring') {
        return {
          disposition: 'quarantined',
          nextAction: 'inspect',
          reason:
            'Core recorded a completed restore for this attempt, but the Workspace is currently restoring another attempt. Inspect the active restore separately.',
        };
      }
      if (pendingVaultConfirmation) {
        return {
          disposition: 'restored',
          nextAction: 'inspect',
          reason: `The backup is in place, but credential changes after ${pendingVaultConfirmation.backupStartedAt} require confirmation before Vault permissions can be granted again.`,
        };
      }
      if (!isLatest || record.activeDbGeneration !== w1.toGeneration) {
        return {
          disposition: 'restored',
          nextAction: 'none',
          reason: `This restore completed for generation ${w1.toGeneration}; the Workspace is now on generation ${record.activeDbGeneration ?? 'none'} (${record.lifecycleState}).`,
        };
      }
      return { disposition: 'restored', nextAction: 'none' };
    }
    try {
      if (slot?.hasPredecessor)
        await fileWorkerVerifyKeptWorkspace(
          { dataRoot, workspaceId, kept: keptWorkspaceOf(restore) },
          signal
        );
    } catch (error) {
      signal?.throwIfAborted();
      console.warn('The state that a restore replaced cannot be removed.', error);
      return {
        disposition: 'quarantined',
        nextAction: 'inspect',
        reason:
          'The backup is in place, but Core cannot verify the copy that it kept of the replaced Workspace. Everything is kept, and the Workspace stays closed. Repair the storage, and inspect the restore again.',
      };
    }
    return {
      disposition: 'pending',
      nextAction: 'finish',
      reason:
        'The backup is in place, but Core could not remove the replaced state or load the configuration. The Workspace stays closed until the restore is finished.',
    };
  }
  if (w2)
    return failure
      ? {
          disposition: 'pending',
          nextAction: 'abandon',
          reason:
            'The restore was undone and the Workspace is as it was, but Core could not remove the copy that the restore made. The Workspace stays closed until the restore is abandoned.',
        }
      : { disposition: 'abandoned', nextAction: 'none' };
  requireStopped(restore);

  try {
    await fileWorkerInspectAndReverseWorkspaceRestore(
      {
        dataRoot,
        workspaceId,
        w7Revision: w7.toRevision,
        predecessorGeneration: w7.fromGeneration,
        candidateGeneration: w7.fromGeneration + 1,
        inspectOnly: true,
      },
      signal
    );
  } catch (error) {
    signal?.throwIfAborted();
    console.warn('The files of a stopped restore cannot be told apart.', error);
    return {
      disposition: 'quarantined',
      nextAction: 'inspect',
      reason:
        'The restore stopped, and Core cannot read its files or tell which ones belong to the Workspace. Everything is kept. Repair the storage, and inspect the restore again.',
    };
  }
  try {
    await verifyKeptAndSourceBackup(dataRoot, restore, workspaceId, signal);
  } catch (error) {
    console.warn('A stopped restore cannot be finished.', error);
    return {
      disposition: 'pending',
      nextAction: 'abandon',
      reason:
        'The restore stopped before the backup was in use. It cannot be finished, because the backup or the kept copy of the Workspace cannot be verified. Abandon it, and the Workspace is as it was before.',
    };
  }
  return {
    disposition: 'pending',
    nextAction: 'finish',
    reason:
      'The restore stopped before the backup was in use. Finish it to use the backup, or abandon it to have the Workspace as it was before.',
  };
}

/** The selected restore has neither a result nor an end, so the Workspace must still be in it. */
function requireStopped({ record, w7 }: Restore): void {
  if (record.lifecycleState !== 'restoring' || record.registryRevision !== w7.toRevision)
    throw new OperationError(
      'recovery_required',
      'Core recorded no result of this restore, and the Workspace is not in it any more.',
      409
    );
}

/** Verifies kept predecessor and source backup seals BEFORE moving any restore slot files. */
async function verifyKeptAndSourceBackup(
  dataRoot: string,
  { w7 }: Restore,
  workspaceId: string,
  signal: AbortSignal | undefined
) {
  const { request, sourceBackupId: backupId, preservationBackupId } = w7;
  if (!request || !backupId || !preservationBackupId)
    throw new OperationError(
      'recovery_required',
      'Core cannot verify what it kept when this restore started. Abandon the restore.',
      409
    );
  const baseCommand = {
    workspaceId,
    backupId,
    acknowledgeLostSafety: true as const,
    ...(request.acceptDamagedState ? { acceptDamagedState: request.acceptDamagedState } : {}),
  };
  const { manifestDigest: preservationManifestDigest } = await fileWorkerVerifyKeptWorkspace(
    { dataRoot, workspaceId, kept: keptWorkspaceOf({ w7 }) },
    signal
  );
  const verified = await fileWorkerVerifyWorkspaceBackup(
    { dataRoot, workspaceId, backupId, expectedPurposes: ['backup', 'preservation'] },
    signal
  );
  if (verified.manifestDigest !== request.sourceManifestDigest) {
    throw new OperationError(
      'recovery_required',
      'The backup is not the one that this restore started with. Abandon the restore.',
      409
    );
  }
  return {
    request,
    backupId,
    preservationBackupId,
    preservationManifestDigest,
    baseCommand,
    verified,
  };
}

/** Verifies fresh choice proof under exclusion after the kept predecessor is back at its live place. */
async function verifyFinishableChoice(
  { w7 }: Restore,
  workspaceId: string,
  sealed: Awaited<ReturnType<typeof verifyKeptAndSourceBackup>>,
  signal: AbortSignal | undefined,
  options: {
    readonly requireFreshChoiceProof: boolean;
    readonly reconstructFreshChoice?: ReconstructFreshRestoreChoice | undefined;
  }
) {
  const {
    request,
    backupId,
    preservationBackupId,
    preservationManifestDigest,
    baseCommand,
    verified,
  } = sealed;
  const legacyHash = sha256CanonicalJson(baseCommand);
  const isLegacyChoiceLess = request.inputHash === legacyHash;
  if (options.requireFreshChoiceProof && isLegacyChoiceLess) {
    throw new OperationError(
      'recovery_required',
      'This stopped restore has no confirmed choice fingerprint; abandon it and start a fresh reviewed restore.',
      409,
      { details: { reason: 'restore_choice_unverified' } }
    );
  }
  if (!isLegacyChoiceLess || options.requireFreshChoiceProof) {
    if (!options.reconstructFreshChoice || w7.fromRevision === null) {
      throw new OperationError(
        'recovery_required',
        'Fresh choice verification is unavailable for this stopped restore; abandon it and start a new review.',
        409,
        { details: { reason: 'restore_reverification_unavailable' } }
      );
    }
    const freshChoice = await options.reconstructFreshChoice({
      workspaceId,
      backupId,
      fromGeneration: w7.fromGeneration,
      fromRevision: w7.fromRevision,
      acceptDamagedState: request.acceptDamagedState,
      signal,
    });
    const command = { ...baseCommand, confirmedChoice: freshChoice } as const;
    if (sha256CanonicalJson(command) !== request.inputHash) {
      throw new OperationError(
        'conflict',
        'Workspace state, access, or coverage changed since this restore was admitted. Abandon it and review fresh evidence.',
        409,
        { details: { reason: 'restore_choice_changed' } }
      );
    }
    return {
      ...request,
      preservationManifestDigest,
      command,
      preservationBackupId,
      verified,
    };
  }
  return {
    ...request,
    preservationManifestDigest,
    command: baseCommand,
    preservationBackupId,
    verified,
  };
}

/** Core finish implementation shared by selection-based recovery and exact attempt-pinned writes. */
async function executeFinishRecovery(
  dataRoot: string,
  input: RestoreAdmission & {
    readonly workspaceId: string;
    readonly selection?: WorkspaceSnapshotSelection | undefined;
    readonly restoreOriginalKey?: string | undefined;
    readonly w7Revision?: number | undefined;
    readonly actorUserId?: string | undefined;
    readonly requestId: string;
    readonly requireFreshChoiceProof: boolean;
    readonly reconstructFreshChoice?: ReconstructFreshRestoreChoice | undefined;
    readonly fileAdmission?: FileStorageAdmission | undefined;
    readonly reloadRecoveredWorkspace?: ReloadRestoredWorkspace | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly report: WorkspaceRecoveryReport; readonly restore: Restore }> {
  requireAdministratorCaller(input.caller);
  const { workspaceId, requestId, signal } = input;
  return withWorkspacePublisherGate(dataRoot, workspaceId, async () => {
    try {
      return await getCoreStorageClient(dataRoot).withWorkspaceFreeze(
        workspaceId,
        async () => {
          let restore = await bindRestore(
            dataRoot,
            input,
            workspaceStorageOperations.ops.recoveryFinishRequest
          );
          const again = {
            ...restorePrincipal(input),
            recheck: input.recheck,
            workspaceId,
            restoreOriginalKey: restore.w7.originalKey,
            w7Revision: restore.w7.toRevision,
            signal: undefined,
          };
          if (restore.w2)
            throw new OperationError(
              'workspace_lifecycle_conflict',
              'This restore was abandoned. Start a new restore from the backup.',
              409
            );
          let made: Pick<WorkspaceRecoveryReport, 'capture'> = {};
          // Resolve completed outcomes FIRST (never require fresh preview/replacement if W1 already committed).
          if (!restore.w1) {
            requireStopped(restore);
            const { fromGeneration: predecessorGeneration, toRevision: w7Revision } = restore.w7;
            const slot = { dataRoot, workspaceId, w7Revision };
            const budget = restoreBudget(undefined, signal);
            // 1. Verify kept predecessor and source backup seals BEFORE moving any files in the restore slot (A-FLT-64).
            const sealed = await verifyKeptAndSourceBackup(dataRoot, restore, workspaceId, signal);
            // 2. Reverse any partial candidate stage so the kept predecessor is in place for fresh choice verification.
            await recheckRestore(dataRoot, input);
            await fileWorkerInspectAndReverseWorkspaceRestore({
              ...slot,
              predecessorGeneration,
              candidateGeneration: predecessorGeneration + 1,
            });
            await fileWorkerRetireWorkspaceRestoreSlot({ ...slot, victim: 'candidate' });
            // 3. Reconstruct fresh choice & authority facts under exclusion and verify against W7 inputHash.
            const known = await verifyFinishableChoice(restore, workspaceId, sealed, signal, {
              requireFreshChoiceProof: input.requireFreshChoiceProof,
              reconstructFreshChoice: input.reconstructFreshChoice,
            });
            const damage = await fileWorkerFindWorkspaceDamage(
              { dataRoot, workspaceId, sourceGeneration: predecessorGeneration },
              budget.signal()
            );
            let interruptedTurnIds: readonly string[];
            let vault: WorkspaceRestoreVault | undefined;
            let knowledgeSchemaChange: WorkspaceRestoreKnowledgeSchemaChange | undefined;
            try {
              ({ interruptedTurnIds, vault, knowledgeSchemaChange } = await placeRestore(dataRoot, {
                ...known,
                ...restorePrincipal(input),
                recheck: input.recheck,
                finish: { requestId, requestedBy: known.requestedBy },
                replaced: restore.record,
                failedChecks: damage?.failedChecks ?? [],
                fileAdmission: input.fileAdmission,
                budget,
              }));
              restore = await readRestore(dataRoot, again);
            } catch (error) {
              // The reply can be lost although the restore was committed. Only the record tells.
              restore = await readRestore(dataRoot, again);
              if (!restore.w1) throw error;
              interruptedTurnIds = restore.w1.interruptedTurnIds;
              vault = restore.w1.vault;
              knowledgeSchemaChange = restore.w1.knowledgeSchemaChange;
            }
            const { capture } = buildSnapshotReport({
              command: 'finish',
              disposition: 'restored',
              ...known.verified,
              interruptedTurnIds,
              vault,
              knowledgeSchemaChange,
            });
            made = { capture };
            await openAndSettle(dataRoot, input, w7Revision);
          } else if (restore.failure) {
            await openAndSettle(dataRoot, input, restore.w7.toRevision);
          }
          await recheckRestore(dataRoot, input);
          const reportSelection: WorkspaceSnapshotSelection =
            input.selection ??
            (restore.w7.requestId
              ? { kind: 'admission', requestId: restore.w7.requestId }
              : { kind: 'capture', backupId: restore.w7.sourceBackupId! });
          return {
            report: {
              ...report('finish', restore, reportSelection, {
                disposition: 'restored',
                nextAction: 'none',
              }),
              ...made,
            },
            restore,
          };
        },
        { signal }
      );
    } catch (error) {
      mapBackupWorkerError(error);
    }
  });
}

/** Finishes the selected restore: from its verified backup, or only what was left after it. */
export async function finishWorkspaceRecovery(
  dataRoot: string,
  input: RecoveryInput & {
    readonly requestId: string;
    readonly reconstructFreshChoice?: ReconstructFreshRestoreChoice | undefined;
    readonly fileAdmission?: FileStorageAdmission | undefined;
    readonly reloadRecoveredWorkspace?: ReloadRestoredWorkspace | undefined;
  }
): Promise<WorkspaceRecoveryReport> {
  const { report: finishedReport } = await executeFinishRecovery(dataRoot, {
    ...input,
    requireFreshChoiceProof: false,
  });
  return finishedReport;
}

/**
 * Exact attempt-pinned finish write port: pins `(workspaceId, restoreOriginalKey, w7Revision)`
 * into the recovery receipt under exclusion, keeps acting administrator separate from W7 requester,
 * resolves completed W1 first, and requires fresh choice reconstruction before any stopped replacement.
 */
export async function finishWorkspaceRestoreAttemptCore(
  dataRoot: string,
  input: ExactRecoveryAttemptInput & {
    readonly reconstructFreshChoice: ReconstructFreshRestoreChoice;
    readonly fileAdmission?: FileStorageAdmission | undefined;
    readonly reloadRecoveredWorkspace?: ReloadRestoredWorkspace | undefined;
  }
): Promise<{
  readonly report: WorkspaceRecoveryReport;
  readonly attemptKey: {
    readonly workspaceId: string;
    readonly requestedBy: string | null;
    readonly requestId: string | null;
    readonly restoreOriginalKey: string;
    readonly w7Revision: number;
  };
  readonly finishedBy: { readonly userId: string; readonly requestId: string };
}> {
  const { report: finishedReport, restore } = await executeFinishRecovery(dataRoot, {
    ...input,
    requireFreshChoiceProof: true,
  });
  return {
    report: finishedReport,
    attemptKey: {
      workspaceId: input.workspaceId,
      requestedBy: restore.w7.requestedBy,
      requestId: restore.w7.requestId,
      restoreOriginalKey: restore.w7.originalKey,
      w7Revision: restore.w7.toRevision,
    },
    finishedBy: { userId: input.caller.userId, requestId: input.requestId },
  };
}

async function openAndSettle(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly reloadRecoveredWorkspace?: ReloadRestoredWorkspace | undefined;
  },
  w7Revision: number
): Promise<void> {
  await openRestored(dataRoot, {
    workspaceId: input.workspaceId,
    w7Revision,
    reloadRecoveredWorkspace: input.reloadRecoveredWorkspace,
  });
  await settle(dataRoot, input.workspaceId);
}

/**
 * Opens the Workspace again, once no file of any restore is left that Core has to explain.
 *
 * @param closedBy Another reason for which it stays closed, also then.
 */
async function settle(
  dataRoot: string,
  workspaceId: string,
  closedBy: ScopeAdmissionFailure | null = null
): Promise<void> {
  const failure = recoveryFailure(dataRoot, workspaceId);
  if (!failure) return;
  const slots = await fileWorkerListWorkspaceRestoreSlots({ dataRoot });
  if (slots.some((slot) => slot.workspaceId === workspaceId))
    throw new OperationError(
      'recovery_required',
      'Files of a restore are still there that Core cannot remove or explain. The Workspace stays closed, and everything is kept.',
      409
    );
  settleWorkspaceRecoveryScope({ dataRoot, failure });
  // Nothing runs between the two, so nobody can use the Workspace in between.
  if (closedBy) refuseScope(dataRoot, closedBy);
}

/** Core abandon implementation shared by selection-based recovery and exact attempt-pinned writes. */
async function executeAbandonRecovery(
  dataRoot: string,
  input: RestoreAdmission & {
    readonly workspaceId: string;
    readonly selection?: WorkspaceSnapshotSelection | undefined;
    readonly restoreOriginalKey?: string | undefined;
    readonly w7Revision?: number | undefined;
    readonly actorUserId?: string | undefined;
    readonly requestId: string;
    readonly reloadRecoveredWorkspace: ReloadRestoredWorkspace | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly report: WorkspaceRecoveryReport; readonly restore: Restore }> {
  requireAdministratorCaller(input.caller);
  const { workspaceId, requestId, signal } = input;
  return withWorkspacePublisherGate(dataRoot, workspaceId, async () => {
    try {
      return await getCoreStorageClient(dataRoot).withWorkspaceFreeze(
        workspaceId,
        async () => {
          let restore = await bindRestore(
            dataRoot,
            input,
            workspaceStorageOperations.ops.recoveryAbandonRequest
          );
          if (restore.w1)
            throw new OperationError(
              'workspace_lifecycle_conflict',
              'This restore is complete and cannot be abandoned.',
              409
            );
          const slot = { dataRoot, workspaceId, w7Revision: restore.w7.toRevision };
          if (!restore.w2) {
            requireStopped(restore);
            const closedBy = await reverseRestore(dataRoot, {
              ...slot,
              ...restorePrincipal(input),
              recheck: input.recheck,
              requestId,
              predecessorGeneration: restore.w7.fromGeneration,
              reloadRecoveredWorkspace: input.reloadRecoveredWorkspace,
            });
            restore = await readRestore(dataRoot, {
              ...restorePrincipal(input),
              recheck: input.recheck,
              workspaceId,
              restoreOriginalKey: restore.w7.originalKey,
              w7Revision: restore.w7.toRevision,
              signal: undefined,
            });
            await settle(dataRoot, workspaceId, closedBy);
          } else if (restore.failure) {
            await fileWorkerRetireWorkspaceRestoreSlot({ ...slot, victim: 'candidate' });
            const closedBy = await admitReturned(
              dataRoot,
              workspaceId,
              input.reloadRecoveredWorkspace
            );
            await settle(dataRoot, workspaceId, closedBy);
          }
          await recheckRestore(dataRoot, input);
          const reportSelection: WorkspaceSnapshotSelection =
            input.selection ??
            (restore.w7.requestId
              ? { kind: 'admission', requestId: restore.w7.requestId }
              : { kind: 'capture', backupId: restore.w7.sourceBackupId! });
          return {
            report: report('abandon', restore, reportSelection, {
              disposition: 'abandoned',
              nextAction: 'none',
            }),
            restore,
          };
        },
        { signal }
      );
    } catch (error) {
      mapBackupWorkerError(error);
    }
  });
}

/** Abandons the selected restore: the Workspace is Archived again, as it was before the restore. */
export async function abandonWorkspaceRecovery(
  dataRoot: string,
  input: RecoveryInput & {
    readonly requestId: string;
    readonly reloadRecoveredWorkspace: ReloadRestoredWorkspace | undefined;
  }
): Promise<WorkspaceRecoveryReport> {
  const { report: abandonedReport } = await executeAbandonRecovery(dataRoot, input);
  return abandonedReport;
}

/**
 * Exact attempt-pinned abandon write port: pins `(workspaceId, restoreOriginalKey, w7Revision)`
 * into the recovery receipt under exclusion while keeping acting administrator separate.
 */
export async function abandonWorkspaceRestoreAttemptCore(
  dataRoot: string,
  input: ExactRecoveryAttemptInput & {
    readonly reloadRecoveredWorkspace?: ReloadRestoredWorkspace | undefined;
  }
): Promise<{
  readonly report: WorkspaceRecoveryReport;
  readonly attemptKey: {
    readonly workspaceId: string;
    readonly requestedBy: string | null;
    readonly requestId: string | null;
    readonly restoreOriginalKey: string;
    readonly w7Revision: number;
  };
  readonly abandonedBy: { readonly userId: string; readonly requestId: string };
}> {
  const { report: abandonedReport, restore } = await executeAbandonRecovery(dataRoot, {
    ...input,
    reloadRecoveredWorkspace: input.reloadRecoveredWorkspace,
  });
  return {
    report: abandonedReport,
    attemptKey: {
      workspaceId: input.workspaceId,
      requestedBy: restore.w7.requestedBy,
      requestId: restore.w7.requestId,
      restoreOriginalKey: restore.w7.originalKey,
      w7Revision: restore.w7.toRevision,
    },
    abandonedBy: { userId: input.caller.userId, requestId: input.requestId },
  };
}

/**
 * Sets a Workspace aside for good that Core holds because it cannot trust its data. Nothing is
 * deleted, moved or reclaimed, and every hold stays. (A-STO-100)
 */
export async function retireQuarantinedWorkspace(
  dataRoot: string,
  input: {
    readonly caller: UserStorageCaller;
    readonly request: {
      readonly workspaceId: string;
      readonly requestId: string;
      readonly expectedRegistryRevision: number;
      readonly confirmation: string;
    };
  }
): Promise<z.output<typeof WorkspaceRetirementResponseSchema>> {
  const { caller, request } = input;
  const { workspaceId, expectedRegistryRevision } = request;
  requireAdministratorCaller(caller);
  const confirmation = `retire-quarantined-workspace:${workspaceId}:${expectedRegistryRevision}`;
  if (request.confirmation !== confirmation)
    throw new OperationError('invalid_request', `The confirmation must be ${confirmation}.`, 400);
  return withWorkspaceMembershipGate(dataRoot, workspaceId, async () => {
    const check = scopeAuthorityFailure(dataRoot, 'workspace', workspaceId)?.check;
    const { value } = await getCoreStorageClient(dataRoot).write(
      coreTarget(dataRoot),
      workspaceStorageOperations.ops.retireQuarantined,
      {
        caller,
        request,
        failedCheck: !check || check === 'retired' || check === 'index' ? null : check,
      }
    );
    refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'retired' });
    return {
      retirement: {
        workspaceId,
        ownerUserId: value.ownerUserId,
        registryRevision: value.registryRevision,
        status: 'retired',
        dataRetained: true,
        storageReclaimed: false,
      },
    };
  });
}
