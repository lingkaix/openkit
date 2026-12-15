import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it, onTestFinished, vi } from 'vitest';
import { settlePreparedNanoHostImage } from '../app.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import type { ExecutionStepControl } from '../runtime/execution-step-journal.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import {
  createNanoHostSessionDispatch,
  type SettleNanoHostPreparedImage,
} from '../runtime/nanohost-session-dispatch.js';
import { createWorkerEnvironmentRuntimeEffects } from '../runtime/worker-environment-runtime-effects.js';
import { readWorkerImageSettlement } from '../runtime/worker-image-settlements.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { heldCommit, releaseCommit } from '../test-support/control-native-transport.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import { transitionTestNativeRuntimeTargetFields } from '../test-support/native-environment.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import {
  createTestServerThread,
  createTestServerWorkStore,
} from '../test-support/server-work-store.js';
import { TEST_CREATE_RECEIPT_STORE_ID } from '../test-support/stock-nanohost-peer.js';
import { shutdownTestStoreWorker } from '../test-support/store.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import { arm, within } from './core-write-witness-journal.fixture.js';
import { openCoreDb, serverStoragePath } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { applyMigrations } from './migrate.js';
import { readNanoHostDesiredObject } from './nanohost-desired-objects-native.js';

// The shared hook preserves the actual Worker and its SQLite COMMIT.
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  const { nativeCommitWorker } = await import('../test-support/control-native-transport.js');
  return { ...actual, Worker: nativeCommitWorker(actual.Worker) };
});

const imageDigest = `sha256:${'d'.repeat(64)}`;
const _environment = {
  imageDigest,
  defaultsDigest: 'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
  values: {},
};
const identity = {
  authoredArtifactId: 'ar_00000000-0000-7ce7-b2d8-9d02176fb5b5',
  authoredArtifactVersion: 1 as const,
  authoredContentDigest: `sha256:${'a'.repeat(64)}`,
  inputDigest: `sha256:${'b'.repeat(64)}`,
};
const settlement = {
  ...identity,
  requestId: '1'.repeat(64),
  operation: 'image.acquire' as const,
  outcome: { kind: 'success' as const, imageDigest },
};

// Deliberate read-only observation of committed bytes while the owner ACK is held.
function inspectNativeImage<T>(
  db: { dataRoot: string },
  inspect: (owner: { sqlite: Database.Database }) => T
): T {
  const sqlite = new Database(serverStoragePath(db.dataRoot, 'nanohost'), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    return inspect({ sqlite });
  } finally {
    sqlite.close();
  }
}
const readSettlement = (db: { dataRoot: string }, requestId: string) =>
  inspectNativeImage(db, (owner) => readWorkerImageSettlement(owner, requestId));

async function preparationFixture() {
  const root = mkdtempSync(join(tmpdir(), 'openkit-preparation-settlement-'));
  let db = openCoreDb(root);
  const authority = createNanoHostTransportSessionAuthority();
  let accept!: (physical: object) => void;
  const connected = new Promise<object>((resolve) => {
    accept = resolve;
  });
  const server = createHttp2Server((request, response) => {
    const physical = readNanoHostPhysicalConnectionContext(request);
    if (physical) accept(physical);
    response.writeHead(204).end();
  });
  let client: ReturnType<typeof connectHttp2> | undefined;
  onTestFinished(async () => {
    client?.destroy();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    releaseCommit();
    await shutdownTestStoreWorker();
    if (db.sqlite.open) db.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });
  applyMigrations(db);
  let storage = await openAdmittedTestNanoHost(db);
  let receiptHold: PromiseWithResolvers<Awaited<ReturnType<typeof heldCommit<void>>>> | undefined;
  const settlePreparedImage: SettleNanoHostPreparedImage = (input) => {
    const hold = receiptHold;
    receiptHold = undefined;
    if (!hold) return settlePreparedNanoHostImage(db, storage, input);
    const actual = storage.value.owner;
    return settlePreparedNanoHostImage(
      db,
      {
        ...storage,
        value: {
          ...storage.value,
          owner: {
            ...actual,
            // The Core image-result has already acknowledged. Hold only the following Native FULL.
            async settlePreparedImage(result) {
              try {
                const receipt = await heldCommit(2, () => actual.settlePreparedImage(result));
                hold.resolve(receipt);
                await receipt.result;
              } catch (error) {
                hold.reject(error);
                throw error;
              }
            },
          },
        },
      },
      input
    ).catch((error: unknown) => {
      hold.reject(error);
      throw error;
    });
  };
  const composeDispatch = () =>
    createNanoHostSessionDispatch({
      coreDb: db,
      nativeStorage: storage,
      sessionAuthority: authority,
      settlePreparedImage,
    });
  let dispatch = composeDispatch();
  const target = {
    deploymentId: readDataRootLayoutMarker(root).deploymentId,
    identityId: 'independent-host',
    targetId: 'independent-host',
  };
  await transitionTestNativeRuntimeTargetFields('allocate', db, {
    ...target,
    observedAt: new Date().toISOString(),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing preparation fixture address.');
  client = connectHttp2(`http://127.0.0.1:${address.port}`);
  client.request({ ':method': 'POST', ':path': '/' }).end();
  const physical = await connected;
  authority.admit({
    connectionGeneration: 1,
    identityId: target.identityId,
    physicalConnection: physical,
  });
  await dispatch.readiness!(
    physical,
    Buffer.from(
      JSON.stringify(
        testNanoHostReadiness(
          'hepoch_019af584-0000-7abc-8123-456789abcdef',
          1,
          TEST_CREATE_RECEIPT_STORE_ID
        )
      )
    ),
    { coreDb: db, ...target, nativeStorage: storage.value }
  );
  return {
    root,
    physical,
    settlePreparedImage,
    target: {
      ...target,
      connectionGeneration: 1,
      physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
    },
    get db() {
      return db;
    },
    get storage() {
      return storage.value;
    },
    get dispatch() {
      return dispatch;
    },
    get effects() {
      return createWorkerEnvironmentRuntimeEffects(dispatch, TEST_WORKER_RELEASE_IDENTITY);
    },
    holdNextNativeReceipt() {
      if (receiptHold) throw new Error('The next image receipt is already held.');
      receiptHold = Promise.withResolvers<Awaited<ReturnType<typeof heldCommit<void>>>>();
      return receiptHold.promise;
    },
    async reopen() {
      await shutdownTestStoreWorker();
      db.sqlite.close();
      db = openCoreDb(root);
      storage = await openAdmittedTestNanoHost(db);
      dispatch = composeDispatch();
      await dispatch.readiness!(
        physical,
        Buffer.from(
          JSON.stringify(
            testNanoHostReadiness(
              'hepoch_019af584-0000-7abc-8123-456789abcdef',
              2,
              TEST_CREATE_RECEIPT_STORE_ID
            )
          )
        ),
        { coreDb: db, ...target, nativeStorage: storage.value }
      );
    },
  };
}

function desiredTables(sqlite: { prepare: (q: string) => { all: () => unknown } }) {
  return JSON.stringify([
    sqlite.prepare('SELECT * FROM host_desired_revisions').all(),
    sqlite.prepare('SELECT * FROM host_desired_objects').all(),
  ]);
}

function imageSteps(sqlite: { prepare: (q: string) => { pluck: () => { all: () => unknown } } }) {
  return sqlite
    .prepare(
      "SELECT state FROM control_execution_steps WHERE json_extract(invocation_json,'$.carriage.operation')='image.acquire'"
    )
    .pluck()
    .all();
}

async function authorizeImage(mode: 'sent' | 'unsent' | 'snapshot' | 'keep' | 'revoke') {
  const controller = new AbortController();
  const f = await preparationFixture();
  const actor: ExecutionStepControl['actor'] = { kind: 'user', id: ensureLocalUser(f.db) };
  const store = await createTestServerWorkStore(f.db);
  const thread = await createTestServerThread(store, f.db, 'Image scope', 'conversation');
  const turn = await store.createServerTurn(thread.id, 'Prepare image', actor);
  const objectId = settlement.requestId;
  const exchange = f.dispatch.objectExchange!;
  const client = getControlStoreWorkerClient();
  const post = client.coreJournal.bind(client);
  const pause =
    mode === 'revoke'
      ? arm((s) =>
          s.pauseWorkerAt('before-dequeue', {
            operation: 'core-journal',
            databaseKey: `core:${f.db.sqlite.name}`,
          })
        )
      : undefined;
  let published: { revision: number; objects: Array<{ id: string; want: string }> } | undefined;
  let exposure: unknown;
  let snapshots = 0;
  const spy = vi.spyOn(client, 'coreJournal').mockImplementation(async (...args) => {
    const ack = await post(...args);
    const input = args[1] as { kind?: string };
    if (input.kind === 'image-intent' && mode === 'snapshot') {
      const owner = f.storage;
      const v2 = owner.v2;
      if (!v2) throw new Error('Missing admitted desired-object reader');
      const wrapped = {
        ...v2,
        readCoreSnapshot: async (
          ...args: Parameters<typeof v2.readCoreSnapshot>
        ): ReturnType<typeof v2.readCoreSnapshot> => {
          const snapshot = await v2.readCoreSnapshot(...args);
          if (args[0] !== 'nanohost.desired-object') return snapshot;
          Object.defineProperty(owner, 'v2', { value: v2, configurable: true });
          expect(snapshot).toMatchObject({
            state: 'value',
            value: { objectId, want: 'run', contactLevel: 0 },
          });
          snapshots++;
          controller.abort();
          return snapshot;
        },
      };
      Object.defineProperty(owner, 'v2', { value: wrapped, configurable: true });
    }
    if (input.kind === 'image-intent' && (mode === 'sent' || mode === 'unsent')) {
      if (mode === 'sent') {
        published = await exchange.exchange(
          f.physical,
          Buffer.from(
            JSON.stringify({
              schemaVersion: 1,
              session: {
                physicalEpoch: f.target.physicalEpoch,
                connectionGeneration: 1,
                receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
              },
              seq: 1,
              appliedRevision: 0,
              health: { status: 'healthy', ownerReviewLagMs: 0 },
              objects: [],
            })
          )
        );
      }
      exposure = f.db.sqlite
        .prepare('SELECT ever_contacted FROM host_desired_objects WHERE object_id = ?')
        .pluck()
        .get(objectId);
      controller.abort();
    }
    return ack;
  });
  const admission = exchange
    .admitImageObject({
      signal: controller.signal,
      objectId,
      operation: 'image.acquire',
      spec: { operation: 'acquire', imageReference: imageDigest },
      settlementMeta: {
        ...identity,
        operation: 'image.acquire',
        inputDigest: commandInputHash({ kind: 'reference', pullPolicy: 'never', ref: imageDigest }),
      },
      imageExecution: {
        actor,
        workId: turn.id,
      },
    })
    .catch((error: unknown) => error)
    .finally(() => spy.mockRestore());
  if (pause) {
    try {
      await within(pause.reached);
      expect(
        f.db.sqlite
          .prepare(
            "UPDATE users SET status='disabled', disabled_at=? WHERE id=? AND status='active'"
          )
          .run(new Date().toISOString(), actor.id).changes
      ).toBe(1);
    } finally {
      pause.release();
      pause.disarm();
    }
  }
  const res = await admission;
  if (mode === 'snapshot') expect(snapshots).toBe(1);
  const snapshot = await exchange.exchange(
    f.physical,
    Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        session: {
          physicalEpoch: f.target.physicalEpoch,
          connectionGeneration: 1,
          receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
        },
        seq: published ? 2 : 1,
        appliedRevision: 0,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [],
      })
    )
  );
  return { f, exchange, objectId, res, snapshot, published, exposure };
}

it('refuses an image intent when its user is disabled after the public call', async () => {
  const { res, snapshot, f, objectId } = await authorizeImage('revoke');
  expect(res).toMatchObject({ code: 'precondition', commit: 'not-committed' });
  expect(imageSteps(f.db.sqlite)).toEqual([]);
  expect(snapshot.objects).toEqual([]);
  expect(
    f.db.sqlite.prepare('SELECT * FROM host_desired_objects WHERE object_id=?').get(objectId)
  ).toBeUndefined();
});

it('S1 a Run listed in a served Sync records exposure before the response is returned', async () => {
  const { published, exposure, objectId } = await authorizeImage('sent');
  expect(published?.objects).toMatchObject([{ id: objectId, want: 'run' }]);
  expect(exposure).toBe(1);
});

it('S2 a Run listed in a served Sync is never settled cancelled after authorization ends', async () => {
  const { res, snapshot, published, objectId, f } = await authorizeImage('sent');
  expect(published?.objects).toMatchObject([{ id: objectId, want: 'run' }]);
  expect(res).toBeInstanceOf(Error);
  expect(res).toMatchObject({ status: 409, code: 'recovery_required' });
  expect(imageSteps(f.db.sqlite)).toEqual(['intent']);
  expect(
    f.db.sqlite
      .prepare('SELECT want,settled_at FROM host_desired_objects WHERE object_id=?')
      .get(objectId)
  ).toEqual({ want: 'absent', settled_at: null });
  expect(snapshot.objects.filter((entry) => entry.want === 'run')).toEqual([]);
});

it.each(['unsent', 'snapshot'] as const)(
  'S2 abort after intent commit but before emission cancels the bound step without serving Run (%s)',
  async (mode) => {
    const { res, snapshot, objectId, f, exposure } = await authorizeImage(mode);
    if (mode === 'unsent') expect(exposure).toBe(0);
    expect(res).toBeInstanceOf(Error);
    expect(res).toMatchObject({ status: 409, code: 'recovery_required' });
    expect.soft(imageSteps(f.db.sqlite)).toEqual(['cancelled']);
    expect
      .soft(
        f.db.sqlite
          .prepare('SELECT want,settled_at FROM host_desired_objects WHERE object_id=?')
          .get(objectId)
      )
      .toEqual({ want: 'forget', settled_at: expect.any(String) });
    expect(snapshot.objects.filter((entry) => entry.want === 'run')).toEqual([]);
  }
);

it('S1 retained authorization keeps the listed image intent running', async () => {
  const { snapshot, objectId, f } = await authorizeImage('keep');
  expect(imageSteps(f.db.sqlite)).toEqual(['intent']);
  expect(snapshot.objects).toMatchObject([{ id: objectId, want: 'run' }]);
});

async function settleImage(mode: 'acquire' | 'acquire-ok' | 'build' | 'build-ok') {
  const f = await preparationFixture();
  const exchange = f.dispatch.objectExchange!;
  const objectId = settlement.requestId;
  const actor: ExecutionStepControl['actor'] = { kind: 'user', id: ensureLocalUser(f.db) };
  const store = await createTestServerWorkStore(f.db);
  const thread = await createTestServerThread(store, f.db, 'Image scope', 'conversation');
  const turn = await store.createServerTurn(thread.id, 'Prepare image', actor);
  const dockerfileBody = Buffer.from('FROM scratch\n');
  const dockerfileDigest = `sha256:${createHash('sha256').update(dockerfileBody).digest('hex')}`;
  await (mode.startsWith('acquire')
    ? await exchange.admitImageObject({
        objectId,
        operation: 'image.acquire',
        spec: { operation: 'acquire', imageReference: imageDigest },
        settlementMeta: {
          ...identity,
          operation: 'image.acquire',
          inputDigest: commandInputHash({
            kind: 'reference',
            pullPolicy: 'never',
            ref: imageDigest,
          }),
        },
        imageExecution: { actor, workId: turn.id },
      })
    : await exchange.admitImageObject({
        objectId,
        operation: 'image.build',
        dockerfileBody,
        spec: {
          operation: 'build',
          contextRef: 'source',
          contextDigest: imageDigest,
          dockerfileDigest,
          dockerfileByteLength: dockerfileBody.length,
          arguments: {},
          argumentsDigest: imageDigest,
          egress: [],
          layerLimit: 4,
          outputLimitBytes: 1048576,
          timeLimitSeconds: 60,
        },
        settlementMeta: { ...identity, operation: 'image.build' },
      }));
  const session = {
    physicalEpoch: f.target.physicalEpoch,
    connectionGeneration: 1,
    receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
  };
  const published = await exchange.exchange(
    f.physical,
    Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        session,
        seq: 1,
        appliedRevision: 0,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [],
      })
    )
  );
  const before = desiredTables(f.db.sqlite);
  const wire = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      session,
      seq: 2,
      appliedRevision: published.revision,
      health: { status: 'healthy', ownerReviewLagMs: 0 },
      objects: [
        {
          id: objectId,
          kind: 'image',
          phase: 'succeeded',
          attempt: 1,
          result: { digest: imageDigest },
        },
      ],
    })
  );
  if (mode === 'acquire') {
    f.db.sqlite.exec(
      "CREATE TRIGGER reject_outcome BEFORE UPDATE ON control_execution_steps BEGIN SELECT RAISE(ABORT,'review outcome write failed'); END"
    );
  }
  if (mode === 'build') {
    await mutateAdmittedTestNanoHost(f.db, (sqlite) =>
      sqlite.exec(
        "CREATE TRIGGER reject_build BEFORE INSERT ON worker_image_settlements BEGIN SELECT RAISE(ABORT,'review receipt write failed'); END"
      )
    );
  }
  const first = await exchange.exchange(f.physical, wire).catch((error: unknown) => error);
  if (mode === 'acquire') f.db.sqlite.exec('DROP TRIGGER reject_outcome');
  if (mode === 'build') {
    await mutateAdmittedTestNanoHost(f.db, (sqlite) => sqlite.exec('DROP TRIGGER reject_build'));
  }
  const row = f.db.sqlite
    .prepare(
      'SELECT want, last_observed_seq, settled_at IS NOT NULL AS settled FROM host_desired_objects'
    )
    .get() as { want: string; last_observed_seq: number | null; settled: number };
  // S8 rolls back a Core fault. A Native fault leaves the committed build pending (B-P5).
  const unchanged = before === desiredTables(f.db.sqlite);
  const pendingBeforeReplay =
    mode === 'build'
      ? f.db.sqlite
          .prepare(
            `SELECT handoff_kind AS handoffKind, original_key AS originalKey,
                    result_digest AS resultDigest, state
             FROM host_native_handoff_outbox WHERE object_id=?`
          )
          .get(objectId)
      : undefined;
  const stepsBeforeReplay = imageSteps(f.db.sqlite);
  const settledBeforeReplay = readSettlement(f.db, objectId);
  const again = await exchange.exchange(f.physical, wire).catch((error: unknown) => error);
  return {
    f,
    objectId,
    before,
    first,
    again,
    row,
    unchanged,
    pendingBeforeReplay,
    stepsBeforeReplay,
    settledBeforeReplay,
  };
}

it('S8 an aborted image outcome write rolls the decision back and the identical replay completes', async () => {
  const { f, objectId, first, again, row, unchanged, stepsBeforeReplay, settledBeforeReplay } =
    await settleImage('acquire');
  expect(first).toBeInstanceOf(Error);
  expect(unchanged).toBe(true);
  expect(row).toMatchObject({ want: 'run', last_observed_seq: null, settled: 0 });
  expect(stepsBeforeReplay).toEqual(['intent']);
  expect(settledBeforeReplay).toBeFalsy();
  expect(again).not.toBeInstanceOf(Error);
  expect(readSettlement(f.db, objectId)).toBeTruthy();
  expect(imageSteps(f.db.sqlite)).toEqual(['completed']);
});

it('S8 an aborted Native build receipt leaves Core pending and identical replay settles once', async () => {
  const { f, objectId, first, again, row, unchanged, pendingBeforeReplay, settledBeforeReplay } =
    await settleImage('build');
  expect(first).toBeInstanceOf(Error);
  expect(unchanged).toBe(false);
  expect(row).toMatchObject({ want: 'run', last_observed_seq: 2, settled: 0 });
  const handoff = {
    handoffKind: 'image-prepared',
    originalKey: objectId,
    resultDigest: imageDigest,
    state: 'pending',
  };
  expect(pendingBeforeReplay).toMatchObject(handoff);
  expect(settledBeforeReplay).toBeNull();

  expect(again).not.toBeInstanceOf(Error);
  expect(readNanoHostDesiredObject(f.db.sqlite, f.target.targetId, objectId)?.want).toBe('run');
  expect(
    f.db.sqlite
      .prepare('SELECT state FROM host_native_handoff_outbox WHERE object_id=?')
      .get(objectId)
  ).toEqual({ state: 'pending' });
  const sent = f.db.sqlite
    .prepare('SELECT last_sent_revision AS revision FROM host_desired_revisions')
    .get() as { revision: number };
  await f.dispatch.objectExchange!.exchange(
    f.physical,
    Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        session: {
          physicalEpoch: f.target.physicalEpoch,
          connectionGeneration: 1,
          receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
        },
        seq: 3,
        appliedRevision: sent.revision,
        health: { status: 'healthy', ownerReviewLagMs: 0 },
        objects: [
          {
            id: objectId,
            kind: 'image',
            phase: 'succeeded',
            attempt: 1,
            result: { digest: imageDigest },
          },
        ],
      })
    )
  );
  const completed = readNanoHostDesiredObject(f.db.sqlite, f.target.targetId, objectId);
  expect(completed?.want).toBe('forget');
  expect(completed?.settledAt).not.toBeNull();
  expect(
    f.db.sqlite
      .prepare('SELECT state FROM host_native_handoff_outbox WHERE object_id=?')
      .get(objectId)
  ).toEqual({ state: 'completed' });
  expect(readSettlement(f.db, objectId)).toMatchObject({
    operation: 'image.build',
    outcome: { kind: 'success', imageDigest },
  });
  const receipts = inspectNativeImage(f.db, ({ sqlite }) =>
    sqlite
      .prepare('SELECT COUNT(*) FROM worker_image_settlements WHERE request_id = ?')
      .pluck()
      .get(objectId)
  );
  expect(receipts).toBe(1);
});

it('S3 an ordinary image acquisition settles the receipt and the step', async () => {
  const { f, objectId, first } = await settleImage('acquire-ok');
  expect(first).not.toBeInstanceOf(Error);
  expect(readSettlement(f.db, objectId)).toBeTruthy();
  expect(imageSteps(f.db.sqlite)).toEqual(['completed']);
});

it('S4 a build with a short request ID is refused at admission', async () => {
  const f = await preparationFixture();
  const exchange = f.dispatch.objectExchange!;
  const before = desiredTables(f.db.sqlite);
  const dockerfileBody = Buffer.from('FROM scratch\n');
  const dockerfileDigest = `sha256:${createHash('sha256').update(dockerfileBody).digest('hex')}`;
  await expect(
    exchange.admitImageObject({
      objectId: 'short',
      operation: 'image.build',
      dockerfileBody,
      spec: {
        operation: 'build',
        contextRef: 'source',
        contextDigest: imageDigest,
        dockerfileDigest,
        dockerfileByteLength: dockerfileBody.length,
        arguments: {},
        argumentsDigest: imageDigest,
        egress: [],
        layerLimit: 4,
        outputLimitBytes: 1048576,
        timeLimitSeconds: 60,
      },
      settlementMeta: { ...identity, operation: 'image.build' },
    })
  ).rejects.toThrow();
  expect(desiredTables(f.db.sqlite)).toBe(before);
  expect(
    f.db.sqlite
      .prepare('SELECT object_id FROM host_desired_objects WHERE object_id = ?')
      .get('short')
  ).toBeUndefined();
});

it('S5 an exact stop of another Sandbox does not discharge an image', async () => {
  const f = await preparationFixture();
  const exchange = f.dispatch.objectExchange!;
  const objectId = settlement.requestId;
  const admitted = await exchange.admitImageObject({
    objectId,
    operation: 'image.acquire',
    spec: { operation: 'acquire', imageReference: imageDigest },
  });
  const sync = {
    schemaVersion: 1,
    session: {
      physicalEpoch: f.target.physicalEpoch,
      connectionGeneration: 1,
      receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
    },
    health: { status: 'healthy', ownerReviewLagMs: 0 },
  };
  // Expose Run before withdrawal so the image still requires its own cleanup proof.
  await exchange.exchange(
    f.physical,
    Buffer.from(JSON.stringify({ ...sync, seq: 1, appliedRevision: 0, objects: [] }))
  );
  await exchange.advanceDesiredWant(admitted.targetId, objectId, 'absent');
  const sandboxId = 'sbxi_01950000-0000-7000-8000-0000000000a3';
  const reply = await exchange
    .exchange(
      f.physical,
      Buffer.from(
        JSON.stringify({
          ...sync,
          seq: 2,
          appliedRevision: 1,
          objects: [
            {
              id: objectId,
              kind: 'image',
              phase: 'absent',
              proof: {
                kind: 'exact_stop',
                originPhysicalEpoch: f.target.physicalEpoch,
                observingPhysicalEpoch: f.target.physicalEpoch,
                incarnationId: sandboxId,
                sandboxId,
                writerObservation: {},
              },
            },
          ],
        })
      )
    )
    .catch((error: unknown) => error);
  // A well-formed proof for another object is a per-object non-proof (S5, S7): the exchange stands, and the image is not discharged.
  expect(reply).not.toBeInstanceOf(Error);
  expect((await exchange.readDesiredObject(admitted.targetId, objectId))?.want).toBe('absent');
});

it.each(['upsert', 'patch'] as const)(
  'S5 an undefined original execution ref on the public %s route keeps the original link',
  async (route) => {
    const { exchange, objectId, snapshot, f } = await authorizeImage('keep');
    const read = async () =>
      (await exchange.readDesiredObject(f.target.targetId, objectId))?.settlementMeta
        ?.originalExecutionRef;
    const before = await read();
    expect(before).toEqual(
      f.db.sqlite
        .prepare(
          "SELECT execution_id AS executionId, step_id AS stepId FROM control_execution_steps WHERE json_extract(invocation_json,'$.carriage.operation')='image.acquire'"
        )
        .get()
    );
    const revision = () =>
      f.db.sqlite.prepare('SELECT revision FROM host_desired_revisions').pluck().get();
    const rev = revision();
    // A stage-transfer patch cannot carry originalExecutionRef, even when the value matches the stored ref.
    await expect(
      exchange.advanceDesiredWant(f.target.targetId, objectId, 'run', {
        originalExecutionRef: before,
      })
    ).rejects.toThrow(/Unrecognized key: "originalExecutionRef"/);
    expect(revision()).toBe(rev);
    expect(await read()).toEqual(before);
    for (const originalExecutionRef of [
      before,
      { executionId: 'other', stepId: 'other' },
      null,
      undefined,
    ]) {
      const attempt =
        route === 'patch'
          ? exchange.advanceDesiredWant(f.target.targetId, objectId, 'run', {
              originalExecutionRef,
            })
          : exchange.upsertDesiredObject(f.target.targetId, snapshot.objects[0]!, {
              originalExecutionRef,
            });
      let refused = false;
      try {
        await attempt;
      } catch (error) {
        refused = true;
        const message = error instanceof Error ? error.message : String(error);
        expect(message, `${route} ${JSON.stringify(originalExecutionRef)}`).toMatch(
          /Unrecognized key: "originalExecutionRef"|invalid prepared image settlement metadata|explicit undefined/
        );
      }
      // advanceDesiredWant drops an explicit undefined patch key before the closed parse.
      if (!refused) {
        expect(
          originalExecutionRef,
          `${route} accepted a present originalExecutionRef`
        ).toBeUndefined();
      }
      expect(revision()).toBe(rev);
      expect(await read()).toEqual(before);
    }
  }
);
