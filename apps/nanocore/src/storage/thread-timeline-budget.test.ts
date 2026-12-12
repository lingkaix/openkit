// Storage integration fixtures exercise retained native authority through the public timeline read.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { createAppWithWorkspaceAuthority } from '../test-support/app.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { disposeTestStore } from '../test-support/store.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { prepareRetainedProductJson } from './immutable-content.js';
import { publishedTurnState, turnRowJson } from './retained-work-metadata-v1.js';
import { nativeProductScope, readNativeProduct } from './workspace-file-records.js';

type Statement = Database.Statement<unknown[], unknown>;

type StatementExecution = {
  database: Database.Database;
  source: string;
  args: unknown[];
};

type SqlReadSample = {
  historyRows: number;
  historyBytes: number;
  executions: StatementExecution[];
};

function observedRowBytes(row: unknown): number {
  if (row === null || typeof row !== 'object') return 0;
  let bytes = 0;
  for (const value of Object.values(row)) {
    if (typeof value === 'string') bytes += Buffer.byteLength(value);
    else if (typeof value === 'number' || typeof value === 'bigint') bytes += 8;
    else if (Buffer.isBuffer(value)) bytes += value.byteLength;
  }
  return bytes;
}

function touchesControlHistory(source: string): boolean {
  return /\bcontrol_(?:turns|product_entries)\b/i.test(source);
}

function observeSqliteReads() {
  const probe = new Database(':memory:');
  const prototype = Object.getPrototypeOf(probe.prepare('SELECT 1')) as Statement;
  probe.close();
  const original = {
    all: prototype.all,
    get: prototype.get,
    iterate: prototype.iterate,
  };
  let active = false;
  let historyRows = 0;
  let historyBytes = 0;
  let executions: StatementExecution[] = [];
  let executionKeys = new Set<string>();
  const recordExecution = (statement: Statement, args: unknown[]) => {
    if (!active || !touchesControlHistory(statement.source)) return;
    const key = `${statement.database.name}\0${statement.source}`;
    if (executionKeys.has(key)) return;
    executionKeys.add(key);
    executions.push({ database: statement.database, source: statement.source, args: [...args] });
  };
  const recordRow = (statement: Statement, row: unknown) => {
    if (!active || !touchesControlHistory(statement.source)) return;
    historyRows += 1;
    historyBytes += observedRowBytes(row);
  };
  Object.defineProperty(prototype, 'get', {
    value: function (this: Statement, ...args: unknown[]) {
      recordExecution(this, args);
      const row = original.get.apply(this, args);
      if (row !== undefined) recordRow(this, row);
      return row;
    },
  });
  Object.defineProperty(prototype, 'all', {
    value: function (this: Statement, ...args: unknown[]) {
      recordExecution(this, args);
      const result = original.all.apply(this, args);
      for (const row of result) recordRow(this, row);
      return result;
    },
  });
  Object.defineProperty(prototype, 'iterate', {
    value: function (this: Statement, ...args: unknown[]) {
      recordExecution(this, args);
      const statement = this;
      const iterator = original.iterate.apply(this, args);
      return (function* () {
        for (const row of iterator) {
          recordRow(statement, row);
          yield row;
        }
      })();
    },
  });
  return {
    measure<T>(read: () => Promise<T>): Promise<{ value: T; sample: SqlReadSample }> {
      historyRows = 0;
      historyBytes = 0;
      executions = [];
      executionKeys = new Set<string>();
      active = true;
      return read().then(
        (value) => {
          active = false;
          return { value, sample: { historyRows, historyBytes, executions } };
        },
        (error: unknown) => {
          active = false;
          throw error;
        }
      );
    },
    restore() {
      Object.defineProperty(prototype, 'get', { value: original.get });
      Object.defineProperty(prototype, 'all', { value: original.all });
      Object.defineProperty(prototype, 'iterate', { value: original.iterate });
    },
  };
}

function controlHistoryAliases(source: string): Set<string> {
  const aliases = new Set<string>();
  for (const table of ['control_turns', 'control_product_entries']) {
    aliases.add(table);
    const pattern = new RegExp(
      `\\b(?:FROM|JOIN)\\s+${table}(?:\\s+(?:AS\\s+)?(?!INDEXED\\b|WHERE\\b|ON\\b|ORDER\\b|GROUP\\b|LIMIT\\b)([A-Za-z_][A-Za-z0-9_]*))?`,
      'gi'
    );
    for (const match of source.matchAll(pattern)) if (match[1]) aliases.add(match[1]);
  }
  return aliases;
}

function controlHistoryScanFindings(sample: SqlReadSample): string[] {
  const findings: string[] = [];
  const opened = new Map<string, Database.Database>();
  try {
    for (const execution of sample.executions) {
      let database = execution.database;
      if (!database.open) {
        database =
          opened.get(execution.database.name) ??
          new Database(execution.database.name, { readonly: true, fileMustExist: true });
        opened.set(execution.database.name, database);
      }
      const aliases = controlHistoryAliases(execution.source);
      const plan = database
        .prepare(`EXPLAIN QUERY PLAN ${execution.source}`)
        .all(...execution.args) as Array<{ detail: string }>;
      for (const row of plan) {
        const scan = /(?:^|\s)SCAN\s+([^\s]+)/.exec(row.detail);
        if (scan && aliases.has(scan[1]!))
          findings.push(`${row.detail} :: ${execution.source.replace(/\s+/g, ' ').slice(0, 180)}`);
      }
    }
    return [...new Set(findings)];
  } finally {
    for (const database of opened.values()) if (database.open) database.close();
  }
}

function expectNoHistoryScan(sample: SqlReadSample) {
  expect(controlHistoryScanFindings(sample)).toEqual([]);
}

function expectSqlReadInvariance(before: SqlReadSample, after: SqlReadSample) {
  expect(after.historyRows).toBe(before.historyRows);
  expect(after.historyBytes).toBe(before.historyBytes);
}

it('keeps timeline and dashboard windows bounded as native history and unrelated Threads grow', async () => {
  const root = mkdtempSync(join(tmpdir(), 'timeline-budget-'));
  const observer = observeSqliteReads();
  try {
    const store = await createDemoStore({ dataRoot: root });
    const thread = await store.createThread(DEMO_WORKSPACE_ID, 'Budget fixture');
    const siblings = [];
    for (let index = 0; index < 20; index++)
      siblings.push(await store.createThread(DEMO_WORKSPACE_ID, `Sibling ${index}`));
    const actor = { kind: 'user' as const, id: FIXTURE_LOCAL_USER_ID };
    const seed = await store.createTurn(
      DEMO_WORKSPACE_ID,
      thread.id,
      'Native retained header',
      actor
    );
    await store.completeTurn(seed.id, {
      status: 'completed',
      completedAt: '2026-11-08T17:00:00.000Z',
    });
    const app = createAppWithWorkspaceAuthority({ store, dataRoot: root });
    const scope = nativeProductScope(root, { kind: 'workspace', workspaceId: DEMO_WORKSPACE_ID });
    const retained = readNativeProduct(scope, 'turn', seed.id)!;
    await shutdownControlStoreWorkerClient();
    // Real read-boundary fixture from an owner-created terminal header. This does
    // not qualify execution, terminal receipts, sealing or whole-Store bootstrap.
    const sqlite = new Database(scope.path, { fileMustExist: true });
    try {
      const insert = sqlite.prepare(
        'INSERT INTO control_turns(id,thread_id,agent_session_id,status,schema_version,revision,record_json,admission_order) VALUES(?,?,NULL,?,1,1,?,?)'
      );
      sqlite.transaction(() => {
        for (let index = 1; index < 4_999; index++) {
          const id = allocateEntityId('tu');
          const record = { ...retained.record, id };
          insert.run(
            id,
            thread.id,
            publishedTurnState(record.status),
            turnRowJson(record),
            10_000 + index
          );
        }
      })();
    } finally {
      sqlite.close();
    }
    const turn = await store.createTurn(
      DEMO_WORKSPACE_ID,
      thread.id,
      'Ten thousand ordinary messages',
      actor
    );
    const client = getControlStoreWorkerClient();
    const database = `workspace:${scope.path}`;
    await client.open({
      database,
      path: scope.path,
      dataRoot: root,
      create: false,
      initialize: 'workspace',
      productOwner: scope.owner,
      contentMount: scope.contentMount,
    });
    // Use the real native entry writer in its bounded 32-entry tuples, with each FULL ACK.
    for (let start = 0; start < 10_000; start += 32) {
      const entries = [];
      for (let index = start; index < Math.min(10_000, start + 32); index++) {
        const item = {
          id: allocateEntityId('it'),
          owner: scope.owner,
          threadId: thread.id,
          turnId: turn.id,
          type: 'assistant-message',
          status: 'completed',
          text: `Progress note ${index}`,
          createdAt: '2026-11-08T17:00:00.000Z',
          completedAt: '2026-11-08T17:00:00.000Z',
        };
        entries.push({
          kind: 'item' as const,
          turnId: turn.id,
          sequence: index + 1,
          expectedRevision: 0,
          ...(await prepareRetainedProductJson(
            scope.contentMount,
            scope.owner,
            join(root, 'workspaces', DEMO_WORKSPACE_ID, 'runtime', 'staging'),
            writeRetainedV1(item)
          )),
        });
      }
      await client.products(database, { products: [], entries });
    }
    const selector = { workspaceId: DEMO_WORKSPACE_ID, threadId: thread.id };
    const readTimeline = async () => {
      const measured = await observer.measure(async () => {
        const response = await app.request('/api/app/operations/thread.timeline', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(selector),
        });
        return { response, text: await response.text() };
      });
      const { response, text } = measured.value;
      expect(response.status).toBe(200);
      const bytes = Buffer.byteLength(text);
      expect(bytes).toBeLessThanOrEqual(262_144);
      const result = JSON.parse(text);
      expect(result.runs).toHaveLength(31);
      expect(result.runs.at(-1).id).toBe(turn.id);
      expect(result.runs.at(-1).statistics.messages).toBe(10_000);
      return { bytes, sample: measured.sample };
    };
    const beforeTimeline = await readTimeline();
    expectNoHistoryScan(beforeTimeline.sample);
    const forbidden = [
      'listThreadTurns',
      'listThreadItems',
      'listThreads',
      'listArtifacts',
      'listCommandRequests',
    ] as const;
    const spies = forbidden.map((name) =>
      vi.spyOn(store, name).mockImplementation(() => {
        throw new Error(`Dashboard called ${name}`);
      })
    );
    const readDashboard = async () => {
      const measured = await observer.measure(async () => {
        const response = await app.request('/api/app/operations/thread.dashboard', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(selector),
        });
        return { response, text: await response.text() };
      });
      const { response, text } = measured.value;
      expect(response.status).toBe(200);
      const bytes = Buffer.byteLength(text);
      expect(bytes).toBeLessThanOrEqual(32768);
      const dashboard = JSON.parse(text);
      expect(dashboard.turns).toHaveLength(1);
      expect(dashboard.turns[0]).toMatchObject({ id: turn.id, items: [] });
      expect(dashboard.now).toMatchObject({ turnId: turn.id, status: 'running' });
      return { bytes, sample: measured.sample };
    };
    try {
      const beforeDashboard = await readDashboard();
      expectNoHistoryScan(beforeDashboard.sample);
      await shutdownControlStoreWorkerClient();
      const growthDb = new Database(scope.path, { fileMustExist: true });
      try {
        const insert = growthDb.prepare(
          'INSERT INTO control_turns(id,thread_id,agent_session_id,status,schema_version,revision,record_json,admission_order) VALUES(?,?,NULL,?,1,1,?,?)'
        );
        growthDb.transaction(() => {
          // A metadata-only read-boundary fixture, never qualification of Turn execution or terminal receipts.
          for (let index = 0; index < 15000; index++) {
            const id = allocateEntityId('tu');
            const threadId = index < 5000 ? thread.id : siblings[index % siblings.length]!.id;
            insert.run(
              id,
              threadId,
              publishedTurnState(retained.record.status),
              turnRowJson({ ...retained.record, id, threadId }),
              index < 5000 ? index + 2 : 20_001 + index - 5000
            );
          }
        })();
      } finally {
        growthDb.close();
      }
      const afterDashboard = await readDashboard();
      const afterTimeline = await readTimeline();
      expect(afterDashboard.bytes).toBe(beforeDashboard.bytes);
      expectNoHistoryScan(afterDashboard.sample);
      expectNoHistoryScan(afterTimeline.sample);
      expectSqlReadInvariance(beforeDashboard.sample, afterDashboard.sample);
      expectSqlReadInvariance(beforeTimeline.sample, afterTimeline.sample);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      const originalGetThread = store.getThread.bind(store);
      let scanned = false;
      const fullScanSpy = vi
        .spyOn(store, 'getThread')
        .mockImplementation((workspaceId, threadId) => {
          if (!scanned) {
            scanned = true;
            const scanDb = new Database(scope.path, { readonly: true, fileMustExist: true });
            try {
              scanDb.prepare('SELECT * FROM control_turns').all();
              scanDb.prepare('SELECT * FROM control_product_entries').all();
            } finally {
              scanDb.close();
            }
          }
          return originalGetThread(workspaceId, threadId);
        });
      let scannedTimeline: Awaited<ReturnType<typeof readTimeline>>;
      try {
        scannedTimeline = await readTimeline();
      } finally {
        fullScanSpy.mockRestore();
      }
      expect(() => expectNoHistoryScan(scannedTimeline.sample)).toThrow();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  } finally {
    observer.restore();
    await disposeTestStore(root);
  }
}, 120_000);
