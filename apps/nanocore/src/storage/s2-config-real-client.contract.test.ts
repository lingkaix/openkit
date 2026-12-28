// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ConfigScopeKind } from '@openkit/config-schema';
import { createCoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { ensureLocalUserOffMain } from '../auth/identity-storage.js';
import { computeBootReadinessSnapshot, createBootId } from '../bootstrap/readiness.js';
import { composeCore } from '../composition/compose.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { ensureConfigSpineSchema } from '../config/config-spine-sql.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import {
  readBootReleaseIdentity,
  SOURCE_BUILD_WORKER_IMAGE,
} from '../diagnostics/release-identity.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import { configStorageOperations } from '../storage-operations/config.js';
import { pinTurnConfigRefs } from '../turns/turn-admission.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { prepareDatabases } from './boot-preparation.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from './core-write-entry.js';
import { admitDataRootForBoot } from './db.js';
import { DEFAULT_FILE_RESERVE_BYTES } from './file-reserve.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { ensureLayout, ensureUserLayout, userDbPath } from './fs-layout.js';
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
    const runtimeConfig = createRuntimeConfigManager({ dataRoot });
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
});
