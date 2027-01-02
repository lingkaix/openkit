import type { TurnDeliveredFiles } from '@openkit/app-api-schemas';
import { artifactVersionInfo } from '../history/artifact-version-records.js';
import { decodeStoredItem, type HistoryReader, readStoredItem } from '../history/history-events.js';
import { historyIntegrityError } from '../history/turn-record.js';
import type { StoredTurnWorkspaceChanges } from './workspace-candidate-diff.js';

/**
 * The files that the Worker of one Turn submitted, oldest first, as the Turn showed them.
 *
 * The same kind of Item also shows a file that a person attached. Only a version that this Turn
 * produced is a delivery, so the stored producer decides and not the Item. When that record is lost,
 * nobody can tell, so the read fails instead of leaving the file out.
 */
export function submittedFilesOfTurn(
  reader: HistoryReader,
  threadId: string,
  turnId: string
): NonNullable<TurnDeliveredFiles['submitted']> {
  const shown = reader.tx.all<{ readonly id: string }>(
    `SELECT id FROM control_product_entries
     WHERE kind = 'item' AND is_current = 1 AND turn_id = ?
       AND json_extract(identity_json, '$.threadId') = ?
       AND json_extract(identity_json, '$.type') = 'artifact-reference'
     ORDER BY item_order`,
    turnId,
    threadId
  );
  return shown.flatMap(({ id }) => {
    const row = readStoredItem(reader.tx, id);
    const item = row && decodeStoredItem(reader, row);
    if (item?.type !== 'artifact-reference' || item.status !== 'completed') return [];
    const { artifactId, artifactVersion, title } = item;
    const version = artifactVersionInfo(reader.tx, artifactId, artifactVersion);
    if (!version) throw historyIntegrityError('item-artifact');
    return version.turnId === turnId ? [{ artifactId, artifactVersion, title }] : [];
  });
}

/**
 * How many files this Turn itself changed in the folder of its work.
 *
 * The review of a Turn can also hold files of earlier Turns. When these cannot be told apart, the
 * answer is unavailable and has no number, so nobody credits this Worker with them.
 */
export function changesByTurn({
  status,
  turnAttribution,
  turnChangedPaths,
}: StoredTurnWorkspaceChanges): TurnDeliveredFiles['changedByTurn'] {
  if (status === 'none') return { status, count: null };
  if (status === 'unavailable' || turnAttribution !== 'exact')
    return { status: 'unavailable', count: null };
  const count = turnChangedPaths.length;
  return count > 0 ? { status: 'changed', count } : { status: 'unchanged', count };
}
