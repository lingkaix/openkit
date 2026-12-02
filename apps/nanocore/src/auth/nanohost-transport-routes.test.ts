import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { connect, createServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { getRequestListener } from '@hono/node-server';
import {
  ADMINISTRATION_OPERATION_DEFINITIONS,
  operationMcpEligible,
} from '@openkit/app-api-schemas';
import { isEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createCoreClient } from '../../../../packages/core-client/src/index.js';
import { listServerAuditEvents } from '../audit-events.js';
import { createBootReadinessSnapshot } from '../bootstrap/readiness.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { SimulatedTurnExecutor } from '../lib/simulator.js';
import type {
  AllocateNanoHostRuntimeTargetConnectionGenerationInput,
  RecordNanoHostRuntimeTargetConnectionCloseInput,
  UpsertNanoHostRuntimeTargetInput,
} from '../runtime/nanohost-runtime-target.js';
import * as runtimeTargetOperations from '../runtime/nanohost-runtime-target.js';
import {
  getNanoHostRuntimeTarget,
  readConfiguredNanoHostResidentTurnLimit,
} from '../runtime/nanohost-runtime-target.js';
import { mutateNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { createDataRootAdminOperationImplementations } from '../storage/data-root-admin-operations.js';
import { type CoreDb, openCoreDb, serverStoragePath } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyMigrations } from '../storage/migrate.js';
import { createNanoHostCoreReads } from '../storage/nanohost-core-reads.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import type { ControlRuntimeTargetInput } from '../storage/runtime-target-codecs.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { createAppWithLocalIdentity as createApp } from '../test-support/app.js';
import { operationRequest } from '../test-support/operation-request.js';
import { remoteMcpInvocation } from '../test-support/remote-mcp-invocation.js';
import { createOpenKitAccessTokenRecord } from './access-token-store.js';
import type { BetterAuthServer } from './middleware.js';
import * as nanoHostOperations from './nanohost-operations.js';
import transportRevision from './nanohost-transport-revision.json' with { type: 'json' };
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from './nanohost-transport-session.js';
import {
  createNanoHostTransportTokenRecord,
  revokeNanoHostTransportTokenRecord,
  verifyNanoHostTransportTokenRecord,
} from './nanohost-transport-token-store.js';

/**
 * WP-2b R1 red: NanoHost enroll/issue/rotate App API safe-sink contract.
 *
 * Contract: Enrollment And One-Time Delivery — prove named slot write, return
 * only redacted metadata, fail closed when the sink write is unproved
 * (`docs/specs/20260802-nanohost_runtime_and_transport.md`).
 */

const OWNER_SESSION_HEADER = 'x-openkit-test-owner-session';

/** Creates a narrow Better Auth test double that recognizes only the explicit owner header. */
function ownerSessionAuth(): BetterAuthServer {
  return {
    api: {
      getSession: async ({ headers }) =>
        headers.get(OWNER_SESSION_HEADER) === '1'
          ? {
              session: { id: 'session_owner' },
              user: { id: 'usr_00000000-0000-7011-88df-c2b1e8466b6f' },
            }
          : null,
    },
    handler: async () => new Response(null, { status: 404 }),
  };
}

/**
 * Inserts the canonical owner user used by direct access-token fixtures.
 *
 * @param coreDb Core database handles.
 */
function insertTokenOwnerUser(coreDb: CoreDb): void {
  const now = Date.now();
  coreDb.sqlite
    .prepare(
      `INSERT OR IGNORE INTO users (
        id,
        display_name,
        email,
        email_verified,
        image,
        created_at,
        updated_at,
        kind,
        last_seen_at
      )
       VALUES ('usr_00000000-0000-7011-88df-c2b1e8466b6f', 'Owner', 'owner@example.com', false, NULL, ?, ?, 'human', NULL)`
    )
    .run(now, now);
}

const nativeFixtures = new WeakMap<
  CoreDb,
  { storage: Awaited<ReturnType<typeof openAdmittedTestNanoHost>>; sqlite: Database.Database }
>();

/** Opens the shipped owner for route calls and a separate connection for synthetic fixture rows. */
async function admitTransportFixture(coreDb: CoreDb) {
  const storage = await openAdmittedTestNanoHost(coreDb);
  const sqlite = new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), {
    fileMustExist: true,
  });
  nativeFixtures.set(coreDb, { storage, sqlite });
  onTestFinished(() => sqlite.close());
  return storage;
}

/** Stages the observation record for these read-route cases through the Native record owner. */
function transitionFixtureTarget(coreDb: CoreDb, input: ControlRuntimeTargetInput) {
  return mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
    mutateNanoHostRuntimeTarget({ sqlite }, input)
  );
}

async function allocateFixtureTarget(
  coreDb: CoreDb,
  input: AllocateNanoHostRuntimeTargetConnectionGenerationInput
) {
  const target = await transitionFixtureTarget(coreDb, { kind: 'allocate', ...input });
  if (!target) throw new Error('Fixture RuntimeTarget was not allocated.');
  return target;
}

async function readyFixtureTarget(
  coreDb: CoreDb,
  {
    targetId,
    identityId,
    deploymentId,
    observedAt,
    connectionGeneration,
    predecessorFenced,
    ready,
    freshEmpty,
    physicalEpoch,
  }: UpsertNanoHostRuntimeTargetInput
) {
  return transitionFixtureTarget(coreDb, {
    kind: 'ready',
    targetId,
    identityId,
    deploymentId,
    observedAt,
    connectionGeneration,
    predecessorFenced,
    ready,
    freshEmpty,
    physicalEpoch,
  });
}

async function closeFixtureTarget(
  coreDb: CoreDb,
  input: RecordNanoHostRuntimeTargetConnectionCloseInput
) {
  return transitionFixtureTarget(coreDb, { kind: 'close', ...input });
}

/** Inserts one exact active NanoHost identity fixture. */
function insertActiveNanoHostIdentity(
  coreDb: CoreDb,
  identityId: string,
  deploymentId: string
): void {
  nativeFixtures
    .get(coreDb)!
    .sqlite.prepare(
      `INSERT INTO nanohost_integration_identities (
        identity_id, deployment_id, status, created_at
      ) VALUES (?, ?, 'active', ?)`
    )
    .run(identityId, deploymentId, '2026-08-08T00:00:00.000Z');
}

/** Builds the single configured NanoHost projection used by route-flow tests. */
function configuredNanoHost(slotRoot: string) {
  return {
    bind: { host: '127.0.0.1', port: 4318 },
    credentialRef: 'nanohost-transport:primary',
    credentialSlots: {
      A: {
        companionPath: join(slotRoot, 'A.meta'),
        secretPath: join(slotRoot, 'A.token'),
      },
      B: {
        companionPath: join(slotRoot, 'B.meta'),
        secretPath: join(slotRoot, 'B.token'),
      },
    },
    deploymentId: 'dep_00000000-0000-7bdd-bdc3-910a52eaec87',
    identityId: 'host_00000000-0000-7001-8000-000000000001',
    rendezvousUrl: 'https://nanocore.example:8443',
  };
}

describe('NanoHost transport App API safe-sink routes', () => {
  it('denies NanoHost transport administration to a canonical session with no owned usable server-admin token', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-session-no-admin-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      insertTokenOwnerUser(coreDb);
      const app = createApp({
        auth: ownerSessionAuth(),
        coreDb,
        dataRoot,
        mode: 'server',
      });
      const response = await app.request(
        ...operationRequest(
          'nanohost.runtime-target',
          {},
          {
            headers: { [OWNER_SESSION_HEADER]: '1' },
          }
        )
      );

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({
        code: 'deployment_admin_required',
      });
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('observes only the configured RuntimeTarget and preserves fail-closed boundaries', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-runtime-target-'));
    const slotRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-runtime-target-slots-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      const nanoHostStorage = await admitTransportFixture(coreDb);
      insertTokenOwnerUser(coreDb);
      const config = configuredNanoHost(slotRoot);
      const admin = createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2999-01-01T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        scope: 'server-admin',
        workspaceIds: [],
      });
      const configuredApp = createApp({
        auth: ownerSessionAuth(),
        coreDb,
        dataRoot,
        mode: 'server',
        nanoHostStorage,
        enableNanoHostEnrollment: true,
        openKitConfig: { nanohost: config },
      });
      const adminHeaders = { authorization: `Bearer ${admin.secret}` };

      for (const boundary of [
        {
          name: 'non-server',
          response: await createApp({
            mode: 'local',
            turnExecutor: new SimulatedTurnExecutor({ coreDb }),
          }).request(...operationRequest('nanohost.runtime-target', {})),
          status: 404,
        },
        {
          name: 'missing-storage',
          response: await createApp({
            auth: ownerSessionAuth(),
            mode: 'server',
            openKitConfig: { nanohost: config },
            turnExecutor: new SimulatedTurnExecutor({ coreDb }),
          }).request(
            ...operationRequest(
              'nanohost.runtime-target',
              {},
              {
                headers: { [OWNER_SESSION_HEADER]: '1' },
              }
            )
          ),
          status: 503,
        },
        {
          name: 'missing-config',
          response: await createApp({ auth: ownerSessionAuth(), coreDb, mode: 'server' }).request(
            ...operationRequest('nanohost.runtime-target', {}, { headers: adminHeaders })
          ),
          status: 503,
        },
        {
          name: 'derived-session-absent-target',
          response: await configuredApp.request(
            ...operationRequest(
              'nanohost.runtime-target',
              {},
              {
                headers: { [OWNER_SESSION_HEADER]: '1' },
              }
            )
          ),
          status: 404,
        },
        {
          name: 'absent-target',
          response: await configuredApp.request(
            ...operationRequest(
              'nanohost.runtime-target',
              {},
              {
                headers: adminHeaders,
              }
            )
          ),
          status: 404,
        },
      ]) {
        expect(boundary.response.status, boundary.name).toBe(boundary.status);
      }

      const allocated = await allocateFixtureTarget(coreDb, {
        targetId: config.identityId,
        identityId: config.identityId,
        deploymentId: config.deploymentId,
        observedAt: '2026-08-15T01:02:02.000Z',
      });
      const unreadyResponse = await configuredApp.request(
        ...operationRequest(
          'nanohost.runtime-target',
          {},
          {
            headers: adminHeaders,
          }
        )
      );
      expect(unreadyResponse.status).toBe(200);
      await expect(unreadyResponse.json()).resolves.toEqual({
        identityId: config.identityId,
        deploymentId: config.deploymentId,
        connectionGeneration: allocated.connectionGeneration,
        predecessorFenced: false,
        ready: false,
        freshEmpty: false,
        physicalEpoch: null,
        observedAt: '2026-08-15T01:02:02.000Z',
      });
      await readyFixtureTarget(coreDb, {
        targetId: config.identityId,
        identityId: config.identityId,
        deploymentId: config.deploymentId,
        connectionGeneration: allocated.connectionGeneration,
        predecessorFenced: true,
        ready: true,
        freshEmpty: true,
        physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
        observedAt: '2026-08-15T01:02:03.000Z',
      });

      const response = await configuredApp.request(
        ...operationRequest(
          'nanohost.runtime-target',
          {},
          {
            headers: adminHeaders,
          }
        )
      );
      const sessionResponse = await configuredApp.request(
        ...operationRequest(
          'nanohost.runtime-target',
          {},
          {
            headers: { [OWNER_SESSION_HEADER]: '1' },
          }
        )
      );
      const body = (await response.json()) as Record<string, unknown>;

      expect(response.status).toBe(200);
      expect(sessionResponse.status).toBe(200);
      expect(body).toEqual({
        identityId: config.identityId,
        deploymentId: config.deploymentId,
        connectionGeneration: allocated.connectionGeneration,
        predecessorFenced: true,
        ready: true,
        freshEmpty: true,
        physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
        observedAt: '2026-08-15T01:02:03.000Z',
      });

      for (const mismatch of [
        {
          column: 'target_id',
          name: 'target-key-mismatch',
          value: 'integration_nanohost_stale',
        },
        {
          column: 'deployment_id',
          name: 'deployment-mismatch',
          value: 'dep_00000000-0000-712b-9705-a4a780652f9e',
        },
      ]) {
        nativeFixtures
          .get(coreDb)!
          .sqlite.prepare(`UPDATE nanohost_runtime_targets SET ${mismatch.column} = ?`)
          .run(mismatch.value);
        const mismatchResponse = await configuredApp.request(
          ...operationRequest(
            'nanohost.runtime-target',
            {},
            {
              headers: adminHeaders,
            }
          )
        );
        const mismatchBody = (await mismatchResponse.json()) as Record<string, unknown>;
        expect
          .soft(
            {
              code: mismatchBody.code,
              leakedMismatch: JSON.stringify(mismatchBody).includes(mismatch.value),
              status: mismatchResponse.status,
            },
            mismatch.name
          )
          .toEqual({
            code: 'nanohost_runtime_target_not_found',
            leakedMismatch: false,
            status: 404,
          });
        nativeFixtures
          .get(coreDb)!
          .sqlite.prepare(`UPDATE nanohost_runtime_targets SET ${mismatch.column} = ?`)
          .run(mismatch.column === 'target_id' ? config.identityId : config.deploymentId);
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('enrolls with a proved named-slot write and returns no raw okt_ secret', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-enroll-ok-'));
    const slotRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-enroll-slots-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      const nanoHostStorage = await admitTransportFixture(coreDb);
      insertTokenOwnerUser(coreDb);
      const admin = createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2999-01-01T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        scope: 'server-admin',
        workspaceIds: [],
      });
      const app = createApp({
        auth: ownerSessionAuth(),
        coreDb,
        dataRoot,
        mode: 'server',
        nanoHostStorage,
        enableNanoHostEnrollment: true,
        openKitConfig: { nanohost: configuredNanoHost(slotRoot) },
      });
      const sink = {
        secretPath: join(slotRoot, 'A.token'),
        companionPath: join(slotRoot, 'A.meta'),
      };

      const response = await app.request(
        ...operationRequest(
          'nanohost.enroll',
          {},
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${admin.secret}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              targetSlot: 'A',
              expiresAt: '2026-09-08T00:00:00.000Z',
            }),
          }
        )
      );
      const body = (await response.json()) as Record<string, unknown>;

      expect(response.status).toBe(201);
      expect(body).not.toHaveProperty('token');
      expect(JSON.stringify(body)).not.toMatch(/okt_/);
      expect(
        typeof body.identityId === 'string' &&
          /^host_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
            body.identityId
          )
      ).toBe(true);
      expect(body.identityId === configuredNanoHost(slotRoot).identityId).toBe(false);
      expect(body).toMatchObject({
        deploymentId: 'dep_00000000-0000-7bdd-bdc3-910a52eaec87',
        targetSlot: 'A',
        slotResult: { slot: 'A', status: 'written', issuanceGeneration: 1 },
      });
      expect(readFileSync(sink.secretPath, 'utf8')).toMatch(/^okt_/);
      expect(statSync(sink.secretPath).mode & 0o777).toBe(0o600);
      expect(readFileSync(sink.companionPath, 'utf8')).toContain('issuance_generation=1');
      expect(statSync(sink.companionPath).mode & 0o777).toBe(0o600);
      expect(
        nativeFixtures
          .get(coreDb)!
          .sqlite.prepare(
            `SELECT COUNT(*) AS count FROM nanohost_integration_identities
             WHERE identity_id = ? AND deployment_id = ? AND status = 'active'`
          )
          .get(body.identityId, configuredNanoHost(slotRoot).deploymentId)
      ).toEqual({ count: 1 });

      const duplicate = await app.request(
        ...operationRequest(
          'nanohost.enroll',
          {},
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${admin.secret}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              targetSlot: 'A',
              expiresAt: '2026-09-08T00:00:00.000Z',
            }),
          }
        )
      );
      expect(duplicate.status).toBe(409);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it.each([0, 1, 2])('reload fences globally before reading %i registrations', async (count) => {
    const f = await administrationFixture();
    try {
      mkdirSync(join(f.dataRoot, 'config'), { recursive: true });
      const configPath = join(f.dataRoot, 'config', 'server.jsonc');
      const writeConfig = (credentialRef: string) =>
        writeFileSync(
          configPath,
          JSON.stringify({ schemaVersion: 1, nanohost: { ...f.config, credentialRef } })
        );
      writeConfig(f.config.credentialRef);
      const manager = createRuntimeConfigManager({ dataRoot: f.dataRoot });
      const authority = createNanoHostTransportSessionAuthority();
      const fence = vi.spyOn(authority, 'fenceAuthoritative');
      createApp({
        coreDb: f.coreDb,
        dataRoot: f.dataRoot,
        mode: 'server',
        nanoHostStorage: f.nanoHostStorage,
        runtimeConfigManager: manager,
        nanohostTransportSessionAuthority: authority,
      });
      const sqlite = nativeFixtures.get(f.coreDb)!.sqlite;
      const identities = [f.config.identityId, 'host_00000000-0000-7000-8000-000000000005'];
      const insert = sqlite.prepare(`INSERT INTO nanohost_integration_identities (
        identity_id, deployment_id, status, created_at
      ) VALUES (?, ?, 'active', '2026-11-21T00:00:00.000Z')`);
      for (const identity of identities.slice(0, count))
        insert.run(identity, f.config.deploymentId);
      writeConfig('nanohost-transport:changed');
      const outcome = await manager.reload({ mode: 'safe' }).then(
        () => null,
        (error: unknown) => error
      );
      expect.soft(fence.mock.calls).toEqual(count === 1 ? [[], [identities[0]]] : [[]]);
      if (count === 2)
        expect(outcome).toMatchObject({ message: 'NanoHost registration binding conflicts.' });
      else expect(outcome).toBeNull();
    } finally {
      await shutdownControlStoreWorkerClient();
      f.coreDb.sqlite.close();
    }
  });

  it.each(['ready', 'pending-successor', 'registration-read-failed'] as const)(
    'reload fences the Core-issued Host with a %s connection',
    async (state) => {
      const f = await administrationFixture();
      const authority = createNanoHostTransportSessionAuthority();
      const clients: ReturnType<typeof connect>[] = [];
      const connections: object[] = [];
      let server: ReturnType<typeof createServer> | undefined;
      try {
        const enrolled = await f.client.operations['nanohost.enroll']({
          targetSlot: 'A',
          expiresAt: '2999-01-01T00:00:00.000Z',
        });
        expect(enrolled.identityId === f.config.identityId).toBe(false);
        mkdirSync(join(f.dataRoot, 'config'), { recursive: true });
        const configPath = join(f.dataRoot, 'config', 'server.jsonc');
        const writeConfig = (credentialRef: string) =>
          writeFileSync(
            configPath,
            JSON.stringify({ schemaVersion: 1, nanohost: { ...f.config, credentialRef } })
          );
        writeConfig(f.config.credentialRef);
        const manager = createRuntimeConfigManager({ dataRoot: f.dataRoot });
        const app = createApp({
          coreDb: f.coreDb,
          dataRoot: f.dataRoot,
          mode: 'server',
          nanoHostStorage: f.nanoHostStorage,
          runtimeConfigManager: manager,
          nanohostTransportSessionAuthority: authority,
        });
        server = createServer(async (request, response) => {
          connections.push(readNanoHostPhysicalConnectionContext(request)!);
          const result = await app.fetch(
            new Request('http://fixture/api/nanohost/transport/session/admit', {
              method: 'POST',
              headers: {
                authorization: String(request.headers.authorization),
                'content-type': 'application/json',
                'x-openkit-nanohost-transport-revision': String(transportRevision),
              },
              body: '{}',
            }),
            { incoming: request }
          );
          response.writeHead(result.status).end(await result.text());
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string')
          throw new Error('Missing reload test address.');
        const admit = async () => {
          const client = connect(`http://127.0.0.1:${address.port}`);
          clients.push(client);
          const request = client.request({
            ':method': 'POST',
            ':path': '/',
            authorization: `Bearer ${readFileSync(f.config.credentialSlots.A.secretPath, 'utf8').trim()}`,
          });
          let status: unknown;
          request.on('response', (headers) => {
            status = headers[':status'];
          });
          request.resume();
          request.end('{}');
          await once(request, 'end');
          expect(status).toBe(200);
        };
        await admit();
        expect(authority.mayCarryWork(connections[0]!)).toBe(true);
        await readyFixtureTarget(f.coreDb, {
          targetId: f.config.identityId,
          identityId: enrolled.identityId,
          deploymentId: f.config.deploymentId,
          observedAt: new Date().toISOString(),
          connectionGeneration: 1,
          predecessorFenced: true,
          ready: true,
          freshEmpty: true,
          physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
        });
        const target = () =>
          getNanoHostRuntimeTarget(
            { sqlite: nativeFixtures.get(f.coreDb)!.sqlite },
            f.config.identityId
          );
        expect(target()?.ready).toBe(true);
        if (state !== 'ready') {
          await admit();
          expect(authority.mayCarryWork(connections[1]!)).toBe(false);
        }
        writeConfig('nanohost-transport:changed');
        const beforeReload = target();
        if (state === 'registration-read-failed') {
          const reader = f.nanoHostStorage.value.owner.read((sqlite) => sqlite);
          if (reader.state !== 'ready') throw new Error('Reload fixture reader unavailable.');
          const prepare = reader.value.prepare.bind(reader.value);
          let refused = 0;
          const fault = vi.spyOn(reader.value, 'prepare').mockImplementation((sql: string) => {
            if (sql.includes('SELECT identity_id FROM nanohost_integration_identities')) {
              refused++;
              throw new Error('Synthetic registration read failure.');
            }
            return prepare(sql);
          });
          try {
            await expect(manager.reload({ mode: 'safe' })).rejects.toThrow();
            expect(refused).toBe(1);
          } finally {
            fault.mockRestore();
          }
        } else {
          await manager.reload({ mode: 'safe' });
        }
        expect(authority.mayCarryWork(connections[0]!)).toBe(false);
        expect(authority.authoritativeGeneration(enrolled.identityId)).toBeNull();
        if (state === 'registration-read-failed') {
          expect(JSON.stringify(target()) === JSON.stringify(beforeReload)).toBe(true);
        } else {
          expect(target()?.ready).toBe(false);
          expect(target()?.freshEmpty).toBe(false);
          expect(target()?.physicalEpoch).toBeNull();
        }
        if (state !== 'ready') {
          await authority.closePhysicalConnection(connections[0]!);
          expect(authority.mayCarryWork(connections[1]!)).toBe(false);
          expect(authority.authoritativeGeneration(enrolled.identityId)).toBeNull();
        }
      } finally {
        // Join the same Native owner's close publications in order before socket destruction.
        for (const connection of connections) await authority.closePhysicalConnection(connection);
        await authority.closeAllPhysicalConnections();
        for (const client of clients) client.destroy();
        if (server?.listening) {
          server.close();
          await once(server, 'close');
        }
        await shutdownControlStoreWorkerClient();
        f.coreDb.sqlite.close();
      }
    }
  );

  it.each(['active', 'decommissioned'] as const)(
    'does not import an old %s registration through the configured name',
    async (status) => {
      const f = await administrationFixture();
      try {
        const sqlite = nativeFixtures.get(f.coreDb)!.sqlite;
        const legacyIdentityId = 'integration_old_named_registration';
        sqlite
          .prepare(
            `INSERT INTO nanohost_integration_identities
             (identity_id, deployment_id, status, created_at, decommissioned_at)
             VALUES (?, ?, ?, ?, ?)`
          )
          .run(
            legacyIdentityId,
            f.config.deploymentId,
            status,
            '2026-01-01T00:00:00.000Z',
            status === 'decommissioned' ? '2026-02-01T00:00:00.000Z' : null
          );
        const response = await f.app.request(
          ...operationRequest(
            'nanohost.enroll',
            {},
            {
              method: 'POST',
              headers: f.headers,
              body: JSON.stringify({ targetSlot: 'A', expiresAt: '2999-01-01T00:00:00.000Z' }),
            }
          )
        );
        expect(response.status).toBe(409);
        const issue = await f.app.request(
          ...operationRequest(
            'nanohost.token-issue',
            {},
            {
              method: 'POST',
              headers: f.headers,
              body: JSON.stringify({ targetSlot: 'A', expiresAt: '2999-01-01T00:00:00.000Z' }),
            }
          )
        );
        expect(issue.status).toBe(409);
        expect(
          sqlite
            .prepare(
              'SELECT COUNT(*) AS count FROM nanohost_integration_identities WHERE identity_id = ? AND status = ?'
            )
            .get(legacyIdentityId, status)
        ).toEqual({ count: 1 });
        expect(
          sqlite.prepare('SELECT COUNT(*) AS count FROM nanohost_transport_tokens').get()
        ).toEqual({
          count: 0,
        });
        expect(existsSync(f.config.credentialSlots.A.secretPath)).toBe(false);
        expect(existsSync(f.config.credentialSlots.A.companionPath)).toBe(false);
      } finally {
        await shutdownControlStoreWorkerClient();
        f.coreDb.sqlite.close();
      }
    }
  );

  it('enroll refuses an occupied slot without overwriting it', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-enroll-occupied-'));
    const slotRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-enroll-occupied-slots-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      const nanoHostStorage = await admitTransportFixture(coreDb);
      insertTokenOwnerUser(coreDb);
      const occupiedSecret = 'ok' + 't_occupied_enroll_secret_aaaaaaaaaaaaaaaaaaaaaa';
      const occupiedCompanion = [
        'token_id=tok_00000000-0000-79cc-9890-eba854d7c87b',
        'issuance_generation=1',
        'identity_id=integration_nanohost_primary',
        'deployment_id=dep_00000000-0000-7bdd-bdc3-910a52eaec87',
        '',
      ].join('\n');
      writeFileSync(join(slotRoot, 'A.token'), occupiedSecret, { mode: 0o600 });
      writeFileSync(join(slotRoot, 'A.meta'), occupiedCompanion, { mode: 0o600 });
      const admin = createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2999-01-01T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        scope: 'server-admin',
        workspaceIds: [],
      });
      const app = createApp({
        auth: ownerSessionAuth(),
        coreDb,
        dataRoot,
        mode: 'server',
        nanoHostStorage,
        enableNanoHostEnrollment: true,
        openKitConfig: { nanohost: configuredNanoHost(slotRoot) },
      });
      const response = await app.request(
        ...operationRequest(
          'nanohost.enroll',
          {},
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${admin.secret}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              targetSlot: 'A',
              expiresAt: '2026-09-08T00:00:00.000Z',
            }),
          }
        )
      );

      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(readFileSync(join(slotRoot, 'A.token'), 'utf8')).toBe(occupiedSecret);
      expect(readFileSync(join(slotRoot, 'A.meta'), 'utf8')).toBe(occupiedCompanion);
      expect(
        nativeFixtures
          .get(coreDb)!
          .sqlite.prepare('SELECT identity_id FROM nanohost_integration_identities')
          .all()
      ).toEqual([]);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('fails closed on enroll when the sink write is unproved and leaves no usable token', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-enroll-fail-'));
    const blocked = join(dataRoot, 'blocked-as-file');
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      const nanoHostStorage = await admitTransportFixture(coreDb);
      insertTokenOwnerUser(coreDb);
      writeFileSync(blocked, 'not-a-directory');
      const admin = createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2999-01-01T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        scope: 'server-admin',
        workspaceIds: [],
      });
      const app = createApp({
        auth: ownerSessionAuth(),
        coreDb,
        dataRoot,
        mode: 'server',
        nanoHostStorage,
        enableNanoHostEnrollment: true,
        openKitConfig: {
          nanohost: {
            ...configuredNanoHost(dataRoot),
            credentialSlots: {
              ...configuredNanoHost(dataRoot).credentialSlots,
              A: {
                secretPath: join(blocked, 'A.token'),
                companionPath: join(blocked, 'A.meta'),
              },
            },
          },
        },
      });

      const response = await app.request(
        ...operationRequest(
          'nanohost.enroll',
          {},
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${admin.secret}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              targetSlot: 'A',
              expiresAt: '2026-09-08T00:00:00.000Z',
            }),
          }
        )
      );
      const body = (await response.json()) as Record<string, unknown>;
      const rows = nativeFixtures
        .get(coreDb)!
        .sqlite.prepare('SELECT token_id, status FROM nanohost_transport_tokens')
        .all() as Array<{ status: string; token_id: string }>;

      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(body)).not.toMatch(/okt_/);
      expect(body).not.toHaveProperty('token');
      for (const row of rows) {
        expect(row.status).not.toBe('active');
        const record = nativeFixtures
          .get(coreDb)!
          .sqlite.prepare('SELECT token_hash FROM nanohost_transport_tokens WHERE token_id = ?')
          .get(row.token_id) as { token_hash: string };
        // Hash-only row remains; verification of any secret must fail once revoked.
        expect(record.token_hash).toMatch(/^sha256:/);
      }
      expect(rows.every((row) => row.status === 'revoked') || rows.length === 0).toBe(true);
      expect(
        nativeFixtures
          .get(coreDb)!
          .sqlite.prepare('SELECT identity_id FROM nanohost_integration_identities')
          .all()
      ).toEqual([]);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('issues and rotates without returning raw okt_ and proves the declared slot write', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-issue-rotate-'));
    const slotRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-issue-slots-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      const nanoHostStorage = await admitTransportFixture(coreDb);
      insertTokenOwnerUser(coreDb);
      const admin = createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2999-01-01T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        scope: 'server-admin',
        workspaceIds: [],
      });
      const app = createApp({
        auth: ownerSessionAuth(),
        coreDb,
        dataRoot,
        mode: 'server',
        nanohostTransportSessionAuthority: createNanoHostTransportSessionAuthority(),
        nanoHostStorage,
        enableNanoHostEnrollment: true,
        openKitConfig: { nanohost: configuredNanoHost(slotRoot) },
      });

      const enrolled = await app.request(
        ...operationRequest(
          'nanohost.enroll',
          {},
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${admin.secret}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              targetSlot: 'A',
              expiresAt: '2999-01-01T00:00:00.000Z',
            }),
          }
        )
      );
      expect(enrolled.status).toBe(201);
      const enrollBody = (await enrolled.json()) as {
        record: { tokenId: string };
      };

      // Revoke the enrollment token so a later issue can create a fresh usable secret.
      await app.request(
        ...operationRequest(
          'credential.revoke',
          { kind: 'nanohost-transport', id: enrollBody.record.tokenId },
          {
            method: 'POST',
            headers: { authorization: `Bearer ${admin.secret}` },
          }
        )
      );

      const issueSink = {
        secretPath: join(slotRoot, 'A.token'),
        companionPath: join(slotRoot, 'A.meta'),
      };
      const issued = await app.request(
        ...operationRequest(
          'nanohost.token-issue',
          {},
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${admin.secret}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              targetSlot: 'A',
              expiresAt: '2999-01-01T00:00:00.000Z',
            }),
          }
        )
      );
      const issueBody = (await issued.json()) as Record<string, unknown> & {
        record: { tokenId: string };
        slotResult: { issuanceGeneration: number; slot: string; status: string };
      };

      expect(issued.status).toBe(201);
      expect(issueBody).not.toHaveProperty('token');
      expect(JSON.stringify(issueBody)).not.toMatch(/okt_/);
      expect(issueBody.slotResult).toMatchObject({
        slot: 'A',
        status: 'written',
      });
      expect(readFileSync(issueSink.secretPath, 'utf8')).toMatch(/^okt_/);
      const issuedSecret = readFileSync(issueSink.secretPath, 'utf8');
      expect(
        (
          await verifyNanoHostTransportTokenRecord(
            nativeFixtures.get(coreDb)!.storage.value,
            issuedSecret,
            {
              now: new Date('2026-08-08T00:00:00.000Z'),
            }
          )
        )?.tokenId
      ).toBe(issueBody.record.tokenId);

      const syntheticAdmission = await app.request('/api/nanohost/transport/session/admit', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${issuedSecret}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      expect(syntheticAdmission.status).toBe(409);
      await expect(syntheticAdmission.json()).resolves.toMatchObject({
        code: 'nanohost_transport_admission_missing_connection_context',
      });

      const rotateSink = {
        secretPath: join(slotRoot, 'B.token'),
        companionPath: join(slotRoot, 'B.meta'),
      };
      const rotated = await app.request(
        ...operationRequest(
          'nanohost.token-rotate',
          { tokenId: issueBody.record.tokenId },
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${admin.secret}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              overlapSeconds: 60,
            }),
          }
        )
      );
      const rotateBody = (await rotated.json()) as Record<string, unknown>;

      expect(rotated.status).toBe(200);
      expect(rotateBody).not.toHaveProperty('token');
      expect(JSON.stringify(rotateBody)).not.toMatch(/okt_/);
      expect(rotateBody).toMatchObject({
        targetSlot: 'B',
        slotResult: { slot: 'B', status: 'written' },
      });
      expect(readFileSync(rotateSink.secretPath, 'utf8')).toMatch(/^okt_/);
      expect(statSync(rotateSink.secretPath).mode & 0o777).toBe(0o600);
      expect(readFileSync(rotateSink.companionPath, 'utf8')).toContain('token_id=');

      const rotatedSecret = readFileSync(rotateSink.secretPath, 'utf8');
      const rotateTokenId = (rotateBody as { record: { tokenId: string } }).record.tokenId;
      const syntheticSuccessor = await app.request('/api/nanohost/transport/session/admit', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${rotatedSecret}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      expect(syntheticSuccessor.status).toBe(409);
      expect(existsSync(issueSink.secretPath)).toBe(true);

      const abort = await app.request(
        ...operationRequest(
          'nanohost.token-rotation-abort',
          { tokenId: rotateTokenId },
          {
            method: 'POST',
            headers: { authorization: `Bearer ${admin.secret}` },
          }
        )
      );
      expect(abort.status).toBe(200);
      expect(existsSync(issueSink.secretPath)).toBe(true);
      expect(existsSync(rotateSink.secretPath)).toBe(false);

      const decommission = await app.request(
        ...operationRequest(
          'nanohost.decommission',
          {},
          {
            method: 'POST',
            headers: { authorization: `Bearer ${admin.secret}` },
          }
        )
      );
      expect(decommission.status).toBe(200);
      expect(existsSync(issueSink.secretPath)).toBe(false);
      expect(existsSync(rotateSink.secretPath)).toBe(false);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('records one redacted decommission audit event with identity, Token lineage, actor, deployment, result, and time', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-decommission-audit-'));
    const slotRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-decommission-audit-slots-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      const nanoHostStorage = await admitTransportFixture(coreDb);
      insertTokenOwnerUser(coreDb);
      const config = configuredNanoHost(slotRoot);
      const admin = createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2999-01-01T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        scope: 'server-admin',
        workspaceIds: [],
      });
      const app = createApp({
        auth: ownerSessionAuth(),
        coreDb,
        dataRoot,
        mode: 'server',
        nanohostTransportSessionAuthority: createNanoHostTransportSessionAuthority(),
        nanoHostStorage,
        enableNanoHostEnrollment: true,
        openKitConfig: { nanohost: config },
      });
      const headers = {
        authorization: `Bearer ${admin.secret}`,
        'content-type': 'application/json',
      };
      const enrolled = await app.request(
        ...operationRequest(
          'nanohost.enroll',
          {},
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              targetSlot: 'A',
              expiresAt: '2999-01-01T00:00:00.000Z',
            }),
          }
        )
      );
      const enrolledBody = (await enrolled.json()) as {
        record: { tokenId: string; ownerNanoHostIdentityId: string };
      };
      expect(enrolled.status).toBe(201);
      const issuedIdentityId = enrolledBody.record.ownerNanoHostIdentityId;
      const predecessorSlotSecret = readFileSync(config.credentialSlots.A.secretPath, 'utf8');

      const rotated = await app.request(
        ...operationRequest(
          'nanohost.token-rotate',
          { tokenId: enrolledBody.record.tokenId },
          {
            method: 'POST',
            headers,
            body: JSON.stringify({ overlapSeconds: 60 }),
          }
        )
      );
      const rotatedBody = (await rotated.json()) as {
        record: { predecessorTokenId: string | null; tokenId: string };
      };
      expect(rotated.status).toBe(200);
      expect(rotatedBody.record.predecessorTokenId).toBe(enrolledBody.record.tokenId);
      const successorSlotSecret = readFileSync(config.credentialSlots.B.secretPath, 'utf8');
      const revokePredecessor = await app.request(
        ...operationRequest(
          'credential.revoke',
          { kind: 'nanohost-transport', id: enrolledBody.record.tokenId },
          {
            method: 'POST',
            headers: { authorization: `Bearer ${admin.secret}` },
          }
        )
      );
      expect(revokePredecessor.status).toBe(200);
      const retainedTokens = nativeFixtures
        .get(coreDb)!
        .sqlite.prepare(
          `SELECT token_id, predecessor_token_id, token_hash
           FROM nanohost_transport_tokens
           WHERE owner_nanohost_identity_id = ? AND deployment_id = ?
           ORDER BY token_id`
        )
        .all(issuedIdentityId, config.deploymentId) as Array<{
        predecessor_token_id: string | null;
        token_hash: string;
        token_id: string;
      }>;
      expect(retainedTokens).toHaveLength(2);
      const foreignDeploymentToken = await createNanoHostTransportTokenRecord(
        nativeFixtures.get(coreDb)!.storage.value,
        {
          deploymentId: config.deploymentId,
          expiresAt: '2026-09-08T00:00:00.000Z',
          ownerNanoHostIdentityId: issuedIdentityId,
          responsibleServerAdminActorId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        }
      );
      nativeFixtures
        .get(coreDb)!
        .sqlite.prepare('UPDATE nanohost_transport_tokens SET deployment_id = ? WHERE token_id = ?')
        .run('deploy_foreign', foreignDeploymentToken.tokenId);
      const foreignIdentityToken = await createNanoHostTransportTokenRecord(
        nativeFixtures.get(coreDb)!.storage.value,
        {
          deploymentId: config.deploymentId,
          expiresAt: '2026-09-08T00:00:00.000Z',
          ownerNanoHostIdentityId: issuedIdentityId,
          responsibleServerAdminActorId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        }
      );
      nativeFixtures
        .get(coreDb)!
        .sqlite.prepare(
          'UPDATE nanohost_transport_tokens SET owner_nanohost_identity_id = ? WHERE token_id = ?'
        )
        .run('integration_nanohost_foreign', foreignIdentityToken.tokenId);
      expect(
        (
          await revokeNanoHostTransportTokenRecord(
            nativeFixtures.get(coreDb)!.storage.value,
            foreignDeploymentToken.tokenId
          )
        )?.status
      ).toBe('revoked');
      expect(
        (
          await revokeNanoHostTransportTokenRecord(
            nativeFixtures.get(coreDb)!.storage.value,
            foreignIdentityToken.tokenId
          )
        )?.status
      ).toBe('revoked');
      const foreignTokenHashes = nativeFixtures
        .get(coreDb)!
        .sqlite.prepare(
          `SELECT token_hash
           FROM nanohost_transport_tokens
           WHERE token_id IN (?, ?)
           ORDER BY token_id`
        )
        .all(foreignDeploymentToken.tokenId, foreignIdentityToken.tokenId) as Array<{
        token_hash: string;
      }>;
      expect(foreignTokenHashes).toHaveLength(2);

      const decommission = await app.request(
        ...operationRequest(
          'nanohost.decommission',
          {},
          {
            method: 'POST',
            headers: { authorization: `Bearer ${admin.secret}` },
          }
        )
      );
      const decommissionBody = (await decommission.json()) as {
        identityId: string;
        revokedTokenCount: number;
        status: string;
      };
      expect(decommission.status).toBe(200);
      expect(decommissionBody.identityId === issuedIdentityId).toBe(true);
      expect(decommissionBody).toMatchObject({ revokedTokenCount: 1, status: 'decommissioned' });

      const decommissionEvents = listServerAuditEvents(coreDb).filter(
        (event) => event.action === 'nanohost.transport.decommission'
      );
      expect(decommissionEvents).toHaveLength(1);
      const event = decommissionEvents[0];
      expect(event).toMatchObject({
        action: 'nanohost.transport.decommission',
        actor: { kind: 'user', id: 'usr_00000000-0000-7011-88df-c2b1e8466b6f' },
        category: 'system',
        outcome: 'succeeded',
        severity: 'info',
        workspaceId: null,
      });
      expect(event?.resource === `nanohost-transport-identity:${issuedIdentityId}`).toBe(true);
      expect(event?.summary.includes(issuedIdentityId)).toBe(true);
      expect(event?.summary).toContain(config.deploymentId);
      expect(event?.summary).toContain('newly revoked 1');
      expect(event?.summary).toContain('retained lineage count=2');
      expect(event?.summary).not.toContain(foreignDeploymentToken.tokenId);
      expect(event?.summary).not.toContain(foreignIdentityToken.tokenId);
      for (const record of retainedTokens) {
        expect(event?.summary).toContain(
          `${record.token_id}<-${record.predecessor_token_id ?? 'root'}`
        );
      }
      expect(Number.isNaN(Date.parse(event?.occurredAt ?? ''))).toBe(false);

      const auditJson = JSON.stringify(decommissionEvents);
      const sensitiveValues = [
        predecessorSlotSecret,
        successorSlotSecret,
        admin.secret,
        foreignDeploymentToken.secret,
        foreignIdentityToken.secret,
        ...retainedTokens.flatMap((record) => [
          record.token_hash,
          record.token_hash.replace(/^sha256:/, ''),
        ]),
        ...foreignTokenHashes.flatMap((record) => [
          record.token_hash,
          record.token_hash.replace(/^sha256:/, ''),
        ]),
      ];
      expect(sensitiveValues.some((value) => auditJson.includes(value))).toBe(false);
      expect(auditJson).not.toContain(slotRoot);
      expect(existsSync(config.credentialSlots.A.secretPath)).toBe(false);
      expect(existsSync(config.credentialSlots.B.secretPath)).toBe(false);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('records the failed rotation Audit when abort finds the predecessor already revoked', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-abort-audit-'));
    const slotRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-abort-audit-slots-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      const nanoHostStorage = await admitTransportFixture(coreDb);
      insertTokenOwnerUser(coreDb);
      const config = configuredNanoHost(slotRoot);
      const admin = createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2999-01-01T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        scope: 'server-admin',
        workspaceIds: [],
      });
      const app = createApp({
        auth: ownerSessionAuth(),
        coreDb,
        dataRoot,
        mode: 'server',
        nanohostTransportSessionAuthority: createNanoHostTransportSessionAuthority(),
        nanoHostStorage,
        enableNanoHostEnrollment: true,
        openKitConfig: { nanohost: config },
      });
      const headers = {
        authorization: `Bearer ${admin.secret}`,
        'content-type': 'application/json',
      };
      const enrolled = await app.request(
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
      expect(enrolled.status).toBe(201);
      const predecessorId = ((await enrolled.json()) as { record: { tokenId: string } }).record
        .tokenId;
      const rotated = await app.request(
        ...operationRequest(
          'nanohost.token-rotate',
          { tokenId: predecessorId },
          { method: 'POST', headers, body: JSON.stringify({ overlapSeconds: 60 }) }
        )
      );
      expect(rotated.status).toBe(200);
      const successorId = ((await rotated.json()) as { record: { tokenId: string } }).record
        .tokenId;
      const successorSecret = readFileSync(config.credentialSlots.B.secretPath, 'utf8');
      const revokePredecessor = await app.request(
        ...operationRequest(
          'credential.revoke',
          { kind: 'nanohost-transport', id: predecessorId },
          { method: 'POST', headers: { authorization: `Bearer ${admin.secret}` } }
        )
      );
      expect(revokePredecessor.status).toBe(200);

      const abort = await app.request(
        ...operationRequest(
          'nanohost.token-rotation-abort',
          { tokenId: successorId },
          { method: 'POST', headers: { authorization: `Bearer ${admin.secret}` } }
        )
      );
      // The mandatory failed-rotation Audit is the oracle, so it is checked first.
      const failed = listServerAuditEvents(coreDb).filter(
        (event) => event.action === 'nanohost.transport.rotate' && event.outcome === 'failed'
      );
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({
        actor: { kind: 'user', id: 'usr_00000000-0000-7011-88df-c2b1e8466b6f' },
        category: 'system',
        errorCode: 'nanohost_transport_rotate_failed',
        resource: `nanohost-transport-token:${successorId}`,
        severity: 'warning',
      });
      expect(failed[0]?.summary).toContain(
        `predecessor ${predecessorId} status=revoked; successor ${successorId} status=revoked.`
      );
      const auditJson = JSON.stringify(failed);
      expect(auditJson).not.toContain(successorSecret);
      expect(auditJson).not.toContain(admin.secret);
      expect(auditJson).not.toContain(slotRoot);
      expect(abort.status).toBe(200);
      expect(await abort.json()).toMatchObject({
        predecessor: { tokenId: predecessorId, status: 'revoked' },
        successor: { tokenId: successorId, status: 'revoked' },
      });
      // Abort does not restore a terminal predecessor.
      const statuses = nativeFixtures
        .get(coreDb)!
        .sqlite.prepare(
          'SELECT token_id, status FROM nanohost_transport_tokens WHERE token_id IN (?, ?)'
        )
        .all(predecessorId, successorId) as Array<{ token_id: string; status: string }>;
      expect(Object.fromEntries(statuses.map((row) => [row.token_id, row.status]))).toEqual({
        [predecessorId]: 'revoked',
        [successorId]: 'revoked',
      });
      expect(existsSync(config.credentialSlots.B.secretPath)).toBe(false);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('does not revoke an orphan Token when the configured identity is missing', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-decommission-orphan-'));
    const slotRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-decommission-orphan-slots-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      const nanoHostStorage = await admitTransportFixture(coreDb);
      insertTokenOwnerUser(coreDb);
      const config = configuredNanoHost(slotRoot);
      insertActiveNanoHostIdentity(coreDb, config.identityId, config.deploymentId);
      const token = await createNanoHostTransportTokenRecord(
        nativeFixtures.get(coreDb)!.storage.value,
        {
          deploymentId: config.deploymentId,
          expiresAt: '2026-09-08T00:00:00.000Z',
          ownerNanoHostIdentityId: config.identityId,
          responsibleServerAdminActorId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        }
      );
      nativeFixtures
        .get(coreDb)!
        .sqlite.prepare('DELETE FROM nanohost_integration_identities WHERE identity_id = ?')
        .run(config.identityId);
      const admin = createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2999-01-01T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        scope: 'server-admin',
        workspaceIds: [],
      });
      const authority = createNanoHostTransportSessionAuthority();
      const app = createApp({
        auth: ownerSessionAuth(),
        coreDb,
        dataRoot,
        mode: 'server',
        nanohostTransportSessionAuthority: authority,
        nanoHostStorage,
        enableNanoHostEnrollment: true,
        openKitConfig: { nanohost: config },
      });

      expect(
        await verifyNanoHostTransportTokenRecord(
          nativeFixtures.get(coreDb)!.storage.value,
          token.secret,
          {
            channel: 'nanohost-transport',
            now: new Date('2026-08-08T00:01:00.000Z'),
            source: 'session-admit',
          }
        )
      ).toBeNull();
      const admission = await app.request('/api/nanohost/transport/session/admit', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token.secret}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      expect(admission.status).toBe(401);
      expect(authority.authoritativeGeneration(config.identityId)).toBeNull();
      expect(
        nativeFixtures.get(coreDb)!.sqlite.prepare('SELECT * FROM nanohost_runtime_targets').all()
      ).toEqual([]);
      expect(
        nativeFixtures
          .get(coreDb)!
          .sqlite.prepare(
            `SELECT last_used_at, last_used_channel, last_used_source
             FROM nanohost_transport_tokens WHERE token_id = ?`
          )
          .get(token.tokenId)
      ).toEqual({ last_used_at: null, last_used_channel: null, last_used_source: null });

      const response = await app.request(
        ...operationRequest(
          'nanohost.decommission',
          {},
          {
            method: 'POST',
            headers: { authorization: `Bearer ${admin.secret}` },
          }
        )
      );

      expect(response.status).toBe(500);
      expect(await response.text()).toBe('Internal Server Error');
      expect(
        nativeFixtures
          .get(coreDb)!
          .sqlite.prepare('SELECT * FROM nanohost_integration_identities')
          .all()
      ).toEqual([]);
      expect(
        nativeFixtures
          .get(coreDb)!
          .sqlite.prepare('SELECT token_id, status, revoked_at FROM nanohost_transport_tokens')
          .all()
      ).toEqual([{ revoked_at: null, status: 'active', token_id: token.tokenId }]);
      expect(
        listServerAuditEvents(coreDb).filter(
          (event) => event.action === 'nanohost.transport.decommission'
        )
      ).toEqual([]);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('does not issue another Token when the configured identity is missing', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-issue-orphan-'));
    const slotRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-issue-orphan-slots-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      const nanoHostStorage = await admitTransportFixture(coreDb);
      insertTokenOwnerUser(coreDb);
      const config = configuredNanoHost(slotRoot);
      insertActiveNanoHostIdentity(coreDb, config.identityId, config.deploymentId);
      const retained = await createNanoHostTransportTokenRecord(
        nativeFixtures.get(coreDb)!.storage.value,
        {
          deploymentId: config.deploymentId,
          expiresAt: '2026-09-08T00:00:00.000Z',
          ownerNanoHostIdentityId: config.identityId,
          responsibleServerAdminActorId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        }
      );
      nativeFixtures
        .get(coreDb)!
        .sqlite.prepare('DELETE FROM nanohost_integration_identities WHERE identity_id = ?')
        .run(config.identityId);
      const tokensBefore = nativeFixtures
        .get(coreDb)!
        .sqlite.prepare(
          `SELECT token_id, status, revoked_at
           FROM nanohost_transport_tokens ORDER BY token_id`
        )
        .all();
      const admin = createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2999-01-01T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        scope: 'server-admin',
        workspaceIds: [],
      });
      const app = createApp({
        auth: ownerSessionAuth(),
        coreDb,
        dataRoot,
        mode: 'server',
        nanoHostStorage,
        enableNanoHostEnrollment: true,
        openKitConfig: { nanohost: config },
      });

      const response = await app.request(
        ...operationRequest(
          'nanohost.token-issue',
          {},
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${admin.secret}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              targetSlot: 'B',
              expiresAt: '2026-09-08T00:00:00.000Z',
            }),
          }
        )
      );

      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(
        nativeFixtures
          .get(coreDb)!
          .sqlite.prepare(
            `SELECT token_id, status, revoked_at
             FROM nanohost_transport_tokens ORDER BY token_id`
          )
          .all()
      ).toEqual(tokensBefore);
      expect(tokensBefore).toEqual([
        { revoked_at: null, status: 'active', token_id: retained.tokenId },
      ]);
      expect(existsSync(config.credentialSlots.B.secretPath)).toBe(false);
      expect(existsSync(config.credentialSlots.B.companionPath)).toBe(false);
      expect(
        listServerAuditEvents(coreDb).filter((event) => event.action === 'nanohost.transport.issue')
      ).toEqual([]);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it.each([{ failure: 'database' as const }, { failure: 'second-slot-clear' as const }])(
    'does not record succeeded decommission audit when $failure fails',
    async ({ failure }) => {
      const dataRoot = mkdtempSync(join(tmpdir(), `openkit-nanohost-decommission-${failure}-`));
      const slotRoot = mkdtempSync(
        join(tmpdir(), `openkit-nanohost-decommission-${failure}-slots-`)
      );
      const coreDb = openCoreDb(dataRoot);

      try {
        applyMigrations(coreDb);
        const nanoHostStorage = await admitTransportFixture(coreDb);
        insertTokenOwnerUser(coreDb);
        const config = configuredNanoHost(slotRoot);
        const admin = createOpenKitAccessTokenRecord(coreDb, {
          expiresAt: '2999-01-01T00:00:00.000Z',
          ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          scope: 'server-admin',
          workspaceIds: [],
        });
        const app = createApp({
          auth: ownerSessionAuth(),
          coreDb,
          dataRoot,
          mode: 'server',
          nanohostTransportSessionAuthority: createNanoHostTransportSessionAuthority(),
          nanoHostStorage,
          enableNanoHostEnrollment: true,
          openKitConfig: { nanohost: config },
        });
        const headers = {
          authorization: `Bearer ${admin.secret}`,
          'content-type': 'application/json',
        };
        const enrolled = await app.request(
          ...operationRequest(
            'nanohost.enroll',
            {},
            {
              method: 'POST',
              headers,
              body: JSON.stringify({
                targetSlot: 'A',
                expiresAt: '2026-09-08T00:00:00.000Z',
              }),
            }
          )
        );
        expect(enrolled.status).toBe(201);

        if (failure === 'database') {
          nativeFixtures.get(coreDb)!.sqlite.exec(
            `CREATE TRIGGER test_fail_nanohost_decommission
             BEFORE UPDATE OF status ON nanohost_transport_tokens
             WHEN NEW.status = 'revoked'
             BEGIN
               SELECT RAISE(ABORT, 'forced decommission database failure');
             END`
          );
        } else {
          mkdirSync(config.credentialSlots.B.secretPath);
        }

        const decommission = await app.request(
          ...operationRequest(
            'nanohost.decommission',
            {},
            {
              method: 'POST',
              headers: { authorization: `Bearer ${admin.secret}` },
            }
          )
        );
        expect(decommission.status).toBe(500);
        expect(await decommission.text()).toBe('Internal Server Error');
        expect(
          listServerAuditEvents(coreDb).filter(
            (event) =>
              event.action === 'nanohost.transport.decommission' && event.outcome === 'succeeded'
          )
        ).toEqual([]);

        const identity = nativeFixtures
          .get(coreDb)!
          .sqlite.prepare(
            'SELECT status FROM nanohost_integration_identities WHERE identity_id = ?'
          )
          .get(((await enrolled.json()) as { identityId: string }).identityId) as {
          status: string;
        };
        const token = nativeFixtures
          .get(coreDb)!
          .sqlite.prepare('SELECT status FROM nanohost_transport_tokens')
          .get() as {
          status: string;
        };
        if (failure === 'database') {
          expect(identity.status).toBe('active');
          expect(token.status).toBe('active');
          expect(existsSync(config.credentialSlots.A.secretPath)).toBe(true);
        } else {
          expect(identity.status).toBe('decommissioned');
          expect(token.status).toBe('revoked');
          expect(existsSync(config.credentialSlots.A.secretPath)).toBe(false);
          expect(existsSync(config.credentialSlots.B.secretPath)).toBe(true);
        }
      } finally {
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    }
  );

  it('fails closed on issue when the sink write is unproved', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-issue-fail-'));
    const blocked = join(dataRoot, 'blocked-as-file');
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      const nanoHostStorage = await admitTransportFixture(coreDb);
      insertTokenOwnerUser(coreDb);
      writeFileSync(blocked, 'not-a-directory');
      insertActiveNanoHostIdentity(
        coreDb,
        'host_00000000-0000-7001-8000-000000000001',
        'dep_00000000-0000-7bdd-bdc3-910a52eaec87'
      );
      const admin = createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2999-01-01T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        scope: 'server-admin',
        workspaceIds: [],
      });
      const app = createApp({
        auth: ownerSessionAuth(),
        coreDb,
        dataRoot,
        mode: 'server',
        nanoHostStorage,
        enableNanoHostEnrollment: true,
        openKitConfig: {
          nanohost: {
            ...configuredNanoHost(dataRoot),
            credentialSlots: {
              ...configuredNanoHost(dataRoot).credentialSlots,
              B: {
                secretPath: join(blocked, 'B.token'),
                companionPath: join(blocked, 'B.meta'),
              },
            },
          },
        },
      });

      const response = await app.request(
        ...operationRequest(
          'nanohost.token-issue',
          {},
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${admin.secret}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              targetSlot: 'B',
              expiresAt: '2026-09-08T00:00:00.000Z',
            }),
          }
        )
      );
      const body = (await response.json()) as Record<string, unknown>;
      const rows = nativeFixtures
        .get(coreDb)!
        .sqlite.prepare('SELECT status FROM nanohost_transport_tokens')
        .all() as Array<{ status: string }>;

      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(body).not.toHaveProperty('token');
      expect(JSON.stringify(body)).not.toMatch(/okt_/);
      expect(rows.every((row) => row.status === 'revoked')).toBe(true);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it.each([
    { lineage: 'identity-only', otherDeployment: true, otherIdentity: false },
    { lineage: 'deployment-only', otherDeployment: false, otherIdentity: true },
  ] as const)(
    'rejects enrollment when $lineage token history exists without the identity row',
    async ({ otherDeployment, otherIdentity }) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-enroll-orphan-tokens-'));
      const slotRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-enroll-orphan-slots-'));
      const coreDb = openCoreDb(dataRoot);

      try {
        applyMigrations(coreDb);
        const nanoHostStorage = await admitTransportFixture(coreDb);
        insertTokenOwnerUser(coreDb);
        const config = configuredNanoHost(slotRoot);
        const retainedIdentityId = otherIdentity ? 'integration_nanohost_other' : config.identityId;
        const retainedDeploymentId = otherDeployment
          ? 'dep_00000000-0000-7706-9387-f2c9db8deac7'
          : config.deploymentId;
        insertActiveNanoHostIdentity(coreDb, retainedIdentityId, retainedDeploymentId);
        const retained = await createNanoHostTransportTokenRecord(
          nativeFixtures.get(coreDb)!.storage.value,
          {
            deploymentId: retainedDeploymentId,
            expiresAt: '2026-09-08T00:00:00.000Z',
            ownerNanoHostIdentityId: retainedIdentityId,
            responsibleServerAdminActorId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          }
        );
        nativeFixtures
          .get(coreDb)!
          .sqlite.prepare('DELETE FROM nanohost_integration_identities WHERE identity_id = ?')
          .run(retainedIdentityId);
        const historyBefore = nativeFixtures
          .get(coreDb)!
          .sqlite.prepare(
            `SELECT token_id, status, owner_nanohost_identity_id, deployment_id
             FROM nanohost_transport_tokens ORDER BY token_id`
          )
          .all();
        const admin = createOpenKitAccessTokenRecord(coreDb, {
          expiresAt: '2999-01-01T00:00:00.000Z',
          ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          scope: 'server-admin',
          workspaceIds: [],
        });
        const app = createApp({
          auth: ownerSessionAuth(),
          coreDb,
          dataRoot,
          mode: 'server',
          nanoHostStorage,
          enableNanoHostEnrollment: true,
          openKitConfig: { nanohost: config },
        });
        const response = await app.request(
          ...operationRequest(
            'nanohost.enroll',
            {},
            {
              method: 'POST',
              headers: {
                authorization: `Bearer ${admin.secret}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                targetSlot: 'A',
                expiresAt: '2026-09-08T00:00:00.000Z',
              }),
            }
          )
        );
        const body = (await response.json()) as Record<string, unknown>;

        expect(response.status).toBeGreaterThanOrEqual(400);
        expect(JSON.stringify(body)).not.toMatch(/okt_/);
        expect(
          nativeFixtures
            .get(coreDb)!
            .sqlite.prepare('SELECT identity_id FROM nanohost_integration_identities')
            .all()
        ).toEqual([]);
        expect(
          nativeFixtures
            .get(coreDb)!
            .sqlite.prepare(
              `SELECT token_id, status, owner_nanohost_identity_id, deployment_id
               FROM nanohost_transport_tokens ORDER BY token_id`
            )
            .all()
        ).toEqual(historyBefore);
        expect(historyBefore).toEqual([
          {
            deployment_id: otherDeployment
              ? 'dep_00000000-0000-7706-9387-f2c9db8deac7'
              : config.deploymentId,
            owner_nanohost_identity_id: retainedIdentityId,
            status: 'active',
            token_id: retained.tokenId,
          },
        ]);
      } finally {
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    }
  );

  it('rotation replaces occupied opposite-slot revoked material with the fresh Token', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-rotate-occupied-'));
    const slotRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-rotate-occupied-slots-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      const nanoHostStorage = await admitTransportFixture(coreDb);
      insertTokenOwnerUser(coreDb);
      const config = configuredNanoHost(slotRoot);
      const admin = createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2999-01-01T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        scope: 'server-admin',
        workspaceIds: [],
      });
      const app = createApp({
        auth: ownerSessionAuth(),
        coreDb,
        dataRoot,
        mode: 'server',
        nanohostTransportSessionAuthority: createNanoHostTransportSessionAuthority(),
        nanoHostStorage,
        enableNanoHostEnrollment: true,
        openKitConfig: { nanohost: config },
      });
      const enrolled = await app.request(
        ...operationRequest(
          'nanohost.enroll',
          {},
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${admin.secret}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              targetSlot: 'A',
              expiresAt: '2999-01-01T00:00:00.000Z',
            }),
          }
        )
      );
      expect(enrolled.status).toBe(201);
      const enrollBody = (await enrolled.json()) as { record: { tokenId: string } };
      const occupiedSecret = 'ok' + 't_revoked_opposite_slot_secret_aaaaaaaaaaaaaaaa';
      const occupiedCompanion = [
        'token_id=tok_00000000-0000-79f4-8f10-6aa9eb95cec4',
        'issuance_generation=1',
        `identity_id=${config.identityId}`,
        `deployment_id=${config.deploymentId}`,
        '',
      ].join('\n');
      writeFileSync(join(slotRoot, 'B.token'), occupiedSecret, { mode: 0o600 });
      writeFileSync(join(slotRoot, 'B.meta'), occupiedCompanion, { mode: 0o600 });

      const rotated = await app.request(
        ...operationRequest(
          'nanohost.token-rotate',
          { tokenId: enrollBody.record.tokenId },
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${admin.secret}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ overlapSeconds: 60 }),
          }
        )
      );
      const rotateBody = (await rotated.json()) as {
        record: { tokenId: string };
        targetSlot: string;
      };

      expect(rotated.status).toBe(200);
      expect(JSON.stringify(rotateBody)).not.toMatch(/okt_/);
      expect(rotateBody.targetSlot).toBe('B');
      expect(rotateBody.record.tokenId).not.toBe(enrollBody.record.tokenId);
      expect(readFileSync(join(slotRoot, 'B.token'), 'utf8')).toMatch(/^okt_/);
      expect(readFileSync(join(slotRoot, 'B.token'), 'utf8')).not.toBe(occupiedSecret);
      expect(readFileSync(join(slotRoot, 'B.meta'), 'utf8')).toContain(
        `token_id=${rotateBody.record.tokenId}`
      );
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('re-enrolls the exact retained identity and preserves created_at with a fresh Token', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-reenroll-'));
    const slotRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-reenroll-slots-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      const nanoHostStorage = await admitTransportFixture(coreDb);
      insertTokenOwnerUser(coreDb);
      const config = configuredNanoHost(slotRoot);
      const admin = createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2999-01-01T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        scope: 'server-admin',
        workspaceIds: [],
      });
      const app = createApp({
        auth: ownerSessionAuth(),
        coreDb,
        dataRoot,
        mode: 'server',
        nanohostTransportSessionAuthority: createNanoHostTransportSessionAuthority(),
        nanoHostStorage,
        enableNanoHostEnrollment: true,
        openKitConfig: { nanohost: config },
      });
      const headers = {
        authorization: `Bearer ${admin.secret}`,
        'content-type': 'application/json',
      };
      const enroll = () =>
        app.request(
          ...operationRequest(
            'nanohost.enroll',
            {},
            {
              method: 'POST',
              headers,
              body: JSON.stringify({
                targetSlot: 'A',
                expiresAt: '2026-09-08T00:00:00.000Z',
              }),
            }
          )
        );

      const first = await enroll();
      expect(first.status).toBe(201);
      const firstTokenId = ((await first.json()) as { record: { tokenId: string } }).record.tokenId;
      const original = nativeFixtures
        .get(coreDb)!
        .sqlite.prepare(
          `SELECT identity_id, deployment_id, status, created_at, decommissioned_at
           FROM nanohost_integration_identities`
        )
        .get() as {
        created_at: string;
        decommissioned_at: string | null;
        deployment_id: string;
        identity_id: string;
        status: string;
      };

      const decommissioned = await app.request(
        ...operationRequest(
          'nanohost.decommission',
          {},
          {
            method: 'POST',
            headers,
          }
        )
      );
      expect(decommissioned.status).toBe(200);

      const reenrolled = await enroll();
      const reenrollBody = (await reenrolled.json()) as { record: { tokenId: string } };
      expect(reenrolled.status).toBe(201);
      expect(reenrollBody.record.tokenId).not.toBe(firstTokenId);
      expect(
        nativeFixtures
          .get(coreDb)!
          .sqlite.prepare(
            `SELECT COUNT(*) AS count FROM nanohost_integration_identities
             WHERE identity_id = ? AND deployment_id = ? AND created_at = ?
               AND status = 'active' AND decommissioned_at IS NULL`
          )
          .get(original.identity_id, config.deploymentId, original.created_at)
      ).toEqual({ count: 1 });
      expect(
        nativeFixtures
          .get(coreDb)!
          .sqlite.prepare(
            `SELECT token_id, status FROM nanohost_transport_tokens ORDER BY issued_at, token_id`
          )
          .all()
      ).toEqual([
        { status: 'revoked', token_id: firstTokenId },
        { status: 'active', token_id: reenrollBody.record.tokenId },
      ]);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('enrollment transaction-failure cleanup refuses a companion rewritten to another Token', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-enroll-catch-'));
    const slotRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-enroll-catch-slots-'));
    const coreDb = openCoreDb(dataRoot);
    let restoreNativeFault = () => {};

    try {
      applyMigrations(coreDb);
      const nanoHostStorage = await admitTransportFixture(coreDb);
      insertTokenOwnerUser(coreDb);
      const config = configuredNanoHost(slotRoot);
      const admin = createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2999-01-01T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        scope: 'server-admin',
        workspaceIds: [],
      });
      // Fail inside the real Native insert, after delivery; preflight rejection cannot prove cleanup.
      nativeFixtures.get(coreDb)!.sqlite.exec(
        `CREATE TRIGGER test_fail_nanohost_enroll
         BEFORE INSERT ON nanohost_integration_identities
         BEGIN
           SELECT RAISE(ABORT, 'forced enrollment database failure');
         END`
      );
      const foreignCompanion = [
        'token_id=tok_00000000-0000-7655-8cd1-7eb19d1529c7',
        'issuance_generation=1',
        `identity_id=${config.identityId}`,
        `deployment_id=${config.deploymentId}`,
        '',
      ].join('\n');
      const originalPost = Worker.prototype.postMessage;
      const nativeFault = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
        this: Worker,
        ...args: Parameters<Worker['postMessage']>
      ) {
        const message = args[0] as {
          operation?: string;
          mutation?: { kind: string; input: { kind?: string } };
        };
        // The real native enrollment is posted only after the exclusive slot write.
        if (
          message.operation === 'nanohost-owner' &&
          message.mutation?.kind === 'transport' &&
          message.mutation.input.kind === 'enroll'
        ) {
          expect(existsSync(join(slotRoot, 'A.token'))).toBe(true);
          writeFileSync(join(slotRoot, 'A.meta'), foreignCompanion, { mode: 0o600 });
        }
        return Reflect.apply(originalPost, this, args);
      });
      restoreNativeFault = () => nativeFault.mockRestore();

      const app = createApp({
        auth: ownerSessionAuth(),
        coreDb,
        dataRoot,
        mode: 'server',
        nanoHostStorage,
        enableNanoHostEnrollment: true,
        openKitConfig: { nanohost: config },
      });
      const response = await app.request(
        ...operationRequest(
          'nanohost.enroll',
          {},
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${admin.secret}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              targetSlot: 'A',
              expiresAt: '2026-09-08T00:00:00.000Z',
            }),
          }
        )
      );
      const body = (await response.json()) as Record<string, unknown>;

      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(body)).not.toMatch(/okt_/);
      expect(existsSync(join(slotRoot, 'A.token'))).toBe(true);
      expect(existsSync(join(slotRoot, 'A.meta'))).toBe(true);
      expect(readFileSync(join(slotRoot, 'A.meta'), 'utf8')).toBe(foreignCompanion);
      expect(
        nativeFixtures
          .get(coreDb)!
          .sqlite.prepare('SELECT COUNT(*) AS count FROM nanohost_integration_identities')
          .get()
      ).toEqual({ count: 0 });
    } finally {
      restoreNativeFault();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });
});

/** Supplies explicit deployment authority, configured sinks and a real typed client for the cutover checks. */
async function administrationFixture(
  acceptingProductWork = true,
  nanohostTransportSessionAuthority?: ReturnType<typeof createNanoHostTransportSessionAuthority>
) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-admin-projections-'));
  const slotRoot = mkdtempSync(join(tmpdir(), 'openkit-admin-projection-slots-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  const nanoHostStorage = await admitTransportFixture(coreDb);
  insertTokenOwnerUser(coreDb);
  const config = {
    ...configuredNanoHost(slotRoot),
    deploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
  };
  const admin = createOpenKitAccessTokenRecord(coreDb, {
    expiresAt: '2999-01-01T00:00:00.000Z',
    ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
    scope: 'server-admin',
    workspaceIds: [],
  });
  const headers = { authorization: `Bearer ${admin.secret}` };
  const app = createApp({
    auth: ownerSessionAuth(),
    coreDb,
    dataRoot,
    mode: 'server',
    nanoHostStorage,
    enableNanoHostEnrollment: true,
    openKitConfig: { nanohost: config },
    getBootReadiness: () => ({ ...createBootReadinessSnapshot(), acceptingProductWork }),
    ...(nanohostTransportSessionAuthority ? { nanohostTransportSessionAuthority } : {}),
  });
  const client = createCoreClient({
    baseUrl: 'http://127.0.0.1',
    headers,
    fetch: (input, init) => app.request(new Request(input, init)),
  });
  /** Parses the actual MCP envelope; no Response object is treated as a JSON result. */
  async function mcp(name: string, args: unknown, requestHeaders = headers) {
    const response = await app.request('/mcp', {
      method: 'POST',
      headers: {
        ...requestHeaders,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.error).toBeUndefined();
    return {
      result: JSON.parse(body.result.content[0].text),
      isError: body.result.isError === true,
    };
  }
  return { dataRoot, slotRoot, coreDb, config, admin, headers, app, client, mcp, nanoHostStorage };
}

describe('definition-derived deployment administration cutover', () => {
  it('refuses conflicting registrations before enrollment or decommission', async () => {
    const f = await administrationFixture();
    try {
      const sqlite = nativeFixtures.get(f.coreDb)!.sqlite;
      const insert = sqlite.prepare(`INSERT INTO nanohost_integration_identities (
        identity_id, deployment_id, status, created_at
      ) VALUES (?, ?, 'active', '2026-11-21T00:00:00.000Z')`);
      insert.run(f.config.identityId, f.config.deploymentId);
      insert.run('host_00000000-0000-7000-8000-000000000005', f.config.deploymentId);
      const read = () =>
        sqlite
          .prepare(
            `SELECT identity_id, status FROM nanohost_integration_identities ORDER BY identity_id`
          )
          .all();
      const before = read();
      for (const [op, input] of [
        ['nanohost.enroll', { targetSlot: 'A', expiresAt: '2999-01-01T00:00:00.000Z' }],
        ['nanohost.decommission', {}],
      ] as const) {
        const response = await f.app.request(
          ...operationRequest(
            op,
            {},
            {
              method: 'POST',
              headers: { ...f.headers, 'content-type': 'application/json' },
              body: JSON.stringify(input),
            }
          )
        );
        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toMatchObject({ code: 'nanohost_binding_conflict' });
        expect(read()).toEqual(before);
        expect(
          sqlite.prepare('SELECT COUNT(*) AS count FROM nanohost_transport_tokens').get()
        ).toEqual({ count: 0 });
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      f.coreDb.sqlite.close();
    }
  });

  it('publishes readiness for the enrolled Host on first admission and reconnect', async () => {
    const authority = createNanoHostTransportSessionAuthority();
    const f = await administrationFixture(true, authority);
    const bootHost = { ...f.config, maxActiveTurnsPerSandbox: 12 };
    mkdirSync(join(f.dataRoot, 'config'), { recursive: true });
    const writeTurnLimit = (maxActiveTurnsPerSandbox: number) =>
      writeFileSync(
        join(f.dataRoot, 'config', 'server.jsonc'),
        JSON.stringify({
          schemaVersion: 1,
          nanohost: { ...bootHost, maxActiveTurnsPerSandbox },
        })
      );
    writeTurnLimit(bootHost.maxActiveTurnsPerSandbox);
    let residentTurnLimit: number | null = 8;
    const readCapacity = () =>
      readConfiguredNanoHostResidentTurnLimit({
        nanoHostConfig: bootHost,
        readNanoHostTarget: f.nanoHostStorage.value.owner.readRuntimeTarget,
        authority,
        readResidentTurnLimit: () => residentTurnLimit,
      });
    const runtimeConfigManager = createRuntimeConfigManager({
      dataRoot: f.dataRoot,
      readNanoHostResidentTurnLimit: readCapacity,
    });
    const diagnosticsApp = createApp({
      auth: ownerSessionAuth(),
      coreDb: f.coreDb,
      dataRoot: f.dataRoot,
      mode: 'server',
      nanoHostStorage: f.nanoHostStorage,
      nanohostTransportSessionAuthority: authority,
      runtimeConfigManager,
    });
    const diagnosticsClient = createCoreClient({
      baseUrl: 'http://127.0.0.1',
      headers: f.headers,
      fetch: (input, init) => diagnosticsApp.request(new Request(input, init)),
    });
    const receive = getRequestListener(f.app.fetch);
    const wrongHost = 'host_019af584-8888-7abc-8123-eeeeeeeeeeee';
    const server = createServer((request, response) => {
      if (request.url !== '/fixture/wrong-host') {
        void receive(request, response);
        return;
      }
      const physicalConnection = readNanoHostPhysicalConnectionContext(request);
      if (!physicalConnection) throw new Error('Missing fixture HTTP/2 connection.');
      authority.admit({ physicalConnection, identityId: wrongHost, connectionGeneration: 2 });
      response.writeHead(204).end();
    });
    const clients: ReturnType<typeof connect>[] = [];
    try {
      const enrolled = await f.client.operations['nanohost.enroll']({
        targetSlot: 'A',
        expiresAt: '2999-01-01T00:00:00.000Z',
      });
      expect(isEntityId('host', enrolled.identityId)).toBe(true);
      expect(enrolled.identityId).not.toBe(f.config.identityId);
      const token = readFileSync(f.config.credentialSlots.A.secretPath, 'utf8').trim();
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing fixture address.');
      const open = () => {
        const client = connect(`http://127.0.0.1:${address.port}`);
        clients.push(client);
        return client;
      };
      const post = async (
        client: ReturnType<typeof connect>,
        path: string,
        body: Record<string, unknown>
      ) => {
        const stream = client.request({
          ':method': 'POST',
          ':path': path,
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'x-openkit-nanohost-transport-revision': String(transportRevision),
        });
        const response = once(stream, 'response');
        const end = once(stream, 'end');
        stream.resume();
        stream.end(JSON.stringify(body));
        const [headers] = await response;
        await end;
        return headers[':status'];
      };
      const epochs = [
        'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
        'hepoch_019af584-8888-7abc-8123-bbbbbbbbbbbb',
      ];
      const providerReadiness = {
        providerGatewayRef: `sha256:${'a'.repeat(64)}`,
        providerWorkspace: 'default',
        providerMappingVersion: 1,
        createPrincipalRef: `sha256:${'b'.repeat(64)}`,
      };
      for (const [index, physicalEpoch] of epochs.entries()) {
        const client = open();
        expect(await post(client, '/api/nanohost/transport/session/admit', {})).toBe(200);
        expect(
          await post(client, '/api/nanohost/transport/session/readiness', {
            ...providerReadiness,
            physicalEpoch,
          })
        ).toBe(204);
        await expect(f.client.operations['nanohost.runtime-target']({})).resolves.toMatchObject({
          identityId: enrolled.identityId,
          deploymentId: f.config.deploymentId,
          connectionGeneration: index + 1,
          physicalEpoch,
          ready: true,
        });
        expect(readCapacity()).toBe(8);
        await expect(diagnosticsClient.operations['diagnostics.setup']({})).resolves.toMatchObject({
          runtimeConfig: { nanoHostTurnCapacity: { desired: 12, effective: 8 } },
        });
        if (index === 0) {
          writeTurnLimit(16);
          const reload = await diagnosticsClient.operations['runtime.reload']({
            mode: 'safe',
            dryRun: true,
          });
          expect(reload.plan.deferred).toContainEqual(
            expect.objectContaining({
              path: 'nanohost.maxActiveTurnsPerSandbox',
              summary: expect.stringContaining('The effective bound is 8.'),
            })
          );
          residentTurnLimit = null;
          expect(readCapacity()).toBeNull();
          residentTurnLimit = 8;
        } else {
          authority.fenceAuthoritative(enrolled.identityId);
          expect(readCapacity()).toBeNull();
        }
        await authority.closeAllPhysicalConnections();
        expect(readCapacity()).toBeNull();
        await expect(diagnosticsClient.operations['diagnostics.setup']({})).resolves.toMatchObject({
          runtimeConfig: { nanoHostTurnCapacity: { desired: 12, effective: null } },
        });
      }
      const other = open();
      expect(await post(other, '/fixture/wrong-host', {})).toBe(204);
      expect(
        await post(other, '/api/nanohost/transport/session/readiness', {
          ...providerReadiness,
          physicalEpoch: epochs[1],
        })
      ).toBe(409);
      await expect(f.client.operations['nanohost.runtime-target']({})).resolves.toMatchObject({
        identityId: enrolled.identityId,
        connectionGeneration: 2,
        physicalEpoch: null,
        ready: false,
      });
    } finally {
      try {
        await authority.closeAllPhysicalConnections();
      } finally {
        for (const client of clients) client.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await shutdownControlStoreWorkerClient();
        f.coreDb.sqlite.close();
      }
    }
  });

  it('C1.2 reads the admitted Host epoch only after the held ACK on HTTP and MCP', async () => {
    const createImplementations = nanoHostOperations.createNanoHostOperationImplementations;
    let ack = Promise.withResolvers<void>();
    let queued = Promise.withResolvers<void>();
    let held = false;
    const factory = vi
      .spyOn(nanoHostOperations, 'createNanoHostOperationImplementations')
      .mockImplementation((options) =>
        createImplementations({
          ...options,
          async afterNanoHostTransportAcknowledgement(read) {
            if (!held) return read();
            const pendingAck = ack.promise;
            queued.resolve();
            await pendingAck;
            return read();
          },
        })
      );
    const read = vi.spyOn(runtimeTargetOperations, 'readConfiguredNanoHostRuntimeTargetStatus');
    let fixture: Awaited<ReturnType<typeof administrationFixture>> | undefined;
    try {
      fixture = await administrationFixture();
      const f = fixture;
      const enrolled = await f.client.operations['nanohost.enroll']({
        targetSlot: 'A',
        expiresAt: '2999-01-01T00:00:00.000Z',
      });
      expect(isEntityId('host', enrolled.identityId)).toBe(true);
      expect(enrolled.identityId).not.toBe(f.config.identityId);
      const identity = {
        targetId: f.config.identityId,
        identityId: enrolled.identityId,
        deploymentId: f.config.deploymentId,
      };
      const allocated = await transitionAdmittedNanoHostRuntimeTarget(f.nanoHostStorage.value, {
        kind: 'allocate',
        ...identity,
        observedAt: '2026-10-03T00:00:00.000Z',
      });
      if (allocated.state !== 'ready' || !allocated.value)
        throw Error('Admitted allocation unavailable');
      const epoch = 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa';
      const published = await transitionAdmittedNanoHostRuntimeTarget(f.nanoHostStorage.value, {
        kind: 'ready',
        ...identity,
        connectionGeneration: allocated.value.connectionGeneration,
        predecessorFenced: true,
        ready: true,
        freshEmpty: true,
        physicalEpoch: epoch,
        observedAt: '2026-10-03T00:00:01.000Z',
      });
      expect(published.state).toBe('ready');
      held = true;
      read.mockClear();
      const pending = f.app.request(
        ...operationRequest('nanohost.runtime-target', {}, { headers: f.headers })
      );
      await queued.promise;
      expect(read).not.toHaveBeenCalled();
      ack.resolve();
      const response = await pending;
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({
        identityId: enrolled.identityId,
        deploymentId: f.config.deploymentId,
        connectionGeneration: allocated.value.connectionGeneration,
        ready: true,
        physicalEpoch: epoch,
      });
      expect(read).toHaveBeenCalledTimes(1);
      ack = Promise.withResolvers<void>();
      queued = Promise.withResolvers<void>();
      read.mockClear();
      const mcp = f.mcp('openkit_read', { operation: 'nanohost.runtime-target', input: {} });
      await queued.promise;
      expect(read).not.toHaveBeenCalled();
      ack.resolve();
      await expect(mcp).resolves.toMatchObject({ isError: false, result: body });
      expect(read).toHaveBeenCalledTimes(1);
      const invalid = await f.app.request(
        ...operationRequest(
          'nanohost.runtime-target',
          { identityId: f.config.identityId },
          { headers: f.headers }
        )
      );
      expect(invalid.status).toBe(400);
      expect((await f.app.request(...operationRequest('nanohost.runtime-target', {}))).status).toBe(
        401
      );
    } finally {
      ack.resolve();
      read.mockRestore();
      factory.mockRestore();
      await shutdownControlStoreWorkerClient();
      fixture?.coreDb.sqlite.close();
    }
  });

  it('serves an honest unready RuntimeTarget after the delayed restart admission ACK', async () => {
    const ack = Promise.withResolvers<void>();
    const queued = Promise.withResolvers<AbortSignal | undefined>();
    let held = false;
    const readWhileHeld = vi.fn();
    const createAdminReadFixture = nanoHostOperations.createNanoHostOperationImplementations;
    const factory = vi
      .spyOn(nanoHostOperations, 'createNanoHostOperationImplementations')
      .mockImplementation((options) =>
        createAdminReadFixture({
          ...options,
          async afterNanoHostTransportAcknowledgement(read, signal) {
            if (held) {
              queued.resolve(signal);
              await ack.promise;
            }
            signal?.throwIfAborted();
            return read();
          },
          readNanoHostTarget: (id) => {
            if (!held) return options.readNanoHostTarget!(id);
            readWhileHeld();
            return { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' };
          },
        })
      );
    let fixture: Awaited<ReturnType<typeof administrationFixture>> | undefined;
    let pending: Promise<Response> | undefined;
    try {
      const f = await administrationFixture();
      fixture = f;
      const [path, init] = operationRequest('nanohost.runtime-target', {}, { headers: f.headers });
      const poll = () => f.app.request(new Request(`http://localhost${path}`, init));
      const missing = await poll();
      expect(missing.status).toBe(404);
      await expect(missing.json()).resolves.toMatchObject({
        code: 'nanohost_runtime_target_not_found',
      });

      const configured = {
        targetId: f.config.identityId,
        identityId: f.config.identityId,
        deploymentId: f.config.deploymentId,
      };
      const first = await allocateFixtureTarget(f.coreDb, {
        ...configured,
        observedAt: '2026-10-03T00:00:00.000Z',
      });
      await readyFixtureTarget(f.coreDb, {
        ...configured,
        connectionGeneration: first.connectionGeneration,
        predecessorFenced: true,
        ready: true,
        freshEmpty: true,
        physicalEpoch: 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa',
        observedAt: '2026-10-03T00:00:01.000Z',
      });
      const successor = await allocateFixtureTarget(f.coreDb, {
        ...configured,
        observedAt: '2026-10-03T00:00:02.000Z',
      });
      await closeFixtureTarget(f.coreDb, {
        targetId: configured.targetId,
        closedGeneration: first.connectionGeneration,
        authoritativeGeneration: successor.connectionGeneration,
        observedAt: '2026-10-03T00:00:03.000Z',
      });

      // Model the admitted read being unavailable until the committing restart transition's ACK.
      // The operation itself still uses the real App admission and stored NanoHost projection.
      held = true;
      const request = new Request(`http://localhost${path}`, init);
      pending = f.app.request(request);
      expect(
        await Promise.race([queued.promise, pending.then((response) => response.status)])
      ).toBe(request.signal);
      expect(readWhileHeld).not.toHaveBeenCalled();
      held = false;
      ack.resolve();

      const response = await pending;
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        connectionGeneration: successor.connectionGeneration,
        deploymentId: configured.deploymentId,
        freshEmpty: false,
        identityId: configured.identityId,
        observedAt: '2026-10-03T00:00:02.000Z',
        physicalEpoch: null,
        predecessorFenced: true,
        ready: false,
      });
      expect(readWhileHeld).not.toHaveBeenCalled();
    } finally {
      held = false;
      ack.resolve();
      await pending?.catch(() => undefined);
      factory.mockRestore();
      await shutdownControlStoreWorkerClient();
      fixture?.coreDb.sqlite.close();
    }
  });

  it.each(['close', 'restart', 'revoke'] as const)(
    'projects the stored physical Epoch through native, HTTP, MCP and CLI reads after %s',
    async (loss) => {
      const f = await administrationFixture();
      try {
        const physicalEpoch = 'hepoch_019af584-8888-7abc-8123-0123456789ab';
        insertActiveNanoHostIdentity(f.coreDb, f.config.identityId, f.config.deploymentId);
        const transport = await createNanoHostTransportTokenRecord(
          nativeFixtures.get(f.coreDb)!.storage.value,
          {
            deploymentId: f.config.deploymentId,
            expiresAt: '2999-01-01T00:00:00.000Z',
            ownerNanoHostIdentityId: f.config.identityId,
            responsibleServerAdminActorId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          }
        );
        const native = nanoHostOperations.createNanoHostOperationImplementations({
          coreDb: f.coreDb,
          mode: 'server',
          nanoHostConfig: f.config,
          readNanoHostTarget: createNanoHostCoreReads(f.nanoHostStorage.value.owner).readTarget,
        });
        // @ts-expect-error The bundled CLI catalog is JavaScript.
        const { operationCatalog } = await import('../../../../skills/openkit-operations.mjs');
        const cli = operationCatalog.find(
          (entry: { id: string }) => entry.id === 'nanohost.runtime-target'
        )!;
        /** Checks all real public projections without changing the stored observation or credential owner. */
        async function expectObservation(expected: Record<string, unknown>): Promise<void> {
          const targetBefore = nativeFixtures
            .get(f.coreDb)!
            .sqlite.prepare('SELECT * FROM nanohost_runtime_targets')
            .all();
          const tokensBefore = nativeFixtures
            .get(f.coreDb)!
            .sqlite.prepare('SELECT * FROM nanohost_transport_tokens')
            .all();
          expect(native['nanohost.runtime-target']()).toEqual(expected);
          expect(await f.client.operations['nanohost.runtime-target']({})).toEqual(expected);
          expect(
            await f.mcp('openkit_read', { operation: 'nanohost.runtime-target', input: {} })
          ).toEqual({
            isError: false,
            result: expected,
          });
          expect(await cli.handler({ client: f.client }, {})).toEqual(expected);
          expect(
            nativeFixtures
              .get(f.coreDb)!
              .sqlite.prepare('SELECT * FROM nanohost_runtime_targets')
              .all()
          ).toEqual(targetBefore);
          expect(
            nativeFixtures
              .get(f.coreDb)!
              .sqlite.prepare('SELECT * FROM nanohost_transport_tokens')
              .all()
          ).toEqual(tokensBefore);
          expect(readdirSync(f.slotRoot)).toEqual([]);
        }
        const identity = {
          targetId: f.config.identityId,
          identityId: f.config.identityId,
          deploymentId: f.config.deploymentId,
        };
        const first = await allocateFixtureTarget(f.coreDb, {
          ...identity,
          observedAt: '2026-10-03T00:00:00.000Z',
        });
        await readyFixtureTarget(f.coreDb, {
          ...identity,
          connectionGeneration: first.connectionGeneration,
          predecessorFenced: true,
          ready: true,
          freshEmpty: true,
          physicalEpoch,
          observedAt: '2026-10-03T00:00:01.000Z',
        });
        const ready = {
          identityId: f.config.identityId,
          deploymentId: f.config.deploymentId,
          connectionGeneration: 1,
          predecessorFenced: true,
          ready: true,
          freshEmpty: true,
          physicalEpoch,
          observedAt: '2026-10-03T00:00:01.000Z',
        };
        await expectObservation(ready);

        // Allocation loses readiness until the existing owner accepts the successor's proof.
        const successor = await allocateFixtureTarget(f.coreDb, {
          ...identity,
          observedAt: '2026-10-03T00:00:02.000Z',
        });
        expect(successor.connectionGeneration).toBe(2);
        await expectObservation({
          ...ready,
          connectionGeneration: 2,
          predecessorFenced: false,
          ready: false,
          freshEmpty: false,
          physicalEpoch: null,
          observedAt: '2026-10-03T00:00:02.000Z',
        });
        await closeFixtureTarget(f.coreDb, {
          targetId: identity.targetId,
          closedGeneration: first.connectionGeneration,
          authoritativeGeneration: successor.connectionGeneration,
          observedAt: '2026-10-03T00:00:03.000Z',
        });
        await readyFixtureTarget(f.coreDb, {
          ...identity,
          connectionGeneration: successor.connectionGeneration,
          predecessorFenced: true,
          ready: true,
          freshEmpty: true,
          physicalEpoch,
          observedAt: '2026-10-03T00:00:04.000Z',
        });
        await closeFixtureTarget(f.coreDb, {
          targetId: identity.targetId,
          closedGeneration: first.connectionGeneration,
          authoritativeGeneration: successor.connectionGeneration,
          observedAt: '2026-10-03T00:00:05.000Z',
        });
        await expectObservation({
          ...ready,
          connectionGeneration: 2,
          observedAt: '2026-10-03T00:00:04.000Z',
        });

        let observedAt = '2026-10-03T00:00:06.000Z';
        if (loss === 'close') {
          await closeFixtureTarget(f.coreDb, {
            targetId: identity.targetId,
            closedGeneration: successor.connectionGeneration,
            authoritativeGeneration: null,
            observedAt,
          });
        } else if (loss === 'restart') {
          await transitionFixtureTarget(f.coreDb, { kind: 'restart', observedAt });
        } else {
          await f.client.operations['credential.revoke']({
            kind: 'nanohost-transport',
            id: transport.tokenId,
          });
          const stored = nativeFixtures
            .get(f.coreDb)!
            .sqlite.prepare('SELECT observed_at FROM nanohost_runtime_targets')
            .get() as { observed_at: string };
          observedAt = stored.observed_at;
          expect(Date.parse(observedAt)).not.toBeNaN();
          expect(observedAt > '2026-10-03T00:00:04.000Z').toBe(true);
        }
        await expectObservation({
          ...ready,
          connectionGeneration: 2,
          ready: false,
          freshEmpty: false,
          physicalEpoch: null,
          observedAt,
        });
      } finally {
        await shutdownControlStoreWorkerClient();
        f.coreDb.sqlite.close();
      }
    }
  );

  it('refuses caller-selected RuntimeTarget input and non-administrator reads without exposing a stored Epoch', async () => {
    const f = await administrationFixture();
    try {
      const physicalEpoch = 'hepoch_019af584-8888-7abc-8123-fedcba987654';
      const identity = {
        targetId: f.config.identityId,
        identityId: f.config.identityId,
        deploymentId: f.config.deploymentId,
      };
      const target = await allocateFixtureTarget(f.coreDb, {
        ...identity,
        observedAt: '2026-10-03T00:00:00.000Z',
      });
      await readyFixtureTarget(f.coreDb, {
        ...identity,
        connectionGeneration: target.connectionGeneration,
        predecessorFenced: true,
        ready: true,
        freshEmpty: true,
        physicalEpoch,
        observedAt: '2026-10-03T00:00:01.000Z',
      });
      const targetBefore = nativeFixtures
        .get(f.coreDb)!
        .sqlite.prepare('SELECT * FROM nanohost_runtime_targets')
        .all();
      for (const input of [
        { targetId: f.config.identityId },
        { identityId: f.config.identityId },
        { deploymentId: f.config.deploymentId },
        { physicalEpoch },
        { physicalEpoch: null },
        { scope: 'server' },
        { host: '127.0.0.1' },
      ]) {
        const response = await f.app.request(
          ...operationRequest('nanohost.runtime-target', input, { headers: f.headers })
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ code: 'invalid_request' });
        const mcp = await f.mcp('openkit_read', { operation: 'nanohost.runtime-target', input });
        expect(mcp).toMatchObject({
          isError: true,
          result: { code: 'invalid_request' },
        });
        expect(JSON.stringify(mcp)).not.toContain(physicalEpoch);
      }
      const readonly = createOpenKitAccessTokenRecord(f.coreDb, {
        expiresAt: '2999-01-01T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        scope: 'workspace-readonly',
        workspaceIds: ['ws_00000000-0000-7000-8000-000000000001'],
      });
      insertActiveNanoHostIdentity(f.coreDb, f.config.identityId, f.config.deploymentId);
      const transport = await createNanoHostTransportTokenRecord(
        nativeFixtures.get(f.coreDb)!.storage.value,
        {
          deploymentId: f.config.deploymentId,
          expiresAt: '2999-01-01T00:00:00.000Z',
          ownerNanoHostIdentityId: f.config.identityId,
          responsibleServerAdminActorId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        }
      );
      const tokensBefore = nativeFixtures
        .get(f.coreDb)!
        .sqlite.prepare('SELECT * FROM nanohost_transport_tokens')
        .all();
      for (const denied of [
        { headers: {}, status: 401 },
        { headers: { authorization: `Bearer ${readonly.secret}` }, status: 403 },
        { headers: { authorization: `Bearer ${transport.secret}` }, status: 401 },
      ]) {
        const response = await f.app.request(
          ...operationRequest('nanohost.runtime-target', {}, { headers: denied.headers })
        );
        expect(response.status).toBe(denied.status);
        const body = await response.text();
        for (const hidden of [
          physicalEpoch,
          f.config.identityId,
          f.config.deploymentId,
          f.slotRoot,
        ]) {
          expect(body).not.toContain(hidden);
        }
      }
      expect(
        nativeFixtures.get(f.coreDb)!.sqlite.prepare('SELECT * FROM nanohost_runtime_targets').all()
      ).toEqual(targetBefore);
      expect(
        nativeFixtures
          .get(f.coreDb)!
          .sqlite.prepare('SELECT * FROM nanohost_transport_tokens')
          .all()
      ).toEqual(tokensBefore);
      expect(readdirSync(f.slotRoot)).toEqual([]);
    } finally {
      await shutdownControlStoreWorkerClient();
      f.coreDb.sqlite.close();
    }
  });

  it('executes the family across client and MCP with redacted sinks, derived CLI metadata and CLI inventory execution', async () => {
    const f = await administrationFixture();
    try {
      // The internal Tool is still the fixed RuntimeTarget read; growing the tables never selects enrollment.
      const generation = await allocateFixtureTarget(f.coreDb, {
        targetId: f.config.identityId,
        identityId: f.config.identityId,
        deploymentId: f.config.deploymentId,
        observedAt: '2026-10-03T00:00:00.000Z',
      });
      const target = await f.client.operations['nanohost.runtime-target']({});
      expect(target.connectionGeneration).toBe(generation.connectionGeneration);
      expect(
        (await f.mcp('openkit_read', { operation: 'nanohost.runtime-target', input: {} })).result
      ).toEqual(target);
      const enrolled = await f.mcp('openkit_call', {
        operation: 'nanohost.enroll',
        input: { expiresAt: '2999-01-01T00:00:00.000Z' },
      });
      expect(enrolled.isError).toBe(false);
      const initial = enrolled.result.record.tokenId as string;
      const initialSecret = readFileSync(f.config.credentialSlots.A.secretPath, 'utf8');
      expect(initialSecret).toMatch(/^okt_/);
      expect(JSON.stringify(enrolled.result)).not.toContain(initialSecret.trim());
      expect(statSync(f.config.credentialSlots.A.secretPath).mode & 0o777).toBe(0o600);
      expect(statSync(f.config.credentialSlots.A.companionPath).mode & 0o777).toBe(0o600);
      expect(
        (await f.client.operations['credential.list']({})).items.filter(
          (row) => row.kind === 'nanohost-transport'
        )
      ).toEqual([{ kind: 'nanohost-transport', id: initial, record: enrolled.result.record }]);
      const rotated = await f.mcp('openkit_call', {
        operation: 'nanohost.token-rotate',
        input: { tokenId: initial },
      });
      expect(rotated.isError).toBe(false);
      expect(rotated.result.targetSlot).toBe('B');
      expect(readFileSync(f.config.credentialSlots.A.secretPath, 'utf8')).toBe(initialSecret);
      const successorSecret = readFileSync(f.config.credentialSlots.B.secretPath, 'utf8');
      expect(JSON.stringify(rotated.result)).not.toContain(successorSecret.trim());
      const aborted = await f.client.operations['nanohost.token-rotation-abort']({
        tokenId: rotated.result.record.tokenId,
      });
      expect(aborted.predecessor.status).toBe('active');
      expect(aborted.successor.status).toBe('revoked');
      expect(existsSync(f.config.credentialSlots.B.secretPath)).toBe(false);
      expect(
        (
          await f.client.operations['credential.revoke']({
            kind: 'nanohost-transport',
            id: initial,
          })
        ).status
      ).toBe('revoked');
      const issued = await f.mcp('openkit_call', {
        operation: 'nanohost.token-issue',
        input: { targetSlot: 'B', expiresAt: '2999-01-01T00:00:00.000Z' },
      });
      expect(issued.isError).toBe(false);
      expect(issued.result.slotResult.slot).toBe('B');
      expect(statSync(f.config.credentialSlots.B.secretPath).mode & 0o777).toBe(0o600);
      expect(JSON.stringify(issued.result)).not.toContain(
        readFileSync(f.config.credentialSlots.B.secretPath, 'utf8').trim()
      );
      const layout = await f.client.operations['storage.layout-report']({});
      expect(
        (await f.mcp('openkit_read', { operation: 'storage.layout-report', input: {} })).result
      ).toEqual(layout);
      expect(await f.mcp('openkit_call', { operation: 'backup.create', input: {} })).toMatchObject({
        isError: true,
        result: { code: 'data_root_backup_unavailable' },
      });
      const refused = await f.app.request(
        ...operationRequest('backup.create', {}, { method: 'POST', headers: f.headers })
      );
      expect(refused.status).toBe(503);
      await expect(refused.json()).resolves.toMatchObject({
        code: 'data_root_backup_unavailable',
      });
      expect(existsSync(`${f.dataRoot}.backups`)).toBe(false);

      // This disposable root has no connected NanoHost or other file publishers.
      const fixtureBackup = await createDataRootAdminOperationImplementations(
        f.dataRoot,
        undefined,
        async (dataRoot) => {
          expect(dataRoot).toBe(f.dataRoot);
          return () => {};
        }
      )['backup.create']();
      expect(fixtureBackup.manifest.consistency).toBe('crash-consistent');
      expect(fixtureBackup.checkedFiles).toContain('server/db/core.sqlite');
      expect(JSON.stringify(fixtureBackup)).not.toContain(f.dataRoot);
      expect(
        await f.client.operations['backup.verify']({ backupId: fixtureBackup.backupId })
      ).toEqual(fixtureBackup);
      // @ts-expect-error The bundled CLI catalog is JavaScript.
      const { operationCatalog, operationExclusions } = await import(
        '../../../../skills/openkit-operations.mjs'
      );
      for (const [id, definition] of Object.entries(ADMINISTRATION_OPERATION_DEFINITIONS)) {
        const row = operationCatalog.find((entry: { id: string }) => entry.id === id);
        if (id === 'administration.report-prepare') {
          // Human-only preparation is intentionally absent, not a missing deployment-CLI projection.
          expect(definition.credentials).toEqual(['local-user', 'user-session']);
          expect(operationMcpEligible(definition)).toBe(false);
          expect(row).toBeUndefined();
          expect(operationExclusions).toContainEqual(
            expect.objectContaining({
              source: 'app-api',
              name: id,
              owner: 'apps/nanocore/README.md',
            })
          );
          continue;
        }
        expect(row, id).toBeDefined();
        expect(row.appOperationId).toBe(id);
        expect(row.clientMethod).toBe(`operations.${id}`);
        expect(row.inputSchema.def.checks).toBe(definition.inputSchema.def.checks);
        expect(row.inputSchema.def.catchall?.def.type).toBe('never');
        expect(row.requiredAccess).toContain('deployment admin');
      }
      const listed = await operationCatalog
        .find((entry: { id: string }) => entry.id === 'credential.list')!
        .handler({ client: f.client }, {});
      const direct = await f.client.operations['credential.list']({});
      expect(
        listed.items.filter((row: { kind: string }) => row.kind === 'nanohost-transport')
      ).toEqual(direct.items.filter((row) => row.kind === 'nanohost-transport'));
      expect(listed.canManageServerCredentials).toBe(direct.canManageServerCredentials);
      const decommissioned = await f.client.operations['nanohost.decommission']({});
      expect(decommissioned.status).toBe('decommissioned');
      expect(existsSync(f.config.credentialSlots.A.secretPath)).toBe(false);
      expect(existsSync(f.config.credentialSlots.B.secretPath)).toBe(false);
    } finally {
      await shutdownControlStoreWorkerClient();
      f.coreDb.sqlite.close();
    }
  });

  it('removes every authenticated former binding without touching Token rows or sink files', async () => {
    const f = await administrationFixture();
    try {
      const before = nativeFixtures
        .get(f.coreDb)!
        .sqlite.prepare('SELECT * FROM nanohost_transport_tokens')
        .all();
      for (const [method, path] of [
        ['POST', '/api/app/nanohost/enroll'],
        ['GET', '/api/app/nanohost/runtime-target'],
        ['GET', '/api/app/nanohost/tokens'],
        ['POST', '/api/app/nanohost/tokens'],
        ['POST', '/api/app/nanohost/tokens/token_old/revoke'],
        ['POST', '/api/app/nanohost/tokens/token_old/rotate'],
        ['POST', '/api/app/nanohost/tokens/token_old/rotation/abort'],
        ['POST', '/api/app/nanohost/decommission'],
        ['GET', '/api/app/storage/layout-report'],
        ['POST', '/api/app/data-root/backups'],
        ['POST', '/api/app/data-root/backups/drb_00000000-0000-7deb-9650-30cc9f4f046a/verify'],
      ]) {
        const response = await f.app.request(path!, {
          method,
          headers: f.headers,
          body: method === 'POST' ? '{}' : undefined,
        });
        expect(response.status, `${method} ${path}`).toBe(404);
        expect(await response.text()).toBe('404 Not Found');
      }
      expect(
        nativeFixtures
          .get(f.coreDb)!
          .sqlite.prepare('SELECT * FROM nanohost_transport_tokens')
          .all()
      ).toEqual(before);
      expect(readdirSync(f.slotRoot)).toEqual([]);
      expect(existsSync(`${f.dataRoot}.backups`)).toBe(false);
    } finally {
      await shutdownControlStoreWorkerClient();
      f.coreDb.sqlite.close();
    }
  });

  it('gates every new HTTP and MCP mutation before Token, identity, sink or backup effects', async () => {
    const f = await administrationFixture(false);
    try {
      for (const [id, input] of Object.entries({
        'nanohost.enroll': { expiresAt: '2999-01-01T00:00:00.000Z' },
        'nanohost.token-issue': { targetSlot: 'A', expiresAt: '2999-01-01T00:00:00.000Z' },
        'nanohost.token-rotate': { tokenId: 'token_gated' },
        'nanohost.token-rotation-abort': { tokenId: 'token_gated' },
        'nanohost.decommission': {},
        'backup.create': {},
      })) {
        const response = await f.app.request(`/api/app/operations/${id}`, {
          method: 'POST',
          headers: { ...f.headers, 'content-type': 'application/json' },
          body: JSON.stringify(input),
        });
        expect(response.status, id).toBe(503);
        expect(await response.json()).toMatchObject({ code: 'product_work_unavailable' });
        expect(await f.mcp('openkit_call', { operation: id, input })).toMatchObject({
          isError: true,
          result: { code: 'product_work_unavailable' },
        });
      }
      expect(
        nativeFixtures
          .get(f.coreDb)!
          .sqlite.prepare('SELECT * FROM nanohost_transport_tokens')
          .all()
      ).toEqual([]);
      expect(
        nativeFixtures
          .get(f.coreDb)!
          .sqlite.prepare('SELECT * FROM nanohost_integration_identities')
          .all()
      ).toEqual([]);
      expect(readdirSync(f.slotRoot)).toEqual([]);
      expect(existsSync(`${f.dataRoot}.backups`)).toBe(false);
      expect(
        (await f.mcp('openkit_read', { operation: 'credential.list', input: {} })).result
      ).toMatchObject({ canManageServerCredentials: true });
    } finally {
      await shutdownControlStoreWorkerClient();
      f.coreDb.sqlite.close();
    }
  });

  it('refuses every operation under a readonly bearer before changing retained Token rows, identity or sinks', async () => {
    const f = await administrationFixture();
    try {
      const enrolled = await f.client.operations['nanohost.enroll']({
        expiresAt: '2999-01-01T00:00:00.000Z',
      });
      const readonly = createOpenKitAccessTokenRecord(f.coreDb, {
        expiresAt: '2999-01-01T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        scope: 'workspace-readonly',
        workspaceIds: ['ws_00000000-0000-7000-8000-000000000001'],
      });
      const headers = { authorization: `Bearer ${readonly.secret}` };
      const tokensBefore = nativeFixtures
        .get(f.coreDb)!
        .sqlite.prepare('SELECT * FROM nanohost_transport_tokens')
        .all();
      const identitiesBefore = nativeFixtures
        .get(f.coreDb)!
        .sqlite.prepare('SELECT * FROM nanohost_integration_identities')
        .all();
      const sinkBefore = readFileSync(f.config.credentialSlots.A.secretPath);
      const companionBefore = readFileSync(f.config.credentialSlots.A.companionPath);
      for (const [id, input] of Object.entries({
        'nanohost.enroll': { expiresAt: '2999-01-01T00:00:00.000Z' },
        'nanohost.runtime-target': {},
        'credential.list': {},
        'nanohost.token-issue': { targetSlot: 'B', expiresAt: '2999-01-01T00:00:00.000Z' },
        'credential.revoke': { kind: 'nanohost-transport', id: enrolled.record.tokenId },
        'nanohost.token-rotate': { tokenId: enrolled.record.tokenId },
        'nanohost.token-rotation-abort': { tokenId: enrolled.record.tokenId },
        'nanohost.decommission': {},
        'backup.create': {},
        'backup.verify': { backupId: 'drb_00000000-0000-72bc-9adf-7dcbe6dd4826' },
        'storage.layout-report': {},
      })) {
        const response = await f.app.request(`/api/app/operations/${id}`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(input),
        });
        expect(response.status, id).toBe(403);
        expect(await response.json()).toMatchObject({
          code: id.startsWith('credential.')
            ? 'workspace_access_denied'
            : 'deployment_admin_required',
        });
        const call = remoteMcpInvocation(id, input);
        expect(await f.mcp(call.name, call.arguments, headers)).toMatchObject({
          isError: true,
          result: {
            code: id.startsWith('credential.')
              ? 'workspace_access_denied'
              : 'deployment_admin_required',
          },
        });
      }
      expect(
        nativeFixtures
          .get(f.coreDb)!
          .sqlite.prepare('SELECT * FROM nanohost_transport_tokens')
          .all()
      ).toEqual(tokensBefore);
      expect(
        nativeFixtures
          .get(f.coreDb)!
          .sqlite.prepare('SELECT * FROM nanohost_integration_identities')
          .all()
      ).toEqual(identitiesBefore);
      expect(readFileSync(f.config.credentialSlots.A.secretPath)).toEqual(sinkBefore);
      expect(readFileSync(f.config.credentialSlots.A.companionPath)).toEqual(companionBefore);
      expect(readdirSync(f.slotRoot).sort()).toEqual(['A.meta', 'A.token']);
      expect(existsSync(`${f.dataRoot}.backups`)).toBe(false);
    } finally {
      await shutdownControlStoreWorkerClient();
      f.coreDb.sqlite.close();
    }
  });

  it.each([
    { refusal: 'unproved-slot', status: 409, code: 'nanohost_transport_predecessor_slot_unproved' },
    { refusal: 'missing-token', status: 404, code: 'nanohost_transport_token_not_found' },
  ])(
    'preserves the $refusal rotation refusal on HTTP and MCP without changing Token rows or slot bytes',
    async ({ refusal, status, code }) => {
      const f = await administrationFixture();
      try {
        insertActiveNanoHostIdentity(f.coreDb, f.config.identityId, f.config.deploymentId);
        const retained = await createNanoHostTransportTokenRecord(
          nativeFixtures.get(f.coreDb)!.storage.value,
          {
            deploymentId: f.config.deploymentId,
            expiresAt: '2999-01-01T00:00:00.000Z',
            ownerNanoHostIdentityId: f.config.identityId,
            responsibleServerAdminActorId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          }
        );
        const tokenId =
          refusal === 'unproved-slot'
            ? retained.tokenId
            : 'nhtok_00000000-0000-7000-8000-000000000999';
        const companionTokenId = 'nhtok_00000000-0000-7000-8000-000000000999';
        writeFileSync(f.config.credentialSlots.A.secretPath, retained.secret, { mode: 0o600 });
        writeFileSync(
          f.config.credentialSlots.A.companionPath,
          [
            `token_id=${companionTokenId}`,
            'issuance_generation=1',
            `identity_id=${f.config.identityId}`,
            `deployment_id=${f.config.deploymentId}`,
            '',
          ].join('\n'),
          { mode: 0o600 }
        );
        const tokensBefore = nativeFixtures
          .get(f.coreDb)!
          .sqlite.prepare('SELECT * FROM nanohost_transport_tokens')
          .all();
        const secretBefore = readFileSync(f.config.credentialSlots.A.secretPath);
        const companionBefore = readFileSync(f.config.credentialSlots.A.companionPath);
        const response = await f.app.request(
          ...operationRequest('nanohost.token-rotate', { tokenId }, { headers: f.headers })
        );
        expect(response.status).toBe(status);
        expect(await response.json()).toMatchObject({ code });
        expect(
          nativeFixtures
            .get(f.coreDb)!
            .sqlite.prepare('SELECT * FROM nanohost_transport_tokens')
            .all()
        ).toEqual(tokensBefore);
        expect(readFileSync(f.config.credentialSlots.A.secretPath)).toEqual(secretBefore);
        expect(readFileSync(f.config.credentialSlots.A.companionPath)).toEqual(companionBefore);
        expect(readdirSync(f.slotRoot).sort()).toEqual(['A.meta', 'A.token']);
        expect(
          await f.mcp('openkit_call', { operation: 'nanohost.token-rotate', input: { tokenId } })
        ).toMatchObject({ isError: true, result: { code } });
        expect(
          nativeFixtures
            .get(f.coreDb)!
            .sqlite.prepare('SELECT * FROM nanohost_transport_tokens')
            .all()
        ).toEqual(tokensBefore);
        expect(readFileSync(f.config.credentialSlots.A.secretPath)).toEqual(secretBefore);
        expect(readFileSync(f.config.credentialSlots.A.companionPath)).toEqual(companionBefore);
        expect(readdirSync(f.slotRoot).sort()).toEqual(['A.meta', 'A.token']);
      } finally {
        await shutdownControlStoreWorkerClient();
        f.coreDb.sqlite.close();
      }
    }
  );
});
