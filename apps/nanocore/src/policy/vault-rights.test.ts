import { expandRestrictedOperations } from '@openkit/config-schema';
import type { ApiOperationId } from '@openkit/protocol/operations';
import { expect, it } from 'vitest';
import { entryClasses } from './default-policy.js';
import { evaluatePolicyKernel } from './workspace-access.js';

const facts = {
  userId: 'person',
  activeUser: true,
  administrator: false,
  credential: { kind: 'session' as const, current: true, workspaceBound: true, readOnly: false },
};

it('keeps item withdrawal specific to the creator and membership', () => {
  for (const membership of ['owner', 'member', null] as const) {
    for (const vaultCreatorId of [null, 'person', 'someone-else']) {
      const target = {
        kind: 'workspace' as const,
        workspaceId: 'selected',
        active: true,
        membership,
        vaultCreatorId,
      };
      const canWithdraw = (administrator: boolean) =>
        evaluatePolicyKernel({
          facts: { ...facts, administrator },
          target,
          operation: 'vault.withdraw',
          mutating: true,
        }).effect;
      expect(canWithdraw(false)).toBe(
        membership === 'owner' || (membership === 'member' && vaultCreatorId === 'person')
          ? 'allow'
          : 'deny'
      );
      expect(canWithdraw(true)).toBe('allow');
    }
  }
  expect(expandRestrictedOperations(['vault.admin'])).toEqual(
    expect.arrayContaining(['vault.read', 'vault.write', 'vault.reveal', 'vault.withdraw'])
  );
});

it('allows an administrator only inspection and withdrawal of another person’s items', () => {
  for (const operation of [
    'vault.write',
    'vault.reveal',
    'vault.admin',
    'vault.read',
    'vault.withdraw',
  ]) {
    const decision = evaluatePolicyKernel({
      facts: { ...facts, administrator: true },
      target: { kind: 'user', userId: 'other' },
      operation,
      mutating: true,
    });
    expect(decision.effect, operation).toBe(
      ['vault.read', 'vault.withdraw'].includes(operation) ? 'allow' : 'deny'
    );
  }
});

it.each(['vault.secret-reveal', 'vault.user-secret-reveal', 'vault.user-secret-emergency-revoke'])(
  'admits only a person in an own session for %s',
  (id) => {
    for (const modelRole of ['worker', 'coordinator', 'other', null] as const) {
      for (const actor of [
        { kind: 'session' },
        { kind: 'local' },
        ...(['server-admin', 'user', 'workspace', 'workspace-readonly'] as const).map(
          (tokenScope) => ({ kind: 'token' as const, tokenScope })
        ),
      ] as const) {
        for (const delegated of [false, true]) {
          const classes = entryClasses({
            operationId: id as ApiOperationId,
            modelRole,
            administrator: true,
            actor,
            delegated,
            input: {},
            principal: 'person',
            policyOperation: id.endsWith('reveal') ? 'vault.reveal' : 'vault.withdraw',
          });
          expect(classes.length > 0 && classes.every(([, allowed]) => allowed)).toBe(
            !modelRole && actor.kind !== 'token'
          );
        }
      }
    }
  }
);
