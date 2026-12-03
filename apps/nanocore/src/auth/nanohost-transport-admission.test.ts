import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { allocateEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
  readAdmittedTestNanoHostSettled,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { createAppWithLocalIdentity as createApp } from '../test-support/app.js';
import { openNanoHostTestOwner } from '../test-support/nanohost-owner.js';
import { operationRequest } from '../test-support/operation-request.js';
import { createOpenKitAccessTokenSecret, hashOpenKitAccessTokenSecret } from './access-token.js';
import { createOpenKitAccessTokenRecord } from './access-token-store.js';
import type { AuthVariables } from './middleware.js';
import * as nanoHostOperations from './nanohost-operations.js';
import {
  admitNativeNanoHostTransportConnection,
  registerNanoHostTransportAdmissionRoutes,
} from './nanohost-transport-admission.js';
import { fenceNanoHostTransportAuthority } from './nanohost-transport-lifecycle.js';
import transportRevision from './nanohost-transport-revision.json' with { type: 'json' };
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from './nanohost-transport-session.js';
import { revokeNanoHostTransportTokenRecord } from './nanohost-transport-token-store.js';

/**
 * WP-2b R2 red: production NanoHost transport admission consumes token verify
 * and session authority (`admit` / `fencePredecessor` / `mayCarryWork`) on a
 * real admission path (`docs/specs/20260802-nanohost_runtime_and_transport.md`).
 *
 * Prefer fail-on-absence: production admission helpers and routes must exist
 * and gate successor work until the predecessor is fenced.
 */

/**
 * Issues one active NanoHost transport Token for admission fixtures.
 *
 * @param nanoHost Admitted fixture owner.
 * @returns Issued secret plus identity and deployment ids.
 */
async function issueTransportToken(
  nanoHost: ReturnType<typeof openNanoHostTestOwner>,
  clock = new Date('2026-08-08T00:00:00.000Z')
): Promise<{
  deploymentId: string;
  identityId: string;
  secret: string;
}> {
  const identityId = 'integration_nanohost_primary';
  const deploymentId = 'deploy_primary';
  const secret = createOpenKitAccessTokenSecret();
  await nanoHost.storage.owner.transport({
    kind: 'enroll',
    record: {
      tokenId: allocateEntityId('nhtok'),
      tokenHash: hashOpenKitAccessTokenSecret(secret),
      deploymentId,
      expiresAt: new Date(clock.getTime() + 31 * 24 * 60 * 60 * 1000).toISOString(),
      now: clock,
      ownerNanoHostIdentityId: identityId,
      responsibleServerAdminActorId: 'usr_00000000-0000-768a-8658-44c33d82c1f5',
    },
  });
  return { deploymentId, identityId, secret };
}

describe('NanoHost transport production admission', () => {
  it('keeps one Core-issued registration through racing enrollment, lost reply, reopen and login', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-core-host-enroll-'));
    const coreDb = openCoreDb(dataRoot);
    const authority = createNanoHostTransportSessionAuthority();
    const originalOperations = nanoHostOperations.createNanoHostOperationImplementations;
    const competing = Promise.withResolvers<void>();
    let arrived = 0;
    let committed = 0;
    const operations = vi
      .spyOn(nanoHostOperations, 'createNanoHostOperationImplementations')
      .mockImplementation((dependencies) => {
        const enrollment = dependencies.nanoHostEnrollment;
        return originalOperations({
          ...dependencies,
          ...(enrollment
            ? {
                nanoHostEnrollment: {
                  ...enrollment,
                  async commitEnroll(command) {
                    if (++arrived === 2) competing.resolve();
                    await competing.promise;
                    await enrollment.commitEnroll(command);
                    committed++;
                    // Lose only the first committed reply, not its original delivered slot.
                    throw new ControlStoreWorkerError('busy', 'unknown');
                  },
                },
              }
            : {}),
        });
      });
    let server: ReturnType<typeof createServer> | undefined;
    try {
      applyMigrations(coreDb);
      let storage = await openAdmittedTestNanoHost(coreDb);
      const now = Date.now();
      const userId = allocateEntityId('usr');
      coreDb.sqlite
        .prepare(
          `INSERT INTO users (id, display_name, email, email_verified, image,
            created_at, updated_at, kind, last_seen_at)
           VALUES (?, 'Owner', 'owner@example.com', false, NULL, ?, ?, 'human', NULL)`
        )
        .run(userId, now, now);
      const admin = createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2999-01-01T00:00:00.000Z',
        ownerUserId: userId,
        scope: 'server-admin',
        workspaceIds: [],
      });
      const headers = { authorization: `Bearer ${admin.secret}` };
      const deploymentId = allocateEntityId('dep');
      const configs = Array.from({ length: 3 }, () => {
        const root = mkdtempSync(join(tmpdir(), 'openkit-core-host-slots-'));
        return {
          identityId: 'same-configured-name',
          deploymentId,
          bind: { host: '127.0.0.1', port: 4318 },
          rendezvousUrl: 'https://nanocore.example:8443',
          credentialRef: 'nanohost-transport:primary',
          credentialSlots: {
            A: { secretPath: join(root, 'A.token'), companionPath: join(root, 'A.meta') },
            B: { secretPath: join(root, 'B.token'), companionPath: join(root, 'B.meta') },
          },
        };
      });
      const enroll = (config: (typeof configs)[number]) =>
        createApp({
          coreDb,
          dataRoot,
          mode: 'server',
          nanoHostStorage: storage,
          enableNanoHostEnrollment: true,
          openKitConfig: { nanohost: config },
        }).request(
          ...operationRequest(
            'nanohost.enroll',
            {},
            {
              method: 'POST',
              headers,
              body: JSON.stringify({ targetSlot: 'A', expiresAt: '2999-01-01T00:00:00.000Z' }),
            }
          )
        );
      const responses = await Promise.all([enroll(configs[0]!), enroll(configs[1]!)]);
      expect(arrived).toBe(2);
      expect(committed).toBe(1);
      expect(responses.every((response) => response.status >= 400)).toBe(true);
      const delivered = configs.filter((config) => existsSync(config.credentialSlots.A.secretPath));
      expect(delivered.length).toBe(1);
      const readCounts = (sqlite: ReturnType<typeof openCoreDb>['sqlite']) => ({
        registrations: (
          sqlite.prepare('SELECT COUNT(*) AS count FROM nanohost_integration_identities').get() as {
            count: number;
          }
        ).count,
        authorizations: (
          sqlite.prepare('SELECT COUNT(*) AS count FROM nanohost_transport_tokens').get() as {
            count: number;
          }
        ).count,
      });
      const counts = () => readAdmittedTestNanoHost(coreDb, readCounts);
      const registration = () =>
        readAdmittedTestNanoHost(
          coreDb,
          (sqlite) =>
            sqlite.prepare('SELECT identity_id FROM nanohost_integration_identities').get() as {
              identity_id: string;
            }
        ).identity_id;
      const identityId = registration();
      expect(
        /^host_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
          identityId
        )
      ).toBe(true);
      expect(identityId === configs[0]!.identityId).toBe(false);
      expect(counts()).toEqual({ registrations: 1, authorizations: 1 });

      operations.mockRestore();
      await shutdownControlStoreWorkerClient();
      storage = await reopenAdmittedTestNanoHost(coreDb);
      expect((await enroll(configs[2]!)).status).toBe(409);
      expect(existsSync(configs[2]!.credentialSlots.A.secretPath)).toBe(false);
      expect(registration() === identityId).toBe(true);
      expect(counts()).toEqual({ registrations: 1, authorizations: 1 });
      expect(
        (await enroll({ ...configs[2]!, identityId, deploymentId: allocateEntityId('dep') })).status
      ).toBe(409);
      expect(existsSync(configs[2]!.credentialSlots.A.secretPath)).toBe(false);
      expect(counts()).toEqual({ registrations: 1, authorizations: 1 });
      // The same name under another deployment is not authority to issue from this registration.
      const foreign = createApp({
        coreDb,
        dataRoot,
        mode: 'server',
        nanoHostStorage: storage,
        enableNanoHostEnrollment: true,
        openKitConfig: { nanohost: { ...configs[2]!, deploymentId: allocateEntityId('dep') } },
      });
      const claimed = await foreign.request(
        ...operationRequest(
          'nanohost.token-issue',
          {},
          {
            method: 'POST',
            headers,
            body: JSON.stringify({ targetSlot: 'A', expiresAt: '2999-01-01T00:00:00.000Z' }),
          }
        )
      );
      expect(claimed.status >= 400).toBe(true);
      expect(existsSync(configs[2]!.credentialSlots.A.secretPath)).toBe(false);
      expect(counts()).toEqual({ registrations: 1, authorizations: 1 });
      expect(registration() === identityId).toBe(true);

      let nativeApp: ReturnType<typeof createApp>;
      let admissions = 0;
      let readiness = 0;
      let bindingMatched = false;
      server = createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        if (request.url?.endsWith('/readiness')) {
          // Reaching this request proves the real service loop passed exact admission binding.
          // Stop at the A3/A2 boundary; do not fabricate readiness or start runtime effects.
          readiness++;
          response.writeHead(409).end();
          return;
        }
        const result = await nativeApp.fetch(
          new Request(`http://fixture${request.url}`, {
            method: request.method,
            headers: {
              authorization: String(request.headers.authorization),
              'content-type': 'application/json',
              'x-openkit-nanohost-transport-revision': String(
                request.headers['x-openkit-nanohost-transport-revision']
              ),
            },
            body: Buffer.concat(chunks),
          }),
          { incoming: request }
        );
        const body = await result.text();
        if (request.url?.endsWith('/admit') && result.status === 200) {
          admissions++;
          const admitted = JSON.parse(body) as { identityId: string; deploymentId: string };
          bindingMatched =
            admitted.identityId === identityId && admitted.deploymentId === deploymentId;
        }
        response.writeHead(result.status, Object.fromEntries(result.headers)).end(body);
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test address.');
      const rendezvousUrl = `http://127.0.0.1:${address.port}`;
      nativeApp = createApp({
        coreDb,
        dataRoot,
        mode: 'server',
        nanoHostStorage: storage,
        nanohostTransportSessionAuthority: authority,
        openKitConfig: {
          nanohost: {
            ...delivered[0]!,
            bind: { host: '127.0.0.1', port: address.port },
            rendezvousUrl,
          },
        },
      });
      const fixturePath = join(dataRoot, 'core-enrollment-client-fixture.json');
      const slots = delivered[0]!.credentialSlots;
      writeFileSync(
        fixturePath,
        JSON.stringify({
          environment: {
            OPENKIT_NANOHOST_IDENTITY_ID: configs[0]!.identityId,
            OPENKIT_NANOHOST_DEPLOYMENT_ID: deploymentId,
            OPENKIT_NANOHOST_NANOCORE_RENDEZVOUS_URL: rendezvousUrl,
            OPENKIT_NANOHOST_TOKEN_SLOT_A_SECRET_FILE: slots.A.secretPath,
            OPENKIT_NANOHOST_TOKEN_SLOT_A_COMPANION_FILE: slots.A.companionPath,
            OPENKIT_NANOHOST_TOKEN_SLOT_B_SECRET_FILE: slots.B.secretPath,
            OPENKIT_NANOHOST_TOKEN_SLOT_B_COMPANION_FILE: slots.B.companionPath,
          },
        })
      );
      // Exercise the shipped Rust selector and session client, including exact reply binding.
      // A passing subprocess alone is insufficient: Core must observe admission, and the
      // shipped service loop must reach its post-binding request before the deliberate refusal.
      await promisify(execFile)(
        'cargo',
        [
          'test',
          '--locked',
          '--jobs',
          '1',
          '--bin',
          'nanohost',
          'tests::core_enrollment_client_fixture',
          '--',
          '--exact',
          '--test-threads=1',
        ],
        {
          cwd: join(import.meta.dirname, '../../../nanohost'),
          env: { ...process.env, OPENKIT_CORE_ENROLLMENT_FIXTURE: fixturePath },
          // A cold, single-job Rust build took 4m23s; this is a setup bound, not a login oracle.
          timeout: 480_000,
          maxBuffer: 2 * 1024 * 1024,
        }
      ).catch((error: { stdout?: string }) => {
        // Child diagnostics can contain fixture data; expose only our fixed failure categories.
        const refusal = error.stdout?.match(
          /native client refused: [a-zA-Z0-9 -]+ status=(?:Some\(\d{3}\)|None)/
        )?.[0];
        throw new Error(
          `Native enrollment client fixture failed: ${refusal ?? 'fixture or compiler failure'}`
        );
      });
      expect(admissions).toBe(1);
      expect(readiness).toBe(1);
      expect(bindingMatched).toBe(true);
      // The native client's close publishes through the same acknowledged owner before inspection.
      expect(await readAdmittedTestNanoHostSettled(coreDb, readCounts)).toEqual({
        registrations: 1,
        authorizations: 1,
      });
      expect(registration() === identityId).toBe(true);
    } finally {
      competing.resolve();
      operations.mockRestore();
      await authority.closeAllPhysicalConnections();
      if (server?.listening) {
        server.close();
        await once(server, 'close');
      }
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  }, 540_000);

  it('reports an unavailable admitted owner without verifying a token or allocating a generation', async () => {
    const unavailable = {
      state: 'unavailable',
      owner: 'nanohost',
      reason: 'recovery-required',
    } as const;
    const owner = {
      read: vi.fn(() => unavailable),
      transport: vi.fn(),
      harnessLifecycle: vi.fn(),
      transitionRuntimeTarget: vi.fn(),
    };
    const kernel = {
      reserveHolderIntent: vi.fn(),
      fenceNanoHostEpoch: vi.fn(),
      inspectNanoHostEpochFence: vi.fn(),
    };
    const app = new Hono<{ Variables: AuthVariables }>();
    registerNanoHostTransportAdmissionRoutes({
      app,
      coreDb: undefined,
      nativeStorage: { state: 'ready', value: { owner, kernel } },
      sessionAuthority: createNanoHostTransportSessionAuthority(),
    });
    const response = await app.request('/api/nanohost/transport/session/admit', {
      method: 'POST',
      headers: { authorization: 'Bearer okt_fixture', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      code: 'nanohost_transport_storage_unavailable',
    });
    expect(owner.read).toHaveBeenCalledOnce();
    expect(owner.transport).not.toHaveBeenCalled();
    expect(owner.transitionRuntimeTarget).not.toHaveBeenCalled();
  });

  it('closes only the original allocated generation when its acknowledged Token recheck is refused', async () => {
    const nanoHost = openNanoHostTestOwner();
    const now = new Date('2026-08-08T00:00:00.000Z');
    const token = await issueTransportToken(nanoHost, now);
    const authority = createNanoHostTransportSessionAuthority();
    const originalOwner = nanoHost.storage.owner;
    const recheckStarted = Promise.withResolvers<void>();
    const acknowledgement = Promise.withResolvers<void>();
    let allocated = false;
    const allocate = vi.fn<NonNullable<typeof originalOwner.allocateTransportConnection>>(
      async (...args) => {
        const result = await originalOwner.allocateTransportConnection!(...args);
        allocated = true;
        return result;
      }
    );
    const transition = vi.fn(originalOwner.transitionRuntimeTarget);
    const storage = {
      ...nanoHost.storage,
      owner: {
        ...originalOwner,
        allocateTransportConnection: allocate,
        transitionRuntimeTarget: transition,
        async afterWorkerControlAcknowledgement<Value>(read: () => Value, signal?: AbortSignal) {
          if (allocated && signal) {
            recheckStarted.resolve();
            await acknowledgement.promise;
          }
          return read();
        },
      },
    };
    const requestSignal = new AbortController().signal;
    const admission =
      Promise.withResolvers<Awaited<ReturnType<typeof admitNativeNanoHostTransportConnection>>>();
    const server = createServer((request, response) => {
      void admitNativeNanoHostTransportConnection(storage, authority, {
        now,
        physicalConnection: readNanoHostPhysicalConnectionContext(request),
        secret: token.secret,
        signal: requestSignal,
        transportRevision: String(transportRevision),
      }).then((result) => {
        admission.resolve(result);
        response.end();
      }, admission.reject);
    });
    let client: ReturnType<typeof connect> | undefined;
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test address.');
      client = connect(`http://127.0.0.1:${address.port}`);
      const stream = client.request({ ':path': '/' });
      stream.resume();
      await Promise.race([recheckStarted.promise, admission.promise]);
      expect(allocate.mock.calls.map(([, original]) => original.kind)).toEqual(['allocate']);
      expect(transition).not.toHaveBeenCalled();
      expect(authority.authoritativeGeneration(token.identityId)).toBeNull();
      acknowledgement.reject(new ControlStoreWorkerError('busy', 'not-committed'));
      await expect(admission.promise).resolves.toEqual({
        ok: false,
        reason: 'storage_unavailable',
      });
      expect(allocate.mock.calls.map(([, original]) => original)).toMatchObject([
        { kind: 'allocate', targetId: token.identityId },
      ]);
      expect(transition.mock.calls.map(([, original]) => original.input)).toMatchObject([
        { kind: 'close', targetId: token.identityId, closedGeneration: 1 },
      ]);
      expect(authority.authoritativeGeneration(token.identityId)).toBeNull();
    } finally {
      acknowledgement.resolve();
      await authority.closeAllPhysicalConnections();
      client?.destroy();
      server.close();
      await once(server, 'close');
      await shutdownControlStoreWorkerClient();
    }
  });

  it('requires the shared transport revision before allocation and accepts a matching native admission, then refuses its revoked Token after reopen', async () => {
    const nanoHost = openNanoHostTestOwner();
    const token = await issueTransportToken(nanoHost, new Date());
    const authority = createNanoHostTransportSessionAuthority();
    const app = new Hono<{ Variables: AuthVariables }>();
    registerNanoHostTransportAdmissionRoutes({
      app,
      nativeStorage: { state: 'ready', value: nanoHost.storage },
      sessionAuthority: authority,
    });
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const result = await app.fetch(
        new Request('http://nano/api/nanohost/transport/session/admit', {
          method: 'POST',
          headers: {
            authorization: request.headers.authorization ?? '',
            'content-type': 'application/json',
            ...(typeof request.headers['x-openkit-nanohost-transport-revision'] === 'string'
              ? {
                  'x-openkit-nanohost-transport-revision':
                    request.headers['x-openkit-nanohost-transport-revision'],
                }
              : {}),
          },
          body: Buffer.concat(chunks),
        }),
        { incoming: request }
      );
      response
        .writeHead(result.status, Object.fromEntries(result.headers))
        .end(await result.text());
    });
    let client: ReturnType<typeof connect> | undefined;
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('Missing native admission address.');
      client = connect(`http://127.0.0.1:${address.port}`);
      const post = async (
        body: unknown,
        revision: string | null = String(transportRevision),
        secret = token.secret
      ) => {
        const request = client!.request({
          ':method': 'POST',
          ':path': '/',
          authorization: `Bearer ${secret}`,
          ...(revision === null ? {} : { 'x-openkit-nanohost-transport-revision': revision }),
        });
        let status: unknown;
        let revisionEcho: unknown;
        request.on('response', (headers) => {
          status = headers[':status'];
          revisionEcho = headers['x-openkit-nanohost-transport-revision'];
        });
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.end(JSON.stringify(body));
        await once(request, 'end');
        return {
          status,
          revisionEcho,
          body: JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>,
        };
      };
      for (const body of [null, [], 'invalid']) expect((await post(body)).status).toBe(400);
      const unauthorized = await post({}, 'unsupported', 'okt_FAKE_e430');
      expect(unauthorized.status).toBe(401);
      for (const revision of [
        null,
        String(transportRevision + 1),
        'unsupported',
        `${transportRevision}, ${transportRevision}`,
      ]) {
        const refused = await post({}, revision);
        expect(refused.status).toBe(409);
        expect(refused.body).toMatchObject({ code: 'nanohost_protocol_mismatch' });
        expect(getNanoHostRuntimeTarget(nanoHost, token.identityId)).toBeNull();
        expect(authority.authoritativeGeneration(token.identityId)).toBeNull();
      }
      const accepted = await post({
        note: 'ignored',
        identityId: 'body-cannot-select',
        connectionGeneration: 99,
        mayCarryWork: false,
      });
      expect(accepted.status).toBe(200);
      expect(accepted.revisionEcho).toBe(String(transportRevision));
      expect(accepted.body).toMatchObject({
        identityId: token.identityId,
        deploymentId: token.deploymentId,
        connectionGeneration: 1,
        role: 'authoritative',
        mayCarryWork: true,
      });
      expect(accepted.body).not.toHaveProperty('note');
      const stored = getNanoHostRuntimeTarget(nanoHost, token.identityId);
      expect(stored).toMatchObject({ identityId: token.identityId, connectionGeneration: 1 });
      expect(JSON.stringify(stored)).not.toContain('ignored');
      expect(JSON.stringify(stored)).not.toContain('body-cannot-select');

      const tokenId = accepted.body.tokenId;
      if (typeof tokenId !== 'string') throw new Error('Expected the original transport Token ID.');
      const revokedAt = new Date();
      await expect(
        revokeNanoHostTransportTokenRecord(nanoHost.storage, tokenId, { now: revokedAt })
      ).resolves.toMatchObject({ tokenId, status: 'revoked' });
      await fenceNanoHostTransportAuthority(
        nanoHost.storage,
        authority,
        token.identityId,
        revokedAt.toISOString()
      );
      expect(authority.authoritativeGeneration(token.identityId)).toBeNull();
      await authority.closeAllPhysicalConnections();
      client.destroy();
      await nanoHost.reopen();

      client = connect(`http://127.0.0.1:${address.port}`);
      const stale = await post({});
      expect(stale.status).toBe(401);
      expect(stale.body).toMatchObject({ code: 'nanohost_transport_admission_unauthorized' });
      expect(authority.authoritativeGeneration(token.identityId)).toBeNull();
      expect(getNanoHostRuntimeTarget(nanoHost, token.identityId)).toMatchObject({
        connectionGeneration: 1,
        ready: false,
      });
    } finally {
      await authority.closeAllPhysicalConnections();
      client?.destroy();
      server.close();
      await once(server, 'close');
      await shutdownControlStoreWorkerClient();
    }
  });

  it('rejects unauthenticated or missing native connection context before allocation', async () => {
    const nanoHost = openNanoHostTestOwner();

    try {
      const { secret } = await issueTransportToken(nanoHost);
      const authority = createNanoHostTransportSessionAuthority();

      const denied = await admitNativeNanoHostTransportConnection(nanoHost.storage, authority, {
        transportRevision: String(transportRevision),
        physicalConnection: null as never,
        secret: 'okt_FAKE_e430',
        targetId: 'runtime-target-primary',
        now: new Date('2026-08-08T00:00:00.000Z'),
      });

      expect(denied).toEqual({ ok: false, reason: 'unauthorized' });
      expect(authority.authoritativeGeneration('integration_nanohost_primary')).toBeNull();
      expect(getNanoHostRuntimeTarget(nanoHost, 'runtime-target-primary')).toBeNull();

      const missingContext = await admitNativeNanoHostTransportConnection(
        nanoHost.storage,
        authority,
        {
          transportRevision: String(transportRevision),
          physicalConnection: null as never,
          secret,
          targetId: 'runtime-target-primary',
          now: new Date('2026-08-08T00:01:00.000Z'),
        }
      );
      expect(missingContext).toEqual({ ok: false, reason: 'missing_connection_context' });
      expect(getNanoHostRuntimeTarget(nanoHost, 'runtime-target-primary')).toBeNull();
    } finally {
      await shutdownControlStoreWorkerClient();
    }
  });
});
