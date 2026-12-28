// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AgentConfigV2Schema,
  type ConfigEntityKey,
  GatewayConfigSchema,
  ProviderConfigV2Schema,
  WorkspaceDataSourcesConfigV2Schema,
  WorkspaceSettingsConfigV2Schema,
} from '@openkit/config-schema';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import { NativeEnvironmentRecordSchema } from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import {
  agentKindDescriptor,
  gatewayKindDescriptor,
  providerKindDescriptor,
  workspaceDataSourcesKindDescriptor,
  workspaceSettingsKindDescriptor,
} from '../config/config-kind-descriptors.js';
import { hydrateRuntimeConfigFromS2Storage } from '../config/config-operation-implementations.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import {
  initializeConfigRevisionInTx,
  publishConfigRevisionInTx,
} from '../config/config-spine-sql.js';
import * as configTurnContinuity from '../config/config-turn-continuity.js';
import { createRuntimeConfigManager, loadStartupBootAndConfig } from '../config/runtime-config.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { StoredWorkspaceV1Schema } from '../history/retained-work-metadata-v1.js';
import { workerInputId } from '../history/turn-command-operations.js';
import { getTurnMetadata, workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, recordTurn } from '../history/work-history-writes.js';
import { admitWorkerImageEnvironmentOffMain } from '../hosts/nanohost-desired-objects-storage-ops.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { createWorkerHarnessBroker } from '../runtime/worker-harness-broker.js';
import { workerStorageLayoutDigest } from '../runtime/worker-storage-binding-records.js';
import { createWorkerTurnRunner } from '../runtime/worker-turn-runner.js';
import { pinTurnConfigRefs } from '../turns/turn-admission.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import { controlStoreFor } from './control-store.js';
import { commandInputHash } from './control-store-input.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { coreDbPath, serverStoragePath, workspaceGenerationPath } from './fs-layout.js';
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
        allowedLogicalModelIds: ['fast'],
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

  function publishLaterWorkspaceRepositoryB() {
    const db = new Database(
      workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1)
    );
    try {
      return initializeConfigRevisionInTx(wrapDbSql(db), workspaceDataSourcesKindDescriptor, {
        key: wsDataSourcesKey,
        origin: 'admitted-import',
        document: workspaceDataSourcesKindDescriptor.parseDocument(
          WorkspaceDataSourcesConfigV2Schema.parse({
            schemaVersion: 2,
            sources: [
              {
                id: 'repo-later',
                kind: 'git',
                displayName: 'Later Repo B',
                locator: {
                  kind: 'git',
                  url: 'https://github.com/openkit/later-b.git',
                  commit: 'c'.repeat(40),
                },
                access: 'read-only',
                sensitivity: 'internal',
                allowedSlotKinds: ['worktree'],
                status: 'active',
              },
            ],
          }),
          wsDataSourcesKey
        ).document,
        auditEventId: allocateEntityId('aud'),
        publishedAt: '2026-12-28T11:06:00.000Z',
        targetGeneration: '1',
      });
    } finally {
      db.close();
    }
  }

  return {
    dataRoot,
    workspaceId,
    scope,
    agentKey,
    wsSettingsKey,
    wsDataSourcesKey,
    baseRefsA,
    setHostOnline: (online: boolean) => {
      hostOnline = online;
    },
    publishAgentRevB,
    publishLaterWorkspaceRepositoryB,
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

  it('does not inherit a later repository added in live B when Turn 1 had no workspace.data-sources ref at admission (M4 condition 1)', async () => {
    const ctx = await setupPinnedRunnerFixture({ hostInitiallyOnline: false });
    const inst1 = await ctx.startRunnerInstance();

    // Queue Turn 1 with NO workspace.data-sources ref (Workspace had no repository at admission).
    await ctx.enqueuePinnedTurn(inst1.runner, {
      label: 'Turn without repository at admission',
      refs: ctx.baseRefsA,
    });
    // Later, a repository is added to live Workspace data sources B before restart/launch.
    await inst1.stop();
    await shutdownAllCoreStorageClients();
    ctx.publishLaterWorkspaceRepositoryB();

    ctx.setHostOnline(true);
    const inst2 = await ctx.startRunnerInstance();
    try {
      // Confirm live snapshot DOES hold the newly added repository B.
      const liveSources = inst2.runtimeConfig
        .current()
        .workspaceDataSourceCatalogs.find((e) => e.workspaceId === ctx.workspaceId)
        ?.catalog.sources;
      expect(liveSources?.map((s) => s.id)).toEqual(['repo-later']);

      // Turn 1 MUST launch cleanly (overlay cleared data sources -> assertAdmittedSource sees null,
      // never inheriting live B's repo-later) while live snapshot keeps repo-later untouched!
      await expect.poll(() => inst2.inspectedImages.length, { timeout: 5_000 }).toBe(1);
      expect(inst2.inspectedImages[0]).toBe(IMAGE_DIGEST_A);
      const liveSourcesAfter = inst2.runtimeConfig
        .current()
        .workspaceDataSourceCatalogs.find((e) => e.workspaceId === ctx.workspaceId)
        ?.catalog.sources;
      expect(liveSourcesAfter?.map((s) => s.id)).toEqual(['repo-later']);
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
});
