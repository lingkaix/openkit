import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { settlePreparedNanoHostImage } from '../app.js';
import { getLocalUserId } from '../auth/identity.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { readCoreImageAcquisitionRef } from '../storage/core-journal-native.js';
import { openCoreDb, serverStoragePath } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyMigrations } from '../storage/migrate.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { heldCommit, releaseCommit } from '../test-support/control-native-transport.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import {
  recordTestNativeRuntimeTarget,
  transitionTestNativeRuntimeTargetFields,
} from '../test-support/native-environment.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import {
  createTestServerThread,
  createTestServerWorkStore,
} from '../test-support/server-work-store.js';
import { TEST_CREATE_RECEIPT_STORE_ID } from '../test-support/stock-nanohost-peer.js';
import { shutdownTestStoreWorker } from '../test-support/store.js';
import { publishCoreJournal } from './core-journal-owner.js';
import type { ExecutionStepControl } from './execution-step-journal.js';
import { commandInputHash } from './idempotent-command.js';
import {
  createNanoHostSessionDispatch,
  type SettleNanoHostPreparedImage,
} from './nanohost-session-dispatch.js';
import { createWorkerEnvironmentRuntimeEffects } from './worker-environment-runtime-effects.js';
import {
  readAdmittedWorkerImageEnvironment,
  readWorkerImageSettlement,
  type writeWorkerImageSettlement,
} from './worker-image-settlements.js';

// The shared hook preserves the actual Worker and its SQLite COMMIT.
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  const { nativeCommitWorker } = await import('../test-support/control-native-transport.js');
  return { ...actual, Worker: nativeCommitWorker(actual.Worker) };
});

const imageDigest = `sha256:${'d'.repeat(64)}`;
const environment = {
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

const imageRows = (db: { dataRoot: string }) =>
  inspectNativeImage(db, ({ sqlite }) =>
    sqlite.prepare('SELECT * FROM worker_image_settlements ORDER BY request_id').all()
  );
const readSettlement = (db: { dataRoot: string }, requestId: string) =>
  inspectNativeImage(db, (owner) => readWorkerImageSettlement(owner, requestId));
const readEnvironment = (db: { dataRoot: string }, digest: string) =>
  inspectNativeImage(db, (owner) => readAdmittedWorkerImageEnvironment(owner, digest));

/** The standalone format tests exercise the local build receipt, not a Core acquisition journal. */
async function formatWriters(db: ReturnType<typeof openCoreDb>) {
  const target = await recordTestNativeRuntimeTarget(db);
  const {
    value: { owner },
  } = await reopenAdmittedTestNanoHost(db);
  const { deploymentId, identityId, targetId, connectionGeneration, physicalEpoch } = target;
  if (!physicalEpoch) throw new Error('Image format fixture requires a ready physical target.');
  return {
    write: (value: Parameters<typeof writeWorkerImageSettlement>[1]) =>
      owner.settlePreparedImage({
        settlement: value,
        target: { deploymentId, identityId, targetId, connectionGeneration, physicalEpoch },
      }),
    admit: () => owner.workerImage({ kind: 'environment', candidate: identity, environment }),
  };
}

describe('retained worker image settlement format', () => {
  const localSettlement = { ...settlement, operation: 'image.build' as const };

  it('keeps confirmed defaults as a separate native FULL stage on a read-only Main handle', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-image-native-stages-'));
    let db = openCoreDb(root);
    onTestFinished(async () => {
      releaseCommit();
      await shutdownTestStoreWorker();
      db.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    });
    applyMigrations(db);
    let { write, admit } = await formatWriters(db);
    db.sqlite.pragma('query_only = ON');
    const receipt = await heldCommit(1, () => write(localSettlement));
    expect(readSettlement(db, localSettlement.requestId)).toBeNull();
    expect(readEnvironment(db, imageDigest)).toBeNull();
    releaseCommit();
    await receipt.result;
    expect(readSettlement(db, localSettlement.requestId)).toEqual(localSettlement);
    expect(readEnvironment(db, imageDigest)).toBeNull();
    const beforeReplay = imageRows(db);
    await write(localSettlement);
    await expect(
      write({
        ...localSettlement,
        outcome: { kind: 'failure', failureCode: 'effect_failed' },
      })
    ).rejects.toMatchObject({ status: 409 });
    expect(imageRows(db)).toEqual(beforeReplay);
    const defaults = await heldCommit(2, () => admit());
    expect(readEnvironment(db, imageDigest)).toEqual(environment);
    expect(defaults.completed()).toBe(false);
    releaseCommit();
    await defaults.result;
    const before = imageRows(db);
    await admit();
    expect(imageRows(db)).toEqual(before);
    await shutdownTestStoreWorker();
    db.sqlite.close();
    db = openCoreDb(root);
    ({ write, admit } = await formatWriters(db));
    db.sqlite.pragma('query_only = ON');
    expect(readSettlement(db, localSettlement.requestId)).toEqual(localSettlement);
    expect(readEnvironment(db, imageDigest)).toEqual(environment);
    expect(imageRows(db)).toEqual(before);
  });

  it('writes v1 and reopens annotated environment bytes without rewriting them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-image-settlement-v1-'));
    let db = openCoreDb(root);
    onTestFinished(async () => {
      releaseCommit();
      await shutdownTestStoreWorker();
      db.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    });
    applyMigrations(db);
    let { write, admit } = await formatWriters(db);
    await write(localSettlement);
    await admit();
    const bytes = JSON.stringify({ ...environment, note: 'retained description' }, null, 2);
    await mutateAdmittedTestNanoHost(db, (sqlite) =>
      sqlite.prepare('UPDATE worker_image_settlements SET native_environment_json = ?').run(bytes)
    );
    expect(
      inspectNativeImage(db, ({ sqlite }) =>
        sqlite.prepare('SELECT schema_version AS schemaVersion FROM worker_image_settlements').get()
      )
    ).toEqual({ schemaVersion: 1 });
    await shutdownTestStoreWorker();
    db.sqlite.close();
    db = openCoreDb(root);
    ({ write, admit } = await formatWriters(db));
    expect(readSettlement(db, localSettlement.requestId)).toEqual(localSettlement);
    expect(readEnvironment(db, imageDigest)).toEqual(environment);
    await write(localSettlement);
    await admit();
    expect(
      inspectNativeImage(db, ({ sqlite }) =>
        sqlite
          .prepare('SELECT native_environment_json AS bytes FROM worker_image_settlements')
          .get()
      )
    ).toEqual({ bytes });
  });

  it('refuses an unknown version before malformed environment decode or replay effects', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-image-settlement-version-'));
    const db = openCoreDb(root);
    onTestFinished(async () => {
      releaseCommit();
      await shutdownTestStoreWorker();
      db.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    });
    applyMigrations(db);
    const { write, admit } = await formatWriters(db);
    await write(localSettlement);
    await mutateAdmittedTestNanoHost(db, (sqlite) =>
      sqlite.exec(
        "UPDATE worker_image_settlements SET schema_version = 2, native_environment_json = '{'"
      )
    );
    const before = inspectNativeImage(db, ({ sqlite }) => sqlite.serialize());
    expect(() => readSettlement(db, localSettlement.requestId)).toThrow(
      'Unsupported retained record format.'
    );
    expect(() => readEnvironment(db, imageDigest)).toThrow('Unsupported retained record format.');
    await expect(async () => await write(localSettlement)).rejects.toThrow(
      'Unsupported retained record format.'
    );
    await expect(async () => await admit()).rejects.toThrow('Unsupported retained record format.');
    expect(inspectNativeImage(db, ({ sqlite }) => sqlite.serialize()).equals(before)).toBe(true);
  });
});

/** Uses real H2 connection identity and native dispatch; only the external Host's result is controlled. */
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
  const epoch = 'hepoch_019af584-0000-7abc-8123-456789abcdef';
  let hostSequence = 1;
  let seq = 0;
  let appliedRevision = 0;
  const sync = async (objects: ReadonlyArray<Record<string, unknown>> = []) => {
    seq += 1;
    const desired = (await dispatch.objectExchange.exchange(
      physical,
      new TextEncoder().encode(
        JSON.stringify({
          schemaVersion: 1,
          session: {
            physicalEpoch: epoch,
            connectionGeneration: 1,
            receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
          },
          seq,
          appliedRevision,
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects,
        })
      )
    )) as {
      revision: number;
      objects: ReadonlyArray<{
        id: string;
        kind: string;
        want: string;
        spec?: Record<string, unknown>;
      }>;
    };
    appliedRevision = desired.revision;
    return desired;
  };
  return {
    root,
    physical,
    settlePreparedImage,
    sync,
    target: {
      ...target,
      connectionGeneration: 1,
      physicalEpoch: epoch,
    },
    get db() {
      return db;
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
      hostSequence += 1;
      await dispatch.readiness!(
        physical,
        Buffer.from(
          JSON.stringify(testNanoHostReadiness(epoch, hostSequence, TEST_CREATE_RECEIPT_STORE_ID))
        ),
        { coreDb: db, ...target, nativeStorage: storage.value }
      );
    },
  };
}

describe('ordinary preparation adapter controls before journal wiring', () => {
  it('restart mid-pull keeps the original image object and settles after reopen', async () => {
    const f = await preparationFixture();
    const actor: ExecutionStepControl['actor'] = { kind: 'user', id: ensureLocalUser(f.db) };
    const store = await createTestServerWorkStore(f.db);
    const thread = await createTestServerThread(store, f.db, 'Image restart', 'conversation');
    const turn = await store.createServerTurn(thread.id, 'Prepare the authored image.', actor);
    const candidate = {
      artifactId: identity.authoredArtifactId,
      artifactVersion: 1 as const,
      contentDigest: identity.authoredContentDigest,
    };
    const image = { kind: 'reference' as const, pullPolicy: 'never' as const, ref: imageDigest };
    const first = f.effects.prepareImage({
      actor,
      workId: turn.id,
      authorize: () => true,
      candidate,
      image,
    });
    let firstError: unknown;
    void first.catch((error: unknown) => {
      firstError = error;
    });
    const sent = await vi.waitFor(
      async () => {
        if (firstError) throw firstError;
        const rows = inspectNativeImage(f.db, ({ sqlite }) =>
          sqlite
            .prepare("SELECT object_id FROM nanohost_desired_objects WHERE kind = 'image'")
            .all()
        );
        if (rows.length === 0) throw new Error('Acquisition not admitted.');
        const desired = await f.sync();
        const acquire = desired.objects.find(
          (entry) =>
            entry.kind === 'image' && entry.want === 'run' && entry.spec?.operation === 'acquire'
        );
        if (!acquire) throw new Error('Acquisition not delivered.');
        return acquire.id;
      },
      { timeout: 5000 }
    );
    await f.reopen();
    const redelivered = await f.sync([
      {
        id: sent,
        kind: 'image',
        phase: 'attempting',
        attempt: 1,
        step: 'pulling',
        startedAtMs: 1,
        deadlineMs: 60_000,
      },
    ]);
    expect(redelivered.objects).toContainEqual(
      expect.objectContaining({ id: sent, kind: 'image', want: 'run' })
    );
    const recovered = f.effects.recoverImageEffect({
      operation: 'image.acquire',
      candidate,
      image,
    });
    void recovered.catch(() => undefined);
    // Let recoverImageEffect complete its initial admitted reads before the next Sync mutates NanoHost.
    await nextTurn();
    const forgotten = await f.sync([
      {
        id: sent,
        kind: 'image',
        phase: 'succeeded',
        attempt: 1,
        result: { digest: imageDigest },
      },
    ]);
    expect(forgotten.objects).toContainEqual(
      expect.objectContaining({ id: sent, kind: 'image', want: 'forget' })
    );
    await expect(recovered).resolves.toMatchObject({ digest: imageDigest });
    expect(readSettlement(f.db, sent)).toMatchObject({
      operation: 'image.acquire',
      outcome: { kind: 'success', imageDigest },
    });
    expect((await f.sync()).objects).toEqual([]);
  }, 20000);

  it('commits intent before native image.acquire delivery and preserves receipt controls', async () => {
    const f = await preparationFixture();
    // Bind real caller provenance through Server history without creating a Workspace database.
    const actor: ExecutionStepControl['actor'] = { kind: 'user', id: ensureLocalUser(f.db) };
    const store = await createTestServerWorkStore(f.db);
    const thread = await createTestServerThread(
      store,
      f.db,
      'Administrative image preparation',
      'conversation'
    );
    const publicationTurn = await store.createServerTurn(
      thread.id,
      'Prepare the authored image.',
      actor
    );
    expect(getLocalUserId(f.db)).toBe(actor.id);
    expect(
      await (await createTestServerWorkStore(f.db)).getServerTurn(thread.id, publicationTurn.id)
    ).toMatchObject({
      id: publicationTurn.id,
      owner: { kind: 'server' },
      triggerActor: actor,
    });
    const input = {
      actor,
      workId: publicationTurn.id,
      authorize: () => true,
      candidate: {
        artifactId: identity.authoredArtifactId,
        artifactVersion: 1 as const,
        contentDigest: identity.authoredContentDigest,
      },
      image: { kind: 'reference' as const, pullPolicy: 'never' as const, ref: imageDigest },
    };
    await expect(f.effects.prepareImage({ ...input, authorize: () => false })).rejects.toThrow();
    expect((await f.sync()).objects).toEqual([]);
    expect(imageRows(f.db)).toEqual([]);
    // Core Storage (R4): the native journal FULL acknowledgement precedes desired-object delivery.
    f.db.sqlite.pragma('query_only = ON');
    const intentAck = await heldCommit(2, () => f.effects.prepareImage(input));
    const prepared = intentAck.result;
    expect(f.db.sqlite.prepare('SELECT state FROM control_execution_steps').all()).toEqual([
      { state: 'intent' },
    ]);
    expect(
      inspectNativeImage(f.db, ({ sqlite }) =>
        sqlite.prepare('SELECT object_id FROM nanohost_desired_objects').all()
      )
    ).toEqual([]);
    expect(intentAck.completed()).toBe(false);
    releaseCommit();
    const acquire = await vi.waitFor(
      async () => {
        const desired = await f.sync();
        const entry = desired.objects.find(
          (item) =>
            item.kind === 'image' && item.want === 'run' && item.spec?.operation === 'acquire'
        );
        expect(entry).toBeDefined();
        return entry!;
      },
      { timeout: 5000 }
    );
    expect(acquire.spec).toMatchObject({ operation: 'acquire', imageReference: imageDigest });
    expect(f.db.sqlite.inTransaction).toBe(false);
    expect(readSettlement(f.db, acquire.id)).toBeNull();
    // Read committed native rows at delivery, before the controlled Host returns any result.
    const intents = f.db.sqlite
      .prepare(
        `SELECT s.schema_version AS schemaVersion, s.state, r.definition_version AS definitionVersion,
                json_extract(s.control_json, '$.actor') AS actor,
                json_extract(s.control_json, '$.workId') AS workId, r.work_id AS rootWorkId
         FROM control_execution_steps s JOIN control_executions r ON r.id = s.execution_id
         WHERE json_extract(s.invocation_json, '$.carriage.operation') = 'image.acquire'
           AND json_extract(s.invocation_json, '$.carriage.requestId') = ?`
      )
      .all(acquire.id) as Array<{
      schemaVersion: number;
      state: string;
      definitionVersion: string;
      actor: string;
      workId: string;
      rootWorkId: string;
    }>;
    expect
      .soft(
        intents.map(({ actor: recordedActor, ...row }) => ({
          ...row,
          actor: JSON.parse(recordedActor),
        })),
        'Native image.acquire delivery requires its committed journal intent.'
      )
      .toStrictEqual([
        {
          schemaVersion: 1,
          state: 'intent',
          definitionVersion: 'core-image-acquire/v1',
          actor,
          workId: publicationTurn.id,
          rootWorkId: publicationTurn.id,
        },
      ]);
    const acquireStatus = {
      id: acquire.id,
      kind: 'image',
      phase: 'succeeded',
      attempt: 1,
      result: { digest: imageDigest },
    };
    f.db.sqlite.pragma('query_only = ON');
    const heldReceipt = f.holdNextNativeReceipt();
    const coreReceipt = await heldCommit(2, () => f.sync([acquireStatus]));
    expect(readSettlement(f.db, acquire.id)).toBeNull();
    releaseCommit();
    const receiptAck = await heldReceipt;
    expect(readSettlement(f.db, acquire.id)).toMatchObject({
      requestId: acquire.id,
      outcome: { kind: 'success', imageDigest },
    });
    expect(f.db.sqlite.prepare('SELECT state FROM control_execution_steps').all()).toEqual([
      { state: 'completed' },
    ]);
    expect(receiptAck.completed()).toBe(false);
    expect(coreReceipt.completed()).toBe(false);
    const desiredWhileHeld = inspectNativeImage(f.db, ({ sqlite }) =>
      (
        sqlite
          .prepare(
            "SELECT object_id AS id, kind, want, spec_json AS specJson FROM nanohost_desired_objects WHERE kind = 'image' ORDER BY object_id"
          )
          .all() as { id: string; kind: string; want: string; specJson: string }[]
      ).map(({ id, kind, want, specJson }) => ({
        id,
        kind,
        want,
        operation: (JSON.parse(specJson) as { operation?: string }).operation,
      }))
    );
    expect(
      desiredWhileHeld,
      'Held acquire receipt ACK must retain only the acquire object and publish no dependent inspect before ACK.'
    ).toEqual([{ id: acquire.id, kind: 'image', want: 'run', operation: 'acquire' }]);
    releaseCommit();
    const afterAcquire = await coreReceipt.result;
    expect(afterAcquire.objects).toContainEqual(
      expect.objectContaining({ id: acquire.id, kind: 'image', want: 'forget' })
    );
    const inspect = await vi.waitFor(
      async () => {
        const desired = await f.sync();
        const entry = desired.objects.find(
          (item) =>
            item.kind === 'image' && item.want === 'run' && item.spec?.operation === 'inspect'
        );
        expect(entry).toBeDefined();
        return entry!;
      },
      { timeout: 5000 }
    );
    expect(inspect.spec).toMatchObject({ operation: 'inspect', imageDigest });
    expect(f.db.sqlite.inTransaction).toBe(false);
    await f.sync([
      {
        id: inspect.id,
        kind: 'image',
        phase: 'succeeded',
        attempt: 1,
        result: {
          releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
          digest: imageDigest,
          platform: { architecture: 'amd64', os: 'linux' },
          storageLayout: {
            family: 'openkit-worker',
            version: '1',
            uid: 1000,
            gid: 1000,
            workingDirectory: '/tmp/openkit-bootstrap',
            targets: [{ target: '/workspace' }],
          },
        },
      },
    ]);
    await expect(prepared).resolves.toMatchObject({ imageDigest });
    const original = readSettlement(f.db, acquire.id);
    expect(original).toStrictEqual({
      requestId: acquire.id,
      operation: 'image.acquire',
      authoredArtifactId: identity.authoredArtifactId,
      authoredArtifactVersion: 1,
      authoredContentDigest: identity.authoredContentDigest,
      inputDigest: commandInputHash(input.image),
      outcome: { kind: 'success', imageDigest },
    });
    const originalJournalRows = {
      roots: f.db.sqlite.prepare('SELECT * FROM control_executions').all(),
      steps: f.db.sqlite.prepare('SELECT * FROM control_execution_steps').all(),
    };
    const originalRows = imageRows(f.db);
    expect(originalRows).toHaveLength(1);
    await f.sync([acquireStatus]);
    await expect(
      f.settlePreparedImage({ settlement: original!, target: f.target })
    ).resolves.toBeUndefined();
    await expect(
      f.settlePreparedImage({
        settlement: {
          ...original!,
          outcome: { kind: 'success', imageDigest: `sha256:${'e'.repeat(64)}` },
        },
        target: f.target,
      })
    ).rejects.toMatchObject({
      status: 409,
      message: 'Worker image settlement conflicts with its immutable result.',
    });
    expect(imageRows(f.db)).toStrictEqual(originalRows);
    expect({
      roots: f.db.sqlite.prepare('SELECT * FROM control_executions').all(),
      steps: f.db.sqlite.prepare('SELECT * FROM control_execution_steps').all(),
    }).toStrictEqual(originalJournalRows);
    await f.reopen();
    expect(readSettlement(f.db, acquire.id)).toStrictEqual(original);
    expect((await f.sync()).objects).toEqual([]);
    expect(imageRows(f.db)).toStrictEqual(originalRows);
    expect({
      roots: f.db.sqlite.prepare('SELECT * FROM control_executions').all(),
      steps: f.db.sqlite.prepare('SELECT * FROM control_execution_steps').all(),
    }).toStrictEqual(originalJournalRows);
    expect(
      readdirSync(f.root, { recursive: true })
        .filter((path) => String(path).endsWith('.sqlite'))
        .sort()
    ).toEqual(
      [
        join('server', 'db', 'core.sqlite'),
        relative(f.root, serverStoragePath(f.root, 'server-work')),
        relative(f.root, serverStoragePath(f.root, 'nanohost')),
      ].sort()
    );
  });
});

it('rolls back the entire image receipt and journal tuple after a real later journal fault', async () => {
  const f = await preparationFixture();
  const actor: ExecutionStepControl['actor'] = { kind: 'user', id: ensureLocalUser(f.db) };
  const store = await createTestServerWorkStore(f.db);
  const thread = await createTestServerThread(store, f.db, 'Image tuple rollback', 'conversation');
  const turn = await store.createServerTurn(thread.id, 'Prepare the authored image.', actor);
  const prepared = f.effects.prepareImage({
    actor,
    workId: turn.id,
    authorize: () => true,
    candidate: {
      artifactId: identity.authoredArtifactId,
      artifactVersion: 1,
      contentDigest: identity.authoredContentDigest,
    },
    image: { kind: 'reference', pullPolicy: 'never', ref: imageDigest },
  });
  let preparedError: unknown;
  void prepared.catch((error: unknown) => {
    preparedError = error;
  });
  const acquire = await vi.waitFor(async () => {
    if (preparedError) throw preparedError;
    const rows = inspectNativeImage(f.db, ({ sqlite }) =>
      sqlite.prepare("SELECT object_id FROM nanohost_desired_objects WHERE kind = 'image'").all()
    );
    expect(rows.length).toBeGreaterThan(0);
    const desired = await f.sync();
    const entry = desired.objects.find(
      (item) => item.kind === 'image' && item.want === 'run' && item.spec?.operation === 'acquire'
    );
    expect(entry).toBeDefined();
    return entry!;
  });
  const before = {
    roots: f.db.sqlite.prepare('SELECT * FROM control_executions').all(),
    steps: f.db.sqlite.prepare('SELECT * FROM control_execution_steps').all(),
  };
  expect(before.steps).toHaveLength(1);
  expect(before.steps[0]).toMatchObject({ state: 'intent' });
  // Deliberate post-setup fault; this trigger executes on the actual native connection.
  f.db.sqlite.exec(`CREATE TRIGGER reject_image_journal_settlement
    BEFORE UPDATE ON control_execution_steps
    BEGIN SELECT RAISE(ABORT, 'injected image journal settlement failure'); END`);
  f.db.sqlite.pragma('query_only = ON');
  await expect(
    f.sync([
      {
        id: acquire.id,
        kind: 'image',
        phase: 'succeeded',
        attempt: 1,
        result: { digest: imageDigest },
      },
    ])
  ).rejects.toMatchObject({
    code: 'recovery_required',
    status: 503,
    message: 'Worker image settlement persistence is deferred.',
  });
  expect(readSettlement(f.db, acquire.id)).toBeNull();
  expect({
    roots: f.db.sqlite.prepare('SELECT * FROM control_executions').all(),
    steps: f.db.sqlite.prepare('SELECT * FROM control_execution_steps').all(),
  }).toStrictEqual(before);
  await f.reopen();
  expect(readSettlement(f.db, acquire.id)).toBeNull();
  expect({
    roots: f.db.sqlite.prepare('SELECT * FROM control_executions').all(),
    steps: f.db.sqlite.prepare('SELECT * FROM control_execution_steps').all(),
  }).toStrictEqual(before);
});

it('refuses image intent after its queued current Core Epoch loses authority', async () => {
  const f = await preparationFixture();
  const actor: ExecutionStepControl['actor'] = { kind: 'user', id: ensureLocalUser(f.db) };
  const store = await createTestServerWorkStore(f.db);
  const thread = await createTestServerThread(
    store,
    f.db,
    'Queued image authority',
    'conversation'
  );
  const turn = await store.createServerTurn(thread.id, 'Prepare the authored image.', actor);
  const resume = await getControlStoreWorkerClient().pauseForDataRootBackup(
    `core:${f.db.sqlite.name}`
  );
  onTestFinished(resume);
  const prepared = f.effects.prepareImage({
    actor,
    workId: turn.id,
    authorize: () => true,
    candidate: {
      artifactId: identity.authoredArtifactId,
      artifactVersion: 1,
      contentDigest: identity.authoredContentDigest,
    },
    image: { kind: 'reference', pullPolicy: 'never', ref: imageDigest },
  });
  void prepared.catch(() => undefined);
  await nextTurn();
  try {
    // The existing native posting hold proves the command cannot already have decided SQL.
    expect(f.db.sqlite.prepare('SELECT * FROM control_executions').all()).toEqual([]);
    // Deliberate post-setup loss of current authority, never a fabricated successful record.
    await mutateAdmittedTestNanoHost(f.db, (sqlite) =>
      sqlite.exec(`UPDATE nanohost_runtime_targets
        SET ready = 0, fresh_empty = 0, physical_epoch = NULL`)
    );
    f.db.sqlite.pragma('query_only = ON');
  } finally {
    resume();
  }
  await expect(prepared).rejects.toThrow();
  expect(f.db.sqlite.prepare('SELECT * FROM control_executions').all()).toEqual([]);
  expect(f.db.sqlite.prepare('SELECT * FROM control_execution_steps').all()).toEqual([]);
  expect(imageRows(f.db)).toEqual([]);
  await f.reopen();
  expect(f.db.sqlite.prepare('SELECT * FROM control_executions').all()).toEqual([]);
  expect(f.db.sqlite.prepare('SELECT * FROM control_execution_steps').all()).toEqual([]);
});

function observeImageAdmission() {
  const journal = vi.spyOn(getControlStoreWorkerClient(), 'coreJournal');
  onTestFinished(() => {
    journal.mockRestore();
  });
  return async () => {
    const calls = journal.mock.calls.flatMap(([, input], index) =>
      input.kind === 'image-intent' ? [index] : []
    );
    expect(calls).toHaveLength(1);
    const outcome = await journal.mock.results[calls[0]!]!.value;
    journal.mockRestore();
    return outcome;
  };
}

function imageAdmissionRows(db: ReturnType<typeof openCoreDb>) {
  return {
    roots: db.sqlite.prepare('SELECT * FROM control_executions ORDER BY rowid').all(),
    steps: db.sqlite.prepare('SELECT * FROM control_execution_steps ORDER BY rowid').all(),
    desired: db.sqlite.prepare('SELECT * FROM host_desired_objects ORDER BY object_id').all(),
    receipts: db.sqlite.prepare('SELECT * FROM idempotency_requests ORDER BY receipt_seq').all(),
  };
}

async function coldImageFixture() {
  const f = await preparationFixture();
  const actor: ExecutionStepControl['actor'] = { kind: 'user', id: ensureLocalUser(f.db) };
  const store = await createTestServerWorkStore(f.db);
  const thread = await createTestServerThread(store, f.db, 'Cold image exclusion', 'conversation');
  const turn = await store.createServerTurn(thread.id, 'Prepare the authored image.', actor);
  const lateSettlement = {
    ...settlement,
    inputDigest: commandInputHash({ kind: 'reference', pullPolicy: 'never', ref: imageDigest }),
  };
  const request = {
    objectId: settlement.requestId,
    operation: 'image.acquire' as const,
    spec: { operation: 'acquire' as const, imageReference: imageDigest },
    settlementMeta: {
      operation: 'image.acquire' as const,
      ...identity,
      inputDigest: lateSettlement.inputDigest,
    },
    imageExecution: { actor, workId: turn.id },
  };
  return { f, lateSettlement, request };
}

it('answers an identical image admission after reopen with the original intent and no new effect', async () => {
  const { f, request } = await coldImageFixture();
  const first = observeImageAdmission();
  const admitted = await f.dispatch.objectExchange.admitImageObject(request);
  const original = await first();
  expect(original).toMatchObject({ disposition: 'product-committed', productWritten: true });
  const originalAdmission = JSON.parse(original.result!);
  expect(originalAdmission).toMatchObject({
    admission: 'fresh',
    stepState: 'intent',
    invocationJson: expect.any(String),
  });
  await f.reopen();
  const before = imageAdmissionRows(f.db);
  expect(before.steps).toMatchObject([{ state: 'intent' }]);
  expect(before.desired).toHaveLength(1);
  const repeated = observeImageAdmission();
  const replay = await f.dispatch.objectExchange.admitImageObject(request);
  const outcome = await repeated();
  expect(outcome).toMatchObject({
    disposition: 'exact-replay',
    productWritten: false,
    auditWritten: false,
    replyNotRetained: false,
  });
  expect(JSON.parse(outcome.result!)).toEqual({ ...originalAdmission, admission: 'replay' });
  expect(replay).toStrictEqual(admitted);
  expect(imageAdmissionRows(f.db)).toStrictEqual(before);
});

it('abandons a cold accepted image natively and preserves unknown bytes through late-result rollback and reopen', async () => {
  const { f, request, lateSettlement } = await coldImageFixture();
  const abort = new AbortController();
  onTestFinished(() => abort.abort());
  const delivered = f.dispatch.objectExchange.runImageObject({ ...request, signal: abort.signal });
  let deliveredError: unknown;
  void delivered.catch((error: unknown) => {
    deliveredError = error;
  });
  await vi.waitFor(
    async () => {
      if (deliveredError) throw deliveredError;
      const rows = f.db.sqlite
        .prepare("SELECT object_id FROM host_desired_objects WHERE kind = 'image'")
        .all();
      expect(rows.length).toBeGreaterThan(0);
      const desired = await f.sync();
      expect(desired.objects).toContainEqual(
        expect.objectContaining({ id: request.objectId, kind: 'image', want: 'run' })
      );
    },
    { timeout: 5000 }
  );
  abort.abort();
  await expect(delivered).rejects.toThrow();
  await f.reopen();
  const ref = readCoreImageAcquisitionRef(f.db, request.objectId);
  if (!ref || ref.execution.owner.kind !== 'server')
    throw new Error('Late receipt requires its original Core acquisition.');
  f.db.sqlite.pragma('query_only = ON');
  // Abandon the cold step natively so repeating admission is refused as result-only reconciliation.
  const unknownAck = await heldCommit(2, () =>
    publishCoreJournal(
      f.db,
      {
        kind: 'image-abandon',
        ref: {
          execution: { owner: { kind: 'server' }, executionId: ref.execution.executionId },
          stepId: ref.stepId,
        },
        accepted: true,
      },
      {
        originalKey: {
          kind: 'execution-step',
          scope: ref.execution.executionId,
          key: `${ref.execution.executionId}:${ref.stepId}:abandon`,
        },
      }
    )
  );
  expect(f.db.sqlite.prepare('SELECT state FROM control_execution_steps').all()).toEqual([
    { state: 'unknown' },
  ]);
  releaseCommit();
  await unknownAck.result;
  const roots = () => f.db.sqlite.prepare('SELECT * FROM control_executions').all();
  const steps = () =>
    f.db.sqlite.prepare('SELECT * FROM control_execution_steps ORDER BY ordinal').all();
  const originalRoots = roots();
  const originalSteps = steps();
  // Start cold with no piggyback acknowledgement pending from image-abandon.
  await f.reopen();
  expect(roots()).toStrictEqual(originalRoots);
  expect(steps()).toStrictEqual(originalSteps);
  f.db.sqlite.pragma('query_only = ON');
  const beforeRepeat = imageAdmissionRows(f.db);
  const repeated = observeImageAdmission();
  const repeat = f.dispatch.objectExchange.runImageObject(request);
  await expect(repeat).rejects.toMatchObject({
    name: 'NanoHostObjectExchangeError',
    status: 409,
    code: 'recovery_required',
  });
  const outcome = await repeated();
  expect(outcome).toMatchObject({
    disposition: 'exact-replay',
    productWritten: false,
    auditWritten: false,
    replyNotRetained: false,
  });
  expect(JSON.parse(outcome.result!)).toMatchObject({
    admission: 'replay',
    stepState: 'unknown',
    invocationJson: expect.any(String),
  });
  expect(imageAdmissionRows(f.db)).toStrictEqual(beforeRepeat);
  expect(roots()).toStrictEqual(originalRoots);
  expect(steps()).toStrictEqual(originalSteps);
  expect(readSettlement(f.db, settlement.requestId)).toBeNull();
  expect(originalRoots).toHaveLength(1);
  expect(originalRoots[0]).toMatchObject({ phase: 'closing' });
  const exclusion = (originalRoots[0] as { exclusion_refs_json: string }).exclusion_refs_json;
  expect(JSON.parse(exclusion).length).toBeGreaterThan(0);
  await f.reopen();
  expect(roots()).toStrictEqual(originalRoots);
  expect(steps()).toStrictEqual(originalSteps);
  // Fail the last local step after the native receipt and consumption intent were attempted.
  f.db.sqlite.exec(`CREATE TRIGGER reject_late_image_consumption
    BEFORE UPDATE ON control_execution_steps
    WHEN json_extract(NEW.control_json, '$.kind') = 'consume-receipt'
    BEGIN SELECT RAISE(ABORT, 'injected late image consumption failure'); END`);
  f.db.sqlite.pragma('query_only = ON');
  const syncResult = () =>
    f.sync([
      {
        id: request.objectId,
        kind: 'image',
        phase: 'succeeded',
        attempt: 1,
        result: { digest: imageDigest },
      },
    ]);
  await expect(syncResult()).rejects.toMatchObject({
    outcome: {
      driverCode: 'SQLITE_CONSTRAINT_TRIGGER',
      productWritten: false,
      auditWritten: false,
      stages: [{ disposition: 'proved-not-committed' }],
    },
  });
  expect(readSettlement(f.db, settlement.requestId)).toBeNull();
  expect(roots()).toStrictEqual(originalRoots);
  expect(steps()).toStrictEqual(originalSteps);
  await f.reopen();
  expect(readSettlement(f.db, settlement.requestId)).toBeNull();
  expect(roots()).toStrictEqual(originalRoots);
  expect(steps()).toStrictEqual(originalSteps);
  f.db.sqlite.exec('DROP TRIGGER reject_late_image_consumption');
  f.db.sqlite.pragma('query_only = ON');
  const heldLateReceipt = f.holdNextNativeReceipt();
  const lateResult = syncResult();
  const lateAck = await Promise.race([
    heldLateReceipt,
    lateResult.then(() => {
      throw new Error('Sync returned without holding the Native receipt.');
    }),
  ]);
  expect(readSettlement(f.db, settlement.requestId)).toStrictEqual(lateSettlement);
  expect(steps()[0]).toStrictEqual(originalSteps[0]);
  expect(roots()[0]).toMatchObject({ phase: 'closing', exclusion_refs_json: exclusion });
  expect(steps()).toHaveLength(2);
  expect(steps()[1]).toMatchObject({ state: 'completed' });
  expect(lateAck.completed()).toBe(false);
  releaseCommit();
  await lateResult;
  const lateRoots = roots();
  const lateSteps = steps();
  await syncResult();
  await f.reopen();
  expect(readSettlement(f.db, settlement.requestId)).toStrictEqual(lateSettlement);
  expect(roots()).toStrictEqual(lateRoots);
  expect(steps()).toStrictEqual(lateSteps);
});
