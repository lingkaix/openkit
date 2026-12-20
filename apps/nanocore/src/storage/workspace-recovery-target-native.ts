import { isDeepStrictEqual } from 'node:util';
import { deriveEntityId, verifyLifecycleGate } from '@openkit/protocol';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { recordServerAuditEvent } from '../audit-events.js';
import {
  invalidateWorkspaceMembershipSnapshot,
  isCanonicalUserActive,
  workspaceRegistry,
} from '../auth/identity-port.js';
import {
  DeploymentAdminRequiredError,
  evaluateProductAuthorization,
  requireAdministratorOperation,
} from '../auth/operation-authorizer.js';
import {
  admitWorkspaceMemberInWorkspaceDb,
  closeWorkspaceMembershipReaderHandle,
  readWorkspaceMembershipSnapshotInWorker,
  seedMovedWorkspaceMembershipInDb,
  withWorkspaceMembershipWriteTransaction,
} from '../auth/workspace-membership-native.js';
import { OperationError } from '../operation-error.js';
import { cancelSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  getWorkspaceRegistryLifecycleFact,
  recoverDeletedWorkspaceRegistry,
} from '../workspace-sharing.js';
import { notExistsIdempotencyReceiptSql } from './command-request-records.js';
import {
  assertControlProductWriter,
  ControlProductPreconditionError,
} from './control-product-writer.js';
import { commandInputHash, presentControlFacts } from './control-store-input.js';
import type { ControlWorkspaceRestorePublication } from './control-store-worker-protocol.js';
import { type CoreDb, readWorkspaceLifecycle } from './db.js';
import { insertWorkspaceStorageReceiptRow } from './receipt-table-writes.js';
import type { WorkspaceBackupManifest } from './workspace-backup-bundle.js';
import { accessDenied } from './workspace-lifecycle-receipts.js';
import { validateWorkspaceMoveMapping } from './workspace-move-mapping.js';
import {
  recordWorkspaceOwnerMembership,
  resolvePersonalWorkspaceIdInDb,
} from './workspace-owner-records.js';
import type {
  WorkspaceRecoveryCliArgs,
  WorkspaceRecoveryCliReport,
} from './workspace-recovery-cli.js';
import {
  finishRecoveryExecution,
  readRecoveryExecution,
  refuseRecovery,
} from './workspace-recovery-journal.js';
import {
  type ControlRecoveryTargetRegistrationInput,
  ControlRecoveryTargetRegistrationInputSchema,
  ControlRecoveryTargetRegistrationResultSchema,
} from './workspace-recovery-target-codecs.js';
import { restoreInventoryKey } from './workspace-restore-inventory.js';

/** Applies the whole original Core target registration/result tuple in its existing savepoint and FULL commit. */
export function applyControlRecoveryTargetRegistration(
  core: CoreDb,
  raw: ControlRecoveryTargetRegistrationInput
): WorkspaceRecoveryCliReport {
  assertControlProductWriter(core.sqlite);
  if (core.scope !== 'core') throw new ControlProductPreconditionError();
  const value = ControlRecoveryTargetRegistrationInputSchema.parse(raw);
  const owned = readRecoveryExecution(core, value.admissionId);
  if (
    !owned ||
    owned.workspace_id !== value.workspaceId ||
    owned.revision !== value.expectedRevision ||
    owned.state !== 'prepared' ||
    commandInputHash(owned.proof) !== value.proofHash ||
    !owned.proof.candidateDigest
  )
    refuseRecovery('recovery-required');
  const input = owned.proof.input;
  if (input.command !== 'restore' && input.command !== 'move-in')
    refuseRecovery('request-conflict');
  const workspaceId = owned.workspace_id;
  if (
    getWorkspaceRegistryLifecycleFact(core, workspaceId)?.status === 'deleted' &&
    !value.deletedRecovery
  )
    refuseRecovery('recovery-required');
  assertTargetAuthority(core, value);
  const map = validateRecoveryTargetMapping(
    core,
    input,
    owned.proof.manifest,
    owned.proof.capture.manifestDigest
  );
  let report: WorkspaceRecoveryCliReport = {
    ...owned.proof.result,
    disposition: input.command === 'restore' ? 'restored' : 'imported',
    droppedSourceMemberIds: map?.droppedSourceMemberIds ?? [],
    nextAction: 'none',
  };
  if (input.command === 'move-in') {
    if (
      core.sqlite.prepare('SELECT 1 FROM workspace_registry WHERE workspace_id=?').get(workspaceId)
    )
      refuseRecovery('identity-collision');
    recordWorkspaceOwnerMembership({
      coreDb: core,
      workspaceId,
      ownerUserId: input.targetOwnerId,
      publish: false,
    });
    const now = new Date().toISOString();
    const targetMemberUserIds = [
      ...new Set(map!.accountMap.memberMappings.map((pair) => pair.targetAccountId)),
    ];
    withWorkspaceMembershipWriteTransaction(core.dataRoot, workspaceId, 1, (wsSqlite) =>
      seedMovedWorkspaceMembershipInDb(wsSqlite, {
        workspaceId,
        targetOwnerId: input.targetOwnerId,
        targetMemberUserIds,
        nowIso: now,
      })
    );
  } else {
    pauseWorkspaceRestoreScheduling(
      core,
      workspaceId,
      owned.proof.manifest.accounts.ownerId,
      new Date().toISOString()
    );
  }
  if (value.deletedRecovery) {
    const { deletion, actorId } = value.deletedRecovery;
    if (
      input.command !== 'restore' ||
      deletion.workspaceId !== workspaceId ||
      deletion.recoveryBackupId !== owned.backup_id ||
      deletion.recoveryBackupManifestDigest !== owned.proof.capture.manifestDigest ||
      deletion.originalOwnerUserId !== owned.proof.manifest.accounts.ownerId
    )
      refuseRecovery('request-conflict');
    const registry = recoverDeletedWorkspaceRegistry({
      coreDb: core,
      workspaceId,
      originalOwnerUserId: deletion.originalOwnerUserId,
      expectedRegistryRevision: deletion.expectedRegistryRevision + 2,
    });
    report = {
      ...report,
      currentRevision: registry.registryRevision,
      selection: { kind: 'admission', requestId: owned.admission_id },
    };
    recordServerAuditEvent({
      action: 'workspace.deleted-recover',
      actor: { kind: 'user', id: actorId },
      category: 'command',
      coreDb: core,
      outcome: 'succeeded',
      requestId: owned.admission_id,
      resource: `workspace:${workspaceId}`,
      resourceRevision: registry.registryRevision,
      summary: 'Original deleted Workspace restored from its final fenced backup.',
      workspaceId,
    });
  }
  if (!ControlRecoveryTargetRegistrationResultSchema.safeParse(report).success)
    refuseRecovery('recovery-required');
  finishRecoveryExecution(core, owned.admission_id, 'finished', report);
  return report;
}

/** Cancels the exact pending admissions in the caller's Core transaction. */
function pauseWorkspaceRestoreScheduling(
  core: CoreDb,
  workspaceId: string,
  _ownerId: string,
  _now: string
): void {
  const queued = core.sqlite
    .prepare(
      "SELECT queue_entry_id FROM scheduler_admission_entries WHERE workspace_id=? AND status IN ('queued','denied')"
    )
    .all(workspaceId) as { queue_entry_id: string }[];
  for (const row of queued)
    cancelSchedulerAdmissionEntry(core, { workspaceId, queueEntryId: row.queue_entry_id });
}

/** Selects the verified generation and records its original W1 result in one Core transaction. */
export function publishWorkspaceW1InDb(
  core: CoreDb,
  input: ControlWorkspaceRestorePublication
): void {
  const { sqlite } = core;
  const { workspaceId, ownerId, generation, revision, requestId, inputHash, result, command, at } =
    input;
  const next = (generation ?? 0) + 1;
  if (!sqlite.inTransaction || !Number.isSafeInteger(next) || next < 1)
    throw new ControlProductPreconditionError();
  closeWorkspaceMembershipReaderHandle(core.dataRoot, workspaceId);
  const nextSnapshot = readWorkspaceMembershipSnapshotInWorker(core.dataRoot, workspaceId, next);
  closeWorkspaceMembershipReaderHandle(core.dataRoot, workspaceId);
  const activeMembers = nextSnapshot?.members
    .filter((member) => member.status === 'active')
    .map((member) => member.user_id)
    .sort();
  if (
    !activeMembers?.includes(ownerId) ||
    activeMembers.some((memberId) => !isCanonicalUserActive(core, memberId)) ||
    (generation === null &&
      command === 'workspace.backup-restore' &&
      !isDeepStrictEqual(activeMembers, input.activeTargetMemberIds))
  ) {
    throw new ControlProductPreconditionError();
  }
  verifyLifecycleGate({
    ownerModule: 'Workspace',
    object: 'Workspace',
    edgeId: 'W1',
    originalKey: workspaceId,
    currentState: 'Restoring',
    nextState: 'Active',
    versionEvidence: { kind: 'revision', expected: revision, actual: revision },
    liveAuthority: true,
  });
  const updated = core.db
    .update(workspaceRegistry)
    .set({
      lifecycleState: 'active',
      activeDbGeneration: next,
      revision: sql`${workspaceRegistry.revision} + 1`,
      updatedAt: at,
    })
    .where(
      and(
        eq(workspaceRegistry.workspaceId, workspaceId),
        eq(workspaceRegistry.ownerUserId, ownerId),
        eq(workspaceRegistry.lifecycleState, 'restoring'),
        eq(workspaceRegistry.revision, revision),
        generation === null
          ? isNull(workspaceRegistry.activeDbGeneration)
          : eq(workspaceRegistry.activeDbGeneration, generation),
        eq(workspaceRegistry.status, 'active'),
        eq(workspaceRegistry.deleteAfter, false),
        command === 'workspace.initialize'
          ? notExistsIdempotencyReceiptSql(restoreInventoryKey(workspaceId))
          : sql`1 = 1`
      )
    )
    .run();
  if (updated.changes !== 1) throw new ControlProductPreconditionError();
  invalidateWorkspaceMembershipSnapshot(core.dataRoot, workspaceId);
  insertWorkspaceStorageReceiptRow(sqlite, {
    requestKey: JSON.stringify([command, workspaceId, requestId]),
    command,
    requestId,
    scopeJson: JSON.stringify({ coreId: 'server', targetWorkspaceId: workspaceId }),
    inputHash,
    responseId: workspaceId,
    responseJson: result,
    createdAt: at,
    expiresAt: input.expiresAt ?? null,
  });
}

/** Fresh init uses the Workspace identity as its stable W1 request key. */
export function initialWorkspaceW1(
  workspaceId: string,
  ownerId: string,
  revision: number,
  at: string
): ControlWorkspaceRestorePublication {
  return {
    workspaceId,
    ownerId,
    revision,
    at,
    generation: null,
    actorId: null,
    requestId: workspaceId.slice(3),
    command: 'workspace.initialize',
    expiresAt: new Date(Date.parse(at) + 7 * 24 * 60 * 60 * 1000).toISOString(),
    inputHash: commandInputHash({ workspaceId, ownerId }),
    result: JSON.stringify({ workspaceId, generation: 1, revision: revision + 1 }),
  };
}

/** Retained retired homes and failed W3 candidates must not be re-used for a new W1. */
export function resolvePersonalWorkspaceReservation(core: CoreDb, userId: string): string {
  let id = resolvePersonalWorkspaceIdInDb(core, userId);
  for (;;) {
    const registry = getWorkspaceRegistryLifecycleFact(core, id);
    if (!registry) return id;
    if (registry.ownerUserId !== userId)
      throw new Error('Personal Workspace ownership is contradictory.');
    const selected = readWorkspaceLifecycle(core.sqlite, id);
    if (
      registry.status !== 'retired' &&
      !(selected?.state === 'deleted' && selected.generation === null)
    )
      return id;
    id = deriveEntityId('ws', ['personal-successor', id, userId]);
  }
}

/** Publishes an init reservation; a selected generation is already past W1. */
export function activateInitialWorkspaceInDb(
  core: CoreDb,
  workspaceId: string,
  userId: string,
  at: string
): boolean {
  const fact = readWorkspaceLifecycle(core.sqlite, workspaceId);
  if (!fact || fact.ownerId !== userId)
    throw new Error('Workspace is already owned by another user.');
  if (fact.generation !== null) return false;
  // Seed initial owner membership in gen_1 Workspace DB via Identity P44 before W1 commits.
  withWorkspaceMembershipWriteTransaction(core.dataRoot, workspaceId, 1, (wsSqlite) =>
    admitWorkspaceMemberInWorkspaceDb(wsSqlite, {
      workspaceId,
      userId,
      ownerUserId: userId,
      invitationId: null,
      nowIso: at,
      allowRejoin: false,
    })
  );
  publishWorkspaceW1InDb(core, initialWorkspaceW1(workspaceId, userId, fact.revision, at));
  return true;
}

/** Applies W1 and, for overwrite restores, its recurring, Scheduler and Audit effects. */
export function applyWorkspaceRestorePublicationInDb(
  core: CoreDb,
  input: ControlWorkspaceRestorePublication
): void {
  assertControlProductWriter(core.sqlite);
  if (input.generation === null) {
    publishWorkspaceW1InDb(core, input);
    return;
  }
  const current = readWorkspaceLifecycle(core.sqlite, input.workspaceId);
  if (
    !core.sqlite.inTransaction ||
    current?.state !== 'restoring' ||
    current.revision !== input.revision ||
    current.generation !== input.generation ||
    current.ownerId !== input.ownerId ||
    current.deleteAfter !== 0
  )
    throw new ControlProductPreconditionError();
  const now = new Date();
  pauseWorkspaceRestoreScheduling(core, input.workspaceId, input.ownerId, now.toISOString());
  recordServerAuditEvent({
    action: 'workspace.restore',
    actor: input.actorId
      ? { kind: 'user', id: input.actorId }
      : { kind: 'system', id: 'openkit-operator', responsibleUserId: null },
    category: 'command',
    coreDb: core,
    outcome: 'succeeded',
    requestId: input.requestId,
    resource: `workspace:${input.workspaceId}`,
    resourceRevision: input.revision + 1,
    summary: 'Restored the Workspace from a verified backup.',
    workspaceId: input.workspaceId,
    now,
  });
  publishWorkspaceW1InDb(core, input);
}

/** Rechecks current mapping before any unpublished target effect; no source account implies a grant. */
export function validateRecoveryTargetMapping(
  core: CoreDb,
  input: Extract<WorkspaceRecoveryCliArgs, { command: 'restore' | 'move-in' }>,
  manifest: WorkspaceBackupManifest,
  manifestDigest: string
): Extract<ReturnType<typeof validateWorkspaceMoveMapping>, { disposition: 'ready' }> | undefined {
  if (input.command === 'restore') return undefined;
  const report = validateWorkspaceMoveMapping({
    manifest,
    manifestDigest,
    importingAdministratorId: input.targetOwnerId,
    targetOwnerId: input.targetOwnerId,
    memberMappings: input.memberMappings,
    targetAccounts: core.sqlite.prepare('SELECT id AS accountId, status FROM users').all() as {
      accountId: string;
      status: 'active' | 'disabled';
    }[],
  });
  if (report.disposition !== 'ready') refuseRecovery('mapping-refused');
  return report;
}

/** Reuses current native Core authority for each original target lifecycle effect. */
function assertTargetAuthority(
  core: CoreDb,
  value: Pick<
    ControlRecoveryTargetRegistrationInput,
    'workspaceId' | 'authority' | 'deletedRecovery'
  >
): void {
  const workspaceId = value.workspaceId;
  if (value.authority.mode === 'live') {
    const actor = presentControlFacts(value.authority.actor);
    if (value.deletedRecovery) {
      if (
        value.deletedRecovery.actorId !== actor.userId ||
        evaluateProductAuthorization(
          core,
          actor,
          { kind: 'workspace', workspaceId, deletedRecovery: true },
          'workspace.write',
          true
        ).effect !== 'allow'
      )
        throw accessDenied();
    } else {
      try {
        requireAdministratorOperation(core, actor, 'api.call');
      } catch (error) {
        if (!(error instanceof DeploymentAdminRequiredError)) throw error;
        throw new OperationError(
          'deployment_admin_required',
          'Current deployment administrator authority is required.',
          403,
          { cause: error }
        );
      }
    }
  } else if (value.deletedRecovery) refuseRecovery('request-conflict');
}
