import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { vaultFixtureFile } from '../storage/test-support/vault-owner-files.js';
import { importWorkspaceVaultGrants } from '../storage/test-support/vault-retained-fixtures.js';
import { createVaultInjectionPlan, listVaultInjectionPlans } from '../vault-injection-plans.js';
import {
  createVaultGrant,
  getVaultGrant,
  listExportableWorkspaceVaultGrants,
} from './vault-grants.js';
import { createVaultReference, rebindWorkspaceVaultReference } from './vault-references.js';

const grantId = 'grant_01890f3e-0000-7000-8000-000000000001';
const referenceId = 'vault_01890f3e-0000-7000-8000-000000000001';
const workspaceId = 'ws_01890f3e-0000-7000-8000-000000000001';
const roots: string[] = [];
const databases: ReturnType<typeof openCoreDb>[] = [];
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  for (const db of databases.splice(0)) if (db.sqlite.open) db.sqlite.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
/** Creates a canonical metadata-only fixture; no secret backend or host is involved. */
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'openkit-grant-issuance-'));
  roots.push(root);
  const db = openCoreDb(root);
  databases.push(db);
  applyMigrations(db);
  vaultFixtureFile(db, workspaceId);
  await createVaultReference(db, {
    backendKind: 'encrypted-file',
    displayName: 'Synthetic reference',
    ownerScope: 'workspace',
    workspaceId,
    referenceId,
    secretKind: 'provider-key',
  });
  const grant = await createVaultGrant(db, {
    allowedInjectionPaths: ['gateway-only'],
    grantId,
    lifetime: 'workspace',
    ownerScope: 'workspace',
    workspaceId,
    vaultReferenceId: referenceId,
  });
  return { root, db, grant };
}
/** Exercises the actual effect-owner admission without resolving secret material. */
async function plan(db: ReturnType<typeof openCoreDb>) {
  return await createVaultInjectionPlan(db, {
    planId: 'synthetic-plan',
    grantId,
    injectionVisibility: 'gateway-only',
    expirationBehavior: 'grant-lifetime',
    revocationBehavior: 'close-gateway-session',
    redactionRule: 'exact-resolved-material',
    backendCapabilityRequirement: 'synthetic',
  });
}

describe('immutable VaultGrant issuance', () => {
  it('admits a normally issued target grant without inventing Approval lineage', async () => {
    const { db, grant } = await fixture();
    expect(grant).toMatchObject({ issuance: 'target', approvalId: null, policyDecisionId: null });
    expect((await plan(db)).grantId).toBe(grantId);
  });
  it('forces imported history even when the source claims target and refuses effects after reopen and re-export', async () => {
    const { root, db, grant } = await fixture();
    const owner = vaultFixtureFile(db, workspaceId);
    owner.prepare('DELETE FROM vault_grants WHERE grant_id = ?').run(grantId);
    importWorkspaceVaultGrants(db, [grant]);
    expect(getVaultGrant(db, grantId)).toMatchObject({
      issuance: 'imported-history',
      status: 'active',
      approvalId: null,
    });
    await expect(plan(db)).rejects.toThrow();
    expect(listVaultInjectionPlans(db)).toEqual([]);
    owner
      .prepare(
        "UPDATE vault_references SET status = 'unbound', backend_locator = NULL WHERE reference_id = ?"
      )
      .run(referenceId);
    await rebindWorkspaceVaultReference(db, {
      workspaceId,
      referenceId,
      backendKind: 'encrypted-file',
      backendLocator: 'synthetic-rebound-locator',
      currentVersion: 1,
    });
    expect(getVaultGrant(db, grantId)).toMatchObject({ issuance: 'imported-history' });
    await expect(plan(db)).rejects.toThrow();
    expect(listVaultInjectionPlans(db)).toEqual([]);
    await shutdownControlStoreWorkerClient();
    db.sqlite.close();
    const reopened = openCoreDb(root);
    databases.push(reopened);
    applyMigrations(reopened);
    await expect(plan(reopened)).rejects.toThrow();
    const portable = listExportableWorkspaceVaultGrants(reopened, workspaceId);
    expect(portable).toHaveLength(1);
    expect(portable[0]).toMatchObject({ issuance: 'imported-history' });
    importWorkspaceVaultGrants(reopened, portable);
    expect(getVaultGrant(reopened, grantId)).toMatchObject({ issuance: 'imported-history' });
    await expect(plan(reopened)).rejects.toThrow();
    expect(listVaultInjectionPlans(reopened)).toEqual([]);
  });
  it('does not promote an imported row through duplicate live issuance', async () => {
    const { db, grant } = await fixture();
    const owner = vaultFixtureFile(db, workspaceId);
    owner.prepare('DELETE FROM vault_grants WHERE grant_id = ?').run(grantId);
    importWorkspaceVaultGrants(db, [grant]);
    const before = owner.serialize();
    await expect(
      createVaultGrant(db, {
        allowedInjectionPaths: ['gateway-only'],
        grantId,
        lifetime: 'workspace',
        ownerScope: 'workspace',
        workspaceId,
        vaultReferenceId: referenceId,
      })
    ).rejects.toThrow();
    expect(owner.serialize().equals(before)).toBe(true);
    expect(getVaultGrant(db, grantId)).toMatchObject({ issuance: 'imported-history' });
  });
  it('fails closed on unknown canonical provenance before plan creation', async () => {
    const { db } = await fixture();
    // Fault injection after valid issuance, in the owner store that holds the live grant. Only this
    // test connection ignores the CHECK; the product writer and readers keep it.
    const owner = vaultFixtureFile(db, workspaceId);
    owner.pragma('ignore_check_constraints = ON');
    owner.prepare("UPDATE vault_grants SET issuance = 'unknown' WHERE grant_id = ?").run(grantId);
    owner.pragma('ignore_check_constraints = OFF');
    const retained = owner.prepare('SELECT * FROM vault_grants WHERE grant_id = ?').all(grantId);
    expect(retained).toEqual([expect.objectContaining({ issuance: 'unknown' })]);
    // The canonical reader reports invalid issuance by message, not a typed error code.
    expect(() => getVaultGrant(db, grantId)).toThrow(/issuance/i);
    await expect(plan(db)).rejects.toThrow();
    expect(listVaultInjectionPlans(db)).toEqual([]);
    expect(owner.prepare('SELECT * FROM vault_grants WHERE grant_id = ?').all(grantId)).toEqual(
      retained
    );
  });
});
