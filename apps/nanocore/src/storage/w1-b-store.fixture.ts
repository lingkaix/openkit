// Test-only SQLite witness: the counter survives rollback, unlike a trigger log table.
// Only the disposable fixture installs triggers. The real writer and SQLite perform all DML.
import type Database from 'better-sqlite3';
import { vi } from 'vitest';
import type { openImageSession } from '../test-support/core-write-witness-image.fixture.js';

export type Session = Awaited<ReturnType<typeof openImageSession>>;
const attempts = vi.hoisted(() => new Int32Array(new SharedArrayBuffer(4)));

vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  const { createRequire } = await import('node:module');
  const database = createRequire(import.meta.url).resolve('better-sqlite3');
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        const probe = `{
        const Database=require(${JSON.stringify(database)});
        const counter=require('node:worker_threads').workerData.rowAttempts;
        const seen=new WeakSet(), prepare=Database.prototype.prepare;
        Database.prototype.prepare=function(...args){
          if(!seen.has(this)){
            this.function('w1_b_attempt',()=>Atomics.add(counter,0,1)+1);
            seen.add(this);
          }
          return prepare.apply(this,args);
        };
      }\n`;
        super(
          probe +
            (options?.eval ? String(filename) : `import(${JSON.stringify(String(filename))});`),
          { ...options, eval: true, workerData: { ...options?.workerData, rowAttempts: attempts } }
        );
      }
    },
  };
});

export function countWrites(db: Database.Database, events: readonly string[], skipFirst = false) {
  Atomics.store(attempts, 0, 0);
  for (const [i, event] of events.entries()) {
    db.exec(`CREATE TRIGGER w1_b_${i} BEFORE ${event}
      WHEN w1_b_attempt()=1 BEGIN ${skipFirst ? 'SELECT RAISE(IGNORE);' : 'SELECT 1;'} END`);
  }
  return () => Atomics.load(attempts, 0);
}
export function removeCounters(db: Database.Database, events: readonly string[]) {
  for (const i of events.keys()) db.exec(`DROP TRIGGER w1_b_${i}`);
}

export const coreTables = [
  'host_desired_objects',
  'host_desired_revisions',
  'host_native_handoff_outbox',
  'host_object_blobs',
  'control_executions',
  'control_execution_steps',
  'idempotency_requests',
  'receipt_prune_horizon',
];
export function snapshot(db: Database.Database, tables: readonly string[] = coreTables) {
  return Object.fromEntries(
    tables.map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])
  );
}
