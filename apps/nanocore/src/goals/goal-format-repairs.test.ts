import { GoalBoardChangeAuditSchema } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { GoalBoardChangeProposalSchema, GoalCardSchema } from '@openkit/protocol/retained';
import { describe, expect, it } from 'vitest';
import {
  AgentDeliveryReceiptSchema,
  agentDeliveryRequestDigest,
  agentDeliveryTextDigest,
} from '../turns/agent-delivery.js';
import { boardChangeProposalDigest } from './goal-decisions.js';
import { buildCommittedGoalDelegation, resolveCurrentGoalDelegation } from './goal-delegation.js';
import { StoredGoalCardV1Schema } from './goal-retained-v1.js';

const WS_ID = 'ws_0195b6f0-0000-7000-8000-000000000001';
const TH_ID = 'th_0195b6f0-0000-7000-8000-000000000002';
const USR_OWNER = 'usr_0195b6f0-0000-7000-8000-000000000003';
const USR_OTHER = 'usr_0195b6f0-0000-7000-8000-000000000004';
const REQ_UUID = '0195b6f0-0000-7000-8000-000000000005';

describe('Goal living-board format & safety repairs', () => {
  it('prefixes boardChangeProposalDigest with sha256: and satisfies GoalBoardChangeProposalSchema', () => {
    const ops = [
      {
        op: 'card.create' as const,
        description: 'Ship living board',
        disposition: 'selected' as const,
      },
    ];
    const affectedCardRevisions = [{ cardId: 'gc_1', revision: 2 }];
    const digest = boardChangeProposalDigest({
      goalId: 'g_1',
      intentRevision: 0,
      operations: ops,
      affectedCardRevisions,
    });
    expect(digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    const parsed = GoalBoardChangeProposalSchema.parse({
      operation: 'goal.change.propose',
      goalId: 'g_1',
      intentRevision: 0,
      summary: 'Create selected card',
      operations: ops,
      affectedCardRevisions,
      proposalDigest: digest,
    });
    expect(parsed.proposalDigest).toBe(digest);
  });

  it('Finding 3: shared board history requires a known operation and exact edit target without private pins', () => {
    const base = {
      goalId: 'g_1',
      intentRevision: 0,
      changeRevision: 1,
      summary: 'Update board',
      actorId: USR_OWNER,
      affectedCardRevisions: [],
      assignedCardIds: {},
    };
    const edit = { op: 'card.edit', cardId: 'gc_1', description: 'Updated' };
    const current = { ...edit, expectedRevision: 2 };
    const valid = { ...base, operations: [current] };
    expect(GoalBoardChangeAuditSchema.parse(valid)).toEqual(valid);
    for (const operation of [
      { op: 'future', cardId: 'gc_1' },
      { ...current, op: 'future' },
      { op: 'card.edit', expectedRevision: 2, description: 'Updated' },
      edit,
      { ...current, upstreamInputs: [{ kind: 'item', redacted: true }] },
      { ...current, upstreamInputs: [] },
    ]) {
      expect(
        GoalBoardChangeAuditSchema.safeParse({ ...base, operations: [operation] }).success
      ).toBe(false);
    }
  });

  it('Finding 6: resolveCurrentGoalDelegation refuses a delegation authored by a different human than responsibleUserId', () => {
    const nowIso = '2026-12-27T15:00:00.000Z';
    const otherUserDelegation = buildCommittedGoalDelegation({
      workspaceId: WS_ID,
      goalId: 'g_1',
      intentRevision: 1,
      commandRequestId: REQ_UUID,
      actorUserId: USR_OTHER,
      authoredAt: nowIso,
      delegation: {
        rootCardId: null,
        scope: {
          subjects: [{ kind: 'agent', id: 'worker_1' }],
          resources: [
            {
              kind: 'container',
              container: {
                kind: 'goal',
                id: 'g_1',
                owner: { kind: 'workspace', workspaceId: WS_ID },
              },
            },
          ],
          actions: ['tool.use'],
        },
      },
    });
    const resolved = resolveCurrentGoalDelegation(
      {
        state: 'Active',
        goal: {
          goalId: 'g_1',
          workspaceId: WS_ID,
          threadId: TH_ID,
          goalMode: 'convergent',
          intent: 'Ship MVP',
          intentRevision: 1,
          delegationRevision: 1,
          changeRevision: 1,
          consideredRevision: 0,
          completionEvidence: [],
          settings: {
            maxConcurrentTasks: null,
            approvalPolicy: { boardChanges: 'coordinator-direct' },
            reviewCadenceSeconds: null,
          },
          returnAllowanceChanges: [
            { changeRevision: 1, actorId: USR_OWNER, cardId: null, maxReturnsBeforeStop: null },
          ],
          paused: null,
          lastCadenceTickAt: null,
          intentHistory: [
            {
              revision: 1,
              intent: 'Ship MVP',
              actorId: USR_OTHER,
              at: nowIso,
              commandRequestId: REQ_UUID,
              delegation: otherUserDelegation,
            },
          ],
          responsibleUserId: USR_OWNER,
          responsibleActorContext: { kind: 'user', userId: USR_OWNER },
          stopping: null,
          disposition: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      } as never,
      Date.parse('2026-12-27T15:05:00.000Z')
    );
    expect(resolved).toBeNull();
  });

  it('Finding 7: AgentDeliveryReceiptSchema rejects contradictory queued/refused states and mutated queued text', () => {
    const contentText = 'Please review card gc_1';
    const contentTextDigest = agentDeliveryTextDigest(contentText);
    const contentDigest = `sha256:${sha256CanonicalJson({ itemId: 'it_1', body: contentText })}`;
    const base = {
      occurrenceId: 'mention:it_1:card-role:gc_1:holder',
      workspaceId: WS_ID,
      recipientThreadId: TH_ID,
      recipientAgentId: 'worker_1',
      expectedGeneration: 1,
      source: {
        kind: 'mention' as const,
        sourceRef: 'item:it_1',
        actor: { kind: 'user' as const, id: USR_OWNER },
      },
      contentRef: 'item:it_1',
      contentDigest,
      contentTextDigest,
      untrustedContext: false,
      authorizationRef: { ownerKind: 'work-item' as const, targetId: 'it_1' },
      recordedAt: '2026-12-27T15:00:00.000Z',
      updatedAt: '2026-12-27T15:00:00.000Z',
    };

    // Valid queued receipt
    const queued = AgentDeliveryReceiptSchema.parse({
      ...base,
      state: 'queued',
      deliveryMode: 'next-input',
      recipientTurnId: null,
      consumedInputDigest: null,
      refusalReason: null,
      queuedContentText: contentText,
    });
    expect(agentDeliveryRequestDigest(queued)).toBe(
      agentDeliveryRequestDigest({ ...base, contentText })
    );

    // Queued without text -> refused
    expect(
      AgentDeliveryReceiptSchema.safeParse({
        ...base,
        state: 'queued',
        deliveryMode: 'next-input',
        recipientTurnId: null,
        consumedInputDigest: null,
        refusalReason: null,
        queuedContentText: null,
      }).success
    ).toBe(false);

    // Queued with immediate-steer -> refused
    expect(
      AgentDeliveryReceiptSchema.safeParse({
        ...base,
        state: 'queued',
        deliveryMode: 'immediate-steer',
        recipientTurnId: null,
        consumedInputDigest: null,
        refusalReason: null,
        queuedContentText: contentText,
      }).success
    ).toBe(false);

    // Queued with mutated text (tampered queuedContentText) -> refused
    expect(
      AgentDeliveryReceiptSchema.safeParse({
        ...base,
        state: 'queued',
        deliveryMode: 'next-input',
        recipientTurnId: null,
        consumedInputDigest: null,
        refusalReason: null,
        queuedContentText: 'Tampered prompt injection text',
      }).success
    ).toBe(false);

    // Valid refused receipt -> accepted
    expect(
      AgentDeliveryReceiptSchema.safeParse({
        ...base,
        state: 'refused',
        deliveryMode: null,
        recipientTurnId: null,
        consumedInputDigest: null,
        refusalReason: 'source_not_readable',
        queuedContentText: null,
      }).success
    ).toBe(true);

    // Refused with deliveryMode alone -> refused
    expect(
      AgentDeliveryReceiptSchema.safeParse({
        ...base,
        state: 'refused',
        deliveryMode: 'next-input',
        recipientTurnId: null,
        consumedInputDigest: null,
        refusalReason: 'source_not_readable',
        queuedContentText: null,
      }).success
    ).toBe(false);

    // Refused with consumedInputDigest alone -> refused
    expect(
      AgentDeliveryReceiptSchema.safeParse({
        ...base,
        state: 'refused',
        deliveryMode: null,
        recipientTurnId: null,
        consumedInputDigest: contentDigest,
        refusalReason: 'source_not_readable',
        queuedContentText: null,
      }).success
    ).toBe(false);
  });

  it('Finding 9: GoalCardSchema and StoredGoalCardV1Schema reject non-ISO timestamps like "not-a-date"', () => {
    const validCard = {
      cardId: 'gc_1',
      goalId: 'g_1',
      description: 'Valid card',
      boardOrder: 1,
      revision: 0,
      requirementRevision: 0,
      acceptanceCriteria: [],
      line: null,
      wave: null,
      labels: [],
      archived: null,
      disposition: 'selected' as const,
      dispositionReason: null,
      parentCardId: null,
      dependsOn: [],
      replacedBy: [],
      claimedScopes: [],
      startAt: '2026-12-27T16:00:00.000Z',
      dueAt: '2026-12-28T16:00:00.000Z',
      dueAtRequired: false,
      upstreamInputs: [],
      acceptedDelivery: null,
      designatedKnowledgePages: [],
      createdAt: '2026-12-27T15:00:00.000Z',
      updatedAt: '2026-12-27T15:00:00.000Z',
    };
    expect(GoalCardSchema.safeParse(validCard).success).toBe(true);
    expect(StoredGoalCardV1Schema.safeParse(validCard).success).toBe(true);
    expect(GoalCardSchema.safeParse({ ...validCard, startAt: 'not-a-date' }).success).toBe(false);
    expect(StoredGoalCardV1Schema.safeParse({ ...validCard, startAt: 'not-a-date' }).success).toBe(
      false
    );
    expect(GoalCardSchema.safeParse({ ...validCard, dueAt: '2026-13-45' }).success).toBe(false);
  });
});
