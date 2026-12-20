// openkit-test-platform: posix
import { execFile } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  CONTROL_WORKER_VERSION,
  type ControlSqlStatement,
  type ControlWorkerReply,
} from './control-store-worker-protocol.js';
import {
  createCommandDecisionCell,
  createMultiStageDecisionPlan,
} from './core-write-decision-word.js';
import type {
  CoreWriteWireCommandEnvelope,
  CoreWriteWireReplyEnvelope,
} from './core-write-ports.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import type { CoreWriteOperationName } from './core-write-types.js';
import { openCoreDb, openWorkspaceDb } from './db.js';
import { applyScopedMigrations } from './migrate.js';
import { nativeProductScope } from './workspace-file-records.js';
import { recordWorkspaceReconciliationRecord } from './workspace-reconciliation-records.js';

const require = createRequire(import.meta.url);
const roots: string[] = [];
const fixtures: Array<{ worker: Worker; gate: Int32Array }> = [];
let artifactRoot: string;
let bundle: string;

beforeAll(async () => {
  const original = mkdtempSync(join(tmpdir(), 'native-bundle-build-'));
  roots.push(original);
  const output = join(original, 'dist', 'storage', 'control-store-worker.bundle.mjs');
  const { buildControlStoreWorker } = await import(
    new URL('../../scripts/build-control-store-worker.mjs', import.meta.url).href
  );
  await buildControlStoreWorker(output);
  // Move the artifact before execution. No absolute build-checkout URL may locate its resources.
  artifactRoot = `${original}-relocated`;
  renameSync(original, artifactRoot);
  roots.push(artifactRoot);
  const appRoot = fileURLToPath(new URL('../..', import.meta.url));
  for (const resource of ['node_modules', 'drizzle', 'data-templates']) {
    symlinkSync(join(appRoot, resource), join(artifactRoot, resource), 'dir');
  }
  bundle = join(artifactRoot, 'dist', 'storage', 'control-store-worker.bundle.mjs');
}, 30_000);

/** Starts the production artifact, not the ordinary Vitest/source worker. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'native-bundle-data-'));
  roots.push(root);
  const path = join(root, 'control.sqlite');
  const gate = new Int32Array(new SharedArrayBuffer(12));
  const worker = new Worker(
    `const { parentPort, workerData } = require('node:worker_threads');
     const Database = require(workerData.databaseModule);
     const pragma = Database.prototype.pragma;
     Database.prototype.pragma = function(source, ...rest) {
       const result = Reflect.apply(pragma, this, [source, ...rest]);
       if (/^synchronous\\s*=\\s*FULL$/i.test(String(source).trim())) {
         parentPort.postMessage({ fixture: 'full', value: pragma.call(this, 'synchronous', { simple: true }) });
       }
       return result;
     };
     const prepare = Database.prototype.prepare;
     Database.prototype.prepare = function(source, ...rest) {
       const stmt = Reflect.apply(prepare, this, [source, ...rest]);
       if (/^PRAGMA\\s+synchronous\\s*=\\s*FULL$/i.test(String(source).trim())) {
         const run = stmt.run.bind(stmt);
         stmt.run = (...args) => {
           const result = run(...args);
           parentPort.postMessage({ fixture: 'full', value: pragma.call(this, 'synchronous', { simple: true }) });
           return result;
         };
       }
       return stmt;
     };
     const exec = Database.prototype.exec;
     Database.prototype.exec = function(sql) {
       const publishing = /^COMMIT$/i.test(sql) && Atomics.compareExchange(workerData.gate, 0, 1, 2) === 1;
       if (publishing) {
         parentPort.postMessage({ fixture: 'held' });
         Atomics.wait(workerData.gate, 1, 0);
       }
       const result = exec.call(this, sql);
       if (publishing) {
         Atomics.store(workerData.gate, 2, 1);
         Atomics.notify(workerData.gate, 2);
       }
       return result;
     };
     import(workerData.entry);`,
    {
      eval: true,
      workerData: {
        databaseModule: require.resolve('better-sqlite3'),
        entry: pathToFileURL(bundle).href,
        gate,
      },
    }
  );
  let nextId = 0;
  const full: number[] = [];
  const pending = new Map<
    number,
    { resolve: (reply: ControlWorkerReply) => void; reject: (error: Error) => void }
  >();
  let markHeld: () => void;
  const held = new Promise<void>((resolve) => {
    markHeld = resolve;
  });
  worker.on('message', (raw) => {
    if (raw.fixture === 'full') {
      full.push(raw.value);
      return;
    }
    if (raw.fixture === 'held') {
      markHeld();
      return;
    }
    const reply =
      raw?.kind === 'core-write-reply'
        ? ((raw as CoreWriteWireReplyEnvelope).reply as ControlWorkerReply)
        : (raw as ControlWorkerReply);
    pending.get(reply.id)?.resolve(reply);
    pending.delete(reply.id);
  });
  worker.on('error', (error) => {
    for (const operation of pending.values()) operation.reject(error);
    pending.clear();
  });
  /** Posts the real bounded native protocol and correlates the actual worker reply. */
  function send(body: Record<string, unknown>) {
    return new Promise<ControlWorkerReply>((resolve, reject) => {
      const id = nextId++;
      const command = { database: 'workspace', ...body };
      const operation = command.operation as CoreWriteOperationName;
      const scope = typeof command.database === 'string' ? command.database : 'workspace';
      const envelope: CoreWriteWireCommandEnvelope = {
        kind: 'core-write-command',
        protocolVersion: CONTROL_WORKER_VERSION,
        hostIncarnation: 'bundle-fixture',
        id,
        operation,
        portKind: 'ordinary',
        crossPortOrder: { causalLaneKey: 'bundle', barrierEpoch: 0 },
        originalKey: { kind: 'business-key', scope, key: `req-${id}` },
        inputDigest: `sha256:bundle-${id}`,
        expectedTenure: null,
        deadline: deadlineFromTimeoutMs(30_000),
        decisionCell: createCommandDecisionCell(),
        stagePlan:
          operation === 'open' && 'initialize' in command && command.initialize !== undefined
            ? createMultiStageDecisionPlan(['migration'])
            : null,
        command: { ...command, operation },
      };
      pending.set(id, { resolve, reject });
      worker.postMessage(envelope);
    });
  }
  const result = { worker, root, path, gate, held, full, send };
  fixtures.push(result);
  return result;
}

afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    Atomics.store(f.gate, 1, 1);
    Atomics.notify(f.gate, 1);
    await f.worker.terminate();
  }
});
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Actual owned User schema for a transport tuple; not a substitute product owner. */
const setup: readonly ControlSqlStatement[] = readFileSync(
  new URL('../../drizzle/user/0000_baseline.sql', import.meta.url),
  'utf8'
)
  .split('--> statement-breakpoint')
  .map((sql) => ({ mode: 'run', sql, parameters: [] }));

describe('shipped native worker bundle', () => {
  it.each(['stage_verified', 'quarantine'] as const)(
    'keeps unsupported %s scoped to its request before an unrelated native barrier',
    async (decision) => {
      const f = fixture();
      const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
      const db = openWorkspaceDb(f.root, workspaceId);
      try {
        applyScopedMigrations(db);
        for (const id of ['wrr_unsupported', 'wrr_unrelated']) {
          recordWorkspaceReconciliationRecord(db, {
            id,
            workspaceId,
            triggerReason: 'manual',
            affectedRecordIds: ['wmr_fixture'],
            backendHandleSummary: {},
            backendReachability: {
              status: 'unknown',
              checkedAt: '2026-07-08T00:00:00.000Z',
              detail: null,
            },
            collectedOutputManifestIds: [],
            evidenceBundleIds: [],
            stateBefore: 'requires-human',
            stateAfter: 'requires-human',
            quarantineRefs: [],
            requiredHumanDecision: 'inspect_recovery',
            retentionDecision: 'retain-backend',
            startedAt: '2026-07-08T00:00:00.000Z',
            finishedAt: null,
          });
        }
      } finally {
        db.sqlite.close();
      }
      const scope = nativeProductScope(f.root, { kind: 'workspace', workspaceId });
      expect(
        await f.send({
          operation: 'open',
          path: scope.path,
          dataRoot: f.root,
          create: false,
          initialize: 'workspace',
          productOwner: scope.owner,
          contentMount: scope.contentMount,
        })
      ).toMatchObject({ status: 'ok' });
      Atomics.store(f.gate, 0, 1);
      const prefix = f.send({
        operation: 'write',
        statements: [{ mode: 'get', sql: 'SELECT 0 AS value', parameters: [] }],
      });
      await f.held;
      const refused = f.send({
        operation: 'workspace-recovery-decision',
        input: {
          action: 'decide',
          workspaceId,
          reconciliationRecordId: 'wrr_unsupported',
          decision,
          decidedAt: '2026-07-08T00:05:00.000Z',
        },
      });
      const barrier = f.send({
        operation: 'write',
        statements: [{ mode: 'get', sql: 'SELECT 1 AS value', parameters: [] }],
      });
      const unrelated = f.send({
        operation: 'workspace-recovery-decision',
        input: {
          action: 'decide',
          workspaceId,
          reconciliationRecordId: 'wrr_unrelated',
          decision: 'abandon',
          decidedAt: '2026-07-08T00:05:00.000Z',
        },
      });
      Atomics.store(f.gate, 1, 1);
      Atomics.notify(f.gate, 1);
      expect(await prefix).toMatchObject({ status: 'ok' });
      expect(await refused).toMatchObject({
        status: 'error',
        commit: 'not-committed',
        domain: {
          operation: 'workspace-recovery-decision',
          code: 'unsupported_decision',
          status: 409,
        },
      });
      expect(await barrier).toMatchObject({ status: 'ok', operation: 'write' });
      expect(await unrelated).toMatchObject({
        status: 'ok',
        result: { id: 'wrr_unrelated', stateAfter: 'unrecoverable' },
      });
    }
  );

  it('opens a real Core through the relocated bundled entry and its shipped migration resources', async () => {
    const f = fixture();
    const scope = nativeProductScope(f.root, { kind: 'server' });
    // Main owns the safe Core path; migrations still run in the relocated native artifact.
    const setup = openCoreDb(f.root);
    setup.sqlite.close();
    expect(
      await f.send({
        operation: 'open',
        database: `core:${scope.path}`,
        path: scope.path,
        dataRoot: f.root,
        create: false,
        initialize: 'core',
        productOwner: scope.owner,
        contentMount: scope.contentMount,
      })
    ).toMatchObject({ status: 'ok', operation: 'open' });
    expect(f.full).toContain(2);
    expect(await f.send({ operation: 'close', database: `core:${scope.path}` })).toMatchObject({
      status: 'ok',
    });
    const reader = new Database(scope.path, { readonly: true, fileMustExist: true });
    try {
      const migration = reader
        .prepare('SELECT count(*) AS count FROM __drizzle_migrations')
        .get() as { count: number };
      expect(migration.count).toBeGreaterThan(0);
    } finally {
      reader.close();
    }
  }, 30_000);

  it('withholds the real write ACK and ordered close fence until the covering FULL commit', async () => {
    const f = fixture();
    expect(await f.send({ operation: 'open', path: f.path, create: true })).toMatchObject({
      status: 'ok',
    });
    expect(f.full).toContain(2);
    expect(await f.send({ operation: 'write', statements: setup })).toMatchObject({ status: 'ok' });
    Atomics.store(f.gate, 0, 1);
    const statements: readonly ControlSqlStatement[] = [
      {
        mode: 'run',
        sql: "INSERT INTO thread_read_receipts (workspace_id, thread_id, item_id) VALUES ('fixture', 'bundled', 'it_019a0000-0000-5000-8000-000000000099')",
        parameters: [],
        expectChanges: 1,
      },
      {
        mode: 'run',
        sql: "INSERT INTO idempotency_requests (request_key, command_name, request_id, scope_json, input_hash, response_kind, response_id, created_at, expires_at) VALUES ('bundled', 'fixture', 'bundled', '{}', 'fixture', 'thread', 'bundled', 'fixture', 'fixture')",
        parameters: [],
        expectChanges: 1,
      },
    ];
    let writeAcknowledged = false;
    const write = f.send({ operation: 'write', statements }).then((reply) => {
      writeAcknowledged = true;
      return reply;
    });
    await f.held;
    let closeAcknowledged = false;
    const close = f.send({ operation: 'close' }).then((reply) => {
      closeAcknowledged = true;
      return reply;
    });
    await nextTurn();
    expect(writeAcknowledged).toBe(false);
    expect(closeAcknowledged).toBe(false);
    const before = new Database(f.path, { readonly: true, fileMustExist: true });
    const publicationCut = (): void => {
      const started = performance.now();
      try {
        before.exec('BEGIN');
        // Anchor the real WAL snapshot before allowing the real FULL COMMIT.
        expect(before.prepare('SELECT thread_id FROM thread_read_receipts').all()).toEqual([]);
        expect(before.prepare('SELECT request_key FROM idempotency_requests').all()).toEqual([]);
        Atomics.store(f.gate, 1, 1);
        Atomics.notify(f.gate, 1);
        Atomics.wait(f.gate, 2, 0, Math.max(0, 250 - (performance.now() - started)));
        expect(Atomics.load(f.gate, 2), 'the covering FULL COMMIT completed inside the cut').toBe(
          1
        );
        expect(before.inTransaction).toBe(true);
        expect(before.prepare('SELECT thread_id FROM thread_read_receipts').all()).toEqual([]);
        expect(before.prepare('SELECT request_key FROM idempotency_requests').all()).toEqual([]);
        // No await or ACK callback may intervene while this anchored read cut is held.
        expect(writeAcknowledged).toBe(false);
        expect(closeAcknowledged).toBe(false);
      } finally {
        try {
          if (before.inTransaction) before.exec('ROLLBACK');
        } finally {
          before.close();
          // Even a failed oracle must release the independently owned writer.
          Atomics.store(f.gate, 1, 1);
          Atomics.notify(f.gate, 1);
        }
      }
      expect(
        performance.now() - started,
        'the entire anchored read cut is bounded'
      ).toBeLessThanOrEqual(250);
    };
    // An async conversion would return a Promise instead of completing this cut synchronously.
    expect(publicationCut()).toBeUndefined();
    expect(await write).toMatchObject({ status: 'ok', operation: 'write' });
    expect(await close).toMatchObject({ status: 'ok', operation: 'close' });
    const after = new Database(f.path, { readonly: true, fileMustExist: true });
    try {
      expect(after.prepare('SELECT thread_id FROM thread_read_receipts').all()).toEqual([
        { thread_id: 'bundled' },
      ]);
      expect(after.prepare('SELECT request_key FROM idempotency_requests').all()).toEqual([
        { request_key: 'bundled' },
      ]);
    } finally {
      after.close();
    }
    expect(await f.send({ operation: 'write', statements })).toMatchObject({
      status: 'error',
      code: 'not-open',
    });
    const refused = new Database(f.path, { readonly: true, fileMustExist: true });
    try {
      // A caller without an open owner must not change either side of the durable tuple.
      expect(refused.prepare('SELECT thread_id FROM thread_read_receipts').all()).toEqual([
        { thread_id: 'bundled' },
      ]);
      expect(refused.prepare('SELECT request_key FROM idempotency_requests').all()).toEqual([
        { request_key: 'bundled' },
      ]);
    } finally {
      refused.close();
    }
  }, 30_000);

  it('opens and closes through the compiled client with only the shipped worker bundle available', async () => {
    const appRoot = fileURLToPath(new URL('../..', import.meta.url));
    const compiled = join(appRoot, 'dist');
    expect(
      existsSync(join(compiled, 'storage', 'control-store-worker-client.js')),
      'Precondition: run the canonical NanoCore build for this source revision before this case.'
    ).toBe(true);
    // Keep the real compiled graph and ESM semantics, but do not permit the old entry to supply startup.
    const omitted = new Set(
      [
        'control-store-worker.js',
        'control-store-worker.js.map',
        'control-store-worker.bundle.mjs',
        'control-store-worker.bundle.mjs.map',
      ].map((name) => join(compiled, 'storage', name))
    );
    cpSync(compiled, join(artifactRoot, 'dist'), {
      recursive: true,
      filter: (source) => !omitted.has(source),
    });
    copyFileSync(join(appRoot, 'package.json'), join(artifactRoot, 'package.json'));
    expect(existsSync(join(artifactRoot, 'dist', 'storage', 'control-store-worker.js'))).toBe(
      false
    );
    expect(existsSync(bundle)).toBe(true);
    const dataRoot = mkdtempSync(join(tmpdir(), 'compiled-selector-data-'));
    roots.push(dataRoot);
    const databasePath = join(dataRoot, 'control.sqlite');
    const clientUrl = pathToFileURL(
      join(artifactRoot, 'dist', 'storage', 'control-store-worker-client.js')
    ).href;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '--eval',
        `void (async () => {
         const native = await import(process.argv[1]);
         const client = native.getControlStoreWorkerClient();
         try {
           await client.open({ database: 'selector', path: process.argv[2], create: true });
           await client.close('selector');
         } finally {
           await native.shutdownControlStoreWorkerClient();
         }
         process.stdout.write('compiled-selector-open-close-ok\\n');
         })().catch((error) => { console.error(error); process.exitCode = 1; });`,
        clientUrl,
        databasePath,
      ],
      // The absolute executable needs no inherited credentials, loader or Vitest marker.
      { cwd: artifactRoot, env: {}, timeout: 20_000 }
    );
    expect(stdout.trim()).toBe('compiled-selector-open-close-ok');
    expect(existsSync(databasePath)).toBe(true);
  }, 30_000);

  it('excludes lib/store.ts and @openkit/app-api-schemas from both Storage Worker bundles', async () => {
    const outRoot = mkdtempSync(join(tmpdir(), 'native-bundle-gate-'));
    roots.push(outRoot);
    const { buildControlStoreWorker, buildCoreWriteReadWorker } = await import(
      new URL('../../scripts/build-control-store-worker.mjs', import.meta.url).href
    );
    const [writer, reader] = await Promise.all([
      buildControlStoreWorker(join(outRoot, 'writer.bundle.mjs')),
      buildCoreWriteReadWorker(join(outRoot, 'reader.bundle.mjs')),
    ]);
    for (const result of [writer, reader]) {
      const inputs = Object.keys(result.metafile?.inputs ?? {});
      expect(inputs.length).toBeGreaterThan(0);
      expect(inputs.filter((p) => p.endsWith('/lib/store.ts') || p === 'src/lib/store.ts')).toEqual(
        []
      );
      expect(inputs.filter((p) => p.includes('packages/app-api-schemas/'))).toEqual([]);
    }
  }, 30_000);
});
