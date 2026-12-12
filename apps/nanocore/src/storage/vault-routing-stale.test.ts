import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  createVaultGrant,
  getVaultGrant,
  listVaultGrants,
  revokeVaultGrant,
} from '../vault/vault-grants.js';
import {
  createVaultReference,
  getVaultReference,
  listVaultReferences,
} from '../vault/vault-references.js';
import { ControlProductPreconditionError } from './control-store-product-records.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { type CoreDb, openCoreDb } from './db.js';
import { applyMigrations } from './migrate.js';
import { moveVaultFixtureRow, vaultFixtureFile } from './test-support/vault-owner-files.js';
import { provisionVaultWorkspace } from './test-support/vault-retained-fixtures.js';

const oldWorkspaceId = 'ws_00000000-0000-7000-8000-00000000a501';
const newWorkspaceId = 'ws_00000000-0000-7000-8000-00000000a502';
const otherUserId = 'usr_00000000-0000-7000-8000-00000000a502';
const serverReferenceId = 'vault_00000000-0000-7000-8000-00000000a501';
const userReferenceId = 'vault_00000000-0000-7000-8000-00000000a502';
const grantId = 'grant_00000000-0000-7000-8000-00000000a501';
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Owner-produced Server reference, Workspace grant in the old Workspace, and User reference. */
async function fixture() {
  const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-vault-routing-')));
  cleanups.push(async () => {
    await shutdownControlStoreWorkerClient();
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    rmSync(coreDb.dataRoot, { recursive: true, force: true });
  });
  applyMigrations(coreDb);
  provisionVaultWorkspace(coreDb, oldWorkspaceId);
  provisionVaultWorkspace(coreDb, newWorkspaceId);
  const userId = ensureLocalUser(coreDb);
  const serverReference = await createVaultReference(coreDb, {
    backendKind: 'encrypted-file',
    displayName: 'Routing canary',
    ownerScope: 'server',
    referenceId: serverReferenceId,
    secretKind: 'repository-token',
  });
  const grantInput = {
    allowedInjectionPaths: ['gateway-only'],
    grantId,
    lifetime: 'workspace',
    ownerScope: 'workspace',
    vaultReferenceId: serverReferenceId,
    workspaceId: oldWorkspaceId,
  } as const;
  const grant = await createVaultGrant(coreDb, grantInput);
  // An idempotent replay reads the grant in the Worker as well, so both readers hold a route.
  expect(await createVaultGrant(coreDb, grantInput)).toEqual(grant);
  const reference = await createVaultReference(coreDb, {
    backendKind: 'encrypted-file',
    displayName: 'User routing canary',
    ownerScope: 'user',
    userId,
    referenceId: userReferenceId,
    secretKind: 'opaque',
  });
  // Warm the Main route for both ids before the owner changes.
  expect(getVaultGrant(coreDb, grantId)).toEqual(grant);
  expect(getVaultReference(coreDb, userReferenceId)).toEqual(reference);
  return { coreDb, grant, grantInput, reference, serverReference, userId };
}

function readOrRefuse<T>(read: () => T): T | 'refused' {
  try {
    return read();
  } catch (error) {
    if (error instanceof ControlProductPreconditionError) return 'refused';
    throw error;
  }
}

/** Simulate interruption after the destination insert but before the source delete. */
function leaveMoveIncomplete(
  coreDb: CoreDb,
  source: string,
  destination: string,
  id: typeof grantId | typeof userReferenceId
) {
  const [table, key] =
    id === grantId ? ['vault_grants', 'grant_id'] : ['vault_references', 'reference_id'];
  const row = vaultFixtureFile(coreDb, source)
    .prepare(`SELECT * FROM ${table} WHERE ${key} = ?`)
    .raw()
    .get(id) as unknown[];
  vaultFixtureFile(coreDb, destination)
    .prepare(`INSERT INTO ${table} VALUES (${row.map(() => '?').join(',')})`)
    .run(...row);
}

function grantRows(coreDb: CoreDb, workspaceId: string) {
  return vaultFixtureFile(coreDb, workspaceId)
    .prepare('SELECT * FROM vault_grants WHERE grant_id = ?')
    .all(grantId);
}

/**
 * ENG-E3-E4-1212 and D-P15: the Main routing index is a location hint only. Authority comes from
 * the live row in the owner store. A warm call must refuse or use only the current owner.
 */
describe('stale Vault routing index', () => {
  it('follows a grant moved to another Workspace and writes only the current owner', async () => {
    const { coreDb, grant } = await fixture();
    moveVaultFixtureRow(coreDb, oldWorkspaceId, newWorkspaceId, grantId);
    const moved = grantRows(coreDb, newWorkspaceId);

    const warm = readOrRefuse(() => getVaultGrant(coreDb, grantId));
    if (warm !== 'refused') expect(warm).toEqual({ ...grant, workspaceId: newWorkspaceId });

    const write = await revokeVaultGrant(coreDb, { grantId }).catch((error: unknown) => {
      expect(error).toMatchObject({ code: 'precondition' });
      return 'refused' as const;
    });
    expect(grantRows(coreDb, oldWorkspaceId), 'The old home is never written').toEqual([]);
    if (write === 'refused') expect(grantRows(coreDb, newWorkspaceId)).toEqual(moved);
    else {
      expect(write).toEqual({ ...grant, workspaceId: newWorkspaceId, status: 'revoked' });
      expect(grantRows(coreDb, newWorkspaceId)).toEqual([
        expect.objectContaining({ grant_id: grantId, status: 'revoked' }),
      ]);
    }
  });

  it('follows a User reference moved to another User', async () => {
    const { coreDb, reference, userId } = await fixture();
    moveVaultFixtureRow(coreDb, userId, otherUserId, userReferenceId);

    const warm = readOrRefuse(() => getVaultReference(coreDb, userReferenceId));
    if (warm !== 'refused') expect(warm).toEqual({ ...reference, userId: otherUserId });
  });

  it('refuses when the old home still holds a copy after the move', async () => {
    const { coreDb } = await fixture();
    leaveMoveIncomplete(coreDb, oldWorkspaceId, newWorkspaceId, grantId);
    const before = {
      old: grantRows(coreDb, oldWorkspaceId),
      new: grantRows(coreDb, newWorkspaceId),
    };

    const cold = openCoreDb(coreDb.dataRoot);
    try {
      expect(() => getVaultGrant(cold, grantId)).toThrow(ControlProductPreconditionError);
    } finally {
      cold.sqlite.close();
    }
    expect
      .soft(
        readOrRefuse(() => getVaultGrant(coreDb, grantId)),
        'Warm Main read follows the stale route'
      )
      .toBe('refused');
    await expect
      .soft(revokeVaultGrant(coreDb, { grantId }), 'Worker write follows the stale route')
      .rejects.toMatchObject({ code: 'precondition' });
    expect({
      old: grantRows(coreDb, oldWorkspaceId),
      new: grantRows(coreDb, newWorkspaceId),
    }).toEqual(before);
  });

  // ENG-E3-E4-1212, SUP-VAULT-TA-LAND-1212 item 3: no unique owner means no selection.
  it('refuses duplicate references without blocking the Server list', async () => {
    const { coreDb, reference, serverReference, userId } = await fixture();
    expect(listVaultReferences(coreDb)).toContainEqual(reference);
    leaveMoveIncomplete(coreDb, userId, otherUserId, userReferenceId);

    expect(listVaultReferences(coreDb, { ownerScope: 'server' })).toEqual([serverReference]);
    expect(() => listVaultReferences(coreDb)).toThrow(ControlProductPreconditionError);
  });

  it('refuses duplicate grants without blocking an unrelated Workspace list', async () => {
    const { coreDb, grant, grantInput } = await fixture();
    const workspaceId = 'ws_00000000-0000-7000-8000-00000000a503';
    provisionVaultWorkspace(coreDb, workspaceId);
    const unrelated = await createVaultGrant(coreDb, {
      ...grantInput,
      grantId: 'grant_00000000-0000-7000-8000-00000000a503',
      workspaceId,
    });
    expect(listVaultGrants(coreDb)).toContainEqual(grant);
    leaveMoveIncomplete(coreDb, oldWorkspaceId, newWorkspaceId, grantId);

    expect(listVaultGrants(coreDb, { ownerScope: 'workspace', workspaceId })).toEqual([unrelated]);
    expect(() => listVaultGrants(coreDb)).toThrow(ControlProductPreconditionError);
  });

  it('never serves a User reference from its old home after it reappears in Core', async () => {
    const { coreDb, reference, userId } = await fixture();
    const user = vaultFixtureFile(coreDb, userId);
    const row = user
      .prepare('SELECT * FROM vault_references WHERE reference_id = ?')
      .get(userReferenceId) as Record<string, unknown>;
    const columns = (
      coreDb.sqlite.prepare('PRAGMA table_info(vault_references)').all() as { name: string }[]
    )
      .map((column) => column.name)
      .filter((name) => name in row);
    coreDb.sqlite
      .prepare(
        `INSERT INTO vault_references (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
      )
      .run(...columns.map((name) => row[name]));
    user.prepare('DELETE FROM vault_references WHERE reference_id = ?').run(userReferenceId);

    const warm = readOrRefuse(() => getVaultReference(coreDb, userReferenceId));
    if (warm !== 'refused') {
      expect(warm).toEqual({ ...reference, ownerScope: 'server', userId: null });
    }
  });
});
