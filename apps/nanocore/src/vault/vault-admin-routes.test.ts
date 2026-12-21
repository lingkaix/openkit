import { randomUUID } from 'node:crypto';
import {
  existsSync,
  globSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OperationId } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createDefaultVaultUnlockState } from '../app.js';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import type { BetterAuthServer } from '../auth/middleware.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
} from '../config/runtime-config.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { type CoreDb, openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { vaultFixtureFile } from '../storage/test-support/vault-owner-files.js';
import { importUnboundWorkspaceVaultReference } from '../storage/test-support/vault-retained-fixtures.js';
import { createApp } from '../test-support/app.js';
import { seedDemoWorkspace } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { operationRequest } from '../test-support/operation-request.js';
import { createTestOperationsAdministrator } from '../test-support/operations-delegation.js';
import { closeTestCoreDb, createTestStore, initializeTestCore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { vaultSecretMaterialToString } from './vault-backend.js';
import { getVaultGrant } from './vault-grants.js';
import { getVaultReference } from './vault-references.js';
import { createVaultUnlockState } from './vault-unlock-state.js';

/**
 * Creates an app wired to a process-local encrypted-file vault state.
 *
 * @returns Hono app, migrated Core DB, and deterministic unlock key material.
 */
async function createVaultAdminApp(delegated = false) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-vault-admin-routes-'));
  const coreDb = openCoreDb(dataRoot);
  const masterKey = Buffer.alloc(32, 9);
  const keyDirectory = mkdtempSync(join(tmpdir(), 'openkit-vault-admin-key-'));
  const keyFilePath = join(keyDirectory, 'key.bin');
  writeFileSync(keyFilePath, masterKey, { mode: 0o600 });
  onTestFinished(() => rmSync(keyDirectory, { recursive: true, force: true }));
  const runtimeConfigManager = createRuntimeConfigManager({
    dataRoot,
    initialSnapshot: createInMemoryRuntimeConfigSnapshot({
      dataRoot,
      openKitConfig: { vault: { encryptedFile: { keyFilePath } } },
    }),
  });
  const vaultUnlockState = createVaultUnlockState({
    backendKind: 'encrypted-file',
    storeDir: join(dataRoot, 'server', 'vault'),
  });

  applyMigrations(coreDb);
  const operator = delegated ? (await createTestOperationsAdministrator(coreDb)).token : undefined;
  ensureLocalUser(coreDb);
  const store = createTestStore({ dataRoot });
  await seedDemoWorkspace(store);
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  });

  return {
    operator,
    app: createApp({ coreDb, dataRoot, runtimeConfigManager, store, vaultUnlockState }),
    coreDb,
    dataRoot,
    keyFilePath,
    masterKey,
    vaultUnlockState,
  };
}

/**
 * Creates a Better Auth stub with no active session.
 *
 * @returns Better Auth server stub that rejects authenticated requests.
 */
function createSignedOutAuthStub(): BetterAuthServer {
  return {
    api: {
      getSession: async () => null,
    },
    handler: async () => Response.json({ status: 'auth-ok' }),
  };
}

/**
 * Creates a Better Auth stub with an active session.
 *
 * @returns Better Auth server stub that accepts authenticated requests.
 */
function createSignedInAuthStub(): BetterAuthServer {
  return {
    api: {
      getSession: async () => ({
        session: { id: 'session_vault_admin_default' },
        user: { id: 'usr_00000000-0000-75d9-8d08-835583035748' },
      }),
    },
    handler: async () => Response.json({ status: 'auth-ok' }),
  };
}

describe('vault admin app API', () => {
  it('narrows a reviewed grant through replacement without expanding authority or reusing the old grant', async () => {
    const { app, coreDb, dataRoot, masterKey, vaultUnlockState } = await createVaultAdminApp();
    vaultUnlockState.unlock({ masterKey });
    const send = (id: OperationId, input: Record<string, unknown>) => {
      const options = {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      };
      return app.request(...operationRequest(id, {}, options));
    };
    try {
      const workspaceResponse = await send('workspace.create', {
        name: 'Grant review',
        requestId: randomUUID(),
      });
      expect(workspaceResponse.status).toBe(201);
      const workspaceId = (await workspaceResponse.json()).id;
      const referenceResponse = await send('vault.secret-create', {
        workspaceId,
        secretKind: 'github-token',
        material: 'synthetic-test-material',
      });
      expect(referenceResponse.status).toBe(200);
      const referenceId = (await referenceResponse.json()).referenceId;
      const originalExpiry = new Date(Date.now() + 86_400_000).toISOString();
      const grantResponse = await send('vault.grant-create', {
        workspaceId,
        referenceId,
        expiresAt: originalExpiry,
      });
      expect(grantResponse.status).toBe(200);
      const original = await grantResponse.json();
      const exactTargets = {
        targetAgentId: randomUUID(),
        targetLaunchId: allocateEntityId('launch'),
        targetCapabilityId: 'mcp.list-tools',
      };
      const constrained = await send('vault.grant-create', {
        workspaceId,
        referenceId,
        ...exactTargets,
        expiresAt: '2099-01-01T00:00:00Z',
      });
      expect(constrained.status).toBe(200);
      const constrainedGrant = await constrained.json();
      expect(constrainedGrant).toMatchObject({
        ...exactTargets,
        expiresAt: '2099-01-01T00:00:00.000Z',
      });
      expect((await (await send('vault.grant-list', { workspaceId })).json()).items).toEqual([
        original,
        constrainedGrant,
      ]);
      for (const invalid of [
        { injectionPath: 'runtime-env', targetCapabilityId: 'mcp.call-tool' },
        { targetCapabilityId: 'mcp' },
        { injectionPath: 'runtime-file', targetCapabilityId: 'mcp.call-tool' },
      ])
        expect(
          (await send('vault.grant-create', { workspaceId, referenceId, ...invalid })).status
        ).toBe(400);
      const otherWorkspaceResponse = await send('workspace.create', {
        name: 'Other review scope',
        requestId: randomUUID(),
      });
      expect(otherWorkspaceResponse.status).toBe(201);
      expect(
        (
          await send('vault.grant-narrow', {
            workspaceId: (await otherWorkspaceResponse.json()).id,
            grantId: original.grantId,
            constraints: { targetAgentId: randomUUID() },
          })
        ).status
      ).toBe(404);
      expect(getVaultGrant(coreDb, original.grantId)).toEqual(original);
      const expiry = new Date(Date.now() + 3_600_000).toISOString();
      const targetAgentId = randomUUID();
      vaultUnlockState.lock();
      const response = await send('vault.grant-narrow', {
        workspaceId,
        grantId: original.grantId,
        constraints: { expiresAt: expiry, targetAgentId },
      });
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.revokedGrant).toEqual({ ...original, status: 'revoked' });
      expect(result.grant.grantId).toMatch(
        /^grant_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
      expect(result.grant).toMatchObject({
        vaultReferenceId: referenceId,
        targetAgentId,
        expiresAt: expiry,
        status: 'active',
        allowedInjectionPaths: ['gateway-only'],
        lifetime: 'workspace',
      });
      expect(result.grant.grantId).not.toBe(original.grantId);
      expect(getVaultGrant(coreDb, original.grantId)?.status).toBe('revoked');
      const widening = await send('vault.grant-narrow', {
        workspaceId,
        grantId: result.grant.grantId,
        constraints: { expiresAt: originalExpiry },
      });
      expect(widening.status).toBe(400);
      expect(getVaultGrant(coreDb, result.grant.grantId)).toEqual(result.grant);
      const replay = await send('vault.grant-narrow', {
        workspaceId,
        grantId: original.grantId,
        constraints: { expiresAt: expiry },
      });
      expect(replay.status).toBe(409);
      expect(
        coreDb.sqlite
          .prepare(
            "SELECT actor_json, resource, vault_grant_id, workspace_id FROM audit_events WHERE action = 'vault.workspace_narrow-grant'"
          )
          .all()
      ).toEqual([
        {
          actor_json: JSON.stringify({
            kind: 'user',
            id: 'usr_00000000-0000-7000-8000-000000000001',
          }),
          resource: `vault-grant:${original.grantId}`,
          vault_grant_id: result.grant.grantId,
          workspace_id: workspaceId,
        },
      ]);
      coreDb.sqlite.exec(
        "CREATE TRIGGER reject_narrow_audit BEFORE INSERT ON audit_events WHEN NEW.action = 'vault.workspace_narrow-grant' BEGIN SELECT RAISE(ABORT, 'Synthetic Audit failure'); END"
      );
      const rollback = await send('vault.grant-narrow', {
        workspaceId,
        grantId: result.grant.grantId,
        constraints: { targetLaunchId: allocateEntityId('launch') },
      });
      expect(rollback.status).toBe(409);
      expect(getVaultGrant(coreDb, result.grant.grantId)).toEqual(result.grant);
      expect(
        vaultFixtureFile(coreDb, workspaceId)
          .prepare('SELECT COUNT(*) AS count FROM vault_grants')
          .get()
      ).toEqual({
        count: 3,
      });
      expect(
        coreDb.sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM audit_events WHERE action = 'vault.workspace_narrow-grant'"
          )
          .get()
      ).toEqual({ count: 1 });
    } finally {
      vaultUnlockState.lock();
      masterKey.fill(0);
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      await shutdownControlStoreWorkerClient();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('creates, rotates and revokes workspace secrets and gateway-only grants without exposing material', async () => {
    const { app, coreDb, masterKey, vaultUnlockState } = await createVaultAdminApp();
    vaultUnlockState.unlock({ masterKey });
    const workspaceResponse = await app.request(
      ...operationRequest(
        'workspace.create',
        {},
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: 'Vault CRUD test',
            requestId: '00000000-0000-4000-8000-000000000066',
          }),
        }
      )
    );
    expect(workspaceResponse.status).toBe(201);
    const workspace = await workspaceResponse.json();
    const workspaceId = workspace.id;
    const secret = 'ghp_FAKE_24c0';
    const request = (id: OperationId, input: Record<string, unknown>) =>
      app.request(
        ...operationRequest(
          id,
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(input),
          }
        )
      );
    try {
      const created = await request('vault.secret-create', {
        workspaceId: workspaceId,
        ...{ secretKind: 'github-token', material: secret },
      });
      expect(created.status).toBe(200);
      expect(created.headers.get('cache-control')).toBe('no-store');
      const reference = await created.json();
      expect(reference).toMatchObject({
        workspaceId,
        currentVersion: 1,
        status: 'active',
      });
      expect(JSON.stringify(reference)).not.toContain(secret);
      expect(
        vaultUnlockState.backend().resolve({ referenceId: reference.referenceId }).toString()
      ).toBe(secret);
      const grantResponse = await request('vault.grant-create', {
        workspaceId: workspaceId,
        ...{ referenceId: reference.referenceId },
      });
      expect(grantResponse.status).toBe(200);
      const grant = await grantResponse.json();
      expect(grant).toMatchObject({
        allowedInjectionPaths: ['gateway-only'],
        targetCapabilityId: null,
        lifetime: 'workspace',
      });
      const workerGrantResponse = await request('vault.grant-create', {
        workspaceId: workspaceId,
        ...{
          referenceId: reference.referenceId,
          injectionPath: 'runtime-env',
        },
      });
      expect(workerGrantResponse.status).toBe(200);
      const workerGrant = await workerGrantResponse.json();
      expect(workerGrant).toMatchObject({
        allowedInjectionPaths: ['runtime-env'],
        targetCapabilityId: null,
        lifetime: 'workspace',
      });
      expect(workerGrant.grantId).not.toBe(grant.grantId);
      expect(JSON.stringify(workerGrant)).not.toContain(secret);
      expect(getVaultGrant(coreDb, workerGrant.grantId)?.allowedInjectionPaths).not.toContain(
        'gateway-only'
      );
      const fileGrantResponse = await request('vault.grant-create', {
        workspaceId,
        referenceId: reference.referenceId,
        injectionPath: 'runtime-file',
      });
      expect(fileGrantResponse.status).toBe(200);
      const fileGrant = await fileGrantResponse.json();
      expect(fileGrant).toMatchObject({
        vaultReferenceId: reference.referenceId,
        allowedInjectionPaths: ['runtime-file'],
        targetCapabilityId: null,
        lifetime: 'workspace',
        status: 'active',
      });
      expect(fileGrant.subjectSummary).toMatch(/high[ -]risk/i);
      expect(fileGrant.subjectSummary).toMatch(/file/i);
      expect(fileGrant.grantId).not.toBe(grant.grantId);
      expect(fileGrant.grantId).not.toBe(workerGrant.grantId);
      expect(JSON.stringify(fileGrant).includes(secret)).toBe(false);
      expect(getVaultGrant(coreDb, fileGrant.grantId)?.allowedInjectionPaths).toEqual([
        'runtime-file',
      ]);
      const rotated = await request('vault.secret-rotate', {
        workspaceId: workspaceId,
        referenceId: reference.referenceId,
        ...{
          material: 'replacement-canary',
        },
      });
      expect(rotated.status).toBe(200);
      expect(await rotated.json()).toMatchObject({ currentVersion: 2 });
      for (const id of ['vault.reference-list', 'vault.grant-list'] as const) {
        const listed = await app.request(...operationRequest(id, { workspaceId }));
        expect(listed.status).toBe(200);
        const bytes = await listed.text();
        expect(bytes).not.toContain(secret);
        expect(bytes).not.toContain('replacement-canary');
      }
      const revokedGrant = await request('vault.grant-revoke', {
        workspaceId: workspaceId,
        grantId: grant.grantId,
      });
      expect(revokedGrant.status).toBe(200);
      expect(getVaultGrant(coreDb, grant.grantId)?.status).toBe('revoked');
      const secondGrant = await (
        await request('vault.grant-create', {
          workspaceId: workspaceId,
          ...{ referenceId: reference.referenceId },
        })
      ).json();
      const revoked = await request('vault.secret-revoke', {
        workspaceId: workspaceId,
        referenceId: reference.referenceId,
      });
      expect(revoked.status).toBe(200);
      expect(getVaultReference(coreDb, reference.referenceId)?.status).toBe('revoked');
      expect(getVaultGrant(coreDb, secondGrant.grantId)?.status).toBe('revoked');
      expect(getVaultGrant(coreDb, fileGrant.grantId)?.status).toBe('revoked');
      expect(() =>
        vaultUnlockState.backend().resolve({ referenceId: reference.referenceId })
      ).toThrow();
      expect(
        (
          await request('vault.grant-create', {
            workspaceId: workspaceId,
            ...{ referenceId: reference.referenceId },
          })
        ).status
      ).toBe(409);
      const audit = JSON.stringify(
        coreDb.sqlite
          .prepare('SELECT * FROM audit_events WHERE kernel_evidence_json IS NOT NULL')
          .all()
      );
      expect(audit).not.toContain(secret);
      expect(audit).not.toContain('replacement-canary');
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('rejects locked, malformed, cross-workspace and inconsistent secret mutations with redacted errors', async () => {
    const { app, coreDb, masterKey, vaultUnlockState } = await createVaultAdminApp();
    const request = (id: OperationId, input: Record<string, unknown>) =>
      app.request(
        ...operationRequest(
          id,
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(input),
          }
        )
      );
    try {
      expect(
        (
          await request('vault.secret-create', {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            ...{ secretKind: 'github-token', material: 'fake' },
          })
        ).status
      ).toBe(423);
      vaultUnlockState.unlock({ masterKey });
      const malformed = await request('vault.secret-create', {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        ...{
          secretKind: 'github-token',
          material: '',
          ghp_fake_error_canary: true,
        },
      });
      expect(malformed.status).toBe(400);
      expect(await malformed.text()).not.toContain('ghp_fake_error_canary');
      const created = await (
        await request('vault.secret-create', {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          ...{ secretKind: 'github-token', material: 'fake' },
        })
      ).json();
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        workspaceId: 'ws_00000000-0000-71f5-922f-6fd42f52f580',
      });
      const foreign = await app.request(
        ...operationRequest(
          'vault.secret-revoke',
          {
            workspaceId: 'ws_00000000-0000-71f5-922f-6fd42f52f580',
            referenceId: created.referenceId,
          },
          { method: 'POST' }
        )
      );
      expect(foreign.status).toBe(404);
      const grant = await (
        await request('vault.grant-create', {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          ...{ referenceId: created.referenceId },
        })
      ).json();
      expect(
        (
          await app.request(
            ...operationRequest(
              'vault.grant-revoke',
              { workspaceId: 'ws_00000000-0000-71f5-922f-6fd42f52f580', grantId: grant.grantId },
              {
                method: 'POST',
              }
            )
          )
        ).status
      ).toBe(404);
      expect(getVaultGrant(coreDb, grant.grantId)?.status).toBe('active');
      vaultUnlockState
        .backend()
        .rotate({ referenceId: created.referenceId, material: 'unprojected-version' });
      expect(
        (
          await request('vault.secret-rotate', {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            referenceId: created.referenceId,
            ...{ material: 'new' },
          })
        ).status
      ).toBe(409);
      expect(
        (
          await request('vault.grant-create', {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            ...{ referenceId: created.referenceId },
          })
        ).status
      ).toBe(409);
      const backend = vaultUnlockState.backend();
      const spy = vi.spyOn(backend, 'store').mockImplementation(() => {
        throw new Error('ghp_fake_error_canary');
      });
      const failed = await request('vault.secret-create', {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        ...{ secretKind: 'github-token', material: 'fake' },
      });
      expect(failed.status).toBe(409);
      expect(await failed.text()).not.toContain('ghp_fake_error_canary');
      spy.mockRestore();
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('denies workspace-scoped bearer tokens every secret and grant mutation', async () => {
    const { coreDb, dataRoot, masterKey, vaultUnlockState } = await createVaultAdminApp();
    vaultUnlockState.unlock({ masterKey });
    const token = createOpenKitAccessTokenRecord(coreDb, {
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      scope: 'workspace',
      workspaceIds: ['ws_00000000-0000-7000-8000-000000000001'],
      expiresAt: '2999-01-01T00:00:00.000Z',
    });
    const app = createApp({
      coreDb,
      dataRoot,
      vaultUnlockState,
      mode: 'server',
      auth: createSignedOutAuthStub(),
    });
    try {
      for (const [id, input] of [
        [
          'vault.secret-create',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            secretKind: 'github-token',
            material: 'fake',
          },
        ],
        [
          'vault.secret-rotate',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            referenceId: 'vault_00000000-0000-7be8-b8c8-3d3005ec3f3c',
            material: 'fake',
          },
        ],
        [
          'vault.secret-revoke',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            referenceId: 'vault_00000000-0000-7be8-b8c8-3d3005ec3f3c',
          },
        ],
        [
          'vault.grant-create',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            referenceId: 'vault_00000000-0000-7be8-b8c8-3d3005ec3f3c',
          },
        ],
        [
          'vault.grant-revoke',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            grantId: 'grant_00000000-0000-7d6a-8280-d44c8fe5aefa',
          },
        ],
        [
          'vault.secret-revoke',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            referenceId: 'vault_00000000-0000-7be8-b8c8-3d3005ec3f3c',
          },
        ],
        [
          'vault.grant-create',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            referenceId: 'vault_00000000-0000-7be8-b8c8-3d3005ec3f3c',
          },
        ],
        [
          'vault.grant-revoke',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            grantId: 'grant_00000000-0000-7d6a-8280-d44c8fe5aefa',
          },
        ],
        [
          'vault.grant-narrow',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            grantId: 'grant_00000000-0000-7d6a-8280-d44c8fe5aefa',
            constraints: { targetAgentId: randomUUID() },
          },
        ],
      ] as const) {
        const response = await app.request(
          ...operationRequest(
            id,
            {},
            {
              method: 'POST',
              headers: {
                authorization: `Bearer ${token.secret}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify(input),
            }
          )
        );
        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({ code: 'workspace_access_denied' });
      }
      expect(vaultUnlockState.backend().listReferences()).toEqual([]);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it.each(['token', 'session'] as const)(
    'accepts workspace secret enrollment from a deployment-admin %s',
    async (kind) => {
      const { operator, coreDb, dataRoot, masterKey, vaultUnlockState } = await createVaultAdminApp(
        kind === 'token'
      );
      vaultUnlockState.unlock({ masterKey });
      const admin =
        operator ??
        createOpenKitAccessTokenRecord(coreDb, {
          ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
          scope: 'server-admin',
          workspaceIds: [],
          expiresAt: '2999-01-01T00:00:00.000Z',
        });
      const auth: BetterAuthServer = {
        api: {
          getSession: async () =>
            kind === 'session'
              ? {
                  session: { id: 'session_admin' },
                  user: { id: 'usr_00000000-0000-7000-8000-000000000001' },
                }
              : null,
        },
        handler: async () => Response.json({}),
      };
      const app = createApp({ coreDb, dataRoot, vaultUnlockState, mode: 'server', auth });
      try {
        const response = await app.request(
          ...operationRequest(
            'vault.secret-create',
            { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                ...(kind === 'token' ? { authorization: `Bearer ${admin.secret}` } : {}),
              },
              body: JSON.stringify({ secretKind: 'github-token', material: 'fake-admin-secret' }),
            }
          )
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          status: 'active',
        });
      } finally {
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    }
  );

  it('destroys newly stored material when Core reference persistence fails', async () => {
    const { app, coreDb, masterKey, vaultUnlockState } = await createVaultAdminApp();
    vaultUnlockState.unlock({ masterKey });
    const owner = vaultFixtureFile(coreDb, 'ws_00000000-0000-7000-8000-000000000001');
    owner.exec(
      "CREATE TRIGGER reject_secret_insert BEFORE INSERT ON vault_references BEGIN SELECT RAISE(ABORT, 'persistence-error-canary'); END"
    );
    try {
      const response = await app.request(
        ...operationRequest(
          'vault.secret-create',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              secretKind: 'api-token',
              material: 'fake-partial-effect-secret',
            }),
          }
        )
      );
      expect(response.status).toBe(409);
      const bytes = await response.text();
      expect(bytes).not.toContain('persistence-error-canary');
      expect(bytes).not.toContain('fake-partial-effect-secret');
      const inventory = vaultUnlockState.backend().listReferences();
      expect(inventory).toHaveLength(1);
      expect(inventory[0]?.revoked).toBe(true);
      expect(() =>
        vaultUnlockState.backend().resolve({ referenceId: inventory[0]!.referenceId })
      ).toThrow();
      expect(owner.prepare('SELECT * FROM vault_references').all()).toEqual([]);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('stores and rotates an authored provider API key without echoing secret material', async () => {
    const { operator, app, coreDb, dataRoot, masterKey, vaultUnlockState } =
      await createVaultAdminApp(true);
    const providersRoot = join(dataRoot, 'config', 'providers');
    const firstApiKey = 'xai-test-api-key-first';
    const replacementApiKey = 'xai-test-api-key-replacement';

    mkdirSync(providersRoot, { recursive: true });
    writeFileSync(
      join(providersRoot, 'xai-api.provider.jsonc'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          baseUrl: 'https://api.x.ai/v1',
          defaultModel: 'grok-4',
          displayName: 'xAI API',
          id: 'xai-api',
          kind: 'direct',
          models: ['grok-4'],
          secretRef: 'vault://vault_00000000-0000-744e-a961-43e45abf5a00',
          vendor: 'xai',
        },
        null,
        2
      )}\n`
    );
    vaultUnlockState.unlock({ masterKey });

    try {
      const first = await app.request(
        ...operationRequest(
          'vault.provider-api-key-set',
          { providerId: 'xai-api' },
          {
            method: 'PUT',
            headers: {
              authorization: `Bearer ${operator!.secret}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ apiKey: firstApiKey }),
          }
        )
      );

      expect(first.status).toBe(200);
      const firstBody = await first.json();
      expect(firstBody).toEqual({ configured: true, providerId: 'xai-api' });
      expect(JSON.stringify(firstBody)).not.toContain(firstApiKey);
      expect(
        vaultSecretMaterialToString(
          vaultUnlockState
            .backend()
            .resolve({ referenceId: 'vault_00000000-0000-744e-a961-43e45abf5a00' })
        )
      ).toBe(firstApiKey);
      expect(getVaultReference(coreDb, 'vault_00000000-0000-744e-a961-43e45abf5a00')).toMatchObject(
        {
          currentVersion: 1,
          displayName: 'Provider API key',
          ownerScope: 'server',
          secretKind: 'provider-api-key',
          status: 'active',
        }
      );

      const replacement = await app.request(
        ...operationRequest(
          'vault.provider-api-key-set',
          { providerId: 'xai-api' },
          {
            method: 'PUT',
            headers: {
              authorization: `Bearer ${operator!.secret}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ apiKey: replacementApiKey }),
          }
        )
      );

      expect(replacement.status).toBe(200);
      const replacementBody = await replacement.json();
      expect(replacementBody).toEqual({ configured: true, providerId: 'xai-api' });
      expect(JSON.stringify(replacementBody)).not.toContain(replacementApiKey);
      expect(
        vaultSecretMaterialToString(
          vaultUnlockState
            .backend()
            .resolve({ referenceId: 'vault_00000000-0000-744e-a961-43e45abf5a00' })
        )
      ).toBe(replacementApiKey);
      expect(getVaultReference(coreDb, 'vault_00000000-0000-744e-a961-43e45abf5a00')).toMatchObject(
        {
          currentVersion: 2,
          status: 'active',
        }
      );
      const row = latestVaultAdminAuditEvent(coreDb);
      const audit = serverAuditEvent(coreDb, row.audit_event_id as string);
      expect(row).toMatchObject({
        action: 'vault.set_provider_api_key',
        error_code: null,
        outcome: 'succeeded',
      });
      expect(audit).toMatchObject({
        action: 'vault.set_provider_api_key',
        outcome: 'succeeded',
        resource: 'vault:encrypted-file',
      });
      expect(JSON.stringify({ row, audit })).not.toContain(replacementApiKey);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('rejects a response-unsafe provider id before any Vault or Core effect', async () => {
    const { operator, app, coreDb, dataRoot, masterKey, vaultUnlockState } =
      await createVaultAdminApp(true);
    const providersRoot = join(dataRoot, 'config', 'providers');

    mkdirSync(providersRoot, { recursive: true });
    writeFileSync(
      join(providersRoot, 'unsafe.provider.jsonc'),
      `${JSON.stringify({
        defaultModel: 'model-demo',
        displayName: 'Unsafe response id',
        id: 'okt_demo',
        kind: 'custom',
        models: ['model-demo'],
        secretRef: 'vault://provider_okt_demo',
      })}\n`
    );
    vaultUnlockState.unlock({ masterKey });

    try {
      const response = await app.request(
        ...operationRequest(
          'vault.provider-api-key-set',
          { providerId: 'okt_demo' },
          {
            method: 'PUT',
            headers: {
              authorization: `Bearer ${operator!.secret}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ apiKey: 'response-safety-test-key' }),
          }
        )
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        code: 'provider_api_key_not_supported',
      });
      expect(getVaultReference(coreDb, 'provider_okt_demo')).toBeNull();
      expect(vaultUnlockState.backend().listReferences({ ownerScope: 'server' })).toEqual([]);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('returns an audited typed failure when any authored provider file is malformed', async () => {
    const { operator, app, coreDb, dataRoot, masterKey, vaultUnlockState } =
      await createVaultAdminApp(true);
    const providersRoot = join(dataRoot, 'config', 'providers');

    mkdirSync(providersRoot, { recursive: true });
    writeFileSync(join(providersRoot, 'broken.provider.jsonc'), '{');
    writeFileSync(
      join(providersRoot, 'provider-demo.provider.jsonc'),
      `${JSON.stringify({
        defaultModel: 'model-demo',
        displayName: 'Provider demo',
        id: 'provider-demo',
        kind: 'custom',
        models: ['model-demo'],
        secretRef: 'vault://vault_00000000-0000-71e5-90f2-b762367a7e74',
      })}\n`
    );
    vaultUnlockState.unlock({ masterKey });

    try {
      const response = await app.request(
        ...operationRequest(
          'vault.provider-api-key-set',
          { providerId: 'provider-demo' },
          {
            method: 'PUT',
            headers: {
              authorization: `Bearer ${operator!.secret}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ apiKey: 'malformed-config-test-key' }),
          }
        )
      );
      const row = latestVaultAdminAuditEvent(coreDb);

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({
        code: 'provider_configuration_invalid',
      });
      expect(getVaultReference(coreDb, 'vault_00000000-0000-71e5-90f2-b762367a7e74')).toBeNull();
      expect(vaultUnlockState.backend().listReferences({ ownerScope: 'server' })).toEqual([]);
      expect(row).toMatchObject({
        action: 'vault.set_provider_api_key',
        error_code: 'provider_configuration_invalid',
        outcome: 'failed',
      });
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('records recovery-required evidence when backend store succeeds before Core insert fails', async () => {
    const { operator, app, coreDb, dataRoot, masterKey, vaultUnlockState } =
      await createVaultAdminApp(true);
    const providersRoot = join(dataRoot, 'config', 'providers');
    const apiKey = 'partial-effect-test-key';

    mkdirSync(providersRoot, { recursive: true });
    writeFileSync(
      join(providersRoot, 'failure.provider.jsonc'),
      `${JSON.stringify({
        schemaVersion: 1,
        defaultModel: 'model-demo',
        displayName: 'Failure provider',
        id: 'provider-failure',
        kind: 'custom',
        models: ['model-demo'],
        secretRef: 'vault://vault_00000000-0000-71a0-b7d2-f1557ce8b9cf',
      })}\n`
    );
    coreDb.sqlite.exec(`
      CREATE TRIGGER fail_provider_reference_insert
      BEFORE INSERT ON vault_references
      WHEN NEW.reference_id = 'vault_00000000-0000-71a0-b7d2-f1557ce8b9cf'
      BEGIN
        SELECT RAISE(ABORT, 'forced provider reference failure');
      END;
    `);
    vaultUnlockState.unlock({ masterKey });

    try {
      const response = await app.request(
        ...operationRequest(
          'vault.provider-api-key-set',
          { providerId: 'provider-failure' },
          {
            method: 'PUT',
            headers: {
              authorization: `Bearer ${operator!.secret}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ apiKey }),
          }
        )
      );
      const row = latestVaultAdminAuditEvent(coreDb);
      const audit = serverAuditEvent(coreDb, row.audit_event_id as string);

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({
        code: 'provider_api_key_recovery_required',
      });
      expect(getVaultReference(coreDb, 'vault_00000000-0000-71a0-b7d2-f1557ce8b9cf')).toBeNull();
      expect(() =>
        vaultUnlockState
          .backend()
          .resolve({ referenceId: 'vault_00000000-0000-71a0-b7d2-f1557ce8b9cf' })
      ).toThrow();
      expect(row).toMatchObject({
        action: 'vault.set_provider_api_key',
        error_code: 'provider_api_key_recovery_required',
        outcome: 'failed',
      });
      expect(audit).toMatchObject({
        action: 'vault.set_provider_api_key',
        error_code: 'provider_api_key_recovery_required',
        outcome: 'failed',
        resource: 'vault:encrypted-file',
      });
      expect(JSON.stringify({ row, audit })).not.toContain(apiKey);
      expect(JSON.stringify({ row, audit })).not.toContain(
        'vault_00000000-0000-71a0-b7d2-f1557ce8b9cf'
      );
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('defaults local and server modes to locked encrypted-file state', async () => {
    const localDataRoot = mkdtempSync(join(tmpdir(), 'openkit-vault-admin-local-default-'));
    const serverDataRoot = mkdtempSync(join(tmpdir(), 'openkit-vault-admin-server-default-'));
    const serverCoreDb = openCoreDb(serverDataRoot);
    applyMigrations(serverCoreDb);
    ensureLocalUser(serverCoreDb);
    const admin = createOpenKitAccessTokenRecord(serverCoreDb, {
      expiresAt: '2999-01-01T00:00:00.000Z',
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      scope: 'server-admin',
      workspaceIds: [],
    });
    initializeTestCore(localDataRoot);
    const localApp = createApp({ dataRoot: localDataRoot });
    const serverApp = createApp({
      auth: createSignedOutAuthStub(),
      coreDb: serverCoreDb,
      dataRoot: serverDataRoot,
      mode: 'server',
    });

    try {
      const localStatus = await localApp.request(...operationRequest('vault.status', {}, {}));
      const serverStatus = await serverApp.request(
        ...operationRequest(
          'vault.status',
          {},
          {
            headers: { authorization: `Bearer ${admin.secret}` },
          }
        )
      );

      expect(localStatus.status).toBe(200);
      await expect(localStatus.json()).resolves.toMatchObject({
        backendKind: 'encrypted-file',
        state: 'locked',
      });
      expect(serverStatus.status).toBe(200);
      await expect(serverStatus.json()).resolves.toMatchObject({
        backendKind: 'encrypted-file',
        state: 'locked',
      });
    } finally {
      await shutdownControlStoreWorkerClient();
      serverCoreDb.sqlite.close();
    }
  });

  it.each(['local', 'server'] as const)(
    'stores %s default Vault ciphertext only under DATA_ROOT/server/vault',
    (mode) => {
      const dataRoot = mkdtempSync(join(tmpdir(), `openkit-vault-${mode}-composition-`));
      const secret = `vault_${mode}_composition_plaintext`;
      const referenceId = testEntityId('vault', `vault_${mode}_composition`);
      const vaultUnlockState = createDefaultVaultUnlockState({ dataRoot, mode });

      expect(vaultUnlockState.backend().health()).toMatchObject({
        kind: 'encrypted-file',
        state: 'locked',
      });
      vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 17) }).store({
        material: secret,
        metadata: { ownerScope: 'server' },
        referenceId,
      });

      const expectedEntryPath = join('server', 'vault', 'entries', referenceId, '1.enc');
      const files = globSync('**/*', { cwd: dataRoot })
        .filter((path) => lstatSync(join(dataRoot, path)).isFile())
        .sort();

      expect(files.filter((path) => path.endsWith('.enc'))).toEqual([expectedEntryPath]);
      expect(existsSync(join(dataRoot, expectedEntryPath))).toBe(true);
      expect(JSON.parse(readFileSync(join(dataRoot, expectedEntryPath), 'utf8'))).toMatchObject({
        ciphertext: expect.any(String),
      });
      for (const path of files) {
        expect(readFileSync(join(dataRoot, path)).includes(Buffer.from(secret))).toBe(false);
      }
    }
  );

  it('refuses request-supplied unlock material before creating a Vault header', async () => {
    const { app, coreDb, dataRoot, masterKey, vaultUnlockState } = await createVaultAdminApp();
    const unlockSpy = vi.spyOn(vaultUnlockState, 'unlock');
    try {
      const response = await app.request('/api/app/operations/vault.unlock', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ masterKeyBase64: masterKey.toString('base64') }),
      });
      expect(response.status).toBe(400);
      expect(unlockSpy).not.toHaveBeenCalled();
      expect(vaultUnlockState.backend().health().state).toBe('locked');
      expect(existsSync(join(dataRoot, 'server', 'vault', 'header.json'))).toBe(false);
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('keeps an empty Vault locked when the configured key file is missing', async () => {
    const { app, coreDb, dataRoot, keyFilePath, vaultUnlockState } = await createVaultAdminApp();
    rmSync(keyFilePath);
    const unlockSpy = vi.spyOn(vaultUnlockState, 'unlock');
    try {
      const response = await app.request(
        ...operationRequest(
          'vault.unlock',
          {},
          {
            method: 'POST',
            body: JSON.stringify({}),
          }
        )
      );
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ code: 'vault_unlock_failed' });
      expect(unlockSpy).not.toHaveBeenCalled();
      expect(vaultUnlockState.backend().health().state).toBe('locked');
      expect(existsSync(join(dataRoot, 'server', 'vault', 'header.json'))).toBe(false);
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('reports, unlocks, and locks the encrypted-file backend without echoing key material', async () => {
    const { app, coreDb, dataRoot, masterKey, vaultUnlockState } = await createVaultAdminApp();
    const masterKeyBase64 = masterKey.toString('base64');
    vaultUnlockState.unlock({ masterKey });
    vaultUnlockState.lock();
    const headerPath = join(dataRoot, 'server', 'vault', 'header.json');
    const header = readFileSync(headerPath);
    const unlockSpy = vi.spyOn(vaultUnlockState, 'unlock');

    try {
      const initial = await app.request(...operationRequest('vault.status', {}, {}));
      expect(initial.status).toBe(200);
      await expect(initial.json()).resolves.toMatchObject({
        backendKind: 'encrypted-file',
        state: 'locked',
      });

      const unlock = await app.request(
        ...operationRequest(
          'vault.unlock',
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          }
        )
      );
      const unlockBody = await unlock.json();
      expect(unlock.status).toBe(200);
      expect(unlockBody).toMatchObject({
        backendKind: 'encrypted-file',
        state: 'available',
      });
      expect(JSON.stringify(unlockBody)).not.toContain(masterKeyBase64);
      expect(readFileSync(headerPath).equals(header)).toBe(true);
      expect(unlockSpy).toHaveBeenCalledOnce();
      expect(unlockSpy.mock.calls[0]?.[0].masterKey).toEqual(Buffer.alloc(32));

      const available = await app.request(...operationRequest('vault.status', {}, {}));
      expect(available.status).toBe(200);
      await expect(available.json()).resolves.toMatchObject({
        backendKind: 'encrypted-file',
        state: 'available',
      });

      const locked = await app.request(...operationRequest('vault.lock', {}, { method: 'POST' }));
      expect(locked.status).toBe(200);
      await expect(locked.json()).resolves.toMatchObject({
        backendKind: 'encrypted-file',
        state: 'locked',
      });
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('rejects a wrong configured key without rewriting the retained header or exposing material', async () => {
    const { app, coreDb, dataRoot, keyFilePath, masterKey, vaultUnlockState } =
      await createVaultAdminApp();
    vaultUnlockState.unlock({ masterKey });
    vaultUnlockState.lock();
    const headerPath = join(dataRoot, 'server', 'vault', 'header.json');
    const header = readFileSync(headerPath);
    const badMaterial = Buffer.alloc(32, 1);
    const badKey = badMaterial.toString('base64');
    writeFileSync(keyFilePath, badMaterial);
    badMaterial.fill(0);
    const unlockSpy = vi.spyOn(vaultUnlockState, 'unlock');

    try {
      const response = await app.request(
        ...operationRequest(
          'vault.unlock',
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          }
        )
      );
      const body = await response.json();
      const row = latestVaultAdminAuditEvent(coreDb);
      const audit = serverAuditEvent(coreDb, row.audit_event_id as string);

      expect(response.status).toBe(400);
      expect(body).toMatchObject({
        code: 'vault_unlock_failed',
      });
      expect(JSON.stringify(body)).not.toContain(badKey);
      expect(vaultUnlockState.backend().health().state).toBe('locked');
      expect(readFileSync(headerPath).equals(header)).toBe(true);
      expect(unlockSpy).toHaveBeenCalledOnce();
      expect(unlockSpy.mock.calls[0]?.[0].masterKey).toEqual(Buffer.alloc(32));
      expect(row).toMatchObject({
        action: 'vault.unlock',
        error_code: 'vault_unlock_failed',
        outcome: 'failed',
      });
      expect(audit).toMatchObject({
        action: 'vault.unlock',
        category: 'system',
        error_code: 'vault_unlock_failed',
        outcome: 'failed',
        resource: 'vault:encrypted-file',
        severity: 'warning',
        summary: 'Vault unlock failed.',
        workspace_id: null,
      });
      expect(JSON.stringify(row)).not.toContain(badKey);
      expect(JSON.stringify(audit)).not.toContain(badKey);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('rate-limits repeated failed unlock attempts and audits the denial', async () => {
    const { app, coreDb, keyFilePath } = await createVaultAdminApp();
    const badMaterial = Buffer.alloc(4, 2);
    const badKey = badMaterial.toString('base64');
    writeFileSync(keyFilePath, badMaterial);
    badMaterial.fill(0);

    try {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const response = await app.request(
          ...operationRequest(
            'vault.unlock',
            {},
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({}),
            }
          )
        );

        expect(response.status).toBe(400);
      }

      const limited = await app.request(
        ...operationRequest(
          'vault.unlock',
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          }
        )
      );
      const body = await limited.json();
      const row = latestVaultAdminAuditEvent(coreDb);

      expect(limited.status).toBe(429);
      expect(body).toMatchObject({
        code: 'vault_unlock_rate_limited',
      });
      expect(JSON.stringify(body)).not.toContain(badKey);
      expect(row).toMatchObject({
        action: 'vault.unlock',
        error_code: 'vault_unlock_rate_limited',
        outcome: 'denied',
      });
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('rebinds imported workspace vault references without echoing secret material', async () => {
    const { app, coreDb, vaultUnlockState } = await createVaultAdminApp();
    const material = 'workspace-rebound-secret';
    const materialBase64 = Buffer.from(material, 'utf8').toString('base64');

    try {
      importUnboundWorkspaceVaultReference(coreDb, {
        backendKind: 'encrypted-file',
        displayName: 'Imported API token',
        referenceId: 'vault_00000000-0000-7f9a-ae09-1112bc878c49',
        secretKind: 'api-token',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      await app.request(
        ...operationRequest(
          'vault.unlock',
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          }
        )
      );

      const response = await app.request(
        ...operationRequest(
          'vault.reference-rebind',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            referenceId: 'vault_00000000-0000-7f9a-ae09-1112bc878c49',
          },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ materialBase64 }),
          }
        )
      );

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({
        backendKind: 'encrypted-file',
        currentVersion: 1,
        ownerScope: 'workspace',
        referenceId: 'vault_00000000-0000-7f9a-ae09-1112bc878c49',
        secretKind: 'api-token',
        status: 'active',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      expect(getVaultReference(coreDb, 'vault_00000000-0000-7f9a-ae09-1112bc878c49')).toMatchObject(
        {
          currentVersion: 1,
          status: 'active',
        }
      );
      expect(
        Buffer.from(
          vaultUnlockState
            .backend()
            .resolve({ referenceId: 'vault_00000000-0000-7f9a-ae09-1112bc878c49' })
        ).toString('utf8')
      ).toBe(material);
      expect(JSON.stringify(body)).not.toContain(material);
      expect(JSON.stringify(body)).not.toContain(materialBase64);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('denies a foreign vault reference but preserves a missing reference result', async () => {
    const { app, coreDb } = await createVaultAdminApp();
    const materialBase64 = Buffer.from('foreign-workspace-secret', 'utf8').toString('base64');

    try {
      const before = importUnboundWorkspaceVaultReference(coreDb, {
        backendKind: 'encrypted-file',
        displayName: 'Foreign API token',
        referenceId: 'vault_00000000-0000-7c4e-b9ec-70a95b27f53e',
        secretKind: 'api-token',
        workspaceId: 'ws_00000000-0000-7f9c-aa14-53566c621405',
      });
      const unlock = await app.request(
        ...operationRequest(
          'vault.unlock',
          {},
          {
            body: JSON.stringify({}),
            headers: { 'content-type': 'application/json' },
            method: 'POST',
          }
        )
      );
      expect(unlock.status).toBe(200);

      const foreign = await app.request(
        ...operationRequest(
          'vault.reference-rebind',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            referenceId: 'vault_00000000-0000-7c4e-b9ec-70a95b27f53e',
          },
          {
            body: JSON.stringify({ materialBase64 }),
            headers: { 'content-type': 'application/json' },
            method: 'POST',
          }
        )
      );
      const missing = await app.request(
        ...operationRequest(
          'vault.reference-rebind',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            referenceId: 'vault_00000000-0000-722b-b433-75d118b2149c',
          },
          {
            body: JSON.stringify({ materialBase64 }),
            headers: { 'content-type': 'application/json' },
            method: 'POST',
          }
        )
      );

      expect(foreign.status).toBe(403);
      await expect(foreign.json()).resolves.toMatchObject({ code: 'workspace_access_denied' });
      expect(missing.status).toBe(404);
      await expect(missing.json()).resolves.toMatchObject({
        code: 'vault_reference_not_found',
      });
      expect(getVaultReference(coreDb, 'vault_00000000-0000-7c4e-b9ec-70a95b27f53e')).toEqual(
        before
      );
      expect(getVaultReference(coreDb, 'vault_00000000-0000-722b-b433-75d118b2149c')).toBeNull();
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('lists redacted workspace vault references for re-binding', async () => {
    const { app, coreDb } = await createVaultAdminApp();

    try {
      importUnboundWorkspaceVaultReference(coreDb, {
        backendKind: 'encrypted-file',
        displayName: 'Imported API token',
        referenceId: 'vault_00000000-0000-7f9a-ae09-1112bc878c49',
        secretKind: 'api-token',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });

      const response = await app.request(
        ...operationRequest(
          'vault.reference-list',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          {}
        )
      );

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({
        items: [
          {
            backendKind: 'encrypted-file',
            currentVersion: 0,
            ownerScope: 'workspace',
            referenceId: 'vault_00000000-0000-7f9a-ae09-1112bc878c49',
            secretKind: 'api-token',
            status: 'unbound',
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          },
        ],
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      expect(JSON.stringify(body)).not.toContain('backendLocator');
      expect(JSON.stringify(body)).not.toContain('Imported API token');
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('requires server-admin authority for every server-wide vault operation', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-vault-admin-authority-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    coreDb.sqlite
      .prepare(
        `INSERT INTO users
          (id, display_name, email, email_verified, created_at, updated_at, kind)
         VALUES ('usr_00000000-0000-75d9-8d08-835583035748', 'Vault User',
                 'vault-user@example.com', false, ?, ?, 'human')`
      )
      .run(Date.now(), Date.now());
    const app = createApp({
      auth: createSignedInAuthStub(),
      coreDb,
      dataRoot,
      mode: 'server',
      vaultUnlockState: createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(dataRoot, 'server', 'vault'),
      }),
    });

    try {
      const responses = await Promise.all([
        app.request(...operationRequest('vault.status', {}, {})),
        app.request(...operationRequest('vault.server-use-list', {}, {})),
        app.request(
          ...operationRequest(
            'vault.unlock',
            {},
            {
              method: 'POST',
              body: JSON.stringify({}),
            }
          )
        ),
        app.request(...operationRequest('vault.lock', {}, { method: 'POST' })),
        app.request(
          ...operationRequest(
            'vault.provider-api-key-set',
            { providerId: 'provider-demo' },
            { method: 'PUT', body: JSON.stringify({ apiKey: 'synthetic-rejected-key' }) }
          )
        ),
      ]);

      for (const response of responses) {
        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({ code: 'deployment_admin_required' });
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('allows delegated provider setup and use listing but refuses bearer lock', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-vault-admin-token-authority-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const { token: admin } = await createTestOperationsAdministrator(coreDb);
    ensureLocalUser(coreDb);
    const workspaceToken = createOpenKitAccessTokenRecord(coreDb, {
      expiresAt: '2999-01-01T00:00:00.000Z',
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      scope: 'workspace',
      workspaceIds: ['ws_00000000-0000-7000-8000-000000000001'],
    });
    const masterKey = Buffer.alloc(32, 8);
    const vaultUnlockState = createVaultUnlockState({
      backendKind: 'encrypted-file',
      storeDir: join(dataRoot, 'server', 'vault'),
    });
    mkdirSync(join(dataRoot, 'config', 'providers'), { recursive: true });
    writeFileSync(
      join(dataRoot, 'config', 'providers', 'provider-demo.provider.jsonc'),
      `${JSON.stringify({
        schemaVersion: 1,
        defaultModel: 'model-demo',
        displayName: 'Provider demo',
        id: 'provider-demo',
        kind: 'custom',
        models: ['model-demo'],
        secretRef: 'vault://vault_00000000-0000-71e5-90f2-b762367a7e74',
      })}\n`
    );
    vaultUnlockState.unlock({ masterKey });
    const app = createApp({
      auth: createSignedOutAuthStub(),
      coreDb,
      dataRoot,
      mode: 'server',
      vaultUnlockState,
    });

    try {
      const apiKeyResponse = await app.request(
        ...operationRequest(
          'vault.provider-api-key-set',
          { providerId: 'provider-demo' },
          {
            method: 'PUT',
            headers: {
              authorization: `Bearer ${admin.secret}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ apiKey: 'server-admin-provider-key' }),
          }
        )
      );
      const response = await app.request(
        ...operationRequest(
          'vault.lock',
          {},
          {
            method: 'POST',
            headers: { authorization: `Bearer ${admin.secret}` },
          }
        )
      );
      const useRecords = await app.request(
        ...operationRequest(
          'vault.server-use-list',
          {},
          {
            headers: { authorization: `Bearer ${admin.secret}` },
          }
        )
      );
      const denied = await Promise.all([
        app.request(
          ...operationRequest(
            'vault.status',
            {},
            {
              headers: { authorization: `Bearer ${workspaceToken.secret}` },
            }
          )
        ),
        app.request(
          ...operationRequest(
            'vault.server-use-list',
            {},
            {
              headers: { authorization: `Bearer ${workspaceToken.secret}` },
            }
          )
        ),
        app.request(
          ...operationRequest(
            'vault.provider-api-key-set',
            { providerId: 'provider-demo' },
            {
              method: 'PUT',
              headers: {
                authorization: `Bearer ${workspaceToken.secret}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify({ apiKey: 'workspace-token-provider-key' }),
            }
          )
        ),
      ]);

      expect(apiKeyResponse.status).toBe(200);
      expect(JSON.stringify(await apiKeyResponse.json())).not.toContain(
        'server-admin-provider-key'
      );
      expect(response.status).toBe(403);
      await expect(response.clone().json()).resolves.toMatchObject({
        code: 'workspace_access_denied',
      });
      expect(JSON.stringify(await response.json())).not.toContain(admin.secret);
      expect(useRecords.status).toBe(200);
      for (const deniedResponse of denied) {
        expect(deniedResponse.status).toBe(403);
        await expect(deniedResponse.json()).resolves.toMatchObject({
          code: 'deployment_admin_required',
        });
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('inherits server-mode authentication for vault admin routes', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-vault-admin-auth-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const app = createApp({
      auth: createSignedOutAuthStub(),
      coreDb,
      dataRoot,
      mode: 'server',
      vaultUnlockState: createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(dataRoot, 'server', 'vault'),
      }),
    });

    try {
      const response = await app.request(...operationRequest('vault.status', {}, {}));

      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toMatchObject({
        code: 'core.auth.unauthenticated',
      });
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });
});

/**
 * Returns the latest vault admin audit row for assertions.
 *
 * @param coreDb Server-scope Core database.
 * @returns Latest vault admin audit row.
 */
function latestVaultAdminAuditEvent(coreDb: CoreDb): Record<string, unknown> {
  return coreDb.sqlite
    .prepare(
      'SELECT * FROM audit_events WHERE kernel_evidence_json IS NOT NULL ORDER BY rowid DESC LIMIT 1'
    )
    .get() as Record<string, unknown>;
}

/**
 * Reads one server-owned general audit event.
 *
 * @param coreDb Server-scope Core database.
 * @param auditEventId Stable audit event id.
 * @returns Matching general audit row.
 */
function serverAuditEvent(coreDb: CoreDb, auditEventId: string): Record<string, unknown> {
  return coreDb.sqlite
    .prepare('SELECT * FROM audit_events WHERE audit_event_id = ?')
    .get(auditEventId) as Record<string, unknown>;
}

/** The existing local HTTP route carries fixed failures; only upstream HTTP is doubled. */
describe('human acquisition trusted refresh refusal', () => {
  it.each(['refresh-refused', 'missing-trusted-account', 'account-mismatch'] as const)(
    'refuses %s with no material/metadata publication or raw error response',
    async (fault) => {
      const { app, coreDb, vaultUnlockState, masterKey } = await createVaultAdminApp();
      vaultUnlockState.unlock({ masterKey });
      const backend = vaultUnlockState.backend();
      const access = (account?: string) =>
        [
          Buffer.from('{}').toString('base64'),
          Buffer.from(
            JSON.stringify({
              'https://api.openai.com/auth':
                account === undefined ? {} : { chatgpt_account_id: account },
            })
          ).toString('base64'),
          'synthetic-signature',
        ].join('.');
      const inputRefresh = 'synthetic-acquisition-refused-input-refresh';
      const freshRefresh = 'synthetic-acquisition-refused-successor-refresh';
      const inputAccess = access('synthetic-original-account');
      const freshAccess = access(
        fault === 'missing-trusted-account' ? undefined : 'synthetic-different-account'
      );
      const authJsonBase64 = Buffer.from(
        JSON.stringify({
          tokens: {
            access_token: inputAccess,
            refresh_token: inputRefresh,
            account_id: 'synthetic-original-account',
          },
        })
      ).toString('base64');
      const http = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        expect(request.url).toBe('https://auth.openai.com/oauth/token');
        expect(request.method).toBe('POST');
        const form = new URLSearchParams(await request.text());
        expect(form.get('grant_type')).toBe('refresh_token');
        expect(form.get('refresh_token')).toBe(inputRefresh);
        expect(form.has('account_id')).toBe(false);
        return fault === 'refresh-refused'
          ? new Response('synthetic-private-upstream-refusal', { status: 401 })
          : Response.json({
              access_token: freshAccess,
              refresh_token: freshRefresh,
              expires_in: 3600,
            });
      });
      const store = vi.spyOn(backend, 'store');
      const beforeReferences = coreDb.sqlite.prepare('SELECT * FROM vault_references').all();
      const beforeGrants = coreDb.sqlite.prepare('SELECT * FROM vault_grants').all();
      const beforeInventory = backend.listReferences();
      try {
        const response = await app.request(
          ...operationRequest(
            'vault.bootstrap-codex-auth',
            {},
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ authJsonBase64 }),
            }
          )
        );
        // Old valid-local entry returns the historical Server success: this is a result RED, not setup failure.
        expect(response.status).toBe(400);
        const body = await response.json();
        expect(body).toMatchObject({ code: 'vault_codex_auth_json_bootstrap_failed' });
        expect(http).toHaveBeenCalledOnce();
        expect(store).not.toHaveBeenCalled();
        expect(coreDb.sqlite.prepare('SELECT * FROM vault_references').all()).toEqual(
          beforeReferences
        );
        expect(coreDb.sqlite.prepare('SELECT * FROM vault_grants').all()).toEqual(beforeGrants);
        expect(backend.listReferences()).toEqual(beforeInventory);
        const evidence = JSON.stringify([
          body,
          coreDb.sqlite.prepare('SELECT * FROM audit_events').all(),
        ]);
        for (const raw of [
          authJsonBase64,
          inputAccess,
          inputRefresh,
          freshAccess,
          freshRefresh,
          'synthetic-private-upstream-refusal',
        ])
          expect(evidence).not.toContain(raw);
      } finally {
        vi.restoreAllMocks();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    }
  );
});
