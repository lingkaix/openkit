import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openCoreDb, serverStoragePath } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { createDemoStore } from '../test-support/demo-store.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../test-support/local-user.js';
import { shutdownTestStoreWorker } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';

const fixtureDatabases: ReturnType<typeof openCoreDb>[] = [];
vi.mock('better-sqlite3', async (load) => {
  const actual = await load<{ default: typeof Database }>();
  const { traceMainDatabase } = await import('../test-support/main-io-trace.js');
  return { ...actual, default: traceMainDatabase(actual.default) };
});

afterEach(async () => {
  await shutdownTestStoreWorker();
  for (const coreDb of fixtureDatabases.splice(0)) {
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    rmSync(coreDb.dataRoot, { recursive: true, force: true });
  }
});

/** Publishes native Demo storage before membership; explicit import fixtures retain their own publication. */
async function createMigratedCoreDb(registerDemoMembership = true) {
  const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-scheduler-restart-')));
  fixtureDatabases.push(coreDb);
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  if (registerDemoMembership) {
    await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
  }
  return coreDb;
}

/** Counts owner statements, including calls through cached prepared statements. */
function countRecoverySqlExecutions(coreDb: ReturnType<typeof openCoreDb>) {
  const statement = coreDb.sqlite.prepare('SELECT 1');
  const prototype = Object.getPrototypeOf(statement) as Database.Statement;
  const counts = { executions: 0, reads: 0 };
  const nativePath = serverStoragePath(coreDb.dataRoot, 'nanohost');
  const restore: Array<() => void> = [];
  for (const method of ['get', 'all', 'iterate', 'run'] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, method)!;
    const original = prototype[method];
    Object.defineProperty(prototype, method, {
      ...descriptor,
      value: function (this: Database.Statement, ...parameters: unknown[]) {
        if (this.database === coreDb.sqlite || this.database.name === nativePath) {
          counts.executions++;
          if (/^\s*(SELECT|WITH|EXPLAIN)\b/i.test(this.source)) counts.reads++;
        }
        return Reflect.apply(original, this, parameters);
      },
    });
    restore.push(() => Object.defineProperty(prototype, method, descriptor));
  }
  return {
    counts,
    restore: () => {
      for (const undo of restore.reverse()) undo();
    },
  };
}

describe('failed-start busy-history proof cost (#164)', () => {
  it('counts executions of already prepared SQLite reads', async () => {
    const coreDb = await createMigratedCoreDb();
    const cached = coreDb.sqlite.prepare('SELECT 1');
    const counter = countRecoverySqlExecutions(coreDb);
    try {
      cached.get();
      cached.get();
      cached.all();
      Array.from(cached.iterate());
      cached.run();
      expect(counter.counts).toEqual({ executions: 5, reads: 5 });
    } finally {
      counter.restore();
      coreDb.sqlite.close();
    }
  });

  // Three migrated fixtures and 37,800 history rows need setup time; SQL reads remain the oracle.
});
