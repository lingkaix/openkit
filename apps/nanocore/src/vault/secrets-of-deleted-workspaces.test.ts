// openkit-test-platform: posix
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { testEntityId } from '../test-support/entity-ids.js';
import { rotateSecret, storeSecret } from '../test-support/vault-files.js';
import type { VaultEntryMetadata } from './vault-backend.js';
import {
  createEncryptedFileVaultBackend,
  removeSecretsOfWorkspaces,
} from './vault-encrypted-file-backend.js';

const DELETED = 'ws_deleted';
const id = (name: string) => testEntityId('vault', name);
const of = (workspaceId: string): VaultEntryMetadata => ({ ownerScope: 'workspace', workspaceId });

let storeDir: string;
let backend: ReturnType<typeof createEncryptedFileVaultBackend>;
const store = (referenceId: string, metadata: VaultEntryMetadata) =>
  storeSecret(backend, { referenceId, material: `secret of ${referenceId}`, metadata });
const inStore = (...path: string[]) => join(storeDir, 'entries', ...path);
const references = () => readdirSync(inStore()).sort();
const KEPT = [id('other'), id('person'), id('server')].sort();

beforeEach(() => {
  storeDir = mkdtempSync(join(tmpdir(), 'openkit-deleted-secrets-'));
  backend = createEncryptedFileVaultBackend({ masterKey: Buffer.alloc(32, 7), storeDir });
  store(id('gone'), of(DELETED));
  store(id('other'), of('ws_other'));
  store(id('person'), { ownerScope: 'user', userId: 'usr_person' });
  store(id('server'), { ownerScope: 'server' });
});
afterEach(() => rmSync(storeDir, { recursive: true, force: true }));

it('removes every version of a secret, also of one that a crash left without its state', () => {
  // A-STO-101; ENG-DELETED-FINAL-1223
  rotateSecret(backend, { referenceId: id('gone'), material: 'later secret' });
  store(id('revoked'), of(DELETED));
  backend.erase({ referenceId: id('revoked') });
  store(id('begun'), of(DELETED));
  rmSync(inStore(id('begun'), 'state.json'));

  removeSecretsOfWorkspaces(storeDir, [DELETED]);
  expect(references()).toEqual(KEPT);
  expect(backend.listReferences().map(({ referenceId }) => referenceId)).toEqual(references());
  expect(backend.resolve({ referenceId: id('other') })).toBeTruthy();
});

it('finishes a removal that a crash ended after it took the secret away', () => {
  // A-STO-101
  const taken = join(storeDir, 'removed', id('taken'));
  mkdirSync(taken, { recursive: true, mode: 0o700 });
  writeFileSync(join(taken, '1.enc'), 'encrypted');
  removeSecretsOfWorkspaces(storeDir, []);
  expect(existsSync(join(storeDir, 'removed'))).toBe(false);
  expect(references()).toHaveLength(4);
});

it('never says that all is removed while a stored secret does not tell whose it is', () => {
  // A-STO-101
  for (const file of ['state.json', '1.enc']) writeFileSync(inStore(id('other'), file), '{');
  expect(() => removeSecretsOfWorkspaces(storeDir, [DELETED])).toThrow(id('other'));
  expect(references()).toEqual(KEPT);
});
