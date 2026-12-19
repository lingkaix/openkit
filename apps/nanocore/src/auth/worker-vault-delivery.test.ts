import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { expect, it } from 'vitest';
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
  const definition = OPERATION_DEFINITIONS['vault.binding-deliver'];
  expect(permitsEntry({ ...worker, definition })).toBe(true);
  for (const operation of [
    'vault.binding-replace',
    'vault.binding-revoke',
    'vault.grant-create',
    'vault.grant-revoke',
  ] as const)
    expect(permitsEntry({ ...worker, definition: OPERATION_DEFINITIONS[operation] })).toBe(false);
  for (const modelRole of ['coordinator', 'other'] as const)
    expect(permitsEntry({ ...worker, definition, modelRole })).toBe(false);
  for (const tokenScope of ['user', 'server-admin'] as const)
    expect(
      permitsEntry({
        ...worker,
        definition,
        actor: { kind: 'token', tokenScope },
        modelRole: null,
        delegated: true,
      })
    ).toBe(false);
  expect(permitsEntry({ ...worker, definition, actor: { kind: 'session' }, modelRole: null })).toBe(
    true
  );
});
