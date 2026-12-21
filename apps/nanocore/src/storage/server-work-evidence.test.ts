// openkit-test-platform: posix
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Worker as NativeWorker } from 'node:worker_threads';
import { Worker } from 'node:worker_threads';
import { allocateEntityId, deriveEntityId } from '@openkit/protocol';
import type { ServerEvidenceBundleRecord } from '@openkit/protocol/retained';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { expect, it, onTestFinished, vi } from 'vitest';
import { prepareAuditEvent, prepareAuditEventStatement } from '../audit-events.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { isCoreWriteWireCommandEnvelope } from './core-write-ports.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import { serverStoragePath } from './db.js';
import { coreDbPath, ensureLayout } from './fs-layout.js';
import { readServerCallUsageIds } from './server-work-call.js';
import {
  inspectServerWorkContainmentEvidence,
  publishContainmentEvidenceHandoff,
  publishServerWorkContainmentEvidence,
} from './server-work-evidence.js';
import {
  isServerWorkPublished,
  readServerWorkIntent,
  readServerWorkLocalReceipt,
  readStagedServerWork,
} from './server-work-intents.js';
import { serverWorkStorageDescriptor } from './server-work-schema.js';
import { postedCommand } from './test-support/control-store-pool.fixture.js';

// Retains the A10/A11 storage-owner observations (actual writer synchronous=FULL and read-only handoff open).
const workerProbes = vi.hoisted(() => ({
  handoffRead: undefined as { path: string; reads: Int32Array } | undefined,
  writerSync: undefined as { path: string; values: Int32Array } | undefined,
}));

vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class ObservedWorker extends actual.Worker {
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        if (
          workerProbes.handoffRead !== undefined &&
          String(filename).includes('core-write-c2a-read-worker')
        ) {
          const entry = options?.eval
            ? String(filename)
            : `import(${JSON.stringify(String(filename))});`;
          const prelude = `
            const {workerData} = require('node:worker_threads');
            const Database = require(workerData.databaseModule);
            const prepare = Database.prototype.prepare;
            Database.prototype.prepare = function(sql) {
              if (sql.includes('FROM audit_events WHERE audit_event_id=')) {
                Atomics.add(workerData.reads, 0, 1);
                if (this.name === workerData.path) Atomics.add(workerData.reads, 1, 1);
                if (this.readonly) Atomics.add(workerData.reads, 2, 1);
              }
              return prepare.call(this, sql);
            };
          `;
          super(prelude + entry, {
            ...options,
            eval: true,
            workerData: {
              ...options?.workerData,
              databaseModule: createRequire(import.meta.url).resolve('better-sqlite3'),
              ...workerProbes.handoffRead,
            },
          });
          return;
        }
        if (
          workerProbes.writerSync !== undefined &&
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
              syncTargetPath: workerProbes.writerSync.path,
              syncValues: workerProbes.writerSync.values,
            },
          });
          return;
        }
        super(filename, options);
      }
    },
  };
});

const handoff: ServerEvidenceBundleRecord = {
  id: 'containment-original-evidence',
  owner: { kind: 'server' },
  threadId: allocateEntityId('th'),
  turnId: allocateEntityId('tu'),
  launchId: null,
  goalId: null,
  backendType: null,
  sourceKind: 'security-containment',
  summary: 'An existing authority was withdrawn.',
  rawEvidenceRefs: [],
  redactedEvidenceRefs: [{ kind: 'audit-event', ref: 'original-audit-id' }],
  contentDigests: [],
  retentionClass: 'workspace-audit',
  sensitivityClass: 'restricted',
  importStatus: 'collected',
  requiredFeatures: [],
  createdAt: '2026-11-21T00:15:00.000Z',
};

type PublishInput = Parameters<typeof publishContainmentEvidenceHandoff>[0];
type Store = NonNullable<PublishInput['store']>;

function publicationInput() {
  const publish = vi.fn<Store['publish']>();
  const inspect = vi.fn<Store['inspect']>();
  const readHandoff = vi.fn<NonNullable<PublishInput['readHandoff']>>();
  readHandoff.mockResolvedValue({ state: 'ready', value: handoff });
  return { evidenceId: handoff.id, readHandoff, store: { publish, inspect } };
}

it('keeps publication gated until both admitted bindings exist', async () => {
  const { evidenceId, readHandoff, store } = publicationInput();
  expect(await publishContainmentEvidenceHandoff({ evidenceId, readHandoff })).toEqual({
    state: 'unavailable',
    owner: 'server-work',
    reason: 'disabled',
  });
  expect(await publishContainmentEvidenceHandoff({ evidenceId, store })).toEqual({
    state: 'unavailable',
    owner: 'control-kernel',
    reason: 'disabled',
  });
  expect(readHandoff).not.toHaveBeenCalled();
  expect(store.publish).not.toHaveBeenCalled();
  expect(store.inspect).not.toHaveBeenCalled();
});

it('requires the exact redacted handoff from Core before posting an owner write', async () => {
  const input = publicationInput();
  expect(await publishContainmentEvidenceHandoff({ ...input, evidenceId: 'different' })).toEqual({
    state: 'ready',
    value: { state: 'conflict' },
  });
  input.readHandoff.mockResolvedValue({
    state: 'ready',
    value: { ...handoff, rawEvidenceRefs: [{ kind: 'attachment', ref: 'synthetic-raw-ref' }] },
  });
  expect(await publishContainmentEvidenceHandoff(input)).toEqual({
    state: 'ready',
    value: { state: 'conflict' },
  });
  input.readHandoff.mockResolvedValue({ state: 'ready', value: null });
  expect(await publishContainmentEvidenceHandoff(input)).toEqual({
    state: 'ready',
    value: { state: 'unknown' },
  });
  expect(input.store.publish).not.toHaveBeenCalled();
  expect(input.store.inspect).not.toHaveBeenCalled();
});

it('propagates typed owner refusal and inspects an ambiguous write once', async () => {
  const input = publicationInput();
  input.store.publish
    .mockResolvedValueOnce({ state: 'unavailable', owner: 'server-work', reason: 'missing' })
    .mockImplementationOnce(() => {
      throw new Error('Lost worker ACK');
    });
  expect(await publishContainmentEvidenceHandoff(input)).toEqual({
    state: 'unavailable',
    owner: 'server-work',
    reason: 'missing',
  });
  expect(input.store.inspect).not.toHaveBeenCalled();
  input.store.inspect.mockResolvedValueOnce({ state: 'ready', value: { state: 'absent' } });
  expect(await publishContainmentEvidenceHandoff(input)).toEqual({
    state: 'ready',
    value: { state: 'unknown' },
  });
  expect(input.store.publish).toHaveBeenCalledTimes(2);
  expect(input.store.inspect).toHaveBeenCalledExactlyOnceWith(handoff);
});

it('publishes the same bundle once in the Server journal and inspects the original after reopening', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-server-work-evidence-'));
  const dbPath = join(root, 'state.sqlite');
  const mainDb = new Database(dbPath);
  try {
    migrate(drizzle(mainDb), {
      migrationsFolder: fileURLToPath(
        new URL('../../drizzle/services/server-work/', import.meta.url)
      ),
    });
    expect(() =>
      mainDb.transaction(() => publishServerWorkContainmentEvidence(mainDb, handoff))()
    ).toThrow();
  } finally {
    mainDb.close();
  }

  const require = createRequire(import.meta.url);
  const loader = pathToFileURL(require.resolve('tsx/esm/api')).href;
  const worker = new Worker(
    `
    const { parentPort, workerData } = require('node:worker_threads');
    (async () => {
      const { tsImport } = await import(workerData.loader);
      const Database = (await import(workerData.sqliteUrl)).default;
      const { publishServerWorkContainmentEvidence } =
        await tsImport(workerData.evidenceUrl, workerData.testUrl);
      const db = new Database(workerData.dbPath, { fileMustExist: true });
      db.pragma('synchronous = FULL');
      const publish = db.transaction((record) => publishServerWorkContainmentEvidence(db, record));
      parentPort.on('message', (record) => {
        try {
          publish.immediate(record);
          parentPort.postMessage('committed');
        } catch {
          parentPort.postMessage('refused');
        }
      });
    })().catch((error) => { throw error; });
  `,
    {
      eval: true,
      workerData: {
        loader,
        dbPath,
        testUrl: import.meta.url,
        evidenceUrl: new URL('./server-work-evidence.ts', import.meta.url).href,
        sqliteUrl: pathToFileURL(require.resolve('better-sqlite3')).href,
      },
    }
  );

  const write = (record: ServerEvidenceBundleRecord) =>
    new Promise<void>((resolve, reject) => {
      worker.once('message', (ack: unknown) =>
        ack === 'committed' ? resolve() : reject(new Error('Publication refused.'))
      );
      worker.postMessage(record);
    });
  // Keep a startup failure visible to the test even if a rejected operation would be caught.
  const stopped = new Promise<never>((_resolve, reject) => worker.once('error', reject));
  const input = publicationInput();
  input.store.publish.mockImplementation(async (record) => {
    await write(record);
    throw new Error('Original write acknowledgement was lost.');
  });
  input.store.inspect.mockImplementation(async (record) => {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      return { state: 'ready', value: inspectServerWorkContainmentEvidence(db, record) };
    } finally {
      db.close();
    }
  });

  try {
    expect(await Promise.race([stopped, publishContainmentEvidenceHandoff(input)])).toEqual({
      state: 'ready',
      value: { state: 'published' },
    });
    expect(input.store.publish).toHaveBeenCalledExactlyOnceWith(handoff);
    expect(input.store.inspect).toHaveBeenCalledExactlyOnceWith(handoff);

    await Promise.race([stopped, write(handoff)]);
    const conflicting = { ...handoff, summary: 'A different summary for the same ID.' };
    input.readHandoff.mockResolvedValue({ state: 'ready', value: conflicting });
    expect(await Promise.race([stopped, publishContainmentEvidenceHandoff(input)])).toEqual({
      state: 'ready',
      value: { state: 'conflict' },
    });

    const retained = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      expect(retained.prepare('SELECT count(*) FROM evidence_bundles').pluck().get()).toBe(1);
      expect(inspectServerWorkContainmentEvidence(retained, handoff)).toEqual({
        state: 'published',
      });
    } finally {
      retained.close();
    }
  } finally {
    await worker.terminate();
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

it('uses the exact admitted Core handoff and covers Server evidence at FULL', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'control-server-work-evidence-')));
  ensureLayout(root);
  const path = serverStoragePath(root, 'server-work');
  const corePath = coreDbPath(root);
  const reads = new Int32Array(new SharedArrayBuffer(12));
  const syncValues = new Int32Array(new SharedArrayBuffer(4));
  Atomics.store(syncValues, 0, -1);
  workerProbes.handoffRead = { path: corePath, reads };
  workerProbes.writerSync = { path, values: syncValues };
  onTestFinished(async () => {
    workerProbes.handoffRead = undefined;
    workerProbes.writerSync = undefined;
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

  const containmentBundle: ServerEvidenceBundleRecord = {
    id: 'fixture-original-containment',
    owner: { kind: 'server' },
    threadId: null,
    turnId: null,
    goalId: null,
    launchId: null,
    backendType: null,
    sourceKind: 'security-containment',
    summary: 'Original containment handoff.',
    rawEvidenceRefs: [],
    redactedEvidenceRefs: [{ kind: 'audit', ref: 'fixture-original-audit' }],
    contentDigests: [],
    retentionClass: 'workspace-audit',
    sensitivityClass: 'restricted',
    importStatus: 'collected',
    requiredFeatures: [],
    createdAt: '2026-11-21T00:00:00.000Z',
  };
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
  const action = 'security.containment-evidence';
  const auditEventId = deriveEntityId('aud', [action, containmentBundle.id]);
  const audit = prepareAuditEvent({
    auditEventId,
    action,
    workspaceId: null,
    category: 'system',
    outcome: 'succeeded',
    resource: `evidence:${containmentBundle.id}`,
    summary: containmentBundle.summary,
    now: new Date(containmentBundle.createdAt),
    kernelEvidence: {
      kind: action,
      evidenceId: containmentBundle.id,
      sourceKind: 'security-containment',
      backendType: null,
      redactedEvidenceRefs: [{ kind: 'audit', ref: 'fixture-original-audit' }],
      contentDigests: [],
    },
  });
  await writer.write(`core:${corePath}`, [prepareAuditEventStatement(audit)]);
  const bound = await writer.bindServerWorkOwner(root, serverWorkReaders, {
    containmentEvidenceHandoff: true,
  });
  if (bound.state !== 'ready') throw new Error('Expected admitted Server work.');
  const postMessage = Worker.prototype.postMessage;
  const posted = vi.spyOn(Worker.prototype, 'postMessage');
  try {
    await expect(bound.value.publishContainment('absent-handoff')).resolves.toEqual({
      state: 'ready',
      value: { state: 'unknown' },
    });
    expect(posted.mock.calls.some(([message]) => message.operation === 'server-work-owner')).toBe(
      false
    );

    let changed = 0;
    posted.mockImplementation(function (this: NativeWorker, frame: unknown, transferList) {
      const message = postedCommand(frame);
      if (message?.operation !== 'server-work-owner')
        return postMessage.call(this, frame, transferList);
      if (!isCoreWriteWireCommandEnvelope(frame)) throw new Error('Missing write envelope');
      changed++;
      return postMessage.call(this, {
        ...frame,
        command: { ...message, openingRequestId: message.openingRequestId + 1 },
      });
    });
    await expect(bound.value.publishContainment(containmentBundle.id)).resolves.toEqual(
      serverWorkHeld
    );
    expect(changed).toBe(1);
  } finally {
    posted.mockRestore();
  }

  const pause = getCoreWriteTestSeams().pauseWorkerAt('after-commit-before-reply', {
    databaseKey: `server-owner:${path}`,
    operation: 'server-work-owner',
  });
  onTestFinished(() => pause.disarm());
  let acknowledged = false;
  const publication = bound.value.publishContainment(containmentBundle.id).then((result) => {
    acknowledged = true;
    return result;
  });
  try {
    await pause.reached;
    expect(acknowledged).toBe(false);
    expect(Atomics.load(syncValues, 0)).toBe(2);
  } finally {
    pause.release();
    pause.disarm();
  }
  await expect(publication).resolves.toEqual({ state: 'ready', value: { state: 'published' } });
  await expect(bound.value.publishContainment(containmentBundle.id)).resolves.toEqual({
    state: 'ready',
    value: { state: 'published' },
  });
  await writer.write(`core:${corePath}`, [
    {
      mode: 'run',
      sql: 'UPDATE audit_events SET summary=? WHERE audit_event_id=?',
      parameters: ['A divergent handoff for the same ID.', auditEventId],
    },
  ]);
  await expect(bound.value.publishContainment(containmentBundle.id)).resolves.toEqual({
    state: 'ready',
    value: { state: 'conflict' },
  });
  expect(Atomics.load(reads, 0)).toBeGreaterThanOrEqual(5);
  expect(Atomics.load(reads, 1)).toBe(Atomics.load(reads, 0));
  expect(Atomics.load(reads, 2)).toBe(Atomics.load(reads, 0));
  await writer.closeServerOwner(root, 'server-work');
  await expect(bound.value.publishContainment(containmentBundle.id)).resolves.toEqual(
    serverWorkHeld
  );
});
