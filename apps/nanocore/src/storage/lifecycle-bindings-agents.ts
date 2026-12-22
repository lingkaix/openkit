import { isDeepStrictEqual } from 'node:util';
import {
  LifecycleGateError,
  readRetainedV1,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { isCoreRunTurn } from '../runtime/core-run-turns.js';
import { StoredGoalV1Schema } from '../runtime/goal-retained-v1.js';
import type { StorageReadTx } from './control-store.js';
import type { BuiltRunnerStatement, DeclarativeLifecycleBinding } from './lifecycle-binding.js';

const kind = z.enum(['chat', 'task', 'goal']);
const keyShape = z.tuple([WorkspaceIdSchema, z.int().positive(), kind, z.string().min(1)]);
const state = z.enum(['Active', 'Stopping', 'Stopped']);
const factSchema = z.looseObject({
  workspaceId: WorkspaceIdSchema,
  dbGeneration: z.int().positive(),
  scope_kind: kind,
  scope_ref: z.string().min(1),
  original_key: z.string().min(1),
  state,
  revision: z.int().positive(),
  active_turn_id: TurnIdSchema.nullable(),
});
type AgentFact = z.output<typeof factSchema>;
export interface AgentKey {
  threadId: string;
  scopeKey: string;
}
export interface AgentRow extends AgentKey {
  fact: AgentFact;
  column: string;
}
export interface AgentCreate {
  originalKey: string;
  turnId: string | null;
}
export interface AgentSlot {
  turnId: string | null;
}
export interface AgentActivation {
  workspaceId: string;
  generation: number;
  scopeKey: string;
  permitted: boolean;
}

function invalid(reason: string): never {
  throw new LifecycleGateError('History', 'Agent', 'state_mismatch', reason);
}
export function agentScopeKey(
  workspaceId: string,
  generation: number,
  scopeKind: z.output<typeof kind>,
  ref: string
) {
  return JSON.stringify(keyShape.parse([workspaceId, generation, scopeKind, ref]));
}
function parts(key: AgentKey) {
  const parsed = keyShape.parse(JSON.parse(key.scopeKey));
  if (
    JSON.stringify(parsed) !== key.scopeKey ||
    !ThreadIdSchema.safeParse(key.threadId).success ||
    (parsed[2] === 'chat' && parsed[3] !== key.threadId)
  )
    invalid('Agent scope does not match its Thread.');
  return parsed;
}
export function chatAgentKey(workspaceId: string, scopeKey: string): AgentKey | null {
  try {
    const parsed = keyShape.parse(JSON.parse(scopeKey));
    if (
      parsed[0] === workspaceId &&
      parsed[2] === 'chat' &&
      ThreadIdSchema.safeParse(parsed[3]).success &&
      scopeKey === JSON.stringify(parsed)
    )
      return { threadId: parsed[3], scopeKey };
  } catch {
    return null;
  }
  return null;
}
function column(tx: StorageReadTx, key: AgentKey) {
  const [workspaceId] = parts(key);
  return tx.get<{ value: string }>(
    'SELECT agent_scopes_json AS value FROM control_threads WHERE id=? AND workspace_id=?',
    key.threadId,
    workspaceId
  )?.value;
}
export function readAgent(tx: StorageReadTx, key: AgentKey): AgentRow | null {
  const value = column(tx, key);
  if (value === undefined) return null;
  const scopes: unknown = JSON.parse(value);
  if (!scopes || typeof scopes !== 'object' || Array.isArray(scopes))
    invalid('Invalid retained Agent scopes.');
  if (!Object.hasOwn(scopes, key.scopeKey)) return null;
  const fact = factSchema.parse(Reflect.get(scopes, key.scopeKey));
  if (
    agentScopeKey(fact.workspaceId, fact.dbGeneration, fact.scope_kind, fact.scope_ref) !==
      key.scopeKey ||
    (fact.state === 'Stopped' && fact.active_turn_id !== null) ||
    (fact.state === 'Stopping' && !fact.active_turn_id)
  )
    invalid('Agent scope contradicts its stored identity or Turn slot.');
  return { ...key, column: value, fact };
}
export function requiresAgent(
  tx: StorageReadTx,
  turnId: string,
  agentId: string | null | undefined
) {
  return !!agentId && !isCoreRunTurn(tx, turnId);
}

/** A Goal gate blocks only its own Coordinator. A child Task has a separate lifecycle. */
function activeGoal(tx: StorageReadTx, workspaceId: string, goalId: string, threadId?: string) {
  const row = tx.get<{ schemaVersion: number; payload: string; threadId: string; blocked: number }>(
    `
    SELECT schema_version AS schemaVersion,payload_json AS payload,thread_id AS threadId,
      EXISTS(SELECT 1 FROM pending_requests p WHERE p.workspace_id=? AND p.thread_id=goals.thread_id
      AND p.state='pending' AND p.kind='approval' AND p.server_id IS NULL
      AND json_extract(p.governed_intent_json,'$.goalId')=goals.goal_id) AS blocked
    FROM goals WHERE goal_id=?`,
    workspaceId,
    goalId
  );
  if (!row || row.blocked || (threadId !== undefined && row.threadId !== threadId)) return false;
  const goal = readRetainedV1(row, () => StoredGoalV1Schema.parse(JSON.parse(row.payload)));
  return (
    goal.workspaceId === workspaceId &&
    goal.threadId === row.threadId &&
    goal.goalId === goalId &&
    !goal.stopping &&
    !goal.disposition &&
    !!goal.activePlanVersionId
  );
}

const parentTask = z.object({
  taskId: z.string(),
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  dbGeneration: z.int().positive(),
  agentScopeKey: z.string(),
  state: z.literal('Active'),
  parent: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('standalone') }),
    z.object({ kind: z.literal('goal'), goalId: z.string().min(1), cardId: z.string().min(1) }),
  ]),
});

/** A Goal card citation is not Task state. Only the retained Task instance can permit a Turn. */
export function agentParentsActive(tx: StorageReadTx, agent: AgentRow): boolean {
  const { workspaceId, scope_kind, scope_ref, dbGeneration } = agent.fact;
  const { scopeKey, threadId } = agent;
  if (scope_kind === 'goal') return activeGoal(tx, workspaceId, scope_ref, threadId);
  if (scope_kind === 'chat')
    return !tx.get(
      'SELECT 1 FROM goals WHERE thread_id=? UNION ALL SELECT 1 FROM goal_card_tasks WHERE thread_id=? LIMIT 1',
      threadId,
      threadId
    );
  const entry = tx.get<{ value: string }>(
    `SELECT value FROM control_threads,json_each(task_instances_json)
    WHERE control_threads.id=? AND control_threads.workspace_id=? AND json_each.key=?`,
    threadId,
    workspaceId,
    scope_ref
  );
  if (!entry) return false;
  const parsed = parentTask.safeParse(JSON.parse(entry.value));
  if (!parsed.success) return false;
  const task = parsed.data;
  if (
    task.taskId !== scope_ref ||
    task.workspaceId !== workspaceId ||
    task.threadId !== threadId ||
    task.dbGeneration !== dbGeneration ||
    task.agentScopeKey !== scopeKey
  )
    return false;
  const citation = tx.get<{ goalId: string; cardId: string }>(
    'SELECT goal_id AS goalId,card_id AS cardId FROM goal_card_tasks WHERE thread_id=?',
    threadId
  );
  if (task.parent.kind === 'standalone') return !citation;
  return (
    citation?.goalId === task.parent.goalId &&
    citation.cardId === task.parent.cardId &&
    activeGoal(tx, workspaceId, task.parent.goalId)
  );
}

/** T1 and T5 both require the live slot that the exact Turn names. */
export function agentMayRun(
  tx: StorageReadTx,
  turnId: string,
  threadId: string,
  record: Readonly<Record<string, unknown>>,
  generation: number | undefined
) {
  const { owner, agentId, agentScope } = record;
  if (!owner || typeof owner !== 'object' || !('kind' in owner) || owner.kind !== 'workspace')
    return null;
  if (!requiresAgent(tx, turnId, typeof agentId === 'string' ? agentId : null))
    return agentScope ? 'no claim without an Agent' : null;
  const scope = z
    .object({ scopeKey: z.string(), scopeThreadId: ThreadIdSchema })
    .safeParse(agentScope);
  if (!scope.success || !('workspaceId' in owner)) return 'an exact Agent scope';
  const { scopeKey, scopeThreadId } = scope.data;
  const agent = readAgent(tx, { threadId: scopeThreadId, scopeKey });
  if (
    !agent ||
    agent.fact.workspaceId !== owner.workspaceId ||
    agent.fact.dbGeneration !== generation ||
    agent.fact.state !== 'Active' ||
    agent.fact.active_turn_id !== turnId ||
    (agent.fact.scope_kind === 'chat' && scopeThreadId !== threadId)
  )
    return 'an Active Agent holding this Turn';
  return agentParentsActive(tx, agent) ? null : 'active Task and Goal parents';
}
/** A missing Turn or a Turn in a different scope proves neither ownership nor completion. */
function claimedTurnEnded(tx: StorageReadTx, agent: AgentRow) {
  const turn = tx.get<{ status: string }>(
    `SELECT status FROM control_turns WHERE id=? AND json_extract(record_json,'$.agentScope.scopeKey')=? AND json_extract(record_json,'$.agentScope.scopeThreadId')=?`,
    agent.fact.active_turn_id,
    agent.scopeKey,
    agent.threadId
  );
  if (!turn) invalid('Agent does not hold its recorded Turn.');
  return turn.status === 'Completed' || turn.status === 'Failed' || turn.status === 'Cancelled';
}

function hasWork(tx: StorageReadTx, row: AgentRow) {
  return !!tx.get(
    `SELECT 1 FROM control_turns WHERE thread_id=? AND status NOT IN ('Completed','Failed','Cancelled') AND (id=? OR json_extract(record_json,'$.agentScope.scopeKey')=? OR (?='chat' AND json_extract(record_json,'$.agentScope') IS NULL)) LIMIT 1`,
    row.threadId,
    row.fact.active_turn_id,
    row.scopeKey,
    row.fact.scope_kind
  );
}
function update(key: AgentKey, previous: string, next: AgentFact): BuiltRunnerStatement {
  const values: unknown = JSON.parse(previous);
  if (!values || typeof values !== 'object' || Array.isArray(values))
    invalid('Invalid Agent scope column.');
  return {
    permits: [{ table: 'control_threads', action: 'UPDATE' }],
    sql: `UPDATE OR ABORT control_threads SET agent_scopes_json=? WHERE id=? AND workspace_id=? AND agent_scopes_json=?`,
    params: [
      JSON.stringify({ ...values, [key.scopeKey]: next }),
      key.threadId,
      next.workspaceId,
      previous,
    ],
  };
}
function initial(key: AgentKey, initialState: string, data: AgentCreate): AgentFact {
  const [workspaceId, dbGeneration, scope_kind, scope_ref] = parts(key);
  return factSchema.parse({
    workspaceId,
    dbGeneration,
    scope_kind,
    scope_ref,
    original_key: data.originalKey,
    state: initialState,
    revision: 1,
    active_turn_id: data.turnId,
  });
}
function next(row: AgentRow, nextState: string, turnId: string | null): AgentFact {
  return {
    ...row.fact,
    state: state.parse(nextState),
    active_turn_id: turnId,
    revision: row.fact.revision + 1,
  };
}
function verify(tx: StorageReadTx, key: AgentKey, expected: AgentFact) {
  const after = readAgent(tx, key);
  if (!after || !isDeepStrictEqual(after.fact, expected))
    invalid('Agent write did not retain the requested scope.');
  return after;
}

/** Each entry has its own revision. Updating an Agent never writes the Thread record or revision. */
export const AGENT_BINDING: DeclarativeLifecycleBinding<'Agent'> = {
  object: 'Agent',
  table: 'control_threads',
  scopes: ['workspace'],
  initialStates: ['Active', 'Stopped'],
  mode: 'in-place',
  versionKind: 'revision',
  subjectIdOf: (key) => JSON.stringify([key.threadId, key.scopeKey]),
  hasPriorRecord: (tx, key) => readAgent(tx, key) !== null,
  loadCurrent: readAgent,
  decodeState: (row) => row.fact.state,
  decodeVersion: (row) => row.fact.revision,
  guards: {
    A1: ({ tx, current }) =>
      current.fact.active_turn_id || hasWork(tx, current) ? 'an idle Agent' : null,
    A2: ({ tx, current }) =>
      current.fact.active_turn_id && !claimedTurnEnded(tx, current)
        ? null
        : 'a non-terminal Turn in the Agent slot',
    A3: ({ tx, current }) =>
      !claimedTurnEnded(tx, current) || hasWork(tx, current)
        ? 'a terminal Turn before releasing the Agent'
        : null,
    A4: ({ tx, current, evidence }) => {
      const { fact } = current;
      if (
        fact.scope_kind !== 'chat' ||
        !evidence?.permitted ||
        evidence.workspaceId !== fact.workspaceId ||
        evidence.generation !== fact.dbGeneration ||
        evidence.scopeKey !== current.scopeKey
      )
        return 'an admitted retained chat Agent in the active generation';
      return !tx.get(
        "SELECT 1 FROM control_threads WHERE id=? AND status='active'",
        current.threadId
      ) || hasWork(tx, current)
        ? 'an active Thread with no conflicting Turn'
        : null;
    },
  },
  buildCreateStatement: (tx, key, s, data) =>
    update(key, column(tx, key) ?? invalid('No Thread for Agent.'), initial(key, s, data)),
  verifyCreated: (tx, key, s, data) => verify(tx, key, initial(key, s, data)),
  buildTransitionStatement: (_tx, key, row, _s, to) =>
    update(key, row.column, next(row, to, to === 'Stopping' ? row.fact.active_turn_id : null)),
  verifyAfterTransition: (tx, key, row, to) =>
    verify(tx, key, next(row, to, to === 'Stopping' ? row.fact.active_turn_id : null)),
  buildFactStatement: (tx, key, row, s, patch) => {
    if (s !== 'Active' || (row.fact.active_turn_id === null) === (patch.turnId === null))
      invalid('Agent slot change requires one claim or release.');
    if (
      patch.turnId &&
      !tx.get(
        "SELECT 1 FROM control_turns WHERE thread_id=? AND id=? AND status='Queued'",
        key.threadId,
        patch.turnId
      )
    )
      invalid('Agent claim needs its queued Turn.');
    if (!patch.turnId && (!claimedTurnEnded(tx, row) || hasWork(tx, row)))
      invalid('A live Turn still holds the Agent.');
    return update(key, row.column, next(row, s, patch.turnId));
  },
  verifyAfterFact: (tx, key, row, s, patch) => verify(tx, key, next(row, s, patch.turnId)),
};
