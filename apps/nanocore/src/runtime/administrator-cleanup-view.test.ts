import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { AdministratorCleanupSourceObservationSchema } from '@openkit/app-api-schemas';
import { AdministratorCleanupItemSchema } from '@openkit/protocol/retained';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
  setDefaultServerAdminTokenId,
} from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';
import {
  DeploymentAdminRequiredError,
  requireCurrentDeploymentAdmin,
} from '../auth/operation-authorizer.js';
import { isThreadIdVisible } from '../auth/thread-visibility.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { formatCloseOccurrenceKey } from '../storage/core-write-ports.js';
import { type CoreDb, openCoreDb, serverStoragePath } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyMigrations } from '../storage/migrate.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import type { ControlRuntimeTargetInput } from '../storage/runtime-target-codecs.js';
import {
  openAdmittedTestNanoHost,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { sandboxFixture } from '../test-support/sandbox-fixture.js';
import { createTestHarnessOnReadySandbox } from '../test-support/sandbox-volume-fixture.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { TEST_CREATE_RECEIPT_STORE_ID } from '../test-support/stock-nanohost-peer.js';
import { transitionBackendSessionThroughOwner } from '../test-support/tail-port-a.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { readAllOwnerMembershipRows } from '../test-support/workspace-membership-location.js';
import { readRuntimeCleanupView } from './administrator-cleanup-view.js';
import { createNanoHostHarnessRuntime, openNanoHostHarnessHandle } from './nanohost-harness.js';
import { recordWorkerBackendSessionMaterializing } from './worker-backend-sessions.js';
import {
  createWorkerStorageBinding,
  getWorkerStorageBinding,
  markWorkerStoragePurgePending,
  reserveWorkerStorageAttachment,
  settleWorkerStoragePurge,
} from './worker-storage-binding-records.js';

// The reader stays synchronous. This test-only prelude gates the real native owner,
// then signals only after its actual SQLite COMMIT returns.
const snapshotNativeInterception = vi.hoisted(() => ({
  gate: undefined as SharedArrayBuffer | undefined,
  count: undefined as
    | { buffer: SharedArrayBuffer; sentinel: string; tables: readonly string[] }
    | undefined,
}));
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        const gateBuffer = snapshotNativeInterception.gate;
        const count = snapshotNativeInterception.count;
        if (gateBuffer === undefined && count === undefined) {
          super(filename, options);
        } else {
          const require = createRequire(import.meta.url);
          const prelude = `
            const {workerData, parentPort} = require('node:worker_threads');
            const Database = require(workerData.databaseModule);
            const gate = workerData.snapshotGate;
            const counts = workerData.cleanupCount;
            const sentinel = workerData.cleanupSentinel;
            if (gate) {
              const originalExec = Database.prototype.exec;
              let crossing = false;
              parentPort.on('message', frame => {
                const value = frame?.command;
                if (value?.operation === 'nanohost-owner' && value.mutation?.kind === 'backend-session' &&
                    value.mutation.input.kind === 'transition' &&
                    Atomics.compareExchange(gate, 0, 1, 0) === 1) {
                  crossing = true;
                  Atomics.store(gate, 1, 1);
                  Atomics.notify(gate, 1);
                  if (Atomics.wait(gate, 2, 0, 10000) === 'timed-out') {
                    throw new Error('Snapshot owner transition was not released.');
                  }
                }
              });
              Database.prototype.exec = function(sql) {
                const result = originalExec.call(this, sql);
                if (crossing && /^COMMIT$/i.test(sql)) {
                  crossing = false;
                  Atomics.store(gate, 4, this.pragma('synchronous', {simple: true}));
                  Atomics.store(gate, 3, 1);
                  Atomics.notify(gate, 3);
                }
                return result;
              };
              const originalPrepare = Database.prototype.prepare;
              Database.prototype.prepare = function(sql) {
                const statement = originalPrepare.apply(this, arguments);
                if (!/\\bFROM\\s+scheduler_execution_attempts\\b/i.test(String(sql))) return statement;
                const db = this;
                const iterate = statement.iterate;
                statement.iterate = function() {
                  if (Atomics.load(gate, 1) === 1 && Atomics.compareExchange(gate, 6, 0, 2) === 0) {
                    Atomics.store(gate, 2, 1);
                    Atomics.notify(gate, 2);
                    const wait = Atomics.wait(gate, 3, 0, 5000);
                    Atomics.store(gate, 5, db.inTransaction ? 1 : 0);
                    Atomics.store(gate, 6, wait === 'timed-out' || Atomics.load(gate, 3) !== 1 ? 0 : 1);
                    if (Atomics.load(gate, 6) !== 1) {
                      throw new Error('The owner did not commit before the snapshot reader resumed.');
                    }
                  }
                  return iterate.apply(statement, arguments);
                };
                return statement;
              };
            }
            if (counts) {
              // counts: [0] rows consumed from any cleanup source table while armed,
              // [1] the bounded attempt prefix was prepared, [2] armed, [3] bit mask of
              // cleanup source tables prepared or read while armed.
              const tables = workerData.cleanupTables;
              const originalPrepare = Database.prototype.prepare;
              Database.prototype.prepare = function(sql) {
                const statement = originalPrepare.apply(this, arguments);
                const text = String(sql);
                let mask = 0;
                tables.forEach((table, index) => {
                  if (new RegExp('\\\\b(?:FROM|JOIN)\\\\s+' + table + '\\\\b', 'i').test(text)) mask |= 1 << index;
                });
                if (mask === 0) return statement;
                const armed = () => Atomics.load(counts, 2) === 1;
                const select = () => { if (armed()) Atomics.or(counts, 3, mask); };
                const consume = (n) => { if (armed()) Atomics.add(counts, 0, n); };
                select();
                if (/FROM\\s+scheduler_execution_attempts\\b[\\s\\S]*ORDER BY attempt\\.attempt_id LIMIT/i.test(text)) {
                  Atomics.store(counts, 1, 1);
                }
                const iterate = statement.iterate;
                statement.iterate = function*() {
                  select();
                  for (const row of iterate.apply(statement, arguments)) {
                    consume(1);
                    // The count sentinel proves omission. An invalid preparation on it must stay unread.
                    yield row && row.attemptId === sentinel ? { ...row, claim: null } : row;
                  }
                };
                const all = statement.all;
                statement.all = function() {
                  select();
                  const rows = all.apply(statement, arguments);
                  consume(rows.length);
                  return rows;
                };
                const get = statement.get;
                statement.get = function() {
                  select();
                  const row = get.apply(statement, arguments);
                  if (row !== undefined) consume(1);
                  return row;
                };
                return statement;
              };
            }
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
              ...(gateBuffer ? { snapshotGate: new Int32Array(gateBuffer) } : {}),
              ...(count
                ? {
                    cleanupCount: new Int32Array(count.buffer),
                    cleanupSentinel: count.sentinel,
                    cleanupTables: [...count.tables],
                  }
                : {}),
            },
          });
        }
      }
    },
  };
});

const NOW = '2026-10-16T00:00:10.000Z';
const CREATED = '2026-10-16T00:00:00.000Z';
const SOURCES = [
  'execution-attempt',
  'backend-session',
  'harness-handle',
  'sandbox-runtime',
  'worker-storage',
] as const;
const TABLES = [
  'scheduler_execution_attempts',
  'worker_backend_sessions',
  'harness_residency',
  'sandbox_runtime_records',
  'worker_storage_bindings',
] as const;
const OWNER_PATHS = [
  'docs/specs/20260703-durable_scheduler_design.md',
  'docs/specs/20260802-nanohost_runtime_and_transport.md',
  'docs/specs/20260802-nanohost_runtime_and_transport.md',
  'docs/specs/20260802-nanohost_runtime_and_transport.md',
  'docs/specs/20260910-persistent_worker_volumes.md',
];
const PRIVATE = 'private-cleanup-canary';
type NativeFixture = {
  storage: Awaited<ReturnType<typeof openAdmittedTestNanoHost>>;
  sqlite: Database.Database;
};
const nativeFixtures = new Map<string, NativeFixture>();
const fixtures: Array<{ coreDb: CoreDb; dataRoot: string }> = [];

function nativeFixture(coreDb: CoreDb): NativeFixture {
  return nativeFixtures.get(coreDb.dataRoot)!;
}

function fixtureDeployment(coreDb: CoreDb) {
  return readDataRootLayoutMarker(coreDb.dataRoot).deploymentId;
}

async function fixtureTarget(coreDb: CoreDb, input: ControlRuntimeTargetInput) {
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
    nativeFixture(coreDb).storage.value,
    input,
    closeIdentity ? { occurrenceId: closeIdentity.originalOccurrenceKey, closeIdentity } : undefined
  );
  if (result.state !== 'ready' || !result.value)
    throw new Error('Fixture RuntimeTarget did not settle.');
  return result.value;
}

/** Builds current identity, Token, Workspace and NanoHost authority through their real owners. */
async function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'administrator-cleanup-'));
  const coreDb = openCoreDb(dataRoot);
  fixtures.push({ coreDb, dataRoot });
  applyMigrations(coreDb);
  coreDb.sqlite.pragma('journal_mode = WAL');
  const storage = await openAdmittedTestNanoHost(coreDb);
  const sqlite = new Database(serverStoragePath(dataRoot, 'nanohost'), { fileMustExist: true });
  nativeFixtures.set(dataRoot, { storage, sqlite });
  ensureLocalUser(coreDb);
  recordWorkspaceOwnerMembership({
    coreDb,
    workspaceId: 'ws_00000000-0000-740d-a2ee-b63efda55617',
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
  });
  coreDb.sqlite
    .prepare(
      `INSERT INTO users (id, display_name, email, email_verified, created_at, updated_at, kind, status) VALUES ('usr_00000000-0000-7add-9824-527f8e1d47e2', 'Administrator', 'cleanup@example.invalid', 0, 0, 0, 'human', 'active')`
    )
    .run();
  const token = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId: 'usr_00000000-0000-7add-9824-527f8e1d47e2',
    scope: 'server-admin',
    workspaceIds: [],
    now: new Date(CREATED),
    expiresAt: '2099-01-01T00:00:00.000Z',
  });
  const actor: Actor = {
    kind: 'token',
    userId: 'usr_00000000-0000-7add-9824-527f8e1d47e2',
    tokenId: token.tokenId,
    tokenScope: 'server-admin',
  };
  const target = await fixtureTarget(coreDb, {
    kind: 'allocate',
    deploymentId: fixtureDeployment(coreDb),
    identityId: 'identity_cleanup',
    targetId: 'target_cleanup',
    observedAt: CREATED,
  });
  await fixtureTarget(coreDb, {
    kind: 'ready',
    connectionGeneration: target.connectionGeneration,
    deploymentId: target.deploymentId,
    identityId: target.identityId,
    targetId: target.targetId,
    freshEmpty: true,
    predecessorFenced: true,
    ready: true,
    physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
    receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
    observedAt: CREATED,
  });
  return { coreDb, dataRoot, actor, token };
}

/** Creates one opaque native Sandbox record for a UTF-8 byte-budget proof. */
function sandbox(sandboxId: string) {
  return {
    adapterId: 'pi',
    adapterVersion: '1',
    harnessInstanceId: 'harness_cleanup',
    harnessBindingRef: 'harness_binding_cleanup',
    harnessCompatibilityKey: 'b'.repeat(64),
    imageDigest: `sha256:${'c'.repeat(64)}`,
    originPhysicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
    sandboxBindingRef: 'sandbox_binding_cleanup',
    sandboxCompatibilityKey: 'd'.repeat(64),
    sandboxIntegrationBindingRef: 'integration_cleanup',
    sandboxRuntimeId: sandboxId,
    runtimeTargetId: 'target_cleanup',
    timestamp: CREATED,
  } as const;
}

/** Creates an exact prepared attempt without launching a Worker or opening Workspace content. */
function attempt(coreDb: CoreDb, label = 'attempt_001') {
  const id = testEntityId('attempt', label);
  const entry = createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue_${id}`,
    triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
    workspaceId: 'ws_00000000-0000-740d-a2ee-b63efda55617',
    threadId: testEntityId('th', `thread_${id}`),
    turnId: testEntityId('tu', `turn_${id}`),
    inputRef: schedulerFixtureInput(
      'ws_00000000-0000-740d-a2ee-b63efda55617',
      testEntityId('tu', `turn_${id}`),
      PRIVATE
    ),
    requestedAgentId: 'agent_cleanup',
    now: () => CREATED,
  });
  return recordTestExecutionAttempt(coreDb, {
    entry,
    attemptId: id,
    launchId: testEntityId('launch', `session_${id}`),
    inputRef: `package_${id}`,
    bindingRef: `binding_${id}`,
    sessionCompatibilityKey: 'b'.repeat(64),
    now: () => CREATED,
  });
}

/** Composes each actual Core record producer; physical effects are never requested. */
async function populate(coreDb: CoreDb, sandboxId = testEntityId('sbxi', 'sandbox_cleanup')) {
  const execution = attempt(coreDb);
  await recordWorkerBackendSessionMaterializing(coreDb, {
    identity: {
      launchId: execution.launchId!,
      backendKind: 'openshell',
      backendSessionId: sandboxId,
      deploymentId: fixtureDeployment(coreDb),
      packageSnapshotId: execution.inputRef!,
      runtimeTargetId: 'target_cleanup',
      stagingDirectoryRef: `server/runtime/${PRIVATE}`,
      transientProviderInstanceId: null,
    },
    backendVersion: null,
    lineage: {
      workspaceId: execution.workspaceId,
      threadId: execution.threadId,
      turnId: execution.turnId,
    },
    backendLineage: { kind: 'reference', imageRef: `registry.example/${PRIVATE}` },
    sandboxBindingRef: execution.bindingRef!,
    now: () => CREATED,
  });
  await createTestHarnessOnReadySandbox(
    coreDb,
    nativeFixture(coreDb).storage.value.owner,
    sandbox(sandboxId)
  );
  await openNanoHostHarnessHandle(nativeFixture(coreDb).storage.value.owner, {
    bindingCompatibilityKey: 'b'.repeat(64),
    launchId: execution.launchId!,
    harnessHandleId: 'binding_cleanup',
    effectiveSetupGeneration: 1,
    harnessInstanceId: 'harness_cleanup',
    threadId: execution.threadId,
    workspaceId: execution.workspaceId,
    timestamp: CREATED,
  });
  // Retained pre-admission idle records have no contributors; this isolated fixture has no live writer.
  const storage = createWorkerStorageBinding(nativeFixture(coreDb), {
    // Order this publishable record before the private V1 attachment.
    storageRef: 'wst_00000000-0000-7000-8000-000000000001',
    deploymentId: fixtureDeployment(coreDb),
    layout: {
      family: 'worker',
      version: '1',
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      platform: { architecture: 'amd64', os: 'linux' },
      targets: [{ target: '/workspace' }],
    },
    now: CREATED,
    runtimeTargetId: 'target_cleanup',
    workspaceId: 'ws_00000000-0000-740d-a2ee-b63efda55617',
  });
  return { execution, storage };
}

/** Hides one real source table so the bounded reader reports that source unavailable. */
function failAdmittedCleanupSource(coreDb: CoreDb, table: (typeof TABLES)[number]) {
  const sqlite =
    table === 'scheduler_execution_attempts' ? coreDb.sqlite : nativeFixture(coreDb).sqlite;
  const relation = sqlite.prepare('SELECT type FROM sqlite_master WHERE name = ?').get(table) as
    | { type: 'table' | 'view' }
    | undefined;
  if (relation?.type === 'view') sqlite.exec(`DROP VIEW ${table}`);
  else sqlite.exec(`ALTER TABLE ${table} RENAME TO ${table}_held`);
}

/** Calls the runtime seam with trusted context and fixed public ceilings. */
async function read(
  input: Awaited<ReturnType<typeof fixture>>,
  maxEntries = 100,
  maxBytes = 262144,
  unavailableTable?: (typeof TABLES)[number]
) {
  if (unavailableTable) failAdmittedCleanupSource(input.coreDb, unavailableTable);
  const native = nativeFixture(input.coreDb).storage.value.owner;
  const result = await readRuntimeCleanupView({
    coreDb: input.coreDb,
    nanoHostCleanupOwner: {
      state: 'ready',
      value: { readSnapshot: native.readSnapshot.bind(native) },
    },
    actor: input.actor,
    now: new Date(NOW),
    maxEntries,
    maxBytes,
  });
  for (const item of result.items) expect(AdministratorCleanupItemSchema.parse(item)).toEqual(item);
  for (const source of result.sources)
    expect(AdministratorCleanupSourceObservationSchema.parse(source)).toEqual(source);
  return result;
}

/** Captures both journals independently of the projected field whitelist. */
function rows(coreDb: CoreDb) {
  return [coreDb.sqlite, nativeFixture(coreDb).sqlite].map((sqlite) => {
    const tables = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>;
    return tables.map(({ name }) => ({
      name,
      rows: sqlite.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).all(),
    }));
  });
}

/** Captures file identities and bytes, including unexpected discoveries or cleanup results. */
function files(root: string, directory = root): Array<[string, string]> {
  return readdirSync(directory)
    .sort()
    .flatMap((name): Array<[string, string]> => {
      const path = join(directory, name);
      return statSync(path).isDirectory()
        ? files(root, path)
        : [[relative(root, path), createHash('sha256').update(readFileSync(path)).digest('hex')]];
    });
}

afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  snapshotNativeInterception.gate = undefined;
  snapshotNativeInterception.count = undefined;
  vi.restoreAllMocks();
  for (const entry of fixtures.splice(0)) {
    nativeFixtures.get(entry.dataRoot)?.sqlite.close();
    nativeFixtures.delete(entry.dataRoot);
    if (entry.coreDb.sqlite.open) entry.coreDb.sqlite.close();
    rmSync(entry.dataRoot, { recursive: true, force: true });
  }
});

describe('administrator runtime cleanup view', () => {
  it('declares all five empty runtime sources without inferring cleanup certainty', async () => {
    const result = await read(await fixture());
    expect(result).toEqual({
      observedAt: NOW,
      items: [],
      sources: SOURCES.map((source) => ({
        source,
        availability: 'available',
        incomplete: false,
        reasons: [],
      })),
      incomplete: false,
    });
  });

  it('projects all five actual producers with source identity, original timestamps and no private material', async () => {
    const input = await fixture();
    const { execution, storage } = await populate(input.coreDb);
    const result = await read(input);
    expect(result.sources.map((source) => source.source)).toEqual(SOURCES);
    expect(result.items.map((item) => item.source)).toEqual(SOURCES);
    expect(result.items.map((item) => item.sourceOwner)).toEqual(OWNER_PATHS);
    expect(
      result.items.every((item) => item.observedAt === NOW && item.sourceUpdatedAt === CREATED)
    ).toBe(true);
    expect(result.items[0]?.target).toMatchObject({
      attemptId: execution.attemptId,
      workspaceId: 'ws_00000000-0000-740d-a2ee-b63efda55617',
      threadId: execution.threadId,
      turnId: execution.turnId,
      launchId: execution.launchId,
    });
    expect(result.items[1]?.target).toMatchObject({ attemptId: execution.attemptId });
    expect(result.items[2]?.target).toMatchObject({
      harnessHandleId: 'binding_cleanup',
      launchId: execution.launchId,
    });
    expect(result.items[3]?.target).toMatchObject({
      sandboxRuntimeId: testEntityId('sbxi', 'sandbox_cleanup'),
      runtimeTargetId: 'target_cleanup',
    });
    expect(result.items[4]?.target).toMatchObject({
      storageRef: storage.storageRef,
      workspaceId: 'ws_00000000-0000-740d-a2ee-b63efda55617',
      runtimeTargetId: 'target_cleanup',
    });
    expect(result.items[0]?.state).toMatchObject({ phase: 'open', disposition: 'not_accepted' });
    expect(result.items[1]?.state).toMatchObject({
      state: 'materializing',
      workspaceHandoffState: 'pending',
      physicalCleanedAt: null,
      physicalEpochRelation: 'same',
    });
    expect(result.items[2]?.state).toMatchObject({
      participantState: null,
      turnOccupied: false,
      cleanupState: 'clean',
    });
    expect(result.items[3]?.state).toMatchObject({
      lifecycleState: 'open',
      healthState: 'ready',
      drainState: 'accepting',
      cleanupState: 'clean',
      physicalEpochRelation: 'same',
    });
    expect(result.items[4]?.state).toMatchObject({
      state: 'idle',
      revision: 1,
      purgedAt: null,
    });
    expect(JSON.stringify(result)).not.toContain(PRIVATE);
    expect(JSON.stringify(result)).not.toMatch(
      /(?:stagingDirectoryRef|preparationInputJson|backendSessionId|imageDigest|scopeDigest|targetsJson|nativeHandleDigest|terminalCause)/
    );
    expect(result.sources.filter((source) => source.incomplete)).toEqual([
      {
        source: 'worker-storage',
        availability: 'unavailable',
        incomplete: true,
        reasons: ['source_unavailable'],
      },
    ]);
    expect(result.incomplete).toBe(true);
  });

  it('does not substitute row timestamps or observation time for absent source cleanup proof', async () => {
    const input = await fixture();
    await populate(input.coreDb);
    const result = await read(input);
    for (const item of result.items) {
      expect(item.evidence).toEqual({ kind: 'unknown', reason: 'missing' });
      expect(item.nextInspection).toEqual({
        kind: 'source-record',
        sourceOwner: item.sourceOwner,
        target: item.target,
      });
    }
    expect(result.sources.filter((source) => source.incomplete)).toEqual([
      {
        source: 'worker-storage',
        availability: 'unavailable',
        incomplete: true,
        reasons: ['source_unavailable'],
      },
    ]);
    expect(result.incomplete).toBe(true);
  });

  it('records backend physical cleanup with its original proof timestamp and exact source target', async () => {
    const input = await fixture();
    const { execution } = await populate(input.coreDb);
    await nativeFixture(input.coreDb).storage.value.owner.backendSession({
      kind: 'transition',
      attemptId: execution.attemptId,
      fromState: 'materializing',
      toState: 'cleanup-pending',
      observedAt: CREATED,
    });
    await nativeFixture(input.coreDb).storage.value.owner.backendSession({
      kind: 'transition',
      attemptId: execution.attemptId,
      fromState: 'cleanup-pending',
      toState: 'physical-cleaned',
      observedAt: CREATED,
    });
    await nativeFixture(input.coreDb).storage.value.owner.backendSession({
      kind: 'transition',
      attemptId: execution.attemptId,
      fromState: 'physical-cleaned',
      toState: 'cleaned',
      observedAt: NOW,
    });
    const result = await read(input);
    const backend = result.items.find((item) => item.source === 'backend-session')!;
    expect(backend.sourceUpdatedAt).toBe(NOW);
    expect(backend.state).toEqual({
      state: 'cleaned',
      workspaceHandoffState: 'pending',
      physicalCleanedAt: CREATED,
      physicalEpochRelation: 'same',
    });
    expect(backend.evidence).toEqual({
      kind: 'recorded',
      recordedAt: CREATED,
      reference: backend.target,
    });
    expect(result.items.find((item) => item.source === 'execution-attempt')?.state).toEqual({
      phase: 'open',
      disposition: 'not_accepted',
    });
  });

  it('keeps contradictory backend state and proof explicit instead of inferring cleanup', async () => {
    const input = await fixture();
    await populate(input.coreDb);
    nativeFixture(input.coreDb)
      .sqlite.prepare('UPDATE worker_backend_sessions SET physical_cleaned_at = ?')
      .run(CREATED);
    const result = await read(input);
    const backend = result.items.find((item) => item.source === 'backend-session')!;
    expect(backend.state).toMatchObject({ state: 'materializing', physicalCleanedAt: CREATED });
    expect(backend.evidence).toEqual({ kind: 'unknown', reason: 'contradictory' });
  });

  it('preserves stale Epoch uncertainty when current connection readiness is lost', async () => {
    const input = await fixture();
    await populate(input.coreDb);
    await fixtureTarget(input.coreDb, {
      kind: 'close',
      targetId: 'target_cleanup',
      closedGeneration: 1,
      authoritativeGeneration: null,
      observedAt: NOW,
    });
    const result = await read(input);
    for (const source of ['backend-session', 'sandbox-runtime']) {
      const item = result.items.find((entry) => entry.source === source)!;
      expect(item.state).toMatchObject({ physicalEpochRelation: 'unknown' });
      expect(item.evidence).toEqual({ kind: 'unknown', reason: 'stale' });
    }
    expect(result.sources.filter((source) => source.incomplete)).toEqual([
      {
        source: 'worker-storage',
        availability: 'unavailable',
        incomplete: true,
        reasons: ['source_unavailable'],
      },
    ]);
    expect(result.incomplete).toBe(true);
  });

  it('preserves a recorded historical backend cleanup receipt after current readiness is lost', async () => {
    const input = await fixture();
    const { execution } = await populate(input.coreDb);
    await nativeFixture(input.coreDb).storage.value.owner.backendSession({
      kind: 'transition',
      attemptId: execution.attemptId,
      fromState: 'materializing',
      toState: 'cleanup-pending',
      observedAt: CREATED,
    });
    await nativeFixture(input.coreDb).storage.value.owner.backendSession({
      kind: 'transition',
      attemptId: execution.attemptId,
      fromState: 'cleanup-pending',
      toState: 'physical-cleaned',
      observedAt: CREATED,
    });
    await fixtureTarget(input.coreDb, {
      kind: 'close',
      targetId: 'target_cleanup',
      closedGeneration: 1,
      authoritativeGeneration: null,
      observedAt: NOW,
    });
    const result = await read(input);
    const backend = result.items.find((item) => item.source === 'backend-session')!;
    expect(backend.state).toMatchObject({
      state: 'physical-cleaned',
      physicalCleanedAt: CREATED,
      physicalEpochRelation: 'unknown',
    });
    expect(backend.evidence).toEqual({
      kind: 'recorded',
      recordedAt: CREATED,
      reference: backend.target,
    });
  });

  it('reports a different freshly admitted physical Epoch without manufacturing cleanup proof', async () => {
    const input = await fixture();
    await populate(input.coreDb);
    await fixtureTarget(input.coreDb, {
      kind: 'close',
      targetId: 'target_cleanup',
      closedGeneration: 1,
      authoritativeGeneration: null,
      observedAt: NOW,
    });
    const successor = await fixtureTarget(input.coreDb, {
      kind: 'allocate',
      targetId: 'target_cleanup',
      identityId: 'identity_cleanup',
      deploymentId: fixtureDeployment(input.coreDb),
      observedAt: NOW,
    });
    await fixtureTarget(input.coreDb, {
      kind: 'ready',
      connectionGeneration: successor.connectionGeneration,
      deploymentId: successor.deploymentId,
      identityId: successor.identityId,
      targetId: successor.targetId,
      physicalEpoch: 'hepoch_019af584-eeee-7abc-8123-456789abcdef',
      receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
      freshEmpty: true,
      predecessorFenced: true,
      ready: true,
      observedAt: NOW,
    });
    const result = await read(input);
    for (const source of ['backend-session', 'sandbox-runtime']) {
      const item = result.items.find((entry) => entry.source === source)!;
      expect(item.state).toMatchObject({ physicalEpochRelation: 'different' });
      expect(item.evidence.kind).toBe('unknown');
    }
  });

  it('records retained-storage purge only from the exact settled purge timestamp', async () => {
    const input = await fixture();
    const { storage } = await populate(input.coreDb);
    const pending = markWorkerStoragePurgePending(nativeFixture(input.coreDb), {
      storageRef: storage.storageRef,
      expectedRevision: storage.revision,
      now: CREATED,
      authorizePurge: () =>
        Boolean(requireCurrentDeploymentAdmin(input.coreDb, input.actor, new Date(NOW))),
      hasSurvivingReferences: () =>
        Boolean(
          nativeFixture(input.coreDb)
            .sqlite.prepare(
              'SELECT 1 FROM worker_storage_contributors WHERE storage_ref = ? LIMIT 1'
            )
            .get(storage.storageRef)
        ),
    });
    const settled = settleWorkerStoragePurge(nativeFixture(input.coreDb), {
      storageRef: storage.storageRef,
      expectedRevision: pending.revision,
      outcome: 'purged',
      now: CREATED,
    });
    nativeFixture(input.coreDb)
      .sqlite.prepare('UPDATE worker_storage_bindings SET updated_at = ? WHERE storage_ref = ?')
      .run(NOW, storage.storageRef);
    const result = await read(input);
    const item = result.items.find((entry) => entry.source === 'worker-storage')!;
    expect(item.state).toEqual({ state: 'purged', revision: settled.revision, purgedAt: CREATED });
    expect(item.sourceUpdatedAt).toBe(NOW);
    expect(item.evidence).toEqual({
      kind: 'recorded',
      recordedAt: CREATED,
      reference: item.target,
    });
  });

  it.each(['ordinary', 'readonly', 'disabled', 'revoked', 'expired'] as const)(
    'refuses %s authority before enumerating any runtime source',
    async (kind) => {
      const input = await fixture();
      await populate(input.coreDb);
      if (kind === 'ordinary' || kind === 'readonly') {
        const scope = kind === 'readonly' ? 'workspace-readonly' : 'workspace';
        const issued = createOpenKitAccessTokenRecord(input.coreDb, {
          ownerUserId: 'usr_00000000-0000-7add-9824-527f8e1d47e2',
          scope,
          workspaceIds: ['ws_00000000-0000-740d-a2ee-b63efda55617'],
          expiresAt: '2099-01-01T00:00:00.000Z',
        });
        input.actor = {
          kind: 'token',
          userId: 'usr_00000000-0000-7add-9824-527f8e1d47e2',
          tokenId: issued.tokenId,
          tokenScope: scope,
        };
      } else if (kind === 'disabled') {
        input.coreDb.sqlite
          .prepare(
            "UPDATE users SET status = 'disabled' WHERE id = 'usr_00000000-0000-7add-9824-527f8e1d47e2'"
          )
          .run();
      } else if (kind === 'revoked') {
        revokeOpenKitAccessTokenRecord(input.coreDb, input.token.tokenId, new Date(NOW));
      } else {
        input.coreDb.sqlite
          .prepare('UPDATE openkit_access_tokens SET expires_at = ? WHERE token_id = ?')
          .run(CREATED, input.token.tokenId);
      }
      const prepare = vi.spyOn(input.coreDb.sqlite, 'prepare');
      await expect(async () => read(input)).rejects.toBeInstanceOf(DeploymentAdminRequiredError);
      expect(
        prepare.mock.calls.filter(([sql]) => TABLES.some((table) => sql.includes(table)))
      ).toEqual([]);
    }
  );

  it('rechecks a previously successful administrator instead of retaining admission', async () => {
    const input = await fixture();
    await populate(input.coreDb);
    expect((await read(input)).items).toHaveLength(5);
    revokeOpenKitAccessTokenRecord(input.coreDb, input.token.tokenId, new Date(NOW));
    await expect(async () => read(input)).rejects.toBeInstanceOf(DeploymentAdminRequiredError);
  });

  it('uses the current selected administrator Token for a session without manufacturing membership', async () => {
    const input = await fixture();
    await populate(input.coreDb);
    expect(
      setDefaultServerAdminTokenId(
        input.coreDb,
        input.actor.userId,
        input.token.tokenId,
        new Date(NOW)
      )
    ).toBe(true);
    input.actor = {
      kind: 'session',
      userId: input.actor.userId,
      adminTokenId: input.token.tokenId,
    };
    expect((await read(input)).items).toHaveLength(5);
    expect(
      readAllOwnerMembershipRows(input.coreDb).filter(
        (row) => row.user_id === 'usr_00000000-0000-7add-9824-527f8e1d47e2'
      )
    ).toEqual([]);
    revokeOpenKitAccessTokenRecord(input.coreDb, input.token.tokenId, new Date(NOW));
    await expect(async () => read(input)).rejects.toBeInstanceOf(DeploymentAdminRequiredError);
  });

  it('fails the operation when current authority storage is missing', async () => {
    const input = await fixture();
    const prepare = input.coreDb.sqlite.prepare.bind(input.coreDb.sqlite);
    vi.spyOn(input.coreDb.sqlite, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('openkit_access_tokens')) {
        throw new Error('injected authority storage failure');
      }
      return prepare(sql);
    });
    await expect(async () => read(input)).rejects.toThrow(
      'Administrator cleanup authority storage is unavailable.'
    );
  });

  it.each(TABLES)('keeps independent source observations when %s is unavailable', async (table) => {
    const input = await fixture();
    await populate(input.coreDb);
    const result = await read(input, 100, 262144, table);
    const source = SOURCES[TABLES.indexOf(table)];
    expect(result.sources.find((entry) => entry.source === source)).toEqual({
      source,
      availability: 'unavailable',
      incomplete: true,
      reasons: ['source_unavailable'],
    });
    expect(result.items.some((item) => item.source === source)).toBe(false);
    expect(result.items.some((item) => item.source !== source)).toBe(true);
    expect(result.incomplete).toBe(true);
    expect(JSON.stringify(result)).not.toContain(`unavailable_${table}`);
  });

  it('withholds malformed required identity and unknown owner state without leaking invalid rows', async () => {
    const input = await fixture();
    await populate(input.coreDb);
    nativeFixture(input.coreDb)
      .sqlite.prepare("UPDATE worker_backend_sessions SET thread_id = ''")
      .run();
    nativeFixture(input.coreDb)
      .sqlite.prepare('UPDATE harness_handles SET cleanup_state = ?')
      .run(PRIVATE);
    const result = await read(input);
    for (const source of ['backend-session', 'harness-handle']) {
      expect(result.sources.find((entry) => entry.source === source)).toMatchObject({
        availability: 'unavailable',
        incomplete: true,
        reasons: ['source_unavailable'],
      });
      expect(result.items.some((item) => item.source === source)).toBe(false);
    }
    expect(JSON.stringify(result)).not.toContain(PRIVATE);
  });

  it('A1 (S1/SC-36): Harness creation cannot publish a Ready Sandbox without V1', async () => {
    const { coreDb } = await fixture();
    const id = 'sandbox_without_v1';
    const [outcome] = await Promise.allSettled([
      createNanoHostHarnessRuntime(nativeFixture(coreDb).storage.value.owner, sandbox(id)),
    ]);
    expect.soft(outcome?.status).toBe('rejected');
    expect(
      nativeFixture(coreDb)
        .sqlite.prepare(`SELECT lifecycle_state FROM sandbox_runtime_records
      WHERE sandbox_runtime_id = ?`)
        .get(id)
    ).toBeUndefined();
  });

  it.each([
    ['allocating', 'allocating', 'accepting', 'clean'],
    ['lost', 'unknown', 'draining', 'unknown'],
  ])(
    'A12 (S3/L0): shows Sandbox %s/%s in administrator cleanup',
    async (lifecycleState, healthState) => {
      const input = await fixture();
      const id = 'sandbox_cleanup_pending';
      const db = nativeFixture(input.coreDb).sqlite;
      const target = db
        .prepare(
          `SELECT physical_epoch AS physicalEpoch FROM nanohost_runtime_targets WHERE target_id = 'target_cleanup'`
        )
        .get() as { readonly physicalEpoch: string };
      sandboxFixture(db.name)('stage', {
        allocation: {
          sandboxRuntimeId: id,
          runtimeTargetId: 'target_cleanup',
          originPhysicalEpoch: target.physicalEpoch,
          sandboxBindingRef: 'sandbox_binding_pending',
          sandboxIntegrationBindingRef: 'integration_pending',
          sandboxCompatibilityKey: 'd'.repeat(64),
          imageDigest: `sha256:${'c'.repeat(64)}`,
          createRequestId: 'create_pending',
          allocDeadlineAt: NOW,
          maxActiveTurns: 1,
          timestamp: CREATED,
        },
        settle:
          lifecycleState === 'lost'
            ? {
                sandboxBindingRef: 'sandbox_binding_pending',
                originPhysicalEpoch: target.physicalEpoch,
                outcome: 'lost',
                timestamp: CREATED,
              }
            : undefined,
      });
      const result = await read(input);
      expect.soft(result.sources.find(({ source }) => source === 'sandbox-runtime')).toMatchObject({
        availability: 'available',
      });
      expect(result.items).toContainEqual(
        expect.objectContaining({
          source: 'sandbox-runtime',
          target: expect.objectContaining({ sandboxRuntimeId: id }),
          state: expect.objectContaining({ lifecycleState, healthState }),
        })
      );
    }
  );

  it('withholds identifiers when required source Workspace authority is absent', async () => {
    const input = await fixture();
    await populate(input.coreDb);
    input.coreDb.sqlite
      .prepare(
        "DELETE FROM workspace_registry WHERE workspace_id = 'ws_00000000-0000-740d-a2ee-b63efda55617'"
      )
      .run();
    const result = await read(input);
    for (const source of [
      'execution-attempt',
      'backend-session',
      'harness-handle',
      'worker-storage',
    ]) {
      expect(result.items.some((item) => item.source === source)).toBe(false);
      expect(result.sources.find((entry) => entry.source === source)).toMatchObject({
        availability: 'unavailable',
        incomplete: true,
        reasons: ['source_unavailable'],
      });
    }
    expect(result.items.map((item) => item.source)).toEqual(['sandbox-runtime']);
  });

  it('keeps non-content observations of a deleting Workspace without reopening it', async () => {
    const input = await fixture();
    await populate(input.coreDb);
    input.coreDb.sqlite
      .prepare(
        "UPDATE workspace_registry SET status = 'deleting' WHERE workspace_id = 'ws_00000000-0000-740d-a2ee-b63efda55617'"
      )
      .run();
    const before = rows(input.coreDb);
    const result = await read(input);
    expect(result.items).toHaveLength(5);
    expect(rows(input.coreDb)).toEqual(before);
  });

  it('withholds contributed storage whose current private-source audience cannot be proved from Core records', async () => {
    const input = await fixture();
    const { storage: empty } = await populate(input.coreDb);
    const store = await createDemoStore({ dataRoot: input.dataRoot });
    const workspace = store.listWorkspaces().find((entry) => entry.kind === 'code')!;
    recordWorkspaceOwnerMembership({
      coreDb: input.coreDb,
      workspaceId: workspace.id,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    });
    const thread = await store.createThread(
      workspace.id,
      PRIVATE,
      testEntityId('th', 'private_cleanup_source'),
      'conversation',
      { visibility: 'private', privateOwnerUserId: 'usr_00000000-0000-7000-8000-000000000001' }
    );
    const owner = nativeFixture(input.coreDb);
    const created = createWorkerStorageBinding(owner, {
      deploymentId: fixtureDeployment(input.coreDb),
      layout: empty.layout,
      now: CREATED,
      runtimeTargetId: 'target_cleanup',
      workspaceId: workspace.id,
    });
    const restricted = reserveWorkerStorageAttachment(owner, {
      sandboxBindingRef: 'private-storage',
      storageRef: created.storageRef,
      expectedRevision: created.revision,
      launchId: testEntityId('launch', 'private_storage_session'),
      authorizeContributor: (contributor) =>
        isThreadIdVisible(
          store,
          contributor.workspaceId,
          contributor.threadId,
          contributor.responsibleUserId
        ),
      layout: empty.layout,
      now: CREATED,
      purpose: 'work',
      responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
      runtimeTargetId: 'target_cleanup',
      threadId: thread.id,
      workspaceId: workspace.id,
    });
    await shutdownControlStoreWorkerClient();
    // Finish cross-connection setup before measuring only the read subject's file effects.
    input.coreDb.sqlite.close();
    input.coreDb = openCoreDb(input.dataRoot);
    fixtures[fixtures.length - 1]!.coreDb = input.coreDb;
    nativeFixture(input.coreDb).storage = await reopenAdmittedTestNanoHost(input.coreDb);
    expect(
      getWorkerStorageBinding(nativeFixture(input.coreDb), { storageRef: restricted.storageRef })
    ).toEqual(restricted);
    const before = files(input.dataRoot);
    const result = await read(input);
    expect(JSON.stringify(result)).not.toContain(restricted.storageRef);
    expect(JSON.stringify(result)).not.toContain(thread.id);
    expect(result.sources.find((source) => source.source === 'worker-storage')).toMatchObject({
      availability: 'unavailable',
      incomplete: true,
      reasons: ['source_unavailable'],
    });
    expect(files(input.dataRoot)).toEqual(before);
  });

  it('retains stable global source and opaque identity order with one count budget', async () => {
    const input = await fixture();
    await populate(input.coreDb);
    attempt(input.coreDb, 'attempt_003');
    attempt(input.coreDb, 'attempt_002');
    const first = await read(input, 2);
    const second = await read(input, 2);
    expect(first).toEqual(second);
    expect(first.items.map((item) => item.target)).toEqual(
      ['attempt_001', 'attempt_002', 'attempt_003']
        .map((label) => testEntityId('attempt', label))
        .sort()
        .slice(0, 2)
        .map((attemptId) => expect.objectContaining({ attemptId }))
    );
    expect(
      first.sources.every((source) => source.incomplete && source.reasons.includes('count_limit'))
    ).toBe(true);
    expect(first.incomplete).toBe(true);
  });

  it('distinguishes exact count coverage from a sentinel proving omitted entries', async () => {
    const input = await fixture();
    attempt(input.coreDb);
    const exact = await read(input, 1);
    expect(exact.items).toHaveLength(1);
    expect(exact.sources[0]?.reasons).not.toContain('count_limit');
    attempt(input.coreDb, 'attempt_002');
    const truncated = await read(input, 1);
    expect(truncated.items).toHaveLength(1);
    expect(truncated.sources[0]).toMatchObject({ incomplete: true, reasons: ['count_limit'] });
  });

  it('consumes no more than the count budget plus its sentinel and stops after proved truncation', async () => {
    const sentinel = Array.from({ length: 25 }, (_, index) =>
      testEntityId('attempt', `attempt_${String(index + 1).padStart(3, '0')}`)
    ).sort()[2]!;
    const counts = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 4));
    snapshotNativeInterception.count = { buffer: counts.buffer, sentinel, tables: TABLES };
    const input = await fixture();
    await populate(input.coreDb);
    for (let index = 2; index <= 25; index += 1)
      attempt(input.coreDb, `attempt_${String(index).padStart(3, '0')}`);
    Atomics.store(counts, 2, 1);
    const result = await read(input, 2).finally(() => Atomics.store(counts, 2, 0));
    expect(result.items).toHaveLength(2);
    expect(result.sources[0]).toMatchObject({
      availability: 'available',
      incomplete: true,
      reasons: ['count_limit'],
    });
    // Total rows read from every cleanup source table stay within the count budget plus its sentinel.
    expect(Atomics.load(counts, 0)).toBeLessThanOrEqual(3);
    expect(Atomics.load(counts, 1)).toBe(1);
    // After proved truncation no other cleanup source table is selected.
    expect(TABLES.filter((_, index) => (Atomics.load(counts, 3) & (1 << index)) !== 0)).toEqual([
      'scheduler_execution_attempts',
    ]);
    expect(
      result.sources
        .slice(1)
        .every((source) => source.incomplete && source.reasons.includes('count_limit'))
    ).toBe(true);
  });

  it('rejects internal budgets above the fixed public ceilings', async () => {
    const input = await fixture();
    await expect(async () => read(input, 101)).rejects.toThrow();
    await expect(async () => read(input, 100, 262145)).rejects.toThrow();
  });

  it('counts the complete UTF-8 fragment and coverage flags without cutting identity fields', async () => {
    const input = await fixture();
    await createTestHarnessOnReadySandbox(
      input.coreDb,
      nativeFixture(input.coreDb).storage.value.owner,
      sandbox(`sandbox_${'界'.repeat(150)}`)
    );
    const complete = await read(input);
    const completeBytes = Buffer.byteLength(JSON.stringify(complete), 'utf8');
    expect(completeBytes).toBeGreaterThan(JSON.stringify(complete).length);
    expect(await read(input, 100, completeBytes)).toEqual(complete);
    const truncated = await read(input, 100, completeBytes - 1);
    expect(Buffer.byteLength(JSON.stringify(truncated), 'utf8')).toBeLessThanOrEqual(
      completeBytes - 1
    );
    expect(truncated.items).toEqual([]);
    expect(truncated.sources[3]).toMatchObject({ incomplete: true, reasons: ['byte_limit'] });
    expect(truncated.incomplete).toBe(true);
  });

  it('refuses a byte budget that cannot contain even the five-source metadata', async () => {
    await expect(async () => read(await fixture(), 100, 1)).rejects.toThrow();
  });

  it('does not mutate SQLite or files, including unknown cleanup records and inert filesystem entries', async () => {
    const input = await fixture();
    await populate(input.coreDb);
    nativeFixture(input.coreDb)
      .sqlite.prepare("UPDATE worker_storage_bindings SET state = 'unknown'")
      .run();
    nativeFixture(input.coreDb)
      .sqlite.prepare(
        "UPDATE sandbox_runtime_records SET lifecycle_state = 'lost', cleanup_state = 'unknown', health_state = 'unknown'"
      )
      .run();
    writeFileSync(join(input.dataRoot, 'orphan-cleanup-canary'), PRIVATE);
    const beforeRows = rows(input.coreDb);
    const marked = await nativeFixture(input.coreDb).storage.value.owner.readSnapshot(
      'nanohost.core-cleanup-view',
      [
        {
          actor: input.actor,
          observedAt: NOW,
          maxEntries: 100,
          maxBytes: 262144,
        },
      ]
    );
    if (marked.state !== 'ready') throw new Error('Cleanup snapshot is unavailable.');
    const beforeFiles = files(input.dataRoot);
    input.coreDb.sqlite.pragma('query_only = ON');
    const result = await read(input);
    expect(result.items.find((item) => item.source === 'worker-storage')?.state).toMatchObject({
      state: 'unknown',
    });
    expect(rows(input.coreDb)).toEqual(beforeRows);
    expect(files(input.dataRoot)).toEqual(beforeFiles);
  });

  it('reads current canonical records after reopening instead of using a retained summary', async () => {
    const input = await fixture();
    await populate(input.coreDb);
    await read(input);
    input.coreDb.sqlite.close();
    input.coreDb = openCoreDb(input.dataRoot);
    fixtures[fixtures.length - 1]!.coreDb = input.coreDb;
    nativeFixture(input.coreDb)
      .sqlite.prepare("UPDATE worker_backend_sessions SET state = 'cleanup-failed', updated_at = ?")
      .run(NOW);
    const result = await read(input);
    expect(result.items.find((item) => item.source === 'backend-session')).toMatchObject({
      sourceUpdatedAt: NOW,
      state: { state: 'cleanup-failed', workspaceHandoffState: 'pending' },
    });
  });

  it('preserves actual source state and timestamp tuples during a concurrent owner transition', async () => {
    const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 7));
    snapshotNativeInterception.gate = gate.buffer as SharedArrayBuffer;
    const input = await fixture();
    const { execution } = await populate(input.coreDb);
    input.coreDb.sqlite.pragma('query_only = ON');
    let transition: ReturnType<typeof transitionBackendSessionThroughOwner> | undefined;
    try {
      Atomics.store(gate, 0, 1);
      transition = transitionBackendSessionThroughOwner(input.coreDb, {
        attemptId: execution.attemptId,
        fromState: 'materializing',
        toState: 'cleanup-pending',
        now: () => NOW,
      });
      await vi.waitFor(() => expect(Atomics.load(gate, 1)).toBe(1), {
        timeout: 5000,
        interval: 5,
      });
      const during = await read(input);
      expect(Atomics.load(gate, 6)).toBe(1);
      expect(Atomics.load(gate, 5)).toBe(1);
      expect(Atomics.load(gate, 3)).toBe(1);
      expect(Atomics.load(gate, 4)).toBe(2);
      // The bounded attempt prefix waits until the owner COMMIT is visible, then
      // reads that committed state and timestamp together.
      expect(during.items.find((item) => item.source === 'backend-session')).toMatchObject({
        sourceUpdatedAt: NOW,
        state: { state: 'cleanup-pending', workspaceHandoffState: 'pending' },
      });
      expect(during.sources.find((entry) => entry.source === 'backend-session')).toEqual({
        source: 'backend-session',
        availability: 'available',
        incomplete: false,
        reasons: [],
      });
      await transition;
      expect(
        (await read(input)).items.find((item) => item.source === 'backend-session')
      ).toMatchObject({
        sourceUpdatedAt: NOW,
        state: { state: 'cleanup-pending', workspaceHandoffState: 'pending' },
      });
    } finally {
      Atomics.store(gate, 2, 1);
      Atomics.notify(gate, 2);
      await transition;
    }
  });
});
