import { isDeepStrictEqual } from 'node:util';
import {
  LifecycleGateError,
  readRetainedV1,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { StoredGoalV1Schema } from '../goals/goal-retained-v1.js';
import { isAnsweredByCore, isCoordinatorTurn } from '../history/core-run-turns.js';
import { decodeTurnRow, type StoredTurnColumns } from '../history/turn-record.js';
import type { StorageReadTx } from './control-store.js';
import {
  type BuiltRunnerStatement,
  type DeclarativeLifecycleBinding,
  type EdgeGuardInput,
  requireNonEmptyId,
  startStateOnly,
} from './lifecycle-binding.js';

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
  readonly claimingTurnId?: string;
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
  return !!agentId && !isAnsweredByCore(tx, turnId);
}

export type GoalFact = z.output<typeof StoredGoalV1Schema>;
export interface GoalKey {
  workspaceId: string;
  goalId: string;
}
export interface GoalRow {
  readonly goal: GoalFact;
  readonly pending: number;
  readonly payload: string;
}
export interface GoalEvidence {
  readonly generation: number;
  readonly deadlineAt?: string;
  readonly policyAllows?: boolean;
}

export function readGoal(tx: StorageReadTx, key: GoalKey): GoalRow | null {
  const row = tx.get<{ schemaVersion: number; payload: string; threadId: string; pending: number }>(
    `
    SELECT schema_version AS schemaVersion,payload_json AS payload,thread_id AS threadId,
      (SELECT count(*) FROM pending_requests p WHERE p.workspace_id=? AND p.thread_id=goals.thread_id
      AND p.state='pending' AND p.kind='approval' AND p.server_id IS NULL
      AND json_extract(p.governed_intent_json,'$.goalId')=goals.goal_id) AS pending
    FROM goals WHERE goal_id=?`,
    key.workspaceId,
    key.goalId
  );
  if (!row) return null;
  const goal = readRetainedV1(row, () => StoredGoalV1Schema.parse(JSON.parse(row.payload)));
  if (
    goal.goalId !== key.goalId ||
    goal.threadId !== row.threadId ||
    goal.workspaceId !== key.workspaceId
  )
    invalidGoal('Goal row does not match its identity.');
  return { goal, pending: row.pending, payload: row.payload };
}

/** The Goal that a Thread belongs to as its narrative, and the Threads of the Tasks of that Goal. */
export function readGoalOfThread(
  tx: StorageReadTx,
  { workspaceId, threadId }: { readonly workspaceId: string; readonly threadId: string }
): { readonly goal: GoalRow['goal']; readonly taskThreadIds: readonly string[] } | null {
  const found = tx.get<{ readonly goalId: string }>(
    'SELECT goal_id AS goalId FROM goals WHERE thread_id = ?',
    threadId
  );
  const goal = found && readGoal(tx, { workspaceId, goalId: found.goalId })?.goal;
  if (!goal) return null;
  const tasks = tx.all<{ readonly id: string }>(
    'SELECT thread_id AS id FROM goal_card_tasks WHERE goal_id = ?',
    goal.goalId
  );
  return { goal, taskThreadIds: tasks.map(({ id }) => id) };
}

/** G1_ and G2_ derive from explicit Goal pause; open card or change requests never block the Goal. */
export function goalState({ goal }: GoalRow) {
  if (goal.disposition)
    return goal.disposition.kind === 'accepted'
      ? 'Completed'
      : goal.disposition.kind === 'cancelled'
        ? 'Cancelled'
        : 'Failed';
  if (goal.stopping) return 'Stopping';
  return goal.paused ? 'Blocked' : 'Active';
}
/** A Goal that has not started stopping or ended, including while paused. */
export const isOpenGoal = ({ goal }: GoalRow) => !goal.disposition && !goal.stopping;

function activeGoal(tx: StorageReadTx, workspaceId: string, goalId: string, threadId?: string) {
  const row = readGoal(tx, { workspaceId, goalId });
  return (
    !!row &&
    (threadId === undefined || row.goal.threadId === threadId) &&
    goalState(row) === 'Active'
  );
}
function invalidGoal(message: string): never {
  throw new LifecycleGateError('History', 'Goal', 'state_mismatch', message);
}

export function goalGateGuard(
  _tx: StorageReadTx,
  row: GoalRow,
  edge: 'G1_' | 'G2_',
  _at: string,
  evidence: GoalEvidence | undefined
) {
  if (edge === 'G1_')
    return goalState(row) === 'Blocked' && evidence?.policyAllows
      ? null
      : 'a paused Goal and authorized human resume';
  return goalState(row) === 'Active' && evidence?.policyAllows
    ? null
    : 'an active Goal and authorized human pause';
}

function goalMayFinish(
  { tx, current, evidence, patch }: EdgeGuardInput<'Goal'>,
  end: 'Completed' | 'Failed' | 'Cancelled'
) {
  const { goal } = current;
  if (!evidence?.generation || current.pending)
    return 'the selected generation and no pending Coordinator Gate';
  const agent = readAgent(tx, {
    threadId: goal.threadId,
    scopeKey: agentScopeKey(goal.workspaceId, evidence.generation, 'goal', goal.goalId),
  });
  if (agent?.fact.state !== 'Stopped' || hasWork(tx, agent)) return 'a stopped Coordinator Agent';
  const children = tx.all<{ threadId: string; cardId: string; entry: string | null }>(
    `
    SELECT link.thread_id AS threadId,link.card_id AS cardId,j.value AS entry
    FROM goal_card_tasks AS link
    LEFT JOIN control_threads t ON t.id=link.thread_id AND t.workspace_id=?
    LEFT JOIN json_each(t.task_instances_json) j ON j.key=link.thread_id WHERE link.goal_id=?`,
    goal.workspaceId,
    goal.goalId
  );
  const unresolved: string[] = [];
  for (const child of children) {
    if (!child.entry) return 'a retained Task for every child';
    const task = finishedChild.safeParse(JSON.parse(child.entry));
    if (
      !task.success ||
      task.data.taskId !== child.threadId ||
      task.data.threadId !== child.threadId ||
      task.data.workspaceId !== goal.workspaceId ||
      task.data.parent.goalId !== goal.goalId ||
      task.data.parent.cardId !== child.cardId
    )
      return 'terminal child Tasks of this Goal';
    if (task.data.cleanup_unresolved) {
      if (!task.data.unresolvedIds.length) return 'the identifiers of unresolved cleanup';
      unresolved.push(...task.data.unresolvedIds);
    }
  }
  if (unresolved.length) {
    if (
      end !== 'Failed' ||
      patch.disposition?.kind !== 'failed' ||
      !isDeepStrictEqual(patch.disposition.unresolvedIds, unresolved)
    )
      return 'failure with the unresolved child identifiers';
    return null;
  }
  return goal.stopping?.target_terminal === end ? null : 'the requested terminal Goal outcome';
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

const finishedChild = parentTask.extend({
  state: z.enum(['Completed', 'Failed', 'Cancelled']),
  parent: z.object({ kind: z.literal('goal'), goalId: z.string(), cardId: z.string() }),
  cleanup_unresolved: z.boolean(),
  unresolvedIds: z.array(z.string().min(1)),
});

/** What the Coordinator has read is no change of the Goal, so it makes no command of a person stale. */
function onlyConsiders(before: GoalFact, after: GoalFact) {
  return (
    after.consideredRevision > before.consideredRevision &&
    after.consideredRevision <= after.changeRevision &&
    isDeepStrictEqual(after, { ...before, consideredRevision: after.consideredRevision })
  );
}

function goalUpdate(current: GoalRow, patch: GoalFact): BuiltRunnerStatement {
  const value = StoredGoalV1Schema.parse(patch);
  const before = current.goal;
  if (
    value.goalId !== before.goalId ||
    value.workspaceId !== before.workspaceId ||
    value.threadId !== before.threadId ||
    value.responsibleUserId !== before.responsibleUserId ||
    !isDeepStrictEqual(value.responsibleActorContext, before.responsibleActorContext) ||
    (value.changeRevision !== before.changeRevision + 1 && !onlyConsiders(before, value))
  )
    invalidGoal('Goal identity or revision changed unexpectedly.');
  return {
    permits: [{ table: 'goals', action: 'UPDATE' }],
    sql: 'UPDATE OR ABORT goals SET payload_json=? WHERE goal_id=? AND thread_id=? AND payload_json=?',
    params: [JSON.stringify(value), before.goalId, before.threadId, current.payload],
  };
}
function verifyGoal(tx: StorageReadTx, key: GoalKey, state: string, expected: GoalFact) {
  const row = readGoal(tx, key);
  if (!row || goalState(row) !== state || !isDeepStrictEqual(expected, row.goal))
    invalidGoal('Goal did not retain the requested record and state.');
  return row;
}
export const GOAL_BINDING: DeclarativeLifecycleBinding<'Goal'> = {
  object: 'Goal',
  table: 'goals',
  scopes: ['workspace'],
  initialStates: ['Active'],
  mode: 'in-place',
  versionKind: 'revision',
  subjectIdOf: (key) => requireNonEmptyId(key.goalId, 'History', 'Goal', 'goalId'),
  hasPriorRecord: (tx, key) => !!readGoal(tx, key),
  loadCurrent: readGoal,
  decodeState: goalState,
  decodeVersion: (row) => row.goal.changeRevision,
  guards: {
    G1_: ({ tx, current, at, evidence }) => goalGateGuard(tx, current, 'G1_', at, evidence),
    G2_: ({ tx, current, at, evidence }) => goalGateGuard(tx, current, 'G2_', at, evidence),
    G3_: startStateOnly,
    G4_: startStateOnly,
    G5_: (input) => goalMayFinish(input, 'Completed'),
    G6_: (input) => goalMayFinish(input, 'Failed'),
    G7_: (input) => goalMayFinish(input, 'Cancelled'),
  },
  buildCreateStatement: (_tx, key, _s, data) => {
    const goal = StoredGoalV1Schema.parse(data);
    if (
      goal.goalId !== key.goalId ||
      goal.workspaceId !== key.workspaceId ||
      goal.paused !== null ||
      goal.stopping ||
      goal.disposition
    )
      invalidGoal('Only an active unpaused Goal may be created.');
    return {
      permits: [
        { table: 'goals', action: 'INSERT' },
        { table: 'pending_requests', action: 'UPDATE' },
      ],
      sql: 'INSERT OR ABORT INTO goals(goal_id,thread_id,payload_json,schema_version) VALUES(?,?,?,1)',
      params: [goal.goalId, goal.threadId, JSON.stringify(goal)],
    };
  },
  verifyCreated: verifyGoal,
  buildTransitionStatement: (_tx, _key, row, _s, _to, patch) => goalUpdate(row, patch),
  verifyAfterTransition: (tx, key, _row, to, patch) => verifyGoal(tx, key, to, patch),
  buildFactStatement: (_tx, _key, row, _s, patch) => goalUpdate(row, patch),
  verifyAfterFact: (tx, key, _row, s, patch) => verifyGoal(tx, key, s, patch),
};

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
  if (!scope.success || !('workspaceId' in owner) || typeof owner.workspaceId !== 'string')
    return 'an exact Agent scope';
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
  // The Coordinator prepares the Plan that makes the Goal active, so an open Goal is enough for it.
  if (isCoordinatorTurn(tx, turnId)) {
    const { scope_kind, scope_ref: goalId } = agent.fact;
    const row =
      scope_kind === 'goal' ? readGoal(tx, { workspaceId: owner.workspaceId, goalId }) : null;
    return row?.goal.threadId === threadId && isOpenGoal(row) ? null : 'an open Goal';
  }
  return agentParentsActive(tx, agent) ? null : 'active Task and Goal parents';
}
/** A missing Turn or a Turn in a different scope proves neither ownership nor completion. */
function claimedTurnEnded(tx: StorageReadTx, agent: AgentRow) {
  const stored = agent.fact.active_turn_id
    ? tx.get<StoredTurnColumns>(
        `SELECT id, thread_id, status, schema_version, revision, record_json, admission_order
         FROM control_turns WHERE id = ?`,
        agent.fact.active_turn_id
      )
    : undefined;
  const turn = stored
    ? decodeTurnRow({ kind: 'workspace', workspaceId: agent.fact.workspaceId }, stored)
    : null;
  const scope = turn?.record.agentScope as
    | { readonly scopeKey?: unknown; readonly scopeThreadId?: unknown }
    | undefined;
  if (!turn || scope?.scopeKey !== agent.scopeKey || scope.scopeThreadId !== agent.threadId)
    invalid('Agent does not hold its recorded Turn.');
  return turn.state === 'Completed' || turn.state === 'Failed' || turn.state === 'Cancelled';
}

function hasWork(tx: StorageReadTx, row: AgentRow, claimingTurnId?: string) {
  const ended = new Set(['Completed', 'Failed', 'Cancelled']);
  return tx
    .all<StoredTurnColumns>(
      `SELECT id, thread_id, status, schema_version, revision, record_json, admission_order
       FROM control_turns WHERE thread_id = ? ORDER BY admission_order`,
      row.threadId
    )
    .map((stored) =>
      decodeTurnRow({ kind: 'workspace', workspaceId: row.fact.workspaceId }, stored)
    )
    .some((turn) => {
      if (ended.has(turn.state)) return false;
      // At T1 only the unbound claimant may share the A4 transaction.
      if (
        turn.turn.id === claimingTurnId &&
        turn.state === 'Queued' &&
        turn.record.agentScope == null
      )
        return false;
      const scope = turn.record.agentScope as { readonly scopeKey?: unknown } | undefined;
      return (
        turn.turn.id === row.fact.active_turn_id ||
        scope?.scopeKey === row.scopeKey ||
        (row.fact.scope_kind === 'chat' && turn.record.agentScope == null)
      );
    });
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
      ) || hasWork(tx, current, evidence.claimingTurnId)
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
