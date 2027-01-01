import type { Item } from '@openkit/protocol';
import type { HistoryReader } from '../history/history-events.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { matches, readPresentation } from './presentations.js';

type Reference = Extract<Item, { type: 'generative-ui-reference' }>;

/** History has already admitted the Workspace reader. The exact reference must be visible in this snapshot. */
export function mayReadPresentation(
  reader: HistoryReader,
  caller: StorageCaller,
  reference: Reference
): boolean {
  try {
    const body = readPresentation(reader, caller, reference.presentationId);
    return body.publication === 'published' && matches(reference, body);
  } catch (error) {
    if (error instanceof StorageOperationRefusalError && error.code === 'not_found') return false;
    throw error;
  }
}
