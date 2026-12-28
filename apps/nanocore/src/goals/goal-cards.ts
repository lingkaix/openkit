import { isDeepStrictEqual } from 'node:util';
import { readRetainedV1 } from '@openkit/protocol';
import type { GoalView } from '@openkit/protocol/retained';
import type { z } from 'zod';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import { writeTaskLinkRecord } from '../storage/lifecycle-commit-p03.js';
import { StoredGoalCardTaskV1Schema, StoredGoalCardV1Schema } from './goal-retained-v1.js';

/*
 * The cards of a Goal, and which Task Threads work for which card.
 */

export type GoalCard = z.output<typeof StoredGoalCardV1Schema>;
/** The admission that a Task Thread rests on: its card, durable sequence, role, and intent/card revisions. */
type StoredLink = z.output<typeof StoredGoalCardTaskV1Schema>;
export type GoalAttempt = StoredLink['attempts'][number];
export type GoalTaskLink = StoredLink & GoalAttempt;
export type StoredGoalPart = { schemaVersion: number; payload: string; id: string };

/** The same occurrence follows the role from entry through handoff and receipt. */
export function mentionOccurrenceId(
  itemId: string,
  mention: NonNullable<GoalView['mentionDeliveries']>[number]['mention']
) {
  return mention.kind === 'goal-holder'
    ? `mention:${itemId}:goal-holder`
    : `mention:${itemId}:card-role:${mention.cardId}:${mention.role}`;
}

/** True when a card has permanently stopped its own execution (cut or replaced via `replacedBy`). */
export const isCardClosed = (card: Pick<GoalCard, 'disposition' | 'replacedBy'>): boolean =>
  card.disposition === 'cut' || card.replacedBy.length > 0;

/** True when a card is archived (single truth: non-null archived metadata). */
export const isCardArchived = (card: Pick<GoalCard, 'archived'>): boolean => card.archived !== null;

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

export function tryReadCard(tx: StorageReadTx, goalId: string, cardId: string) {
  const row = tx.get<StoredGoalPart>(
    'SELECT schema_version AS schemaVersion,payload_json AS payload,card_id AS id FROM goal_cards WHERE card_id=? AND goal_id=?',
    cardId,
    goalId
  );
  if (!row) return null;
  return { record: cardOf(row, goalId), payload: row.payload };
}

export function readCard(tx: StorageReadTx, goalId: string, cardId: string) {
  const card = tryReadCard(tx, goalId, cardId);
  if (!card) throw new StorageOperationRefusalError('not_found');
  return card;
}

export const readCards = (tx: StorageReadTx, goalId: string): GoalCard[] =>
  tx
    .all<StoredGoalPart>(
      'SELECT schema_version AS schemaVersion,payload_json AS payload,card_id AS id FROM goal_cards WHERE goal_id=? ORDER BY rowid',
      goalId
    )
    .map((row) => cardOf(row, goalId))
    .sort((left, right) =>
      left.boardOrder !== right.boardOrder
        ? left.boardOrder - right.boardOrder
        : left.cardId < right.cardId
          ? -1
          : left.cardId > right.cardId
            ? 1
            : 0
    );

/** Next durable ascending boardOrder for a newly created card on this Goal. */
export const nextCardBoardOrder = (tx: StorageReadTx, goalId: string): number => {
  const existing = readCards(tx, goalId);
  return existing.reduce((max, card) => Math.max(max, card.boardOrder), -1) + 1;
};

type MutableCardFields = Partial<
  Pick<
    GoalCard,
    | 'description'
    | 'boardOrder'
    | 'acceptanceCriteria'
    | 'line'
    | 'wave'
    | 'labels'
    | 'archived'
    | 'disposition'
    | 'dispositionReason'
    | 'parentCardId'
    | 'dependsOn'
    | 'replacedBy'
    | 'claimedScopes'
    | 'startAt'
    | 'dueAt'
    | 'dueAtRequired'
    | 'upstreamInputs'
    | 'designatedKnowledgePages'
    | 'stopping'
  >
>;

/** Inserts one new validated card row into `goal_cards`. */
export function insertCard(tx: StorageWriteTx, card: GoalCard): void {
  const parsed = StoredGoalCardV1Schema.parse(card);
  tx.run(
    'INSERT INTO goal_cards(card_id,goal_id,payload_json,schema_version) VALUES(?,?,?,1)',
    parsed.cardId,
    parsed.goalId,
    JSON.stringify(parsed)
  );
}

/** Changes one card and moves its revision. */
export function changeCard(
  tx: StorageWriteTx,
  { record, payload }: ReturnType<typeof readCard>,
  now: string,
  change: MutableCardFields
): void {
  const after = { ...record, ...change };
  if (isDeepStrictEqual(after, record)) return;
  if (!isDeepStrictEqual(after.upstreamInputs, record.upstreamInputs)) {
    after.inputRevisions = [
      ...record.inputRevisions,
      { throughRevision: record.revision, upstreamInputs: record.upstreamInputs },
    ];
  }
  // Both individual edits and approved batches use the effective work, not field presence.
  if (
    (
      [
        'description',
        'acceptanceCriteria',
        'dependsOn',
        'upstreamInputs',
        'designatedKnowledgePages',
      ] as const
    ).some((key) => !isDeepStrictEqual(after[key], record[key]))
  ) {
    after.requirementRevision++;
  }
  after.revision++;
  after.updatedAt = now;
  const { changes } = tx.run(
    'UPDATE goal_cards SET payload_json=? WHERE goal_id=? AND card_id=? AND payload_json=?',
    JSON.stringify(StoredGoalCardV1Schema.parse(after)),
    record.goalId,
    record.cardId,
    payload
  );
  if (changes !== 1) throw new StorageOperationRefusalError('revision_conflict');
}

const linkOf = (row: StoredGoalPart, goalId: string): GoalTaskLink => {
  const link = checkedPart(
    row,
    goalId,
    StoredGoalCardTaskV1Schema.parse,
    ({ threadId }) => threadId
  );
  return { ...link, ...link.attempts.at(-1)! };
};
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
  const { threadId, goalId, cardId, attempts } = link;
  const existing = tx.get<{ readonly payload: string }>(
    'SELECT payload_json AS payload FROM goal_card_tasks WHERE thread_id=?',
    threadId
  );
  const prior = existing
    ? StoredGoalCardTaskV1Schema.parse(JSON.parse(existing.payload))
    : undefined;
  writeTaskLinkRecord(tx, {
    threadId,
    goalId,
    cardId,
    payload: StoredGoalCardTaskV1Schema.parse({ ...prior, threadId, goalId, cardId, attempts }),
  });
}

/** Lists existing human-facing conversation Threads whose parentThreadId is this Goal's Thread. */
export const readGoalConversationThreadIds = (tx: StorageReadTx, goalThreadId: string): string[] =>
  tx
    .all<{ readonly id: string }>(
      `SELECT id FROM control_threads
       WHERE json_extract(record_json, '$.parentThreadId') = ?
         AND json_extract(record_json, '$.threadSource') = 'conversation'
       ORDER BY rowid`,
      goalThreadId
    )
    .map(({ id }) => id);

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
