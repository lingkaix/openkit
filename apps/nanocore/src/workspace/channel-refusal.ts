import type { AuditEvent } from '@openkit/protocol';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/core-write-operation-table.js';
import {
  editWorkspaceSettings,
  readWorkspaceSettings,
  storedChannels,
} from '../storage/workspace-settings-file.js';

type Choice = 'on' | 'off';

/** What Audit says when a person asks to refuse or to allow Channels, before the settings change. */
export const channelsRequested = (choice: Choice) =>
  `Workspace update requested: ${choice === 'off' ? 'refuse' : 'allow'} Channels.`;

/** What Audit says once the settings hold the choice. */
export const channelsSettled = (choice: Choice) =>
  `Workspace settings synchronized. Channels are ${choice === 'off' ? 'refused' : 'allowed'}.`;

/**
 * Whether a person asked to refuse Channels and nothing proves that the settings took it over. A
 * later choice that the settings did take over answers it. Every update has its own revision, and
 * its completion names the same one.
 */
export function hasOpenChannelRefusal(tx: StorageReadTx, workspaceId: string): boolean {
  return Boolean(
    tx.get(
      `SELECT 1 FROM audit_events
       WHERE workspace_id = ? AND action = 'workspace.update' AND summary = ?
         AND resource_revision > (
           SELECT COALESCE(MAX(resource_revision), 0) FROM audit_events
           WHERE workspace_id = ? AND action = 'workspace.update.completed' AND summary IN (?, ?))
       LIMIT 1`,
      workspaceId,
      channelsRequested('off'),
      workspaceId,
      channelsSettled('on'),
      channelsSettled('off')
    )
  );
}

/**
 * Restoring one Workspace leaves its connections in place, so a present refusal stays. (A-STO-124)
 */
export function keepChannelRefusal(
  restored: {
    readonly tx: StorageWriteTx;
    /** The private copy of the Workspace that the restore builds. */
    readonly root: string;
    readonly workspaceId: string;
    readonly actor: NonNullable<AuditEvent['actor']>;
    readonly requestId: string;
    readonly now: Date;
  },
  replaced: {
    /** The present Workspace. */
    readonly root: string;
    /** Whether an attempt to refuse Channels there has no known end, or nobody can tell. */
    readonly hasOpenRefusal: boolean;
  }
): void {
  const { tx, root, workspaceId, actor, requestId, now } = restored;
  const isRefused =
    replaced.hasOpenRefusal ||
    storedChannels(replaced.root) !== 'on' ||
    hasOpenChannelRefusal(tx, workspaceId);
  if (!isRefused) return;
  if (!editWorkspaceSettings(readWorkspaceSettings(root), { channels: 'off' })) return;
  appendAuditEvent(
    tx,
    prepareAuditEvent({
      workspaceId,
      action: 'workspace.channels.keep-refusal',
      category: 'command',
      actor,
      requestId,
      outcome: 'succeeded',
      resource: `workspace:${workspaceId}`,
      severity: 'info',
      now,
      summary:
        'The backup allowed Channels. The restored Workspace refuses them, because the replaced one or the backup held a refusal or an unfinished request for one, or the replaced one could not be read.',
    })
  );
}
