import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { WorkspaceBackupIdSchema } from '@openkit/protocol/retained';
import { recordServerAuditEvent } from '../audit-events.js';
import { scopeAuthorityFailure } from '../bootstrap/readiness.js';
import { OperationError } from '../operation-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  FileWorkerError,
  fileWorkerListWorkspaceBackups,
  fileWorkerRemoveWorkspaceBackup,
} from '../storage/file-worker-client.js';
import { CORE_CALLER, type UserStorageCaller } from '../storage/storage-caller.js';
import { coreTarget, workspaceTarget } from '../storage/workspace-target.js';
import {
  readCoreWorkspaceRegistryOffMain,
  workspaceStorageOperations,
} from '../storage-operations/workspace.js';
import {
  mapBackupWorkerError,
  requireAdministratorCaller,
  withWorkspacePublisherGate,
} from '../workspace-snapshot-service.js';

/**
 * Decides whether a backup of a Workspace may go, removes it, and records what is proved. A person
 * and the daily clean-up both come here.
 */

interface BackupOfWorkspace {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly backupId: string;
}

/** Who removes a backup, and what the audit says when it is gone. */
interface Removal extends BackupOfWorkspace {
  readonly actor:
    | { readonly kind: 'user'; readonly id: string }
    | { readonly kind: 'system'; readonly id: string; readonly responsibleUserId: null };
  readonly requestId?: string | undefined;
  readonly summary: string;
}

const confirmationOf = (backupId: string) => `permanently-remove-workspace-backup:${backupId}`;

/** Refuses while a restore of the Workspace is not finished. */
async function refuseDuringRestore({ dataRoot, workspaceId }: BackupOfWorkspace) {
  const read = await readCoreWorkspaceRegistryOffMain(dataRoot, { kind: 'registry', workspaceId });
  const record = read.kind === 'registry' ? read.record : null;
  // A restore that stopped needs its backup to go on, and the copy of what it replaced to end.
  if (
    record?.lifecycleState === 'restoring' ||
    scopeAuthorityFailure(dataRoot, 'workspace', workspaceId)?.check === 'recovery'
  )
    throw new OperationError(
      'workspace_lifecycle_conflict',
      'A restore of this Workspace runs or has stopped, so its backups stay. Finish or abandon the restore first.',
      409
    );
  return record;
}

/** Refuses a backup that something still needs. The caller holds the publisher gate. */
async function requireRemovable(backup: BackupOfWorkspace, signal?: AbortSignal): Promise<void> {
  const { dataRoot, workspaceId, backupId } = backup;
  const record = await refuseDuringRestore(backup);
  const client = getCoreStorageClient(dataRoot);
  if (record?.lifecycleState === 'deleted') {
    // A legal hold stops a deletion, so there is none now. But Core compares what is left at the
    // place of the Workspace with its last copy, until nothing is left there.
    const gone = await client.read(
      coreTarget(dataRoot),
      workspaceStorageOperations.ops.goneWorkspacesRead,
      { caller: CORE_CALLER, workspaceIds: [workspaceId] },
      { signal }
    );
    if (gone.includes(workspaceId)) return;
    const { backups } = await fileWorkerListWorkspaceBackups({ dataRoot, workspaceId }, signal);
    const stored = backups.find((other) => other.backupId === backupId);
    if (stored && stored.purpose !== 'final') return;
    throw new OperationError(
      'recovery_required',
      'Core has not removed everything of this deleted Workspace yet, and needs its last backup for that. Repeat the deletion or start Core again, and then remove the backup.',
      409
    );
  }
  let holdRecordIds: readonly string[];
  try {
    ({ holdRecordIds } = await client.read(
      await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
      workspaceStorageOperations.ops.deletionHoldCheck,
      { workspaceId, caller: CORE_CALLER },
      { signal }
    ));
  } catch (error) {
    throw new OperationError(
      'recovery_required',
      'Core cannot tell whether a legal hold protects this Workspace, so its backups stay.',
      409,
      { cause: error }
    );
  }
  // A legal hold on evidence of the Workspace keeps its backups too.
  if (holdRecordIds.length > 0)
    throw new OperationError(
      'workspace_deletion_blocked',
      'A legal hold on this Workspace keeps its backups.',
      409,
      { details: { holdRecordIds } }
    );
}

/** Removes the bytes, and records the result. Only their proved absence counts as removed. */
async function removeBytes(removal: Removal): Promise<'removed' | 'unknown'> {
  const { dataRoot, workspaceId, backupId, actor, requestId, summary } = removal;
  const event = {
    workspaceId,
    action: 'workspace.backup-remove',
    actor,
    requestId: requestId ?? null,
    resource: `workspace-backup:${backupId}`,
    ...(actor.kind === 'user' ? { category: 'command' as const } : {}),
  };
  try {
    await fileWorkerRemoveWorkspaceBackup({ dataRoot, workspaceId, backupId });
  } catch (error) {
    // The first step takes the whole backup off its shelf. While it stands there, nothing is lost.
    const isWhole = await isOnShelf(removal).catch(() => false);
    const isDownloaded = error instanceof FileWorkerError && error.code === 'conflict';
    await recordServerAuditEvent(dataRoot, {
      ...event,
      outcome: isWhole ? 'failed' : 'unknown',
      severity: 'warning',
      errorCode: isDownloaded ? 'conflict' : 'recovery_required',
      summary: isWhole
        ? `Workspace backup ${backupId} was not removed.`
        : `Core cannot prove that every file of Workspace backup ${backupId} is gone.`,
    });
    if (isWhole) return mapBackupWorkerError(error);
    logRedactedErrorCause('workspace_backup_removal_unknown', error, { workspaceId });
    return 'unknown';
  }
  await recordServerAuditEvent(dataRoot, { ...event, outcome: 'succeeded', summary });
  return 'removed';
}

async function isOnShelf(
  { dataRoot, workspaceId, backupId }: BackupOfWorkspace,
  signal?: AbortSignal
): Promise<boolean> {
  const place = { dataRoot, workspaceId };
  const { backups, unreadable } = await fileWorkerListWorkspaceBackups(place, signal);
  return unreadable.includes(backupId) || backups.some((stored) => stored.backupId === backupId);
}

/** Removes a backup that Core made by itself and needs no more. The caller holds the publisher gate. */
export async function removeOwnWorkspaceBackup(
  removal: Removal,
  signal?: AbortSignal
): Promise<'removed' | 'unknown'> {
  await requireRemovable(removal, signal);
  return removeBytes(removal);
}

/** Removes one backup because an administrator asked for it (`workspace.backup-remove`). */
export async function removeWorkspaceBackup(
  dataRoot: string,
  input: {
    readonly caller: UserStorageCaller;
    readonly workspaceId: string;
    readonly backupId: string;
    readonly confirmation: string;
    readonly requestId: string;
    /** Checks again that the person may do this, because the wait before the removal can be long. */
    readonly recheck?: (() => Promise<void>) | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{
  readonly workspaceId: string;
  readonly backupId: string;
  readonly disposition: 'removed' | 'unknown';
}> {
  const { caller, workspaceId, backupId, requestId, signal } = input;
  requireAdministratorCaller(caller);
  if (input.confirmation !== confirmationOf(backupId))
    throw new OperationError(
      'invalid_request',
      `The confirmation must be ${confirmationOf(backupId)}.`,
      400
    );
  const backup = { dataRoot, workspaceId, backupId };
  const command = { caller, workspaceId, backupId, requestId };
  const answer = (disposition: 'removed' | 'unknown') => ({ workspaceId, backupId, disposition });
  const { backupRemovalRead, backupRemovalRequest } = workspaceStorageOperations.ops;
  // A restore that runs holds the gate for long. The person learns of it at once.
  await refuseDuringRestore(backup);
  return withWorkspacePublisherGate(dataRoot, workspaceId, async () => {
    try {
      await input.recheck?.();
      signal?.throwIfAborted();
      const client = getCoreStorageClient(dataRoot);
      const core = coreTarget(dataRoot);
      await client.findReplay(core, backupRemovalRequest, command, { signal });
      const { ofRequest, latest } = await client.read(core, backupRemovalRead, command, { signal });
      if (ofRequest === 'removed') return answer('removed');
      if (await isOnShelf(backup, signal)) {
        // The ID can be used again, so nothing proves that this is the backup which the request meant.
        // One request takes a backup off its shelf at most once.
        if (ofRequest === 'started')
          throw new OperationError(
            'conflict',
            'This request started before and has not removed the backup that has this ID now. It can be a later backup. Send a new request to remove it.',
            409
          );
        await requireRemovable(backup, signal);
      }
      // Without it, only a removal that started and has no result yet is left to be settled.
      else if (ofRequest === null && latest !== 'unknown')
        throw new OperationError('not_found', 'Workspace backup was not found.', 404);
      await client.write(core, backupRemovalRequest, command);
      return answer(
        await removeBytes({
          ...backup,
          actor: { kind: 'user', id: caller.userId },
          requestId,
          summary: `Workspace backup ${backupId} removed for good.`,
        })
      );
    } catch (error) {
      mapBackupWorkerError(error);
    }
  });
}

/**
 * Names the backups that are left of a Workspace that was deleted, the newest first. The deletion is
 * done, so a shelf that Core cannot read does not make it fail.
 */
export async function remainingBackupIds(
  dataRoot: string,
  workspaceId: string
): Promise<{ readonly remainingBackupIds?: string[] }> {
  try {
    const { backups, unreadable } = await fileWorkerListWorkspaceBackups({ dataRoot, workspaceId });
    // Somebody can put another directory there. It is no backup of Core, and Core does not remove it.
    const isBackup = (name: string) => WorkspaceBackupIdSchema.safeParse(name).success;
    const strays = unreadable.filter((name) => !isBackup(name));
    if (strays.length > 0)
      console.warn(
        `Workspace ${workspaceId}: Core did not make what stands among its backups: ${JSON.stringify(strays)}.`
      );
    return {
      remainingBackupIds: [
        ...backups.map(({ backupId }) => backupId),
        ...unreadable.filter(isBackup),
      ],
    };
  } catch (error) {
    logRedactedErrorCause('workspace_remaining_backups_unknown', error, { workspaceId });
    return {};
  }
}
