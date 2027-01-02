import { resolve } from 'node:path';
import {
  InvitationIdSchema,
  LifecycleGateError,
  type WorkspaceKindSchema,
  WorkspaceRecordSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { WorkspaceAccessRecoveryState, WorkspaceMember } from '@openkit/protocol/retained';
import { z } from 'zod';
import {
  invalidateWorkspaceMembershipSnapshot,
  type WorkspaceMemberRowData,
} from '../auth/workspace-membership-context.js';
import {
  assertScopeAdmitted,
  classifyUnrecordedScopeFailure,
  isScopeAdmitted,
  refuseScope,
  runScopedBootStep,
  scopeAdmissionFailures,
  scopeAuthorityFailure,
  settleWorkspaceRecoveryScope,
} from '../bootstrap/readiness.js';
import { deliverWaitingOutcomes } from '../history/gate-delivery.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import {
  IdempotencyKeyConflictError,
  OperationError,
  WORKSPACE_ACCESS_DENIED,
} from '../operation-error.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  fileWorkerRetireWorkspaceRestoreSlot,
  fileWorkerScanWorkspaceRestoreSlots,
  fileWorkerVerifyKeptWorkspace,
} from '../storage/file-worker-client.js';
import { workspaceGenerationPath, workspaceLiveDir } from '../storage/fs-layout.js';
import {
  IncompleteWorkspaceGenerationError,
  removeUnpublishedWorkspaceGeneration,
} from '../storage/migrate.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { APPROVED_STORAGE_REFUSALS } from '../storage/storage-refusals.js';
import { coreTarget, workspaceTarget } from '../storage/workspace-target.js';
import type {
  FileWorkerKeptWorkspace,
  FileWorkerWorkspaceRestoreScan,
  FileWorkerWorkspaceRestoreSlotEntry,
} from './file-operations.js';
import { WorkspaceOwnerMembershipRemovedError } from './workspace-owner-records.js';
import {
  keptWorkspaceOf,
  type ReloadRestoredWorkspace,
  removeReplacedWorkspace,
  type restorePrincipal,
  reverseRestore,
} from './workspace-restore-steps.js';
import {
  type CoreWorkspaceRegistryRecord,
  readCoreWorkspaceRegistryOffMain,
  workspaceStorageOperations,
} from './workspace-storage-operations.js';

const DEFAULT_PERSONAL_WORKSPACE_NAME = 'Personal';

/**
 * Derives a deterministic `InvitationIdSchema`-valid `inv_` identifier for one invitation request.
 *
 * Ensures exact `workspace.invitation-create` replays bind the identical `responseId` on the
 * `idempotency_requests` receipt while keeping distinct requests collision-free.
 */
export function deriveWorkspaceInvitationId(
  workspaceId: string,
  inviterUserId: string,
  requestId: string
): string {
  const digest = sha256CanonicalJson({
    kind: 'workspace-invitation-id/v1',
    workspaceId,
    inviterUserId,
    requestId,
  });
  const bytes = Buffer.from(digest.slice(0, 32), 'hex');
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return InvitationIdSchema.parse(
    `inv_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  );
}

/** Maps worker-side refusal codes to public App API codes where the public schema shortens the prefix. */
const PUBLIC_WORKSPACE_ERROR_CODE: Readonly<Record<string, string>> = Object.freeze({
  workspace_owner_transfer_required: 'owner_transfer_required',
  workspace_invitation_not_pending: 'invitation_not_pending',
  workspace_invitee_unavailable: 'invitee_unavailable',
});

/** Translates storage worker refusals and lifecycle conflicts cleanly to typed `OperationError`. */
export function throwWorkspaceError(error: unknown): never {
  if (error instanceof OperationError) {
    const mapped = PUBLIC_WORKSPACE_ERROR_CODE[error.code];
    if (mapped) {
      throw new OperationError(mapped, error.message, error.status, { cause: error });
    }
    throw error;
  }
  if (error instanceof IdempotencyKeyConflictError) {
    throw new OperationError(error.code, error.message, error.status, { cause: error });
  }
  if (error instanceof ControlStoreWorkerError && error.domain) {
    const domain = error.domain as {
      readonly code: string;
      readonly message?: unknown;
      readonly status?: unknown;
    };
    const approved =
      domain.code in APPROVED_STORAGE_REFUSALS
        ? APPROVED_STORAGE_REFUSALS[domain.code as keyof typeof APPROVED_STORAGE_REFUSALS]
        : undefined;
    const code = PUBLIC_WORKSPACE_ERROR_CODE[domain.code] ?? domain.code;
    const message =
      typeof domain.message === 'string' ? domain.message : (approved?.message ?? error.message);
    const status = typeof domain.status === 'number' ? domain.status : (approved?.status ?? 409);
    throw new OperationError(code, message, status, { cause: error });
  }
  if (error instanceof LifecycleGateError) {
    const status =
      error.code === 'authority_denied'
        ? 403
        : error.code === 'revision_conflict' ||
            error.code === 'generation_conflict' ||
            error.code === 'state_mismatch' ||
            error.code === 'terminal_state_immutable'
          ? 409
          : 500;
    const code =
      error.code === 'revision_conflict'
        ? 'revision_conflict'
        : error.code === 'authority_denied'
          ? WORKSPACE_ACCESS_DENIED.code
          : 'workspace_lifecycle_conflict';
    throw new OperationError(code, error.message, status, { cause: error });
  }
  if (error instanceof z.ZodError) {
    throw new OperationError('invalid_request', 'The retained record could not be read.', 400, {
      cause: error,
    });
  }
  if (error instanceof StoreRecordNotFoundError) {
    throw new OperationError('not_found', error.message, 404, { cause: error });
  }
  throw error;
}

const workspaceMembershipGates = new Map<string, Promise<void>>();

/**
 * Serializes cross-DB Workspace ownership & membership mutations per `(dataRoot, workspaceId)`.
 *
 * Prevents a concurrent `workspace.ownership-transfer` (Core DB) and `workspace.member-remove`
 * (Workspace DB) from both succeeding and leaving an inactive owner (A-IDN-22, A-FLT-58, A-STO-14).
 */
export async function withWorkspaceMembershipGate<T>(
  dataRoot: string,
  workspaceId: string,
  fn: () => Promise<T>
): Promise<T> {
  const key = `${resolve(dataRoot)}\0${workspaceId}`;
  const previous = workspaceMembershipGates.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((done) => {
    release = done;
  });
  const chained = previous.then(() => next);
  workspaceMembershipGates.set(key, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (workspaceMembershipGates.get(key) === chained) {
      workspaceMembershipGates.delete(key);
    }
  }
}

type PersonalWorkspaceAttemptResult =
  | { readonly kind: 'admitted'; readonly workspaceId: string }
  | { readonly kind: 'already-held'; readonly workspaceId: string }
  | {
      readonly kind: 'unrecorded-workspace-failure';
      readonly workspaceId: string;
      readonly error: unknown;
    };

const inflightPersonalWorkspaces = new Map<string, Promise<PersonalWorkspaceAttemptResult>>();
const inflightPersonalPublishes = new Map<string, Promise<void>>();

/** Reads one member's durable row off-Main from the currently selected Workspace generation. */
export async function readWorkspaceMemberStatusOffMain(
  dataRoot: string,
  workspaceId: string,
  targetUserId: string,
  caller: StorageCaller = CORE_CALLER,
  signal?: AbortSignal
): Promise<WorkspaceMemberRowData | null> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
  const result = await getCoreStorageClient(dataRoot).read(
    target,
    workspaceStorageOperations.ops.memberStatusRead,
    { workspaceId, targetUserId, caller },
    { signal }
  );
  return result.member;
}

function requireActingUser(
  caller: StorageCaller
): Extract<StorageCaller, { readonly kind: 'user' }> {
  if (caller.kind !== 'user') {
    throw new OperationError(
      WORKSPACE_ACCESS_DENIED.code,
      WORKSPACE_ACCESS_DENIED.message,
      WORKSPACE_ACCESS_DENIED.status
    );
  }
  return caller;
}

async function abortRestoringBestEffort(
  dataRoot: string,
  workspaceId: string,
  expectedRegistryRevision: number
): Promise<void> {
  try {
    const aborted = await getCoreStorageClient(dataRoot).write(
      coreTarget(dataRoot),
      workspaceStorageOperations.ops.lifecycleAbortCreate,
      {
        caller: CORE_CALLER,
        abort: { dataRoot, workspaceId, expectedRegistryRevision },
      }
    );
    if (aborted.value.lifecycleState === 'deleted' && aborted.value.activeDbGeneration === null) {
      removeUnpublishedWorkspaceGeneration(
        workspaceGenerationPath(workspaceLiveDir(dataRoot, workspaceId), workspaceId, 1)
      );
    }
  } catch {
    // Preserve the primary failure; startup recovery settles any remaining Restoring row.
  }
}

async function finishRestoringProvision(input: {
  readonly dataRoot: string;
  readonly record: CoreWorkspaceRegistryRecord;
  readonly name: string;
  readonly workspaceKind: z.infer<typeof WorkspaceKindSchema>;
  readonly bindPersonalForUserId?: string | undefined;
  readonly auditCreate?: { readonly actorUserId: string; readonly requestId: string } | undefined;
}): Promise<CoreWorkspaceRegistryRecord> {
  // Initial creation never stages or activates over an existing predecessor generation (A2).
  if (input.record.activeDbGeneration !== null) {
    throw new OperationError(
      'workspace_lifecycle_conflict',
      'Workspace already has a predecessor database and cannot be activated as a first creation.',
      409
    );
  }
  const generation = 1;
  const client = getCoreStorageClient(input.dataRoot);
  const core = coreTarget(input.dataRoot);
  // Only discard a candidate on failure when Core proved it incomplete or created it in this attempt (A-STO-58).
  let mayAbortOnFailure = false;
  try {
    const staged = await client.write(core, workspaceStorageOperations.ops.generationStage, {
      caller: CORE_CALLER,
      stage: {
        dataRoot: input.dataRoot,
        workspaceId: input.record.workspaceId,
        ownerUserId: input.record.ownerUserId,
        generation,
        name: input.name,
        workspaceKind: input.workspaceKind,
      },
    });
    if (staged.value.outcome === 'unverifiable') {
      const reasonCategory = staged.value.reasonCategory ?? 'unreadable';
      refuseScope(input.dataRoot, {
        scope: 'workspace',
        id: input.record.workspaceId,
        check: 'recovery',
        reasonCategory,
        detail: 'unpublished-candidate-kept',
      });
      assertScopeAdmitted(input.dataRoot, 'workspace', input.record.workspaceId);
    }
    if (staged.value.outcome === 'incomplete') {
      mayAbortOnFailure = true;
      throw new IncompleteWorkspaceGenerationError('Staged Workspace candidate is incomplete.');
    }
    mayAbortOnFailure = staged.value.reused === false;
    const activated = await client.write(core, workspaceStorageOperations.ops.lifecycleActivate, {
      caller: CORE_CALLER,
      activate: {
        dataRoot: input.dataRoot,
        workspaceId: input.record.workspaceId,
        generation,
        expectedRegistryRevision: input.record.registryRevision,
        ...(input.auditCreate ? { requestId: input.auditCreate.requestId } : {}),
        ...(input.bindPersonalForUserId
          ? { bindPersonalForUserId: input.bindPersonalForUserId }
          : {}),
        ...(input.auditCreate ? { auditCreate: input.auditCreate } : {}),
      },
    });
    invalidateWorkspaceMembershipSnapshot(input.dataRoot, input.record.workspaceId);
    return activated.value;
  } catch (error) {
    const reread = await readCoreWorkspaceRegistryOffMain(input.dataRoot, {
      kind: 'registry',
      workspaceId: input.record.workspaceId,
    }).catch(() => null);
    if (
      reread?.kind === 'registry' &&
      reread.record?.lifecycleState === 'active' &&
      reread.record.ownerUserId === input.record.ownerUserId
    ) {
      return reread.record;
    }
    if (
      mayAbortOnFailure &&
      reread?.kind === 'registry' &&
      reread.record?.lifecycleState === 'restoring' &&
      reread.record.activeDbGeneration === null
    ) {
      await abortRestoringBestEffort(
        input.dataRoot,
        input.record.workspaceId,
        reread.record.registryRevision
      );
    }
    throw error;
  }
}

/**
 * Ensures the active person's single personal Workspace exists, is Active through W1, and has
 * active owner membership without ever reviving a removed owner (RG-A2, A-IDN-22, A-STO-57).
 */
export async function ensurePersonalWorkspace(
  dataRoot: string,
  userId: string,
  options?: {
    readonly publishActiveWorkspace?: (workspaceId: string) => Promise<void>;
    readonly isWorkspacePublished?: (workspaceId: string) => boolean;
    readonly entry?: 'runtime' | 'boot' | 'session' | undefined;
    readonly shutdown?: AbortSignal | undefined;
  }
): Promise<string> {
  const entry = options?.entry ?? 'runtime';
  const reserveInCore = async (): Promise<CoreWorkspaceRegistryRecord> => {
    const client = getCoreStorageClient(dataRoot);
    const reserved = await client.write(
      coreTarget(dataRoot),
      workspaceStorageOperations.ops.personalWorkspaceReserve,
      { caller: CORE_CALLER, reserve: { userId } }
    );
    return reserved.value;
  };
  const completePersonalWorkspace = async (record: CoreWorkspaceRegistryRecord): Promise<void> => {
    let activeRecord = record;
    if (activeRecord.lifecycleState === 'restoring') {
      assertScopeAdmitted(dataRoot, 'workspace', activeRecord.workspaceId);
      activeRecord = await finishRestoringProvision({
        dataRoot,
        record: activeRecord,
        name: DEFAULT_PERSONAL_WORKSPACE_NAME,
        workspaceKind: 'personal',
        bindPersonalForUserId: userId,
      });
      await options?.publishActiveWorkspace?.(activeRecord.workspaceId);
    } else if (activeRecord.lifecycleState === 'active') {
      assertScopeAdmitted(dataRoot, 'workspace', activeRecord.workspaceId);
      if (
        options?.publishActiveWorkspace &&
        !(options.isWorkspacePublished?.(activeRecord.workspaceId) ?? false)
      ) {
        await options.publishActiveWorkspace(activeRecord.workspaceId);
      }
    } else {
      throw new OperationError(
        'workspace_lifecycle_conflict',
        'Personal Workspace state does not permit admission.',
        409
      );
    }
    const ownerMember = await readWorkspaceMemberStatusOffMain(
      dataRoot,
      activeRecord.workspaceId,
      userId,
      CORE_CALLER
    );
    if (ownerMember?.status === 'removed') {
      throw new WorkspaceOwnerMembershipRemovedError();
    }
    if (ownerMember?.status !== 'active') {
      throw new Error('Personal Workspace requires active owner membership.');
    }
  };

  if (entry === 'boot') {
    const record = await reserveInCore();
    if (
      isScopeAdmitted(dataRoot, 'workspace', record.workspaceId) &&
      record.lifecycleState !== 'restoring' &&
      record.lifecycleState !== 'active'
    ) {
      throw new OperationError(
        'workspace_lifecycle_conflict',
        'Personal Workspace state does not permit admission.',
        409
      );
    }
    await runScopedBootStep(
      {
        dataRoot,
        scope: 'workspace',
        id: record.workspaceId,
        check: 'database',
        logEvent: 'personal_workspace_boot_held',
        logContext: { userId, workspaceId: record.workspaceId },
        shutdown: options?.shutdown,
      },
      () => completePersonalWorkspace(record)
    );
    return record.workspaceId;
  }

  const key = `${resolve(dataRoot)}\0${userId}`;
  let task = inflightPersonalWorkspaces.get(key);
  if (!task) {
    const runAttempt = (async (): Promise<PersonalWorkspaceAttemptResult> => {
      const record = await reserveInCore();
      if (!isScopeAdmitted(dataRoot, 'workspace', record.workspaceId)) {
        return { kind: 'already-held', workspaceId: record.workspaceId };
      }
      if (record.lifecycleState !== 'restoring' && record.lifecycleState !== 'active') {
        throw new OperationError(
          'workspace_lifecycle_conflict',
          'Personal Workspace state does not permit admission.',
          409
        );
      }

      let activeRecord = record;
      const wasRestoring = activeRecord.lifecycleState === 'restoring';
      if (wasRestoring) {
        try {
          activeRecord = await finishRestoringProvision({
            dataRoot,
            record: activeRecord,
            name: DEFAULT_PERSONAL_WORKSPACE_NAME,
            workspaceKind: 'personal',
            bindPersonalForUserId: userId,
          });
        } catch (error) {
          if (!isScopeAdmitted(dataRoot, 'workspace', record.workspaceId)) {
            return { kind: 'already-held', workspaceId: record.workspaceId };
          }
          return {
            kind: 'unrecorded-workspace-failure',
            workspaceId: record.workspaceId,
            error,
          };
        }
      }

      let verifiedPublishDamageError: unknown;
      if (
        options?.publishActiveWorkspace &&
        (wasRestoring || !(options.isWorkspacePublished?.(activeRecord.workspaceId) ?? false))
      ) {
        try {
          await options.publishActiveWorkspace(activeRecord.workspaceId);
        } catch (pubError) {
          if (!isScopeAdmitted(dataRoot, 'workspace', activeRecord.workspaceId)) {
            return { kind: 'already-held', workspaceId: activeRecord.workspaceId };
          }
          if (classifyUnrecordedScopeFailure(pubError) !== 'damage') {
            return {
              kind: 'unrecorded-workspace-failure',
              workspaceId: activeRecord.workspaceId,
              error: pubError,
            };
          }
          verifiedPublishDamageError = pubError;
        }
      }

      let ownerMember: Awaited<ReturnType<typeof readWorkspaceMemberStatusOffMain>>;
      try {
        ownerMember = await readWorkspaceMemberStatusOffMain(
          dataRoot,
          activeRecord.workspaceId,
          userId,
          CORE_CALLER
        );
      } catch (memberError) {
        if (!isScopeAdmitted(dataRoot, 'workspace', activeRecord.workspaceId)) {
          return { kind: 'already-held', workspaceId: activeRecord.workspaceId };
        }
        return {
          kind: 'unrecorded-workspace-failure',
          workspaceId: activeRecord.workspaceId,
          error: memberError,
        };
      }
      if (ownerMember?.status === 'removed') {
        throw new WorkspaceOwnerMembershipRemovedError();
      }
      if (ownerMember?.status !== 'active') {
        throw new Error('Personal Workspace requires active owner membership.');
      }
      if (verifiedPublishDamageError !== undefined) {
        return {
          kind: 'unrecorded-workspace-failure',
          workspaceId: activeRecord.workspaceId,
          error: verifiedPublishDamageError,
        };
      }
      return { kind: 'admitted', workspaceId: activeRecord.workspaceId };
    })();
    task = runAttempt;
    inflightPersonalWorkspaces.set(key, runAttempt);
    void runAttempt
      .finally(() => {
        if (inflightPersonalWorkspaces.get(key) === runAttempt) {
          inflightPersonalWorkspaces.delete(key);
        }
      })
      .catch(() => undefined);
  }

  const outcome = await task;
  if (outcome.kind === 'admitted') {
    if (
      options?.publishActiveWorkspace &&
      !(options.isWorkspacePublished?.(outcome.workspaceId) ?? false)
    ) {
      const pubKey = `${resolve(dataRoot)}\0${outcome.workspaceId}`;
      const publishWorkspace = options.publishActiveWorkspace;
      let pubTask = inflightPersonalPublishes.get(pubKey);
      if (!pubTask) {
        const runPublish = publishWorkspace(outcome.workspaceId);
        pubTask = runPublish;
        inflightPersonalPublishes.set(pubKey, runPublish);
        void runPublish
          .finally(() => {
            if (inflightPersonalPublishes.get(pubKey) === runPublish) {
              inflightPersonalPublishes.delete(pubKey);
            }
          })
          .catch(() => undefined);
      }
      try {
        await pubTask;
      } catch (pubError) {
        if (entry === 'session') {
          if (!isScopeAdmitted(dataRoot, 'workspace', outcome.workspaceId)) {
            return outcome.workspaceId;
          }
          if (classifyUnrecordedScopeFailure(pubError) === 'damage') {
            logRedactedErrorCause('personal_workspace_unavailable_at_session', pubError, {
              userId,
              workspaceId: outcome.workspaceId,
            });
            return outcome.workspaceId;
          }
        }
        throw pubError;
      }
    }
    return outcome.workspaceId;
  }
  if (outcome.kind === 'already-held') {
    if (entry === 'session') return outcome.workspaceId;
    assertScopeAdmitted(dataRoot, 'workspace', outcome.workspaceId);
    return outcome.workspaceId;
  }
  if (entry === 'session' && classifyUnrecordedScopeFailure(outcome.error) === 'damage') {
    logRedactedErrorCause('personal_workspace_unavailable_at_session', outcome.error, {
      userId,
      workspaceId: outcome.workspaceId,
    });
    return outcome.workspaceId;
  }
  throw outcome.error;
}

/**
 * Creates or replays an ordinary actor-owned Workspace through the Restoring -> stage -> W1 flow.
 */
export async function createWorkspaceOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly name: string;
    readonly requestId: string;
    readonly publishActiveWorkspace?: (workspaceId: string) => Promise<void>;
  }
): Promise<z.infer<typeof WorkspaceRecordSchema>> {
  const actor = requireActingUser(input.caller);
  const client = getCoreStorageClient(dataRoot);
  const reserved = await client.write(
    coreTarget(dataRoot),
    workspaceStorageOperations.ops.workspaceCreateReserve,
    {
      caller: actor,
      create: {
        requestId: input.requestId,
        name: input.name,
      },
    }
  );
  let record = reserved.value;
  if (record.lifecycleState === 'deleted') {
    throw new OperationError(
      'workspace_lifecycle_conflict',
      'Workspace creation was aborted and cannot be resumed under this requestId.',
      409
    );
  }
  if (record.lifecycleState === 'restoring') {
    if (record.activeDbGeneration !== null) {
      throw new OperationError(
        'workspace_lifecycle_conflict',
        'Workspace is undergoing overwrite-restore and cannot be activated by create replay.',
        409
      );
    }
    assertScopeAdmitted(dataRoot, 'workspace', record.workspaceId);
    record = await finishRestoringProvision({
      dataRoot,
      record,
      name: input.name,
      workspaceKind: 'general',
      auditCreate: { actorUserId: actor.userId, requestId: input.requestId },
    });
  } else if (record.lifecycleState !== 'active') {
    throw new OperationError(
      'workspace_lifecycle_conflict',
      'Workspace state does not permit creation replay.',
      409
    );
  }
  const target = await workspaceTarget(dataRoot, record.workspaceId, { access: 'read' });
  const projection = await client.read(target, workspaceStorageOperations.ops.productProjection, {
    dataRoot,
    caller: actor,
    projection: {
      workspaceId: record.workspaceId,
      mode: 'list',
      lifecycleState: record.lifecycleState,
    },
  });
  if (projection.kind !== 'ready') {
    throw new StoreRecordNotFoundError(`Workspace not found: ${record.workspaceId}`);
  }
  await input.publishActiveWorkspace?.(record.workspaceId);
  return WorkspaceRecordSchema.parse({
    ...projection.metadata,
    counts: {
      knowledgeEntryCount: 0,
      threadCount: projection.totalThreadCount ?? 0,
      artifactCount: projection.totalArtifactCount ?? 0,
    },
  });
}

/**
 * Match the observed revision to the original and its ending before another slot can change.
 * The storage lookup checks the registry, generation, receipts and exact W7/W1/W2 coordinates.
 */
export async function checkWorkspaceRestoreSlot(
  dataRoot: string,
  slot: FileWorkerWorkspaceRestoreSlotEntry,
  principal: ReturnType<typeof restorePrincipal> | { readonly caller: typeof CORE_CALLER },
  signal?: AbortSignal
) {
  const { workspaceId, w7Revision } = slot;
  const lookup = await getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    workspaceStorageOperations.ops.restoreOriginalLookup,
    { ...principal, query: { workspaceId, w7Revision } },
    { signal }
  );
  return validateRestoreSlot(slot, lookup, (kept) =>
    fileWorkerVerifyKeptWorkspace({ dataRoot, workspaceId, kept }, signal)
  );
}

async function validateRestoreSlot(
  slot: FileWorkerWorkspaceRestoreSlotEntry,
  lookup: Parameters<typeof keptWorkspaceOf>[0] & {
    readonly record: CoreWorkspaceRegistryRecord | null;
    readonly isLatest: boolean;
    readonly w2: { readonly originalKey: string } | null;
  },
  verifyKept: (kept: FileWorkerKeptWorkspace) => Promise<unknown>
) {
  const { w7Revision } = slot;
  if (!lookup.w7 || !lookup.record || slot.hasCandidate === null || slot.hasPredecessor === null)
    throw new OperationError('recovery_required', 'The restore slot cannot be attributed.', 409);
  if (lookup.w1) {
    if (slot.hasCandidate)
      throw new OperationError(
        'recovery_required',
        'An unexplained candidate remains after restore.',
        409
      );
    if (slot.hasPredecessor) await verifyKept(keptWorkspaceOf(lookup));
    return slot.hasPredecessor ? 'predecessor' : null;
  }
  if (lookup.w2) {
    if (slot.hasPredecessor)
      throw new OperationError(
        'recovery_required',
        'An unexplained predecessor remains after reversal.',
        409
      );
    return slot.hasCandidate ? 'candidate' : null;
  }
  if (
    !lookup.isLatest ||
    lookup.record.lifecycleState !== 'restoring' ||
    lookup.record.registryRevision !== w7Revision
  )
    throw new OperationError('recovery_required', 'The restore slot has no current start.', 409);
  return 'open';
}

async function reconcileRestoreSlots(
  dataRoot: string,
  scan: FileWorkerWorkspaceRestoreScan,
  held: Set<string>,
  check: (slot: FileWorkerWorkspaceRestoreSlotEntry) => ReturnType<typeof validateRestoreSlot>
) {
  for (const { workspaceId, message } of scan.failures) {
    held.add(workspaceId);
    refuseScope(dataRoot, {
      scope: 'workspace',
      id: workspaceId,
      check: 'recovery',
      reasonCategory: 'unreadable',
      cause: new Error(message),
    });
  }
  // No reversal or retirement until the entire scan has been reconciled.
  const victims: FileWorkerWorkspaceRestoreSlotEntry[] = [];
  for (const slot of scan.slots) {
    if (held.has(slot.workspaceId)) continue;
    try {
      const victim = await check(slot);
      if (victim === 'candidate' || victim === 'predecessor') victims.push(slot);
    } catch (error) {
      held.add(slot.workspaceId);
      refuseScope(dataRoot, {
        scope: 'workspace',
        id: slot.workspaceId,
        check: 'recovery',
        cause: error,
      });
    }
  }
  return victims;
}

/** Hold before migration can configure SQLite or reap files. Recovery rechecks under the workers. */
export async function preflightWorkspaceRestores(
  dataRoot: string,
  scan: FileWorkerWorkspaceRestoreScan,
  read: (slot: FileWorkerWorkspaceRestoreSlotEntry) => Parameters<typeof validateRestoreSlot>[1],
  verify: (input: {
    dataRoot: string;
    workspaceId: string;
    kept: FileWorkerKeptWorkspace;
  }) => Promise<void>
) {
  await reconcileRestoreSlots(dataRoot, scan, new Set(), (slot) =>
    validateRestoreSlot(slot, read(slot), (kept) =>
      verify({ dataRoot, workspaceId: slot.workspaceId, kept })
    )
  );
}

/**
 * Boot recovery for `Restoring` Workspaces and leftover `workspaces/.restore/` slots left
 * unfinished by a prior crash (`design-ws-restore-1222.md`).
 *
 * Uses the exact same deterministic three-layout reversal as runtime for overwrite-restore W7 rows
 * (quarantining ONLY the affected Workspace on contradictory layouts), finishes `W1 -> Active` or
 * `W3 -> Deleted` for null-predecessor creation rows (removing unpublished gen 1 only after W3),
 * and finishes committed victim retirement (`P` after W1, `S` after W2) for any remaining slots.
 */
export async function recoverRestoringWorkspaces(
  dataRoot: string,
  options?: {
    readonly publishActiveWorkspace?: (workspaceId: string) => Promise<void>;
    readonly reloadRecoveredWorkspace?: ReloadRestoredWorkspace;
  }
): Promise<void> {
  const client = getCoreStorageClient(dataRoot);
  const core = coreTarget(dataRoot);
  const listed = await readCoreWorkspaceRegistryOffMain(dataRoot, { kind: 'restoring-list' });
  // Verify the shared namespace before any reversal. A bad Workspace may have no readable revision.
  // An unpublished creation may be checked again. Its admission hold stays until verification
  // and activation succeed. The current slot scan can still block that check.
  const unpublished = new Set(
    listed.kind === 'restoring-list'
      ? listed.records
          .filter((row) => row.activeDbGeneration === null)
          .map((row) => row.workspaceId)
      : []
  );
  const held = new Set<string>();
  for (const failure of scopeAdmissionFailures(dataRoot)) {
    if (failure.scope !== 'workspace' || failure.check !== 'recovery') continue;
    if (
      failure.detail === 'unpublished-candidate-kept' &&
      failure.stage === undefined &&
      unpublished.has(failure.id)
    )
      continue;
    held.add(failure.id);
  }
  const hold = (workspaceId: string, cause: unknown) => {
    held.add(workspaceId);
    refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'recovery', cause });
  };
  const inspectSlots = async () =>
    reconcileRestoreSlots(
      dataRoot,
      await fileWorkerScanWorkspaceRestoreSlots(dataRoot),
      held,
      (slot) => checkWorkspaceRestoreSlot(dataRoot, slot, { caller: CORE_CALLER })
    );
  let remainingSlots = await inspectSlots();
  if (listed.kind === 'restoring-list') {
    for (const row of listed.records) {
      if (held.has(row.workspaceId)) continue;
      if (row.activeDbGeneration !== null) {
        try {
          await reverseRestore(dataRoot, {
            caller: CORE_CALLER,
            workspaceId: row.workspaceId,
            w7Revision: row.registryRevision,
            predecessorGeneration: row.activeDbGeneration,
            reloadRecoveredWorkspace: options?.reloadRecoveredWorkspace,
          });
        } catch (error) {
          hold(row.workspaceId, error);
        }
        continue;
      }
      try {
        const verified = await client.write(core, workspaceStorageOperations.ops.generationStage, {
          caller: CORE_CALLER,
          stage: {
            dataRoot,
            workspaceId: row.workspaceId,
            ownerUserId: row.ownerUserId,
            generation: 1,
            name: DEFAULT_PERSONAL_WORKSPACE_NAME,
            verifyOnly: true,
          },
        });
        if (verified.value.verified) {
          await client.write(core, workspaceStorageOperations.ops.lifecycleActivate, {
            caller: CORE_CALLER,
            activate: {
              dataRoot,
              workspaceId: row.workspaceId,
              generation: 1,
              expectedRegistryRevision: row.registryRevision,
              ...(verified.value.workspaceKind === 'personal'
                ? { bindPersonalForUserId: row.ownerUserId }
                : {}),
            },
          });
          await options?.publishActiveWorkspace?.(row.workspaceId);
          invalidateWorkspaceMembershipSnapshot(dataRoot, row.workspaceId);
          const priorFailure = scopeAuthorityFailure(dataRoot, 'workspace', row.workspaceId);
          if (priorFailure?.check === 'recovery' && priorFailure.stage === undefined) {
            settleWorkspaceRecoveryScope({ dataRoot, failure: priorFailure });
          }
        } else if (verified.value.outcome === 'incomplete') {
          await client.write(core, workspaceStorageOperations.ops.lifecycleAbortCreate, {
            caller: CORE_CALLER,
            abort: {
              dataRoot,
              workspaceId: row.workspaceId,
              expectedRegistryRevision: row.registryRevision,
            },
          });
          removeUnpublishedWorkspaceGeneration(
            workspaceGenerationPath(workspaceLiveDir(dataRoot, row.workspaceId), row.workspaceId, 1)
          );
        } else {
          held.add(row.workspaceId);
          // A-STO-58: an unverifiable candidate keeps its files and reservation; only this Workspace stays closed.
          refuseScope(dataRoot, {
            scope: 'workspace',
            id: row.workspaceId,
            check: 'recovery',
            reasonCategory: verified.value.reasonCategory ?? 'unreadable',
            detail: 'unpublished-candidate-kept',
          });
        }
      } catch (error) {
        held.add(row.workspaceId);
        logRedactedErrorCause('workspace-recovery-unverifiable', error, {
          workspaceId: row.workspaceId,
        });
        refuseScope(dataRoot, {
          scope: 'workspace',
          id: row.workspaceId,
          check: 'recovery',
          reasonCategory: 'unreadable',
          detail: 'unpublished-candidate-kept',
          cause: error,
        });
      }
    }
  }

  // Finish committed victim retirement (P after W1, S after W2) for any leftover .restore slots.
  if (listed.kind === 'restoring-list' && listed.records.length > 0)
    remainingSlots = await inspectSlots();
  for (const slot of remainingSlots) {
    if (held.has(slot.workspaceId)) continue;
    try {
      const victim = await checkWorkspaceRestoreSlot(dataRoot, slot, { caller: CORE_CALLER });
      const { workspaceId, w7Revision } = slot;
      if (victim === 'predecessor') {
        await removeReplacedWorkspace(dataRoot, { workspaceId, w7Revision });
      } else if (victim === 'candidate') {
        await fileWorkerRetireWorkspaceRestoreSlot({ dataRoot, workspaceId, w7Revision, victim });
      } else {
        throw new Error('The restore ending changed before cleanup.');
      }
    } catch (error) {
      hold(slot.workspaceId, error);
    }
  }
}

/** Transfers Workspace ownership off-Main under the per-Workspace membership gate. */
export async function transferWorkspaceOwnershipOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly targetUserId: string;
    readonly requestId: string;
    readonly expectedRegistryRevision: number;
  }
): Promise<CoreWorkspaceRegistryRecord> {
  const actor = requireActingUser(input.caller);
  return withWorkspaceMembershipGate(dataRoot, input.workspaceId, async () => {
    const outcome = await getCoreStorageClient(dataRoot).write(
      coreTarget(dataRoot),
      workspaceStorageOperations.ops.ownershipTransfer,
      {
        caller: actor,
        transfer: {
          workspaceId: input.workspaceId,
          targetUserId: input.targetUserId,
          requestId: input.requestId,
          expectedRegistryRevision: input.expectedRegistryRevision,
        },
      }
    );
    invalidateWorkspaceMembershipSnapshot(dataRoot, input.workspaceId);
    return outcome.value;
  });
}

/** Removes or leaves a Workspace membership off-Main under the per-Workspace membership gate. */
export async function removeWorkspaceMemberOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly mode: 'remove' | 'leave';
    readonly workspaceId: string;
    readonly memberUserId: string;
    readonly requestId: string;
    readonly expectedRevision: number;
  }
): Promise<WorkspaceMember> {
  const actor = requireActingUser(input.caller);
  return withWorkspaceMembershipGate(dataRoot, input.workspaceId, async () => {
    const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'write' });
    const outcome = await getCoreStorageClient(dataRoot).write(
      target,
      workspaceStorageOperations.ops.memberRemove,
      {
        caller: actor,
        remove: {
          mode: input.mode,
          workspaceId: input.workspaceId,
          memberUserId: input.memberUserId,
          requestId: input.requestId,
          expectedRevision: input.expectedRevision,
        },
      }
    );
    invalidateWorkspaceMembershipSnapshot(dataRoot, input.workspaceId);
    await deliverWaitingOutcomes(dataRoot, input.workspaceId);
    await settleWorkspaceSharingServerAuditOffMain(dataRoot, {
      workspaceId: input.workspaceId,
      action: input.mode === 'leave' ? 'workspace.leave' : 'workspace.member.remove',
      actorUserId: actor.userId,
      subjectUserId: outcome.value.userId,
      requestId: input.requestId,
      resource: `workspace-member:${input.workspaceId}:${outcome.value.userId}`,
      resourceRevision: outcome.value.revision,
      summary: input.mode === 'leave' ? 'Workspace member left.' : 'Workspace member removed.',
    });
    return outcome.value;
  });
}

/** Records one idempotent server-audit mirror for a committed Workspace sharing mutation. */
export async function settleWorkspaceSharingServerAuditOffMain(
  dataRoot: string,
  audit: {
    readonly workspaceId: string;
    readonly action:
      | 'workspace.invitation.create'
      | 'workspace.invitation.accept'
      | 'workspace.invitation.decline'
      | 'workspace.invitation.revoke'
      | 'workspace.invitation.redeem'
      | 'workspace.member.remove'
      | 'workspace.leave'
      | 'workspace.access.recover.add-self-as-member';
    readonly actorUserId: string;
    readonly subjectUserId?: string;
    readonly requestId: string;
    readonly resource: string;
    readonly resourceRevision: number;
    readonly summary: string;
  }
): Promise<void> {
  await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    workspaceStorageOperations.ops.sharingServerAudit,
    { caller: CORE_CALLER, audit }
  );
}

/** Performs bounded administrator Workspace access recovery off-Main under the membership gate. */
export async function recoverWorkspaceAccessOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly action: 'add-self-as-member' | 'transfer-ownership-to-self';
    readonly requestId: string;
    readonly expectedRegistryRevision: number;
  }
): Promise<WorkspaceAccessRecoveryState> {
  const actor = requireActingUser(input.caller);
  return withWorkspaceMembershipGate(dataRoot, input.workspaceId, async () => {
    const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId: input.workspaceId,
    });
    if (reg.kind !== 'registry' || !reg.record || reg.record.lifecycleState !== 'active') {
      throw new OperationError(
        WORKSPACE_ACCESS_DENIED.code,
        WORKSPACE_ACCESS_DENIED.message,
        WORKSPACE_ACCESS_DENIED.status
      );
    }
    const personal = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'personal-workspace',
      userId: reg.record.ownerUserId,
    });
    if (personal.kind === 'personal-workspace' && personal.workspaceId === input.workspaceId) {
      throw new OperationError(
        'quick_chat_not_shareable',
        'Personal Workspaces cannot be shared.',
        409
      );
    }
    if (
      input.action === 'add-self-as-member' &&
      reg.record.registryRevision !== input.expectedRegistryRevision
    ) {
      throw new OperationError('revision_conflict', 'Workspace revision conflict.', 409);
    }
    const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'write' });
    const admitted = await getCoreStorageClient(dataRoot).write(
      target,
      workspaceStorageOperations.ops.memberAdmitRecovery,
      {
        caller: actor,
        admit: {
          workspaceId: input.workspaceId,
          requestId: input.requestId,
        },
      }
    );
    let currentRegistry = reg.record;
    if (input.action === 'transfer-ownership-to-self') {
      const transferred = await getCoreStorageClient(dataRoot).write(
        coreTarget(dataRoot),
        workspaceStorageOperations.ops.accessRecoverOwner,
        {
          caller: actor,
          transfer: {
            workspaceId: input.workspaceId,
            targetUserId: actor.userId,
            requestId: input.requestId,
            expectedRegistryRevision: input.expectedRegistryRevision,
          },
        }
      );
      currentRegistry = transferred.value;
    } else {
      await settleWorkspaceSharingServerAuditOffMain(dataRoot, {
        workspaceId: input.workspaceId,
        action: 'workspace.access.recover.add-self-as-member',
        actorUserId: actor.userId,
        requestId: input.requestId,
        resource: `workspace:${input.workspaceId}`,
        resourceRevision: currentRegistry.registryRevision,
        summary: 'Workspace access recovered.',
      });
    }
    invalidateWorkspaceMembershipSnapshot(dataRoot, input.workspaceId);
    return {
      workspaceId: input.workspaceId,
      ownerUserId: currentRegistry.ownerUserId,
      administratorMembershipStatus: admitted.value.status,
      registryRevision: currentRegistry.registryRevision,
    };
  });
}
