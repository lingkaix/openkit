// openkit-test-platform: posix
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { isMainThread } from 'node:worker_threads';
import type { BootReadinessSnapshot } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeCurrentReadiness } from '../bootstrap/readiness.js';
import { createAppUpdateModule } from '../composition/app-update.js';
import { createInFlightMutatingCommandCounter } from '../composition/compose.js';
import type { CoreServices } from '../composition/core-module.js';
import { createDiagnosticsModule } from '../composition/diagnostics.js';
import { createGatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { createOperationEngine } from '../operation-invocation.js';
import { storeSecret } from '../test-support/vault-files.js';
import { createEncryptedFileVaultBackend } from '../vault/vault-encrypted-file-backend.js';
import { createVaultReferenceOffMain } from '../vault/vault-storage.js';
import { createVaultUnlockState, vaultStoreDir } from '../vault/vault-unlock-state.js';
import { CORE_CALLER } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

const TIME = '2026-12-22T00:00:00.000Z';

const READY_BOOT_BASE: BootReadinessSnapshot = {
  bootId: 'boot_11111111-1111-4111-8111-111111111111',
  acceptingProductWork: true,
  overall: 'ready',
  subsystems: {
    config: { state: 'ready', reasons: [] },
    storage: { state: 'ready', reasons: [] },
    policy: { state: 'ready', reasons: [] },
    vault: { state: 'ready', reasons: [] },
    scheduler: { state: 'ready', reasons: [] },
    llmGateway: { state: 'ready', reasons: [] },
    knowledgeIndex: { state: 'ready', reasons: [] },
  },
};

function writeConfiguredProviderAndAgentTree(
  dataRoot: string,
  options: {
    readonly vaultRefId: string;
    readonly allowedLogicalModelIds?: 'all' | readonly string[];
  }
): void {
  mkdirSync(join(dataRoot, 'config', 'providers'), { recursive: true });
  mkdirSync(join(dataRoot, 'config', 'agents'), { recursive: true });

  writeFileSync(
    join(dataRoot, 'config', 'providers', 'vault-api.provider.jsonc'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        id: 'vault-api',
        displayName: 'Vault API',
        kind: 'llm-gateway',
        vendor: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        secretRef: `vault://${options.vaultRefId}`,
        models: ['gpt-5'],
        modelMetadata: { 'gpt-5': { limit: { context: 128_000, output: 16_000 } } },
      },
      null,
      2
    )}\n`
  );

  writeFileSync(
    join(dataRoot, 'config', 'providers', 'codex-sub.provider.jsonc'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        id: 'codex-sub',
        displayName: 'Codex Subscription',
        kind: 'oauth',
        vendor: 'openai-codex',
        models: ['gpt-5-codex'],
        modelMetadata: { 'gpt-5-codex': { limit: { context: 128_000, output: 16_000 } } },
        extensions: {
          openkit: {
            subscriptionAccount: {
              accountSlotId: 'primary',
            },
          },
        },
      },
      null,
      2
    )}\n`
  );

  writeFileSync(
    join(dataRoot, 'config', 'gateway.jsonc'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        enabled: true,
        defaultLogicalModelId: 'vault-smart',
        requiredFeatures: ['gateway.routing.v1'],
        logicalModels: [
          {
            id: 'vault-smart',
            displayName: 'Vault Smart',
            contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
            routes: [
              {
                id: 'vault-primary',
                providerProfileId: 'vault-api',
                providerModel: 'gpt-5',
              },
            ],
          },
          {
            id: 'codex-smart',
            displayName: 'Codex Smart',
            contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
            routes: [
              {
                id: 'codex-primary',
                providerProfileId: 'codex-sub',
                providerModel: 'gpt-5-codex',
              },
            ],
          },
        ],
      },
      null,
      2
    )}\n`
  );

  writeFileSync(
    join(dataRoot, 'config', 'agents', 'default.agent.jsonc'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        id: 'default',
        displayName: 'Default Worker',
        requiredFeatures: [],
        runtime: {
          kind: 'codex',
          adapter: 'codex',
          version: '0.169.0',
          image: {
            kind: 'reference',
            ref: 'openkit/worker-runtimes:dev',
            pullPolicy: 'if-not-present',
          },
          binaries: [
            { id: 'node', path: '/usr/local/bin/node' },
            { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
            { id: 'git', path: '/usr/bin/git' },
          ],
        },
        models: {
          preferredLogicalModelId: 'vault-smart',
          allowedLogicalModelIds: options.allowedLogicalModelIds ?? 'all',
        },
        profiles: [{ id: 'default' }],
        defaultProfileId: 'default',
        skills: [],
        mcp: [],
        workspace: { root: '.' },
        sandbox: { filesystem: [], network: [] },
      },
      null,
      2
    )}\n`
  );
}

describe('Diagnostics internal placement and live-count checks', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
    while (fixtures.length > 0) {
      await fixtures.pop()?.close();
    }
  });

  it('places all Vault and subscription inventory reads, parsing, and authentication in the off-Main file worker while keeping live supply checks accurate', async () => {
    expect(isMainThread).toBe(true);

    const adminId = allocateEntityId('usr');
    const fixture = createStorageFixture([adminId]);
    fixtures.push(fixture);
    fixture.core
      .prepare(
        `INSERT INTO users (id, display_name, email, status) VALUES (?, 'Admin', ?, 'active')`
      )
      .run(adminId, `${adminId}@example.test`);

    const vaultRefId = allocateEntityId('vault');
    writeConfiguredProviderAndAgentTree(fixture.dataRoot, {
      vaultRefId,
      allowedLogicalModelIds: ['vault-smart', 'codex-smart'],
    });

    const storeDir = vaultStoreDir(fixture.dataRoot);
    const masterKey = randomBytes(32);
    const subVaultRefId = allocateEntityId('vault');
    const backend = createEncryptedFileVaultBackend({ storeDir, masterKey });
    storeSecret(backend, {
      referenceId: vaultRefId,
      material: 'fixture-off-main-diagnostics-key',
      metadata: { ownerScope: 'server' },
    });
    storeSecret(backend, {
      referenceId: subVaultRefId,
      material: JSON.stringify({
        access: 'tok-access',
        refresh: 'tok-refresh',
        expires: 4_102_444_800_000,
      }),
      metadata: {
        ownerScope: 'server',
        providerSubscriptionAccount: {
          subscriptionProviderId: 'openai-codex',
          accountSlotId: 'primary',
        },
      },
    });
    for (const [referenceId, secretKind] of [
      [vaultRefId, 'provider-api-key'],
      [subVaultRefId, 'provider-subscription-oauth'],
    ] as const)
      await createVaultReferenceOffMain(fixture.dataRoot, {
        referenceId,
        ownerScope: 'server',
        displayName: 'A secret of the Server',
        secretKind,
        backendKind: 'encrypted-file',
        backendLocator: `encrypted-file://server/vault/${referenceId}`,
      });
    const subAccountDir = join(
      fixture.dataRoot,
      'server',
      'files',
      'provider-subscriptions',
      'openai-codex',
      'accounts',
      'primary'
    );
    mkdirSync(subAccountDir, { recursive: true });
    const subAccountPath = join(subAccountDir, 'account.json');
    writeFileSync(
      subAccountPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          subscriptionProviderId: 'openai-codex',
          accountSlotId: 'primary',
          status: 'logged_in',
          vaultReferenceId: subVaultRefId,
          createdAt: TIME,
          updatedAt: TIME,
        },
        null,
        2
      )}\n`
    );
    const vault = createVaultUnlockState({
      backendKind: 'encrypted-file',
      dataRoot: fixture.dataRoot,
    });
    await vault.unlock({ masterKey });

    const runtimeConfig = createRuntimeConfigManager({ dataRoot: fixture.dataRoot });
    const counter = createInFlightMutatingCommandCounter();
    const baseServices = {
      dataRoot: fixture.dataRoot,
      mode: 'server' as const,
      bootId: READY_BOOT_BASE.bootId,
      releaseIdentity: {
        releaseTag: null,
        sourceCommit: 'a'.repeat(40),
      },
      runtimeConfig,
      vault,
      readInFlightCommandCount: counter.readCount,
      readiness: () =>
        computeCurrentReadiness({
          snapshot: READY_BOOT_BASE,
          vaultHealth: vault.backend().health().state,
          llmGatewayAvailable: gateway.facts?.modelsAvailable?.() ?? false,
          dataRoot: fixture.dataRoot,
        }),
    } as unknown as CoreServices;

    const gateway = createGatewayModule(baseServices);
    const appUpdate = createAppUpdateModule(baseServices);
    const hosts = {
      readNanoHostTargetAsync: async () => ({ state: 'missing' as const }),
    } as unknown as HostsCoreModule;
    const diagnostics = createDiagnosticsModule(baseServices, gateway, hosts, appUpdate);

    // Warm up both the SQLite storage worker and shared file worker once (already-started server).
    await appUpdate.observePreflight({ caller: CORE_CALLER });
    await gateway.observeSupply();

    const cjsRequire = createRequire(import.meta.url);
    const cjsFs = cjsRequire('node:fs') as typeof import('node:fs');
    const cjsFsPromises = cjsRequire('node:fs/promises') as typeof import('node:fs/promises');
    const syncNames = [
      'lstatSync',
      'statSync',
      'readdirSync',
      'readFileSync',
      'openSync',
      'existsSync',
      'realpathSync',
    ] as const;
    const asyncNames = ['lstat', 'stat', 'readdir', 'readFile', 'open', 'realpath'] as const;
    const syncSpies = syncNames.map((name) => vi.spyOn(cjsFs, name));
    const asyncSpies = asyncNames.map((name) => vi.spyOn(cjsFsPromises, name));

    let mainThreadStorageJsonParses = 0;
    const originalJsonParse = JSON.parse;
    const jsonParseSpy = vi.spyOn(JSON, 'parse').mockImplementation((...args) => {
      const stack = new Error().stack ?? '';
      if (
        isMainThread &&
        (stack.includes('vault-encrypted-file-store') ||
          stack.includes('vault-encrypted-file-backend') ||
          stack.includes('provider-subscription-account'))
      ) {
        mainThreadStorageJsonParses += 1;
      }
      return originalJsonParse(...args);
    });
    syncBuiltinESMExports();

    const ctx = {
      kind: 'public' as const,
      actor: { kind: 'local' as const, userId: adminId },
      actorRef: { kind: 'user' as const, id: adminId },
      caller: { kind: 'user' as const, userId: adminId, isDeploymentAdministrator: true },
      delivery: 'human' as const,
      scope: { kind: 'server' as const },
    };

    try {
      const appDiag = await diagnostics.operations!['diagnostics.app']!({}, ctx as never);
      const setupDiag = await diagnostics.operations!['diagnostics.setup']!({}, ctx as never);

      expect(appDiag.boot.subsystems.llmGateway.state).toBe('ready');
      expect(
        appDiag.gateway?.models.find((m) => m.id === 'vault-smart')?.routes?.[0]
      ).toMatchObject({
        providerProfileId: 'vault-api',
        available: true,
      });
      expect(
        appDiag.gateway?.models.find((m) => m.id === 'codex-smart')?.routes?.[0]
      ).toMatchObject({
        providerProfileId: 'codex-sub',
        available: true,
      });
      expect(setupDiag.agents.find((a) => a.id === 'default')?.readiness.status).toBe('ready');

      expect(mainThreadStorageJsonParses).toBe(0);
      for (const [index, name] of syncNames.entries()) {
        expect(syncSpies[index]?.mock.calls, `unexpected sync fs call on Main: ${name}`).toEqual(
          []
        );
      }
      for (const [index, name] of asyncNames.entries()) {
        expect(asyncSpies[index]?.mock.calls, `unexpected async fs call on Main: ${name}`).toEqual(
          []
        );
      }
    } finally {
      jsonParseSpy.mockRestore();
      for (const spy of syncSpies) spy.mockRestore();
      for (const spy of asyncSpies) spy.mockRestore();
      syncBuiltinESMExports();
    }

    try {
      // Live integrity check: a hand-edited subscription account file must report integrity failure.
      writeFileSync(subAccountPath, '{"broken":true}\n');
      const damagedDiag = await diagnostics.operations!['diagnostics.app']!({}, ctx as never);
      expect(
        damagedDiag.gateway?.models.find((m) => m.id === 'codex-smart')?.routes?.[0]
      ).toMatchObject({
        providerProfileId: 'codex-sub',
        available: false,
        unavailableReason: 'subscription_account_integrity_unavailable',
      });
      expect(
        damagedDiag.gateway?.models.find((m) => m.id === 'vault-smart')?.routes?.[0]
      ).toMatchObject({
        providerProfileId: 'vault-api',
        available: true,
      });

      // Live lock check: locking Vault immediately fails closed for both models.
      vault.lock();
      const lockedDiag = await diagnostics.operations!['diagnostics.app']!({}, ctx as never);
      expect(lockedDiag.boot.subsystems.llmGateway.state).toBe('degraded');
      expect(
        lockedDiag.gateway?.models.find((m) => m.id === 'vault-smart')?.routes?.[0]
      ).toMatchObject({
        providerProfileId: 'vault-api',
        available: false,
        unavailableReason: 'provider_api_key_missing',
      });
      expect(
        lockedDiag.gateway?.models.find((m) => m.id === 'codex-smart')?.routes?.[0]
      ).toMatchObject({
        providerProfileId: 'codex-sub',
        available: false,
        unavailableReason: 'subscription_vault_unavailable',
      });
    } finally {
      await gateway.stop?.();
    }
  });

  it('projects busy maintenanceSafety in diagnostics.app while an unrelated admitted command is held open through the shared Entry counter', async () => {
    const adminId = allocateEntityId('usr');
    const fixture = createStorageFixture([adminId]);
    fixtures.push(fixture);
    fixture.core
      .prepare(
        `INSERT INTO users (id, display_name, email, status) VALUES (?, 'Admin', ?, 'active')`
      )
      .run(adminId, `${adminId}@example.test`);

    const runtimeConfig = createRuntimeConfigManager({ dataRoot: fixture.dataRoot });
    const vault = createVaultUnlockState({
      backendKind: 'encrypted-file',
      dataRoot: fixture.dataRoot,
    });
    const counter = createInFlightMutatingCommandCounter();
    const baseServices = {
      dataRoot: fixture.dataRoot,
      mode: 'server' as const,
      bootId: READY_BOOT_BASE.bootId,
      releaseIdentity: {
        releaseTag: null,
        sourceCommit: 'a'.repeat(40),
      },
      runtimeConfig,
      vault,
      readInFlightCommandCount: counter.readCount,
      readiness: () =>
        computeCurrentReadiness({
          snapshot: READY_BOOT_BASE,
          vaultHealth: vault.backend().health().state,
          llmGatewayAvailable: gateway.facts?.modelsAvailable?.() ?? false,
          dataRoot: fixture.dataRoot,
        }),
    } as unknown as CoreServices;

    const gateway = createGatewayModule(baseServices);
    const appUpdate = createAppUpdateModule(baseServices);
    const hosts = {
      readNanoHostTargetAsync: async () => ({ state: 'missing' as const }),
    } as unknown as HostsCoreModule;
    const diagnostics = createDiagnosticsModule(baseServices, gateway, hosts, appUpdate);

    let enteredExport!: () => void;
    const exportEntered = new Promise<void>((resolve) => {
      enteredExport = resolve;
    });
    let releaseExport!: () => void;
    const exportGate = new Promise<void>((resolve) => {
      releaseExport = resolve;
    });

    const engine = createOperationEngine(
      {
        ...appUpdate.operations,
        ...diagnostics.operations,
        'workspace.export': async () => {
          enteredExport();
          await exportGate;
          return {
            exportId: 'exp_1',
            workspaceId: fixture.workspaceId,
            archiveDigest: `sha256:${'a'.repeat(64)}`,
            byteLength: 0,
            createdAt: TIME,
          } as never;
        },
      },
      {
        dataRoot: fixture.dataRoot,
        runtimeConfig,
        readers: {},
      },
      { trackMutating: counter.trackMutating }
    );

    const adminEntry = {
      kind: 'public' as const,
      actor: { kind: 'local' as const, userId: adminId },
      delivery: 'human' as const,
    };

    try {
      const heldExport = engine(
        'workspace.export',
        { workspaceId: fixture.workspaceId },
        adminEntry
      );
      await Promise.race([
        exportEntered,
        heldExport.then(
          () => {
            throw new Error('heldExport finished before entering handler');
          },
          (error) => {
            throw error;
          }
        ),
      ]);

      const busyDiag = await engine('diagnostics.app', {}, adminEntry);
      expect(busyDiag.readiness?.maintenanceSafety).toMatchObject({
        state: 'busy',
        observation: {
          state: 'busy',
          counts: {
            runningTurns: 0,
            pendingTurns: 0,
            queuedAdmissions: 0,
            openAttempts: 0,
            closingAttempts: 0,
            inFlightCommands: 1,
          },
        },
      });

      releaseExport();
      await heldExport.catch(() => undefined);

      const idleDiag = await engine('diagnostics.app', {}, adminEntry);
      expect(idleDiag.readiness?.maintenanceSafety).toMatchObject({
        state: 'idle',
        observation: {
          state: 'idle',
          counts: {
            inFlightCommands: 0,
          },
        },
      });
    } finally {
      releaseExport();
      await gateway.stop?.();
    }
  });
});
