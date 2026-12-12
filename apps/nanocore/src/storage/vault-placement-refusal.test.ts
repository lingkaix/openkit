import { mkdtempSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  createVaultReference,
  getVaultReference,
  listVaultReferences,
} from '../vault/vault-references.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { type CoreDb, openCoreDb } from './db.js';
import { userDbPath } from './fs-layout.js';
import { applyMigrations } from './migrate.js';
import { vaultFixtureFile } from './test-support/vault-owner-files.js';

/** Opens a migrated Core database on a fresh data root. */
function createCoreDb(): CoreDb {
  const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-vault-placement-')));
  applyMigrations(coreDb);
  return coreDb;
}

/**
 * ENG-E3-E4-1212: a User Login reference lives in the User store of its owner, so the physical store
 * replaced the retained owner columns. Each case moves or copies an owner-produced Login row into a
 * place that contradicts that owner; the reader must refuse it or leave it unserved, without repair.
 */
describe('retained Login placement refusal', () => {
  const placementWorkspaceId = 'ws_00000000-0000-7000-8000-000000000901';

  async function publishLogin(coreDb: CoreDb) {
    const reference = await createVaultReference(coreDb, {
      referenceId: 'vault_00000000-0000-7000-8000-000000000902',
      ownerScope: 'user',
      userId: ensureLocalUser(coreDb),
      displayName: 'Retained placement fault canary',
      secretKind: 'opaque',
      backendKind: 'encrypted-file',
      login: { provider: 'codex', accountId: 'synthetic-placement', quarantined: false },
    });
    expect(
      reference,
      'Valid owner-produced Login is required before placement fault injection'
    ).toMatchObject({ ownerScope: 'user', login: { accountId: 'synthetic-placement' } });
    await shutdownControlStoreWorkerClient();
    return reference;
  }

  function retainedRows(coreDb: CoreDb, userId: string, referenceId: string) {
    const select = 'SELECT * FROM vault_references WHERE reference_id = ?';
    return {
      core: coreDb.sqlite.prepare(select).all(referenceId),
      user: vaultFixtureFile(coreDb, userId).prepare(select).all(referenceId),
      workspace: vaultFixtureFile(coreDb, placementWorkspaceId).prepare(select).all(referenceId),
    };
  }

  it.each([
    // The only retained copy sits in Core, a store that has no User identity.
    ['missing User identity', 'core', false],
    // The User store and a Workspace store both claim the same Login.
    ['contradictory Workspace identity', 'workspace', true],
    // The User store and the Server store (Core) both claim the same Login.
    ['contradictory Server owner', 'core', true],
    // The only retained copy sits in a Workspace store.
    ['contradictory Workspace owner', 'workspace', false],
  ] as const)('refuses a retained Login with %s', async (_name, place, keepSource) => {
    const coreDb = createCoreDb();
    try {
      const reference = await publishLogin(coreDb);
      const userId = reference.userId!;
      // Fault injection after valid native publication, never a valid-state builder.
      const source = vaultFixtureFile(coreDb, userId);
      const target =
        place === 'core' ? coreDb.sqlite : vaultFixtureFile(coreDb, placementWorkspaceId);
      const row = source
        .prepare('SELECT * FROM vault_references WHERE reference_id = ?')
        .get(reference.referenceId) as Record<string, unknown>;
      const columns = (
        target.prepare('PRAGMA table_info(vault_references)').all() as { name: string }[]
      )
        .map((column) => column.name)
        .filter((name) => name in row);
      target
        .prepare(
          `INSERT INTO vault_references (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
        )
        .run(...columns.map((name) => row[name]));
      if (!keepSource)
        source
          .prepare('DELETE FROM vault_references WHERE reference_id = ?')
          .run(reference.referenceId);
      const retained = retainedRows(coreDb, userId, reference.referenceId);

      expect(() => getVaultReference(coreDb, reference.referenceId)).toThrow();
      expect(() => listVaultReferences(coreDb)).toThrow();
      expect(retainedRows(coreDb, userId, reference.referenceId)).toEqual(retained);
      const cold = openCoreDb(coreDb.dataRoot);
      try {
        expect(() => getVaultReference(cold, reference.referenceId)).toThrow();
        expect(() => listVaultReferences(cold)).toThrow();
        expect(retainedRows(cold, userId, reference.referenceId)).toEqual(retained);
      } finally {
        cold.sqlite.close();
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('serves no retained Login from a noncanonical User store', async () => {
    const coreDb = createCoreDb();
    try {
      const reference = await publishLogin(coreDb);
      const canonical = join(coreDb.dataRoot, 'users', reference.userId!);
      const noncanonical = join(coreDb.dataRoot, 'users', 'not-a-canonical-user');
      expect(userDbPath(coreDb.dataRoot, reference.userId!).startsWith(canonical)).toBe(true);
      // Fault injection after valid native publication: the User store keeps its bytes under a
      // directory name that is not a canonical User identity.
      renameSync(canonical, noncanonical);
      const unserved = (db: CoreDb) => {
        let read: unknown;
        try {
          read = getVaultReference(db, reference.referenceId);
        } catch {
          read = 'refused';
        }
        expect([null, 'refused']).toContain(read);
        let listed: string[] = [];
        try {
          listed = listVaultReferences(db).map((record) => record.referenceId);
        } catch {
          // A refusing list serves nothing.
        }
        expect(listed).not.toContain(reference.referenceId);
      };
      unserved(coreDb);
      const cold = openCoreDb(coreDb.dataRoot);
      try {
        unserved(cold);
      } finally {
        cold.sqlite.close();
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });
});
