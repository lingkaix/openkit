import { isDeepStrictEqual } from 'node:util';
import { LifecycleGateError, ThreadIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import { decodeTurnRow, type StoredTurnColumns } from '../history/turn-record.js';
import type { StorageReadTx } from './control-store.js';
import {
  type BuiltRunnerStatement,
  type DeclarativeLifecycleBinding,
  type EdgeGuardInput,
  ruleNotWritten,
  startStateOnly,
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
/** What a stop asks for, or the commit that ended the Task. */
export type TaskPatch = Partial<
  Pick<TaskFact, 'target_terminal' | 'terminalReason' | 'terminalReceiptKey'>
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

/** Whether nothing works for a Task any more, so that it can end. */
export function hasStopped(tx: StorageReadTx, task: TaskRow): boolean {
  return (
    readAgent(tx, taskAgent(task))?.fact.state === 'Stopped' &&
    !tx.get(
      `SELECT 1 FROM control_turns WHERE thread_id=? AND status NOT IN ('Completed','Failed','Cancelled') LIMIT 1`,
      task.fact.threadId
    )
  );
}

const mayEnd =
  (end: TaskEnd) =>
  ({ tx, current }: EdgeGuardInput<'Task'>): string | null => {
    if (!hasStopped(tx, current)) return 'a stopped Agent without an unfinished Turn';
    const isUnknown = isOutcomeUnknown(tx, current);
    const isAsked = current.fact.target_terminal === end;
    if (end === 'Failed') return isAsked || isUnknown ? null : 'a failure or an unknown outcome';
    return isAsked && !isUnknown ? null : 'the requested end and a known outcome';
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
    K3: startStateOnly,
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
