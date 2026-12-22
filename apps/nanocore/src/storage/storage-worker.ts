import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { type MessagePort, parentPort } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { configureOwnedSqlite, controlStoreFor } from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import {
  executeRegisteredStorageRead,
  executeRegisteredStorageWrite,
  type SerializedStorageError,
  type StorageScope,
  type StorageWriteIdempotency,
  serializeStorageError,
} from './core-write-operation-table.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';

// Register domain operations executed off-Main on this single worker thread.
import '../runtime/gate.js';

/**
 * The single generic off-Main storage wire envelope (CLEAN-BASE-1222 one shape).
 *
 * Only 4 structural kinds exist (`open`, `close`, `write`, `read`) — zero per-domain message kinds.
 */
export type StorageWorkerRequest =
  | {
      readonly id: number;
      readonly kind: 'open';
      readonly dbKey: string;
      readonly dbPath: string;
      readonly scope: StorageScope;
      readonly create?: boolean | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'close';
      readonly dbKey: string;
      readonly checkpoint?: boolean | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'write';
      readonly dbKey: string;
      readonly dbPath?: string | undefined;
      readonly scope: StorageScope;
      readonly op: string;
      readonly payload: unknown;
      readonly idempotency?: StorageWriteIdempotency | undefined;
      readonly timeoutMs?: number | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'read';
      readonly dbKey: string;
      readonly dbPath?: string | undefined;
      readonly scope: StorageScope;
      readonly op: string;
      readonly payload: unknown;
    };

export type StorageWorkerReply =
  | {
      readonly id: number;
      readonly ok: true;
      readonly value: unknown;
      readonly replayed?: boolean | undefined;
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly error: SerializedStorageError;
    };

interface OpenDbEntry {
  readonly dbKey: string;
  readonly dbPath: string;
  readonly scope: StorageScope;
  readonly sqlite: Database.Database;
}

/** Wires the single generic off-Main SQLite worker loop onto `port`. */
export function wireStorageWorker(port: MessagePort): void {
  const openDbs = new Map<string, OpenDbEntry>();

  const ensureOpen = (
    dbKey: string,
    dbPath: string,
    scope: StorageScope,
    create = false
  ): OpenDbEntry => {
    const existing = openDbs.get(dbKey);
    if (existing && existing.sqlite.open) {
      return existing;
    }
    if (create && dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    const sqlite = new Database(dbPath, { fileMustExist: !create && dbPath !== ':memory:' });
    configureOwnedSqlite(sqlite);
    controlStoreFor(sqlite);
    const entry: OpenDbEntry = { dbKey, dbPath, scope, sqlite };
    openDbs.set(dbKey, entry);
    return entry;
  };

  const closeEntry = (dbKey: string, checkpoint = false): void => {
    const existing = openDbs.get(dbKey);
    if (!existing) return;
    openDbs.delete(dbKey);
    if (!existing.sqlite.open) return;
    try {
      if (checkpoint) {
        controlStoreFor(existing.sqlite).checkpoint();
      }
    } finally {
      existing.sqlite.close();
    }
  };

  port.on('message', (message: StorageWorkerRequest) => {
    const { id } = message;
    try {
      switch (message.kind) {
        case 'open': {
          ensureOpen(message.dbKey, message.dbPath, message.scope, message.create === true);
          port.postMessage({ id, ok: true, value: undefined } satisfies StorageWorkerReply);
          return;
        }
        case 'close': {
          closeEntry(message.dbKey, message.checkpoint === true);
          port.postMessage({ id, ok: true, value: undefined } satisfies StorageWorkerReply);
          return;
        }
        case 'write': {
          let entry = openDbs.get(message.dbKey);
          if ((!entry || !entry.sqlite.open) && message.dbPath) {
            entry = ensureOpen(message.dbKey, message.dbPath, message.scope, false);
          }
          if (!entry || !entry.sqlite.open) {
            throw new ControlStoreWorkerError('not-open', 'not-committed');
          }
          const deadline =
            typeof message.timeoutMs === 'number' && message.timeoutMs > 0
              ? deadlineFromTimeoutMs(message.timeoutMs)
              : undefined;
          const result = executeRegisteredStorageWrite(
            entry.sqlite,
            entry.dbKey,
            entry.scope,
            message.op,
            message.payload,
            message.idempotency,
            deadline ? { deadline } : undefined
          );
          port.postMessage({
            id,
            ok: true,
            value: result.value,
            replayed: result.replayed,
          } satisfies StorageWorkerReply);
          return;
        }
        case 'read': {
          let entry = openDbs.get(message.dbKey);
          if ((!entry || !entry.sqlite.open) && message.dbPath) {
            entry = ensureOpen(message.dbKey, message.dbPath, message.scope, false);
          }
          if (!entry || !entry.sqlite.open) {
            throw new ControlStoreWorkerError('not-open', 'not-committed');
          }
          const value = executeRegisteredStorageRead(
            entry.sqlite,
            entry.dbKey,
            entry.scope,
            message.op,
            message.payload
          );
          port.postMessage({ id, ok: true, value } satisfies StorageWorkerReply);
          return;
        }
      }
    } catch (error) {
      port.postMessage({
        id,
        ok: false,
        error: serializeStorageError(error),
      } satisfies StorageWorkerReply);
    }
  });

  port.on('close', () => {
    for (const key of [...openDbs.keys()]) {
      try {
        closeEntry(key, false);
      } catch {
        // Best-effort close on worker shutdown.
      }
    }
  });
}

if (parentPort !== null) {
  wireStorageWorker(parentPort);
}
