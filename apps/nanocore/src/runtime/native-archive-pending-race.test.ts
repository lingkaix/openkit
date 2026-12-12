import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initializeDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import { commandRequestKey, FsStore } from '../lib/store.js';
import { readCommandRequestRecordsFromSqlite } from '../storage/command-request-records.js';
import {
  CONTROL_PENDING_PLAN_BYTES,
  type ControlPendingPlan,
  controlPendingPlanInputs,
} from '../storage/control-store-pending-plan.js';
import {
  ControlProductEntrySchema,
  openControlStoreProductReadHandle,
} from '../storage/control-store-product-records.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { openWorkspaceDb } from '../storage/db.js';
import {
  pendingPlanStagePath,
  plannedRetainedProductJson,
  prepareProductFile,
} from '../storage/immutable-content.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import {
  copyRetainedPendingHistory,
  reviseGoalIntent,
  seedEndedGoalTask,
  workspaceEvidence,
} from '../test-support/boot-walk-evidence.js';
import { initializeTestCore } from '../test-support/store.js';
import { archiveThread, createThread } from '../thread-routes.js';
import { commandInputHash, runIdempotentCommand } from './idempotent-command.js';
import {
  archiveThreadWithCloseout,
  raiseRecordedPendingRequest,
  recoverPendingRequestsAtBoot,
  respondRecordedApproval,
} from './pending-request-flow.js';
import {
  pendingRequestItemId,
  pendingRequestSystemActor,
  readPendingRequest,
  validateCanonicalLoad,
} from './pending-requests.js';

const archiveReadFault = vi.hoisted(() => ({
  gate: undefined as Int32Array | undefined,
  planIo: undefined as Int32Array | undefined,
  failPlanCopy: false,
  failPlanClose: false,
  planCloseFailures: 0,
  planCopyFailures: 0,
  workers: 0,
}));

vi.mock('node:fs/promises', async (load) => {
  const fs = await load<typeof import('node:fs/promises')>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const file = await fs.open(...args);
      if (archiveReadFault.failPlanCopy && args[1] === 'wx' && String(args[0]).endsWith('.tmp')) {
        const write = file.write;
        file.write = (async (...parts: unknown[]) => {
          await Reflect.apply(write, file, parts);
          archiveReadFault.failPlanCopy = false;
          archiveReadFault.planCopyFailures++;
          throw Object.assign(new Error('Partial encoded plan copy refused'), { code: 'EIO' });
        }) as typeof file.write;
      }
      if (archiveReadFault.failPlanClose && args[1] === 'wx' && String(args[0]).endsWith('.tmp')) {
        const close = file.close;
        file.close = async () => {
          await close.call(file);
          archiveReadFault.failPlanClose = false;
          archiveReadFault.planCloseFailures++;
          throw Object.assign(new Error('Encoded plan close refused'), { code: 'EIO' });
        };
      }
      return file;
    },
  };
});

/** Replaces the staged plan for a writer fault, keeping the original body's staging ownership. */
async function replaceGroupedPlan(
  scope: ReturnType<typeof nativeProductScope>,
  reference: ControlPendingPlan['plan'],
  bytes: Buffer
): Promise<ControlPendingPlan['plan']> {
  const root = scope.contentMount.root;
  const staged = await prepareProductFile(
    scope.contentMount,
    scope.owner,
    join(dirname(dirname(root)), 'runtime', 'staging'),
    bytes
  );
  const temporary = staged.publication.temporary;
  const stage = pendingPlanStagePath(root, temporary);
  renameSync(pendingPlanStagePath(root, reference.temporary), stage);
  renameSync(join(root, temporary), join(stage, 'plan'));
  return {
    ...reference,
    temporary,
    byteLength: staged.content.byteLength,
    contentDigest: staged.content.reference.contentDigest,
  };
}

// Private interception runs the actual entry and fails a real read only after owner initialization.
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        archiveReadFault.workers++;
        if (!archiveReadFault.gate && !archiveReadFault.planIo) {
          super(filename, options);
          return;
        }
        const entry = options?.eval
          ? String(filename)
          : `import(${JSON.stringify(String(filename))});`;
        super(
          `const {workerData} = require('node:worker_threads');
        const Database = require(workerData.databaseModule);
        if (workerData.planIo) {
          const fs = require('node:fs');
          const files = require('node:fs/promises');
          const {syncBuiltinESMExports} = require('node:module');
          const open = files.open;
          const link = fs.linkSync;
          const io = workerData.planIo;
          let measuredPlan = false;
          const firstSynced = Promise.withResolvers();
          files.open = async function(path, ...args) {
            const origin = String(new Error().stack);
            const opensPlan = origin.includes('prepareControlPendingPlan');
            const mode = Atomics.load(io, 0);
            if (mode === 5 && opensPlan) {
              Atomics.add(io, 2, 1);
              throw Object.assign(new Error('plan open failed'), {code: 'EIO'});
            }
            const file = await open(path, ...args);
            const read = file.read.bind(file);
            if (mode === 4 && opensPlan) {
              file.read = async (buffer) => {
                Atomics.add(io, 2, 1);
                return {bytesRead: 0, buffer};
              };
            }
            if (mode === 1 && !measuredPlan && opensPlan) {
              measuredPlan = true;
              file.read = async (buffer, offset, length, position) => {
                Atomics.store(io, 1, Math.max(Atomics.load(io, 1), length));
                return read(buffer, offset, length, position);
              };
            }
            if (mode === 2 && origin.includes('preparePrivateControlContent') &&
                String(path).endsWith('.tmp')) {
              const part = Atomics.add(io, 1, 1);
              if (part === 0) {
                const sync = file.sync.bind(file);
                file.sync = async () => { await sync(); firstSynced.resolve(); };
              }
              if (part === 1) {
                file.read = async (buffer) => {
                  await firstSynced.promise;
                  return {bytesRead: 0, buffer};
                };
                Atomics.add(io, 2, 1);
              }
            }
            return file;
          };
          fs.linkSync = function(...args) {
            const mode = Atomics.load(io, 0);
            if (String(new Error().stack).includes('linkStagedFiles') &&
                (mode === 3 || (mode === 6 && Atomics.add(io, 1, 1) === 1))) {
              Atomics.add(io, 2, 1);
              throw Object.assign(new Error('grouped link failed'), {code: 'EIO'});
            }
            return link(...args);
          };
          syncBuiltinESMExports();
        }
        const original = Database.prototype.prepare;
        Database.prototype.prepare = function(sql) {
          if (workerData.gate && sql === 'SELECT 1 FROM idempotency_requests WHERE request_key=? AND expires_at>?' &&
              Atomics.compareExchange(workerData.gate, 0, 1, 0) === 1) {
            Atomics.add(workerData.gate, 1, 1);
            return original.call(this, 'SELECT * FROM temp.__archive_receipt_read_fault__');
          }
          return original.call(this, sql);
        };${entry}`,
          {
            ...options,
            eval: true,
            workerData: {
              databaseModule: createRequire(import.meta.url).resolve('better-sqlite3'),
              gate: archiveReadFault.gate,
              planIo: archiveReadFault.planIo,
            },
          }
        );
      }
    },
  };
});

const userId = 'usr_00000000-0000-7000-8000-000000000001';
const actor = { kind: 'local', userId } as const;
const roots: string[] = [];
const readers: ReturnType<typeof openControlStoreProductReadHandle>[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  closeFixtureReaders();
  await shutdownControlStoreWorkerClient();
  archiveReadFault.gate = undefined;
  archiveReadFault.planIo = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Releases only this test's read snapshots after their consumers settle. */
function closeFixtureReaders() {
  for (const reader of readers.splice(0)) reader.close();
}

/** Reopens the same fixture scope after its actual Native close acknowledgement. */
function reopenFixtureReader(f: Awaited<ReturnType<typeof fixture>>) {
  const scope = nativeProductScope(f.root, f.turn.owner);
  f.reader = openControlStoreProductReadHandle(scope.path, scope.owner);
  readers.push(f.reader);
}

/** Creates the original running Turn and command receipts through their native owners. */
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'native-archive-pending-race-'));
  roots.push(root);
  initializeTestCore(root);
  initializeDefaultKnowledgeBaseId({
    dataRoot: root,
    scope: { kind: 'server' },
    knowledgeBaseId: allocateEntityId('kb'),
  });
  const store = new FsStore({ dataRoot: root });
  const workspace = await store.createWorkspace('Archive Pending race');
  const dependencies = {
    store,
    inflightCommands: new WeakMap(),
    repositoryWorkspaceDb: (workspaceId: string) => openWorkspaceDb(root, workspaceId),
  } satisfies Parameters<typeof archiveThread>[1];
  const thread = await createThread(
    {
      requestId: randomUUID(),
      workspaceId: workspace.id,
      name: 'Original Thread',
      visibility: 'workspace',
    },
    dependencies,
    userId
  );
  const turnInput = {
    requestId: randomUUID(),
    workspaceId: workspace.id,
    threadId: thread.id,
    input: 'Keep the original Turn running',
  };
  const turn = await runIdempotentCommand({
    store,
    inflightCommands: dependencies.inflightCommands,
    command: 'turn.start',
    requestId: turnInput.requestId,
    scope: { workspaceId: workspace.id, threadId: thread.id },
    input: turnInput,
    responseKind: 'turn',
    execute: (commandReceipt) =>
      store.createTurn(
        workspace.id,
        thread.id,
        turnInput.input,
        { kind: 'user', id: userId },
        null,
        { commandReceipt }
      ),
    replay: (record) => store.getTurnById(record.response.id),
    responseId: (result) => result.id,
  });
  const scope = nativeProductScope(root, { kind: 'workspace', workspaceId: workspace.id });
  const reader = openControlStoreProductReadHandle(scope.path, scope.owner);
  readers.push(reader);
  const requestId = randomUUID();
  const raise = {
    requestId,
    workspaceId: workspace.id,
    threadId: thread.id,
    raisingTurnId: turn.id,
    requestItemId: pendingRequestItemId(requestId, 'request'),
    kind: 'approval' as const,
    requesterKind: 'person' as const,
    responsibleUserId: userId,
    governedIntent: { operation: 'thread.archive-race-review' },
    approval: {
      kind: 'permission' as const,
      title: 'Review the original request',
      description: 'Keep this request and its original raising Turn intact.',
    },
    now: turn.startedAt!,
  };
  const archive = { requestId: randomUUID(), workspaceId: workspace.id, threadId: thread.id };
  return { root, store, workspace, thread, turn, reader, raise, archive, dependencies };
}

/** Exact committed rows expose partial metadata, sequence, Pending, receipt and Audit effects. */
function committedRows(reader: ReturnType<typeof openControlStoreProductReadHandle>) {
  return Object.fromEntries(
    [
      'control_workspaces',
      'control_threads',
      'control_turns',
      'lifecycle_original_commits',
      'control_product_entries',
      'pending_requests',
      'control_work_observations',
      'runtime_evidence',
      'control_executions',
      'control_execution_steps',
      'idempotency_requests',
      'audit_events',
    ].map((table) => [
      table,
      reader.sqlite
        .prepare(`SELECT * FROM ${table}`)
        .all()
        .map((row) => JSON.stringify(row))
        .sort(),
    ])
  );
}

describe('native standalone archive and concurrent Pending raise', () => {
  it('contains a scheduled archive receipt read failure before effects and keeps a sibling Workspace usable', async () => {
    archiveReadFault.gate = new Int32Array(new SharedArrayBuffer(8));
    const f = await fixture();
    const siblingWorkspace = await f.store.createWorkspace('Healthy sibling Workspace');
    const before = committedRows(f.reader);
    const originalThread = structuredClone(f.store.getThread(f.workspace.id, f.thread.id));
    const workersBefore = archiveReadFault.workers;
    // Owner-created authority is valid before this one-shot SQLite read fault is armed.
    Atomics.store(archiveReadFault.gate, 0, 1);
    // Expected RED: the scheduled pre-effect read escapes and loses local settlement/worker service.
    await expect(archiveThread(f.archive, f.dependencies, actor)).rejects.toMatchObject({
      code: 'sql-failed',
      commit: 'not-committed',
    });
    expect(Atomics.load(archiveReadFault.gate, 1)).toBe(1);
    expect(committedRows(f.reader)).toEqual(before);
    expect(f.store.getThread(f.workspace.id, f.thread.id)).toEqual(originalThread);
    // Check refusal containment before the sibling can lazily open a pool worker.
    expect(archiveReadFault.workers).toBe(workersBefore);
    const siblingInput = {
      requestId: randomUUID(),
      workspaceId: siblingWorkspace.id,
      name: 'After archive read refusal',
      visibility: 'workspace' as const,
    };
    const sibling = await createThread(siblingInput, f.dependencies, userId);
    expect(sibling).toMatchObject({ status: 'active', name: siblingInput.name });
    const scope = nativeProductScope(f.root, {
      kind: 'workspace',
      workspaceId: siblingWorkspace.id,
    });
    const reader = openControlStoreProductReadHandle(scope.path, scope.owner);
    readers.push(reader);
    const receipts = readCommandRequestRecordsFromSqlite(reader.sqlite);
    expect(receipts).toMatchObject([
      {
        command: 'thread.create',
        requestId: siblingInput.requestId,
        response: { kind: 'thread', id: sibling.id },
      },
    ]);
    expect(await createThread(siblingInput, f.dependencies, userId)).toEqual(sibling);
    expect(readCommandRequestRecordsFromSqlite(reader.sqlite)).toEqual(receipts);
    expect(committedRows(f.reader)).toEqual(before);

    // DX Write And Space Budget pins this already-open database to its worker.
    const workersBeforeOriginalScope = archiveReadFault.workers;
    const originalScopeInput = {
      requestId: randomUUID(),
      workspaceId: f.workspace.id,
      name: 'Original Workspace after archive read refusal',
      visibility: 'workspace' as const,
    };
    const originalScopeThread = await createThread(originalScopeInput, f.dependencies, userId);
    expect(originalScopeThread).toMatchObject({
      status: 'active',
      name: originalScopeInput.name,
      owner: { kind: 'workspace', workspaceId: f.workspace.id },
    });
    expect(f.store.getThread(f.workspace.id, f.thread.id)).toEqual(originalThread);
    expect(archiveReadFault.workers).toBe(workersBeforeOriginalScope);
  });

  it('refuses archive when an unseen real raise commits after the empty Main census', async () => {
    const f = await fixture();
    const originalTurn = structuredClone(f.store.getTurnById(f.turn.id));
    const originalThread = structuredClone(f.store.getThread(f.workspace.id, f.thread.id));
    const originalReceipts = readCommandRequestRecordsFromSqlite(f.reader.sqlite);
    expect(originalTurn.status).toBe('running');
    expect(originalReceipts.map((receipt) => receipt.command).sort()).toEqual([
      'thread.create',
      'turn.start',
    ]);
    expect(f.reader.sqlite.prepare('SELECT * FROM pending_requests').all()).toEqual([]);

    const nativeUpdate = f.store.updateThread.bind(f.store);
    let committedBeforeArchive: ReturnType<typeof committedRows> | undefined;
    let raised: Awaited<ReturnType<typeof raiseRecordedPendingRequest>> | undefined;
    const boundary = vi.spyOn(f.store, 'updateThread').mockImplementationOnce(async (...args) => {
      expect(args.slice(0, 3)).toEqual([f.workspace.id, f.thread.id, { status: 'archived' }]);
      expect(args[3]?.receipt.command).toBe('thread.archive');
      // The real archive owner reaches this boundary only after its empty census selected no closeout.
      expect(f.reader.sqlite.prepare('SELECT * FROM pending_requests').all()).toEqual([]);
      raised = await raiseRecordedPendingRequest(f.store, f.reader.sqlite, f.raise);
      expect(raised).toMatchObject({
        requestId: f.raise.requestId,
        raisingTurnId: f.turn.id,
        requestItemId: f.raise.requestItemId,
        state: 'pending',
        claim: 'unclaimed',
        disposition: null,
        publicationTurnId: null,
        delivery: 'undelivered',
      });
      const currentTurn = f.store.getTurnById(f.turn.id);
      expect(currentTurn).toEqual({
        ...originalTurn,
        items: [expect.objectContaining({ id: f.raise.requestItemId, type: 'approval-request' })],
      });
      expect(validateCanonicalLoad(raised, [currentTurn], originalReceipts)).toBeNull();
      committedBeforeArchive = committedRows(f.reader);
      // Only ordering is intercepted. The original method must post the actual native archive tuple.
      return nativeUpdate(...args);
    });

    // Expected RED: stale empty-census archive succeeds, or returns a different refusal, after raise ACK.
    await expect(archiveThread(f.archive, f.dependencies, actor)).rejects.toMatchObject({
      status: 409,
      code: 'thread_busy',
    });
    expect(boundary).toHaveBeenCalledTimes(1);
    expect(committedBeforeArchive).toBeDefined();
    expect(committedRows(f.reader)).toEqual(committedBeforeArchive);
    expect(f.store.getThread(f.workspace.id, f.thread.id)).toEqual(originalThread);
    expect(readPendingRequest(f.reader.sqlite, f.raise.requestId)).toEqual(raised);
    expect(readCommandRequestRecordsFromSqlite(f.reader.sqlite)).toEqual(originalReceipts);
    expect(
      f.reader.sqlite
        .prepare('SELECT * FROM audit_events WHERE request_id = ?')
        .all(f.archive.requestId)
    ).toEqual([]);
    expect(f.store.listThreadTurns(f.workspace.id, f.thread.id)).toEqual([
      {
        ...originalTurn,
        items: [expect.objectContaining({ id: f.raise.requestItemId, type: 'approval-request' })],
      },
    ]);
    const reopened = new FsStore({ dataRoot: f.root });
    expect(reopened.getThread(f.workspace.id, f.thread.id)).toEqual(originalThread);
    expect(reopened.getTurnById(f.turn.id)).toEqual(f.store.getTurnById(f.turn.id));
  });

  it('permits archive with only the original running Turn and refuses a later real raise', async () => {
    const f = await fixture();
    const originalTurn = structuredClone(f.store.getTurnById(f.turn.id));
    const originalReceipts = readCommandRequestRecordsFromSqlite(f.reader.sqlite);
    const archived = await archiveThread(f.archive, f.dependencies, actor);
    expect(archived).toMatchObject({ id: f.thread.id, status: 'archived' });
    expect(f.store.getTurnById(f.turn.id)).toEqual(originalTurn);
    const receipts = readCommandRequestRecordsFromSqlite(f.reader.sqlite);
    expect(receipts.filter((receipt) => receipt.requestId !== f.archive.requestId)).toEqual(
      originalReceipts
    );
    expect(receipts.filter((receipt) => receipt.requestId === f.archive.requestId)).toMatchObject([
      { command: 'thread.archive', response: { kind: 'thread', id: f.thread.id } },
    ]);
    expect(
      f.reader.sqlite
        .prepare('SELECT action, outcome FROM audit_events WHERE request_id = ?')
        .all(f.archive.requestId)
    ).toEqual([{ action: 'thread.archive', outcome: 'succeeded' }]);
    const beforeRaise = committedRows(f.reader);

    await expect(
      raiseRecordedPendingRequest(f.store, f.reader.sqlite, f.raise)
    ).rejects.toMatchObject({ status: 409 });
    expect(committedRows(f.reader)).toEqual(beforeRaise);
    expect(readPendingRequest(f.reader.sqlite, f.raise.requestId)).toBeNull();
    expect(f.store.getThread(f.workspace.id, f.thread.id)).toEqual(archived);
    expect(f.store.listThreadTurns(f.workspace.id, f.thread.id)).toEqual([originalTurn]);
    expect(originalTurn).toMatchObject({ status: 'running', completedAt: null, items: [] });

    expect(await archiveThread(f.archive, f.dependencies, actor)).toEqual(archived);
    expect(committedRows(f.reader)).toEqual(beforeRaise);
  });

  it('settles a queued Pending raise and archive refusal before ordered close and keeps a sibling usable', async () => {
    const f = await fixture();
    const client = getControlStoreWorkerClient();
    const nativePending = client.pendingCommand.bind(client);
    const nativeArchive = client.transition.bind(client);
    const pendingPacket = Promise.withResolvers<Parameters<typeof nativePending>>();
    const archivePacket = Promise.withResolvers<Parameters<typeof nativeArchive>>();
    const pendingResult = Promise.withResolvers<Awaited<ReturnType<typeof nativePending>>>();
    const archiveResult = Promise.withResolvers<Awaited<ReturnType<typeof nativeArchive>>>();
    const closeResult = Promise.withResolvers<void>();
    const originalThread = structuredClone(f.store.getThread(f.workspace.id, f.thread.id));
    const originalTurn = structuredClone(f.store.getTurnById(f.turn.id));
    const beforeQueue = committedRows(f.reader);

    // Capture production-prepared envelopes before their first post; only real native replies settle them.
    const pendingBoundary = vi.spyOn(client, 'pendingCommand').mockImplementationOnce((...args) => {
      pendingPacket.resolve(args);
      return pendingResult.promise;
    });
    const archiveBoundary = vi.spyOn(client, 'transition').mockImplementationOnce((...args) => {
      archivePacket.resolve(args);
      return archiveResult.promise;
    });
    const raiseAttempt = raiseRecordedPendingRequest(f.store, f.reader.sqlite, f.raise).then(
      (record) => ({ status: 'fulfilled' as const, record }),
      (reason: unknown) => ({ status: 'rejected' as const, reason })
    );
    // The raising owner reads its original Pending row after the genuine Native ACK.
    // Release this supplied reader only after that consumer actually settles.
    const raisedAfterReaderRelease = raiseAttempt.then((result) => {
      const index = readers.indexOf(f.reader);
      if (index !== -1) readers.splice(index, 1);
      f.reader.close();
      return result;
    });
    const pendingArgs = await pendingPacket.promise;
    expect(pendingArgs[1].input).toMatchObject({ action: 'raise', input: f.raise });
    expect(pendingArgs[1].entries).toHaveLength(1);
    expect(committedRows(f.reader)).toEqual(beforeQueue);

    const archiveAttempt = archiveThread(f.archive, f.dependencies, actor).then(
      (thread) => ({ status: 'fulfilled' as const, thread }),
      (reason: unknown) => ({ status: 'rejected' as const, reason })
    );
    const archiveArgs = await archivePacket.promise;
    expect(archiveArgs[0]).toBe(pendingArgs[0]);
    expect(archiveArgs[1].receipt).toMatchObject({
      command: 'thread.archive',
      requestId: f.archive.requestId,
      response: { kind: 'thread', id: f.thread.id },
    });
    expect(archiveArgs[1].products).toMatchObject([
      { kind: 'thread', record: { id: f.thread.id, status: 'archived' } },
    ]);
    expect(committedRows(f.reader)).toEqual(beforeQueue);

    const resume = await client.pauseForDataRootBackup();
    try {
      // The existing hold admits both real envelopes in this order without posting either one yet.
      void nativePending(...pendingArgs).then(pendingResult.resolve, pendingResult.reject);
      void nativeArchive(...archiveArgs).then(archiveResult.resolve, archiveResult.reject);
      // Ordered close must retain work whose archive preparation starts during its own drain.
      void client.close(archiveArgs[0]).then(closeResult.resolve, closeResult.reject);
      expect(committedRows(f.reader)).toEqual(beforeQueue);
    } finally {
      resume();
    }

    // Read at close ACK, before joining the producers; the complete tuple must already be decided.
    await closeResult.promise;
    reopenFixtureReader(f);
    const atClose = committedRows(f.reader);
    const raised = await raisedAfterReaderRelease;
    expect(raised.status).toBe('fulfilled');
    if (raised.status !== 'fulfilled') throw raised.reason;
    expect(await archiveAttempt).toMatchObject({
      status: 'rejected',
      reason: { status: 409, code: 'thread_busy' },
    });
    expect(pendingBoundary).toHaveBeenCalledTimes(1);
    expect(archiveBoundary).toHaveBeenCalledTimes(1);
    pendingBoundary.mockRestore();
    archiveBoundary.mockRestore();

    const afterArchive = committedRows(f.reader);
    expect(afterArchive).toEqual(atClose);
    for (const table of [
      'control_workspaces',
      'control_threads',
      'control_turns',
      'lifecycle_original_commits',
      'idempotency_requests',
      'audit_events',
    ])
      expect(afterArchive[table]).toEqual(beforeQueue[table]);
    expect(afterArchive.pending_requests).toHaveLength(1);
    expect(afterArchive.control_product_entries).toHaveLength(
      beforeQueue.control_product_entries!.length + 1
    );
    expect(readPendingRequest(f.reader.sqlite, f.raise.requestId)).toEqual(raised.record);
    expect(raised.record).toMatchObject({
      state: 'pending',
      claim: 'unclaimed',
      disposition: null,
      publicationTurnId: null,
      delivery: 'undelivered',
    });
    const retainedTurn = f.store.getTurnById(f.turn.id);
    expect(retainedTurn).toEqual({
      ...originalTurn,
      items: [expect.objectContaining({ id: f.raise.requestItemId, type: 'approval-request' })],
    });
    expect(
      validateCanonicalLoad(
        raised.record,
        [retainedTurn],
        readCommandRequestRecordsFromSqlite(f.reader.sqlite)
      )
    ).toBeNull();
    expect(f.store.getThread(f.workspace.id, f.thread.id)).toEqual(originalThread);

    const siblingInput = {
      requestId: randomUUID(),
      workspaceId: f.workspace.id,
      name: 'Independent sibling after archive refusal',
      visibility: 'workspace' as const,
    };
    const sibling = await createThread(siblingInput, f.dependencies, userId);
    expect(sibling).toMatchObject({ status: 'active', name: siblingInput.name });
    expect(sibling.id).not.toBe(f.thread.id);
    expect(f.store.getThread(f.workspace.id, f.thread.id)).toEqual(originalThread);
    expect(f.store.getTurnById(f.turn.id)).toEqual(retainedTurn);
    expect(readPendingRequest(f.reader.sqlite, f.raise.requestId)).toEqual(raised.record);
    expect(
      f.reader.sqlite
        .prepare('SELECT command_name, response_id FROM idempotency_requests WHERE request_id = ?')
        .all(siblingInput.requestId)
    ).toEqual([{ command_name: 'thread.create', response_id: sibling.id }]);
    expect(
      f.reader.sqlite
        .prepare('SELECT action, outcome FROM audit_events WHERE request_id = ?')
        .all(siblingInput.requestId)
    ).toEqual([{ action: 'thread.create', outcome: 'succeeded' }]);
    const beforeReplay = committedRows(f.reader);
    expect(await createThread(siblingInput, f.dependencies, userId)).toEqual(sibling);
    expect(committedRows(f.reader)).toEqual(beforeReplay);
  });

  it('preserves an inspect-only request without treating its contradictory Item as archive authority', async () => {
    const f = await fixture();
    const record = await raiseRecordedPendingRequest(f.store, f.reader.sqlite, f.raise);
    const requestItem = f.store
      .getTurnById(f.turn.id)
      .items.find((item) => item.id === f.raise.requestItemId);
    if (requestItem?.type !== 'approval-request') throw new Error('Real request Item is missing.');
    expect(
      validateCanonicalLoad(
        record,
        [f.store.getTurnById(f.turn.id)],
        readCommandRequestRecordsFromSqlite(f.reader.sqlite)
      )
    ).toBeNull();
    // A real Item revision creates the contradiction through the existing sole native writer.
    const contradictoryItem = await f.store.createItem({
      ...requestItem,
      title: 'Conflicting retained request title',
    });
    const turn = structuredClone(f.store.getTurnById(f.turn.id));
    expect(turn).toMatchObject({
      status: 'running',
      completedAt: null,
      items: [contradictoryItem],
    });
    expect(readPendingRequest(f.reader.sqlite, f.raise.requestId)).toEqual(record);
    expect(
      validateCanonicalLoad(record, [turn], readCommandRequestRecordsFromSqlite(f.reader.sqlite))
    ).toMatchObject({ requestId: f.raise.requestId });
    const beforeArchive = committedRows(f.reader);

    const archived = await archiveThread(f.archive, f.dependencies, actor);
    expect(archived).toMatchObject({ id: f.thread.id, status: 'archived' });
    const afterArchive = committedRows(f.reader);
    for (const table of [
      'control_workspaces',
      'control_turns',
      'lifecycle_original_commits',
      'control_product_entries',
      'pending_requests',
    ])
      expect(afterArchive[table]).toEqual(beforeArchive[table]);
    expect(f.store.listThreadTurns(f.workspace.id, f.thread.id)).toEqual([turn]);
    expect(readPendingRequest(f.reader.sqlite, f.raise.requestId)).toEqual(record);
    expect(
      f.reader.sqlite
        .prepare('SELECT command_name, response_id FROM idempotency_requests WHERE request_id = ?')
        .all(f.archive.requestId)
    ).toEqual([{ command_name: 'thread.archive', response_id: f.thread.id }]);
    expect(
      f.reader.sqlite
        .prepare('SELECT action, outcome FROM audit_events WHERE request_id = ?')
        .all(f.archive.requestId)
    ).toEqual([{ action: 'thread.archive', outcome: 'succeeded' }]);
    expect(afterArchive.idempotency_requests).toHaveLength(
      beforeArchive.idempotency_requests!.length + 1
    );
    expect(afterArchive.audit_events).toHaveLength(beforeArchive.audit_events!.length + 1);
  });

  it('replays the original native archive receipt with an unrelated Item body unavailable', async () => {
    const f = await fixture();
    const item = await f.store.createItem({
      id: allocateEntityId('it'),
      owner: f.turn.owner,
      threadId: f.thread.id,
      turnId: f.turn.id,
      type: 'user-message',
      actor: { kind: 'user', id: userId },
      // This replay fault must remove an acknowledged immutable file.
      text: 'Existing history is not a fresh archive admission dependency on exact replay.'.padEnd(
        70_000,
        '.'
      ),
      status: 'completed',
      createdAt: f.turn.startedAt!,
      completedAt: f.turn.startedAt!,
    });
    const scope = nativeProductScope(f.root, f.turn.owner);
    const client = getControlStoreWorkerClient();
    const nativeTransition = client.transition.bind(client);
    let originalArgs: Parameters<typeof nativeTransition> | undefined;
    const boundary = vi.spyOn(client, 'transition').mockImplementationOnce((...args) => {
      originalArgs = structuredClone(args);
      return nativeTransition(...args);
    });
    const archived = await archiveThread(f.archive, f.dependencies, actor);
    expect(archived).toMatchObject({ id: f.thread.id, status: 'archived' });
    expect(f.store.getTurnById(f.turn.id)).toMatchObject({
      status: 'running',
      completedAt: null,
      items: [item],
    });
    expect(boundary).toHaveBeenCalledTimes(1);
    boundary.mockRestore();
    if (!originalArgs) throw new Error('Original native archive envelope was not captured.');
    const [database, originalEnvelope] = originalArgs;
    const receipt = readCommandRequestRecordsFromSqlite(f.reader.sqlite).find(
      (record) => record.requestId === f.archive.requestId
    );
    expect(receipt).toMatchObject({
      key: originalEnvelope.receipt.key,
      command: 'thread.archive',
      inputHash: originalEnvelope.receipt.inputHash,
      response: { kind: 'thread', id: f.thread.id },
    });
    expect(Date.parse(receipt!.expiresAt)).toBeGreaterThan(Date.now());
    expect(
      f.reader.sqlite
        .prepare('SELECT action, outcome FROM audit_events WHERE request_id = ?')
        .all(f.archive.requestId)
    ).toEqual([{ action: 'thread.archive', outcome: 'succeeded' }]);
    const row = f.reader.sqlite
      .prepare(
        "SELECT content_json FROM control_product_entries WHERE kind='item' AND turn_id=? AND id=? ORDER BY revision DESC LIMIT 1"
      )
      .get(f.turn.id, item.id) as { content_json: string } | undefined;
    if (!row) throw new Error('Acknowledged native Item descriptor is missing.');
    const content = ControlProductEntrySchema.shape.content.parse(JSON.parse(row.content_json));
    if ('representation' in content.reference)
      throw new Error('The archive replay file-fault fixture must retain a file body.');
    const immutablePath = join(scope.contentMount.root, content.reference.locator.path);
    const originalBytes = readFileSync(immutablePath);
    const beforeReplay = committedRows(f.reader);

    // The real writer must stop before this fixture-only loss of an acknowledged immutable body.
    closeFixtureReaders();
    await shutdownControlStoreWorkerClient();
    const unavailablePath = `${immutablePath}.unavailable-${randomUUID()}`;
    renameSync(immutablePath, unavailablePath);
    expect(existsSync(immutablePath)).toBe(false);
    const immutableDirectoryEntries = readdirSync(dirname(immutablePath)).sort();
    const coldClient = getControlStoreWorkerClient();
    await coldClient.open({
      database,
      path: scope.path,
      dataRoot: f.root,
      create: false,
      initialize: 'workspace',
      productOwner: scope.owner,
      contentMount: scope.contentMount,
    });

    reopenFixtureReader(f);
    // Expected RED: native fresh-history preparation reads the missing body before exact receipt lookup.
    await expect(coldClient.transition(database, originalEnvelope)).resolves.toMatchObject({
      replayed: true,
      response: { kind: 'thread', id: f.thread.id },
    });
    expect(committedRows(f.reader)).toEqual(beforeReplay);
    expect(existsSync(immutablePath)).toBe(false);
    expect(readFileSync(unavailablePath)).toEqual(originalBytes);
    expect(readdirSync(dirname(immutablePath)).sort()).toEqual(immutableDirectoryEntries);

    const conflictingEnvelope = structuredClone(originalEnvelope);
    conflictingEnvelope.receipt.inputHash = commandInputHash({
      ...f.archive,
      threadId: allocateEntityId('th'),
    });
    expect(conflictingEnvelope.receipt.inputHash).not.toBe(originalEnvelope.receipt.inputHash);
    await expect(coldClient.transition(database, conflictingEnvelope)).rejects.toMatchObject({
      commit: 'not-committed',
    });
    expect(committedRows(f.reader)).toEqual(beforeReplay);
    expect(existsSync(immutablePath)).toBe(false);
    expect(readFileSync(unavailablePath)).toEqual(originalBytes);
    expect(readdirSync(dirname(immutablePath)).sort()).toEqual(immutableDirectoryEntries);
  });

  it.each(['lifecycle', 'public'] as const)(
    'refuses %s closeout when a real Turn wins after native packet preparation',
    async (path) => {
      const f = await fixture();
      await raiseRecordedPendingRequest(f.store, f.reader.sqlite, f.raise);
      await f.store.completeTurn(f.turn.id, {
        status: 'completed',
        completedAt: f.turn.startedAt!,
      });
      const request = readPendingRequest(f.reader.sqlite, f.raise.requestId)!;
      const raisingTurn = structuredClone(f.store.getTurnById(f.turn.id));
      const raisingEvents = structuredClone(f.store.getTurnEventsForExport(f.turn.id));
      const receipts = readCommandRequestRecordsFromSqlite(f.reader.sqlite);
      const beforePreparation = committedRows(f.reader);
      expect(request).toMatchObject({
        state: 'pending',
        claim: 'unclaimed',
        publicationTurnId: null,
        delivery: 'undelivered',
      });
      expect(raisingTurn.status).toBe('completed');
      const client = getControlStoreWorkerClient();
      const nativePending = client.pendingCommand.bind(client);
      const packet = Promise.withResolvers<Parameters<typeof nativePending>>();
      const reply = Promise.withResolvers<Awaited<ReturnType<typeof nativePending>>>();
      // The closeout is one grouped Pending decision; its plan's closeout group is the packet here.
      const planned = vi.spyOn(f.store, 'publishPendingPlan');
      // Hold only the real producer's first post; the unchanged packet receives a real native reply.
      const boundary = vi.spyOn(client, 'pendingCommand').mockImplementationOnce((...args) => {
        packet.resolve(args);
        return reply.promise;
      });
      const archiveAttempt = (
        path === 'public'
          ? archiveThread(f.archive, f.dependencies, actor)
          : archiveThreadWithCloseout(
              f.store,
              { openWorkspace: f.dependencies.repositoryWorkspaceDb },
              f.workspace.id,
              f.thread.id,
              { kind: 'user', id: userId }
            )
      ).then(
        (value) => ({ status: 'fulfilled' as const, value }),
        (reason: unknown) => ({ status: 'rejected' as const, reason })
      );
      const args = await packet.promise;
      expect(args[1]).toEqual({
        plan: expect.objectContaining({
          workspaceId: f.workspace.id,
          operation: 'pending-closeout',
        }),
      });
      const group = planned.mock.calls[0]![2].find((candidate) => candidate.kind === 'pending');
      if (group?.kind !== 'pending') throw new Error('The closeout plan has no closeout group.');
      const closeout = group.input;
      let winningTurn: Awaited<ReturnType<typeof f.store.createTurn>>;
      let winningThread: ReturnType<typeof f.store.getThread>;
      let beforeRelease: ReturnType<typeof committedRows>;
      try {
        expect(closeout.input).toMatchObject({
          action: 'closeout',
          workspaceId: f.workspace.id,
          threadId: f.thread.id,
        });
        expect(planned.mock.calls[0]![2]).toContainEqual({
          kind: 'closeout-sources',
          census: [f.raise.requestId],
          expected: [expect.objectContaining({ requestId: f.raise.requestId })],
          events: [],
        });
        expect(closeout.terminal).toMatchObject({
          turn: { expectedRevision: 0, record: { status: 'completed' } },
          execution: null,
          command: null,
          evidence: [],
        });
        expect(closeout.receipt).toBeNull();
        if (path === 'public') {
          const scope = { workspaceId: f.workspace.id, threadId: f.thread.id };
          expect(closeout.admission?.receipt).toMatchObject({
            key: commandRequestKey('thread.archive', f.archive.requestId, scope),
            command: 'thread.archive',
            requestId: f.archive.requestId,
            scope,
            inputHash: commandInputHash(f.archive),
            response: { kind: 'thread', id: f.thread.id },
          });
          expect(closeout.admission?.audit).toMatchObject({
            requestId: f.archive.requestId,
            action: 'thread.archive',
          });
        } else {
          expect(closeout.admission).toBeUndefined();
        }
        expect(committedRows(f.reader)).toEqual(beforePreparation);
        winningTurn = await f.store.createTurn(
          f.workspace.id,
          f.thread.id,
          'Competing Turn admitted before archive closeout',
          { kind: 'user', id: userId },
          null,
          { agentId: null, agentSessionId: null }
        );
        expect(
          f.reader.sqlite
            .prepare(
              "SELECT id, status FROM control_turns WHERE thread_id=? AND status IN ('Queued','Running','Waiting','Cancelling')"
            )
            .all(f.thread.id)
        ).toEqual([{ id: winningTurn.id, status: 'Running' }]);
        winningThread = structuredClone(f.store.getThread(f.workspace.id, f.thread.id));
        beforeRelease = committedRows(f.reader);
      } finally {
        void nativePending(...args).then(reply.resolve, reply.reject);
      }
      const result = await archiveAttempt;
      expect(boundary).toHaveBeenCalledTimes(1);
      boundary.mockRestore();
      planned.mockRestore();
      // A refusal must roll back every selected request, product, original receipt and Audit write.
      expect(committedRows(f.reader)).toEqual(beforeRelease);
      expect(readPendingRequest(f.reader.sqlite, f.raise.requestId)).toEqual(request);
      expect(f.store.getThread(f.workspace.id, f.thread.id)).toEqual(winningThread);
      expect(winningThread.status).toBe('active');
      expect(f.store.getTurnById(f.turn.id)).toEqual(raisingTurn);
      expect(f.store.getTurnEventsForExport(f.turn.id)).toEqual(raisingEvents);
      expect(f.store.getTurnById(winningTurn.id)).toEqual(winningTurn);
      const turns = f.store.listThreadTurns(f.workspace.id, f.thread.id);
      expect(turns.map((turn) => turn.id).sort()).toEqual([f.turn.id, winningTurn.id].sort());
      expect(readCommandRequestRecordsFromSqlite(f.reader.sqlite)).toEqual(receipts);
      expect(
        f.reader.sqlite
          .prepare('SELECT * FROM idempotency_requests WHERE request_id=?')
          .all(f.archive.requestId)
      ).toEqual([]);
      expect(
        f.reader.sqlite
          .prepare('SELECT * FROM audit_events WHERE request_id=?')
          .all(f.archive.requestId)
      ).toEqual([]);
      expect(validateCanonicalLoad(request, turns, receipts)).toBeNull();
      // Expected RED: stale closeout commits or returns a generic precondition instead of thread_busy.
      expect(result).toMatchObject({
        status: 'rejected',
        reason: { status: 409, code: 'thread_busy' },
      });
    }
  );

  it('archives an idle request with one fresh immutable service outcome and refuses later Turn admission', async () => {
    const f = await fixture();
    await raiseRecordedPendingRequest(f.store, f.reader.sqlite, f.raise);
    // This fixture is a Core-local person's request, with no Worker or invented runtime proof.
    await f.store.completeTurn(f.turn.id, {
      status: 'completed',
      completedAt: f.turn.startedAt!,
    });
    const raisingTurn = structuredClone(f.store.getTurnById(f.turn.id));
    const raisingEvents = structuredClone(f.store.getTurnEventsForExport(f.turn.id));
    const before = committedRows(f.reader);
    expect(raisingTurn.status).toBe('completed');
    expect(raisingTurn.agentId ?? null).toBeNull();
    expect(f.store.getTurnLineage(raisingTurn)?.launchId).toBeNull();
    expect(readPendingRequest(f.reader.sqlite, f.raise.requestId)).toMatchObject({
      state: 'pending',
      publicationTurnId: null,
      delivery: 'undelivered',
    });

    // Expected RED: archive prepares a fresh terminal service Turn against already-archived metadata.
    expect(
      await archiveThreadWithCloseout(
        f.store,
        { openWorkspace: f.dependencies.repositoryWorkspaceDb },
        f.workspace.id,
        f.thread.id,
        { kind: 'user', id: userId }
      )
    ).toBe(f.thread.id);
    const archived = f.store.getThread(f.workspace.id, f.thread.id);
    expect(archived).toMatchObject({ id: f.thread.id, status: 'archived' });
    const turns = f.store.listThreadTurns(f.workspace.id, f.thread.id);
    expect(turns).toHaveLength(2);
    const closeout = turns.find((turn) => turn.id !== f.turn.id)!;
    expect(f.store.getTurnLineage(closeout)?.launchId).toBeNull();
    expect(closeout).toMatchObject({
      owner: f.turn.owner,
      threadId: f.thread.id,
      status: 'completed',
      agentId: null,
      triggerSource: { kind: 'system-input' },
      completedAt: expect.any(String),
      items: [
        expect.objectContaining({
          id: pendingRequestItemId(f.raise.requestId, 'ending'),
          type: 'status',
          turnId: closeout.id,
          threadId: f.thread.id,
          causationId: f.raise.requestItemId,
          summary: 'thread-archived',
          status: 'completed',
        }),
      ],
    });
    expect(closeout.items).toHaveLength(1);
    expect(readPendingRequest(f.reader.sqlite, f.raise.requestId)).toMatchObject({
      state: 'ended',
      ending: 'invalidated',
      invalidatingEvent: 'thread-archived',
      endingActor: { kind: 'user', id: userId },
      endedAt: closeout.completedAt,
      publicationTurnId: closeout.id,
      delivery: 'closed-out',
      deliveryTurnId: null,
      claim: 'unclaimed',
      disposition: null,
    });
    const events = f.store.getTurnEventsForExport(closeout.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      workspaceId: f.workspace.id,
      threadId: f.thread.id,
      turnId: closeout.id,
      event: 'turn.completed',
      data: { type: 'turn-completed', stopReason: 'completed', turn: closeout },
    });
    expect(f.store.getTurnById(f.turn.id)).toEqual(raisingTurn);
    expect(f.store.getTurnEventsForExport(f.turn.id)).toEqual(raisingEvents);
    // A lifecycle archive without command admission creates no substitute receipt or Audit.
    expect(committedRows(f.reader).idempotency_requests).toEqual(before.idempotency_requests);
    expect(committedRows(f.reader).audit_events).toEqual(before.audit_events);
    const committed = committedRows(f.reader);
    expect(committed.control_turns).toHaveLength(before.control_turns!.length + 1);
    for (const table of ['runtime_evidence', 'control_executions', 'control_execution_steps'])
      expect(committed[table]).toEqual(before[table]);

    // Archive closeout is the admitted exception; ordinary fresh admission remains forbidden.
    await expect(
      f.store.createTurn(
        f.workspace.id,
        f.thread.id,
        'Fresh work after archive must be refused',
        { kind: 'user', id: userId },
        null,
        { agentId: null, agentSessionId: null }
      )
    ).rejects.toThrow();
    await expect(f.store.updateTurn(closeout.id, { status: 'failed' })).rejects.toThrow();
    expect(committedRows(f.reader)).toEqual(committed);
    // Repeating lifecycle closeout cannot move or republish its outcome. Thread update time may refresh.
    await archiveThreadWithCloseout(
      f.store,
      { openWorkspace: f.dependencies.repositoryWorkspaceDb },
      f.workspace.id,
      f.thread.id,
      { kind: 'user', id: userId }
    );
    const repeated = committedRows(f.reader);
    for (const table of Object.keys(committed).filter((table) => table !== 'control_threads'))
      expect(repeated[table]).toEqual(committed[table]);
    expect(f.store.getTurnById(closeout.id)).toEqual(closeout);
    expect(f.store.getTurnEventsForExport(closeout.id)).toEqual(events);
    const retainedArchived = f.store.getThread(f.workspace.id, f.thread.id);
    expect(retainedArchived).toEqual({ ...archived, updatedAt: expect.any(String) });

    // A new read-only handle opens only after the actual live writer has stopped.
    closeFixtureReaders();
    await shutdownControlStoreWorkerClient();
    const scope = nativeProductScope(f.root, f.turn.owner);
    const cold = openControlStoreProductReadHandle(scope.path, scope.owner);
    readers.push(cold);
    expect(committedRows(cold)).toEqual(repeated);
    const reopened = new FsStore({ dataRoot: f.root });
    expect(reopened.getThread(f.workspace.id, f.thread.id)).toEqual(retainedArchived);
    expect(reopened.getTurnById(f.turn.id)).toEqual(raisingTurn);
    expect(reopened.getTurnById(closeout.id)).toEqual(closeout);
    expect(reopened.getTurnEventsForExport(closeout.id)).toEqual(events);
    const record = readPendingRequest(cold.sqlite, f.raise.requestId)!;
    expect(
      validateCanonicalLoad(
        record,
        reopened.listThreadTurns(f.workspace.id, f.thread.id),
        readCommandRequestRecordsFromSqlite(cold.sqlite)
      )
    ).toBeNull();
  });

  // V1-P vehicle gate: the archive closeout's final group goes stale after planning. Only the Task's
  // Goal changes before A's writer decides; the Task owner accepts it, so the closeout's own input
  // recheck refuses with no prefix and no new name, and a retry archives once.
  it('refuses a grouped archive closeout whose Task Goal changed after planning with no prefix, then archives once', async () => {
    const f = await fixture();
    await raiseRecordedPendingRequest(f.store, f.reader.sqlite, f.raise);
    await f.store.completeTurn(f.turn.id, { status: 'completed', completedAt: f.turn.startedAt! });
    const goalThread = await f.store.createThread(f.workspace.id, 'Goal coordination');
    const goalId = seedEndedGoalTask(f.root, f.workspace.id, {
      taskThreadId: f.thread.id,
      goalThreadId: goalThread.id,
      userId,
    });
    const request = readPendingRequest(f.reader.sqlite, f.raise.requestId);
    const original = workspaceEvidence(f.root, f.workspace.id);
    const publish = f.store.publishPendingPlan.bind(f.store);
    const planned = vi
      .spyOn(f.store, 'publishPendingPlan')
      .mockImplementationOnce(async (...args) => {
        expect(reviseGoalIntent(f.root, f.workspace.id, goalId)).toBe(1);
        return publish(...args);
      });
    const archive = () =>
      archiveThreadWithCloseout(
        f.store,
        { openWorkspace: f.dependencies.repositoryWorkspaceDb },
        f.workspace.id,
        f.thread.id,
        { kind: 'user', id: userId }
      );

    await expect(archive()).rejects.toMatchObject({
      code: 'conflict',
      status: 409,
      message: 'The Pending closeout changed after it was planned.',
    });
    expect(planned).toHaveBeenCalledTimes(1);
    // Zero prefix: the Thread stays active with its one Turn, the request is unchanged, and
    // every file and table but the changed Goal is as planned.
    expect(f.store.getThread(f.workspace.id, f.thread.id).status).toBe('active');
    expect(f.store.listThreadTurns(f.workspace.id, f.thread.id)).toHaveLength(1);
    expect(readPendingRequest(f.reader.sqlite, f.raise.requestId)).toEqual(request);
    const refused = workspaceEvidence(f.root, f.workspace.id);
    expect(refused.files).toEqual(original.files);
    const { goals: plannedGoal, ...plannedRest } = original.content;
    const { goals: changedGoal, ...refusedRest } = refused.content;
    expect(changedGoal).not.toBe(plannedGoal);
    expect(refusedRest).toEqual(plannedRest);

    // A retry plans on the changed Goal and archives once, with one closeout Turn.
    expect(await archive()).toBe(f.thread.id);
    expect(planned).toHaveBeenCalledTimes(2);
    expect(f.store.getThread(f.workspace.id, f.thread.id).status).toBe('archived');
    const turns = f.store.listThreadTurns(f.workspace.id, f.thread.id);
    expect(turns).toHaveLength(2);
    const closeout = turns.find((turn) => turn.id !== f.turn.id)!;
    expect(closeout).toMatchObject({ status: 'completed', threadId: f.thread.id });
    expect(readPendingRequest(f.reader.sqlite, f.raise.requestId)).toMatchObject({
      state: 'ended',
      publicationTurnId: closeout.id,
      delivery: 'closed-out',
    });
  });

  it('archives a census above one writer frame with bounded native plan reads and one completion', async () => {
    const io = new Int32Array(new SharedArrayBuffer(12));
    archiveReadFault.planIo = io;
    const f = await fixture();
    await raiseRecordedPendingRequest(f.store, f.reader.sqlite, f.raise);
    await f.store.completeTurn(f.turn.id, { status: 'completed', completedAt: f.turn.startedAt! });
    const requests = [
      f.raise.requestId,
      ...copyRetainedPendingHistory(f.root, f.workspace.id, f.raise.requestId, 4199),
    ];
    const client = getControlStoreWorkerClient();
    const post = client.pendingCommand.bind(client);
    const staged = vi.spyOn(client, 'pendingCommand').mockImplementationOnce((database, input) => {
      expect(input).toHaveProperty('plan');
      if (!('plan' in input)) throw new Error('Missing grouped closeout reference.');
      expect(input.plan.byteLength).toBeGreaterThan(1024 * 1024);
      expect(input.plan.byteLength).toBeLessThan(CONTROL_PENDING_PLAN_BYTES);
      Atomics.store(io, 0, 1);
      return post(database, input);
    });
    await expect(
      archiveThreadWithCloseout(
        f.store,
        { openWorkspace: f.dependencies.repositoryWorkspaceDb },
        f.workspace.id,
        f.thread.id,
        { kind: 'user', id: userId }
      )
    ).resolves.toBe(f.thread.id);
    expect(staged).toHaveBeenCalledTimes(1);
    const largestRead = Atomics.load(io, 1);
    console.info(`Largest native plan read: ${largestRead} bytes`);
    expect(largestRead).toBeGreaterThan(0);
    expect(largestRead).toBeLessThanOrEqual(64 * 1024);
    const results = f.reader.sqlite
      .prepare(
        "SELECT request_id,publication_turn_id FROM pending_requests WHERE thread_id=? AND delivery='closed-out'"
      )
      .all(f.thread.id) as { request_id: string; publication_turn_id: string }[];
    expect(new Set(results.map(({ request_id }) => request_id))).toEqual(new Set(requests));
    const completions = new Set(results.map(({ publication_turn_id }) => publication_turn_id));
    expect(completions.size).toBe(1);
    expect(f.store.listThreadTurns(f.workspace.id, f.thread.id)).toHaveLength(2);
    const completion = f.store.getTurn(f.workspace.id, f.thread.id, [...completions][0]!);
    expect(completion.status).toBe('completed');
    expect(
      f.store
        .getTurnEventsForExport(completion.id)
        .filter((event) => event.data.type === 'turn-completed')
    ).toHaveLength(1);
  }, 300_000);

  it.each([
    'reference operation',
    'group count',
    'live Thread',
    'Boot operation',
    'authority-loss archive',
  ] as const)(
    'refuses a grouped closeout at the writer with a mismatched %s before effects',
    async (fault) => {
      const f = await fixture();
      await raiseRecordedPendingRequest(f.store, f.reader.sqlite, f.raise);
      // Resolved denials can accumulate behind a busy Thread without increasing the open count.
      await respondRecordedApproval({
        store: f.store,
        sqlite: f.reader.sqlite,
        workspaceId: f.workspace.id,
        threadId: f.thread.id,
        approvalRequestId: f.raise.requestId,
        decision: 'denied',
        actorId: userId,
        coreDb: undefined,
        requestActor: actor,
        dependencies: { openWorkspace: f.dependencies.repositoryWorkspaceDb },
      });
      await f.store.completeTurn(f.turn.id, {
        status: 'completed',
        completedAt: f.turn.startedAt!,
      });
      const other = await f.store.createThread(f.workspace.id, 'Different Thread');
      const original = workspaceEvidence(f.root, f.workspace.id);
      const client = getControlStoreWorkerClient();
      const post = client.pendingCommand.bind(client);
      vi.spyOn(client, 'pendingCommand').mockImplementationOnce(async (database, input) => {
        if (!('plan' in input)) throw new Error('Missing grouped closeout reference.');
        if (fault === 'reference operation')
          return post(database, { plan: { ...input.plan, operation: 'pending-boot' } });
        const scope = nativeProductScope(f.root, f.turn.owner);
        const path = join(
          pendingPlanStagePath(scope.contentMount.root, input.plan.temporary),
          'plan'
        );
        const lines = readFileSync(path, 'utf8').split('\n');
        const header = JSON.parse(lines[0]!);
        if (fault === 'group count') header.groups++;
        if (fault === 'live Thread') header.threadId = other.id;
        if (fault === 'Boot operation') {
          header.operation = 'pending-boot';
          header.threadId = null;
        }
        if (fault === 'authority-loss archive') {
          for (let index = 1; index < lines.length - 1; index++) {
            const frame = JSON.parse(lines[index]!);
            if (frame.kind === 'closeout-sources')
              frame.events = frame.expected.map(({ requestId }: { requestId: string }) => ({
                requestId,
                event: 'membership-revoked',
              }));
            if (frame.kind === 'pending') {
              const actor = pendingRequestSystemActor(null);
              const triggerSource = {
                kind: 'system-input',
                summary: 'Requester authority was lost.',
              };
              const terminal = frame.input.terminal;
              const command = {
                ...frame.input.input,
                actor: { kind: actor.kind, id: actor.id },
                invalidatingEvents: [],
              };
              frame.input.input = command;
              terminal.pending = [command];
              Object.assign(terminal.turn.record, { triggerActor: actor, triggerSource });
              const event = terminal.entries[0];
              const envelope = JSON.parse(event.content.reference.body);
              Object.assign(envelope.data.turn, { triggerActor: actor, triggerSource });
              terminal.entries[0] = {
                ...event,
                ...plannedRetainedProductJson(scope.contentMount, scope.owner, envelope),
              };
            }
            lines[index] = JSON.stringify(frame);
          }
        }
        header.inputs = controlPendingPlanInputs(f.reader.sqlite, f.workspace.id, header.threadId);
        lines[0] = JSON.stringify(header);
        const plan = await replaceGroupedPlan(scope, input.plan, Buffer.from(lines.join('\n')));
        return post(database, {
          plan: { ...plan, operation: header.operation },
        });
      });
      await expect(
        archiveThreadWithCloseout(
          f.store,
          { openWorkspace: f.dependencies.repositoryWorkspaceDb },
          f.workspace.id,
          f.thread.id,
          { kind: 'user', id: userId }
        )
      ).rejects.toMatchObject({ code: 'precondition', commit: 'not-committed' });
      closeFixtureReaders();
      await shutdownControlStoreWorkerClient();
      expect(workspaceEvidence(f.root, f.workspace.id)).toEqual(original);
    },
    90_000
  );

  it.each(['terminal rename', 'terminal clock', 'receipt rename', 'receipt resource'] as const)(
    'refuses an unrelated change in the archive $0 mutation',
    async (form) => {
      const f = await fixture();
      await raiseRecordedPendingRequest(f.store, f.reader.sqlite, f.raise);
      await f.store.completeTurn(f.turn.id, {
        status: 'completed',
        completedAt: f.turn.startedAt!,
      });
      const original = workspaceEvidence(f.root, f.workspace.id);
      const lifecycle = form.startsWith('terminal ');
      const publish = f.store.publishPendingPlan.bind(f.store);
      vi.spyOn(f.store, 'publishPendingPlan').mockImplementationOnce(
        (workspaceId, header, groups, turns) => {
          const target = groups.find((group) => group.kind === 'pending');
          if (!target?.input.terminal) throw new Error('Missing original archive closeout.');
          const owner = lifecycle ? target.input.terminal : target.input.admission;
          if (!owner?.products[0]) throw new Error('Missing original archive mutation.');
          if (form === 'receipt resource')
            target.input.admission!.audit.resource = 'Unrelated resource';
          else if (form === 'terminal clock')
            owner.products[0].record.updatedAt = '2001-01-01T00:00:00.000Z';
          else owner.products[0].record.name = 'Independent rename';
          return publish(workspaceId, header, groups, turns);
        }
      );
      const result = !lifecycle
        ? archiveThread(f.archive, f.dependencies, actor)
        : archiveThreadWithCloseout(
            f.store,
            { openWorkspace: f.dependencies.repositoryWorkspaceDb },
            f.workspace.id,
            f.thread.id,
            { kind: 'user', id: userId }
          );
      await expect(result).rejects.toMatchObject({ code: 'precondition', commit: 'not-committed' });
      closeFixtureReaders();
      await shutdownControlStoreWorkerClient();
      expect(workspaceEvidence(f.root, f.workspace.id)).toEqual(original);
    },
    90_000
  );

  async function preparePersonFreeze(secondRequest: boolean) {
    const f = await fixture();
    const pending = {
      openWorkspace: f.dependencies.repositoryWorkspaceDb,
      agentAuthority: () => true,
    };
    const requests = [f.raise];
    if (secondRequest) {
      const requestId = randomUUID();
      requests.push({
        ...f.raise,
        requestId,
        requestItemId: pendingRequestItemId(requestId, 'request'),
      });
    }
    for (const request of requests) {
      await raiseRecordedPendingRequest(f.store, f.reader.sqlite, request);
      await respondRecordedApproval({
        store: f.store,
        sqlite: f.reader.sqlite,
        workspaceId: f.workspace.id,
        threadId: f.thread.id,
        approvalRequestId: request.requestId,
        decision: 'denied',
        actorId: userId,
        coreDb: undefined,
        requestActor: actor,
        dependencies: pending,
      });
    }
    return { f, pending, requests };
  }

  it('delivers the intact grouped Boot person freeze', async () => {
    const { f, pending, requests } = await preparePersonFreeze(true);
    await f.store.completeTurn(f.turn.id, { status: 'completed', completedAt: f.turn.startedAt! });
    f.store.startPendingRequestDelivery(pending);
    await recoverPendingRequestsAtBoot(f.store, pending);
    for (const { requestId } of requests)
      expect(readPendingRequest(f.reader.sqlite, requestId)?.delivery).toBe('delivered');
  }, 90_000);

  it.each([
    'without its completion',
    'with an unrelated Thread rename',
    'with an unowned Item in the admission',
    'with an unowned Item carried into the terminal',
    'without a usable settlement source',
    'with a person batch marked unknown before completion',
    'with a substituted outcome start status',
    'with substituted capture coverage',
    'with reversed completion Item order',
  ] as const)(
    'refuses a grouped Boot person freeze %s',
    async (fault) => {
      const { f, pending } = await preparePersonFreeze(
        fault === 'with reversed completion Item order'
      );
      if (fault === 'with substituted capture coverage')
        f.store.setLiveCaptureCoverage({ scope: 'server', value: 'off' });
      await f.store.completeTurn(f.turn.id, {
        status: 'completed',
        completedAt: f.turn.startedAt!,
      });
      expect(readPendingRequest(f.reader.sqlite, f.raise.requestId)?.delivery).toBe('undelivered');
      const original = workspaceEvidence(f.root, f.workspace.id);
      const publish = f.store.publishPendingPlan.bind(f.store);
      const client = getControlStoreWorkerClient();
      const posts = vi.spyOn(client, 'pendingCommand');
      let outcomeTurnId: unknown;
      let refusal: unknown;
      const plans = vi
        .spyOn(f.store, 'publishPendingPlan')
        .mockImplementationOnce(async (workspaceId, header, groups, turns) => {
          const products = groups.find((group) => group.kind === 'products');
          const completion = groups.find((group) => group.kind === 'terminal');
          if (!products || !completion) throw new Error('Missing real person outcome groups.');
          expect(products.transition.pending?.[0]).toMatchObject({
            action: 'freeze',
            executor: 'person',
          });
          expect(completion.input.pending).toEqual([
            expect.objectContaining({
              action: 'delivery-prove',
              turnId: completion.input.turn.record.id,
            }),
          ]);
          let modified = [...groups];
          if (fault === 'without its completion')
            modified = modified.filter((group) => group !== completion);
          if (fault === 'with an unrelated Thread rename')
            products.transition.products.find((entry) => entry.kind === 'thread')!.record.name =
              'Independent rename';
          if (fault === 'with a substituted outcome start status')
            products.transition.products.find((entry) => entry.kind === 'turn')!.record.status =
              'pending';
          if (fault === 'with substituted capture coverage') {
            const admission = products.transition.products.find((entry) => entry.kind === 'turn')!;
            expect(admission.record.captureCoverage).toEqual({ scope: 'server', value: 'off' });
            expect(completion.input.turn.record.captureCoverage).toEqual(
              admission.record.captureCoverage
            );
            admission.record.captureCoverage = { scope: 'server', value: 'on' };
            completion.input.turn.record.captureCoverage = admission.record.captureCoverage;
            outcomeTurnId = admission.record.id;
          }
          if (fault === 'with reversed completion Item order') {
            const scope = nativeProductScope(f.root, f.turn.owner);
            const event = completion.input.entries[0]!;
            const reference = event.content.reference;
            if (!('representation' in reference)) throw new Error('Expected inline completion.');
            const envelope = JSON.parse(reference.body);
            expect(envelope.data.turn.items).toHaveLength(2);
            envelope.data.turn.items.reverse();
            completion.input.entries[0] = {
              ...event,
              ...plannedRetainedProductJson(scope.contentMount, scope.owner, envelope),
            };
          }
          if (fault === 'without a usable settlement source') {
            const settlement = groups.find(
              (g) => g.kind === 'pending' && g.input.input.action === 'settle-unfinished'
            );
            if (
              settlement?.kind !== 'pending' ||
              settlement.input.input.action !== 'settle-unfinished'
            )
              throw new Error('Missing real settlement census.');
            settlement.input.input.expected = [];
          }
          if (fault === 'with a person batch marked unknown before completion') {
            const freeze = products.transition.pending?.[0];
            if (freeze?.action !== 'freeze') throw new Error('Missing person freeze.');
            modified.splice(modified.indexOf(completion), 0, {
              kind: 'pending',
              input: {
                input: {
                  action: 'delivery-unknown',
                  workspaceId,
                  turnId: freeze.turnId,
                  now: freeze.now,
                },
                products: [],
                entries: [],
                receipt: null,
              },
            });
          }
          if (
            fault === 'with an unowned Item in the admission' ||
            fault === 'with an unowned Item carried into the terminal'
          ) {
            const scope = nativeProductScope(f.root, f.turn.owner);
            const event = completion.input.entries[0]!;
            const reference = event.content.reference;
            if (!('representation' in reference)) throw new Error('Expected inline completion.');
            const envelope = JSON.parse(reference.body);
            const item = {
              schemaVersion: 1,
              id: allocateEntityId('it'),
              owner: f.turn.owner,
              threadId: f.thread.id,
              turnId: event.turnId,
              type: 'status',
              status: 'completed',
              title: 'Unrelated',
              summary: 'Unrelated to this Pending batch.',
              level: 'info',
              createdAt: envelope.timestamp,
              completedAt: envelope.timestamp,
            };
            const extra = {
              kind: 'item' as const,
              turnId: event.turnId,
              sequence: products.transition.entries.length + 1,
              expectedRevision: 0,
              ...plannedRetainedProductJson(scope.contentMount, scope.owner, item),
            };
            envelope.data.turn.items.push(item);
            completion.input.entries[0] = {
              ...event,
              ...plannedRetainedProductJson(scope.contentMount, scope.owner, envelope),
            };
            if (fault === 'with an unowned Item in the admission')
              products.transition.entries.push(extra);
            else
              modified.splice(modified.indexOf(completion), 0, {
                kind: 'entries',
                entries: [extra],
              });
          }
          try {
            return await publish(workspaceId, header, modified, turns);
          } catch (error) {
            refusal = error;
            throw error;
          }
        });
      f.store.startPendingRequestDelivery(pending);
      await recoverPendingRequestsAtBoot(f.store, pending);
      expect(plans).toHaveBeenCalledTimes(1);
      expect(refusal).toMatchObject({ code: 'precondition', commit: 'not-committed' });
      if (fault === 'with substituted capture coverage')
        // The reference carries the Store's own selection; no caller input reaches it.
        expect(posts.mock.calls.flatMap(([, input]) => ('plan' in input ? [input] : []))).toEqual([
          {
            plan: expect.objectContaining({
              outcomeCoverageDigest: commandInputHash([
                [outcomeTurnId, { scope: 'server', value: 'off' }],
              ]),
            }),
          },
        ]);
      closeFixtureReaders();
      await shutdownControlStoreWorkerClient();
      expect(workspaceEvidence(f.root, f.workspace.id)).toEqual(original);
    },
    90_000
  );

  it('refuses an unselected Item in the original closeout Turn', async () => {
    const f = await fixture();
    await raiseRecordedPendingRequest(f.store, f.reader.sqlite, f.raise);
    await f.store.completeTurn(f.turn.id, { status: 'completed', completedAt: f.turn.startedAt! });
    const original = workspaceEvidence(f.root, f.workspace.id);
    const publish = f.store.publishPendingPlan.bind(f.store);
    vi.spyOn(f.store, 'publishPendingPlan').mockImplementationOnce(
      async (workspaceId, header, groups, turns) => {
        const scope = nativeProductScope(f.root, f.turn.owner);
        const carrier = groups.find((group) => group.kind === 'entries');
        const final = groups.find((group) => group.kind === 'pending');
        if (!carrier || !final?.input.terminal)
          throw new Error('Expected a closeout Item and terminal.');
        const entry = carrier.entries[0]!;
        const event = final.input.terminal.entries[0]!;
        const body = (descriptor: typeof entry) => {
          const reference = descriptor.content.reference;
          if (!('representation' in reference)) throw new Error('Expected fixture inline content.');
          return JSON.parse(reference.body);
        };
        const { causationId: _, ...unrelated } = { ...body(entry), id: allocateEntityId('it') };
        const completion = body(event);
        completion.data.turn.items.push(unrelated);
        const injected = groups.map((group) => {
          if (group === carrier)
            return {
              ...carrier,
              entries: [
                ...carrier.entries,
                {
                  ...entry,
                  sequence: entry.sequence + 1,
                  ...plannedRetainedProductJson(scope.contentMount, scope.owner, unrelated),
                },
              ],
            };
          if (group === final)
            return {
              ...final,
              input: {
                ...final.input,
                terminal: {
                  ...final.input.terminal!,
                  entries: [
                    {
                      ...event,
                      ...plannedRetainedProductJson(scope.contentMount, scope.owner, completion),
                    },
                  ],
                },
              },
            };
          return group;
        });
        return publish(workspaceId, header, injected, turns);
      }
    );
    await expect(
      archiveThreadWithCloseout(
        f.store,
        { openWorkspace: f.dependencies.repositoryWorkspaceDb },
        f.workspace.id,
        f.thread.id,
        { kind: 'user', id: userId }
      )
    ).rejects.toMatchObject({ code: 'precondition', commit: 'not-committed' });
    expect(workspaceEvidence(f.root, f.workspace.id)).toEqual(original);
  }, 90_000);

  it('refuses a non-Pending Item in a grouped Boot plan before effects', async () => {
    const f = await fixture();
    const original = workspaceEvidence(f.root, f.workspace.id);
    await expect(
      f.store.publishPendingPlan(
        f.workspace.id,
        {
          operation: 'pending-boot',
          threadId: null,
          inputs: controlPendingPlanInputs(f.reader.sqlite, f.workspace.id, null),
        },
        [
          {
            kind: 'pending',
            input: {
              input: {
                action: 'settle-unfinished',
                workspaceId: f.workspace.id,
                now: f.turn.startedAt!,
                expected: [],
              },
              products: [],
              entries: [],
              receipt: null,
            },
          },
          {
            kind: 'item',
            input: {
              category: 'already-decided-publication',
              item: {
                id: allocateEntityId('it'),
                owner: f.turn.owner,
                turnId: f.turn.id,
                threadId: f.thread.id,
                type: 'status',
                title: 'Unrelated',
                summary: 'Unrelated to the original Pending selection.',
                level: 'info',
                status: 'completed',
                createdAt: f.turn.startedAt!,
                completedAt: f.turn.startedAt!,
              },
            },
          },
        ],
        [f.turn.id]
      )
    ).rejects.toMatchObject({ code: 'precondition', commit: 'not-committed' });
    closeFixtureReaders();
    await shutdownControlStoreWorkerClient();
    expect(workspaceEvidence(f.root, f.workspace.id)).toEqual(original);
  }, 90_000);

  it.each(['partial plan copy', 'encoded plan close', 'pre-admission post'] as const)(
    'releases the producer staging after a refused %s',
    async (fault) => {
      const f = await fixture();
      await raiseRecordedPendingRequest(f.store, f.reader.sqlite, f.raise);
      await f.store.completeTurn(f.turn.id, {
        status: 'completed',
        completedAt: f.turn.startedAt!,
      });
      const scope = nativeProductScope(f.root, f.turn.owner);
      await prepareProductFile(
        scope.contentMount,
        scope.owner,
        join(dirname(dirname(scope.contentMount.root)), 'runtime', 'staging'),
        Buffer.from('Independent staged bytes')
      );
      const original = workspaceEvidence(f.root, f.workspace.id);
      const client = getControlStoreWorkerClient();
      const post = vi.spyOn(client, 'pendingCommand');
      archiveReadFault.planCopyFailures = 0;
      archiveReadFault.planCloseFailures = 0;
      if (fault === 'partial plan copy') archiveReadFault.failPlanCopy = true;
      else if (fault === 'encoded plan close') archiveReadFault.failPlanClose = true;
      else
        post.mockImplementationOnce(async (_database, input) => {
          if (!('plan' in input)) throw new Error('Missing assembled grouped plan.');
          expect(
            readdirSync(pendingPlanStagePath(scope.contentMount.root, input.plan.temporary))
          ).toContain('plan');
          throw new ControlStoreWorkerError('busy', 'not-committed');
        });
      try {
        await expect(
          archiveThreadWithCloseout(
            f.store,
            { openWorkspace: f.dependencies.repositoryWorkspaceDb },
            f.workspace.id,
            f.thread.id,
            { kind: 'user', id: userId }
          )
        ).rejects.toMatchObject(
          fault === 'pre-admission post'
            ? { code: 'busy', commit: 'not-committed' }
            : { code: 'EIO' }
        );
      } finally {
        archiveReadFault.failPlanCopy = false;
        archiveReadFault.failPlanClose = false;
      }
      expect(post).toHaveBeenCalledTimes(fault === 'pre-admission post' ? 1 : 0);
      if (fault === 'partial plan copy') expect(archiveReadFault.planCopyFailures).toBe(1);
      if (fault === 'encoded plan close') expect(archiveReadFault.planCloseFailures).toBe(1);
      closeFixtureReaders();
      await shutdownControlStoreWorkerClient();
      expect(workspaceEvidence(f.root, f.workspace.id)).toEqual(original);
    },
    90_000
  );

  it.each([
    { mode: 0, phase: 'Workspace binding', code: 'precondition' },
    { mode: 0, phase: 'staged-name binding', code: 'precondition' },
    { mode: 5, phase: 'plan open', code: 'sql-failed' },
    { mode: 0, phase: 'plan length', code: 'precondition' },
    { mode: 4, phase: 'plan read', code: 'precondition' },
    { mode: 0, phase: 'plan digest', code: 'precondition' },
    { mode: 0, phase: 'first frame', code: 'precondition' },
    { mode: 0, phase: 'header operation', code: 'precondition' },
    { mode: 2, phase: 'body preparation', code: 'precondition' },
    { mode: 3, phase: 'grouped link', code: 'sql-failed' },
    { mode: 6, phase: 'second grouped link', code: 'sql-failed' },
  ])(
    'keeps retained rows and file inventories intact after $phase fails',
    async ({ mode, phase, code }) => {
      const io = new Int32Array(new SharedArrayBuffer(12));
      archiveReadFault.planIo = io;
      const f = await fixture();
      await raiseRecordedPendingRequest(f.store, f.reader.sqlite, f.raise);
      if (mode === 6)
        await f.store.createItem({
          id: allocateEntityId('it'),
          owner: f.turn.owner,
          threadId: f.thread.id,
          turnId: f.turn.id,
          type: 'assistant-message',
          status: 'completed',
          text: 'Retained body '.repeat(7_000),
          createdAt: f.turn.startedAt!,
          completedAt: f.turn.startedAt!,
        });
      await f.store.completeTurn(f.turn.id, {
        status: 'completed',
        completedAt: f.turn.startedAt!,
      });
      const original = workspaceEvidence(f.root, f.workspace.id);
      const scope = nativeProductScope(f.root, f.turn.owner);
      let afterWriter: typeof original | undefined;
      const client = getControlStoreWorkerClient();
      const post = client.pendingCommand.bind(client);
      vi.spyOn(client, 'pendingCommand').mockImplementationOnce(async (database, input) => {
        if (!('plan' in input)) throw new Error('Missing staged grouped plan.');
        let plan = input.plan;
        const stage = pendingPlanStagePath(scope.contentMount.root, plan.temporary);
        expect(readdirSync(stage).filter((name) => name.endsWith('.tmp')).length).toBeGreaterThan(
          1
        );
        const path = join(stage, 'plan');
        if (phase === 'Workspace binding') plan = { ...plan, workspaceId: 'different-workspace' };
        if (phase === 'staged-name binding')
          plan = { ...plan, contentDigest: `sha256:${'0'.repeat(64)}` };
        if (phase === 'plan length') plan = { ...plan, byteLength: plan.byteLength + 1 };
        if (phase === 'plan digest') {
          const bytes = readFileSync(path);
          bytes[0] = 0x5b;
          chmodSync(path, 0o600);
          writeFileSync(path, bytes);
          chmodSync(path, 0o444);
        }
        if (phase === 'first frame') {
          const lines = readFileSync(path, 'utf8').split('\n');
          lines.splice(1, 0, '{"kind":"unknown-group"}');
          plan = await replaceGroupedPlan(scope, plan, Buffer.from(lines.join('\n')));
        }
        if (phase === 'header operation') plan = { ...plan, operation: 'pending-boot' };
        try {
          return await post(database, { plan });
        } finally {
          // Observe the writer's own release before the sender unwinds a refused post.
          afterWriter = workspaceEvidence(f.root, f.workspace.id);
        }
      });
      const publish = f.store.publishPendingPlan.bind(f.store);
      vi.spyOn(f.store, 'publishPendingPlan').mockImplementationOnce(
        async (workspaceId, header, groups, turns) => {
          const stage = async (entry: Parameters<typeof ControlProductEntrySchema.parse>[0]) => {
            const parsed = ControlProductEntrySchema.parse(entry);
            const reference = parsed.content.reference;
            if (!('representation' in reference))
              throw new Error('Expected original inline test body.');
            return {
              ...parsed,
              ...(await prepareProductFile(
                scope.contentMount,
                scope.owner,
                join(dirname(dirname(scope.contentMount.root)), 'runtime', 'staging'),
                Buffer.from(reference.body)
              )),
            };
          };
          const fileBacked = await Promise.all(
            groups.map(async (group) => {
              if (group.kind === 'entries')
                return { ...group, entries: await Promise.all(group.entries.map(stage)) };
              if (group.kind === 'pending' && group.input.terminal)
                return {
                  ...group,
                  input: {
                    ...group.input,
                    terminal: {
                      ...group.input.terminal,
                      entries: await Promise.all(group.input.terminal.entries.map(stage)),
                    },
                  },
                };
              return group;
            })
          );
          Atomics.store(io, 0, mode);
          return publish(workspaceId, header, fileBacked, turns);
        }
      );
      const failure = await archiveThreadWithCloseout(
        f.store,
        { openWorkspace: f.dependencies.repositoryWorkspaceDb },
        f.workspace.id,
        f.thread.id,
        { kind: 'user', id: userId }
      ).then(
        () => undefined,
        (error: unknown) => error
      );
      if (mode) expect(Atomics.load(io, 2)).toBe(1);
      if (mode === 2) expect(Atomics.load(io, 1)).toBe(2);
      closeFixtureReaders();
      await shutdownControlStoreWorkerClient();
      const reopened = workspaceEvidence(f.root, f.workspace.id);
      expect(afterWriter).toEqual(reopened);
      if (mode === 6) {
        expect(Atomics.load(io, 1)).toBe(2);
        expect(
          Object.keys(original.files).some((name) => name.startsWith('evidence/backend/sha256/'))
        ).toBe(true);
        expect(reopened.content).toEqual(original.content);
        expect(reopened.files).toMatchObject(original.files);
        const additions = Object.keys(reopened.files).filter((name) => !(name in original.files));
        expect(additions).toEqual([
          expect.stringMatching(/^evidence\/backend\/sha256\/[a-f0-9]{64}$/),
        ]);
      } else {
        expect(reopened).toEqual(original);
      }
      expect(failure).toMatchObject({ code, commit: 'not-committed' });
    },
    90_000
  );

  it('rolls back fresh lifecycle closeout when the native archived-status write fails', async () => {
    const f = await fixture();
    const request = await raiseRecordedPendingRequest(f.store, f.reader.sqlite, f.raise);
    await f.store.completeTurn(f.turn.id, {
      status: 'completed',
      completedAt: f.turn.startedAt!,
    });
    const raisingTurn = structuredClone(f.store.getTurnById(f.turn.id));
    const originalThread = structuredClone(f.store.getThread(f.workspace.id, f.thread.id));
    const before = committedRows(f.reader);
    closeFixtureReaders();
    await shutdownControlStoreWorkerClient();
    const stopped = openWorkspaceDb(f.root, f.workspace.id);
    try {
      // The trigger fires only when this archive write follows the complete closeout in its transaction.
      stopped.sqlite.exec(`
        CREATE TRIGGER refuse_archive_closeout_status BEFORE UPDATE OF status ON control_threads
        WHEN NEW.id = '${f.thread.id}' AND NEW.status = 'archived' AND OLD.status = 'active'
          AND EXISTS (
            SELECT 1 FROM pending_requests p JOIN control_turns t ON t.id = p.publication_turn_id
            WHERE p.request_id = '${f.raise.requestId}' AND p.state = 'ended'
              AND p.delivery = 'closed-out' AND t.status = 'Completed' AND t.id != '${f.turn.id}'
              AND EXISTS (SELECT 1 FROM control_product_entries e WHERE e.turn_id = t.id AND e.kind = 'event')
              AND EXISTS (SELECT 1 FROM control_product_entries e WHERE e.turn_id = t.id
                AND e.kind = 'item' AND e.id = '${pendingRequestItemId(f.raise.requestId, 'ending')}')
          )
        BEGIN SELECT RAISE(ABORT, 'archive closeout status refused'); END
      `);
    } finally {
      stopped.sqlite.close();
    }

    // Expected RED: a premature precondition refusal never reaches this in-transaction fault.
    await expect(
      archiveThreadWithCloseout(
        f.store,
        { openWorkspace: f.dependencies.repositoryWorkspaceDb },
        f.workspace.id,
        f.thread.id,
        { kind: 'user', id: userId }
      )
    ).rejects.toMatchObject({
      code: 'constraint',
      commit: 'not-committed',
    });
    closeFixtureReaders();
    await shutdownControlStoreWorkerClient();
    const scope = nativeProductScope(f.root, f.turn.owner);
    const cold = openControlStoreProductReadHandle(scope.path, scope.owner);
    readers.push(cold);
    expect(committedRows(cold)).toEqual(before);
    const reopened = new FsStore({ dataRoot: f.root });
    expect(reopened.getThread(f.workspace.id, f.thread.id)).toEqual(originalThread);
    expect(reopened.listThreadTurns(f.workspace.id, f.thread.id)).toEqual([raisingTurn]);
    expect(readPendingRequest(cold.sqlite, f.raise.requestId)).toEqual(request);
    expect(committedRows(cold).idempotency_requests).toEqual(before.idempotency_requests);
    expect(committedRows(cold).audit_events).toEqual(before.audit_events);
  });
});
