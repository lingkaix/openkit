// openkit-test-platform: posix

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOpenKitAccessTokenRecord } from './auth/access-token-store.js';
import { createRuntimeConfigManager } from './config/runtime-config.js';
import { resolveLogicalModel } from './llm/logical-models.js';
import { ProviderSubscriptionAccountManager } from './llm/provider-subscription-accounts.js';
import * as providerCredentialOwners from './providers/vault-credential-resolver.js';
import { shutdownControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { openCoreDb } from './storage/db.js';
import { applyMigrations } from './storage/migrate.js';
import { createTestAgentSetup } from './test-support/agent-environment.js';
import { createApp } from './test-support/app.js';
import { createDemoStore } from './test-support/demo-store.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { operationRequest } from './test-support/operation-request.js';
import { createTestOperationsAdministrator } from './test-support/operations-delegation.js';
import { closeRevokedCredentialBindings } from './vault/vault-operation-implementations.js';
import { createVaultReference, getVaultReference } from './vault/vault-references.js';
import { createVaultUnlockState } from './vault/vault-unlock-state.js';

const cleanups: Array<() => void> = [];
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** Real file, Core and encrypted-backend fixture for exact provider removal. */
async function fixture(subscription = false) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-profile-delete-'));
  cleanups.push(() => rmSync(dataRoot, { recursive: true, force: true }));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  const { token: operator } = await createTestOperationsAdministrator(coreDb);
  const supplyHeaders = { authorization: `Bearer ${operator.secret}` };
  ensureLocalUser(coreDb);
  cleanups.push(() => coreDb.sqlite.close());
  const vaultUnlockState = createVaultUnlockState({
    backendKind: 'encrypted-file',
    storeDir: join(dataRoot, 'server/vault'),
  });
  const backend = vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 18) });
  cleanups.push(() => vaultUnlockState.lock());
  const id = 'providers/removed.provider.jsonc';
  mkdirSync(join(dataRoot, 'config/providers'), { recursive: true });
  const profile = subscription
    ? {
        schemaVersion: 1,
        id: 'removed',
        displayName: 'Removed',
        kind: 'oauth',
        vendor: 'openai-codex',
        models: ['gpt-5.1'],
        extensions: { openkit: { subscriptionAccount: { accountSlotId: 'shared' } } },
      }
    : {
        schemaVersion: 1,
        id: 'removed',
        displayName: 'Removed',
        kind: 'custom',
        vendor: 'openai',
        models: ['gpt-5.1'],
        baseUrl: 'https://provider.example.test/v1',
        secretRef: 'vault://vault_00000000-0000-7d1d-9a06-27e8a2468878',
      };
  writeFileSync(join(dataRoot, 'config', id), JSON.stringify(profile));
  if (!subscription) {
    backend.store({
      referenceId: 'vault_00000000-0000-7d1d-9a06-27e8a2468878',
      material: 'test-only-key',
      metadata: { ownerScope: 'server' },
    });
    await createVaultReference(coreDb, {
      referenceId: 'vault_00000000-0000-7d1d-9a06-27e8a2468878',
      ownerScope: 'server',
      displayName: 'Removed',
      secretKind: 'provider-api-key',
      backendKind: backend.kind,
      backendLocator: `${backend.kind}://server/vault/vault_00000000-0000-7d1d-9a06-27e8a2468878`,
    });
  }
  const store = await createDemoStore({ dataRoot });
  const references = {
    'config/gateway.jsonc': {
      schemaVersion: 1,
      defaultLogicalModelId: 'referenced',
      logicalModels: [
        {
          id: 'referenced',
          displayName: 'Referenced',
          contextManagement: [{ type: 'compaction', compactThreshold: 8000 }],
          routes: [
            { id: 'primary', providerProfileId: 'removed', providerModel: 'gpt-5.1' },
            { id: 'backup', providerProfileId: 'remaining', providerModel: 'gpt-5.1' },
          ],
        },
      ],
    },
    'config/agents/referencing.agent.jsonc': createTestAgentSetup({ logicalModelId: 'referenced' })
      .manifest,
    'config/internal-role-profiles.jsonc': {
      schemaVersion: 1,
      defaultLogicalModelId: 'referenced',
      profiles: [
        { id: 'assistant-default', roleId: 'assistant', preferredLogicalModelId: 'referenced' },
      ],
    },
    'workspaces/ws_00000000-0000-7000-8000-000000000001/config/workspace.jsonc': {
      schemaVersion: 1,
      workspace: {
        name: 'Reference test',
        agents: [{ agentId: 'agent_codex_host', preferredLogicalModelId: 'referenced' }],
        internalRoles: [{ roleId: 'assistant', preferredLogicalModelId: 'referenced' }],
      },
    },
  };
  for (const [path, content] of Object.entries(references)) {
    const target = join(dataRoot, path);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, JSON.stringify(content));
  }
  writeFileSync(
    join(dataRoot, 'config/providers/remaining.provider.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      id: 'remaining',
      displayName: 'Remaining',
      kind: 'local',
      vendor: 'openai',
      models: ['gpt-5.1'],
    })
  );
  const referenceBytes = Object.keys(references).map((path) => readFileSync(join(dataRoot, path)));
  const accountManager = new ProviderSubscriptionAccountManager({
    coreDb,
    vaultBackend: () => backend,
    onReferenceRevoked: (referenceId) =>
      closeRevokedCredentialBindings({ coreDb }, { referenceId }),
  });
  const runtimeConfigManager = createRuntimeConfigManager({
    dataRoot,
    providerCredentialConfigured: providerCredentialOwners.createProviderCredentialConfigured({
      coreDb,
      vaultBackend: () => vaultUnlockState.backend(),
      fallback: () => null,
    }),
    subscriptionAccounts: accountManager,
  });
  const app = createApp({
    store,
    dataRoot,
    coreDb,
    vaultUnlockState,
    runtimeConfigManager,
    providerSubscriptionAccountManager: accountManager,
  });
  /** Obtain the real revision then send the contained deletion command. */
  const deletion = async (expectedRevision?: string) => {
    const read = await app.request(...operationRequest('runtime.file-read', { id: id }));
    const file = await read.json();
    return app.request(
      ...operationRequest(
        'runtime.file-delete',
        {},
        {
          method: 'DELETE',
          headers: supplyHeaders,
          body: JSON.stringify({
            id,
            kind: 'provider',
            expectedRevision: expectedRevision ?? file.file.revision,
          }),
        }
      )
    );
  };
  return {
    supplyHeaders,
    app,
    dataRoot,
    coreDb,
    backend,
    id,
    deletion,
    runtimeConfigManager,
    accountManager,
    references,
    referenceBytes,
    vaultUnlockState,
    store,
  };
}

describe('Provider configuration identity', () => {
  it('activates a staged Provider reference only for later calls without restarting', async () => {
    const f = await fixture();
    const manager = f.runtimeConfigManager;
    const admitted = manager.current().providerRegistry;
    const path = join(f.dataRoot, 'config', f.id);
    const original = JSON.parse(readFileSync(path, 'utf8'));
    const secretRef = 'vault://vault_00000000-0000-7d1d-9a06-27e8a2468989';
    const read = await f.app.request(...operationRequest('runtime.file-read', { id: f.id }));
    const revision = (await read.json()).file.revision;
    const saved = await f.app.request(
      ...operationRequest(
        'runtime.file-update',
        {},
        {
          method: 'PUT',
          headers: f.supplyHeaders,
          body: JSON.stringify({
            id: f.id,
            kind: 'provider',
            expectedRevision: revision,
            content: JSON.stringify({ ...original, secretRef }),
          }),
        }
      )
    );
    expect(saved.status).toBe(200);
    expect((await manager.reload({ mode: 'strict' })).status).toBe('rejected');
    expect(manager.current().providerRegistry).toBe(admitted);
    const staged = await f.app.request(
      ...operationRequest(
        'vault.provider-api-key-set',
        { providerId: 'removed' },
        {
          method: 'PUT',
          headers: f.supplyHeaders,
          body: JSON.stringify({ apiKey: 'synthetic-successor' }),
        }
      )
    );
    expect(staged.status).toBe(200);
    const checked = await f.app.request(
      ...operationRequest(
        'runtime.validate',
        {},
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'strict', files: [] }),
        }
      )
    );
    expect(await checked.json()).toMatchObject({
      valid: true,
      plan: { applied: [{ path: 'providers' }], requiresRestart: [] },
    });
    f.vaultUnlockState.lock();
    expect((await manager.reload({ mode: 'strict' })).status).toBe('rejected');
    expect(manager.current().providerRegistry).toBe(admitted);
    f.vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 18) });
    const preview = await manager.reload({ mode: 'strict', dryRun: true });
    expect(preview.status).toBe('dry-run');
    expect(preview.plan.applied).toContainEqual(expect.objectContaining({ path: 'providers' }));
    expect(manager.current().providerRegistry).toBe(admitted);
    const result = await manager.reload({ mode: 'strict' });
    expect(result.status).toBe('applied');
    expect(result.plan.requiresRestart).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('synthetic-successor');
    expect(manager.current().providerRegistry.get('removed')?.secretRef).toBe(secretRef);
    expect(admitted.get('removed')?.secretRef).toBe(original.secretRef);
  });

  it('waits for a usable replacement subscription slot without changing the admitted registry', async () => {
    const f = await fixture(true);
    const manager = f.runtimeConfigManager;
    const admitted = manager.current().providerRegistry;
    const path = join(f.dataRoot, 'config', f.id);
    const profile = JSON.parse(readFileSync(path, 'utf8'));
    profile.extensions.openkit.subscriptionAccount.accountSlotId = 'replacement';
    writeFileSync(path, JSON.stringify(profile));
    expect((await manager.reload({ mode: 'strict' })).status).toBe('rejected');
    const pair = { subscriptionProviderId: 'openai-codex' as const, accountSlotId: 'replacement' };
    await f.accountManager.createAccount(pair);
    expect((await manager.reload({ mode: 'strict' })).status).toBe('rejected');
    const handle = await f.accountManager.getPairHandle(pair);
    await handle.credentials.modify(pair.subscriptionProviderId, async () => ({
      type: 'oauth',
      access: 'fixture-access',
      refresh: 'fixture-refresh',
      expires: Date.now() + 60000,
    }));
    expect((await manager.reload({ mode: 'strict' })).status).toBe('applied');
    expect(
      manager.current().providerRegistry.get('removed')?.extensions?.openkit?.subscriptionAccount
        ?.accountSlotId
    ).toBe('replacement');
    expect(admitted.get('removed')?.extensions?.openkit?.subscriptionAccount?.accountSlotId).toBe(
      'shared'
    );
  });

  it('publishes removal after key revocation while preserving the unavailable Gateway member', async () => {
    const f = await fixture();
    const admitted = f.runtimeConfigManager.current().providerRegistry;
    expect((await f.deletion()).status).toBe(204);
    const result = await f.runtimeConfigManager.reload({ mode: 'strict' });
    expect(result.status).toBe('applied');
    expect(result.plan.requiresRestart).toEqual([]);
    const active = f.runtimeConfigManager.current();
    expect(active.providerRegistry.get('removed')).toBeNull();
    expect(admitted.get('removed')).not.toBeNull();
    expect(
      resolveLogicalModel(active.gatewayConfig, active.providerRegistry, 'referenced')?.routes
    ).toMatchObject([
      { id: 'primary', available: false },
      { id: 'backup', available: true },
    ]);
    expect(Object.keys(f.references).map((path) => readFileSync(join(f.dataRoot, path)))).toEqual(
      f.referenceBytes
    );
  });
});

describe('provider profile removal', () => {
  it('revokes the key before removing the exact profile file', async () => {
    const f = await fixture();
    const runtimeClosureEntered = Promise.withResolvers<void>();
    const finishRuntimeClosure = Promise.withResolvers<void>();
    const revoke = providerCredentialOwners.revokeVaultProviderCredential;
    const revocation = vi
      .spyOn(providerCredentialOwners, 'revokeVaultProviderCredential')
      .mockImplementation(async (...args) => {
        await revoke(...args);
        runtimeClosureEntered.resolve();
        await finishRuntimeClosure.promise;
      });
    let returned = false;
    const deletion = f.deletion().then((response) => {
      returned = true;
      return response;
    });
    let response: Response;
    try {
      await Promise.race([runtimeClosureEntered.promise, deletion]);
      // Vault runtime revocation is part of removal; a pending cleanup cannot certify file deletion.
      expect(returned).toBe(false);
      expect(existsSync(join(f.dataRoot, 'config', f.id))).toBe(true);
      expect(
        getVaultReference(f.coreDb, 'vault_00000000-0000-7d1d-9a06-27e8a2468878')?.status
      ).toBe('revoked');
      expect(f.backend.listReferences()[0]?.revoked).toBe(true);
      finishRuntimeClosure.resolve();
      response = await deletion;
    } finally {
      finishRuntimeClosure.resolve();
      await deletion.catch(() => undefined);
      revocation.mockRestore();
    }
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
    expect(existsSync(join(f.dataRoot, 'config', f.id))).toBe(false);
    expect(getVaultReference(f.coreDb, 'vault_00000000-0000-7d1d-9a06-27e8a2468878')?.status).toBe(
      'revoked'
    );
    expect(f.backend.listReferences()[0]?.revoked).toBe(true);
  });
  it('rejects a stale revision before changing either effect domain', async () => {
    const f = await fixture();
    const before = readFileSync(join(f.dataRoot, 'config', f.id));
    const response = await f.deletion('stale-revision');
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('config_revision_conflict');
    expect(readFileSync(join(f.dataRoot, 'config', f.id))).toEqual(before);
    expect(getVaultReference(f.coreDb, 'vault_00000000-0000-7d1d-9a06-27e8a2468878')?.status).toBe(
      'active'
    );
    expect(f.backend.listReferences()[0]?.revoked).toBe(false);
  });
  it('leaves a shared subscription slot and its credentials untouched', async () => {
    const f = await fixture(true);
    const pair = { subscriptionProviderId: 'openai-codex' as const, accountSlotId: 'shared' };
    await f.accountManager.createAccount(pair);
    const handle = await f.accountManager.getPairHandle(pair);
    await handle.credentials.modify(pair.subscriptionProviderId, async () => ({
      type: 'oauth',
      access: 'test-access',
      refresh: 'test-refresh',
      expires: Date.now() + 60000,
    }));
    const accountPath = join(
      f.dataRoot,
      'server/files/provider-subscriptions/openai-codex/accounts/shared/account.json'
    );
    const accountBytes = readFileSync(accountPath);
    const inventory = f.backend.listReferences();
    const coreRows = f.coreDb.sqlite.prepare('SELECT * FROM vault_references').all();
    expect((await f.deletion()).status).toBe(204);
    expect(readFileSync(accountPath)).toEqual(accountBytes);
    expect(f.backend.listReferences()).toEqual(inventory);
    expect(f.coreDb.sqlite.prepare('SELECT * FROM vault_references').all()).toEqual(coreRows);
  });
  it('rejects a workspace token before any file or Vault effect', async () => {
    const f = await fixture();
    const token = createOpenKitAccessTokenRecord(f.coreDb, {
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      scope: 'workspace',
      workspaceIds: ['ws_00000000-0000-7000-8000-000000000001'],
      expiresAt: '2999-01-01T00:00:00.000Z',
    });
    const app = createApp({
      store: f.store,
      dataRoot: f.dataRoot,
      coreDb: f.coreDb,
      vaultUnlockState: f.vaultUnlockState,
      runtimeConfigManager: f.runtimeConfigManager,
      mode: 'server',
      auth: { api: { getSession: async () => null }, handler: async () => Response.json({}) },
    });
    const before = readFileSync(join(f.dataRoot, 'config', f.id));
    const response = await app.request(
      ...operationRequest(
        'runtime.file-delete',
        {},
        {
          method: 'DELETE',
          headers: { authorization: `Bearer ${token.secret}`, 'content-type': 'application/json' },
          body: JSON.stringify({ id: f.id, kind: 'provider', expectedRevision: 'irrelevant' }),
        }
      )
    );
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      code: 'deployment_admin_required',
      message: 'Current deployment administrator authority is required.',
    });
    expect(readFileSync(join(f.dataRoot, 'config', f.id))).toEqual(before);
    expect(f.backend.listReferences()[0]?.revoked).toBe(false);
  });
  it('reports backend revocation failure and preserves the file and Core row', async () => {
    const f = await fixture();
    vi.spyOn(f.backend, 'revoke').mockImplementationOnce(() => {
      throw new Error('private failure');
    });
    const before = readFileSync(join(f.dataRoot, 'config', f.id));
    const response = await f.deletion();
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('vault_mutation_failed');
    expect(readFileSync(join(f.dataRoot, 'config', f.id))).toEqual(before);
    expect(getVaultReference(f.coreDb, 'vault_00000000-0000-7d1d-9a06-27e8a2468878')?.status).toBe(
      'active'
    );
  });
  it('reports a Core failure after backend revocation without restoring material or removing the file', async () => {
    const f = await fixture();
    f.coreDb.sqlite.exec(
      "CREATE TRIGGER refuse_revoke BEFORE UPDATE ON vault_references BEGIN SELECT RAISE(ABORT, 'test-only Core failure'); END"
    );
    const response = await f.deletion();
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('vault_mutation_failed');
    expect(existsSync(join(f.dataRoot, 'config', f.id))).toBe(true);
    expect(getVaultReference(f.coreDb, 'vault_00000000-0000-7d1d-9a06-27e8a2468878')?.status).toBe(
      'active'
    );
    expect(f.backend.listReferences()[0]?.revoked).toBe(true);
  });

  it('refuses a symlink target before any Vault effect', async () => {
    const f = await fixture();
    const target = join(f.dataRoot, 'config', f.id);
    const outside = join(f.dataRoot, 'outside-provider.jsonc');
    const bytes = readFileSync(target);
    writeFileSync(outside, bytes);
    rmSync(target);
    symlinkSync(outside, target);
    const response = await f.app.request(
      ...operationRequest(
        'runtime.file-delete',
        {},
        {
          method: 'DELETE',
          headers: f.supplyHeaders,
          body: JSON.stringify({ id: f.id, kind: 'provider', expectedRevision: 'irrelevant' }),
        }
      )
    );
    expect(response.status).toBe(400);
    expect(readFileSync(outside)).toEqual(bytes);
    expect(f.backend.listReferences()[0]?.revoked).toBe(false);
  });
  it('refuses non-Provider and escaped file identities before effects', async () => {
    const f = await fixture();
    for (const id of ['server.jsonc', '../outside.provider.jsonc']) {
      const response = await f.app.request(
        ...operationRequest(
          'runtime.file-delete',
          {},
          {
            method: 'DELETE',
            headers: f.supplyHeaders,
            body: JSON.stringify({ id, kind: 'provider', expectedRevision: 'irrelevant' }),
          }
        )
      );
      expect(response.status).toBe(400);
      expect(f.backend.listReferences()[0]?.revoked).toBe(false);
      expect(existsSync(join(f.dataRoot, 'config', f.id))).toBe(true);
    }
  });
});
