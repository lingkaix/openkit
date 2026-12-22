import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { invalidateWorkspaceMembershipSnapshot } from './auth/identity-port.js';
import { assertScopeAdmitted, refuseScope } from './bootstrap/readiness.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from './operation-error.js';
import { getCoreStorageClient } from './storage/core-write-entry.js';
import { resolveDataRootPath } from './storage/fs-layout.js';
import type { WorkspaceEdgeEvidence } from './storage/lifecycle-bindings-workspace.js';
import { CORE_CALLER, type StorageCaller } from './storage/storage-caller.js';
import { coreTarget, nanohostTarget, workspaceTarget } from './storage/workspace-target.js';
import {
  readCoreWorkspaceRegistryOffMain,
  workspaceStorageOperations,
} from './storage-operations/workspace.js';
import {
  cleanupWorkspaceRestoreStagingIfPresent,
  readWorkspaceMemberStatusOffMain,
  throwWorkspaceError,
} from './workspace-provisioning.js';
import {
  captureWorkspaceBackupOffMain,
  listLightAppIdsInWorkspace,
  withWorkspaceAndAppHolds,
  withWorkspacePublisherGate,
} from './workspace-snapshot-service.js';

function deriveDeterministicPrefixedV7Id(prefix: string, seed: readonly string[]): string {
  const hex = sha256CanonicalJson(seed).slice(0, 32);
  const variant = ((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80)
    .toString(16)
    .padStart(2, '0');
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
  return `${prefix}_${uuid}`;
}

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

async function measureWorkspaceDrainEvidenceOffMain(
  dataRoot: string,
  record: { readonly workspaceId: string; readonly registryRevision: number },
  generation: number
): Promise<WorkspaceEdgeEvidence> {
  const { workspaceId, registryRevision } = record;
  const client = getCoreStorageClient(dataRoot);
  const wsReadTarget = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  const work = await client.read(wsReadTarget, workspaceStorageOperations.ops.drainWorkCensusRead, {
    workspaceId,
    caller: CORE_CALLER,
  });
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
      { workspaceId, caller: CORE_CALLER }
    );
    unfinishedHosting = hosting.unfinishedHosting;
  }
  return {
    kind: 'drained',
    workspaceId,
    registryRevision,
    generation,
    unfinishedWork: work.unfinishedWork,
    unfinishedHosting,
    databaseClosed: true,
  };
}

/** Archives one Workspace off-Main through `W4 -> hold/checkpoint -> W5` (`workspace.archive`). */
export async function archiveWorkspaceOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly deleteAfter?: boolean | undefined;
    readonly requestId?: string | undefined;
  }
): Promise<{
  readonly workspaceId: string;
  readonly state: 'active' | 'archiving' | 'archived' | 'deleted';
}> {
  return withWorkspacePublisherGate(dataRoot, input.workspaceId, async () => {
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
      await requireOwnerOrAdminForLifecycle(
        dataRoot,
        input.workspaceId,
        input.caller,
        reg.record.ownerUserId,
        reg.record.activeDbGeneration !== null && reg.record.lifecycleState !== 'deleted'
      );
      if (reg.record.lifecycleState === 'archived') {
        return { workspaceId: input.workspaceId, state: 'archived' };
      }
      if (reg.record.lifecycleState !== 'active' && reg.record.lifecycleState !== 'archiving') {
        throw new OperationError(
          'workspace_lifecycle_conflict',
          `Workspace in ${reg.record.lifecycleState} state cannot be archived.`,
          409
        );
      }

      const client = getCoreStorageClient(dataRoot);
      const core = coreTarget(dataRoot);
      let currentRecord = reg.record;

      if (currentRecord.lifecycleState === 'active') {
        const w4 = await client.write(core, workspaceStorageOperations.ops.lifecycleArchiveCommit, {
          caller: input.caller,
          commit: {
            dataRoot,
            workspaceId: input.workspaceId,
            edgeId: 'W4',
            expectedRegistryRevision: currentRecord.registryRevision,
            deleteAfter: Boolean(input.deleteAfter),
            ...(input.requestId ? { requestId: input.requestId } : {}),
            originalKey: `workspace-w4:${input.workspaceId}:rev${currentRecord.registryRevision}`,
          },
        });
        currentRecord = w4.value;
      }

      if (currentRecord.lifecycleState === 'archiving') {
        if (currentRecord.activeDbGeneration === null) {
          throw new OperationError(
            'recovery_required',
            'Archiving Workspace has no selected database generation.',
            500
          );
        }
        const drained = await measureWorkspaceDrainEvidenceOffMain(
          dataRoot,
          currentRecord,
          currentRecord.activeDbGeneration
        );
        await client.withDatabaseHold(
          `workspace:${input.workspaceId}`,
          async () => {
            const w5 = await client.write(
              core,
              workspaceStorageOperations.ops.lifecycleArchiveCommit,
              {
                caller: input.caller,
                commit: {
                  dataRoot,
                  workspaceId: input.workspaceId,
                  edgeId: 'W5',
                  expectedRegistryRevision: currentRecord.registryRevision,
                  ...(input.requestId ? { requestId: input.requestId } : {}),
                  originalKey: `workspace-w5:${input.workspaceId}:rev${currentRecord.registryRevision}`,
                  evidence: drained,
                },
              }
            );
            currentRecord = w5.value;
          },
          { closeAndCheckpoint: true, preserveSelection: true }
        );
      }

      if (currentRecord.lifecycleState !== 'archived') {
        throw new OperationError(
          'workspace_lifecycle_conflict',
          'Workspace archive did not reach Archived state.',
          409
        );
      }
      invalidateWorkspaceMembershipSnapshot(dataRoot, input.workspaceId);
      return { workspaceId: input.workspaceId, state: currentRecord.lifecycleState };
    } catch (error) {
      throwWorkspaceError(error);
    }
  });
}

/** Unarchives one Workspace off-Main through `W9` or `W6` (`workspace.unarchive`). */
export async function unarchiveWorkspaceOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly requestId?: string | undefined;
  }
): Promise<{
  readonly workspaceId: string;
  readonly state: 'active' | 'archiving' | 'archived' | 'deleted';
}> {
  return withWorkspacePublisherGate(dataRoot, input.workspaceId, async () => {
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
      await requireOwnerOrAdminForLifecycle(
        dataRoot,
        input.workspaceId,
        input.caller,
        reg.record.ownerUserId,
        reg.record.activeDbGeneration !== null && reg.record.lifecycleState !== 'deleted'
      );
      if (reg.record.lifecycleState === 'active') {
        return { workspaceId: input.workspaceId, state: 'active' };
      }
      if (reg.record.lifecycleState !== 'archiving' && reg.record.lifecycleState !== 'archived') {
        throw new OperationError(
          'workspace_lifecycle_conflict',
          `Workspace in ${reg.record.lifecycleState} state cannot be unarchived.`,
          409
        );
      }
      const edgeId = reg.record.lifecycleState === 'archiving' ? 'W9' : 'W6';
      const unarchived = await getCoreStorageClient(dataRoot).write(
        coreTarget(dataRoot),
        workspaceStorageOperations.ops.lifecycleArchiveCommit,
        {
          caller: input.caller,
          commit: {
            dataRoot,
            workspaceId: input.workspaceId,
            edgeId,
            expectedRegistryRevision: reg.record.registryRevision,
            deleteAfter: false,
            ...(input.requestId ? { requestId: input.requestId } : {}),
            originalKey: `workspace-${edgeId.toLowerCase()}:${input.workspaceId}:rev${reg.record.registryRevision}`,
          },
        }
      );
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
export async function deleteWorkspaceOffMain(
  dataRoot: string,
  input: {
    readonly caller: StorageCaller;
    readonly workspaceId: string;
    readonly expectedRegistryRevision: number;
    readonly confirmation: string;
    readonly requestId: string;
  }
): Promise<{
  readonly workspaceId: string;
  readonly requestId: string;
  readonly status: 'deleted';
  readonly phase: 'deleted' | 'cleaned';
  readonly recoveryBackupId: string;
  readonly closureId: string;
  readonly retainedStaging: false;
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

      const recoveryBackupId = deriveDeterministicPrefixedV7Id('wsbak', [
        'workspace-delete-backup',
        input.workspaceId,
        input.requestId,
      ]);
      const closureId = deriveDeterministicPrefixedV7Id('wsc', [
        'workspace-delete-closure',
        input.workspaceId,
        input.requestId,
      ]);

      const client = getCoreStorageClient(dataRoot);
      const core = coreTarget(dataRoot);

      let recoveryBackupManifestDigest: string | null = null;
      if (!isAlreadyDeleted) {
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
        if (reg.record.lifecycleState !== 'archived') {
          throw new OperationError(
            'workspace_lifecycle_conflict',
            'Workspace must be archived before permanent deletion.',
            409
          );
        }
        if (reg.record.registryRevision !== input.expectedRegistryRevision) {
          throw new OperationError('revision_conflict', 'Workspace revision conflict.', 409);
        }

        // RG-A3: refuse deletion when any active legal hold exists on retained records.
        const wsTarget = await workspaceTarget(dataRoot, input.workspaceId, { access: 'read' });
        const holds = await client.read(
          wsTarget,
          workspaceStorageOperations.ops.deletionHoldCheck,
          { workspaceId: input.workspaceId, caller: CORE_CALLER }
        );
        if (holds.holdRecordIds.length > 0) {
          throw new OperationError(
            'workspace_deletion_blocked',
            'Workspace deletion is blocked by active legal holds.',
            409,
            { details: { holdRecordIds: holds.holdRecordIds } }
          );
        }

        // Capture a verified final operational backup (idempotent across crash/retry for same requestId).
        const backupReport = await captureWorkspaceBackupOffMain(dataRoot, {
          caller: CORE_CALLER,
          workspaceId: input.workspaceId,
          backupId: recoveryBackupId,
          purpose: 'backup',
          alreadyGated: true,
        });
        if (!backupReport.capture) {
          throw new OperationError(
            'recovery_required',
            'Workspace backup capture did not return capture metadata.',
            500
          );
        }
        recoveryBackupManifestDigest = backupReport.capture.manifestDigest;
      }

      // Close/checkpoint any open Workspace and Light App DB handles, stage & verify the immutable
      // retention closure off-Main, commit W8 + Vault seal + receipt + audit, then reap files.
      if (input.caller.kind !== 'user') {
        throw new OperationError(
          WORKSPACE_ACCESS_DENIED.code,
          WORKSPACE_ACCESS_DENIED.message,
          WORKSPACE_ACCESS_DENIED.status
        );
      }
      const deleteCaller = input.caller;
      const closedGeneration = reg.record.activeDbGeneration ?? 1;
      const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', input.workspaceId);
      const appIds = await listLightAppIdsInWorkspace(workspaceRoot);
      await withWorkspaceAndAppHolds(
        dataRoot,
        input.workspaceId,
        appIds,
        { closeAndCheckpoint: true },
        async () => {
          if (!isAlreadyDeleted && recoveryBackupManifestDigest !== null) {
            await client.write(core, workspaceStorageOperations.ops.deletionClosureStage, {
              caller: deleteCaller,
              stage: {
                dataRoot,
                workspaceId: input.workspaceId,
                expectedRegistryRevision: input.expectedRegistryRevision,
                requestId: input.requestId,
                closureId,
                recoveryBackupId,
                recoveryBackupManifestDigest,
              },
            });
          }
          await client.write(core, workspaceStorageOperations.ops.lifecycleDeleteCommit, {
            caller: deleteCaller,
            del: {
              dataRoot,
              workspaceId: input.workspaceId,
              expectedRegistryRevision: input.expectedRegistryRevision,
              requestId: input.requestId,
              recoveryBackupId,
              closureId,
              evidence: {
                kind: 'closed',
                workspaceId: input.workspaceId,
                registryRevision: input.expectedRegistryRevision,
                generation: closedGeneration,
              },
            },
          });
          refuseScope(dataRoot, {
            scope: 'workspace',
            id: input.workspaceId,
            check: 'retired',
          });
          invalidateWorkspaceMembershipSnapshot(dataRoot, input.workspaceId);
          await rm(workspaceRoot, { recursive: true, force: true });
        }
      );

      return {
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        status: 'deleted',
        phase: existsSync(workspaceRoot) ? 'deleted' : 'cleaned',
        recoveryBackupId,
        closureId,
        retainedStaging: false,
      };
    } catch (error) {
      throwWorkspaceError(error);
    }
  });
}

/**
 * Boot recovery for interrupted Workspace lifecycle transitions:
 * - Settles `Archiving` -> `Archived` (`W5`) after a crash mid-archive.
 * - Ensures every `Deleted` Workspace is retired in readiness and finishes reaping leftover files.
 */
export async function recoverWorkspaceLifecyclesOffMain(dataRoot: string): Promise<void> {
  const client = getCoreStorageClient(dataRoot);
  const core = coreTarget(dataRoot);

  const archiving = await readCoreWorkspaceRegistryOffMain(dataRoot, { kind: 'archiving-list' });
  if (archiving.kind === 'archiving-list') {
    for (const record of archiving.records) {
      if (record.activeDbGeneration === null) continue;
      try {
        const drained = await measureWorkspaceDrainEvidenceOffMain(
          dataRoot,
          record,
          record.activeDbGeneration
        );
        await client.withDatabaseHold(
          `workspace:${record.workspaceId}`,
          async () => {
            await client.write(core, workspaceStorageOperations.ops.lifecycleArchiveCommit, {
              caller: CORE_CALLER,
              commit: {
                workspaceId: record.workspaceId,
                edgeId: 'W5',
                expectedRegistryRevision: record.registryRevision,
                originalKey: `workspace-w5-recover:${record.workspaceId}:rev${record.registryRevision}`,
                evidence: drained,
              },
            });
          },
          { closeAndCheckpoint: true, preserveSelection: true }
        );
        invalidateWorkspaceMembershipSnapshot(dataRoot, record.workspaceId);
      } catch {
        // Leave for operator inspection if transition fails.
      }
    }
  }

  const active = await readCoreWorkspaceRegistryOffMain(dataRoot, { kind: 'active-list' });
  if (active.kind === 'active-list') {
    for (const record of active.records) {
      const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', record.workspaceId);
      await cleanupWorkspaceRestoreStagingIfPresent(workspaceRoot);
    }
  }

  const deleted = await readCoreWorkspaceRegistryOffMain(dataRoot, { kind: 'deleted-list' });
  if (deleted.kind === 'deleted-list') {
    for (const record of deleted.records) {
      refuseScope(dataRoot, { scope: 'workspace', id: record.workspaceId, check: 'retired' });
      const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', record.workspaceId);
      if (existsSync(workspaceRoot)) {
        await rm(workspaceRoot, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }
}
