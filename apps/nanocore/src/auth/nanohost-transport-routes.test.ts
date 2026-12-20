import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { type ClientHttp2Session, connect, createServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { serve } from '@hono/node-server';
import {
  ADMINISTRATION_OPERATION_DEFINITIONS,
  operationMcpEligible,
} from '@openkit/app-api-schemas';
import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createCoreClient } from '../../../../packages/core-client/src/index.js';
import { listServerAuditEvents } from '../audit-events.js';
import { createBootReadinessSnapshot } from '../bootstrap/readiness.js';
import { SimulatedTurnExecutor } from '../lib/simulator.js';
import { createListenerFetches } from '../nanohost-listener.js';
import type {
  AllocateNanoHostRuntimeTargetConnectionGenerationInput,
  RecordNanoHostRuntimeTargetConnectionCloseInput,
  UpsertNanoHostRuntimeTargetInput,
} from '../runtime/nanohost-runtime-target.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { formatCloseOccurrenceKey } from '../storage/core-write-ports.js';
import { deadlineFromTimeoutMs } from '../storage/core-write-time.js';
import { createDataRootAdminOperationImplementations } from '../storage/data-root-admin-operations.js';
import { type CoreDb, openCoreDb, serverStoragePath } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyMigrations } from '../storage/migrate.js';
import { vaultEpochFenceOccurrence } from '../storage/nanohost-epoch-invalidation.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import type { ControlRuntimeTargetInput } from '../storage/runtime-target-codecs.js';
import { storageRequestId } from '../storage/storage-owner.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import {
  openAdmittedTestNanoHost,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import {
  type CreateAppOptions,
  createAppWithLocalIdentity as createApp,
} from '../test-support/app.js';
import { controlWorkerRequest } from '../test-support/control-native-transport.js';
import { operationRequest } from '../test-support/operation-request.js';
import { remoteMcpInvocation } from '../test-support/remote-mcp-invocation.js';
import { sandboxFixture } from '../test-support/sandbox-fixture.js';
import {
  postStockNanoHost,
  TEST_CREATE_RECEIPT_STORE_ID,
  TEST_NANOHOST_PHYSICAL_EPOCH,
} from '../test-support/stock-nanohost-peer.js';
import { createOpenKitAccessTokenRecord } from './access-token-store.js';
import { createBetterAuth } from './better-auth.js';
import { ensureServerBootstrapToken } from './bootstrap-token.js';
import type { BetterAuthServer } from './middleware.js';
import * as nanoHostOperations from './nanohost-operations.js';
import transportRevision from './nanohost-transport-revision.json' with { type: 'json' };
import { createNanoHostTransportSessionAuthority } from './nanohost-transport-session.js';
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
 * (`legacy:docs/specs/20260802-nanohost_runtime_and_transport.md`).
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
  return sandboxFixture(coreDb)('target', input);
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
    receiptStoreId,
  }: Omit<UpsertNanoHostRuntimeTargetInput, 'receiptStoreId'> & {
    readonly receiptStoreId?: string;
  }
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
    receiptStoreId: receiptStoreId ?? TEST_CREATE_RECEIPT_STORE_ID,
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
function configuredNanoHost(slotRoot: string, dataRoot: string) {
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
    deploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
    identityId: 'integration_nanohost_primary',
    rendezvousUrl: 'https://nanocore.example:8443',
  };
}

/** Runs the App's private listener over a real physical HTTP/2 connection. */
async function admitEnrolledHost(
  app: ReturnType<typeof createApp>,
  token: string,
  onAdmitted?: (client: ClientHttp2Session) => Promise<void>
) {
  const { nanoHostFetch } = createListenerFetches(app.fetch);
  const listener = serve({ fetch: nanoHostFetch, createServer, hostname: '127.0.0.1', port: 0 });
  await once(listener, 'listening');
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('Missing Native listener address.');
  const client = connect(`http://127.0.0.1:${address.port}`);
  try {
    const request = client.request({
      ':method': 'POST',
      ':path': '/api/nanohost/transport/session/admit',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-openkit-nanohost-transport-revision': String(transportRevision),
    });
    const headers = once(request, 'response');
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    const ended = once(request, 'end');
    request.end('{}');
    const [response] = await headers;
    await ended;
    const status = response[':status'];
    if (status === 200) await onAdmitted?.(client);
    return { status, body: JSON.parse(Buffer.concat(chunks).toString()) };
  } finally {
    client.destroy();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
}

describe('NanoHost enrollment uses the Data Root deployment ID', () => {
  it.each(['mismatched', 'canonical', 'omitted'] as const)(
    'enforces the Data Root rule when the configured ID is %s',
    async (configured) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-enrollment-'));
      let coreDb = openCoreDb(dataRoot);
      let authority = createNanoHostTransportSessionAuthority();
      try {
        applyMigrations(coreDb);
        insertTokenOwnerUser(coreDb);
        const admin = createOpenKitAccessTokenRecord(coreDb, {
          expiresAt: '2999-01-01T00:00:00.000Z',
          ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          scope: 'server-admin',
          workspaceIds: [],
        });
        const slotRoot = join(dataRoot, 'slots');
        mkdirSync(slotRoot, { mode: 0o700 });
        const { deploymentId, ...host } = configuredNanoHost(slotRoot, dataRoot);
        const foreignId = 'dep_00000000-0000-7bdd-bdc3-910a52eaec87';
        const nanohost =
          configured === 'omitted'
            ? host
            : { ...host, deploymentId: configured === 'canonical' ? deploymentId : foreignId };
        const configPath = join(dataRoot, 'config', 'server.jsonc');
        mkdirSync(join(dataRoot, 'config'), { recursive: true });
        const authored = JSON.stringify({ schemaVersion: 1, mode: 'server', nanohost });
        writeFileSync(configPath, authored);
        const makeApp = (nanoHostStorage: NonNullable<CreateAppOptions['nanoHostStorage']>) =>
          createApp({
            coreDb,
            dataRoot,
            mode: 'server',
            auth: ownerSessionAuth(),
            nanohostTransportSessionAuthority: authority,
            nanoHostStorage,
            enableNanoHostEnrollment: true,
          });
        const before = await openAdmittedTestNanoHost(coreDb);
        const admit = authority.admit;
        // An abrupt exit loses the old process's close publication. Boot must close placement until reattachment.
        authority.admit = (input) => admit({ ...input, onClose: () => undefined });
        const app = makeApp(before);
        const response = await app.request(
          ...operationRequest(
            'nanohost.enroll',
            {
              targetSlot: 'A',
              expiresAt: '2999-01-01T00:00:00.000Z',
            },
            { headers: { [OWNER_SESSION_HEADER]: '1' } }
          )
        );
        const result = await response.json();
        if (configured === 'mismatched') {
          expect([response.status, result.code]).toEqual([409, 'nanohost_deployment_id_mismatch']);
          expect(result.message).toContain('DATA_ROOT/server/layout.json');
          expect(readdirSync(slotRoot)).toEqual([]);
          const native = new Database(serverStoragePath(dataRoot, 'nanohost'), { readonly: true });
          try {
            for (const table of [
              'nanohost_integration_identities',
              'nanohost_transport_tokens',
              'nanohost_runtime_targets',
            ])
              expect(native.prepare(`SELECT count(*) FROM ${table}`).pluck().get()).toBe(0);
          } finally {
            native.close();
          }
          expect(
            coreDb.sqlite
              .prepare(
                "SELECT count(*) FROM audit_events WHERE action = 'nanohost.transport.enroll'"
              )
              .pluck()
              .get()
          ).toBe(0);
          expect(readFileSync(configPath, 'utf8')).toBe(authored);
          return;
        }

        expect(response.status).toBe(201);
        expect(result).toMatchObject({ deploymentId, record: { deploymentId } });
        const { secretPath, companionPath } = host.credentialSlots.A;
        expect(readFileSync(companionPath, 'utf8')).toContain(`deployment_id=${deploymentId}\n`);
        const token = readFileSync(secretPath, 'utf8').trim();
        const physicalEpoch = TEST_NANOHOST_PHYSICAL_EPOCH;
        const initial = await admitEnrolledHost(app, token, async (client) => {
          const readiness = await postStockNanoHost(
            client,
            '/api/nanohost/transport/session/readiness',
            {
              physicalEpoch,
              receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
              freshEmpty: true,
              predecessorFenced: true,
              ready: true,
              hostSequence: 1,
              liveSandboxes: [],
              liveMounts: [],
            }
          );
          expect(readiness).toEqual({ status: 204, body: '' });
        });
        expect(initial).toMatchObject({
          status: 200,
          body: { deploymentId, connectionGeneration: 1 },
        });
        expect(await before.value.owner.readRuntimeTarget(host.identityId)).toMatchObject({
          state: 'ready',
          value: {
            deploymentId,
            connectionGeneration: 1,
            ready: true,
            freshEmpty: true,
            physicalEpoch,
          },
        });

        // Reopen both owners and run the same restart fence as index.ts before admission.
        await authority.closeAllPhysicalConnections();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        coreDb = openCoreDb(dataRoot);
        const { path, contentMount } = nativeProductScope(dataRoot, { kind: 'server' });
        await getControlStoreWorkerClient().open({
          database: `core:${path}`,
          path,
          dataRoot,
          create: false,
          initialize: 'core',
          productOwner: { kind: 'server' },
          contentMount,
        });
        const after = await reopenAdmittedTestNanoHost(coreDb);
        const fenced = await transitionAdmittedNanoHostRuntimeTarget(after.value, {
          kind: 'restart',
          observedAt: new Date().toISOString(),
        });
        // P1/H1: Core restart expires carriage without invalidating the Host Epoch.
        expect(fenced.state).toBe('ready');
        expect(await after.value.owner.readRuntimeTarget(host.identityId)).toMatchObject({
          state: 'ready',
          value: {
            deploymentId,
            connectionGeneration: 1,
            predecessorFenced: true,
            ready: false,
            freshEmpty: false,
            physicalEpoch,
          },
        });
        const original = await after.value.owner.readEpochInvalidation(
          storageRequestId(
            vaultEpochFenceOccurrence({
              deploymentId,
              runtimeTargetId: host.identityId,
              physicalEpoch,
              generation: '1',
            })
          )
        );
        expect(original).toEqual({ state: 'ready', value: null });
        authority = createNanoHostTransportSessionAuthority();
        const restarted = makeApp(after);
        const admission = await admitEnrolledHost(restarted, token);
        expect(admission.status).toBe(200);
        expect(admission.body.code ?? null).toBeNull();
        expect(admission.body).toMatchObject({ deploymentId, connectionGeneration: 2 });
        const target = await restarted.request(
          ...operationRequest(
            'nanohost.runtime-target',
            {},
            {
              headers: { authorization: `Bearer ${admin.secret}` },
            }
          )
        );
        expect(target.status).toBe(200);
        expect(await target.json()).toMatchObject({
          deploymentId,
          connectionGeneration: 2,
          physicalEpoch,
          ready: false,
          freshEmpty: false,
        });
        expect(readFileSync(configPath, 'utf8')).toBe(authored);
      } finally {
        await authority.closeAllPhysicalConnections();
        await shutdownControlStoreWorkerClient();
        if (coreDb.sqlite.open) coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );
});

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
      const config = configuredNanoHost(slotRoot, dataRoot);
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
        physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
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
        physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
        observedAt: '2026-08-15T01:02:03.000Z',
      });

      for (const mismatch of [
        {
          column: 'identity_id',
          name: 'identity-mismatch',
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
          .run(mismatch.column === 'identity_id' ? config.identityId : config.deploymentId);
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  /** Create a fresh server and use its first administrator credential for both operations. */
  async function bootstrapEnrollment() {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-bootstrap-'));
    const slotRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-bootstrap-slots-'));
    const coreDb = openCoreDb(dataRoot);

    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(slotRoot, { recursive: true, force: true });
      rmSync(dataRoot, { recursive: true, force: true });
    });

    applyMigrations(coreDb);
    const nanoHostStorage = await admitTransportFixture(coreDb);
    const bootstrap = ensureServerBootstrapToken(coreDb)!;
    const app = createApp({
      auth: createBetterAuth(coreDb),
      coreDb,
      dataRoot,
      mode: 'server',
      nanoHostStorage,
      enableNanoHostEnrollment: true,
      openKitConfig: { nanohost: configuredNanoHost(slotRoot, dataRoot) },
    });
    const ownerUserId = 'usr_0190f4c8-0000-7000-8000-000000000603';
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    const consumed = await app.request('/api/app/operations/bootstrap.consume', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: bootstrap.token,
        ownerUserId,
        displayName: 'Owner',
        email: 'owner@example.invalid',
        password: randomUUID(),
        tokenExpiresAt: expiresAt,
      }),
    });
    expect(consumed.status).toBe(201);
    const admin = (await consumed.json()) as { record: { tokenId: string }; token: string };
    const headers = { authorization: `Bearer ${admin.token}`, 'content-type': 'application/json' };
    const enroll = () =>
      app.request('/api/app/operations/nanohost.enroll', {
        method: 'POST',
        headers,
        body: JSON.stringify({ targetSlot: 'A', expiresAt }),
      });
    return { app, enroll, headers, ownerUserId, slotRoot, tokenId: admin.record.tokenId };
  }

  // A-POL-60 and nanohost.enroll require current administrator authority.
  it("a fresh install's bootstrap administrator can enroll a NanoHost", async () => {
    const { enroll, ownerUserId } = await bootstrapEnrollment();
    const enrolled = await enroll();
    expect(enrolled.status).toBe(201);
    expect(await enrolled.json()).toMatchObject({
      record: { responsibleServerAdminActorId: ownerUserId },
      targetSlot: 'A',
      slotResult: { slot: 'A', status: 'written', issuanceGeneration: 1 },
    });
  });

  it('refuses NanoHost enrollment after the same bootstrap Token is delegated', async () => {
    const { app, enroll, headers, slotRoot, tokenId } = await bootstrapEnrollment();
    const delegated = await app.request('/api/app/operations/token.set-delegation', {
      method: 'POST',
      headers,
      body: JSON.stringify({ tokenId, enabled: true }),
    });
    expect(delegated.status).toBe(200);
    expect(await delegated.json()).toMatchObject({ tokenId, enabled: true });

    const refused = await enroll();
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'workspace_access_denied' });
    expect(existsSync(join(slotRoot, 'A.token'))).toBe(false);
    expect(existsSync(join(slotRoot, 'A.meta'))).toBe(false);
  });

  it('enrolls with a proved named-slot write and returns no raw okt_ secret', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-enroll-ok-'));
    const slotRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-enroll-slots-'));
    const coreDb = openCoreDb(dataRoot);

    try {
      applyMigrations(coreDb);
      const nanoHostStorage = await admitTransportFixture(coreDb);
      insertTokenOwnerUser(coreDb);
      createOpenKitAccessTokenRecord(coreDb, {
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
        openKitConfig: { nanohost: configuredNanoHost(slotRoot, dataRoot) },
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
              [OWNER_SESSION_HEADER]: '1',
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
      expect(body).toMatchObject({
        identityId: 'integration_nanohost_primary',
        deploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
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
            'SELECT identity_id, deployment_id, status FROM nanohost_integration_identities'
          )
          .all()
      ).toEqual([
        {
          deployment_id: readDataRootLayoutMarker(dataRoot).deploymentId,
          identity_id: 'integration_nanohost_primary',
          status: 'active',
        },
      ]);

      const duplicate = await app.request(
        ...operationRequest(
          'nanohost.enroll',
          {},
          {
            method: 'POST',
            headers: {
              [OWNER_SESSION_HEADER]: '1',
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
        `deployment_id=${readDataRootLayoutMarker(dataRoot).deploymentId}`,
        '',
      ].join('\n');
      writeFileSync(join(slotRoot, 'A.token'), occupiedSecret, { mode: 0o600 });
      writeFileSync(join(slotRoot, 'A.meta'), occupiedCompanion, { mode: 0o600 });
      createOpenKitAccessTokenRecord(coreDb, {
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
        openKitConfig: { nanohost: configuredNanoHost(slotRoot, dataRoot) },
      });
      const response = await app.request(
        ...operationRequest(
          'nanohost.enroll',
          {},
          {
            method: 'POST',
            headers: {
              [OWNER_SESSION_HEADER]: '1',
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
      createOpenKitAccessTokenRecord(coreDb, {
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
            ...configuredNanoHost(dataRoot, dataRoot),
            credentialSlots: {
              ...configuredNanoHost(dataRoot, dataRoot).credentialSlots,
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
              [OWNER_SESSION_HEADER]: '1',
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
      createOpenKitAccessTokenRecord(coreDb, {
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
        openKitConfig: { nanohost: configuredNanoHost(slotRoot, dataRoot) },
      });

      const enrolled = await app.request(
        ...operationRequest(
          'nanohost.enroll',
          {},
          {
            method: 'POST',
            headers: {
              [OWNER_SESSION_HEADER]: '1',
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
            headers: { [OWNER_SESSION_HEADER]: '1' },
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
              [OWNER_SESSION_HEADER]: '1',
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
              [OWNER_SESSION_HEADER]: '1',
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
            headers: { [OWNER_SESSION_HEADER]: '1' },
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
            headers: { [OWNER_SESSION_HEADER]: '1' },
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
      const config = configuredNanoHost(slotRoot, dataRoot);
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
        [OWNER_SESSION_HEADER]: '1',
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
      const enrolledBody = (await enrolled.json()) as { record: { tokenId: string } };
      expect(enrolled.status).toBe(201);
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
            headers: { [OWNER_SESSION_HEADER]: '1' },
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
        .all(config.identityId, config.deploymentId) as Array<{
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
          ownerNanoHostIdentityId: config.identityId,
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
          ownerNanoHostIdentityId: config.identityId,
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
            headers: { [OWNER_SESSION_HEADER]: '1' },
          }
        )
      );
      const decommissionBody = (await decommission.json()) as {
        identityId: string;
        revokedTokenCount: number;
        status: string;
      };
      expect(decommission.status).toBe(200);
      expect(decommissionBody).toEqual({
        identityId: config.identityId,
        revokedTokenCount: 1,
        status: 'decommissioned',
      });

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
        resource: `nanohost-transport-identity:${config.identityId}`,
        severity: 'info',
        workspaceId: null,
      });
      expect(event?.summary).toContain(config.identityId);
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
      const config = configuredNanoHost(slotRoot, dataRoot);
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
        [OWNER_SESSION_HEADER]: '1',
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
          { method: 'POST', headers: { [OWNER_SESSION_HEADER]: '1' } }
        )
      );
      expect(revokePredecessor.status).toBe(200);

      const abort = await app.request(
        ...operationRequest(
          'nanohost.token-rotation-abort',
          { tokenId: successorId },
          { method: 'POST', headers: { [OWNER_SESSION_HEADER]: '1' } }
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
      const config = configuredNanoHost(slotRoot, dataRoot);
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
      createOpenKitAccessTokenRecord(coreDb, {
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
            headers: { [OWNER_SESSION_HEADER]: '1' },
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
      const config = configuredNanoHost(slotRoot, dataRoot);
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
      createOpenKitAccessTokenRecord(coreDb, {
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
              [OWNER_SESSION_HEADER]: '1',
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
        const config = configuredNanoHost(slotRoot, dataRoot);
        createOpenKitAccessTokenRecord(coreDb, {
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
          [OWNER_SESSION_HEADER]: '1',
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
              headers: { [OWNER_SESSION_HEADER]: '1' },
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
          .get(config.identityId) as { status: string };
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
        'integration_nanohost_primary',
        readDataRootLayoutMarker(dataRoot).deploymentId
      );
      createOpenKitAccessTokenRecord(coreDb, {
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
            ...configuredNanoHost(dataRoot, dataRoot),
            credentialSlots: {
              ...configuredNanoHost(dataRoot, dataRoot).credentialSlots,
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
              [OWNER_SESSION_HEADER]: '1',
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
    { lineage: 'exact pair', otherDeployment: false, otherIdentity: false },
    { lineage: 'identity-only', otherDeployment: true, otherIdentity: false },
    { lineage: 'deployment-only', otherDeployment: false, otherIdentity: true },
  ] as const)(
    'checks the exact enrollment pair against $lineage history without an identity row',
    async ({ lineage, otherDeployment, otherIdentity }) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-enroll-orphan-tokens-'));
      const slotRoot = mkdtempSync(join(tmpdir(), 'openkit-nanohost-enroll-orphan-slots-'));
      const coreDb = openCoreDb(dataRoot);

      try {
        applyMigrations(coreDb);
        const nanoHostStorage = await admitTransportFixture(coreDb);
        insertTokenOwnerUser(coreDb);
        const config = configuredNanoHost(slotRoot, dataRoot);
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
        const history = () =>
          nativeFixtures
            .get(coreDb)!
            .sqlite.prepare(
              `SELECT token_id, status, owner_nanohost_identity_id, deployment_id
             FROM nanohost_transport_tokens ORDER BY token_id`
            )
            .all();
        const historyBefore = history();
        createOpenKitAccessTokenRecord(coreDb, {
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
                [OWNER_SESSION_HEADER]: '1',
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                targetSlot: 'A',
                expiresAt: '2026-09-08T00:00:00.000Z',
              }),
            }
          )
        );
        const body = (await response.json()) as { record: { tokenId: string } };
        expect(JSON.stringify(body)).not.toMatch(/okt_/);
        const identities = nativeFixtures
          .get(coreDb)!
          .sqlite.prepare(
            'SELECT identity_id, deployment_id, status FROM nanohost_integration_identities'
          )
          .all();
        expect(historyBefore).toEqual([
          {
            deployment_id: retainedDeploymentId,
            owner_nanohost_identity_id: retainedIdentityId,
            status: 'active',
            token_id: retained.tokenId,
          },
        ]);
        if (lineage === 'exact pair') {
          expect(response.status).toBeGreaterThanOrEqual(400);
          expect(identities).toEqual([]);
          expect(history()).toEqual(historyBefore);
          return;
        }

        expect(response.status).toBe(201);
        expect(body).toMatchObject({
          identityId: config.identityId,
          deploymentId: config.deploymentId,
          targetSlot: 'A',
          slotResult: { slot: 'A', status: 'written', issuanceGeneration: 1 },
        });
        expect(identities).toEqual([
          { identity_id: config.identityId, deployment_id: config.deploymentId, status: 'active' },
        ]);
        expect(body.record.tokenId).not.toBe(retained.tokenId);
        const historyAfter = history();
        expect(historyAfter).toHaveLength(2);
        expect(historyAfter).toEqual(
          expect.arrayContaining([
            ...historyBefore,
            {
              deployment_id: config.deploymentId,
              owner_nanohost_identity_id: config.identityId,
              status: 'active',
              token_id: body.record.tokenId,
            },
          ])
        );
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
      const config = configuredNanoHost(slotRoot, dataRoot);
      createOpenKitAccessTokenRecord(coreDb, {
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
              [OWNER_SESSION_HEADER]: '1',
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
              [OWNER_SESSION_HEADER]: '1',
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
      const config = configuredNanoHost(slotRoot, dataRoot);
      createOpenKitAccessTokenRecord(coreDb, {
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
        [OWNER_SESSION_HEADER]: '1',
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
            `SELECT identity_id, deployment_id, status, created_at, decommissioned_at
             FROM nanohost_integration_identities`
          )
          .all()
      ).toEqual([
        {
          created_at: original.created_at,
          decommissioned_at: null,
          deployment_id: config.deploymentId,
          identity_id: config.identityId,
          status: 'active',
        },
      ]);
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
      const config = configuredNanoHost(slotRoot, dataRoot);
      createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2999-01-01T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        scope: 'server-admin',
        workspaceIds: [],
      });
      nativeFixtures
        .get(coreDb)!
        .sqlite.prepare(
          `INSERT INTO nanohost_integration_identities (
            identity_id, deployment_id, status, created_at, decommissioned_at
          ) VALUES (?, ?, 'decommissioned', ?, ?)`
        )
        .run(
          'integration_nanohost_other',
          config.deploymentId,
          '2026-01-01T00:00:00.000Z',
          '2026-02-01T00:00:00.000Z'
        );
      // A sibling identity can share the deployment. Fail the first Token write explicitly.
      nativeFixtures.get(coreDb)!.sqlite.exec(
        `CREATE TRIGGER test_fail_nanohost_enrollment
         BEFORE INSERT ON nanohost_transport_tokens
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
        const message = controlWorkerRequest(args[0]) as {
          operation?: string;
          mutation?: { kind: string; input: { kind?: string } };
        };
        // The real native enrollment is posted only after the exclusive slot write.
        if (
          message?.operation === 'nanohost-owner' &&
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
              [OWNER_SESSION_HEADER]: '1',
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
          .sqlite.prepare(
            `SELECT identity_id, deployment_id, status FROM nanohost_integration_identities`
          )
          .all()
      ).toEqual([
        {
          deployment_id: config.deploymentId,
          identity_id: 'integration_nanohost_other',
          status: 'decommissioned',
        },
      ]);
    } finally {
      restoreNativeFault();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });
});

/** Supplies explicit deployment authority, configured sinks and a real typed client for the cutover checks. */
async function administrationFixture(acceptingProductWork = true) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-admin-projections-'));
  const slotRoot = mkdtempSync(join(tmpdir(), 'openkit-admin-projection-slots-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  const nanoHostStorage = await admitTransportFixture(coreDb);
  insertTokenOwnerUser(coreDb);
  const config = configuredNanoHost(slotRoot, dataRoot);
  const admin = createOpenKitAccessTokenRecord(coreDb, {
    expiresAt: '2999-01-01T00:00:00.000Z',
    ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
    scope: 'server-admin',
    workspaceIds: [],
  });
  const headers = { [OWNER_SESSION_HEADER]: '1' };
  const reader = createOpenKitAccessTokenRecord(coreDb, {
    expiresAt: '2999-01-01T00:00:00.000Z',
    ownerUserId: admin.record.ownerUserId,
    scope: 'workspace-readonly',
    workspaceIds: ['ws_00000000-0000-7000-8000-000000000001'],
  });
  const readerHeaders = { authorization: `Bearer ${reader.secret}` };
  const app = createApp({
    auth: ownerSessionAuth(),
    coreDb,
    dataRoot,
    mode: 'server',
    nanoHostStorage,
    enableNanoHostEnrollment: true,
    openKitConfig: { nanohost: config },
    getBootReadiness: () => ({ ...createBootReadinessSnapshot(), acceptingProductWork }),
  });
  const client = createCoreClient({
    baseUrl: 'http://127.0.0.1',
    headers,
    fetch: (input, init) => app.request(new Request(input, init)),
  });
  function mcpRequest(name: string, args: unknown, requestHeaders: typeof readerHeaders) {
    return app.request('/mcp', {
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
  }

  /** Parses the actual MCP envelope; no Response object is treated as a JSON result. */
  async function mcp(name: string, args: unknown, requestHeaders = readerHeaders) {
    const response = await mcpRequest(name, args, requestHeaders);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.error).toBeUndefined();
    return {
      result: JSON.parse(body.result.content[0].text),
      isError: body.result.isError === true,
    };
  }
  return {
    dataRoot,
    slotRoot,
    coreDb,
    config,
    admin,
    headers,
    app,
    client,
    mcp,
    mcpRequest,
    nanoHostStorage,
  };
}

describe('definition-derived deployment administration cutover', () => {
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
          async readNanoHostTargetAsync(id, signal) {
            if (held) {
              queued.resolve(signal);
              await ack.promise;
            }
            signal?.throwIfAborted();
            if (held) readWhileHeld();
            const read = options.readNanoHostTargetAsync;
            if (!read) throw new Error('Admitted runtime target read is missing.');
            return read(id, signal);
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
        physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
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

      // Hold the real off-Main read at admission, before it takes the restart snapshot.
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
        physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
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
    'projects the stored physical Epoch through native, HTTP and CLI reads after %s',
    async (loss) => {
      const f = await administrationFixture();
      try {
        const physicalEpoch = 'hepoch_01234567-89ab-7def-8123-456789abcdef';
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
          readNanoHostTargetAsync: (targetId, signal) => {
            const v2 = f.nanoHostStorage.value.v2;
            if (!v2) throw new Error('Admitted NanoHost snapshot reader is missing.');
            return v2.readNanoHostSnapshot(
              'nanohost.runtime-target',
              { targetId },
              deadlineFromTimeoutMs(10_000),
              signal
            );
          },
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
          expect(await native['nanohost.runtime-target']()).toEqual(expected);
          expect(await f.client.operations['nanohost.runtime-target']({})).toEqual(expected);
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
        // Public revoke fences through the admitted close. That close records the
        // original generation only after readiness admitted the physical Epoch.
        // H1 keeps the Epoch. A direct row write never admits it, so the fence refuses.
        const throughOwner = loss === 'revoke';
        async function admitTarget(input: ControlRuntimeTargetInput) {
          const closeIdentity =
            input.kind === 'close'
              ? {
                  originalOccurrenceKey: formatCloseOccurrenceKey({
                    form: 'session-fence',
                    targetId: input.targetId,
                    generation: input.closedGeneration,
                    id: randomUUID(),
                  }),
                  closedGeneration: input.closedGeneration,
                  observedAuthorityGeneration: input.authoritativeGeneration,
                  entry: 'session-close' as const,
                }
              : undefined;
          const result = await transitionAdmittedNanoHostRuntimeTarget(
            f.nanoHostStorage.value,
            input,
            closeIdentity
              ? { occurrenceId: closeIdentity.originalOccurrenceKey, closeIdentity }
              : undefined
          );
          if (result.state !== 'ready' || !result.value) {
            throw new Error(`Admitted NanoHost ${input.kind} was not committed.`);
          }
          return result.value;
        }
        async function allocateObserved(
          input: AllocateNanoHostRuntimeTargetConnectionGenerationInput
        ) {
          if (!throughOwner) return allocateFixtureTarget(f.coreDb, input);
          return admitTarget({ kind: 'allocate', ...input });
        }
        async function readyObserved(
          input: Omit<UpsertNanoHostRuntimeTargetInput, 'receiptStoreId'> & {
            readonly receiptStoreId?: string;
          }
        ) {
          if (!throughOwner) return readyFixtureTarget(f.coreDb, input);
          return admitTarget({
            kind: 'ready',
            receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
            ...input,
          });
        }
        async function closeObserved(input: RecordNanoHostRuntimeTargetConnectionCloseInput) {
          if (!throughOwner) return closeFixtureTarget(f.coreDb, input);
          return admitTarget({ kind: 'close', ...input });
        }
        const first = await allocateObserved({
          ...identity,
          observedAt: '2026-10-03T00:00:00.000Z',
        });
        await readyObserved({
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
        const successor = await allocateObserved({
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
          observedAt: '2026-10-03T00:00:02.000Z',
        });
        await closeObserved({
          targetId: identity.targetId,
          closedGeneration: first.connectionGeneration,
          authoritativeGeneration: successor.connectionGeneration,
          observedAt: '2026-10-03T00:00:03.000Z',
        });
        const successorReadyAt = '2026-10-03T00:00:04.000Z';
        await readyObserved({
          ...identity,
          connectionGeneration: successor.connectionGeneration,
          predecessorFenced: true,
          ready: true,
          freshEmpty: true,
          physicalEpoch,
          observedAt: successorReadyAt,
        });
        await closeObserved({
          targetId: identity.targetId,
          closedGeneration: first.connectionGeneration,
          authoritativeGeneration: successor.connectionGeneration,
          observedAt: '2026-10-03T00:00:05.000Z',
        });
        await expectObservation({
          ...ready,
          connectionGeneration: 2,
          observedAt: successorReadyAt,
        });

        const observedAt = '2026-10-03T00:00:06.000Z';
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
        }
        // H1: Core restart resets the lease clock. Neither close nor revoke is a heartbeat.
        await expectObservation({
          ...ready,
          connectionGeneration: 2,
          ready: false,
          freshEmpty: false,
          observedAt: loss === 'restart' ? observedAt : successorReadyAt,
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
      const physicalEpoch = 'hepoch_fedcba98-7654-7210-8fed-cba987654321';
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

  it('executes the family through the administrator session with redacted sinks, derived CLI metadata and CLI inventory execution', async () => {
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
      const enrolled = await f.client.operations['nanohost.enroll']({
        expiresAt: '2999-01-01T00:00:00.000Z',
      });
      const initial = enrolled.record.tokenId;
      const initialSecret = readFileSync(f.config.credentialSlots.A.secretPath, 'utf8');
      expect(initialSecret).toMatch(/^okt_/);
      expect(JSON.stringify(enrolled)).not.toContain(initialSecret.trim());
      expect(statSync(f.config.credentialSlots.A.secretPath).mode & 0o777).toBe(0o600);
      expect(statSync(f.config.credentialSlots.A.companionPath).mode & 0o777).toBe(0o600);
      expect(
        (await f.client.operations['credential.list']({})).items.filter(
          (row) => row.kind === 'nanohost-transport'
        )
      ).toEqual([{ kind: 'nanohost-transport', id: initial, record: enrolled.record }]);
      const rotated = await f.client.operations['nanohost.token-rotate']({ tokenId: initial });
      expect(rotated.targetSlot).toBe('B');
      expect(readFileSync(f.config.credentialSlots.A.secretPath, 'utf8')).toBe(initialSecret);
      const successorSecret = readFileSync(f.config.credentialSlots.B.secretPath, 'utf8');
      expect(JSON.stringify(rotated)).not.toContain(successorSecret.trim());
      const aborted = await f.client.operations['nanohost.token-rotation-abort']({
        tokenId: rotated.record.tokenId,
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
      const issued = await f.client.operations['nanohost.token-issue']({
        targetSlot: 'B',
        expiresAt: '2999-01-01T00:00:00.000Z',
      });
      expect(issued.slotResult.slot).toBe('B');
      expect(statSync(f.config.credentialSlots.B.secretPath).mode & 0o777).toBe(0o600);
      expect(JSON.stringify(issued)).not.toContain(
        readFileSync(f.config.credentialSlots.B.secretPath, 'utf8').trim()
      );
      const layout = await f.client.operations['storage.layout-report']({});
      const response = await f.app.request(
        ...operationRequest('storage.layout-report', {}, { headers: f.headers })
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(layout);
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
      expect(await f.client.operations['credential.list']({})).toMatchObject({
        canManageServerCredentials: true,
      });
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
    'preserves the $refusal HTTP refusal and denies administrator MCP rotation without changing Token rows or slot bytes',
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
        const denied = await f.mcpRequest(
          'openkit_call',
          { operation: 'nanohost.token-rotate', input: { tokenId } },
          { authorization: `Bearer ${f.admin.secret}` }
        );
        expect(denied.status).toBe(403);
        expect(await denied.json()).toMatchObject({ error: { code: 'core.auth.scope_forbidden' } });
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
