import {
  type CoreObjectName,
  type CoreOwnerModuleId,
  type LifecycleEdgeId,
  LifecycleGateError,
  type LifecycleGateErrorCode,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type Database from 'better-sqlite3';
import {
  assertSynchronousValue,
  ControlStoreBusyError,
  ControlStoreNoSpaceError,
  type ControlStoreReadOptions,
  type ControlStoreWriteOptions,
  controlStoreFor,
  type SyncValue,
} from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import type { ControlWorkerFailureCode } from './core-write-types.js';

export type { SyncValue };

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
  readonly generation: number;
  readonly now: string;
}

/** Context supplied to every registered off-Main synchronous read handler. */
export interface StorageReadContext {
  readonly sqlite: Database.Database;
  readonly dbKey: string;
  readonly scope: StorageScope;
  readonly generation: number;
}

/** Synchronous write callback; Promise / thenable results are excluded at compile time and runtime. */
export type StorageWriteHandler<TPayload = unknown, TResult = unknown> = (
  ctx: StorageWriteContext,
  payload: TPayload
) => SyncValue<TResult>;

/**
 * Synchronous replay gate run INSIDE the deciding transaction before any cached idempotent reply
 * is returned or compared (A-PRT-54/57/105, A-STO-14). Must re-verify current authority and return
 * only the authorized projection (or throw a refusal).
 */
export type StorageReplayAuthorizer<TPayload = unknown, TResult = unknown> = (
  ctx: StorageWriteContext,
  payload: TPayload,
  cachedValue: TResult
) => SyncValue<TResult>;

/** Synchronous read callback; Promise / thenable results are excluded at compile time and runtime. */
export type StorageReadHandler<TPayload = unknown, TResult = unknown> = (
  ctx: StorageReadContext,
  payload: TPayload
) => SyncValue<TResult>;

/** Declared write operation spec bound to its deciding owner, allowed DB families, and types. */
export interface StorageWriteSpec<
  TOp extends string = string,
  TScope extends StorageScope = StorageScope,
  TPayload = unknown,
  TResult = unknown,
> {
  readonly kind: 'write';
  readonly op: TOp;
  readonly families: readonly [TScope, ...TScope[]];
  readonly handler: StorageWriteHandler<TPayload, TResult>;
  readonly authorizeReplay?: StorageReplayAuthorizer<TPayload, TResult> | undefined;
}

/** Declared read operation spec bound to its deciding owner, allowed DB families, and types. */
export interface StorageReadSpec<
  TOp extends string = string,
  TScope extends StorageScope = StorageScope,
  TPayload = unknown,
  TResult = unknown,
> {
  readonly kind: 'read';
  readonly op: TOp;
  readonly families: readonly [TScope, ...TScope[]];
  readonly handler: StorageReadHandler<TPayload, TResult>;
}

/** Any declared operation spec within an owner bundle. */
export type AnyStorageOperationSpec =
  | {
      readonly kind: 'write';
      readonly op: string;
      readonly families: readonly [StorageScope, ...StorageScope[]];
      readonly handler: (ctx: StorageWriteContext, payload: never) => unknown;
      readonly authorizeReplay?:
        | ((ctx: StorageWriteContext, payload: never, cachedValue: never) => unknown)
        | undefined;
    }
  | {
      readonly kind: 'read';
      readonly op: string;
      readonly families: readonly [StorageScope, ...StorageScope[]];
      readonly handler: (ctx: StorageReadContext, payload: never) => unknown;
    };

/** Sealed compile-time & runtime token for invoking one registered write operation on Main. */
export interface StorageWriteOperationToken<
  TOp extends string = string,
  TOwner extends CoreOwnerModuleId = CoreOwnerModuleId,
  TScope extends StorageScope = StorageScope,
  TPayload = unknown,
  TResult = unknown,
> {
  readonly kind: 'write';
  readonly op: TOp;
  readonly owner: TOwner;
  readonly families: readonly TScope[];
  readonly __payload?: (payload: TPayload) => void;
  readonly __result?: () => SyncValue<TResult>;
}

/** Sealed compile-time & runtime token for invoking one registered read operation on Main. */
export interface StorageReadOperationToken<
  TOp extends string = string,
  TOwner extends CoreOwnerModuleId = CoreOwnerModuleId,
  TScope extends StorageScope = StorageScope,
  TPayload = unknown,
  TResult = unknown,
> {
  readonly kind: 'read';
  readonly op: TOp;
  readonly owner: TOwner;
  readonly families: readonly TScope[];
  readonly __payload?: (payload: TPayload) => void;
  readonly __result?: () => SyncValue<TResult>;
}

type TokenForSpec<TOwner extends CoreOwnerModuleId, TSpec> = TSpec extends {
  readonly kind: 'write';
  readonly op: infer TOp extends string;
  readonly families: readonly (infer TScope extends StorageScope)[];
  readonly handler: (ctx: StorageWriteContext, payload: infer TPayload) => infer TResult;
}
  ? StorageWriteOperationToken<TOp, TOwner, TScope, TPayload, TResult>
  : TSpec extends {
        readonly kind: 'read';
        readonly op: infer TOp extends string;
        readonly families: readonly (infer TScope extends StorageScope)[];
        readonly handler: (ctx: StorageReadContext, payload: infer TPayload) => infer TResult;
      }
    ? StorageReadOperationToken<TOp, TOwner, TScope, TPayload, TResult>
    : never;

interface RegisteredWriteEntry {
  readonly kind: 'write';
  readonly op: string;
  readonly owner: CoreOwnerModuleId;
  readonly families: ReadonlySet<StorageScope>;
  readonly handler: StorageWriteHandler<unknown, unknown>;
  readonly authorizeReplay?: StorageReplayAuthorizer<unknown, unknown> | undefined;
}

interface RegisteredReadEntry {
  readonly kind: 'read';
  readonly op: string;
  readonly owner: CoreOwnerModuleId;
  readonly families: ReadonlySet<StorageScope>;
  readonly handler: StorageReadHandler<unknown, unknown>;
}

type RegisteredEntry = RegisteredWriteEntry | RegisteredReadEntry;

const BUNDLE_ENTRIES = Symbol('OwnerStorageOperationBundle.entries');
const REGISTRY_WRITES = Symbol('StorageOperationRegistry.writes');
const REGISTRY_READS = Symbol('StorageOperationRegistry.reads');

/**
 * Sealed owner bundle exported through a module port and assembled once by the Entry worker
 * composition file (`storage-worker-entry.ts`). Exposes no raw handler lookup.
 */
export interface OwnerStorageOperationBundle<
  TOwner extends CoreOwnerModuleId = CoreOwnerModuleId,
  TOps extends Record<string, AnyStorageOperationSpec> = Record<string, AnyStorageOperationSpec>,
> {
  readonly owner: TOwner;
  readonly ops: { readonly [K in keyof TOps]: TokenForSpec<TOwner, TOps[K]> };
  readonly [BUNDLE_ENTRIES]: readonly RegisteredEntry[];
}

/** Opaque sealed registry passed to `wireStorageWorker`. Exposes no handler lookup or mutation. */
export interface StorageOperationRegistry {
  readonly [REGISTRY_WRITES]: ReadonlyMap<string, RegisteredWriteEntry>;
  readonly [REGISTRY_READS]: ReadonlyMap<string, RegisteredReadEntry>;
  readonly operationNames: readonly string[];
}

/**
 * Defines one owner's typed off-Main storage operations, binding every operation name to its
 * deciding owner module, allowed database families, and synchronous payload/result signature.
 */
export function defineOwnerStorageOperations<
  const TOwner extends CoreOwnerModuleId,
  const TOps extends Record<string, AnyStorageOperationSpec>,
>(
  owner: TOwner,
  specs: TOps & {
    [K in keyof TOps]: ReturnType<TOps[K]['handler']> extends PromiseLike<unknown>
      ? { readonly __error: 'Storage operation handlers must be synchronous (no Promise return).' }
      : TOps[K] extends { readonly authorizeReplay: (...args: never[]) => infer R }
        ? R extends PromiseLike<unknown>
          ? {
              readonly __error: 'Storage replay authorizers must be synchronous (no Promise return).';
            }
          : TOps[K]
        : TOps[K];
  }
): OwnerStorageOperationBundle<TOwner, TOps> {
  const entries: RegisteredEntry[] = [];
  const ops: Record<string, unknown> = {};
  const seenOps = new Set<string>();

  for (const [key, spec] of Object.entries(specs)) {
    if (!spec.op || spec.op.trim().length === 0) {
      throw new Error(`Storage operation "${key}" for owner ${owner} has an empty op name.`);
    }
    if (seenOps.has(spec.op)) {
      throw new Error(`Duplicate storage operation "${spec.op}" in owner ${owner}.`);
    }
    if (!Array.isArray(spec.families) || spec.families.length === 0) {
      throw new Error(`Storage operation "${spec.op}" must declare at least one database family.`);
    }
    if (typeof spec.handler !== 'function') {
      throw new Error(`Storage operation "${spec.op}" requires a synchronous handler function.`);
    }
    seenOps.add(spec.op);
    const familiesFrozen = Object.freeze([...spec.families]);
    const familySet = new Set<StorageScope>(familiesFrozen);

    if (spec.kind === 'write') {
      entries.push({
        kind: 'write',
        op: spec.op,
        owner,
        families: familySet,
        handler: spec.handler as StorageWriteHandler<unknown, unknown>,
        ...(spec.authorizeReplay
          ? { authorizeReplay: spec.authorizeReplay as StorageReplayAuthorizer<unknown, unknown> }
          : {}),
      });
      ops[key] = Object.freeze({
        kind: 'write',
        op: spec.op,
        owner,
        families: familiesFrozen,
      });
    } else {
      entries.push({
        kind: 'read',
        op: spec.op,
        owner,
        families: familySet,
        handler: spec.handler as StorageReadHandler<unknown, unknown>,
      });
      ops[key] = Object.freeze({
        kind: 'read',
        op: spec.op,
        owner,
        families: familiesFrozen,
      });
    }
  }

  return Object.freeze({
    owner,
    ops: Object.freeze(ops) as { readonly [K in keyof TOps]: TokenForSpec<TOwner, TOps[K]> },
    [BUNDLE_ENTRIES]: Object.freeze(entries),
  });
}

/** Minimum sealed bundle input accepted by `createStorageOperationRegistry`. */
export interface SealedStorageOperationBundle {
  readonly owner: CoreOwnerModuleId;
  readonly [BUNDLE_ENTRIES]: readonly RegisteredEntry[];
}

/**
 * Assembles all owner bundles into ONE sealed, immutable worker dispatch registry.
 * Fails closed on duplicate operation names across owners.
 */
export function createStorageOperationRegistry(
  bundles: readonly SealedStorageOperationBundle[]
): StorageOperationRegistry {
  const writes = new Map<string, RegisteredWriteEntry>();
  const reads = new Map<string, RegisteredReadEntry>();
  const names: string[] = [];

  for (const bundle of bundles) {
    for (const entry of bundle[BUNDLE_ENTRIES]) {
      if (writes.has(entry.op) || reads.has(entry.op)) {
        throw new Error(`Storage operation "${entry.op}" is already registered.`);
      }
      names.push(entry.op);
      if (entry.kind === 'write') {
        writes.set(entry.op, entry);
      } else {
        reads.set(entry.op, entry);
      }
    }
  }

  return Object.freeze({
    [REGISTRY_WRITES]: writes,
    [REGISTRY_READS]: reads,
    operationNames: Object.freeze(names),
  });
}

/**
 * Structured error payload round-tripped across the off-Main worker thread boundary.
 *
 * Domain refusals share ONE generic `OperationRefusal` variant — zero per-domain wire variants
 * and zero domain imports inside Database.
 */
export type SerializedStorageError =
  | {
      readonly kind: 'OperationRefusal';
      readonly operation: string;
      readonly code: string;
      readonly message: string;
      readonly status: number;
      readonly details?: unknown;
      readonly path?: readonly string[] | undefined;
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
 * Executes one registered write transaction inside `ControlStore.write`, enforcing:
 * - owner & database-family membership
 * - strict synchronous callback execution (no Promise/thenable committed prematurely, A-STO-10/12)
 * - mandatory replay authorization inside the same transaction before disclosing or comparing
 *   cached `idempotency_requests` entries (A-PRT-54/57/105, A-STO-14).
 */
export function executeRegisteredStorageWrite<TResult = unknown>(
  registry: StorageOperationRegistry,
  sqlite: Database.Database,
  dbKey: string,
  scope: StorageScope,
  generation: number,
  op: string,
  payload: unknown,
  idempotency?: StorageWriteIdempotency,
  options?: ControlStoreWriteOptions
): { readonly replayed: boolean; readonly value: TResult } {
  const entry = registry[REGISTRY_WRITES].get(op);
  if (!entry || !entry.families.has(scope)) {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }
  if (idempotency && !entry.authorizeReplay) {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }

  const store = controlStoreFor(sqlite);
  return store.write((tx) => {
    const now = new Date().toISOString();
    const ctx: StorageWriteContext = { sqlite: tx, dbKey, scope, generation, now };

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
        const cachedValue =
          existing.responseJson === null
            ? undefined
            : (JSON.parse(existing.responseJson) as unknown);
        // Check current live authority BEFORE revealing either conflict or cached content.
        const authorizedValue = entry.authorizeReplay!(ctx, payload, cachedValue);
        assertSynchronousValue(authorizedValue);
        if (existing.inputHash !== idempotency.inputHash) {
          throw new ControlStoreWorkerError('precondition', 'not-committed', {
            operation: op,
            code: 'idempotency_key_conflict',
            message: 'The requestId was already used for different command input.',
            status: 409,
          });
        }
        return {
          replayed: true,
          value: authorizedValue as TResult,
        };
      }

      const value = entry.handler(ctx, payload);
      assertSynchronousValue(value);

      const responseId =
        idempotency.responseId ??
        (value !== null &&
        typeof value === 'object' &&
        'id' in value &&
        typeof (value as { id?: unknown }).id === 'string'
          ? (value as { id: string }).id
          : value !== null &&
              typeof value === 'object' &&
              'requestId' in value &&
              typeof (value as { requestId?: unknown }).requestId === 'string'
            ? (value as { requestId: string }).requestId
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
      return { replayed: false, value: value as TResult };
    }

    const value = entry.handler(ctx, payload);
    assertSynchronousValue(value);
    return { replayed: false, value: value as TResult };
  }, options);
}

/** Executes one registered bounded synchronous read inside `ControlStore.read`. */
export function executeRegisteredStorageRead<TResult = unknown>(
  registry: StorageOperationRegistry,
  sqlite: Database.Database,
  dbKey: string,
  scope: StorageScope,
  generation: number,
  op: string,
  payload: unknown,
  options?: ControlStoreReadOptions
): TResult {
  const entry = registry[REGISTRY_READS].get(op);
  if (!entry || !entry.families.has(scope)) {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }
  const store = controlStoreFor(sqlite);
  return store.read((tx) => {
    const value = entry.handler({ sqlite: tx, dbKey, scope, generation }, payload);
    assertSynchronousValue(value);
    return value as SyncValue<TResult>;
  }, options) as TResult;
}

function asOperationRefusalLike(error: unknown): {
  readonly code: string;
  readonly message: string;
  readonly status: number;
  readonly details?: unknown;
  readonly path?: readonly string[] | undefined;
} | null {
  if (!(error instanceof Error)) return null;
  const candidate = error as Error & {
    code?: unknown;
    status?: unknown;
    details?: unknown;
    path?: unknown;
  };
  if (
    typeof candidate.code === 'string' &&
    typeof candidate.status === 'number' &&
    Number.isInteger(candidate.status) &&
    candidate.status >= 400 &&
    candidate.status <= 599
  ) {
    const path = Array.isArray(candidate.path)
      ? candidate.path.filter((item): item is string => typeof item === 'string')
      : typeof candidate.path === 'string'
        ? [candidate.path]
        : undefined;
    return {
      code: candidate.code,
      message: candidate.message,
      status: candidate.status,
      ...(candidate.details === undefined ? {} : { details: candidate.details }),
      ...(path === undefined ? {} : { path }),
    };
  }
  return null;
}

/** Encodes a worker-side error into a structured-clone-safe payload with zero per-domain variants. */
export function serializeStorageError(
  error: unknown,
  operation = 'storage'
): SerializedStorageError {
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
  if (error instanceof ControlStoreBusyError) {
    return { kind: 'ControlStoreBusyError', message: error.message };
  }
  if (error instanceof ControlStoreNoSpaceError) {
    return { kind: 'ControlStoreNoSpaceError', message: error.message };
  }
  if (error instanceof ControlStoreWorkerError) {
    if (
      error.domain &&
      'status' in error.domain &&
      typeof error.domain.status === 'number' &&
      'message' in error.domain &&
      typeof error.domain.message === 'string'
    ) {
      return {
        kind: 'OperationRefusal',
        operation: error.domain.operation,
        code: error.domain.code,
        message: error.domain.message,
        status: error.domain.status,
        ...(error.domain.details === undefined ? {} : { details: error.domain.details }),
      };
    }
    return {
      kind: 'ControlStoreWorkerError',
      code: error.code,
      commit: error.commit,
      message: error.message,
    };
  }
  const refusal = asOperationRefusalLike(error);
  if (refusal) {
    return {
      kind: 'OperationRefusal',
      operation,
      code: refusal.code,
      message: refusal.message,
      status: refusal.status,
      ...(refusal.details === undefined ? {} : { details: refusal.details }),
      ...(refusal.path === undefined ? {} : { path: refusal.path }),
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

export type OperationRefusalMapper = (
  refusal: Extract<SerializedStorageError, { kind: 'OperationRefusal' }>
) => Error;

/** Reconstructs the typed error on the Main thread from a serialized worker error payload. */
export function deserializeStorageError(
  wire: SerializedStorageError,
  mapRefusal?: OperationRefusalMapper
): Error {
  switch (wire.kind) {
    case 'OperationRefusal':
      if (mapRefusal) return mapRefusal(wire);
      return new ControlStoreWorkerError('precondition', 'not-committed', {
        operation: wire.operation,
        code: wire.code,
        message: wire.message,
        status: wire.status,
        ...(wire.details === undefined ? {} : { details: wire.details }),
      });
    case 'LifecycleGateError':
      return new LifecycleGateError(
        wire.ownerModule,
        wire.object,
        wire.code,
        wire.message,
        wire.edgeId
      );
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
