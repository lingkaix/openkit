// openkit-test-platform: posix
import type * as NodeFs from 'node:fs';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  type VaultBackend,
  type VaultReferenceInventoryEntry,
  vaultSecretMaterialToString,
} from './vault-backend.js';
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
let backend: VaultBackend;
const start = () => createEncryptedFileVaultBackend({ masterKey: Buffer.alloc(32, 5), storeDir });
const read = (referenceId: string) => vaultSecretMaterialToString(backend.resolve({ referenceId }));
const files = () => {
  const place = join(storeDir, 'entries', SECRET);
  return existsSync(place) ? readdirSync(place).sort() : [];
};
const operations = {
  store: () => backend.store({ referenceId: SECRET, material: 'first', metadata }),
  rotate: () => backend.rotate({ referenceId: SECRET, material: 'second' }),
  revoke: () => backend.revoke({ referenceId: SECRET }),
};

beforeEach(() => {
  storeDir = mkdtempSync(join(tmpdir(), 'openkit-interrupted-secret-'));
  backend = start();
  backend.store({ referenceId: OTHER, material: 'other', metadata });
});
afterEach(() => rm(storeDir, { recursive: true, force: true }));

/** What a caller sees of the secret: its text, that it was revoked, that there is none, or a refusal. */
function seen(): string {
  expect(read(OTHER)).toBe('other');
  expect(backend.listReferences({ referenceId: OTHER })).toHaveLength(1);
  let row: VaultReferenceInventoryEntry | undefined;
  try {
    [row] = backend.listReferences({ referenceId: SECRET });
  } catch {
    expect(() => read(SECRET)).toThrow('backend-unavailable');
    return 'closed';
  }
  if (row && !row.revoked) return read(SECRET);
  expect(() => read(SECRET)).toThrow();
  return row ? 'revoked' : 'none';
}

it.each<[keyof typeof operations, number, string, string[]]>([
  ['store', 1, 'none', []],
  // Nothing tells that this secret was never in use, so Core keeps it for a person to look at.
  ['store', 2, 'none', ['1.enc']],
  ['rotate', 1, 'first', ['1.enc', 'state.json']],
  // Nothing tells which of the two versions is right, so Core uses neither and keeps both.
  ['rotate', 2, 'closed', ['1.enc', '2.enc', 'state.json']],
  ['revoke', 1, 'first', ['1.enc', 'state.json']],
  ['revoke', 2, 'revoked', ['state.json']],
])(
  'a %s that ends at step %i changes nothing, everything or closes its secret, and closes no other',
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
    if (outcome === 'closed') expect(operations.rotate).toThrow('backend-unavailable');
    else {
      operations[operation]();
      expect(seen()).toBe(operation === 'rotate' ? 'second' : 'revoked');
    }
    operations.revoke();
    expect(seen()).toBe('revoked');
    expect(files()).toEqual(['state.json']);
  }
);
