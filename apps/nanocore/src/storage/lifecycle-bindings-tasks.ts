import { isDeepStrictEqual } from 'node:util';
import { LifecycleGateError, ThreadIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import { decodeTurnRow, type StoredTurnColumns } from '../history/turn-record.js';
import type { StorageReadTx } from './control-store.js';
import {
  type BuiltRunnerStatement,
  type DeclarativeLifecycleBinding,
  type EdgeGuard,
  type EdgeGuardInput,
  ruleNotWritten,
} from './lifecycle-binding.js';
import { type AgentKey, readAgent } from './lifecycle-bindings-agents.js';

/*
 * The Tasks of a Thread. One Task is the work of one Worker Thread for one card of a Goal. It stays
 * Active while the Worker has no Turn, because the Coordinator can give it the next message.
 */

const ENDS = ['Completed', 'Failed', 'Cancelled'] as const;
const state = z.enum(['Blocked', 'Active', 'Stopping', ...ENDS]);
const factSchema = z.looseObject({
  taskId: z.string().min(1),
  workspaceId: WorkspaceIdSchema,
  dbGeneration: z.int().positive(),
  threadId: ThreadIdSchema,
  agentScopeKey: z.string().min(1),
  originalKey: z.string().min(1),
  state,
  revision: z.int().positive(),
  parent: z.object({
    kind: z.literal('goal'),
    goalId: z.string().min(1),
    cardId: z.string().min(1),
  }),
  target_terminal: z.enum(ENDS).nullable(),
  terminalReason: z.string().nullable(),
  /** What a Worker left behind belongs to Execution, which closes it and counts it by itself. */
  cleanup_unresolved: z.boolean(),
  unresolvedIds: z.array(z.string().min(1)),
  terminalReceiptKey: z.string().nullable(),
});
export type TaskFact = z.output<typeof factSchema>;
export type TaskEnd = (typeof ENDS)[number];
export interface TaskKey {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly taskId: string;
}
export interface TaskRow {
  readonly fact: TaskFact;
  readonly column: string;
}
export type TaskCreate = Pick<
  TaskFact,
  'dbGeneration' | 'agentScopeKey' | 'originalKey' | 'parent'
>;
/** Internal Execution settlement proof supplied to Task terminal edges (`K5`/`K6`/`K7`). */
export type TaskSettlementEvidence =
  | {
      readonly kind: 'live';
      readonly status: 'waiting' | 'clean' | 'quarantined';
      readonly unresolvedIds: readonly string[];
    }
  | {
      readonly kind: 'whole-deployment-restore';
      readonly unresolvedIds: readonly string[];
    };

/** What a stop asks for, or the commit that ended the Task. */
export type TaskPatch = Partial<
  Pick<
    TaskFact,
    | 'target_terminal'
    | 'terminalReason'
    | 'terminalReceiptKey'
    | 'cleanup_unresolved'
    | 'unresolvedIds'
  >
>;

export const isTaskEnded = ({ fact }: TaskRow): boolean => ENDS.some((end) => end === fact.state);
export const taskAgent = ({ fact }: TaskRow): AgentKey => ({
  threadId: fact.threadId,
  scopeKey: fact.agentScopeKey,
});

function invalid(reason: string): never {
  throw new LifecycleGateError('History', 'Task', 'state_mismatch', reason);
}

const column = (tx: StorageReadTx, { threadId, workspaceId }: TaskKey) =>
  tx.get<{ value: string }>(
    'SELECT task_instances_json AS value FROM control_threads WHERE id=? AND workspace_id=?',
    threadId,
    workspaceId
  )?.value;

const entries = (value: string) => z.record(z.string(), z.unknown()).parse(JSON.parse(value));

export function readTask(tx: StorageReadTx, key: TaskKey): TaskRow | null {
  const value = column(tx, key);
  const entry = value === undefined ? undefined : entries(value)[key.taskId];
  if (value === undefined || entry === undefined) return null;
  const fact = factSchema.parse(entry);
  if (
    fact.taskId !== key.taskId ||
    fact.threadId !== key.threadId ||
    fact.workspaceId !== key.workspaceId
  )
    invalid('Task record does not match its identity.');
  return { fact, column: value };
}

/**
 * Whether the Worker of the newest Turn can have done something that Core does not know. A Task
 * then never ends as completed or cancelled.
 */
export function isOutcomeUnknown(tx: StorageReadTx, { fact }: TaskRow): boolean {
  const stored = tx.get<StoredTurnColumns>(
    `SELECT id, thread_id, status, schema_version, revision, record_json, admission_order
     FROM control_turns WHERE thread_id = ? ORDER BY admission_order DESC LIMIT 1`,
    fact.threadId
  );
  const last = stored
    ? decodeTurnRow({ kind: 'workspace', workspaceId: fact.workspaceId }, stored)
    : undefined;
  return last?.turn.error?.code === 'worker_outcome_unknown';
}

const MAX_UNRESOLVED_ID_LENGTH = 160;

function validUnresolvedIds(ids: readonly string[] | undefined): ids is readonly string[] {
  if (!Array.isArray(ids)) return false;
  for (let i = 0; i < ids.length; i++) {
    const entry = ids[i];
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_UNRESOLVED_ID_LENGTH)
      return false;
    if (i > 0 && ids[i - 1]! >= entry) return false;
  }
  return true;
}

const mayBeginStop: EdgeGuard<'Task'> = ({ patch }) =>
  patch.cleanup_unresolved !== undefined || patch.unresolvedIds !== undefined
    ? 'no cleanup markers before terminal Task settlement'
    : null;

const mayEnd =
  (end: TaskEnd) =>
  ({ tx, current, patch, evidence }: EdgeGuardInput<'Task'>): string | null => {
    if (readAgent(tx, taskAgent(current))?.fact.state !== 'Stopped')
      return 'a stopped Task Agent before ending the Task';
    if (
      tx.get(
        `SELECT 1 FROM control_turns WHERE thread_id=? AND status NOT IN ('Completed','Failed','Cancelled') LIMIT 1`,
        current.fact.threadId
      )
    )
      return 'no unfinished Turn before ending the Task';
    if (
      tx.get(
        `SELECT 1 FROM pending_requests WHERE workspace_id=? AND thread_id=? AND claim='claimed' AND disposition IS NULL LIMIT 1`,
        current.fact.workspaceId,
        current.fact.threadId
      )
    )
      return 'no executing Gate before ending the Task';
    if (!evidence) return 'verified Execution settlement evidence before ending the Task';
    if (evidence.kind === 'live' && evidence.status === 'waiting')
      return 'resolved or bounded Execution cleanup before ending the Task';
    if (!validUnresolvedIds(evidence.unresolvedIds))
      return 'sorted bounded unresolved occurrence identifiers';
    if (evidence.kind === 'live') {
      if (evidence.status === 'clean' && evidence.unresolvedIds.length !== 0)
        return 'empty unresolvedIds for clean Execution settlement';
      if (evidence.status === 'quarantined' && evidence.unresolvedIds.length === 0)
        return 'non-empty unresolvedIds for quarantined Execution settlement';
    }
    const isUnresolvedAtBound = evidence.unresolvedIds.length > 0;
    if (
      patch.cleanup_unresolved !== isUnresolvedAtBound ||
      !validUnresolvedIds(patch.unresolvedIds) ||
      !isDeepStrictEqual(patch.unresolvedIds, evidence.unresolvedIds)
    )
      return 'cleanup_unresolved and unresolvedIds matching Execution settlement evidence';
    const isUnknown = isOutcomeUnknown(tx, current);
    const isAsked = current.fact.target_terminal === end;
    if (end === 'Failed')
      return isAsked || isUnknown || isUnresolvedAtBound
        ? null
        : 'a requested failure, an unknown outcome, or unresolved cleanup at the bound';
    return isAsked && !isUnknown && !isUnresolvedAtBound
      ? null
      : 'the requested end, a known outcome, and resolved Execution cleanup';
  };

function update(key: TaskKey, previous: string, next: TaskFact): BuiltRunnerStatement {
  return {
    permits: [{ table: 'control_threads', action: 'UPDATE' }],
    sql: `UPDATE OR ABORT control_threads SET task_instances_json=? WHERE id=? AND workspace_id=? AND task_instances_json=?`,
    params: [
      JSON.stringify({ ...entries(previous), [key.taskId]: next }),
      key.threadId,
      key.workspaceId,
      previous,
    ],
  };
}

const initial = (key: TaskKey, initialState: string, data: TaskCreate): TaskFact =>
  factSchema.parse({
    ...key,
    ...data,
    state: initialState,
    revision: 1,
    target_terminal: null,
    terminalReason: null,
    cleanup_unresolved: false,
    unresolvedIds: [],
    terminalReceiptKey: null,
  });

const next = ({ fact }: TaskRow, to: string, patch: TaskPatch): TaskFact => ({
  ...fact,
  ...patch,
  state: state.parse(to),
  revision: fact.revision + 1,
});

function verify(tx: StorageReadTx, key: TaskKey, expected: TaskFact): TaskRow {
  const after = readTask(tx, key);
  if (!after || !isDeepStrictEqual(after.fact, expected))
    invalid('Task write did not retain the requested record.');
  return after;
}

/** A Task changes its state only. What it is about stays as its admission recorded it. */
export const TASK_BINDING: DeclarativeLifecycleBinding<'Task'> = {
  object: 'Task',
  table: 'control_threads',
  scopes: ['workspace'],
  initialStates: ['Active'],
  mode: 'in-place',
  versionKind: 'revision',
  subjectIdOf: ({ threadId, taskId }) => JSON.stringify([threadId, taskId]),
  hasPriorRecord: (tx, key) => readTask(tx, key) !== null,
  loadCurrent: readTask,
  decodeState: ({ fact }) => fact.state,
  decodeVersion: ({ fact }) => fact.revision,
  guards: {
    K1: ruleNotWritten,
    K2: ruleNotWritten,
    K3: mayBeginStop,
    K4: ruleNotWritten,
    K5: mayEnd('Completed'),
    K6: mayEnd('Failed'),
    K7: mayEnd('Cancelled'),
  },
  buildCreateStatement: (tx, key, s, data) =>
    update(key, column(tx, key) ?? invalid('No Thread for the Task.'), initial(key, s, data)),
  verifyCreated: (tx, key, s, data) => verify(tx, key, initial(key, s, data)),
  buildTransitionStatement: (_tx, key, row, _s, to, patch) =>
    update(key, row.column, next(row, to, patch)),
  verifyAfterTransition: (tx, key, row, to, patch) => verify(tx, key, next(row, to, patch)),
  buildFactStatement: () => invalid('A Task has no facts that change without its state.'),
  verifyAfterFact: () => invalid('A Task has no facts that change without its state.'),
};
