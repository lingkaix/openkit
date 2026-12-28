import { allocateEntityId } from '@openkit/protocol';
import { applyEdits, modify, parse } from 'jsonc-parser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { PolicyInterception } from '../policy/interception.js';
import {
  createProviderCredentialConfigured,
  createVaultProviderCredentialResolver,
  revokeVaultProviderCredential,
} from '../providers/vault-credential-resolver.js';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import { ensureConfigTemplateSurface } from '../storage/fs-layout.js';
import {
  createLocalWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import { VaultChangeUnknownError } from './vault-backend.js';
import { createVaultOperationImplementations } from './vault-operation-implementations.js';
import { findVaultReferenceOffMain } from './vault-storage.js';
import { createVaultUnlockState } from './vault-unlock-state.js';

const MASTER_KEY = Buffer.alloc(32, 0x42);

describe('removed provider API-key reference refusal and hot-swap recovery', () => {
  let fixture: WorkspaceFixture;
  let vault: ReturnType<typeof createVaultUnlockState>;
  let context: AdmittedOperationContext;

  beforeEach(async () => {
    fixture = await createLocalWorkspaceFixture();
    const userId = fixture.memberIds[0]!;
    ensureConfigTemplateSurface(fixture.dataRoot);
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
    const providerCredentialConfigured = createProviderCredentialConfigured({
      coreDb: { dataRoot },
      vaultBackend: () => vault.backend(),
      fallback: () => null,
    });
    const runtimeConfigManager = createRuntimeConfigManager({
      dataRoot,
      providerCredentialConfigured,
    });
    const fileService = new RuntimeConfigFileService({
      dataRoot,
      runtimeConfigManager,
      readRuntimeConfigStatus: () => runtimeConfigManager.status(),
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      userId: fixture.memberIds[0]!,
      workspaceIds: [fixture.workspaceId],
      revokeProviderSecret: async (secretRef) => {
        await revokeVaultProviderCredential(
          { coreDb: { dataRoot }, vaultBackend: () => vault.backend() },
          secretRef,
          context.actorRef
        );
        await afterRevocation?.();
      },
    });
    const operations = () =>
      createVaultOperationImplementations({
        runtimeConfigManager,
        coreDb: { dataRoot },
        dataRoot,
        vaultUnlockState: vault,
        policyInterception: new PolicyInterception(),
        readRuntimePolicy: () => ({ schemaVersion: 1, statements: [] }),
        stopWorkersOf: async (ids) => new Map(ids.map((id) => [id, 'proved' as const])),
        closeMcpCredentialGrants: async () => {},
      });

    const listed = await fileService.listFilesAsync();
    let providerRead: Awaited<ReturnType<RuntimeConfigFileService['readFileAsync']>> | undefined;
    for (const entry of listed.files.filter((file) => file.kind === 'provider')) {
      const candidate = await fileService.readFileAsync(entry.id);
      if ((parse(candidate.content) as { id?: string }).id === 'openai') {
        providerRead = candidate;
        break;
      }
    }
    expect(providerRead).toBeDefined();
    const originalProfile = parse(providerRead!.content) as { secretRef: string };
    return {
      dataRoot,
      vaultOps: operations(),
      operations,
      originalProfile,
      fileService,
      runtimeConfigManager,
      providerRead: providerRead!,
    };
  }

  it.each(['first save', 'retry after an unknown result'])(
    'leaves both secrets unchanged after a provider switches references before the %s',
    async (attempt) => {
      const { dataRoot, vaultOps, originalProfile, fileService, providerRead } = await setup();
      const save = (expectedSecretRef: string | null, apiKey: string) => {
        const request = { providerId: 'openai', expectedSecretRef, apiKey };
        return vaultOps['vault.provider-api-key-set'](request, context);
      };
      const resolve = createVaultProviderCredentialResolver({
        coreDb: { dataRoot },
        vaultBackend: () => vault.backend(),
      });
      const original = originalProfile.secretRef;
      const replacement = `vault://${allocateEntityId('vault')}`;
      await save(original, 'original-value');
      const pointAt = async (ref: string) => {
        const { file, content } = await fileService.readFileAsync(providerRead.file.id);
        await fileService.updateFile({
          id: file.id,
          kind: 'provider',
          expectedRevision: file.revision!,
          content: applyEdits(content, modify(content, ['secretRef'], ref, {})),
        });
      };
      await pointAt(replacement);
      if (attempt === 'retry after an unknown result') {
        // The first write committed, but the caller did not receive its answer.
        await save(replacement, 'submitted-value');
      }
      const state = () =>
        Promise.all(
          [original, replacement].map((ref) =>
            findVaultReferenceOffMain(dataRoot, ref.slice('vault://'.length))
          )
        );
      const before = await state();
      // Another administrator rebinds after the last observation by the page.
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
    }
  );

  it('admits only one concurrent save across two callers of the same provider', async () => {
    const { dataRoot, operations, originalProfile } = await setup();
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
  });

  async function removalFixture(afterRevocation?: () => Promise<void>) {
    const { dataRoot, operations, originalProfile, fileService, providerRead } =
      await setup(afterRevocation);
    const expectedSecretRef = originalProfile.secretRef;
    const save = () =>
      operations()['vault.provider-api-key-set'](
        { providerId: 'openai', expectedSecretRef, apiKey: 'fixture-value' },
        context
      );
    const { id, revision } = providerRead.file;
    const remove = () =>
      fileService.deleteFile({ id, kind: 'provider', expectedRevision: revision! });
    const resolve = createVaultProviderCredentialResolver({
      coreDb: { dataRoot },
      vaultBackend: () => vault.backend(),
    });
    const read = () => fileService.readFileAsync(id);
    return { save, remove, read, providerRead, resolve: () => resolve(expectedSecretRef) };
  }

  // A-VLT-2 and runtime.file-delete. Before the first commit a busy key can still look absent.
  it('refuses removal during the first save and keeps the new key usable', async () => {
    const { save, remove, read, providerRead, resolve } = await removalFixture();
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
    expect(competing).toMatchObject({ status: 409, code: 'provider_api_key_update_active' });
    expect((await read()).content).toBe(providerRead.content);
    expect(await resolve()).toBe('fixture-value');
  });

  // A-VLT-2, A-VLT-7. Withdrawal and file removal are separate effects.
  it('refuses a key save after revocation until the provider file has gone', async () => {
    let competing: unknown;
    const { save, remove } = await removalFixture(async () => {
      competing = await save().catch((error: unknown) => error);
    });
    await save();
    await remove();
    expect(competing).toMatchObject({ status: 409, code: 'provider_api_key_update_active' });
    await expect(save()).rejects.toMatchObject({ status: 404, code: 'provider_not_found' });
  });

  it('keeps the file on an unknown key outcome and completes the same removal on retry', async () => {
    let interrupted = false;
    const { save, remove, read, providerRead } = await removalFixture(async () => {
      if (!interrupted) {
        interrupted = true;
        throw new VaultChangeUnknownError({});
      }
    });
    await save();
    await expect(remove()).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
    expect((await read()).content).toBe(providerRead.content);
    await remove();
    await expect(save()).rejects.toMatchObject({ status: 404, code: 'provider_not_found' });
  });

  it('treats null as an absent reference and never assigns one', async () => {
    const { fileService, providerRead, vaultOps, originalProfile } = await setup();
    const { file, content } = providerRead;
    const withoutReference = applyEdits(content, modify(content, ['secretRef'], undefined, {}));
    await fileService.updateFile({
      id: file.id,
      kind: 'provider',
      expectedRevision: file.revision!,
      content: withoutReference,
    });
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
    });
    expect(parse((await fileService.readFileAsync(file.id)).content).secretRef).toBeUndefined();
  });

  it('refuses reusing a removed provider key reference and hot-swaps after assigning a fresh secretRef', async () => {
    const { dataRoot, vaultOps, originalProfile, fileService, runtimeConfigManager, providerRead } =
      await setup();
    // 1. Store an initial provider API key for openai.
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

    // 2. Remove (revoke) the provider's Vault reference.
    await revokeVaultProviderCredential(
      { coreDb: { dataRoot }, vaultBackend: () => vault.backend() },
      originalProfile.secretRef,
      context.actorRef
    );
    const revokedRef = await findVaultReferenceOffMain(dataRoot, oldReferenceId);
    expect(revokedRef?.status).toBe('revoked');

    // 3. Re-submitting vault.provider-api-key-set fails closed with 409 provider_api_key_reference_removed
    //    and never reactivates the removed reference.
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

    // 4. Assign a brand-new vault:// reference in the provider file using exact CAS revision,
    //    store the new key, and hot-swap with runtime.reload({ mode: 'safe' }).
    const readBefore = await fileService.readFileAsync(providerRead.file.id);
    const newRef = `vault://${allocateEntityId('vault')}`;
    const updatedContent = applyEdits(
      readBefore.content,
      modify(readBefore.content, ['secretRef'], newRef, {
        formattingOptions: { insertSpaces: true, tabSize: 2 },
      })
    );
    await fileService.updateFile({
      id: readBefore.file.id,
      kind: 'provider',
      expectedRevision: readBefore.file.revision!,
      content: updatedContent,
    });

    await expect(
      vaultOps['vault.provider-api-key-set'](
        { providerId: 'openai', expectedSecretRef: newRef, apiKey: 'synthetic-fresh-key-value' },
        context
      )
    ).resolves.toEqual({ configured: true, providerId: 'openai' });

    const reloadResult = await runtimeConfigManager.reload({ mode: 'safe', dryRun: false });
    expect(reloadResult.status).toBe('applied');
    expect(reloadResult.plan.requiresRestart).toEqual([]);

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
  });
});
