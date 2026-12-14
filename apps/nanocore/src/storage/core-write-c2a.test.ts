// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureLocalUser } from '../test-support/local-user.js';
import { controlStoreFor } from './control-store.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import {
  CONTROL_WORKER_VERSION,
  type CoreWriteTestSeamControlMessage,
  type CoreWriteTestSeamEventMessage,
  type CoreWriteWireBarrierMessage,
  type CoreWriteWireBarrierReplyMessage,
  isCoreWriteOriginalSlotWireMessage,
  isCoreWriteTestSeamControlMessage,
  isCoreWriteWireBarrierMessage,
  isCoreWriteWireCommandRequest,
} from './control-store-worker-protocol.js';
import { createCoreWriteReadWorkerState } from './core-write-c2a-read-worker.js';
import {
  createCommandDecisionCell,
  createMultiStageDecisionPlan,
  DECISION_CELL_BYTES,
  readDecisionWord,
  tryMainRevoke,
} from './core-write-decision-word.js';
import type { CaptureGeneration, OpeningGeneration } from './core-write-lifecycle.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import type {
  CoreWriteWireCommandEnvelope,
  CoreWriteWireReplyEnvelope,
} from './core-write-ports.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import { host } from './core-write-witness-host.fixture.js';
import { journal } from './core-write-witness-journal.fixture.js';
import { openCoreDb, openUserDb } from './db.js';
import { ensureLayout } from './fs-layout.js';
import { applyScopedMigrations, applyServerOwnerJournal } from './migrate.js';
import {
  readCurrentHostReadyFactsFromNative,
  type VerifiedReadOpening,
} from './nanohost-core-reads.js';
import {
  applyRuntimePolicyPublicationWithDecision,
  createNativeRuntimePolicyPublication,
} from './runtime-policy-publication.js';
import { nativeProductScope } from './workspace-file-records.js';

const tempDirs: string[] = [];
const activeWorkers: Worker[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function workerEntryUrl(): URL {
  return pathToFileURL(
    join(tmpdir(), 'nanocore-worker', 'dist', 'storage', 'control-store-worker.mjs')
  );
}

function spawnWriterWorker(hostIncarnation = `inc-${randomUUID().slice(0, 8)}`): {
  worker: Worker;
  hostIncarnation: string;
  nextMessage: <T>(predicate: (msg: unknown) => boolean, timeoutMs?: number) => Promise<T>;
} {
  const worker = new Worker(workerEntryUrl(), {
    workerData: { hostIndex: 0, hostIncarnation },
  });
  activeWorkers.push(worker);
  const queue: unknown[] = [];
  const waiters: Array<{
    predicate: (msg: unknown) => boolean;
    resolve: (msg: unknown) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  worker.on('message', (msg: unknown) => {
    const idx = waiters.findIndex((w) => w.predicate(msg));
    if (idx >= 0) {
      const [waiter] = waiters.splice(idx, 1);
      clearTimeout(waiter!.timer);
      waiter!.resolve(msg);
      return;
    }
    queue.push(msg);
  });

  const nextMessage = <T>(predicate: (msg: unknown) => boolean, timeoutMs = 5_000): Promise<T> => {
    const existingIdx = queue.findIndex(predicate);
    if (existingIdx >= 0) {
      return Promise.resolve(queue.splice(existingIdx, 1)[0] as T);
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.findIndex((w) => w.timer === timer);
        if (i >= 0) waiters.splice(i, 1);
        reject(new Error(`Timed out waiting for worker message after ${timeoutMs}ms.`));
      }, timeoutMs);
      waiters.push({
        predicate,
        resolve: (msg) => resolve(msg as T),
        reject,
        timer,
      });
    });
  };

  return { worker, hostIncarnation, nextMessage };
}

afterEach(async () => {
  while (activeWorkers.length > 0) {
    const w = activeWorkers.pop()!;
    await w.terminate().catch(() => {});
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Lane C2a — W4 decision word in ControlStore.commitWithDecisionWord', () => {
  const originalKey: CoreWriteOriginalKey = {
    kind: 'business-key',
    scope: 'core',
    key: 'test-row-1',
  };

  it('skips REVOKED cells with zero SQL work and seals NOT_COMMITTED', () => {
    const dir = makeTempDir('c2a-cs-revoked-');
    const sqlite = new Database(join(dir, 'test.sqlite'));
    sqlite.exec('CREATE TABLE items (id TEXT PRIMARY KEY)');
    const store = controlStoreFor(sqlite);
    const cell = createCommandDecisionCell();
    expect(tryMainRevoke(cell).revoked).toBe(true);

    let handlerRan = false;
    const res = store.commitWithDecisionWord({
      cell,
      deadline: deadlineFromTimeoutMs(5_000),
      stage: 'outer-core-sql',
      originalKey,
      apply: () => {
        handlerRan = true;
        return 'ok';
      },
    });
    expect(handlerRan).toBe(false);
    expect(res.reason).toBe('revoked');
    expect(res.provedNotStarted).toBe(true);
    expect(res.stageOutcome.disposition).toBe('proved-not-committed');
    expect(readDecisionWord(cell).state).toBe('NOT_COMMITTED');
    sqlite.close();
  });

  it('fails immediately with zero SQLite lock wait when deadline is already expired under an EXCLUSIVE lock', () => {
    const dir = makeTempDir('c2a-cs-expired-');
    const dbPath = join(dir, 'test.sqlite');
    const sqlite = new Database(dbPath);
    sqlite.exec('CREATE TABLE items (id TEXT PRIMARY KEY)');
    const store = controlStoreFor(sqlite);

    const locker = new Database(dbPath);
    locker.exec('BEGIN EXCLUSIVE');
    try {
      const cell = createCommandDecisionCell();
      const started = performance.now();
      const res = store.commitWithDecisionWord({
        cell,
        deadline: deadlineFromTimeoutMs(0),
        stage: 'outer-core-sql',
        originalKey,
        apply: (db) => db.prepare('INSERT INTO items VALUES (?)').run('never'),
      });
      const elapsed = performance.now() - started;
      expect(elapsed).toBeLessThan(50);
      expect(res.reason).toBe('expired');
      expect(res.provedNotStarted).toBe(true);
      expect(res.stageOutcome.disposition).toBe('proved-not-committed');
      expect(readDecisionWord(cell).state).toBe('NOT_COMMITTED');
    } finally {
      locker.exec('ROLLBACK');
      locker.close();
    }
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM items').get()).toEqual({ n: 0 });
    sqlite.close();
  });

  it('clamps SQLite lock wait to remaining budget under EXCLUSIVE lock and never commits after unlock', () => {
    const dir = makeTempDir('c2a-cs-clamp-');
    const dbPath = join(dir, 'test.sqlite');
    const sqlite = new Database(dbPath);
    sqlite.exec('CREATE TABLE items (id TEXT PRIMARY KEY)');
    const store = controlStoreFor(sqlite);

    const locker = new Database(dbPath);
    locker.exec('BEGIN EXCLUSIVE');
    try {
      const cell = createCommandDecisionCell();
      const started = performance.now();
      const res = store.commitWithDecisionWord({
        cell,
        deadline: deadlineFromTimeoutMs(35),
        stage: 'outer-core-sql',
        originalKey,
        apply: (db) => db.prepare('INSERT INTO items VALUES (?)').run('never'),
      });
      const elapsed = performance.now() - started;
      expect(elapsed).toBeLessThan(250);
      expect(['expired', 'busy-before-start']).toContain(res.reason);
      expect(res.provedNotStarted).toBe(true);
      expect(res.stageOutcome.disposition).toBe('proved-not-committed');
      expect(readDecisionWord(cell).state).toBe('NOT_COMMITTED');
    } finally {
      locker.exec('ROLLBACK');
      locker.close();
    }
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM items').get()).toEqual({ n: 0 });
    sqlite.close();
  });

  it('honors revoke at after-lock-before-handler, before-deciding-cas, and post-DECIDING authority recheck', () => {
    const dir = makeTempDir('c2a-cs-cutpoints-');
    const sqlite = new Database(join(dir, 'test.sqlite'));
    sqlite.exec('CREATE TABLE items (id TEXT PRIMARY KEY)');
    const store = controlStoreFor(sqlite);

    // 1. Revoke at after-lock-before-handler -> handler never executes.
    const cell1 = createCommandDecisionCell();
    let ran1 = false;
    const res1 = store.commitWithDecisionWord({
      cell: cell1,
      deadline: deadlineFromTimeoutMs(5_000),
      stage: 'outer-core-sql',
      originalKey,
      onCutpoint: (cp) => {
        if (cp === 'after-lock-before-handler') tryMainRevoke(cell1);
      },
      apply: () => {
        ran1 = true;
        return 'nope';
      },
    });
    expect(ran1).toBe(false);
    expect(res1.reason).toBe('revoked');
    expect(res1.provedNotStarted).toBe(true);
    expect(readDecisionWord(cell1).state).toBe('NOT_COMMITTED');

    // 2. Revoke at before-deciding-cas -> rolls back SQL insert.
    const cell2 = createCommandDecisionCell();
    const res2 = store.commitWithDecisionWord({
      cell: cell2,
      deadline: deadlineFromTimeoutMs(5_000),
      stage: 'outer-core-sql',
      originalKey,
      onCutpoint: (cp) => {
        if (cp === 'before-deciding-cas') tryMainRevoke(cell2);
      },
      apply: (db) => db.prepare('INSERT INTO items VALUES (?)').run('rolled-back'),
    });
    expect(res2.reason).toBe('revoked');
    expect(res2.stageOutcome.disposition).toBe('proved-not-committed');
    expect(readDecisionWord(cell2).state).toBe('NOT_COMMITTED');

    // 3. Authority revoked after DECIDING -> rolls back and seals DECIDING -> NOT_COMMITTED.
    const cell3 = createCommandDecisionCell();
    const res3 = store.commitWithDecisionWord({
      cell: cell3,
      deadline: deadlineFromTimeoutMs(5_000),
      stage: 'outer-core-sql',
      originalKey,
      recheckStillRevocableAuthority: () => false,
      apply: (db) => db.prepare('INSERT INTO items VALUES (?)').run('authority-revoked'),
    });
    expect(res3.reason).toBe('authority-revoked');
    expect(res3.stageOutcome.disposition).toBe('proved-not-committed');
    expect(readDecisionWord(cell3).state).toBe('NOT_COMMITTED');

    // 4. Verified W10 no-write rolls back empty tx cleanly and seals NOT_COMMITTED.
    const cell4 = createCommandDecisionCell();
    const res4 = store.commitWithDecisionWord({
      cell: cell4,
      deadline: deadlineFromTimeoutMs(5_000),
      stage: 'outer-core-sql',
      originalKey,
      isVerifiedNoWrite: () => true,
      apply: (db) => db.prepare('SELECT COUNT(*) AS n FROM items').get(),
    });
    expect(res4.reason).toBe('no-write-verified');
    expect(res4.value).toEqual({ n: 0 });
    expect(readDecisionWord(cell4).state).toBe('NOT_COMMITTED');

    // 5. Normal commit seals DECIDING -> COMMITTED.
    const cell5 = createCommandDecisionCell();
    const res5 = store.commitWithDecisionWord({
      cell: cell5,
      deadline: deadlineFromTimeoutMs(5_000),
      stage: 'outer-core-sql',
      originalKey,
      apply: (db) => {
        db.prepare('INSERT INTO items VALUES (?)').run('committed-row');
        return 'committed-row';
      },
    });
    expect(res5.reason).toBe('committed');
    expect(res5.stageOutcome.disposition).toBe('committed');
    expect(readDecisionWord(cell5).state).toBe('COMMITTED');
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM items').get()).toEqual({ n: 1 });
    sqlite.close();
  });
});

describe('Lane C2a — Multi-stage Vault tenant & Policy publication gates (D1-W4)', () => {
  it('closes revoke window before vault-tenant-sql COMMIT and preserves committed tenant stage if outer is revoked', async () => {
    const dataRoot = makeTempDir('c2a-vault-stage-');
    ensureLayout(dataRoot);
    const coreDb = openCoreDb(dataRoot);
    applyScopedMigrations(coreDb);
    const userId = ensureLocalUser(coreDb);
    const userDb = openUserDb(dataRoot, userId);
    applyScopedMigrations(userDb);
    const userDbPath = userDb.sqlite.name;
    userDb.sqlite.close();
    const corePath = coreDb.sqlite.name;
    coreDb.sqlite.close();

    const scope = nativeProductScope(dataRoot, { kind: 'server' });
    const dbKey = `core:${scope.path}`;
    const { worker, hostIncarnation, nextMessage } = spawnWriterWorker();

    worker.postMessage({
      kind: 'core-write-barrier',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      barrier: {
        commandClass: 'lifecycle-barrier',
        barrierKind: 'open',
        barrierId: 'vault-open-1',
        databaseKey: dbKey,
        openingGeneration: 1 as OpeningGeneration,
        crossPortOrder: { barrierEpoch: 0 },
        deadline: deadlineFromTimeoutMs(5_000),
        decisionCell: createCommandDecisionCell(),
        hostIndex: 0,
        openInput: {
          database: dbKey,
          operation: 'open',
          path: corePath,
          create: false,
          initialize: 'core',
          dataRoot,
          productOwner: scope.owner,
          contentMount: scope.contentMount,
        },
        readOnlyProbeOnRefusal: false,
        forbidSyntheticReplacement: true,
      },
    } satisfies CoreWriteWireBarrierMessage);
    const openReply = await nextMessage<CoreWriteWireBarrierReplyMessage>(
      (m) => (m as CoreWriteWireBarrierReplyMessage)?.reply?.barrierId === 'vault-open-1'
    );
    expect(openReply.reply.ok).toBe(true);

    const refId1 = 'vault_00000000-0000-7000-8000-000000000101';
    const refId2 = 'vault_00000000-0000-7000-8000-000000000102';
    const now = '2026-12-14T00:00:00.000Z';

    // 1. Pre-commit revoke on vault-tenant-sql blocks tenant write cleanly.
    const plan1 = createMultiStageDecisionPlan(['vault-tenant-sql', 'outer-core-sql']);
    tryMainRevoke(plan1.stages[0]!.cell);
    worker.postMessage({
      kind: 'core-write-command',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      id: 101,
      operation: 'vault',
      portKind: 'ordinary',
      crossPortOrder: { causalLaneKey: 'vault-lane', barrierEpoch: 0 },
      originalKey: { kind: 'business-key', scope: 'core', key: refId1 },
      inputDigest: 'sha256:vault-1',
      expectedTenure: null,
      deadline: deadlineFromTimeoutMs(5_000),
      decisionCell: plan1.stages[1]!.cell,
      stagePlan: plan1,
      command: {
        database: dbKey,
        operation: 'vault',
        input: {
          kind: 'reference-create',
          record: {
            referenceId: refId1,
            ownerScope: 'user',
            userId,
            displayName: 'Revoked before tenant commit',
            secretKind: 'provider-api-key',
            backendKind: 'encrypted-file',
            now,
          },
        },
      },
    } satisfies CoreWriteWireCommandEnvelope<'vault'>);
    const reply1 = await nextMessage<CoreWriteWireReplyEnvelope>(
      (m) =>
        (m as CoreWriteWireReplyEnvelope)?.kind === 'core-write-reply' &&
        (m as CoreWriteWireReplyEnvelope).id === 101
    );
    expect(reply1.reply.status).toBe('error');
    expect(readDecisionWord(plan1.stages[0]!.cell).state).toBe('NOT_COMMITTED');
    expect(
      reply1.ack.stages.some(
        (s) => s.stage === 'vault-tenant-sql' && s.disposition === 'proved-not-committed'
      )
    ).toBe(true);

    const checkUser1 = new Database(userDbPath, { readonly: true });
    expect(
      checkUser1
        .prepare('SELECT COUNT(*) AS n FROM vault_references WHERE reference_id = ?')
        .get(refId1)
    ).toEqual({ n: 0 });
    checkUser1.close();

    // 2. Arm pause at after-tenant-commit-before-outer-commit, revoke outer-core-sql while paused,
    //    then release: tenant stage stays committed and ack records committed tenant stage!
    const gateBuffer = new SharedArrayBuffer(4);
    const gateView = new Int32Array(gateBuffer);
    worker.postMessage({
      kind: 'core-write-test-seam',
      protocolVersion: CONTROL_WORKER_VERSION,
      action: 'arm-pause',
      handleId: 'vault-after-tenant',
      cutpoint: 'after-tenant-commit-before-outer-commit',
      gateBuffer,
      operation: 'vault',
    } satisfies CoreWriteTestSeamControlMessage);

    const plan2 = createMultiStageDecisionPlan(['vault-tenant-sql', 'outer-core-sql']);
    worker.postMessage({
      kind: 'core-write-command',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      id: 102,
      operation: 'vault',
      portKind: 'ordinary',
      crossPortOrder: { causalLaneKey: 'vault-lane', barrierEpoch: 0 },
      originalKey: { kind: 'business-key', scope: 'core', key: refId2 },
      inputDigest: 'sha256:vault-2',
      expectedTenure: null,
      deadline: deadlineFromTimeoutMs(5_000),
      decisionCell: plan2.stages[1]!.cell,
      stagePlan: plan2,
      command: {
        database: dbKey,
        operation: 'vault',
        input: {
          kind: 'reference-create',
          record: {
            referenceId: refId2,
            ownerScope: 'user',
            userId,
            displayName: 'Committed tenant before outer revoke',
            secretKind: 'provider-api-key',
            backendKind: 'encrypted-file',
            now,
          },
        },
      },
    } satisfies CoreWriteWireCommandEnvelope<'vault'>);

    const pausedEvt = await nextMessage<CoreWriteTestSeamEventMessage>(
      (m) =>
        (m as CoreWriteTestSeamEventMessage)?.kind === 'core-write-test-seam-event' &&
        (m as CoreWriteTestSeamEventMessage).handleId === 'vault-after-tenant'
    );
    expect(pausedEvt.event).toBe('pause-reached');
    if (pausedEvt.event === 'pause-reached') {
      expect(pausedEvt.observation.cutpoint).toBe('after-tenant-commit-before-outer-commit');
    }
    expect(readDecisionWord(plan2.stages[0]!.cell).state).toBe('COMMITTED');

    // Revoke outer-core-sql while paused between tenant commit and outer Core commit.
    expect(tryMainRevoke(plan2.stages[1]!.cell).revoked).toBe(true);
    Atomics.store(gateView, 0, 1);
    Atomics.notify(gateView, 0, 1);

    const reply2 = await nextMessage<CoreWriteWireReplyEnvelope>(
      (m) =>
        (m as CoreWriteWireReplyEnvelope)?.kind === 'core-write-reply' &&
        (m as CoreWriteWireReplyEnvelope).id === 102
    );
    expect(reply2.ack.stages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stage: 'vault-tenant-sql', disposition: 'committed' }),
      ])
    );
    expect(reply2.outcome?.kind).not.toBe('not-committed');

    const checkUser2 = new Database(userDbPath, { readonly: true });
    expect(
      checkUser2
        .prepare('SELECT COUNT(*) AS n FROM vault_references WHERE reference_id = ?')
        .get(refId2)
    ).toEqual({ n: 1 });
    checkUser2.close();
  });

  it('gates Policy publication state transitions under W4 decision word', () => {
    const state = createNativeRuntimePolicyPublication();
    const publisherId = randomUUID();
    const transitionId = randomUUID();
    const key: CoreWriteOriginalKey = { kind: 'business-key', scope: 'core', key: 'policy-1' };

    // Revoked close does not mutate in-memory state.
    const revokedCell = createCommandDecisionCell();
    tryMainRevoke(revokedCell);
    const res1 = applyRuntimePolicyPublicationWithDecision(
      state,
      {
        kind: 'close',
        openingId: state.openingId,
        publisherId,
        transitionId,
        expectedTransitionId: null,
      },
      { cell: revokedCell, deadline: deadlineFromTimeoutMs(5_000), originalKey: key }
    );
    expect(res1.ok).toBe(false);
    expect(state.state).toBe('unavailable');
    expect(readDecisionWord(revokedCell).state).toBe('NOT_COMMITTED');

    // Valid close commits and mutates state.
    const okCell = createCommandDecisionCell();
    const res2 = applyRuntimePolicyPublicationWithDecision(
      state,
      {
        kind: 'close',
        openingId: state.openingId,
        publisherId,
        transitionId,
        expectedTransitionId: null,
      },
      { cell: okCell, deadline: deadlineFromTimeoutMs(5_000), originalKey: key }
    );
    expect(res2.ok).toBe(true);
    if (res2.ok) {
      expect(res2.mutated).toBe(true);
      expect(res2.stageOutcome.disposition).toBe('committed');
    }
    expect(state.state).toBe('closed');
    expect(readDecisionWord(okCell).state).toBe('COMMITTED');

    // Read-only inspect does not mutate state and seals NOT_COMMITTED.
    const inspectCell = createCommandDecisionCell();
    const res3 = applyRuntimePolicyPublicationWithDecision(
      state,
      { kind: 'inspect' },
      { cell: inspectCell, deadline: deadlineFromTimeoutMs(5_000), originalKey: key }
    );
    expect(res3.ok).toBe(true);
    if (res3.ok) {
      expect(res3.mutated).toBe(false);
      expect(res3.result.state).toBe('closed');
    }
    expect(readDecisionWord(inspectCell).state).toBe('NOT_COMMITTED');
  });
});

describe('Lane C2a — W6 bounded off-Main snapshot reads, W5 Ready reader, and W8 readback', () => {
  it('completes bounded snapshot reads & capture-gate [] while an external IMMEDIATE write lock is held', async () => {
    const dataRoot = makeTempDir('c2a-reads-');
    ensureLayout(dataRoot);
    const coreDb = openCoreDb(dataRoot);
    applyScopedMigrations(coreDb);
    const corePath = coreDb.sqlite.name;
    const coreStat = statSync(corePath);

    // Seed a desired object in Core directly via SQL (test fixture setup).
    const spec = { imageRef: 'alpine:3.20', pullPolicy: 'if_not_present' };
    const specJson = JSON.stringify(spec);
    const specDigest = sha256CanonicalJson(spec);
    const now = new Date().toISOString();
    coreDb.sqlite
      .prepare(
        `INSERT INTO host_desired_revisions (target_id, revision, updated_at, schema_version)
         VALUES (?, 1, ?, 1)`
      )
      .run('target_1', now);
    coreDb.sqlite
      .prepare(
        `INSERT INTO host_desired_objects
         (target_id, object_id, kind, want, spec_json, spec_digest, desired_revision, ever_contacted, created_at, updated_at, schema_version)
         VALUES (?, ?, 'image', 'run', ?, ?, 1, 0, ?, ?, 1)`
      )
      .run('target_1', 'obj_1', specJson, specDigest, now, now);

    // Provision a NanoHost Native extension DB.
    const nativeDir = join(dataRoot, 'server', 'extensions', 'nanohost');
    mkdirSync(nativeDir, { recursive: true });
    const nativePath = join(nativeDir, 'state.sqlite');
    const nativeDb = new Database(nativePath);
    applyServerOwnerJournal(nativeDb, 'nanohost', () => new Database(':memory:'));
    const nativeStat = statSync(nativePath);

    const readWorker = createCoreWriteReadWorkerState(4);
    const coreOpening: VerifiedReadOpening = {
      databaseKey: 'core',
      path: corePath,
      identity: `${coreStat.dev}:${coreStat.ino}`,
      openingGeneration: 1 as OpeningGeneration,
      dataRoot,
    };
    const nativeOpening: VerifiedReadOpening = {
      databaseKey: 'nanohost',
      path: nativePath,
      identity: `${nativeStat.dev}:${nativeStat.ino}`,
      openingGeneration: 2 as OpeningGeneration,
      dataRoot,
    };
    readWorker.handleMessage({ kind: 'read-register-opening', id: 1, opening: coreOpening });
    readWorker.handleMessage({ kind: 'read-register-opening', id: 2, opening: nativeOpening });

    // Hold a real SQLite IMMEDIATE write lock on BOTH databases to simulate blocked writers!
    coreDb.sqlite.exec('BEGIN IMMEDIATE');
    nativeDb.exec('BEGIN IMMEDIATE');
    try {
      const desiredReply = readWorker.handleMessage({
        kind: 'read-snapshot',
        id: 3,
        request: {
          commandClass: 'read',
          databaseKey: 'core',
          expectedOpeningGeneration: 1 as OpeningGeneration,
          queryName: 'nanohost.desired-object',
          params: { targetId: 'target_1', objectKey: 'obj_1' },
          deadline: deadlineFromTimeoutMs(2_000),
        },
      });
      expect(desiredReply.kind).toBe('read-snapshot-reply');
      if (desiredReply.kind === 'read-snapshot-reply') {
        expect(desiredReply.result.state).toBe('value');
      }

      // Capture-gate with no resident and no hint returns [] even while Native writer lock is held!
      const captureReply = readWorker.handleMessage({
        kind: 'read-capture-gate',
        id: 4,
        request: {
          commandClass: 'read',
          databaseKey: 'nanohost',
          expectedOpeningGeneration: 2 as OpeningGeneration,
          input: { sandboxBindingRef: 'sbx_absent' },
          deadline: deadlineFromTimeoutMs(2_000),
        },
      });
      expect(captureReply.kind).toBe('read-capture-gate-reply');
      if (captureReply.kind === 'read-capture-gate-reply') {
        expect(captureReply.result.state).toBe('value');
        if (captureReply.result.state === 'value') {
          expect(captureReply.result.value).toEqual([]);
        }
      }

      // Opening generation mismatch -> typed unavailable('opening-mismatch').
      const mismatchReply = readWorker.handleMessage({
        kind: 'read-snapshot',
        id: 5,
        request: {
          commandClass: 'read',
          databaseKey: 'core',
          expectedOpeningGeneration: 99 as OpeningGeneration,
          queryName: 'nanohost.desired-set',
          params: { targetId: 'target_1' },
          deadline: deadlineFromTimeoutMs(2_000),
        },
      });
      if (mismatchReply.kind === 'read-snapshot-reply') {
        expect(mismatchReply.result).toMatchObject({
          state: 'unavailable',
          kind: 'opening-mismatch',
        });
      }

      // Expired deadline -> typed unavailable('busy-timeout') with zero wait.
      const expiredReply = readWorker.handleMessage({
        kind: 'read-snapshot',
        id: 6,
        request: {
          commandClass: 'read',
          databaseKey: 'core',
          expectedOpeningGeneration: 1 as OpeningGeneration,
          queryName: 'nanohost.desired-set',
          params: { targetId: 'target_1' },
          deadline: deadlineFromTimeoutMs(0),
        },
      });
      if (expiredReply.kind === 'read-snapshot-reply') {
        expect(expiredReply.result).toMatchObject({
          state: 'unavailable',
          kind: 'busy-timeout',
        });
      }
    } finally {
      coreDb.sqlite.exec('ROLLBACK');
      nativeDb.exec('ROLLBACK');
    }

    // W5 Ready reader returns null on empty target table.
    expect(readCurrentHostReadyFactsFromNative(nativeDb)).toBeNull();

    coreDb.sqlite.close();
    nativeDb.close();

    // W8 uses the actual posted command digest, not the projection's spec digest.
    const owner = await host();
    const f = journal(owner);
    const wire = f.observePosts();
    const id = 'c2a-readback';
    expect(await f.submit(id)).toMatchObject({ ok: true });
    const [post] = wire.posted(id);
    expect(post).toBeDefined();
    const client = getControlStoreWorkerClient();
    const originalKey = f.target(id).originalKey;
    const read = (inputDigest = post!.inputDigest) =>
      client.reconciler.readbackByOriginalKey({
        databaseKey: f.database,
        originalKey,
        inputDigest,
      });
    expect(await read()).toMatchObject({
      kind: 'committed',
      originalKey,
      inputDigest: post!.inputDigest,
    });
    expect(await read(sha256CanonicalJson({ imageRef: 'different:1' }))).toMatchObject({
      kind: 'input-conflict',
      originalKey,
    });
    const rows = () =>
      owner.core.sqlite
        .prepare(
          "SELECT count(*) FROM idempotency_requests WHERE command_name='core-write.receipt' AND request_id=? AND input_hash=?"
        )
        .pluck()
        .get(id, post!.inputDigest);
    expect(rows()).toBe(1);
    await client.transition(f.database, {
      kind: 'command-receipt',
      stage: 'maintenance',
      scope: { coreId: 'server' },
      referenceTime: new Date(Date.now() + 90 * 86400000).toISOString(),
    });
    expect(rows()).toBe(0);
    expect(await read()).toMatchObject({
      kind: 'still-unknown',
      originalKey,
      reason: 'pruned-history',
    });
  });
});

describe('Lane C2a — W12 protocol v101 validation', () => {
  it('enforces CONTROL_WORKER_VERSION=101 and rejects unaddressable decision cells and stale versions', () => {
    expect(CONTROL_WORKER_VERSION).toBe(101);
    const cell = createCommandDecisionCell();
    const validEnvelope: CoreWriteWireCommandEnvelope<'write'> = {
      kind: 'core-write-command',
      protocolVersion: 101,
      hostIncarnation: 'inc-1',
      id: 1,
      operation: 'write',
      portKind: 'ordinary',
      crossPortOrder: { causalLaneKey: 'lane-1', barrierEpoch: 0 },
      originalKey: { kind: 'business-key', scope: 'db', key: 'k1' },
      inputDigest: 'sha256:abc',
      expectedTenure: null,
      deadline: deadlineFromTimeoutMs(5_000),
      decisionCell: cell,
      stagePlan: null,
      command: {
        database: 'db',
        operation: 'write',
        statements: [{ sql: 'SELECT 1', parameters: [], mode: 'get' }],
      },
    };
    expect(isCoreWriteWireCommandRequest(validEnvelope, false)).toBe(true);
    expect(isCoreWriteWireCommandRequest({ ...validEnvelope, protocolVersion: 100 }, false)).toBe(
      false
    );
    expect(isCoreWriteWireCommandRequest({ ...validEnvelope, protocolVersion: 99 }, false)).toBe(
      false
    );
    expect(isCoreWriteWireCommandRequest(validEnvelope, true)).toBe(false);
    // Unaddressable decision cell index past buffer length (C0 R4 A20).
    expect(
      isCoreWriteWireCommandRequest(
        {
          ...validEnvelope,
          decisionCell: {
            buffer: new SharedArrayBuffer(DECISION_CELL_BYTES),
            index: 1,
            generation: 1n,
          },
        },
        false
      )
    ).toBe(false);

    const barrierMsg: CoreWriteWireBarrierMessage = {
      kind: 'core-write-barrier',
      protocolVersion: 101,
      hostIncarnation: 'inc-1',
      barrier: {
        commandClass: 'lifecycle-barrier',
        barrierKind: 'checkpoint',
        barrierId: 'b-1',
        databaseKey: 'db',
        openingGeneration: 1 as OpeningGeneration,
        crossPortOrder: { barrierEpoch: 1 },
        deadline: deadlineFromTimeoutMs(5_000),
        decisionCell: createCommandDecisionCell(),
        mode: 'PASSIVE',
      },
    };
    expect(isCoreWriteWireBarrierMessage(barrierMsg)).toBe(true);
    expect(
      isCoreWriteOriginalSlotWireMessage({
        kind: 'core-write-original-slot',
        protocolVersion: 101,
        hostIncarnation: 'inc-1',
        message: { slotKind: 'forecast-decision', id: 1, database: 'db', decision: 'admitted' },
      })
    ).toBe(true);
    expect(
      isCoreWriteTestSeamControlMessage({
        kind: 'core-write-test-seam',
        protocolVersion: 101,
        action: 'arm-pause',
        handleId: 'h-1',
        cutpoint: 'before-dequeue',
        gateBuffer: new SharedArrayBuffer(4),
      })
    ).toBe(true);
  });
});

describe('Lane C2a — Real control-store-worker thread (v101 envelopes, barriers, seams, W9)', () => {
  it('executes v101 open barrier, write envelope, backup-pause/resume, capture-cut, checkpoint, reclaim, and close', async () => {
    const dir = makeTempDir('c2a-worker-barriers-');
    const dbPath = join(dir, 'work.sqlite');
    const { worker, hostIncarnation, nextMessage } = spawnWriterWorker();

    // 1. Open barrier.
    const openBarrier: CoreWriteWireBarrierMessage = {
      kind: 'core-write-barrier',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      barrier: {
        commandClass: 'lifecycle-barrier',
        barrierKind: 'open',
        barrierId: 'open-1',
        databaseKey: 'work',
        openingGeneration: 1 as OpeningGeneration,
        crossPortOrder: { barrierEpoch: 0 },
        deadline: deadlineFromTimeoutMs(5_000),
        decisionCell: createCommandDecisionCell(),
        hostIndex: 0,
        openInput: { database: 'work', operation: 'open', path: dbPath, create: true },
        readOnlyProbeOnRefusal: false,
        forbidSyntheticReplacement: true,
      },
    };
    worker.postMessage(openBarrier);
    const openReply = await nextMessage<CoreWriteWireBarrierReplyMessage>(
      (m) => (m as CoreWriteWireBarrierReplyMessage)?.kind === 'core-write-barrier-reply'
    );
    expect(openReply.reply.ok).toBe(true);

    // 2. v101 write envelope creates table + inserts row.
    const writeCell = createCommandDecisionCell();
    const writeEnv: CoreWriteWireCommandEnvelope<'write'> = {
      kind: 'core-write-command',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      id: 10,
      operation: 'write',
      portKind: 'ordinary',
      crossPortOrder: { causalLaneKey: 'lane-a', barrierEpoch: 0 },
      originalKey: { kind: 'business-key', scope: 'work', key: 'init-1' },
      inputDigest: 'sha256:init',
      expectedTenure: null,
      deadline: deadlineFromTimeoutMs(5_000),
      decisionCell: writeCell,
      stagePlan: null,
      command: {
        database: 'work',
        operation: 'write',
        statements: [
          { sql: 'CREATE TABLE rows (id TEXT PRIMARY KEY)', parameters: [], mode: 'run' },
          { sql: 'INSERT INTO rows VALUES (?)', parameters: ['r1'], mode: 'run' },
        ],
      },
    };
    worker.postMessage(writeEnv);
    const writeReply = await nextMessage<CoreWriteWireReplyEnvelope>(
      (m) => (m as CoreWriteWireReplyEnvelope)?.kind === 'core-write-reply'
    );
    expect(writeReply.reply.status).toBe('ok');
    expect(writeReply.ack.decisionState).toBe('COMMITTED');
    expect(writeReply.ack.productWritten).toBe(true);
    expect(writeReply.ack.auditWritten).toBe(false);
    expect(readDecisionWord(writeCell).state).toBe('COMMITTED');

    // 3. backup-pause holds a queued write; wrong pauseTokenId fails generation-mismatch; right token resumes.
    worker.postMessage({
      kind: 'core-write-barrier',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      barrier: {
        commandClass: 'lifecycle-barrier',
        barrierKind: 'backup-pause',
        barrierId: 'bp-1',
        databaseKey: 'work',
        openingGeneration: 1 as OpeningGeneration,
        crossPortOrder: { barrierEpoch: 1 },
        deadline: deadlineFromTimeoutMs(5_000),
        decisionCell: createCommandDecisionCell(),
        rootScope: dir,
        pauseTokenId: 'tok-1',
      },
    } satisfies CoreWriteWireBarrierMessage);
    const pauseReply = await nextMessage<CoreWriteWireBarrierReplyMessage>(
      (m) => (m as CoreWriteWireBarrierReplyMessage)?.reply?.barrierId === 'bp-1'
    );
    expect(pauseReply.reply.ok).toBe(true);

    // Enqueue a write behind the pause.
    const queuedCell = createCommandDecisionCell();
    worker.postMessage({
      ...writeEnv,
      id: 11,
      originalKey: { kind: 'business-key', scope: 'work', key: 'r2' },
      decisionCell: queuedCell,
      command: {
        database: 'work',
        operation: 'write',
        statements: [{ sql: 'INSERT INTO rows VALUES (?)', parameters: ['r2'], mode: 'run' }],
      },
    } satisfies CoreWriteWireCommandEnvelope<'write'>);

    // Wrong pauseTokenId -> generation-mismatch.
    worker.postMessage({
      kind: 'core-write-barrier',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      barrier: {
        commandClass: 'lifecycle-barrier',
        barrierKind: 'backup-resume',
        barrierId: 'br-wrong',
        databaseKey: 'work',
        openingGeneration: 1 as OpeningGeneration,
        crossPortOrder: { barrierEpoch: 2 },
        deadline: deadlineFromTimeoutMs(5_000),
        decisionCell: createCommandDecisionCell(),
        rootScope: dir,
        pauseTokenId: 'tok-wrong',
        reason: 'completed',
      },
    } satisfies CoreWriteWireBarrierMessage);
    const wrongResume = await nextMessage<CoreWriteWireBarrierReplyMessage>(
      (m) => (m as CoreWriteWireBarrierReplyMessage)?.reply?.barrierId === 'br-wrong'
    );
    expect(wrongResume.reply.ok).toBe(false);
    if (!wrongResume.reply.ok) {
      expect(wrongResume.reply.code).toBe('generation-mismatch');
    }
    // Queued write still has not committed while paused.
    expect(readDecisionWord(queuedCell).state).toBe('OPEN');

    // Exact pauseTokenId resumes and queued write commits.
    worker.postMessage({
      kind: 'core-write-barrier',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      barrier: {
        commandClass: 'lifecycle-barrier',
        barrierKind: 'backup-resume',
        barrierId: 'br-ok',
        databaseKey: 'work',
        openingGeneration: 1 as OpeningGeneration,
        crossPortOrder: { barrierEpoch: 2 },
        deadline: deadlineFromTimeoutMs(5_000),
        decisionCell: createCommandDecisionCell(),
        rootScope: dir,
        pauseTokenId: 'tok-1',
        reason: 'completed',
      },
    } satisfies CoreWriteWireBarrierMessage);
    const okResume = await nextMessage<CoreWriteWireBarrierReplyMessage>(
      (m) => (m as CoreWriteWireBarrierReplyMessage)?.reply?.barrierId === 'br-ok'
    );
    expect(okResume.reply.ok).toBe(true);
    const queuedReply = await nextMessage<CoreWriteWireReplyEnvelope>(
      (m) => (m as CoreWriteWireReplyEnvelope)?.id === 11
    );
    expect(queuedReply.ack.decisionState).toBe('COMMITTED');

    // 4. capture-cut -> capture-cut-action (bypasses own pause) -> stale release refused -> exact release succeeds.
    worker.postMessage({
      kind: 'core-write-barrier',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      barrier: {
        commandClass: 'lifecycle-barrier',
        barrierKind: 'capture-cut',
        barrierId: 'cc-1',
        databaseKey: 'work',
        openingGeneration: 1 as OpeningGeneration,
        crossPortOrder: { barrierEpoch: 3 },
        deadline: deadlineFromTimeoutMs(5_000),
        decisionCell: createCommandDecisionCell(),
        cutId: 'cut-1',
        workspaceId: 'ws_1',
        captureGeneration: 7 as CaptureGeneration,
        enrolledChildAppIds: [],
        rawCaptureExcludesColdOpen: true,
      },
    } satisfies CoreWriteWireBarrierMessage);
    const ccReply = await nextMessage<CoreWriteWireBarrierReplyMessage>(
      (m) => (m as CoreWriteWireBarrierReplyMessage)?.reply?.barrierId === 'cc-1'
    );
    expect(ccReply.reply.ok).toBe(true);

    worker.postMessage({
      kind: 'core-write-barrier',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      barrier: {
        commandClass: 'lifecycle-barrier',
        barrierKind: 'capture-cut-action',
        barrierId: 'cca-1',
        databaseKey: 'work',
        openingGeneration: 1 as OpeningGeneration,
        crossPortOrder: { barrierEpoch: 3 },
        deadline: deadlineFromTimeoutMs(5_000),
        decisionCell: createCommandDecisionCell(),
        cutId: 'cut-1',
        workspaceId: 'ws_1',
        captureGeneration: 7 as CaptureGeneration,
        action: 'pin',
        bypassesOwnPause: true,
      },
    } satisfies CoreWriteWireBarrierMessage);
    const ccaReply = await nextMessage<CoreWriteWireBarrierReplyMessage>(
      (m) => (m as CoreWriteWireBarrierReplyMessage)?.reply?.barrierId === 'cca-1'
    );
    expect(ccaReply.reply.ok).toBe(true);

    worker.postMessage({
      kind: 'core-write-barrier',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      barrier: {
        commandClass: 'lifecycle-barrier',
        barrierKind: 'capture-cut-release',
        barrierId: 'ccr-stale',
        databaseKey: 'work',
        openingGeneration: 1 as OpeningGeneration,
        crossPortOrder: { barrierEpoch: 4 },
        deadline: deadlineFromTimeoutMs(5_000),
        decisionCell: createCommandDecisionCell(),
        cutId: 'cut-1',
        workspaceId: 'ws_1',
        captureGeneration: 6 as CaptureGeneration,
        reason: 'completed',
        bypassesOwnPause: true,
      },
    } satisfies CoreWriteWireBarrierMessage);
    const staleRelease = await nextMessage<CoreWriteWireBarrierReplyMessage>(
      (m) => (m as CoreWriteWireBarrierReplyMessage)?.reply?.barrierId === 'ccr-stale'
    );
    expect(staleRelease.reply.ok).toBe(false);

    worker.postMessage({
      kind: 'core-write-barrier',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      barrier: {
        commandClass: 'lifecycle-barrier',
        barrierKind: 'capture-cut-release',
        barrierId: 'ccr-ok',
        databaseKey: 'work',
        openingGeneration: 1 as OpeningGeneration,
        crossPortOrder: { barrierEpoch: 4 },
        deadline: deadlineFromTimeoutMs(5_000),
        decisionCell: createCommandDecisionCell(),
        cutId: 'cut-1',
        workspaceId: 'ws_1',
        captureGeneration: 7 as CaptureGeneration,
        reason: 'completed',
        bypassesOwnPause: true,
      },
    } satisfies CoreWriteWireBarrierMessage);
    const okRelease = await nextMessage<CoreWriteWireBarrierReplyMessage>(
      (m) => (m as CoreWriteWireBarrierReplyMessage)?.reply?.barrierId === 'ccr-ok'
    );
    expect(okRelease.reply.ok).toBe(true);

    // 5. checkpoint + close barriers.
    worker.postMessage({
      kind: 'core-write-barrier',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      barrier: {
        commandClass: 'lifecycle-barrier',
        barrierKind: 'checkpoint',
        barrierId: 'ck-1',
        databaseKey: 'work',
        openingGeneration: 1 as OpeningGeneration,
        crossPortOrder: { barrierEpoch: 5 },
        deadline: deadlineFromTimeoutMs(5_000),
        decisionCell: createCommandDecisionCell(),
        mode: 'PASSIVE',
      },
    } satisfies CoreWriteWireBarrierMessage);
    const ckReply = await nextMessage<CoreWriteWireBarrierReplyMessage>(
      (m) => (m as CoreWriteWireBarrierReplyMessage)?.reply?.barrierId === 'ck-1'
    );
    expect(ckReply.reply.ok).toBe(true);

    worker.postMessage({
      kind: 'core-write-barrier',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      barrier: {
        commandClass: 'lifecycle-barrier',
        barrierKind: 'close',
        barrierId: 'cl-1',
        databaseKey: 'work',
        openingGeneration: 1 as OpeningGeneration,
        crossPortOrder: { barrierEpoch: 6 },
        deadline: deadlineFromTimeoutMs(5_000),
        decisionCell: createCommandDecisionCell(),
        expectedReaderGeneration: 0 as never,
        drainReadersBeforeClose: true,
        childAppDatabaseKeys: [],
      },
    } satisfies CoreWriteWireBarrierMessage);
    const clReply = await nextMessage<CoreWriteWireBarrierReplyMessage>(
      (m) => (m as CoreWriteWireBarrierReplyMessage)?.reply?.barrierId === 'cl-1'
    );
    expect(clReply.reply.ok).toBe(true);
  });

  it('supports armDropReplyKeepWorkerAlive + deliverLateReply and armKillAfterCommitBeforeReply seams', async () => {
    const dir = makeTempDir('c2a-worker-seams-');
    const dbPath = join(dir, 'seams.sqlite');
    const { worker, hostIncarnation, nextMessage } = spawnWriterWorker();

    worker.postMessage({
      kind: 'core-write-barrier',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      barrier: {
        commandClass: 'lifecycle-barrier',
        barrierKind: 'open',
        barrierId: 'open-s',
        databaseKey: 'seams',
        openingGeneration: 1 as OpeningGeneration,
        crossPortOrder: { barrierEpoch: 0 },
        deadline: deadlineFromTimeoutMs(5_000),
        decisionCell: createCommandDecisionCell(),
        hostIndex: 0,
        openInput: { database: 'seams', operation: 'open', path: dbPath, create: true },
        readOnlyProbeOnRefusal: false,
        forbidSyntheticReplacement: true,
      },
    } satisfies CoreWriteWireBarrierMessage);
    await nextMessage(
      (m) => (m as CoreWriteWireBarrierReplyMessage)?.reply?.barrierId === 'open-s'
    );

    // 1. Drop reply while keeping worker alive, then deliver late reply.
    const dropKey: CoreWriteOriginalKey = { kind: 'business-key', scope: 'seams', key: 'drop-1' };
    worker.postMessage({
      kind: 'core-write-test-seam',
      protocolVersion: CONTROL_WORKER_VERSION,
      action: 'arm-drop-reply',
      handleId: 'drop-h1',
      target: { databaseKey: 'seams', originalKey: dropKey },
    } satisfies CoreWriteTestSeamControlMessage);

    worker.postMessage({
      kind: 'core-write-command',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      id: 21,
      operation: 'write',
      portKind: 'ordinary',
      crossPortOrder: { causalLaneKey: 'l1', barrierEpoch: 0 },
      originalKey: dropKey,
      inputDigest: 'sha256:drop',
      expectedTenure: null,
      deadline: deadlineFromTimeoutMs(5_000),
      decisionCell: createCommandDecisionCell(),
      stagePlan: null,
      command: {
        database: 'seams',
        operation: 'write',
        statements: [
          { sql: 'CREATE TABLE t (id TEXT PRIMARY KEY)', parameters: [], mode: 'run' },
          { sql: 'INSERT INTO t VALUES (?)', parameters: ['drop-1'], mode: 'run' },
        ],
      },
    } satisfies CoreWriteWireCommandEnvelope<'write'>);

    const dropEvt = await nextMessage<CoreWriteTestSeamEventMessage>(
      (m) => (m as CoreWriteTestSeamEventMessage)?.event === 'reply-dropped'
    );
    expect(dropEvt.handleId).toBe('drop-h1');

    // Deliver withheld late reply while worker is still alive.
    worker.postMessage({
      kind: 'core-write-test-seam',
      protocolVersion: CONTROL_WORKER_VERSION,
      action: 'deliver-late-reply',
      handleId: 'drop-h1',
    } satisfies CoreWriteTestSeamControlMessage);
    const lateReply = await nextMessage<CoreWriteWireReplyEnvelope>(
      (m) => (m as CoreWriteWireReplyEnvelope)?.id === 21
    );
    expect(lateReply.ack.decisionState).toBe('COMMITTED');

    // 2. Kill strictly after COMMIT and before reply -> worker exits 137 with row durable on disk!
    const killKey: CoreWriteOriginalKey = { kind: 'business-key', scope: 'seams', key: 'kill-1' };
    worker.postMessage({
      kind: 'core-write-test-seam',
      protocolVersion: CONTROL_WORKER_VERSION,
      action: 'arm-kill-after-commit',
      handleId: 'kill-h1',
      target: { databaseKey: 'seams', originalKey: killKey },
    } satisfies CoreWriteTestSeamControlMessage);

    const exitPromise = new Promise<number>((resolve) => worker.once('exit', resolve));
    worker.postMessage({
      kind: 'core-write-command',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      id: 22,
      operation: 'write',
      portKind: 'ordinary',
      crossPortOrder: { causalLaneKey: 'l1', barrierEpoch: 0 },
      originalKey: killKey,
      inputDigest: 'sha256:kill',
      expectedTenure: null,
      deadline: deadlineFromTimeoutMs(5_000),
      decisionCell: createCommandDecisionCell(),
      stagePlan: null,
      command: {
        database: 'seams',
        operation: 'write',
        statements: [{ sql: 'INSERT INTO t VALUES (?)', parameters: ['kill-1'], mode: 'run' }],
      },
    } satisfies CoreWriteWireCommandEnvelope<'write'>);

    const killEvt = await nextMessage<CoreWriteTestSeamEventMessage>(
      (m) => (m as CoreWriteTestSeamEventMessage)?.event === 'kill-fired'
    );
    expect(killEvt.handleId).toBe('kill-h1');
    const exitCode = await exitPromise;
    expect(exitCode).toBe(137);

    // Verify durable row committed on disk despite worker termination before reply.
    const checkDb = new Database(dbPath, { readonly: true });
    expect(checkDb.prepare('SELECT id FROM t ORDER BY id').pluck().all()).toEqual([
      'drop-1',
      'kill-1',
    ]);
    checkDb.close();
  });

  it('pauses only the matched command at before-dequeue while unrelated lane commits, and classifies pre-start SQLite lock as Temporary (W9)', async () => {
    const dir = makeTempDir('c2a-worker-pause-w9-');
    const dbPath = join(dir, 'pause.sqlite');
    const { worker, hostIncarnation, nextMessage } = spawnWriterWorker();

    worker.postMessage({
      kind: 'core-write-barrier',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      barrier: {
        commandClass: 'lifecycle-barrier',
        barrierKind: 'open',
        barrierId: 'open-p',
        databaseKey: 'pause',
        openingGeneration: 1 as OpeningGeneration,
        crossPortOrder: { barrierEpoch: 0 },
        deadline: deadlineFromTimeoutMs(5_000),
        decisionCell: createCommandDecisionCell(),
        hostIndex: 0,
        openInput: { database: 'pause', operation: 'open', path: dbPath, create: true },
        readOnlyProbeOnRefusal: false,
        forbidSyntheticReplacement: true,
      },
    } satisfies CoreWriteWireBarrierMessage);
    await nextMessage(
      (m) => (m as CoreWriteWireBarrierReplyMessage)?.reply?.barrierId === 'open-p'
    );

    // Arm before-dequeue pause on key `paused-1`.
    const gateBuffer = new SharedArrayBuffer(4);
    const gateView = new Int32Array(gateBuffer);
    const pausedKey: CoreWriteOriginalKey = {
      kind: 'business-key',
      scope: 'pause',
      key: 'paused-1',
    };
    worker.postMessage({
      kind: 'core-write-test-seam',
      protocolVersion: CONTROL_WORKER_VERSION,
      action: 'arm-pause',
      handleId: 'pause-bd',
      cutpoint: 'before-dequeue',
      target: { databaseKey: 'pause', originalKey: pausedKey },
      gateBuffer,
    } satisfies CoreWriteTestSeamControlMessage);

    // Post matched command (id 31) and unrelated command (id 32).
    worker.postMessage({
      kind: 'core-write-command',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      id: 31,
      operation: 'write',
      portKind: 'ordinary',
      crossPortOrder: { causalLaneKey: 'l1', barrierEpoch: 0 },
      originalKey: pausedKey,
      inputDigest: 'sha256:p1',
      expectedTenure: null,
      deadline: deadlineFromTimeoutMs(5_000),
      decisionCell: createCommandDecisionCell(),
      stagePlan: null,
      command: {
        database: 'pause',
        operation: 'write',
        statements: [
          { sql: 'CREATE TABLE IF NOT EXISTS p (id TEXT)', parameters: [], mode: 'run' },
        ],
      },
    } satisfies CoreWriteWireCommandEnvelope<'write'>);

    const pausedEvt = await nextMessage<CoreWriteTestSeamEventMessage>(
      (m) => (m as CoreWriteTestSeamEventMessage)?.event === 'pause-reached'
    );
    expect(pausedEvt.handleId).toBe('pause-bd');

    // Unrelated command (id 32) commits WHILE id 31 is paused at before-dequeue!
    worker.postMessage({
      kind: 'core-write-command',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      id: 32,
      operation: 'write',
      portKind: 'ordinary',
      crossPortOrder: { causalLaneKey: 'l2', barrierEpoch: 0 },
      originalKey: { kind: 'business-key', scope: 'pause', key: 'peer-1' },
      inputDigest: 'sha256:p2',
      expectedTenure: null,
      deadline: deadlineFromTimeoutMs(5_000),
      decisionCell: createCommandDecisionCell(),
      stagePlan: null,
      command: {
        database: 'pause',
        operation: 'write',
        statements: [
          { sql: 'CREATE TABLE IF NOT EXISTS peer (id TEXT)', parameters: [], mode: 'run' },
        ],
      },
    } satisfies CoreWriteWireCommandEnvelope<'write'>);

    const peerReply = await nextMessage<CoreWriteWireReplyEnvelope>(
      (m) => (m as CoreWriteWireReplyEnvelope)?.id === 32
    );
    expect(peerReply.ack.decisionState).toBe('COMMITTED');

    // Release id 31 -> now commits.
    Atomics.store(gateView, 0, 1);
    Atomics.notify(gateView, 0);
    const resumedReply = await nextMessage<CoreWriteWireReplyEnvelope>(
      (m) => (m as CoreWriteWireReplyEnvelope)?.id === 31
    );
    expect(resumedReply.ack.decisionState).toBe('COMMITTED');

    // W9: Hold external EXCLUSIVE lock with local lock-wait cap -> busy-before-start classifies as Temporary!
    const locker = new Database(dbPath);
    locker.exec('BEGIN EXCLUSIVE');
    try {
      worker.postMessage({
        kind: 'core-write-command',
        protocolVersion: CONTROL_WORKER_VERSION,
        hostIncarnation,
        id: 33,
        operation: 'write',
        portKind: 'ordinary',
        crossPortOrder: { causalLaneKey: 'l3', barrierEpoch: 0 },
        originalKey: { kind: 'business-key', scope: 'pause', key: 'busy-1' },
        inputDigest: 'sha256:busy',
        expectedTenure: null,
        deadline: deadlineFromTimeoutMs(40),
        decisionCell: createCommandDecisionCell(),
        stagePlan: null,
        command: {
          database: 'pause',
          operation: 'write',
          statements: [{ sql: 'INSERT INTO p VALUES (?)', parameters: ['x'], mode: 'run' }],
        },
      } satisfies CoreWriteWireCommandEnvelope<'write'>);
      const busyReply = await nextMessage<CoreWriteWireReplyEnvelope>(
        (m) => (m as CoreWriteWireReplyEnvelope)?.id === 33
      );
      expect(busyReply.reply.status).toBe('error');
      expect(busyReply.ack.decisionState).toBe('NOT_COMMITTED');
      expect(busyReply.ack.productWritten).toBe(false);
      expect(busyReply.outcome).toBeDefined();
      expect(['temporary', 'refused']).toContain(busyReply.outcome!.outcomeClass);
    } finally {
      locker.exec('ROLLBACK');
      locker.close();
    }
  });
});
