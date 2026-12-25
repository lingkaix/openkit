import {
  PolicyDelegationV1Schema,
  PolicyPermissionV1Schema,
  type PolicySubjectV1Schema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  resolveAgentOptionalPlanRights,
  resolveAgentRequiredPlanRights,
} from '../agents/setup-resolver.js';
import {
  evaluateGoalTaskEnvelopeEffect,
  whyGoalTaskEnvelopeRefuses,
  whyPlanRefuses,
  workspaceContainerResource,
} from '../runtime/goal-task-plan.js';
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

  it('derives required and optional Plan setup rights from credentials, harness login, and Sandbox network', () => {
    expect(resolveAgentRequiredPlanRights({ id: 'plain' })).toEqual([]);
    expect(resolveAgentOptionalPlanRights({ id: 'plain' })).toEqual([]);
    expect(
      resolveAgentRequiredPlanRights({
        id: 'optional-unbound',
        sandbox: {
          credentialDeclarations: [
            {
              id: 'opt',
              requirementId: 'opt',
              visibility: 'runtime-env',
              targetEnvVarName: 'OPT',
              purpose: 'Optional',
              required: false,
            },
          ],
          filesystem: [],
          network: [],
        },
      })
    ).toEqual([]);
    expect(
      resolveAgentRequiredPlanRights({
        id: 'login-agent',
        sandbox: {
          credentialDeclarations: [
            {
              id: 'codex-login',
              requirementId: 'codex-login',
              vaultGrantId: 'grant_1',
              visibility: 'runtime-token',
              consumer: 'codex-login',
            },
          ],
          filesystem: [],
          network: [],
        },
      })
    ).toEqual(['vault.use']);
    const secretAndNetwork = {
      id: 'secret-and-network',
      sandbox: {
        credentialDeclarations: [
          {
            id: 'gh',
            requirementId: 'gh',
            visibility: 'runtime-file' as const,
            targetPath: '/sandbox/secrets/gh',
            purpose: 'Secret',
            required: true,
          },
        ],
        filesystem: [],
        network: [
          {
            id: 'api',
            host: 'api.example.test',
            port: 443,
            protocol: 'rest' as const,
            access: 'read-only' as const,
            binaries: ['/usr/bin/curl'],
            purpose: 'API',
            scope: 'session' as const,
          },
        ],
      },
    };
    expect(resolveAgentRequiredPlanRights(secretAndNetwork, undefined)).toEqual(['vault.use']);
    expect(resolveAgentOptionalPlanRights(secretAndNetwork, undefined)).toEqual(['network.egress']);
  });

  it('enforces setup rights, continuation rules, and ended states in the shared Goal envelope', () => {
    const turnKernel = evaluatePolicyKernel({
      facts: {
        userId: humanId,
        activeUser: true,
        administrator: false,
        credential: { kind: 'session', current: true, workspaceBound: true, readOnly: false },
      },
      target: { kind: 'workspace', workspaceId, active: true, membership: 'member' },
      operation: 'turn.run',
      mutating: true,
    });
    const wsResource = workspaceContainerResource(workspaceId);
    const domainWithVaultOnly = PolicyDelegationV1Schema.parse({
      ...domain,
      scope: {
        ...domain.scope,
        actions: ['tool.use', 'vault.use'],
        resources: [resource, wsResource],
      },
    });
    const domainWithBoth = PolicyDelegationV1Schema.parse({
      ...domain,
      scope: {
        ...domain.scope,
        actions: ['tool.use', 'vault.use', 'network.egress'],
        resources: [resource, wsResource],
      },
    });

    // Missing from Plan takes precedence even when Task also omitted the Workspace container.
    expect(
      whyPlanRefuses({
        domain,
        resources: [resource],
        workspaceId,
        agentId: 'design-worker',
        humanKernel: turnKernel,
        requiredRights: ['vault.use', 'network.egress'],
      })
    ).toEqual({
      code: 'goal_task_not_allowed',
      status: 403,
      message:
        'The chosen Agent needs the rights vault.use and network.egress on this Workspace, and the approved Plan does not grant them. Propose a new Plan that grants vault.use and network.egress on this Workspace container, and wait for approval.',
    });
    // Names only the right that is actually missing from the Plan.
    expect(
      whyPlanRefuses({
        domain: domainWithVaultOnly,
        resources: [resource],
        workspaceId,
        agentId: 'design-worker',
        humanKernel: turnKernel,
        requiredRights: ['vault.use', 'network.egress'],
      })
    ).toEqual({
      code: 'goal_task_not_allowed',
      status: 403,
      message:
        'The chosen Agent needs the right network.egress on this Workspace, and the approved Plan does not grant it. Propose a new Plan that grants network.egress on this Workspace container, and wait for approval.',
    });
    // Text 4 appears only when the Plan grants every required setup right and the Task omitted Workspace container.
    expect(
      whyPlanRefuses({
        domain: domainWithBoth,
        resources: [resource],
        workspaceId,
        agentId: 'design-worker',
        humanKernel: turnKernel,
        requiredRights: ['vault.use', 'network.egress'],
      })
    ).toEqual({
      code: 'goal_task_not_allowed',
      status: 403,
      message:
        'The chosen Agent needs the rights vault.use and network.egress on this Workspace, and this Task request does not name this Workspace container in its policy resources. Include this Workspace container in the Task policy resources and give the work again.',
    });
    expect(
      whyPlanRefuses({
        domain: domainWithBoth,
        resources: [resource, wsResource],
        workspaceId,
        agentId: 'design-worker',
        humanKernel: turnKernel,
        requiredRights: ['vault.use', 'network.egress'],
      })
    ).toBeNull();

    const baseScope = {
      goalId: 'goal',
      responsibleUserId: humanId,
      domain,
      resources: [resource],
      isGiven: false,
      changed: null as 'plan' | 'intent' | null,
      ended: null as 'task' | 'card' | null,
    };
    // Non-responsible caller refused with exact S-8 text.
    expect(
      whyGoalTaskEnvelopeRefuses(baseScope, {
        workspaceId,
        agentId: 'design-worker',
        responsibleUserId: testEntityId('usr', 'other-member'),
        humanKernel: turnKernel,
      })
    ).toEqual({
      code: 'goal_task_not_allowed',
      status: 403,
      message:
        'Only the person responsible for this Goal can continue its Task. You can start a Task of your own.',
    });
    // Cancelled Card and ended Task reuse existing 409 codes and messages.
    expect(
      whyGoalTaskEnvelopeRefuses(
        { ...baseScope, ended: 'card' },
        {
          workspaceId,
          agentId: 'design-worker',
          responsibleUserId: humanId,
          humanKernel: turnKernel,
        }
      )
    ).toMatchObject({ code: 'card_cancelled', status: 409 });
    expect(
      whyGoalTaskEnvelopeRefuses(
        { ...baseScope, ended: 'task' },
        {
          workspaceId,
          agentId: 'design-worker',
          responsibleUserId: humanId,
          humanKernel: turnKernel,
        }
      )
    ).toMatchObject({ code: 'task_ended', status: 409 });
    // Intent revision and Plan change refuse waiting Coordinator-given work, not continuations under a matching Plan.
    expect(
      whyGoalTaskEnvelopeRefuses(
        { ...baseScope, isGiven: true, changed: 'intent' },
        {
          workspaceId,
          agentId: 'design-worker',
          responsibleUserId: humanId,
          humanKernel: turnKernel,
          isGiven: true,
        }
      )
    ).toMatchObject({ code: 'goal_task_not_allowed', status: 403 });
    expect(
      whyGoalTaskEnvelopeRefuses(
        { ...baseScope, changed: 'intent' },
        {
          workspaceId,
          agentId: 'design-worker',
          responsibleUserId: humanId,
          humanKernel: turnKernel,
          isGiven: false,
        }
      )
    ).toBeNull();
    expect(
      whyGoalTaskEnvelopeRefuses(
        { ...baseScope, domain: domainWithBoth, changed: 'plan' },
        {
          workspaceId,
          agentId: 'design-worker',
          responsibleUserId: humanId,
          humanKernel: turnKernel,
          isGiven: false,
        }
      )
    ).toBeNull();
    // Ended Task/Card forces canonical kernel denial even when a domain object is present.
    expect(
      evaluateGoalTaskEnvelopeEffect(
        { ...baseScope, ended: 'card' },
        { subject, operation: 'tool.use', resource, humanKernel: input().humanKernel }
      ).kernel.effect
    ).toBe('deny');
    expect(
      evaluateGoalTaskEnvelopeEffect(baseScope, {
        subject,
        operation: 'tool.use',
        resource,
        humanKernel: input().humanKernel,
      }).kernel.effect
    ).toBe('allow');
  });
});
