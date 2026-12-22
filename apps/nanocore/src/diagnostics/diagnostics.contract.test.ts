// openkit-test-platform: posix
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import type { BootReadinessSnapshot } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { computeCurrentReadiness } from '../bootstrap/readiness.js';
import { createAppUpdateModule } from '../composition/app-update.js';
import { createInFlightMutatingCommandCounter } from '../composition/compose.js';
import type { CoreServices } from '../composition/core-module.js';
import { createDiagnosticsModule } from '../composition/diagnostics.js';
import { createGatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { createOperationEngine } from '../operation-invocation.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';
import { createEncryptedFileVaultBackend } from '../vault/vault-encrypted-file-backend.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';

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
    readonly includeSubscriptionModel: boolean;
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

  if (options.includeSubscriptionModel) {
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
  }

  writeFileSync(
    join(dataRoot, 'config', 'gateway.jsonc'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        enabled: true,
        defaultLogicalModelId: 'vault-smart',
        requiredFeatures: [],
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
          ...(options.includeSubscriptionModel
            ? [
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
              ]
            : []),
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

describe('Diagnostics contract (legacy:docs/specs/20260704-nanocore_bootstrap_readiness.md, legacy:docs/specs/20260910-app_update_delivery.md)', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
    while (fixtures.length > 0) {
      await fixtures.pop()?.close();
    }
  });

  afterAll(async () => {
    await disposeCores();
  });

  it('serves diagnostics.app and diagnostics.setup for administrators over HTTP and refuses non-administrators', async () => {
    const team = await seedTeam();
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    try {
      const { administrator, member } = team;

      const appDiag = ok(await core.call('diagnostics.app', {}, administrator.session));
      expect(appDiag.service).toBe('nanocore');
      expect(appDiag.boot.acceptingProductWork).toBe(true);
      expect(appDiag.readiness).toMatchObject({
        serviceAvailability: 'available',
        productWork: 'ready',
        update: { state: 'unconfigured', qualification: 'prepare-required' },
        maintenanceSafety: {
          state: 'idle',
          observation: {
            state: 'idle',
            counts: {
              runningTurns: 0,
              pendingTurns: 0,
              queuedAdmissions: 0,
              openAttempts: 0,
              closingAttempts: 0,
              inFlightCommands: 0,
            },
          },
        },
        executionHost: {
          state: 'unconfigured',
          observedAt: null,
          observationAgeMs: null,
          liveProbe: false,
          freshEmpty: null,
        },
      });
      expect(appDiag.gateway.status).toBe('ok');
      expect(appDiag.capabilities).toContain('core.stream.replay');
      expect(appDiag.process.nodeVersion).toBeTruthy();

      const setupDiag = ok(await core.call('diagnostics.setup', {}, administrator.session));
      expect(setupDiag.service).toBe('nanocore');
      expect(setupDiag.server.mode).toBe('server');
      expect(setupDiag.server.dataRoot).toBe('configured');
      expect(Array.isArray(setupDiag.providers)).toBe(true);
      expect(Array.isArray(setupDiag.agents)).toBe(true);

      const memberApp = await core.call('diagnostics.app', {}, member.session);
      expect(memberApp.status, memberApp.raw).toBe(403);
      expect(memberApp.body?.code).toBe('deployment_admin_required');

      const memberSetup = await core.call('diagnostics.setup', {}, member.session);
      expect(memberSetup.status, memberSetup.raw).toBe(403);
      expect(memberSetup.body?.code).toBe('deployment_admin_required');
    } finally {
      await core.stop();
    }
  });

  it('projects configured Vault-backed and subscription models and a referencing Agent over HTTP across diagnostics.app and diagnostics.setup (A1)', async () => {
    const team = await seedTeam();
    await placeVaultKey(team.dataRoot);
    const vaultRefId = allocateEntityId('vault');
    writeConfiguredProviderAndAgentTree(team.dataRoot, {
      vaultRefId,
      includeSubscriptionModel: true,
    });

    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    try {
      const { administrator } = team;

      // Before storing the Vault key, both configured routes report their exact unavailable reasons.
      const beforeApp = ok(await core.call('diagnostics.app', {}, administrator.session));
      expect(beforeApp.boot.subsystems.llmGateway.state).toBe('degraded');
      expect(beforeApp.gateway.models.find((m) => m.id === 'vault-smart')?.routes[0]).toMatchObject(
        {
          providerProfileId: 'vault-api',
          available: false,
          unavailableReason: 'provider_api_key_missing',
        }
      );
      expect(beforeApp.gateway.models.find((m) => m.id === 'codex-smart')?.routes[0]).toMatchObject(
        {
          providerProfileId: 'codex-sub',
          available: false,
          unavailableReason: 'subscription_account_absent',
        }
      );

      // Store the server Vault API key through the public operation; diagnostics must reflect live supply immediately.
      const operator = await openOperator(core, administrator);
      ok(
        await core.call(
          'vault.provider-api-key-set',
          { providerId: 'vault-api', apiKey: 'fixture-provider-api-key-value' },
          operator,
          randomUUID()
        )
      );

      const afterApp = ok(await core.call('diagnostics.app', {}, administrator.session));
      expect(afterApp.gateway.models.find((m) => m.id === 'vault-smart')?.routes[0]).toMatchObject({
        providerProfileId: 'vault-api',
        available: true,
      });
      expect(afterApp.gateway.models.find((m) => m.id === 'codex-smart')?.routes[0]).toMatchObject({
        providerProfileId: 'codex-sub',
        available: false,
        unavailableReason: 'subscription_account_absent',
      });

      const setupDiag = ok(await core.call('diagnostics.setup', {}, administrator.session));
      expect(setupDiag.providers.map((p) => p.id)).toEqual(
        expect.arrayContaining(['codex-sub', 'vault-api'])
      );
      const defaultAgent = setupDiag.agents.find((a) => a.id === 'default');
      expect(defaultAgent).toBeDefined();
      expect(defaultAgent?.readiness.status).toBe('ready');
    } finally {
      await core.stop();
    }
  });

  it('performs zero synchronous filesystem calls on the serving thread across boot, gateway, and setup projections for configured Vault and subscription models (A1)', async () => {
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
      includeSubscriptionModel: true,
      allowedLogicalModelIds: ['vault-smart', 'codex-smart'],
    });

    // Seed an unlocked encrypted-file Vault containing both a server API-key reference and a real
    // logged-in subscription account so observation must authenticate both Vault and account files.
    const storeDir = join(fixture.dataRoot, 'server', 'vault', 'encrypted-file');
    const masterKey = randomBytes(32);
    const subVaultRefId = allocateEntityId('vault');
    const backend = createEncryptedFileVaultBackend({ storeDir, masterKey });
    backend.store({
      referenceId: vaultRefId,
      material: 'fixture-off-main-diagnostics-key',
      metadata: { ownerScope: 'server' },
    });
    backend.store({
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
    writeFileSync(
      join(subAccountDir, 'account.json'),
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
    const vault = createVaultUnlockState({ backendKind: 'encrypted-file', storeDir });
    vault.unlock({ masterKey });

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

    // Warm up the storage worker once (simulating an already-started server).
    await appUpdate.observePreflight({ caller: CORE_CALLER });

    const cjsFs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
    const syncNames = [
      'lstatSync',
      'statSync',
      'readdirSync',
      'readFileSync',
      'openSync',
      'existsSync',
      'realpathSync',
    ] as const;
    const spies = syncNames.map((name) => vi.spyOn(cjsFs, name));
    syncBuiltinESMExports();
    try {
      const ctx = {
        kind: 'public' as const,
        actor: { kind: 'local' as const, userId: adminId },
        actorRef: { kind: 'user' as const, id: adminId },
        caller: { kind: 'user' as const, userId: adminId, isDeploymentAdministrator: true },
        delivery: 'human' as const,
        scope: { kind: 'server' as const },
      };

      const appDiag = await diagnostics.operations!['diagnostics.app']!({}, ctx as never);
      const setupDiag = await diagnostics.operations!['diagnostics.setup']!({}, ctx as never);

      expect(appDiag.boot.subsystems.llmGateway.state).toBe('ready');
      expect(appDiag.gateway.models.find((m) => m.id === 'vault-smart')?.routes[0]).toMatchObject({
        providerProfileId: 'vault-api',
        available: true,
      });
      expect(appDiag.gateway.models.find((m) => m.id === 'codex-smart')?.routes[0]).toMatchObject({
        providerProfileId: 'codex-sub',
        available: true,
      });
      expect(setupDiag.agents.find((a) => a.id === 'default')?.readiness.status).toBe('ready');

      for (const [index, name] of syncNames.entries()) {
        expect(spies[index]?.mock.calls, `unexpected sync fs call on Main: ${name}`).toEqual([]);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
      syncBuiltinESMExports();
      await gateway.stop?.();
    }
  });

  it('projects busy maintenanceSafety in diagnostics.app while an unrelated admitted command is held open through the shared Entry counter (A2)', async () => {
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
      storeDir: join(fixture.dataRoot, 'server', 'vault', 'encrypted-file'),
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
      expect(busyDiag.readiness.maintenanceSafety).toMatchObject({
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
      expect(idleDiag.readiness.maintenanceSafety).toMatchObject({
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
