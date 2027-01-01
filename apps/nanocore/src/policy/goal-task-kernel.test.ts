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
} from '../goals/goal-task-plan.js';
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
    intentRevision: 2,
    rootCardId: null,
    commandRequestId: '0193a8b0-0000-7000-8000-000000000001',
  },
  scope: {
    subjects: [{ kind: 'agent', id: 'design-worker' }],
    actions: ['turn.run', 'tool.use'],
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
    ...(changes.goalRequired === false ? {} : { goalId: 'goal', intentRevision: 2 }),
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
  // A-POL-91: preparation must match the specific Goal and current human delegation.
  const prepared = {
    domain,
    workspaceId,
    goalId: 'goal',
    intentRevision: 2,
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
  it('admits prepared bounds without inventing a Worker process or credential', () => {
    const result = evaluatePolicyKernel({ operation: 'turn.run', goal: prepared });
    expect(result.effect).toBe('allow');
    expect(result.trace.process).toBeUndefined();
    expect(
      evaluatePolicyKernel({ operation: 'turn.run', goal: { ...prepared, resources: [] } }).effect
    ).toBe('allow');
    for (const change of [
      { agentId: 'other-worker' },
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
  it.each([
    ['an earlier intent revision of the same Goal', { intentRevision: 1 }],
    ['the same intent revision of a different Goal', { goalId: 'other-goal' }],
  ] as const)('refuses a start and a Tool call for %s', (_basis, change) => {
    expect(evaluatePolicyKernel({ operation: 'turn.run', goal: prepared }).effect).toBe('allow');
    expect(evaluateGoalTaskAccess(input()).kernel.effect).toBe('allow');
    expect(
      evaluatePolicyKernel({ operation: 'turn.run', goal: { ...prepared, ...change } }).effect
    ).toBe('deny');
    expect(evaluateGoalTaskAccess(input(change)).kernel.effect).toBe('deny');
  });
  it('does not take a missing Task basis from the delegation itself', () => {
    const linked = input();
    expect(evaluateGoalTaskAccess(linked).kernel.effect).toBe('allow');
    for (const key of ['goalId', 'intentRevision'] as const) {
      const incomplete = { ...linked };
      delete incomplete[key];
      expect(evaluateGoalTaskAccess(incomplete).kernel.effect, key).toBe('deny');
    }
  });
  it('does not infer permission to start from permission to use a Tool', () => {
    const toolsOnly = PolicyDelegationV1Schema.parse({
      ...domain,
      scope: { ...domain.scope, actions: ['tool.use'] },
    });
    expect(evaluateGoalTaskAccess(input({ domain: toolsOnly })).kernel.effect).toBe('allow');
    expect(evaluatePolicyKernel({ operation: 'turn.run', goal: prepared }).effect).toBe('allow');
    expect(
      evaluatePolicyKernel({ operation: 'turn.run', goal: { ...prepared, domain: toolsOnly } })
        .effect
    ).toBe('deny');
  });
  // A-POL-91, A-MED-27: only the current path supplied by the Goal owner counts.
  const maps = PolicyDelegationV1Schema.parse({
    ...domain,
    source: { ...domain.source, rootCardId: 'maps' },
  });
  function decisions(grant: typeof domain, currentCardPath?: readonly string[]) {
    const current = { domain: grant, ...(currentCardPath ? { currentCardPath } : {}) };
    const goal = { ...prepared, ...current };
    const effect = evaluateGoalTaskAccess(input(current));
    return {
      launch: evaluatePolicyKernel({ operation: 'turn.run', goal }).effect,
      tool: effect.kernel.effect,
      inside: effect.inGoalEnvelope,
    };
  }
  const allowed = { launch: 'allow', tool: 'allow', inside: true };
  const denied = { launch: 'deny', tool: 'deny', inside: false };
  it('never treats a card delegation without a verified tree as a whole-Goal grant', () => {
    expect(decisions(domain)).toEqual(allowed);
    expect(decisions(maps)).toEqual(denied);
    expect(decisions(maps, [])).toEqual(denied);
  });
  it('covers the responsible card and its descendants but not a sibling on the same resource', () => {
    // The owner supplies the actual card first, followed by its ancestors up to the root.
    expect(decisions(maps, ['maps'])).toEqual(allowed);
    expect(decisions(maps, ['maps', 'edition'])).toEqual(allowed);
    expect(decisions(maps, ['coast', 'islands', 'maps', 'edition'])).toEqual(allowed);
    expect(decisions(maps, ['notes', 'edition'])).toEqual(denied);
  });
  it('stops serving the same card after a move out of the delegated part', () => {
    expect(decisions(maps, ['coast', 'maps', 'edition'])).toEqual(allowed);
    expect(decisions(maps, ['coast', 'notes', 'edition'])).toEqual(denied);
  });
  it('does not infer Tool authority from launch authority', () => {
    const launchOnly = PolicyDelegationV1Schema.parse({
      ...domain,
      scope: { ...domain.scope, actions: ['turn.run'] },
    });
    expect(decisions(domain)).toEqual(allowed);
    expect(decisions(launchOnly)).toEqual({ launch: 'allow', tool: 'deny', inside: false });
  });
  it('refuses a delegation whose author is not its human authority', () => {
    const other = testEntityId('usr', 'other-grantor');
    expect(decisions(domain)).toEqual(allowed);
    expect(decisions({ ...domain, author: { kind: 'human', id: other } })).toEqual(denied);
    expect(decisions({ ...domain, authority: { kind: 'human', userId: other } })).toEqual(denied);
  });
  it('refuses an expired delegation even if its statement still says active', () => {
    const expiring = (notAfter: string) =>
      PolicyDelegationV1Schema.parse({
        ...domain,
        authoredAt: '2020-01-01T00:00:00Z',
        lifetime: { ...domain.lifetime, notAfter },
      });
    expect(decisions(expiring('9999-12-31T00:00:00Z'))).toEqual(allowed);
    expect(decisions(expiring('2020-01-02T00:00:00Z'))).toEqual(denied);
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
    const refusal = structuredClone(humanKernel);
    expect(evaluateGoalTaskAccess(input({ humanKernel })).kernel).toEqual(refusal);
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
    const basis = { goalId: 'goal', intentRevision: 2, currentCardPath: ['maps'] };
    const domainWithVaultOnly = PolicyDelegationV1Schema.parse({
      ...domain,
      scope: {
        ...domain.scope,
        actions: ['turn.run', 'tool.use', 'vault.use'],
        resources: [resource, wsResource],
      },
    });
    const domainWithBoth = PolicyDelegationV1Schema.parse({
      ...domain,
      scope: {
        ...domain.scope,
        actions: ['turn.run', 'tool.use', 'vault.use', 'network.egress'],
        resources: [resource, wsResource],
      },
    });

    // Missing authority takes precedence over the missing Task resource.
    expect(
      whyPlanRefuses({
        ...basis,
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
        'The chosen Agent needs the rights vault.use and network.egress on this Workspace, and the current Goal delegation does not grant them. A person must update the Goal delegation to grant vault.use and network.egress on this Workspace container.',
    });
    // Identify only the right missing from the delegation.
    expect(
      whyPlanRefuses({
        ...basis,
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
        'The chosen Agent needs the right network.egress on this Workspace, and the current Goal delegation does not grant it. A person must update the Goal delegation to grant network.egress on this Workspace container.',
    });
    // Both rights are granted, but the Task omits the Workspace container.
    expect(
      whyPlanRefuses({
        ...basis,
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
        ...basis,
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
      currentIntentRevision: 2,
      grantIntentRevision: 2,
      currentCardPath: ['maps'],
      responsibleUserId: humanId,
      domain,
      resources: [resource],
      isGiven: false,
      changed: null as 'delegation' | 'intent' | null,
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
    // A waiting start needs its original basis. A continuation is evaluated under current rights.
    for (const changed of ['intent', 'delegation'] as const)
      expect(
        whyGoalTaskEnvelopeRefuses(
          { ...baseScope, isGiven: true, changed },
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
        { ...baseScope, domain: domainWithBoth, changed: 'delegation' },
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
