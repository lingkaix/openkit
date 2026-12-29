// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { selectReviewedWriteReadSet } from '@openkit/app-api-schemas';
import { CONFIG_KIND_IDS, type ConfigScopeKind } from '@openkit/config-schema';
import { createCoreClient } from '@openkit/core-client';
import { allocateEntityId, deriveEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { ensureLocalUserOffMain } from '../auth/identity-storage.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { computeBootReadinessSnapshot, createBootId } from '../bootstrap/readiness.js';
import { composeCore } from '../composition/compose.js';
import { bootConfigPath, legacyMixedServerConfigPath } from '../config/boot-config.js';
import { workspaceSettingsKindDescriptor } from '../config/config-kind-descriptors.js';
import {
  hydrateRuntimeConfigFromS2Storage,
  publishActiveWorkspaceConfigFromS2Storage,
} from '../config/config-operation-implementations.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import {
  ensureConfigSpineSchema,
  initializeConfigRevisionInTx,
} from '../config/config-spine-sql.js';
import { createRuntimeConfigManager, loadStartupBootAndConfig } from '../config/runtime-config.js';
import {
  readBootReleaseIdentity,
  SOURCE_BUILD_WORKER_IMAGE,
} from '../diagnostics/release-identity.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import { startedTurnIdForCommand } from '../history/history-tx.js';
import { workspaceUserCaller } from '../history/thread-access.js';
import { workspaceHistory } from '../history/work-history.js';
import { createAutomationTurn } from '../history/work-history-writes.js';
import { workspaceAuthority } from '../operation-admission.js';
import { AutomationStore } from '../runtime/automation-store.js';
import { enqueueSchedulerAdmissionOffMain } from '../runtime/scheduler-storage-ops.js';
import { readWorkerConnectorSupply } from '../runtime/worker-supply.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { configStorageOperations } from '../storage-operations/config.js';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { finishDeclaredShutdown } from '../test-support/declared-shutdown.js';
import { openNotebook } from '../test-support/notebook.js';
import { createTurnAdmission, pinTurnConfigRefs } from '../turns/turn-admission.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import {
  isChannelReleaseBlockedInSql,
  keepChannelRefusalInSql,
  readReplacedWorkspaceChannelsStateInSql,
  WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
} from '../workspace/channel-refusal.js';
import { prepareDatabases } from './boot-preparation.js';
import { controlStoreFor } from './control-store.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from './core-write-entry.js';
import { admitDataRootForBoot, type CoreDb } from './db.js';
import { DEFAULT_FILE_RESERVE_BYTES } from './file-reserve.js';
import { shutdownFileWorker } from './file-worker-client.js';
import {
  coreDbPath,
  ensureLayout,
  ensureUserLayout,
  userDbPath,
  workspaceGenerationPath,
  workspaceLiveDir,
} from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { createStorageFixture } from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

const tempRoots: string[] = [];

afterEach(async () => {
  const failures: unknown[] = [];
  for (const root of tempRoots.splice(0)) {
    try {
      await finishDeclaredShutdown(root, [
        () => shutdownCoreStorageClient(root, { drain: true }),
        () => shutdownFileWorker(500),
      ]);
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Test root cleanup failed.');
});

/**
 * Applies the pending S2 SQLite spine DDL to a closed Workspace or User database file before
 * M6-CONVERGE adds the S2 SQL migration files to `drizzle/{core,workspace,user}/meta/_journal.json`.
 * Note: `core.sqlite` enforces strict table parity against `drizzle/core/meta/_journal.json` in
 * `assertCurrentCoreSchema`, so Core write publication activates immediately once M6 journals 0015.
 */
function applyPendingS2ScopedDdl(
  dbPath: string,
  scopeKind: Exclude<ConfigScopeKind, 'server'>
): void {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try {
    if (scopeKind === 'user') {
      applyNativeScopeMigrations(db, 'user');
    }
    const sql: ConfigSqlHandle = {
      get: <T = Record<string, unknown>>(statement: string, ...params: unknown[]) =>
        db.prepare(statement).get(...params) as T | undefined,
      all: <T = Record<string, unknown>>(statement: string, ...params: unknown[]) =>
        db.prepare(statement).all(...params) as T[],
      run: (statement: string, ...params: unknown[]) => ({
        changes: db.prepare(statement).run(...params).changes,
      }),
    };
    ensureConfigSpineSchema(sql, scopeKind);
  } finally {
    db.close();
  }
}

describe('S2 real client end-to-end configuration publication, activation boundaries, and listener TLS renewal', () => {
  it('routes config.* and runtime.tls-renew through CoreClient -> createApp -> composeCore -> Storage Worker and updates live runtime without writing config files', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s2-real-client-'));
    tempRoots.push(dataRoot);
    const freshInitialization = await admitDataRootForBoot(dataRoot);
    ensureLayout(dataRoot);
    await prepareDatabases(dataRoot, {
      freshInitialization,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const localUserId = await ensureLocalUserOffMain(dataRoot, { freshInitialization });
    ensureUserLayout(dataRoot, localUserId);

    // Drain the boot worker and apply pending S2 User DDL (idempotent once M6 journals 0010).
    await shutdownCoreStorageClient(dataRoot, { drain: true });
    applyPendingS2ScopedDdl(userDbPath(dataRoot, localUserId), 'user');

    const bootId = createBootId();
    const stopping = new AbortController();
    const vault = createVaultUnlockState({ dataRoot });
    const startup = loadStartupBootAndConfig({
      dataRoot,
      env: { OPENKIT_CORE_MODE: 'local' },
    });
    const runtimeConfig = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot: startup.initialSnapshot,
      s2ConfigActive: startup.s2ConfigActive,
    });
    let tlsRenewCount = 0;

    try {
      const composition = composeCore(
        {
          dataRoot,
          deploymentId: 'dep_0195f000-0000-7000-8000-000000000099',
          mode: 'local',
          bootId,
          releaseIdentity: readBootReleaseIdentity().build,
          releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
          runtimeConfig,
          vault,
          fileAdmission: new FileStorageAdmission(dataRoot, () =>
            BigInt(DEFAULT_FILE_RESERVE_BYTES)
          ),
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
          renewListenerTls: async () => {
            tlsRenewCount += 1;
            return {
              status: 'renewed',
              certificateNotAfter: '2027-12-28T00:00:00.000Z',
            };
          },
          shutdown: stopping.signal,
        },
        {}
      );

      const app = createApp({ composition, localUserId });
      const client = createCoreClient({
        baseUrl: 'http://localhost',
        fetch: async (input, init) => app.fetch(new Request(input, init)),
      });

      const serverRuntimeKey = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'server.runtime' as const,
        instanceId: 'default',
      };

      // 1. Server scope: validate candidate server.runtime pauseAgentWork + read/list + listener-only runtime.tls-renew.
      const serverRuntimeInitial = await client.operations['config.read']({
        key: serverRuntimeKey,
      });
      const validated = await client.operations['config.validate']({
        key: serverRuntimeKey,
        expectedRevisionId: serverRuntimeInitial.currentRevisionId,
        text: JSON.stringify({
          schemaVersion: 1,
          security: { pauseAgentWork: true },
        }),
        remove: false,
      });
      expect(validated.valid).toBe(true);
      expect(validated.horizons.some((h) => h.horizon === 'immediate')).toBe(true);

      const headsBeforeTls = await client.operations['config.list']({
        scopeKind: 'server',
        ownerId: 'server',
      });
      const tlsRenew = await client.operations['runtime.tls-renew']({});
      expect(tlsRenew.status).toBe('renewed');
      expect(tlsRenew.certificateNotAfter).toBe('2027-12-28T00:00:00.000Z');
      expect(tlsRenewCount).toBe(1);
      const headsAfterTls = await client.operations['config.list']({
        scopeKind: 'server',
        ownerId: 'server',
      });
      expect(headsAfterTls.items).toEqual(headsBeforeTls.items);

      // 2. Workspace scope: real workspace.create -> off-Main SQLite config.apply -> immediate runtimeConfig projection + rollback + bundle + Turn config refs.
      const createdWorkspace = await client.operations['workspace.create']({
        name: 'S2 Real Client WS',
        requestId: randomUUID(),
      });
      const wsDbTarget = await workspaceTarget(dataRoot, createdWorkspace.id, { access: 'read' });
      // Drain worker to apply pending S2 Workspace DDL before M6 journals 0014 (idempotent once journaled).
      await shutdownCoreStorageClient(dataRoot, { drain: true });
      applyPendingS2ScopedDdl(wsDbTarget.dbPath, 'workspace');

      const wsSettingsKey = {
        scopeKind: 'workspace' as const,
        ownerId: createdWorkspace.id,
        kind: 'workspace.settings' as const,
        instanceId: 'default',
      };
      const seededWsSettings = await client.operations['config.read']({ key: wsSettingsKey });
      expect(runtimeConfig.refusesChannels(createdWorkspace.id)).toBe(false);

      const wsValidate = await client.operations['config.validate']({
        key: wsSettingsKey,
        expectedRevisionId: seededWsSettings.currentRevisionId,
        text: JSON.stringify({
          schemaVersion: 2,
          channels: 'off',
          agents: [],
          internalRoles: [],
          roots: [],
        }),
        remove: false,
      });
      expect(wsValidate.valid).toBe(true);
      expect(wsValidate.horizons.some((h) => h.horizon === 'immediate')).toBe(true);

      const wsConfigDir = join(dataRoot, 'workspaces', createdWorkspace.id, 'config');
      const snapshotDir = (dir: string) =>
        existsSync(dir)
          ? Object.fromEntries(
              readdirSync(dir, { withFileTypes: true })
                .filter((entry) => entry.isFile())
                .map((entry) => entry.name)
                .sort()
                .map((name) => [name, readFileSync(join(dir, name), 'utf8')])
            )
          : {};
      const serverConfigBefore = snapshotDir(join(dataRoot, 'config'));
      const wsConfigBefore = snapshotDir(wsConfigDir);

      const rev1 = await client.operations['config.apply']({
        requestId: randomUUID(),
        key: wsSettingsKey,
        targetGeneration: seededWsSettings.targetGeneration,
        expectedRevisionId: seededWsSettings.currentRevisionId,
        text: JSON.stringify({
          schemaVersion: 2,
          channels: 'off',
          agents: [],
          internalRoles: [],
          roots: [],
        }),
        remove: false,
        reason: 'Disable Channels for workspace via S2 SQLite config.apply',
      });
      expect(rev1.outcome).toBe('active');
      expect(runtimeConfig.refusesChannels(createdWorkspace.id)).toBe(true);

      // Zero config files created or modified by config.apply in either server or workspace config dirs!
      expect(snapshotDir(join(dataRoot, 'config'))).toEqual(serverConfigBefore);
      expect(snapshotDir(wsConfigDir)).toEqual(wsConfigBefore);

      // Read back, export, update (channels:'on'), roll back (A -> B -> A), and inspect revision history.
      const readBack = await client.operations['config.read']({ key: wsSettingsKey });
      expect(readBack.currentRevisionId).toBe(rev1.revisionId);
      const exportedRev1 = await client.operations['config.export']({ key: wsSettingsKey });
      expect(exportedRev1.revisionId).toBe(rev1.revisionId);

      const rev2 = await client.operations['config.apply']({
        requestId: randomUUID(),
        key: wsSettingsKey,
        targetGeneration: readBack.targetGeneration,
        expectedRevisionId: rev1.revisionId,
        text: JSON.stringify({
          schemaVersion: 2,
          agents: [],
          internalRoles: [],
          roots: [],
        }),
        remove: false,
        reason: 'Re-enable Channels for workspace',
      });
      expect(runtimeConfig.refusesChannels(createdWorkspace.id)).toBe(false);

      const rev3 = await client.operations['config.apply']({
        requestId: randomUUID(),
        key: wsSettingsKey,
        targetGeneration: readBack.targetGeneration,
        expectedRevisionId: rev2.revisionId,
        text: exportedRev1.text,
        remove: false,
        reason: 'Roll back to rev1 Channel refusal',
        rollbackSourceRevisionId: rev1.revisionId,
      });
      expect(rev3.revisionId).not.toBe(rev1.revisionId);
      expect(rev3.documentDigest).toBe(rev1.documentDigest);
      expect(runtimeConfig.refusesChannels(createdWorkspace.id)).toBe(true);

      const history = await client.operations['config.list-revisions']({ key: wsSettingsKey });
      expect(history.revisions.length).toBeGreaterThanOrEqual(3);

      // Workspace Setup Bundle export + dry-run apply via real CoreClient.
      const wsBundle = await client.operations['config.bundle-export']({
        scopeKind: 'workspace',
        ownerId: createdWorkspace.id,
        keys: [{ kind: 'workspace.settings', instanceId: 'default' }],
      });
      expect(Object.keys(wsBundle.files)).toHaveLength(1);

      const wsDryRun = await client.operations['config.bundle-apply']({
        requestId: randomUUID(),
        scopeKind: 'workspace',
        ownerId: createdWorkspace.id,
        targetGeneration: readBack.targetGeneration,
        expectedRevisions: { 'workspace.settings/default': rev3.revisionId },
        manifest: wsBundle.manifest,
        files: wsBundle.files,
        bindings: { credentials: {}, principals: {}, resources: {} },
        dryRun: true,
        reason: 'Dry-run Workspace setup bundle apply',
      });
      expect(wsDryRun.missingBindings).toEqual([]);
      expect(wsDryRun.results).toHaveLength(1);

      // Pin admitted standing configuration refs for a Turn off-Main and read them back.
      const pinnedTurnId = allocateEntityId('tu');
      const pinnedCount = await pinTurnConfigRefs(dataRoot, createdWorkspace.id, pinnedTurnId, [
        {
          key: wsSettingsKey,
          revisionId: rev3.revisionId,
          documentDigest: rev3.documentDigest,
        },
      ]);
      expect(pinnedCount).toBe(1);
      const pinnedRefs = await getCoreStorageClient(dataRoot).read(
        wsDbTarget,
        configStorageOperations.ops.readTurnConfigRefs,
        { workspaceId: createdWorkspace.id, turnId: pinnedTurnId }
      );
      expect(pinnedRefs).toHaveLength(1);
      expect(pinnedRefs[0]?.revisionId).toBe(rev3.revisionId);

      // 3. User scope: own preferences succeed and project into RuntimeConfigManager; cross-user mutation fails closed (403).
      const ownUserKey = {
        scopeKind: 'user' as const,
        ownerId: localUserId,
        kind: 'user.preferences' as const,
        instanceId: 'default',
      };
      const ownUserInitial = await client.operations['config.read']({ key: ownUserKey });
      const userApplied = await client.operations['config.apply']({
        requestId: randomUUID(),
        key: ownUserKey,
        targetGeneration: ownUserInitial.targetGeneration,
        expectedRevisionId: ownUserInitial.currentRevisionId,
        text: JSON.stringify({ schemaVersion: 1, workspaces: [] }),
        remove: false,
        reason: 'Set personal preferences via S2 SQLite',
      });
      expect(userApplied.outcome).toBe('active');
      expect(runtimeConfig.current().userConfigs.some((u) => u.userId === localUserId)).toBe(true);

      await expect(
        client.operations['config.apply']({
          requestId: randomUUID(),
          key: {
            scopeKind: 'user',
            ownerId: allocateEntityId('usr'),
            kind: 'user.preferences',
            instanceId: 'default',
          },
          targetGeneration: ownUserInitial.targetGeneration,
          expectedRevisionId: null,
          text: JSON.stringify({ schemaVersion: 1, workspaces: [] }),
          remove: false,
          reason: 'Should be denied',
        })
      ).rejects.toMatchObject({ status: 403 });
    } finally {
      vault.lock();
    }
  });

  it('persists fresh S2 values across real startup restarts while refusing legacy file mutations and reload', async () => {
    const startFreshInstance = async (
      dataRoot: string,
      localUserId: string,
      env: Record<string, string>
    ) => {
      const startup = loadStartupBootAndConfig({ dataRoot, env });
      expect(startup.authority).toBe('s2-sqlite');
      expect(startup.s2ConfigActive).toBe(true);
      const bootId = createBootId();
      const stopping = new AbortController();
      const vault = createVaultUnlockState({ dataRoot });
      const runtimeConfig = createRuntimeConfigManager({
        dataRoot,
        initialSnapshot: startup.initialSnapshot,
        s2ConfigActive: startup.s2ConfigActive,
      });
      const composition = composeCore(
        {
          dataRoot,
          deploymentId: 'dep_0195f000-0000-7000-8000-000000000102',
          mode: startup.mode,
          bootId,
          releaseIdentity: readBootReleaseIdentity().build,
          releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
          runtimeConfig,
          vault,
          fileAdmission: new FileStorageAdmission(dataRoot, () =>
            BigInt(DEFAULT_FILE_RESERVE_BYTES)
          ),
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
          renewListenerTls: async () => ({
            status: 'renewed',
            certificateNotAfter: '2027-12-28T00:00:00.000Z',
          }),
          shutdown: stopping.signal,
        },
        {}
      );
      for (const module of composition.modules) await module.recover?.();
      const app = createApp({ composition, localUserId });
      const client = createCoreClient({
        baseUrl: 'http://localhost',
        fetch: (input, init) => Promise.resolve(app.fetch(new Request(input, init))),
      });
      return { runtimeConfig, vault, client, startup };
    };

    // Part A: Fresh S2 root writes via config.apply, refuses legacy runtime.reload / file-update,
    // and survives a complete Storage Worker + RuntimeConfigManager restart without config/server.jsonc.
    const freshRoot = mkdtempSync(join(tmpdir(), 'openkit-s2-fresh-restart-'));
    tempRoots.push(freshRoot);
    const boot1Startup = loadStartupBootAndConfig({ dataRoot: freshRoot, env: {} });
    expect(boot1Startup.mode).toBe('local');
    expect(existsSync(legacyMixedServerConfigPath(freshRoot))).toBe(false);
    expect(existsSync(bootConfigPath(freshRoot))).toBe(false);

    const freshInit = await admitDataRootForBoot(freshRoot);
    ensureLayout(freshRoot);
    await prepareDatabases(freshRoot, {
      freshInitialization: freshInit,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const localUserId = await ensureLocalUserOffMain(freshRoot, { freshInitialization: freshInit });
    ensureUserLayout(freshRoot, localUserId);
    await shutdownCoreStorageClient(freshRoot, { drain: true });
    applyPendingS2ScopedDdl(userDbPath(freshRoot, localUserId), 'user');

    let workspaceId: string;
    const boot1 = await startFreshInstance(freshRoot, localUserId, {
      OPENKIT_CORE_MODE: 'local',
    });
    try {
      const createdWorkspace = await boot1.client.operations['workspace.create']({
        name: 'Fresh Restart WS',
        requestId: randomUUID(),
      });
      workspaceId = createdWorkspace.id;
      const wsDbTarget = await workspaceTarget(freshRoot, workspaceId);
      await shutdownCoreStorageClient(freshRoot, { drain: true });
      applyPendingS2ScopedDdl(wsDbTarget.dbPath, 'workspace');

      const wsSettingsKey = {
        scopeKind: 'workspace' as const,
        ownerId: workspaceId,
        kind: 'workspace.settings' as const,
        instanceId: 'default',
      };
      const initialWsHead = await boot1.client.operations['config.read']({ key: wsSettingsKey });
      const appliedWs = await boot1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: wsSettingsKey,
        targetGeneration: initialWsHead.targetGeneration,
        expectedRevisionId: initialWsHead.currentRevisionId,
        text: JSON.stringify({
          schemaVersion: 2,
          channels: 'off',
          agents: [],
          internalRoles: [],
          roots: [],
        }),
        remove: false,
        reason: 'Persist fresh S2 workspace channels refusal across restart',
      });
      expect(appliedWs.outcome).toBe('active');
      expect(boot1.runtimeConfig.refusesChannels(workspaceId)).toBe(true);

      const userPrefKey = {
        scopeKind: 'user' as const,
        ownerId: localUserId,
        kind: 'user.preferences' as const,
        instanceId: 'default',
      };
      const initialUserHead = await boot1.client.operations['config.read']({ key: userPrefKey });
      const appliedUser = await boot1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: userPrefKey,
        targetGeneration: initialUserHead.targetGeneration,
        expectedRevisionId: initialUserHead.currentRevisionId,
        text: JSON.stringify({ schemaVersion: 1, workspaces: [] }),
        remove: false,
        reason: 'Persist fresh S2 user preferences across restart',
      });
      expect(appliedUser.outcome).toBe('active');

      // Healthy standing controls (runtime.schemas, runtime.tls-renew, config.list) keep working on the clean S2 root.
      const schemas = await boot1.client.operations['runtime.schemas']({});
      expect(schemas.schemas.length).toBeGreaterThan(0);
      const tlsRenew = await boot1.client.operations['runtime.tls-renew']({});
      expect(tlsRenew.status).toBe('renewed');
      const serverHeads = await boot1.client.operations['config.list']({
        scopeKind: 'server',
        ownerId: 'server',
      });
      expect(serverHeads.items.length).toBeGreaterThan(0);

      // Legacy file listing, reading, validation, mutation & reload MUST fail closed on an S2 root.
      await expect(boot1.client.operations['runtime.file-list']({})).rejects.toMatchObject({
        status: 409,
        code: 'legacy_config_retired_on_s2_root',
      });
      await expect(
        boot1.client.operations['runtime.file-read']({ id: 'server.jsonc' })
      ).rejects.toMatchObject({
        status: 409,
        code: 'legacy_config_retired_on_s2_root',
      });
      await expect(
        boot1.client.operations['runtime.validate']({ files: [] })
      ).rejects.toMatchObject({
        status: 409,
        code: 'legacy_config_retired_on_s2_root',
      });
      await expect(boot1.client.operations['runtime.reload']({})).rejects.toMatchObject({
        status: 409,
        code: 'legacy_config_retired_on_s2_root',
      });
      await expect(
        boot1.client.operations['runtime.file-update']({
          id: 'server.jsonc',
          kind: 'server',
          content: '{"schemaVersion":1,"mode":"local"}\n',
          expectedRevision: 'rev-1',
        })
      ).rejects.toMatchObject({
        status: 409,
        code: 'legacy_config_retired_on_s2_root',
      });
    } finally {
      boot1.vault.lock();
    }

    // Full restart: shut down Storage Worker and compose a brand-new RuntimeConfigManager + Core.
    await shutdownCoreStorageClient(freshRoot, { drain: true });
    expect(existsSync(legacyMixedServerConfigPath(freshRoot))).toBe(false);

    const boot2 = await startFreshInstance(freshRoot, localUserId, {
      OPENKIT_CORE_MODE: 'local',
    });
    try {
      expect(boot2.runtimeConfig.refusesChannels(workspaceId)).toBe(true);
      expect(boot2.runtimeConfig.current().userConfigs.some((u) => u.userId === localUserId)).toBe(
        true
      );
      await expect(boot2.client.operations['runtime.file-list']({})).rejects.toMatchObject({
        status: 409,
        code: 'legacy_config_retired_on_s2_root',
      });
      await expect(
        boot2.client.operations['runtime.file-read']({ id: 'server.jsonc' })
      ).rejects.toMatchObject({
        status: 409,
        code: 'legacy_config_retired_on_s2_root',
      });
      await expect(
        boot2.client.operations['runtime.validate']({ files: [] })
      ).rejects.toMatchObject({
        status: 409,
        code: 'legacy_config_retired_on_s2_root',
      });
      await expect(boot2.client.operations['runtime.reload']({})).rejects.toMatchObject({
        status: 409,
        code: 'legacy_config_retired_on_s2_root',
      });
    } finally {
      boot2.vault.lock();
    }
  });

  it('refuses live config.apply, config.bundle-apply, and legacy file operations without mutation when config/server.jsonc appears after startup', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s2-live-stray-server-'));
    tempRoots.push(dataRoot);
    const freshInit = await admitDataRootForBoot(dataRoot);
    ensureLayout(dataRoot);
    await prepareDatabases(dataRoot, {
      freshInitialization: freshInit,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const localUserId = await ensureLocalUserOffMain(dataRoot, { freshInitialization: freshInit });
    ensureUserLayout(dataRoot, localUserId);

    const startup = loadStartupBootAndConfig({
      dataRoot,
      env: { OPENKIT_CORE_MODE: 'local' },
    });
    const bootId = createBootId();
    const stopping = new AbortController();
    const vault = createVaultUnlockState({ dataRoot });
    const runtimeConfig = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot: startup.initialSnapshot,
      s2ConfigActive: startup.s2ConfigActive,
    });
    const composition = composeCore(
      {
        dataRoot,
        deploymentId: 'dep_0195f000-0000-7000-8000-000000000109',
        mode: startup.mode,
        bootId,
        releaseIdentity: readBootReleaseIdentity().build,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
        runtimeConfig,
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
    const app = createApp({ composition, localUserId });
    const client = createCoreClient({
      baseUrl: 'http://localhost',
      fetch: (input, init) => Promise.resolve(app.fetch(new Request(input, init))),
    });

    const strayLegacyContent = `${JSON.stringify({ schemaVersion: 1, mode: 'local' })}\n`;
    const strayLegacyPath = legacyMixedServerConfigPath(dataRoot);

    try {
      for (const module of composition.modules) await module.recover?.();
      expect(startup.authority).toBe('s2-sqlite');

      const ws = await client.operations['workspace.create']({
        name: 'Live Stray Server WS',
        requestId: randomUUID(),
      });
      const wsSettingsKey = {
        scopeKind: 'workspace' as const,
        ownerId: ws.id,
        kind: 'workspace.settings' as const,
        instanceId: 'default',
      };
      const initialWsHead = await client.operations['config.read']({ key: wsSettingsKey });
      const applied = await client.operations['config.apply']({
        requestId: randomUUID(),
        key: wsSettingsKey,
        targetGeneration: initialWsHead.targetGeneration,
        expectedRevisionId: initialWsHead.currentRevisionId,
        text: JSON.stringify({
          schemaVersion: 2,
          channels: 'off',
          agents: [],
          internalRoles: [],
          roots: [],
        }),
        remove: false,
        reason: 'Commit real S2 head on fileless local root',
      });
      const committedRevisionId = applied.revisionId;
      expect(runtimeConfig.refusesChannels(ws.id)).toBe(true);
      const wsBundle = await client.operations['config.bundle-export']({
        scopeKind: 'workspace',
        ownerId: ws.id,
        keys: [{ kind: 'workspace.settings', instanceId: 'default' }],
      });

      // Introduce legacy config/server.jsonc AFTER startup (still no config/boot.jsonc).
      mkdirSync(dirname(strayLegacyPath), { recursive: true });
      writeFileSync(strayLegacyPath, strayLegacyContent);
      expect(existsSync(bootConfigPath(dataRoot))).toBe(false);

      await expect(client.operations['runtime.file-list']({})).rejects.toMatchObject({
        status: 409,
        code: 'unconverted_mixed_root',
      });
      await expect(
        client.operations['runtime.file-read']({ id: 'server.jsonc' })
      ).rejects.toMatchObject({ status: 409, code: 'unconverted_mixed_root' });
      await expect(client.operations['runtime.validate']({ files: [] })).rejects.toMatchObject({
        status: 409,
        code: 'unconverted_mixed_root',
      });
      await expect(
        client.operations['runtime.file-update']({
          id: 'server.jsonc',
          kind: 'server',
          content: '{"schemaVersion":1,"mode":"server"}\n',
          expectedRevision: 'rev-1',
        })
      ).rejects.toMatchObject({ status: 409, code: 'unconverted_mixed_root' });
      await expect(client.operations['runtime.reload']({})).rejects.toMatchObject({
        status: 409,
        code: 'unconverted_mixed_root',
      });
      await expect(
        client.operations['config.apply']({
          requestId: randomUUID(),
          key: wsSettingsKey,
          targetGeneration: initialWsHead.targetGeneration,
          expectedRevisionId: committedRevisionId,
          text: JSON.stringify({
            schemaVersion: 2,
            agents: [],
            internalRoles: [],
            roots: [],
          }),
          remove: false,
          reason: 'Must fail closed while stray server.jsonc exists',
        })
      ).rejects.toMatchObject({
        status: 409,
        code: 'unconverted_root_requires_stopped_conversion',
      });
      await expect(
        client.operations['config.bundle-apply']({
          requestId: randomUUID(),
          scopeKind: 'workspace',
          ownerId: ws.id,
          targetGeneration: initialWsHead.targetGeneration,
          expectedRevisions: { 'workspace.settings/default': committedRevisionId },
          manifest: wsBundle.manifest,
          files: wsBundle.files,
          bindings: { credentials: {}, principals: {}, resources: {} },
          dryRun: false,
          reason: 'Must fail closed on bundle write while stray server.jsonc exists',
        })
      ).rejects.toMatchObject({
        status: 409,
        code: 'unconverted_root_requires_stopped_conversion',
      });

      // Neither legacy file nor committed SQLite head was mutated.
      expect(readFileSync(strayLegacyPath, 'utf8')).toBe(strayLegacyContent);
      const headAfterLiveRefusal = await client.operations['config.read']({
        key: wsSettingsKey,
      });
      expect(headAfterLiveRefusal.currentRevisionId).toBe(committedRevisionId);
    } finally {
      vault.lock();
    }
  });

  it('keeps Channel refusal in SQL across single-Workspace restore when replaced state had channels on with an open refusal', async () => {
    const team = await seedTeam();
    tempRoots.push(team.dataRoot);
    const wsId = team.workspaceId;
    const actorUserId = team.administrator.userId;

    const wsDbPath = workspaceGenerationPath(join(team.dataRoot, 'workspaces', wsId), wsId, 1);
    const stagedDb = new Database(wsDbPath);
    try {
      const restoreRequestId = randomUUID();
      const keepRefusalAudit = prepareAuditEvent({
        workspaceId: wsId,
        action: 'workspace.channels.keep-refusal',
        category: 'command',
        actor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
        requestId: restoreRequestId,
        outcome: 'succeeded',
        resource: `workspace:${wsId}`,
        severity: 'info',
        now: new Date('2026-12-28T05:00:00.000Z'),
        summary: 'Preserved Channel refusal during single-Workspace restore.',
      });
      controlStoreFor(stagedDb).write((tx) => {
        const stagedTx: ConfigSqlHandle = {
          get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
            tx.get<T>(sql, ...params),
          all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
            tx.all<T>(sql, ...params),
          run: (sql: string, ...params: unknown[]) => ({
            changes: tx.run(sql, ...params).changes,
          }),
        };
        const keepRes = keepChannelRefusalInSql({
          stagedTx,
          workspaceId: wsId,
          targetGeneration: '2',
          actor: { kind: 'user', id: actorUserId },
          requestId: restoreRequestId,
          decisionId: null,
          auditEventId: keepRefusalAudit.id,
          publishedAt: '2026-12-28T05:00:00.000Z',
          replacedState: { channels: 'on', hasOpenRefusal: true, liveBlocked: false },
          onRecordKeepRefusalAudit: () => {
            appendAuditEvent(tx, keepRefusalAudit);
          },
        });
        expect(keepRes.addedRefusal).toBe(true);
        expect(
          isChannelReleaseBlockedInSql({
            tx: stagedTx,
            workspaceId: wsId,
            liveBlocked: false,
          })
        ).toEqual({ blocked: true, reason: 'workspace_settings_channels_off' });
      });
    } finally {
      stagedDb.close();
    }
  });

  it('captures selective atomic Turn config refs inside the Turn creation tx, preserves them across edits/restarts/replay, omits unused heads, leaves zero stray rows on refusal, and rejects conflicting refs', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s2-turn-refs-'));
    tempRoots.push(dataRoot);
    const freshInit = await admitDataRootForBoot(dataRoot);
    ensureLayout(dataRoot);
    await prepareDatabases(dataRoot, {
      freshInitialization: freshInit,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const localUserId = await ensureLocalUserOffMain(dataRoot, { freshInitialization: freshInit });
    ensureUserLayout(dataRoot, localUserId);

    const bootInstance = async () => {
      const startup = loadStartupBootAndConfig({
        dataRoot,
        env: { OPENKIT_CORE_MODE: 'local' },
      });
      const bootId = createBootId();
      const stopping = new AbortController();
      const vault = createVaultUnlockState({ dataRoot });
      const runtimeConfig = createRuntimeConfigManager({
        dataRoot,
        initialSnapshot: startup.initialSnapshot,
        s2ConfigActive: startup.s2ConfigActive,
      });
      const composition = composeCore(
        {
          dataRoot,
          deploymentId: 'dep_0195f000-0000-7000-8000-000000000120',
          mode: startup.mode,
          bootId,
          releaseIdentity: readBootReleaseIdentity().build,
          releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
          runtimeConfig,
          vault,
          fileAdmission: new FileStorageAdmission(dataRoot, () =>
            BigInt(DEFAULT_FILE_RESERVE_BYTES)
          ),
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
      for (const module of composition.modules) await module.recover?.();
      const app = createApp({ composition, localUserId });
      const client = createCoreClient({
        baseUrl: 'http://localhost',
        fetch: (input, init) => Promise.resolve(app.fetch(new Request(input, init))),
      });
      const begunTurnIds: string[] = [];
      const turnAdmission = createTurnAdmission(composition.services, {
        assistantTurns: {
          runs: () => false,
          interrupt: async () => false,
        } as unknown as Parameters<typeof createTurnAdmission>[1]['assistantTurns'],
        execution: {
          supportedFeatures: ['gateway.routing.v1'],
          canWait: () => true,
          begin: async (turn: { readonly turnId: string }) => {
            begunTurnIds.push(turn.turnId);
          },
          stop: async () => undefined,
        } as unknown as NonNullable<Parameters<typeof createTurnAdmission>[1]['execution']>,
        providerCredentialConfigured: () => true,
      });
      return { composition, runtimeConfig, vault, client, turnAdmission, begunTurnIds };
    };

    const makeAgentDoc = (id: string, displayName: string) => ({
      schemaVersion: 2,
      id,
      displayName,
      models: {
        preferredLogicalModelId: 'direct-core',
        allowedLogicalModelIds: ['direct-core'],
      },
      runtime: {
        adapter: 'codex',
        kind: 'codex',
        binaries: [
          { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
          { id: 'node', path: '/usr/local/bin/node' },
        ],
        image: {
          kind: 'reference',
          ref: 'openkit/worker-runtimes:dev',
          pullPolicy: 'if-not-present',
        },
      },
      skills: [],
      mcp: [],
      workspace: { root: '.' },
    });

    const makeProviderDoc = (id: string, displayName: string, model: string) => ({
      schemaVersion: 2,
      id,
      kind: 'direct',
      vendor: 'openai',
      displayName,
      baseUrl: 'https://api.openai.com/v1',
      models: [model],
      defaultModel: model,
      modelMetadata: {
        [model]: {
          limit: { context: 128000, output: 16384 },
          reasoning: false,
          tool_call: true,
          modalities: { input: ['text'], output: ['text'] },
        },
      },
      credentialSource: { kind: 'none' },
    });

    const startAdmittedTurn = async (
      inst: Awaited<ReturnType<typeof bootInstance>>,
      command: 'turn.start' | 'task.start',
      input: {
        readonly workspaceId: string;
        readonly threadId: string;
        readonly requestId: string;
        readonly input: string;
        readonly agentId: string;
      }
    ) => {
      const actor = { kind: 'local' as const, userId: localUserId };
      const caller = await workspaceUserCaller(
        { dataRoot, runtimeConfig: inst.runtimeConfig },
        input.workspaceId,
        localUserId
      );
      const context = {
        actor,
        actorRef: { kind: 'user' as const, id: localUserId },
        caller,
        ingress: 'api' as const,
        authentication: null,
      } as unknown as Parameters<ReturnType<typeof createTurnAdmission>['start']>[2];
      return await withWorkerWorkspaceMembership(
        inst.composition.services.admission,
        workspaceAuthority(inst.composition.services.admission, actor, input.workspaceId),
        () => inst.turnAdmission.start(command, input, context)
      );
    };

    const inst1 = await bootInstance();
    let wsUsedId: string;
    let wsOtherId: string;
    let thread1Id: string;
    let thread2Id: string;
    let turn1Id: string;
    let turn1RequestId: string;
    let turn2Id: string;
    let expectedTurn1Refs: readonly {
      readonly key: {
        readonly scopeKind: string;
        readonly ownerId: string;
        readonly kind: string;
        readonly instanceId: string;
      };
      readonly revisionId: string;
      readonly documentDigest: string;
    }[];
    let wsSettingsRev2Id: string;
    let wsSettingsRev2Digest: string;
    let providerUsedRev2Id: string;
    let providerUsedRev2Digest: string;

    try {
      // Create two Workspaces: wsUsed (where Turns run) and wsOther (unused workspace scope).
      wsUsedId = (
        await inst1.client.operations['workspace.create']({
          name: 'Turn Refs Used WS',
          requestId: randomUUID(),
        })
      ).id;
      wsOtherId = (
        await inst1.client.operations['workspace.create']({
          name: 'Turn Refs Unused WS',
          requestId: randomUUID(),
        })
      ).id;

      // Create two threads in wsUsed.
      const thread1 = await inst1.client.operations['thread.create']({
        workspaceId: wsUsedId,
        requestId: randomUUID(),
        name: 'Turn 1 Thread',
        visibility: 'private',
      });
      thread1Id = thread1.id;
      const thread2 = await inst1.client.operations['thread.create']({
        workspaceId: wsUsedId,
        requestId: randomUUID(),
        name: 'Turn 2 Shared Thread',
        visibility: 'workspace',
      });
      thread2Id = thread2.id;

      // Commit USED server/workspace/user heads + UNUSED heads via real config.apply!
      const serverRuntimeKey = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'server.runtime' as const,
        instanceId: 'default',
      };
      const gatewayKey = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'gateway' as const,
        instanceId: 'default',
      };
      const modelPresetsKey = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'model-presets' as const,
        instanceId: 'default',
      };
      const internalRolesKey = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'internal-roles' as const,
        instanceId: 'default',
      };
      const serverRuntimeInitial = await inst1.client.operations['config.read']({
        key: serverRuntimeKey,
      });
      const srvGen = serverRuntimeInitial.targetGeneration;

      const serverRuntimeRev = await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: serverRuntimeKey,
        targetGeneration: srvGen,
        expectedRevisionId: serverRuntimeInitial.currentRevisionId,
        text: JSON.stringify({ schemaVersion: 1, security: { pauseAgentWork: false } }),
        remove: false,
        reason: 'Seed server.runtime',
      });
      const providerUsedRev1 = await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'provider',
          instanceId: 'provider_used',
        },
        targetGeneration: srvGen,
        expectedRevisionId: null,
        text: JSON.stringify(makeProviderDoc('provider_used', 'Used Provider', 'gpt-used-1')),
        remove: false,
        reason: 'Seed used provider',
      });
      await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'provider',
          instanceId: 'provider_unused',
        },
        targetGeneration: srvGen,
        expectedRevisionId: null,
        text: JSON.stringify(makeProviderDoc('provider_unused', 'Unused Provider', 'gpt-unused-1')),
        remove: false,
        reason: 'Seed unused provider that MUST be omitted',
      });
      const gatewayText = JSON.stringify({
        schemaVersion: 1,
        enabled: true,
        requiredFeatures: ['gateway.routing.v1'],
        defaultLogicalModelId: 'direct-core',
        logicalModels: [
          {
            id: 'direct-core',
            displayName: 'Direct Core',
            contextManagement: [{ type: 'compaction', compactThreshold: 64000 }],
            routes: [
              {
                id: 'r1',
                providerProfileId: 'provider_used',
                providerModel: 'gpt-used-1',
              },
            ],
          },
        ],
      });
      const gatewayCurrent = await inst1.client.operations['config.read']({ key: gatewayKey });
      const gatewayValidated = await inst1.client.operations['config.validate']({
        key: gatewayKey,
        expectedRevisionId: gatewayCurrent.currentRevisionId,
        text: gatewayText,
        remove: false,
      });
      expect(gatewayValidated.valid).toBe(true);
      const gatewayReadSet = selectReviewedWriteReadSet(gatewayCurrent.readSet, gatewayValidated);
      const gatewayRev = await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: gatewayKey,
        targetGeneration: srvGen,
        expectedRevisionId: gatewayCurrent.currentRevisionId,
        ...(gatewayReadSet ? { expectedReadSet: gatewayReadSet } : {}),
        text: gatewayText,
        remove: false,
        reason: 'Seed explicit concrete route gateway (no preset)',
      });
      // Unused model-presets (gateway uses concrete routes, not 'preset') + unused internal-roles + unused agent!
      const modelPresetsText = JSON.stringify({
        schemaVersion: 1,
        tiers: { pro: [], core: [], flash: [], lite: [] },
      });
      const modelPresetsCurrent = await inst1.client.operations['config.read']({
        key: modelPresetsKey,
      });
      const modelPresetsValidated = await inst1.client.operations['config.validate']({
        key: modelPresetsKey,
        expectedRevisionId: modelPresetsCurrent.currentRevisionId,
        text: modelPresetsText,
        remove: false,
      });
      const modelPresetsReadSet = selectReviewedWriteReadSet(
        modelPresetsCurrent.readSet,
        modelPresetsValidated
      );
      await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: modelPresetsKey,
        targetGeneration: srvGen,
        expectedRevisionId: modelPresetsCurrent.currentRevisionId,
        ...(modelPresetsReadSet ? { expectedReadSet: modelPresetsReadSet } : {}),
        text: modelPresetsText,
        remove: false,
        reason: 'Seed unused model-presets',
      });
      const internalRolesText = JSON.stringify({ schemaVersion: 1, profiles: [] });
      const internalRolesCurrent = await inst1.client.operations['config.read']({
        key: internalRolesKey,
      });
      const internalRolesValidated = await inst1.client.operations['config.validate']({
        key: internalRolesKey,
        expectedRevisionId: internalRolesCurrent.currentRevisionId,
        text: internalRolesText,
        remove: false,
      });
      const internalRolesReadSet = selectReviewedWriteReadSet(
        internalRolesCurrent.readSet,
        internalRolesValidated
      );
      await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: internalRolesKey,
        targetGeneration: srvGen,
        expectedRevisionId: internalRolesCurrent.currentRevisionId,
        ...(internalRolesReadSet ? { expectedReadSet: internalRolesReadSet } : {}),
        text: internalRolesText,
        remove: false,
        reason: 'Seed unused internal-roles',
      });
      const agentUsedRev = await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: { scopeKind: 'server', ownerId: 'server', kind: 'agent', instanceId: 'agent_used' },
        targetGeneration: srvGen,
        expectedRevisionId: null,
        text: JSON.stringify(makeAgentDoc('agent_used', 'Used Agent')),
        remove: false,
        reason: 'Seed used agent',
      });
      await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: { scopeKind: 'server', ownerId: 'server', kind: 'agent', instanceId: 'agent_unused' },
        targetGeneration: srvGen,
        expectedRevisionId: null,
        text: JSON.stringify(makeAgentDoc('agent_unused', 'Unused Agent')),
        remove: false,
        reason: 'Seed unused agent',
      });

      const wsUsedKey = {
        scopeKind: 'workspace' as const,
        ownerId: wsUsedId,
        kind: 'workspace.settings' as const,
        instanceId: 'default',
      };
      const wsUsedInitial = await inst1.client.operations['config.read']({ key: wsUsedKey });
      const wsUsedRev1 = await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: wsUsedKey,
        targetGeneration: wsUsedInitial.targetGeneration,
        expectedRevisionId: wsUsedInitial.currentRevisionId,
        text: JSON.stringify({
          schemaVersion: 2,
          defaultAgentId: 'agent_used',
          agents: [],
          internalRoles: [],
          roots: [],
        }),
        remove: false,
        reason: 'Configure wsUsed rev1',
      });
      const wsOtherKey = {
        scopeKind: 'workspace' as const,
        ownerId: wsOtherId,
        kind: 'workspace.settings' as const,
        instanceId: 'default',
      };
      const wsOtherInitial = await inst1.client.operations['config.read']({ key: wsOtherKey });
      await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: wsOtherKey,
        targetGeneration: wsOtherInitial.targetGeneration,
        expectedRevisionId: wsOtherInitial.currentRevisionId,
        text: JSON.stringify({
          schemaVersion: 2,
          agents: [],
          internalRoles: [],
          roots: [],
        }),
        remove: false,
        reason: 'Configure unused wsOther',
      });
      const userPrefsKey = {
        scopeKind: 'user' as const,
        ownerId: localUserId,
        kind: 'user.preferences' as const,
        instanceId: 'default',
      };
      const userPrefsInitial = await inst1.client.operations['config.read']({ key: userPrefsKey });
      const userPrefsRev = await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: userPrefsKey,
        targetGeneration: userPrefsInitial.targetGeneration,
        expectedRevisionId: userPrefsInitial.currentRevisionId,
        text: JSON.stringify({ schemaVersion: 1, workspaces: [] }),
        remove: false,
        reason: 'Configure triggering user preferences',
      });

      // 1. Admit Turn #1 through the REAL Turn admission entry -> atomic Workspace tx!
      turn1RequestId = randomUUID();
      const turn1 = await startAdmittedTurn(inst1, 'turn.start', {
        workspaceId: wsUsedId,
        threadId: thread1Id,
        requestId: turn1RequestId,
        input: 'Run real Turn #1',
        agentId: 'agent_used',
      });
      turn1Id = turn1.id;

      const wsTargetRead = await workspaceTarget(dataRoot, wsUsedId, { access: 'read' });
      const turn1Refs = await getCoreStorageClient(dataRoot).read(
        wsTargetRead,
        configStorageOperations.ops.readTurnConfigRefs,
        { workspaceId: wsUsedId, turnId: turn1Id }
      );

      // Assert EXACT selective refs (6 used keys ONLY; ZERO unused providers/agents/presets/internal-roles/other-ws)!
      expect(
        turn1Refs.map(
          (r) => `${r.key.scopeKind}:${r.key.ownerId}:${r.key.kind}:${r.key.instanceId}`
        )
      ).toEqual([
        'server:server:agent:agent_used',
        'server:server:gateway:default',
        'server:server:provider:provider_used',
        'server:server:server.runtime:default',
        `user:${localUserId}:user.preferences:default`,
        `workspace:${wsUsedId}:workspace.settings:default`,
      ]);
      expect(turn1Refs).toEqual([
        {
          key: { scopeKind: 'server', ownerId: 'server', kind: 'agent', instanceId: 'agent_used' },
          revisionId: agentUsedRev.revisionId,
          documentDigest: agentUsedRev.documentDigest,
        },
        {
          key: { scopeKind: 'server', ownerId: 'server', kind: 'gateway', instanceId: 'default' },
          revisionId: gatewayRev.revisionId,
          documentDigest: gatewayRev.documentDigest,
        },
        {
          key: {
            scopeKind: 'server',
            ownerId: 'server',
            kind: 'provider',
            instanceId: 'provider_used',
          },
          revisionId: providerUsedRev1.revisionId,
          documentDigest: providerUsedRev1.documentDigest,
        },
        {
          key: {
            scopeKind: 'server',
            ownerId: 'server',
            kind: 'server.runtime',
            instanceId: 'default',
          },
          revisionId: serverRuntimeRev.revisionId,
          documentDigest: serverRuntimeRev.documentDigest,
        },
        {
          key: {
            scopeKind: 'user',
            ownerId: localUserId,
            kind: 'user.preferences',
            instanceId: 'default',
          },
          revisionId: userPrefsRev.revisionId,
          documentDigest: userPrefsRev.documentDigest,
        },
        {
          key: wsUsedKey,
          revisionId: wsUsedRev1.revisionId,
          documentDigest: wsUsedRev1.documentDigest,
        },
      ]);
      expectedTurn1Refs = turn1Refs;

      // 2. Refusal inside Workspace tx (task.start on private thread1 -> shared_thread_required)
      // leaves ZERO stray turn_config_refs rows!
      const refusedRequestId = randomUUID();
      await expect(
        startAdmittedTurn(inst1, 'task.start', {
          workspaceId: wsUsedId,
          threadId: thread1Id,
          requestId: refusedRequestId,
          input: 'Must refuse private thread task.start',
          agentId: 'agent_used',
        })
      ).rejects.toThrow();
      const refusedTurnId = startedTurnIdForCommand('task.start', {
        actor: { kind: 'user', id: localUserId },
        owner: { kind: 'workspace', workspaceId: wsUsedId },
        threadId: thread1Id,
        requestId: refusedRequestId,
      });
      const refusedRefs = await getCoreStorageClient(dataRoot).read(
        wsTargetRead,
        configStorageOperations.ops.readTurnConfigRefs,
        { workspaceId: wsUsedId, turnId: refusedTurnId }
      );
      expect(refusedRefs).toEqual([]);

      // 3. Later config.apply edits advance workspace.settings & provider_used -> Turn #1 pins stay UNCHANGED!
      const wsUsedRev2 = await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: wsUsedKey,
        targetGeneration: wsUsedInitial.targetGeneration,
        expectedRevisionId: wsUsedRev1.revisionId,
        text: JSON.stringify({
          schemaVersion: 2,
          channels: 'off',
          defaultAgentId: 'agent_used',
          agents: [],
          internalRoles: [],
          roots: [],
        }),
        remove: false,
        reason: 'Advance wsUsed to rev2',
      });
      wsSettingsRev2Id = wsUsedRev2.revisionId;
      wsSettingsRev2Digest = wsUsedRev2.documentDigest;
      const providerUsedRev2 = await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'provider',
          instanceId: 'provider_used',
        },
        targetGeneration: srvGen,
        expectedRevisionId: providerUsedRev1.revisionId,
        text: JSON.stringify(makeProviderDoc('provider_used', 'Used Provider v2', 'gpt-used-1')),
        remove: false,
        reason: 'Advance provider_used to rev2',
      });
      providerUsedRev2Id = providerUsedRev2.revisionId;
      providerUsedRev2Digest = providerUsedRev2.documentDigest;

      // Exact replay of Turn #1 requestId returns Turn #1 with UNCHANGED rev1 pins!
      const replayedTurn1 = await startAdmittedTurn(inst1, 'turn.start', {
        workspaceId: wsUsedId,
        threadId: thread1Id,
        requestId: turn1RequestId,
        input: 'Run real Turn #1',
        agentId: 'agent_used',
      });
      expect(replayedTurn1.id).toBe(turn1Id);
      const turn1RefsAfterEditAndReplay = await getCoreStorageClient(dataRoot).read(
        wsTargetRead,
        configStorageOperations.ops.readTurnConfigRefs,
        { workspaceId: wsUsedId, turnId: turn1Id }
      );
      expect(turn1RefsAfterEditAndReplay).toEqual(expectedTurn1Refs);

      // 4. Turn #2 captures the NEW rev2 revisions/digests!
      const turn2 = await startAdmittedTurn(inst1, 'turn.start', {
        workspaceId: wsUsedId,
        threadId: thread2Id,
        requestId: randomUUID(),
        input: 'Run real Turn #2 after edits',
        agentId: 'agent_used',
      });
      turn2Id = turn2.id;
      const turn2Refs = await getCoreStorageClient(dataRoot).read(
        wsTargetRead,
        configStorageOperations.ops.readTurnConfigRefs,
        { workspaceId: wsUsedId, turnId: turn2Id }
      );
      expect(turn2Refs.find((r) => r.key.kind === 'workspace.settings')).toEqual({
        key: wsUsedKey,
        revisionId: wsSettingsRev2Id,
        documentDigest: wsSettingsRev2Digest,
      });
      expect(turn2Refs.find((r) => r.key.kind === 'provider')).toEqual({
        key: {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'provider',
          instanceId: 'provider_used',
        },
        revisionId: providerUsedRev2Id,
        documentDigest: providerUsedRev2Digest,
      });

      // 5. Exact replay of pinTurnConfigRefs succeeds, while conflicting revision/digest is REJECTED (no silent conflict loss)!
      await expect(
        pinTurnConfigRefs(dataRoot, wsUsedId, turn1Id, [
          {
            key: wsUsedKey,
            revisionId: wsUsedRev1.revisionId,
            documentDigest: wsUsedRev1.documentDigest,
          },
        ])
      ).resolves.toBe(1);
      await expect(
        pinTurnConfigRefs(dataRoot, wsUsedId, turn1Id, [
          {
            key: wsUsedKey,
            revisionId: wsSettingsRev2Id,
            documentDigest: wsSettingsRev2Digest,
          },
        ])
      ).rejects.toThrow();
      const turn1RefsAfterConflict = await getCoreStorageClient(dataRoot).read(
        wsTargetRead,
        configStorageOperations.ops.readTurnConfigRefs,
        { workspaceId: wsUsedId, turnId: turn1Id }
      );
      expect(turn1RefsAfterConflict).toEqual(expectedTurn1Refs);
      // Empty applicable set is preserved cleanly.
      await expect(pinTurnConfigRefs(dataRoot, wsUsedId, turn1Id, [])).resolves.toBe(0);
    } finally {
      inst1.vault.lock();
    }

    // 6. Full restart: BOTH Turn #1 (rev1) and Turn #2 (rev2) pinned refs survive intact!
    await shutdownCoreStorageClient(dataRoot, { drain: true });
    const inst2 = await bootInstance();
    try {
      const wsTargetRead2 = await workspaceTarget(dataRoot, wsUsedId, { access: 'read' });
      const turn1AfterRestart = await getCoreStorageClient(dataRoot).read(
        wsTargetRead2,
        configStorageOperations.ops.readTurnConfigRefs,
        { workspaceId: wsUsedId, turnId: turn1Id }
      );
      const turn2AfterRestart = await getCoreStorageClient(dataRoot).read(
        wsTargetRead2,
        configStorageOperations.ops.readTurnConfigRefs,
        { workspaceId: wsUsedId, turnId: turn2Id }
      );
      expect(turn1AfterRestart).toEqual(expectedTurn1Refs);
      expect(turn2AfterRestart.find((r) => r.key.kind === 'workspace.settings')?.revisionId).toBe(
        wsSettingsRev2Id
      );
      expect(turn2AfterRestart.find((r) => r.key.kind === 'provider')?.revisionId).toBe(
        providerUsedRev2Id
      );
    } finally {
      inst2.vault.lock();
    }
  });

  it('captures selective atomic Turn config refs inside history.turn.create-for-automation, replays identically, rejects conflicting refs, and leaves zero stray rows on refused admission', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s2-auto-refs-'));
    tempRoots.push(dataRoot);
    const freshInit = await admitDataRootForBoot(dataRoot);
    ensureLayout(dataRoot);
    await prepareDatabases(dataRoot, {
      freshInitialization: freshInit,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const localUserId = await ensureLocalUserOffMain(dataRoot, { freshInitialization: freshInit });
    ensureUserLayout(dataRoot, localUserId);

    const startup = loadStartupBootAndConfig({
      dataRoot,
      env: { OPENKIT_CORE_MODE: 'local' },
    });
    const bootId = createBootId();
    const stopping = new AbortController();
    const vault = createVaultUnlockState({ dataRoot });
    const runtimeConfig = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot: startup.initialSnapshot,
      s2ConfigActive: startup.s2ConfigActive,
    });
    const composition = composeCore(
      {
        dataRoot,
        deploymentId: 'dep_0195f000-0000-7000-8000-000000000125',
        mode: startup.mode,
        bootId,
        releaseIdentity: readBootReleaseIdentity().build,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
        runtimeConfig,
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
    for (const module of composition.modules) await module.recover?.();
    const app = createApp({ composition, localUserId });
    const client = createCoreClient({
      baseUrl: 'http://localhost',
      fetch: (input, init) => Promise.resolve(app.fetch(new Request(input, init))),
    });

    try {
      const ws = await client.operations['workspace.create']({
        name: 'Automation Refs WS',
        requestId: randomUUID(),
      });
      const thread = await client.operations['thread.create']({
        workspaceId: ws.id,
        requestId: randomUUID(),
        name: 'Auto Thread',
        visibility: 'workspace',
      });
      const wsKey = {
        scopeKind: 'workspace' as const,
        ownerId: ws.id,
        kind: 'workspace.settings' as const,
        instanceId: 'default',
      };
      const wsInitial = await client.operations['config.read']({ key: wsKey });
      const wsRev1 = await client.operations['config.apply']({
        requestId: randomUUID(),
        key: wsKey,
        targetGeneration: wsInitial.targetGeneration,
        expectedRevisionId: wsInitial.currentRevisionId,
        text: JSON.stringify({
          schemaVersion: 2,
          agents: [],
          internalRoles: [],
          roots: [],
        }),
        remove: false,
        reason: 'Seed ws settings rev1 for automation turn',
      });
      const srvRuntimeKey = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'server.runtime' as const,
        instanceId: 'default',
      };
      const srvInitial = await client.operations['config.read']({ key: srvRuntimeKey });
      const srvRev = await client.operations['config.apply']({
        requestId: randomUUID(),
        key: srvRuntimeKey,
        targetGeneration: srvInitial.targetGeneration,
        expectedRevisionId: srvInitial.currentRevisionId,
        text: JSON.stringify({ schemaVersion: 1, security: { pauseAgentWork: false } }),
        remove: false,
        reason: 'Seed server.runtime for automation turn',
      });

      const store = new AutomationStore(
        { dataRoot } as unknown as CoreDb,
        () => '2026-12-28T10:00:00.000Z'
      );
      const memberCaller = await workspaceUserCaller(
        { dataRoot, runtimeConfig },
        ws.id,
        localUserId
      );
      const memberAuth = {
        caller: memberCaller,
        actor: { kind: 'local' as const, userId: localUserId },
        userId: localUserId,
        requestId: randomUUID(),
        authentication: { credentialKind: 'local' as const, credentialId: null },
      };
      const createdAuto = await store.createAutomation(memberAuth, {
        workspaceId: ws.id,
        name: 'Pinned Schedule',
        threadId: thread.id,
        intervalSeconds: 300,
        prompt: 'Check status.',
      });
      await store.updateAutomation(memberAuth, ws.id, createdAuto.id, {
        expectedRevision: 1,
        status: 'active',
        scheduledAt: '2026-12-28T10:00:00.000Z',
      });
      const [occ] = await store.collectScanCandidates('2026-12-28T10:10:00.000Z');
      expect(occ).toBeDefined();

      const admittedRefs = [
        {
          key: {
            scopeKind: 'server' as const,
            ownerId: 'server',
            kind: 'server.runtime' as const,
            instanceId: 'default',
          },
          revisionId: srvRev.revisionId,
          documentDigest: srvRev.documentDigest,
        },
        {
          key: wsKey,
          revisionId: wsRev1.revisionId,
          documentDigest: wsRev1.documentDigest,
        },
      ];

      const historyScope = workspaceHistory(dataRoot, ws.id, CORE_CALLER);
      const wsTargetRead = await workspaceTarget(dataRoot, ws.id, { access: 'read' });

      // 1. Refused automation admission (missing Core scheduler reservation) MUST leave ZERO stray turn_config_refs rows!
      await expect(
        createAutomationTurn(historyScope, {
          queueEntryId: occ!.queueEntryId,
          generation: occ!.generation,
          turnId: occ!.turnId,
          threadId: occ!.snapshot.threadId,
          triggerActor: occ!.snapshot.actor,
          agentId: 'agent-auto',
          agentProfileId: null,
          captureCoverage: { scope: 'server', value: 'off' },
          configRefs: admittedRefs,
          requestId: occ!.requestId,
        })
      ).rejects.toThrow();
      expect(
        await getCoreStorageClient(dataRoot).read(
          wsTargetRead,
          configStorageOperations.ops.readTurnConfigRefs,
          { workspaceId: ws.id, turnId: occ!.turnId }
        )
      ).toEqual([]);

      // 2. Real Core scheduler reservation + createAutomationTurn commits Turn + turn_config_refs atomically in one Workspace tx!
      await enqueueSchedulerAdmissionOffMain(
        dataRoot,
        {
          queueEntryId: occ!.queueEntryId,
          backendId: 'nanohost',
          requestId: occ!.requestId,
          workspaceId: ws.id,
          threadId: thread.id,
          turnId: occ!.turnId,
          inputRef: {
            owner: { kind: 'workspace', workspaceId: ws.id },
            inputId: deriveEntityId('it', ['task-user', occ!.turnId]),
            digest: occ!.inputDigest,
          },
          workerStorageChoice: { kind: 'fresh', goalId: null, taskId: null },
          requestedAgentId: 'agent-auto',
          triggerActor: occ!.snapshot.actor,
          now: () => '2026-12-28T10:10:01.000Z',
        },
        CORE_CALLER
      );
      const autoTurn = await createAutomationTurn(historyScope, {
        queueEntryId: occ!.queueEntryId,
        generation: occ!.generation,
        turnId: occ!.turnId,
        threadId: occ!.snapshot.threadId,
        triggerActor: occ!.snapshot.actor,
        agentId: 'agent-auto',
        agentProfileId: null,
        captureCoverage: { scope: 'server', value: 'off' },
        configRefs: admittedRefs,
        requestId: occ!.requestId,
      });
      expect(autoTurn.id).toBe(occ!.turnId);

      const storedAutoRefs = await getCoreStorageClient(dataRoot).read(
        wsTargetRead,
        configStorageOperations.ops.readTurnConfigRefs,
        { workspaceId: ws.id, turnId: occ!.turnId }
      );
      expect(storedAutoRefs).toEqual(admittedRefs);

      // 3. Exact replay succeeds idempotently; conflicting ref on replay is rejected without overwriting!
      await expect(
        createAutomationTurn(historyScope, {
          queueEntryId: occ!.queueEntryId,
          generation: occ!.generation,
          turnId: occ!.turnId,
          threadId: occ!.snapshot.threadId,
          triggerActor: occ!.snapshot.actor,
          agentId: 'agent-auto',
          agentProfileId: null,
          captureCoverage: { scope: 'server', value: 'off' },
          configRefs: admittedRefs,
          requestId: occ!.requestId,
        })
      ).resolves.toMatchObject({ id: occ!.turnId });

      await expect(
        createAutomationTurn(historyScope, {
          queueEntryId: occ!.queueEntryId,
          generation: occ!.generation,
          turnId: occ!.turnId,
          threadId: occ!.snapshot.threadId,
          triggerActor: occ!.snapshot.actor,
          agentId: 'agent-auto',
          agentProfileId: null,
          captureCoverage: { scope: 'server', value: 'off' },
          configRefs: [
            {
              key: wsKey,
              revisionId: 'crev_conflicting',
              documentDigest: 'sha256:conflicting',
            },
          ],
          requestId: occ!.requestId,
        })
      ).rejects.toThrow();
      expect(
        await getCoreStorageClient(dataRoot).read(
          wsTargetRead,
          configStorageOperations.ops.readTurnConfigRefs,
          { workspaceId: ws.id, turnId: occ!.turnId }
        )
      ).toEqual(admittedRefs);
    } finally {
      vault.lock();
    }
  });

  it('refreshes a restored fileless Workspace off-Main from SQLite without reading legacy files and preserves Channel refusal across restore and unreadable replaced state', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s2-ws-refresh-'));
    tempRoots.push(dataRoot);
    const freshInit = await admitDataRootForBoot(dataRoot);
    ensureLayout(dataRoot);
    await prepareDatabases(dataRoot, {
      freshInitialization: freshInit,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const localUserId = await ensureLocalUserOffMain(dataRoot, { freshInitialization: freshInit });
    ensureUserLayout(dataRoot, localUserId);

    const startup = loadStartupBootAndConfig({
      dataRoot,
      env: { OPENKIT_CORE_MODE: 'local' },
    });
    const bootId = createBootId();
    const stopping = new AbortController();
    const vault = createVaultUnlockState({ dataRoot });
    const runtimeConfig = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot: startup.initialSnapshot,
      s2ConfigActive: startup.s2ConfigActive,
    });
    const composition = composeCore(
      {
        dataRoot,
        deploymentId: 'dep_0195f000-0000-7000-8000-000000000126',
        mode: startup.mode,
        bootId,
        releaseIdentity: readBootReleaseIdentity().build,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
        runtimeConfig,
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
    for (const module of composition.modules) await module.recover?.();
    const app = createApp({ composition, localUserId });
    const client = createCoreClient({
      baseUrl: 'http://localhost',
      fetch: (input, init) => Promise.resolve(app.fetch(new Request(input, init))),
    });

    try {
      const ws = await client.operations['workspace.create']({
        name: 'Restored SQLite WS',
        requestId: randomUUID(),
      });
      const wsSettingsKey = {
        scopeKind: 'workspace' as const,
        ownerId: ws.id,
        kind: 'workspace.settings' as const,
        instanceId: 'default',
      };
      const initial = await client.operations['config.read']({ key: wsSettingsKey });
      const appliedSettings = await client.operations['config.apply']({
        requestId: randomUUID(),
        key: wsSettingsKey,
        targetGeneration: initial.targetGeneration,
        expectedRevisionId: initial.currentRevisionId,
        text: JSON.stringify({
          schemaVersion: 2,
          channels: 'off',
          agents: [],
          internalRoles: [],
          roots: [],
        }),
        remove: false,
        reason: 'Commit channels: off on fileless Workspace',
      });

      // Remove the Workspace config/ directory to prove post-swap SQLite refresh reads ZERO files!
      rmSync(join(dataRoot, 'workspaces', ws.id, 'config'), { recursive: true, force: true });
      expect(existsSync(join(dataRoot, 'workspaces', ws.id, 'config', 'workspace.jsonc'))).toBe(
        false
      );
      expect(existsSync(join(dataRoot, 'workspaces', ws.id, 'config', 'data-sources.jsonc'))).toBe(
        false
      );

      // Fresh RuntimeConfigManager (simulating pre-swap stale view) refreshes atomically off-Main from SQLite!
      const staleManager = createRuntimeConfigManager({
        dataRoot,
        initialSnapshot: startup.initialSnapshot,
        s2ConfigActive: true,
      });
      expect(staleManager.current().workspaceConfigs).toEqual([]);

      let assertRan = false;
      const refreshed = await publishActiveWorkspaceConfigFromS2Storage(
        dataRoot,
        staleManager,
        ws.id,
        {
          assertCurrent: () => {
            assertRan = true;
          },
        }
      );
      expect(assertRan).toBe(true);
      expect(staleManager.refusesChannels(ws.id)).toBe(true);
      expect(
        refreshed.committedConfigRefs.get(`workspace:${ws.id}:workspace.settings:default`)
      ).toEqual({
        key: wsSettingsKey,
        revisionId: appliedSettings.revisionId,
        documentDigest: appliedSettings.documentDigest,
      });

      // Channel refusal SQL helper: null/unreadable replaced DB fails closed to 'unreadable' and keeps refusal in staged SQLite!
      const stagedFixture = createStorageFixture([localUserId]);
      const stagedWsId = stagedFixture.workspaceId;
      const stagedWsSettingsKey = {
        scopeKind: 'workspace' as const,
        ownerId: stagedWsId,
        kind: 'workspace.settings' as const,
        instanceId: 'default',
      };
      expect(readReplacedWorkspaceChannelsStateInSql(null, stagedWsId)).toBe('unreadable');
      try {
        const stagedSql: ConfigSqlHandle = {
          get: <T = Record<string, unknown>>(s: string, ...p: unknown[]) =>
            stagedFixture.workspace.prepare(s).get(...p) as T | undefined,
          all: <T = Record<string, unknown>>(s: string, ...p: unknown[]) =>
            stagedFixture.workspace.prepare(s).all(...p) as T[],
          run: (s: string, ...p: unknown[]) => ({
            changes: stagedFixture.workspace.prepare(s).run(...p).changes,
          }),
        };
        initializeConfigRevisionInTx(stagedSql, workspaceSettingsKindDescriptor, {
          key: stagedWsSettingsKey,
          origin: 'shipped-defaults',
          document: {
            schemaVersion: 2,
            agents: [],
            internalRoles: [],
            assistant: { repositoryInspection: { enabled: true, excludedPaths: [] } },
            roots: [],
          },
          auditEventId: 'aud_backup_on',
          publishedAt: '2026-12-28T09:00:00.000Z',
          targetGeneration: '1',
        });
        expect(readReplacedWorkspaceChannelsStateInSql(stagedSql, stagedWsId)).toBe('on');

        let auditHookCalled = false;
        const keepRefusalAudit = prepareAuditEvent({
          workspaceId: stagedWsId,
          action: 'workspace.channels.keep-refusal',
          category: 'command',
          actor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
          requestId: 'req_keep_unreadable',
          outcome: 'succeeded',
          resource: `workspace:${stagedWsId}`,
          severity: 'info',
          now: new Date('2026-12-28T10:00:00.000Z'),
          summary:
            'The backup allowed Channels. The restored Workspace refuses them, because the replaced one could not be read.',
        });
        const kept = controlStoreFor(stagedFixture.workspace).write((tx) =>
          keepChannelRefusalInSql({
            stagedTx: stagedSql,
            workspaceId: stagedWsId,
            targetGeneration: '2',
            actor: { kind: 'user', id: localUserId },
            requestId: 'req_keep_unreadable',
            decisionId: null,
            auditEventId: keepRefusalAudit.id,
            publishedAt: '2026-12-28T10:00:00.000Z',
            replacedState: {
              channels: readReplacedWorkspaceChannelsStateInSql(null, stagedWsId),
              hasOpenRefusal: false,
              liveBlocked: false,
            },
            onRecordKeepRefusalAudit: () => {
              appendAuditEvent(tx, keepRefusalAudit);
              auditHookCalled = true;
            },
          })
        );
        expect(kept.addedRefusal).toBe(true);
        expect(kept.revisionId).toBeTruthy();
        expect(auditHookCalled).toBe(true);
        expect(readReplacedWorkspaceChannelsStateInSql(stagedSql, stagedWsId)).toBe('off');
      } finally {
        await stagedFixture.close();
      }
    } finally {
      vault.lock();
    }
  });

  it('serves standing S2 schemas via runtime.schemas with real auth and zero file readers, and round-trips Agent connector selection through config.* live projection, Turn supply, and restart', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s2-conn-schemas-'));
    tempRoots.push(dataRoot);
    const freshInit = await admitDataRootForBoot(dataRoot);
    ensureLayout(dataRoot);
    await prepareDatabases(dataRoot, {
      freshInitialization: freshInit,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const localUserId = await ensureLocalUserOffMain(dataRoot, { freshInitialization: freshInit });
    ensureUserLayout(dataRoot, localUserId);
    await shutdownCoreStorageClient(dataRoot, { drain: true });
    applyPendingS2ScopedDdl(userDbPath(dataRoot, localUserId), 'user');

    const bootLocal = () => {
      const bootId = createBootId();
      const vault = createVaultUnlockState({ dataRoot });
      const startup = loadStartupBootAndConfig({
        dataRoot,
        env: { OPENKIT_CORE_MODE: 'local' },
      });
      const runtimeConfig = createRuntimeConfigManager({
        dataRoot,
        initialSnapshot: startup.initialSnapshot,
        s2ConfigActive: startup.s2ConfigActive,
      });
      const composition = composeCore(
        {
          dataRoot,
          deploymentId: 'dep_0195f000-0000-7000-8000-000000000171',
          mode: 'local',
          bootId,
          releaseIdentity: readBootReleaseIdentity().build,
          releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
          runtimeConfig,
          vault,
          fileAdmission: new FileStorageAdmission(dataRoot, () =>
            BigInt(DEFAULT_FILE_RESERVE_BYTES)
          ),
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
          shutdown: new AbortController().signal,
        },
        {}
      );
      const app = createApp({ composition, localUserId });
      const client = createCoreClient({
        baseUrl: 'http://localhost',
        fetch: (input, init) => Promise.resolve(app.fetch(new Request(input, init))),
      });
      return { composition, runtimeConfig, vault, app, client };
    };

    const marker = 'openkit.agent-connectors.v1';
    const agentKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'agent' as const,
      instanceId: 'codex-conn',
    };
    const baseAgent = {
      schemaVersion: 2,
      id: 'codex-conn',
      displayName: 'Codex Connector Agent',
      models: { preferredLogicalModelId: 'core', allowedLogicalModelIds: ['core'] },
      runtime: {
        adapter: 'codex',
        kind: 'container',
        binaries: [{ id: 'codex', path: '/usr/local/bin/codex' }],
        image: { kind: 'reference', pullPolicy: 'if-not-present', ref: 'img:1' },
      },
      mcp: [{ id: 'orders' }],
    };

    let workspaceId = '';
    let finalRevisionId = '';
    const inst1 = bootLocal();
    try {
      await hydrateRuntimeConfigFromS2Storage(dataRoot, inst1.runtimeConfig);

      // 1. Standing schema discovery via runtime.schemas({}) works on a fileless current root with zero file readers and zero publication effect.
      expect(existsSync(legacyMixedServerConfigPath(dataRoot))).toBe(false);
      const countCoreRows = () => {
        const db = new Database(coreDbPath(dataRoot), { readonly: true });
        try {
          return {
            revisions: (
              db.prepare(`SELECT COUNT(*) AS c FROM config_revisions`).get() as { c: number }
            ).c,
            decisions: (
              db.prepare(`SELECT COUNT(*) AS c FROM permission_decisions`).get() as { c: number }
            ).c,
            audits: (db.prepare(`SELECT COUNT(*) AS c FROM audit_events`).get() as { c: number }).c,
          };
        } finally {
          db.close();
        }
      };
      const countsBeforeSchemas = countCoreRows();
      const discovered = await inst1.client.operations['runtime.schemas']({});
      expect(discovered.schemas.map((entry) => entry.kind)).toEqual([...CONFIG_KIND_IDS]);
      const agentSchema = discovered.schemas.find((entry) => entry.kind === 'agent');
      expect(agentSchema?.title).toBeTruthy();
      expect(JSON.stringify(agentSchema?.schema)).toContain('"connectors"');
      expect(JSON.stringify(agentSchema?.schema)).toContain('"requiredFeatures"');
      expect(JSON.stringify(discovered)).not.toContain('server.jsonc');
      expect(countCoreRows()).toEqual(countsBeforeSchemas);

      // Legacy file read/write operations stay strictly guarded once S2 authority is active (checked below after rev1).

      // 2. Live Agent connector round-trip through config.validate / config.apply / config.read + live projection + Turn supply check.
      const ws = await inst1.client.operations['workspace.create']({
        name: 'Connector Check WS',
        requestId: randomUUID(),
      });
      workspaceId = ws.id;

      const initialRead = await inst1.client.operations['config.read']({ key: agentKey });
      expect(initialRead.currentRevisionId).toBeNull();
      const targetGeneration = initialRead.targetGeneration;

      // Reject unmarked connectors and malformed marked connectors on config.validate.
      for (const badDoc of [
        { ...baseAgent, connectors: ['orders'] },
        { ...baseAgent, requiredFeatures: [marker] },
        { ...baseAgent, requiredFeatures: [marker], connectors: ['orders', 'orders'] },
        {
          ...baseAgent,
          requiredFeatures: [marker],
          connectors: ['orders'],
          profiles: [{ id: 'p1', connectors: ['issues'] }],
        },
      ]) {
        const check = await inst1.client.operations['config.validate']({
          key: agentKey,
          expectedRevisionId: null,
          text: JSON.stringify(badDoc),
        });
        expect(check.valid).toBe(false);
      }

      // Apply without opt-in -> connectors undefined in read & live runtimeConfig.
      const rev1 = await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: agentKey,
        targetGeneration,
        expectedRevisionId: null,
        text: JSON.stringify(baseAgent),
        remove: false,
        reason: 'Create base agent without connector opt-in',
      });
      expect(rev1.outcome).toBe('active');
      expect(
        inst1.runtimeConfig.current().agentManifests.find((a) => a.id === 'codex-conn')?.connectors
      ).toBeUndefined();

      // With active S2 authority, runtime.schemas({}) continues serving standing S2 schemas while legacy file mutations & reload fail closed.
      const discoveredOnActiveS2 = await inst1.client.operations['runtime.schemas']({});
      expect(discoveredOnActiveS2.schemas.map((entry) => entry.kind)).toEqual([...CONFIG_KIND_IDS]);
      await expect(inst1.client.operations['runtime.reload']({})).rejects.toMatchObject({
        status: 409,
        code: 'legacy_config_retired_on_s2_root',
      });
      await expect(
        inst1.client.operations['runtime.file-update']({
          id: 'server.jsonc',
          kind: 'server',
          content: '{"schemaVersion":1,"mode":"local"}\n',
          expectedRevision: 'rev-1',
        })
      ).rejects.toMatchObject({
        status: 409,
        code: 'legacy_config_retired_on_s2_root',
      });

      // Apply explicitly empty opt-in -> connectors === [] and Turn supply returns [].
      const emptyText = JSON.stringify({
        ...baseAgent,
        requiredFeatures: [marker],
        connectors: [],
      });
      const validateEmpty = await inst1.client.operations['config.validate']({
        key: agentKey,
        expectedRevisionId: rev1.revisionId,
        text: emptyText,
      });
      expect(validateEmpty.valid).toBe(true);
      expect(validateEmpty.widening).toBe(true);
      expect(validateEmpty.horizons).toContainEqual({
        fieldPath: 'connectors',
        horizon: 'turn-admission',
      });

      const rev2 = await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: agentKey,
        targetGeneration,
        expectedRevisionId: rev1.revisionId,
        text: emptyText,
        remove: false,
        reason: 'Enable explicit empty Server connector selection',
      });
      const liveEmpty = inst1.runtimeConfig
        .current()
        .agentManifests.find((a) => a.id === 'codex-conn');
      expect(liveEmpty?.requiredFeatures).toEqual([marker]);
      expect(liveEmpty?.connectors).toEqual([]);
      await expect(
        readWorkerConnectorSupply(dataRoot, workspaceId, liveEmpty?.connectors ?? [], inst1.vault)
      ).resolves.toEqual([]);

      // Apply ordered distinct Server connector IDs -> preserved in config.read, live runtimeConfig, and Turn supply refusal on absent catalog entries.
      const orderedText = JSON.stringify({
        ...baseAgent,
        requiredFeatures: [marker],
        connectors: ['issues', 'orders'],
      });
      const rev3 = await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: agentKey,
        targetGeneration,
        expectedRevisionId: rev2.revisionId,
        text: orderedText,
        remove: false,
        reason: 'Select ordered Server connectors',
      });
      finalRevisionId = rev3.revisionId;

      const readAfter = await inst1.client.operations['config.read']({ key: agentKey });
      expect(readAfter.currentRevisionId).toBe(finalRevisionId);
      const readParsed = readAfter.document as Record<string, unknown>;
      expect(readParsed.requiredFeatures).toEqual([marker]);
      expect(readParsed.connectors).toEqual(['issues', 'orders']);
      expect(readParsed.mcp).toEqual([{ id: 'orders' }]);

      const liveOrdered = inst1.runtimeConfig
        .current()
        .agentManifests.find((a) => a.id === 'codex-conn');
      expect(liveOrdered?.requiredFeatures).toEqual([marker]);
      expect(liveOrdered?.connectors).toEqual(['issues', 'orders']);
      expect(liveOrdered?.mcp).toEqual([{ id: 'orders' }]);
      await expect(
        readWorkerConnectorSupply(dataRoot, workspaceId, liveOrdered?.connectors ?? [], inst1.vault)
      ).rejects.toMatchObject({ code: 'worker_connector_unavailable' });
    } finally {
      inst1.vault.lock();
    }

    // 3. Full restart: persisted Agent connector selection hydrates cleanly from SQLite with zero disk files.
    await shutdownCoreStorageClient(dataRoot, { drain: true });
    expect(existsSync(join(dataRoot, 'config', 'agents', 'codex-conn.agent.jsonc'))).toBe(false);
    const inst2 = bootLocal();
    try {
      await hydrateRuntimeConfigFromS2Storage(dataRoot, inst2.runtimeConfig);
      const hydratedAgent = inst2.runtimeConfig
        .current()
        .agentManifests.find((a) => a.id === 'codex-conn');
      expect(hydratedAgent?.requiredFeatures).toEqual([marker]);
      expect(hydratedAgent?.connectors).toEqual(['issues', 'orders']);
      expect(hydratedAgent?.mcp).toEqual([{ id: 'orders' }]);
      const restartedRead = await inst2.client.operations['config.read']({ key: agentKey });
      expect(restartedRead.currentRevisionId).toBe(finalRevisionId);
    } finally {
      inst2.vault.lock();
    }

    // 4. Server-mode unauthorized caller refusal on runtime.schemas({}) (unauthenticated HTTP call).
    const serverRoot = mkdtempSync(join(tmpdir(), 'openkit-s2-schemas-auth-'));
    tempRoots.push(serverRoot);
    const srvInit = await admitDataRootForBoot(serverRoot);
    ensureLayout(serverRoot);
    await prepareDatabases(serverRoot, {
      freshInitialization: srvInit,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const srvBootId = createBootId();
    const srvVault = createVaultUnlockState({ dataRoot: serverRoot });
    const srvStartup = loadStartupBootAndConfig({
      dataRoot: serverRoot,
      env: { OPENKIT_CORE_MODE: 'server', BETTER_AUTH_SECRET: 's'.repeat(40) },
    });
    const srvRuntime = createRuntimeConfigManager({
      dataRoot: serverRoot,
      initialSnapshot: srvStartup.initialSnapshot,
      s2ConfigActive: srvStartup.s2ConfigActive,
    });
    try {
      const srvComp = composeCore(
        {
          dataRoot: serverRoot,
          deploymentId: 'dep_0195f000-0000-7000-8000-000000000172',
          mode: 'server',
          bootId: srvBootId,
          releaseIdentity: readBootReleaseIdentity().build,
          releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
          runtimeConfig: srvRuntime,
          vault: srvVault,
          fileAdmission: new FileStorageAdmission(serverRoot, () =>
            BigInt(DEFAULT_FILE_RESERVE_BYTES)
          ),
          readiness: () => computeBootReadinessSnapshot({ bootId: srvBootId }),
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
          shutdown: new AbortController().signal,
        },
        {}
      );
      const srvApp = createApp({ composition: srvComp });
      const unauthResponse = await srvApp.fetch(
        new Request('http://localhost/api/app/operations/runtime.schemas', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
      );
      expect(unauthResponse.status).toBe(401);
      const bodyText = await unauthResponse.text();
      expect(bodyText).not.toContain('server.runtime');
      expect(bodyText).not.toContain('connectors');
    } finally {
      srvVault.lock();
    }
  });

  it('fails closed with 409 recovery_required when unarchiving a Workspace missing its standing settings head while a healthy sibling Workspace keeps working', async () => {
    const team = await seedTeam();
    try {
      let core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
      const createReqId = randomUUID();
      const damaged = ok(
        await core.call(
          'workspace.create',
          { requestId: createReqId, name: 'Damaged Archive' },
          team.owner.session,
          createReqId
        )
      );
      const archiveReqId = randomUUID();
      expect(
        ok(
          await core.call(
            'workspace.archive',
            { workspaceId: damaged.id },
            team.owner.session,
            archiveReqId
          )
        ).state
      ).toBe('archived');
      await core.stop();

      const damagedDb = new Database(
        workspaceGenerationPath(workspaceLiveDir(team.dataRoot, damaged.id), damaged.id, 1)
      );
      try {
        damagedDb.pragma('foreign_keys = OFF');
        const settingsHeadRow = () =>
          damagedDb
            .prepare(
              'SELECT COUNT(*) AS count FROM config_heads WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ?'
            )
            .get('workspace', damaged.id, 'workspace.settings', 'default') as { count: number };
        expect(settingsHeadRow().count).toBe(1);
        damagedDb.exec('DROP TRIGGER IF EXISTS config_heads_no_delete');
        damagedDb
          .prepare(
            'DELETE FROM config_heads WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ?'
          )
          .run('workspace', damaged.id, 'workspace.settings', 'default'); // write-time-exception: damage-class setup removing standing Workspace settings head from an archived Workspace database
        ensureConfigSpineSchema(
          {
            get: <T = Record<string, unknown>>(s: string, ...p: unknown[]) =>
              damagedDb.prepare(s).get(...p) as T | undefined,
            all: <T = Record<string, unknown>>(s: string, ...p: unknown[]) =>
              damagedDb.prepare(s).all(...p) as T[],
            run: (s: string, ...p: unknown[]) => ({
              changes: damagedDb.prepare(s).run(...p).changes,
            }),
          },
          'workspace'
        );
        expect(settingsHeadRow().count).toBe(0);
        damagedDb.pragma('wal_checkpoint(TRUNCATE)');
      } finally {
        damagedDb.close();
      }

      core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
      const unarchiveReqId = randomUUID();
      const unarchiveReply = await core.call(
        'workspace.unarchive',
        { workspaceId: damaged.id },
        team.owner.session,
        unarchiveReqId
      );
      expect({
        status: unarchiveReply.status,
        code: unarchiveReply.body?.error?.code ?? unarchiveReply.body?.code,
      }).toEqual({
        status: 409,
        code: 'recovery_required',
      });

      const fencedRead = await core.call(
        'config.read',
        {
          key: {
            scopeKind: 'workspace',
            ownerId: damaged.id,
            kind: 'workspace.settings',
            instanceId: 'default',
          },
        },
        team.administrator.session
      );
      expect({
        status: fencedRead.status,
        code: fencedRead.body?.error?.code ?? fencedRead.body?.code,
      }).toEqual({
        status: 409,
        code: 'recovery_required',
      });

      // Healthy sibling Workspace stays active and continues serving reads, config, and Notebook writes.
      const siblingRead = ok(
        await core.call('workspace.read', { workspaceId: team.workspaceId }, team.owner.session)
      );
      expect(siblingRead.id).toBe(team.workspaceId);
      const siblingSettings = ok(
        await core.call(
          'config.read',
          {
            key: {
              scopeKind: 'workspace',
              ownerId: team.workspaceId,
              kind: 'workspace.settings',
              instanceId: 'default',
            },
          },
          team.administrator.session
        )
      );
      expect(siblingSettings.currentRevisionId).toBeTruthy();
      const siblingNotebook = openNotebook(() => core, team.workspaceId, team.owner);
      ok(
        await siblingNotebook.create(
          'healthy-sibling-note',
          siblingNotebook.text('healthy-sibling-note', 'Sibling keeps working.')
        )
      );
      expect(await siblingNotebook.ids()).toContain('healthy-sibling-note');
    } finally {
      await disposeCores();
    }
  });

  it('refuses live Workspace activation with 409 recovery_required when four consecutive completed settings writes land after readWorkspaceIdentity without losing committed state, and succeeds after three interruptions or on uncontested replay', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s2-ws-activation-order-'));
    tempRoots.push(dataRoot);
    const freshInit = await admitDataRootForBoot(dataRoot);
    ensureLayout(dataRoot);
    await prepareDatabases(dataRoot, {
      freshInitialization: freshInit,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const localUserId = await ensureLocalUserOffMain(dataRoot, { freshInitialization: freshInit });
    ensureUserLayout(dataRoot, localUserId);

    const startup = loadStartupBootAndConfig({
      dataRoot,
      env: { OPENKIT_CORE_MODE: 'local' },
    });
    const stopping = new AbortController();
    const vault = createVaultUnlockState({ dataRoot });

    const openClientForRuntime = (runtimeConfig: ReturnType<typeof createRuntimeConfigManager>) => {
      const bootId = createBootId();
      const composition = composeCore(
        {
          dataRoot,
          deploymentId: 'dep_0195f000-0000-7000-8000-000000000188',
          mode: startup.mode,
          bootId,
          releaseIdentity: readBootReleaseIdentity().build,
          releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
          runtimeConfig,
          vault,
          fileAdmission: new FileStorageAdmission(dataRoot, () =>
            BigInt(DEFAULT_FILE_RESERVE_BYTES)
          ),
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
      const app = createApp({ composition, localUserId });
      const client = createCoreClient({
        baseUrl: 'http://localhost',
        fetch: (input, init) => Promise.resolve(app.fetch(new Request(input, init))),
      });
      return { composition, client };
    };

    try {
      const seedRuntime = createRuntimeConfigManager({
        dataRoot,
        initialSnapshot: startup.initialSnapshot,
        s2ConfigActive: startup.s2ConfigActive,
      });
      const seeded = openClientForRuntime(seedRuntime);
      for (const module of seeded.composition.modules) await module.recover?.();

      const ws = await seeded.client.operations['workspace.create']({
        name: 'Ordered Activation WS',
        requestId: randomUUID(),
      });
      const wsSettingsKey = {
        scopeKind: 'workspace' as const,
        ownerId: ws.id,
        kind: 'workspace.settings' as const,
        instanceId: 'default',
      };
      const wsDataSourcesKey = {
        scopeKind: 'workspace' as const,
        ownerId: ws.id,
        kind: 'workspace.data-sources' as const,
        instanceId: 'default',
      };

      const initialDataSources = await seeded.client.operations['config.read']({
        key: wsDataSourcesKey,
      });
      const authoredDataSources = await seeded.client.operations['config.apply']({
        requestId: randomUUID(),
        key: wsDataSourcesKey,
        targetGeneration: initialDataSources.targetGeneration,
        expectedRevisionId: initialDataSources.currentRevisionId,
        text: JSON.stringify({
          schemaVersion: 2,
          sources: [
            {
              id: 'docs-source',
              kind: 'workspace-dir',
              displayName: 'Docs Source',
              locator: { kind: 'workspace-dir', relativePath: 'docs' },
              access: 'read-only',
              sensitivity: 'internal',
              allowedSlotKinds: ['input'],
              status: 'active',
            },
          ],
        }),
        remove: false,
        reason: 'Author nonempty Workspace data source before live activation order checks',
      });
      expect(authoredDataSources.revisionId).toBeTruthy();
      expect(authoredDataSources.documentDigest).toBeTruthy();

      const applyNextSettings = async (
        client: ReturnType<typeof createCoreClient>,
        pageId: string
      ) => {
        const current = await client.operations['config.read']({ key: wsSettingsKey });
        return client.operations['config.apply']({
          requestId: randomUUID(),
          key: wsSettingsKey,
          targetGeneration: current.targetGeneration,
          expectedRevisionId: current.currentRevisionId,
          text: JSON.stringify({
            schemaVersion: 2,
            agents: [],
            internalRoles: [],
            roots: [],
            knowledgeMaintenance: { enabled: false, reviewRequiredPageIds: [pageId] },
          }),
          remove: false,
          reason: `Completed settings write ${pageId}`,
        });
      };

      // Fresh runtime manager without hydrated Workspace data sources; settings writes land through
      // the composed client on this exact runtime manager right after each readWorkspaceIdentity.
      const exhaustedRuntime = createRuntimeConfigManager({
        dataRoot,
        initialSnapshot: startup.initialSnapshot,
        s2ConfigActive: true,
      });
      const exhaustedApp = openClientForRuntime(exhaustedRuntime);

      const storageClient = getCoreStorageClient(dataRoot);
      const originalRead = storageClient.read.bind(storageClient);
      let activeWriter = exhaustedApp.client;
      let remainingInterruptions = 4;
      let identityReadCount = 0;
      let writeIndex = 0;
      let inInterruptingWrite = false;
      let committedSettingsRevs: string[] = [];

      const readSpy = vi.spyOn(storageClient, 'read').mockImplementation((async (
        ...args: Parameters<typeof storageClient.read>
      ) => {
        const [, op, payload] = args;
        const result = await originalRead(...args);
        if (
          !inInterruptingWrite &&
          op === configStorageOperations.ops.readWorkspaceIdentity &&
          (payload as { workspaceId?: string } | undefined)?.workspaceId === ws.id
        ) {
          identityReadCount += 1;
          if (remainingInterruptions > 0) {
            remainingInterruptions -= 1;
            writeIndex += 1;
            inInterruptingWrite = true;
            try {
              const applied = await applyNextSettings(activeWriter, `interruption-${writeIndex}`);
              committedSettingsRevs.push(applied.revisionId!);
            } finally {
              inInterruptingWrite = false;
            }
          }
        }
        return result;
      }) as typeof storageClient.read);

      try {
        // 1. Four consecutive completed settings writes after readWorkspaceIdentity exhaust retries
        //    and fail closed with 409 recovery_required without losing committed state.
        await expect(
          publishActiveWorkspaceConfigFromS2Storage(dataRoot, exhaustedRuntime, ws.id)
        ).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
        expect(identityReadCount).toBe(4);
        expect(committedSettingsRevs).toHaveLength(4);
        expect(
          exhaustedRuntime
            .current()
            .workspaceDataSourceCatalogs.find((entry) => entry.workspaceId === ws.id)
        ).toBeUndefined();

        const storedSettingsAfterExhaustion = await exhaustedApp.client.operations['config.read']({
          key: wsSettingsKey,
        });
        expect(storedSettingsAfterExhaustion.currentRevisionId).toBe(committedSettingsRevs[3]);
        expect(
          (
            storedSettingsAfterExhaustion.document as {
              knowledgeMaintenance?: { reviewRequiredPageIds?: string[] };
            }
          ).knowledgeMaintenance?.reviewRequiredPageIds
        ).toEqual(['interruption-4']);
        const storedSourcesAfterExhaustion = await exhaustedApp.client.operations['config.read']({
          key: wsDataSourcesKey,
        });
        expect(storedSourcesAfterExhaustion.currentRevisionId).toBe(authoredDataSources.revisionId);
        expect(
          (
            storedSourcesAfterExhaustion.document as {
              sources?: Array<{ id: string }>;
            }
          ).sources?.map((s) => s.id)
        ).toEqual(['docs-source']);

        // 2. Control: uncontested replay succeeds and installs the actual authored source and ref.
        remainingInterruptions = 0;
        identityReadCount = 0;
        const replayed = await publishActiveWorkspaceConfigFromS2Storage(
          dataRoot,
          exhaustedRuntime,
          ws.id
        );
        expect(identityReadCount).toBe(1);
        expect(
          replayed.workspaceDataSourceCatalogs
            .find((entry) => entry.workspaceId === ws.id)
            ?.catalog.sources.map((s) => s.id)
        ).toEqual(['docs-source']);
        expect(
          replayed.committedConfigRefs.get(`workspace:${ws.id}:workspace.data-sources:default`)
        ).toEqual({
          key: wsDataSourcesKey,
          revisionId: authoredDataSources.revisionId,
          documentDigest: authoredDataSources.documentDigest,
        });
        expect(
          replayed.committedConfigRefs.get(`workspace:${ws.id}:workspace.settings:default`)
            ?.revisionId
        ).toBe(committedSettingsRevs[3]);

        // 3. Control: three consecutive interruptions then a clean fourth attempt succeeds and
        //    installs the latest settings plus the actual authored data source and matching ref.
        const settledRuntime = createRuntimeConfigManager({
          dataRoot,
          initialSnapshot: startup.initialSnapshot,
          s2ConfigActive: true,
        });
        const settledApp = openClientForRuntime(settledRuntime);
        activeWriter = settledApp.client;
        remainingInterruptions = 3;
        identityReadCount = 0;
        committedSettingsRevs = [];

        const settled = await publishActiveWorkspaceConfigFromS2Storage(
          dataRoot,
          settledRuntime,
          ws.id
        );
        expect(identityReadCount).toBe(4);
        expect(committedSettingsRevs).toHaveLength(3);
        expect(
          settled.workspaceDataSourceCatalogs
            .find((entry) => entry.workspaceId === ws.id)
            ?.catalog.sources.map((s) => s.id)
        ).toEqual(['docs-source']);
        expect(
          settled.committedConfigRefs.get(`workspace:${ws.id}:workspace.data-sources:default`)
        ).toEqual({
          key: wsDataSourcesKey,
          revisionId: authoredDataSources.revisionId,
          documentDigest: authoredDataSources.documentDigest,
        });
        expect(
          settled.committedConfigRefs.get(`workspace:${ws.id}:workspace.settings:default`)
            ?.revisionId
        ).toBe(committedSettingsRevs[2]);
      } finally {
        readSpy.mockRestore();
      }
    } finally {
      vault.lock();
    }
  });
});
