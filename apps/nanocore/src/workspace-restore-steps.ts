import { invalidateWorkspaceMembershipSnapshot } from './auth/identity-port.js';
import { refuseScope } from './bootstrap/readiness.js';
import { OperationError } from './operation-error.js';
import type { FileStorageAdmission } from './storage/artifacts/file-admission.js';
import { getCoreStorageClient } from './storage/core-write-entry.js';
import {
  fileWorkerInspectAndReverseWorkspaceRestore,
  fileWorkerReadWorkspaceConfigFiles,
  fileWorkerRetireWorkspaceRestoreSlot,
  fileWorkerStageWorkspaceRestoreTree,
  fileWorkerSwapWorkspaceRestoreRoots,
  fileWorkerVerifyPlacedWorkspaceRestore,
} from './storage/file-worker-client.js';
import type { RawWorkspaceConfigFiles } from './storage/file-worker-protocol.js';
import { workspaceRestoreSlotDir } from './storage/fs-layout.js';
import type { StorageCaller, UserStorageCaller } from './storage/storage-caller.js';
import { coreTarget } from './storage/workspace-target.js';
import {
  type CoreWorkspaceRegistryRecord,
  workspaceRestoreW7OriginalKey,
  workspaceStorageOperations,
} from './storage-operations/workspace.js';

/**
 * The steps of a Workspace restore that more than one path takes: the restore itself, the start of
 * Core after a crash, and a person who finishes or abandons a restore that stopped.
 */

const DEFAULT_WORKSPACE_RESTORE_BUDGET_MS = 120_000;
const RESTORABLE_PURPOSES = ['backup', 'preservation'] as const;

/** Loads the configuration of the restored Workspace into the running Core. */
export type ReloadRestoredWorkspace = (
  workspaceId: string,
  configFiles: RawWorkspaceConfigFiles
) => void | Promise<void>;

/**
 * One elapsed-time limit for a whole restore. CLOCK_MONOTONIC is shared across Main and the storage
 * worker, so the deciding write checks the same deadline when it actually runs.
 */
export function restoreBudget(
  budgetMs = DEFAULT_WORKSPACE_RESTORE_BUDGET_MS,
  signal?: AbortSignal | undefined
) {
  const deadlineNs =
    process.hrtime.bigint() + BigInt(Math.max(1, Math.trunc(budgetMs))) * 1_000_000n;
  const check = (): number => {
    const remaining = Number((deadlineNs - process.hrtime.bigint()) / 1_000_000n);
    if (remaining <= 0)
      throw new OperationError(
        'recovery_required',
        'Workspace restore exceeded its monotonic budget before W1 commit.',
        409
      );
    return remaining;
  };
  return {
    deadlineNs,
    check,
    signal: (): AbortSignal => {
      const timeout = AbortSignal.timeout(check());
      return signal ? AbortSignal.any([signal, timeout]) : timeout;
    },
  };
}

/**
 * Builds the restored Workspace beside the live one, puts it in its place and selects it (W1).
 *
 * The Workspace is already Restoring and frozen, and its restore slot is empty. A failure leaves the
 * Workspace Restoring; the caller reads whether W1 was committed, and then goes on or puts it back.
 */
export async function placeRestore(
  dataRoot: string,
  input: {
    readonly caller: UserStorageCaller;
    readonly command: {
      readonly workspaceId: string;
      readonly backupId: string;
      readonly acknowledgeLostSafety: true;
      readonly acceptDamagedState?: string | undefined;
    };
    readonly requestId: string;
    /** Who asked for the restore, when another path than the restore itself takes this step. */
    readonly requestedBy?: string | undefined;
    /** The registry row after the restore started (W7). */
    readonly replaced: CoreWorkspaceRegistryRecord;
    readonly verified: { readonly manifestDigest: string; readonly totalBytes: number };
    readonly preservationBackupId: string;
    readonly preservationManifestDigest: string;
    readonly peopleReadable: boolean;
    readonly fileAdmission: FileStorageAdmission | undefined;
    readonly budget: ReturnType<typeof restoreBudget>;
  }
): Promise<{
  readonly currentRevision: number;
  readonly interruptedTurnIds: readonly string[];
}> {
  const { command, requestId, replaced, verified, budget } = input;
  const { workspaceId, backupId } = command;
  const previousGeneration = replaced.activeDbGeneration;
  if (previousGeneration === null)
    throw new OperationError(
      'recovery_required',
      'Archived Workspace has no predecessor generation.',
      500
    );
  const w7Revision = replaced.registryRevision;
  const nextGeneration = previousGeneration + 1;
  const place = { dataRoot, workspaceId, w7Revision };
  const restoredFor = input.requestedBy ?? input.caller.userId;

  // The restore needs room for the backup and for the changes that its owners make.
  budget.check();
  const changesReserve = Math.max(4 * 1024 * 1024, verified.totalBytes);
  const reservation = await input.fileAdmission
    ?.forPath(workspaceRestoreSlotDir(dataRoot, workspaceId, w7Revision))
    .reserveAsync(
      {
        stagingBytes: BigInt(verified.totalBytes),
        extractionBytes: 0n,
        derivativeBytes: 0n,
        publicationBytes: BigInt(verified.totalBytes + changesReserve),
      },
      { signal: budget.signal() }
    );
  let staged: Awaited<ReturnType<typeof fileWorkerStageWorkspaceRestoreTree>>;
  try {
    staged = await fileWorkerStageWorkspaceRestoreTree(
      {
        ...place,
        backupId,
        previousGeneration,
        nextGeneration,
        restoredBy: { userId: restoredFor, requestId },
        ownerUserId: replaced.ownerUserId,
        peopleReadable: input.peopleReadable,
        expectedPurposes: RESTORABLE_PURPOSES,
        ...(reservation ? { maxAllowedBytes: verified.totalBytes + changesReserve } : {}),
      },
      budget.signal()
    );
    reservation?.recordWritten(staged.totalBytes);
  } finally {
    reservation?.release();
  }

  await fileWorkerSwapWorkspaceRestoreRoots(
    { ...place, previousGeneration, nextGeneration },
    budget.signal()
  );
  // The restore at its place is the one that was built, and its owners can read it.
  const placed = await fileWorkerVerifyPlacedWorkspaceRestore(
    {
      ...place,
      backupId,
      predecessorGeneration: previousGeneration,
      nextGeneration,
      expectedManifestDigest: verified.manifestDigest,
      expectedInventoryDigest: staged.inventoryDigest,
      expectedPurposes: RESTORABLE_PURPOSES,
    },
    budget.signal()
  );
  budget.check();
  const activated = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    workspaceStorageOperations.ops.restoreActivateCommit,
    {
      caller: input.caller,
      activate: {
        ...command,
        dataRoot,
        sourceManifestDigest: verified.manifestDigest,
        preservationBackupId: input.preservationBackupId,
        preservationManifestDigest: input.preservationManifestDigest,
        restoreOriginalKey: workspaceRestoreW7OriginalKey(workspaceId, restoredFor, requestId),
        placedInventoryDigest: placed.placedInventoryDigest,
        placementProof: placed.placementProof,
        deadlineMonotonicNs: budget.deadlineNs.toString(),
        generation: nextGeneration,
        expectedRegistryRevision: w7Revision,
        requestId,
        ...(input.requestedBy ? { requestedBy: input.requestedBy } : {}),
        interruptedTurnIds: [...staged.interruptedTurnIds],
      },
    }
  );
  return {
    currentRevision: activated.value.registryRevision,
    interruptedTurnIds: staged.interruptedTurnIds,
  };
}

/**
 * Lets Core serve a Workspace whose restore is committed.
 *
 * A failure to remove the replaced state never undoes the restore; the next start removes it. A
 * failure to load the configuration closes only this Workspace, so that no stale one stays in use.
 */
export async function openRestored(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly w7Revision: number;
    readonly reloadRecoveredWorkspace: ReloadRestoredWorkspace | undefined;
  }
): Promise<void> {
  const { workspaceId, w7Revision } = input;
  await fileWorkerRetireWorkspaceRestoreSlot({
    dataRoot,
    workspaceId,
    w7Revision,
    victim: 'predecessor',
  }).catch((error: unknown) => {
    console.warn('The state that a restore replaced could not be removed yet.', error);
  });
  invalidateWorkspaceMembershipSnapshot(dataRoot, workspaceId);
  try {
    const configFiles = await fileWorkerReadWorkspaceConfigFiles({ dataRoot, workspaceId });
    await input.reloadRecoveredWorkspace?.(workspaceId, configFiles);
  } catch (cause) {
    refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'recovery', cause });
    throw new OperationError(
      'recovery_required',
      'Workspace restored, but runtime configuration refresh failed; scope is fenced until recovery.',
      409,
      { cause }
    );
  }
}

/**
 * Puts back the Workspace as it was before a restore that did not commit: first its files, then its
 * registry row (W2), and only then it removes the copy that the restore built.
 */
export async function reverseRestore(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly requestId?: string | undefined;
    readonly workspaceId: string;
    readonly w7Revision: number;
    readonly predecessorGeneration: number;
  }
): Promise<CoreWorkspaceRegistryRecord> {
  const { workspaceId, w7Revision, predecessorGeneration } = input;
  await fileWorkerInspectAndReverseWorkspaceRestore({
    dataRoot,
    workspaceId,
    w7Revision,
    predecessorGeneration,
    candidateGeneration: predecessorGeneration + 1,
  });
  const reversed = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    workspaceStorageOperations.ops.lifecycleAbortCreate,
    {
      caller: input.caller,
      abort: {
        dataRoot,
        workspaceId,
        expectedRegistryRevision: w7Revision,
        ...(input.requestId ? { requestId: input.requestId } : {}),
      },
    }
  );
  invalidateWorkspaceMembershipSnapshot(dataRoot, workspaceId);
  // The Workspace is back. A copy that stays is removed at the next start.
  await fileWorkerRetireWorkspaceRestoreSlot({
    dataRoot,
    workspaceId,
    w7Revision,
    victim: 'candidate',
  }).catch((error: unknown) => {
    console.warn('The copy of an abandoned restore could not be removed yet.', error);
  });
  return reversed.value;
}
