import {
  type CoreObjectName,
  type CoreOwnerModuleId,
  type LifecycleEdgeId,
  LifecycleGateError,
  type LifecycleGateErrorCode,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type Database from 'better-sqlite3';
import { BootConfigError } from '../config/mode.js';
import {
  asReadOnlyTx,
  assertSynchronousValue,
  ControlStoreBusyError,
  ControlStoreNoSpaceError,
  type ControlStoreReadOptions,
  type ControlStoreWriteOptions,
  controlStoreDriverFailure,
  controlStoreFor,
  markStorageTxAborted,
  type RejectAsync,
  type StorageReadTx,
  type StorageWriteTx,
  type SyncValue,
} from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import type { ControlWorkerFailureCode } from './core-write-types.js';

export type { StorageReadTx, StorageWriteTx, SyncValue };

/** Closed set of SQLite database ownership scopes served by the single storage worker. */
export type StorageScope = 'core' | 'workspace' | 'user' | 'app' | 'nanohost';

/** Default command-receipt retention window (7 days, A-PRT-102). */
export const DEFAULT_IDEMPOTENCY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Closed metadata read back from `idempotency_requests` (never raw response snapshots). */
export interface StoredIdempotencyReceipt {
  readonly requestKey: string;
  readonly commandName: string;
  readonly requestId: string;
  readonly scopeJson: string;
  readonly inputHash: string;
  readonly responseKind: string;
  readonly responseId: string;
  readonly createdAt: string;
  readonly expiresAt: string | null;
}

/** Authoritative receipt identity derived from a validated operation payload. */
export interface ReceiptDescriptor {
  readonly requestId: string;
  readonly scope: Readonly<Record<string, unknown>>;
  readonly semanticInput: Readonly<Record<string, unknown>>;
  readonly responseKind: string;
  readonly responseId: string;
}

/** Optional caller-supplied idempotency metadata (verified against the registered descriptor). */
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
  readonly tx: StorageWriteTx;
  readonly readTx: StorageReadTx;
  readonly dbKey: string;
  readonly scope: StorageScope;
  readonly generation: number | undefined;
  readonly now: string;
}

/** Context supplied to every registered off-Main synchronous read handler. */
export interface StorageReadContext {
  readonly tx: StorageReadTx;
  readonly dbKey: string;
  readonly scope: StorageScope;
  readonly generation: number | undefined;
}

/** Registered write receipt contract (CR-STORAGE-INV-1222 #5): declared on the operation, never optional by missing table. */
export type StorageReceiptContract<TPayload = unknown, TResult = unknown> =
  | { readonly mode: 'none' }
  | {
      readonly mode: 'required';
      readonly commandName: string;
      readonly ttlMs?: number | undefined;
      readonly keyFromInput: RejectAsync<(payload: TPayload) => SyncValue<ReceiptDescriptor>>;
      /**
       * Re-checks current read authority and projects CURRENT state from the owner (never stored bytes).
       * Runs BEFORE revealing `idempotency_key_conflict` or returning a replayed result.
       */
      readonly projectReplay: RejectAsync<
        (
          tx: StorageReadTx,
          payload: TPayload,
          receipt: StoredIdempotencyReceipt
        ) => SyncValue<TResult>
      >;
      /**
       * Checks on a receipt miss or expiry whether a prior effect already exists without live
       * receipt proof; must throw `recovery_required` when proof is missing (A-PRT-105/106).
       */
      readonly checkPriorEffectOnMiss: RejectAsync<
        (
          tx: StorageReadTx,
          payload: TPayload,
          expiredReceipt: StoredIdempotencyReceipt | null
        ) => SyncValue<void>
      >;
    };

/** Synchronous write callback; Promise / thenable results are excluded at compile time and runtime. */
export type StorageWriteHandler<TPayload = unknown, TResult = unknown> = (
  ctx: StorageWriteContext,
  payload: TPayload
) => SyncValue<TResult>;

/** Synchronous read callback; Promise / thenable results are excluded at compile time and runtime. */
export type StorageReadHandler<TPayload = unknown, TResult = unknown> = (
  ctx: StorageReadContext,
  payload: TPayload
) => SyncValue<TResult>;

/** Declared write operation spec bound to its deciding owner, families, validators, receipt, and lifecycle objects. */
export interface StorageWriteSpec<
  TOp extends string = string,
  TScope extends StorageScope = StorageScope,
  TPayload = unknown,
  TResult = unknown,
> {
  readonly kind: 'write';
  readonly op: TOp;
  readonly families: readonly [TScope, ...TScope[]];
  readonly lifecycleObjects?: readonly CoreObjectName[] | undefined;
  readonly validateInput: (payload: unknown) => SyncValue<TPayload>;
  readonly bindSubject: (payload: TPayload) => SyncValue<string>;
  readonly validateOutput: (value: unknown) => SyncValue<TResult>;
  readonly receipt: StorageReceiptContract<TPayload, TResult>;
  readonly handler: StorageWriteHandler<TPayload, TResult>;
}

/** Declared read operation spec bound to its deciding owner, families, and runtime input/output contracts. */
export interface StorageReadSpec<
  TOp extends string = string,
  TScope extends StorageScope = StorageScope,
  TPayload = unknown,
  TResult = unknown,
> {
  readonly kind: 'read';
  readonly op: TOp;
  readonly families: readonly [TScope, ...TScope[]];
  readonly validateInput: (payload: unknown) => SyncValue<TPayload>;
  readonly bindSubject: (payload: TPayload) => SyncValue<string>;
  readonly validateOutput: (value: unknown) => SyncValue<TResult>;
  readonly handler: StorageReadHandler<TPayload, TResult>;
}

/** Any declared operation spec within an owner bundle. */
export type AnyStorageOperationSpec =
  | {
      readonly kind: 'write';
      readonly op: string;
      readonly families: readonly [StorageScope, ...StorageScope[]];
      readonly lifecycleObjects?: readonly CoreObjectName[] | undefined;
      readonly validateInput: (payload: unknown) => unknown;
      readonly bindSubject: (payload: never) => string;
      readonly validateOutput: (value: unknown) => unknown;
      readonly receipt:
        | { readonly mode: 'none' }
        | {
            readonly mode: 'required';
            readonly commandName: string;
            readonly ttlMs?: number | undefined;
            readonly keyFromInput: (payload: never) => ReceiptDescriptor;
            readonly projectReplay: (
              tx: StorageReadTx,
              payload: never,
              receipt: StoredIdempotencyReceipt
            ) => unknown;
            readonly checkPriorEffectOnMiss: (
              tx: StorageReadTx,
              payload: never,
              expiredReceipt: StoredIdempotencyReceipt | null
            ) => unknown;
          };
      readonly handler: (ctx: StorageWriteContext, payload: never) => unknown;
    }
  | {
      readonly kind: 'read';
      readonly op: string;
      readonly families: readonly [StorageScope, ...StorageScope[]];
      readonly validateInput: (payload: unknown) => unknown;
      readonly bindSubject: (payload: never) => string;
      readonly validateOutput: (value: unknown) => unknown;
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
  readonly lifecycleObjects?: readonly CoreObjectName[] | undefined;
  readonly validateInput: (payload: unknown) => unknown;
  readonly bindSubject: (payload: unknown) => string;
  readonly validateOutput: (value: unknown) => unknown;
  readonly receipt: StorageReceiptContract<unknown, unknown>;
  readonly handler: StorageWriteHandler<unknown, unknown>;
}

interface RegisteredReadEntry {
  readonly kind: 'read';
  readonly op: string;
  readonly owner: CoreOwnerModuleId;
  readonly families: ReadonlySet<StorageScope>;
  readonly validateInput: (payload: unknown) => unknown;
  readonly bindSubject: (payload: unknown) => string;
  readonly validateOutput: (value: unknown) => unknown;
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

type SyncSpecGuard<TSpec> = TSpec extends {
  readonly handler: (...args: never[]) => PromiseLike<unknown>;
}
  ? { readonly __error: 'Storage operation handlers must be synchronous (no Promise return).' }
  : TSpec extends { readonly validateInput: (...args: never[]) => PromiseLike<unknown> }
    ? { readonly __error: 'validateInput must be synchronous.' }
    : TSpec extends { readonly bindSubject: (...args: never[]) => PromiseLike<unknown> }
      ? { readonly __error: 'bindSubject must be synchronous.' }
      : TSpec extends { readonly validateOutput: (...args: never[]) => PromiseLike<unknown> }
        ? { readonly __error: 'validateOutput must be synchronous.' }
        : TSpec extends {
              readonly receipt: {
                readonly mode: 'required';
                readonly projectReplay: (...args: never[]) => PromiseLike<unknown>;
              };
            }
          ? { readonly __error: 'projectReplay must be synchronous.' }
          : TSpec extends {
                readonly receipt: {
                  readonly mode: 'required';
                  readonly checkPriorEffectOnMiss: (...args: never[]) => PromiseLike<unknown>;
                };
              }
            ? { readonly __error: 'checkPriorEffectOnMiss must be synchronous.' }
            : TSpec;

function isAsyncFunction(fn: unknown): boolean {
  return typeof fn === 'function' && fn.constructor?.name === 'AsyncFunction';
}

function assertSyncFunction(fn: unknown, label: string): void {
  if (typeof fn !== 'function' || isAsyncFunction(fn)) {
    throw new Error(`Storage operation ${label} must be a synchronous function.`);
  }
}

/**
 * Defines one owner's typed off-Main storage operations, binding every operation name to its
 * deciding owner module, allowed database families, runtime validators, receipt contract, and
 * synchronous callbacks (CR-STORAGE-INV-1222 #2, #3, #5).
 */
export function defineOwnerStorageOperations<
  const TOwner extends CoreOwnerModuleId,
  const TOps extends Record<string, AnyStorageOperationSpec>,
>(
  owner: TOwner,
  specs: TOps & { [K in keyof TOps]: SyncSpecGuard<TOps[K]> }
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
    assertSyncFunction(spec.handler, `"${spec.op}" handler`);
    assertSyncFunction(spec.validateInput, `"${spec.op}" validateInput`);
    assertSyncFunction(spec.bindSubject, `"${spec.op}" bindSubject`);
    assertSyncFunction(spec.validateOutput, `"${spec.op}" validateOutput`);

    seenOps.add(spec.op);
    const familiesFrozen = Object.freeze([...spec.families]);
    const familySet = new Set<StorageScope>(familiesFrozen);

    if (spec.kind === 'write') {
      if (spec.receipt.mode === 'required') {
        if (!spec.receipt.commandName || spec.receipt.commandName.trim().length === 0) {
          throw new Error(`Storage write "${spec.op}" receipt requires a commandName.`);
        }
        assertSyncFunction(spec.receipt.keyFromInput, `"${spec.op}" receipt.keyFromInput`);
        assertSyncFunction(spec.receipt.projectReplay, `"${spec.op}" receipt.projectReplay`);
        assertSyncFunction(
          spec.receipt.checkPriorEffectOnMiss,
          `"${spec.op}" receipt.checkPriorEffectOnMiss`
        );
      }
      entries.push({
        kind: 'write',
        op: spec.op,
        owner,
        families: familySet,
        ...(spec.lifecycleObjects
          ? { lifecycleObjects: Object.freeze([...spec.lifecycleObjects]) }
          : {}),
        validateInput: spec.validateInput,
        bindSubject: spec.bindSubject as (payload: unknown) => string,
        validateOutput: spec.validateOutput,
        receipt: spec.receipt as StorageReceiptContract<unknown, unknown>,
        handler: spec.handler as StorageWriteHandler<unknown, unknown>,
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
        validateInput: spec.validateInput,
        bindSubject: spec.bindSubject as (payload: unknown) => string,
        validateOutput: spec.validateOutput,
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

/** Closed non-secret diagnostic tuple permitted across the worker boundary (CR-STORAGE-INV-1222 #2). */
export interface StorageErrorDiagnostic {
  readonly owner?: CoreOwnerModuleId | undefined;
  readonly check?: string | undefined;
  readonly stage?: string | undefined;
}

/**
 * Structured error payload round-tripped across the off-Main worker thread boundary.
 *
 * Domain refusals share ONE generic `OperationRefusal` variant without arbitrary details,
 * raw SQL, file paths, or untrusted error messages (CR-STORAGE-INV-1222 #2).
 */
export type SerializedStorageError =
  | {
      readonly kind: 'OperationRefusal';
      readonly operation: string;
      readonly code: string;
      readonly message: string;
      readonly status: number;
      readonly diagnostic?: StorageErrorDiagnostic | undefined;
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
      readonly diagnostic?: StorageErrorDiagnostic | undefined;
    };

/** Canonical deterministic key for one `idempotency_requests` row. */
export function storageIdempotencyKey(
  commandName: string,
  requestId: string,
  scope: Readonly<Record<string, unknown>>
): string {
  return sha256CanonicalJson({ commandName, requestId, scope });
}

interface DerivedReceiptMetadata {
  readonly commandName: string;
  readonly requestId: string;
  readonly scope: Readonly<Record<string, unknown>>;
  readonly scopeJson: string;
  readonly requestKey: string;
  readonly inputHash: string;
  readonly responseKind: string;
  readonly responseId: string;
  readonly ttlMs: number;
}

/** Pre-validated write invocation produced BEFORE opening any SQLite file (CR-STORAGE-INV-1222 #2). */
export interface PreparedStorageWriteRequest {
  readonly kind: 'write';
  readonly entry: RegisteredWriteEntry;
  readonly payload: unknown;
  readonly receipt?: DerivedReceiptMetadata | undefined;
}

/** Pre-validated read invocation produced BEFORE opening any SQLite file (CR-STORAGE-INV-1222 #2). */
export interface PreparedStorageReadRequest {
  readonly kind: 'read';
  readonly entry: RegisteredReadEntry;
  readonly payload: unknown;
}

function validateAndDeriveReceipt(
  entry: RegisteredWriteEntry,
  validatedPayload: unknown,
  callerIdempotency: StorageWriteIdempotency | undefined
): DerivedReceiptMetadata | undefined {
  if (entry.receipt.mode === 'none') {
    if (callerIdempotency !== undefined) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    return undefined;
  }
  const descriptor = entry.receipt.keyFromInput(validatedPayload);
  assertSynchronousValue(descriptor);
  if (
    !descriptor ||
    typeof descriptor !== 'object' ||
    typeof descriptor.requestId !== 'string' ||
    descriptor.requestId.trim().length === 0 ||
    typeof descriptor.responseKind !== 'string' ||
    descriptor.responseKind.trim().length === 0 ||
    typeof descriptor.responseId !== 'string' ||
    descriptor.responseId.trim().length === 0 ||
    !descriptor.scope ||
    typeof descriptor.scope !== 'object' ||
    Array.isArray(descriptor.scope)
  ) {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }
  const commandName = entry.receipt.commandName;
  const requestKey = storageIdempotencyKey(commandName, descriptor.requestId, descriptor.scope);
  const inputHash = sha256CanonicalJson(descriptor.semanticInput);
  const scopeJson = JSON.stringify(descriptor.scope);
  const ttlMs = entry.receipt.ttlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS;

  if (callerIdempotency !== undefined) {
    const callerKey = storageIdempotencyKey(
      callerIdempotency.commandName,
      callerIdempotency.requestId,
      callerIdempotency.scope
    );
    if (
      callerIdempotency.commandName !== commandName ||
      callerKey !== requestKey ||
      callerIdempotency.inputHash !== inputHash ||
      callerIdempotency.responseKind !== descriptor.responseKind ||
      (callerIdempotency.responseId !== undefined &&
        callerIdempotency.responseId !== descriptor.responseId)
    ) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
  }

  return {
    commandName,
    requestId: descriptor.requestId,
    scope: descriptor.scope,
    scopeJson,
    requestKey,
    inputHash,
    responseKind: descriptor.responseKind,
    responseId: descriptor.responseId,
    ttlMs,
  };
}

/**
 * Resolves the sealed registry entry and validates mode, family, payload, subject binding, and
 * receipt contract BEFORE opening any SQLite file (CR-STORAGE-INV-1222 #2).
 */
export function prepareRegisteredStorageRequest(
  registry: StorageOperationRegistry,
  kind: 'write',
  op: string,
  scope: StorageScope,
  dbKey: string,
  payload: unknown,
  idempotency?: StorageWriteIdempotency
): PreparedStorageWriteRequest;
export function prepareRegisteredStorageRequest(
  registry: StorageOperationRegistry,
  kind: 'read',
  op: string,
  scope: StorageScope,
  dbKey: string,
  payload: unknown
): PreparedStorageReadRequest;
export function prepareRegisteredStorageRequest(
  registry: StorageOperationRegistry,
  kind: 'write' | 'read',
  op: string,
  scope: StorageScope,
  dbKey: string,
  payload: unknown,
  idempotency?: StorageWriteIdempotency
): PreparedStorageWriteRequest | PreparedStorageReadRequest {
  if (kind === 'write') {
    const entry = registry[REGISTRY_WRITES].get(op);
    if (!entry || !entry.families.has(scope)) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    const validatedPayload = entry.validateInput(payload);
    assertSynchronousValue(validatedPayload);
    const expectedDbKey = entry.bindSubject(validatedPayload);
    assertSynchronousValue(expectedDbKey);
    if (typeof expectedDbKey !== 'string' || expectedDbKey !== dbKey) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    const receipt = validateAndDeriveReceipt(entry, validatedPayload, idempotency);
    return { kind: 'write', entry, payload: validatedPayload, receipt };
  }

  const entry = registry[REGISTRY_READS].get(op);
  if (!entry || !entry.families.has(scope)) {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }
  const validatedPayload = entry.validateInput(payload);
  assertSynchronousValue(validatedPayload);
  const expectedDbKey = entry.bindSubject(validatedPayload);
  assertSynchronousValue(expectedDbKey);
  if (typeof expectedDbKey !== 'string' || expectedDbKey !== dbKey) {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }
  return { kind: 'read', entry, payload: validatedPayload };
}

function assertStructuredCloneable<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }
}

function requireIdempotencyRequestsTable(tx: StorageReadTx): void {
  const present =
    tx.get(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'idempotency_requests'`) !==
    undefined;
  if (!present) {
    throw new ControlStoreWorkerError('integrity', 'not-committed');
  }
}

/**
 * Executes one registered write transaction inside `ControlStore.write`, enforcing all six
 * CR-STORAGE-INV-1222 invariants inside the single transaction owner:
 * - pre-validated operation, subject, and receipt contract
 * - confined `StorageWriteTx` / `StorageReadTx` participant views (zero raw DB/tx control)
 * - mandatory `idempotency_requests` presence (zero silent skip) with closed metadata only
 *   (`response_json = NULL`) and 7-day expiry
 * - current-owner replay projection and prior-effect check on miss/expiry
 * - synchronous output validation and pre-commit structured-clone verification.
 */
export function executeRegisteredStorageWrite<TResult = unknown>(
  registry: StorageOperationRegistry,
  sqlite: Database.Database,
  dbKey: string,
  scope: StorageScope,
  generation: number | undefined,
  op: string,
  payload: unknown,
  idempotency?: StorageWriteIdempotency,
  options?: ControlStoreWriteOptions,
  prepared?: PreparedStorageWriteRequest
): { readonly replayed: boolean; readonly value: TResult } {
  const ready =
    prepared ??
    prepareRegisteredStorageRequest(registry, 'write', op, scope, dbKey, payload, idempotency);
  const { entry } = ready;

  const store = controlStoreFor(sqlite);
  return store.write(
    (tx) => {
      const readTx = asReadOnlyTx(tx);
      const now = new Date().toISOString();
      const nowMs = Date.parse(now);
      const ctx: StorageWriteContext = { tx, readTx, dbKey, scope, generation, now };

      if (entry.receipt.mode === 'required') {
        const derived = ready.receipt!;
        requireIdempotencyRequestsTable(readTx);

        const existing = readTx.get<{
          readonly requestKey: string;
          readonly commandName: string;
          readonly requestId: string;
          readonly scopeJson: string;
          readonly inputHash: string;
          readonly responseKind: string;
          readonly responseId: string;
          readonly createdAt: string;
          readonly expiresAt: string | null;
        }>(
          `SELECT request_key AS requestKey, command_name AS commandName, request_id AS requestId,
                  scope_json AS scopeJson, input_hash AS inputHash, response_kind AS responseKind,
                  response_id AS responseId, created_at AS createdAt, expires_at AS expiresAt
           FROM idempotency_requests
           WHERE request_key = ?`,
          derived.requestKey
        );

        const isLive =
          existing !== undefined &&
          (existing.expiresAt === null || Date.parse(existing.expiresAt) > nowMs);

        if (isLive && existing) {
          // Check live authority and project CURRENT owner state BEFORE disclosing conflict or data.
          const projected = entry.receipt.projectReplay(readTx, ready.payload, existing);
          assertSynchronousValue(projected);
          if (existing.inputHash !== derived.inputHash) {
            throw new ControlStoreWorkerError('precondition', 'not-committed', {
              operation: op,
              code: 'idempotency_key_conflict',
              message: 'The requestId was already used for different command input.',
              status: 409,
            });
          }
          const validated = entry.validateOutput(projected);
          assertSynchronousValue(validated);
          const cloned = assertStructuredCloneable(validated);
          return { replayed: true, value: cloned as TResult };
        }

        // Receipt miss or expired receipt: require owner check for existing prior effects before mutating.
        const missCheck: unknown = entry.receipt.checkPriorEffectOnMiss(
          readTx,
          ready.payload,
          existing ?? null
        );
        assertSynchronousValue(missCheck);

        const rawValue = entry.handler(ctx, ready.payload);
        assertSynchronousValue(rawValue);
        const validated = entry.validateOutput(rawValue);
        assertSynchronousValue(validated);
        const cloned = assertStructuredCloneable(validated);

        const expiresAt = new Date(nowMs + derived.ttlMs).toISOString();
        let writtenChanges: number;
        if (existing) {
          // Expired receipt with verified absence of prior effect: replace closed metadata row.
          writtenChanges = tx.run(
            `UPDATE idempotency_requests
             SET command_name = ?, request_id = ?, scope_json = ?, input_hash = ?,
                 response_kind = ?, response_id = ?, response_json = NULL,
                 created_at = ?, expires_at = ?, schema_version = 1
             WHERE request_key = ?`,
            derived.commandName,
            derived.requestId,
            derived.scopeJson,
            derived.inputHash,
            derived.responseKind,
            derived.responseId,
            now,
            expiresAt,
            derived.requestKey
          ).changes;
        } else {
          // Store ONLY closed receipt metadata (`response_json = NULL`); never raw snapshots or secrets.
          writtenChanges = tx.run(
            `INSERT INTO idempotency_requests (
               request_key, command_name, request_id, scope_json, input_hash,
               response_kind, response_id, response_json, created_at, expires_at, schema_version
             ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 1)`,
            derived.requestKey,
            derived.commandName,
            derived.requestId,
            derived.scopeJson,
            derived.inputHash,
            derived.responseKind,
            derived.responseId,
            now,
            expiresAt
          ).changes;
        }
        if (writtenChanges !== 1) {
          markStorageTxAborted(tx);
          throw new ControlStoreWorkerError('constraint', 'not-committed');
        }
        return { replayed: false, value: cloned as TResult };
      }

      const rawValue = entry.handler(ctx, ready.payload);
      assertSynchronousValue(rawValue);
      const validated = entry.validateOutput(rawValue);
      assertSynchronousValue(validated);
      const cloned = assertStructuredCloneable(validated);
      return { replayed: false, value: cloned as TResult };
    },
    {
      ...options,
      binding: {
        ownerModule: entry.owner,
        scope,
        ...(entry.lifecycleObjects ? { allowedObjects: entry.lifecycleObjects } : {}),
      },
    }
  );
}

/** Executes one registered bounded synchronous read inside `ControlStore.read` with a read-only view. */
export function executeRegisteredStorageRead<TResult = unknown>(
  registry: StorageOperationRegistry,
  sqlite: Database.Database,
  dbKey: string,
  scope: StorageScope,
  generation: number | undefined,
  op: string,
  payload: unknown,
  options?: ControlStoreReadOptions,
  prepared?: PreparedStorageReadRequest
): TResult {
  const ready =
    prepared ?? prepareRegisteredStorageRequest(registry, 'read', op, scope, dbKey, payload);
  const { entry } = ready;
  const store = controlStoreFor(sqlite);
  return store.read((tx) => {
    const rawValue = entry.handler({ tx, dbKey, scope, generation }, ready.payload);
    assertSynchronousValue(rawValue);
    const validated = entry.validateOutput(rawValue);
    assertSynchronousValue(validated);
    return assertStructuredCloneable(validated) as SyncValue<TResult>;
  }, options) as TResult;
}

const SAFE_REFUSAL_CODE = /^[a-z][a-z0-9_.-]{0,63}$/;
const MAX_SAFE_MESSAGE_CHARS = 256;

const BOOT_CONFIG_WORKER_CODES = new Set<ControlWorkerFailureCode>([
  'migration_missing',
  'migration_failed',
  'migration_unsupported_core',
  'migration_unsupported_user',
  'migration_unsupported_workspace',
  'migration_unsupported_app',
]);

function boundSafeMessage(message: string): string {
  const collapsed = message.replace(/[\r\n\t]+/g, ' ').trim();
  if (collapsed.length === 0) return 'Storage operation refused.';
  return collapsed.length > MAX_SAFE_MESSAGE_CHARS
    ? `${collapsed.slice(0, MAX_SAFE_MESSAGE_CHARS - 1)}…`
    : collapsed;
}

function asOperationRefusalLike(error: unknown): {
  readonly code: string;
  readonly message: string;
  readonly status: number;
} | null {
  if (!(error instanceof Error)) return null;
  const candidate = error as Error & { code?: unknown; status?: unknown };
  if (
    typeof candidate.code === 'string' &&
    SAFE_REFUSAL_CODE.test(candidate.code) &&
    typeof candidate.status === 'number' &&
    Number.isInteger(candidate.status) &&
    candidate.status >= 400 &&
    candidate.status <= 599
  ) {
    return {
      code: candidate.code,
      message: boundSafeMessage(candidate.message),
      status: candidate.status,
    };
  }
  return null;
}

/**
 * Encodes a worker-side error into a structured-clone-safe payload containing ONLY approved
 * refusal fields or closed `(owner, check, stage)` diagnostics — never raw SQL, file paths,
 * native handles, stack traces, or untrusted input (CR-STORAGE-INV-1222 #2).
 */
export function serializeStorageError(
  error: unknown,
  operation = 'storage',
  diagnostic?: StorageErrorDiagnostic
): SerializedStorageError {
  if (error instanceof LifecycleGateError) {
    return {
      kind: 'LifecycleGateError',
      ownerModule: error.ownerModule,
      object: error.object,
      code: error.code,
      message: boundSafeMessage(error.message),
      ...(error.edgeId === undefined ? {} : { edgeId: error.edgeId }),
    };
  }
  if (error instanceof ControlStoreBusyError) {
    return { kind: 'ControlStoreBusyError', message: error.message };
  }
  if (error instanceof ControlStoreNoSpaceError) {
    return { kind: 'ControlStoreNoSpaceError', message: error.message };
  }
  if (error instanceof BootConfigError) {
    const code: ControlWorkerFailureCode = BOOT_CONFIG_WORKER_CODES.has(
      error.code as ControlWorkerFailureCode
    )
      ? (error.code as ControlWorkerFailureCode)
      : 'migration_failed';
    return {
      kind: 'ControlStoreWorkerError',
      code,
      commit: 'not-committed',
      message: 'Control database writer operation failed.',
      ...(diagnostic ? { diagnostic } : { diagnostic: { check: 'disk-admission', stage: 'open' } }),
    };
  }
  if (error instanceof ControlStoreWorkerError) {
    if (
      error.commit === 'not-committed' &&
      error.domain &&
      'status' in error.domain &&
      typeof error.domain.status === 'number' &&
      'message' in error.domain &&
      typeof error.domain.message === 'string' &&
      SAFE_REFUSAL_CODE.test(error.domain.code)
    ) {
      return {
        kind: 'OperationRefusal',
        operation: error.domain.operation,
        code: error.domain.code,
        message: boundSafeMessage(error.domain.message),
        status: error.domain.status,
        ...(diagnostic ? { diagnostic } : {}),
      };
    }
    return {
      kind: 'ControlStoreWorkerError',
      code: error.code,
      commit: error.commit,
      message: 'Control database writer operation failed.',
      ...(diagnostic ? { diagnostic } : {}),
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
      ...(diagnostic ? { diagnostic } : {}),
    };
  }
  // Map raw SQLite / unexpected errors strictly to closed non-leaking worker failure codes.
  const driverCode = controlStoreDriverFailure(error);
  if (driverCode instanceof ControlStoreBusyError) {
    return { kind: 'ControlStoreBusyError', message: driverCode.message };
  }
  if (driverCode instanceof ControlStoreNoSpaceError) {
    return { kind: 'ControlStoreNoSpaceError', message: driverCode.message };
  }
  let mappedCode: ControlWorkerFailureCode = 'sql-failed';
  if (typeof driverCode === 'string') {
    if (/^SQLITE_CONSTRAINT(_|$)/.test(driverCode)) mappedCode = 'constraint';
    else if (/^SQLITE_(CORRUPT|NOTADB|FORMAT)(_|$)/.test(driverCode)) mappedCode = 'integrity';
    else if (/^SQLITE_(BUSY|LOCKED)(_|$)/.test(driverCode)) mappedCode = 'busy';
    else if (driverCode === 'SQLITE_FULL' || driverCode === 'ENOSPC') mappedCode = 'no-space';
  }
  return {
    kind: 'ControlStoreWorkerError',
    code: mappedCode,
    commit: 'not-committed',
    message: 'Control database writer operation failed.',
    ...(diagnostic ? { diagnostic } : {}),
  };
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
      return new ControlStoreNoSpaceError(undefined);
    case 'ControlStoreWorkerError':
      return new ControlStoreWorkerError(wire.code, wire.commit);
  }
}
