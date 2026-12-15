// openkit-test-platform: posix
/** Storage65: a retiring physical generation excludes later admissions while earlier readers finish. */

import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Worker as NativeWorker } from 'node:worker_threads';
import type { LightAppSchemaInput } from '@openkit/app-api-schemas';
import { allocateEntityId, canonicalJsonText } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import { createBetterAuth } from '../auth/better-auth.js';
import { refuseScope } from '../bootstrap/readiness.js';
import { restoreWorkspaceRetirementAdmission } from '../bootstrap/workspace-recovery.js';
import type { KernelCommandContext } from '../generative-kernel/commands.js';
import { createLightApp, createRecord, getRecord } from '../generative-kernel/commands.js';
import { collectionTableName, quoteIdent } from '../generative-kernel/native.js';
import { cleanCancelledAdmissionTaskCheckpoints } from '../runtime/cancelled-admission-checkpoint-cleanup.js';
import {
  acceptSchedulerExecutionObservation,
  markSchedulerExecutionAttemptClosing,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import { readExecutionJournalRoot } from '../runtime/execution-journal.js';
import type { ExecutionJournalIntent } from '../runtime/execution-step-journal.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { stageSchedulerStartInput } from '../runtime/scheduler-input-staging.js';
import { upsertWorkerCheckpoint } from '../runtime/worker-checkpoints.js';
import { prepareWorkerTurnJournalIntents } from '../runtime/worker-governance-turn-executor.js';
import {
  cancelSchedulerAdmissionEntry,
  createSchedulerAdmissionEntry,
} from '../scheduler-records.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedBackendSession,
  readAdmittedNanoHostAggregate,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { recordTestAgentEnvironmentPackage } from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { submitTestNanoHostWorkerLease } from '../test-support/nanohost-worker-lease.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { TEST_CREATE_RECEIPT_STORE_ID } from '../test-support/stock-nanohost-peer.js';
import {
  createTestStore,
  disposeTestStore,
  openTestNativeWorkspace,
} from '../test-support/store.js';
import { readUserEvidence } from '../test-support/user-read-evidence.js';
import {
  readPublishedWorkspaceRevision,
  recordWorkspaceOwnerMembership,
} from '../test-support/workspace-membership.js';
import { createWorkspaceSharingOperationImplementations } from '../workspace-sharing-operations.js';
import { lightAppDbPath, openExistingAppDb } from './app-db.js';
import { createAttemptAbandonmentStorage } from './attempt-abandonment.test-support.js';
import {
  commandRequestKey,
  getCommandRequestRecord,
  getCommandRequestRecordFromDb,
} from './command-request-records.js';
import {
  ControlStoreWorkerError,
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { inventoryRegularFiles } from './data-root-backup.js';
import {
  type CoreDb,
  openCoreDb,
  openWorkspaceDb,
  openWorkspaceReadDb,
  serverStoragePath,
} from './db.js';
import { readDataRootLayoutMarker, userDbPath, workspaceDbPath } from './fs-layout.js';
import { applyMigrations, applyScopedMigrations } from './migrate.js';
import { NanoHostWorkerRecoveryState } from './nanohost-recovery-codecs.js';
import { type NanoHostRecoveryLease, NanoHostRecoveryRefusal } from './nanohost-recovery-native.js';
import { nanoHostStoreDescriptor } from './nanohost-store-descriptor.js';
import { readRetainedNanoHostSubmission } from './nanohost-submitted-lease.js';
import { transitionAdmittedNanoHostRuntimeTarget } from './nanohost-transport-owner.js';
import { initializeUserStorage } from './server-owner-bindings.js';
import { serverWorkStorageDescriptor } from './server-work-schema.js';
import type { StorageResult } from './storage-owner.js';
import { nativeProductScope } from './workspace-file-records.js';

const observation = vi.hoisted(() => ({
  sequence: 0,
  requests: [] as Array<{
    worker: NativeWorker;
    message: Record<string, unknown>;
    sequence: number;
  }>,
  replies: [] as Array<{
    worker: NativeWorker;
    message: Record<string, unknown>;
    sequence: number;
  }>,
  onDrain: undefined as undefined | ((paths: readonly string[]) => void),
  userPath: '',
  holdUserAck: false,
  releaseUserAck: undefined as undefined | (() => void),
  userAckCaptured: undefined as undefined | (() => void),
  holdCoreSharing: false,
  releaseCoreSharing: undefined as undefined | (() => void),
  coreSharingCaptured: undefined as undefined | (() => void),
  holdTerminalRelease: false,
  releaseTerminalRelease: undefined as undefined | (() => void),
  terminalReleaseCaptured: undefined as undefined | (() => void),
  userMain: [] as Array<Database.Database>,
  readerGate: new SharedArrayBuffer(16),
  reader: undefined as undefined | { readonly: boolean; queryOnly: number; name: string },
}));
vi.mock('better-sqlite3', async (load) => {
  const actual = await load<{ default: typeof Database }>();
  return {
    ...actual,
    default: new Proxy(actual.default, {
      construct(target, args, newTarget) {
        const db = Reflect.construct(target, args, newTarget);
        if (args[0] === observation.userPath) observation.userMain.push(db);
        return db;
      },
    }),
  };
});
vi.mock('./main-read-handles.js', async (load) => {
  const actual = await load<typeof import('./main-read-handles.js')>();
  return {
    ...actual,
    drainMainScopeReadHandles: (paths: readonly string[]) => {
      const result = actual.drainMainScopeReadHandles(paths);
      observation.onDrain?.(paths);
      return result;
    },
  };
});
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        const name = String(filename);
        if (!name.includes('core-write-c2a-read-worker')) {
          super(filename, options);
          return;
        }
        const entry = name.startsWith('file:') ? name : pathToFileURL(name).href;
        const prelude = `
          (async () => {
            const { parentPort, workerData } = require('node:worker_threads');
            const { createRequire } = require('node:module');
            const Original = createRequire(workerData.requireFrom)('better-sqlite3');
            const gate = workerData.readerGate;
            const prepare = Original.prototype.prepare;
            Original.prototype.prepare = function (...args) {
              if (this.readonly === true && Atomics.load(gate, 0) === 1) {
                let queryOnly = -1;
                try { queryOnly = Number(this.pragma('query_only', { simple: true })); } catch (error) {}
                if (Atomics.compareExchange(gate, 1, 0, 1) === 0) {
                  parentPort.postMessage({
                    retirementFixture: 'reader',
                    readonly: true,
                    queryOnly,
                    name: this.name,
                  });
                  while (Atomics.load(gate, 2) === 0) Atomics.wait(gate, 2, 0);
                }
              }
              return prepare.apply(this, args);
            };
            await import(workerData.entry);
          })().catch(error => { setImmediate(() => { throw error; }); });`;
        super(prelude, {
          ...options,
          eval: true,
          workerData: {
            requireFrom: fileURLToPath(new URL('../../package.json', import.meta.url)),
            entry,
            userPath: observation.userPath,
            readerGate: new Int32Array(observation.readerGate),
          },
        });
      }
      override postMessage(...args: Parameters<NativeWorker['postMessage']>): void {
        const frame = args[0] as Record<string, unknown>;
        const message =
          frame.kind === 'core-write-command'
            ? { ...(frame.command as Record<string, unknown>), id: frame.id }
            : frame;
        if (observation.holdCoreSharing && message.operation === 'core-sharing') {
          observation.holdCoreSharing = false;
          observation.releaseCoreSharing = () => {
            observation.releaseCoreSharing = undefined;
            observation.requests.push({
              worker: this,
              message,
              sequence: ++observation.sequence,
            });
            super.postMessage(...args);
          };
          observation.coreSharingCaptured?.();
          return;
        }
        if (observation.holdTerminalRelease && message.operation === 'nanohost-terminal-release') {
          observation.holdTerminalRelease = false;
          observation.releaseTerminalRelease = () => {
            observation.releaseTerminalRelease = undefined;
            observation.requests.push({
              worker: this,
              message,
              sequence: ++observation.sequence,
            });
            super.postMessage(...args);
          };
          observation.terminalReleaseCaptured?.();
          return;
        }
        observation.requests.push({
          worker: this,
          message,
          sequence: ++observation.sequence,
        });
        super.postMessage(...args);
      }
      override emit(event: string | symbol, ...args: unknown[]): boolean {
        const value = args[0];
        if (event === 'message' && typeof value === 'object' && value !== null) {
          const frame = value as Record<string, unknown>;
          if (frame.retirementFixture === 'reader') {
            observation.reader = {
              readonly: frame.readonly === true,
              queryOnly: Number(frame.queryOnly ?? -1),
              name: String(frame.name ?? ''),
            };
            return true;
          }
          const message =
            frame.kind === 'core-write-reply' ? (frame.reply as Record<string, unknown>) : frame;
          const request = observation.requests.find(
            (row) => row.worker === this && row.message.id === message.id
          );
          if (
            observation.holdUserAck &&
            message.operation === 'open' &&
            message.status === 'ok' &&
            request?.message.path === observation.userPath
          ) {
            if (observation.releaseUserAck)
              throw new Error('Original native User OPEN replied twice.');
            observation.releaseUserAck = () => {
              observation.releaseUserAck = undefined;
              observation.holdUserAck = false;
              observation.replies.push({ worker: this, message, sequence: ++observation.sequence });
              super.emit(event, ...args);
            };
            observation.userAckCaptured?.();
            return true;
          }
          observation.replies.push({ worker: this, message, sequence: ++observation.sequence });
        }
        return super.emit(event, ...args);
      }
    },
  };
});
type Client = ReturnType<typeof getControlStoreWorkerClient>;
type OpenInput = Parameters<Client['open']>[0];
type Outcome<T> = { status: 'fulfilled'; value: T } | { status: 'rejected'; reason: unknown };
const result = <T>(promise: Promise<T>): Promise<Outcome<T>> =>
  promise.then(
    (value) => ({ status: 'fulfilled', value }),
    (reason) => ({ status: 'rejected', reason })
  );
const readers = new Set<Database.Database>();
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  const readerGate = new Int32Array(observation.readerGate);
  Atomics.store(readerGate, 2, 1);
  Atomics.notify(readerGate, 2);
  observation.releaseUserAck?.();
  observation.releaseCoreSharing?.();
  observation.releaseTerminalRelease?.();
  for (const reader of readers) if (reader.open) reader.close();
  readers.clear();
  for (const close of cleanup.splice(0).reverse()) await close();
  await shutdownControlStoreWorkerClient();
  vi.restoreAllMocks();
  observation.sequence = 0;
  observation.requests = [];
  observation.replies = [];
  observation.onDrain = undefined;
  observation.userPath = '';
  observation.userMain = [];
  observation.holdUserAck = false;
  observation.userAckCaptured = undefined;
  observation.readerGate = new SharedArrayBuffer(16);
  observation.reader = undefined;
  observation.holdCoreSharing = false;
  observation.coreSharingCaptured = undefined;
  observation.holdTerminalRelease = false;
  observation.terminalReleaseCaptured = undefined;
});
function command(database: string, preserveOriginalCreate = false): OpenInput {
  const row = observation.requests.findLast(
    (row) => row.message.operation === 'open' && row.message.database === database
  );
  expect(row).toBeDefined();
  const { version: _version, id: _id, operation: _operation, ...value } = row!.message;
  return {
    ...structuredClone(value),
    ...(preserveOriginalCreate ? {} : { create: false }),
  } as unknown as OpenInput;
}
function posted(operation: string, database: string) {
  return observation.requests.filter(
    (row) => row.message.operation === operation && row.message.database === database
  );
}
function acknowledged(operation: string, database: string) {
  return posted(operation, database).flatMap((request) =>
    observation.replies.filter(
      (reply) =>
        reply.worker === request.worker &&
        reply.message.id === request.message.id &&
        reply.message.status === 'ok' &&
        reply.message.operation === operation
    )
  );
}
function expectBusy(value: Outcome<unknown>): void {
  expect(value.status, 'late admission must refuse the retiring generation').toBe('rejected');
  if (value.status !== 'rejected')
    throw new Error('A late admission joined the retiring physical generation.');
  expect(value.reason).toBeInstanceOf(ControlStoreWorkerError);
  expect(value.reason).toMatchObject({ code: 'busy', commit: 'not-committed' });
}
function draining(path: string): Promise<void> {
  return new Promise((resolve) => {
    observation.onDrain = (paths) => {
      if (paths.includes(path)) resolve();
    };
  });
}
function policy(sqlite: Database.Database): void {
  expect(sqlite.open).toBe(true);
  expect(sqlite.readonly).toBe(true);
  expect(sqlite.pragma('query_only', { simple: true })).toBe(1);
}
const schema: LightAppSchemaInput = {
  format: 'openkit.light-app',
  schemaVersion: 1,
  title: 'Retirement witness',
  purpose: 'Preserve actual native rows across physical generation retirement.',
  collections: [
    {
      name: 'notes',
      type: 'base',
      description: 'Retained notes.',
      fields: [{ name: 'text', type: 'text', required: true, description: 'Exact text.' }],
      indexes: [],
    },
  ],
};
async function fixture(apps = true, sibling = false) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-opening-retirement-'));
  const core = openCoreDb(root);
  applyMigrations(core);
  const userId = ensureLocalUser(core);
  cleanup.push(async () => {
    if (core.sqlite.open) core.sqlite.close();
    await disposeTestStore(root);
  });
  const store = await createDemoStore({ dataRoot: root });
  const thread = await store.createThread(DEMO_WORKSPACE_ID, 'Retirement ownership witness');
  const client = getControlStoreWorkerClient(),
    path = workspaceDbPath(root, DEMO_WORKSPACE_ID),
    database = `workspace:${path}`;
  const workspaceCommand = command(database),
    workspace = store.getWorkspace(DEMO_WORKSPACE_ID);
  const context: KernelCommandContext = {
    dataRoot: root,
    store,
    inflightCommands: new WeakMap(),
    workspaceId: DEMO_WORKSPACE_ID,
    actor: { kind: 'user', id: userId },
    requestId: randomUUID(),
  };
  async function app(workspaceId = DEMO_WORKSPACE_ID) {
    const input = { ...context, workspaceId, requestId: randomUUID() };
    const definition = await createLightApp(input, schema),
      requestId = randomUUID();
    const record = await createRecord(
      { ...input, requestId },
      definition.appId,
      'notes',
      definition.schemaRevision,
      { text: 'Exact row retained through retirement.\r\n🚀' }
    );
    const appPath = lightAppDbPath(root, workspaceId, definition.appId),
      key = `app:${appPath}`,
      scope = { workspaceId, appId: definition.appId };
    const receipt = getCommandRequestRecord(
      root,
      scope,
      commandRequestKey('kernel.records.create', requestId, scope),
      new Date().toISOString()
    );
    expect(receipt).not.toBeNull();
    expect(
      getRecord(root, workspaceId, definition.appId, 'notes', record.id, definition.schemaRevision)
    ).toEqual(record);
    const table = quoteIdent(collectionTableName(definition.schema!.collections[0]!.id));
    return {
      definition,
      record,
      receipt,
      requestId,
      path: appPath,
      key,
      scope,
      table,
      command: command(key),
    };
  }
  const a = apps ? await app() : undefined,
    b = apps ? await app() : undefined;
  if (b) await client.close(b.key);
  let other: Awaited<ReturnType<typeof app>> | undefined;
  if (sibling) {
    const space = await store.createWorkspace('Independent sibling');
    other = await app(space.id);
    await client.close(other.key);
  }
  return {
    root,
    core,
    userId,
    store,
    thread,
    client,
    path,
    database,
    workspaceCommand,
    workspace,
    a,
    b,
    other,
  };
}
function appReader(
  f: Awaited<ReturnType<typeof fixture>>,
  app: NonNullable<Awaited<ReturnType<typeof fixture>>['a']>
) {
  const db = openExistingAppDb(f.root, app.scope.workspaceId, app.definition.appId);
  readers.add(db.sqlite);
  policy(db.sqlite);
  const row = () => db.sqlite.prepare(`SELECT * FROM ${app.table} WHERE id=?`).get(app.record.id);
  const original = row();
  expect(original).toBeDefined();
  return { db, row, original };
}
function clean(path: string) {
  expect(existsSync(`${path}-wal`)).toBe(false);
  expect(existsSync(`${path}-shm`)).toBe(false);
}

it('rejects a fresh child OPEN while Workspace close drains an existing App reader and joins duplicate close', async () => {
  const f = await fixture(true, true),
    a = f.a!,
    b = f.b!,
    other = f.other!;
  const held = appReader(f, a),
    entered = draining(a.path);
  const opens = posted('open', b.key).length,
    closesA = posted('close', a.key).length,
    closesW = posted('close', f.database).length;
  let settled = false;
  const closing = f.client.close(f.database).then(() => {
    settled = true;
  });
  const original = result(closing);
  await entered;
  const duplicate = result(f.client.close(f.database));
  const late = await result(f.client.open(b.command));
  try {
    await f.client.open(other.command);
    expect(acknowledged('open', other.key)).toHaveLength(2);
    expect(
      getRecord(
        f.root,
        other.scope.workspaceId,
        other.definition.appId,
        'notes',
        other.record.id,
        other.definition.schemaRevision
      )
    ).toEqual(other.record);
    expect(held.row()).toEqual(held.original);
    expect(held.db.sqlite.open).toBe(true);
    expect(settled).toBe(false);
    expect(posted('close', a.key)).toHaveLength(closesA);
    expect(posted('close', f.database)).toHaveLength(closesW);
    expectBusy(late);
    expect(posted('open', b.key)).toHaveLength(opens);
  } finally {
    held.db.sqlite.close();
    await Promise.allSettled([original, duplicate]);
  }
  expect(await original).toEqual({ status: 'fulfilled', value: undefined });
  expect(await duplicate).toEqual({ status: 'fulfilled', value: undefined });
  expect(acknowledged('close', a.key)).toHaveLength(closesA + 1);
  expect(posted('close', a.key)).toHaveLength(closesA + 1);
  expect(posted('close', f.database)).toHaveLength(closesW + 1);
  clean(a.path);
  clean(f.path);
  await f.client.open(f.workspaceCommand);
  await f.client.open(b.command);
  expect(
    getRecord(
      f.root,
      b.scope.workspaceId,
      b.definition.appId,
      'notes',
      b.record.id,
      b.definition.schemaRevision
    )
  ).toEqual(b.record);
  expect(
    getCommandRequestRecord(
      f.root,
      b.scope,
      commandRequestKey('kernel.records.create', b.requestId, b.scope),
      new Date().toISOString()
    )
  ).toEqual(b.receipt);
  await f.client.close(f.database);
  await f.client.close(other.key);
});

it('refuses late User OPEN and reader acquisition while preserving the earlier actual first-open acquisition', async () => {
  const f = await fixture(false),
    path = userDbPath(f.root, f.userId),
    key = `user:${path}`;
  expect(existsSync(path)).toBe(false);
  observation.userPath = path;
  observation.holdUserAck = true;
  let captured!: () => void;
  const ack = new Promise<void>((resolve) => {
    captured = resolve;
  });
  observation.userAckCaptured = captured;
  let acceptedSettled = false;
  const accepted = initializeUserStorage(f.client, f.root, f.userId).then(() => {
    acceptedSettled = true;
  });
  await ack;
  const userCommand = command(key, true);
  const readerGate = new Int32Array(observation.readerGate);
  Atomics.store(readerGate, 0, 1);
  const reading = f.client.readUserSnapshot(f.root, f.userId, 'user.readiness', []);
  observation.releaseUserAck?.();
  let lateOpen: Outcome<void> | undefined, lateRead: StorageResult<'user', boolean> | undefined;
  let lateOpening: Promise<Outcome<void>> | undefined;
  let lateReading: Promise<StorageResult<'user', boolean>> | undefined;
  let closing: Promise<Outcome<void>> | undefined;
  let closed: Outcome<void> | undefined;
  try {
    await Promise.race([
      (async () => {
        while (Atomics.load(readerGate, 1) !== 1)
          await new Promise((resolve) => setImmediate(resolve));
      })(),
      reading.then((value) => {
        throw new Error(
          `Accepted User read finished before the worker reader was held: ${JSON.stringify(value)}`
        );
      }),
    ]);
    for (let turn = 0; turn < 20 && observation.reader === undefined; turn++)
      await new Promise((resolve) => setImmediate(resolve));
    expect(posted('close', key)).toHaveLength(0);
    expect(observation.userMain).toHaveLength(0);
    expect(observation.reader).toMatchObject({ readonly: true, queryOnly: 1, name: path });
    closing = result(f.client.close(key));
    lateOpening = result(f.client.open(userCommand)).then((value) => {
      lateOpen = value;
      return value;
    });
    lateReading = f.client
      .readUserSnapshot(f.root, f.userId, 'user.readiness', [])
      .then((value) => {
        lateRead = value;
        return value;
      });
    await new Promise((resolve) => setImmediate(resolve));
    expect(lateOpen).toBeDefined();
    expectBusy(lateOpen!);
    expect(lateRead).toBeDefined();
    expect(lateRead).toMatchObject({ state: 'unavailable', reason: 'busy' });
    expect(posted('open', key)).toHaveLength(1);
    expect(posted('close', key)).toHaveLength(0);
    Atomics.store(readerGate, 2, 1);
    Atomics.notify(readerGate, 2);
    await accepted;
    expect(acceptedSettled).toBe(true);
    expect(await reading).toEqual({ state: 'ready', value: true });
    closed = await closing;
  } finally {
    Atomics.store(readerGate, 2, 1);
    Atomics.notify(readerGate, 2);
    observation.releaseUserAck?.();
    await Promise.allSettled(
      [accepted, reading, lateOpening, lateReading, closing].filter(
        (item): item is Promise<unknown> => item !== undefined
      )
    );
  }
  const migrationTimestamps = readUserEvidence<{ created_at: number }>(
    f.root,
    f.userId,
    'SELECT created_at FROM __drizzle_migrations ORDER BY created_at'
  ).map((row) => row.created_at);
  const journal = JSON.parse(
    readFileSync(new URL('../../drizzle/user/meta/_journal.json', import.meta.url), 'utf8')
  ) as { entries: Array<{ when: number }> };
  expect(migrationTimestamps).toEqual(
    journal.entries.map((entry) => entry.when).sort((a, b) => a - b)
  );
  expect(closed).toEqual({ status: 'fulfilled', value: undefined });
  expect(acknowledged('close', key)).toHaveLength(1);
  // The late named read must already have refused busy while the accepted reader is still live.
  expect(lateRead).toMatchObject({ state: 'unavailable', reason: 'busy' });
  clean(path);
});

it('retains failed child close ownership and refuses late admissions until the actual reader closes and retry succeeds', async () => {
  const f = await fixture(),
    a = f.a!,
    b = f.b!;
  let selected: Database.Database | undefined,
    fail = true;
  const failure = new Error('Test-owned actual App reader close failure.'),
    close = Database.prototype.close;
  vi.spyOn(Database.prototype, 'close').mockImplementation(function (this: Database.Database) {
    if (this === selected && fail) throw failure;
    return close.call(this);
  });
  const held = appReader(f, a);
  selected = held.db.sqlite;
  const entered = draining(a.path),
    closing = result(f.client.close(f.database));
  await entered;
  try {
    expect(() => held.db.sqlite.close()).toThrow(failure);
    expect(await closing).toEqual({ status: 'rejected', reason: failure });
    expect(held.db.sqlite.open).toBe(true);
    expect(held.row()).toEqual(held.original);
    expect(posted('close', a.key)).toHaveLength(0);
    expect(posted('close', f.database)).toHaveLength(0);
    const same = await result(f.client.open(a.command)),
      fresh = await result(f.client.open(b.command));
    expectBusy(same);
    expectBusy(fresh);
    expect(posted('open', b.key)).toHaveLength(1);
    expect(await result(f.client.close(f.database))).toEqual({
      status: 'rejected',
      reason: failure,
    });
    expect(posted('close', a.key)).toHaveLength(0);
  } finally {
    fail = false;
    if (held.db.sqlite.open) held.db.sqlite.close();
  }
  await f.client.close(f.database);
  expect(acknowledged('close', a.key)).toHaveLength(1);
  expect(acknowledged('close', f.database)).toHaveLength(1);
  clean(a.path);
  clean(f.path);
  await f.client.open(f.workspaceCommand);
  await f.client.open(a.command);
  expect(
    getRecord(
      f.root,
      a.scope.workspaceId,
      a.definition.appId,
      'notes',
      a.record.id,
      a.definition.schemaRevision
    )
  ).toEqual(a.record);
  expect(
    getCommandRequestRecord(
      f.root,
      a.scope,
      commandRequestKey('kernel.records.create', a.requestId, a.scope),
      new Date().toISOString()
    )
  ).toEqual(a.receipt);
});

it('retires the exact recovery-seal generation and joins duplicate seal without admitting OPEN or opposite close', async () => {
  const f = await fixture(false),
    reader = openWorkspaceReadDb(f.root, DEMO_WORKSPACE_ID);
  readers.add(reader.sqlite);
  policy(reader.sqlite);
  const row = () =>
    reader.sqlite
      .prepare('SELECT record_json FROM control_workspaces WHERE id=?')
      .pluck()
      .get(DEMO_WORKSPACE_ID);
  const original = row();
  expect(JSON.parse(String(original))).toEqual({
    schemaVersion: 1,
    id: f.workspace.id,
    kind: f.workspace.kind,
    createdAt: f.workspace.createdAt,
    updatedAt: f.workspace.updatedAt,
  });
  const entered = draining(f.path),
    sealing = result(f.client.sealRecovery(f.database));
  await entered;
  const duplicate = result(f.client.sealRecovery(f.database));
  try {
    expectBusy(await result(f.client.open(f.workspaceCommand)));
    expectBusy(await result(f.client.close(f.database)));
    expect(row()).toEqual(original);
    expect(reader.sqlite.open).toBe(true);
    expect(posted('recovery-seal', f.database)).toHaveLength(0);
    expect(posted('close', f.database)).toHaveLength(0);
  } finally {
    reader.sqlite.close();
    await Promise.allSettled([sealing, duplicate]);
  }
  const first = await sealing,
    second = await duplicate;
  expect(first.status).toBe('fulfilled');
  expect(second).toEqual(first);
  if (first.status !== 'fulfilled') throw first.reason;
  const digest = createHash('sha256')
    .update(JSON.stringify(inventoryRegularFiles(join(f.root, 'workspaces', DEMO_WORKSPACE_ID))))
    .digest('hex');
  expect(first.value).toBe(digest);
  expect(acknowledged('recovery-seal', f.database)).toHaveLength(1);
  expect(posted('recovery-seal', f.database)).toHaveLength(1);
  clean(f.path);
  await f.client.open(f.workspaceCommand);
  await f.client.checkpoint(f.database);
});

it('refuses a new valid same-Turn Item publication after Workspace retirement begins without changing earlier acknowledged content', async () => {
  const f = await fixture(),
    a = f.a!;
  const turn = await f.store.createTurn(
    f.a!.scope.workspaceId,
    f.thread.id,
    'Retirement Item witness',
    {
      kind: 'user',
      id: f.userId,
    }
  );
  const publish = (text: string) =>
    f.store.createItem({
      id: allocateEntityId('it'),
      owner: turn.owner,
      threadId: turn.threadId,
      turnId: turn.id,
      type: 'assistant-message',
      status: 'completed',
      text,
      createdAt: turn.startedAt!,
      completedAt: turn.startedAt!,
    });
  const first = await publish('Earlier accepted Item stays exact.\r\n🚀');
  expect(f.store.listThreadItems(a.scope.workspaceId, turn.threadId)).toEqual([first]);
  const initialItemPosts = posted('item', f.database).length;
  expect(acknowledged('item', f.database)).toHaveLength(initialItemPosts);
  const held = appReader(f, a),
    workspaceReader = openWorkspaceReadDb(f.root, a.scope.workspaceId);
  readers.add(workspaceReader.sqlite);
  policy(workspaceReader.sqlite);
  const retained = () =>
    workspaceReader.sqlite
      .prepare(
        "SELECT id, content_json FROM control_product_entries WHERE kind='item' AND turn_id=? ORDER BY sequence"
      )
      .all(turn.id) as Array<{ id: string; content_json: string }>;
  const originalRows = retained();
  expect(originalRows).toHaveLength(1);
  expect(originalRows[0]!.id).toBe(first.id);
  const entered = draining(a.path);
  let closed = false;
  const closing = result(
    f.client.close(f.database).then(() => {
      closed = true;
    })
  );
  await entered;
  const late = await result(publish('A valid later Item must not join this retiring generation.'));
  try {
    expect(closed).toBe(false);
    expect(held.db.sqlite.open).toBe(true);
    expect(held.row()).toEqual(held.original);
    expect(retained().find((row) => row.id === first.id)).toEqual(originalRows[0]);
    expect(
      getCommandRequestRecordFromDb(
        held.db,
        commandRequestKey('kernel.records.create', a.requestId, a.scope),
        new Date().toISOString()
      )
    ).toEqual(a.receipt);
    expect(posted('close', a.key)).toHaveLength(0);
    expect(posted('close', f.database)).toHaveLength(0);
    if (late.status === 'fulfilled') {
      // OLD reachability witness only: this is not an accepted product alternative.
      expect(posted('item', f.database)).toHaveLength(initialItemPosts + 1);
      expect(acknowledged('item', f.database)).toHaveLength(initialItemPosts + 1);
      expect((late.value as { text: string }).text).toBe(
        'A valid later Item must not join this retiring generation.'
      );
      expect(retained().map((row) => row.id)).toEqual([first.id, late.value.id]);
    }
    expectBusy(late);
    expect(posted('item', f.database)).toHaveLength(initialItemPosts);
    expect(retained()).toEqual(originalRows);
  } finally {
    held.db.sqlite.close();
    workspaceReader.sqlite.close();
    await closing;
  }
  expect(await closing).toEqual({ status: 'fulfilled', value: undefined });
  expect(acknowledged('close', a.key)).toHaveLength(1);
  expect(acknowledged('close', f.database)).toHaveLength(1);
  clean(a.path);
  clean(f.path);
  await f.client.open(f.workspaceCommand);
  await f.client.open(a.command);
  expect(f.store.listThreadItems(a.scope.workspaceId, turn.threadId)).toEqual([first]);
  expect(
    getRecord(
      f.root,
      a.scope.workspaceId,
      a.definition.appId,
      'notes',
      a.record.id,
      a.definition.schemaRevision
    )
  ).toEqual(a.record);
  expect(
    getCommandRequestRecord(
      f.root,
      a.scope,
      commandRequestKey('kernel.records.create', a.requestId, a.scope),
      new Date().toISOString()
    )
  ).toEqual(a.receipt);
});

/**
 * The admitted `nanohost.backend-session` snapshot is the session.
 * The route binding and recovery proof have no named snapshot, so they stay the committed row,
 * with the same grant cover, canonical proof, and missing-lease refusal as the retired callback.
 */
async function admittedRecoveryLease(coreDb: CoreDb, lease: NanoHostRecoveryLease) {
  const { grant, attempt } = lease;
  if (
    grant.attemptId !== attempt.attemptId ||
    grant.turnId !== attempt.turnId ||
    grant.operationId !== attempt.operationId ||
    grant.inputRef !== attempt.inputRef ||
    grant.bindingRef !== attempt.bindingRef ||
    grant.deadline !== attempt.deadline ||
    grant.backendId !== attempt.backendId
  ) {
    throw new Error('NanoHost recovery grant does not cover the original attempt.');
  }
  if (
    grant.backendId !== 'nanohost' ||
    grant.execution.owner.kind !== 'server' ||
    grant.execution.executionId !== grant.attemptId ||
    grant.deadline === null ||
    grant.inputRef === null ||
    grant.bindingRef === null ||
    grant.operationId !==
      commandInputHash({
        attemptId: grant.attemptId,
        inputRef: grant.inputRef,
        operation: 'submit',
      })
  ) {
    throw new NanoHostRecoveryRefusal('missing-lease');
  }
  const session = await readAdmittedBackendSession(coreDb, grant.attemptId);
  if (
    !session ||
    session.workspaceId !== attempt.workspaceId ||
    session.threadId !== attempt.threadId ||
    session.launchId !== attempt.launchId ||
    session.turnId !== grant.turnId ||
    session.packageSnapshotId !== grant.inputRef ||
    session.sandboxBindingRef !== grant.bindingRef
  ) {
    throw new NanoHostRecoveryRefusal('missing-lease');
  }
  if (!/^[A-Za-z0-9_:-]+$/.test(grant.attemptId)) {
    throw new Error('NanoHost recovery attempt id is not a fixture id.');
  }
  const row = readAdmittedNanoHostAggregate<{ proof: string | null; route: string | null }>(
    coreDb,
    `SELECT worker_recovery_json AS proof, worker_route_binding_json AS route
       FROM worker_backend_sessions WHERE attempt_id = '${grant.attemptId}'`
  );
  if (typeof row?.route !== 'string' || canonicalJsonText(JSON.parse(row.route)) !== row.route) {
    throw new NanoHostRecoveryRefusal('missing-lease');
  }
  const binding = JSON.parse(row.route) as {
    operationId?: string;
    generation?: string;
    deadline?: string;
  };
  if (
    binding.operationId !== grant.operationId ||
    binding.generation !== grant.generation ||
    binding.deadline !== grant.deadline
  ) {
    throw new NanoHostRecoveryRefusal('missing-lease');
  }
  if (typeof row.proof !== 'string') {
    throw new Error('NanoHost recovery has no original liveness proof.');
  }
  const proof = NanoHostWorkerRecoveryState.parse(JSON.parse(row.proof));
  if (canonicalJsonText(proof) !== row.proof) {
    throw new Error('NanoHost recovery proof is invalid.');
  }
  return { session, proof };
}

async function prepareColdTerminalReleaseAttempt(prefix: string) {
  const dataRoot = mkdtempSync(join(tmpdir(), prefix));
  const storage = await createAttemptAbandonmentStorage(dataRoot);
  cleanup.push(async () => {
    await storage.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  const coreDb = storage.coreDb;
  const ownerUserId = ensureLocalUser(coreDb);
  const auth = createBetterAuth(coreDb, { env: {} });
  const adminAccount = await auth.api.signUpEmail({
    body: {
      name: 'W1 retirement administrator',
      email: `${randomUUID()}@example.invalid`,
      password: randomUUID(),
    },
  });
  const adminToken = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId: adminAccount.user.id,
    scope: 'server-admin',
    workspaceIds: [],
    expiresAt: '2999-01-01T00:00:00.000Z',
  });
  const store = createTestStore({ dataRoot });
  const workspaceRecord = await store.createWorkspace('W1 cold writer target');
  const workspaceId = workspaceRecord.id;
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
  const native = await openAdmittedTestNanoHost(coreDb);
  const workspace = storage.openWorkspace(workspaceId);
  const pkg = await recordTestAgentEnvironmentPackage(workspace, {
    suffix: 's4p_w1_cold_release',
    triggerActor: { kind: 'user', id: ownerUserId },
    workspaceInputIds: [],
  });
  const { turnId, threadId, launchId } = pkg.scope;
  const admission = createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: `w1-cold-${randomUUID()}`,
    workspaceId,
    threadId,
    turnId,
    inputRef: schedulerFixtureInput(workspaceId, turnId, 'W1 cold writer input.'),
    triggerActor: { kind: 'user', id: ownerUserId },
    requestedAgentId: pkg.agent.agentId,
  });
  const targetIdentity = {
    targetId: `w1-target-${randomUUID()}`,
    identityId: 'w1-host',
    deploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
  };
  const allocated = await transitionAdmittedNanoHostRuntimeTarget(native.value, {
    kind: 'allocate',
    ...targetIdentity,
    observedAt: new Date().toISOString(),
  });
  if (allocated.state !== 'ready' || !allocated.value)
    throw new Error('W1 target allocation failed.');
  const ready = await transitionAdmittedNanoHostRuntimeTarget(native.value, {
    kind: 'ready',
    ...targetIdentity,
    connectionGeneration: allocated.value.connectionGeneration,
    ready: true,
    freshEmpty: true,
    predecessorFenced: true,
    physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
    receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
    observedAt: new Date().toISOString(),
  });
  if (ready.state !== 'ready' || !ready.value) throw new Error('W1 target readiness failed.');
  const target = ready.value;
  const admitted = await native.value.owner.readRuntimeTarget(target.targetId);
  if (admitted.state !== 'ready') {
    throw new Error(
      `W1 target snapshot: ${admitted.state === 'unavailable' ? admitted.reason : admitted.state}`
    );
  }
  const attempt = submitTestNanoHostWorkerLease(
    coreDb,
    admission,
    `w1-binding-${randomUUID()}`,
    {
      launchId,
      packageSnapshotId: pkg.snapshotId,
      workerControlTokenHash: 'a'.repeat(64),
      workerInferenceTokenHash: 'b'.repeat(64),
      workerCapabilityTokenHash: 'c'.repeat(64),
    },
    {
      nativePath: serverStoragePath(dataRoot, 'nanohost'),
      readyTarget: target,
      admittedTarget: admitted.value,
    }
  );
  const { lease } = readRetainedNanoHostSubmission(coreDb, attempt.attemptId)!;
  const { grant } = lease;
  const physicalAt = new Date(Date.parse(attempt.createdAt) + 3_000).toISOString();
  const fenceRef = `worker-backend:${attempt.attemptId}:${physicalAt}`;
  const [materialize, terminal, release] = prepareWorkerTurnJournalIntents(
    workspace,
    pkg,
    attempt,
    { backendKind: 'nanohost', targetId: target.targetId, allocationRef: attempt.bindingRef }
  );
  if (!materialize || !terminal || !release)
    throw new Error('W1 missing Workspace journal intents.');
  const occurrence = (
    stepId: string,
    kind: ExecutionJournalIntent['control']['kind'],
    operation: string
  ): ExecutionJournalIntent => ({
    ...materialize,
    stepId,
    control: { ...materialize.control, kind, invocationId: stepId },
    carriage: { ...materialize.carriage, operation },
    span: { ...materialize.span, spanId: sha256CanonicalJson(stepId).slice(0, 16) },
  });
  const output = occurrence('w1-output', 'collect', 'worker.collect.publication');
  const evidence = occurrence('w1-transcript', 'collect', 'worker.collect.transcript');
  const collection = occurrence('w1-capture', 'collect', 'worker.collect.capture');
  const consumeKey = {
    harnessBindingRef: 'w1-harness',
    operationId: 'd'.repeat(64),
    sequence: 1,
    resultFingerprint: 'e'.repeat(64),
  };
  const consumeDraft = occurrence('w1-consume', 'consume-receipt', 'turn.start');
  const consume = {
    ...consumeDraft,
    control: { ...consumeDraft.control, inputRefs: [consumeKey.resultFingerprint] },
    carriage: {
      operation: 'turn.start',
      bindingRef: consumeKey.harnessBindingRef,
      requestId: consumeKey.operationId,
      sequence: consumeKey.sequence,
    },
  };
  const session = (await admittedRecoveryLease(coreDb, lease)).session;
  const cleanupDraft = occurrence('w1-cleanup', 'inspect-cleanup', 'worker.inspect-cleanup');
  const cleanupStep = {
    ...cleanupDraft,
    control: {
      ...cleanupDraft.control,
      inputRefs: [turnId, pkg.snapshotId],
      target: { ...cleanupDraft.control.target!, backendKind: session.backendKind },
    },
    carriage: { ...cleanupDraft.carriage, bindingRef: attempt.bindingRef },
  };
  for (const intent of [
    materialize,
    terminal,
    release,
    output,
    evidence,
    collection,
    consume,
    cleanupStep,
  ]) {
    storage.recordWorkspaceIntent(intent);
  }
  for (const intent of [
    materialize,
    output,
    evidence,
    collection,
    consume,
    cleanupStep,
    terminal,
    release,
  ]) {
    const root = readExecutionJournalRoot(workspace, intent.execution.ref);
    storage.settleWorkspaceStep({
      ref: { execution: root.ref, stepId: intent.stepId },
      expectedExecutionRevision: root.revision,
      state: 'completed',
      outputRefs:
        intent === release
          ? [fenceRef]
          : intent === consume
            ? [consumeKey.resultFingerprint]
            : intent === cleanupStep
              ? [session.backendSessionId]
              : [],
      span: {
        ...intent.span,
        endTimeUnixNano: intent.span.startTimeUnixNano,
        status: { code: 'OK' },
      },
      nextPhase: intent === release ? 'closed' : intent === terminal ? 'closing' : 'open',
      terminalCause: 'completed',
      exclusionRefs: intent === release ? [] : root.exclusionRefs,
    });
  }
  storage.recordHarnessConsumption(
    consumeKey,
    canonicalJsonText({
      workspaceId,
      turnId,
      executionId: release.execution.ref.executionId,
      stepId: consume.stepId,
    }),
    physicalAt
  );
  acceptSchedulerExecutionObservation(coreDb, {
    ...grant,
    disposition: 'accepted',
    execution: 'terminal',
    outcomeRef: `turn:${turnId}:completed`,
    fenceRef,
  });
  markSchedulerExecutionAttemptClosing(coreDb, {
    attemptId: attempt.attemptId,
    cause: 'restart-native-recovery',
    now: () => physicalAt,
  });
  const closingLease = readRetainedNanoHostSubmission(coreDb, attempt.attemptId)!.lease;
  const cleanupProof = {
    kind: 'workspace-cleaned' as const,
    step: { execution: cleanupStep.execution.ref, stepId: cleanupStep.stepId },
    invocationId: cleanupStep.control.invocationId,
  };
  expect(storage.cleanupInspection(workspaceId, cleanupProof, session)).toBe(true);
  for (const decision of [
    { kind: 'transition' as const, toState: 'cleanup-pending' as const, target },
    {
      kind: 'transition' as const,
      toState: 'physical-cleaned' as const,
      target,
      cleanupResult: cleanupProof,
    },
    { kind: 'finish-cleanup' as const },
  ]) {
    const current = await admittedRecoveryLease(coreDb, closingLease);
    expect(
      (
        await native.value.owner.classifyRecovery({
          ...decision,
          lease: closingLease,
          expectedSession: current.session,
          expectedRecovery: current.proof,
          observedAt: physicalAt,
        })
      ).state
    ).toBe('ready');
  }
  const client = getControlStoreWorkerClient();
  const wsPath = workspaceDbPath(dataRoot, workspaceId);
  const workspaceKey = `workspace:${wsPath}`;
  const coreScope = nativeProductScope(dataRoot, { kind: 'server' });
  const coreKey = `core:${coreScope.path}`;
  if (workspace.sqlite.open) workspace.sqlite.close();
  await client.close(workspaceKey);
  const sharing = createWorkspaceSharingOperationImplementations({
    coreDb,
    store,
    inflightCommands: new WeakMap(),
  });
  const adminActor = {
    kind: 'token' as const,
    userId: adminAccount.user.id,
    tokenId: adminToken.tokenId,
    tokenScope: 'server-admin' as const,
  };
  const revision = readPublishedWorkspaceRevision(coreDb, workspaceId);
  const retire = (requestId = randomUUID()) =>
    sharing['workspace.retire-quarantined'](
      {
        workspaceId,
        requestId,
        expectedRegistryRevision: revision,
        confirmation: `retire-quarantined-workspace:${workspaceId}:${revision}`,
      },
      {
        actor: adminActor,
        publicRequestId: requestId,
        recheckAdmission: () => {},
      } as Parameters<(typeof sharing)['workspace.retire-quarantined']>[1]
    );
  return {
    dataRoot,
    coreDb,
    store,
    workspaceId,
    wsPath,
    workspaceKey,
    coreKey,
    attemptId: attempt.attemptId,
    fenceRef,
    grant,
    native,
    client,
    revision,
    retire,
  };
}

describe('S4P W1 — M2 cold writer and historical cleanup admission', () => {
  /** The active registry alone cannot reopen a cold Workspace for successor recovery. */
  it('S4P FIX-1 successor recovery posts no cold Workspace open after ordinary admission closes', async () => {
    const f = await prepareColdTerminalReleaseAttempt('openkit-s4p-fix-1-successor-');
    await f.client.closeWorkspaceMutations(f.dataRoot, f.workspaceId);
    expect(f.client.isWorkspaceMutationClosed(f.dataRoot, f.workspaceId)).toBe(true);
    expect(
      f.coreDb.sqlite
        .prepare('SELECT status FROM workspace_registry WHERE workspace_id = ?')
        .get(f.workspaceId)
    ).toEqual({ status: 'active' });

    const attempt = requireSchedulerExecutionAttempt(f.coreDb, f.attemptId);
    const opensBefore = posted('open', f.workspaceKey).length;
    const recovery = await result(
      f.native.value.owner.recoverUndeliveredSuccessor(attempt, 'teardown')
    );
    expect(posted('open', f.workspaceKey)).toHaveLength(opensBefore);
    expect(recovery).toMatchObject({
      status: 'rejected',
      reason: { code: 'busy', commit: 'not-committed' },
    });
  }, 60_000);

  /** An existing retired row is terminal even before Boot restores its in-memory closure. */
  it('S4P FIX-1 preserves a pre-registration open and refuses a cold open of a retired registry row', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s4p-fix-1-registry-'));
    const storage = await createAttemptAbandonmentStorage(dataRoot);
    cleanup.push(async () => {
      await storage.close();
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const coreDb = storage.coreDb;
    const ownerUserId = ensureLocalUser(coreDb);
    const workspace = await createTestStore({ dataRoot }).createWorkspace('Registry owner');
    const scope = nativeProductScope(dataRoot, { kind: 'workspace', workspaceId: workspace.id });
    const database = `workspace:${scope.path}`;
    const client = getControlStoreWorkerClient();
    const open = () =>
      client.open({
        database,
        path: scope.path,
        dataRoot,
        create: false,
        initialize: 'workspace',
        productOwner: scope.owner,
        contentMount: scope.contentMount,
      });
    expect(posted('open', database)).toHaveLength(1);
    await client.close(database);
    recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId });
    // Model the persisted tombstone before Boot reconstructs the ordinary gate.
    coreDb.sqlite
      .prepare(
        "UPDATE workspace_registry SET status = 'retired', revision = 2 WHERE workspace_id = ?"
      )
      .run(workspace.id);
    expect(client.isWorkspaceMutationClosed(dataRoot, workspace.id)).toBe(false);
    const opening = await result(open());
    expect(posted('open', database)).toHaveLength(1);
    expect(opening).toMatchObject({
      status: 'rejected',
      reason: { code: 'owner-recovery-required', commit: 'not-committed' },
    });
  });

  // L0: retained writer entries cannot open a retired Workspace; the pre-Sandbox
  // cancel-untouched-preparation entry no longer exists.
  it.each(['writer', 'queue input'] as const)(
    'S4P FIX-1 refuses a cold %s while ordinary Workspace admission is closed',
    async (entry) => {
      const f = await prepareColdTerminalReleaseAttempt('openkit-s4p-fix-1-ordinary-');
      const attempt = requireSchedulerExecutionAttempt(f.coreDb, f.attemptId);
      const scope = nativeProductScope(f.dataRoot, {
        kind: 'workspace',
        workspaceId: f.workspaceId,
      });
      await f.client.closeWorkspaceMutations(f.dataRoot, f.workspaceId);
      const opensBefore = posted('open', f.workspaceKey).length;

      const enter = {
        writer: () =>
          f.client.open({
            database: f.workspaceKey,
            path: scope.path,
            dataRoot: f.dataRoot,
            create: false,
            initialize: 'workspace',
            productOwner: scope.owner,
            contentMount: scope.contentMount,
          }),
        'queue input': () =>
          stageSchedulerStartInput(f.dataRoot, attempt, randomUUID(), 'A new queue input.'),
      };
      const opening = await result<unknown>(enter[entry]());
      expect(posted('open', f.workspaceKey)).toHaveLength(opensBefore);
      expect(opening).toMatchObject({
        status: 'rejected',
        reason: { code: 'busy', commit: 'not-committed' },
      });
    },
    60_000
  );

  it('refuses terminal-release cold-open without a phantom native opening while retirement holds closed admission and after Core reopen', async () => {
    const f = await prepareColdTerminalReleaseAttempt('openkit-s4p-w1-retire-wins-');
    refuseScope(f.dataRoot, { scope: 'workspace', id: f.workspaceId, check: 'database' });
    const pausedBeforeRegistry = Promise.withResolvers<void>();
    observation.holdCoreSharing = true;
    observation.coreSharingCaptured = () => pausedBeforeRegistry.resolve();
    let retirementSettled = false;
    const retiring = f.retire().then((res) => {
      retirementSettled = true;
      return res;
    });
    try {
      await pausedBeforeRegistry.promise;
      expect(f.client.isWorkspaceMutationClosed(f.dataRoot, f.workspaceId)).toBe(true);
      expect(retirementSettled).toBe(false);
      expect(
        f.coreDb.sqlite
          .prepare('SELECT status, revision FROM workspace_registry WHERE workspace_id = ?')
          .get(f.workspaceId)
      ).toEqual({ status: 'active', revision: f.revision });

      const opensBefore = posted('open', f.workspaceKey).length;
      const beforeExclusions = readExecutionJournalRoot(f.coreDb, f.grant.execution).exclusionRefs;
      const beforeWorkspaceBytes = (() => {
        const reader = openWorkspaceReadDb(f.dataRoot, f.workspaceId);
        try {
          return reader.sqlite
            .prepare('SELECT id, revision, record_json FROM control_workspaces ORDER BY id')
            .all();
        } finally {
          reader.sqlite.close();
        }
      })();

      const duringPause = await result(
        f.native.value.owner.releaseTerminalScopes(f.attemptId, f.fenceRef, 'recovery')
      );
      expect(duringPause.status).toBe('rejected');
      expect(posted('open', f.workspaceKey)).toHaveLength(opensBefore);
      expect(readExecutionJournalRoot(f.coreDb, f.grant.execution).exclusionRefs).toEqual(
        beforeExclusions
      );
      expect(requireSchedulerExecutionAttempt(f.coreDb, f.attemptId).phase).toBe('closing');
      const afterPauseBytes = (() => {
        const reader = openWorkspaceReadDb(f.dataRoot, f.workspaceId);
        try {
          return reader.sqlite
            .prepare('SELECT id, revision, record_json FROM control_workspaces ORDER BY id')
            .all();
        } finally {
          reader.sqlite.close();
        }
      })();
      expect(afterPauseBytes).toEqual(beforeWorkspaceBytes);

      observation.releaseCoreSharing?.();
      const retired = await retiring;
      expect(retired.retirement).toMatchObject({
        status: 'retired',
        registryRevision: f.revision + 1,
      });

      await shutdownControlStoreWorkerClient();
      restoreWorkspaceRetirementAdmission({ coreDb: f.coreDb });
      const reopenedNative = await reopenAdmittedTestNanoHost(f.coreDb);
      const opensAfterReopen = posted('open', f.workspaceKey).length;
      const afterReopen = await result(
        reopenedNative.value.owner.releaseTerminalScopes(f.attemptId, f.fenceRef, 'recovery')
      );
      expect(afterReopen.status).toBe('rejected');
      expect(posted('open', f.workspaceKey)).toHaveLength(opensAfterReopen);
      expect(readExecutionJournalRoot(f.coreDb, f.grant.execution).exclusionRefs).toEqual(
        beforeExclusions
      );
      expect(requireSchedulerExecutionAttempt(f.coreDb, f.attemptId).phase).toBe('closing');
    } finally {
      observation.releaseCoreSharing?.();
      await retiring.catch(() => {});
    }
  }, 60_000);

  it('finishes cold terminal-release on a normal active Workspace and makes retirement wait when cold terminal-release acquires admission first', async () => {
    const active = await prepareColdTerminalReleaseAttempt('openkit-s4p-w1-active-');
    expect(
      active.coreDb.sqlite
        .prepare('SELECT status FROM workspace_registry WHERE workspace_id = ?')
        .pluck()
        .get(active.workspaceId)
    ).toBe('active');
    await active.native.value.owner.releaseTerminalScopes(
      active.attemptId,
      active.fenceRef,
      'recovery'
    );
    expect(readExecutionJournalRoot(active.coreDb, active.grant.execution).exclusionRefs).toEqual(
      []
    );
    expect(requireSchedulerExecutionAttempt(active.coreDb, active.attemptId).phase).toBe('closed');

    const racing = await prepareColdTerminalReleaseAttempt('openkit-s4p-w1-open-wins-');
    const releaseReachedCommit = Promise.withResolvers<void>();
    observation.holdTerminalRelease = true;
    observation.terminalReleaseCaptured = () => releaseReachedCommit.resolve();
    let releaseFinished = false;
    const inFlightRelease = racing.native.value.owner
      .releaseTerminalScopes(racing.attemptId, racing.fenceRef, 'recovery')
      .then(() => {
        releaseFinished = true;
      });
    let inFlightRetire: Promise<unknown> | undefined;
    try {
      await releaseReachedCommit.promise;
      expect(releaseFinished).toBe(false);
      refuseScope(racing.dataRoot, {
        scope: 'workspace',
        id: racing.workspaceId,
        check: 'database',
      });
      let retirementFinished = false;
      inFlightRetire = racing.retire().then((res) => {
        retirementFinished = true;
        return res;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(retirementFinished).toBe(false);
      expect(
        racing.coreDb.sqlite
          .prepare('SELECT status FROM workspace_registry WHERE workspace_id = ?')
          .pluck()
          .get(racing.workspaceId)
      ).toBe('active');

      observation.releaseTerminalRelease?.();
      await inFlightRelease;
      expect(releaseFinished).toBe(true);
      expect(readExecutionJournalRoot(racing.coreDb, racing.grant.execution).exclusionRefs).toEqual(
        []
      );
      const retired = (await inFlightRetire) as Awaited<ReturnType<typeof racing.retire>>;
      expect(retired.retirement).toMatchObject({
        status: 'retired',
        registryRevision: racing.revision + 1,
      });
    } finally {
      observation.releaseTerminalRelease?.();
      await inFlightRelease.catch(() => {});
      await inFlightRetire?.catch(() => {});
    }
  }, 60_000);

  it('keeps historical cleanup reads read-only with no serving writer across valid, missing, substituted and incomplete history', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s4p-w1-historical-'));
    const backupRoot = mkdtempSync(join(tmpdir(), 'openkit-s4p-w1-historical-bak-'));
    cleanup.push(async () => {
      rmSync(dataRoot, { recursive: true, force: true });
      rmSync(backupRoot, { recursive: true, force: true });
    });
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const ownerUserId = ensureLocalUser(coreDb);
    const store = createTestStore({ dataRoot });
    const target = await store.createWorkspace('Historical cleanup target');
    const foreign = await store.createWorkspace('Foreign substituted Workspace');
    recordWorkspaceOwnerMembership({ coreDb, workspaceId: target.id, ownerUserId });
    recordWorkspaceOwnerMembership({ coreDb, workspaceId: foreign.id, ownerUserId });
    const thread = await store.createThread(target.id, 'Historical Thread');
    await expect(
      getControlStoreWorkerClient().provisionServerOwner(dataRoot, serverWorkStorageDescriptor)
    ).resolves.toEqual({ state: 'ready', owner: 'server-work' });
    await expect(
      getControlStoreWorkerClient().provisionServerOwner(dataRoot, nanoHostStoreDescriptor)
    ).resolves.toEqual({ state: 'ready', owner: 'nanohost' });
    await shutdownControlStoreWorkerClient();
    const missingTurnId = allocateEntityId('tu');
    const requestId = randomUUID();
    const queueEntryId = `queue_${missingTurnId}`;
    createSchedulerAdmissionEntry(coreDb, {
      backendId: 'nanohost',
      profileRef: 'agent_codex_host',
      queueEntryId,
      requestId,
      requestedAgentId: 'agent_codex_host',
      threadId: thread.id,
      triggerActor: { kind: 'user', id: ownerUserId },
      turnId: missingTurnId,
      inputRef: schedulerFixtureInput(target.id, missingTurnId, 'Cancelled before Turn write.'),
      workspaceId: target.id,
    });
    cancelSchedulerAdmissionEntry(coreDb, { queueEntryId, workspaceId: target.id });
    const targetWorkspaceDb = openWorkspaceDb(dataRoot, target.id);
    applyScopedMigrations(targetWorkspaceDb);
    await openTestNativeWorkspace(targetWorkspaceDb);
    await upsertWorkerCheckpoint(targetWorkspaceDb, {
      contextDigest: null,
      goalId: null,
      iteration: 0,
      requestId,
      requestInputHash: `sha256:${requestId}`,
      stage: 'failed',
      stopReason: 'error',
      taskId: null,
      threadId: thread.id,
      turnId: missingTurnId,
      workerSessionId: null,
      workspaceId: target.id,
    });
    targetWorkspaceDb.sqlite.close();
    coreDb.sqlite
      .prepare(
        "UPDATE workspace_registry SET status = 'retired', revision = 2 WHERE workspace_id = ?"
      )
      .run(target.id);
    await shutdownControlStoreWorkerClient();
    if (coreDb.sqlite.open) coreDb.sqlite.close();

    const targetPath = workspaceDbPath(dataRoot, target.id);
    const foreignPath = workspaceDbPath(dataRoot, foreign.id);
    const targetKey = `workspace:${targetPath}`;
    const opensStart = posted('open', targetKey).length;

    const validDryRun = await cleanCancelledAdmissionTaskCheckpoints({
      dataRoot,
      backupRoot: join(backupRoot, 'valid'),
      checkpoints: [{ workspaceId: target.id, threadId: thread.id, turnId: missingTurnId }],
    });
    expect(validDryRun.outcome).toBe('succeeded');
    expect(posted('open', targetKey)).toHaveLength(opensStart);

    // Substituted history control: foreign Workspace database placed at target path.
    cpSync(foreignPath, targetPath);
    const substituted = await cleanCancelledAdmissionTaskCheckpoints({
      dataRoot,
      backupRoot: join(backupRoot, 'substituted'),
      checkpoints: [{ workspaceId: target.id, threadId: thread.id, turnId: missingTurnId }],
    });
    expect(substituted.outcome).toBe('blocked');
    expect(posted('open', targetKey)).toHaveLength(opensStart);

    // Incomplete/corrupted history control: truncated non-SQLite bytes hold without writer open.
    writeFileSync(targetPath, 'incomplete historical authority bytes');
    const incomplete = await cleanCancelledAdmissionTaskCheckpoints({
      dataRoot,
      backupRoot: join(backupRoot, 'incomplete'),
      checkpoints: [{ workspaceId: target.id, threadId: thread.id, turnId: missingTurnId }],
    });
    expect(incomplete.outcome).toBe('blocked');
    expect(posted('open', targetKey)).toHaveLength(opensStart);

    // Missing history control: absent database holds and never initializes a missing file.
    rmSync(targetPath, { force: true });
    const missing = await cleanCancelledAdmissionTaskCheckpoints({
      dataRoot,
      backupRoot: join(backupRoot, 'missing'),
      checkpoints: [{ workspaceId: target.id, threadId: thread.id, turnId: missingTurnId }],
    });
    expect(missing.outcome).toBe('blocked');
    expect(existsSync(targetPath)).toBe(false);
    expect(posted('open', targetKey)).toHaveLength(opensStart);
  }, 60_000);
});
