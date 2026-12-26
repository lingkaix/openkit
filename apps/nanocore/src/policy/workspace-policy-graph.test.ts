import { allocateEntityId, type PolicyDocumentV1, PolicySubjectV1Schema } from '@openkit/protocol';
import { describe, expect, it, vi } from 'vitest';
import { comparePermissionDecisionRules } from './decision-rules.js';
import { filterPolicyByAuthorAuthority } from './default-policy.js';
import type { StoredPermissionDecisionRecord } from './policy-storage.js';
import { validatePolicyDocument } from './statements.js';
import { evaluatePolicyKernel } from './workspace-access.js';

const userId = 'usr_00000000-0000-7000-8000-000000000001';
const authorId = 'usr_00000000-0000-7000-8000-000000000002';
const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
const process = {
  workspaceId,
  threadId: 'th_00000000-0000-7000-8000-000000000001',
  turnId: 'tu_00000000-0000-7000-8000-000000000001',
};
const subject = PolicySubjectV1Schema.parse({
  principal: { kind: 'human', id: userId },
  onBehalfOf: null,
  actor: { kind: 'user', id: userId },
  process,
  credentialKind: 'session',
  responsibleHumanId: userId,
});
const workspace = {
  owner: { kind: 'workspace' as const, workspaceId },
  kind: 'workspace',
  id: workspaceId,
};
const prohibition = {
  id: 'process-restriction',
  kind: 'permission',
  state: 'active',
  author: { kind: 'human', id: authorId },
  authority: { kind: 'human', userId: authorId },
  authoredAt: '2026-11-14T00:00:00Z',
  effect: 'prohibit',
  grant: { kind: 'ordinary' },
  scope: {
    subjects: [{ kind: 'process', ...process }],
    actions: ['tool.use'],
    resources: [{ kind: 'container', container: workspace }],
  },
  lifetime: { anchor: workspace },
};

function request(statement?: unknown) {
  return {
    facts: {
      userId,
      activeUser: true,
      administrator: false,
      credential: {
        current: true,
        workspaceBound: true,
        readOnly: false,
        kind: 'session' as const,
      },
    },
    target: {
      kind: 'workspace' as const,
      workspaceId,
      active: true,
      membership: 'member' as const,
    },
    operation: 'tool.use',
    mutating: false,
    policy: {
      subject,
      documentScope: 'server' as const,
      document: validatePolicyDocument({
        schemaVersion: 1,
        statements: statement ? [statement] : [],
      }),
      now: Date.parse('2026-11-14T12:00:00Z'),
      authorCurrent: vi.fn(() => true),
      anchorCurrent: vi.fn(() => true),
    },
  };
}

describe('shared primary graph restriction composition', () => {
  it('keeps restrictions active after author loss while anchor, state and expiry termination remain separate from quarantine', () => {
    expect(evaluatePolicyKernel(request()).effect).toBe('allow');
    const current = request(prohibition);
    expect(evaluatePolicyKernel(current).reasons).toContainEqual({
      code: 'restriction',
      prohibitionId: prohibition.id,
    });
    // A-POL-93: a prohibition stays in force after its author loses authority.
    expect(
      evaluatePolicyKernel({
        ...current,
        policy: { ...current.policy, authorCurrent: () => false },
      }).effect
    ).toBe('deny');
    expect(
      evaluatePolicyKernel({
        ...current,
        policy: { ...current.policy, anchorCurrent: () => false },
      }).effect
    ).toBe('allow');
    expect(
      evaluatePolicyKernel(
        request({
          ...prohibition,
          lifetime: { ...prohibition.lifetime, notAfter: '2026-11-14T12:00:00Z' },
        })
      ).effect
    ).toBe('allow');
    expect(evaluatePolicyKernel(request({ ...prohibition, state: 'inactive' })).effect).toBe(
      'allow'
    );
  });

  it('drops permissions of authors without current authority, keeps restrictions, and propagates authority read errors', () => {
    const threadResource = {
      kind: 'container' as const,
      container: {
        owner: { kind: 'workspace' as const, workspaceId },
        kind: 'thread',
        id: process.threadId,
      },
    };
    const document: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        {
          id: 'boundary-thread',
          kind: 'managed-boundary' as const,
          state: 'active' as const,
          author: { kind: 'human' as const, id: authorId },
          authority: { kind: 'human' as const, userId: authorId },
          authoredAt: '2026-11-14T00:00:00Z',
          scope: { subjects: [], actions: [], resources: [threadResource] },
          lifetime: { anchor: workspace },
        },
        {
          id: 'allow-removed-author',
          kind: 'permission' as const,
          state: 'active' as const,
          effect: 'allow' as const,
          grant: { kind: 'ordinary' as const },
          author: { kind: 'human' as const, id: authorId },
          authority: { kind: 'human' as const, userId: authorId },
          authoredAt: '2026-11-14T00:00:00Z',
          scope: {
            subjects: [{ kind: 'human' as const, id: userId }],
            actions: ['thread.read'],
            resources: [threadResource],
          },
          lifetime: { anchor: workspace },
        },
        {
          id: 'allow-current-author',
          kind: 'permission' as const,
          state: 'active' as const,
          effect: 'allow' as const,
          grant: { kind: 'ordinary' as const },
          author: { kind: 'human' as const, id: userId },
          authority: { kind: 'human' as const, userId },
          authoredAt: '2026-11-14T00:00:00Z',
          scope: {
            subjects: [{ kind: 'human' as const, id: userId }],
            actions: ['thread.read'],
            resources: [threadResource],
          },
          lifetime: { anchor: workspace },
        },
        {
          id: 'prohibit-removed-author',
          kind: 'permission' as const,
          state: 'active' as const,
          effect: 'prohibit' as const,
          grant: { kind: 'ordinary' as const },
          author: { kind: 'human' as const, id: authorId },
          authority: { kind: 'human' as const, userId: authorId },
          authoredAt: '2026-11-14T00:00:00Z',
          scope: {
            subjects: [{ kind: 'human' as const, id: userId }],
            actions: ['workspace.write'],
            resources: [threadResource],
          },
          lifetime: { anchor: workspace },
        },
      ],
    };

    const filtered = filterPolicyByAuthorAuthority(document, (id) => id === userId);
    expect(filtered.statements.map((statement) => statement.id)).toEqual([
      'boundary-thread',
      'allow-current-author',
      'prohibit-removed-author',
    ]);

    // An authority that cannot be read stays an error and is never treated as lost.
    expect(() =>
      filterPolicyByAuthorAuthority(document, () => {
        throw new Error('authority snapshot unavailable');
      })
    ).toThrow('authority snapshot unavailable');
  });

  it('does not read revocable author or anchor facts for a committed quarantine', () => {
    const current = request({
      ...prohibition,
      lifetime: {
        anchor: { owner: { kind: 'server' }, kind: 'quarantine', id: allocateEntityId('aud') },
      },
    });
    current.policy.authorCurrent.mockImplementation(() => {
      throw new Error('The original author is no longer available.');
    });
    current.policy.anchorCurrent.mockImplementation(() => {
      throw new Error('The source run is closed.');
    });
    expect(evaluatePolicyKernel(current).effect).toBe('deny');
    current.policy.now = Date.parse('2030-01-01T00:00:00Z');
    expect(evaluatePolicyKernel(current).effect).toBe('deny');
    expect(current.policy.authorCurrent).not.toHaveBeenCalled();
    expect(current.policy.anchorCurrent).not.toHaveBeenCalled();
    for (const sibling of [
      null,
      { ...process, workspaceId: allocateEntityId('ws') },
      { ...process, threadId: allocateEntityId('th') },
      { ...process, turnId: allocateEntityId('tu') },
    ])
      expect(
        evaluatePolicyKernel({
          ...current,
          policy: { ...current.policy, subject: { ...subject, process: sibling } },
        }).effect
      ).toBe('allow');
  });

  it('does not turn one human membership into another principal grant', () => {
    const current = request();
    expect(evaluatePolicyKernel(current).effect).toBe('allow');
    for (const principal of [
      { kind: 'human' as const, id: authorId },
      { kind: 'agent' as const, id: 'fixture-agent' },
    ]) {
      const decision = evaluatePolicyKernel({
        ...current,
        policy: { ...current.policy, subject: { ...subject, principal } },
      });
      expect(decision.effect).toBe('deny');
      expect(decision.reasons).toContainEqual(
        expect.objectContaining({ code: 'missing-privilege' })
      );
      expect(decision.reasons).not.toContainEqual(
        expect.objectContaining({ code: 'invalid-policy' })
      );
    }
  });
});

describe('what the names in a recorded kernel trace prove', () => {
  type Decision = ReturnType<typeof evaluatePolicyKernel>;
  const rulesOf = ({ effect, trace }: Decision) =>
    comparePermissionDecisionRules(
      { result: effect, contextSummary: { kernelTrace: trace } } as StoredPermissionDecisionRecord,
      { server: null, workspace: null }
    ).rules;
  const names = (statementId: string) => [
    { statementId, role: 'decided', state: 'not_comparable' },
  ];

  it('names an authored prohibition only when its ID cannot be the name of another rule', () => {
    expect(rulesOf(evaluatePolicyKernel(request(prohibition)))).toEqual(names(prohibition.id));
    for (const id of ['deny:export', 'assoc:release', 'server-prohibit:billing', 'later-kind:7']) {
      const decision = evaluatePolicyKernel(request({ ...prohibition, id }));
      expect(decision).toMatchObject({ effect: 'deny', trace: { matchedProhibitions: [id] } });
      expect(rulesOf(decision), id).toBeNull();
    }
  });

  it('names an authored allowance of a Goal only when its ID cannot be the name of another rule', () => {
    const allowedBy = (id: string) => {
      const { subjects, resources } = {
        subjects: [subject.principal],
        resources: [{ kind: 'container' as const, container: workspace }],
      };
      return evaluatePolicyKernel({
        subject,
        operation: 'tool.use',
        resource: resources[0]!,
        domain: { id, scope: { subjects, actions: ['tool.use'], resources } },
      });
    };
    expect(rulesOf(allowedBy('goal-allowance'))).toEqual(names('goal-allowance'));
    for (const id of ['assoc:release', 'assoc:workspace-active-member', 'later-kind:7']) {
      const decision = allowedBy(id);
      expect(decision).toMatchObject({
        effect: 'allow',
        trace: { matchedAssociations: [`${id}:0`] },
      });
      expect(rulesOf(decision), id).toBeNull();
    }
  });

  it('proves that no statement took part when only the role and the credential of a person decided', () => {
    const { facts, target, ...rest } = request();
    for (const membership of ['member', 'owner', null] as const)
      for (const administrator of [false, true])
        for (const mutating of [false, true])
          for (const operation of ['tool.use', 'vault.withdraw', 'workspace.lifecycle']) {
            const decision = evaluatePolicyKernel({
              ...rest,
              facts: { ...facts, administrator },
              target: { ...target, membership },
              operation,
              mutating,
            });
            const { matchedAssociations } = decision.trace;
            expect(rulesOf(decision), matchedAssociations.join()).toEqual([]);
          }
  });

  it('does not claim that no statement took part when an allowance of an administrator did', () => {
    const decision = evaluatePolicyKernel({
      ...request(),
      operation: 'vault.delegate-refresh',
      delegatedRefresh: { allows: () => true },
    });
    expect(decision.trace.matchedAssociations).toContain('assoc:workspace-delegated-refresh');
    expect(rulesOf(decision)).toBeNull();
  });
});
