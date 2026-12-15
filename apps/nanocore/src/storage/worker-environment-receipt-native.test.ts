import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Worker as NativeWorker } from 'node:worker_threads';
import type { PrepareWorkerEnvironmentResponse } from '@openkit/app-api-schemas';
import { expect, it, onTestFinished, vi } from 'vitest';
import { disableCanonicalUser } from '../auth/user-lifecycle.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { FsStore } from '../lib/store.js';
import {
  activateWorkerStorageAttachment,
  createWorkerStorageBinding,
  getWorkerStorageBinding,
  releaseWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
} from '../runtime/worker-storage-binding-records.js';
import * as bindings from '../runtime/worker-storage-bindings.js';
import {
  mutateAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { createAppWithLocalIdentity } from '../test-support/app.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  openTestNativeImagePeer,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { operationRequest } from '../test-support/operation-request.js';
import {
  type FixtureEffect,
  preparationHostInventory,
  preparationImagePeer,
} from '../test-support/preparation-image-peer.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import * as preparationOwner from '../worker-environments/worker-environment-preparation.js';
import {
  ensureUserQuickChatWorkspace,
  publishWorkspaceOwnerMembership,
} from '../workspace-membership.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { isCoreWriteWireCommandEnvelope } from './core-write-ports.js';
import { openCoreDb, openUserDb, openWorkspaceDb } from './db.js';
import { applyMigrations, applyScopedMigrations } from './migrate.js';

// Only the original public receipts and their separate maintenance are under test.
// Native Artifact/Turn/image admission/Core purge tuples retain their existing owners.
const faults = vi.hoisted(() => ({
  readonlyMain: false,
  sqliteFault: false,
  workers: [] as NativeWorker[],
  posts: [] as unknown[],
  gate: new SharedArrayBuffer(6 * Int32Array.BYTES_PER_ELEMENT),
  request: new SharedArrayBuffer(36),
}));

vi.mock('./db.js', async (load) => {
  const actual = await load<typeof import('./db.js')>();
  const observe = <
    T extends
      | ReturnType<typeof actual.openCoreDb>
      | ReturnType<typeof actual.openUserDb>
      | ReturnType<typeof actual.openWorkspaceDb>,
  >(
    db: T
  ): T => {
    if (faults.readonlyMain) db.sqlite.pragma('query_only = ON');
    const prepare = db.sqlite.prepare.bind(db.sqlite);
    db.sqlite.prepare = ((sql: string) => {
      const statement = prepare(sql);
      const run = statement.run.bind(statement);
      statement.run = (...args) => {
        try {
          return run(...args);
        } catch (error) {
          const actualError = error as { code?: string; message?: string };
          if (
            actualError.code?.startsWith('SQLITE_CONSTRAINT') &&
            actualError.message === 'Worker environment receipt fault'
          )
            faults.sqliteFault = true;
          if (actualError.code?.startsWith('SQLITE_READONLY'))
            console.info('Original Main Worker environment receipt SQLite refused', {
              scope: db.scope,
              sqlOperation: /^\s*([a-z]+)/i.exec(sql)?.[1]?.toUpperCase(),
              code: actualError.code,
            });
          throw error;
        }
      };
      return statement;
    }) as typeof db.sqlite.prepare;
    return db;
  };
  return {
    ...actual,
    openCoreDb: (...args: Parameters<typeof actual.openCoreDb>) =>
      observe(actual.openCoreDb(...args)),
    openUserDb: (...args: Parameters<typeof actual.openUserDb>) =>
      observe(actual.openUserDb(...args)),
    openWorkspaceDb: (...args: Parameters<typeof actual.openWorkspaceDb>) =>
      observe(actual.openWorkspaceDb(...args)),
  };
});

vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        const index = faults.workers.length;
        const prelude = `
        const { workerData } = require('node:worker_threads');
        const Database = require(workerData.receiptModule);
        const prepare = Database.prototype.prepare;
        const exec = Database.prototype.exec;
        const maintenance = new WeakSet();
        const gate = workerData.receiptGate;
        const requestId = () => Buffer.from(workerData.receiptRequest).toString('ascii');
        const retained = (db) => prepare.call(db, "SELECT 1 FROM idempotency_requests WHERE request_id=? AND command_name IN ('worker_environment.prepare','worker_environment.activate','worker_environment.purge')").get(requestId());
        Database.prototype.prepare = function(sql) {
          const statement = prepare.call(this, sql);
          const deletion = /^DELETE\\s+FROM\\s+idempotency_requests/i.test(sql.trim());
          if (deletion || /^INSERT.*INTO\\s+idempotency_requests/i.test(sql.trim())) {
            const db = this;
            const run = statement.run;
            statement.run = function(...args) {
              try {
                const value = run.apply(this, args);
                if (deletion && retained(db)) maintenance.add(db);
                return value;
              } catch (error) {
                if (error.code?.startsWith('SQLITE_CONSTRAINT') && error.message === 'Worker environment receipt fault') Atomics.store(gate, 3, 1);
                throw error;
              }
            };
          }
          return statement;
        };
        Database.prototype.exec = function(sql) {
          const value = exec.call(this, sql);
          if (!/^COMMIT$/i.test(sql) || !Atomics.load(gate, 1)) return value;
          if (!prepare.call(this, "SELECT 1 FROM sqlite_master WHERE name='idempotency_requests'").get() || !retained(this)) return value;
          const stage = Atomics.load(gate, 1);
          if (((stage === 1 && !maintenance.has(this)) || (stage === 2 && maintenance.has(this))) && Atomics.compareExchange(gate, 0, 0, 1) === 0) {
            Atomics.store(gate, 4, this.pragma('synchronous', {simple:true}));
            Atomics.store(gate, 5, workerData.receiptWorker);
            Atomics.wait(gate, 2, 0);
          }
          return value;
        };
      `;
        super(
          prelude +
            (options?.eval ? String(filename) : `import(${JSON.stringify(String(filename))});`),
          {
            ...options,
            eval: true,
            workerData: {
              ...options?.workerData,
              receiptModule: require.resolve('better-sqlite3'),
              receiptGate: new Int32Array(faults.gate),
              receiptRequest: new Uint8Array(faults.request),
              receiptWorker: index,
            },
          }
        );
        faults.workers.push(this);
      }
      override postMessage(...args: Parameters<NativeWorker['postMessage']>) {
        faults.posts.push(args[0]);
        return super.postMessage(...args);
      }
    },
  };
});

type Kind = 'prepare' | 'activate' | 'purge';
const kinds = ['prepare', 'activate', 'purge'] as const;
const agentId = 'agent_codex_host';
const configurationFile = 'agents/codex.agent.jsonc';
const imageDigest = `sha256:${'d'.repeat(64)}`;
const imageInspection = {
  releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
  digest: imageDigest,
  platform: { architecture: 'arm64', os: 'linux' },
  storageLayout: {
    family: 'openkit-worker',
    gid: 1000,
    targets: [{ target: '/sandbox' }, { target: '/workspace' }],
    uid: 1000,
    version: '1',
    workingDirectory: '/tmp/openkit-bootstrap',
  },
  environmentDefaults: {
    defaultsDigest: `sha256:${createHash('sha256').update('{}').digest('hex')}`,
    values: {},
  },
} as const;
const declaration = {
  kind: 'reference' as const,
  pullPolicy: 'if-not-present' as const,
  ref: 'registry.example.com/openkit/worker:receipt-fixture',
};
const release = () => {
  const gate = new Int32Array(faults.gate);
  Atomics.store(gate, 1, 0);
  Atomics.store(gate, 2, 1);
  Atomics.notify(gate, 2);
};
const observed = <T>(promise: Promise<T>) =>
  promise.then(
    (value) => ({ ok: true as const, value }),
    (error) => ({ ok: false as const, error })
  );

/** Enters the actual App owners with a real Core/private Workspace and fixed external host effects. */
async function fixture(kind: Kind) {
  release();
  new Int32Array(faults.gate).fill(0);
  faults.readonlyMain = false;
  faults.sqliteFault = false;
  const dataRoot = mkdtempSync(join(tmpdir(), 'worker-environment-receipt-native-'));
  const store = await createDemoStore({ dataRoot });
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  await ensureUserQuickChatWorkspace({ coreDb, store, userId });
  const home = await store.ensureQuickChatWorkspace(userId);
  const thread = await store.createThread(
    home.id,
    'Administration',
    testEntityId('th', randomUUID()),
    'administration',
    { visibility: 'private', privateOwnerUserId: userId }
  );
  const workspaceDb = openWorkspaceDb(dataRoot, home.id);
  applyScopedMigrations(workspaceDb);
  const userDb = openUserDb(dataRoot, userId);
  applyScopedMigrations(userDb);
  const foreignWorkspace = store.listWorkspaces().find((candidate) => candidate.id !== home.id)!;
  const foreignDb = openWorkspaceDb(dataRoot, foreignWorkspace.id);
  applyScopedMigrations(foreignDb);
  onTestFinished(async () => {
    release();
    faults.readonlyMain = false;
    vi.useRealTimers();
    vi.restoreAllMocks();
    await shutdownControlStoreWorkerClient();
    for (const db of [foreignDb, workspaceDb, userDb, coreDb])
      if (db.sqlite.open) db.sqlite.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  const effects = vi.fn(async (request: FixtureEffect) => {
    if (request.kind === 'image.acquire') return { digest: imageDigest };
    if (request.kind === 'image.inspect') return imageInspection;
    if (request.kind === 'storage.purge')
      return { state: 'purged', storageRef: (request.input as { storageRef: string }).storageRef };
    throw new Error('Unexpected external Worker environment effect.');
  });
  const inventory = preparationHostInventory();
  const connectPeer = () => preparationImagePeer(coreDb, effects, undefined, inventory);
  let dispatch = connectPeer();
  // Image settlements and storage attachments are retained by the admitted NanoHost owner; the injected
  // peer is a connected ready target, so its image results settle there.
  let nanoHostStorage = await openTestNativeImagePeer(coreDb);
  const makeApp = (selectedStore: FsStore) =>
    createAppWithLocalIdentity({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      coreDb,
      dataRoot,
      nanoHostStorage,
      mode: 'local',
      llmGatewayDispatcher: {
        createResponses: async () => {
          throw new Error('Private administration must not dispatch inference.');
        },
      },
      nanoHostSessionDispatch: dispatch,
      store: selectedStore,
    });
  // The composition-owned preparation service is the same one production startup scans for;
  // a restart drives resumption through it, never through a test-only back door.
  const compositions = vi.spyOn(preparationOwner, 'createWorkerEnvironmentPreparation');
  const app = makeApp(store);
  await publishWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: userId,
    workspaceId: foreignWorkspace.id,
  });
  const foreignRequestId = randomUUID();
  const foreignResult = await app.request(
    ...operationRequest(
      'workspace.update',
      { workspaceId: foreignWorkspace.id },
      {
        body: JSON.stringify({
          requestId: foreignRequestId,
          name: 'Actual other physical Workspace receipt',
        }),
      }
    )
  );
  expect(foreignResult.status).toBe(200);
  const foreignRows = () =>
    foreignDb.sqlite
      .prepare('SELECT * FROM idempotency_requests WHERE request_id=?')
      .all(foreignRequestId);
  const foreignReceipt = foreignRows();
  expect(foreignReceipt).toHaveLength(1);
  const configPath = join(dataRoot, 'config', configurationFile);
  const prepareInput = (requestId: string) => ({
    administrationThreadId: thread.id,
    configuration: {
      expectedRevision: `sha256:${createHash('sha256').update(readFileSync(configPath)).digest('hex')}`,
      fileId: configurationFile,
    },
    declaration,
    replaceNow: null,
    requestId,
    target: { agentId, kind: 'agent' as const },
  });
  const request = (
    selectedApp: typeof app,
    operation:
      | 'worker-environment.prepare'
      | 'worker-environment.activate'
      | 'worker-environment.recover'
      | 'worker-environment.purge'
      | 'turn.read',
    body: object,
    workspaceId?: string
  ) =>
    selectedApp.request(
      ...operationRequest(operation, workspaceId ? { workspaceId } : {}, {
        body: JSON.stringify(body),
      })
    );
  const peerId = randomUUID();
  const peerResult = await request(app, 'worker-environment.prepare', prepareInput(peerId));
  expect(peerResult.status).toBe(202);
  const peerHandle = (await peerResult.json()) as { turnId: string; workspaceId: string };
  // An accepted preparation resolves inside its causation Turn; the authorized observation is turn.read.
  const observePreparation = async (
    selectedApp: typeof app,
    selected: { turnId: string; workspaceId: string }
  ) => {
    const response = await request(selectedApp, 'turn.read', {
      threadId: thread.id,
      turnId: selected.turnId,
      workspaceId: selected.workspaceId,
    });
    if (response.status !== 200) throw new Error(`turn.read status ${response.status}`);
    return (await response.json()) as {
      preparation?: { result?: PrepareWorkerEnvironmentResponse; state: string };
    };
  };
  let prepared!: PrepareWorkerEnvironmentResponse;
  await vi.waitFor(
    async () => {
      const view = await observePreparation(app, peerHandle);
      expect(view.preparation?.state).toBe('resolved');
      prepared = view.preparation!.result!;
    },
    { timeout: 10_000 }
  );
  let binding: bindings.WorkerStorageBinding | undefined;
  if (kind === 'purge') {
    const target = await recordTestNativeRuntimeTarget(coreDb);
    const seed = {
      launchId: testEntityId('launch', randomUUID()),
      deploymentId: target.deploymentId,
      layout: { ...imageInspection.storageLayout, platform: imageInspection.platform },
      purpose: 'work' as const,
      responsibleUserId: userId,
      runtimeTargetId: target.targetId,
      threadId: thread.id,
      workspaceId: home.id,
    };
    binding = await mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
      const owner = { sqlite };
      const created = createWorkerStorageBinding(owner, seed);
      const reserved = reserveWorkerStorageAttachment(owner, {
        ...seed,
        authorizeContributor: () => true,
        expectedRevision: created.revision,
        sandboxBindingRef: 'receipt_fixture_binding',
        storageRef: created.storageRef,
      });
      const attached = activateWorkerStorageAttachment(owner, {
        attachmentGeneration: reserved.attachmentGeneration,
        expectedRevision: reserved.revision,
        sandboxBindingRef: 'receipt_fixture_binding',
        storageRef: reserved.storageRef,
        targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
      });
      return releaseWorkerStorageAttachment(owner, {
        attachmentGeneration: attached.attachmentGeneration,
        cleanupProved: true,
        expectedRevision: attached.revision,
        sandboxBindingRef: 'receipt_fixture_binding',
        storageRef: attached.storageRef,
      });
    });
  }
  const requestId = randomUUID();
  new Uint8Array(faults.request).set(new TextEncoder().encode(requestId));
  const command = `worker_environment.${kind}` as const;
  const body =
    kind === 'prepare'
      ? prepareInput(requestId)
      : kind === 'activate'
        ? {
            affectedStorage: prepared.affectedStorage,
            configuration: prepared.configuration,
            confirmation: prepared.activationConfirmation,
            replaceNow: prepared.replaceNow,
            requestId,
            resolvedCandidate: prepared.resolvedCandidate,
            target: prepared.target,
          }
        : {
            confirmation: `purge-worker-environment:${binding!.storageRef}:${binding!.revision}`,
            expectedRevision: binding!.revision,
            requestId,
            storageRef: binding!.storageRef,
          };
  const operation = `worker-environment.${kind}` as const;
  const call = (selectedApp = app) =>
    request(selectedApp, operation, body, kind === 'purge' ? home.id : undefined);
  const recover = (selectedApp = app) =>
    request(selectedApp, 'worker-environment.recover', {
      administrationThreadId: thread.id,
      recoverFrom: prepared.authoredCandidate,
      requestId,
    });
  const rows = (id = requestId) =>
    workspaceDb.sqlite.prepare('SELECT * FROM idempotency_requests WHERE request_id=?').all(id);
  const snapshot = (selectedStore = store) => ({
    // Live insertion and cold inventory hydration have no shared list-order contract.
    artifacts: selectedStore
      .listArtifacts(home.id)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    turns: selectedStore.listThreadTurns(home.id, thread.id),
    items: selectedStore.listThreadItems(home.id, thread.id),
    configuration: readFileSync(configPath, 'utf8'),
    foreignReceipt: foreignRows(),
    binding: binding
      ? readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerStorageBinding({ sqlite }, { storageRef: binding.storageRef })
        )
      : null,
  });
  const queryOnly = () => {
    faults.readonlyMain = true;
    for (const db of [coreDb, userDb, workspaceDb, foreignDb]) {
      db.sqlite.pragma('query_only = ON');
      expect(db.sqlite.pragma('query_only', { simple: true })).toBe(1);
    }
  };
  const trigger = (event: 'INSERT' | 'DELETE', id = requestId) =>
    workspaceDb.sqlite.exec(
      `CREATE TRIGGER refuse_environment_receipt BEFORE ${event} ON idempotency_requests WHEN ${event === 'INSERT' ? 'NEW' : 'OLD'}.request_id='${id}' BEGIN SELECT RAISE(ABORT, 'Worker environment receipt fault'); END`
    );
  const cold = async () => {
    await shutdownControlStoreWorkerClient();
    nanoHostStorage = await reopenAdmittedTestNanoHost(coreDb);
    const reopened = new FsStore({ dataRoot });
    dispatch = connectPeer();
    const app = makeApp(reopened);
    await dispatch.syncInventory();
    return { store: reopened, app };
  };
  return {
    kind,
    dataRoot,
    store,
    coreDb,
    userDb,
    workspaceDb,
    foreignDb,
    foreignReceipt,
    home,
    thread,
    userId,
    requestId,
    command,
    app,
    call,
    recover,
    rows,
    peerId,
    peerHandle,
    observePreparation,
    resumePreparation: async (handle: { turnId: string; workspaceId: string }) => {
      const service = compositions.mock.results.at(-1)!
        .value as preparationOwner.WorkerEnvironmentPreparation;
      await service.resume({ ...handle, threadId: thread.id });
    },
    prepared,
    effects,
    snapshot,
    queryOnly,
    trigger,
    cold,
  };
}

/** Observes the actual final product ACK before the separate original receipt. */
function afterProduct(f: Awaited<ReturnType<typeof fixture>>, action: () => void) {
  if (f.kind === 'purge') {
    const settle = bindings.settleWorkerStoragePurge;
    vi.spyOn(bindings, 'settleWorkerStoragePurge').mockImplementation(async (...args) => {
      const result = await settle(...args);
      action();
      return result;
    });
  } else {
    const update = f.store.updateTurn.bind(f.store);
    vi.spyOn(f.store, 'updateTurn').mockImplementation(async (...args) => {
      const result = await update(...args);
      if (args[1].status === 'completed') action();
      return result;
    });
  }
}

it.each(kinds)(
  'retains the original %s effect prefix after a genuine late public receipt INSERT refusal',
  async (kind) => {
    const f = await fixture(kind);
    const before = f.snapshot();
    f.trigger('INSERT');
    const first = await f.call();
    expect(first.status).toBeGreaterThanOrEqual(400);
    expect(faults.sqliteFault || Atomics.load(new Int32Array(faults.gate), 3) === 1).toBe(true);
    expect(f.rows()).toEqual([]);
    const retained = f.snapshot();
    expect(retained).not.toEqual(before);
    expect(retained.foreignReceipt).toEqual(before.foreignReceipt);
    if (kind !== 'purge') {
      const results = retained.artifacts.filter(
        (artifact) =>
          artifact.origin.kind === 'turn-output' && artifact.origin.requestId === f.requestId
      );
      expect(results).toHaveLength(1);
      for (const artifact of results) {
        expect(artifact).toMatchObject({
          version: 1,
          status: 'ready',
          kind: 'report',
          origin: { kind: 'turn-output', requestId: f.requestId, threadId: f.thread.id },
        });
        expect(retained.turns.find((turn) => turn.id === artifact.turnId)).toMatchObject({
          status: kind === 'prepare' ? 'failed' : 'completed',
        });
      }
    }
    if (kind === 'purge') expect(retained.binding).toMatchObject({ state: 'purged' });
    if (kind === 'activate') expect(retained.configuration).not.toBe(before.configuration);
    f.workspaceDb.sqlite.exec('DROP TRIGGER refuse_environment_receipt');
    const count = f.effects.mock.calls.length;
    const cold = await f.cold();
    expect(f.snapshot(cold.store)).toEqual(retained);
    const replay = await f.call(cold.app);
    if (kind === 'prepare') {
      // The retained fragment is not an acceptance: a blind retry fails closed for explicit recovery.
      expect(replay.status).toBe(409);
      expect(await replay.json()).toMatchObject({ code: 'recovery_required' });
      expect(f.rows()).toEqual([]);
    } else {
      expect(replay.status).toBeGreaterThanOrEqual(400);
      expect(f.rows()).toEqual([]);
      if (kind === 'activate')
        expect(await replay.json()).toMatchObject({ code: 'recovery_required' });
    }
    expect(f.snapshot(cold.store)).toEqual(retained);
    expect(f.effects).toHaveBeenCalledTimes(count);
  }
);

it.each(kinds)(
  'keeps the original %s receipt committed when its separate post-product prune fails',
  async (kind) => {
    const f = await fixture(kind);
    const peer = f.rows(f.peerId);
    expect(peer).toHaveLength(1);
    const expiry = Date.parse((peer[0] as { expires_at: string }).expires_at);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(expiry - 60_000));
      if (kind === 'prepare') {
        f.trigger('DELETE', f.peerId);
        vi.setSystemTime(new Date(expiry + 60_000));
      } else {
        afterProduct(f, () => {
          f.trigger('DELETE', f.peerId);
          vi.setSystemTime(new Date(expiry + 60_000));
        });
      }
      const result = await f.call();
      const receipt = f.rows();
      expect(receipt).toHaveLength(1);
      if (kind !== 'prepare') expect(result.status).toBeGreaterThanOrEqual(400);
      expect(faults.sqliteFault || Atomics.load(new Int32Array(faults.gate), 3) === 1).toBe(true);
      expect(f.rows(f.peerId)).toEqual(peer);
      if (kind === 'prepare') {
        // The committed receipt authorizes the acceptance even when its separate maintenance stage failed.
        expect(result.status).toBe(202);
        const handle = (await result.json()) as { turnId: string; workspaceId: string };
        await vi.waitFor(
          async () => {
            const view = await f.observePreparation(f.app, handle);
            expect(view.preparation?.state).toBe('resolved');
          },
          { timeout: 10_000, interval: 20 }
        );
      }
      const product = f.snapshot();
      const effects = f.effects.mock.calls.length;
      f.workspaceDb.sqlite.exec('DROP TRIGGER refuse_environment_receipt');
      vi.restoreAllMocks();
      const cold = await f.cold();
      const replay = await f.call(cold.app);
      // The replayed acceptance returns the same committed handle rather than a synchronous result.
      expect(replay.status).toBe(kind === 'prepare' ? 202 : 200);
      expect(f.rows()).toEqual(receipt);
      expect(f.snapshot(cold.store)).toEqual(product);
      expect(f.effects).toHaveBeenCalledTimes(effects);
    } finally {
      vi.useRealTimers();
    }
  }
);

it('uses the original post-effect clock for Worker environment receipt maintenance', async () => {
  const f = await fixture('prepare');
  const peer = f.rows(f.peerId);
  expect(peer).toHaveLength(1);
  const expiry = Date.parse((peer[0] as { expires_at: string }).expires_at);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(expiry - 60_000));
    // The receipt maintenance of an accepted preparation runs inside its admission receipt
    // acknowledgement: the clock is sampled after the acceptance publication, not before it.
    let published = false;
    const publish = f.store.publishCommandReceipt.bind(f.store);
    vi.spyOn(f.store, 'publishCommandReceipt').mockImplementation(async (...args) => {
      published = true;
      vi.setSystemTime(new Date(expiry + 60_000));
      return publish(...args);
    });
    const accepted = await f.call();
    expect(accepted.status).toBe(202);
    expect(published).toBe(true);
    expect(f.rows()).toHaveLength(1);
    expect(f.rows(f.peerId)).toEqual([]);
    expect(f.snapshot().foreignReceipt).toEqual(f.foreignReceipt);
    const handle = (await accepted.json()) as { turnId: string; workspaceId: string };
    await vi.waitFor(
      async () => {
        const view = await f.observePreparation(f.app, handle);
        expect(view.preparation?.state).toBe('resolved');
      },
      { timeout: 10_000, interval: 20 }
    );
  } finally {
    vi.useRealTimers();
  }
});

it.each(kinds)(
  'publishes %s with every Main database query-only and exact original Workspace receipt provenance',
  async (kind) => {
    const f = await fixture(kind);
    f.queryOnly();
    const result = await f.call();
    expect(result.status).toBe(kind === 'prepare' ? 202 : 200);
    const response = await result.json();
    // The accepted preparation carries only a handle; its authored candidate identity is
    // proven by the observed resolution rather than by the synchronous response.
    let preparedResolution: PrepareWorkerEnvironmentResponse | undefined;
    if (kind === 'prepare') {
      await vi.waitFor(
        async () => {
          const view = await f.observePreparation(f.app, response);
          expect(view.preparation?.state).toBe('resolved');
          preparedResolution = view.preparation!.result!;
        },
        { timeout: 10_000, interval: 20 }
      );
    }
    const receipt = f.rows();
    expect(receipt).toHaveLength(1);
    const activationResults =
      kind === 'activate'
        ? f.store
            .listArtifacts(f.home.id)
            .filter(
              (artifact) =>
                artifact.origin.kind === 'turn-output' &&
                artifact.origin.requestId === f.requestId &&
                artifact.kind === 'report'
            )
        : [];
    if (kind === 'activate') {
      expect(activationResults).toHaveLength(1);
      expect(JSON.parse(activationResults[0]!.content.body)).toEqual(response);
    }
    expect(receipt[0]).toMatchObject({
      command_name: f.command,
      response_kind: kind === 'purge' ? 'worker_environment' : 'artifact',
      response_id:
        kind === 'prepare'
          ? preparedResolution!.authoredCandidate.artifactId
          : kind === 'purge'
            ? response.storageRef
            : activationResults[0]!.id,
    });
    expect(JSON.parse((receipt[0] as { scope_json: string }).scope_json)).toEqual(
      kind === 'purge'
        ? { actorId: f.userId, storageRef: response.storageRef, workspaceId: f.home.id }
        : { actorId: f.userId, threadId: f.thread.id, workspaceId: f.home.id }
    );
    for (const db of [f.coreDb, f.userDb, f.foreignDb])
      expect(
        db.sqlite.prepare('SELECT * FROM idempotency_requests WHERE request_id=?').all(f.requestId)
      ).toEqual([]);
    const retained = f.snapshot();
    const effects = f.effects.mock.calls.length;
    const posts = faults.posts.length;
    // An accepted replay returns the same handle and never repeats its dispatch.
    expect((await f.call()).status).toBe(kind === 'prepare' ? 202 : 200);
    expect(faults.posts).toHaveLength(posts);
    const cold = await f.cold();
    expect((await f.call(cold.app)).status).toBe(kind === 'prepare' ? 202 : 200);
    expect(f.snapshot(cold.store)).toEqual(retained);
    expect(f.rows()).toEqual(receipt);
    expect(f.effects).toHaveBeenCalledTimes(effects);
  }
);

/** A lost ACK permits reattachment to the original file and off-Main reads only. */
function expectNoCommandRepost(since: number) {
  const original = new Map<string, Record<string, unknown>>();
  for (const frame of faults.posts.slice(0, since)) {
    if (
      isCoreWriteWireCommandEnvelope(frame) &&
      frame.command.operation === 'open' &&
      typeof frame.command.database === 'string'
    )
      original.set(frame.command.database, frame.command);
  }
  const reposts: unknown[] = [];
  for (const frame of faults.posts.slice(since)) {
    if (
      isCoreWriteWireCommandEnvelope(frame) &&
      frame.command.operation === 'open' &&
      typeof frame.command.database === 'string'
    ) {
      const prior = original.get(frame.command.database);
      expect(prior).toBeDefined();
      expect(frame.command).toEqual({ ...prior, create: false });
      continue;
    }
    if (
      frame &&
      typeof frame === 'object' &&
      'kind' in frame &&
      (frame.kind === 'read-product-readback' ||
        frame.kind === 'read-register-opening' ||
        frame.kind === 'read-snapshot')
    )
      continue;
    reposts.push(frame);
  }
  expect(reposts).toHaveLength(0);
}

it.each(kinds)(
  'preserves every %s public receipt and maintenance FULL prefix under genuine lost ACK without effect repeat',
  async (kind) => {
    for (const stage of [1, 2] as const) {
      const f = await fixture(kind);
      f.queryOnly();
      const gate = new Int32Array(faults.gate);
      Atomics.store(gate, 1, stage);
      let finished = false;
      const effectsBeforeRequest = f.effects.mock.calls.length;
      const pending = observed(
        f.call().finally(() => {
          finished = true;
        })
      );
      await vi.waitFor(() => expect(Atomics.load(gate, 0)).toBe(1), { timeout: 5000 });
      expect(finished).toBe(false);
      expect(Atomics.load(gate, 4)).toBe(2);
      const receipt = f.rows();
      expect(receipt).toHaveLength(1);
      const product = f.snapshot();
      const effects = f.effects.mock.calls.length;
      const posts = faults.posts.length;
      await faults.workers[Atomics.load(gate, 5)]!.terminate();
      const outcome = await pending;
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) throw outcome.error;
      if (kind === 'prepare') {
        // The committed acceptance verifies back by its original key, so the lost ACK
        // surface still becomes the exact handle; the killed writer host ends in-process
        // resolution by design, exactly like the process loss it stands for.
        expect(outcome.value.status).toBe(202);
        expectNoCommandRepost(posts);
        expect(f.effects).toHaveBeenCalledTimes(effects);
        expect(f.rows()).toEqual(receipt);
        release();
        const handle = (await outcome.value.json()) as { turnId: string; workspaceId: string };
        const warm = await f.call();
        expect(warm.status).toBe(202);
        expect(await warm.json()).toEqual(handle);
        expectNoCommandRepost(posts);
        expect(f.effects).toHaveBeenCalledTimes(effects);
        expect(f.rows()).toEqual(receipt);
        const cold = await f.cold();
        const coldReplay = await f.call(cold.app);
        expect(coldReplay.status).toBe(202);
        expect(await coldReplay.json()).toEqual(handle);
        expect(f.rows()).toEqual(receipt);
        // The restarted composition resumes the running preparation Turn, the same entry
        // the production startup scan uses; resolution settles exactly once here.
        await f.resumePreparation(handle);
        await vi.waitFor(
          async () => {
            const view = await f.observePreparation(cold.app, handle);
            expect(view.preparation?.state).toBe('resolved');
          },
          { timeout: 10_000, interval: 20 }
        );
        const settled = f.snapshot(cold.store);
        const settledEffects = f.effects.mock.calls.length;
        expect(
          f.effects.mock.calls.slice(effectsBeforeRequest).map(([request]) => request.kind)
        ).toEqual(['image.acquire', 'image.inspect']);
        const settledPosts = faults.posts.length;
        const again = await f.call(cold.app);
        expect(again.status).toBe(202);
        expectNoCommandRepost(settledPosts);
        expect(f.rows()).toEqual(receipt);
        expect(f.snapshot(cold.store)).toEqual(settled);
        expect(f.effects).toHaveBeenCalledTimes(settledEffects);
        continue;
      }
      expect(outcome.value.status).toBeGreaterThanOrEqual(400);
      expectNoCommandRepost(posts);
      expect(f.effects).toHaveBeenCalledTimes(effects);
      expect(f.rows()).toEqual(receipt);
      release();
      const warm = await f.call();
      expect(warm.status).toBe(200);
      expectNoCommandRepost(posts);
      expect(f.rows()).toEqual(receipt);
      expect(f.snapshot()).toEqual(product);
      expect(f.effects).toHaveBeenCalledTimes(effects);
      const cold = await f.cold();
      expect((await f.call(cold.app)).status).toBe(200);
      expect(f.rows()).toEqual(receipt);
      expect(f.snapshot(cold.store)).toEqual(product);
      expect(f.effects).toHaveBeenCalledTimes(effects);
    }
  }
);

it.each(kinds)(
  'retains the %s receipt but refuses response disclosure after a real maintenance ACK crosses administrator loss',
  async (kind) => {
    const f = await fixture(kind);
    f.queryOnly();
    const gate = new Int32Array(faults.gate);
    Atomics.store(gate, 1, 2);
    const result = observed(f.call());
    await vi.waitFor(() => expect(Atomics.load(gate, 0)).toBe(1), { timeout: 5000 });
    expect(Atomics.load(gate, 4)).toBe(2);
    const receipt = f.rows();
    expect(receipt).toHaveLength(1);
    const retained = f.snapshot();
    const revoker = openCoreDb(f.dataRoot);
    revoker.sqlite.pragma('query_only = OFF');
    try {
      revoker.sqlite.transaction(() => disableCanonicalUser(revoker, f.userId))();
    } finally {
      revoker.sqlite.close();
    }
    release();
    const response = await result;
    expect(response.ok).toBe(true);
    if (!response.ok) throw response.error;
    expect(response.value.status).toBeGreaterThanOrEqual(400);
    const refusal = await response.value.json();
    expect(refusal).not.toHaveProperty('resolvedCandidate');
    expect(refusal).not.toHaveProperty(
      kind === 'purge' ? 'environment' : kind === 'activate' ? 'configuration' : 'authoredCandidate'
    );
    expect(f.rows()).toEqual(receipt);
    expect(f.snapshot()).toEqual(retained);
  }
);

it('admits the original running activation Turn and status Item before its real configuration update', async () => {
  const f = await fixture('activate');
  const update = RuntimeConfigFileService.prototype.updateFile;
  let observedAdmission = false;
  vi.spyOn(RuntimeConfigFileService.prototype, 'updateFile').mockImplementation(async function (
    ...args
  ) {
    const turns = f.store.listThreadTurns(f.home.id, f.thread.id);
    const running = turns.filter((turn) => turn.status === 'running');
    expect(running).toHaveLength(1);
    expect(
      f.store
        .listThreadItems(f.home.id, f.thread.id)
        .some(
          (item) =>
            item.turnId === running[0]!.id &&
            item.type === 'status' &&
            item.title === 'Activating Worker environment'
        )
    ).toBe(true);
    expect(f.rows()).toEqual([]);
    observedAdmission = true;
    return update.apply(this, args);
  });
  expect((await f.call()).status).toBe(200);
  expect(observedAdmission).toBe(true);
  expect(f.rows()).toHaveLength(1);
});

it('repairs an original recovery receipt from the retained candidate pair after a genuine late INSERT fault without recovering or acquiring an image again', async () => {
  const f = await fixture('prepare');
  const retained = f.snapshot();
  const effects = f.effects.mock.calls.length;
  f.trigger('INSERT');
  const first = await f.recover();
  expect(first.status).toBeGreaterThanOrEqual(400);
  expect(faults.sqliteFault || Atomics.load(new Int32Array(faults.gate), 3) === 1).toBe(true);
  expect(f.rows()).toEqual([]);
  expect(f.snapshot()).toEqual(retained);
  f.workspaceDb.sqlite.exec('DROP TRIGGER refuse_environment_receipt');
  const cold = await f.cold();
  const response = await f.recover(cold.app);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    requestId: f.requestId,
    authoredCandidate: f.prepared.authoredCandidate,
    resolvedCandidate: f.prepared.resolvedCandidate,
  });
  expect(f.rows()).toHaveLength(1);
  expect(f.snapshot(cold.store)).toEqual(retained);
  expect(f.effects).toHaveBeenCalledTimes(effects);
});
