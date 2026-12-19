import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect, createSecureServer } from 'node:http2';
import { createServer, get } from 'node:https';
import type { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as handshake, type TLSSocket } from 'node:tls';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { createRuntimeConfigManager } from './config/runtime-config.js';
import {
  createNativeTlsReloadCheck,
  LISTENER_TLS_PLAN_PATH,
  loadNativeTlsMaterial,
} from './native-listener-tls.js';
import { createApp } from './test-support/app.js';
import { operationRequest } from './test-support/operation-request.js';
import { initializeTestCore } from './test-support/store.js';

async function certificate(root: string, name: string) {
  const certPath = join(root, `${name}.cert`);
  const keyPath = join(root, `${name}.key`);
  await promisify(execFile)('openssl', [
    'req',
    '-x509',
    '-newkey',
    'ed25519',
    '-nodes',
    '-subj',
    `/CN=${name}`,
    '-days',
    '1',
    '-keyout',
    keyPath,
    '-out',
    certPath,
  ]);
  return { certPath, keyPath };
}

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test listener');
  return address.port;
}

async function peer(port: number, protocol: string) {
  const socket = handshake({
    host: '127.0.0.1',
    port,
    ALPNProtocols: [protocol],
    rejectUnauthorized: false,
  });
  try {
    await once(socket, 'secureConnect');
    return socket.getPeerCertificate().fingerprint256;
  } finally {
    socket.destroy();
  }
}

// Configuration identity: same-path TLS rotation applies only to new connections.
it('rotates the certificate on both serving listeners without restarting or disturbing admitted requests', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'openkit-certificate-'));
  try {
    initializeTestCore(dataRoot);
    const source = await certificate(dataRoot, 'active');
    const replacement = await certificate(dataRoot, 'rotated');
    const boot = await loadNativeTlsMaterial(source);
    const next = await loadNativeTlsMaterial(replacement);
    const before = new X509Certificate(boot.listenOptions.cert).fingerprint256;
    const after = new X509Certificate(next.listenOptions.cert).fingerprint256;
    const release = Promise.withResolvers<void>();
    const appStarted = Promise.withResolvers<void>();
    const nativeStarted = Promise.withResolvers<void>();
    const app = createServer(boot.listenOptions, (_, response) => {
      appStarted.resolve();
      void release.promise.then(() => response.end('settled'));
    });
    const native = createSecureServer(boot.listenOptions, (_, response) => {
      nativeStarted.resolve();
      void release.promise.then(() => response.end('settled'));
    });
    const appPort = await listen(app);
    const nativePort = await listen(native);
    const peers = () => Promise.all([peer(appPort, 'http/1.1'), peer(nativePort, 'h2')]);
    const session = connect(`https://127.0.0.1:${nativePort}`, { rejectUnauthorized: false });
    const installed = vi.fn();
    try {
      const manager = createRuntimeConfigManager({
        dataRoot,
        checkListenerTlsChange: createNativeTlsReloadCheck(source, boot.publicGeneration, {
          listenOptions: boot.listenOptions,
          listeners: () => [app, native],
          installed,
        }),
      });
      const api = createApp({ dataRoot, runtimeConfigManager: manager });
      const held = new Promise<string>((resolve, reject) => {
        get(
          { hostname: '127.0.0.1', port: appPort, agent: false, rejectUnauthorized: false },
          (response) => {
            const fingerprint = (response.socket as TLSSocket).getPeerCertificate().fingerprint256;
            response
              .on('end', () => resolve(fingerprint))
              .on('error', reject)
              .resume();
          }
        ).on('error', reject);
      });
      const stream = session.request({ ':path': '/' });
      stream.resume();
      const ended = once(stream, 'end');
      await Promise.all([appStarted.promise, nativeStarted.promise]);
      await copyFile(replacement.certPath, source.certPath);
      expect((await manager.reload({ mode: 'safe' })).status).toBe('failed');
      await copyFile(replacement.keyPath, source.keyPath);
      const preview = await manager.reload({ mode: 'strict', dryRun: true });
      expect(preview.status).toBe('dry-run');
      expect(preview.plan.applied).toContainEqual(
        expect.objectContaining({ path: LISTENER_TLS_PLAN_PATH })
      );
      expect(await peers()).toEqual([before, before]);

      const validation = await api.request(
        ...operationRequest(
          'runtime.validate',
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'safe', files: [] }),
          }
        )
      );
      expect(await validation.json()).toMatchObject({
        valid: true,
        plan: { applied: [{ path: LISTENER_TLS_PLAN_PATH }], requiresRestart: [] },
      });
      const prior = manager.current();
      for (const server of [app, native]) {
        vi.spyOn(server, 'setSecureContext').mockImplementationOnce(() => {
          throw new Error('install failed');
        });
        expect((await manager.reload({ mode: 'safe' })).status).toBe('failed');
        expect(manager.current()).toBe(prior);
        expect(manager.status().lastFailedReload?.message).toContain(LISTENER_TLS_PLAN_PATH);
        expect(await peers()).toEqual([before, before]);
      }
      expect(installed).not.toHaveBeenCalled();
      const result = await manager.reload({ mode: 'strict' });
      expect(result.status).toBe('applied');
      expect(result.plan.requiresRestart).toEqual([]);
      expect(result.runtimeConfig.lastReload?.message).toContain(LISTENER_TLS_PLAN_PATH);
      expect(installed).toHaveBeenCalledWith(next.leafNotAfter);
      expect(await peers()).toEqual([after, after]);
      expect((await manager.reload({ mode: 'safe' })).plan.applied).toEqual([]);
      expect(installed).toHaveBeenCalledTimes(1);
      expect((session.socket as TLSSocket).getPeerCertificate().fingerprint256).toBe(before);
      release.resolve();
      await ended;
      expect(await held).toBe(before);
      await writeFile(source.certPath, 'invalid');
      expect((await manager.reload({ mode: 'safe' })).status).toBe('failed');
      expect(await peers()).toEqual([after, after]);
    } finally {
      release.resolve();
      session.destroy();
      app.close();
      native.close();
      vi.restoreAllMocks();
    }
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});
