// openkit-test-platform: posix
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { ControlKernelStore } from './control-kernel-port.js';
import { frameControlScalarText } from './control-store-input.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import { serverStoragePath } from './db.js';
import { coreDbPath, ensureLayout } from './fs-layout.js';
import { admitServerWorkCall, readServerCallUsageIds } from './server-work-call.js';
import {
  inspectServerWorkContainmentEvidence,
  publishContainmentEvidenceHandoff,
} from './server-work-evidence.js';
import {
  isServerWorkPublished,
  readServerWorkIntent,
  readServerWorkLocalReceipt,
  readStagedServerWork,
} from './server-work-intents.js';
import type { ServerCallAdmission, ServerWorkIntent } from './server-work-port.js';
import { serverWorkStorageDescriptor } from './server-work-schema.js';
import { storageReceipt, storageRequestId } from './storage-owner.js';
import { trackPostedWorkers } from './test-support/control-store-pool.fixture.js';

// Retains the A10 storage-owner observation of the actual writer connection's synchronous=FULL pragma.
const writerSyncProbe = vi.hoisted(() => ({
  active: undefined as { path: string; values: Int32Array } | undefined,
}));

vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class ObservedWorker extends actual.Worker {
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        if (
          writerSyncProbe.active !== undefined &&
          typeof options?.workerData?.hostIndex === 'number'
        ) {
          const entry = options?.eval
            ? String(filename)
            : `import(${JSON.stringify(String(filename))});`;
          const prelude = `
            const {workerData} = require('node:worker_threads');
            const Database = require(workerData.databaseModule);
            const exec = Database.prototype.exec;
            Database.prototype.exec = function(sql) {
              const result = exec.call(this, sql);
              if (/^COMMIT$/i.test(sql) && this.name === workerData.syncTargetPath) {
                let synchronous = -1;
                try { synchronous = Number(this.pragma('synchronous', { simple: true })); } catch {}
                Atomics.store(workerData.syncValues, 0, synchronous);
              }
              return result;
            };
          `;
          super(prelude + entry, {
            ...options,
            eval: true,
            workerData: {
              ...options.workerData,
              databaseModule: createRequire(import.meta.url).resolve('better-sqlite3'),
              syncTargetPath: writerSyncProbe.active.path,
              syncValues: writerSyncProbe.active.values,
            },
          });
          return;
        }
        super(filename, options);
      }
    },
  };
});

const occurrence = {
  deploymentId: 'test-deployment',
  sourceOwner: 'server-work',
  verb: 'admit-call',
  occurrenceKey: 'original-call',
} as const;
const callId = allocateEntityId('cap');
const actor = { kind: 'system', id: 'admin-test', responsibleUserId: null } as const;
const payload = JSON.stringify({
  kind: 'server-admit',
  callId,
  now: '2026-11-21T01:00:00.000Z',
  context: {
    owner: { kind: 'server' },
    capabilityId: 'llm.responses',
    family: 'llm',
    operation: 'responses.create',
    redactionClass: 'metadata-only',
    authorityActor: actor,
    summary: 'retained draft',
  },
});
const intent: ServerCallAdmission = {
  ...occurrence,
  requestId: storageRequestId(occurrence),
  expectedGeneration: null,
  inputDigest: frameControlScalarText(payload).digest,
  target: {
    actor,
    credentialRef: null,
    recordRef: 'original-draft',
    callId,
    threadId: null,
    turnId: null,
    routeRef: 'pinned-route',
    budgetRef: null,
  },
};
const applied = { disposition: 'applied', result: { decisionRef: 'original-audit' } } as const;
const receipt = storageReceipt(intent, applied);
const ready = <Value>(value: Value) => ({ state: 'ready', value }) as const;

type Input = Parameters<typeof admitServerWorkCall>[0];
type Store = NonNullable<Input['store']>;
type Kernel = NonNullable<Input['kernel']>;

function fixture() {
  const stage = vi.fn();
  const settle = vi.fn<Store['settle']>().mockResolvedValue(ready(undefined));
  const readLocalReceipt = vi.fn<Store['readLocalReceipt']>().mockResolvedValue(ready(null));
  const isPublished = vi.fn<Store['isPublished']>().mockResolvedValue(ready(true));
  const claimCallContact = vi
    .fn<Store['claimCallContact']>()
    .mockResolvedValue(ready({ state: 'claimed-now' }));
  const decideServerWork = vi.fn(async (_original: ServerWorkIntent) => {
    throw new Error('Original kernel acknowledgement lost.');
  });
  const inspect = vi.fn();
  const inspectServerWork: Kernel['inspectServerWork'] = async (original) => {
    inspect(original);
    return ready({ state: 'settled', receipt: storageReceipt(original, applied) });
  };
  const verifyCurrentAuthority = vi.fn().mockResolvedValue(true);
  const stageIntent: Store['stage'] = async (original) => {
    stage(original);
    return ready(original);
  };
  return {
    intent,
    verifyCurrentAuthority,
    calls: { stage, inspect },
    store: { stage: stageIntent, settle, readLocalReceipt, isPublished, claimCallContact },
    kernel: { decideServerWork, inspectServerWork },
  };
}

it('gates normal Call staging until both owner and kernel transport exist', async () => {
  const input = fixture();
  expect(await admitServerWorkCall({ ...input, kernel: undefined })).toEqual({
    state: 'unavailable',
    owner: 'server-work',
    reason: 'disabled',
  });
  expect(input.calls.stage).not.toHaveBeenCalled();
  expect(input.verifyCurrentAuthority).not.toHaveBeenCalled();
});

it('inspects the original kernel decision and allows only one final contact claim', async () => {
  const input = fixture();
  const result = await admitServerWorkCall(input);
  if (result.state !== 'ready' || result.value.state !== 'admitted')
    throw new Error('Expected admitted Call.');
  expect(result.value.receipt).toEqual(receipt);
  expect(input.calls.inspect).toHaveBeenCalledExactlyOnceWith(intent);
  expect(input.store.settle).toHaveBeenCalledExactlyOnceWith(receipt);
  expect(input.store.claimCallContact).not.toHaveBeenCalled();

  const claims = await Promise.all([result.value.claimContact(), result.value.claimContact()]);
  expect(claims).toEqual([ready({ state: 'claimed-now' }), ready({ state: 'inspect-original' })]);
  expect(input.verifyCurrentAuthority).toHaveBeenCalledTimes(1);
  expect(input.store.claimCallContact).toHaveBeenCalledExactlyOnceWith(receipt);
});

it('withholds fresh contact on current authority refusal and on a lost claim acknowledgement', async () => {
  const input = fixture();
  input.verifyCurrentAuthority.mockResolvedValueOnce(false);
  input.store.claimCallContact.mockRejectedValue(new Error('Claim acknowledgement lost.'));
  const first = await admitServerWorkCall(input);
  if (first.state !== 'ready' || first.value.state !== 'admitted')
    throw new Error('Expected admitted Call.');
  expect(await first.value.claimContact()).toEqual(ready({ state: 'refused' }));
  expect(input.store.claimCallContact).not.toHaveBeenCalled();

  const second = await admitServerWorkCall(input);
  if (second.state !== 'ready' || second.value.state !== 'admitted')
    throw new Error('Expected admitted Call.');
  expect(await second.value.claimContact()).toEqual(ready({ state: 'inspect-original' }));
  expect(await second.value.claimContact()).toEqual(ready({ state: 'inspect-original' }));
  expect(input.store.claimCallContact).toHaveBeenCalledExactlyOnceWith(receipt);
});

it('publishes one original Call, measured usage and finish under one durable contact claim across reopen', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-server-call-contact-'));
  const dbPath = join(root, 'state.sqlite');
  const db = new Database(dbPath);
  try {
    migrate(drizzle(db), {
      migrationsFolder: fileURLToPath(
        new URL('../../drizzle/services/server-work/', import.meta.url)
      ),
    });
  } finally {
    db.close();
  }
  const require = createRequire(import.meta.url);
  const worker = new Worker(
    `
    const assert = require('node:assert/strict');
    const { parentPort, workerData } = require('node:worker_threads');
    (async () => {
      const { tsImport } = await import(workerData.loader);
      const Database = (await import(workerData.sqliteUrl)).default;
      const {
        claimServerWorkCallContact: claim,
        stageServerCallAdmission: stage,
        settleServerCallAdmission: settle,
        stageServerCallFinish: stageFinish,
        settleServerCallFinish: settleFinish,
        stageServerCallUsage: stageUsage,
        settleServerCallUsage: settleUsage,
        readServerCallUsageIds: readUsageIds,
      } = await tsImport(workerData.callUrl, workerData.testUrl);
      const { storageReceipt, storageRequestId } = await tsImport(workerData.ownerUrl, workerData.testUrl);
      const { frameControlScalarText } = await tsImport(workerData.inputUrl, workerData.testUrl);
      const { intent, receipt, payload } = workerData;
      let db = new Database(workerData.dbPath, { fileMustExist: true });
      const inWriter = (callback) => db.transaction(callback).immediate();
      const result = (value) => inWriter(() => claim(db, value)).state;
      const mismatched = { ...intent, target: { ...intent.target, threadId: 'different' } };
      assert.throws(() => inWriter(() => stage(db, mismatched, payload)));
      assert.equal(db.prepare('SELECT count(*) FROM server_work_intents').pluck().get(), 0);
      inWriter(() => stage(db, intent, payload));
      assert.equal(result(receipt), 'refused');
      assert.equal(db.prepare('SELECT count(*) FROM capability_calls').pluck().get(), 0);
      inWriter(() => settle(db, receipt));
      assert.deepEqual(
        db.prepare('SELECT call_id, workspace_id, status, started_at, summary FROM capability_calls').get(),
        { call_id: intent.target.callId, workspace_id: null, status: 'running',
          started_at: '2026-11-21T01:00:00.000Z', summary: 'retained draft' }
      );
      assert.equal(result({ ...receipt, receiptDigest: 'different' }), 'refused');
      const usageBody = JSON.stringify({
        kind: 'server-usage',
        call: { id: intent.target.callId, inserted: true, context: JSON.parse(payload).context },
        measurement: { category: 'llm', unit: 'tokens', quantity: 7, source: 'measured-input' },
        now: '2026-11-21T01:00:30.000Z',
      });
      const usageOccurrence = {
        deploymentId: intent.deploymentId, sourceOwner: 'server-work',
        verb: 'settle-usage', occurrenceKey: 'original-input-usage',
      };
      const usageIntent = {
        ...usageOccurrence,
        requestId: storageRequestId(usageOccurrence),
        expectedGeneration: null,
        inputDigest: frameControlScalarText(usageBody).digest,
        target: { actor: intent.target.actor, credentialRef: intent.target.credentialRef,
          recordRef: 'original-usage-draft', callId: intent.target.callId },
      };
      const usageReceipt = storageReceipt(usageIntent, { disposition: 'applied', result: { decisionRef: 'usage-audit' } });
      assert.throws(() => inWriter(() => stageUsage(db, usageIntent, usageBody)), /precondition/);
      assert.equal(result(receipt), 'claimed-now');
      inWriter(() => stageUsage(db, usageIntent, usageBody));
      assert.equal(readUsageIds(db, usageReceipt), null);
      assert.equal(db.prepare('SELECT count(*) FROM usage_records').pluck().get(), 0);
      inWriter(() => settleUsage(db, usageReceipt));
      const usageIds = readUsageIds(db, usageReceipt);
      assert.equal(usageIds.length, 1);
      assert.deepEqual(db.prepare('SELECT usage_id, workspace_id, capability_call_id, quantity FROM usage_records').get(), {
        usage_id: usageIds[0], workspace_id: null, capability_call_id: intent.target.callId, quantity: 7,
      });

      db.close();

      db = new Database(workerData.dbPath, { fileMustExist: true });
      assert.equal(result(receipt), 'inspect-original');
      inWriter(() => stageUsage(db, usageIntent, usageBody));
      inWriter(() => settleUsage(db, usageReceipt));
      assert.deepEqual(readUsageIds(db, usageReceipt), usageIds);
      assert.equal(db.prepare('SELECT count(*) FROM usage_records').pluck().get(), 1);
      inWriter(() => settle(db, receipt));
      assert.equal(db.prepare('SELECT count(*) FROM capability_calls').pluck().get(), 1);
      const duplicate = { ...intent, occurrenceKey: 'different-occurrence' };
      duplicate.requestId = storageRequestId(duplicate);
      assert.throws(() => inWriter(() => stage(db, duplicate, payload)), /UNIQUE constraint failed/);
      assert.equal(db.prepare('SELECT count(*) FROM server_work_intents WHERE contact_claimed = 1').pluck().get(), 1);

      const draftFinish = JSON.stringify({
        kind: 'server-finish',
        callId: intent.target.callId,
        finish: { status: 'succeeded', now: '2026-11-21T01:01:00.000Z' },
      });
      const finishOccurrence = {
        deploymentId: intent.deploymentId,
        sourceOwner: 'server-work',
        verb: 'settle-call',
        occurrenceKey: 'original-call-finish',
      };
      const finishIntent = {
        ...finishOccurrence,
        requestId: storageRequestId(finishOccurrence),
        expectedGeneration: null,
        inputDigest: frameControlScalarText(draftFinish).digest,
        target: {
          actor: intent.target.actor,
          credentialRef: intent.target.credentialRef,
          recordRef: 'original-finish-draft',
          callId: intent.target.callId,
        },
      };
      assert.throws(() => inWriter(() => stageFinish(db, {
        ...finishIntent,
        target: { ...finishIntent.target, actor: { ...intent.target.actor, id: 'other' } },
      }, draftFinish)));
      inWriter(() => stageFinish(db, finishIntent, draftFinish));
      const terminalRow = () => db.prepare('SELECT status, completed_at FROM capability_calls').get();
      assert.deepEqual(terminalRow(), { status: 'running', completed_at: null });
      const denied = storageReceipt(finishIntent, { disposition: 'refused', reason: 'policy' });
      inWriter(() => settleFinish(db, denied));
      assert.deepEqual(terminalRow(), { status: 'running', completed_at: null });
      const retried = { ...finishIntent, occurrenceKey: 'reconciled-call-finish' };
      retried.requestId = storageRequestId(retried);
      inWriter(() => stageFinish(db, retried, draftFinish));
      const settled = storageReceipt(retried, { disposition: 'applied', result: { decisionRef: 'terminal-audit' } });
      inWriter(() => settleFinish(db, settled));
      inWriter(() => stageFinish(db, retried, draftFinish));
      inWriter(() => settleFinish(db, settled));
      assert.deepEqual(terminalRow(), { status: 'succeeded', completed_at: '2026-11-21T01:01:00.000Z' });
      assert.equal(result(receipt), 'refused');
      db.close();
      parentPort.postMessage('passed');
    })().catch((error) => { throw error; });
  `,
    {
      eval: true,
      workerData: {
        loader: pathToFileURL(require.resolve('tsx/esm/api')).href,
        sqliteUrl: pathToFileURL(require.resolve('better-sqlite3')).href,
        callUrl: new URL('./server-work-call.ts', import.meta.url).href,
        ownerUrl: new URL('./storage-owner.ts', import.meta.url).href,
        inputUrl: new URL('./control-store-input.ts', import.meta.url).href,
        testUrl: import.meta.url,
        dbPath,
        intent,
        receipt,
        payload,
      },
    }
  );
  try {
    expect(
      await new Promise((resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
      })
    ).toBe('passed');
  } finally {
    await worker.terminate();
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

it('S4P W8 — enforces single server contact CAS, inspect-original replay on duplicate contact, and prevents receipt recording from granting another contact while keeping sibling calls untouched', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-s4p-w8-server-call-'));
  const dbPath = join(root, 'state.sqlite');
  const db = new Database(dbPath);
  try {
    migrate(drizzle(db), {
      migrationsFolder: fileURLToPath(
        new URL('../../drizzle/services/server-work/', import.meta.url)
      ),
    });
  } finally {
    db.close();
  }
  const require = createRequire(import.meta.url);
  const siblingCallId = allocateEntityId('cap');
  const siblingOcc = {
    deploymentId: 'test-deployment',
    sourceOwner: 'server-work' as const,
    verb: 'admit-call' as const,
    occurrenceKey: 'sibling-call-w8',
  };
  const siblingPayload = JSON.stringify({
    kind: 'server-admit',
    callId: siblingCallId,
    now: '2026-11-21T01:02:00.000Z',
    context: {
      owner: { kind: 'server' },
      capabilityId: 'llm.responses',
      family: 'llm',
      operation: 'responses.create',
      redactionClass: 'metadata-only',
      authorityActor: actor,
      summary: 'sibling retained draft',
    },
  });
  const siblingIntent: ServerCallAdmission = {
    ...siblingOcc,
    requestId: storageRequestId(siblingOcc),
    expectedGeneration: null,
    inputDigest: frameControlScalarText(siblingPayload).digest,
    target: {
      actor,
      credentialRef: null,
      recordRef: 'sibling-draft',
      callId: siblingCallId,
      threadId: null,
      turnId: null,
      routeRef: 'pinned-route',
      budgetRef: null,
    },
  };
  const worker = new Worker(
    `
    const { parentPort, workerData } = require('node:worker_threads');
    const assert = require('node:assert/strict');
    (async () => {
      const { tsImport } = await import(workerData.loader);
      const Database = (await import(workerData.sqliteUrl)).default;
      const {
        claimServerWorkCallContact,
        settleServerCallAdmission,
        stageServerCallAdmission,
      } = await tsImport(workerData.callUrl, workerData.testUrl);
      const db = new Database(workerData.dbPath, { fileMustExist: true });
      const inWriter = (fn) => db.transaction(fn).immediate();
      const { intent, receipt, payload, siblingIntent, siblingPayload } = workerData;

      // Stage call A and sibling call B.
      inWriter(() => stageServerCallAdmission(db, intent, payload));
      inWriter(() => stageServerCallAdmission(db, siblingIntent, siblingPayload));
      const siblingRowBefore = db
        .prepare('SELECT * FROM server_work_intents WHERE request_id = ?')
        .get(siblingIntent.requestId);

      // Before admission receipt is recorded, contact claim is refused.
      assert.deepEqual(
        inWriter(() => claimServerWorkCallContact(db, receipt)),
        { state: 'refused' }
      );

      // Receipt settlement commits once, then first contact CAS claims once; duplicate contact returns inspect-original.
      inWriter(() => settleServerCallAdmission(db, receipt));
      assert.deepEqual(
        inWriter(() => claimServerWorkCallContact(db, receipt)),
        { state: 'claimed-now' }
      );
      assert.deepEqual(
        inWriter(() => claimServerWorkCallContact(db, receipt)),
        { state: 'inspect-original' }
      );
      // Re-running settlement receipt replay never grants another contact.
      inWriter(() => settleServerCallAdmission(db, receipt));
      assert.deepEqual(
        inWriter(() => claimServerWorkCallContact(db, receipt)),
        { state: 'inspect-original' }
      );
      assert.equal(
        db
          .prepare('SELECT contact_claimed FROM server_work_intents WHERE request_id = ?')
          .pluck()
          .get(intent.requestId),
        1
      );

      // Sibling call B row remains untouched (contact_claimed = 0, exact same row).
      assert.deepEqual(
        db
          .prepare('SELECT * FROM server_work_intents WHERE request_id = ?')
          .get(siblingIntent.requestId),
        siblingRowBefore
      );
      db.close();
      parentPort.postMessage('passed');
    })().catch((error) => {
      throw error;
    });
    `,
    {
      eval: true,
      workerData: {
        loader: pathToFileURL(require.resolve('tsx/esm/api')).href,
        sqliteUrl: pathToFileURL(require.resolve('better-sqlite3')).href,
        callUrl: new URL('./server-work-call.ts', import.meta.url).href,
        testUrl: import.meta.url,
        dbPath,
        intent,
        receipt,
        payload,
        siblingIntent,
        siblingPayload,
      },
    }
  );
  try {
    expect(
      await new Promise((resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
      })
    ).toBe('passed');
  } finally {
    await worker.terminate();
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

it('covers fresh, replayed and lost FULL Call claims', async () => {
  const workers = trackPostedWorkers();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'control-server-work-call-')));
  ensureLayout(root);
  const path = serverStoragePath(root, 'server-work');
  const corePath = coreDbPath(root);
  const syncValues = new Int32Array(new SharedArrayBuffer(4));
  Atomics.store(syncValues, 0, -1);
  writerSyncProbe.active = { path, values: syncValues };
  onTestFinished(async () => {
    writerSyncProbe.active = undefined;
    workers.restore();
    await shutdownControlStoreWorkerClient();
    rmSync(root, { recursive: true, force: true });
  });
  const writer = getControlStoreWorkerClient();
  await writer.open({
    database: `core:${corePath}`,
    path: corePath,
    create: true,
    initialize: 'core',
    productOwner: { kind: 'server' },
    dataRoot: root,
  });
  await expect(writer.bindServerWorkOwner(root)).resolves.toEqual({
    state: 'unavailable',
    owner: 'server-work',
    reason: 'missing',
  });
  expect(existsSync(path)).toBe(false);
  await expect(writer.provisionServerOwner(root, serverWorkStorageDescriptor)).resolves.toEqual({
    state: 'ready',
    owner: 'server-work',
  });
  await writer.closeServerOwner(root, 'server-work');

  const serverWorkReaders = {
    readServerCallUsageIds,
    inspectServerWorkContainmentEvidence,
    publishContainmentEvidenceHandoff,
    readServerWorkIntent,
    readServerWorkLocalReceipt,
    readStagedServerWork,
    isServerWorkPublished,
  };
  const serverWorkHeld = {
    state: 'unavailable',
    owner: 'server-work',
    reason: 'recovery-required',
  };
  const serverWorkAck = { state: 'ready', value: undefined };
  const originalServerCall = (occurrenceKey = 'original-call') => {
    const callActor = { kind: 'system', id: 'fixture-actor', responsibleUserId: null } as const;
    const callId = allocateEntityId('cap');
    const body = JSON.stringify({
      kind: 'server-admit',
      callId,
      now: '2026-11-21T00:00:00.000Z',
      context: {
        owner: { kind: 'server' },
        authorityActor: callActor,
        capabilityId: 'llm.responses',
        family: 'llm',
        operation: 'responses.create',
        redactionClass: 'metadata-only',
      },
    });
    const occ = {
      deploymentId: 'fixture-deployment',
      sourceOwner: 'server-work',
      verb: 'admit-call',
      occurrenceKey,
    } as const;
    const callIntent: ServerCallAdmission = {
      ...occ,
      requestId: storageRequestId(occ),
      expectedGeneration: null,
      inputDigest: frameControlScalarText(body).digest,
      target: {
        actor: callActor,
        callId,
        credentialRef: null,
        recordRef: 'fixture-draft',
        routeRef: 'fixture-pinned-route',
        budgetRef: null,
        threadId: null,
        turnId: null,
      },
    };
    const decision = {
      disposition: 'applied',
      result: { decisionRef: 'fixture-core-audit' },
    } as const;
    return {
      intent: callIntent,
      payload: body,
      decision,
      receipt: storageReceipt(callIntent, decision),
    };
  };

  const firstCall = originalServerCall();
  const originalReceiptIds = new Set<string>();
  const inspectServerWork: ControlKernelStore['inspectServerWork'] = async (original) => ({
    state: 'ready',
    value: originalReceiptIds.has(original.requestId)
      ? { state: 'settled', receipt: storageReceipt(original, firstCall.decision) }
      : { state: 'unknown' },
  });
  const bound = await writer.bindServerWorkOwner(root, serverWorkReaders, {
    inspectServerWork,
  });
  if (bound.state !== 'ready') throw new Error('Expected admitted Server work.');
  const divergent: ServerWorkIntent = { ...firstCall.intent, verb: 'settle-usage' };
  await expect(bound.value.stage(divergent, firstCall.payload)).resolves.toEqual(serverWorkHeld);
  await expect(bound.value.stage(firstCall.intent, firstCall.payload)).resolves.toEqual({
    state: 'ready',
    value: firstCall.intent,
  });
  await expect(bound.value.readStaged(firstCall.intent.requestId)).resolves.toEqual({
    state: 'ready',
    value: { intent: firstCall.intent, payload: firstCall.payload, receipt: null },
  });
  await expect(bound.value.settle(firstCall.receipt)).resolves.toEqual(serverWorkHeld);
  await expect(bound.value.claimCallContact(firstCall.receipt)).resolves.toEqual(serverWorkHeld);
  originalReceiptIds.add(firstCall.intent.requestId);
  await expect(
    bound.value.settle({ ...firstCall.receipt, receiptDigest: `sha256:${'f'.repeat(64)}` })
  ).resolves.toEqual(serverWorkHeld);
  await expect(bound.value.settle(firstCall.receipt)).resolves.toEqual(serverWorkAck);

  const seams = getCoreWriteTestSeams();
  const serverWorkKey = `server-owner:${path}`;
  const firstPause = seams.pauseWorkerAt('after-commit-before-reply', {
    databaseKey: serverWorkKey,
    operation: 'server-work-owner',
  });
  onTestFinished(() => firstPause.disarm());
  let acknowledged = false;
  const claim = bound.value.claimCallContact(firstCall.receipt).then((result) => {
    acknowledged = true;
    return result;
  });
  try {
    await firstPause.reached;
    expect(acknowledged).toBe(false);
    expect(Atomics.load(syncValues, 0)).toBe(2);
  } finally {
    firstPause.release();
    firstPause.disarm();
  }
  await expect(claim).resolves.toEqual({ state: 'ready', value: { state: 'claimed-now' } });
  await writer.closeServerOwner(root, 'server-work');
  const reopened = await writer.bindServerWorkOwner(root, serverWorkReaders, {
    inspectServerWork,
  });
  if (reopened.state !== 'ready') throw new Error('Expected retained Server work.');
  await expect(reopened.value.claimCallContact(firstCall.receipt)).resolves.toEqual({
    state: 'ready',
    value: { state: 'inspect-original' },
  });

  const lost = originalServerCall('lost-contact-ack');
  originalReceiptIds.add(lost.intent.requestId);
  await expect(reopened.value.stage(lost.intent, lost.payload)).resolves.toEqual({
    state: 'ready',
    value: lost.intent,
  });
  await expect(reopened.value.settle(lost.receipt)).resolves.toEqual(serverWorkAck);
  const lostPause = seams.pauseWorkerAt('after-commit-before-reply', {
    databaseKey: serverWorkKey,
    operation: 'server-work-owner',
  });
  onTestFinished(() => lostPause.disarm());
  const lostClaim = reopened.value.claimCallContact(lost.receipt);
  try {
    const paused = await lostPause.reached;
    const read = new Database(path, {
      readonly: true,
      fileMustExist: true,
    });
    try {
      expect(
        read
          .prepare('SELECT contact_claimed FROM server_work_intents WHERE request_id = ?')
          .pluck()
          .get(lost.intent.requestId)
      ).toBe(1);
    } finally {
      read.close();
    }
    await workers.workerFor(paused.databaseKey, paused.commandId).terminate();
    await seams.awaitWorkerExit(paused.hostIncarnation);
  } finally {
    lostPause.release();
    lostPause.disarm();
  }
  await expect(lostClaim).resolves.toEqual({
    state: 'ready',
    value: { state: 'inspect-original' },
  });
});
