// openkit-test-platform: posix
/** Serving readers preserve genuine native publication and exact cold readback. */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { expect, it, onTestFinished, vi } from 'vitest';
import { listWorkspaceCapabilityCalls } from '../capability/usage-ledger.js';
import { createInMemoryRuntimeConfigSnapshot } from '../config/runtime-config.js';
import { readWorkObservationBody } from '../evidence-bundles.js';
import { SimulatedTurnExecutor } from '../lib/simulator.js';
import { FsStore } from '../lib/store.js';
import { ModelCapture, withTurnModelCapture } from '../llm/model-capture.js';
import { listExportableAgentEnvironmentPackageSnapshots } from '../runtime/aep-snapshot-ledger.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import type { WorkerControlGateway } from '../runtime/worker-control-gateway.js';
import { createDefaultWorkerMcpGateway } from '../runtime/worker-mcp-gateway.js';
import { reopenAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { heldCommit, releaseCommit } from '../test-support/control-native-transport.js';
import { createMeasurementEffectFixture } from '../test-support/load-effect.fixture.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  createTestServerThread,
  createTestServerWorkStore,
} from '../test-support/server-work-store.js';
import {
  createTestCoreDb,
  createTestStore,
  disposeTestStore,
  shutdownTestStoreWorker,
} from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { registerWorkerMcpRoutes } from '../worker-mcp-routes.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openServerOwnerReadConnection, openWorkspaceReadDb, serverStoragePath } from './db.js';
import { coreDbPath, workspaceDbPath } from './fs-layout.js';
import { closeWorkspaceProductReadHandles } from './main-read-handles.js';
import { readControlWorkObservations, readWorkObservations } from './work-observations.js';

const observation = vi.hoisted(() => ({
  active: false,
  paths: new Set<string>(),
  opened: new Map<import('better-sqlite3').Database, { readonlyAtOpen: boolean }>(),
}));
vi.mock('better-sqlite3', async (load) => {
  const actual = await load<{ default: typeof import('better-sqlite3') }>();
  return {
    ...actual,
    default: new Proxy(actual.default, {
      construct(target, args, newTarget) {
        const db = Reflect.construct(target, args, newTarget) as import('better-sqlite3').Database;
        if (observation.active && observation.paths.has(db.name))
          observation.opened.set(db, { readonlyAtOpen: db.readonly });
        return db; // No policy changes, alternate connection, SQL or business reply.
      },
    }),
  };
});
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  const { nativeCommitWorker } = await import('../test-support/control-native-transport.js');
  const CommitWorker = nativeCommitWorker(actual.Worker);
  return {
    ...actual,
    Worker: class extends CommitWorker {
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        const report = process.env.OPENKIT_SERVING_READER_FENCE;
        if (typeof options?.workerData?.hostIndex === 'number' || !report) {
          super(filename, options);
          return;
        }
        const entry = options?.eval
          ? String(filename)
          : `import(${JSON.stringify(String(filename))});`;
        const prelude = `
          const fs = require('node:fs');
          const Database = require('better-sqlite3');
          const reportPath = process.env.OPENKIT_SERVING_READER_FENCE;
          const wanted = new Set(JSON.parse(process.env.OPENKIT_SERVING_READER_PATHS || '[]'));
          const originalClose = Database.prototype.close;
          Database.prototype.close = function (...args) {
            try {
              if (reportPath && this.open) {
                let name = this.name;
                try { name = fs.realpathSync(name); } catch {}
                if (wanted.has(name)) {
                  const before = this.prepare('SELECT * FROM __drizzle_migrations ORDER BY id').all();
                  const queryOnly = this.pragma('query_only', { simple: true });
                  let code = 'UNCLASSIFIED';
                  this.exec('SAVEPOINT serving_reader_challenge');
                  try {
                    this.prepare('DELETE FROM __drizzle_migrations WHERE id=(SELECT id FROM __drizzle_migrations ORDER BY id LIMIT 1)').run();
                    code = 'WROTE';
                  } catch (error) {
                    code = error && typeof error === 'object' && 'code' in error ? error.code : 'UNCLASSIFIED';
                  } finally {
                    this.exec('ROLLBACK TO serving_reader_challenge');
                    this.exec('RELEASE serving_reader_challenge');
                  }
                  const after = this.prepare('SELECT * FROM __drizzle_migrations ORDER BY id').all();
                  fs.appendFileSync(reportPath, JSON.stringify({
                    path: name,
                    readonly: this.readonly === true,
                    queryOnly,
                    code,
                    unchanged: JSON.stringify(after) === JSON.stringify(before),
                    inTransaction: this.inTransaction === true,
                    ledger: before.length,
                  }) + '\\n');
                }
              }
            } catch (error) {
              try { fs.appendFileSync(reportPath, JSON.stringify({ error: String(error) }) + '\\n'); } catch {}
            }
            return originalClose.apply(this, args);
          };
        `;
        super(prelude + entry, { ...options, eval: true });
      }
    },
  };
});

/** Observes only new handles on exact already-published fixture owners, after setup. */
function observeServingOpens(paths: readonly string[]) {
  observation.paths = new Set(paths.map((path) => realpathSync(path)));
  observation.opened.clear();
  observation.active = true;
  let challenging = false;
  const writes: string[] = [];
  const challenges: Array<{
    path: string;
    readonly: boolean;
    queryOnly: unknown;
    code: unknown;
    unchanged: boolean;
  }> = [];
  const prepare = Database.prototype.prepare,
    exec = Database.prototype.exec,
    close = Database.prototype.close;
  const selected = (db: Database.Database) => observation.active && observation.opened.has(db);
  const transaction = /^\s*(?:BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;
  vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (
    this: Database.Database,
    sql: string
  ) {
    const statement = prepare.call(this, sql) as Database.Statement;
    if (!statement.readonly && !transaction.test(sql))
      for (const method of ['run', 'get', 'all', 'iterate'] as const) {
        const original = statement[method];
        Object.defineProperty(statement, method, {
          value: function (this: Database.Statement, ...args: unknown[]) {
            if (!challenging && selected(this.database)) writes.push(sql);
            return Reflect.apply(original, this, args);
          },
        });
      }
    return statement;
  });
  vi.spyOn(Database.prototype, 'exec').mockImplementation(function (
    this: Database.Database,
    sql: string
  ) {
    if (
      !challenging &&
      selected(this) &&
      /^\s*(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|VACUUM|REINDEX|ANALYZE)\b/i.test(sql)
    )
      writes.push(sql);
    return exec.call(this, sql);
  });
  vi.spyOn(Database.prototype, 'close').mockImplementation(function (this: Database.Database) {
    if (selected(this) && this.open) {
      challenging = true;
      try {
        // The protected journal exists through real boot/setup, never hand-assembled SQL state.
        expect(this.inTransaction).toBe(false);
        const before = prepare.call(this, 'SELECT * FROM __drizzle_migrations ORDER BY id').all([]);
        expect(before.length).toBeGreaterThan(0);
        const queryOnly = this.pragma('query_only', { simple: true });
        let code: unknown;
        exec.call(this, 'SAVEPOINT serving_reader_challenge');
        try {
          prepare
            .call(
              this,
              'DELETE FROM __drizzle_migrations WHERE id=(SELECT id FROM __drizzle_migrations ORDER BY id LIMIT 1)'
            )
            .run([]);
        } catch (error) {
          code =
            typeof error === 'object' && error !== null && 'code' in error
              ? error.code
              : 'UNCLASSIFIED';
        } finally {
          exec.call(this, 'ROLLBACK TO serving_reader_challenge');
          exec.call(this, 'RELEASE serving_reader_challenge');
        }
        const after = prepare.call(this, 'SELECT * FROM __drizzle_migrations ORDER BY id').all([]);
        challenges.push({
          path: this.name,
          readonly: this.readonly,
          queryOnly,
          code,
          unchanged: JSON.stringify(after) === JSON.stringify(before),
        });
      } finally {
        challenging = false;
      }
    }
    return close.call(this);
  });
  let workerReportFrozen = false;
  const loadWorkerReport = () => {
    const report = process.env.OPENKIT_SERVING_READER_FENCE;
    const rows: Array<{
      path: string;
      readonly: boolean;
      queryOnly: number;
      code: string;
      unchanged: boolean;
      inTransaction: boolean;
      ledger: number;
    }> = [];
    if (!report || !existsSync(report)) return rows;
    for (const line of readFileSync(report, 'utf8').split('\n')) {
      if (!line) continue;
      const row = JSON.parse(line) as {
        error?: string;
        path: string;
        readonly: boolean;
        queryOnly: number;
        code: string;
        unchanged: boolean;
        inTransaction: boolean;
        ledger: number;
      };
      if (row.error) throw new Error(row.error);
      rows.push(row);
    }
    return rows;
  };
  return {
    stop() {
      observation.active = false;
      const rows = loadWorkerReport();
      // Only a caller that observes the Server-work owner arms the worker report; it must cover that owner.
      const serverPath = paths.find((path) => path.includes('/server-work/'));
      const reportArmed = Boolean(process.env.OPENKIT_SERVING_READER_FENCE);
      expect(reportArmed).toBe(serverPath !== undefined);
      if (serverPath !== undefined)
        expect(rows.some((row) => row.path === realpathSync(serverPath))).toBe(true);
      else expect(rows).toEqual([]);
      for (const row of rows) {
        expect(row.inTransaction).toBe(false);
        expect(row.ledger).toBeGreaterThan(0);
        challenges.push(row);
      }
      workerReportFrozen = true;
      delete process.env.OPENKIT_SERVING_READER_FENCE;
    },
    assert() {
      expect(workerReportFrozen).toBe(true);
      // Core Storage65/79; Durable Execution589: actual separate reader must refuse writes.
      expect(observation.opened.size).toBeGreaterThan(0);
      expect([...observation.opened.values()].every((x) => x.readonlyAtOpen)).toBe(true);
      expect([...observation.opened.keys()].every((db) => !db.open)).toBe(true);
      expect(new Set(challenges.map((x) => x.path))).toEqual(
        new Set(paths.map((path) => realpathSync(path)))
      );
      expect(
        challenges.every(
          (x) => x.readonly && x.queryOnly === 1 && x.code === 'SQLITE_READONLY' && x.unchanged
        )
      ).toBe(true);
      expect(writes).toEqual([]); // Includes Main schema/migration execution, never native SQL.
    },
  };
}

/** Fresh real storage owners; no runtime producer, discovery or capture is pre-run. */
async function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'serving-reader-paths-'));
  const coreDb = createTestCoreDb(dataRoot);
  const userId = ensureLocalUser(coreDb);
  const store = createTestStore({ dataRoot });
  const workspace = await store.createWorkspace('Serving readers');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId: userId });
  const thread = await store.createThread(workspace.id, 'First use');
  onTestFinished(async () => {
    observation.active = false;
    delete process.env.OPENKIT_SERVING_READER_FENCE;
    delete process.env.OPENKIT_SERVING_READER_PATHS;
    releaseCommit();
    vi.restoreAllMocks();
    await disposeTestStore(dataRoot, coreDb);
  });
  return { dataRoot, coreDb, userId, store, workspace, thread };
}

/** Preserves a real producer's first native FULL commit and result rather than replacing its ACK. */
async function throughFullCommit<T>(run: () => Promise<T>) {
  const held = await heldCommit(2, run);
  try {
    expect(held.completed()).toBe(false);
  } finally {
    releaseCommit();
  }
  return held.result;
}

it('keeps cold remote MCP and built-in Tool serving opens read-only while retaining their real lifecycle', async () => {
  const f = await fixture();
  const db = openWorkspaceReadDb(f.dataRoot, f.workspace.id);
  onTestFinished(() => {
    if (db.sqlite.open) db.sqlite.close();
  });
  const effect = await createMeasurementEffectFixture({
    ...f,
    workspaces: [{ workspace: f.workspace, db }],
  });
  const aep = listExportableAgentEnvironmentPackageSnapshots(db, f.workspace.id)[0]!.snapshot;
  const gateway = createDefaultWorkerMcpGateway(f.coreDb);
  const app = new Hono();
  const runtime = createInMemoryRuntimeConfigSnapshot({ dataRoot: f.dataRoot });
  registerWorkerMcpRoutes({
    app,
    coreDb: f.coreDb,
    store: f.store,
    runtimeConfig: () => runtime,
    workerMcpGateway: gateway,
    // Existing fixture boundary supplies an authenticated outside AEP; every durable/current
    // Turn, Workspace, policy and capability predicate remains in the actual Tool route.
    workerControlGateway: {
      afterWorkerControlAcknowledgement: async <Value>(read: () => Value) => read(),
      authenticatePackageToken: () => aep,
    } as unknown as WorkerControlGateway,
  });
  const client = new Client({ name: 'serving-reader-builtin', version: '1' });
  const transport = new StreamableHTTPClientTransport(
    new URL('http://nanocore.test/api/worker-capabilities/mcp/openkit-generative'),
    {
      fetch: (request, init) => app.fetch(new Request(request, init)),
      requestInit: { headers: { authorization: `Bearer synthetic-${randomUUID()}` } },
    }
  );
  await client.connect(transport); // Protocol initialization, no tools/list or tools/call warm-up.
  onTestFinished(async () => {
    await client.close();
    await effect.close();
    await gateway.close();
  });
  db.sqlite.close();
  await shutdownControlStoreWorkerClient();
  closeWorkspaceProductReadHandles(f.dataRoot);
  // Keep the effect fixture's captured WorkspaceDb identity, using a fresh physical reader.
  Object.defineProperties(
    db,
    Object.getOwnPropertyDescriptors(openWorkspaceReadDb(f.dataRoot, f.workspace.id))
  );
  const fence = observeServingOpens([workspaceDbPath(f.dataRoot, f.workspace.id)]);
  const witness = await throughFullCommit(() => effect.call(f.workspace.id, 1));
  expect(witness.cold).toBe(true);
  expect(effect.firstEffectCount()).toBe(1);
  const verified = effect.verify(witness);
  expect(verified).toEqual({ capability: 1, permission: 1, toolUsage: 1, terminalItems: 1 });
  const builtin = await client.callTool({ name: 'kernel_apps_list', arguments: {} });
  expect(builtin.isError).not.toBe(true);
  expect(builtin.content).toEqual([
    {
      type: 'text',
      text: JSON.stringify({ page: 1, perPage: 30, totalItems: 0, totalPages: 0, items: [] }),
    },
  ]);
  const builtinCalls = listWorkspaceCapabilityCalls(db, f.workspace.id).filter(
    (x) => x.capabilityId === 'mcp.call-tool.kernel_apps_list'
  );
  expect(builtinCalls).toHaveLength(1);
  expect(builtinCalls[0]!.status).toBe('succeeded');
  const retainedCall = builtinCalls[0]!;
  await client.close();
  await effect.close();
  await gateway.close();
  db.sqlite.close();
  await shutdownControlStoreWorkerClient();
  closeWorkspaceProductReadHandles(f.dataRoot);
  fence.stop();
  const cold = openWorkspaceReadDb(f.dataRoot, f.workspace.id);
  try {
    expect(effect.verify(witness, cold)).toEqual(verified);
    expect(
      listWorkspaceCapabilityCalls(cold, f.workspace.id).find((x) => x.id === retainedCall.id)
    ).toEqual(retainedCall);
    expect(
      new FsStore({ dataRoot: f.dataRoot }).getThreadItem(
        witness.workspaceId,
        effect.turns[0]!.threadId,
        witness.itemId
      ).status
    ).toBe('completed');
  } finally {
    cold.sqlite.close();
    closeWorkspaceProductReadHandles(f.dataRoot);
  }
  fence.assert();
});

/** Evidence reads stay off the fence for their whole life, including close. */
async function withUnobservedServerEvidence<T>(
  dataRoot: string,
  read: (sqlite: Database.Database) => T
): Promise<T> {
  const was = observation.active;
  observation.active = false;
  const sqlite = await openServerOwnerReadConnection(dataRoot, 'server-work', (identity) => {
    if (!/^\d+:\d+$/.test(identity)) throw new Error('Server owner file identity is absent.');
  });
  try {
    return read(sqlite);
  } finally {
    sqlite.close();
    observation.active = was;
  }
}

/** Reads the fixture's bounded capture through its product owner. */
function readObservedRows(
  db: Parameters<typeof readWorkObservationBody>[0],
  turn: { threadId: string; id: string }
) {
  const lineage = { threadId: turn.threadId, turnId: turn.id };
  return db.scope === 'server-work'
    ? readControlWorkObservations(db.sqlite, { kind: 'server' }, lineage)
    : readWorkObservations(db, lineage);
}

it('opens unborrowed Workspace and Server model capture as readers before native retained publication', async () => {
  const f = await fixture();
  let serverStore = await createTestServerWorkStore(f.coreDb);
  const serverThread = await createTestServerThread(serverStore, f.coreDb, 'Server capture');
  const actor = { kind: 'user' as const, id: f.userId };
  const workspaceTurn = await f.store.createTurn(
    f.workspace.id,
    f.thread.id,
    'Workspace capture',
    actor,
    null,
    { captureCoverage: { scope: 'server', value: 'on' } }
  );
  const serverTurn = await serverStore.createServerTurn(
    serverThread.id,
    'Server capture',
    actor,
    null,
    { captureCoverage: { scope: 'server', value: 'on' } }
  );
  await shutdownTestStoreWorker();
  closeWorkspaceProductReadHandles(f.dataRoot);
  const servingPaths = [
    coreDbPath(f.dataRoot),
    serverStoragePath(f.dataRoot, 'server-work'),
    workspaceDbPath(f.dataRoot, f.workspace.id),
  ];
  const report = join(f.dataRoot, 'serving-reader-fence.log');
  writeFileSync(report, '');
  process.env.OPENKIT_SERVING_READER_FENCE = report;
  process.env.OPENKIT_SERVING_READER_PATHS = JSON.stringify(
    servingPaths.map((path) => realpathSync(path))
  );
  const fence = observeServingOpens(servingPaths);
  serverStore = await createTestServerWorkStore(f.coreDb);
  const expected: Array<{
    turn: typeof workspaceTurn | typeof serverTurn;
    rows: ReturnType<typeof readWorkObservations>;
    bodies: Array<Uint8Array | null>;
  }> = [];
  for (const turn of [workspaceTurn, serverTurn]) {
    const label = turn.owner.kind === 'server' ? 'server' : 'workspace';
    await throughFullCommit(() =>
      withTurnModelCapture(
        {
          store: turn.owner.kind === 'server' ? serverStore : f.store,
          turn,
          environment: { systemPrompt: `Exact ${label} prompt`, tools: [] },
        },
        async (context) => {
          const capture = new ModelCapture(
            { ...context, corr: `first-${label}` },
            [],
            'fixture-provider'
          );
          await capture.request({ model: 'fixture-model', input: `Exact ${label} request` });
          await capture.event({ type: 'text_delta', delta: `Exact ${label} reply` });
          await capture.event({ type: 'done' });
          // These are public capture-owner input methods, not fabricated provider/business responses.
          const readCapture = (db: Parameters<typeof readWorkObservationBody>[0]) => {
            const rows = readObservedRows(db, turn);
            expect(rows[0]).toMatchObject({ type: 'env.bound', turnId: turn.id });
            const publications = rows.flatMap((row) =>
              (row.refs ?? [])
                .filter((ref) => ref.edge === 'publication')
                .map((ref) => ({ row, ref }))
            );
            expect(publications.length).toBeGreaterThan(0);
            const bodies = publications.map(({ row, ref }) =>
              readWorkObservationBody(db, {
                bundleId: ref.locator,
                threadId: turn.threadId,
                turnId: turn.id,
                createdAt: row.ts,
                sha256: ref.digest!,
              })
            );
            expect(bodies.every((body) => body !== null)).toBe(true);
            expected.push({ turn, rows, bodies });
          };
          if (turn.owner.kind === 'server') {
            await withUnobservedServerEvidence(f.dataRoot, (sqlite) => {
              readCapture({ scope: 'server-work', dataRoot: f.dataRoot, sqlite });
            });
          } else {
            readCapture(context.workspaceDb);
          }
        }
      )
    );
  }
  await shutdownTestStoreWorker();
  closeWorkspaceProductReadHandles(f.dataRoot);
  fence.stop();
  serverStore = await createTestServerWorkStore(f.coreDb);
  for (const { turn, rows, bodies } of expected) {
    const check = (db: Parameters<typeof readWorkObservationBody>[0]) => {
      expect(readObservedRows(db, turn)).toEqual(rows);
      const coldBodies = rows.flatMap((row) =>
        (row.refs ?? [])
          .filter((ref) => ref.edge === 'publication')
          .map((ref) =>
            readWorkObservationBody(db, {
              bundleId: ref.locator,
              threadId: turn.threadId,
              turnId: turn.id,
              createdAt: row.ts,
              sha256: ref.digest!,
            })
          )
      );
      expect(coldBodies).toEqual(bodies);
    };
    if (turn.owner.kind === 'server') {
      await withUnobservedServerEvidence(f.dataRoot, (sqlite) => {
        check({ scope: 'server-work', dataRoot: f.dataRoot, sqlite });
      });
    } else {
      const db = openWorkspaceReadDb(f.dataRoot, f.workspace.id);
      try {
        check(db);
      } finally {
        db.sqlite.close();
      }
    }
  }
  fence.assert();
});

it('uses reader opens through the first real simulator execution and retains its terminal Turn', async () => {
  vi.stubEnv('OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR', '1');
  onTestFinished(() => vi.unstubAllEnvs());
  const f = await fixture();
  const agentSetup = createTestAgentSetup();
  await admitTestNativeEnvironmentForRoot(f.coreDb, agentSetup.manifest);
  await recordTestNativeRuntimeTarget(f.coreDb);
  const executor = new SimulatedTurnExecutor({
    coreDb: f.coreDb,
    fileAdmission: new FileStorageAdmission(f.dataRoot, () => 1_000_000_000n),
  });
  const text = 'Create one simulator Artifact';
  const actor = { kind: 'user' as const, id: f.userId };
  const turn = await f.store.createTurn(f.workspace.id, f.thread.id, text, actor, null, {
    agentId: agentSetup.manifest.id,
    captureCoverage: { scope: 'server', value: 'off' },
  });
  const requestId = randomUUID();
  const entry = await createTestQueueEntry(f.coreDb, {
    backendId: executor.executionBackend.id,
    queueEntryId: randomUUID(),
    requestId,
    requestedAgentId: agentSetup.manifest.id,
    profileRef: agentSetup.manifest.defaultProfileId ?? null,
    modelId: agentSetup.logicalModels.preferredLogicalModelId ?? null,
    workspaceId: f.workspace.id,
    threadId: turn.threadId,
    turnId: turn.id,
    text: text,
    triggerActor: actor,
    workspaceCwd: null,
    workspaceRoots: [],
  });
  const attempt = createSchedulerExecutionAttempt(f.coreDb, {
    entry,
    preparationInput: { admission: entry, manifest: agentSetup.manifest },
  });
  const preparation = {
    attemptId: attempt.attemptId,
    agentSetup,
    freshLaunchId: allocateEntityId('launch'),
    requestId,
    turn: f.store.getTurnById(turn.id),
    turnInput: text,
    workspaceCwd: null,
    workspaceRoots: [],
  };
  const prepared = await executor.prepareLaunchForTurn(f.store, preparation);
  bindSchedulerExecutionAttemptSession(f.coreDb, {
    attemptId: attempt.attemptId,
    launchId: prepared.launchId,
  });
  await executor.commitPreparedLaunchForTurn(f.store, {
    attemptId: attempt.attemptId,
    preparation,
    prepared,
  });
  await shutdownControlStoreWorkerClient();
  closeWorkspaceProductReadHandles(f.dataRoot);
  const fence = observeServingOpens([workspaceDbPath(f.dataRoot, f.workspace.id)]);
  await reopenAdmittedTestNanoHost(f.coreDb);
  await throughFullCommit(() =>
    executor.startTurn(f.store, turn.id, text, {
      attemptId: attempt.attemptId,
      launchId: prepared.launchId,
      sessionCompatibilityKey: prepared.sessionCompatibilityKey,
      agentSetup,
      requestId,
      triggerActor: actor,
      workspaceRoots: [],
    })
  );
  const retained = f.store.getTurnById(turn.id);
  expect(retained.status).toBe('completed');
  expect(f.store.listArtifacts(f.workspace.id)).toEqual([
    expect.objectContaining({
      content: { body: 'Simulator answer: Concise', format: 'markdown' },
      lastMutationRequestId: requestId,
    }),
  ]);
  await shutdownControlStoreWorkerClient();
  closeWorkspaceProductReadHandles(f.dataRoot);
  fence.stop();
  expect(new FsStore({ dataRoot: f.dataRoot }).getTurnById(turn.id)).toEqual(retained);
  closeWorkspaceProductReadHandles(f.dataRoot);
  fence.assert();
});
