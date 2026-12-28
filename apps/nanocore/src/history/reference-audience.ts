import type { Item } from '@openkit/protocol';
import { mayReadPresentation } from '../generative-ui/presentations.js';
import { mayReadThreadRecord, type StorageCaller } from '../storage/storage-caller.js';
import { mayReadArtifact } from './artifact-storage-operations.js';
import type { HistoryReader } from './history-events.js';
import { readItemDigest, readThreadRow, readTurnRow } from './history-records.js';
import { isThreadItemSourceType } from './thread-item-body.js';

/**
 * Tells whether the caller may see an Item of a Thread that they can read already.
 *
 * An Item that names another record has the audience of that record, which can be narrower than the
 * Thread's. A kind of reference whose owner cannot answer yet stays hidden.
 */
export function mayReadThreadItem(reader: HistoryReader, caller: StorageCaller, item: Item) {
  // Escape E-3: hide a Goal Task handoff Item when its target Task Thread is outside caller audience.
  if (item.type === 'agent-handoff' && item.goalHandoff) {
    if (reader.owner.kind !== 'workspace') return false;
    const turn = readTurnRow(reader.tx, reader.owner, item.goalHandoff.turnId)?.turn;
    if (!turn) return false;
    const thread = readThreadRow(reader.tx, reader.owner, turn.threadId)?.thread;
    return !!thread && mayReadThreadRecord(thread, caller);
  }
  // Hide a Goal review entry on a shared Thread when its cited delivery Thread or Artifact is outside audience.
  if (item.type === 'status' && item.goalEntry?.kind === 'review') {
    if (reader.owner.kind !== 'workspace') return false;
    const { deliveryItemId, artifactRefs } = item.goalEntry;
    if (deliveryItemId) {
      const delivery = readItemDigest(reader.tx, deliveryItemId);
      if (!delivery) return false;
      const thread = readThreadRow(reader.tx, reader.owner, delivery.threadId)?.thread;
      if (!thread || !mayReadThreadRecord(thread, caller)) return false;
    }
    if (artifactRefs?.length) {
      const { workspaceId } = reader.owner;
      for (const ref of artifactRefs) {
        if (!mayReadArtifact(reader.tx, { workspaceId, caller }, ref.artifactId)) return false;
      }
    }
    return true;
  }
  if (!isThreadItemSourceType(item.type)) return true;
  if (reader.owner.kind !== 'workspace') return false;
  if (item.type === 'artifact-reference') {
    const { workspaceId } = reader.owner;
    return mayReadArtifact(reader.tx, { workspaceId, caller }, item.artifactId);
  }
  return item.type === 'generative-ui-reference' && mayReadPresentation(reader, caller, item);
}
