import {
  PolicyDelegationV1Schema,
  PolicyPermissionV1Schema,
  type PolicySubjectV1Schema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  evaluateGoalTaskAccess,
  evaluatePolicyKernel,
  type GoalTaskAccessInput,
} from './workspace-access.js';

const workspaceId = testEntityId('ws', 'goal-task-kernel');
const humanId = testEntityId('usr', 'goal-task-human');
const resource = { kind: 'mcp-tool' as const, workspaceId, serverId: 'issues', toolName: 'read' };
const domain = PolicyDelegationV1Schema.parse({
  id: 'goal-domain',
  kind: 'delegation',
  state: 'active',
  purpose: 'goal-domain',
  author: { kind: 'human', id: humanId },
  authority: { kind: 'human', userId: humanId },
  authoredAt: '2026-10-18T00:00:00Z',
  delegate: { kind: 'agent', id: 'goal-coordinator' },
  source: {
    workspaceId,
    goalId: 'goal',
    planVersionId: 'plan',
    planDigest: `sha256:${'1'.repeat(64)}`,
    approvalRequestId: 'approval',
  },
  scope: {
    subjects: [{ kind: 'agent', id: 'design-worker' }],
    actions: ['tool.use'],
    resources: [resource],
  },
  lifetime: { anchor: { owner: { kind: 'workspace', workspaceId }, kind: 'goal', id: 'goal' } },
});
const subject: z.infer<typeof PolicySubjectV1Schema> = {
  principal: { kind: 'agent', id: 'design-worker' },
  onBehalfOf: null,
  actor: { kind: 'agent', id: 'design-worker', responsibleUserId: humanId },
  process: {
    workspaceId,
    threadId: testEntityId('th', 'goal-task'),
    turnId: testEntityId('tu', 'goal-task'),
  },
  credentialKind: 'worker-package',
  responsibleHumanId: humanId,
};
function input(changes: Partial<GoalTaskAccessInput> = {}): GoalTaskAccessInput {
  return {
    domain,
    subject,
    responsibleHumanId: humanId,
    resources: [resource],
    operation: 'tool.use',
    resource,
    humanKernel: evaluatePolicyKernel({
      facts: {
        userId: humanId,
        activeUser: true,
        administrator: false,
        credential: { kind: 'session', current: true, workspaceBound: true, readOnly: false },
      },
      target: { kind: 'workspace', workspaceId: workspaceId, active: true, membership: 'member' },
      operation: 'tool.use',
      mutating: false,
    }),
    ...changes,
  };
}

describe('Goal Task native Kernel projection', () => {
  it('admits prepared bounds without inventing a Worker process or credential', () => {
    const prepared = {
      domain,
      workspaceId,
      planVersionId: 'plan',
      agentId: 'design-worker',
      resources: [resource],
      humanKernel: evaluatePolicyKernel({
        facts: {
          userId: humanId,
          activeUser: true,
          administrator: false,
          credential: { kind: 'session', current: true, workspaceBound: true, readOnly: false },
        },
        target: { kind: 'workspace', workspaceId: workspaceId, active: true, membership: 'member' },
        operation: 'turn.run',
        mutating: false,
      }),
    };
    const result = evaluatePolicyKernel({ operation: 'turn.run', goal: prepared });
    expect(result.effect).toBe('allow');
    expect(result.trace.process).toBeUndefined();
    expect(
      evaluatePolicyKernel({ operation: 'turn.run', goal: { ...prepared, resources: [] } }).effect
    ).toBe('allow');
    for (const change of [
      { agentId: 'other-worker' },
      { planVersionId: 'obsolete-plan' },
      { resources: [{ ...resource, toolName: 'write' }] },
      {
        humanKernel: evaluatePolicyKernel({
          facts: {
            userId: humanId,
            activeUser: true,
            administrator: false,
            credential: { kind: 'session', current: true, workspaceBound: true, readOnly: false },
          },
          target: {
            kind: 'workspace',
            workspaceId: workspaceId,
            active: true,
            membership: 'member',
          },
          operation: 'deployment.recover',
          mutating: false,
        }),
      },
    ])
      expect(
        evaluatePolicyKernel({ operation: 'turn.run', goal: { ...prepared, ...change } }).effect
      ).toBe('deny');
  });
  it('requires a standalone Task selection, its original human, and no contradictory Goal', () => {
    const standalone = input({
      goalRequired: false,
      domain: null,
      subject: { ...subject, onBehalfOf: humanId },
    });
    const allowed = evaluateGoalTaskAccess(standalone);
    expect(allowed.kernel.effect).toBe('allow');
    expect(allowed.inGoalEnvelope).toBe(false);
    expect(allowed.escalation).toBeUndefined();
    expect(allowed.kernel.trace.matchedAssociations).toEqual(['goal-task']);
    for (const change of [
      { resources: [] },
      { domain },
      { subject },
      { subject: { ...standalone.subject, onBehalfOf: testEntityId('usr', 'other-task-human') } },
    ])
      expect(evaluateGoalTaskAccess({ ...standalone, ...change }).kernel.effect).toBe('deny');
  });
  it('requires both Goal and exact Task associations in the existing Kernel', () => {
    const result = evaluateGoalTaskAccess(input());
    expect(result.kernel.effect).toBe('allow');
    expect(result.kernel.trace.user).toBe('agent:design-worker');
    expect([...result.kernel.trace.matchedAssociations].sort()).toEqual([
      'goal-envelope',
      'goal-task',
    ]);
    expect(result.inGoalEnvelope).toBe(true);
  });
  it('keeps a zero-prohibition authorization revision in its prior input shape', () => {
    const value = input();
    const result = evaluateGoalTaskAccess(value);
    expect(result.kernel.effect).toBe('allow');
    expect(result.authorizationRevision).toBe(
      policyDigest({
        domain: value.domain ? { id: value.domain.id, digest: policyDigest(value.domain) } : null,
        subject: value.subject,
        responsibleHumanId: value.responsibleHumanId,
        goalRequired: true,
        resources: value.resources,
        permission: null,
        operation: value.operation,
        resource: value.resource,
        humanKernel: value.humanKernel,
      })
    );
  });
  it('enforces a delegated prohibition inside the Goal envelope', () => {
    const prohibition = PolicyPermissionV1Schema.parse({
      id: 'task-prohibition',
      kind: 'permission',
      state: 'active',
      effect: 'prohibit',
      grant: { kind: 'ordinary' },
      author: domain.delegate,
      authority: { kind: 'delegation', statement: { id: domain.id, digest: policyDigest(domain) } },
      authoredAt: '2026-10-18T00:00:00Z',
      scope: domain.scope,
      lifetime: domain.lifetime,
    });
    const baseline = evaluateGoalTaskAccess(input());
    const result = evaluateGoalTaskAccess(input({ permissions: [prohibition] }));
    expect(result.kernel.effect).toBe('deny');
    expect(result.kernel.reasons).toEqual([{ code: 'restriction', prohibitionId: prohibition.id }]);
    expect(result.kernel.trace.matchedProhibitions).toContain(prohibition.id);
    expect(result.escalation).toBeUndefined();
    expect(result.authorizationRevision).not.toBe(baseline.authorizationRevision);
  });
  it('preserves the Goal human separately from a different approving administrator', () => {
    const approver = testEntityId('usr', 'approving-administrator');
    const result = evaluateGoalTaskAccess(
      input({
        domain: {
          ...domain,
          author: { kind: 'human', id: approver },
          authority: { kind: 'human', userId: approver },
        },
      })
    );
    expect(result.kernel.effect).toBe('allow');
    expect(result.inGoalEnvelope).toBe(true);
  });
  it('keeps a missing Task grant distinct from outside the Goal envelope', () => {
    const missing = evaluateGoalTaskAccess(input({ resources: [] }));
    expect(missing.kernel.effect).toBe('deny');
    expect(missing.kernel.reasons[0]?.code).toBe('missing-privilege');
    expect(missing.inGoalEnvelope).toBe(true);
    const outside = evaluateGoalTaskAccess(input({ resource: { ...resource, toolName: 'write' } }));
    expect(outside.kernel.effect).toBe('deny');
    expect(outside.inGoalEnvelope).toBe(false);
    expect(outside.authorizationRevision).not.toBe(missing.authorizationRevision);
  });
  it('does not substitute the human or a different Worker for the admitted agent', () => {
    for (const principal of [
      { kind: 'human' as const, id: humanId },
      { kind: 'agent' as const, id: 'other-worker' },
    ]) {
      const result = evaluateGoalTaskAccess(input({ subject: { ...subject, principal } }));
      expect(result.kernel.effect).toBe('deny');
      expect(result.inGoalEnvelope).toBe(false);
    }
    expect(evaluateGoalTaskAccess(input({ domain: null })).kernel.effect).toBe('deny');
  });
  it('does not use the responsible human or a mismatched process as agent authority', () => {
    for (const invalid of [
      { ...subject, responsibleHumanId: testEntityId('usr', 'other-human') },
      {
        ...subject,
        process: { ...subject.process!, workspaceId: testEntityId('ws', 'other-workspace') },
      },
      {
        ...subject,
        actor: { kind: 'agent' as const, id: 'other-worker', responsibleUserId: humanId },
      },
    ])
      expect(evaluateGoalTaskAccess(input({ subject: invalid })).kernel.effect).toBe('deny');
  });
  it('never overrides a current mandatory human Kernel refusal', () => {
    const humanKernel = evaluatePolicyKernel({
      facts: {
        userId: humanId,
        activeUser: true,
        administrator: false,
        credential: { kind: 'session', current: true, workspaceBound: true, readOnly: false },
      },
      target: { kind: 'workspace', workspaceId: workspaceId, active: true, membership: 'member' },
      operation: 'deployment.recover',
      mutating: false,
    });
    expect(humanKernel.effect).toBe('deny');
    expect(evaluateGoalTaskAccess(input({ humanKernel })).kernel).toEqual(humanKernel);
  });
});
