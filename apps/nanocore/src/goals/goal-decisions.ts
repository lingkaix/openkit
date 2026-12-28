import { createHash } from 'node:crypto';
import {
  type ActorRef,
  allocateEntityId,
  PolicyDelegationV1Schema,
  readRetainedV1,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { endPendingGate, SELECT_GATE_COLUMNS, selectGateRow } from '../history/gate-records.js';
import type { HistoryReader } from '../history/history-events.js';
import { recordProductPermissionDecisionInTx } from '../policy/permission-decisions.js';
import {
  activateWorkPolicyStatementInTx,
  commitPolicyConsumptionEdgesInTx,
  endWorkGrantsForOwnerInTx,
  hasWorkPolicyTablesInTx,
  readApplicableWorkGrantsInTx,
  type WorkAuthorityContinuityCheck,
  type WorkPolicyResourceSelector,
  type WorkPolicySubjectSelector,
} from '../policy/work-policy-grants.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import {
  type GoalRow,
  goalState,
  isOpenGoal,
  readGoal,
} from '../storage/lifecycle-bindings-agents.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import {
  type LifecycleEffect,
  runLifecycleTransition,
  runObjectFactWrite,
} from '../storage/lifecycle-commit-p03.js';
import { goalEvidenceDigest } from './goal-evidence.js';
import {
  StoredGoalCompletionCandidateV1Schema,
  StoredGoalPlanVersionV1Schema,
} from './goal-retained-v1.js';
import { stopGoal, stopGoalEffects } from './goal-stop.js';

/*
 * What a decision about a request of a Goal changes on the Goal.
 *
 * The Goal and its requests are in one database, so the decision and its effect are one write: an
 * approved Plan version is the active one as soon as the approval is stored, and an accepted result
 * ends the Goal. The change revision moves in the same write; it tells the Coordinator that the Goal
 * must be read again.
 */

export const PLAN_APPROVAL = 'goal.plan.approve';
export const COMPLETION_ACCEPTANCE = 'goal.completion.accept';

const planApproval = z.object({
  operation: z.literal(PLAN_APPROVAL),
  goalId: z.string().min(1),
  planVersionId: z.string().min(1),
  digest: z.string(),
  bytes: z.string(),
  /** The exact domain that the same decision approves. */
  goalDomain: z.unknown(),
});
const capturedDomain = z.strictObject({ statement: PolicyDelegationV1Schema, digest: z.string() });
export type GoalDomainStatement = z.output<typeof PolicyDelegationV1Schema>;
type PlanApproval = z.output<typeof planApproval>;
type Candidate = z.output<typeof StoredGoalCompletionCandidateV1Schema>;
const goalIntent = z.discriminatedUnion('operation', [
  planApproval,
  z.object({
    operation: z.literal(COMPLETION_ACCEPTANCE),
    goalId: z.string().min(1),
    candidate: StoredGoalCompletionCandidateV1Schema,
  }),
]);
type GoalIntent = z.output<typeof goalIntent>;

/** What a request asks to do to a Goal, or null when it is about something else. */
export function goalIntentOf(
  gate: Pick<StoredGateRow, 'kind' | 'server_id' | 'governed_intent_json'>
): GoalIntent | null {
  if (gate.kind !== 'approval' || gate.server_id !== null || gate.governed_intent_json === null)
    return null;
  const intent = JSON.parse(gate.governed_intent_json) as { readonly operation?: unknown };
  return intent.operation === PLAN_APPROVAL || intent.operation === COMPLETION_ACCEPTANCE
    ? goalIntent.parse(intent)
    : null;
}

/** Fixed-format digest over the exact immutable Plan bytes. */
export function goalPlanDigest(bytes: string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/** Tells whether a request holds one exact, unchanged domain for the Plan version that it names. */
function bindsDomain(gate: StoredGateRow, intent: PlanApproval): boolean {
  const { success, data } = capturedDomain.safeParse(intent.goalDomain);
  const source = success ? data.statement.source : undefined;
  return (
    !!source &&
    policyDigest(data?.statement) === data?.digest &&
    source.workspaceId === gate.workspace_id &&
    source.goalId === intent.goalId &&
    source.planVersionId === intent.planVersionId &&
    source.planDigest === intent.digest &&
    source.approvalRequestId === gate.request_id
  );
}

function encodeWorkGrantSubject(
  subject: GoalDomainStatement['scope']['subjects'][number]
): WorkPolicySubjectSelector {
  if (subject.kind === 'process') {
    const id = [subject.workspaceId ?? '*', subject.threadId ?? '*', subject.turnId ?? '*'].join(
      ':'
    );
    return { kind: 'process', id };
  }
  return { kind: subject.kind, id: subject.id };
}

function encodeWorkGrantResource(
  resource: GoalDomainStatement['scope']['resources'][number]
): WorkPolicyResourceSelector {
  if (resource.kind === 'mcp-tool') {
    return {
      kind: 'mcp-tool',
      id: `${resource.workspaceId}:${resource.serverId}:${resource.toolName}`,
    };
  }
  if (resource.kind === 'external-action') {
    return {
      kind: 'external-action',
      id: `${resource.workspaceId}:${resource.connectionId}:${resource.actionOrigin}:${resource.actionId}:${resource.actionVersion}`,
    };
  }
  const container = resource.container;
  const ownerKey =
    container.owner.kind === 'workspace'
      ? `workspace:${container.owner.workspaceId}`
      : container.owner.kind === 'user'
        ? `user:${container.owner.userId}`
        : 'server';
  return { kind: 'container', id: `${ownerKey}:${container.kind}:${container.id}` };
}

function readActiveMemberInTx(
  tx: StorageReadTx,
  workspaceId: string,
  userId: string
): { readonly membershipId: string; readonly revision: number } | null {
  return (
    tx.get<{ readonly membershipId: string; readonly revision: number }>(
      `SELECT membership_id AS membershipId, revision
       FROM workspace_members
       WHERE workspace_id = ? AND user_id = ? AND status = 'active'`,
      workspaceId,
      userId
    ) ?? null
  );
}

function buildGoalContinuityCheck(
  tx: StorageReadTx,
  workspaceId: string
): WorkAuthorityContinuityCheck {
  return {
    hasUninterruptedMembership: ({ responsibleUserId, membershipId }) => {
      const active = readActiveMemberInTx(tx, workspaceId, responsibleUserId);
      return active !== null && active.membershipId === membershipId;
    },
    hasUninterruptedAuthority: ({ responsibleUserId }) =>
      readActiveMemberInTx(tx, workspaceId, responsibleUserId) !== null,
  };
}

/**
 * What the active Plan of a Goal lets its Coordinator give to a Worker now, or null while it gives
 * nothing. It is the exact domain that a person approved with this Plan version. A Goal that stops
 * gives nothing any more, and neither does a Plan whose time is over or whose finite uses ended.
 */
export function approvedDomain(
  tx: StorageReadTx,
  row: GoalRow,
  now: number
): GoalDomainStatement | null {
  const { workspaceId, goalId, activePlanVersionId } = row.goal;
  const plan =
    isOpenGoal(row) && activePlanVersionId
      ? readPlanVersion(tx, goalId, activePlanVersionId)
      : null;
  const gate = plan && selectGateRow(tx, plan.pendingRequestId);
  const intent = gate && goalIntentOf(gate);
  if (
    !gate ||
    intent?.operation !== PLAN_APPROVAL ||
    intent.planVersionId !== activePlanVersionId ||
    gate.resolution !== 'granted' ||
    !bindsDomain(gate, intent)
  )
    return null;
  const { statement, digest } = capturedDomain.parse(intent.goalDomain);
  const { notAfter, uses } = statement.lifetime;
  if (notAfter !== undefined && Date.parse(notAfter) <= now) return null;
  if (hasWorkPolicyTablesInTx(tx)) {
    const applicable = readApplicableWorkGrantsInTx(tx, {
      anchorChain: [{ kind: 'goal', id: goalId, activePlanVersionId }],
      nowMs: now,
      continuity: buildGoalContinuityCheck(tx, workspaceId),
    });
    const matched = applicable.permits.find(
      (permit) =>
        permit.statementId === statement.id &&
        permit.statementDigest === digest &&
        permit.planVersionId === activePlanVersionId
    );
    if (!matched) return null;
    return { ...statement, state: 'active' };
  }
  // Pre-migration fallback before `work_policy_statements` exists.
  if (uses !== undefined) return null;
  return { ...statement, state: 'active' };
}

/**
 * Atomically consumes one finite use of the Goal's active work grant inside the deciding Workspace
 * write transaction (S3 §4.3). Refuses fail-closed if the grant is closed, expired, exhausted, or
 * its responsible member lost uninterrupted membership continuity.
 */
export function consumeGoalWorkGrantInTx(
  tx: StorageWriteTx,
  input: {
    readonly row: GoalRow;
    readonly now: string;
    readonly actor: ActorRef;
    readonly requestId: string;
    readonly turnId: string;
    readonly threadId: string;
  }
): { readonly decisionId: string; readonly grantId: string; readonly useNo: number } | null {
  if (!hasWorkPolicyTablesInTx(tx)) return null;
  const { row, now, actor, requestId, turnId, threadId } = input;
  const { workspaceId, goalId, activePlanVersionId } = row.goal;
  const nowMs = Date.parse(now);
  const applicable = readApplicableWorkGrantsInTx(tx, {
    anchorChain: [{ kind: 'goal', id: goalId, activePlanVersionId }],
    nowMs,
    continuity: buildGoalContinuityCheck(tx, workspaceId),
  });
  const finitePermit = applicable.permits.find(
    (permit) => permit.planVersionId === activePlanVersionId && permit.maxUses !== null
  );
  if (!finitePermit || finitePermit.maxUses === null) {
    throw new StorageOperationRefusalError('goal_not_active', {
      owner: 'Policy',
      check: 'goal-work-grant-unavailable',
      stage: 'authorize',
    });
  }
  const decisionId = allocateEntityId('pd');
  const statementRef = {
    id: finitePermit.statementId,
    digest: finitePermit.statementDigest,
  };
  const proposalDigest = policyDigest({
    operation: 'goal.task.dispatch',
    goalId,
    planVersionId: activePlanVersionId,
    grantId: finitePermit.grantId,
    requestId,
    turnId,
  });
  const principal =
    actor.kind === 'user'
      ? ({ kind: 'human', id: actor.id } as const)
      : ({ kind: 'agent', id: actor.id } as const);
  recordProductPermissionDecisionInTx(tx, {
    ownerScope: 'workspace',
    workspaceId,
    decision: {
      decisionId,
      policyEngineVersion: 'openkit-goal-work-grant-v1',
      policySnapshotId: finitePermit.statementDigest,
      subjectSummary: {
        principal: actor,
        process: { workspaceId, threadId, turnId },
      },
      action: 'goal.task.dispatch',
      resourceSummary: {
        goalId,
        planVersionId: activePlanVersionId,
        grantId: finitePermit.grantId,
      },
      contextSummary: { requestId, threadId, turnId },
      result: 'allow',
      reasonCode: 'work_grant_allowed',
      enforcementPoint: 'goal.task.dispatch@decide',
      mediation: {
        operation: 'goal.task.dispatch',
        stage: 'decide',
        proposalDigest,
        authorizationRevision: policyDigest({
          membershipId: finitePermit.membershipId,
          authorityRevision: finitePermit.authorityRevision,
        }),
        subject: {
          principal,
          actor,
          process: { workspaceId, threadId, turnId },
          onBehalfOf: null,
          credentialKind: 'worker-package',
          responsibleHumanId: row.goal.responsibleUserId,
        },
        role: 'final',
        kernel: { effect: 'allow', reason: 'granted' },
        invocations: [],
        consumedStatements: [statementRef],
      },
      uses: [{ statement: statementRef, limit: finitePermit.maxUses }],
      auditActor: actor,
      now,
    },
  });
  const linkedAudit = tx.get<{ readonly auditEventId: string }>(
    `SELECT audit_event_id AS auditEventId FROM permission_decisions WHERE decision_id = ?`,
    decisionId
  );
  if (!linkedAudit?.auditEventId) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Policy',
      check: 'goal-work-grant-audit',
      stage: 'execute',
    });
  }
  const [edge] = commitPolicyConsumptionEdgesInTx(tx, {
    decisionId,
    edges: [
      {
        statementId: finitePermit.statementId,
        statementDigest: finitePermit.statementDigest,
        grantId: finitePermit.grantId,
        limit: finitePermit.maxUses,
      },
    ],
    nowMs,
    auditEventId: linkedAudit.auditEventId,
    actor,
  });
  if (!edge) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Policy',
      check: 'goal-work-grant-edge',
      stage: 'execute',
    });
  }
  return { decisionId, grantId: finitePermit.grantId, useNo: edge.useNo };
}

/** Reads one immutable Plan version of a Goal. */
export function readPlanVersion(tx: StorageReadTx, goalId: string, planVersionId: string) {
  const row = tx.get<{ schemaVersion: number; payload: string }>(
    `SELECT schema_version AS schemaVersion, payload_json AS payload
     FROM goal_plan_versions WHERE plan_version_id = ? AND goal_id = ?`,
    planVersionId,
    goalId
  );
  if (!row) return null;
  const plan = readRetainedV1(row, () =>
    StoredGoalPlanVersionV1Schema.parse(JSON.parse(row.payload))
  );
  if (plan.goalId !== goalId || plan.planVersionId !== planVersionId)
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'History',
      check: 'goal-plan-identity',
      stage: 'load',
    });
  return plan;
}

function requireGoal(
  tx: StorageReadTx,
  gate: Pick<StoredGateRow, 'workspace_id' | 'thread_id'>,
  intent: GoalIntent
): GoalRow {
  const row = readGoal(tx, { workspaceId: gate.workspace_id, goalId: intent.goalId });
  if (row?.goal.threadId !== gate.thread_id)
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'History',
      check: 'goal-request-goal',
      stage: 'load',
    });
  return row;
}

const isClosed = (row: GoalRow) => !isOpenGoal(row);

/** Tells whether a result answers the intent and the Plan that the Goal has now. */
export function matchesGoal(
  { goal }: GoalRow,
  candidate: Pick<Candidate, 'intent' | 'intentRevision' | 'planVersionId'>
): boolean {
  return (
    candidate.intent === goal.intent &&
    candidate.intentRevision === goal.intentRevision &&
    candidate.planVersionId === goal.activePlanVersionId
  );
}

/**
 * Refuses an approval that the Goal can no longer carry out. The request then stays open, so nothing
 * is approved that does not happen. A later edit of the intent or of a card does not change what the
 * Plan version says, so it is no reason to refuse the Plan. A result must still answer the intent,
 * and its evidence must still be what the request names.
 */
export function requireApprovableGoalRequest(
  tx: StorageReadTx,
  gate: StoredGateRow,
  intent: GoalIntent
): GoalRow {
  const row = requireGoal(tx, gate, intent);
  if (isClosed(row)) throw new StorageOperationRefusalError('goal_closed');
  const { goalId, activePlanVersionId } = row.goal;
  if (intent.operation === COMPLETION_ACCEPTANCE) {
    if (
      !matchesGoal(row, intent.candidate) ||
      intent.candidate.evidence.some(
        (evidence) => goalEvidenceDigest(tx, row.goal, evidence) !== evidence.digest
      )
    )
      throw new StorageOperationRefusalError('goal_request_stale');
    return row;
  }
  const plan = readPlanVersion(tx, goalId, intent.planVersionId);
  const active = activePlanVersionId ? readPlanVersion(tx, goalId, activePlanVersionId) : null;
  if (
    plan?.pendingRequestId !== gate.request_id ||
    plan.bytes !== intent.bytes ||
    plan.digest !== intent.digest ||
    goalPlanDigest(plan.bytes) !== plan.digest ||
    (activePlanVersionId !== null && !active) ||
    (active && active.sequence >= plan.sequence) ||
    !bindsDomain(gate, intent)
  )
    throw new StorageOperationRefusalError('goal_request_stale');
  return row;
}

/** Lifecycle subjects of a Goal that the end of one of its requests changes. */
export function goalDecisionEffects(
  tx: StorageReadTx,
  gate: StoredGateRow,
  approved: boolean
): LifecycleEffect[] {
  const intent = goalIntentOf(gate);
  if (!intent) return [];
  const row = requireGoal(tx, gate, intent);
  if (isClosed(row)) return [];
  const { workspaceId, goalId, activePlanVersionId, changeRevision } = row.goal;
  if (approved && intent.operation === COMPLETION_ACCEPTANCE)
    return endGoalEffects(
      { tx, owner: { kind: 'workspace', workspaceId }, contentRoot: null },
      row,
      gate.request_id
    );
  const others = openRequests(tx, row).filter(({ request_id }) => request_id !== gate.request_id);
  return [
    {
      object: 'Goal',
      subjectKey: { workspaceId, goalId },
      expectedVersion: changeRevision,
      endsIn: [others.length === 0 && (approved || activePlanVersionId) ? 'Active' : 'Blocked'],
    },
  ];
}

/** Applies a stored decision to the Goal, in the transaction that stores the decision. */
export function applyGoalDecision(
  tx: StorageWriteTx,
  gate: StoredGateRow,
  {
    approved,
    now,
    requestId,
    generation,
  }: { approved: boolean; now: string; requestId: string; generation: number }
): void {
  const intent = goalIntentOf(gate);
  if (!intent) return;
  const row = approved
    ? requireApprovableGoalRequest(tx, gate, intent)
    : requireGoal(tx, gate, intent);
  if (isClosed(row)) return;
  const { goal } = row;
  const originalKey = `goal-decision:${gate.request_id}`;
  if (approved && intent.operation === COMPLETION_ACCEPTANCE) {
    if (!gate.deciding_actor_id) throw new StorageOperationRefusalError('recovery_required');
    const { workspaceId } = goal;
    endGoalRequests(tx, row, { reason: 'goal-completed', actorId: gate.deciding_actor_id, now });
    stopGoal(
      {
        tx,
        owner: { kind: 'workspace', workspaceId },
        now,
        requestId,
        contentRoot: null,
        generation,
      },
      // An open request blocks the Goal, so its end can change the state that the stop starts from.
      requireGoal(tx, gate, intent),
      {
        originalKey,
        actorId: gate.deciding_actor_id,
        reason: 'The result was accepted.',
        target: 'Completed',
        completion: { candidate: intent.candidate, pendingRequestId: gate.request_id },
      }
    );
    return;
  }
  const planVersionId = intent.operation === PLAN_APPROVAL ? intent.planVersionId : null;
  const patch = {
    ...goal,
    changeRevision: goal.changeRevision + 1,
    updatedAt: now,
    ...(goal.proposedPlanVersionId === planVersionId ? { proposedPlanVersionId: null } : {}),
    ...(approved ? { activePlanVersionId: planVersionId } : {}),
  };
  const write = {
    object: 'Goal' as const,
    ownerModule: 'History' as const,
    subjectKey: { workspaceId: goal.workspaceId, goalId: goal.goalId },
    expectedVersion: goal.changeRevision,
    originalKey,
    requestId,
    committedAt: now,
    decide: () => ({ authorized: true, patch }),
  };
  // The state follows from the open requests and the active Plan. Without an active Plan the Goal was
  // blocked, so this decision starts it; otherwise the end of the last request releases it. A result
  // that waits for a decision keeps it blocked, also when it no longer answers the active Plan.
  if (approved && goalState(row) === 'Blocked' && row.pending === 0)
    runLifecycleTransition(tx, {
      ...write,
      edgeId: 'G1_',
      // The decision was authorized above. A Goal has no deadline of its own; its request has one.
      evidence: { generation, policyAllows: true, deadlineAt: expiryOf(gate) },
    });
  else runObjectFactWrite(tx, { ...write, kind: 'fact' });

  // S3 §4.3: Activate the approved Plan's work-scoped Policy grant in the same deciding Workspace
  // transaction, superseding any prior Plan's permits while preserving restrictions.
  if (approved && intent.operation === PLAN_APPROVAL && hasWorkPolicyTablesInTx(tx)) {
    const actorId = gate.deciding_actor_id ?? goal.responsibleUserId;
    const decidingActor: ActorRef = { kind: 'user', id: actorId };
    const member = readActiveMemberInTx(tx, goal.workspaceId, goal.responsibleUserId);
    if (!member) {
      throw new StorageOperationRefusalError('goal_request_stale', {
        owner: 'Policy',
        check: 'goal-plan-member-active',
        stage: 'authorize',
      });
    }
    const supersedeAudit = prepareAuditEvent({
      workspaceId: goal.workspaceId,
      threadId: goal.threadId,
      requestId,
      actor: decidingActor,
      category: 'system',
      action: 'work_policy.grant.end',
      resource: `goal:${goal.goalId}`,
      outcome: 'succeeded',
      summary: `Superseded prior work grants for Goal ${goal.goalId} on Plan ${intent.planVersionId}.`,
      now: new Date(now),
    });
    const closedPrior = endWorkGrantsForOwnerInTx(tx, {
      anchorKind: 'goal',
      anchorId: goal.goalId,
      cause: 'plan_superseded',
      effectiveAt: now,
      auditEventId: supersedeAudit.id,
      actor: decidingActor,
      preserveRestrictions: true,
    });
    if (closedPrior.length > 0) {
      appendAuditEvent(tx, supersedeAudit);
    }

    const { statement, digest } = capturedDomain.parse(intent.goalDomain);
    const foundingAudit = prepareAuditEvent({
      workspaceId: goal.workspaceId,
      threadId: goal.threadId,
      requestId,
      actor: decidingActor,
      category: 'system',
      action: 'work_policy.grant.activate',
      resource: `goal:${goal.goalId}`,
      outcome: 'succeeded',
      summary: `Activated work grant for Goal ${goal.goalId} Plan ${intent.planVersionId}.`,
      now: new Date(now),
    });
    appendAuditEvent(tx, foundingAudit);
    activateWorkPolicyStatementInTx(tx, {
      grantId: foundingAudit.id,
      statementId: statement.id,
      statementDigest: digest,
      anchorKind: 'goal',
      anchorId: goal.goalId,
      author: decidingActor,
      responsibleUserId: goal.responsibleUserId,
      effect: 'allow',
      notAfterMs:
        statement.lifetime.notAfter !== undefined ? Date.parse(statement.lifetime.notAfter) : null,
      maxUses: statement.lifetime.uses ?? null,
      planVersionId: intent.planVersionId,
      approvalId: gate.request_id,
      foundingDecisionId: null,
      membershipId: member.membershipId,
      authorityRevision: String(member.revision),
      createdAt: now,
      subjects: statement.scope.subjects.map(encodeWorkGrantSubject),
      actions: [...statement.scope.actions],
      resources: statement.scope.resources.map(encodeWorkGrantResource),
    });
  }
}

function expiryOf(gate: StoredGateRow): string {
  return z
    .object({ expiresAt: z.string() })
    .parse(JSON.parse(gate.authorization_context_json ?? '{}')).expiresAt;
}

type GoalRequest = GoalIntent['operation'];

/** The open requests that `readGoal` counts, or those of one kind. */
function openRequests(
  tx: StorageReadTx,
  { goal }: GoalRow,
  kind: GoalRequest | null = null
): StoredGateRow[] {
  return tx.all<StoredGateRow>(
    `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
     WHERE workspace_id = ? AND thread_id = ? AND state = 'pending' AND kind = 'approval'
       AND server_id IS NULL AND json_extract(governed_intent_json, '$.goalId') = ?
       AND (? IS NULL OR json_extract(governed_intent_json, '$.operation') = ?)
     ORDER BY created_at, request_id`,
    goal.workspaceId,
    goal.threadId,
    goal.goalId,
    kind,
    kind
  );
}

/** Tells whether a person still has to decide about a Plan of this Goal. */
export const openPlanRequest = (tx: StorageReadTx, row: GoalRow): boolean =>
  openRequests(tx, row, PLAN_APPROVAL).length > 0;

const endedGate = (gate: StoredGateRow): LifecycleEffect => ({
  object: 'Gate',
  subjectKey: { requestId: gate.request_id },
  endsIn: ['Denied'],
});

/** Lifecycle subjects of `endGoalRequests` for one kind of request. */
export function endGoalRequestsEffects(
  tx: StorageReadTx,
  row: GoalRow,
  kind: GoalRequest
): LifecycleEffect[] {
  return openRequests(tx, row, kind).map(endedGate);
}

/**
 * Lifecycle subjects of a Goal that ends: its open requests, and what works for it.
 *
 * The Coordinator can still work in the Turn that raised one of these requests, and a Turn that is
 * stopped ends its requests too. They end before it, by their own step, so each is named once here.
 *
 * @param decided The request whose approval ends the Goal. Its own step names it.
 */
export function endGoalEffects(
  reader: HistoryReader,
  row: GoalRow,
  decided: string | null = null
): LifecycleEffect[] {
  const open = openRequests(reader.tx, row);
  const ids = new Set(open.map(({ request_id }) => request_id));
  return [
    ...open.filter(({ request_id }) => request_id !== decided).map(endedGate),
    ...stopGoalEffects(reader, row).filter(
      (effect) => effect.object !== 'Gate' || !ids.has(effect.subjectKey.requestId)
    ),
  ];
}

/**
 * Ends the open requests of a Goal: all of them when the Goal ends, and those of one kind when a
 * newer request of that kind replaces them. A newer Plan takes no decision about a result away.
 */
export function endGoalRequests(
  tx: StorageWriteTx,
  row: GoalRow,
  ending: {
    reason: 'goal-cancelled' | 'goal-completed' | 'plan-superseded' | 'completion-superseded';
    actorId: string;
    now: string;
  },
  kind?: GoalRequest
): void {
  const { reason, actorId, now } = ending;
  for (const gate of openRequests(tx, row, kind))
    endPendingGate(tx, gate, { reason, endingActor: { kind: 'user', id: actorId }, now });
}
