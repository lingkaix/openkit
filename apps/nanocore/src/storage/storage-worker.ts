import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { MessagePort } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { ControlStoreBusyError, configureOwnedSqlite, controlStoreFor } from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import {
  executeRegisteredStorageRead,
  executeRegisteredStorageWrite,
  type SerializedStorageError,
  type StorageOperationRegistry,
  type StorageScope,
  type StorageWriteIdempotency,
  serializeStorageError,
} from './core-write-operation-table.js';
import {
  type AbsoluteMonotonicDeadline,
  hasRemainingTime,
  type MonotonicMs,
} from './core-write-time.js';

/**
 * The single generic off-Main storage wire envelope (CLEAN-BASE-1222 one shape).
 *
 * Only 4 structural kinds exist (`open`, `close`, `write`, `read`) — zero per-domain message kinds
 * and zero domain imports in Database. Every `open`, `write`, and `read` binds the selected
 * database path, scope, and monotonic generation (A-STO-10/14).
 */
export type StorageWorkerRequest =
  | {
      readonly id: number;
      readonly kind: 'open';
      readonly dbKey: string;
      readonly dbPath: string;
      readonly scope: StorageScope;
      readonly generation: number;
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
      readonly dbPath: string;
      readonly scope: StorageScope;
      readonly generation: number;
      readonly op: string;
      readonly payload: unknown;
      readonly idempotency?: StorageWriteIdempotency | undefined;
      readonly deadlineAtMs?: number | undefined;
      readonly originBudgetMs?: number | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'read';
      readonly dbKey: string;
      readonly dbPath: string;
      readonly scope: StorageScope;
      readonly generation: number;
      readonly op: string;
      readonly payload: unknown;
      readonly deadlineAtMs?: number | undefined;
      readonly originBudgetMs?: number | undefined;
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
  readonly resolvedPath: string;
  readonly canonicalPath: string;
  readonly scope: StorageScope;
  readonly generation: number;
  readonly fileIdentity: string | null;
  readonly sqlite: Database.Database;
}

function readPhysicalIdentity(canonicalPath: string): string {
  const stats = statSync(canonicalPath);
  return `${stats.dev}:${stats.ino}`;
}

function canonicalizeExistingPath(resolvedPath: string): {
  readonly canonicalPath: string;
  readonly fileIdentity: string | null;
} {
  if (resolvedPath === ':memory:') {
    return { canonicalPath: ':memory:', fileIdentity: null };
  }
  const canonicalPath = realpathSync(resolvedPath);
  return { canonicalPath, fileIdentity: readPhysicalIdentity(canonicalPath) };
}

function parseWorkerDeadline(
  deadlineAtMs: number | undefined,
  originBudgetMs: number | undefined
): AbsoluteMonotonicDeadline | undefined {
  if (deadlineAtMs === undefined) return undefined;
  if (!Number.isFinite(deadlineAtMs)) {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }
  return Object.freeze({
    deadlineMs: deadlineAtMs as MonotonicMs,
    originBudgetMs:
      typeof originBudgetMs === 'number' && Number.isFinite(originBudgetMs) && originBudgetMs >= 0
        ? originBudgetMs
        : 0,
  });
}

function assertValidGeneration(generation: number): void {
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }
}

/**
 * Wires the single generic off-Main SQLite worker loop onto `port` using the sealed operation
 * `registry` assembled by the Entry worker composition module.
 */
export function wireStorageWorker(port: MessagePort, registry: StorageOperationRegistry): void {
  const openDbs = new Map<string, OpenDbEntry>();

  const assertNoPhysicalAlias = (dbKey: string, canonicalPath: string): void => {
    if (canonicalPath === ':memory:') return;
    for (const other of openDbs.values()) {
      if (other.dbKey !== dbKey && other.sqlite.open && other.canonicalPath === canonicalPath) {
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      }
    }
  };

  const ensureOpen = (
    dbKey: string,
    dbPath: string,
    scope: StorageScope,
    generation: number,
    create = false
  ): OpenDbEntry => {
    assertValidGeneration(generation);
    if (!dbKey || !dbPath) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    const resolvedPath = dbPath === ':memory:' ? ':memory:' : resolve(dbPath);
    const existing = openDbs.get(dbKey);

    if (existing && existing.sqlite.open) {
      if (
        existing.scope !== scope ||
        existing.generation !== generation ||
        existing.resolvedPath !== resolvedPath
      ) {
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      }
      if (resolvedPath !== ':memory:') {
        let current: { readonly canonicalPath: string; readonly fileIdentity: string | null };
        try {
          current = canonicalizeExistingPath(resolvedPath);
        } catch {
          throw new ControlStoreWorkerError('precondition', 'not-committed');
        }
        if (
          current.canonicalPath !== existing.canonicalPath ||
          current.fileIdentity !== existing.fileIdentity
        ) {
          throw new ControlStoreWorkerError('precondition', 'not-committed');
        }
      }
      return existing;
    }

    if (existing && !existing.sqlite.open) {
      openDbs.delete(dbKey);
    }

    if (create && resolvedPath !== ':memory:') {
      mkdirSync(dirname(resolvedPath), { recursive: true, mode: 0o700 });
    }
    if (!create && resolvedPath !== ':memory:') {
      let existingPhysical: { readonly canonicalPath: string };
      try {
        existingPhysical = canonicalizeExistingPath(resolvedPath);
      } catch {
        throw new ControlStoreWorkerError('not-open', 'not-committed');
      }
      assertNoPhysicalAlias(dbKey, existingPhysical.canonicalPath);
    }

    const sqlite = new Database(resolvedPath, {
      fileMustExist: !create && resolvedPath !== ':memory:',
    });
    try {
      configureOwnedSqlite(sqlite);
      controlStoreFor(sqlite);
      const { canonicalPath, fileIdentity } = canonicalizeExistingPath(resolvedPath);
      assertNoPhysicalAlias(dbKey, canonicalPath);
      const entry: OpenDbEntry = {
        dbKey,
        resolvedPath,
        canonicalPath,
        scope,
        generation,
        fileIdentity,
        sqlite,
      };
      openDbs.set(dbKey, entry);
      return entry;
    } catch (error) {
      if (sqlite.open) sqlite.close();
      throw error;
    }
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
    const operation =
      message.kind === 'write' || message.kind === 'read' ? message.op : message.kind;
    try {
      switch (message.kind) {
        case 'open': {
          ensureOpen(
            message.dbKey,
            message.dbPath,
            message.scope,
            message.generation,
            message.create === true
          );
          port.postMessage({ id, ok: true, value: undefined } satisfies StorageWorkerReply);
          return;
        }
        case 'close': {
          closeEntry(message.dbKey, message.checkpoint === true);
          port.postMessage({ id, ok: true, value: undefined } satisfies StorageWorkerReply);
          return;
        }
        case 'write': {
          const deadline = parseWorkerDeadline(message.deadlineAtMs, message.originBudgetMs);
          // Reject work whose end-to-end deadline expired in the worker queue BEFORE starting SQL.
          if (deadline && !hasRemainingTime(deadline)) {
            throw new ControlStoreBusyError();
          }
          const entry = ensureOpen(
            message.dbKey,
            message.dbPath,
            message.scope,
            message.generation,
            false
          );
          const result = executeRegisteredStorageWrite(
            registry,
            entry.sqlite,
            entry.dbKey,
            entry.scope,
            entry.generation,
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
          const deadline = parseWorkerDeadline(message.deadlineAtMs, message.originBudgetMs);
          if (deadline && !hasRemainingTime(deadline)) {
            throw new ControlStoreBusyError();
          }
          const entry = ensureOpen(
            message.dbKey,
            message.dbPath,
            message.scope,
            message.generation,
            false
          );
          const value = executeRegisteredStorageRead(
            registry,
            entry.sqlite,
            entry.dbKey,
            entry.scope,
            entry.generation,
            message.op,
            message.payload,
            deadline ? { deadline } : undefined
          );
          port.postMessage({ id, ok: true, value } satisfies StorageWorkerReply);
          return;
        }
      }
    } catch (error) {
      port.postMessage({
        id,
        ok: false,
        error: serializeStorageError(error, operation),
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
