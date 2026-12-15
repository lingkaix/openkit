// openkit-test-platform: posix
/** Bootstrap Failure Scope and Storage65: existing-only reads retain quarantine and original native readiness. */

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Worker as NativeWorker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { refuseScope } from '../bootstrap/readiness.js';
import {
  observedWorkerCommand,
  observedWorkerReply,
} from '../test-support/control-worker-observation.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { readUserEvidence } from '../test-support/user-read-evidence.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { openCoreDb } from './db.js';
import { coreDbPath, userDbPath } from './fs-layout.js';
import { applyMigrations } from './migrate.js';
import { initializeUserStorage } from './server-owner-bindings.js';

const observed = vi.hoisted(() => ({
  order: 0,
  selected: new Set<string>(),
  main: [] as Array<{ sqlite: Database.Database; path: string; order: number }>,
  posts: [] as Array<{ worker: NativeWorker; message: Record<string, unknown>; order: number }>,
  replies: [] as Array<{ worker: NativeWorker; message: Record<string, unknown>; order: number }>,
  holdPath: '',
  captured: undefined as undefined | (() => void),
  release: undefined as undefined | (() => void),
  snapshotPosts: 0,
  readers: [] as Array<{
    phase: 'opened' | 'closed';
    readonly: boolean;
    queryOnly: number;
    handle: number;
    name: string;
    order: number;
  }>,
}));
vi.mock('better-sqlite3', async (load) => {
  const actual = await load<{ default: typeof Database }>();
  return {
    ...actual,
    default: new Proxy(actual.default, {
      construct(target, args, newTarget) {
        const sqlite = Reflect.construct(target, args, newTarget) as Database.Database;
        if (observed.selected.has(String(args[0])))
          observed.main.push({ sqlite, path: String(args[0]), order: ++observed.order });
        return sqlite;
      },
    }),
  };
});
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        const name = String(filename);
        if (!name.includes('core-write-c2a-read-worker')) {
          super(filename, options);
          return;
        }
        const entry = name.startsWith('file:') ? name : pathToFileURL(name).href;
        const prelude = `
          (async () => {
            const { parentPort, workerData } = require('node:worker_threads');
            const { createRequire } = require('node:module');
            const Original = createRequire(workerData.requireFrom)('better-sqlite3');
            const seen = new WeakMap();
            let nextHandle = 0;
            const nativeClose = Original.prototype.close;
            Original.prototype.close = function (...args) {
              const handle = seen.get(this);
              const wasOpen = this.open === true;
              const name = this.name;
              const result = nativeClose.apply(this, args);
              // Only the close that actually ends an open handle counts; a repeated close does not.
              if (handle !== undefined && wasOpen && this.open !== true)
                parentPort.postMessage({
                  admissionFixture: 'reader',
                  phase: 'closed',
                  readonly: this.readonly === true,
                  handle,
                  name,
                });
              return result;
            };
            const prepare = Original.prototype.prepare;
            Original.prototype.prepare = function (...args) {
              if (!seen.has(this)) {
                const handle = ++nextHandle;
                seen.set(this, handle);
                let queryOnly = -1;
                try { queryOnly = Number(this.pragma('query_only', { simple: true })); } catch (error) {}
                parentPort.postMessage({
                  admissionFixture: 'reader',
                  phase: 'opened',
                  readonly: this.readonly === true,
                  queryOnly,
                  handle,
                  name: this.name,
                });
              }
              return prepare.apply(this, args);
            };
            await import(workerData.entry);
          })().catch(error => { setImmediate(() => { throw error; }); });`;
        super(prelude, {
          ...options,
          eval: true,
          workerData: {
            requireFrom: fileURLToPath(new URL('../../package.json', import.meta.url)),
            entry,
          },
        });
      }
      override postMessage(...args: Parameters<NativeWorker['postMessage']>): void {
        const frame = args[0] as { kind?: string; request?: { queryName?: string } };
        if (
          frame?.kind === 'read-snapshot' &&
          String(frame.request?.queryName ?? '').startsWith('user.')
        )
          observed.snapshotPosts++;
        const message = observedWorkerCommand(args[0]);
        if (message)
          observed.posts.push({
            worker: this,
            message,
            order: ++observed.order,
          });
        super.postMessage(...args);
      }
      override emit(event: string | symbol, ...args: unknown[]): boolean {
        const signal = args[0] as
          | {
              admissionFixture?: string;
              phase?: string;
              readonly?: boolean;
              queryOnly?: number;
              handle?: number;
              name?: string;
            }
          | undefined;
        if (event === 'message' && signal?.admissionFixture === 'reader') {
          observed.readers.push({
            phase: signal.phase === 'closed' ? 'closed' : 'opened',
            readonly: signal.readonly === true,
            queryOnly: Number(signal.queryOnly ?? -1),
            handle: Number(signal.handle ?? -1),
            name: String(signal.name ?? ''),
            order: ++observed.order,
          });
          return true;
        }
        const message = observedWorkerReply(args[0]);
        if (event === 'message' && message) {
          const request = observed.posts.find(
            (row) => row.worker === this && row.message.id === message.id
          );
          const record = () =>
            observed.replies.push({ worker: this, message, order: ++observed.order });
          if (
            observed.holdPath &&
            request?.message.path === observed.holdPath &&
            message.operation === 'open' &&
            message.status === 'ok'
          ) {
            if (observed.release) throw new Error('Original native User OPEN acknowledged twice.');
            observed.release = () => {
              observed.release = undefined;
              observed.holdPath = '';
              record();
              super.emit(event, ...args);
            };
            observed.captured?.();
            return true;
          }
          record();
        }
        return super.emit(event, ...args);
      }
    },
  };
});
const cleanup: Array<() => void> = [];
afterEach(async () => {
  observed.release?.();
  for (const { sqlite } of observed.main) if (sqlite.open) sqlite.close();
  try {
    await shutdownControlStoreWorkerClient();
  } finally {
    for (const finish of cleanup.splice(0).reverse()) finish();
  }
  observed.order = 0;
  observed.selected.clear();
  observed.main = [];
  observed.posts = [];
  observed.replies = [];
  observed.holdPath = '';
  observed.captured = undefined;
  observed.release = undefined;
  observed.snapshotPosts = 0;
  observed.readers = [];
});
function posts(operation: string, database: string) {
  return observed.posts.filter(
    (row) => row.message.operation === operation && row.message.database === database
  );
}
function acks(operation: string, database: string) {
  return posts(operation, database).flatMap((request) =>
    observed.replies.filter(
      (reply) =>
        reply.worker === request.worker &&
        reply.message.id === request.message.id &&
        reply.message.operation === operation &&
        reply.message.status === 'ok'
    )
  );
}
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'openkit-existing-user-read-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const core = openCoreDb(root);
  cleanup.push(() => {
    if (core.sqlite.open) core.sqlite.close();
  });
  applyMigrations(core);
  const userId = ensureLocalUser(core),
    client = getControlStoreWorkerClient(),
    corePath = coreDbPath(root),
    coreKey = `core:${corePath}`;
  await client.open({ database: coreKey, path: corePath, create: false, initialize: 'core' });
  expect(acks('open', coreKey)).toHaveLength(1);
  return { root, userId, client, coreKey, path: userDbPath(root, userId) };
}
function snapshot(root: string): unknown[] {
  if (!existsSync(root)) return [];
  const rows: unknown[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    const path = join(root, entry.name),
      metadata = statSync(path);
    if (entry.isDirectory()) {
      rows.push({ path: relative(root, path), directory: true });
      for (const row of snapshot(path)) rows.push({ parent: entry.name, row });
    } else
      rows.push({
        path: relative(root, path),
        dev: metadata.dev,
        ino: metadata.ino,
        bytes: metadata.size,
        sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
      });
  }
  return rows;
}
function report(name: string, value: Record<string, unknown>) {
  process.stderr.write(`${JSON.stringify({ existingUserReadAdmission: { name, ...value } })}\n`);
}

it('refuses quarantined existing and missing Users before native admission or layout changes', async () => {
  const f = await fixture(),
    key = `user:${f.path}`;
  await initializeUserStorage(f.client, f.root, f.userId);
  await f.client.close(key);
  expect(acks('close', key)).toHaveLength(1);
  expect(existsSync(`${f.path}-wal`)).toBe(false);
  expect(existsSync(`${f.path}-shm`)).toBe(false);
  const missingId = allocateEntityId('usr'),
    missingPath = userDbPath(f.root, missingId),
    missingRoot = dirname(dirname(missingPath)),
    userRoot = dirname(dirname(f.path));
  expect(existsSync(missingRoot)).toBe(false);
  const retained = snapshot(userRoot),
    offerCount = posts('open', key).length;
  observed.selected.add(f.path);
  observed.selected.add(missingPath);
  refuseScope(f.root, { scope: 'user', id: f.userId, check: 'records' });
  refuseScope(f.root, { scope: 'user', id: missingId, check: 'records' });
  const existing = await f.client.readUserSnapshot(f.root, f.userId, 'user.readiness', []);
  const missing = await f.client.readUserSnapshot(f.root, missingId, 'user.readiness', []);
  report('quarantined', {
    existing,
    missing,
    retainedSourceUnchanged: JSON.stringify(snapshot(userRoot)) === JSON.stringify(retained),
    missingDirectoryCreated: existsSync(missingRoot),
  });
  expect(existing).toEqual({ state: 'unavailable', owner: 'user', reason: 'recovery-required' });
  expect(missing).toEqual({ state: 'unavailable', owner: 'user', reason: 'recovery-required' });
  expect(posts('open', key)).toHaveLength(offerCount);
  expect(posts('open', `user:${missingPath}`)).toHaveLength(0);
  expect(observed.main).toHaveLength(0);
  expect(snapshot(userRoot)).toEqual(retained);
  expect(existsSync(missingRoot)).toBe(false);
});

it('reports a genuinely absent admitted User as missing without creating its directory', async () => {
  const f = await fixture(),
    missingId = allocateEntityId('usr'),
    missingPath = userDbPath(f.root, missingId),
    scopeRoot = dirname(dirname(missingPath));
  observed.selected.add(missingPath);
  expect(existsSync(scopeRoot)).toBe(false);
  const selected = await f.client.readUserSnapshot(f.root, missingId, 'user.readiness', []);
  expect(selected).toEqual({ state: 'unavailable', owner: 'user', reason: 'missing' });
  expect(posts('open', `user:${missingPath}`)).toHaveLength(0);
  expect(observed.main).toHaveLength(0);
  expect(existsSync(scopeRoot)).toBe(false);
  await f.client.checkpoint(f.coreKey);
  expect(acks('checkpoint', f.coreKey)).toHaveLength(1);
  expect(posts('open', `user:${missingPath}`)).toHaveLength(0);
  expect(observed.main).toHaveLength(0);
  expect(existsSync(scopeRoot)).toBe(false);
  report('missing', {
    selected,
    directoryCreated: existsSync(scopeRoot),
  });
});

it('joins the real pending original User OPEN acknowledgement before named readiness returns the current journal', async () => {
  const f = await fixture(),
    key = `user:${f.path}`;
  expect(existsSync(f.path)).toBe(false);
  observed.selected.add(f.path);
  observed.holdPath = f.path;
  const captured = new Promise<void>((resolve) => {
    observed.captured = resolve;
  });
  let originalSettled = false;
  const original = initializeUserStorage(f.client, f.root, f.userId).then(() => {
    originalSettled = true;
  });
  await captured; // Only the genuine successful native OPEN reply reaches this boundary; it is not fabricated.
  expect(existsSync(f.path)).toBe(true);
  let resolved = false;
  const selected = f.client
    .readUserSnapshot(f.root, f.userId, 'user.readiness', [])
    .then((result) => {
      resolved = true;
      return result;
    });
  try {
    await f.client.checkpoint(f.coreKey); // A genuine sibling ACK proves event-loop progress while User readiness remains held.
    expect(resolved).toBe(false);
    expect(originalSettled).toBe(false);
    expect(posts('open', key)).toHaveLength(1);
    expect(acks('open', key)).toHaveLength(0);
    expect(observed.main).toHaveLength(0);
    expect(observed.snapshotPosts).toBe(0);
    expect(observed.readers).toEqual([]);
  } finally {
    observed.release?.();
  }
  const readiness = await Promise.all([original, selected]).then(([, result]) => result);
  expect(acks('open', key)).toHaveLength(1);
  expect(observed.main).toHaveLength(0);
  expect(readiness).toEqual({ state: 'ready', value: true });
  const opened = observed.readers.filter((row) => row.phase === 'opened' && row.name === f.path);
  expect(opened.length).toBeGreaterThan(0);
  const acknowledged = acks('open', key)[0]!.order;
  // Every User reader, not only the first, is readonly, query_only and opened after the original ACK.
  for (const reader of opened) {
    expect(reader).toMatchObject({ readonly: true, queryOnly: 1 });
    expect(reader.order).toBeGreaterThan(acknowledged);
  }
  const journal = JSON.parse(
    readFileSync(new URL('../../drizzle/user/meta/_journal.json', import.meta.url), 'utf8')
  ) as { entries: Array<{ when: number }> };
  const timestamps = journal.entries.map((entry) => entry.when).sort((a, b) => a - b);
  expect(
    readUserEvidence<{ created_at: number }>(
      f.root,
      f.userId,
      'SELECT created_at FROM __drizzle_migrations ORDER BY created_at'
    ).map((row) => row.created_at)
  ).toEqual(timestamps);
  report('pending-original-open', {
    currentJournal: timestamps,
  });
  await f.client.close(key);
  expect(acks('close', key)).toHaveLength(1);
  // Every User reader opened at any time is readonly, query_only and opened after the original ACK,
  // and each reader identity is closed exactly once, after it opened; none leaks past the owner CLOSE.
  const readersAfterClose = observed.readers.filter((row) => row.name === f.path);
  const openedAfterClose = readersAfterClose.filter((row) => row.phase === 'opened');
  expect(openedAfterClose.length).toBeGreaterThanOrEqual(opened.length);
  expect(new Set(openedAfterClose.map((row) => row.handle)).size).toBe(openedAfterClose.length);
  for (const reader of openedAfterClose) {
    expect(reader.handle).toBeGreaterThan(0);
    expect(reader).toMatchObject({ readonly: true, queryOnly: 1 });
    expect(reader.order).toBeGreaterThan(acknowledged);
    const closes = readersAfterClose.filter(
      (row) => row.phase === 'closed' && row.handle === reader.handle
    );
    expect(closes, `reader handle ${reader.handle}`).toHaveLength(1);
    expect(closes[0]!.order).toBeGreaterThan(reader.order);
    expect(closes[0]!.readonly).toBe(true);
  }
  expect(readersAfterClose.filter((row) => row.phase === 'closed')).toHaveLength(
    openedAfterClose.length
  );
  expect(existsSync(`${f.path}-wal`)).toBe(false);
  expect(existsSync(`${f.path}-shm`)).toBe(false);
});
