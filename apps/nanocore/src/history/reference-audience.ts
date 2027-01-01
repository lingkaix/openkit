import type { Item } from '@openkit/protocol';
import { mayReadPresentation } from '../generative-ui/presentation-audience.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { mayReadArtifact } from './artifact-storage-operations.js';
import type { HistoryReader } from './history-events.js';
import { isThreadItemSourceType } from './thread-item-body.js';

/**
 * Tells whether the caller may see an Item of a Thread that they can read already.
 *
 * An Item that names another record has the audience of that record, which can be narrower than the
 * Thread's. A kind of reference whose owner cannot answer yet stays hidden.
 */
export function mayReadThreadItem(reader: HistoryReader, caller: StorageCaller, item: Item) {
  if (!isThreadItemSourceType(item.type)) return true;
  if (reader.owner.kind !== 'workspace') return false;
  if (item.type === 'artifact-reference') {
    const { workspaceId } = reader.owner;
    return mayReadArtifact(reader.tx, { workspaceId, caller }, item.artifactId);
  }
  return item.type === 'generative-ui-reference' && mayReadPresentation(reader, caller, item);
}
