import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type ClientHttp2Session, connect, createServer, type Http2Server } from 'node:http2';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { Worker as NativeWorker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import { createCredentialOperationImplementations } from '../auth/credential-operations.js';
import type { Actor } from '../auth/identity.js';
import {
  createNanoHostOperationImplementations,
  revokeAdmittedNanoHostInboundCredential,
} from '../auth/nanohost-operations.js';
import { admitNativeNanoHostTransportConnection } from '../auth/nanohost-transport-admission.js';
import transportRevision from '../auth/nanohost-transport-revision.json' with { type: 'json' };
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { readNanoHostCredentialSlotTokenId } from '../auth/nanohost-transport-sink.js';
import {
  completeNanoHostTransportTokenCutover,
  createNanoHostTransportTokenRecord,
  getNanoHostTransportTokenRecord,
  prepareNanoHostTransportWriter,
  recordNanoHostTransportAudit,
  verifyNanoHostTransportTokenRecord,
} from '../auth/nanohost-transport-token-store.js';
import { closeWithDeadline, forceShutdownAtDeadline } from '../bootstrap/shutdown.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { createOperationEngine } from '../operation-invocation.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target.js';
import {
  openAdmittedTestNanoHost,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import {
  observedWorkerCommand,
  observedWorkerReply,
} from '../test-support/control-worker-observation.js';
import { TEST_CREATE_RECEIPT_STORE_ID } from '../test-support/stock-nanohost-peer.js';
import {
  ControlStoreWorkerError,
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import { type CoreWriteEntryObservation, observeCoreWriteEntry } from './core-write-test-points.js';
import {
  CoreWriteTestSeamNotBoundError,
  getCoreWriteTestSeams,
  type PostCommitKillHandle,
  type WorkerPauseCutpoint,
  type WorkerPauseHandle,
} from './core-write-test-seams.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import { openCoreDb, serverStoragePath } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { applyMigrations } from './migrate.js';
import {
  type AdmittedNanoHostTransportStorage,
  NanoHostClassifiedWriteError,
  transitionAdmittedNanoHostRuntimeTarget,
} from './nanohost-transport-owner.js';
import type { ControlRuntimeTargetInput } from './runtime-target-codecs.js';
import { nativeProductScope } from './workspace-file-records.js';

const interception = vi.hoisted(() => ({
  workers: [] as NativeWorker[],
  replies: [] as Array<() => void>,
  gate: undefined as SharedArrayBuffer | undefined,
  targetAck: undefined as 'runtime-target' | 'runtime-target-close' | undefined,
  lostReply: false,
}));

// Intercept actual SQLite boundaries in the real native thread, never the product writer.
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      override emit(event: string | symbol, ...args: unknown[]): boolean {
        const message = observedWorkerReply(args[0]);
        const gate = interception.gate && new Int32Array(interception.gate);
        if (
          event === 'message' &&
          message?.status === 'ok' &&
          message.operation === 'nanohost-owner' &&
          gate &&
          Atomics.load(gate, 3) === 5 &&
          (message.result as { kind: string }).kind === interception.targetAck &&
          Atomics.compareExchange(gate, 0, 0, 1) === 0
        ) {
          // Hold only this actual Main delivery; the real Worker can finish a later request.
          interception.replies.push(() => {
            super.emit(event, ...args);
          });
          return true;
        }
        return super.emit(event, ...args);
      }
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        const require = createRequire(import.meta.url);
        const prelude = `
          const {workerData} = require('node:worker_threads');
          const Database = require(workerData.databaseModule);
          const originalExec = Database.prototype.exec;
          const gate = workerData.gate;
          function hold(point, ordinal) {
            if (Atomics.load(gate, 3) === point && Atomics.load(gate, 4) === ordinal &&
                Atomics.compareExchange(gate, 0, 0, 1) === 0)
              Atomics.wait(gate, 1, 0);
          }
          Database.prototype.exec = function(sql) {
            const ordinal = Atomics.load(gate, 2) + 1;
            if (/^BEGIN(?:\\s|$)/i.test(sql)) hold(3, ordinal);
            if (/^COMMIT$/i.test(sql)) {
              const synchronous = this.pragma('synchronous', {simple: true});
              Atomics.store(gate, 5, synchronous);
              hold(1, ordinal);
              // Point 6 holds the credential FULL commit, not an earlier NORMAL commit.
              if (synchronous === 2 && Atomics.load(gate, 3) === 6 &&
                  Atomics.compareExchange(gate, 0, 0, 1) === 0)
                Atomics.wait(gate, 1, 0);
            }
            const result = originalExec.call(this, sql);
            if (/^COMMIT$/i.test(sql)) {
              Atomics.add(gate, 2, 1);
              hold(2, ordinal);
            }
            return result;
          };
        `;
        const entry = options?.eval
          ? String(filename)
          : `import(${JSON.stringify(String(filename))});`;
        super(prelude + entry, {
          ...options,
          eval: true,
          workerData: {
            ...options?.workerData,
            databaseModule: require.resolve('better-sqlite3'),
            gate: new Int32Array(interception.gate!),
          },
        });
        interception.workers.push(this);
      }
    },
  };
});

const fixtures: Array<{
  close(): void;
  closeConnections(): Promise<void>;
  joinOperations(): Promise<void>;
  mainWrites(): number;
}> = [];
const entryObservers: Array<() => void> = [];
const identityId = 'integration_nanohost_native';
const deploymentId = 'dep_00000000-0000-7bdd-bdc3-910a52eaec87';
const administratorId = 'usr_00000000-0000-768a-8658-44c33d82c1f5';
const clock = new Date('2026-08-08T00:00:00.000Z');
const expiresAt = '2999-01-01T00:00:00.000Z';

/** Real Core owner with retained synthetic setup before Main mutation denial. */
async function fixture(
  options: { enrolled?: boolean; authority?: boolean; useLayoutDeployment?: boolean } = {}
) {
  const root = mkdtempSync(join(tmpdir(), 'nanohost-native-'));
  const db = openCoreDb(root);
  applyMigrations(db);
  const fixtureDeploymentId =
    options.useLayoutDeployment || options.enrolled === false
      ? readDataRootLayoutMarker(root).deploymentId
      : deploymentId;
  interception.gate = new SharedArrayBuffer(28);
  const gate = new Int32Array(interception.gate);
  db.sqlite
    .prepare(`INSERT INTO users (id, display_name, email, email_verified, image, created_at, updated_at, kind, last_seen_at)
    VALUES (?, 'Native Administrator', ?, false, NULL, ?, ?, 'human', NULL)`)
    .run(administratorId, `${administratorId}@example.invalid`, Date.now(), Date.now());
  const admin = createOpenKitAccessTokenRecord(db, {
    ownerUserId: administratorId,
    scope: 'server-admin',
    workspaceIds: [],
    expiresAt,
  });
  // Provision and admit the NanoHost file before the Main mutation denial below, so fixture setup of
  // its Native rows is never counted as a Main write.
  let storage = await openAdmittedTestNanoHost(db);
  const nativePath = serverStoragePath(root, 'nanohost');
  const raw = new Database(nativePath, { fileMustExist: true });
  if (options.enrolled !== false)
    raw
      .prepare(
        `INSERT INTO nanohost_integration_identities
       (identity_id, deployment_id, status, created_at) VALUES (?, ?, 'active', ?)`
      )
      .run(identityId, fixtureDeploymentId, clock.toISOString());
  const actor: Actor = {
    kind: 'token',
    userId: administratorId,
    tokenId: admin.tokenId,
    tokenScope: 'server-admin',
    tokenWorkspaceIds: [],
  };
  const authority = createNanoHostTransportSessionAuthority();
  const slots = {
    A: { secretPath: join(root, 'A.token'), companionPath: join(root, 'A.meta') },
    B: { secretPath: join(root, 'B.token'), companionPath: join(root, 'B.meta') },
  };
  const config = {
    identityId,
    deploymentId: fixtureDeploymentId,
    credentialRef: 'nanohost-transport:primary',
    credentialSlots: slots,
    bind: { host: '127.0.0.1', port: 4318 },
    rendezvousUrl: 'http://127.0.0.1',
  };
  const client = getControlStoreWorkerClient();
  const scope = nativeProductScope(root, { kind: 'server' });
  const database = `core:${scope.path}`;
  const implementations = {
    ...createCredentialOperationImplementations({
      coreDb: db,
      mode: 'server',
      ...(options.authority === false ? {} : { nanoHostSessionAuthority: authority }),
      listNanoHostTransportTokens: (signal) => storage.value.owner.listTransportTokens(signal),
      revokeNanoHostTransportToken: (tokenId, context) =>
        revokeAdmittedNanoHostInboundCredential(
          {
            storage,
            ...(options.authority === false ? {} : { sessionAuthority: authority }),
            commitRevoke: async ({ actor, expected }) => {
              const result = await storage.value.owner.administerTransport({
                kind: 'revoke',
                tokenId: expected.tokenId,
                actor,
              });
              if (result.kind !== 'record' || !result.record)
                return { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' };
              const record = result.record;
              return {
                state: 'ready',
                value: {
                  record,
                  acknowledgeAudit: () =>
                    recordNanoHostTransportAudit(db, {
                      kind: 'lifecycle-audit',
                      action: 'nanohost.transport.revoke',
                      record,
                      actorUserId: actor.userId,
                    }),
                },
              };
            },
          },
          tokenId,
          context
        ),
    }),
    ...createNanoHostOperationImplementations({
      coreDb: db,
      mode: 'server',
      nanoHostConfig: config,
      ...(options.authority === false ? {} : { sessionAuthority: authority }),
      readNanoHostTarget: storage.value.owner.readRuntimeTarget,
      afterNanoHostTransportAcknowledgement: (read, signal) =>
        storage.value.owner.afterNanoHostTransportAcknowledgement(read, signal),
      nanoHostEnrollment: { storage, commitEnroll: storage.value.enrollTransport },
      // As in App: Core decides Audit, the admitted Native owner decides Token stages.
      administratorTransport: {
        storage,
        async submit(input) {
          if (input.kind === 'lifecycle-audit' || input.kind === 'decommission-audit')
            return (await prepareNanoHostTransportWriter(db)).submit(input);
          return 'actor' in input && input.actor
            ? storage.value.owner.administerTransport(input)
            : storage.value.owner.transport(input);
        },
      },
    }),
  };
  const invoke = createOperationEngine(implementations, { coreDb: db, dataRoot: root });
  const pendingOperations = new Set<Promise<void>>();
  // Join the entire public handler, including later compensation/Audit, on failed assertions.
  function track<T>(operation: Promise<T>): Promise<T> {
    const settled = operation.then(
      () => undefined,
      () => undefined
    );
    pendingOperations.add(settled);
    void settled.then(() => pendingOperations.delete(settled));
    return operation;
  }
  const op = <K extends keyof typeof implementations>(
    id: K,
    value: unknown,
    currentActor: Actor = actor
  ) => track(invoke(id, value, { kind: 'public', actor: currentActor }));
  const connections: Array<{ client: ClientHttp2Session; server: Http2Server; physical: object }> =
    [];
  const originalPrepare = Database.prototype.prepare;
  const originalExec = Database.prototype.exec;
  let mainWrites = 0;
  const deny = (sql: string) => {
    if (
      /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/iu.test(sql) &&
      /\b(?:nanohost_transport_tokens|nanohost_integration_identities|audit_events)\b/iu.test(sql)
    ) {
      mainWrites++;
      throw new Error('NanoHost credential mutation executed on Main.');
    }
  };
  vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (
    this: Database.Database,
    sql: string
  ) {
    deny(sql);
    return originalPrepare.call(this, sql);
  });
  vi.spyOn(Database.prototype, 'exec').mockImplementation(function (
    this: Database.Database,
    sql: string
  ) {
    deny(sql);
    return originalExec.call(this, sql);
  });
  fixtures.push({
    mainWrites: () => mainWrites,
    async joinOperations() {
      while (pendingOperations.size > 0) await Promise.all([...pendingOperations]);
    },
    async closeConnections() {
      const drop =
        'DROP TRIGGER IF EXISTS native_failure; DROP TRIGGER IF EXISTS readiness_refusal;';
      db.sqlite.exec(drop);
      if (raw.open) originalExec.call(raw, drop);
      try {
        await authority.closeAllPhysicalConnections();
      } catch (error) {
        // A deliberately killed native host cannot acknowledge its physical-close publication.
        // Keep that failure observable; only this fixture's explicit lost-reply cut allows it.
        if (!interception.lostReply) throw error;
        expect(error).toBeInstanceOf(AggregateError);
        for (const cause of (error as AggregateError).errors) {
          expect(cause).toBeInstanceOf(ControlStoreWorkerError);
          expect(cause).toMatchObject({ code: 'unavailable', commit: 'not-committed' });
        }
      } finally {
        for (const connection of connections) {
          connection.client.destroy();
          (connection.physical as { destroy(): void }).destroy();
          if (connection.server.listening)
            await new Promise<void>((resolve) => connection.server.close(() => resolve()));
        }
      }
    },
    close() {
      raw.close();
      db.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    },
  });
  return {
    db,
    gate,
    root,
    actor,
    admin,
    authority,
    slots,
    op,
    track,
    client,
    config,
    database,
    /** The latest admitted NanoHost storage of this root (replaced by `reopen`). */
    get storage() {
      return storage;
    },
    /** Rejoins the persisted NanoHost owner after the fixture's previous worker generation stopped. */
    async reopen() {
      storage = await reopenAdmittedTestNanoHost(db);
      return storage;
    },
    /** Durable Native rows through a fixture connection; it reads while a Native write is pending. */
    nativeDb: { sqlite: raw },
    async physical() {
      let accept!: (value: object) => void;
      const accepted = new Promise<object>((resolve) => {
        accept = resolve;
      });
      const server = createServer((request, response) => {
        const physical = readNanoHostPhysicalConnectionContext(request);
        if (!physical) throw new Error('Synthetic native HTTP/2 context was not accepted.');
        accept(physical);
        response.end('ok');
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('Synthetic listener did not bind.');
      const client = connect(`http://127.0.0.1:${address.port}`);
      const request = client.request({ ':path': '/' });
      request.resume();
      request.end();
      const physical = await accepted;
      await once(request, 'end');
      connections.push({ client, server, physical });
      return physical;
    },
    fixtureSql: (sql: string): Database.Statement => originalPrepare.call(db.sqlite, sql),
    // Un-spied statements on the NanoHost file: seeded and faulted rows are not Main product writes.
    nativeSql: (sql: string): Database.Statement => originalPrepare.call(raw, sql),
    commits: () => Atomics.load(gate, 2),
  };
}

function release(gate: Int32Array): void {
  Atomics.store(gate, 1, 1);
  Atomics.notify(gate, 1);
  for (const deliver of interception.replies.splice(0)) deliver();
}

afterEach(async () => {
  for (const stop of entryObservers.splice(0)) stop();
  try {
    if (interception.gate) release(new Int32Array(interception.gate));
    try {
      for (const f of fixtures) await f.joinOperations();
      for (const f of fixtures) await f.closeConnections();
    } finally {
      await shutdownControlStoreWorkerClient();
    }
  } finally {
    // A failed case must still stop its threads and remove its Main mutation denial, or every later
    // case inherits them.
    for (const worker of interception.workers.splice(0)) await worker.terminate();
    vi.restoreAllMocks();
    const writes: number[] = [];
    for (const f of fixtures.splice(0)) {
      writes.push(f.mainWrites());
      f.close();
    }
    interception.gate = undefined;
    interception.targetAck = undefined;
    interception.lostReply = false;
    for (const count of writes) expect(count).toBe(0);
  }
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
/** Arms actual SQL or Main ACK delivery without a product callback. */
function armTargetAck(f: Fixture, kind: 'allocate' | 'close') {
  // Opening and readback transactions also advance the SQLite counter.
  interception.targetAck = kind === 'allocate' ? 'runtime-target' : 'runtime-target-close';
  arm(f, 5);
}
function arm(f: Fixture, point: 1 | 2 | 3 | 5, ordinal = f.commits() + 1): void {
  Atomics.store(f.gate, 0, 0);
  Atomics.store(f.gate, 1, 0);
  Atomics.store(f.gate, 3, point);
  Atomics.store(f.gate, 4, ordinal);
}
/** Holds the next COMMIT whose connection is already synchronous=FULL. */
function armFullCommit(f: Fixture): void {
  Atomics.store(f.gate, 0, 0);
  Atomics.store(f.gate, 1, 0);
  Atomics.store(f.gate, 3, 6);
  Atomics.store(f.gate, 4, 0);
}
function armKill(operation: string, originalKey?: CoreWriteOriginalKey): PostCommitKillHandle {
  try {
    return getCoreWriteTestSeams().armKillAfterCommitBeforeReply({ operation, originalKey });
  } catch (error) {
    if (error instanceof CoreWriteTestSeamNotBoundError) {
      expect.fail(`${error.ownerLane}: ${error.seamName} did not arm (${error.code})`);
    }
    throw error;
  }
}
function armPause(
  cutpoint: WorkerPauseCutpoint,
  operation: string,
  originalKey?: CoreWriteOriginalKey
): WorkerPauseHandle {
  try {
    return getCoreWriteTestSeams().pauseWorkerAt(cutpoint, { operation, originalKey });
  } catch (error) {
    if (error instanceof CoreWriteTestSeamNotBoundError) {
      expect.fail(`${error.ownerLane}: ${error.seamName} did not arm (${error.code})`);
    }
    throw error;
  }
}
function within<T>(work: Promise<T>, ms = 8_000): Promise<T | 'waiting'> {
  return Promise.race([
    work,
    new Promise<'waiting'>((resolve) => {
      setTimeout(() => resolve('waiting'), ms);
    }),
  ]);
}
/**
 * Arms the owner cut when the selected post is observed, before the worker receives that command.
 * A kill armed here is registered before the command, so release still loses that reply.
 */
function armOnOwnerPost(
  matches: (event: CoreWriteEntryObservation) => boolean,
  cutpoint: WorkerPauseCutpoint,
  withKill: boolean
): Promise<{ pause: WorkerPauseHandle; kill?: PostCommitKillHandle }> {
  const armed = Promise.withResolvers<{
    pause: WorkerPauseHandle;
    kill?: PostCommitKillHandle;
  }>();
  let done = false;
  entryObservers.push(
    observeCoreWriteEntry((event) => {
      if (done || !matches(event)) return;
      done = true;
      const pause = armPause(cutpoint, event.operation, event.originalKey);
      const kill = withKill ? armKill(event.operation, event.originalKey) : undefined;
      armed.resolve({ pause, kill });
    })
  );
  return armed.promise;
}
function isOwnerPost(event: CoreWriteEntryObservation): boolean {
  return event.kind === 'post' && event.operation === 'nanohost-owner';
}
/** Arms a pause when the nth NanoHost owner post of this case is observed, before the worker runs it. */
function pauseOnOwnerPost(
  ordinal: number,
  cutpoint: WorkerPauseCutpoint,
  withKill = false
): Promise<{ pause: WorkerPauseHandle; kill?: PostCommitKillHandle }> {
  let seen = 0;
  return armOnOwnerPost(
    (event) => {
      if (!isOwnerPost(event)) return false;
      seen += 1;
      return seen === ordinal;
    },
    cutpoint,
    withKill
  );
}
async function held<T>(f: Fixture, work: () => Promise<T>) {
  let settled = false;
  const result = Promise.resolve()
    .then(work)
    .then(
      (value) => {
        settled = true;
        return { ok: true as const, value };
      },
      (error) => {
        settled = true;
        return { ok: false as const, error };
      }
    );
  f.track(result);
  while (Atomics.load(f.gate, 0) === 0 && !settled) await nextTurn();
  expect(Atomics.load(f.gate, 0)).toBe(1);
  expect(settled).toBe(false);
  return { result, settled: () => settled };
}
async function loseReply(worker = interception.workers.at(-1)): Promise<void> {
  expect(worker).toBeDefined();
  interception.lostReply = true;
  await worker!.terminate();
}
function tokens(f: Fixture) {
  return f
    .nativeSql(`SELECT token_id, owner_nanohost_identity_id, deployment_id, status,
    issued_at, expires_at, predecessor_token_id, rotation_overlap_expires_at, revoked_at,
    last_used_at, last_used_channel, last_used_source FROM nanohost_transport_tokens ORDER BY token_id`)
    .all();
}
function identities(f: Fixture) {
  return f
    .nativeSql(
      'SELECT identity_id, deployment_id, status, created_at, decommissioned_at FROM nanohost_integration_identities ORDER BY identity_id'
    )
    .all();
}
function audits(f: Fixture): number {
  return f.db.sqlite.prepare('SELECT count(*) FROM audit_events').pluck().get() as number;
}
function count(f: Fixture): number {
  return f.nativeSql('SELECT count(*) FROM nanohost_transport_tokens').pluck().get() as number;
}
function slotPresent(f: Fixture, slot: 'A' | 'B'): boolean {
  return existsSync(f.slots[slot].secretPath) && existsSync(f.slots[slot].companionPath);
}
function slotSecret(f: Fixture, slot: 'A' | 'B'): string {
  return readFileSync(f.slots[slot].secretPath, 'utf8');
}
function blockSlot(f: Fixture, slot: 'A' | 'B'): void {
  rmSync(f.slots[slot].secretPath, { force: true });
  mkdirSync(f.slots[slot].secretPath);
}
function fault(f: Fixture, table: string, event: string, condition = ''): void {
  // Deliberate owning-table fault after successful real setup; never enters a product command.
  // The Audit table is Core's; every NanoHost table is in the admitted NanoHost file.
  const create = table === 'audit_events' ? f.fixtureSql : f.nativeSql;
  create(`CREATE TRIGGER native_failure BEFORE ${event} ON ${table} ${condition}
    BEGIN SELECT RAISE(ABORT, 'synthetic native stage refusal'); END`).run();
}
async function issue(f: Fixture) {
  return await createNanoHostTransportTokenRecord(f.storage.value, {
    deploymentId: f.config.deploymentId,
    expiresAt,
    now: clock,
    ownerNanoHostIdentityId: identityId,
    responsibleServerAdminActorId: administratorId,
  });
}
async function issueSlot(f: Fixture) {
  return await f.op('nanohost.token-issue', { targetSlot: 'A', expiresAt });
}
async function rotation(f: Fixture) {
  const first = await issueSlot(f);
  const rotated = await f.op('nanohost.token-rotate', {
    tokenId: first.record.tokenId,
    overlapSeconds: 3600,
  });
  return { first, rotated };
}
async function admitted(f: Fixture, secret: string, physical?: object) {
  const connection = physical ?? (await f.physical());
  const result = await admitNativeNanoHostTransportConnection(f.storage.value, f.authority, {
    secret,
    physicalConnection: connection,
    transportRevision: String(transportRevision),
  });
  expect(result.ok).toBe(true);
  expect(f.authority.mayCarryWork(connection)).toBe(true);
  return connection;
}
async function foreignAuthority(f: Fixture) {
  const foreignIdentity = 'integration_nanohost_foreign';
  f.nativeSql(`INSERT INTO nanohost_integration_identities (identity_id, deployment_id, status, created_at)
    VALUES (?, 'deploy_foreign', 'active', ?)`).run(foreignIdentity, clock.toISOString());
  const token = await createNanoHostTransportTokenRecord(f.storage.value, {
    deploymentId: 'deploy_foreign',
    expiresAt,
    ownerNanoHostIdentityId: foreignIdentity,
    responsibleServerAdminActorId: administratorId,
  });
  const physical = await f.physical();
  // Process-authority negative control: generation 1 is trusted synthetic input at this owner seam.
  // This does not admit a second configured RuntimeTarget or prove durable generation allocation.
  const session = f.authority.admit({
    identityId: foreignIdentity,
    connectionGeneration: 1,
    physicalConnection: physical,
  });
  expect(session.role).toBe('authoritative');
  expect(f.authority.mayCarryWork(physical)).toBe(true);
  return { physical, token };
}
/** Commits the original exact readiness tuple on the admitted NanoHost owner. */
async function upsertTarget(
  f: Fixture,
  input: Omit<Extract<ControlRuntimeTargetInput, { kind: 'ready' }>, 'kind' | 'receiptStoreId'> & {
    readonly receiptStoreId?: string;
  }
) {
  const outcome = await transitionAdmittedNanoHostRuntimeTarget(f.storage.value, {
    kind: 'ready',
    ...input,
    receiptStoreId: input.receiptStoreId ?? TEST_CREATE_RECEIPT_STORE_ID,
  });
  if (outcome.state !== 'ready') throw new Error(`NanoHost RuntimeTarget: ${outcome.reason}`);
  return outcome.value!;
}
/** Records owner posts. Close and allocation travel on the NanoHost result port, not Worker.postMessage. */
function watchCoreWritePosts(): CoreWriteEntryObservation[] {
  const posts: CoreWriteEntryObservation[] = [];
  entryObservers.push(
    observeCoreWriteEntry((event) => {
      if (event.kind === 'post') posts.push(event);
    })
  );
  return posts;
}
function isAllocatePost(event: CoreWriteEntryObservation): boolean {
  return (
    event.kind === 'post' &&
    event.originalKey.kind === 'transport-occurrence' &&
    event.originalKey.key.startsWith('allocate:')
  );
}
function isClosePost(event: CoreWriteEntryObservation): boolean {
  return (
    event.kind === 'post' &&
    event.originalKey.kind === 'transport-occurrence' &&
    event.originalKey.key.startsWith('close-disconnected:')
  );
}
function isShutdownPost(event: CoreWriteEntryObservation): boolean {
  return event.kind === 'post' && event.operation === 'shutdown';
}
async function failed(work: Promise<unknown>): Promise<void> {
  const outcome = await work.then(
    () => true,
    () => false
  );
  expect(outcome).toBe(false);
}

describe('NanoHost native credential ownership', () => {
  it('allocates once for concurrent admission on the same real physical connection and keeps its winner ready', async () => {
    const f = await fixture({ useLayoutDeployment: true });
    const issued = await issue(f);
    const physical = await f.physical();
    const posts = watchCoreWritePosts();
    const allocatePosts = () => posts.filter(isAllocatePost).length;
    const admit = () =>
      admitNativeNanoHostTransportConnection(f.storage.value, f.authority, {
        secret: issued.secret,
        physicalConnection: physical,
        transportRevision: String(transportRevision),
      });
    // Token verification commits first; hold the real allocation's covering ACK on Main.
    armTargetAck(f, 'allocate');
    const winner = await held(f, admit);
    expect(allocatePosts()).toBe(1);
    expect(f.authority.authoritativeGeneration(identityId)).toBeNull();
    expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)?.connectionGeneration).toBe(1);
    const loser = await f.track(admit());
    // NanoHost Runtime And Transport: a concurrent same-physical loser cannot consume high-water.
    expect(loser).toEqual({ ok: false, reason: 'storage_unavailable' });
    expect(allocatePosts()).toBe(1);
    expect(winner.settled()).toBe(false);
    expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)?.connectionGeneration).toBe(1);
    release(f.gate);
    const accepted = await winner.result;
    expect(accepted).toMatchObject({
      ok: true,
      value: {
        ok: true,
        connectionGeneration: 1,
        role: 'authoritative',
        mayCarryWork: true,
      },
    });
    expect(f.authority.mayCarryWork(physical)).toBe(true);
    const ready = await upsertTarget(f, {
      targetId: identityId,
      identityId,
      deploymentId: f.config.deploymentId,
      connectionGeneration: 1,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
      observedAt: new Date().toISOString(),
    });
    expect(ready).toMatchObject({
      connectionGeneration: 1,
      ready: true,
      physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
    });
    expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)).toEqual(ready);
    expect(allocatePosts()).toBe(1);
  });

  it.each(['refused', 'unknown'] as const)(
    'requires a fresh physical connection after %s allocation without inventing a session',
    async (kind) => {
      const f = await fixture();
      const issued = await issue(f);
      const physical = await f.physical();
      const admit = (connection: object) =>
        admitNativeNanoHostTransportConnection(f.storage.value, f.authority, {
          secret: issued.secret,
          physicalConnection: connection,
          transportRevision: String(transportRevision),
        });
      if (kind === 'refused') fault(f, 'nanohost_runtime_targets', 'INSERT');
      if (kind === 'unknown') {
        const faults = armOnOwnerPost(isAllocatePost, 'after-commit-before-reply', true);
        const pending = admit(physical).then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error })
        );
        f.track(pending);
        const armed = await within(faults);
        expect(armed).not.toBe('waiting');
        if (armed === 'waiting' || !armed.kill) return;
        const { pause, kill } = armed;
        try {
          const held = await within(pause.reached);
          expect(held).not.toBe('waiting');
          if (held === 'waiting') return;
          expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)?.connectionGeneration).toBe(1);
          expect(f.authority.authoritativeGeneration(identityId)).toBeNull();
          pause.release();
          const lost = await within(kill.killed);
          expect(lost).not.toBe('waiting');
          if (lost === 'waiting') return;
          expect(lost.hostIncarnation).toBe(held.hostIncarnation);
          expect(lost.commandId).toBe(held.commandId);
          const outcome = await within(pending);
          expect(outcome).toEqual({
            ok: true,
            value: { ok: false, reason: 'storage_unavailable' },
          });
        } finally {
          pause.disarm();
          kill.disarm();
        }
        // The native writer owner requires explicit shutdown after host loss; this is no request replay.
        await shutdownControlStoreWorkerClient();
        await f.reopen();
      } else {
        expect(await f.track(admit(physical))).toEqual({
          ok: false,
          reason: 'storage_unavailable',
        });
        expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)).toBeNull();
        f.nativeSql('DROP TRIGGER native_failure').run();
      }
      expect(f.authority.connectionGeneration(physical)).toBeNull();
      expect(f.authority.authoritativeGeneration(identityId)).toBeNull();
      expect(f.authority.mayCarryWork(physical)).toBe(false);
      const beforeReplay = getNanoHostRuntimeTarget(f.nativeDb, identityId);
      expect(beforeReplay?.connectionGeneration).toBe(kind === 'unknown' ? 1 : undefined);
      expect(await f.track(admit(physical))).toEqual({ ok: false, reason: 'rejected' });
      expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)).toEqual(beforeReplay);
      const fresh = await f.physical();
      expect(fresh).not.toBe(physical);
      expect(await f.track(admit(fresh))).toMatchObject({
        ok: true,
        role: 'authoritative',
        mayCarryWork: true,
        connectionGeneration: kind === 'unknown' ? 2 : 1,
      });
      expect(f.authority.mayCarryWork(physical)).toBe(false);
      expect(f.authority.mayCarryWork(fresh)).toBe(true);
    }
  );

  it('joins the physical close native acknowledgement before shutting down its worker', async () => {
    // Epoch retirement uses the installed deployment, not a synthetic credential-only identity.
    const f = await fixture({ useLayoutDeployment: true });
    const issued = await issue(f);
    const physical = await admitted(f, issued.secret);
    await upsertTarget(f, {
      targetId: identityId,
      identityId,
      deploymentId: f.config.deploymentId,
      connectionGeneration: 1,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
      observedAt: new Date().toISOString(),
    });
    armTargetAck(f, 'close');
    const close = await held(f, () =>
      Promise.resolve(f.authority.closePhysicalConnection(physical))
    );
    expect(f.authority.mayCarryWork(physical)).toBe(false);
    expect(f.authority.authoritativeGeneration(identityId)).toBeNull();
    expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)).toMatchObject({
      connectionGeneration: 1,
      ready: false,
    });
    const posted = vi.spyOn(interception.workers.at(-1)!, 'postMessage');
    const completions: string[] = [];
    void close.result.then(() => completions.push('close'));
    let stopped = false;
    // Match the process shutdown in index.ts: drain the authority's bound physical
    // closes before handing shutdown to the writer. This must join the original close.
    const shutdown = f
      .track(
        f.authority.closeAllPhysicalConnections().then(() => shutdownControlStoreWorkerClient())
      )
      .then(() => {
        stopped = true;
        completions.push('shutdown');
      });
    // The accepted close producer must join before shutdown is posted, not merely before its reply.
    expect(
      posted.mock.calls.some(
        ([message]) => observedWorkerCommand(message)?.operation === 'shutdown'
      )
    ).toBe(false);
    expect(close.settled()).toBe(false);
    expect(stopped).toBe(false);
    release(f.gate);
    expect(await close.result).toMatchObject({
      ok: true,
      value: {
        identityId,
        closedGeneration: 1,
        authoritativeGeneration: null,
      },
    });
    await shutdown;
    expect(stopped).toBe(true);
    expect(completions).toEqual(['close', 'shutdown']);
    expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)).toMatchObject({
      connectionGeneration: 1,
      ready: false,
    });
  });

  it('issues NanoHost transport credentials with Main Core mutations denied', async () => {
    const f = await fixture({ enrolled: false });
    const enrolled = await f.op('nanohost.enroll', { targetSlot: 'A', expiresAt });
    expect(getNanoHostTransportTokenRecord(f.nativeDb, enrolled.record.tokenId)).toEqual(
      enrolled.record
    );
    const oldSecret = slotSecret(f, 'A');
    expect((await verifyNanoHostTransportTokenRecord(f.storage.value, oldSecret))?.tokenId).toBe(
      enrolled.record.tokenId
    );
    const rotated = await f.op('nanohost.token-rotate', {
      tokenId: enrolled.record.tokenId,
      overlapSeconds: 3600,
    });
    expect(rotated.rotatedRecord.status).toBe('rotated');
    const aborted = await f.op('nanohost.token-rotation-abort', {
      tokenId: rotated.record.tokenId,
    });
    expect(aborted.predecessor.status).toBe('active');
    expect(aborted.successor.status).toBe('revoked');
    expect(slotPresent(f, 'A')).toBe(true);
    expect(slotPresent(f, 'B')).toBe(false);
    await completeNanoHostTransportTokenCutover(f.storage.value, enrolled.record.tokenId, {
      now: clock,
    });
    expect((await verifyNanoHostTransportTokenRecord(f.storage.value, oldSecret)) === null).toBe(
      true
    );
    await f.op('credential.revoke', { kind: 'nanohost-transport', id: enrolled.record.tokenId });
    const next = await issueSlot(f);
    const foreign = await foreignAuthority(f);
    const decommissioned = await f.op('nanohost.decommission', {});
    expect(decommissioned.revokedTokenCount).toBe(1);
    expect(getNanoHostTransportTokenRecord(f.nativeDb, next.record.tokenId)?.status).toBe(
      'revoked'
    );
    expect(f.authority.mayCarryWork(foreign.physical)).toBe(true);
    expect(getNanoHostTransportTokenRecord(f.nativeDb, foreign.token.tokenId)?.status).toBe(
      'active'
    );
    expect(slotPresent(f, 'A')).toBe(false);
    expect(slotPresent(f, 'B')).toBe(false);
    expect(audits(f)).toBe(5);
    expect(JSON.stringify(enrolled).includes(oldSecret)).toBe(false);
    expect(f.db.sqlite.prepare('SELECT COUNT(*) FROM idempotency_requests').pluck().get()).toBe(0);
  });

  it.each(['enroll', 'rotate', 'abort', 'decommission'] as const)(
    'rolls back the entire %s tuple on a real later SQL fault',
    async (kind) => {
      const f = await fixture({ enrolled: kind !== 'enroll' });
      let action: () => Promise<unknown>;
      if (kind === 'enroll') {
        fault(f, 'nanohost_transport_tokens', 'INSERT');
        action = () => f.op('nanohost.enroll', { targetSlot: 'A', expiresAt });
      } else if (kind === 'rotate') {
        const first = await issueSlot(f);
        fault(f, 'nanohost_transport_tokens', 'INSERT');
        action = () =>
          f.op('nanohost.token-rotate', { tokenId: first.record.tokenId, overlapSeconds: 3600 });
      } else if (kind === 'abort') {
        const { first, rotated } = await rotation(f);
        fault(
          f,
          'nanohost_transport_tokens',
          'UPDATE',
          `WHEN NEW.token_id = '${first.record.tokenId}' AND NEW.status = 'active'`
        );
        action = () => f.op('nanohost.token-rotation-abort', { tokenId: rotated.record.tokenId });
      } else {
        await rotation(f);
        fault(f, 'nanohost_integration_identities', 'UPDATE');
        action = () => f.op('nanohost.decommission', {});
      }
      const before = {
        tokens: tokens(f),
        identities: identities(f),
        audits: audits(f),
      };
      await failed(action());
      expect(tokens(f)).toEqual(before.tokens);
      expect(identities(f)).toEqual(before.identities);
      expect(audits(f)).toBe(before.audits);
      expect(slotPresent(f, 'A')).toBe(kind !== 'enroll');
      expect(slotPresent(f, 'B')).toBe(kind === 'abort' || kind === 'decommission');
    }
  );

  it.each(['enroll', 'issue', 'verify', 'revoke', 'rotate', 'abort', 'decommission'] as const)(
    'holds %s success and its later effects behind the real FULL COMMIT',
    async (kind) => {
      const f = await fixture({ enrolled: kind !== 'enroll', useLayoutDeployment: true });
      let action: () => Promise<unknown>;
      let live: object | undefined;
      let predecessor: string | undefined;
      let successor: string | undefined;
      if (kind === 'enroll' || kind === 'issue') {
        action = () =>
          f.op(kind === 'enroll' ? 'nanohost.enroll' : 'nanohost.token-issue', {
            targetSlot: 'A',
            expiresAt,
          });
      } else if (kind === 'abort') {
        const pair = await rotation(f);
        predecessor = pair.first.record.tokenId;
        successor = pair.rotated.record.tokenId;
        live = await admitted(f, slotSecret(f, 'A'));
        action = () => f.op('nanohost.token-rotation-abort', { tokenId: successor! });
      } else {
        const first = await issueSlot(f);
        predecessor = first.record.tokenId;
        if (kind === 'decommission')
          await f.op('nanohost.token-rotate', {
            tokenId: first.record.tokenId,
            overlapSeconds: 3600,
          });
        const secret = slotSecret(f, 'A');
        live = kind === 'verify' ? await f.physical() : await admitted(f, secret);
        action =
          kind === 'verify'
            ? () =>
                admitNativeNanoHostTransportConnection(f.storage.value, f.authority, {
                  secret,
                  physicalConnection: live!,
                  transportRevision: String(transportRevision),
                })
            : kind === 'revoke'
              ? () => f.op('credential.revoke', { kind: 'nanohost-transport', id: predecessor! })
              : kind === 'rotate'
                ? () =>
                    f.op('nanohost.token-rotate', { tokenId: predecessor!, overlapSeconds: 3600 })
                : () => f.op('nanohost.decommission', {});
      }
      const beforeAudit = audits(f);
      const discard = vi.spyOn(f.authority, 'discardPendingSuccessor');
      if (kind === 'decommission') {
        // Main row-6 owner remains separate. This real refusal occurs after process fencing.
        f.nativeSql(
          `CREATE TRIGGER readiness_refusal BEFORE UPDATE ON nanohost_runtime_targets BEGIN SELECT RAISE(ABORT, 'synthetic readiness refusal'); END`
        ).run();
      }
      armFullCommit(f);
      const pending = await held(f, action);
      expect(Atomics.load(f.gate, 5)).toBe(2);
      expect(audits(f)).toBe(beforeAudit);
      if (kind === 'enroll') {
        expect(count(f)).toBe(0);
        expect(slotPresent(f, 'A')).toBe(true);
      }
      if (kind === 'issue') expect(slotPresent(f, 'A')).toBe(false);
      if (kind === 'verify') expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)).toBeNull();
      if (kind === 'rotate') expect(slotPresent(f, 'B')).toBe(false);
      if (kind === 'revoke' || kind === 'decommission')
        expect(f.authority.mayCarryWork(live!)).toBe(true);
      if (kind === 'abort') {
        expect(slotPresent(f, 'B')).toBe(true);
        // Original clear-before-discard suffix must stop on this real clear failure.
        rmSync(f.slots.B.secretPath);
        mkdirSync(f.slots.B.secretPath);
        writeFileSync(join(f.slots.B.secretPath, 'child'), 'inert');
      }
      release(f.gate);
      const outcome = await pending.result;
      expect(outcome.ok).toBe(kind !== 'abort' && kind !== 'decommission');
      if (kind === 'abort') {
        expect(getNanoHostTransportTokenRecord(f.nativeDb, predecessor!)?.status).toBe('active');
        expect(getNanoHostTransportTokenRecord(f.nativeDb, successor!)?.status).toBe('revoked');
        expect(f.authority.mayCarryWork(live!)).toBe(true);
        expect(discard).not.toHaveBeenCalled();
      }
      if (kind === 'decommission') {
        expect(f.authority.mayCarryWork(live!)).toBe(false);
        expect(slotPresent(f, 'A')).toBe(true);
        expect(slotPresent(f, 'B')).toBe(true);
        expect(audits(f)).toBe(beforeAudit);
      }
    }
  );

  it.each(['identity binding', 'verification revocation', 'verification deadlines'] as const)(
    'rechecks %s after the actual native wait',
    async (scenario) => {
      const f = await fixture();
      const transport = await issue(f);
      const beforeAudit = audits(f);
      const action = scenario.startsWith('verification')
        ? () => verifyNanoHostTransportTokenRecord(f.storage.value, transport.secret)
        : () => f.op('nanohost.token-issue', { targetSlot: 'A', expiresAt });
      arm(f, 3);
      const pending = await held(f, action);
      if (scenario === 'identity binding')
        f.nativeSql(
          "UPDATE nanohost_integration_identities SET status = 'decommissioned' WHERE identity_id = ?"
        ).run(identityId);
      if (scenario === 'verification revocation')
        f.nativeSql(
          "UPDATE nanohost_transport_tokens SET status = 'revoked' WHERE token_id = ?"
        ).run(transport.tokenId);
      if (scenario === 'verification deadlines')
        f.nativeSql('UPDATE nanohost_transport_tokens SET expires_at = ? WHERE token_id = ?').run(
          new Date(Date.now() - 1).toISOString(),
          transport.tokenId
        );
      release(f.gate);
      const outcome = await pending.result;
      if (scenario.startsWith('verification')) {
        expect(outcome.ok && outcome.value === null).toBe(true);
        expect(
          getNanoHostTransportTokenRecord(f.nativeDb, transport.tokenId)?.lastUsedAt
        ).toBeNull();
        if (scenario === 'verification deadlines') {
          f.nativeSql(
            "UPDATE nanohost_transport_tokens SET expires_at = ?, status = 'rotated', rotation_overlap_expires_at = ? WHERE token_id = ?"
          ).run(expiresAt, expiresAt, transport.tokenId);
          arm(f, 3);
          const overlap = await held(f, () =>
            verifyNanoHostTransportTokenRecord(f.storage.value, transport.secret)
          );
          f.nativeSql(
            'UPDATE nanohost_transport_tokens SET rotation_overlap_expires_at = ? WHERE token_id = ?'
          ).run(new Date(Date.now() - 1).toISOString(), transport.tokenId);
          release(f.gate);
          const expiredOverlap = await overlap.result;
          expect(expiredOverlap.ok && expiredOverlap.value === null).toBe(true);
          expect(
            getNanoHostTransportTokenRecord(f.nativeDb, transport.tokenId)?.lastUsedAt
          ).toBeNull();
        }
      } else {
        expect(outcome.ok).toBe(false);
        expect(audits(f)).toBe(beforeAudit);
        expect(slotPresent(f, 'B')).toBe(false);
        expect(count(f)).toBe(1);
      }
    }
  );

  it.each([
    'revoked Token',
    'decommissioned identity',
    'closed physical connection',
    'already admitted connection',
    'wrong revision',
    'restart-required authority',
  ] as const)(
    'refuses %s after verification commits and before new work authority',
    async (scenario) => {
      const f = await fixture({ useLayoutDeployment: true });
      const token = await issue(f);
      const physical = await f.physical();
      const authority = f.authority;
      let reload: (() => void) | undefined;
      if (scenario === 'restart-required authority') {
        const configPath = join(f.root, 'config', 'server.jsonc');
        mkdirSync(join(f.root, 'config'), { recursive: true });
        const config = { schemaVersion: 1, nanohost: f.config };
        writeFileSync(configPath, JSON.stringify(config));
        const manager = createRuntimeConfigManager({ dataRoot: f.root });
        // Use the real App-owned restart latch and its wrapped authority, never a replacement admit.
        createApp({
          coreDb: f.db,
          dataRoot: f.root,
          mode: 'server',
          runtimeConfigManager: manager,
          nanohostTransportSessionAuthority: authority,
        });
        reload = async () => {
          writeFileSync(
            configPath,
            JSON.stringify({
              ...config,
              nanohost: { ...f.config, bind: { ...f.config.bind, port: 4319 } },
            })
          );
          const result = await manager.reload({ mode: 'safe', dryRun: false });
          expect(
            result.plan.requiresRestart.some((change) => change.path.startsWith('nanohost.'))
          ).toBe(true);
        };
      }
      const verifyAcknowledged = Promise.withResolvers<void>();
      const releaseAdmission = Promise.withResolvers<void>();
      const contested = scenario === 'already admitted connection';
      const original = f.storage.value;
      const selected = contested
        ? {
            ...original,
            owner: {
              ...original.owner,
              async transport(input: Parameters<typeof original.owner.transport>[0]) {
                const result = await original.owner.transport(input);
                if (input.kind === 'verify') {
                  verifyAcknowledged.resolve();
                  await releaseAdmission.promise;
                }
                return result;
              },
            },
          }
        : original;
      const begin = () =>
        admitNativeNanoHostTransportConnection(selected, authority, {
          secret: token.secret,
          physicalConnection: physical,
          transportRevision:
            scenario === 'wrong revision'
              ? 'unsupported-native-revision'
              : String(transportRevision),
          source: 'first-admission',
        });
      if (!contested) arm(f, 2);
      let settled = false;
      const pending = contested
        ? {
            result: begin().then((value) => {
              settled = true;
              return { ok: true as const, value };
            }),
            settled: () => settled,
          }
        : await held(f, begin);
      try {
        if (contested) await verifyAcknowledged.promise;
        expect(
          getNanoHostTransportTokenRecord(f.nativeDb, token.tokenId)?.lastUsedAt
        ).not.toBeNull();
        if (scenario === 'revoked Token')
          f.nativeSql(
            "UPDATE nanohost_transport_tokens SET status = 'revoked' WHERE token_id = ?"
          ).run(token.tokenId);
        if (scenario === 'decommissioned identity')
          f.nativeSql(
            "UPDATE nanohost_integration_identities SET status = 'decommissioned' WHERE identity_id = ?"
          ).run(identityId);
        if (scenario === 'closed physical connection') {
          const closed = once(physical as import('node:events').EventEmitter, 'close');
          (physical as { destroy(): void }).destroy();
          await closed;
        }
        if (scenario === 'already admitted connection') {
          expect(getNanoHostTransportTokenRecord(f.nativeDb, token.tokenId)?.lastUsedSource).toBe(
            'first-admission'
          );
          expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)).toBeNull();
          const second = await admitNativeNanoHostTransportConnection(f.storage.value, authority, {
            secret: token.secret,
            physicalConnection: physical,
            transportRevision: String(transportRevision),
            source: 'second-admission',
          });
          expect(second).toMatchObject({
            ok: true,
            connectionGeneration: 1,
            role: 'authoritative',
            mayCarryWork: true,
          });
          expect(pending.settled()).toBe(false);
          expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)).toMatchObject({
            connectionGeneration: 1,
          });
          expect(getNanoHostTransportTokenRecord(f.nativeDb, token.tokenId)?.lastUsedSource).toBe(
            'second-admission'
          );
        }
        await reload?.();
        releaseAdmission.resolve();
        release(f.gate);
        const outcome = await pending.result;
        expect(outcome.ok && !(outcome.value as { ok: boolean }).ok).toBe(true);
        if (scenario === 'already admitted connection') {
          expect(outcome.ok && outcome.value).toMatchObject({ ok: false, reason: 'rejected' });
          expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)).toMatchObject({
            connectionGeneration: 1,
          });
          expect(authority.authoritativeGeneration(identityId)).toBe(1);
          expect(authority.mayCarryWork(physical)).toBe(true);
          expect(getNanoHostTransportTokenRecord(f.nativeDb, token.tokenId)?.lastUsedSource).toBe(
            'second-admission'
          );
        } else if (scenario === 'restart-required authority')
          expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)).toMatchObject({
            connectionGeneration: 1,
            ready: false,
          });
        else expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)).toBeNull();
        expect(authority.connectionGeneration(physical)).toBe(
          scenario === 'already admitted connection' ? 1 : null
        );
      } finally {
        releaseAdmission.resolve();
      }
    }
  );

  it.each(['enroll', 'issue', 'rotate'] as const)(
    'keeps the actual %s commit unknown after its ACK is lost',
    async (kind) => {
      const f = await fixture({ enrolled: kind !== 'enroll' });
      const first = kind === 'rotate' ? await issueSlot(f) : undefined;
      const before = { audit: audits(f), count: count(f) };
      const kill = armKill('nanohost-owner');
      const pending = (
        kind === 'rotate'
          ? f.op('nanohost.token-rotate', { tokenId: first!.record.tokenId, overlapSeconds: 3600 })
          : f.op(kind === 'enroll' ? 'nanohost.enroll' : 'nanohost.token-issue', {
              targetSlot: 'A',
              expiresAt,
            })
      ).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      );
      f.track(pending);
      try {
        expect(await within(kill.killed.then(() => 'lost' as const))).toBe('lost');
        const settled = await within(
          pending.then((value) => ({ kind: 'settled' as const, value }))
        );
        expect(settled).not.toBe('waiting');
        if (settled === 'waiting') return;
        expect(settled.value.ok).toBe(false);
        expect(count(f)).toBe(before.count + 1);
        expect(audits(f)).toBe(before.audit);
        expect(slotPresent(f, 'A')).toBe(kind !== 'issue');
        expect(slotPresent(f, 'B')).toBe(false);
        if (first)
          expect(getNanoHostTransportTokenRecord(f.nativeDb, first.record.tokenId)?.status).toBe(
            'rotated'
          );
      } finally {
        kill.disarm();
      }
    }
  );

  it.each(['lifecycle', 'decommission'] as const)(
    'retains completed stages when the separate %s Audit insert refuses',
    async (kind) => {
      const f = await fixture();
      let live: object | undefined;
      if (kind === 'decommission') {
        await rotation(f);
        live = await admitted(f, slotSecret(f, 'A'));
      }
      const beforeAudit = audits(f);
      fault(f, 'audit_events', 'INSERT');
      await failed(
        kind === 'lifecycle'
          ? f.op('nanohost.token-issue', { targetSlot: 'A', expiresAt })
          : f.op('nanohost.decommission', {})
      );
      expect(audits(f)).toBe(beforeAudit);
      expect(identities(f)).toMatchObject([
        { status: kind === 'lifecycle' ? 'active' : 'decommissioned' },
      ]);
      expect(slotPresent(f, 'A')).toBe(kind === 'lifecycle');
      if (kind === 'lifecycle')
        expect(f.nativeSql('SELECT status FROM nanohost_transport_tokens').pluck().get()).toBe(
          'active'
        );
      if (live) expect(f.authority.mayCarryWork(live)).toBe(false);
    }
  );

  it('returns the exact complete committed row when retained state changes before its ACK', async () => {
    const f = await fixture();
    const pause = armPause('after-commit-before-reply', 'nanohost-owner');
    const pending = issue(f).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error })
    );
    f.track(pending);
    try {
      expect(await within(pause.reached.then(() => 'held' as const))).toBe('held');
      const row = f.nativeSql('SELECT token_id FROM nanohost_transport_tokens').pluck().get() as
        | string
        | undefined;
      expect(row).toEqual(expect.any(String));
      if (!row) return;
      const committed = getNanoHostTransportTokenRecord(f.nativeDb, row);
      expect(committed).not.toBeNull();
      f.nativeSql(
        "UPDATE nanohost_transport_tokens SET status = 'revoked', last_used_source = 'later-observation' WHERE token_id = ?"
      ).run(row);
      pause.release();
      const outcome = await within(pending);
      expect(outcome).not.toBe('waiting');
      if (outcome === 'waiting') return;
      expect(outcome.ok).toBe(true);
      if (outcome.ok) expect(outcome.value.record).toEqual(committed);
      expect(getNanoHostTransportTokenRecord(f.nativeDb, row)?.status).toBe('revoked');
    } finally {
      pause.disarm();
    }
  });

  it('refuses a malformed closed family shape before native mutation or Main fallback', async () => {
    const f = await fixture();
    const before = f.commits();
    // Deliberately cross the actual typed client's runtime boundary with invalid owned input.
    await failed(
      f.client.nanoHostTransport(f.database, { kind: 'unrecognized-native-action' } as never)
    );
    expect(f.commits()).toBe(before);
    expect(count(f)).toBe(0);
  });

  it('clears only its enrollment slot after the admitted credential transaction rolls back', async () => {
    const f = await fixture({ enrolled: false });
    fault(f, 'nanohost_transport_tokens', 'INSERT');
    // The owner is already open. Hold the original enrollment just before its SQL runs,
    // then refuse the later Token insert inside the real identity-and-Token transaction.
    const pause = armPause('before-dequeue', 'nanohost-owner');
    const pending = f.op('nanohost.enroll', { targetSlot: 'A', expiresAt }).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error })
    );
    f.track(pending);
    try {
      expect(await within(pause.reached.then(() => 'held' as const))).toBe('held');
      expect(slotPresent(f, 'A')).toBe(true);
      expect(count(f)).toBe(0);
      expect(identities(f)).toEqual([]);
      expect(audits(f)).toBe(0);
      pause.release();
      const outcome = await within(pending);
      expect(outcome).not.toBe('waiting');
      if (outcome === 'waiting') return;
      expect(outcome).toMatchObject({
        ok: false,
        error: { code: 'nanohost_enroll_failed', status: 400 },
      });
    } finally {
      pause.disarm();
    }
    expect(count(f)).toBe(0);
    expect(identities(f)).toEqual([]);
    expect(audits(f)).toBe(0);
    expect(existsSync(f.slots.A.secretPath)).toBe(false);
    expect(existsSync(f.slots.A.companionPath)).toBe(false);
    expect(slotPresent(f, 'B')).toBe(false);
  });

  it('keeps live authority and readiness when revocation definitely rolls back', async () => {
    const f = await fixture();
    const issued = await issueSlot(f);
    const live = await admitted(f, slotSecret(f, 'A'));
    const before = {
      tokens: tokens(f),
      target: getNanoHostRuntimeTarget(f.nativeDb, identityId),
      audit: audits(f),
    };
    fault(f, 'nanohost_transport_tokens', 'UPDATE');
    await failed(
      f.op('credential.revoke', { kind: 'nanohost-transport', id: issued.record.tokenId })
    );
    expect(tokens(f)).toEqual(before.tokens);
    expect(f.authority.mayCarryWork(live)).toBe(true);
    expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)).toEqual(before.target);
    expect(audits(f)).toBe(before.audit);
    await expect(
      f.op('credential.revoke', { kind: 'nanohost-transport', id: allocateEntityId('nhtok') })
    ).rejects.toMatchObject({ code: 'nanohost_transport_token_not_found', status: 404 });
    expect(f.authority.mayCarryWork(live)).toBe(true);
  });

  it.each(['revoke', 'decommission'] as const)(
    'fences only its identity after unknown %s commit without claiming the SQL result',
    async (kind) => {
      const f = await fixture();
      const first = await issueSlot(f);
      if (kind === 'decommission')
        await f.op('nanohost.token-rotate', {
          tokenId: first.record.tokenId,
          overlapSeconds: 3600,
        });
      const live = await admitted(f, slotSecret(f, 'A'));
      const foreign = await foreignAuthority(f);
      const beforeAudit = audits(f);
      if (kind === 'revoke') fault(f, 'nanohost_runtime_targets', 'UPDATE');
      const owner = f.storage.value.owner;
      const administer = owner.administerTransport.bind(owner);
      let watching = false;
      const faults = Promise.withResolvers<{
        pause: WorkerPauseHandle;
        kill: PostCommitKillHandle;
      }>();
      vi.spyOn(owner, 'administerTransport').mockImplementation((input) => {
        if (!watching && (input.kind === 'revoke' || input.kind === 'decommission')) {
          watching = true;
          let armed = false;
          entryObservers.push(
            observeCoreWriteEntry((event) => {
              if (armed || !isOwnerPost(event) || event.originalKey.kind === 'transport-occurrence')
                return;
              armed = true;
              faults.resolve({
                pause: armPause('after-commit-before-reply', event.operation, event.originalKey),
                kill: armKill(event.operation, event.originalKey),
              });
            })
          );
        }
        return administer(input);
      });
      const pending = (
        kind === 'revoke'
          ? f.op('credential.revoke', { kind: 'nanohost-transport', id: first.record.tokenId })
          : f.op('nanohost.decommission', {})
      ).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      );
      f.track(pending);
      const armed = await within(faults.promise);
      expect(armed).not.toBe('waiting');
      if (armed === 'waiting') return;
      const { pause, kill } = armed;
      try {
        const held = await within(pause.reached);
        expect(held).not.toBe('waiting');
        if (held === 'waiting') return;
        expect(getNanoHostTransportTokenRecord(f.nativeDb, first.record.tokenId)?.status).toBe(
          'revoked'
        );
        expect(f.authority.mayCarryWork(live)).toBe(true);
        pause.release();
        const lost = await within(kill.killed);
        expect(lost).not.toBe('waiting');
        if (lost === 'waiting') return;
        expect(lost.hostIncarnation).toBe(held.hostIncarnation);
        expect(lost.commandId).toBe(held.commandId);
        const outcome = await pending;
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) {
          const causes: unknown[] = [];
          for (
            let cause: unknown = outcome.error;
            cause instanceof Error && !causes.includes(cause);
            cause = cause.cause
          )
            causes.push(cause);
          const unknownWorker = causes
            .filter(
              (cause): cause is ControlStoreWorkerError => cause instanceof ControlStoreWorkerError
            )
            .some((cause) => cause.commit === 'unknown');
          const lostAck = causes.some(
            (cause) =>
              cause instanceof NanoHostClassifiedWriteError &&
              cause.outcome.outcomeClass === 'unknown' &&
              cause.outcome.reason === 'lost-ack'
          );
          expect(unknownWorker || lostAck).toBe(true);
        }
      } finally {
        pause.disarm();
        kill.disarm();
      }
      expect(f.authority.mayCarryWork(live)).toBe(false);
      expect(f.authority.mayCarryWork(foreign.physical)).toBe(true);
      expect(getNanoHostTransportTokenRecord(f.nativeDb, foreign.token.tokenId)?.status).toBe(
        'active'
      );
      expect(slotPresent(f, 'A')).toBe(true);
      expect(audits(f)).toBe(beforeAudit);
      if (kind === 'decommission') {
        expect(slotPresent(f, 'B')).toBe(true);
        expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)?.ready).toBe(false);
      }
    }
  );

  it.each(['refused', 'unknown'] as const)(
    'preserves an incomplete %s issue compensation after a real sink failure',
    async (kind) => {
      const f = await fixture();
      blockSlot(f, 'A');
      if (kind === 'refused')
        fault(f, 'nanohost_transport_tokens', 'UPDATE', "WHEN NEW.status = 'revoked'");
      const armed = pauseOnOwnerPost(
        2,
        kind === 'refused' ? 'before-dequeue' : 'after-commit-before-reply',
        kind === 'unknown'
      );
      const pending = f.op('nanohost.token-issue', { targetSlot: 'A', expiresAt }).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      );
      f.track(pending);
      const gates = await within(armed);
      expect(gates).not.toBe('waiting');
      if (gates === 'waiting') return;
      const { pause, kill } = gates;
      try {
        const held = await within(pause.reached);
        expect(held).not.toBe('waiting');
        if (held === 'waiting') return;
        expect(held.operation).toBe('nanohost-owner');
        expect(count(f)).toBe(1);
        // Original compensation must not acquire a new administrator gate.
        f.fixtureSql("UPDATE openkit_access_tokens SET status = 'revoked' WHERE token_id = ?").run(
          f.admin.tokenId
        );
        if (kind === 'unknown' && kill) {
          try {
            pause.release();
            const lost = await within(kill.killed);
            expect(lost).not.toBe('waiting');
            if (lost !== 'waiting') {
              expect(lost.hostIncarnation).toBe(held.hostIncarnation);
              expect(lost.commandId).toBe(held.commandId);
            }
          } finally {
            kill.disarm();
          }
        } else pause.release();
        const outcome = await within(pending);
        expect(outcome).not.toBe('waiting');
        if (outcome === 'waiting') return;
        expect(outcome.ok).toBe(false);
      } finally {
        pause.disarm();
      }
      expect(count(f)).toBe(1);
      expect(f.nativeSql('SELECT status FROM nanohost_transport_tokens').pluck().get()).toBe(
        kind === 'refused' ? 'active' : 'revoked'
      );
      expect(audits(f)).toBe(0);
      expect(f.authority.authoritativeGeneration(identityId)).toBeNull();
      expect(existsSync(f.slots.A.secretPath)).toBe(true);
    }
  );

  it.each(['refused', 'unknown'] as const)(
    'preserves the original suffix after %s rotation-abort compensation',
    async (kind) => {
      const f = await fixture();
      const first = await issueSlot(f);
      const live = await admitted(f, slotSecret(f, 'A'));
      const before = { audit: audits(f) };
      const discard = vi.spyOn(f.authority, 'discardPendingSuccessor');
      blockSlot(f, 'B');
      if (kind === 'refused')
        fault(
          f,
          'nanohost_transport_tokens',
          'UPDATE',
          `WHEN NEW.token_id = '${first.record.tokenId}' AND NEW.status = 'active'`
        );
      const armed = pauseOnOwnerPost(
        2,
        kind === 'refused' ? 'before-dequeue' : 'after-commit-before-reply',
        kind === 'unknown'
      );
      const pending = f
        .op('nanohost.token-rotate', { tokenId: first.record.tokenId, overlapSeconds: 3600 })
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error })
        );
      f.track(pending);
      const gates = await within(armed);
      expect(gates).not.toBe('waiting');
      if (gates === 'waiting') return;
      const { pause, kill } = gates;
      try {
        const held = await within(pause.reached);
        expect(held).not.toBe('waiting');
        if (held === 'waiting') return;
        expect(held.operation).toBe('nanohost-owner');
        expect(count(f)).toBe(2);
        expect(f.authority.mayCarryWork(live)).toBe(true);
        f.fixtureSql("UPDATE openkit_access_tokens SET status = 'revoked' WHERE token_id = ?").run(
          f.admin.tokenId
        );
        if (kind === 'unknown' && kill) {
          try {
            pause.release();
            const lost = await within(kill.killed);
            expect(lost).not.toBe('waiting');
            if (lost !== 'waiting') {
              expect(lost.hostIncarnation).toBe(held.hostIncarnation);
              expect(lost.commandId).toBe(held.commandId);
            }
          } finally {
            kill.disarm();
          }
        } else pause.release();
        const outcome = await within(pending);
        expect(outcome).not.toBe('waiting');
        if (outcome === 'waiting') return;
        expect(outcome.ok).toBe(false);
      } finally {
        pause.disarm();
      }
      expect(getNanoHostTransportTokenRecord(f.nativeDb, first.record.tokenId)?.status).toBe(
        kind === 'refused' ? 'rotated' : 'active'
      );
      expect(
        f
          .nativeSql('SELECT status FROM nanohost_transport_tokens WHERE predecessor_token_id = ?')
          .pluck()
          .get(first.record.tokenId)
      ).toBe(kind === 'refused' ? 'active' : 'revoked');
      expect(f.authority.mayCarryWork(live)).toBe(true);
      expect(discard).toHaveBeenCalledTimes(kind === 'refused' ? 0 : 1);
      if (kind === 'unknown') expect(discard).toHaveBeenCalledWith(identityId);
      expect(existsSync(f.slots.B.secretPath)).toBe(true);
      expect(slotPresent(f, 'A')).toBe(true);
      expect(audits(f)).toBe(before.audit);
    }
  );

  it('keeps an explicitly revoked predecessor revoked when a late sink failure aborts rotation', async () => {
    const f = await fixture({ useLayoutDeployment: true });
    const first = await issueSlot(f);
    const oldSecret = slotSecret(f, 'A');
    const live = await admitted(f, oldSecret);
    const beforeAudit = audits(f);
    blockSlot(f, 'B');
    const releaseDelivery = Promise.withResolvers<void>();
    const acknowledged = Promise.withResolvers<void>();
    const owner = f.storage.value.owner;
    const administer = owner.administerTransport.bind(owner);
    vi.spyOn(owner, 'administerTransport').mockImplementation(async (input) => {
      const original = await administer(input);
      if (input.kind === 'rotate') {
        // Core authority is released after the genuine rotation ACK; pause only the
        // handler's delivery continuation, not the owner that must admit the revoke.
        acknowledged.resolve();
        await releaseDelivery.promise;
      }
      return original;
    });
    let settled = false;
    const pending = f
      .op('nanohost.token-rotate', {
        tokenId: first.record.tokenId,
        overlapSeconds: 3600,
      })
      .then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error })
      )
      .finally(() => {
        settled = true;
      });
    try {
      expect(await Promise.race([acknowledged.promise.then(() => 'ack'), pending])).toBe('ack');
      expect(getNanoHostTransportTokenRecord(f.nativeDb, first.record.tokenId)?.status).toBe(
        'rotated'
      );
      const successorId = f
        .nativeSql('SELECT token_id FROM nanohost_transport_tokens WHERE predecessor_token_id = ?')
        .pluck()
        .get(first.record.tokenId) as string;
      expect(getNanoHostTransportTokenRecord(f.nativeDb, successorId)?.status).toBe('active');
      const revoked = await f.op('credential.revoke', {
        kind: 'nanohost-transport',
        id: first.record.tokenId,
      });
      expect(revoked.status).toBe('revoked');
      const revokedAt = getNanoHostTransportTokenRecord(
        f.nativeDb,
        first.record.tokenId
      )?.revokedAt;
      expect(revokedAt).not.toBeNull();
      expect(settled).toBe(false);
      expect(f.authority.mayCarryWork(live)).toBe(false);
      expect(audits(f)).toBe(beforeAudit + 1);
      releaseDelivery.resolve();
      const outcome = await pending;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok)
        expect(outcome.error).toMatchObject({
          code: 'nanohost_transport_rotate_failed',
          status: 400,
        });
      expect(getNanoHostTransportTokenRecord(f.nativeDb, first.record.tokenId)?.status).toBe(
        'revoked'
      );
      expect(getNanoHostTransportTokenRecord(f.nativeDb, first.record.tokenId)?.revokedAt).toBe(
        revokedAt
      );
      expect(getNanoHostTransportTokenRecord(f.nativeDb, successorId)?.status).toBe('revoked');
      expect(
        f
          .nativeSql(
            "SELECT count(*) FROM nanohost_transport_tokens WHERE status IN ('active', 'rotated')"
          )
          .pluck()
          .get()
      ).toBe(0);
      expect(await verifyNanoHostTransportTokenRecord(f.storage.value, oldSecret)).toBeNull();
      expect(f.authority.mayCarryWork(live)).toBe(false);
      expect(f.authority.authoritativeGeneration(identityId)).toBeNull();
      expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)?.ready).toBe(false);
      expect(
        f.db.sqlite
          .prepare(
            "SELECT action, outcome FROM audit_events WHERE action = 'nanohost.transport.revoke'"
          )
          .all()
      ).toEqual([{ action: 'nanohost.transport.revoke', outcome: 'succeeded' }]);
      const failedAudits = f.db.sqlite
        .prepare(
          "SELECT action, outcome, error_code, summary FROM audit_events WHERE action = 'nanohost.transport.rotate'"
        )
        .all() as Array<{ action: string; outcome: string; error_code: string; summary: string }>;
      expect(failedAudits).toHaveLength(1);
      expect(failedAudits[0]).toMatchObject({
        action: 'nanohost.transport.rotate',
        outcome: 'failed',
        error_code: 'nanohost_transport_rotate_failed',
      });
      expect(failedAudits[0]!.summary).toContain(first.record.tokenId);
      expect(failedAudits[0]!.summary).toContain(successorId);
      expect(failedAudits[0]!.summary.match(/\brevoked\b/gu)).toHaveLength(2);
      expect(JSON.stringify(failedAudits).includes(oldSecret)).toBe(false);
      for (const sink of Object.values(f.slots)) {
        expect(JSON.stringify(failedAudits).includes(sink.secretPath)).toBe(false);
        expect(JSON.stringify(failedAudits).includes(sink.companionPath)).toBe(false);
      }
      expect(
        f.db.sqlite
          .prepare(
            "SELECT count(*) FROM audit_events WHERE action = 'nanohost.transport.rotate' AND outcome = 'succeeded'"
          )
          .pluck()
          .get()
      ).toBe(0);
      expect(audits(f)).toBe(beforeAudit + 2);
    } finally {
      releaseDelivery.resolve();
    }
  });

  it('preserves a fresh enrollment slot while earlier decommission cleanup is pending', async () => {
    const f = await fixture({ useLayoutDeployment: true });
    const original = await issueSlot(f);
    const live = await admitted(f, slotSecret(f, 'A'));
    const beforeAudit = audits(f);
    expect(slotPresent(f, 'B')).toBe(false);
    expect(f.authority.mayCarryWork(live)).toBe(true);
    const finishing = Promise.withResolvers<void>();
    const acknowledged = Promise.withResolvers<void>();
    const storage = f.storage.value;
    const v2 = storage.v2;
    expect(v2).toBeDefined();
    if (!v2) return;
    const submitClose = v2.submitTargetClose.bind(v2);
    const heldClose = {
      ...v2,
      submitTargetClose: async (input: Parameters<typeof v2.submitTargetClose>[0]) => {
        const outcome = await submitClose(input);
        if (outcome.ok) {
          // Hold the caller after the durable fence, before decommission may clear slots.
          acknowledged.resolve();
          await finishing.promise;
        }
        return outcome;
      },
    };
    (storage as { v2?: typeof v2 }).v2 = heldClose;
    let decommissionSettled = false;
    const decommission = f
      .op('nanohost.decommission', {})
      .then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error })
      )
      .finally(() => {
        decommissionSettled = true;
      });
    try {
      expect(await Promise.race([acknowledged.promise.then(() => 'ack'), decommission])).toBe(
        'ack'
      );
      expect(getNanoHostTransportTokenRecord(f.nativeDb, original.record.tokenId)?.status).toBe(
        'revoked'
      );
      expect(identities(f)).toMatchObject([{ status: 'decommissioned' }]);
      expect(slotPresent(f, 'A')).toBe(true);
      expect(f.authority.mayCarryWork(live)).toBe(false);
      armFullCommit(f);
      const enrollment = await held(f, () =>
        f.op('nanohost.enroll', { targetSlot: 'B', expiresAt })
      );
      expect(enrollment.settled()).toBe(false);
      expect(decommissionSettled).toBe(false);
      expect(slotPresent(f, 'B')).toBe(true);
      const freshId = readNanoHostCredentialSlotTokenId(f.slots.B)!;
      const freshSecret = readFileSync(f.slots.B.secretPath);
      const freshCompanion = readFileSync(f.slots.B.companionPath);
      expect(freshId).not.toBe(original.record.tokenId);
      expect(getNanoHostTransportTokenRecord(f.nativeDb, freshId)).toBeNull();
      release(f.gate);
      const freshOutcome = await enrollment.result;
      expect(freshOutcome).toMatchObject({ ok: true, value: { record: { tokenId: freshId } } });
      expect(decommissionSettled).toBe(false);
      finishing.resolve();
      expect(await decommission).toMatchObject({
        ok: false,
        error: { message: 'NanoHost credential slot changed before decommission cleanup.' },
      });
      expect(slotPresent(f, 'A')).toBe(false);
      expect(slotPresent(f, 'B')).toBe(true);
      expect(readFileSync(f.slots.B.secretPath).equals(freshSecret)).toBe(true);
      expect(readFileSync(f.slots.B.companionPath).equals(freshCompanion)).toBe(true);
      expect(getNanoHostTransportTokenRecord(f.nativeDb, original.record.tokenId)?.status).toBe(
        'revoked'
      );
      expect(getNanoHostTransportTokenRecord(f.nativeDb, freshId)?.status).toBe('active');
      expect(identities(f)).toMatchObject([{ status: 'active' }]);
      expect(f.authority.mayCarryWork(live)).toBe(false);
      expect(
        f.db.sqlite
          .prepare(
            "SELECT count(*) FROM audit_events WHERE action = 'nanohost.transport.decommission'"
          )
          .pluck()
          .get()
      ).toBe(0);
      expect(
        f.db.sqlite
          .prepare(
            "SELECT count(*) FROM audit_events WHERE action = 'nanohost.transport.enroll' AND outcome = 'succeeded'"
          )
          .pluck()
          .get()
      ).toBe(1);
      expect(audits(f)).toBe(beforeAudit + 1);
    } finally {
      (storage as { v2?: typeof v2 }).v2 = v2;
      finishing.resolve();
    }
  });

  it('keeps the acknowledged rotation when its real optional session-authority branch is absent', async () => {
    const f = await fixture({ authority: false });
    const first = await issueSlot(f);
    blockSlot(f, 'B');
    const beforeAudit = audits(f);
    await failed(
      f.op('nanohost.token-rotate', { tokenId: first.record.tokenId, overlapSeconds: 3600 })
    );
    expect(count(f)).toBe(2);
    expect(getNanoHostTransportTokenRecord(f.nativeDb, first.record.tokenId)?.status).toBe(
      'rotated'
    );
    expect(
      f
        .nativeSql('SELECT status FROM nanohost_transport_tokens WHERE predecessor_token_id = ?')
        .pluck()
        .get(first.record.tokenId)
    ).toBe('active');
    expect(audits(f)).toBe(beforeAudit);
    expect(slotPresent(f, 'A')).toBe(true);
  });

  it.each(['enroll', 'decommission'] as const)(
    'does not undo %s when its later Audit commit ACK is lost',
    async (kind) => {
      const f = await fixture({ enrolled: kind === 'decommission', useLayoutDeployment: true });
      let live: object | undefined;
      if (kind === 'decommission') {
        await rotation(f);
        live = await admitted(f, slotSecret(f, 'A'));
      }
      const before = { audit: audits(f) };
      let kill: PostCommitKillHandle;
      try {
        kill = getCoreWriteTestSeams().armKillAfterCommitBeforeReply({
          operation: 'nanohost-transport',
        });
      } catch (error) {
        if (error instanceof CoreWriteTestSeamNotBoundError) {
          expect.fail(`${error.ownerLane}: ${error.seamName} did not arm (${error.code})`);
        }
        throw error;
      }
      const pending = (
        kind === 'enroll'
          ? f.op('nanohost.enroll', { targetSlot: 'A', expiresAt })
          : f.op('nanohost.decommission', {})
      ).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      );
      f.track(pending);
      try {
        const lost = await Promise.race([
          kill.killed.then(() => 'lost' as const),
          new Promise<'waiting'>((resolve) => {
            setTimeout(() => resolve('waiting'), 8_000);
          }),
        ]);
        expect(lost).toBe('lost');
        const settled = await Promise.race([
          pending.then((value) => ({ kind: 'settled' as const, value })),
          new Promise<{ kind: 'waiting' }>((resolve) => {
            setTimeout(() => resolve({ kind: 'waiting' }), 8_000);
          }),
        ]);
        expect(settled.kind).toBe('settled');
        if (settled.kind !== 'settled') return;
        expect(settled.value.ok).toBe(false);
        expect(audits(f)).toBe(before.audit + 1);
        if (live) expect(f.authority.mayCarryWork(live)).toBe(false);
        expect(identities(f)).toMatchObject([
          { status: kind === 'enroll' ? 'active' : 'decommissioned' },
        ]);
        expect(slotPresent(f, 'A')).toBe(kind === 'enroll');
        expect(slotPresent(f, 'B')).toBe(false);
      } finally {
        kill.disarm();
      }
    }
  );
});

type DisconnectedAllocation = Awaited<
  ReturnType<NonNullable<AdmittedNanoHostTransportStorage['owner']['allocateTransportConnection']>>
>;

/** Holds delivery of the original committed allocation and its next successful Native close ACK. */
async function disconnectedAllocation(
  observeAllocation?: (allocation: DisconnectedAllocation) => Promise<DisconnectedAllocation>,
  beforeAdmit?: (f: Fixture) => void
) {
  const f = await fixture({ useLayoutDeployment: true });
  const issued = await issue(f);
  const physical = await f.physical();
  const writer = getControlStoreWorkerClient();
  if (observeAllocation) {
    const owner = f.storage.value.owner;
    const allocate = owner.allocateTransportConnection;
    vi.spyOn(owner, 'allocateTransportConnection').mockImplementation(async (...args) =>
      observeAllocation(await allocate(...args))
    );
  }
  const posts = watchCoreWritePosts();
  armTargetAck(f, 'allocate');
  const admit = (connection = physical) =>
    admitNativeNanoHostTransportConnection(f.storage.value, f.authority, {
      secret: issued.secret,
      physicalConnection: connection,
      transportRevision: String(transportRevision),
    });
  beforeAdmit?.(f);
  const admission = await held(f, admit);
  expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)?.connectionGeneration).toBe(1);
  (physical as ClientHttp2Session).destroy();
  const commands = () => posts;
  const releaseAllocation = () => {
    const deliver = interception.replies.shift();
    if (!deliver) throw new Error('The original allocation ACK is absent.');
    armTargetAck(f, 'close');
    deliver();
  };
  const waitForClose = () =>
    vi.waitFor(
      () => {
        expect(interception.replies.length > 0 || admission.settled()).toBe(true);
      },
      { timeout: 3_000 }
    );
  return {
    f,
    writer,
    commands,
    physical,
    admission,
    admit,
    releaseAllocation,
    waitForClose,
  };
}

/** Runs the real allocation and close acknowledgement barriers in both shutdown orders. */
async function verifyDisconnectedAllocationDrain(
  shutdownAt: 'after close ACK' | 'before allocation ACK'
) {
  const original = await disconnectedAllocation();
  const { f, writer, commands, physical, admission, releaseAllocation, waitForClose } = original;
  let completed = false;
  const stop = () =>
    f.track(
      writer.shutdown().then(
        () => {
          completed = true;
          return 'joined';
        },
        () => {
          completed = true;
          return 'failed';
        }
      )
    );
  const early = shutdownAt === 'before allocation ACK' ? stop() : undefined;
  releaseAllocation();
  await waitForClose();
  if (interception.replies.length) {
    expect(admission.settled()).toBe(false);
    expect(completed).toBe(false);
    expect(commands().filter(isClosePost)).toHaveLength(1);
    expect(commands().filter(isShutdownPost)).toHaveLength(0);
    if (early) expect(writer.shutdown()).toBe(writer.shutdown());
    release(f.gate);
  }
  await expect.soft(admission.result).resolves.toMatchObject({
    ok: true,
    value: { ok: false, reason: 'rejected' },
  });
  expect.soft(await (early ?? stop())).toBe('joined');
  const closeIndex = commands().findIndex(isClosePost);
  const shutdownIndex = commands().findIndex(isShutdownPost);
  expect(closeIndex).toBeGreaterThanOrEqual(0);
  expect(shutdownIndex).toBeGreaterThan(closeIndex);
  expect(commands().filter(isClosePost)).toHaveLength(1);
  expect(
    commands()
      .slice(shutdownIndex + 1)
      .filter(isClosePost)
  ).toHaveLength(0);
  expect(f.authority.authoritativeGeneration(identityId)).toBeNull();
  expect(f.authority.mayCarryWork(physical)).toBe(false);
  expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)).toMatchObject({
    connectionGeneration: 1,
    ready: false,
    predecessorFenced: true,
  });
}

it('joins an allocated admission and its physical-close producer before native shutdown', () =>
  verifyDisconnectedAllocationDrain('before allocation ACK'));

it('joins an allocated admission whose physical close acknowledges before native shutdown starts', () =>
  verifyDisconnectedAllocationDrain('after close ACK'));

it('refuses new, borrowed and repeated transport closes during shutdown', async () => {
  const opened = Promise.withResolvers<DisconnectedAllocation>();
  const returnToProducer = Promise.withResolvers<void>();
  const releaseCaller = Promise.withResolvers<void>();
  const repeated =
    Promise.withResolvers<
      Awaited<ReturnType<NonNullable<AdmittedNanoHostTransportStorage['v2']>['submitTargetClose']>>
    >();
  const original = await disconnectedAllocation(
    async (allocation) => {
      opened.resolve(allocation);
      await returnToProducer.promise;
      return allocation;
    },
    (f) => {
      const storage = f.storage.value;
      const v2 = storage.v2;
      expect(v2, 'owner v2').toBeDefined();
      if (!v2) return;
      const submitClose = v2.submitTargetClose.bind(v2);
      let resumed = false;
      (storage as { v2?: typeof v2 }).v2 = {
        ...v2,
        submitTargetClose: async (input) => {
          const outcome = await submitClose(input);
          if (outcome.ok && !resumed) {
            resumed = true;
            // The close is published. This accepted producer is still draining, so the same
            // occurrence is decided here rather than by the caller's wait.
            try {
              repeated.resolve(
                await submitClose({ ...input, deadline: deadlineFromTimeoutMs(5_000) })
              );
            } catch (error) {
              repeated.reject(error);
            }
            await releaseCaller.promise;
          }
          return outcome;
        },
      };
    }
  );
  const { writer, f, admission, commands, releaseAllocation, waitForClose, admit } = original;
  const fresh = await f.physical();
  const runOtherProducer = Promise.withResolvers<void>();
  const other = writer.runOperation(async () => {
    await runOtherProducer.promise;
    const allocation = await opened.promise;
    await expect(allocation.closeDisconnected(null)).rejects.toMatchObject({
      code: 'precondition',
      commit: 'not-committed',
    });
    await expect(
      transitionAdmittedNanoHostRuntimeTarget(f.storage.value, {
        kind: 'close',
        targetId: identityId,
        closedGeneration: 1,
        authoritativeGeneration: null,
        observedAt: new Date().toISOString(),
      })
    ).rejects.toMatchObject({
      name: ControlStoreWorkerError.name,
      code: 'unavailable',
      commit: 'not-committed',
    });
  });
  try {
    const shutdown = f.track(writer.shutdown());
    releaseAllocation();
    await opened.promise;
    runOtherProducer.resolve();
    await other;
    const count = commands().length;
    await expect(admit(fresh)).resolves.toMatchObject({ ok: false, reason: 'storage_unavailable' });
    expect(commands()).toHaveLength(count);
    expect(commands().filter(isClosePost)).toHaveLength(0);
    returnToProducer.resolve();
    await waitForClose();
    const closes = commands().filter(isClosePost);
    expect(closes).toHaveLength(1);
    const occurrence = closes[0]!.originalKey.key;
    const digest = closes[0]!.inputDigest;
    release(f.gate);
    const repeat = await within(repeated.promise);
    if (repeat === 'waiting') {
      expect(repeat).not.toBe('waiting');
      return;
    }
    expect(repeat.ok, repeat.ok ? 'exact replay' : JSON.stringify(repeat.outcome)).toBe(true);
    if (!repeat.ok) return;
    expect(repeat.writeDisposition).toBe('exact-replay');
    expect(repeat.ack.exactReplay).toBe(true);
    expect(repeat.ack.productWritten).toBe(false);
    for (const post of commands().filter(isClosePost)) {
      expect(post.originalKey.key).toBe(occurrence);
      expect(post.inputDigest).toBe(digest);
    }
    expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)).toMatchObject({
      connectionGeneration: 1,
      ready: false,
      predecessorFenced: true,
    });
    releaseCaller.resolve();
    await expect(admission.result).resolves.toEqual({
      ok: true,
      value: { ok: false, reason: 'rejected' },
    });
    await shutdown;
    for (const post of commands().filter(isClosePost)) {
      expect(post.originalKey.key).toBe(occurrence);
      expect(post.inputDigest).toBe(digest);
    }
  } finally {
    runOtherProducer.resolve();
    returnToProducer.resolve();
    releaseCaller.resolve();
  }
});

it.each(['before close preparation', 'after close COMMIT before ACK'] as const)(
  'preserves a successor generation installed %s',
  async (successorAt) => {
    const { writer, f, admission, commands, releaseAllocation, waitForClose } =
      await disconnectedAllocation();
    const physicalEpoch = 'hepoch_019af584-0001-7abc-8123-456789abcdef';
    const successor = {
      connectionGeneration: 2,
      ready: true,
      physicalEpoch,
      predecessorFenced: false,
    };
    const installSuccessor = () =>
      f
        .nativeSql(
          "UPDATE nanohost_runtime_targets SET connection_generation=2, predecessor_fenced=0, lifecycle_state='Online', ready=1, fresh_empty=1, physical_epoch=?"
        )
        .run(physicalEpoch);
    if (successorAt === 'before close preparation') installSuccessor();
    const stop = writer.shutdown().then(
      () => ({ joined: true }) as const,
      (error: AggregateError) => ({ joined: false, error }) as const
    );
    try {
      releaseAllocation();
      await waitForClose();
      if (successorAt === 'after close COMMIT before ACK') {
        expect(interception.replies).toHaveLength(1);
        expect(admission.settled()).toBe(false);
        expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)).toMatchObject({
          connectionGeneration: 1,
          ready: false,
          predecessorFenced: true,
        });
        installSuccessor();
      }
    } finally {
      release(f.gate);
    }
    await expect(admission.result).resolves.toEqual({
      ok: true,
      value: { ok: false, reason: 'rejected' },
    });
    expect(await stop).toEqual({ joined: true });
    expect(commands().filter(isClosePost)).toHaveLength(1);
    expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)).toMatchObject(successor);
  }
);

it.each(['refused', 'host failure', 'deadline'] as const)(
  'fails shared shutdown without resending the original close after %s',
  async (failure) => {
    const { writer, f, admission, commands, releaseAllocation, waitForClose } =
      await disconnectedAllocation();
    if (failure === 'refused') fault(f, 'nanohost_runtime_targets', 'UPDATE');
    let stop: Promise<unknown>;
    const onClosed = vi.fn();
    const forceExit = vi.spyOn(process, 'kill').mockReturnValue(true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deadline =
      failure === 'deadline'
        ? closeWithDeadline({
            close: (callback) => {
              stop = writer.shutdown().then(
                () => {
                  callback();
                  return null;
                },
                (error: unknown) => error
              );
            },
            deadlineMs: 5_000,
            onClosed,
            onDeadline: () => forceShutdownAtDeadline('SIGTERM', 0),
          })
        : undefined;
    stop ??= writer.shutdown().then(
      () => null,
      (error: unknown) => error
    );
    const shared = writer.shutdown().catch((error: unknown) => error);
    try {
      releaseAllocation();
      await waitForClose();
      if (failure !== 'refused') {
        expect(interception.replies).toHaveLength(1);
        expect(admission.settled()).toBe(false);
        if (deadline) {
          await deadline;
          expect(forceExit).toHaveBeenCalledExactlyOnceWith(process.pid, 'SIGKILL');
          expect(onClosed).not.toHaveBeenCalled();
          expect(admission.settled()).toBe(false);
          expect(commands().filter(isShutdownPost)).toHaveLength(0);
        }
        await loseReply();
      }
      const shutdownError = await stop;
      expect(shutdownError).toBe(await shared);
      expect(shutdownError).toBeInstanceOf(AggregateError);
      const cause = (shutdownError as AggregateError).errors[0];
      expect(cause).toBeInstanceOf(NanoHostClassifiedWriteError);
      if (!(cause instanceof NanoHostClassifiedWriteError)) {
        throw new Error('Shutdown did not surface NanoHostClassifiedWriteError.');
      }
      if (failure === 'refused') {
        expect(cause.outcome).toMatchObject({
          outcomeClass: 'unknown',
          reason: 'unclassified-driver-error',
          productWritten: false,
          auditWritten: false,
        });
        if (cause.outcome.outcomeClass !== 'unknown') {
          throw new Error('A refused close stage is not an unknown outcome.');
        }
        expect(cause.outcome.stages).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              disposition: 'proved-not-committed',
              stage: 'nanohost-native-sql',
            }),
          ])
        );
      } else {
        expect(cause.outcome).toMatchObject({ outcomeClass: 'unknown', reason: 'lost-ack' });
      }
      await expect(admission.result).resolves.toEqual({
        ok: true,
        value: { ok: false, reason: 'storage_unavailable' },
      });
      expect(commands().filter(isClosePost)).toHaveLength(1);
      expect(getNanoHostRuntimeTarget(f.nativeDb, identityId)).toMatchObject({
        connectionGeneration: 1,
        ready: false,
        predecessorFenced: failure !== 'refused',
      });
      expect(onClosed).not.toHaveBeenCalled();
    } finally {
      forceExit.mockRestore();
      warn.mockRestore();
      getControlStoreWorkerClient();
    }
  },
  20_000
);
