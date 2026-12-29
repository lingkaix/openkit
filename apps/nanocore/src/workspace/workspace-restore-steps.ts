import { isDeepStrictEqual } from 'node:util';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type {
  WorkspaceRestoreKnowledgeSchemaChange,
  WorkspaceRestoreVault,
} from '@openkit/protocol/retained';
import type { Actor } from '../auth/identity.js';
import { invalidateWorkspaceMembershipSnapshot } from '../auth/identity-port.js';
import {
  refuseScope,
  type ScopeAdmissionFailure,
  settleReplacedWorkspaceDatabaseScope,
} from '../bootstrap/readiness.js';
import type { FileStorageAdmission } from '../files/file-admission.js';
import { OperationError } from '../operation-error.js';
import {
  readAdmittedPolicyDocumentOffMain,
  resolveLoadedServerPolicy,
} from '../policy/admitted-document.js';
import { readActiveServerPolicyOffMain } from '../policy/policy-storage.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  fileWorkerFindUnsupportedWorkspaceRecord,
  fileWorkerInspectAndReverseWorkspaceRestore,
  fileWorkerReadRestoredWorkspaceSqlConfig,
  fileWorkerRetireWorkspaceRestoreSlot,
  fileWorkerStageWorkspaceRestoreTree,
  fileWorkerSwapWorkspaceRestoreRoots,
  fileWorkerVerifyPlacedWorkspaceRestore,
} from '../storage/file-worker-client.js';
import type {
  FileWorkerKeptWorkspace,
  FileWorkerRestoredWorkspaceSqlConfigResult,
} from '../storage/file-worker-protocol.js';
import { workspaceRestoreSlotDir } from '../storage/fs-layout.js';
import {
  CORE_CALLER,
  type StorageCaller,
  type UserStorageCaller,
} from '../storage/storage-caller.js';
import { coreTarget, workspaceTarget } from '../storage/workspace-target.js';
import {
  type CoreWorkspaceRegistryRecord,
  type WorkspaceRestoreCanonicalChoice,
  workspaceRestoreServerPolicyNarrowingDigest,
  workspaceRestoreW7OriginalKey,
  workspaceStorageOperations,
} from '../storage-operations/workspace.js';
import type { RestoreServerAuthority } from './workspace-restore-inventory.js';

/**
 * The steps of a Workspace restore that more than one path takes: the restore itself, the start of
 * Core after a crash, and a person who finishes or abandons a restore that stopped.
 */

/** Current caller authority, separate from the user and request recorded at W7. */
export interface RestoreAdmission {
  readonly caller: UserStorageCaller;
  readonly actor: Actor;
  readonly recheck: () => Promise<void>;
}

/** Only credential identifiers go to the deciding Core transaction, never the callback. */
export function restorePrincipal({ caller, actor }: RestoreAdmission) {
  const { selfMemoryAccess: _selfMemoryAccess, ...identity } = actor;
  return { caller, actor: identity };
}

export async function recheckRestore(
  dataRoot: string,
  input: RestoreAdmission & {
    readonly workspaceId: string;
    readonly signal?: AbortSignal | undefined;
  }
) {
  await input.recheck();
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    workspaceStorageOperations.ops.restoreInventoryRead,
    { ...restorePrincipal(input), query: { workspaceId: input.workspaceId } },
    { signal: input.signal }
  );
}

export async function admittedServerPolicyWithHead(
  dataRoot: string,
  signal?: AbortSignal
): Promise<{
  readonly document: RestoreServerAuthority['currentServerPolicy'];
  readonly headRevisionId: string | null;
}> {
  try {
    signal?.throwIfAborted();
    const loaded = resolveLoadedServerPolicy(dataRoot);
    if (loaded?.invalidError) return { document: { unreadable: true }, headRevisionId: null };
    const active = await readActiveServerPolicyOffMain(dataRoot, CORE_CALLER).catch(() => null);
    signal?.throwIfAborted();
    if (active?.initialized && active.headRevisionId && active.document) {
      return { document: active.document, headRevisionId: active.headRevisionId };
    }
    const document = await readAdmittedPolicyDocumentOffMain(dataRoot);
    signal?.throwIfAborted();
    return { document, headRevisionId: null };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { document: { unreadable: true }, headRevisionId: null };
  }
}

export async function readRestoreServerAuthorityWithHead(
  dataRoot: string,
  _caller: UserStorageCaller,
  ownerUserId: string,
  users: readonly { userId: string; status: 'active' | 'disabled' }[],
  signal?: AbortSignal
): Promise<{
  readonly authority: RestoreServerAuthority;
  readonly headRevisionId: string | null;
}> {
  const current = await admittedServerPolicyWithHead(dataRoot, signal);
  return {
    authority: {
      currentRegistryOwnerUserId: ownerUserId,
      currentServerUsers: new Map(users.map((user) => [user.userId, user.status])),
      currentServerPolicy: current.document,
      nowIso: new Date().toISOString(),
    },
    headRevisionId: current.headRevisionId,
  };
}

export async function readRestoreServerAuthority(
  dataRoot: string,
  caller: UserStorageCaller,
  ownerUserId: string,
  users: readonly { userId: string; status: 'active' | 'disabled' }[],
  signal?: AbortSignal
): Promise<RestoreServerAuthority> {
  return (await readRestoreServerAuthorityWithHead(dataRoot, caller, ownerUserId, users, signal))
    .authority;
}

const DEFAULT_WORKSPACE_RESTORE_BUDGET_MS = 120_000;
const RESTORABLE_PURPOSES = ['backup', 'preservation'] as const;

/** Refreshes the running Core's configuration view of a Workspace whose restore moved into place. */
export type ReloadRestoredWorkspace = (
  workspaceId: string,
  loaded: FileWorkerRestoredWorkspaceSqlConfigResult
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
  input: RestoreAdmission & {
    readonly command: {
      readonly workspaceId: string;
      readonly backupId: string;
      readonly acknowledgeLostSafety: true;
      readonly acceptDamagedState?: string | undefined;
      readonly confirmedChoice?: WorkspaceRestoreCanonicalChoice | undefined;
    };
    readonly requestId: string;
    /** The request that finishes a stopped restore, and who had asked for that restore. */
    readonly finish?: { readonly requestId: string; readonly requestedBy: string } | undefined;
    /** The registry row after the restore started (W7). */
    readonly replaced: CoreWorkspaceRegistryRecord;
    readonly verified: { readonly manifestDigest: string; readonly totalBytes: number };
    readonly preservationBackupId: string;
    readonly preservationManifestDigest: string;
    readonly failedChecks: readonly string[];
    /** Reads whether the running Core refuses Channels here. It is asked while the Workspace is frozen. */
    readonly channelsBlocked: (() => boolean) | undefined;
    readonly fileAdmission: FileStorageAdmission | undefined;
    readonly budget: ReturnType<typeof restoreBudget>;
  }
): Promise<{
  readonly currentRevision: number;
  readonly interruptedTurnIds: readonly string[];
  readonly vault: WorkspaceRestoreVault;
  readonly knowledgeSchemaChange?: WorkspaceRestoreKnowledgeSchemaChange | undefined;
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
  const restoredFor = input.finish?.requestedBy ?? input.caller.userId;
  const restoreOriginalKey = workspaceRestoreW7OriginalKey(workspaceId, restoredFor, requestId);
  const [{ record, serverUsers }, w7Lookup] = await Promise.all([
    getCoreStorageClient(dataRoot).read(
      coreTarget(dataRoot),
      workspaceStorageOperations.ops.restoreInventoryRead,
      { ...restorePrincipal(input), query: { workspaceId } },
      { signal: budget.signal() }
    ),
    getCoreStorageClient(dataRoot).read(
      coreTarget(dataRoot),
      workspaceStorageOperations.ops.restoreOriginalLookup,
      {
        ...restorePrincipal(input),
        query: { workspaceId, restoreOriginalKey, w7Revision },
      },
      { signal: budget.signal() }
    ),
  ]);
  if (
    !record ||
    record.registryRevision !== w7Revision ||
    record.ownerUserId !== replaced.ownerUserId
  )
    throw new OperationError('conflict', 'Workspace authority changed before staging.', 409, {
      details: { reason: 'restore_choice_changed' },
    });
  const w7ServerPolicyHeadId = w7Lookup.w7?.serverPolicyHeadRevisionId ?? null;
  const w7ServerPolicyNarrowingDigest = w7Lookup.w7?.serverPolicyNarrowingDigest ?? null;
  if (!w7ServerPolicyHeadId || !w7ServerPolicyNarrowingDigest) {
    throw new OperationError(
      'recovery_required',
      'Stopped Workspace restore is missing versioned Server Policy head proof; abandon and review again.',
      409
    );
  }
  const serverPolicyAtStage = await admittedServerPolicyWithHead(dataRoot, budget.signal());
  if (
    !serverPolicyAtStage.headRevisionId ||
    serverPolicyAtStage.headRevisionId !== w7ServerPolicyHeadId ||
    !serverPolicyAtStage.document ||
    'unreadable' in serverPolicyAtStage.document
  ) {
    throw new OperationError('conflict', 'Server Policy changed before staging.', 409, {
      details: { reason: 'restore_choice_changed' },
    });
  }
  const server: RestoreServerAuthority = {
    currentRegistryOwnerUserId: replaced.ownerUserId,
    currentServerUsers: new Map(serverUsers.map((user) => [user.userId, user.status])),
    currentServerPolicy: serverPolicyAtStage.document,
    nowIso: new Date().toISOString(),
  };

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
        server,
        accessChangesDigest: command.confirmedChoice?.accessChangesDigest,
        failedChecks: input.failedChecks,
        expectedPurposes: RESTORABLE_PURPOSES,
        channelsBlocked: input.channelsBlocked?.() ?? false,
        ...(reservation ? { maxAllowedBytes: verified.totalBytes + changesReserve } : {}),
      },
      budget.signal()
    );
    reservation?.recordWritten(staged.totalBytes);
  } finally {
    reservation?.release();
  }

  const stagedNarrowingDigest = workspaceRestoreServerPolicyNarrowingDigest(
    staged.serverPolicyNarrowing?.loss ?? { finite: [], writes: [] },
    staged.serverPolicyNarrowing?.plan ?? { removed: [], blocked: [] }
  );
  if (stagedNarrowingDigest !== w7ServerPolicyNarrowingDigest) {
    throw new OperationError('conflict', 'Server Policy narrowing plan changed before swap.', 409, {
      details: { reason: 'restore_choice_changed' },
    });
  }

  // Staging can outlast the authority that admitted it. Check again before either rename.
  await recheckRestore(dataRoot, { ...input, workspaceId, signal: budget.signal() });
  const preSwapPolicy = await admittedServerPolicyWithHead(dataRoot, budget.signal());
  if (
    !preSwapPolicy.headRevisionId ||
    preSwapPolicy.headRevisionId !== w7ServerPolicyHeadId ||
    !preSwapPolicy.document ||
    'unreadable' in preSwapPolicy.document ||
    !isDeepStrictEqual(preSwapPolicy.document, server.currentServerPolicy)
  ) {
    throw new OperationError('conflict', 'Server Policy changed before swap.', 409, {
      details: { reason: 'restore_choice_changed' },
    });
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
  const currentPolicyState = await admittedServerPolicyWithHead(dataRoot, budget.signal());
  const currentPolicy = currentPolicyState.document;
  if (
    !currentPolicy ||
    'unreadable' in currentPolicy ||
    !isDeepStrictEqual(currentPolicy, server.currentServerPolicy) ||
    currentPolicyState.headRevisionId !== w7ServerPolicyHeadId
  )
    throw new OperationError('conflict', 'Server Policy changed before activation.', 409, {
      details: { reason: 'restore_choice_changed' },
    });
  budget.check();
  await input.recheck();
  budget.check();
  const activated = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    workspaceStorageOperations.ops.restoreActivateCommit,
    {
      ...restorePrincipal(input),
      activate: {
        ...command,
        dataRoot,
        sourceManifestDigest: verified.manifestDigest,
        authorityDigest: `sha256:${sha256CanonicalJson({ ownerUserId: replaced.ownerUserId, serverUsers })}`,
        preservationBackupId: input.preservationBackupId,
        preservationManifestDigest: input.preservationManifestDigest,
        restoreOriginalKey,
        placedInventoryDigest: placed.placedInventoryDigest,
        placementProof: placed.placementProof,
        deadlineMonotonicNs: budget.deadlineNs.toString(),
        generation: nextGeneration,
        expectedRegistryRevision: w7Revision,
        requestId,
        ...(input.finish ? { finish: input.finish } : {}),
        interruptedTurnIds: [...staged.interruptedTurnIds],
        vault: staged.vault,
        ...(staged.knowledgeSchemaChange !== undefined
          ? { knowledgeSchemaChange: staged.knowledgeSchemaChange }
          : {}),
        expectedServerPolicyHeadRevisionId: w7ServerPolicyHeadId,
        ...(staged.serverPolicyNarrowing
          ? {
              serverPolicyNarrowing: {
                expectedHeadRevisionId: w7ServerPolicyHeadId,
                loss: {
                  finite: [...staged.serverPolicyNarrowing.loss.finite],
                  writes: [...staged.serverPolicyNarrowing.loss.writes],
                },
                plan: {
                  removed: [...staged.serverPolicyNarrowing.plan.removed],
                  blocked: [...staged.serverPolicyNarrowing.plan.blocked],
                },
              },
            }
          : {}),
      },
    }
  );
  return {
    currentRevision: activated.value.registryRevision,
    interruptedTurnIds: staged.interruptedTurnIds,
    vault: staged.vault,
    ...(staged.knowledgeSchemaChange !== undefined
      ? { knowledgeSchemaChange: staged.knowledgeSchemaChange }
      : {}),
  };
}

/** The copy that a restore kept of the Workspace that it replaced, as its records name it. */
export function keptWorkspaceOf({
  w7,
  w1,
}: {
  readonly w7: {
    readonly preservationBackupId: string | null;
    readonly fromGeneration: number;
    readonly fromRevision: number | null;
    readonly request: {
      readonly requestedBy: string;
      readonly requestId: string;
      readonly inputHash: string;
    } | null;
  } | null;
  readonly w1?: { readonly preservationManifestDigest: string | null } | null | undefined;
}): FileWorkerKeptWorkspace {
  if (
    !w7?.preservationBackupId ||
    !w7.request ||
    w7.fromRevision === null ||
    (w1 && !w1.preservationManifestDigest)
  )
    throw new OperationError(
      'recovery_required',
      'The record of this restore names no kept copy of the replaced Workspace.',
      409
    );
  return {
    backupId: w7.preservationBackupId,
    sourceGeneration: w7.fromGeneration,
    admission: {
      revision: w7.fromRevision,
      request: {
        command: 'workspace.backup-restore',
        actorId: w7.request.requestedBy,
        requestId: w7.request.requestId,
        inputHash: w7.request.inputHash,
      },
    },
    ...(w1?.preservationManifestDigest ? { manifestDigest: w1.preservationManifestDigest } : {}),
  };
}

/**
 * Removes the Workspace that a committed restore replaced, once its kept copy is proved to be
 * complete. When the proof fails, the replaced Workspace stays.
 */
export async function removeReplacedWorkspace(
  dataRoot: string,
  place: { readonly workspaceId: string; readonly w7Revision: number }
): Promise<void> {
  const restore = await getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    workspaceStorageOperations.ops.restoreOriginalLookup,
    { caller: CORE_CALLER, query: place }
  );
  if (!restore.w1)
    throw new OperationError('recovery_required', 'Core recorded no result of this restore.', 409);
  await fileWorkerRetireWorkspaceRestoreSlot({
    dataRoot,
    ...place,
    victim: 'predecessor',
    kept: keptWorkspaceOf(restore),
  });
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
  await removeReplacedWorkspace(dataRoot, { workspaceId, w7Revision }).catch((error: unknown) => {
    console.warn('The state that a restore replaced could not be removed yet.', error);
  });
  invalidateWorkspaceMembershipSnapshot(dataRoot, workspaceId);
  try {
    await loadConfiguration(dataRoot, workspaceId, input.reloadRecoveredWorkspace);
    settleReplacedWorkspaceDatabaseScope({ dataRoot, workspaceId });
  } catch (cause) {
    settleReplacedWorkspaceDatabaseScope({ dataRoot, workspaceId });
    refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'recovery', cause });
    throw new OperationError(
      'recovery_required',
      'Workspace restored, but runtime configuration refresh failed; scope is fenced until recovery.',
      409,
      { cause }
    );
  }
}

/** Reads one admitted generation's committed SQLite config off-Main and publishes it via `reload`. */
export async function loadConfiguration(
  dataRoot: string,
  workspaceId: string,
  reload: ReloadRestoredWorkspace | undefined
): Promise<void> {
  const wsTarget = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  if (wsTarget.generation === undefined) {
    throw new OperationError(
      'recovery_required',
      `Restored Workspace ${workspaceId} has no active database generation.`,
      409
    );
  }
  const loaded = await fileWorkerReadRestoredWorkspaceSqlConfig({
    dataRoot,
    workspaceId,
    generation: wsTarget.generation,
  });
  await reload?.(workspaceId, loaded);
}

/**
 * Decides about a Workspace that is back at its place like the start of Core does: it loads the
 * configuration, and finds what this release cannot read.
 *
 * @returns Why the Workspace has to stay closed, or null.
 */
export async function admitReturned(
  dataRoot: string,
  workspaceId: string,
  reload: ReloadRestoredWorkspace | undefined
): Promise<ScopeAdmissionFailure | null> {
  const closed = { scope: 'workspace', id: workspaceId } as const;
  try {
    await getCoreStorageClient(dataRoot).write(
      coreTarget(dataRoot),
      workspaceStorageOperations.ops.generationPrepareReturned,
      { caller: CORE_CALLER, prepare: { dataRoot, workspaceId } }
    );
  } catch (cause) {
    return { ...closed, check: 'database', cause };
  }
  try {
    const record = await fileWorkerFindUnsupportedWorkspaceRecord({ dataRoot, workspaceId });
    if (record) return { ...closed, check: 'layout', ...record };
    await loadConfiguration(dataRoot, workspaceId, reload);
    return null;
  } catch (cause) {
    return { ...closed, check: 'records', cause };
  }
}

/**
 * Puts back the Workspace as it was before a restore that did not commit: first its files, then its
 * registry row (W2), and only then it removes the copy that the restore built.
 *
 * Core can have started while the copy, or nothing, was at the place of the Workspace. So it decides
 * again whether the Workspace can be open.
 *
 * @returns Why the Workspace stays closed. An earlier reason that is settled later hides this one, so
 * whoever settles it has to refuse the Workspace again.
 */
export async function reverseRestore(
  dataRoot: string,
  input: (RestoreAdmission | { readonly caller: Extract<StorageCaller, { kind: 'core' }> }) & {
    readonly requestId?: string | undefined;
    readonly workspaceId: string;
    readonly w7Revision: number;
    readonly predecessorGeneration: number;
    readonly reloadRecoveredWorkspace: ReloadRestoredWorkspace | undefined;
  }
): Promise<ScopeAdmissionFailure | null> {
  const { workspaceId, w7Revision, predecessorGeneration } = input;
  // Check the original before moving a tree, not only after the files have changed.
  const principal = 'actor' in input ? restorePrincipal(input) : { caller: input.caller };
  if ('recheck' in input) await input.recheck();
  const proof = await getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    workspaceStorageOperations.ops.restoreOriginalLookup,
    { ...principal, query: { workspaceId, w7Revision } }
  );
  if (!proof.w7 || proof.w1 || proof.w2 || proof.w7.fromGeneration !== predecessorGeneration)
    throw new OperationError(
      'recovery_required',
      'The stopped restore could not be verified.',
      409
    );
  await fileWorkerInspectAndReverseWorkspaceRestore({
    dataRoot,
    workspaceId,
    w7Revision,
    predecessorGeneration,
    candidateGeneration: predecessorGeneration + 1,
  });
  if ('recheck' in input) await input.recheck();
  await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    workspaceStorageOperations.ops.lifecycleAbortCreate,
    {
      ...principal,
      abort: {
        dataRoot,
        workspaceId,
        expectedRegistryRevision: w7Revision,
        ...(input.requestId ? { requestId: input.requestId } : {}),
      },
    }
  );
  invalidateWorkspaceMembershipSnapshot(dataRoot, workspaceId);
  const closedBy = await admitReturned(dataRoot, workspaceId, input.reloadRecoveredWorkspace);
  if (closedBy) refuseScope(dataRoot, closedBy);
  // The Workspace is back. A copy that stays is removed at the next start.
  await fileWorkerRetireWorkspaceRestoreSlot({
    dataRoot,
    workspaceId,
    w7Revision,
    victim: 'candidate',
  }).catch((error: unknown) => {
    console.warn('The copy of an abandoned restore could not be removed yet.', error);
  });
  return closedBy;
}
