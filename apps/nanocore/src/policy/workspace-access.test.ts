import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { PRODUCT_OPERATION_ACCESS_RIGHTS } from '@openkit/config-schema';
import * as policyKernel from '@openkit/policy-kernel';
import type { ApiOperationId } from '@openkit/protocol/operations';
import { describe, expect, it, vi } from 'vitest';
import {
  ENTRY_CLASS_GOVERNED_OPERATIONS,
  entryClasses,
  UNRESTRICTED_MUTATING_OPERATIONS,
} from './default-policy.js';
import { evaluatePolicyKernel } from './workspace-access.js';

const EXPECTED_PRODUCT_OPERATION_ACCESS_RIGHTS = {
  'action.discover': 'ar:action-discover',
  'action.execute': 'ar:action-execute',
  'action.read': 'ar:action-read',
  'api.call': 'ar:core-api-call',
  'administration.configuration.apply': 'ar:worker-git-read-maintenance-apply',
  'approval.respond': 'ar:approval-respond',
  'artifact.read': 'ar:artifact-read',
  'artifact.write': 'ar:artifact-write',
  'audit.read': 'ar:audit-read',
  'deployment.recover': 'ar:deployment-recover',
  'invitation.respond': 'ar:invitation-respond',
  'knowledge.propose': 'ar:knowledge-propose',
  'knowledge.read': 'ar:knowledge-read',
  'knowledge.write': 'ar:knowledge-write',
  'llm.gateway.use': 'ar:llm-gateway-use',
  'membership.manage': 'ar:membership-manage',
  'network.egress': 'ar:network-egress',
  'review.apply': 'ar:review-apply',
  'runtime.launch': 'ar:runtime-launch',
  'thread.read': 'ar:thread-read',
  'tool.grant': 'ar:tool-grant',
  'tool.use': 'ar:tool-use',
  'turn.run': 'ar:turn-run',
  'vault.admin': 'ar:vault-admin',
  'vault.delegate-refresh': 'ar:vault-delegate-refresh',
  'vault.use': 'ar:vault-use',
  'workspace.configure': 'ar:workspace-configure',
  'workspace.export': 'ar:workspace-export',
  'workspace.leave': 'ar:workspace-leave',
  'workspace.lifecycle': 'ar:workspace-lifecycle',
  'workspace.read': 'ar:workspace-read',
  'workspace.write': 'ar:workspace-write',
} as const;

const facts = {
  userId: 'current-member',
  activeUser: true,
  administrator: false,
  credential: { kind: 'session' as const, current: true, workspaceBound: true, readOnly: false },
};
const target = {
  kind: 'workspace' as const,
  workspaceId: 'selected-workspace',
  active: true,
  membership: 'member' as const,
};

describe('Workspace current-fact Policy projection', () => {
  it('uses the exact closed product operation to access-right registry', () => {
    expect(PRODUCT_OPERATION_ACCESS_RIGHTS).toEqual(EXPECTED_PRODUCT_OPERATION_ACCESS_RIGHTS);
  });

  it('grants ordinary Workspace operations to the actual active member', () => {
    for (const operation of Object.keys(EXPECTED_PRODUCT_OPERATION_ACCESS_RIGHTS).filter(
      (value) =>
        ![
          'api.call',
          'deployment.recover',
          'invitation.respond',
          'administration.configuration.apply',
          'vault.delegate-refresh',
          'workspace.export',
        ].includes(value)
    )) {
      const decision = evaluatePolicyKernel({ facts, target, operation, mutating: false });
      expect(decision.effect, operation).toBe('allow');
      expect(decision.trace.user).toBe(`user:${facts.userId}`);
      expect(decision.trace.requiredAccessRights).toEqual([
        EXPECTED_PRODUCT_OPERATION_ACCESS_RIGHTS[
          operation as keyof typeof EXPECTED_PRODUCT_OPERATION_ACCESS_RIGHTS
        ],
      ]);
    }
  });

  it.each([
    'api.call',
    'deployment.recover',
    'invitation.respond',
    'administration.configuration.apply',
    'vault.delegate-refresh',
    'workspace.export',
    'repo.push',
    'unknown.operation',
  ])('does not grant nonmember rights or unknown operation %s', (operation) => {
    expect(evaluatePolicyKernel({ facts, target, operation, mutating: false }).effect).toBe('deny');
  });

  // Gateway refresh delegation is default-deny for membership; administrators are the root
  // authority that may extend it only through authored Policy.
  it.each(['owner', 'member'] as const)(
    'keeps vault.delegate-refresh out of the %s baseline while vault.use stays granted',
    (membership) => {
      const currentTarget = { ...target, membership };
      expect(
        evaluatePolicyKernel({
          facts,
          target: currentTarget,
          operation: 'vault.use',
          mutating: true,
        }).effect
      ).toBe('allow');
      const delegated = evaluatePolicyKernel({
        facts,
        target: currentTarget,
        operation: 'vault.delegate-refresh',
        mutating: true,
      });
      expect(delegated.effect).toBe('deny');
      expect(delegated.reasons).toContainEqual(
        expect.objectContaining({ code: 'missing-privilege' })
      );
      expect(
        evaluatePolicyKernel({
          facts: { ...facts, administrator: true },
          target: currentTarget,
          operation: 'vault.delegate-refresh',
          mutating: true,
        }).effect
      ).toBe('allow');
    }
  );

  describe('delivery of vault.delegate-refresh (#604)', () => {
    const named =
      (...userIds: string[]) =>
      (userId: string) =>
        userIds.includes(userId);
    const human = (userId: string, administrator: boolean, allows: (userId: string) => boolean) =>
      evaluatePolicyKernel({
        facts: { ...facts, userId, administrator },
        target,
        operation: 'vault.delegate-refresh',
        mutating: true,
        delegatedRefresh: { allows },
      });

    it('extends a member only through an allowance naming that member', () => {
      expect(human('current-member', false, named('current-member')).effect).toBe('allow');
      expect(human('current-member', false, named('other-member')).effect).toBe('deny');
    });

    it('requires an allowance for administrators too, while their authoring right stays', () => {
      expect(human('administrator', true, named()).effect).toBe('deny');
      expect(human('administrator', true, named('administrator')).effect).toBe('allow');
      const authoring = evaluatePolicyKernel({
        facts: { ...facts, userId: 'administrator', administrator: true },
        target,
        operation: 'vault.delegate-refresh',
        mutating: true,
      });
      expect(authoring.effect).toBe('allow');
    });

    it('refuses an Integration whose terminal issuer is not named, even when its owner is', () => {
      const integration = (allows: (userId: string) => boolean, issuerAdministrator: boolean) =>
        evaluatePolicyKernel({
          binding: {
            principal: { kind: 'integration', id: 'client', responsibleUserId: 'owner' },
            principalOwnerUserId: 'owner',
            token: {
              tokenId: 'token',
              ownerUserId: 'owner',
              scope: 'workspace',
              workspaceIds: [target.workspaceId],
            },
          },
          operation: 'vault.delegate-refresh',
          native: { workspaceScoped: true, mutating: true },
          target,
          userKernel: human('owner', false, allows),
          issuerChain: [
            {
              principal: { kind: 'user', id: 'issuer' },
              active: true,
              kernel: human('issuer', issuerAdministrator, allows),
            },
          ],
        }).effect;
      // The issuer lost administrator eligibility but stays a member: the owner's allowance alone
      // never supplies the issuer's half of the intersection.
      expect(integration(named('owner'), false)).toBe('deny');
      expect(integration(named('owner'), true)).toBe('deny');
      expect(integration(named('owner', 'issuer'), false)).toBe('allow');
    });
  });

  it('treats membership and current administrator as alternatives without an owner privilege tier', () => {
    for (const membership of ['owner', 'member', null] as const) {
      const currentTarget = { ...target, membership };
      const ordinary = evaluatePolicyKernel({
        facts,
        target: currentTarget,
        operation: 'workspace.export',
        mutating: false,
      });
      expect(ordinary.effect).toBe('deny');
      expect(ordinary.reasons).toContainEqual(
        expect.objectContaining({ code: 'missing-privilege' })
      );
      const administrator = evaluatePolicyKernel({
        facts: { ...facts, administrator: true },
        target: currentTarget,
        operation: 'workspace.export',
        mutating: false,
      });
      expect(administrator.effect).toBe('allow');
      expect(administrator.trace.user).toBe(`user:${facts.userId}`);
    }
  });

  it('keeps Action execution outside a read-only credential even for an administrator', () => {
    const current = {
      ...facts,
      administrator: true,
      credential: { ...facts.credential, readOnly: true },
    };
    for (const id of ['action.search', 'action.describe', 'action.read', 'action.call'] as const) {
      const { policyOperation, mutating } = OPERATION_DEFINITIONS[id];
      const decision = evaluatePolicyKernel({
        facts: current,
        target,
        operation: policyOperation,
        mutating,
      });
      expect(decision.effect, id).toBe(id === 'action.call' ? 'deny' : 'allow');
    }
  });

  it('denies absent current facts with a valid Kernel missing-privilege decision', () => {
    const request = { facts, target, operation: 'workspace.read', mutating: false };
    for (const change of [
      { facts: { ...facts, activeUser: false } },
      { facts: { ...facts, userId: '' } },
      { facts: { ...facts, credential: { ...facts.credential, current: false } } },
      { facts: { ...facts, credential: { ...facts.credential, workspaceBound: false } } },
      { target: { ...target, active: false } },
      { target: { ...target, workspaceId: '' } },
      { target: { ...target, membership: null } },
    ]) {
      const decision = evaluatePolicyKernel({ ...request, ...change });
      expect(decision.effect).toBe('deny');
      expect(decision.reasons).toContainEqual(
        expect.objectContaining({ code: 'missing-privilege' })
      );
      expect(decision.reasons).not.toContainEqual(
        expect.objectContaining({ code: 'invalid-policy' })
      );
    }
  });

  it('keeps current credential and readonly mutation limits mandatory for administrators', () => {
    const current = {
      ...facts,
      administrator: true,
      credential: { ...facts.credential, readOnly: true, workspaceBound: false },
    };
    const request = {
      facts: current,
      target: { ...target, membership: null },
      operation: 'workspace.configure',
    };
    expect(evaluatePolicyKernel({ ...request, mutating: false }).effect).toBe('allow');
    const denied = evaluatePolicyKernel({ ...request, mutating: true });
    expect(denied.effect).toBe('deny');
    expect(denied.reasons).toContainEqual(expect.objectContaining({ code: 'missing-privilege' }));
    expect(
      evaluatePolicyKernel({
        ...request,
        mutating: false,
        facts: { ...current, credential: { ...current.credential, current: false } },
      }).effect
    ).toBe('deny');
  });
});

function registerServerAccessTests() {
  const facts = {
    userId: 'current-user',
    activeUser: true,
    administrator: true,
    credential: { kind: 'session' as const, current: true, workspaceBound: false, readOnly: false },
  };

  describe('primary identity-scope Policy admission', () => {
    it('maps the current actor and exact admitted scope to an explainable Kernel decision', () => {
      const requests = [
        { target: { kind: 'server' as const }, operation: 'audit.read', right: 'ar:audit-read' },
        {
          target: { kind: 'user' as const },
          operation: 'invitation.respond',
          right: 'ar:invitation-respond',
        },
        {
          target: {
            kind: 'workspace' as const,
            workspaceId: 'selected-workspace',
            active: true,
            membership: null,
          },
          operation: 'workspace.read',
          right: 'ar:workspace-read',
        },
      ];
      for (const request of requests) {
        const decision = evaluatePolicyKernel({ ...request, facts, mutating: false });
        expect(decision.effect).toBe('allow');
        expect(decision.trace.user).toBe(`user:${facts.userId}`);
        expect(decision.trace.requiredAccessRights).toEqual([request.right]);
      }
    });

    it.each([
      { family: 'administration', operation: 'api.call', right: 'ar:core-api-call' },
      { family: 'mcp', operation: 'api.call', right: 'ar:core-api-call' },
      { family: 'knowledge', operation: 'knowledge.read', right: 'ar:knowledge-read' },
      { family: 'knowledge', operation: 'knowledge.write', right: 'ar:knowledge-write' },
    ] as const)(
      'evaluates current administrator allow and deny for $family/$operation',
      (input) => {
        const request = {
          facts,
          target: { kind: 'server' as const, family: input.family },
          operation: input.operation,
          mutating: false,
        };
        const allowed = evaluatePolicyKernel(request);
        expect(allowed.effect).toBe('allow');
        expect(allowed.trace.user).toBe(`user:${facts.userId}`);
        expect(allowed.trace.requiredAccessRights).toEqual([input.right]);
        const denied = evaluatePolicyKernel({
          ...request,
          facts: { ...facts, administrator: false },
        });
        expect(denied.effect).toBe('deny');
        expect(denied.reasons).toContainEqual(
          expect.objectContaining({ code: 'missing-privilege' })
        );
        const actualEvaluate = policyKernel.evaluateAccess;
        const evaluate = vi
          .spyOn(policyKernel, 'evaluateAccess')
          .mockImplementation((policy, access) =>
            actualEvaluate({ ...policy, associations: [] }, access)
          );
        try {
          const noGrant = evaluatePolicyKernel(request);
          expect(noGrant.effect).toBe('deny');
          expect(noGrant.reasons).toContainEqual(
            expect.objectContaining({ code: 'missing-privilege' })
          );
          // Accepted QP-2 brief13e: alternatives belong inside one evaluated graph.
          expect(evaluate).toHaveBeenCalledTimes(1);
        } finally {
          evaluate.mockRestore();
        }
      }
    );

    it('rejects an unknown family and does not borrow another family association', () => {
      for (const target of [
        { kind: 'server' as const, family: 'unknown' },
        { kind: 'server' as const, family: 'mcp' },
        { kind: 'server' as const, family: 'knowledge' },
      ]) {
        const operation = target.family === 'mcp' ? 'knowledge.write' : 'api.call';
        expect(evaluatePolicyKernel({ facts, target, operation, mutating: false }).effect).toBe(
          'deny'
        );
      }
    });

    it('does not grant unknown operations or the separately assigned maintenance effect', () => {
      for (const operation of ['unregistered.operation', 'administration.configuration.apply']) {
        for (const target of [
          { kind: 'server' as const },
          { kind: 'user' as const },
          {
            kind: 'workspace' as const,
            workspaceId: 'selected-workspace',
            active: true,
            membership: null,
          },
        ]) {
          expect(evaluatePolicyKernel({ facts, target, operation, mutating: false }).effect).toBe(
            'deny'
          );
        }
      }
    });

    it('does not treat a nonadministrator bearer as a User session', () => {
      const request = {
        target: { kind: 'user' as const },
        operation: 'invitation.respond',
        mutating: false,
      };
      const current = { ...facts, administrator: false };
      expect(evaluatePolicyKernel({ ...request, facts: current }).effect).toBe('allow');
      expect(
        evaluatePolicyKernel({
          ...request,
          facts: { ...current, credential: { ...current.credential, kind: 'token' } },
        }).effect
      ).toBe('deny');
    });
    it('classifies every mutating catalog operation into an entry class or the explicit unrestricted list', () => {
      const mutatingIds = (
        Object.entries(OPERATION_DEFINITIONS) as [
          ApiOperationId,
          (typeof OPERATION_DEFINITIONS)[ApiOperationId],
        ][]
      )
        .filter(([, definition]) => definition.mutating)
        .map(([id]) => id);

      const missing = mutatingIds.filter(
        (id) =>
          !ENTRY_CLASS_GOVERNED_OPERATIONS.has(id) &&
          !UNRESTRICTED_MUTATING_OPERATIONS.has(id as never)
      );
      expect(missing, 'mutating operations missing an explicit entry-class decision').toEqual([]);

      const overlapping = [...UNRESTRICTED_MUTATING_OPERATIONS].filter((id) =>
        ENTRY_CLASS_GOVERNED_OPERATIONS.has(id)
      );
      expect(overlapping, 'operations cannot be both entry-limited and unrestricted').toEqual([]);

      const nonMutatingUnrestricted = [...UNRESTRICTED_MUTATING_OPERATIONS].filter(
        (id) => !OPERATION_DEFINITIONS[id].mutating
      );
      expect(
        nonMutatingUnrestricted,
        'reading operations stay out of the unrestricted list'
      ).toEqual([]);

      for (const operationId of UNRESTRICTED_MUTATING_OPERATIONS) {
        const definition = OPERATION_DEFINITIONS[operationId];
        expect(
          entryClasses({
            operationId,
            policyOperation: definition.policyOperation,
            input: {},
            modelRole: null,
            delegated: false,
            actor: { kind: 'session' },
            principal: 'user:test',
          }),
          `${operationId} is marked unrestricted but produced an entry class`
        ).toEqual([]);
      }
    });

    it.each([
      'provider-subscription.account-use-reset',
      'provider-subscription.codex-settings',
    ] as const)('limits %s to human callers like its subscription siblings', (operationId) => {
      const base = {
        operationId,
        policyOperation: OPERATION_DEFINITIONS[operationId].policyOperation,
        input: {},
        modelRole: null,
        delegated: true,
        principal: 'user:admin',
      };
      expect(
        entryClasses({
          ...base,
          actor: { kind: 'token', tokenScope: 'server-admin' },
        })
      ).toEqual([['identity', false]]);
      expect(
        entryClasses({
          ...base,
          actor: { kind: 'session' },
        })
      ).toEqual([['identity', true]]);
    });

    it.each(['memory.forget', 'memory.forget.prepare'] as const)(
      'limits %s to human confirmation callers',
      (operationId) => {
        const base = {
          operationId,
          policyOperation: OPERATION_DEFINITIONS[operationId].policyOperation,
          input: {},
          modelRole: null,
          delegated: true,
          principal: 'user:owner',
        };
        expect(
          entryClasses({
            ...base,
            actor: { kind: 'token', tokenScope: 'server-admin' },
          })
        ).toEqual([['decision', false]]);
        expect(
          entryClasses({
            ...base,
            actor: { kind: 'session' },
          })
        ).toEqual([['decision', true]]);
      }
    );

    it('keeps workspace.backup-remove closed to model callers while allowing non-model administrators', () => {
      const base = {
        operationId: 'workspace.backup-remove' as const,
        policyOperation: OPERATION_DEFINITIONS['workspace.backup-remove'].policyOperation,
        input: {},
        delegated: false,
        principal: 'user:admin',
      };
      for (const modelRole of ['worker', 'coordinator', 'other'] as const) {
        expect(
          entryClasses({
            ...base,
            modelRole,
            actor: { kind: 'session' },
          })
        ).toEqual([['workspace-lifecycle-model', false]]);
      }
      expect(
        entryClasses({
          ...base,
          modelRole: null,
          actor: { kind: 'token', tokenScope: 'server-admin' },
        })
      ).toEqual([['workspace-lifecycle-model', true]]);
      expect(
        entryClasses({
          ...base,
          modelRole: null,
          actor: { kind: 'session' },
        })
      ).toEqual([['workspace-lifecycle-model', true]]);
    });
  });
}
registerServerAccessTests();
