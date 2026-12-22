import {
  type CoreObjectName,
  type CoreOwnerModuleId,
  type LifecycleEdgeId,
  LifecycleGateError,
  type LifecycleGateErrorCode,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type Database from 'better-sqlite3';
import { IdempotencyKeyConflictError, OperationError } from '../operation-error.js';
import { PendingRequestCommandError } from '../runtime/pending-request-error.js';
import {
  ControlStoreBusyError,
  ControlStoreNoSpaceError,
  type ControlStoreWriteOptions,
  controlStoreFor,
} from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import type { ControlWorkerFailureCode } from './core-write-types.js';

/** Closed set of SQLite database ownership scopes served by the single storage worker. */
export type StorageScope = 'core' | 'workspace' | 'user' | 'app' | 'nanohost';

/** Atomic idempotency envelope executed in the same SQLite transaction as the registered write. */
export interface StorageWriteIdempotency {
  readonly commandName: string;
  readonly requestId: string;
  readonly scope: Readonly<Record<string, unknown>>;
  readonly inputHash: string;
  readonly responseKind: string;
  readonly responseId?: string | undefined;
}

/** Context supplied to every registered off-Main synchronous write handler. */
export interface StorageWriteContext {
  readonly sqlite: Database.Database;
  readonly dbKey: string;
  readonly scope: StorageScope;
  readonly now: string;
}

/** Context supplied to every registered off-Main synchronous read handler. */
export interface StorageReadContext {
  readonly sqlite: Database.Database;
  readonly dbKey: string;
  readonly scope: StorageScope;
}

export type StorageWriteHandler<TPayload = unknown, TResult = unknown> = (
  ctx: StorageWriteContext,
  payload: TPayload
) => TResult;

export type StorageReadHandler<TPayload = unknown, TResult = unknown> = (
  ctx: StorageReadContext,
  payload: TPayload
) => TResult;

/** Structured error payload round-tripped across the off-Main worker thread boundary. */
export type SerializedStorageError =
  | {
      readonly kind: 'OperationError';
      readonly code: string;
      readonly message: string;
      readonly status: number;
      readonly details?: unknown;
      readonly path?: string | undefined;
    }
  | {
      readonly kind: 'PendingRequestCommandError';
      readonly code: string;
      readonly message: string;
      readonly status: number;
    }
  | {
      readonly kind: 'LifecycleGateError';
      readonly ownerModule: CoreOwnerModuleId;
      readonly object: CoreObjectName;
      readonly code: LifecycleGateErrorCode;
      readonly message: string;
      readonly edgeId?: LifecycleEdgeId | undefined;
    }
  | {
      readonly kind: 'IdempotencyKeyConflictError';
      readonly message: string;
    }
  | {
      readonly kind: 'ControlStoreBusyError';
      readonly message: string;
    }
  | {
      readonly kind: 'ControlStoreNoSpaceError';
      readonly message: string;
    }
  | {
      readonly kind: 'ControlStoreWorkerError';
      readonly code: ControlWorkerFailureCode;
      readonly commit: 'not-committed' | 'unknown';
      readonly message: string;
    }
  | {
      readonly kind: 'Error';
      readonly name: string;
      readonly message: string;
      readonly code?: string | undefined;
    };

const writeHandlers = new Map<string, StorageWriteHandler>();
const readHandlers = new Map<string, StorageReadHandler>();

/** Registers one bounded synchronous write transaction handler on the single generic registry. */
export function registerStorageWrite<TPayload, TResult>(
  op: string,
  handler: StorageWriteHandler<TPayload, TResult>
): void {
  const existing = writeHandlers.get(op);
  if (existing && existing !== (handler as StorageWriteHandler)) {
    throw new Error(`Storage write operation "${op}" is already registered.`);
  }
  writeHandlers.set(op, handler as StorageWriteHandler);
}

/** Registers one bounded synchronous read handler on the single generic registry. */
export function registerStorageRead<TPayload, TResult>(
  op: string,
  handler: StorageReadHandler<TPayload, TResult>
): void {
  const existing = readHandlers.get(op);
  if (existing && existing !== (handler as StorageReadHandler)) {
    throw new Error(`Storage read operation "${op}" is already registered.`);
  }
  readHandlers.set(op, handler as StorageReadHandler);
}

/** Looks up a registered write handler by operation name. */
export function getStorageWriteHandler(op: string): StorageWriteHandler | undefined {
  return writeHandlers.get(op);
}

/** Looks up a registered read handler by operation name. */
export function getStorageReadHandler(op: string): StorageReadHandler | undefined {
  return readHandlers.get(op);
}

/** Canonical deterministic key for one `idempotency_requests` row. */
export function storageIdempotencyKey(
  commandName: string,
  requestId: string,
  scope: Readonly<Record<string, unknown>>
): string {
  return sha256CanonicalJson({ commandName, requestId, scope });
}

function hasIdempotencyRequestsTable(sqlite: Database.Database): boolean {
  return (
    sqlite
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'idempotency_requests'`)
      .get() !== undefined
  );
}

/**
 * Executes one registered write transaction inside `ControlStore.write`, optionally checking and
 * persisting an atomic `idempotency_requests` receipt in the same SQLite transaction.
 */
export function executeRegisteredStorageWrite<TResult = unknown>(
  sqlite: Database.Database,
  dbKey: string,
  scope: StorageScope,
  op: string,
  payload: unknown,
  idempotency?: StorageWriteIdempotency,
  options?: ControlStoreWriteOptions
): { readonly replayed: boolean; readonly value: TResult } {
  const handler = writeHandlers.get(op);
  if (!handler) {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }
  const store = controlStoreFor(sqlite);
  return store.write((tx) => {
    const now = new Date().toISOString();
    if (idempotency && hasIdempotencyRequestsTable(tx)) {
      const requestKey = storageIdempotencyKey(
        idempotency.commandName,
        idempotency.requestId,
        idempotency.scope
      );
      const existing = tx
        .prepare(
          `SELECT input_hash AS inputHash, response_json AS responseJson
           FROM idempotency_requests
           WHERE request_key = ?`
        )
        .get(requestKey) as { inputHash: string; responseJson: string | null } | undefined;
      if (existing) {
        if (existing.inputHash !== idempotency.inputHash) {
          throw new IdempotencyKeyConflictError();
        }
        return {
          replayed: true,
          value: (existing.responseJson === null
            ? undefined
            : JSON.parse(existing.responseJson)) as TResult,
        };
      }
      const value = handler({ sqlite: tx, dbKey, scope, now }, payload) as TResult;
      const responseId =
        idempotency.responseId ??
        (value !== null &&
        typeof value === 'object' &&
        'id' in value &&
        typeof value.id === 'string'
          ? value.id
          : value !== null &&
              typeof value === 'object' &&
              'requestId' in value &&
              typeof value.requestId === 'string'
            ? value.requestId
            : idempotency.requestId);
      tx.prepare(
        `INSERT INTO idempotency_requests (
           request_key, command_name, request_id, scope_json, input_hash,
           response_kind, response_id, response_json, created_at, schema_version
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
      ).run(
        requestKey,
        idempotency.commandName,
        idempotency.requestId,
        JSON.stringify(idempotency.scope),
        idempotency.inputHash,
        idempotency.responseKind,
        responseId,
        value === undefined ? null : JSON.stringify(value),
        now
      );
      return { replayed: false, value };
    }
    const value = handler({ sqlite: tx, dbKey, scope, now }, payload) as TResult;
    return { replayed: false, value };
  }, options);
}

/** Executes one registered bounded read inside `ControlStore.read`. */
export function executeRegisteredStorageRead<TResult = unknown>(
  sqlite: Database.Database,
  dbKey: string,
  scope: StorageScope,
  op: string,
  payload: unknown
): TResult {
  const handler = readHandlers.get(op);
  if (!handler) {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }
  const store = controlStoreFor(sqlite);
  return store.read((tx) => handler({ sqlite: tx, dbKey, scope }, payload) as TResult);
}

/** Encodes a worker-side error into a structured-clone-safe payload preserving typed domain errors. */
export function serializeStorageError(error: unknown): SerializedStorageError {
  if (error instanceof OperationError) {
    return {
      kind: 'OperationError',
      code: error.code,
      message: error.message,
      status: error.status,
      ...(error.details === undefined ? {} : { details: error.details }),
      ...(error.path === undefined ? {} : { path: error.path }),
    };
  }
  if (error instanceof PendingRequestCommandError) {
    return {
      kind: 'PendingRequestCommandError',
      code: error.code,
      message: error.message,
      status: error.status,
    };
  }
  if (error instanceof LifecycleGateError) {
    return {
      kind: 'LifecycleGateError',
      ownerModule: error.ownerModule,
      object: error.object,
      code: error.code,
      message: error.message,
      ...(error.edgeId === undefined ? {} : { edgeId: error.edgeId }),
    };
  }
  if (error instanceof IdempotencyKeyConflictError) {
    return { kind: 'IdempotencyKeyConflictError', message: error.message };
  }
  if (error instanceof ControlStoreBusyError) {
    return { kind: 'ControlStoreBusyError', message: error.message };
  }
  if (error instanceof ControlStoreNoSpaceError) {
    return { kind: 'ControlStoreNoSpaceError', message: error.message };
  }
  if (error instanceof ControlStoreWorkerError) {
    return {
      kind: 'ControlStoreWorkerError',
      code: error.code,
      commit: error.commit,
      message: error.message,
    };
  }
  if (error instanceof Error) {
    const code =
      'code' in error && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : undefined;
    return {
      kind: 'Error',
      name: error.name,
      message: error.message,
      ...(code === undefined ? {} : { code }),
    };
  }
  return { kind: 'Error', name: 'Error', message: String(error) };
}

/** Reconstructs the typed domain error on the Main thread from a serialized worker error payload. */
export function deserializeStorageError(wire: SerializedStorageError): Error {
  switch (wire.kind) {
    case 'OperationError':
      return new OperationError(wire.code, wire.message, wire.status, {
        ...(wire.details === undefined ? {} : { details: wire.details }),
        ...(wire.path === undefined ? {} : { path: wire.path }),
      });
    case 'PendingRequestCommandError':
      return new PendingRequestCommandError(wire.code, wire.message, wire.status);
    case 'LifecycleGateError':
      return new LifecycleGateError(
        wire.ownerModule,
        wire.object,
        wire.code,
        wire.message,
        wire.edgeId
      );
    case 'IdempotencyKeyConflictError':
      return new IdempotencyKeyConflictError();
    case 'ControlStoreBusyError':
      return new ControlStoreBusyError();
    case 'ControlStoreNoSpaceError':
      return new ControlStoreNoSpaceError();
    case 'ControlStoreWorkerError':
      return new ControlStoreWorkerError(wire.code, wire.commit);
    default: {
      const err = new Error(wire.message);
      err.name = wire.name;
      if (wire.code !== undefined) {
        (err as Error & { code?: string }).code = wire.code;
      }
      return err;
    }
  }
}
