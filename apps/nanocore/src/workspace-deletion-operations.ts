import { existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  RecoverDeletedWorkspaceResponseSchema,
  WorkspaceDeletionResponseSchema,
} from '@openkit/app-api-schemas';
import { readRetainedV1 } from '@openkit/protocol';
import { assertCanonicalDirectory, assertCanonicalRegularFile } from '@openkit/storage';
import { listServerAuditEvents } from './audit-events.js';
import type { Actor } from './auth/identity.js';
import { evaluateProductAuthorization } from './auth/operation-authorizer.js';
import { isScopeAdmitted, refuseScope } from './bootstrap/readiness.js';
import type { FsStore } from './lib/store.js';
import type { OperationInvocationDependencies } from './operation-composition.js';
import type { OperationImplementations } from './operation-contract.js';
import { OperationError } from './operation-error.js';
import { commandInputHash } from './runtime/idempotent-command.js';
import { getControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { workspaceRecoveryCandidateDigest } from './storage/data-root-backup.js';
import { type CoreDb, readWorkspaceLifecycle } from './storage/db.js';
import {
  readWorkspaceRecoveryBlockers,
  WORKSPACE_BACKUP_POLICY,
} from './storage/workspace-backup.js';
import { readWorkspaceSnapshotMetadata } from './storage/workspace-backup-bundle.js';
import {
  readNativeProduct,
  WorkspaceSystemRecordSchema,
} from './storage/workspace-file-records.js';
import { deleteWorkspaceGeneration } from './storage/workspace-lifecycle.js';
import type { RecoveryExecution } from './storage/workspace-recovery-journal.js';
import {
  bindWorkspaceRecoveryReadmissionNativeOwner,
  readRecoveryExecution,
  resumeWorkspaceRecoveryOwner,
} from './storage/workspace-recovery-journal.js';
import {
  activateWorkspaceRecoveryAtCore,
  admitWorkspaceBackupAtCore,
} from './storage/workspace-restore.js';
import {
  existingWorkspaceDeletionClosureRoot,
  verifyWorkspaceDeletionClosure,
} from './workspace-deletion-evidence.js';
import {
  readWorkspaceDeletionRequest,
  type WorkspaceDeletionRequestRecord,
  workspaceDeletionStagingRelativePath,
} from './workspace-deletion-request.js';
import { getWorkspaceRegistryLifecycleFact } from './workspace-sharing.js';

const CORE_RECEIPT_OWNER = { coreId: 'server' } as const;

/** Joins exact deletion requests and tombstone recovery to their existing lifecycle owners. */
export function createWorkspaceDeletionOperationImplementations(
  input: Pick<
    OperationInvocationDependencies,
    | 'coreDb'
    | 'dataRoot'
    | 'fileAdmission'
    | 'closeWorkspaceMcpSessions'
    | 'repositoryWorkspaceDb'
    | 'store'
    | 'runtimeConfigManager'
    | 'diagnosticsServices'
  >
) {
  return {
    'workspace.delete': async (value, context) => {
      if (!input.coreDb || !input.store)
        throw new OperationError(
          'workspace_deletion_unavailable',
          'Workspace deletion is unavailable.',
          503
        );
      if (
        value.confirmation !==
        `permanently-delete-workspace:${value.workspaceId}:${value.expectedRegistryRevision}`
      )
        throw new OperationError(
          'invalid_request',
          'Workspace deletion confirmation does not match.',
          400
        );
      if (context.kind !== 'public')
        throw new OperationError('workspace_access_denied', 'Workspace access denied.', 403);
      const release = input.diagnosticsServices?.releaseIdentity;
      const deleted = await deleteWorkspaceGeneration(
        {
          coreDb: input.coreDb,
          store: input.store,
          workspaceId: value.workspaceId,
          deletion:
            input.fileAdmission && release?.sourceCommit
              ? {
                  admission: input.fileAdmission,
                  release: {
                    version: release.releaseTag ?? 'source',
                    buildId: release.sourceCommit,
                  },
                }
              : undefined,
        },
        context.actor,
        value.expectedRegistryRevision,
        value.requestId
      );
      return WorkspaceDeletionResponseSchema.parse({
        deletion: {
          workspaceId: value.workspaceId,
          requestId: value.requestId,
          status: 'deleted',
          phase: deleted.cleaned ? 'cleaned' : 'deleted',
          recoveryBackupId: deleted.recoveryBackupId,
          closureId: deleted.closureId,
          retainedStaging: false,
        },
      });
    },
    'workspace.deleted-recover': async (value, context) => {
      const coreDb = input.coreDb;
      const dataRoot = input.dataRoot;
      const fileAdmission = input.fileAdmission;
      if (!coreDb || !dataRoot || !fileAdmission)
        throw new OperationError(
          'workspace_recovery_unavailable',
          'Deleted Workspace recovery is unavailable.',
          503
        );
      const accessDenied = new OperationError(
        'workspace_access_denied',
        'Workspace access denied.',
        403
      );
      if (context.kind !== 'public') throw accessDenied;
      const actor = context.actor;
      const workspaceId = value.workspaceId;
      try {
        return await recoverOriginalDeletedWorkspace(input, {
          actor,
          workspaceId,
          requestId: value.requestId,
          deletionRequestId: value.deletionRequestId,
          accessDenied,
        });
      } catch (error) {
        if (error instanceof OperationError) throw error;
        throw new OperationError(
          'recovery_required',
          'Deleted Workspace recovery requires operator inspection.',
          409
        );
      }
    },
  } satisfies Pick<OperationImplementations, 'workspace.delete' | 'workspace.deleted-recover'>;
}

/** Restores one original tombstone through the existing target admission and serving activation. */
async function recoverOriginalDeletedWorkspace(
  input: Parameters<typeof createWorkspaceDeletionOperationImplementations>[0],
  value: {
    actor: Actor;
    workspaceId: string;
    requestId: string;
    deletionRequestId: string;
    accessDenied: OperationError;
  }
) {
  const { actor, workspaceId, requestId } = value;
  const { coreDb: core, dataRoot, store, fileAdmission, runtimeConfigManager: manager } = input;
  if (!core || !dataRoot || !store || !fileAdmission || !manager) throw recoveryRequired();
  const authorize = () => {
    if (
      evaluateProductAuthorization(
        core,
        actor,
        { kind: 'workspace', workspaceId, deletedRecovery: true },
        'workspace.write',
        true
      ).effect !== 'allow'
    )
      throw value.accessDenied;
  };
  if (readWorkspaceLifecycle(core.sqlite, workspaceId)?.state === 'deleted') {
    authorize();
    throw new OperationError(
      'recovery_required',
      'This Workspace is terminal. Inspect its retained backup and deletion closure.',
      409
    );
  }
  const deletion = readWorkspaceDeletionRequest(dataRoot, workspaceId, value.deletionRequestId);
  if (!['deleted', 'cleaned'].includes(deletion.phase)) throw recoveryRequired();
  const currentAuthority = () => {
    authorize();
    const actual = readWorkspaceDeletionRequest(dataRoot, workspaceId, value.deletionRequestId);
    if (!isDeepStrictEqual(actual, deletion)) throw recoveryRequired();
    const previous = readRecoveryExecution(core, requestId);
    if (
      previous &&
      (previous.workspace_id !== workspaceId ||
        previous.backup_id !== deletion.recoveryBackupId ||
        previous.proof.capture.manifestDigest !== deletion.recoveryBackupManifestDigest ||
        previous.proof.manifest.accounts.ownerId !== deletion.originalOwnerUserId ||
        previous.proof.input.command !== 'restore' ||
        previous.proof.input.acknowledgeLostSafety)
    )
      throw recoveryRequired();
    requireTerminalDeletionTruth(
      { coreDb: core, store, workspaceId, ...(previous ? { recovery: previous } : {}) },
      deletion
    );
  };
  currentAuthority();
  const previous = readRecoveryExecution(core, requestId);
  const project = (
    report: import('./storage/workspace-recovery-cli.js').WorkspaceRecoveryCliReport
  ) =>
    RecoverDeletedWorkspaceResponseSchema.parse({
      command: 'restore',
      disposition: report.disposition,
      workspaceId,
      currentRevision: report.currentRevision,
      selection: { kind: 'admission', requestId },
      droppedSourceMemberIds: [],
      restrictedRecovery: false,
      nextAction: report.nextAction,
    });
  if (
    previous?.state === 'finished' &&
    isScopeAdmitted(dataRoot, 'workspace', workspaceId) &&
    !getControlStoreWorkerClient().isWorkspaceMutationClosed(dataRoot, workspaceId)
  )
    return project(previous.proof.result);
  // A resumed native open may normalize SQLite sidecars, never unreviewed candidate bytes.
  if (
    previous?.state === 'finished' &&
    (!previous.proof.candidateDigest ||
      workspaceRecoveryCandidateDigest(join(dataRoot, 'workspaces', workspaceId)) !==
        previous.proof.candidateDigest)
  )
    throw recoveryRequired();
  if (!previous) requireTerminalWorkspaceStorage(dataRoot, deletion);
  const verified = await verifyDeletionArtifacts(dataRoot, deletion);
  currentAuthority();
  const inspect = () =>
    readWorkspaceRecoveryBlockers(
      { coreDb: core, store, workspaceId, operation: 'restore' },
      { deletionRequest: deletion, ...(previous ? { admission: previous } : {}) }
    );
  let hold: Promise<() => void> | null = null;
  const inspectAndHold = () => {
    const blockers = inspect();
    if (blockers.length) return blockers;
    hold = getControlStoreWorkerClient().tryPauseForWorkspaceCapture(
      `workspace:${join(dataRoot, 'workspaces', workspaceId, 'db/workspace.sqlite')}`
    );
    return hold
      ? []
      : [
          {
            kind: 'publication' as const,
            reason: 'pending-publication' as const,
            reference: { workspaceId },
            actions: [],
          },
        ];
  };
  const deletionOrigin = {
    deletionRequestId: deletion.requestId,
    revision: deletion.expectedRegistryRevision,
  };
  const freeze = previous
    ? resumeWorkspaceRecoveryOwner(core, previous, inspectAndHold)
    : getControlStoreWorkerClient().tryResumeWorkspaceRecovery(
        dataRoot,
        workspaceId,
        deletionOrigin,
        inspectAndHold
      );
  if (freeze.status !== 'frozen')
    throw new OperationError(
      freeze.status === 'busy' ? 'workspace_frozen' : 'workspace_blocked',
      'Deleted Workspace recovery is not admitted.',
      409,
      {
        details: {
          workspaceId,
          operation: 'restore',
          retryable: freeze.status === 'busy',
          blockers:
            freeze.status === 'blocked'
              ? freeze.blockers
              : [
                  {
                    kind: 'publication',
                    reason: 'frozen',
                    reference: { workspaceId },
                    actions: [],
                  },
                ],
        },
      }
    );
  try {
    if (!hold) throw recoveryRequired();
    const release = await (hold as Promise<() => void>);
    try {
      currentAuthority();
      if (inspect().length) throw recoveryRequired();
    } finally {
      release();
    }
    const owner = {
      core,
      fileAdmission,
      currentAuthority,
      actor,
      native: { freeze },
      deletedRecovery: { deletion, actorId: actor.userId },
    };
    refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'recovery' });
    await admitWorkspaceBackupAtCore(owner, {
      command: 'restore',
      dataRoot,
      bundleRoot: join(
        dataRoot,
        'server/backups/workspaces',
        workspaceId,
        deletion.recoveryBackupId!
      ),
      workspaceId,
      requestId,
      acknowledgeLostSafety: false,
      expectedRelease: verified.manifest.release,
      snapshotSource: {
        dataRoot,
        source: { kind: 'local-snapshot', workspaceId, backupId: deletion.recoveryBackupId! },
      },
    });
    currentAuthority();
    const completed = readRecoveryExecution(core, requestId)!;
    if (!previous)
      getControlStoreWorkerClient().transferWorkspaceDeletionRecovery(
        dataRoot,
        workspaceId,
        freeze,
        deletionOrigin,
        {
          admissionId: requestId,
          revision: completed.revision - 1,
          candidateRef: completed.candidate_ref,
        }
      );
    if (previous) {
      // A resumed census can leave WAL readers. Reuse the native close boundary before the byte seal.
      const binding = bindWorkspaceRecoveryReadmissionNativeOwner(core, completed, freeze);
      const client = getControlStoreWorkerClient();
      currentAuthority();
      await client.closeWorkspaceForRecovery(binding);
      currentAuthority();
    }
    return project(
      await activateWorkspaceRecoveryAtCore(owner, {
        requestId,
        store,
        runtimeConfigManager: manager,
        currentAuthority,
      })
    );
  } catch (error) {
    const retained = readRecoveryExecution(core, requestId);
    if (
      retained &&
      retained.workspace_id === workspaceId &&
      retained.backup_id === deletion.recoveryBackupId &&
      retained.proof.capture.manifestDigest === deletion.recoveryBackupManifestDigest &&
      retained.state !== 'abandoned'
    ) {
      getControlStoreWorkerClient().restoreWorkspaceRecoveryClosed(dataRoot, workspaceId, {
        admissionId: requestId,
        revision: retained.revision - (retained.state === 'finished' ? 1 : 0),
        candidateRef: retained.candidate_ref,
      });
      // A truthful pending response requires the exact still-sealed candidate, never a catch-all promise.
      const target = existsSync(retained.candidate_ref)
        ? retained.candidate_ref
        : join(dataRoot, 'workspaces', workspaceId);
      if (retained.proof.candidateDigest) {
        try {
          currentAuthority();
          if (workspaceRecoveryCandidateDigest(target) === retained.proof.candidateDigest)
            return RecoverDeletedWorkspaceResponseSchema.parse({
              command: 'restore',
              disposition: 'pending',
              workspaceId,
              selection: { kind: 'admission', requestId },
              droppedSourceMemberIds: [],
              restrictedRecovery: false,
              nextAction: 'finish',
            });
        } catch {
          /* Preserve the original failure when exact continuation cannot be proved. */
        }
      }
    }
    throw error;
  } finally {
    freeze.release();
  }
}

/** Advances only the exact request-owned deletion phases; no ordinary Workspace content authority survives fencing. */
async function verifyRecoveryBackup(dataRoot: string, request: WorkspaceDeletionRequestRecord) {
  if (!request.recoveryBackupId || !request.recoveryBackupManifestDigest) throw recoveryRequired();
  const verified = await readWorkspaceSnapshotMetadata({
    ...WORKSPACE_BACKUP_POLICY,
    dataRoot,
    workspaceId: request.workspaceId,
    backupId: request.recoveryBackupId,
  });
  if (
    verified.manifestDigest !== request.recoveryBackupManifestDigest ||
    verified.manifest.accounts.ownerId !== request.originalOwnerUserId ||
    verified.manifest.purpose !== 'backup'
  )
    throw recoveryRequired();
  return verified;
}

async function verifyDeletionArtifacts(dataRoot: string, request: WorkspaceDeletionRequestRecord) {
  const verified = await verifyRecoveryBackup(dataRoot, request);
  if (!request.closureId || !request.closureDigest) throw recoveryRequired();
  const closure = verifyWorkspaceDeletionClosure({
    closureRoot: existingWorkspaceDeletionClosureRoot(
      dataRoot,
      request.workspaceId,
      request.closureId
    ),
    workspaceId: request.workspaceId,
    requestId: request.requestId,
    originalOwnerUserId: request.originalOwnerUserId,
    sourceRegistryRevision: request.expectedRegistryRevision + 1,
    closureId: request.closureId,
    recoveryBackupId: verified.manifest.backupId,
    recoveryBackupManifestDigest: verified.manifestDigest,
  });
  if (closure.manifestDigest !== request.closureDigest) throw recoveryRequired();
  return verified;
}

function requireTerminalDeletionTruth(
  input: {
    coreDb: CoreDb;
    store: FsStore;
    workspaceId: string;
    recovery?: RecoveryExecution;
  },
  request: WorkspaceDeletionRequestRecord
): { auditEventId: string; commandReceiptKey: string } {
  const registry = getWorkspaceRegistryLifecycleFact(input.coreDb, input.workspaceId);
  const auditEvents = listServerAuditEvents(input.coreDb).filter(
    (event) =>
      event.action === 'workspace.delete' &&
      event.requestId === request.requestId &&
      event.workspaceId === input.workspaceId &&
      event.outcome === 'succeeded'
  );
  const terminalAudit = auditEvents[0];
  if (auditEvents.length !== 1 || terminalAudit?.actor?.kind !== 'user') throw recoveryRequired();
  const scope = {
    ...CORE_RECEIPT_OWNER,
    actorId: terminalAudit.actor.id,
    targetWorkspaceId: input.workspaceId,
  };
  const receipt = input.store.getCommandRequest(
    'workspace.delete',
    request.requestId,
    scope,
    input.coreDb
  );
  if (
    !registry ||
    !(
      registry.status === 'deleted' ||
      (registry.status === 'active' &&
        input.recovery?.state === 'finished' &&
        input.recovery.backup_id === request.recoveryBackupId &&
        input.recovery.proof.capture.manifestDigest === request.recoveryBackupManifestDigest &&
        input.recovery.proof.result.currentRevision === request.expectedRegistryRevision + 3)
    ) ||
    registry.ownerUserId !== request.originalOwnerUserId ||
    (registry.status === 'deleted'
      ? registry.registryRevision !== request.expectedRegistryRevision + 2
      : registry.registryRevision < request.expectedRegistryRevision + 3) ||
    !receipt ||
    receipt.inputHash !==
      commandInputHash({
        confirmation: request.confirmation,
        expectedRegistryRevision: request.expectedRegistryRevision,
        requestId: request.requestId,
      }) ||
    receipt.response.kind !== 'workspace_deletion' ||
    receipt.response.id !== request.requestId ||
    auditEvents.length !== 1 ||
    auditEvents[0]?.resourceRevision !== request.expectedRegistryRevision + 2 ||
    (request.commandReceiptKey !== null && request.commandReceiptKey !== receipt.key) ||
    (request.terminalAuditEventId !== null && request.terminalAuditEventId !== auditEvents[0]?.id)
  ) {
    throw recoveryRequired();
  }
  return { auditEventId: auditEvents[0].id, commandReceiptKey: receipt.key };
}

function requireRequestOwnedStagingPath(request: WorkspaceDeletionRequestRecord): string {
  const expected = workspaceDeletionStagingRelativePath(request.workspaceId, request.requestId);
  if (request.stagingRelativePath !== expected) {
    throw recoveryRequired();
  }
  return expected;
}

function requireTerminalWorkspaceStorage(
  dataRoot: string,
  request: WorkspaceDeletionRequestRecord
): string {
  const stagingRoot = join(dataRoot, requireRequestOwnedStagingPath(request));
  if (lstatSync(join(dataRoot, 'workspaces', request.workspaceId), { throwIfNoEntry: false })) {
    throw recoveryRequired();
  }
  const stagingStat = lstatSync(stagingRoot, { throwIfNoEntry: false });
  if (request.phase === 'cleaned') {
    if (stagingStat) {
      throw recoveryRequired();
    }
  } else if (stagingStat) {
    requireWorkspaceRootIdentity(stagingRoot, request.workspaceId);
  }
  return stagingRoot;
}

function requireWorkspaceRootIdentity(root: string, workspaceId: string): void {
  assertCanonicalDirectory(root);
  assertCanonicalDirectory(join(root, 'db'));
  const path = join(root, 'db', 'workspace.sqlite');
  assertCanonicalRegularFile(path);
  const workspace = readNativeProduct(
    {
      path,
      owner: { kind: 'workspace', workspaceId },
    },
    'workspace',
    workspaceId
  );
  if (!workspace) throw recoveryRequired();
  const record = readRetainedV1(workspace.record, WorkspaceSystemRecordSchema.parse);
  if (record.id !== workspaceId) {
    throw recoveryRequired();
  }
}

function recoveryRequired(): OperationError {
  return new OperationError(
    'recovery_required',
    'Workspace deletion state requires operator recovery.',
    409
  );
}
