// openkit-test-platform: posix
import type * as NodeFs from 'node:fs';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { testEntityId } from '../test-support/entity-ids.js';
import { rotateSecret, storeSecret } from '../test-support/vault-files.js';
import { vaultSecretMaterialToString } from './vault-backend.js';
import { createEncryptedFileVaultBackend } from './vault-encrypted-file-backend.js';

/** Core dies in front of this step. A step puts a written file in place or removes one. */
const death = vi.hoisted(() => ({ step: Number.POSITIVE_INFINITY }));

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof NodeFs>();
  const step =
    <Args extends unknown[]>(act: (...args: Args) => void) =>
    (...args: Args) => {
      death.step -= 1;
      if (death.step <= 0) throw new Error('Core died.');
      act(...args);
    };
  return { ...actual, renameSync: step(actual.renameSync), rmSync: step(actual.rmSync) };
});

const SECRET = testEntityId('vault', 'interrupted');
const OTHER = testEntityId('vault', 'other');
const metadata = { ownerScope: 'server' } as const;

let storeDir: string;
const start = () => createEncryptedFileVaultBackend({ masterKey: Buffer.alloc(32, 5), storeDir });
let backend: ReturnType<typeof start>;
const read = (referenceId: string) => vaultSecretMaterialToString(backend.resolve({ referenceId }));
const files = () => {
  const place = join(storeDir, 'entries', SECRET);
  return existsSync(place) ? readdirSync(place).sort() : [];
};
const operations = {
  store: () => storeSecret(backend, { referenceId: SECRET, material: 'first', metadata }),
  rotate: () => rotateSecret(backend, { referenceId: SECRET, material: 'second' }),
  revoke: () => backend.erase({ referenceId: SECRET }),
};

beforeEach(() => {
  storeDir = mkdtempSync(join(tmpdir(), 'openkit-interrupted-secret-'));
  backend = start();
  storeSecret(backend, { referenceId: OTHER, material: 'other', metadata });
});
afterEach(() => rm(storeDir, { recursive: true, force: true }));

/** What a caller sees of the secret: its text, that it was revoked, or that there is none. */
function seen(): string {
  expect(read(OTHER)).toBe('other');
  expect(backend.listReferences({ referenceId: OTHER })).toHaveLength(1);
  const [row] = backend.listReferences({ referenceId: SECRET });
  if (row && !row.revoked) return read(SECRET);
  expect(() => read(SECRET)).toThrow();
  return row ? 'revoked' : 'none';
}

it.each<[keyof typeof operations, number, string, string[]]>([
  ['store', 1, 'none', []],
  // Core did not store these versions, so nobody uses them. The unlock discards them.
  ['store', 2, 'none', ['1.enc']],
  ['rotate', 1, 'first', ['1.enc', 'state.json']],
  ['rotate', 2, 'first', ['1.enc', '2.enc', 'state.json']],
  ['revoke', 1, 'first', ['1.enc', 'state.json']],
  ['revoke', 2, 'revoked', ['state.json']],
])(
  'a %s that ends at step %i changes nothing or everything, and closes no other secret',
  (operation, step, outcome, left) => {
    // A-VLT-13, A-FLT-57
    if (operation !== 'store') operations.store();
    death.step = step;
    expect(operations[operation]).toThrow();
    death.step = Number.POSITIVE_INFINITY;
    expect(seen()).toBe(outcome);

    backend = start();
    expect(files()).toEqual(left);
    expect(seen()).toBe(outcome);
    if (operation === 'store') return;
    operations[operation]();
    expect(seen()).toBe(operation === 'rotate' ? 'second' : 'revoked');
    operations.revoke();
    expect(seen()).toBe('revoked');
    expect(files()).toEqual(['state.json']);
  }
);
