import { expect, it } from 'vitest';
import { defineOwnerStorageOperations } from './core-write-operation-table.js';

const subject = {
  families: ['user'] as const,
  validateInput: (input: unknown) => String(input),
  bindSubject: (id: string) => `user:${id}`,
  authorize: () => ({ allowed: true as const, grant: null }),
  validateOutput: (value: unknown) => String(value),
  handler: () => 'result',
};
const receipt = {
  mode: 'required' as const,
  commandName: 'test',
  keyFromInput: (id: string) => ({
    requestId: id,
    scope: { id },
    semanticInput: {},
    responseKind: 'probe',
    responseId: id,
  }),
  authorizeReplay: subject.authorize,
  checkPriorEffectOnMiss: () => 'never-happened' as const,
};

it.each(['readsCore', 'readsOwnerOf'] as const)(
  'restricts %s to the receipt-backed Vault grant command',
  (view) => {
    const op = 'vault.grant.create-command';
    const requested =
      view === 'readsCore'
        ? { families: ['core', 'workspace', 'user'] as const, readsCore: true as const }
        : { readsOwnerOf: () => null };
    const write = {
      ...subject,
      op,
      kind: 'write' as const,
      ...requested,
      receipt,
      answer: { requested: () => 'result', key: (value: string) => value, project: () => 'result' },
    };
    expect(() => defineOwnerStorageOperations('Vault', { write })).not.toThrow();
    expect(() => defineOwnerStorageOperations('Execution', { write })).toThrow();
    expect(() =>
      defineOwnerStorageOperations('Vault', {
        read: { ...subject, op, kind: 'read', ...requested },
      })
    ).toThrow();
    expect(() =>
      defineOwnerStorageOperations('Vault', {
        write: {
          ...write,
          receipt: { mode: 'none' },
          answer: { requested: () => 'result', key: (value: string) => value },
        },
      })
    ).toThrow();
    for (const other of ['vault.reference.create-command', 'vault.other.create-command']) {
      expect(() =>
        defineOwnerStorageOperations('Vault', { write: { ...write, op: other } })
      ).toThrow();
    }
  }
);

it('allows an ordinary User operation to read Core for its receipt check', () => {
  expect(() =>
    defineOwnerStorageOperations('History', {
      read: { ...subject, op: 'probe.user', kind: 'read', readsCore: true },
    })
  ).not.toThrow();
});
