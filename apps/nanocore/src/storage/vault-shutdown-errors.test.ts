// openkit-test-platform: posix

import { copyFileSync, existsSync, mkdtempSync, renameSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Worker as NativeWorker, WorkerOptions } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import { expect, it, onTestFinished, vi } from 'vitest';
import { ensureLocalUser } from '../test-support/local-user.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import {
  isControlWorkerReply,
  isControlWorkerRequest,
  isCoreWriteWireReplyEnvelope,
} from './control-store-worker-protocol.js';
import { isCoreWriteWireCommandEnvelope } from './core-write-ports.js';
import { openCoreDb, openSupportedScopeReadOnlySqlite, openUserDb } from './db.js';
import { coreDbPath, ensureWorkspaceLayout, userDbPath, workspaceDbPath } from './fs-layout.js';
import { applyMigrations, applyScopedMigrations } from './migrate.js';
import { openInitializedUserReadDb } from './server-owner-bindings.js';
import { closeVaultReaders, vaultHomeReader } from './vault-home-readers.js';

const probe = vi.hoisted(() => ({
  // [armed, Core close fault observed, User close: 0 absent / 1 before fault / 2 after fault]
  trace: new Int32Array(new SharedArrayBuffer(12)),
  core: '',
  user: '',
  failDrains: false,
  drains: 0,
  writes: 0,
  cold: [] as string[],
  coldId: -1,
  coldAcks: [] as string[],
  closing: [] as { operation: string; id: number; host: string | undefined }[],
  acknowledged: [] as { operation: string; id: number; host: string }[],
}));

// Keep real SQLite handles and the shipped Worker. Inject the writer fault only
// after its native close, and reader faults only at the acknowledgement boundary.
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(filename: string | URL, options?: WorkerOptions) {
        const prelude = `
        const {workerData}=require('node:worker_threads');
        const Database=require(workerData.driver);
        const close=Database.prototype.close;
        Database.prototype.close=function(...args) {
          const trace=workerData.trace;
          const armed=Atomics.load(trace,0) && !this.readonly;
          const path=this.name;
          const result=close.apply(this,args);
          if(armed && path===workerData.core){
            Atomics.store(trace,1,1);
            throw new Error('Injected Core writer close failure');
          }
          if(armed && path===workerData.user) Atomics.store(trace,2,1+Atomics.load(trace,1));
          return result;
        };
      `;
        const entry = options?.eval
          ? String(filename)
          : `import(${JSON.stringify(String(filename))});`;
        super(prelude + entry, {
          ...options,
          eval: true,
          workerData: {
            ...options?.workerData,
            driver: createRequire(import.meta.url).resolve('better-sqlite3'),
            trace: probe.trace,
            core: probe.core,
            user: probe.user,
          },
        });
      }
      override postMessage(...args: Parameters<NativeWorker['postMessage']>) {
        const frame: unknown = args[0];
        const request = isCoreWriteWireCommandEnvelope(frame)
          ? { ...frame.command, version: frame.protocolVersion, id: frame.id }
          : frame;
        if (
          isControlWorkerRequest(request) &&
          (request.operation === 'shutdown' || request.operation === 'shutdown-readers')
        ) {
          probe.closing.push({
            operation: request.operation,
            id: request.id,
            host: isCoreWriteWireCommandEnvelope(frame) ? frame.hostIncarnation : undefined,
          });
          if (request.operation === 'shutdown') {
            probe.writes++;
            if (request.coldUsers?.length) probe.coldId = request.id;
            for (const [, path] of request.coldUsers ?? []) probe.cold.push(path);
          }
        }
        super.postMessage(...args);
      }
      override emit(event: string | symbol, ...args: unknown[]): boolean {
        const frame: unknown = args[0];
        const envelope = isCoreWriteWireReplyEnvelope(frame) ? frame : undefined;
        const reply = envelope?.reply ?? frame;
        if (
          event === 'message' &&
          envelope &&
          (envelope.operation === 'shutdown-readers' || envelope.operation === 'shutdown') &&
          isControlWorkerReply(reply) &&
          reply.status === 'ok' &&
          reply.id === envelope.id &&
          reply.operation === envelope.operation &&
          envelope.ack.decisionState === 'COMMITTED'
        ) {
          probe.acknowledged.push({
            id: envelope.ack.commandId,
            operation: envelope.ack.operation,
            host: envelope.ack.hostIncarnation,
          });
        }
        if (
          event === 'message' &&
          envelope?.operation === 'shutdown' &&
          envelope.id === probe.coldId &&
          envelope.ack.commandId === probe.coldId &&
          envelope.ack.operation === 'shutdown' &&
          isControlWorkerReply(reply)
        ) {
          probe.coldAcks.push(reply.status);
        }
        if (
          event === 'message' &&
          probe.failDrains &&
          isControlWorkerReply(reply) &&
          reply.status === 'ok' &&
          reply.operation === 'shutdown-readers'
        ) {
          probe.drains++;
          const failure = {
            version: reply.version,
            id: reply.id,
            status: 'error',
            code: probe.drains === 1 ? 'busy' : 'unavailable',
            commit: 'unknown',
          };
          args[0] = envelope ? { ...envelope, reply: failure } : failure;
        }
        return super.emit(event, ...args);
      }
    },
  };
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'vault-final-close-'));
  const core = openCoreDb(root);
  const writer = getControlStoreWorkerClient();
  onTestFinished(async () => {
    try {
      if (!writer.isClosed) await writer.shutdown();
    } finally {
      closeVaultReaders(root);
      core.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  applyMigrations(core);
  const userId = ensureLocalUser(core);
  const user = openUserDb(root, userId);
  try {
    applyScopedMigrations(user);
  } finally {
    user.sqlite.close();
  }
  probe.trace.fill(0);
  probe.core = coreDbPath(root);
  probe.user = userDbPath(root, userId);
  probe.failDrains = false;
  probe.drains = 0;
  probe.writes = 0;
  probe.cold = [];
  probe.coldId = -1;
  probe.coldAcks = [];
  probe.closing = [];
  probe.acknowledged = [];
  await writer.open({
    database: `core:${probe.core}`,
    path: probe.core,
    create: false,
    initialize: 'core',
    productOwner: { kind: 'server' },
    dataRoot: root,
  });
  return { writer, root, userId, path: probe.user };
}

it('gives a cold Vault User its writable last close after a Core writer close error', async () => {
  const { writer, path } = await fixture();
  expect(vaultHomeReader(path, 'user', openSupportedScopeReadOnlySqlite)?.open).toBe(true);
  expect(existsSync(`${path}-wal`)).toBe(true);
  Atomics.store(probe.trace, 0, 1);
  await expect(writer.shutdown()).rejects.toBeInstanceOf(AggregateError);
  expect(probe.cold).toEqual([path]);
  expect(Atomics.load(probe.trace, 1)).toBe(1);
  expect(Atomics.load(probe.trace, 2)).toBe(2);
  expect(existsSync(`${path}-wal`)).toBe(false);
  expect(existsSync(`${path}-shm`)).toBe(false);
  expect(probe.coldAcks).toEqual(['error']);
});

it('acknowledges the exact shutdown that closes a cold Vault User', async () => {
  const { writer, path } = await fixture();
  expect(vaultHomeReader(path, 'user', openSupportedScopeReadOnlySqlite)?.open).toBe(true);
  expect(existsSync(`${path}-wal`)).toBe(true);
  await writer.shutdown();
  expect(probe.cold).toEqual([path]);
  expect(probe.coldAcks).toEqual(['ok']);
  expect(existsSync(`${path}-wal`)).toBe(false);
  expect(existsSync(`${path}-shm`)).toBe(false);
});

it('uses one acknowledged envelope for every reader and writer shutdown without cold Users', async () => {
  const { writer } = await fixture();
  await writer.shutdown();
  expect(probe.cold).toEqual([]);
  const readers = probe.closing.filter(({ operation }) => operation === 'shutdown-readers');
  expect(readers.length).toBeGreaterThan(0);
  expect(probe.writes).toBe(readers.length);
  for (const request of probe.closing) {
    expect(request.host).toEqual(expect.any(String));
    expect(probe.acknowledged.filter(({ id }) => id === request.id)).toEqual([request]);
  }
  expect(probe.acknowledged).toHaveLength(probe.closing.length);
});

it('reports both failed reader drains without beginning writer shutdown', async () => {
  const { writer, root } = await fixture();
  const workspaceId = allocateEntityId('ws');
  ensureWorkspaceLayout(root, workspaceId);
  const path = workspaceDbPath(root, workspaceId);
  await writer.open({
    database: `workspace:${path}`,
    path,
    create: true,
    initialize: 'workspace',
    dataRoot: root,
    productOwner: { kind: 'workspace', workspaceId },
  });
  probe.failDrains = true;
  const error = await writer.shutdown().catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(AggregateError);
  expect(probe.drains).toBe(2);
  expect((error as AggregateError).errors.map((e) => e.code).sort()).toEqual([
    'busy',
    'unavailable',
  ]);
  expect(probe.writes).toBe(0);
});

it('excludes a prior Vault inode at a path now owned by an enrolled User writer', async () => {
  const { writer, root, userId, path } = await fixture();
  const prior = statSync(path).ino;
  expect(vaultHomeReader(path, 'user', openSupportedScopeReadOnlySqlite)?.open).toBe(true);
  closeVaultReaders(path);
  // Replace only a fully closed file. The old identity remains in the drain inventory.
  openUserDb(root, userId).sqlite.close();
  expect(existsSync(`${path}-wal`)).toBe(false);
  renameSync(path, `${path}.old`);
  copyFileSync(`${path}.old`, path);
  expect(statSync(path).ino).not.toBe(prior);
  const reader = await openInitializedUserReadDb(writer, root, userId);
  reader.sqlite.close();
  await writer.shutdown();
  expect(probe.writes).toBeGreaterThan(0);
  expect(probe.cold).not.toContain(path);
  expect(existsSync(`${path}-wal`)).toBe(false);
});
