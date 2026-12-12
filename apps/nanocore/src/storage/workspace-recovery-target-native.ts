import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { deriveEntityId, verifyLifecycleGate } from '@openkit/protocol';
import { assertCanonicalDirectory } from '@openkit/storage';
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
import { accessDenied } from '../workspace-sharing-operations.js';
import { applyAutomationDefinitionInDb } from './automation-definition-native.js';
import { commandInputHash, presentControlFacts } from './control-store-input.js';
import { ControlProductPreconditionError } from './control-store-product-records.js';
import { assertControlProductWriter } from './control-store-products.js';
import type { ControlWorkspaceRestorePublication } from './control-store-worker-protocol.js';
import { type CoreDb, readWorkspaceLifecycle } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import type { WorkspaceBackupManifest } from './workspace-backup-bundle.js';
import { validateWorkspaceMoveMapping } from './workspace-move-mapping.js';
import {
  recordWorkspaceOwnerMembership,
  resolvePersonalWorkspaceIdInDb,
} from './workspace-owner-records.js';
import type {
  WorkspaceRecoveryCliArgs,
  WorkspaceRecoveryCliReport,
} from './workspace-recovery-cli.js';
import { WorkspaceRecoveryError } from './workspace-recovery-error.js';
import {
  finishRecoveryExecution,
  listRecoveryExecutions,
  prepareRecoveryExecution,
  type RecoveryProof,
  readRecoveryExecution,
  readRecoveryProofContent,
  refuseRecovery,
  reviseRecoveryProof,
  validateRecoveryProof,
} from './workspace-recovery-journal.js';
import {
  type ControlRecoverySourcePreparationInput,
  type ControlRecoveryTargetPreparationInput,
  ControlRecoveryTargetPreparationInputSchema,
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

/** Pauses the current recurring graph and cancels the exact pending admissions in the caller's Core transaction. */
function pauseWorkspaceRestoreScheduling(
  core: CoreDb,
  workspaceId: string,
  ownerId: string,
  now: string
): void {
  const schedules = core.sqlite
    .prepare(
      "SELECT id, revision FROM recurring_schedules WHERE workspace_id=? AND status='active'"
    )
    .all(workspaceId) as { id: string; revision: number }[];
  for (const row of schedules)
    applyAutomationDefinitionInDb(
      core,
      ownerId,
      { action: 'update', id: row.id, input: { expectedRevision: row.revision, status: 'paused' } },
      now
    );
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
          ? sql`NOT EXISTS (SELECT 1 FROM idempotency_requests WHERE request_key = ${restoreInventoryKey(workspaceId)})`
          : sql`1 = 1`
      )
    )
    .run();
  if (updated.changes !== 1) throw new ControlProductPreconditionError();
  invalidateWorkspaceMembershipSnapshot(core.dataRoot, workspaceId);
  sqlite
    .prepare(`INSERT INTO idempotency_requests
    (request_key, command_name, request_id, scope_json, input_hash, response_kind, response_id, response_json, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, 'storage-receipt', ?, ?, ?, ?)`)
    .run(
      JSON.stringify([command, workspaceId, requestId]),
      command,
      requestId,
      JSON.stringify({ coreId: 'server', targetWorkspaceId: workspaceId }),
      inputHash,
      workspaceId,
      result,
      at,
      input.expiresAt ?? null
    );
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
          403
        );
      }
    }
  } else if (value.deletedRecovery) refuseRecovery('request-conflict');
}

/** Reads Core-owned immutable proof bound to this opening's exact original recovery scope. */
export function prepareControlRecoveryTargetPreparation(
  core: CoreDb,
  input: ControlRecoveryTargetPreparationInput
): RecoveryProof | undefined {
  if (core.scope !== 'core') throw new ControlProductPreconditionError();
  if (isSourcePreparation(input)) return prepareSourceProof(core, input);
  if (input.kind === 'abandon') return undefined;
  const root = `${resolve(core.dataRoot)}.workspace-recovery-${input.admissionId}`;
  // Retained descriptor paths remain historical after a data-root move; they do not choose the file root.
  const owned =
    input.kind === 'prepare' ? undefined : readRecoveryExecution(core, input.admissionId);
  if (
    input.kind !== 'prepare' &&
    (!owned ||
      owned.workspace_id !== input.workspaceId ||
      owned.revision !== input.expectedRevision ||
      commandInputHash(owned.proof) !== input.proofHash)
  )
    refuseRecovery('recovery-required');
  const candidate = owned?.candidate_ref ?? join(root, 'workspaces', input.workspaceId);
  try {
    assertCanonicalDirectory(root);
    if (realpathSync(root) !== root) refuseRecovery('recovery-required');
    const proof = readRecoveryProofContent(
      core.dataRoot,
      input.admissionId,
      candidate,
      input.file
    ).originalProof;
    if (
      proof.manifest.workspaceId !== input.workspaceId ||
      (proof.input.command !== 'restore' && proof.input.command !== 'move-in')
    )
      refuseRecovery('request-conflict');
    if (
      proof.input.command === 'restore' &&
      proof.manifest.sourceDeploymentId !== readDataRootLayoutMarker(core.dataRoot).deploymentId
    )
      refuseRecovery('deployment-mismatch');
    return proof;
  } catch (error) {
    if (error instanceof WorkspaceRecoveryError) throw error;
    return refuseRecovery('recovery-required');
  }
}

/** Distinguishes the four original source stages from the existing target stages. */
function isSourcePreparation(
  input: ControlRecoveryTargetPreparationInput
): input is ControlRecoverySourcePreparationInput {
  return (
    input.kind === 'source-prepare' ||
    input.kind === 'source-finish' ||
    input.kind === 'source-abandon-preseal' ||
    input.kind === 'source-abandon-final'
  );
}

/** Native preparation reads the complete source proof off Main without adding a message-size restriction. */
function prepareSourceProof(
  core: CoreDb,
  input: ControlRecoverySourcePreparationInput
): RecoveryProof {
  const root = join(resolve(core.dataRoot), 'server/backups/workspaces', input.workspaceId);
  assertCanonicalDirectory(root);
  if (realpathSync(root) !== root) refuseRecovery('recovery-required');
  const candidate = join(root, input.admissionId);
  const owned =
    input.kind === 'source-prepare' ? undefined : readRecoveryExecution(core, input.admissionId);
  if (
    input.kind !== 'source-prepare' &&
    (!owned ||
      owned.workspace_id !== input.workspaceId ||
      owned.candidate_ref !== candidate ||
      owned.revision !== input.expectedRevision ||
      commandInputHash(owned.proof) !== input.proofHash)
  )
    refuseRecovery('recovery-required');
  const proof = readRecoveryProofContent(
    core.dataRoot,
    input.admissionId,
    candidate,
    input.file
  ).originalProof;
  if (
    proof.manifest.workspaceId !== input.workspaceId ||
    proof.manifest.purpose !== 'move' ||
    (proof.input.command !== 'capture' && proof.input.command !== 'move-out')
  )
    refuseRecovery('request-conflict');
  if (proof.manifest.sourceDeploymentId !== readDataRootLayoutMarker(core.dataRoot).deploymentId)
    refuseRecovery('deployment-mismatch');
  return proof;
}

/** Applies one original source proof/report stage; the caller's actual-post closure retains its live freeze. */
function applySourcePreparation(
  core: CoreDb,
  input: ControlRecoverySourcePreparationInput,
  proof: RecoveryProof | undefined
): void {
  if (!proof) refuseRecovery('recovery-required');
  // A native authority change can commit ahead of this queued source stage after Main's last check.
  assertTargetAuthority(core, {
    workspaceId: input.workspaceId,
    authority: { mode: 'live', actor: input.authority.actor },
    deletedRecovery: undefined,
  });
  const candidate = join(
    resolve(core.dataRoot),
    'server/backups/workspaces',
    input.workspaceId,
    input.admissionId
  );
  validateRecoveryProof(input.admissionId, candidate, proof);
  if (
    proof.manifest.workspaceId !== input.workspaceId ||
    proof.manifest.purpose !== 'move' ||
    (proof.input.command !== 'capture' && proof.input.command !== 'move-out')
  )
    refuseRecovery('request-conflict');
  if (proof.manifest.sourceDeploymentId !== readDataRootLayoutMarker(core.dataRoot).deploymentId)
    refuseRecovery('deployment-mismatch');
  if (input.kind === 'source-prepare') {
    if (proof.result.command !== 'capture' || proof.result.disposition !== 'prepared')
      refuseRecovery('request-conflict');
    prepareRecoveryExecution(core, input.admissionId, candidate, proof);
    return;
  }
  const owned = readRecoveryExecution(core, input.admissionId);
  if (
    !owned ||
    owned.workspace_id !== input.workspaceId ||
    owned.candidate_ref !== candidate ||
    owned.revision !== input.expectedRevision ||
    commandInputHash(owned.proof) !== input.proofHash ||
    !equalExcept(proof, owned.proof, ['result'])
  )
    refuseRecovery('recovery-required');
  const report = proof.result;
  if (
    report.selection?.kind !== 'capture' ||
    report.selection.backupId !== input.admissionId ||
    report.workspaceId !== input.workspaceId
  )
    refuseRecovery('request-conflict');
  if (input.kind === 'source-finish') {
    if (
      report.command !== 'finish' ||
      report.disposition !== 'moved-out' ||
      report.nextAction !== 'reactivate'
    )
      refuseRecovery('request-conflict');
  } else if (
    report.command !== 'abandon' ||
    (input.kind === 'source-abandon-preseal'
      ? report.disposition !== 'quarantined' || report.nextAction !== 'abandon'
      : report.disposition !== 'abandoned' || report.nextAction !== 'none')
  )
    refuseRecovery('request-conflict');
  ControlRecoveryTargetRegistrationResultSchema.parse(report);
  finishRecoveryExecution(
    core,
    input.admissionId,
    input.kind === 'source-finish' ? 'finished' : 'abandoned',
    report
  );
}

/** Compares original facts while allowing only the fields changed by one existing lifecycle stage. */
function equalExcept(left: object, right: object, keys: readonly string[]): boolean {
  const rest = (value: object) =>
    Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
  return isDeepStrictEqual(rest(left), rest(right));
}

/** Applies one whole original Core stage; candidate work and retirement stay outside SQL. */
export function applyControlRecoveryTargetPreparation(
  core: CoreDb,
  raw: ControlRecoveryTargetPreparationInput,
  proof: RecoveryProof | undefined
): void {
  assertControlProductWriter(core.sqlite);
  if (core.scope !== 'core') throw new ControlProductPreconditionError();
  const input = ControlRecoveryTargetPreparationInputSchema.parse(raw);
  if (isSourcePreparation(input)) {
    applySourcePreparation(core, input, proof);
    return;
  }
  assertTargetAuthority(core, input);
  if (input.kind === 'prepare') {
    if (!proof || proof.candidateDigest || proof.result.disposition !== 'quarantined')
      refuseRecovery('recovery-required');
    const workspaceId = input.workspaceId;
    if (
      readRecoveryExecution(core, input.admissionId) ||
      listRecoveryExecutions(core, workspaceId).some(
        (row) =>
          row.state === 'prepared' ||
          (row.state === 'abandoned' && row.proof.result.disposition !== 'abandoned')
      )
    )
      refuseRecovery('recovery-required');
    const lifecycle = getWorkspaceRegistryLifecycleFact(core, workspaceId);
    if (proof.input.command === 'restore') {
      if (
        !lifecycle ||
        (input.deletedRecovery ? lifecycle.status !== 'deleted' : lifecycle.status !== 'active')
      )
        refuseRecovery('workspace-unavailable');
      if (input.deletedRecovery) {
        const deletion = input.deletedRecovery.deletion;
        if (
          deletion.workspaceId !== workspaceId ||
          deletion.recoveryBackupId !== proof.manifest.backupId ||
          deletion.recoveryBackupManifestDigest !== proof.capture.manifestDigest ||
          deletion.originalOwnerUserId !== proof.manifest.accounts.ownerId ||
          lifecycle.registryRevision !== deletion.expectedRegistryRevision + 2
        )
          refuseRecovery('recovery-required');
      }
    } else if (proof.input.command === 'move-in') {
      if (
        lifecycle ||
        listRecoveryExecutions(core, workspaceId).some(
          (row) => row.state !== 'abandoned' || row.proof.result.disposition !== 'abandoned'
        )
      )
        refuseRecovery('identity-collision');
      validateRecoveryTargetMapping(
        core,
        proof.input,
        proof.manifest,
        proof.capture.manifestDigest
      );
    } else refuseRecovery('request-conflict');
    const candidate = join(
      `${resolve(core.dataRoot)}.workspace-recovery-${input.admissionId}`,
      'workspaces',
      workspaceId
    );
    prepareRecoveryExecution(core, input.admissionId, candidate, proof);
    return;
  }
  const owned = readRecoveryExecution(core, input.admissionId);
  if (
    !owned ||
    owned.workspace_id !== input.workspaceId ||
    owned.revision !== input.expectedRevision ||
    commandInputHash(owned.proof) !== input.proofHash
  )
    refuseRecovery('recovery-required');
  if (owned.proof.input.command !== 'restore' && owned.proof.input.command !== 'move-in')
    refuseRecovery('request-conflict');
  if (input.kind === 'abandon') {
    if (owned.state === 'finished') refuseRecovery('request-conflict');
    finishRecoveryExecution(core, input.admissionId, 'abandoned');
    return;
  }
  if (!proof || !equalExcept(proof, owned.proof, ['candidateDigest', 'result']))
    refuseRecovery('recovery-required');
  if (input.kind === 'proof') {
    if (
      owned.state !== 'prepared' ||
      owned.proof.candidateDigest ||
      !proof.candidateDigest ||
      !equalExcept(proof.result, owned.proof.result, ['restrictedRecovery'])
    )
      refuseRecovery('recovery-required');
    if (
      getWorkspaceRegistryLifecycleFact(core, input.workspaceId)?.status === 'deleted' &&
      !input.deletedRecovery
    )
      refuseRecovery('recovery-required');
    validateRecoveryTargetMapping(
      core,
      proof.input as Extract<WorkspaceRecoveryCliArgs, { command: 'restore' | 'move-in' }>,
      proof.manifest,
      proof.capture.manifestDigest
    );
    ControlRecoveryTargetRegistrationResultSchema.parse(proof.result);
    reviseRecoveryProof(core, owned, proof);
    return;
  }
  const report = proof.result;
  if (
    owned.state !== 'abandoned' ||
    proof.candidateDigest !== owned.proof.candidateDigest ||
    report.command !== 'abandon' ||
    report.disposition !== 'abandoned' ||
    report.nextAction !== 'none' ||
    report.selection?.kind !== 'admission' ||
    report.selection.requestId !== input.admissionId ||
    !equalExcept(report, owned.proof.result, ['command', 'disposition', 'selection', 'nextAction'])
  )
    refuseRecovery('recovery-required');
  ControlRecoveryTargetRegistrationResultSchema.parse(report);
  finishRecoveryExecution(core, input.admissionId, 'abandoned', report);
}
