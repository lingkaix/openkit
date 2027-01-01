import { randomUUID } from 'node:crypto';
import { createCoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { computeBootReadinessSnapshot, createBootId } from '../bootstrap/readiness.js';
import { composeCore } from '../composition/compose.js';
import { hydrateRuntimeConfigFromS2Storage } from '../config/config-operation-implementations.js';
import {
  readBootReleaseIdentity,
  SOURCE_BUILD_WORKER_IMAGE,
} from '../diagnostics/release-identity.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { PolicyInterception } from '../policy/interception.js';
import {
  createVaultProviderCredentialResolver,
  revokeVaultProviderCredential,
} from '../providers/vault-credential-resolver.js';
import { DEFAULT_FILE_RESERVE_BYTES } from '../storage/file-reserve.js';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import { ensureLayout, readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { openRuntimeConfig, reviewConfigWrite } from '../test-support/runtime-config.js';
import {
  createLocalWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import { VaultChangeUnknownError } from './vault-backend.js';
import { createVaultOperationImplementations } from './vault-operation-implementations.js';
import {
  createVaultReferenceOffMain,
  findVaultReferenceOffMain,
  readServerProviderKeyHeadOffMain,
} from './vault-storage.js';
import { createVaultUnlockState } from './vault-unlock-state.js';

const MASTER_KEY = Buffer.alloc(32, 0x42);

function providerApplyText(
  document: Record<string, unknown>,
  credentialSource: Record<string, unknown>
): string {
  return JSON.stringify({
    schemaVersion: document.schemaVersion,
    id: document.id,
    kind: document.kind,
    displayName: document.displayName,
    models: document.models,
    credentialSource,
    ...(document.vendor !== undefined ? { vendor: document.vendor } : {}),
    ...(document.category !== undefined ? { category: document.category } : {}),
    ...(document.baseUrl !== undefined ? { baseUrl: document.baseUrl } : {}),
    ...(document.defaultModel !== undefined ? { defaultModel: document.defaultModel } : {}),
    ...(document.modelMetadata !== undefined ? { modelMetadata: document.modelMetadata } : {}),
    ...(document.requiredFeatures !== undefined
      ? { requiredFeatures: document.requiredFeatures }
      : {}),
    ...(document.extensions !== undefined ? { extensions: document.extensions } : {}),
  });
}

const OPENAI_PROVIDER_KEY = {
  scopeKind: 'server' as const,
  ownerId: 'server',
  kind: 'provider' as const,
  instanceId: 'openai',
};

describe('removed provider API-key reference refusal and hot-swap recovery', () => {
  let fixture: WorkspaceFixture;
  let vault: ReturnType<typeof createVaultUnlockState>;
  let context: AdmittedOperationContext;

  beforeEach(async () => {
    fixture = await createLocalWorkspaceFixture();
    const userId = fixture.memberIds[0]!;
    ensureLayout(fixture.dataRoot);
    vault = createVaultUnlockState({ dataRoot: fixture.dataRoot });
    await vault.unlock({ masterKey: MASTER_KEY });
    context = {
      kind: 'public',
      modelRole: null,
      actor: { kind: 'local', userId },
      actorRef: { kind: 'user', id: userId },
      caller: { kind: 'user', userId, isDeploymentAdministrator: true },
      scope: { kind: 'workspace', workspaceId: fixture.workspaceId },
    };
  });

  afterEach(async () => {
    await shutdownFileWorker();
    await fixture.close();
  });

  async function setup(afterRevocation?: () => Promise<void>) {
    const { dataRoot } = fixture;
    const userId = fixture.memberIds[0]!;
    const runtimeConfigManager = await openRuntimeConfig({
      dataRoot,
      mode: 'local',
    });
    const bootId = createBootId();
    const stopping = new AbortController();
    const composition = composeCore(
      {
        dataRoot,
        deploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
        mode: 'local',
        bootId,
        releaseIdentity: readBootReleaseIdentity().build,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
        runtimeConfig: runtimeConfigManager,
        vault,
        fileAdmission: new FileStorageAdmission(dataRoot, () => BigInt(DEFAULT_FILE_RESERVE_BYTES)),
        readiness: () => computeBootReadinessSnapshot({ bootId }),
        listenerPosture: () => ({
          app: {
            bindHost: '127.0.0.1',
            port: 0,
            loopback: true,
            tlsEnabled: false,
            certificateNotAfter: null,
          },
          nanoHost: null,
        }),
        shutdown: stopping.signal,
      },
      {}
    );
    for (const mod of composition.modules) await mod.recover?.();
    const app = createApp({ composition, localUserId: userId });
    const client = createCoreClient({
      baseUrl: 'http://localhost',
      fetch: async (input, init) => app.fetch(new Request(input, init)),
    });
    const operations = () =>
      createVaultOperationImplementations({
        runtimeConfigManager,
        coreDb: { dataRoot },
        dataRoot,
        vaultUnlockState: vault,
        policyInterception: new PolicyInterception(),
        stopWorkersOf: async (ids) => new Map(ids.map((id) => [id, 'proved' as const])),
        closeMcpCredentialGrants: async () => {},
      });

    const providerRead = await client.operations['config.read']({ key: OPENAI_PROVIDER_KEY });
    const originalSecretRef = (await readServerProviderKeyHeadOffMain(dataRoot, 'openai'))
      ?.secretRef;
    expect(originalSecretRef).toBeTruthy();
    const originalProfile = { secretRef: originalSecretRef! };
    const backend = vault.backend();
    const erase = backend.erase.bind(backend);
    if (afterRevocation) {
      vi.spyOn(backend, 'erase').mockImplementation(async (input) => {
        const erased = await erase(input);
        await afterRevocation();
        return erased;
      });
    }

    const applyProvider = async (document: Record<string, unknown>, reason: string) => {
      const current = await client.operations['config.read']({ key: OPENAI_PROVIDER_KEY });
      return client.operations['config.apply'](
        await reviewConfigWrite(client.operations, {
          key: OPENAI_PROVIDER_KEY,
          expectedReadSet: current.readSet,
          text: providerApplyText(document, document.credentialSource as Record<string, unknown>),
          remove: false,
          reason,
          requestId: randomUUID(),
        })
      );
    };
    const createUnusedProviderKey = async () => {
      const referenceId = allocateEntityId('vault');
      await vault.backend().store(
        {
          referenceId,
          metadata: { ownerScope: 'server' },
          material: 'unused-replacement-key',
        },
        async (_version, sealed) => {
          const created = await createVaultReferenceOffMain(dataRoot, {
            referenceId,
            actor: context.actorRef,
            ownerScope: 'server',
            displayName: 'Provider API key',
            secretKind: 'provider-api-key',
            sealed,
          });
          return created.reference;
        }
      );
      return `vault://${referenceId}`;
    };
    const pointAt = async (secretRef: string | undefined) => {
      const current = await client.operations['config.read']({ key: OPENAI_PROVIDER_KEY });
      const document = { ...(current.document as Record<string, unknown>) };
      document.credentialSource = secretRef ? { kind: 'vault-key', secretRef } : { kind: 'none' };
      await applyProvider(document, 'Rebind the openai provider credential.');
    };
    const remove = async () => {
      const current = await client.operations['config.read']({ key: OPENAI_PROVIDER_KEY });
      await client.operations['config.apply'](
        await reviewConfigWrite(client.operations, {
          key: OPENAI_PROVIDER_KEY,
          expectedReadSet: current.readSet,
          text: null,
          remove: true,
          reason: 'Remove the openai provider.',
          requestId: randomUUID(),
          ...(current.providerKeyBinding
            ? { expectedProviderKey: current.providerKeyBinding }
            : {}),
        })
      );
    };

    return {
      dataRoot,
      vaultOps: operations(),
      operations,
      originalProfile,
      runtimeConfigManager,
      providerRead,
      client,
      pointAt,
      createUnusedProviderKey,
      remove,
      stop: async () => {
        vi.restoreAllMocks();
        stopping.abort();
        for (const mod of [...composition.modules].reverse()) await mod.stop?.();
      },
    };
  }

  it.each(['first save', 'retry after an unknown result'])(
    'leaves both secrets unchanged after a provider switches references before the %s',
    async (attempt) => {
      const { dataRoot, vaultOps, originalProfile, pointAt, createUnusedProviderKey, stop } =
        await setup();
      try {
        const save = (expectedSecretRef: string | null, apiKey: string) => {
          const request = { providerId: 'openai', expectedSecretRef, apiKey };
          return vaultOps['vault.provider-api-key-set'](request, context);
        };
        const resolve = createVaultProviderCredentialResolver({
          coreDb: { dataRoot },
          vaultBackend: () => vault.backend(),
        });
        const original = originalProfile.secretRef;
        const replacement = await createUnusedProviderKey();
        await save(original, 'original-value');
        await pointAt(replacement);
        if (attempt === 'retry after an unknown result') {
          await save(replacement, 'submitted-value');
        }
        const state = () =>
          Promise.all(
            [original, replacement].map((ref) =>
              findVaultReferenceOffMain(dataRoot, ref.slice('vault://'.length))
            )
          );
        const before = await state();
        await pointAt(original);
        await expect(save(replacement, 'submitted-value')).rejects.toMatchObject({
          status: 409,
          code: 'provider_api_key_reference_changed',
          message:
            'The secret reference for provider "openai" changed. Reload the provider before saving the API key.',
        });
        await expect(save(null, 'submitted-value')).rejects.toMatchObject({
          status: 409,
          code: 'provider_api_key_reference_changed',
        });
        expect(await state()).toEqual(before);
        expect(await resolve(original)).toBe('original-value');
        if (attempt === 'retry after an unknown result') {
          expect(await resolve(replacement)).toBe('submitted-value');
        }
      } finally {
        await stop();
      }
    }
  );

  it('admits only one concurrent save across two callers of the same provider', async () => {
    const { dataRoot, operations, originalProfile, stop } = await setup();
    try {
      const expectedSecretRef = originalProfile.secretRef;
      const write = (apiKey: string) =>
        operations()['vault.provider-api-key-set'](
          { providerId: 'openai', expectedSecretRef, apiKey },
          { ...context }
        );
      await write('initial');
      const first = write('one');
      await expect(write('two')).rejects.toMatchObject({
        status: 409,
        code: 'provider_api_key_update_active',
      });
      await expect(first).resolves.toEqual({ configured: true, providerId: 'openai' });
      const resolve = createVaultProviderCredentialResolver({
        coreDb: { dataRoot },
        vaultBackend: () => vault.backend(),
      });
      expect(await resolve(expectedSecretRef)).toBe('one');
    } finally {
      await stop();
    }
  });

  async function removalFixture(afterRevocation?: () => Promise<void>) {
    const setupResult = await setup(afterRevocation);
    const expectedSecretRef = setupResult.originalProfile.secretRef;
    const save = () =>
      setupResult
        .operations()
        ['vault.provider-api-key-set'](
          { providerId: 'openai', expectedSecretRef, apiKey: 'fixture-value' },
          context
        );
    const resolve = createVaultProviderCredentialResolver({
      coreDb: { dataRoot: setupResult.dataRoot },
      vaultBackend: () => vault.backend(),
    });
    const read = () => setupResult.client.operations['config.read']({ key: OPENAI_PROVIDER_KEY });
    return {
      save,
      remove: setupResult.remove,
      read,
      providerRead: setupResult.providerRead,
      resolve: () => resolve(expectedSecretRef),
      stop: setupResult.stop,
    };
  }

  it('refuses removal during the first save and keeps the new key usable', async () => {
    const { save, remove, read, providerRead, resolve, stop } = await removalFixture();
    const backend = vault.backend();
    const store = backend.store.bind(backend);
    let competing: unknown;
    const pause = vi.spyOn(backend, 'store').mockImplementationOnce(async (input, commit) => {
      competing = await remove().catch((error: unknown) => error);
      return store(input, commit);
    });
    try {
      await save();
    } finally {
      pause.mockRestore();
    }
    try {
      expect(competing).toMatchObject({ status: 409, code: 'conflict' });
      expect((await read()).currentRevisionId).toBe(providerRead.currentRevisionId);
      expect(await resolve()).toBe('fixture-value');
    } finally {
      await stop();
    }
  });

  it('refuses a key save after revocation until the provider file has gone', async () => {
    let competing: unknown;
    const { save, remove, stop } = await removalFixture(async () => {
      competing = await save().catch((error: unknown) => error);
    });
    try {
      await save();
      await remove();
      expect(competing).toMatchObject({ status: 404, code: 'provider_not_found' });
      await expect(save()).rejects.toMatchObject({ status: 404, code: 'provider_not_found' });
    } finally {
      await stop();
    }
  });

  it('keeps the file on an unknown key outcome and completes the same removal on retry', async () => {
    let interrupted = false;
    const { save, remove, stop } = await removalFixture(async () => {
      if (!interrupted) {
        interrupted = true;
        throw new VaultChangeUnknownError({});
      }
    });
    try {
      await save();
      await remove();
      expect(await readServerProviderKeyHeadOffMain(fixture.dataRoot, 'openai')).toBeNull();
      await expect(save()).rejects.toMatchObject({ status: 404, code: 'provider_not_found' });
    } finally {
      await stop();
    }
  });

  it('treats null as an absent reference and never assigns one', async () => {
    const { vaultOps, originalProfile, pointAt, client, stop } = await setup();
    try {
      await pointAt(undefined);
      const save = (expectedSecretRef: string | null) =>
        vaultOps['vault.provider-api-key-set'](
          { providerId: 'openai', expectedSecretRef, apiKey: 'unused' },
          context
        );
      await expect(save(originalProfile.secretRef)).rejects.toMatchObject({
        status: 409,
        code: 'provider_api_key_reference_changed',
      });
      await expect(save(null)).rejects.toMatchObject({
        status: 400,
        code: 'provider_api_key_not_supported',
        message: expect.stringMatching(/config\.apply/i),
      });
      const after = await client.operations['config.read']({ key: OPENAI_PROVIDER_KEY });
      expect((after.document as { credentialSource?: { kind?: string } }).credentialSource).toEqual(
        {
          kind: 'none',
        }
      );

      const localKey = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'provider' as const,
        instanceId: 'local_no_key',
      };
      const localBefore = await client.operations['config.read']({ key: localKey });
      await client.operations['config.apply'](
        await reviewConfigWrite(client.operations, {
          key: localKey,
          expectedReadSet: localBefore.readSet,
          text: JSON.stringify({
            schemaVersion: 2,
            id: 'local_no_key',
            kind: 'local',
            displayName: 'Local No Key',
            models: ['local-chat'],
            credentialSource: { kind: 'none' },
          }),
          remove: false,
          reason: 'Create keyless local provider to verify no first-key guidance',
          requestId: randomUUID(),
        })
      );
      await expect(
        vaultOps['vault.provider-api-key-set'](
          { providerId: 'local_no_key', expectedSecretRef: null, apiKey: 'unused' },
          context
        )
      ).rejects.toMatchObject({
        status: 400,
        code: 'provider_api_key_not_supported',
        message: expect.not.stringMatching(/config\.apply/i),
      });
    } finally {
      await stop();
    }
  });

  it('refuses reusing a removed provider key reference and hot-swaps after assigning a fresh secretRef', async () => {
    const {
      dataRoot,
      vaultOps,
      originalProfile,
      runtimeConfigManager,
      pointAt,
      createUnusedProviderKey,
      stop,
    } = await setup();
    try {
      await expect(
        vaultOps['vault.provider-api-key-set'](
          {
            providerId: 'openai',
            expectedSecretRef: originalProfile.secretRef,
            apiKey: 'synthetic-initial-key-value',
          },
          context
        )
      ).resolves.toEqual({ configured: true, providerId: 'openai' });

      const oldReferenceId = originalProfile.secretRef.slice('vault://'.length);

      await revokeVaultProviderCredential(
        { coreDb: { dataRoot }, vaultBackend: () => vault.backend() },
        originalProfile.secretRef,
        context.actorRef
      );
      const revokedRef = await findVaultReferenceOffMain(dataRoot, oldReferenceId);
      expect(revokedRef?.status).toBe('revoked');

      await expect(
        vaultOps['vault.provider-api-key-set'](
          {
            providerId: 'openai',
            expectedSecretRef: originalProfile.secretRef,
            apiKey: 'synthetic-second-key-value',
          },
          context
        )
      ).rejects.toMatchObject({
        code: 'provider_api_key_reference_removed',
        status: 409,
      });
      const stillRevoked = await findVaultReferenceOffMain(dataRoot, oldReferenceId);
      expect(stillRevoked?.status).toBe('revoked');

      const newRef = await createUnusedProviderKey();
      await pointAt(newRef);

      await expect(
        vaultOps['vault.provider-api-key-set'](
          { providerId: 'openai', expectedSecretRef: newRef, apiKey: 'synthetic-fresh-key-value' },
          context
        )
      ).resolves.toEqual({ configured: true, providerId: 'openai' });

      await hydrateRuntimeConfigFromS2Storage(dataRoot, runtimeConfigManager);
      const reloadedProfile = runtimeConfigManager.current().providerRegistry.get('openai');
      expect(reloadedProfile?.secretRef).toBe(newRef);

      const resolveCredential = createVaultProviderCredentialResolver({
        coreDb: { dataRoot },
        vaultBackend: () => vault.backend(),
      });
      expect(await resolveCredential(newRef)).toBe('synthetic-fresh-key-value');
      await expect(resolveCredential(originalProfile.secretRef)).rejects.toThrow(
        /Vault reference is revoked/i
      );
    } finally {
      await stop();
    }
  });
});
