import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { recordServerAuditEvent } from '../audit-events.js';
import { OperationError } from '../operation-error.js';
import type { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  FileWorkerError,
  fileWorkerListWorkspaceBackups,
  fileWorkerRemoveWorkspaceBackup,
} from '../storage/file-worker-client.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import type { ServerWorkspaceBackupRequestBinding } from '../storage/workspace-backup-bundle.js';
import type { StoredWorkspaceBackup } from '../storage/workspace-backup-shelf.js';
import {
  activeWorkspaceTargets,
  coreTarget,
  workspaceTarget,
} from '../storage/workspace-target.js';
import { workspaceStorageOperations } from '../storage-operations/workspace.js';
import {
  captureWorkspaceBackupOffMain,
  withWorkspacePublisherGate,
} from '../workspace-snapshot-service.js';

/** The command that the manifest of a daily backup names. No person can send it. */
const COMMAND = 'workspace.backup-daily';
const ACTOR = { kind: 'system', id: 'daily-backup', responsibleUserId: null } as const;

/** How many daily backups of a Workspace stay. Core removes no other backup. */
const KEPT_DAILY_BACKUPS = 7;

const DAY_MS = 86_400_000;
const IDLE_MS = 60_000;
/** The pause after a copy. It leaves room for other work with files. */
const PAUSE_MS = 1_000;
/** How long Core leaves a Workspace alone in which work runs. */
const BUSY_MS = 10 * 60_000;
/** How long Core waits after a failure, which can need a person. */
const FAILED_MS = 6 * 60 * 60_000;

const isDaily = ({ request }: StoredWorkspaceBackup) => request?.command === COMMAND;

const codeOf = (error: unknown) => (error instanceof OperationError ? error.code : null);

const requestOfDay = (workspaceId: string, day: string): ServerWorkspaceBackupRequestBinding => ({
  command: COMMAND,
  requestId: day,
  actorId: ACTOR.id,
  inputHash: sha256CanonicalJson({ workspaceId, day }),
});

/**
 * Makes one backup of each Active Workspace on every UTC day, without a request, and keeps the
 * newest seven of them. Backups that a person asked for, and copies that belong to a restore or a
 * deletion, count for the day but are never removed here.
 *
 * The backups themselves say what is done, so a new start needs no record of its own.
 */
export function createDailyWorkspaceBackups({
  dataRoot,
  fileAdmission,
  shutdown,
}: {
  readonly dataRoot: string;
  readonly fileAdmission: FileStorageAdmission;
  readonly shutdown: AbortSignal;
}) {
  /** When Core looks at a Workspace again. One without an entry was not looked at since the start. */
  const next = new Map<string, number>();
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;

  const scope = (workspaceId: string) => ({ dataRoot, workspaceId });

  /** Makes the backup of the day when the Workspace changed, and tells whether a copy was made. */
  async function backUp(workspaceId: string, day: string): Promise<boolean> {
    const { backups } = await fileWorkerListWorkspaceBackups(scope(workspaceId), shutdown);
    const newest = backups.find(({ purpose }) => purpose === 'backup');
    if (newest && newest.createdAt.slice(0, 10) >= day) return false;
    try {
      await captureWorkspaceBackupOffMain(dataRoot, {
        caller: CORE_CALLER,
        workspaceId,
        backupId: allocateEntityId('wsbak'),
        purpose: 'backup',
        requestBinding: requestOfDay(workspaceId, day),
        unlessLike: newest?.backupId,
        fileAdmission,
        signal: shutdown,
      });
      return true;
    } catch (error) {
      if (codeOf(error) === 'workspace_backup_unchanged') return false;
      throw error;
    }
  }

  /** Records the newest daily backup, and removes the daily backups that are too many. */
  async function settle(workspaceId: string): Promise<void> {
    const { backups } = await fileWorkerListWorkspaceBackups(scope(workspaceId), shutdown);
    const [newest, ...earlier] = backups.filter(isDaily);
    if (!newest) return;
    const { backupId, manifestDigest, capturedRevision } = newest;
    const client = getCoreStorageClient(dataRoot);
    await client.write(coreTarget(dataRoot), workspaceStorageOperations.ops.backupRecordDaily, {
      caller: CORE_CALLER,
      workspaceId,
      backupId,
      manifestDigest,
      capturedRevision,
    });
    const tooMany = earlier.slice(KEPT_DAILY_BACKUPS - 1);
    if (tooMany.length === 0) return;
    const { holdRecordIds } = await client.read(
      await workspaceTarget(dataRoot, workspaceId),
      workspaceStorageOperations.ops.deletionHoldCheck,
      { workspaceId, caller: CORE_CALLER },
      { signal: shutdown }
    );
    // A legal hold on evidence of the Workspace keeps its backups too.
    if (holdRecordIds.length > 0) return;
    for (const { backupId } of tooMany.reverse()) {
      try {
        await fileWorkerRemoveWorkspaceBackup({ ...scope(workspaceId), backupId });
      } catch (error) {
        // Somebody is downloading it. The next day removes it.
        if (error instanceof FileWorkerError && error.code === 'conflict') continue;
        throw error;
      }
      await recordServerAuditEvent(dataRoot, {
        workspaceId,
        action: 'workspace.backup-remove',
        actor: ACTOR,
        outcome: 'succeeded',
        resource: `workspace-backup:${backupId}`,
        summary: `Daily Workspace backup ${backupId} removed, because ${KEPT_DAILY_BACKUPS} newer ones exist.`,
      });
    }
  }

  /** Looks at the Workspaces that are due, until one got a copy, and tells whether one did. */
  async function pass(): Promise<boolean> {
    for (const { dbKey } of await activeWorkspaceTargets(dataRoot)) {
      if (shutdown.aborted) return false;
      const workspaceId = dbKey.slice('workspace:'.length);
      const now = Date.now();
      if ((next.get(workspaceId) ?? 0) > now) continue;
      const tomorrow = (Math.floor(now / DAY_MS) + 1) * DAY_MS;
      try {
        const made = await backUp(workspaceId, new Date(now).toISOString().slice(0, 10));
        await withWorkspacePublisherGate(dataRoot, workspaceId, () => settle(workspaceId));
        next.set(workspaceId, tomorrow);
        if (made) return true;
      } catch (error) {
        if (shutdown.aborted) return false;
        const code = codeOf(error);
        if (code === 'workspace_lifecycle_conflict') {
          next.set(workspaceId, now + BUSY_MS);
          continue;
        }
        next.set(workspaceId, now + FAILED_MS);
        logRedactedErrorCause('workspace_daily_backup_failed', error, { workspaceId });
        await recordServerAuditEvent(dataRoot, {
          workspaceId,
          action: 'workspace.backup-capture',
          actor: ACTOR,
          outcome: 'failed',
          severity: 'warning',
          errorCode: code ?? 'recovery_required',
          summary: 'Core could not make the daily backup of this Workspace.',
        });
      }
    }
    return false;
  }

  const run = () => {
    running = pass()
      .catch((error) => {
        if (!shutdown.aborted) logRedactedErrorCause('workspace_daily_backups_failed', error);
        return false;
      })
      .then((made) => {
        if (shutdown.aborted) return;
        timer = setTimeout(run, made ? PAUSE_MS : IDLE_MS);
        timer.unref();
      });
  };

  return {
    start: run,
    stop: async () => {
      clearTimeout(timer);
      await running;
      clearTimeout(timer);
    },
  };
}
