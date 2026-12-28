// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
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
import { CONFIG_KIND_IDS, type ConfigScopeKind } from '@openkit/config-schema';
import { createCoreClient } from '@openkit/core-client';
import { allocateEntityId, deriveEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { ensureLocalUserOffMain } from '../auth/identity-storage.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { computeBootReadinessSnapshot, createBootId } from '../bootstrap/readiness.js';
import { composeCore } from '../composition/compose.js';
import { convertA1DataRootInStaging } from '../config/a1-root-converter.js';
import { bootConfigPath, legacyMixedServerConfigPath } from '../config/boot-config.js';
import { workspaceSettingsKindDescriptor } from '../config/config-kind-descriptors.js';
import {
  hydrateRuntimeConfigFromS2Storage,
  refreshRestoredWorkspaceConfigFromS2Storage,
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
import { createTurnAdmission, pinTurnConfigRefs } from '../turns/turn-admission.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import {
  keepChannelRefusalInSql,
  readReplacedWorkspaceChannelsStateInSql,
} from '../workspace/channel-refusal.js';
import { prepareDatabases } from './boot-preparation.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from './core-write-entry.js';
import { admitDataRootForBoot, type CoreDb } from './db.js';
import { DEFAULT_FILE_RESERVE_BYTES } from './file-reserve.js';
import { shutdownFileWorker } from './file-worker-client.js';
import {
  coreDbPath,
  ensureConfigTemplateSurface,
  ensureLayout,
  ensureUserLayout,
  userDbPath,
} from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { workspaceTarget } from './workspace-target.js';

const tempRoots: string[] = [];

afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await shutdownCoreStorageClient(root, { drain: true }).catch(() => undefined);
    await shutdownFileWorker(500).catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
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
    ensureLayout(dataRoot, { seedLegacyConfigTemplates: false });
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
      const validated = await client.operations['config.validate']({
        key: serverRuntimeKey,
        expectedRevisionId: null,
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
        targetGeneration: 'gen_1',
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
        targetGeneration: 'gen_1',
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
        targetGeneration: 'gen_1',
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
        targetGeneration: 'gen_1',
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
      const userApplied = await client.operations['config.apply']({
        requestId: randomUUID(),
        key: ownUserKey,
        targetGeneration: 'usr_gen_1',
        expectedRevisionId: null,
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
          targetGeneration: 'usr_gen_1',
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

  it('excludes competing active values on unconverted legacy and mixed roots at startup and caller boundaries', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s2-unconverted-'));
    tempRoots.push(dataRoot);
    const freshInitialization = await admitDataRootForBoot(dataRoot);
    ensureConfigTemplateSurface(dataRoot, {
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    ensureLayout(dataRoot);
    await prepareDatabases(dataRoot, {
      freshInitialization,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const localUserId = await ensureLocalUserOffMain(dataRoot, { freshInitialization });
    ensureUserLayout(dataRoot, localUserId);
    await shutdownCoreStorageClient(dataRoot, { drain: true });
    applyPendingS2ScopedDdl(userDbPath(dataRoot, localUserId), 'user');

    // Startup preserves §5.4 stopped-only conversion (never auto-converts live) on unconverted roots.
    const startup = loadStartupBootAndConfig({
      dataRoot,
      env: { OPENKIT_CORE_MODE: 'local' },
    });
    expect(startup.authority).toBe('unconverted-legacy');
    expect(startup.s2ConfigActive).toBe(false);
    expect(existsSync(legacyMixedServerConfigPath(dataRoot))).toBe(true);

    const bootId = createBootId();
    const stopping = new AbortController();
    const vault = createVaultUnlockState({ dataRoot });
    const runtimeConfig = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot: startup.initialSnapshot,
      s2ConfigActive: startup.s2ConfigActive,
    });
    try {
      const composition = composeCore(
        {
          dataRoot,
          deploymentId: 'dep_0195f000-0000-7000-8000-000000000101',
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

      const ownUserKey = {
        scopeKind: 'user' as const,
        ownerId: localUserId,
        kind: 'user.preferences' as const,
        instanceId: 'default',
      };

      // Unconverted legacy root MUST refuse config.apply so it cannot acquire competing SQLite values.
      await expect(
        client.operations['config.apply']({
          requestId: randomUUID(),
          key: ownUserKey,
          targetGeneration: 'usr_gen_1',
          expectedRevisionId: null,
          text: JSON.stringify({ schemaVersion: 1, workspaces: [] }),
          remove: false,
          reason: 'Must be refused on unconverted legacy root',
        })
      ).rejects.toMatchObject({
        status: 409,
        code: 'unconverted_root_requires_stopped_conversion',
      });

      // Unconverted legacy root MUST also refuse config.bundle-apply.
      const bundleDocText = JSON.stringify({ schemaVersion: 1, workspaces: [] });
      await expect(
        client.operations['config.bundle-apply']({
          requestId: randomUUID(),
          scopeKind: 'user',
          ownerId: localUserId,
          targetGeneration: 'usr_gen_1',
          expectedRevisions: { 'user.preferences/default': null },
          manifest: {
            schemaVersion: 1,
            requiredFeatures: [],
            scopeKind: 'user',
            documents: [
              {
                kind: 'user.preferences',
                instanceId: 'default',
                documentVersion: 1,
                path: 'user.preferences/default.json',
                byteLength: Buffer.byteLength(bundleDocText, 'utf8'),
                digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
              },
            ],
          },
          files: {
            'user.preferences/default.json': bundleDocText,
          },
          bindings: { credentials: {}, principals: {}, resources: {} },
          dryRun: false,
          reason: 'Must be refused on unconverted legacy root',
        })
      ).rejects.toMatchObject({
        status: 409,
        code: 'unconverted_root_requires_stopped_conversion',
      });

      // Verify zero S2 config heads were written into SQLite on the unconverted root.
      const heads = await client.operations['config.list']({
        scopeKind: 'user',
        ownerId: localUserId,
      });
      expect(heads.items).toEqual([]);

      // Adding config/boot.jsonc alongside config/server.jsonc creates an unconverted mixed root:
      // startup AND both config.apply and runtime.reload fail closed!
      writeFileSync(bootConfigPath(dataRoot), JSON.stringify({ schemaVersion: 1, mode: 'local' }));
      expect(() =>
        loadStartupBootAndConfig({ dataRoot, env: { OPENKIT_CORE_MODE: 'local' } })
      ).toThrow(/unconverted mixed/i);
      await expect(
        client.operations['config.apply']({
          requestId: randomUUID(),
          key: ownUserKey,
          targetGeneration: 'usr_gen_1',
          expectedRevisionId: null,
          text: JSON.stringify({ schemaVersion: 1, workspaces: [] }),
          remove: false,
          reason: 'Must be refused on mixed root',
        })
      ).rejects.toMatchObject({ status: 409, code: 'unconverted_mixed_root' });
      await expect(client.operations['runtime.reload']({})).rejects.toMatchObject({
        status: 409,
        code: 'unconverted_mixed_root',
      });
    } finally {
      vault.lock();
    }
  });

  it('persists fresh and stopped-converted S2 values across real startup restarts while refusing legacy file mutations and reload', async () => {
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
    ensureLayout(freshRoot, { seedLegacyConfigTemplates: false });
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
        targetGeneration: 'gen_1',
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

      const appliedUser = await boot1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: {
          scopeKind: 'user',
          ownerId: localUserId,
          kind: 'user.preferences',
          instanceId: 'default',
        },
        targetGeneration: 'usr_gen_1',
        expectedRevisionId: null,
        text: JSON.stringify({ schemaVersion: 1, workspaces: [] }),
        remove: false,
        reason: 'Persist fresh S2 user preferences across restart',
      });
      expect(appliedUser.outcome).toBe('active');

      // Legacy file mutation & reload MUST fail closed on an S2 root.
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
      await expect(boot2.client.operations['runtime.reload']({})).rejects.toMatchObject({
        status: 409,
        code: 'legacy_config_retired_on_s2_root',
      });
    } finally {
      boot2.vault.lock();
    }

    // Part B: Stopped-converted S2 root boots cleanly via loadBootConfig + Config.recover() without
    // config/server.jsonc or workspace.jsonc, serves converted SQLite values across restart, and
    // refuses legacy runtime.reload.
    const legacySrc = mkdtempSync(join(tmpdir(), 'openkit-s2-conv-src-'));
    const legacyRec = mkdtempSync(join(tmpdir(), 'openkit-s2-conv-rec-'));
    const convertedRoot = mkdtempSync(join(tmpdir(), 'openkit-s2-conv-cand-'));
    tempRoots.push(legacySrc, legacyRec, convertedRoot);

    const convInit = await admitDataRootForBoot(legacySrc);
    ensureConfigTemplateSurface(legacySrc, {
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    ensureLayout(legacySrc);
    await prepareDatabases(legacySrc, {
      freshInitialization: convInit,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const convUserId = await ensureLocalUserOffMain(legacySrc, { freshInitialization: convInit });
    ensureUserLayout(legacySrc, convUserId);

    // Create a real Workspace in legacySrc so core.sqlite workspace_registry + workspace DB exist.
    const legBootId = createBootId();
    const legVault = createVaultUnlockState({ dataRoot: legacySrc });
    const legRt = createRuntimeConfigManager({ dataRoot: legacySrc });
    let convWsId: string;
    let convWsDbRelPath: string;
    try {
      const legComp = composeCore(
        {
          dataRoot: legacySrc,
          deploymentId: 'dep_0195f000-0000-7000-8000-000000000103',
          mode: 'local',
          bootId: legBootId,
          releaseIdentity: readBootReleaseIdentity().build,
          releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
          runtimeConfig: legRt,
          vault: legVault,
          fileAdmission: new FileStorageAdmission(legacySrc, () =>
            BigInt(DEFAULT_FILE_RESERVE_BYTES)
          ),
          readiness: () => computeBootReadinessSnapshot({ bootId: legBootId }),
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
      const legApp = createApp({ composition: legComp, localUserId: convUserId });
      const legClient = createCoreClient({
        baseUrl: 'http://localhost',
        fetch: (input, init) => Promise.resolve(legApp.fetch(new Request(input, init))),
      });
      const ws = await legClient.operations['workspace.create']({
        name: 'Converted Restart WS',
        requestId: randomUUID(),
      });
      convWsId = ws.id;
      const wsTargetInfo = await workspaceTarget(legacySrc, convWsId);
      convWsDbRelPath = wsTargetInfo.dbPath.slice(legacySrc.length + 1);
    } finally {
      legVault.lock();
    }
    await shutdownCoreStorageClient(legacySrc, { drain: true });

    // Author legacy workspace.jsonc (channels: 'off') and user.jsonc on frozen source + recovery copy.
    mkdirSync(join(legacySrc, 'workspaces', convWsId, 'config'), { recursive: true });
    writeFileSync(
      join(legacySrc, 'workspaces', convWsId, 'config', 'workspace.jsonc'),
      JSON.stringify({
        schemaVersion: 1,
        workspace: { name: 'Converted Restart WS', channels: 'off' },
      })
    );
    mkdirSync(join(legacySrc, 'users', convUserId, 'config'), { recursive: true });
    writeFileSync(
      join(legacySrc, 'users', convUserId, 'config', 'user.jsonc'),
      JSON.stringify({ schemaVersion: 1, workspaces: [] })
    );
    mkdirSync(join(legacyRec, 'server'), { recursive: true });
    copyFileSync(
      join(legacySrc, 'server', 'layout.json'),
      join(legacyRec, 'server', 'layout.json')
    );

    // Run real stopped a1 conversion into convertedRoot, preserving core.sqlite schema parity
    // until M6 journals Core 0015 while converting Workspace + User standing config into SQLite.
    const converted = convertA1DataRootInStaging({
      sourceRoot: legacySrc,
      recoveryCopyRoot: legacyRec,
      candidateRoot: convertedRoot,
      sqlRunner: {
        runInTransaction(dbPath, fn) {
          mkdirSync(dirname(dbPath), { recursive: true });
          const db = new Database(dbPath);
          try {
            db.exec('BEGIN IMMEDIATE');
            const handle: ConfigSqlHandle = {
              get: <T = Record<string, unknown>>(s: string, ...p: unknown[]) =>
                db.prepare(s).get(...p) as T | undefined,
              all: <T = Record<string, unknown>>(s: string, ...p: unknown[]) =>
                db.prepare(s).all(...p) as T[],
              run: (s: string, ...p: unknown[]) => ({ changes: db.prepare(s).run(...p).changes }),
            };
            const out = fn(handle);
            db.exec('COMMIT');
            return out;
          } catch (error) {
            db.exec('ROLLBACK');
            throw error;
          } finally {
            db.close();
          }
        },
        resolveWorkspaceDbPath(root, wsId) {
          return join(
            root,
            wsId === convWsId ? convWsDbRelPath : join('workspaces', wsId, 'db', 'ws.sqlite')
          );
        },
      },
      conversionAuditEventId: 'aud_conv_restart',
      convertedAt: '2026-12-28T08:15:00.000Z',
    });
    expect(converted.retiredObsoleteFiles).toContain('config/server.jsonc');
    expect(converted.retiredObsoleteFiles).toContain(
      `workspaces/${convWsId}/config/workspace.jsonc`
    );
    expect(existsSync(legacyMixedServerConfigPath(convertedRoot))).toBe(false);
    expect(
      existsSync(join(convertedRoot, 'workspaces', convWsId, 'config', 'workspace.jsonc'))
    ).toBe(false);

    // Restore pre-0015 core.sqlite copy so Storage Worker's assertCurrentCoreSchema matches the
    // current journal (workspace/user SQLite hold the converted config_heads/config_revisions).
    copyFileSync(coreDbPath(legacySrc), coreDbPath(convertedRoot));
    // Operator provisions read-only config/boot.jsonc on candidateRoot.
    writeFileSync(
      bootConfigPath(convertedRoot),
      JSON.stringify({ schemaVersion: 1, mode: 'local' })
    );
    // Run real boot migrations/preparation on convertedRoot (just like index.ts boot phase).
    await prepareDatabases(convertedRoot, {
      freshInitialization: false,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });

    // Boot #1 of convertedRoot via real startup + Config.recover() (no server.jsonc, no workspace.jsonc!).
    const convBoot1 = await startFreshInstance(convertedRoot, convUserId, {});
    try {
      expect(convBoot1.startup.boot?.launchView.bootFilePresent).toBe(true);
      expect(convBoot1.runtimeConfig.refusesChannels(convWsId)).toBe(true);
      expect(
        convBoot1.runtimeConfig.current().userConfigs.some((u) => u.userId === convUserId)
      ).toBe(true);
      await expect(convBoot1.client.operations['runtime.reload']({})).rejects.toMatchObject({
        status: 409,
        code: 'legacy_config_retired_on_s2_root',
      });
    } finally {
      convBoot1.vault.lock();
    }

    // Boot #2 (restart of convertedRoot): values STILL survive from SQLite with zero legacy files!
    await shutdownCoreStorageClient(convertedRoot, { drain: true });
    const convBoot2 = await startFreshInstance(convertedRoot, convUserId, {});
    try {
      expect(convBoot2.runtimeConfig.refusesChannels(convWsId)).toBe(true);
      expect(
        convBoot2.runtimeConfig.current().userConfigs.some((u) => u.userId === convUserId)
      ).toBe(true);
    } finally {
      convBoot2.vault.lock();
    }
  });

  it('refuses mixed fileless local S2 root when legacy config/server.jsonc appears alone, both live and after restart, without activation, lost heads, or legacy edits', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s2-fileless-mixed-'));
    tempRoots.push(dataRoot);
    const freshInit = await admitDataRootForBoot(dataRoot);
    ensureLayout(dataRoot, { seedLegacyConfigTemplates: false });
    await prepareDatabases(dataRoot, {
      freshInitialization: freshInit,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const localUserId = await ensureLocalUserOffMain(dataRoot, { freshInitialization: freshInit });
    ensureUserLayout(dataRoot, localUserId);
    await shutdownCoreStorageClient(dataRoot, { drain: true });
    applyPendingS2ScopedDdl(userDbPath(dataRoot, localUserId), 'user');

    // Confirm fileless local root has NEITHER config/boot.jsonc NOR config/server.jsonc.
    expect(existsSync(bootConfigPath(dataRoot))).toBe(false);
    expect(existsSync(legacyMixedServerConfigPath(dataRoot))).toBe(false);

    const buildCoreInstance = (env: Record<string, string>) => {
      const startup = loadStartupBootAndConfig({ dataRoot, env });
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
      return { startup, runtimeConfig, vault, composition, client };
    };

    const strayLegacyContent = `${JSON.stringify({ schemaVersion: 1, mode: 'local' })}\n`;
    const strayLegacyPath = legacyMixedServerConfigPath(dataRoot);
    let workspaceId: string;
    let committedRevisionId: string;

    // 1. Live fileless local S2 root commits a real SQLite head, then acquires config/server.jsonc ALONE.
    const live = buildCoreInstance({ OPENKIT_CORE_MODE: 'local' });
    try {
      for (const module of live.composition.modules) await module.recover?.();
      expect(live.startup.authority).toBe('s2-sqlite');

      const ws = await live.client.operations['workspace.create']({
        name: 'Fileless Mixed WS',
        requestId: randomUUID(),
      });
      workspaceId = ws.id;
      const wsSettingsKey = {
        scopeKind: 'workspace' as const,
        ownerId: workspaceId,
        kind: 'workspace.settings' as const,
        instanceId: 'default',
      };
      const initialWsHead = await live.client.operations['config.read']({ key: wsSettingsKey });
      const applied = await live.client.operations['config.apply']({
        requestId: randomUUID(),
        key: wsSettingsKey,
        targetGeneration: 'gen_1',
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
      committedRevisionId = applied.revisionId;
      expect(live.runtimeConfig.refusesChannels(workspaceId)).toBe(true);

      // Introduce legacy config/server.jsonc ALONE (still NO config/boot.jsonc!).
      mkdirSync(dirname(strayLegacyPath), { recursive: true });
      writeFileSync(strayLegacyPath, strayLegacyContent);
      expect(existsSync(bootConfigPath(dataRoot))).toBe(false);

      // Live path MUST refuse ALL legacy reads/validate/writes/reload AND new S2 writes as unconverted_mixed_root!
      await expect(live.client.operations['runtime.file-list']({})).rejects.toMatchObject({
        status: 409,
        code: 'unconverted_mixed_root',
      });
      await expect(
        live.client.operations['runtime.file-read']({ id: 'server.jsonc' })
      ).rejects.toMatchObject({ status: 409, code: 'unconverted_mixed_root' });
      await expect(
        live.client.operations['runtime.file-update']({
          id: 'server.jsonc',
          kind: 'server',
          content: '{"schemaVersion":1,"mode":"server"}\n',
          expectedRevision: 'rev-1',
        })
      ).rejects.toMatchObject({ status: 409, code: 'unconverted_mixed_root' });
      await expect(live.client.operations['runtime.reload']({})).rejects.toMatchObject({
        status: 409,
        code: 'unconverted_mixed_root',
      });
      await expect(
        live.client.operations['config.apply']({
          requestId: randomUUID(),
          key: wsSettingsKey,
          targetGeneration: 'gen_1',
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
      ).rejects.toMatchObject({ status: 409, code: 'unconverted_mixed_root' });

      // Neither legacy file nor committed SQLite head was mutated.
      expect(readFileSync(strayLegacyPath, 'utf8')).toBe(strayLegacyContent);
      const headAfterLiveRefusal = await live.client.operations['config.read']({
        key: wsSettingsKey,
      });
      expect(headAfterLiveRefusal.currentRevisionId).toBe(committedRevisionId);
    } finally {
      live.vault.lock();
    }

    // 2. Restart with stray config/server.jsonc still present and NO config/boot.jsonc:
    // Config.recover() MUST fail closed with unconverted_mixed_root instead of reverting to file authority!
    await shutdownCoreStorageClient(dataRoot, { drain: true });
    const restartedMixed = buildCoreInstance({ OPENKIT_CORE_MODE: 'local' });
    try {
      const configModule = restartedMixed.composition.modules.find((m) => m.owner === 'Config');
      expect(configModule?.recover).toBeDefined();
      await expect(configModule!.recover!()).rejects.toMatchObject({
        status: 409,
        code: 'unconverted_mixed_root',
      });

      // Even after catching startup recovery failure, every legacy read/write/reload and S2 write refuses closed!
      await expect(restartedMixed.client.operations['runtime.file-list']({})).rejects.toMatchObject(
        { status: 409, code: 'unconverted_mixed_root' }
      );
      await expect(restartedMixed.client.operations['runtime.reload']({})).rejects.toMatchObject({
        status: 409,
        code: 'unconverted_mixed_root',
      });
      await expect(
        restartedMixed.client.operations['runtime.file-update']({
          id: 'server.jsonc',
          kind: 'server',
          content: '{"schemaVersion":1,"mode":"server"}\n',
          expectedRevision: 'rev-1',
        })
      ).rejects.toMatchObject({ status: 409, code: 'unconverted_mixed_root' });
      expect(readFileSync(strayLegacyPath, 'utf8')).toBe(strayLegacyContent);
    } finally {
      restartedMixed.vault.lock();
    }

    // 3. Removing the stray config/server.jsonc restores clean S2 restart with ZERO lost SQLite heads!
    rmSync(strayLegacyPath, { force: true });
    await shutdownCoreStorageClient(dataRoot, { drain: true });
    const recoveredClean = buildCoreInstance({ OPENKIT_CORE_MODE: 'local' });
    try {
      for (const module of recoveredClean.composition.modules) await module.recover?.();
      expect(recoveredClean.startup.authority).toBe('s2-sqlite');
      expect(recoveredClean.runtimeConfig.refusesChannels(workspaceId)).toBe(true);
      const headAfterCleanRestart = await recoveredClean.client.operations['config.read']({
        key: {
          scopeKind: 'workspace',
          ownerId: workspaceId,
          kind: 'workspace.settings',
          instanceId: 'default',
        },
      });
      expect(headAfterCleanRestart.currentRevisionId).toBe(committedRevisionId);
    } finally {
      recoveredClean.vault.lock();
    }
  });

  it('captures selective atomic Turn config refs inside the Turn creation tx, preserves them across edits/restarts/replay, omits unused heads, leaves zero stray rows on refusal, and rejects conflicting refs', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s2-turn-refs-'));
    tempRoots.push(dataRoot);
    const freshInit = await admitDataRootForBoot(dataRoot);
    ensureLayout(dataRoot, { seedLegacyConfigTemplates: false });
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
      credentialSource: { kind: 'vault-key', secretRef: `vault://provider_${id}` },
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
      const serverRuntimeRev = await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'server.runtime',
          instanceId: 'default',
        },
        targetGeneration: 'srv_gen_1',
        expectedRevisionId: null,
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
        targetGeneration: 'srv_gen_1',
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
        targetGeneration: 'srv_gen_1',
        expectedRevisionId: null,
        text: JSON.stringify(makeProviderDoc('provider_unused', 'Unused Provider', 'gpt-unused-1')),
        remove: false,
        reason: 'Seed unused provider that MUST be omitted',
      });
      const gatewayRev = await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: { scopeKind: 'server', ownerId: 'server', kind: 'gateway', instanceId: 'default' },
        targetGeneration: 'srv_gen_1',
        expectedRevisionId: null,
        text: JSON.stringify({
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
        }),
        remove: false,
        reason: 'Seed explicit concrete route gateway (no preset)',
      });
      // Unused model-presets (gateway uses concrete routes, not 'preset') + unused internal-roles + unused agent!
      await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'model-presets',
          instanceId: 'default',
        },
        targetGeneration: 'srv_gen_1',
        expectedRevisionId: null,
        text: JSON.stringify({
          schemaVersion: 1,
          tiers: { pro: [], core: [], flash: [], lite: [] },
        }),
        remove: false,
        reason: 'Seed unused model-presets',
      });
      await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'internal-roles',
          instanceId: 'default',
        },
        targetGeneration: 'srv_gen_1',
        expectedRevisionId: null,
        text: JSON.stringify({ schemaVersion: 1, profiles: [] }),
        remove: false,
        reason: 'Seed unused internal-roles',
      });
      const agentUsedRev = await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: { scopeKind: 'server', ownerId: 'server', kind: 'agent', instanceId: 'agent_used' },
        targetGeneration: 'srv_gen_1',
        expectedRevisionId: null,
        text: JSON.stringify(makeAgentDoc('agent_used', 'Used Agent')),
        remove: false,
        reason: 'Seed used agent',
      });
      await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: { scopeKind: 'server', ownerId: 'server', kind: 'agent', instanceId: 'agent_unused' },
        targetGeneration: 'srv_gen_1',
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
        targetGeneration: 'gen_1',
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
        targetGeneration: 'gen_1',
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
      const userPrefsRev = await inst1.client.operations['config.apply']({
        requestId: randomUUID(),
        key: {
          scopeKind: 'user',
          ownerId: localUserId,
          kind: 'user.preferences',
          instanceId: 'default',
        },
        targetGeneration: 'usr_gen_1',
        expectedRevisionId: null,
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
        targetGeneration: 'gen_1',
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
        targetGeneration: 'srv_gen_1',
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
    ensureLayout(dataRoot, { seedLegacyConfigTemplates: false });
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
        targetGeneration: 'gen_1',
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
      const srvRev = await client.operations['config.apply']({
        requestId: randomUUID(),
        key: {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'server.runtime',
          instanceId: 'default',
        },
        targetGeneration: 'srv_gen_1',
        expectedRevisionId: null,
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
    ensureLayout(dataRoot, { seedLegacyConfigTemplates: false });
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
        targetGeneration: 'gen_2',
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
      const refreshed = await refreshRestoredWorkspaceConfigFromS2Storage(
        dataRoot,
        ws.id,
        staleManager,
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
      expect(readReplacedWorkspaceChannelsStateInSql(null, ws.id)).toBe('unreadable');
      const stagedMem = new Database(':memory:');
      try {
        stagedMem.exec(
          `CREATE TABLE audit_events (workspace_id TEXT, action TEXT, summary TEXT, resource_revision INTEGER);`
        );
        const stagedSql: ConfigSqlHandle = {
          get: <T = Record<string, unknown>>(s: string, ...p: unknown[]) =>
            stagedMem.prepare(s).get(...p) as T | undefined,
          all: <T = Record<string, unknown>>(s: string, ...p: unknown[]) =>
            stagedMem.prepare(s).all(...p) as T[],
          run: (s: string, ...p: unknown[]) => ({
            changes: stagedMem.prepare(s).run(...p).changes,
          }),
        };
        ensureConfigSpineSchema(stagedSql, 'workspace');
        initializeConfigRevisionInTx(stagedSql, workspaceSettingsKindDescriptor, {
          key: wsSettingsKey,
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
        expect(readReplacedWorkspaceChannelsStateInSql(stagedSql, ws.id)).toBe('on');

        let auditHookCalled = false;
        const kept = keepChannelRefusalInSql({
          stagedTx: stagedSql,
          workspaceId: ws.id,
          targetGeneration: '2',
          actor: { kind: 'user', id: localUserId },
          requestId: 'req_keep_unreadable',
          decisionId: 'dec_keep_unreadable',
          auditEventId: 'aud_keep_unreadable',
          publishedAt: '2026-12-28T10:00:00.000Z',
          replacedState: {
            channels: readReplacedWorkspaceChannelsStateInSql(null, ws.id),
            hasOpenRefusal: false,
            liveBlocked: false,
          },
          onRecordKeepRefusalAudit: () => {
            auditHookCalled = true;
          },
        });
        expect(kept.addedRefusal).toBe(true);
        expect(kept.revisionId).toBeTruthy();
        expect(auditHookCalled).toBe(true);
        expect(readReplacedWorkspaceChannelsStateInSql(stagedSql, ws.id)).toBe('off');
      } finally {
        stagedMem.close();
      }
    } finally {
      vault.lock();
    }
  });

  it('serves standing S2 schemas via runtime.schemas with real auth and zero file readers, and round-trips Agent connector selection through config.* live projection, Turn supply, and restart', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s2-conn-schemas-'));
    tempRoots.push(dataRoot);
    const freshInit = await admitDataRootForBoot(dataRoot);
    ensureLayout(dataRoot, { seedLegacyConfigTemplates: false });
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
    ensureLayout(serverRoot, { seedLegacyConfigTemplates: false });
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
});
