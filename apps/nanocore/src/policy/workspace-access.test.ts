import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import {
  PRODUCT_OPERATION_ACCESS_RIGHTS,
  ProductOperationSchema,
  parseWorkspacePolicyDocument,
} from '@openkit/config-schema';
import * as policyKernel from '@openkit/policy-kernel';
import { allocateEntityId } from '@openkit/protocol';
import type { ApiOperationId } from '@openkit/protocol/operations';
import { describe, expect, it, vi } from 'vitest';
import {
  ENTRY_CLASS_GOVERNED_OPERATIONS,
  entryClasses,
  UNRESTRICTED_MUTATING_OPERATIONS,
} from './default-policy.js';
import { validatePolicyDocument } from './statements.js';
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
  'knowledge.mask': 'ar:knowledge-mask',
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
  'vault.read': 'ar:vault-read',
  'vault.reveal': 'ar:vault-reveal',
  'vault.use': 'ar:vault-use',
  'vault.withdraw': 'ar:vault-withdraw',
  'vault.write': 'ar:vault-write',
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
          'knowledge.mask',
          'vault.admin',
          'vault.delegate-refresh',
          'vault.withdraw',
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
    'knowledge.mask',
    'vault.admin',
    'vault.delegate-refresh',
    'vault.withdraw',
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

  it('grants vault.withdraw to the Workspace owner and an administrator, keeps vault.admin administrator-only, and propagates vault.admin prohibitions one-way to vault.withdraw', () => {
    const ownerTarget = { ...target, membership: 'owner' as const };
    const adminFacts = { ...facts, userId: 'admin-user', administrator: true };
    const nonMemberTarget = { ...target, membership: null };

    // Plain member has neither vault.admin nor vault.withdraw, and does have vault.write and vault.reveal.
    expect(
      evaluatePolicyKernel({ facts, target, operation: 'vault.admin', mutating: true }).effect
    ).toBe('deny');
    expect(
      evaluatePolicyKernel({ facts, target, operation: 'vault.withdraw', mutating: true }).effect
    ).toBe('deny');
    expect(
      evaluatePolicyKernel({ facts, target, operation: 'vault.write', mutating: true }).effect
    ).toBe('allow');
    expect(
      evaluatePolicyKernel({ facts, target, operation: 'vault.reveal', mutating: true }).effect
    ).toBe('allow');

    // Workspace owner has vault.withdraw, vault.write and vault.reveal, not vault.admin.
    expect(
      evaluatePolicyKernel({
        facts,
        target: ownerTarget,
        operation: 'vault.withdraw',
        mutating: true,
      }).effect
    ).toBe('allow');
    expect(
      evaluatePolicyKernel({
        facts,
        target: ownerTarget,
        operation: 'vault.write',
        mutating: true,
      }).effect
    ).toBe('allow');
    expect(
      evaluatePolicyKernel({
        facts,
        target: ownerTarget,
        operation: 'vault.reveal',
        mutating: true,
      }).effect
    ).toBe('allow');
    expect(
      evaluatePolicyKernel({ facts, target: ownerTarget, operation: 'vault.admin', mutating: true })
        .effect
    ).toBe('deny');

    // Deployment administrator has both, even without Workspace membership.
    expect(
      evaluatePolicyKernel({
        facts: adminFacts,
        target: nonMemberTarget,
        operation: 'vault.admin',
        mutating: true,
      }).effect
    ).toBe('allow');
    expect(
      evaluatePolicyKernel({
        facts: adminFacts,
        target: nonMemberTarget,
        operation: 'vault.withdraw',
        mutating: true,
      }).effect
    ).toBe('allow');

    // A Server Policy prohibiting only vault.admin also prohibits vault.withdraw.
    const server = { owner: { kind: 'server' as const }, kind: 'server' as const, id: 'server' };
    const prohibit = (
      id: string,
      userId: string,
      actions: ('vault.admin' | 'vault.withdraw' | 'vault.read' | 'vault.write' | 'vault.reveal')[]
    ) => ({
      document: {
        schemaVersion: 1 as const,
        statements: [
          {
            id,
            kind: 'permission' as const,
            state: 'active' as const,
            effect: 'prohibit' as const,
            grant: { kind: 'ordinary' as const },
            author: { kind: 'human' as const, id: 'admin-author' },
            authority: { kind: 'human' as const, userId: 'admin-author' },
            authoredAt: '2026-12-25T00:00:00.000Z',
            scope: {
              subjects: [{ kind: 'human' as const, id: userId }],
              actions,
              resources: [{ kind: 'container' as const, container: server }],
            },
            lifetime: { anchor: server },
          },
        ],
      },
      now: Date.parse('2026-12-25T12:00:00.000Z'),
    });

    const ownerProhibited = evaluatePolicyKernel({
      facts,
      target: ownerTarget,
      operation: 'vault.withdraw',
      mutating: true,
      serverPolicy: prohibit('deny-owner-vault-admin', facts.userId, ['vault.admin']),
    });
    expect(ownerProhibited.effect).toBe('deny');
    expect(ownerProhibited.reasons).toEqual([
      { code: 'restriction', prohibitionId: 'server-prohibit:deny-owner-vault-admin' },
    ]);
    expect(ownerProhibited.trace.matchedProhibitions).toEqual([
      'server-prohibit:deny-owner-vault-admin',
    ]);

    const adminProhibited = evaluatePolicyKernel({
      facts: adminFacts,
      target: nonMemberTarget,
      operation: 'vault.withdraw',
      mutating: true,
      serverPolicy: prohibit('deny-admin-vault-admin', adminFacts.userId, ['vault.admin']),
    });
    expect(adminProhibited.effect).toBe('deny');
    expect(adminProhibited.reasons).toEqual([
      { code: 'restriction', prohibitionId: 'server-prohibit:deny-admin-vault-admin' },
    ]);
    expect(adminProhibited.trace.matchedProhibitions).toEqual([
      'server-prohibit:deny-admin-vault-admin',
    ]);

    // An unknown right in a stored Policy rule still fails closed, while vault.withdraw, vault.read, vault.write and vault.reveal are accepted.
    expect(ProductOperationSchema.safeParse('vault.unknown').success).toBe(false);
    expect(ProductOperationSchema.safeParse('vault.withdraw').success).toBe(true);
    expect(ProductOperationSchema.safeParse('vault.read').success).toBe(true);
    expect(ProductOperationSchema.safeParse('vault.write').success).toBe(true);
    expect(ProductOperationSchema.safeParse('vault.reveal').success).toBe(true);
    const validAuthorId = allocateEntityId('usr');
    const validSubjectId = allocateEntityId('usr');
    const validWorkspaceId = allocateEntityId('ws');
    const workspaceContainer = {
      owner: { kind: 'workspace' as const, workspaceId: validWorkspaceId },
      kind: 'workspace' as const,
      id: validWorkspaceId,
    };
    const makeServerStatement = (actions: string[]) => ({
      id: 'stored-right-check',
      kind: 'permission' as const,
      state: 'active' as const,
      effect: 'prohibit' as const,
      grant: { kind: 'ordinary' as const },
      author: { kind: 'human' as const, id: validAuthorId },
      authority: { kind: 'human' as const, userId: validAuthorId },
      authoredAt: '2026-12-25T00:00:00.000Z',
      scope: {
        subjects: [{ kind: 'human' as const, id: validSubjectId }],
        actions,
        resources: [{ kind: 'container' as const, container: server }],
      },
      lifetime: { anchor: server },
    });
    const makeWorkspaceStatement = (actions: string[]) => ({
      ...makeServerStatement(actions),
      scope: {
        subjects: [{ kind: 'human' as const, id: validSubjectId }],
        actions,
        resources: [{ kind: 'container' as const, container: workspaceContainer }],
      },
      lifetime: { anchor: workspaceContainer },
    });
    // Positive controls: valid vault.withdraw, vault.read, vault.write and vault.reveal statements are accepted by validatePolicyDocument.
    for (const right of ['vault.withdraw', 'vault.read', 'vault.write', 'vault.reveal'] as const) {
      expect(() =>
        validatePolicyDocument({
          schemaVersion: 1,
          statements: [makeServerStatement([right])],
        })
      ).not.toThrow();
    }
    // Negative control: unknown right in a stored Policy statement fails closed on both Server and Workspace validators.
    expect(() =>
      validatePolicyDocument({
        schemaVersion: 1,
        statements: [makeServerStatement(['vault.unknown'])],
      })
    ).toThrow(/unknown|operation|action|valid/i);
    expect(() =>
      parseWorkspacePolicyDocument(validWorkspaceId, {
        schemaVersion: 1,
        statements: [makeWorkspaceStatement(['vault.unknown'])],
      })
    ).toThrow(/Unsupported Workspace Policy scope/i);

    // A stored prohibition naming only vault.admin also refuses vault.read, vault.write and vault.reveal and cites that rule, while the reverse does not hold.
    const memberReadProhibited = evaluatePolicyKernel({
      facts,
      target,
      operation: 'vault.read',
      mutating: false,
      serverPolicy: prohibit('deny-member-vault-admin', facts.userId, ['vault.admin']),
    });
    expect(memberReadProhibited.effect).toBe('deny');
    expect(memberReadProhibited.reasons).toEqual([
      { code: 'restriction', prohibitionId: 'server-prohibit:deny-member-vault-admin' },
    ]);
    expect(memberReadProhibited.trace.matchedProhibitions).toEqual([
      'server-prohibit:deny-member-vault-admin',
    ]);
    for (const deniedRight of ['vault.write', 'vault.reveal'] as const) {
      const memberWriteOrRevealProhibited = evaluatePolicyKernel({
        facts,
        target,
        operation: deniedRight,
        mutating: true,
        serverPolicy: prohibit('deny-member-vault-admin', facts.userId, ['vault.admin']),
      });
      expect(memberWriteOrRevealProhibited.effect, deniedRight).toBe('deny');
      expect(memberWriteOrRevealProhibited.reasons).toEqual([
        { code: 'restriction', prohibitionId: 'server-prohibit:deny-member-vault-admin' },
      ]);
    }
    // A-POL-128: a read restriction also blocks reveal, but a reveal restriction leaves read open.
    for (const [restricted, readEffect] of [
      ['read', 'deny'],
      ['reveal', 'allow'],
    ] as const) {
      const serverPolicy = prohibit(`deny-admin-vault-${restricted}`, adminFacts.userId, [
        `vault.${restricted}`,
      ]);
      const scope = { facts: adminFacts, target: nonMemberTarget, serverPolicy };
      expect(
        evaluatePolicyKernel({ ...scope, operation: 'vault.read', mutating: false }).effect,
        restricted
      ).toBe(readEffect);
      expect(
        evaluatePolicyKernel({ ...scope, operation: 'vault.reveal', mutating: true }).effect,
        restricted
      ).toBe('deny');
      for (const operation of ['vault.admin', 'vault.withdraw', 'vault.write'] as const) {
        expect(
          evaluatePolicyKernel({ ...scope, operation, mutating: true }).effect,
          `${restricted} leaves ${operation} open`
        ).toBe('allow');
      }
    }

    // Pending deletion keeps workspace.read open for eligible owners/admins while denying vault.read and vault.admin.
    // The administrator is not the owner, so each of the two reads through its own association.
    for (const [callerFacts, owner] of [
      [facts, true],
      [adminFacts, false],
    ] as const) {
      const pendingDeletionTarget = {
        ...(owner ? ownerTarget : nonMemberTarget),
        deletionAccess: { eligible: true, owner, pending: true },
      };
      expect(
        evaluatePolicyKernel({
          facts: callerFacts,
          target: pendingDeletionTarget,
          operation: 'workspace.read',
          mutating: false,
        }).effect
      ).toBe('allow');
      for (const deniedRight of [
        'vault.read',
        'vault.admin',
        'vault.withdraw',
        'vault.write',
        'vault.reveal',
      ] as const) {
        expect(
          evaluatePolicyKernel({
            facts: callerFacts,
            target: pendingDeletionTarget,
            operation: deniedRight,
            mutating: false,
          }).effect
        ).toBe('deny');
      }
    }

    // The reverse does not hold: prohibiting only vault.withdraw leaves vault.admin allowed.
    const denyAdminWithdraw = prohibit('deny-admin-vault-withdraw', adminFacts.userId, [
      'vault.withdraw',
    ]);
    expect(
      evaluatePolicyKernel({
        facts: adminFacts,
        target: nonMemberTarget,
        operation: 'vault.withdraw',
        mutating: true,
        serverPolicy: denyAdminWithdraw,
      }).effect
    ).toBe('deny');
    expect(
      evaluatePolicyKernel({
        facts: adminFacts,
        target: nonMemberTarget,
        operation: 'vault.admin',
        mutating: true,
        serverPolicy: denyAdminWithdraw,
      }).effect
    ).toBe('allow');
  });

  it('propagates knowledge.write prohibitions one-way to knowledge.mask for mask and unmask while leaving knowledge.write allowed when only knowledge.mask is prohibited', () => {
    const adminFacts = { ...facts, userId: 'admin-user', administrator: true };
    const nonMemberTarget = { ...target, membership: null };
    const serverAnchor = {
      owner: { kind: 'server' as const },
      kind: 'server' as const,
      id: 'server',
    };
    const prohibit = (id: string, actions: ('knowledge.write' | 'knowledge.mask')[]) => ({
      document: {
        schemaVersion: 1 as const,
        statements: [
          {
            id,
            kind: 'permission' as const,
            state: 'active' as const,
            effect: 'prohibit' as const,
            grant: { kind: 'ordinary' as const },
            author: { kind: 'human' as const, id: 'other-admin' },
            authority: { kind: 'human' as const, userId: 'other-admin' },
            authoredAt: '2026-12-25T00:00:00.000Z',
            scope: {
              subjects: [{ kind: 'human' as const, id: adminFacts.userId }],
              actions,
              resources: [{ kind: 'container' as const, container: serverAnchor }],
            },
            lifetime: { anchor: serverAnchor },
          },
        ],
      },
      now: Date.parse('2026-12-25T12:00:00.000Z'),
    });

    const denyKnowledgeWrite = prohibit('deny-admin-knowledge-write', ['knowledge.write']);
    const maskBlocked = evaluatePolicyKernel({
      facts: adminFacts,
      target: nonMemberTarget,
      operation: 'knowledge.mask',
      mutating: true,
      serverPolicy: denyKnowledgeWrite,
    });
    expect(maskBlocked.effect).toBe('deny');
    expect(maskBlocked.reasons).toEqual([
      { code: 'restriction', prohibitionId: 'server-prohibit:deny-admin-knowledge-write' },
    ]);

    const denyKnowledgeMaskOnly = prohibit('deny-admin-knowledge-mask', ['knowledge.mask']);
    expect(
      evaluatePolicyKernel({
        facts: adminFacts,
        target: nonMemberTarget,
        operation: 'knowledge.mask',
        mutating: true,
        serverPolicy: denyKnowledgeMaskOnly,
      }).effect
    ).toBe('deny');
    expect(
      evaluatePolicyKernel({
        facts: adminFacts,
        target: nonMemberTarget,
        operation: 'knowledge.write',
        mutating: true,
        serverPolicy: denyKnowledgeMaskOnly,
      }).effect
    ).toBe('allow');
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
      // A member needs no administrator, and a person who is neither has nothing.
      const write = { target: currentTarget, operation: 'workspace.write', mutating: true };
      expect(evaluatePolicyKernel({ ...write, facts }).effect).toBe(membership ? 'allow' : 'deny');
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
      { family: 'knowledge', operation: 'knowledge.mask', right: 'ar:knowledge-mask' },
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
            administrator: false,
            delegated: false,
            actor: { kind: 'session' },
            principal: 'user:test',
          }),
          `${operationId} is marked unrestricted but produced an entry class`
        ).toEqual([]);
      }
    });

    it.each([
      'channel.open',
      'channel.confirm',
      'channel.update',
      'channel.connection-add',
      'channel.connection-update',
    ] as const)('only a signed-in person can select readers with %s', (operationId) => {
      const base = {
        operationId,
        policyOperation: OPERATION_DEFINITIONS[operationId].policyOperation,
        input: {},
        modelRole: null,
        administrator: true,
        delegated: true,
        principal: 'user:owner',
      };
      for (const tokenScope of ['user', 'workspace', 'server-admin'] as const) {
        expect(entryClasses({ ...base, actor: { kind: 'token', tokenScope } })).toEqual([
          ['identity', false],
        ]);
      }
      for (const kind of ['local', 'session'] as const) {
        expect(entryClasses({ ...base, actor: { kind } })).toEqual([['identity', true]]);
      }
    });

    it.each([
      'provider-subscription.account-use-reset',
      'provider-subscription.codex-settings',
      'provider-subscription.login-import',
    ] as const)('limits %s to a signed-in person', (operationId) => {
      const base = {
        operationId,
        policyOperation: OPERATION_DEFINITIONS[operationId].policyOperation,
        input: {},
        modelRole: null,
        administrator: true,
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

    it.each([
      'provider-subscription.account-create',
      'provider-subscription.account-update',
      'provider-subscription.account-delete',
      'provider-subscription.login-start',
      'provider-subscription.login-cancel',
      'provider-subscription.account-logout',
    ] as const)('admits %s like other supply', (operationId) => {
      const base = {
        operationId,
        policyOperation: OPERATION_DEFINITIONS[operationId].policyOperation,
        input: {},
        administrator: true,
        principal: 'user:admin',
      };
      expect(
        entryClasses({
          ...base,
          modelRole: null,
          delegated: true,
          actor: { kind: 'token', tokenScope: 'server-admin' },
        })
      ).toEqual([
        ['administrator', true],
        ['supply', true],
      ]);
      expect(
        entryClasses({
          ...base,
          modelRole: null,
          delegated: false,
          actor: { kind: 'token', tokenScope: 'server-admin' },
        })
      ).toEqual([
        ['administrator', true],
        ['supply', false],
      ]);
      expect(
        entryClasses({
          ...base,
          modelRole: null,
          delegated: false,
          actor: { kind: 'session' },
        })
      ).toEqual([
        ['administrator', true],
        ['supply', true],
      ]);
      for (const modelRole of ['worker', 'coordinator'] as const) {
        expect(
          entryClasses({
            ...base,
            modelRole,
            delegated: true,
            actor: { kind: 'token', tokenScope: 'server-admin' },
          })
        ).toEqual([
          ['administrator', true],
          ['supply', false],
        ]);
      }
    });

    it('follows supply for a subscription configuration document', () => {
      const input = {
        key: { scopeKind: 'server', ownerId: 'server', kind: 'subscription', instanceId: 'slot' },
      };
      const base = {
        operationId: 'config.apply' as const,
        policyOperation: OPERATION_DEFINITIONS['config.apply'].policyOperation,
        input,
        modelRole: null,
        administrator: true,
        principal: 'user:admin',
      };
      expect(
        entryClasses({
          ...base,
          delegated: true,
          actor: { kind: 'token', tokenScope: 'server-admin' },
        })
      ).toEqual([
        ['administrator', true],
        ['supply', true],
      ]);
      expect(
        entryClasses({
          ...base,
          delegated: false,
          actor: { kind: 'session' },
        })
      ).toEqual([
        ['administrator', true],
        ['supply', true],
      ]);
    });

    it.each([
      'memory.forget',
      'memory.notebook.restore',
      'knowledge.notebook.restore',
      'knowledge.notebook.mask',
      'knowledge.notebook.unmask',
      'knowledge.server.mask',
      'knowledge.server.unmask',
      'knowledge.server.restore',
    ] as const)('limits %s to human confirmation callers', (operationId) => {
      const base = {
        operationId,
        policyOperation: OPERATION_DEFINITIONS[operationId].policyOperation,
        input: {},
        modelRole: null,
        administrator: true,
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
    });

    it('refuses model-driven connection removal even for an administrator Token', () => {
      const base = {
        operationId: 'channel.connection-remove' as const,
        policyOperation: OPERATION_DEFINITIONS['channel.connection-remove'].policyOperation,
        input: {},
        administrator: true,
        delegated: true,
        principal: 'user:admin',
        actor: { kind: 'token' as const, tokenScope: 'server-admin' as const },
      };
      for (const modelRole of ['worker', 'coordinator', 'other'] as const) {
        expect(entryClasses({ ...base, modelRole })).toEqual([['connection-removal', false]]);
      }
      expect(entryClasses({ ...base, modelRole: null })).toEqual([['connection-removal', true]]);
    });

    it('keeps workspace.backup-remove closed to model callers while allowing non-model administrators', () => {
      const base = {
        operationId: 'workspace.backup-remove' as const,
        policyOperation: OPERATION_DEFINITIONS['workspace.backup-remove'].policyOperation,
        input: {},
        administrator: true,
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
