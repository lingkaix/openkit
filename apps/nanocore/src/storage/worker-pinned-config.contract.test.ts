// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  AgentConfigV2Schema,
  type ConfigEntityKey,
  GatewayConfigSchema,
  ProviderConfigV2Schema,
  parseWorkspaceDataSourceCatalog,
  UserPreferencesConfigV1Schema,
  WorkspaceSettingsConfigV2Schema,
} from '@openkit/config-schema';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import { NativeEnvironmentRecordSchema } from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveAgentSetup } from '../agents/setup-resolver.js';
import type { CoreServices } from '../composition/core-module.js';
import { createExecutionModule } from '../composition/execution.js';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import {
  agentKindDescriptor,
  gatewayKindDescriptor,
  providerKindDescriptor,
  userPreferencesKindDescriptor,
  workspaceSettingsKindDescriptor,
} from '../config/config-kind-descriptors.js';
import { hydrateRuntimeConfigFromS2Storage } from '../config/config-operation-implementations.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import {
  initializeConfigRevisionInTx,
  publishConfigRevisionInTx,
  readTurnConfigRefsInTx,
} from '../config/config-spine-sql.js';
import * as configTurnContinuity from '../config/config-turn-continuity.js';
import { createRuntimeConfigManager, loadStartupBootAndConfig } from '../config/runtime-config.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { StoredWorkspaceV1Schema } from '../history/retained-work-metadata-v1.js';
import { workerInputId } from '../history/turn-command-operations.js';
import { getTurnMetadata, workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, endTurn, recordTurn } from '../history/work-history-writes.js';
import { admitWorkerImageEnvironmentOffMain } from '../hosts/nanohost-desired-objects-storage-ops.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { listExportableAgentEnvironmentPackageSnapshotsOffMain } from '../runtime/aep-snapshot-store.js';
import { mutateExecutionSandboxLifecycleOffMain } from '../runtime/execution-turn-storage-ops.js';
import { createWorkerHarnessBroker } from '../runtime/worker-harness-broker.js';
import { assertAdmittedSource, readWorkerSource } from '../runtime/worker-sources.js';
import {
  prepareWorkerStorageContributor,
  workerStorageLayoutDigest,
} from '../runtime/worker-storage-binding-records.js';
import { mutateWorkerStorageBindingOffMain } from '../runtime/worker-storage-binding-storage-ops.js';
import { createWorkerTurnRunner } from '../runtime/worker-turn-runner.js';
import { pinTurnConfigRefs } from '../turns/turn-admission.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import {
  WORKSPACE_REPOSITORY_EXTENSION,
  WORKSPACE_REPOSITORY_SOURCE,
  workspaceRepositorySource,
} from '../workspace/repository-source.js';
import { controlStoreFor } from './control-store.js';
import { commandInputHash } from './control-store-input.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { coreDbPath, serverStoragePath, userDbPath, workspaceGenerationPath } from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';
import {
  bringHostOnline,
  closeWorkerEnvironmentFixtures,
  SAMPLE_LAYOUT,
  STORE_ID,
  setupAdminFixture,
} from './test-support/worker-environment-fixture.js';

const IMAGE_DIGEST_A = `sha256:${'a'.repeat(64)}`;
const IMAGE_DIGEST_B = `sha256:${'b'.repeat(64)}`;
const AGENT_ID = 'worker-codex';

function wrapDbSql(db: Database.Database): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...params) as T | undefined,
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...params) as T[],
    run: (sql: string, ...params: unknown[]) => ({
      changes: db.prepare(sql).run(...params).changes,
    }),
  };
}

function makeAgentDoc(displayName: string, imageDigest: string) {
  return agentKindDescriptor.parseDocument(
    AgentConfigV2Schema.parse({
      schemaVersion: 2,
      id: AGENT_ID,
      displayName,
      models: {
        preferredLogicalModelId: 'fast',
        allowedLogicalModelIds: ['fast', 'deep'],
      },
      runtime: {
        adapter: 'codex',
        kind: 'codex',
        version: '0.114.0',
        binaries: [
          { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
          { id: 'node', path: '/usr/local/bin/node' },
        ],
        image: {
          kind: 'reference',
          ref: imageDigest,
          pullPolicy: 'never',
        },
      },
      skills: [],
      mcp: [],
      workspace: { root: '.' },
    }),
    { scopeKind: 'server', ownerId: 'server', kind: 'agent', instanceId: AGENT_ID }
  ).document;
}

async function admitImageDefaults(dataRoot: string, imageDigest: string): Promise<string> {
  const values = { IMAGE_TAG: imageDigest.slice(7, 15), NODE_ENV: 'test' };
  const canonical = JSON.stringify(values);
  const defaultsDigest = `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
  const inputDigest = commandInputHash(
    materializeRuntimeImage({ kind: 'reference', ref: imageDigest, pullPolicy: 'never' })
  );
  const authoredArtifactId = allocateEntityId('ar');
  const nh = new Database(serverStoragePath(dataRoot, 'nanohost'));
  try {
    nh.prepare(
      `INSERT INTO worker_image_settlements (
        request_id, operation, authored_artifact_id, authored_artifact_version,
        authored_content_digest, input_digest, outcome, image_digest, failure_code,
        native_environment_json, created_at, schema_version
      ) VALUES (?, 'image.acquire', ?, 1, ?, ?, 'success', ?, NULL, NULL, ?, 1)`
    ).run(
      randomUUID(),
      authoredArtifactId,
      defaultsDigest,
      inputDigest,
      imageDigest,
      '2026-12-28T11:00:00.000Z'
    );
  } finally {
    nh.close();
  }
  await admitWorkerImageEnvironmentOffMain(dataRoot, {
    candidate: {
      authoredArtifactId,
      authoredArtifactVersion: 1,
      authoredContentDigest: defaultsDigest,
      inputDigest,
    },
    environment: NativeEnvironmentRecordSchema.parse({
      imageDigest,
      defaultsDigest,
      values,
    }),
  });
  return defaultsDigest;
}

async function setupPinnedRunnerFixture(options?: { readonly hostInitiallyOnline?: boolean }) {
  const admin = await setupAdminFixture();
  const { fixture, adminUserId } = admin;
  const { dataRoot, workspaceId } = fixture;
  const deploymentId = allocateEntityId('dep');
  mkdirSync(join(dataRoot, 'server'), { recursive: true });
  mkdirSync(join(dataRoot, 'config'), { recursive: true });
  writeFileSync(
    join(dataRoot, 'server', 'layout.json'),
    JSON.stringify({ layoutVersion: 1, deploymentId })
  );
  writeFileSync(
    join(dataRoot, 'config', 'boot.jsonc'),
    JSON.stringify({ schemaVersion: 1, mode: 'local' })
  );

  // Seed valid StoredWorkspaceV1 row with authoritative name and initial Policies on Core & Workspace.
  const wsRow = StoredWorkspaceV1Schema.parse(
    writeRetainedV1({
      id: workspaceId,
      kind: 'general',
      name: 'Pinned Runner WS',
      createdAt: '2026-12-28T11:00:00.000Z',
      updatedAt: '2026-12-28T11:00:00.000Z',
    })
  );
  fixture.workspace
    .prepare(`UPDATE control_workspaces SET record_json = ? WHERE id = ?`)
    .run(JSON.stringify(wsRow), workspaceId);

  controlStoreFor(fixture.core).write((tx) => {
    ensureInitialPolicyRevisionInTx(tx, { kind: 'server' });
  });
  controlStoreFor(fixture.workspace).write((tx) => {
    ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId });
  });

  const coreSql = wrapDbSql(fixture.core);
  const wsSql = wrapDbSql(fixture.workspace);
  const agentKey: ConfigEntityKey = {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'agent',
    instanceId: AGENT_ID,
  };
  const providerKey: ConfigEntityKey = {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'provider',
    instanceId: 'openai',
  };
  const gatewayKey: ConfigEntityKey = {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'gateway',
    instanceId: 'default',
  };
  const wsSettingsKey: ConfigEntityKey = {
    scopeKind: 'workspace',
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
  const wsDataSourcesKey: ConfigEntityKey = {
    scopeKind: 'workspace',
    ownerId: workspaceId,
    kind: 'workspace.data-sources',
    instanceId: 'default',
  };

  const agentRevA = initializeConfigRevisionInTx(coreSql, agentKindDescriptor, {
    key: agentKey,
    origin: 'shipped-defaults',
    document: makeAgentDoc('Codex Rev A', IMAGE_DIGEST_A),
    auditEventId: allocateEntityId('aud'),
    publishedAt: '2026-12-28T11:00:00.000Z',
    targetGeneration: '1',
  });
  const providerRevA = initializeConfigRevisionInTx(coreSql, providerKindDescriptor, {
    key: providerKey,
    origin: 'shipped-defaults',
    document: providerKindDescriptor.parseDocument(
      ProviderConfigV2Schema.parse({
        schemaVersion: 2,
        id: 'openai',
        kind: 'direct',
        vendor: 'openai',
        displayName: 'OpenAI Rev A',
        baseUrl: 'https://api.openai.example/v1',
        models: ['gpt-5'],
        credentialSource: { kind: 'vault-key', secretRef: 'vault:openai-a' },
      }),
      providerKey
    ).document,
    auditEventId: allocateEntityId('aud'),
    publishedAt: '2026-12-28T11:00:00.000Z',
    targetGeneration: '1',
  });
  const gatewayRevA = initializeConfigRevisionInTx(coreSql, gatewayKindDescriptor, {
    key: gatewayKey,
    origin: 'shipped-defaults',
    document: gatewayKindDescriptor.parseDocument(
      GatewayConfigSchema.parse({
        schemaVersion: 1,
        requiredFeatures: ['gateway.routing.v1'],
        enabled: true,
        logicalModels: [
          {
            id: 'fast',
            displayName: 'Fast',
            contextManagement: [{ type: 'compaction', compactThreshold: 64_000 }],
            routes: [{ id: 'r1', providerProfileId: 'openai', providerModel: 'gpt-5' }],
          },
          {
            id: 'deep',
            displayName: 'Deep',
            contextManagement: [{ type: 'compaction', compactThreshold: 64_000 }],
            routes: [{ id: 'r2', providerProfileId: 'openai', providerModel: 'gpt-5' }],
          },
        ],
      }),
      gatewayKey
    ).document,
    auditEventId: allocateEntityId('aud'),
    publishedAt: '2026-12-28T11:00:00.000Z',
    targetGeneration: '1',
  });
  const wsRevA = initializeConfigRevisionInTx(wsSql, workspaceSettingsKindDescriptor, {
    key: wsSettingsKey,
    origin: 'shipped-defaults',
    document: workspaceSettingsKindDescriptor.parseDocument(
      WorkspaceSettingsConfigV2Schema.parse({
        schemaVersion: 2,
        defaultAgentId: AGENT_ID,
        agents: [],
        internalRoles: [],
        roots: [],
      }),
      wsSettingsKey
    ).document,
    auditEventId: allocateEntityId('aud'),
    publishedAt: '2026-12-28T11:00:00.000Z',
    targetGeneration: '1',
  });
  // Close direct main-thread handles before Storage Worker starts so clean shutdown/restart never contends.
  fixture.core.close();
  fixture.workspace.close();

  const defaultsDigestA = await admitImageDefaults(dataRoot, IMAGE_DIGEST_A);
  const defaultsDigestB = await admitImageDefaults(dataRoot, IMAGE_DIGEST_B);

  const targetId = allocateEntityId('host');
  const physicalEpoch = allocateEntityId('hepoch');
  await bringHostOnline(dataRoot, targetId, deploymentId, physicalEpoch, STORE_ID);

  let hostOnline = options?.hostInitiallyOnline ?? true;
  const readiness = {
    targetId,
    deploymentId,
    physicalEpoch,
    receiptStoreId: STORE_ID,
    connectionGeneration: 1,
    transportRevision: 5,
    readySince: new Date().toISOString(),
    maxSlots: 2,
    supportedFeatures: [],
  };

  const scope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
  const threadOwner = { kind: 'workspace' as const, workspaceId };

  async function startRunnerInstance() {
    const { initialSnapshot } = loadStartupBootAndConfig({ dataRoot });
    const runtimeConfig = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot,
      s2ConfigActive: true,
    });
    await hydrateRuntimeConfigFromS2Storage(dataRoot, runtimeConfig);
    const shutdown = new AbortController();

    const gateway = {
      dispatcher: {} as never,
      providerCredentialConfigured: () => true,
      observeSupply: async () => ({
        providerCredentialConfigured: () => true,
        subscriptionAccounts: undefined,
      }),
      workerMcpGateway: {
        listServersForWorkspace: async () => [],
      },
    } as unknown as GatewayModule;

    const broker = createWorkerHarnessBroker({
      dataRoot,
      gateway,
      runtimeConfig,
      readWorkerAdmission: async () => null,
      onRawOutputStop: async () => {},
    });

    const inspectedImages: string[] = [];
    const inspectImageSpy = vi.fn(async (input: { readonly imageDigest: string }) => {
      inspectedImages.push(input.imageDigest);
      return {
        imageDigest: input.imageDigest,
        layout: SAMPLE_LAYOUT,
        layoutDigest: workerStorageLayoutDigest(SAMPLE_LAYOUT),
        environmentDefaults: {
          defaultsDigest: input.imageDigest === IMAGE_DIGEST_A ? defaultsDigestA : defaultsDigestB,
          values: { NODE_ENV: 'test', IMAGE_TAG: input.imageDigest.slice(7, 15) },
        },
      };
    });

    const startSandboxSpy = vi.fn(async () => {
      throw new Error('Test stops after verifying launched imageDigest and source.');
    });

    const runner = createWorkerTurnRunner({
      dataRoot,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      hosts: {
        readCurrentReadiness: () => (hostOnline ? readiness : null),
        watchEpochEnd: () => () => {},
        objectExchange: {
          waitForSessionReady: async () => {},
          startSandboxObject: startSandboxSpy,
          stopSandboxObject: vi.fn(async () => {
            throw new Error('Test stops before Sandbox deletion.');
          }),
        },
      } as unknown as HostsCoreModule,
      gateway,
      runtimeConfig,
      runtimeEffects: {
        inspectImage: inspectImageSpy,
        inspectStorage: vi.fn(),
      },
      broker,
      vault: {} as never,
      shutdown: shutdown.signal,
    });

    await runner.recover();
    runner.start();

    return {
      runner,
      runtimeConfig,
      inspectImageSpy,
      inspectedImages,
      startSandboxSpy,
      stop: async () => {
        shutdown.abort();
        await runner.stop();
      },
    };
  }

  async function enqueuePinnedTurn(
    runner: Awaited<ReturnType<typeof startRunnerInstance>>['runner'],
    input: {
      readonly label: string;
      readonly refs: readonly {
        readonly key: ConfigEntityKey;
        readonly revisionId: string;
        readonly documentDigest: string;
      }[];
    }
  ) {
    const ts = new Date().toISOString();
    const threadId = (
      await createThread(scope, {
        id: allocateEntityId('th'),
        owner: threadOwner,
        name: input.label,
        preview: input.label,
        status: 'active',
        entryPath: 'conversation',
        visibility: 'workspace',
        createdAt: ts,
        updatedAt: ts,
      } as never)
    ).id;
    const turnId = allocateEntityId('tu');
    await createTurn(scope, {
      turn: {
        id: turnId,
        owner: threadOwner,
        threadId,
        triggerActor: { kind: 'user', id: adminUserId },
        agentId: AGENT_ID,
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: input.label,
      start: false,
      captureCoverage: { scope: 'server', value: 'on' },
    });
    await recordTurn(scope, turnId, {
      items: [
        {
          id: workerInputId(turnId),
          owner: threadOwner,
          threadId,
          turnId,
          type: 'user-message',
          status: 'completed',
          createdAt: ts,
          completedAt: ts,
          actor: { kind: 'user', id: adminUserId },
          text: input.label,
        } as never,
      ],
    });
    if (input.refs.length > 0) {
      await pinTurnConfigRefs(dataRoot, workspaceId, turnId, input.refs);
    }
    await runner.turnExecution.begin(
      { workspaceId, threadId, turnId },
      {
        requestId: randomUUID(),
        modelId: null,
        storageChoice: null,
        credential: null,
        serverAdminTokenId: null,
      }
    );
    return { threadId, turnId };
  }

  const baseRefsA = [
    { key: agentKey, revisionId: agentRevA.revisionId, documentDigest: agentRevA.documentDigest },
    {
      key: providerKey,
      revisionId: providerRevA.revisionId,
      documentDigest: providerRevA.documentDigest,
    },
    {
      key: gatewayKey,
      revisionId: gatewayRevA.revisionId,
      documentDigest: gatewayRevA.documentDigest,
    },
    { key: wsSettingsKey, revisionId: wsRevA.revisionId, documentDigest: wsRevA.documentDigest },
  ] as const;

  function publishAgentRevB() {
    const db = new Database(coreDbPath(dataRoot));
    try {
      return publishConfigRevisionInTx(wrapDbSql(db), agentKindDescriptor, {
        key: agentKey,
        expectedRevisionId: agentRevA.revisionId,
        document: makeAgentDoc('Codex Rev B', IMAGE_DIGEST_B),
        proposer: { kind: 'user', id: adminUserId },
        reason: 'Upgrade agent image A -> B',
        requestKey: `req_agent_b_${randomUUID()}`,
        inputHash: `sha256:${'3'.repeat(64)}`,
        decisionId: allocateEntityId('pd'),
        auditEventId: allocateEntityId('aud'),
        publishedAt: '2026-12-28T11:05:00.000Z',
        targetGeneration: '1',
      });
    } finally {
      db.close();
    }
  }

  function makeLaterWorkspaceRepositoryCatalogB() {
    return parseWorkspaceDataSourceCatalog({
      schemaVersion: 1,
      sources: [
        {
          id: WORKSPACE_REPOSITORY_SOURCE,
          kind: 'git',
          displayName: 'later-b',
          locator: {
            url: 'https://github.com/openkit/later-b.git',
            commit: 'c'.repeat(40),
          },
          access: 'read-write',
          sensitivity: 'public',
          allowedSlotKinds: ['worktree'],
          status: 'active',
          extensions: {
            [WORKSPACE_REPOSITORY_EXTENSION]: 1,
          },
        },
      ],
    });
  }

  function publishLaterUserPreferencesB() {
    const userPrefsKey: ConfigEntityKey = {
      scopeKind: 'user',
      ownerId: adminUserId,
      kind: 'user.preferences',
      instanceId: 'default',
    };
    const dbPath = userDbPath(dataRoot, adminUserId);
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    try {
      applyNativeScopeMigrations(db, 'user');
      return initializeConfigRevisionInTx(wrapDbSql(db), userPreferencesKindDescriptor, {
        key: userPrefsKey,
        origin: 'admitted-import',
        document: userPreferencesKindDescriptor.parseDocument(
          UserPreferencesConfigV1Schema.parse({
            schemaVersion: 1,
            workspaces: [
              {
                workspaceId,
                logicalModelId: 'deep',
                internalRoles: [],
              },
            ],
          }),
          userPrefsKey
        ).document,
        auditEventId: allocateEntityId('aud'),
        publishedAt: '2026-12-28T11:06:30.000Z',
        targetGeneration: '1',
      });
    } finally {
      db.close();
    }
  }

  async function readSavedPackageLogicalModel(turnId: string): Promise<string | null> {
    const snapshots = await listExportableAgentEnvironmentPackageSnapshotsOffMain({
      workspaceId,
      databasePath: workspaceGenerationPath(
        join(dataRoot, 'workspaces', workspaceId),
        workspaceId,
        1
      ),
      turnId,
    });
    return snapshots[0]?.snapshot.llm.preferredLogicalModelId ?? null;
  }

  return {
    admin,
    dataRoot,
    deploymentId,
    targetId,
    physicalEpoch,
    readiness,
    defaultsDigestA,
    workspaceId,
    adminUserId,
    scope,
    agentKey,
    wsSettingsKey,
    wsDataSourcesKey,
    baseRefsA,
    setHostOnline: (online: boolean) => {
      hostOnline = online;
    },
    publishAgentRevB,
    makeLaterWorkspaceRepositoryCatalogB,
    publishLaterUserPreferencesB,
    readSavedPackageLogicalModel,
    startRunnerInstance,
    enqueuePinnedTurn,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await shutdownAllCoreStorageClients().catch(() => undefined);
  await closeWorkerEnvironmentFixtures();
});

describe('Wave 2 Runner Finding 2 consumer: worker-turn-runner pinned config launch (S2 §4.7, M4 25944842)', () => {
  it('launches queued Turn 1 with pinned Agent A after edit to B and restart, keeps live runtime at B, and launches later Turn 2 with B', async () => {
    const ctx = await setupPinnedRunnerFixture({ hostInitiallyOnline: false });
    const inst1 = await ctx.startRunnerInstance();

    // 1. Queue Turn 1 pinned to Agent A while Host is offline.
    await ctx.enqueuePinnedTurn(inst1.runner, {
      label: 'Queued Turn 1 under A',
      refs: ctx.baseRefsA,
    });
    expect(inst1.inspectImageSpy).not.toHaveBeenCalled();

    // 2. Stop Core 1 cleanly, publish Agent B in SQLite, then restart Core 2.
    await inst1.stop();
    await shutdownAllCoreStorageClients();
    const agentRevB = ctx.publishAgentRevB();

    // 3. Host comes online after restart -> runner 2 recovers Turn 1 and MUST launch Agent A.
    ctx.setHostOnline(true);
    const inst2 = await ctx.startRunnerInstance();
    try {
      expect(
        inst2.runtimeConfig.current().agentManifests.find((a) => a.id === AGENT_ID)?.runtime.image
      ).toMatchObject({ kind: 'reference', ref: IMAGE_DIGEST_B });

      await expect.poll(() => inst2.inspectedImages.length, { timeout: 5_000 }).toBe(1);
      expect(inst2.inspectedImages[0]).toBe(IMAGE_DIGEST_A);

      // Ambient live runtime stays at B (overlay never mutated runtimeConfig).
      expect(
        inst2.runtimeConfig.current().agentManifests.find((a) => a.id === AGENT_ID)?.runtime.image
      ).toMatchObject({ kind: 'reference', ref: IMAGE_DIGEST_B });

      // 4. Later Turn 2 admitted under B launches with Agent B.
      const refsB = [
        {
          key: ctx.agentKey,
          revisionId: agentRevB.revision.revisionId,
          documentDigest: agentRevB.revision.documentDigest,
        },
        ...ctx.baseRefsA.slice(1),
      ];
      await ctx.enqueuePinnedTurn(inst2.runner, {
        label: 'Later Turn 2 under B',
        refs: refsB,
      });
      await expect.poll(() => inst2.inspectedImages.length, { timeout: 5_000 }).toBe(2);
      expect(inst2.inspectedImages[1]).toBe(IMAGE_DIGEST_B);
    } finally {
      await inst2.stop();
    }
  });

  it('does not inherit a genuine marked later repository added in live B when Turn 1 had no workspace.data-sources ref at admission (M4 condition 1, 7e22b756)', async () => {
    const ctx = await setupPinnedRunnerFixture({ hostInitiallyOnline: false });
    const inst1 = await ctx.startRunnerInstance();

    // Queue Turn 1 with NO workspace.data-sources ref (Workspace had no repository at admission).
    const { threadId } = await ctx.enqueuePinnedTurn(inst1.runner, {
      label: 'Turn without repository at admission',
      refs: ctx.baseRefsA,
    });
    await inst1.stop();
    await shutdownAllCoreStorageClients();

    // Restart while Host is offline, install a genuine marked workspace-repository in live B
    // (selected by workspace/repository-source.ts:49-57 with its valid public GitHub locator),
    // then bring Host online so Turn 1 launches against live B.
    const inst2 = await ctx.startRunnerInstance();
    try {
      const laterCatalog = ctx.makeLaterWorkspaceRepositoryCatalogB();
      await inst2.runtimeConfig.publishWorkspaceSourceCatalog(
        ctx.workspaceId,
        laterCatalog,
        () => {}
      );

      // Confirm live snapshot holds the real marked workspace-repository AND that without the
      // overlay clearing step, readWorkerSource + assertAdmittedSource WOULD reject Turn 1.
      const liveSnapshot = inst2.runtimeConfig.current();
      const liveCatalog = liveSnapshot.workspaceDataSourceCatalogs.find(
        (e) => e.workspaceId === ctx.workspaceId
      )?.catalog;
      expect(workspaceRepositorySource(liveCatalog)?.id).toBe(WORKSPACE_REPOSITORY_SOURCE);
      const liveAgent = liveSnapshot.agentManifests.find((a) => a.id === AGENT_ID)!;
      const liveSourceIfNotCleared = await readWorkerSource(liveSnapshot, liveAgent, ctx.scope, {
        workspaceId: ctx.workspaceId,
        threadId,
      });
      expect(liveSourceIfNotCleared?.source.url).toBe('https://github.com/openkit/later-b.git');
      expect(liveSourceIfNotCleared?.source.commit).toBe('c'.repeat(40));
      expect(() => assertAdmittedSource('[]', liveSourceIfNotCleared)).toThrow();

      ctx.setHostOnline(true);
      await inst2.runner.recover();

      // Turn 1 MUST launch cleanly (overlay cleared data sources -> assertAdmittedSource sees null,
      // never inheriting live B's workspace-repository) while live snapshot stays untouched!
      await expect.poll(() => inst2.inspectedImages.length, { timeout: 5_000 }).toBe(1);
      expect(inst2.inspectedImages[0]).toBe(IMAGE_DIGEST_A);
      const liveCatalogAfter = inst2.runtimeConfig
        .current()
        .workspaceDataSourceCatalogs.find((e) => e.workspaceId === ctx.workspaceId)?.catalog;
      expect(workspaceRepositorySource(liveCatalogAfter)?.id).toBe(WORKSPACE_REPOSITORY_SOURCE);
    } finally {
      await inst2.stop();
    }
  });

  it('fails closed without launching when pinned projection (applyTo) throws (M4 condition 3)', async () => {
    const ctx = await setupPinnedRunnerFixture({ hostInitiallyOnline: true });
    const inst = await ctx.startRunnerInstance();
    try {
      const realRead = configTurnContinuity.readPinnedTurnConfigOffMain;
      vi.spyOn(configTurnContinuity, 'readPinnedTurnConfigOffMain').mockImplementation(
        async (args) => {
          const resolved = await realRead(args);
          if (resolved.kind !== 'resolved') return resolved;
          return {
            ...resolved,
            applyTo: () => {
              throw new Error('Simulated knowledgeMounts projection schema failure');
            },
          };
        }
      );

      const { turnId } = await ctx.enqueuePinnedTurn(inst.runner, {
        label: 'Turn with throwing applyTo',
        refs: ctx.baseRefsA,
      });

      await expect
        .poll(async () => (await getTurnMetadata(ctx.scope, turnId))?.status, { timeout: 5_000 })
        .toBe('failed');
      const meta = await getTurnMetadata(ctx.scope, turnId);
      expect(meta?.error?.code).toBe('turn_config_ref_unreadable');
      expect(inst.inspectImageSpy).not.toHaveBeenCalled();
    } finally {
      await inst.stop();
    }
  });

  it('refuses an unpinned Turn on a current-format S2 Data Root without substituting live settings (M4 condition 3)', async () => {
    const ctx = await setupPinnedRunnerFixture({ hostInitiallyOnline: true });
    const inst = await ctx.startRunnerInstance();
    try {
      const { turnId } = await ctx.enqueuePinnedTurn(inst.runner, {
        label: 'Unpinned Turn on current S2 root',
        refs: [],
      });

      await expect
        .poll(async () => (await getTurnMetadata(ctx.scope, turnId))?.status, { timeout: 5_000 })
        .toBe('failed');
      const meta = await getTurnMetadata(ctx.scope, turnId);
      expect(meta?.error?.code).toBe('turn_config_ref_missing');
      expect(inst.inspectImageSpy).not.toHaveBeenCalled();
    } finally {
      await inst.stop();
    }
  });

  it('retries bounded transient ControlStoreWorkerError busy faults on pinned lookup and launches once under A', async () => {
    const ctx = await setupPinnedRunnerFixture({ hostInitiallyOnline: true });
    const inst = await ctx.startRunnerInstance();
    try {
      const realRead = configTurnContinuity.readPinnedTurnConfigOffMain;
      let attempts = 0;
      vi.spyOn(configTurnContinuity, 'readPinnedTurnConfigOffMain').mockImplementation(
        async (args) => {
          attempts += 1;
          if (attempts <= 2) {
            throw new ControlStoreWorkerError('busy', 'not-committed');
          }
          return realRead(args);
        }
      );

      await ctx.enqueuePinnedTurn(inst.runner, {
        label: 'Turn recovering from transient storage busy',
        refs: ctx.baseRefsA,
      });

      await expect.poll(() => inst.inspectedImages.length, { timeout: 5_000 }).toBe(1);
      expect(attempts).toBe(3);
      expect(inst.inspectedImages).toEqual([IMAGE_DIGEST_A]);
    } finally {
      await inst.stop();
    }
  });

  it('aborts an in-flight pinned lookup read on Turn cancellation without retrying or launching a second time', async () => {
    const ctx = await setupPinnedRunnerFixture({ hostInitiallyOnline: true });
    const inst = await ctx.startRunnerInstance();
    try {
      let readStartedResolve!: () => void;
      const readStarted = new Promise<void>((resolve) => {
        readStartedResolve = resolve;
      });
      let sawAbortDuringRead = false;
      const readSpy = vi
        .spyOn(configTurnContinuity, 'readPinnedTurnConfigOffMain')
        .mockImplementation(async (args) => {
          readStartedResolve();
          return new Promise((_, reject) => {
            const onAbort = () => {
              sawAbortDuringRead = true;
              // Real Storage Worker surfaces an aborted read as statusless ControlStoreWorkerError('unavailable').
              reject(new ControlStoreWorkerError('unavailable', 'not-committed'));
            };
            if (args.signal?.aborted) {
              onAbort();
              return;
            }
            args.signal?.addEventListener('abort', onAbort, { once: true });
          });
        });

      const { threadId, turnId } = await ctx.enqueuePinnedTurn(inst.runner, {
        label: 'Turn cancelled while pinned lookup is in flight',
        refs: ctx.baseRefsA,
      });

      await readStarted;
      await inst.runner.turnExecution.stop({
        workspaceId: ctx.workspaceId,
        threadId,
        turnId,
      });

      await expect
        .poll(async () => (await getTurnMetadata(ctx.scope, turnId))?.status, { timeout: 5_000 })
        .toBe('cancelled');
      expect(sawAbortDuringRead).toBe(true);
      // Wait briefly to confirm no retry and no second launch occur after in-flight cancellation.
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(inst.inspectImageSpy).not.toHaveBeenCalled();
    } finally {
      await inst.stop();
    }
  });

  it('ignores later user.preferences model B when Turn 1 was admitted without preferences, keeping live B intact and using B for later Turn 2 (M4 Finding 2, 7e22b756)', async () => {
    const ctx = await setupPinnedRunnerFixture({ hostInitiallyOnline: false });
    const inst1 = await ctx.startRunnerInstance();

    // 1. Queue Turn 1 with NO user.preferences ref (User had no saved preferences at admission).
    const { turnId: turn1Id } = await ctx.enqueuePinnedTurn(inst1.runner, {
      label: 'Queued Turn 1 without user preferences',
      refs: ctx.baseRefsA,
    });
    await inst1.stop();
    await shutdownAllCoreStorageClients();

    // 2. While Turn 1 waits, the responsible User saves user.preferences preferring model B ('deep').
    const userPrefRevB = ctx.publishLaterUserPreferencesB();

    // 3. Restart Core 2 with Host online.
    ctx.setHostOnline(true);
    const inst2 = await ctx.startRunnerInstance();
    try {
      // Confirm live snapshot DOES select model B ('deep') for this User in this Workspace.
      const liveSnap = inst2.runtimeConfig.current();
      const liveUserCfg = liveSnap.userConfigs.find((u) => u.userId === ctx.adminUserId)?.config;
      expect(
        liveUserCfg?.workspaces.find((w) => w.workspaceId === ctx.workspaceId)?.logicalModelId
      ).toBe('deep');
      const liveWsCfg = liveSnap.workspaceConfigs.find(
        (w) => w.workspaceId === ctx.workspaceId
      )?.config;
      const liveSetup = resolveAgentSetup(liveSnap.agentManifests.find((a) => a.id === AGENT_ID)!, {
        supportedRequiredFeatures: [],
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
        gatewayConfig: liveSnap.gatewayConfig,
        modelPresets: liveSnap.modelPresets,
        providerRegistry: liveSnap.providerRegistry,
        providerCredentialConfigured: () => true,
        selectedProfileId: null,
        requestedLogicalModelId: null,
        workspaceId: ctx.workspaceId,
        ...(liveWsCfg ? { workspaceConfig: liveWsCfg } : {}),
        ...(liveUserCfg ? { userConfig: liveUserCfg } : {}),
      });
      expect(liveSetup.setup?.logicalModels.preferredLogicalModelId).toBe('deep');

      // Turn 1 reaches sandbox launch (after persisting its WorkerEnvironmentPackage) and MUST
      // launch with admitted model A ('fast'), never substituting later preference B ('deep')!
      await expect.poll(() => inst2.startSandboxSpy.mock.calls.length, { timeout: 5_000 }).toBe(1);
      expect(await ctx.readSavedPackageLogicalModel(turn1Id)).toBe('fast');

      // Live runtime configuration remains untouched with model B ('deep').
      expect(
        inst2.runtimeConfig
          .current()
          .userConfigs.find((u) => u.userId === ctx.adminUserId)
          ?.config.workspaces.find((w) => w.workspaceId === ctx.workspaceId)?.logicalModelId
      ).toBe('deep');

      // 4. Later Turn 2 admitted WITH the user.preferences ref DOES launch with model B ('deep').
      const { turnId: turn2Id } = await ctx.enqueuePinnedTurn(inst2.runner, {
        label: 'Later Turn 2 admitted with user preferences B',
        refs: [
          ...ctx.baseRefsA,
          {
            key: {
              scopeKind: 'user',
              ownerId: ctx.adminUserId,
              kind: 'user.preferences',
              instanceId: 'default',
            },
            revisionId: userPrefRevB.revisionId,
            documentDigest: userPrefRevB.documentDigest,
          },
        ],
      });
      await expect.poll(() => inst2.startSandboxSpy.mock.calls.length, { timeout: 5_000 }).toBe(2);
      expect(await ctx.readSavedPackageLogicalModel(turn2Id)).toBe('deep');
    } finally {
      await inst2.stop();
    }
  });

  it('stores admission configRefs on Worker environment replace-now Turn so launch reaches image inspection on a current S2 root (M4 Finding 1, 7e22b756)', async () => {
    const ctx = await setupPinnedRunnerFixture({ hostInitiallyOnline: true });
    const { actor, adminThreadId, workThreadId } = ctx.admin;

    // Seed an attached resident Sandbox + harness_residency participant on workThreadId AFTER
    // initial boot recovery so it represents a live resident Worker when prepare/activate run.
    const nhDbPath = serverStoragePath(ctx.dataRoot, 'nanohost');
    const storageRef = allocateEntityId('wst');
    const sandboxRuntimeId = allocateEntityId('sbxi');
    const sandboxBindingRef = `sbx_${randomUUID()}`;
    const sandboxIntegrationBindingRef = `sbxint_${randomUUID()}`;
    const priorLaunchId = allocateEntityId('launch');
    const createRequestId = randomUUID();
    const nowIso = new Date().toISOString();
    const futureDeadline = new Date(Date.now() + 60_000).toISOString();
    const contributor = prepareWorkerStorageContributor(
      { storageRef, workspaceId: ctx.workspaceId, contributors: [] },
      {
        workspaceId: ctx.workspaceId,
        threadId: workThreadId,
        responsibleUserId: ctx.adminUserId,
        layout: SAMPLE_LAYOUT,
        purpose: 'work',
      },
      nowIso,
      1
    );
    const attached = await mutateWorkerStorageBindingOffMain(ctx.dataRoot, {
      kind: 'create-and-reserve',
      storageRef,
      expectedRevision: 1,
      deploymentId: ctx.deploymentId,
      runtimeTargetId: ctx.targetId,
      workspaceId: ctx.workspaceId,
      layout: SAMPLE_LAYOUT,
      responsibleUserId: ctx.adminUserId,
      threadId: workThreadId,
      purpose: 'work',
      launchId: priorLaunchId,
      sandboxBindingRef,
      authorizedContributorRefs: [contributor.contributorRef],
      hostStoreId: STORE_ID,
      sandboxAllocation: {
        sandboxRuntimeId,
        sandboxBindingRef,
        sandboxIntegrationBindingRef,
        sandboxCompatibilityKey: 'compat-1',
        originPhysicalEpoch: ctx.physicalEpoch,
        imageDigest: IMAGE_DIGEST_A,
        createRequestId,
        allocDeadlineAt: futureDeadline,
        maxActiveTurns: 1,
      },
    });
    const activatedBinding = await mutateWorkerStorageBindingOffMain(ctx.dataRoot, {
      kind: 'activate',
      storageRef,
      expectedRevision: attached.revision,
      attachmentGeneration: attached.attachmentGeneration,
      sandboxBindingRef,
      createOriginPhysicalEpoch: ctx.physicalEpoch,
      targets: attached.targets.map((target) => ({ ...target, initialized: true })),
    });
    await mutateExecutionSandboxLifecycleOffMain(ctx.dataRoot, {
      kind: 'sandbox-ready',
      sandboxRuntimeId,
      physicalEpoch: ctx.physicalEpoch,
      receiptStoreId: STORE_ID,
      createRequestId,
    });
    const priorTurnId = allocateEntityId('tu');
    const priorAttemptId = allocateEntityId('attempt');
    await createTurn(ctx.scope, {
      turn: {
        id: priorTurnId,
        owner: { kind: 'workspace', workspaceId: ctx.workspaceId },
        threadId: workThreadId,
        triggerActor: { kind: 'user', id: ctx.adminUserId },
        agentId: AGENT_ID,
        error: null,
        configVersion: null,
        startedAt: nowIso,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Prior running resident Turn',
      start: true,
      captureCoverage: { scope: 'server', value: 'on' },
    });
    const priorCoreDb = new Database(coreDbPath(ctx.dataRoot));
    try {
      const priorQueueEntryId = `qe_${priorAttemptId}`;
      priorCoreDb
        .prepare(
          `INSERT INTO scheduler_admission_entries (
             schema_version, backend_id, input_hash, queue_entry_id, request_id,
             trigger_actor_json, server_admin_token_id, credential_ref_json,
             workspace_cwd, workspace_roots_json, workspace_id, thread_id, turn_id,
             input_id, input_digest, worker_storage_choice_json, requested_agent_id,
             profile_ref, model_id, reasoning_effort, enqueued_at, status, denial_reason
           ) VALUES (1, 'nanohost', ?, ?, NULL, ?, NULL, NULL, NULL, '[]', ?, ?, ?, 'in_1', ?, NULL, ?, NULL, NULL, NULL, ?, 'admitted', NULL)`
        )
        .run(
          `hash_${priorAttemptId}`,
          priorQueueEntryId,
          JSON.stringify({ kind: 'user', id: ctx.adminUserId }),
          ctx.workspaceId,
          workThreadId,
          priorTurnId,
          '0'.repeat(64),
          AGENT_ID,
          nowIso
        );
      priorCoreDb
        .prepare(
          `INSERT INTO scheduler_execution_attempts (
             schema_version, attempt_id, queue_entry_id, workspace_id, thread_id, turn_id,
             launch_id, input_ref, binding_ref, phase, disposition, operation_id,
             deadline, terminal_cause, created_at, input_obligations_json, loopback_digests_json
           ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, NULL, 'open', 'accepted', NULL, NULL, NULL, ?, NULL, NULL)`
        )
        .run(
          priorAttemptId,
          priorQueueEntryId,
          ctx.workspaceId,
          workThreadId,
          priorTurnId,
          priorLaunchId,
          `snap_${priorAttemptId}`,
          nowIso
        );
    } finally {
      priorCoreDb.close();
    }
    const nh = new Database(nhDbPath);
    try {
      const harnessInstanceId = `hinst_${randomUUID()}`;
      const harnessHandleId = `hnd_${randomUUID()}`;
      nh.prepare(
        `INSERT INTO harness_instance_records (
           harness_instance_id, sandbox_runtime_id, harness_binding_ref,
           harness_compatibility_key, runtime_family, adapter_id, adapter_version,
           protocol_version, capabilities_json, max_open_sessions, max_active_turns,
           open_session_count, active_turn_count, lifecycle_state, drain_state,
           next_sequence, operation_state, created_at, updated_at, schema_version
         ) VALUES (?, ?, ?, 'compat-1', 'codex', 'codex', '0.114.0', 1, '[]', 2, 1, 1, 1, 'open', 'none', 1, 'idle', ?, ?, 1)`
      ).run(harnessInstanceId, sandboxRuntimeId, `hb_${randomUUID()}`, nowIso, nowIso);
      nh.prepare(
        `INSERT INTO harness_handles (
           harness_handle_id, harness_instance_id, launch_id, workspace_id, thread_id,
           binding_compatibility_key, effective_setup_generation, native_handle_state,
           native_handle_digest, next_turn_sequence, cleanup_state,
           created_at, updated_at, image_digest, native_environment_applied, schema_version
         ) VALUES (?, ?, ?, ?, ?, 'compat-1', 1, 'open', NULL, 1, 'none', ?, ?, ?, 1, 1)`
      ).run(
        harnessHandleId,
        harnessInstanceId,
        priorLaunchId,
        ctx.workspaceId,
        workThreadId,
        nowIso,
        nowIso,
        IMAGE_DIGEST_A
      );
      nh.prepare(
        `INSERT INTO sandbox_participants (
           workspace_id, db_generation, sandbox_id, sandbox_incarnation, participant_id,
           agent_id, thread_id, turn_id, run_occurrence_id, turn_occupied,
           principal_id, role, sharing_group, exposure_digest, exposure_version,
           physical_group_id, original_launch_ref, launch_spec_digest, original_placement_ref,
           attempt_id, harness_handle_id, harness_instance_id, harness_sequence,
           volume_id, volume_generation, storage_ref, attachment_generation, work_slot_ref,
           state, schema_version
         ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'worker', 'grp_1', ?, '1', 'grp_1', ?, ?, ?, ?, ?, ?, 1, ?, 1, ?, ?, ?, 'claimed', 1)`
      ).run(
        ctx.workspaceId,
        `sbx_${sandboxRuntimeId}`,
        sandboxRuntimeId,
        `part_${priorAttemptId}`,
        AGENT_ID,
        workThreadId,
        priorTurnId,
        priorAttemptId,
        ctx.adminUserId,
        'f'.repeat(64),
        priorLaunchId,
        'e'.repeat(64),
        `worker_backend_sessions:${priorAttemptId}`,
        priorAttemptId,
        harnessHandleId,
        harnessInstanceId,
        `vol_${storageRef}`,
        storageRef,
        activatedBinding.attachmentGeneration,
        activatedBinding.contributors[0]!.workSlotRef
      );
      nh.prepare(
        `INSERT INTO worker_backend_sessions (
           attempt_id, workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
           backend_kind, deployment_id, worker_image, backend_session_id,
           staging_directory_ref, workspace_handoff_state, state,
           created_at, updated_at, runtime_target_id, origin_physical_epoch,
           sandbox_binding_ref, schema_version
         ) VALUES (?, ?, ?, ?, ?, ?, 'openshell', ?, ?, ?, ?, 'not_required', 'running', ?, ?, ?, ?, ?, 1)`
      ).run(
        priorAttemptId,
        ctx.workspaceId,
        workThreadId,
        priorTurnId,
        priorLaunchId,
        `snap_${priorAttemptId}`,
        ctx.deploymentId,
        IMAGE_DIGEST_A,
        sandboxRuntimeId,
        `stg_${priorAttemptId}`,
        nowIso,
        nowIso,
        ctx.targetId,
        ctx.physicalEpoch,
        sandboxBindingRef
      );
    } finally {
      nh.close();
    }

    // Legacy Agent file read by current worker-environment-activation (pre-9007), already pinned
    // to IMAGE_DIGEST_A so activation keeps the current S2 SQLite snapshot intact and reaches
    // composition/execution.ts replaceResidentWork directly.
    mkdirSync(join(ctx.dataRoot, 'config', 'agents'), { recursive: true });
    const agentFileContent = JSON.stringify(
      {
        schemaVersion: 1,
        requiredFeatures: [],
        id: AGENT_ID,
        displayName: 'Codex Rev A',
        runtime: {
          adapter: 'codex',
          kind: 'codex',
          version: '0.114.0',
          binaries: [
            { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
            { id: 'node', path: '/usr/local/bin/node' },
          ],
          image: { kind: 'reference', ref: IMAGE_DIGEST_A, pullPolicy: 'never' },
        },
        models: { preferredLogicalModelId: 'fast', allowedLogicalModelIds: ['fast', 'deep'] },
        skills: [],
        mcp: [],
        workspace: { root: '.' },
      },
      null,
      2
    );
    writeFileSync(
      join(ctx.dataRoot, 'config', 'agents', `${AGENT_ID}.agent.jsonc`),
      agentFileContent
    );
    const expectedAgentRevision = `sha256:${createHash('sha256').update(agentFileContent).digest('hex')}`;

    const { initialSnapshot } = loadStartupBootAndConfig({ dataRoot: ctx.dataRoot });
    const realRuntimeConfig = createRuntimeConfigManager({
      dataRoot: ctx.dataRoot,
      initialSnapshot,
      s2ConfigActive: true,
    });
    await hydrateRuntimeConfigFromS2Storage(ctx.dataRoot, realRuntimeConfig);
    const runtimeConfigForExec = {
      ...realRuntimeConfig,
      reload: async () => {
        await hydrateRuntimeConfigFromS2Storage(ctx.dataRoot, realRuntimeConfig);
        return { status: 'applied' } as never;
      },
    };

    const shutdown = new AbortController();
    const inspectedImages: { readonly objectId: string; readonly imageDigest: string }[] = [];
    const imageObjectRows = new Map<string, Record<string, unknown>>();
    const runImageObject = vi.fn(
      async (req: {
        readonly objectId: string;
        readonly operation: string;
        readonly spec: Record<string, unknown>;
      }) => {
        if (req.operation === 'image.presence') {
          return { digest: IMAGE_DIGEST_A, presence: 'present' };
        }
        if (req.operation === 'image.acquire') {
          return { digest: IMAGE_DIGEST_A };
        }
        if (req.operation === 'image.inspect') {
          const digest = String(req.spec.imageDigest ?? IMAGE_DIGEST_A);
          inspectedImages.push({ objectId: req.objectId, imageDigest: digest });
          return {
            digest,
            platform: SAMPLE_LAYOUT.platform,
            storageLayout: {
              family: SAMPLE_LAYOUT.family,
              version: SAMPLE_LAYOUT.version,
              uid: SAMPLE_LAYOUT.uid,
              gid: SAMPLE_LAYOUT.gid,
              workingDirectory: SAMPLE_LAYOUT.workingDirectory,
              targets: SAMPLE_LAYOUT.targets,
            },
            environmentDefaults: {
              defaultsDigest: ctx.defaultsDigestA,
              values: { NODE_ENV: 'test', IMAGE_TAG: IMAGE_DIGEST_A.slice(7, 15) },
            },
          };
        }
        throw new Error(`Unexpected image object operation: ${req.operation}`);
      }
    );

    const services: CoreServices = {
      dataRoot: ctx.dataRoot,
      deploymentId: ctx.deploymentId,
      mode: 'local',
      bootId: `boot_${randomUUID()}`,
      releaseIdentity: {
        version: '0.0.0-test',
        commit: '0'.repeat(40),
        builtAt: '2026-12-28T11:00:00.000Z',
        channel: 'dev',
      } as never,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      runtimeConfig: runtimeConfigForExec,
      vault: {} as never,
      fileAdmission: {} as never,
      readiness: () => ({}) as never,
      listenerPosture: () => ({}) as never,
      shutdown: shutdown.signal,
      admission: {
        dataRoot: ctx.dataRoot,
        runtimeConfig: runtimeConfigForExec,
        readers: {
          personalWorkspace: async () => ctx.workspaceId,
        },
      },
      invoke: vi.fn(async (opId: string, rawPayload: unknown) => {
        const payload = (rawPayload ?? {}) as Record<string, unknown>;
        if (opId === 'turn.interrupt' && payload.turnId === priorTurnId) {
          const stopRequestId = randomUUID();
          const stopNow = new Date().toISOString();
          await endTurn(ctx.scope, priorTurnId, {
            outcome: 'cancelled',
            completedAt: stopNow,
            error: { code: 'turn_interrupted', message: 'Interrupted for environment replace.' },
            requestId: String(payload.requestId),
          });
          // Clear the test-arranged participant row so the real complete-stop lifecycle transition
          // cleanly releases the Volume to idle (revision + 1) as after a live Harness stop.
          const stopNhDb = new Database(nhDbPath);
          try {
            stopNhDb
              .prepare(`DELETE FROM sandbox_participants WHERE attempt_id = ?`)
              .run(priorAttemptId);
            stopNhDb
              .prepare(`DELETE FROM worker_backend_sessions WHERE attempt_id = ?`)
              .run(priorAttemptId);
          } finally {
            stopNhDb.close();
          }
          await mutateExecutionSandboxLifecycleOffMain(ctx.dataRoot, {
            kind: 'begin-stop',
            sandboxRuntimeId,
            stopRequestId,
            stopDeadlineAt: futureDeadline,
          });
          const coreDb = new Database(coreDbPath(ctx.dataRoot));
          try {
            coreDb
              .prepare(
                `UPDATE scheduler_execution_attempts
                 SET phase = 'closed', terminal_cause = 'turn_interrupted'
                 WHERE attempt_id = ?`
              )
              .run(priorAttemptId);
            coreDb
              .prepare(
                `INSERT INTO host_desired_objects (
                   target_id, object_id, kind, want, spec_json, spec_digest,
                   desired_revision, ever_contacted, origin_epoch_id,
                   last_status_json, settlement_meta_json,
                   created_at, updated_at, settled_at, forgotten_at, schema_version
                 ) VALUES (?, ?, 'sandbox', 'forget', ?, ?, 2, 2, ?, ?, ?, ?, ?, ?, ?, 1)`
              )
              .run(
                ctx.targetId,
                sandboxRuntimeId,
                JSON.stringify({
                  sandboxId: sandboxRuntimeId,
                  incarnationId: sandboxRuntimeId,
                  deleteRequestId: stopRequestId,
                }),
                `sha256:${'a'.repeat(64)}`,
                ctx.physicalEpoch,
                JSON.stringify({
                  id: sandboxRuntimeId,
                  kind: 'sandbox',
                  phase: 'absent',
                  proof: {
                    kind: 'exact_stop',
                    incarnationId: sandboxRuntimeId,
                    sandboxId: sandboxRuntimeId,
                    originPhysicalEpoch: ctx.physicalEpoch,
                    observingPhysicalEpoch: ctx.physicalEpoch,
                    writerObservation: {},
                  },
                }),
                JSON.stringify({ stopRequestId }),
                stopNow,
                stopNow,
                stopNow,
                stopNow
              );
          } finally {
            coreDb.close();
          }
          await mutateExecutionSandboxLifecycleOffMain(ctx.dataRoot, {
            kind: 'complete-stop',
            sandboxRuntimeId,
            physicalEpoch: ctx.physicalEpoch,
            receiptStoreId: STORE_ID,
            stopProof: { kind: 'exact-stop', stopRequestId },
          });
        }
        return {} as never;
      }),
      callable: async () => new Set(),
      readInFlightCommandCount: () => 0,
      commandIntentChecks: {},
    };

    const hosts = {
      readCurrentReadiness: () => ctx.readiness,
      listReadyTargets: () => [ctx.readiness],
      watchEpochEnd: () => () => {},
      objectExchange: {
        waitForSessionReady: async () => {},
        readImageObjectStatus: async (objectId: string) => imageObjectRows.get(objectId) ?? null,
        admitImageObject: async (input: {
          readonly objectId: string;
          readonly operation: string;
          readonly spec: Record<string, unknown>;
          readonly settlementMeta?: Record<string, unknown>;
        }) => {
          imageObjectRows.set(input.objectId, {
            objectId: input.objectId,
            kind: 'image',
            targetId: ctx.targetId,
            spec: input.spec,
            settlementMeta: input.settlementMeta ?? {},
            settledAt: nowIso,
            lastStatus: { phase: 'succeeded', result: { digest: IMAGE_DIGEST_A } },
          });
          if (input.settlementMeta?.authoredArtifactId) {
            const settleDb = new Database(nhDbPath);
            try {
              settleDb
                .prepare(
                  `INSERT INTO worker_image_settlements (
                     request_id, operation, authored_artifact_id, authored_artifact_version,
                     authored_content_digest, input_digest, outcome, image_digest, failure_code,
                     native_environment_json, created_at, schema_version
                   ) VALUES (?, ?, ?, ?, ?, ?, 'success', ?, NULL, NULL, ?, 1)`
                )
                .run(
                  input.objectId,
                  input.operation,
                  String(input.settlementMeta.authoredArtifactId),
                  Number(input.settlementMeta.authoredArtifactVersion ?? 1),
                  String(input.settlementMeta.authoredContentDigest),
                  String(input.settlementMeta.inputDigest),
                  IMAGE_DIGEST_A,
                  nowIso
                );
            } finally {
              settleDb.close();
            }
          }
        },
        waitForImageObject: async () => ({ digest: IMAGE_DIGEST_A }),
        runImageObject,
        runStorageObject: vi.fn(async () => ({
          state: 'available',
          attachment: null,
          targets: [{ target: '/workspace', initialized: true }],
          capacity: { usedBytes: 1024, availableBytes: 10_000_000, limitBytes: 10_001_024 },
        })),
        purgeStorageObject: vi.fn(),
        startSandboxObject: vi.fn(async () => {
          throw new Error('Test stops after verifying replacement Turn reaches image inspection.');
        }),
        stopSandboxObject: vi.fn(async () => {
          throw new Error('Test stops before Sandbox deletion.');
        }),
      },
    } as unknown as HostsCoreModule;

    const gateway = {
      dispatcher: {} as never,
      providerCredentialConfigured: () => true,
      observeSupply: async () => ({
        providerCredentialConfigured: () => true,
        subscriptionAccounts: undefined,
      }),
      workerMcpGateway: {
        listServersForWorkspace: async () => [],
      },
    } as unknown as GatewayModule;

    const execution = createExecutionModule(services, hosts, gateway);
    try {
      const opContext = {
        kind: 'public',
        actor,
        caller: ctx.admin.caller,
        signal: shutdown.signal,
        recheckAdmission: async () => {},
      } as never;

      const ops = execution.operations!;
      const prepareOp = ops['worker-environment.prepare'] as (
        input: unknown,
        context: unknown
      ) => Promise<{ readonly turnId: string }>;
      const activateOp = ops['worker-environment.activate'] as (
        input: unknown,
        context: unknown
      ) => Promise<Record<string, unknown>>;

      const prepReqId = randomUUID();
      const accepted = await prepareOp(
        {
          mode: 'prepare',
          administrationThreadId: adminThreadId,
          configuration: {
            fileId: `agents/${AGENT_ID}.agent.jsonc`,
            expectedRevision: expectedAgentRevision,
          },
          declaration: {
            kind: 'reference',
            ref: IMAGE_DIGEST_A,
            pullPolicy: 'never',
          },
          replaceNow: {
            workspaceId: ctx.workspaceId,
            threadId: workThreadId,
            prompt: 'Continue under replacement on current S2 root',
          },
          requestId: prepReqId,
          target: { kind: 'agent', agentId: AGENT_ID },
        },
        opContext
      );

      let preparedState:
        | {
            readonly state: string;
            readonly result?: {
              readonly affectedStorage: unknown;
              readonly configuration: unknown;
              readonly activationConfirmation: string;
              readonly replaceNow: unknown;
              readonly resolvedCandidate: unknown;
              readonly target: unknown;
            };
          }
        | undefined;
      await expect
        .poll(
          async () => {
            const turnMeta = await getTurnMetadata(ctx.scope, accepted.turnId);
            const facts = await execution.readTurnFacts(
              { workspaceId: ctx.workspaceId, threadId: adminThreadId, turnId: accepted.turnId },
              opContext,
              { ...turnMeta, items: [] } as never
            );
            preparedState = facts.prepared?.preparation as typeof preparedState;
            return preparedState?.state;
          },
          { timeout: 5_000 }
        )
        .toBe('resolved');

      const activateReqId = randomUUID();
      const countBeforeActivate = inspectedImages.length;
      await activateOp(
        {
          affectedStorage: preparedState!.result!.affectedStorage,
          configuration: preparedState!.result!.configuration,
          confirmation: preparedState!.result!.activationConfirmation,
          replaceNow: preparedState!.result!.replaceNow,
          resolvedCandidate: preparedState!.result!.resolvedCandidate,
          target: preparedState!.result!.target,
          requestId: activateReqId,
        },
        opContext
      );

      // Now start Execution so worker-turn-runner pumps the newly admitted replacement Turn.
      execution.start?.();

      // Verify the replacement Turn was admitted with stored S2 configRefs AND reached runner
      // image inspection (not refused with turn_config_ref_missing!).
      // Activation itself inspects once; the replacement Turn launched by replaceResidentWork
      // inspects a second time (with imageDigest === IMAGE_DIGEST_A).
      await expect
        .poll(() => inspectedImages.length - countBeforeActivate, { timeout: 5_000 })
        .toBeGreaterThanOrEqual(2);
      expect(inspectedImages.at(-1)?.imageDigest).toBe(IMAGE_DIGEST_A);

      // Confirm stored turn_config_refs in workspace.sqlite for the replacement Turn!
      const wsDb = new Database(
        workspaceGenerationPath(
          join(ctx.dataRoot, 'workspaces', ctx.workspaceId),
          ctx.workspaceId,
          1
        ),
        { readonly: true }
      );
      try {
        const replacementTurn = wsDb
          .prepare(`SELECT id, record_json FROM control_turns WHERE thread_id = ? AND id != ?`)
          .get(workThreadId, priorTurnId) as
          | { readonly id: string; readonly record_json: string }
          | undefined;
        expect(replacementTurn).toBeDefined();
        expect(replacementTurn?.record_json ?? '').not.toContain('turn_config_ref_missing');
        const refs = readTurnConfigRefsInTx(wrapDbSql(wsDb), replacementTurn!.id);
        expect(refs.map((r) => `${r.key.kind}/${r.key.instanceId}`)).toEqual(
          expect.arrayContaining([
            `agent/${AGENT_ID}`,
            'provider/openai',
            'gateway/default',
            'workspace.settings/default',
          ])
        );
      } finally {
        wsDb.close();
      }
    } finally {
      shutdown.abort();
      await execution.stop?.();
    }
  });
});
