import { isDeepStrictEqual } from 'node:util';
import type { AutomationOccurrence } from '@openkit/app-api-schemas';
import type { TurnSchema } from '@openkit/protocol';
import { workspaceIdForOwner } from '@openkit/protocol';
import type { FsStore } from '../lib/store.js';
import type { CoreSchedulerQueueEntry } from '../scheduler-records.js';
import type { CoreDb } from '../storage/db.js';
import { readPublishedTurnFileRecords } from '../storage/workspace-file-records.js';

/** Canonical protocol Turn consumed by the publication checks. */
type Turn = import('zod').infer<typeof TurnSchema>;
export function recurringCanonicalTurnPublicationIssue(
  entry: CoreSchedulerQueueEntry,
  turn: Omit<Turn, 'items'> | null
): AutomationOccurrence['publicationIssue'] {
  if (!turn) return 'turn_missing';
  if (
    turn.id !== entry.turnId ||
    workspaceIdForOwner(turn.owner) !== entry.workspaceId ||
    turn.threadId !== entry.threadId ||
    turn.agentId !== entry.requestedAgentId ||
    !isDeepStrictEqual(turn.triggerActor, entry.triggerActor) ||
    (entry.reasoningEffort !== undefined && turn.reasoningEffort !== entry.reasoningEffort) ||
    (entry.status === 'queued' && turn.status !== 'pending')
  )
    return 'turn_contradictory';
  return null;
}

/** Checks canonical publication and the exact cache consumed by native dispatch and cancellation. */
export function recurringTurnPublicationIssue(
  _coreDb: CoreDb,
  store: FsStore,
  entry: CoreSchedulerQueueEntry
): AutomationOccurrence['publicationIssue'] {
  try {
    const turn = readScheduledTurn(store, entry);
    const issue = recurringCanonicalTurnPublicationIssue(entry, turn ?? null);
    if (issue) return issue;
    // Native consumers use the Store Turn; export uses the canonical Turn directly.
    if (!isDeepStrictEqual(store.getTurn(entry.workspaceId, entry.threadId, entry.turnId), turn))
      return 'turn_contradictory';
    return null;
  } catch {
    return 'turn_contradictory';
  }
}

/** Reads the canonical publication for an original queue key before a poll can issue a child. */
export function readScheduledTurn(store: FsStore, entry: CoreSchedulerQueueEntry) {
  const root = store.getDataRoot();
  return root
    ? (readPublishedTurnFileRecords(root, entry.workspaceId, entry.threadId, entry.turnId)?.turn ??
        null)
    : null;
}
