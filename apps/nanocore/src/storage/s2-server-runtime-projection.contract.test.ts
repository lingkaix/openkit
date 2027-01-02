// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCoreClient } from '@openkit/core-client';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { createBetterAuth } from '../auth/better-auth.js';
import { ensureLocalUserOffMain } from '../auth/identity-storage.js';
import { computeBootReadinessSnapshot, createBootId } from '../bootstrap/readiness.js';
import { createBrowserOriginCheck } from '../browser-origin.js';
import { composeCore } from '../composition/compose.js';
import { bootConfigPath, legacyMixedServerConfigPath } from '../config/boot-config.js';
import { hydrateRuntimeConfigFromS2Storage } from '../config/config-operation-implementations.js';
import { loadStartupBootAndConfig } from '../config/runtime-config.js';
import {
  readBootReleaseIdentity,
  SOURCE_BUILD_WORKER_IMAGE,
} from '../diagnostics/release-identity.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { prepareDatabases } from './boot-preparation.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { admitDataRootForBoot } from './db.js';
import { DEFAULT_FILE_RESERVE_BYTES } from './file-reserve.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { ensureLayout, ensureUserLayout, readDataRootLayoutMarker } from './fs-layout.js';

const tempRoots: string[] = [];

function makeTempRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await shutdownCoreStorageClient(root).catch(() => undefined);
    await shutdownFileWorker(500).catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

describe('S2 server.runtime/default auth and server projection (S2 §§4.6-4.8, A-POL-80, 75afa82b)', () => {
  it('projects signup, trustedProxyHops, CORS origins, publicBaseUrl, and fileReserveBytes live and on restart, clears disabled/removed settings, and preserves Boot values', async () => {
    const dataRoot = makeTempRoot('openkit-s2-server-runtime-');
    const freshInitialization = await admitDataRootForBoot(dataRoot);
    ensureLayout(dataRoot);
    const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
    mkdirSync(join(dataRoot, 'config'), { recursive: true });
    writeFileSync(
      bootConfigPath(dataRoot),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          mode: 'local',
          server: { bind: { host: '127.0.0.1', port: 7123 } },
          nanohost: {
            bind: { host: '127.0.0.1', port: 7443 },
            rendezvousUrl: 'https://core.openkit.test',
            deploymentId,
            identityId: 'nh_test_primary',
            credentialRef: 'nh_cred_primary',
            credentialSlots: {
              A: { secretPath: '/etc/openkit/a.sec', companionPath: '/etc/openkit/a.env' },
              B: { secretPath: '/etc/openkit/b.sec', companionPath: '/etc/openkit/b.env' },
            },
          },
        },
        null,
        2
      )}\n`,
      'utf8'
    );

    await prepareDatabases(dataRoot, {
      freshInitialization,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const localUserId = await ensureLocalUserOffMain(dataRoot, { freshInitialization });
    ensureUserLayout(dataRoot, localUserId);

    const startup = loadStartupBootAndConfig({
      dataRoot,
      env: { OPENKIT_CORE_MODE: 'local' },
    });
    expect(startup.initialSnapshot.openKitConfig.server?.bind).toEqual({
      host: '127.0.0.1',
      port: 7123,
    });
    expect(startup.initialSnapshot.openKitConfig.auth?.signup?.enabled).toBeUndefined();
    expect(startup.initialSnapshot.openKitConfig.server?.cors?.origins).toBeUndefined();

    const bootId = createBootId();
    const stopping = new AbortController();
    const { runtimeConfig } = startup;
    await hydrateRuntimeConfigFromS2Storage(dataRoot, runtimeConfig);
    const composition = composeCore(
      {
        dataRoot,
        deploymentId,
        mode: 'local',
        bootId,
        releaseIdentity: readBootReleaseIdentity().build,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
        runtimeConfig,
        vault: createVaultUnlockState({ dataRoot }),
        fileAdmission: new FileStorageAdmission(dataRoot, () => BigInt(DEFAULT_FILE_RESERVE_BYTES)),
        readiness: () => computeBootReadinessSnapshot({ bootId }),
        listenerPosture: () => ({
          app: {
            bindHost: '127.0.0.1',
            port: 7123,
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

    try {
      const app = createApp({ composition, localUserId });
      const client = createCoreClient({
        baseUrl: 'http://127.0.0.1',
        fetch: (input, init) => Promise.resolve(app.fetch(new Request(input, init))),
      });

      const betterAuth = createBetterAuth(
        { dataRoot },
        {
          mode: 'local',
          openKitConfig: runtimeConfig.current().openKitConfig,
          currentOpenKitConfig: () => runtimeConfig.current().openKitConfig,
        }
      );
      const corsApp = new Hono();
      corsApp.use(
        '*',
        createBrowserOriginCheck({
          mode: 'server',
          config: () => runtimeConfig.current().openKitConfig,
          betterAuth,
        })
      );
      corsApp.get('/ping', (c) => c.json({ ok: true }));

      const WEB_ORIGIN = 'https://console.openkit.test';
      const PUBLIC_BASE_URL = 'https://api.openkit.test';

      // Default state: signup disabled and WEB_ORIGIN rejected by CORS check.
      expect(betterAuth.options.emailAndPassword?.disableSignUp).toBe(true);
      const blockedBefore = await corsApp.request('/ping', {
        headers: { origin: WEB_ORIGIN },
      });
      expect(blockedBefore.status).toBe(403);

      // 1. Publish server.runtime/default enabling signup, trustedProxyHops, CORS, publicBaseUrl,
      // fileReserveBytes, workDataCapture, and nanohost caps.
      const key = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'server.runtime' as const,
        instanceId: 'default',
      };
      const initialRead = await client.operations['config.read']({ key });
      const rev1 = await client.operations['config.apply']({
        key,
        expectedReadSet: initialRead.readSet,
        text: JSON.stringify({
          schemaVersion: 1,
          auth: {
            signup: { enabled: true },
            trustedProxyHops: 2,
          },
          server: {
            cors: { origins: [WEB_ORIGIN] },
            publicBaseUrl: PUBLIC_BASE_URL,
            fileReserveBytes: 250_000_000,
          },
          workDataCapture: { value: 'off', nativeLogMaxBytes: 1_048_576 },
          nanohost: { maxSandboxes: 4, maxActiveTurnsPerSandbox: 2 },
        }),
        reason: 'enable browser signup and CORS origin',
        requestId: randomUUID(),
      });

      // Immediate live projection without writing config/server.jsonc.
      expect(existsSync(legacyMixedServerConfigPath(dataRoot))).toBe(false);
      const live1 = runtimeConfig.current().openKitConfig;
      expect(live1.mode).toBe('local');
      expect(live1.server?.bind).toEqual({ host: '127.0.0.1', port: 7123 });
      expect(live1.server?.cors).toEqual({ origins: [WEB_ORIGIN] });
      expect(live1.server?.publicBaseUrl).toBe(PUBLIC_BASE_URL);
      expect(live1.server?.fileReserveBytes).toBe(250_000_000);
      expect(live1.auth).toEqual({ signup: { enabled: true }, trustedProxyHops: 2 });
      expect(live1.policy?.workDataCapture).toEqual({
        value: 'off',
        nativeLogMaxBytes: 1_048_576,
      });
      expect(live1.nanohost).toMatchObject({
        bind: { host: '127.0.0.1', port: 7443 },
        deploymentId,
        identityId: 'nh_test_primary',
        maxSandboxes: 4,
        maxActiveTurnsPerSandbox: 2,
      });
      expect(betterAuth.options.emailAndPassword?.disableSignUp).toBe(false);
      expect(betterAuth.options.baseURL).toBe(PUBLIC_BASE_URL);
      const allowedLive = await corsApp.request('/ping', {
        headers: { origin: WEB_ORIGIN },
      });
      expect(allowedLive.status).toBe(200);
      expect(allowedLive.headers.get('access-control-allow-origin')).toBe(WEB_ORIGIN);

      // 2. Restart hydration into a fresh RuntimeConfigManager preserves Boot values and restores
      // committed auth + server settings from SQLite.
      const restartedStartup1 = loadStartupBootAndConfig({
        dataRoot,
        env: { OPENKIT_CORE_MODE: 'local' },
      });
      const restartedManager1 = restartedStartup1.runtimeConfig;
      const hydrated1 = await hydrateRuntimeConfigFromS2Storage(dataRoot, restartedManager1);
      expect(hydrated1.hydratedCount).toBeGreaterThanOrEqual(1);
      const afterRestart1 = restartedManager1.current().openKitConfig;
      expect(afterRestart1.server?.bind).toEqual({ host: '127.0.0.1', port: 7123 });
      expect(afterRestart1.server?.cors).toEqual({ origins: [WEB_ORIGIN] });
      expect(afterRestart1.server?.publicBaseUrl).toBe(PUBLIC_BASE_URL);
      expect(afterRestart1.server?.fileReserveBytes).toBe(250_000_000);
      expect(afterRestart1.auth).toEqual({ signup: { enabled: true }, trustedProxyHops: 2 });
      expect(afterRestart1.policy?.workDataCapture).toEqual({
        value: 'off',
        nativeLogMaxBytes: 1_048_576,
      });
      expect(afterRestart1.nanohost?.bind).toEqual({ host: '127.0.0.1', port: 7443 });

      // 3. Disable signup and clear CORS origins via empty array — clears live effects AND
      // round-trips documentDigest cleanly across restart.
      const rev2 = await client.operations['config.apply']({
        key,
        expectedReadSet: rev1.readSet!,
        text: JSON.stringify({
          schemaVersion: 1,
          auth: { signup: { enabled: false } },
          server: { cors: { origins: [] } },
        }),
        reason: 'disable signup and clear CORS origins',
        requestId: randomUUID(),
      });

      const live2 = runtimeConfig.current().openKitConfig;
      expect(live2.auth).toEqual({ signup: { enabled: false } });
      expect(live2.auth?.trustedProxyHops).toBeUndefined();
      expect(live2.server?.bind).toEqual({ host: '127.0.0.1', port: 7123 });
      expect(live2.server?.cors).toBeUndefined();
      expect(live2.server?.publicBaseUrl).toBeUndefined();
      expect(live2.server?.fileReserveBytes).toBeUndefined();
      expect(live2.policy?.workDataCapture).toBeUndefined();
      expect(live2.nanohost?.maxSandboxes).toBeUndefined();
      expect(live2.nanohost?.bind).toEqual({ host: '127.0.0.1', port: 7443 });
      expect(betterAuth.options.emailAndPassword?.disableSignUp).toBe(true);
      const blockedAfterDisable = await corsApp.request('/ping', {
        headers: { origin: WEB_ORIGIN },
      });
      expect(blockedAfterDisable.status).toBe(403);

      const restartedStartup2 = loadStartupBootAndConfig({
        dataRoot,
        env: { OPENKIT_CORE_MODE: 'local' },
      });
      const restartedManager2 = restartedStartup2.runtimeConfig;
      await hydrateRuntimeConfigFromS2Storage(dataRoot, restartedManager2);
      const afterRestart2 = restartedManager2.current().openKitConfig;
      expect(afterRestart2.auth).toEqual({ signup: { enabled: false } });
      expect(afterRestart2.server).toEqual({ bind: { host: '127.0.0.1', port: 7123 } });

      // 4. Omit auth and server completely in a subsequent revision — clears auth completely while
      // keeping Boot values intact.
      await client.operations['config.apply']({
        key,
        expectedReadSet: rev2.readSet!,
        text: JSON.stringify({ schemaVersion: 1 }),
        reason: 'remove auth and server runtime settings',
        requestId: randomUUID(),
      });

      const live3 = runtimeConfig.current().openKitConfig;
      expect(live3.auth).toBeUndefined();
      expect(live3.server).toEqual({ bind: { host: '127.0.0.1', port: 7123 } });
      expect(betterAuth.options.emailAndPassword?.disableSignUp).toBe(true);

      // Direct removal projection clears populated runtime fields while preserving Boot bind.
      runtimeConfig.publishCommittedConfigRevision(
        key,
        {
          schemaVersion: 1,
          auth: { signup: { enabled: true }, trustedProxyHops: 2 },
          server: {
            cors: { origins: [WEB_ORIGIN] },
            publicBaseUrl: PUBLIC_BASE_URL,
            fileReserveBytes: 250_000_000,
          },
          nanohost: { maxSandboxes: 4 },
        },
        false
      );
      expect(runtimeConfig.current().openKitConfig.auth?.signup?.enabled).toBe(true);
      expect(runtimeConfig.current().openKitConfig.server?.publicBaseUrl).toBe(PUBLIC_BASE_URL);
      expect(runtimeConfig.current().openKitConfig.nanohost?.maxSandboxes).toBe(4);
      runtimeConfig.publishCommittedConfigRevision(key, null, true);
      expect(runtimeConfig.current().openKitConfig.auth).toBeUndefined();
      expect(runtimeConfig.current().openKitConfig.server).toEqual({
        bind: { host: '127.0.0.1', port: 7123 },
      });
      expect(runtimeConfig.current().openKitConfig.nanohost?.maxSandboxes).toBeUndefined();
      expect(runtimeConfig.current().openKitConfig.nanohost?.bind).toEqual({
        host: '127.0.0.1',
        port: 7443,
      });
    } finally {
      stopping.abort();
      for (const module of composition.modules) await module.stop?.();
    }
  });
});
