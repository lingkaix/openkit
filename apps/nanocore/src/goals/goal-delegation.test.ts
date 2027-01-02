import { randomUUID } from 'node:crypto';
import { GOAL_OPERATION_DEFINITIONS, GoalDelegationProposalSchema } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { GoalUpstreamInputSchema } from '@openkit/protocol/retained';
import { describe, expect, it } from 'vitest';
import { GOAL_COORDINATOR_AGENT_ID } from '../history/core-run-turns.js';
import { StoredItemPayloadV1Schema } from '../history/retained-work-items-v1.js';
import { evaluatePolicyKernel } from '../policy/workspace-access.js';
import type { GoalRow } from '../storage/lifecycle-bindings-agents.js';
import {
  buildCommittedGoalDelegation,
  GoalDelegationInputSchema,
  resolveCurrentGoalDelegation,
} from './goal-delegation.js';
import {
  evaluateGoalTaskEnvelopeEffect,
  whyPlanRefuses,
  workspaceContainerResource,
} from './goal-task-plan.js';

const workspaceId = allocateEntityId('ws');
const threadId = allocateEntityId('th');
const turnId = allocateEntityId('tu');
const itemId = allocateEntityId('it');
const userId = allocateEntityId('usr');
const requestId = randomUUID();
const goalId = `g_${requestId}`;
const now = '2026-12-27T14:30:00.000Z';

const baseScope = {
  subjects: [{ kind: 'agent' as const, id: 'worker-1' }],
  actions: ['turn.run' as const, 'tool.use' as const],
  resources: [
    workspaceContainerResource(workspaceId),
    { kind: 'mcp-tool' as const, workspaceId, serverId: 'srv-1', toolName: 'search' },
  ],
};

const allowHumanKernel = evaluatePolicyKernel({
  facts: {
    userId,
    activeUser: true,
    administrator: false,
    credential: { kind: 'session', current: true, workspaceBound: true, readOnly: false },
  },
  target: { kind: 'workspace', workspaceId, active: true, membership: 'member' },
  operation: 'turn.run',
  mutating: true,
});

const workerSubject = {
  principal: { kind: 'agent' as const, id: 'worker-1' },
  actor: { kind: 'agent' as const, id: 'worker-1', responsibleUserId: userId },
  onBehalfOf: null,
  responsibleHumanId: userId,
  credentialKind: 'worker-package' as const,
  process: {
    workspaceId,
    threadId,
    turnId,
  },
};

describe('Goal delegation explicit rootCardId, R2 boundaries, and live Policy join', () => {
  it('refuses a delegation missing rootCardId at both public command and internal schemas', () => {
    expect(GoalDelegationProposalSchema.safeParse({ scope: baseScope }).success).toBe(false);
    expect(GoalDelegationInputSchema.safeParse({ scope: baseScope }).success).toBe(false);
    expect(
      GOAL_OPERATION_DEFINITIONS['goal.create'].inputSchema.safeParse({
        workspaceId,
        requestId,
        intent: 'Ship board',
        delegation: { scope: baseScope },
      }).success
    ).toBe(false);
    expect(
      GOAL_OPERATION_DEFINITIONS['goal.intent.revise'].inputSchema.safeParse({
        workspaceId,
        threadId,
        goalId,
        requestId,
        expectedRevision: 1,
        intent: 'Ship board v2',
        delegation: { scope: baseScope },
      }).success
    ).toBe(false);
    // Omitting delegation altogether remains allowed (no delegation change).
    expect(
      GOAL_OPERATION_DEFINITIONS['goal.create'].inputSchema.safeParse({
        workspaceId,
        requestId,
        intent: 'Ship board without delegation',
      }).success
    ).toBe(true);
    // Explicit null = whole Goal; explicit card ID = subtree.
    expect(
      GoalDelegationProposalSchema.safeParse({ rootCardId: null, scope: baseScope }).success
    ).toBe(true);
    expect(
      GoalDelegationProposalSchema.safeParse({ rootCardId: 'gc_root', scope: baseScope }).success
    ).toBe(true);
  });

  it('refuses inactive stored delegation statements instead of coercing them active', () => {
    const committed = buildCommittedGoalDelegation({
      workspaceId,
      goalId,
      intentRevision: 0,
      commandRequestId: requestId,
      actorUserId: userId,
      authoredAt: now,
      delegation: { rootCardId: null, scope: baseScope },
    });
    const inactiveRow = {
      goal: {
        goalId,
        workspaceId,
        threadId,
        responsibleUserId: userId,
        goalMode: 'convergent',
        intent: 'Ship board',
        intentRevision: 0,
        responsibleActorContext: { userId, kind: 'local' },
        intentHistory: [
          {
            revision: 0,
            intent: 'Ship board',
            actorId: userId,
            at: now,
            commandRequestId: requestId,
            delegation: { ...committed, state: 'inactive' },
          },
        ],
        delegationRevision: 0,
        settings: {
          maxConcurrentTasks: null,
          approvalPolicy: { boardChanges: 'structural-only' },
          reviewCadenceSeconds: null,
        },
        returnAllowanceChanges: [
          { changeRevision: 1, actorId: userId, cardId: null, maxReturnsBeforeStop: null },
        ],
        paused: null,
        completionEvidence: [],
        lastCadenceTickAt: null,
        disposition: null,
        changeRevision: 1,
        consideredRevision: 0,
        createdAt: now,
        updatedAt: now,
      },
      fact: {
        goalId,
        workspaceId,
        threadId,
        state: 'Active',
        revision: 1,
      },
    } as unknown as GoalRow;
    expect(resolveCurrentGoalDelegation(inactiveRow, Date.parse(now) + 1_000)).toBeNull();
  });

  it('enforces live card ancestry, grant revision, and withdrawal on both launch and effect through Policy', () => {
    const subtreeDomain = buildCommittedGoalDelegation({
      workspaceId,
      goalId,
      intentRevision: 0,
      commandRequestId: requestId,
      actorUserId: userId,
      authoredAt: now,
      delegation: { rootCardId: 'gc_line_a', scope: baseScope },
    });
    expect(subtreeDomain.delegate.id).toBe(GOAL_COORDINATOR_AGENT_ID);

    // 1. Launch path (evaluatePolicyKernel prepared goal branch):
    // Real descendant inside subtree: allowed.
    expect(
      whyPlanRefuses({
        domain: subtreeDomain,
        resources: baseScope.resources,
        workspaceId,
        goalId,
        intentRevision: 0,
        currentCardPath: ['gc_child', 'gc_line_a'],
        agentId: 'worker-1',
        humanKernel: allowHumanKernel,
      })
    ).toBeNull();

    // Card moved out of subtree: refused.
    expect(
      whyPlanRefuses({
        domain: subtreeDomain,
        resources: baseScope.resources,
        workspaceId,
        goalId,
        intentRevision: 0,
        currentCardPath: ['gc_child', 'gc_line_b'],
        agentId: 'worker-1',
        humanKernel: allowHumanKernel,
      })
    ).not.toBeNull();

    // Missing or unresolved card path: refused (never widens to whole Goal).
    expect(
      whyPlanRefuses({
        domain: subtreeDomain,
        resources: baseScope.resources,
        workspaceId,
        goalId,
        intentRevision: 0,
        currentCardPath: null,
        agentId: 'worker-1',
        humanKernel: allowHumanKernel,
      })
    ).not.toBeNull();

    // Mismatched Goal-owner grant intentRevision: refused.
    expect(
      whyPlanRefuses({
        domain: subtreeDomain,
        resources: baseScope.resources,
        workspaceId,
        goalId,
        intentRevision: 1,
        currentCardPath: ['gc_child', 'gc_line_a'],
        agentId: 'worker-1',
        humanKernel: allowHumanKernel,
      })
    ).not.toBeNull();

    // Withdrawn delegation: refused.
    expect(
      whyPlanRefuses({
        domain: null,
        resources: baseScope.resources,
        workspaceId,
        goalId,
        intentRevision: null,
        currentCardPath: ['gc_child', 'gc_line_a'],
        agentId: 'worker-1',
        humanKernel: allowHumanKernel,
      })
    ).not.toBeNull();

    // 2. Effect path (evaluateGoalTaskAccess with real owner goalId/intentRevision/currentCardPath):
    const mcpResource = baseScope.resources[1]!;
    const allowedEffect = evaluateGoalTaskEnvelopeEffect(
      {
        goalId,
        grantIntentRevision: 0,
        currentCardPath: ['gc_child', 'gc_line_a'],
        domain: subtreeDomain,
        resources: baseScope.resources,
        responsibleUserId: userId,
        ended: null,
      },
      {
        subject: workerSubject,
        operation: 'tool.use',
        resource: mcpResource,
        humanKernel: allowHumanKernel,
      }
    );
    expect(allowedEffect.kernel.effect).toBe('allow');
    expect(allowedEffect.inGoalEnvelope).toBe(true);

    // Moved out of subtree on live effect: denied immediately.
    const movedOutEffect = evaluateGoalTaskEnvelopeEffect(
      {
        goalId,
        grantIntentRevision: 0,
        currentCardPath: ['gc_child', 'gc_line_b'],
        domain: subtreeDomain,
        resources: baseScope.resources,
        responsibleUserId: userId,
        ended: null,
      },
      {
        subject: workerSubject,
        operation: 'tool.use',
        resource: mcpResource,
        humanKernel: allowHumanKernel,
      }
    );
    expect(movedOutEffect.kernel.effect).toBe('deny');
    expect(movedOutEffect.inGoalEnvelope).toBe(false);

    // Mismatched grant intentRevision on live effect: denied immediately.
    const staleRevisionEffect = evaluateGoalTaskEnvelopeEffect(
      {
        goalId,
        grantIntentRevision: 1,
        currentCardPath: ['gc_child', 'gc_line_a'],
        domain: subtreeDomain,
        resources: baseScope.resources,
        responsibleUserId: userId,
        ended: null,
      },
      {
        subject: workerSubject,
        operation: 'tool.use',
        resource: mcpResource,
        humanKernel: allowHumanKernel,
      }
    );
    expect(staleRevisionEffect.kernel.effect).toBe('deny');
    expect(staleRevisionEffect.inGoalEnvelope).toBe(false);

    // Withdrawn delegation during active tool call: denied immediately.
    const withdrawnEffect = evaluateGoalTaskEnvelopeEffect(
      {
        goalId,
        grantIntentRevision: null,
        currentCardPath: ['gc_child', 'gc_line_a'],
        domain: null,
        resources: baseScope.resources,
        responsibleUserId: userId,
        ended: null,
      },
      {
        subject: workerSubject,
        operation: 'tool.use',
        resource: mcpResource,
        humanKernel: allowHumanKernel,
      }
    );
    expect(withdrawnEffect.kernel.effect).toBe('deny');
  });

  it('scrubs both inner goalEntry and outer Status Item text on unrecognized future goalEntry.kind', () => {
    const decoded = StoredItemPayloadV1Schema.parse({
      id: itemId,
      owner: { kind: 'workspace', workspaceId },
      threadId,
      turnId,
      type: 'status',
      ingress: 'core',
      status: 'completed',
      level: 'info',
      title: 'Secret future marker',
      summary: 'Protected future body text that must never leak',
      goalEntry: {
        goalId,
        cardId: 'gc_1',
        cardRevision: 2,
        kind: 'future-secret-kind',
        body: 'Protected inner body',
      },
      createdAt: now,
      completedAt: now,
    });
    expect(decoded.type).toBe('status');
    if (decoded.type === 'status') {
      expect(decoded.title).toBe('Goal entry (unsupported version)');
      expect(decoded.summary).toBe('This entry cannot be read by this version.');
      expect(decoded.goalEntry).toEqual({
        goalId,
        cardId: 'gc_1',
        cardRevision: 2,
        kind: 'unknown',
        unknownKind: 'future-secret-kind',
      });
    }
  });

  it('enforces strict two-kind card upstreamInputs (artifact or item) and refuses unknown kinds or extra mode/role fields', () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    const artifactId = allocateEntityId('ar');
    expect(
      GoalUpstreamInputSchema.safeParse({
        kind: 'artifact',
        sourceCardId: null,
        sourceDeliveryItemId: null,
        artifactId,
        artifactVersion: 1,
        digest,
      }).success
    ).toBe(true);
    expect(
      GoalUpstreamInputSchema.safeParse({
        kind: 'item',
        threadId,
        turnId,
        itemId,
        digest,
      }).success
    ).toBe(true);
    // Unknown kind is refused, never skipped.
    expect(
      GoalUpstreamInputSchema.safeParse({
        kind: 'repo-file',
        path: 'src/index.ts',
        commit: 'deadbeef',
      }).success
    ).toBe(false);
    // No role or versionMode fields permitted.
    expect(
      GoalUpstreamInputSchema.safeParse({
        kind: 'artifact',
        sourceCardId: null,
        sourceDeliveryItemId: null,
        artifactId,
        artifactVersion: 1,
        digest,
        role: 'input',
      }).success
    ).toBe(false);
    expect(
      GoalUpstreamInputSchema.safeParse({
        kind: 'item',
        threadId,
        turnId,
        itemId,
        digest,
        versionMode: 'latest',
      }).success
    ).toBe(false);
  });
});
