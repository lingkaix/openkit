import { readRetainedV1 } from '@openkit/protocol';
import type { z } from 'zod';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import { writeTaskLinkRecord } from '../storage/lifecycle-commit-p03.js';
import { StoredGoalCardTaskV1Schema, StoredGoalCardV1Schema } from './goal-retained-v1.js';

/*
 * The cards of a Goal, and which Task Thread works for which card.
 */

export type GoalCard = z.output<typeof StoredGoalCardV1Schema>;
/** The admission that a Task Thread rests on: its card, and the Plan version of its last message. */
export type GoalTaskLink = z.output<typeof StoredGoalCardTaskV1Schema>;
export type StoredGoalPart = { schemaVersion: number; payload: string; id: string };

/** Reads one part of a Goal and refuses one whose row says something else about it. */
export function checkedPart<T extends { goalId: string }>(
  row: StoredGoalPart,
  goalId: string,
  decode: (value: unknown) => T,
  key: (value: T) => string
): T {
  const record = readRetainedV1(row, () => decode(JSON.parse(row.payload)));
  if (record.goalId !== goalId || key(record) !== row.id)
    throw new StorageOperationRefusalError('recovery_required');
  return record;
}

const cardOf = (row: StoredGoalPart, goalId: string): GoalCard =>
  checkedPart(row, goalId, StoredGoalCardV1Schema.parse, ({ cardId }) => cardId);

export function readCard(tx: StorageReadTx, goalId: string, cardId: string) {
  const row = tx.get<StoredGoalPart>(
    'SELECT schema_version AS schemaVersion,payload_json AS payload,card_id AS id FROM goal_cards WHERE card_id=? AND goal_id=?',
    cardId,
    goalId
  );
  if (!row) throw new StorageOperationRefusalError('not_found');
  return { record: cardOf(row, goalId), payload: row.payload };
}

export const readCards = (tx: StorageReadTx, goalId: string): GoalCard[] =>
  tx
    .all<StoredGoalPart>(
      'SELECT schema_version AS schemaVersion,payload_json AS payload,card_id AS id FROM goal_cards WHERE goal_id=? ORDER BY rowid',
      goalId
    )
    .map((row) => cardOf(row, goalId));

/** Changes one card and moves its revision. */
export function changeCard(
  tx: StorageWriteTx,
  { record, payload }: ReturnType<typeof readCard>,
  now: string,
  change: Partial<
    Pick<GoalCard, 'description' | 'priority' | 'cancelled' | 'cancellationReason' | 'stopping'>
  >
): void {
  const after = { ...record, ...change, revision: record.revision + 1, updatedAt: now };
  const { changes } = tx.run(
    'UPDATE goal_cards SET payload_json=? WHERE goal_id=? AND card_id=? AND payload_json=?',
    JSON.stringify(StoredGoalCardV1Schema.parse(after)),
    record.goalId,
    record.cardId,
    payload
  );
  if (changes !== 1) throw new StorageOperationRefusalError('revision_conflict');
}

const linkOf = (row: StoredGoalPart, goalId: string): GoalTaskLink =>
  checkedPart(row, goalId, StoredGoalCardTaskV1Schema.parse, ({ threadId }) => threadId);
const LINK = `SELECT schema_version AS schemaVersion,payload_json AS payload,thread_id AS id,
  goal_id AS goalId FROM goal_card_tasks`;

/** The Task Threads of a Goal. */
export const readTaskLinks = (tx: StorageReadTx, goalId: string): GoalTaskLink[] =>
  tx
    .all<StoredGoalPart>(`${LINK} WHERE goal_id=? ORDER BY rowid`, goalId)
    .map((row) => linkOf(row, goalId));

/** What a Thread works for when it is a Task Thread of a Goal, or null for any other Thread. */
export function readTaskLink(tx: StorageReadTx, threadId: string): GoalTaskLink | null {
  const row = tx.get<StoredGoalPart & { goalId: string }>(`${LINK} WHERE thread_id=?`, threadId);
  return row ? linkOf(row, row.goalId) : null;
}

/** Records on what the newest message to a Task Thread rests. The Goal and the card never change. */
export function writeTaskLink(tx: StorageWriteTx, link: GoalTaskLink): void {
  const { threadId, goalId, cardId } = link;
  writeTaskLinkRecord(tx, {
    threadId,
    goalId,
    cardId,
    payload: StoredGoalCardTaskV1Schema.parse(link),
  });
}

/** The Goals that have not ended: the one of a Goal Thread or of a Task Thread, or all of them. */
export const openGoalIds = (tx: StorageReadTx, threadId: string | null): string[] =>
  tx
    .all<{ readonly id: string }>(
      `SELECT goal_id AS id FROM goals WHERE json_extract(payload_json, '$.disposition') IS NULL
         ${threadId ? 'AND (thread_id = ? OR goal_id = (SELECT goal_id FROM goal_card_tasks WHERE thread_id = ?))' : ''}
       ORDER BY rowid`,
      ...(threadId ? [threadId, threadId] : [])
    )
    .map(({ id }) => id);
