import { OPERATION_METADATA } from '@openkit/protocol/operations';
import { expect, it } from 'vitest';
import { permitsEntry } from '../policy/operation-authorizer.js';

// Vault credential delivery uses a Worker package. A model response carries no such authority.
it('allows a Worker to deliver a binding without taking control of the binding or its grant', () => {
  const worker = {
    modelRole: 'worker',
    actor: null,
    principal: 'worker',
    administrator: false,
    delegated: false,
    input: {},
  } as const;
  const operationId = 'vault.binding-deliver' as const;
  const policyOperation = OPERATION_METADATA[operationId].policyOperation;
  expect(permitsEntry({ ...worker, operationId, policyOperation })).toBe(true);
  for (const operation of [
    'vault.binding-replace',
    'vault.binding-revoke',
    'vault.grant-create',
    'vault.grant-revoke',
    'vault.secret-edit',
    'vault.secret-revoke',
    'vault.secret-emergency-revoke',
    'vault.withdrawal-preview',
  ] as const)
    expect(
      permitsEntry({
        ...worker,
        operationId: operation,
        policyOperation: OPERATION_METADATA[operation].policyOperation,
      })
    ).toBe(false);
  for (const modelRole of ['coordinator', 'other'] as const) {
    expect(permitsEntry({ ...worker, operationId, policyOperation, modelRole })).toBe(false);
    expect(
      permitsEntry({
        ...worker,
        operationId: 'vault.secret-edit',
        policyOperation: OPERATION_METADATA['vault.secret-edit'].policyOperation,
        modelRole,
      })
    ).toBe(false);
  }
  for (const tokenScope of ['user', 'server-admin'] as const)
    expect(
      permitsEntry({
        ...worker,
        operationId,
        policyOperation,
        actor: { kind: 'token', tokenScope },
        modelRole: null,
        administrator: tokenScope === 'server-admin',
        delegated: true,
      })
    ).toBe(false);
  expect(
    permitsEntry({
      ...worker,
      operationId,
      policyOperation,
      actor: { kind: 'session' },
      modelRole: null,
    })
  ).toBe(true);
});
