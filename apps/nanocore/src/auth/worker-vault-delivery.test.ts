import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { OPERATION_METADATA } from '@openkit/protocol/operations';
import { expect, it } from 'vitest';
import { canonicalOperationIdForDefinition } from '../operation-resolvers.js';
import { entryClasses } from './operation-access.js';
import { permitsEntry } from './operation-authorizer.js';

// Vault credential delivery uses a Worker package. A model response carries no such authority.
it('allows a Worker to deliver a binding without taking control of the binding or its grant', () => {
  const worker = {
    modelRole: 'worker',
    actor: null,
    principal: 'worker',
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
  ] as const)
    expect(
      permitsEntry({
        ...worker,
        operationId: operation,
        policyOperation: OPERATION_METADATA[operation].policyOperation,
      })
    ).toBe(false);
  for (const modelRole of ['coordinator', 'other'] as const)
    expect(permitsEntry({ ...worker, operationId, policyOperation, modelRole })).toBe(false);
  for (const tokenScope of ['user', 'server-admin'] as const)
    expect(
      permitsEntry({
        ...worker,
        operationId,
        policyOperation,
        actor: { kind: 'token', tokenScope },
        modelRole: null,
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

it('derives canonical operation IDs by reference so copied lookalikes never gain membership', () => {
  const canonical = OPERATION_DEFINITIONS['vault.binding-deliver'];
  expect(canonicalOperationIdForDefinition(canonical)).toBe('vault.binding-deliver');
  const lookalike = { ...canonical };
  expect(canonicalOperationIdForDefinition(lookalike)).toBeNull();
  expect(
    entryClasses({
      operationId: canonicalOperationIdForDefinition(lookalike),
      policyOperation: lookalike.policyOperation,
      input: {},
      modelRole: 'worker',
      delegated: false,
      actor: null,
      principal: 'worker',
    })
  ).toEqual([]);
  // Special runtime files, goal decisions, invitation acceptance, delegation, and token creation keep exact classes.
  expect(
    entryClasses({
      operationId: canonicalOperationIdForDefinition(OPERATION_DEFINITIONS['runtime.file-create']),
      policyOperation: OPERATION_METADATA['runtime.file-create'].policyOperation,
      input: { kind: 'provider' },
      modelRole: null,
      delegated: false,
      actor: { kind: 'token', tokenScope: 'server-admin' },
      principal: 'tok_1',
    })
  ).toEqual([
    ['administrator', true],
    ['supply', false],
  ]);
  expect(
    entryClasses({
      operationId: canonicalOperationIdForDefinition(OPERATION_DEFINITIONS['goal.plan.approve']),
      policyOperation: OPERATION_METADATA['goal.plan.approve'].policyOperation,
      input: {},
      modelRole: 'coordinator',
      delegated: false,
      actor: null,
      principal: 'coordinator',
    })
  ).toEqual([['decision', true]]);
  expect(
    entryClasses({
      operationId: canonicalOperationIdForDefinition(
        OPERATION_DEFINITIONS['workspace.my-invitation-accept']
      ),
      policyOperation: OPERATION_METADATA['workspace.my-invitation-accept'].policyOperation,
      input: {},
      modelRole: null,
      delegated: false,
      actor: { kind: 'token', tokenScope: 'user' },
      principal: 'tok_user',
    })
  ).toEqual([['invitation', true]]);
  expect(
    entryClasses({
      operationId: canonicalOperationIdForDefinition(OPERATION_DEFINITIONS['token.create']),
      policyOperation: OPERATION_METADATA['token.create'].policyOperation,
      input: { scope: 'server-admin', forMcpClient: true },
      modelRole: null,
      delegated: true,
      actor: { kind: 'token', tokenScope: 'server-admin' },
      principal: 'tok_admin',
    })
  ).toEqual([
    ['issuance', false],
    ['client-scope', false],
  ]);
});
