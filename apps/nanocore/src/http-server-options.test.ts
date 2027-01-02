import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect as connectHttp2 } from 'node:http2';
import { createServer as createHttpsServer } from 'node:https';
import { type AddressInfo, Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { serve } from '@hono/node-server';
import { expect, it } from 'vitest';
import { prepareListeners } from './bootstrap/listeners.js';
import { NANOCORE_HTTP_SERVER_OPTIONS } from './http-server-options.js';
import { releaseHostPorts, reserveHostPort } from './test-support/host-port.js';

it('keeps HTTP and HTTPS idle close well beyond even clients following the advertised hint', () => {
  for (const server of [
    createServer(NANOCORE_HTTP_SERVER_OPTIONS),
    createHttpsServer(NANOCORE_HTTP_SERVER_OPTIONS),
  ]) {
    // Direct Chromium connections can remain reusable for five minutes without following a hint.
    expect(server.keepAliveTimeout).toBe(300_000);
    expect(
      server.keepAliveTimeout + server.keepAliveTimeoutBuffer - 300_000
    ).toBeGreaterThanOrEqual(30_000);
    expect(server.keepAliveTimeoutBuffer).toBeGreaterThanOrEqual(30_000);
    expect(server.headersTimeout).toBe(60_000);
    expect(server.requestTimeout).toBe(300_000);
    expect(server.timeout).toBe(0);
  }
});

it('keeps private cleartext and TLS HTTP/2 sessions free of idle-close timers', async () => {
  const tlsDir = mkdtempSync(join(tmpdir(), 'openkit-h2-idle-'));
  const certPath = join(tlsDir, 'tls-cert.pem');
  const keyPath = join(tlsDir, 'tls-key.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '2',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'ignore' }
  );
  chmodSync(keyPath, 0o600);
  const ca = readFileSync(certPath);
  const probeSession = async (secure: boolean) => {
    const appPort = await reserveHostPort();
    const nanoHostPort = await reserveHostPort();
    const listeners = await prepareListeners(
      {
        OPENKIT_BIND_HOST: '127.0.0.1',
        PORT: String(appPort),
        ...(secure ? { OPENKIT_TLS_CERT_FILE: certPath, OPENKIT_TLS_KEY_FILE: keyPath } : {}),
      },
      'server',
      {
        nanohost: {
          bind: { host: '127.0.0.1', port: nanoHostPort },
          credentialRef: 'nanohost-transport:primary',
          credentialSlots: {
            A: {
              companionPath: join(tlsDir, 'a.meta'),
              secretPath: join(tlsDir, 'a.token'),
            },
            B: {
              companionPath: join(tlsDir, 'b.meta'),
              secretPath: join(tlsDir, 'b.token'),
            },
          },
          deploymentId: 'dep_h2_idle',
          identityId: 'nh_h2_idle',
          rendezvousUrl: `${secure ? 'https' : 'http'}://127.0.0.1:${nanoHostPort}`,
        },
      }
    );
    const createdServers: NetServer[] = [];
    const originalListen = NetServer.prototype.listen;
    NetServer.prototype.listen = function (this: NetServer, ...args: unknown[]) {
      createdServers.push(this);
      return originalListen.apply(this, args as Parameters<NetServer['listen']>);
    } as NetServer['listen'];
    try {
      await listeners.open({ fetch: () => new Response('ok') } as never);
    } finally {
      NetServer.prototype.listen = originalListen;
    }
    const nanoHostServer = createdServers.find((server) => {
      const address = server.address();
      return (
        address !== null &&
        typeof address !== 'string' &&
        (address as AddressInfo).port === nanoHostPort
      );
    });
    expect(nanoHostServer).toBeDefined();
    expect(nanoHostServer!.constructor.name).toBe(secure ? 'Http2SecureServer' : 'Http2Server');
    expect(Reflect.get(nanoHostServer!, 'timeout')).toBe(0);
    const session = connectHttp2(
      `${secure ? 'https' : 'http'}://127.0.0.1:${nanoHostPort}`,
      secure ? { ca } : undefined
    );
    const ping = () =>
      new Promise<number>((resolve, reject) => {
        const req = session.request({ ':path': '/api/nanohost/health', ':method': 'GET' });
        let status = 0;
        req.on('response', (headers) => {
          status = Number(headers[':status'] ?? 0);
        });
        req.on('end', () => resolve(status));
        req.on('error', reject);
        req.end();
      });
    try {
      expect(await ping()).toBeGreaterThan(0);
      await delay(120);
      expect(session.closed).toBe(false);
      expect(session.destroyed).toBe(false);
      expect(await ping()).toBeGreaterThan(0);
      expect(Reflect.get(nanoHostServer!, 'timeout')).toBe(0);
    } finally {
      session.close();
      await listeners.closeNanoHost();
      await listeners.closeApp();
    }
  };
  try {
    await probeSession(false);
    await probeSession(true);
  } finally {
    releaseHostPorts();
    rmSync(tlsDir, { recursive: true, force: true });
  }
});

it('responds on a reused socket written during a stall longer than the old idle margin', async () => {
  // Production listeners keep a 300s hint. A 1s idle timer is too short for Node's client to
  // pool the socket, so this instance uses 2s: the stall still overruns that timer by more than
  // the old 1s buffer without waiting out the production hint.
  const keepAliveTimeout = 2_000;
  const stallMs = 3_200;
  const blockState = new Int32Array(new SharedArrayBuffer(4));
  let requests = 0;
  let blockImmediate: ReturnType<typeof setImmediate> | undefined;
  let blockedMs = 0;
  const server = serve({
    createServer,
    hostname: '127.0.0.1',
    port: 0,
    serverOptions: { ...NANOCORE_HTTP_SERVER_OPTIONS, keepAliveTimeout },
    fetch: (_request, { outgoing }) => {
      requests += 1;
      if (requests === 1) {
        outgoing.once('finish', () => {
          // The check phase reproduces the expired idle timer winning over unread socket data.
          blockImmediate = setImmediate(() => {
            const start = performance.now();
            Atomics.store(blockState, 0, 1);
            Atomics.notify(blockState, 0);
            Atomics.wait(blockState, 0, 1, stallMs);
            blockedMs = performance.now() - start;
            Atomics.store(blockState, 0, 2);
            Atomics.notify(blockState, 0);
          });
        });
      }
      return new Response('ok');
    },
  }) as Server;
  let worker: Worker | undefined;
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected a dynamic TCP listener.');
    }
    worker = new Worker(
      `
        import http from 'node:http';
        import { parentPort, workerData } from 'node:worker_threads';
        const blockState = new Int32Array(workerData.blockState);
        const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
        const responses = [];
        let advertisedKeepAlive;
        let writtenDuringBlock = false;
        function request(second) {
          const req = http.request({ host: '127.0.0.1', port: workerData.port, method: 'POST', agent }, res => {
            if (!second) advertisedKeepAlive = res.headers['keep-alive'];
            let body = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { body += chunk; });
            res.on('end', () => {
              responses.push({ status: res.statusCode, body, reused: req.reusedSocket });
              if (second) finish();
              else setTimeout(() => {
                // The socket is pooled before this thread waits for the stall, then writes during it.
                Atomics.wait(blockState, 0, 0);
                request(true);
              }, 50);
            });
          });
          req.once('finish', () => {
            if (second) writtenDuringBlock = Atomics.load(blockState, 0) === 1;
          });
          req.once('error', error => {
            responses.push({ error: error.code, reused: req.reusedSocket });
            finish();
          });
          req.end();
        }
        function finish() {
          agent.destroy();
          parentPort.postMessage({ responses, writtenDuringBlock, advertisedKeepAlive });
          parentPort.close();
        }
        request(false);
      `,
      { eval: true, workerData: { blockState: blockState.buffer, port: address.port } }
    );
    const [result] = await once(worker, 'message');
    expect(result.writtenDuringBlock).toBe(true);
    expect(blockedMs).toBeGreaterThanOrEqual(1_000);
    expect(result.responses).toEqual([
      { status: 200, body: 'ok', reused: false },
      { status: 200, body: 'ok', reused: true },
    ]);
    expect(requests).toBe(2);
    expect(result.advertisedKeepAlive).toBe(`timeout=${Math.floor(keepAliveTimeout / 1000)}`);
  } finally {
    clearImmediate(blockImmediate);
    await worker?.terminate();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});
