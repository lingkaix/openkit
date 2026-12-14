import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type {
  ControlPhysicalForecastFiles,
  ControlWorkerCommand,
} from './control-store-worker-protocol.js';
import {
  type CoreWriteCommitStageKind,
  createCommandDecisionCell,
  type DecisionCellRef,
  type MultiStageDecisionPlan,
} from './core-write-decision-word.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import {
  type HostAuthorityWriteFamily,
  type HostTenureBinding,
  requiresCurrentReadyTenure,
} from './core-write-tenure.js';
import {
  type AbsoluteMonotonicDeadline,
  hasRemainingTime,
  narrowDeadline,
  nowMonotonicMs,
} from './core-write-time.js';

/** Top-level command classes accepted by the off-Main owner worker FIFO (W1, W3, W6). */
export type CoreWriteCommandClass = 'write' | 'read' | 'lifecycle-barrier';

/** Closed write-family classification covering all persisted control-store write paths. */
export type CoreWriteFamily =
  | 'core-journal'
  | 'host-desired-objects'
  | 'nanohost-owner'
  | 'nanohost-transport'
  | 'nanohost-epoch-kernel'
  | 'runtime-target'
  | 'harness-lifecycle'
  | 'worker-storage-binding'
  | 'backend-session'
  | 'worker-image'
  | 'worker-control-record'
  | 'worker-control-heartbeat'
  | 'worker-control-final-status'
  | 'worker-control-evidence'
  | 'execution-attempt'
  | 'nanohost-first-submission'
  | 'nanohost-terminal-release'
  | 'workspace-write'
  | 'workspace-product'
  | 'vault'
  | 'policy-publication'
  | 'communication'
  | 'server-work'
  | 'app-kernel'
  | 'recovery'
  | 'audit-and-auth';

/** Owning database scope identity bound to a frozen command. */
export interface CoreWriteOwnerRef {
  readonly kind: 'server' | 'workspace' | 'nanohost' | 'app' | 'communication' | 'vault';
  readonly ownerId: string;
  readonly databaseKey: string;
  readonly openingGeneration: number;
}

/** Pre-copy size and structure bounds enforced before allocating or copying caller data (D1-W1, A9). */
export interface CoreWriteEntryCaps {
  readonly maxDepth: number;
  readonly maxKeys: number;
  readonly maxArrayLength: number;
  readonly maxStringBytes: number;
  readonly maxByteLength: number;
  readonly maxTotalBytes: number;
}

/** System ceiling for pre-copy entry caps; caller overrides may only tighten these bounds (A9). */
export const DEFAULT_CORE_WRITE_ENTRY_CAPS: CoreWriteEntryCaps = Object.freeze({
  maxDepth: 24,
  maxKeys: 4_096,
  maxArrayLength: 4_096,
  maxStringBytes: 512 * 1024,
  maxByteLength: 4 * 1024 * 1024,
  maxTotalBytes: 8 * 1024 * 1024,
});

export type CoreWriteEntryErrorCode =
  | 'cap_exceeded'
  | 'invalid_caps'
  | 'forbidden_value'
  | 'shared_mutable_body'
  | 'accessor_or_proxy'
  | 'missing_tenure'
  | 'expired_before_entry'
  | 'aborted_before_entry';

/** Typed synchronous refusal thrown by `freezeCoreWriteCommand` before any copy or await (W1, D1-W1). */
export class CoreWriteEntryError extends Error {
  constructor(
    readonly code: CoreWriteEntryErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'CoreWriteEntryError';
  }
}

/**
 * Live caller-side cancellation control kept strictly separate from frozen command data (D1-W1).
 * Never serialized into `FrozenCoreWriteCommand` or posted to a worker thread.
 */
export interface CoreWriteLiveControl {
  readonly signal?: AbortSignal | undefined;
}

/**
 * Original-slot continuation message for an in-flight write (forecast / decision / return) (A3, check §1).
 * Correlated directly to the already-admitted `(id, database)` slot and NEVER allocates a new SQL FIFO position.
 */
export type OriginalSlotMessage =
  | {
      readonly slotKind: 'forecast';
      readonly id: number;
      readonly database: string;
      readonly files: ControlPhysicalForecastFiles;
    }
  | {
      readonly slotKind: 'forecast-decision';
      readonly id: number;
      readonly database: string;
      readonly decision: 'admitted' | 'no-space' | 'unavailable' | 'precondition';
    }
  | {
      readonly slotKind: 'return';
      readonly id: number;
      readonly database: string;
      readonly returnedBytes: number;
      readonly stage: CoreWriteCommitStageKind;
    };

/**
 * Follow-up submission metadata for a dependent subsequent write command (W2, A3).
 * `freezeCoreWriteCommand` narrows the effective deadline to `min(parentDeadline, deadline)` and checks expiry.
 * Never implies authorization from an earlier ACK.
 */
export interface OriginalSlotContinuation {
  readonly parentCommandId: number;
  readonly parentOriginalKey: CoreWriteOriginalKey;
  readonly dependsOnStage: CoreWriteCommitStageKind;
  readonly dependsOnRevision?: number | undefined;
  readonly parentDeadline: AbsoluteMonotonicDeadline;
  readonly slotKind: 'followup-submission';
}

/**
 * Immutable public placeholder for copied byte buffers inside `FrozenCoreWriteCommand.payload` (A8).
 * Actual private `Uint8Array` bytes are owned exclusively by `core-write-command.ts` and extracted only
 * via `projectFrozenCommandPayloadCopy` for worker transfer so callers cannot mutate the posted bytes after freeze.
 */
export interface FrozenBytesSummary {
  readonly __frozenBytes: true;
  readonly byteLength: number;
  readonly sha256: string;
}

/**
 * Immutable, deeply frozen plain-data command produced exclusively by `freezeCoreWriteCommand` (W1, D1-W1, A8).
 * Contains zero functions, accessors, proxies, `AbortSignal` instances, or mutable byte views.
 * Constructor identity is tracked in a Main-local `WeakSet` (not a copyable property).
 */
export interface FrozenCoreWriteCommand<
  Family extends CoreWriteFamily = CoreWriteFamily,
  Payload = unknown,
  Operation extends string = ControlWorkerCommand['operation'] | HostAuthorityWriteFamily,
> {
  readonly commandClass: 'write';
  readonly family: Family;
  readonly operation: Operation;
  readonly commandId: number;
  readonly databaseKey: string;
  readonly owner: CoreWriteOwnerRef;
  readonly originalKey: CoreWriteOriginalKey;
  readonly inputDigest: string;
  readonly expectedTenure: HostTenureBinding | null;
  readonly deadline: AbsoluteMonotonicDeadline;
  readonly decisionCell: DecisionCellRef;
  readonly stagePlan: MultiStageDecisionPlan | null;
  readonly continuation: OriginalSlotContinuation | null;
  /** Publicly inspectable frozen summary view (byte buffers appear as immutable `FrozenBytesSummary`). */
  readonly payload: Readonly<Payload>;
}

/** Input accepted by the sole entry constructor `freezeCoreWriteCommand` (W1, D1-W1, A3, A8, A11). */
export interface FreezeCoreWriteCommandInput<
  Family extends CoreWriteFamily = CoreWriteFamily,
  Payload = unknown,
  Operation extends string = ControlWorkerCommand['operation'] | HostAuthorityWriteFamily,
> {
  readonly family: Family;
  /** Real storage operation or Host-authority sub-operation (checked against `HOST_AUTHORITY_OPERATION_DISCIPLINE`). */
  readonly operation: Operation;
  readonly commandId: number;
  readonly owner: CoreWriteOwnerRef;
  readonly originalKey: CoreWriteOriginalKey;
  readonly expectedTenure?: HostTenureBinding | null | undefined;
  readonly deadline: AbsoluteMonotonicDeadline;
  readonly decisionCell?: DecisionCellRef | undefined;
  readonly stagePlan?: MultiStageDecisionPlan | null | undefined;
  readonly continuation?: OriginalSlotContinuation | null | undefined;
  readonly payload: Payload;
  /** Optional tightening caps (each field must be a positive integer <= `DEFAULT_CORE_WRITE_ENTRY_CAPS`). */
  readonly caps?: Partial<CoreWriteEntryCaps> | undefined;
  /** Optional live signal checked before entry; never stored on the frozen command. */
  readonly liveControl?: CoreWriteLiveControl | undefined;
}

interface FreezeBudgetState {
  keysVisited: number;
  bytesVisited: number;
  readonly seen: Set<object>;
}

/** Main-local constructor identity table; spread copies and structured clones are NOT members (A2, A8). */
const MINTED_FROZEN_COMMANDS = new WeakSet<object>();

/** Private owned deep payload (with private `Uint8Array` copies) inaccessible for mutation via public properties (A8). */
const PRIVATE_FROZEN_PAYLOADS = new WeakMap<object, unknown>();

function isPlainObjectPrototype(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function chargeBytes(state: FreezeBudgetState, delta: number, caps: CoreWriteEntryCaps): void {
  state.bytesVisited += delta;
  if (state.bytesVisited > caps.maxTotalBytes) {
    throw new CoreWriteEntryError('cap_exceeded', 'Command payload exceeded maxTotalBytes.');
  }
}

/** Reads an own data property strictly once while rejecting proxies and getter/setter accessors (A8). */
function readOwnDataField(container: Record<string, unknown>, key: string): unknown {
  if (!Object.hasOwn(container, key)) {
    return undefined;
  }
  const desc = Object.getOwnPropertyDescriptor(container, key);
  if (!desc || desc.get !== undefined || desc.set !== undefined) {
    throw new CoreWriteEntryError(
      'accessor_or_proxy',
      `Accessor property "${key}" is refused at command entry.`
    );
  }
  return desc.value;
}

function assertPlainOuterObject(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object') {
    throw new CoreWriteEntryError('forbidden_value', `${label} must be a plain object.`);
  }
  if (types.isProxy(value)) {
    throw new CoreWriteEntryError('accessor_or_proxy', `${label} must not be a Proxy.`);
  }
  if (!isPlainObjectPrototype(value)) {
    throw new CoreWriteEntryError('forbidden_value', `${label} must be a plain object.`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Reflect.ownKeys(record)) {
    if (typeof key === 'symbol') {
      throw new CoreWriteEntryError(
        'forbidden_value',
        `Symbol key on ${label} is refused at command entry.`
      );
    }
    const desc = Object.getOwnPropertyDescriptor(record, key);
    if (!desc || desc.get !== undefined || desc.set !== undefined) {
      throw new CoreWriteEntryError(
        'accessor_or_proxy',
        `Accessor property "${key}" on ${label} is refused at command entry.`
      );
    }
  }
  return record;
}

function resolveValidatedCaps(rawCaps: unknown): CoreWriteEntryCaps {
  if (rawCaps === undefined) {
    return DEFAULT_CORE_WRITE_ENTRY_CAPS;
  }
  const obj = assertPlainOuterObject(rawCaps, 'caps');
  const resolved: Record<keyof CoreWriteEntryCaps, number> = { ...DEFAULT_CORE_WRITE_ENTRY_CAPS };
  for (const key of Object.keys(obj)) {
    if (!Object.hasOwn(DEFAULT_CORE_WRITE_ENTRY_CAPS, key)) {
      throw new CoreWriteEntryError('invalid_caps', `Unknown entry cap "${key}".`);
    }
    const capKey = key as keyof CoreWriteEntryCaps;
    const candidate = readOwnDataField(obj, key);
    if (candidate === undefined) continue;
    if (
      typeof candidate !== 'number' ||
      !Number.isInteger(candidate) ||
      candidate <= 0 ||
      candidate > DEFAULT_CORE_WRITE_ENTRY_CAPS[capKey]
    ) {
      throw new CoreWriteEntryError(
        'invalid_caps',
        `Cap "${key}" must be a positive integer <= ${DEFAULT_CORE_WRITE_ENTRY_CAPS[capKey]}.`
      );
    }
    resolved[capKey] = candidate;
  }
  return Object.freeze(resolved);
}

function assertNotSharedBuffer(buffer: ArrayBufferLike): void {
  if (typeof SharedArrayBuffer !== 'undefined' && buffer instanceof SharedArrayBuffer) {
    throw new CoreWriteEntryError(
      'shared_mutable_body',
      'Shared mutable SharedArrayBuffer views are refused at command entry.'
    );
  }
}

interface ClonedPair {
  readonly privateValue: unknown;
  readonly publicValue: unknown;
}

function cloneAndFreezePlainValue(
  value: unknown,
  depth: number,
  caps: CoreWriteEntryCaps,
  state: FreezeBudgetState
): ClonedPair {
  if (depth > caps.maxDepth) {
    throw new CoreWriteEntryError(
      'cap_exceeded',
      `Command payload exceeded max depth ${caps.maxDepth}.`
    );
  }
  if (value === null || value === undefined || typeof value === 'boolean') {
    chargeBytes(state, 4, caps);
    return { privateValue: value, publicValue: value };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new CoreWriteEntryError(
        'forbidden_value',
        'Non-finite numbers are refused at command entry.'
      );
    }
    chargeBytes(state, 8, caps);
    return { privateValue: value, publicValue: value };
  }
  if (typeof value === 'string') {
    const byteLength = Buffer.byteLength(value, 'utf8');
    if (byteLength > caps.maxStringBytes) {
      throw new CoreWriteEntryError(
        'cap_exceeded',
        'String field exceeded maxStringBytes before copy.'
      );
    }
    chargeBytes(state, byteLength + 4, caps);
    return { privateValue: value, publicValue: value };
  }
  if (typeof value === 'bigint') {
    const byteCost = 16 + Math.ceil(value.toString(16).length / 2);
    chargeBytes(state, byteCost, caps);
    return { privateValue: value, publicValue: value };
  }
  if (typeof value === 'function' || typeof value === 'symbol') {
    throw new CoreWriteEntryError(
      'forbidden_value',
      `Values of type ${typeof value} are forbidden in frozen command data.`
    );
  }
  if (typeof value !== 'object') {
    throw new CoreWriteEntryError('forbidden_value', 'Unsupported value in command payload.');
  }
  if (types.isProxy(value)) {
    throw new CoreWriteEntryError(
      'accessor_or_proxy',
      'Proxy objects are refused at command entry.'
    );
  }
  if (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) {
    throw new CoreWriteEntryError(
      'shared_mutable_body',
      'SharedArrayBuffer is refused inside command payloads.'
    );
  }

  // Strictly accept only ArrayBuffer and Uint8Array; refuse multi-byte TypedArrays (Uint16Array, DataView, etc.) so runtime types never silently mutate (A8).
  if (value instanceof ArrayBuffer) {
    if (value.byteLength > caps.maxByteLength) {
      throw new CoreWriteEntryError(
        'cap_exceeded',
        'ArrayBuffer exceeded maxByteLength before copy.'
      );
    }
    chargeBytes(state, value.byteLength + 16, caps);
    const privateCopy = new Uint8Array(value.slice(0));
    const summary: FrozenBytesSummary = Object.freeze({
      __frozenBytes: true,
      byteLength: privateCopy.byteLength,
      sha256: createHash('sha256').update(privateCopy).digest('hex'),
    });
    return { privateValue: privateCopy, publicValue: summary };
  }
  if (ArrayBuffer.isView(value)) {
    assertNotSharedBuffer(value.buffer);
    if (!(value instanceof Uint8Array)) {
      throw new CoreWriteEntryError(
        'forbidden_value',
        `Unsupported typed-array view "${value.constructor.name}"; only Uint8Array and ArrayBuffer are accepted.`
      );
    }
    if (value.byteLength > caps.maxByteLength) {
      throw new CoreWriteEntryError(
        'cap_exceeded',
        'Uint8Array exceeded maxByteLength before copy.'
      );
    }
    chargeBytes(state, value.byteLength + 16, caps);
    const privateCopy = new Uint8Array(value.byteLength);
    privateCopy.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    const summary: FrozenBytesSummary = Object.freeze({
      __frozenBytes: true,
      byteLength: privateCopy.byteLength,
      sha256: createHash('sha256').update(privateCopy).digest('hex'),
    });
    return { privateValue: privateCopy, publicValue: summary };
  }

  // Keep every visited container in `state.seen` for the entire freeze (no delete on exit) so aliased/DAG repeats are rejected (A9).
  if (state.seen.has(value)) {
    throw new CoreWriteEntryError(
      'shared_mutable_body',
      'Cyclic or repeated aliased object references are refused at command entry.'
    );
  }
  state.seen.add(value);

  if (Array.isArray(value)) {
    if (value.length > caps.maxArrayLength) {
      throw new CoreWriteEntryError('cap_exceeded', 'Array exceeded maxArrayLength before copy.');
    }
    // Charge container + slot overhead BEFORE allocating output arrays (A9).
    chargeBytes(state, 8 + value.length * 4, caps);
    const privOut: unknown[] = new Array(value.length);
    const pubOut: unknown[] = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const desc = Object.getOwnPropertyDescriptor(value, i);
      if (desc && (desc.get !== undefined || desc.set !== undefined)) {
        throw new CoreWriteEntryError(
          'accessor_or_proxy',
          'Getter/setter accessors on arrays are refused at command entry.'
        );
      }
      const pair = cloneAndFreezePlainValue(desc ? desc.value : undefined, depth + 1, caps, state);
      privOut[i] = pair.privateValue;
      pubOut[i] = pair.publicValue;
    }
    return { privateValue: Object.freeze(privOut), publicValue: Object.freeze(pubOut) };
  }

  if (!isPlainObjectPrototype(value)) {
    throw new CoreWriteEntryError(
      'forbidden_value',
      'Non-plain class instances, AbortSignals, Maps, Sets, and Dates are refused at command entry.'
    );
  }

  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.some((key) => typeof key === 'symbol')) {
    throw new CoreWriteEntryError(
      'forbidden_value',
      'Symbol properties are forbidden in frozen command data.'
    );
  }
  const keys = Object.keys(value);
  state.keysVisited += keys.length;
  if (state.keysVisited > caps.maxKeys) {
    throw new CoreWriteEntryError('cap_exceeded', 'Command payload exceeded maxKeys before copy.');
  }
  chargeBytes(state, 8, caps);
  // Charge every key name against both maxStringBytes and maxTotalBytes BEFORE copying (A9).
  for (const key of keys) {
    const keyBytes = Buffer.byteLength(key, 'utf8');
    if (keyBytes > caps.maxStringBytes) {
      throw new CoreWriteEntryError(
        'cap_exceeded',
        'Object key exceeded maxStringBytes before copy.'
      );
    }
    chargeBytes(state, keyBytes + 8, caps);
  }

  const privOut: Record<string, unknown> = Object.create(null);
  const pubOut: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || desc.get !== undefined || desc.set !== undefined) {
      throw new CoreWriteEntryError(
        'accessor_or_proxy',
        `Accessor property "${key}" is refused at command entry.`
      );
    }
    const pair = cloneAndFreezePlainValue(desc.value, depth + 1, caps, state);
    privOut[key] = pair.privateValue;
    pubOut[key] = pair.publicValue;
  }
  return { privateValue: Object.freeze(privOut), publicValue: Object.freeze(pubOut) };
}

/**
 * Collision-free, injective tagged encoding for canonical SHA-256 input digesting (A10).
 * Every JS value domain (`null`, `undef`, `bool`, `num`, `bigint`, `str`, `bytes`, `arr`, `obj`) occupies a
 * disjoint tagged tuple, so `Uint8Array.of(1)` can NEVER collide with `{ __bytesBase64: 'AQ==' }` and
 * `1n` can NEVER collide with `{ __bigint: '1' }`.
 */
function encodeCanonicalTaggedValue(value: unknown): unknown {
  if (value === null) return ['null'];
  if (value === undefined) return ['undef'];
  if (typeof value === 'boolean') return ['bool', value];
  if (typeof value === 'number') return ['num', Object.is(value, -0) ? '-0' : value];
  if (typeof value === 'bigint') return ['bigint', value.toString()];
  if (typeof value === 'string') return ['str', value];
  if (value instanceof Uint8Array) return ['bytes', Buffer.from(value).toString('base64')];
  if (Array.isArray(value)) {
    return ['arr', value.map((item) => encodeCanonicalTaggedValue(item))];
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const entries = Object.keys(rec)
      .sort()
      .map((key) => [key, encodeCanonicalTaggedValue(rec[key])]);
    return ['obj', entries];
  }
  throw new CoreWriteEntryError('forbidden_value', 'Unsupported value during canonical digesting.');
}

function deepCopyPrivatePayload(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    const copy = new Uint8Array(value.byteLength);
    copy.set(value);
    return copy;
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepCopyPrivatePayload(item));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>)) {
      out[key] = deepCopyPrivatePayload((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function validateHostTenureBinding(tenure: HostTenureBinding): void {
  const fields: readonly (keyof HostTenureBinding)[] = [
    'deploymentId',
    'identityId',
    'targetId',
    'physicalEpoch',
    'receiptStoreId',
    'connectionId',
  ];
  for (const field of fields) {
    const value = tenure[field];
    if (typeof value !== 'string' || value.length === 0) {
      throw new CoreWriteEntryError(
        'missing_tenure',
        `Host tenure field "${field}" must be a non-empty string.`
      );
    }
  }
  if (!Number.isSafeInteger(tenure.connectionGeneration) || tenure.connectionGeneration < 0) {
    throw new CoreWriteEntryError(
      'missing_tenure',
      'Host tenure connectionGeneration must be a non-negative safe integer.'
    );
  }
}

/**
 * Sole entry constructor that mints a `FrozenCoreWriteCommand` at the outermost public boundary (W1, D1-W1, A3, A8-A11).
 * - Validates outer input descriptors and reads each metadata field strictly once (no double-read getters).
 * - Enforces pre-copy size/structure caps (including keys, arrays, nulls, and aliased repeats) before allocating.
 * - Narrows deadline against `continuation.parentDeadline` before expiry check (A3).
 * - Enforces mandatory `HostTenureBinding` (including `connectionId`) for `current-ready-and-connection` operations (A11).
 * - Stores private copied byte buffers out-of-band so callers cannot mutate posted bytes after freeze (A8).
 * - Computes an injective tagged SHA-256 `inputDigest` (A10) and registers Main-local identity in a `WeakSet` (A8).
 */
export function freezeCoreWriteCommand<
  Family extends CoreWriteFamily,
  Payload,
  Operation extends string = ControlWorkerCommand['operation'] | HostAuthorityWriteFamily,
>(
  input: FreezeCoreWriteCommandInput<Family, Payload, Operation>
): FrozenCoreWriteCommand<Family, Payload, Operation> {
  const outer = assertPlainOuterObject(input, 'FreezeCoreWriteCommandInput');

  const rawLiveControl = readOwnDataField(outer, 'liveControl');
  if (rawLiveControl !== undefined) {
    const liveObj = assertPlainOuterObject(rawLiveControl, 'liveControl');
    const signal = readOwnDataField(liveObj, 'signal') as AbortSignal | undefined;
    if (signal?.aborted) {
      throw new CoreWriteEntryError(
        'aborted_before_entry',
        'Command signal was already aborted at entry.'
      );
    }
  }

  const rawFamily = readOwnDataField(outer, 'family');
  const rawOperation = readOwnDataField(outer, 'operation');
  const rawCommandId = readOwnDataField(outer, 'commandId');
  const rawOwner = readOwnDataField(outer, 'owner');
  const rawOriginalKey = readOwnDataField(outer, 'originalKey');
  const rawExpectedTenure = readOwnDataField(outer, 'expectedTenure');
  const rawDeadline = readOwnDataField(outer, 'deadline');
  const rawDecisionCell = readOwnDataField(outer, 'decisionCell') as DecisionCellRef | undefined;
  const rawStagePlan = readOwnDataField(outer, 'stagePlan') as
    | MultiStageDecisionPlan
    | null
    | undefined;
  const rawContinuation = readOwnDataField(outer, 'continuation');
  const rawPayload = readOwnDataField(outer, 'payload');
  const rawCaps = readOwnDataField(outer, 'caps');

  if (typeof rawFamily !== 'string' || rawFamily.length === 0) {
    throw new CoreWriteEntryError('forbidden_value', 'Command family must be a non-empty string.');
  }
  if (typeof rawOperation !== 'string' || rawOperation.length === 0) {
    throw new CoreWriteEntryError(
      'forbidden_value',
      'Command operation must be a non-empty string.'
    );
  }
  if (typeof rawCommandId !== 'number' || !Number.isSafeInteger(rawCommandId) || rawCommandId < 0) {
    throw new CoreWriteEntryError(
      'forbidden_value',
      'Command commandId must be a non-negative safe integer.'
    );
  }

  const caps = resolveValidatedCaps(rawCaps);
  const metaState: FreezeBudgetState = { keysVisited: 0, bytesVisited: 0, seen: new Set() };
  const deadlineObj = cloneAndFreezePlainValue(rawDeadline, 0, caps, metaState)
    .privateValue as AbsoluteMonotonicDeadline;
  const continuation =
    rawContinuation === undefined || rawContinuation === null
      ? null
      : (cloneAndFreezePlainValue(rawContinuation, 0, caps, metaState)
          .privateValue as OriginalSlotContinuation);

  // A3: narrow effective deadline against parentDeadline BEFORE checking expiry so a follow-up can never reset its budget.
  const effectiveDeadline = continuation
    ? narrowDeadline(continuation.parentDeadline, deadlineObj)
    : deadlineObj;
  if (!hasRemainingTime(effectiveDeadline, nowMonotonicMs())) {
    throw new CoreWriteEntryError('expired_before_entry', 'Command deadline expired before entry.');
  }

  const owner = cloneAndFreezePlainValue(rawOwner, 0, caps, metaState)
    .privateValue as CoreWriteOwnerRef;
  const originalKey = cloneAndFreezePlainValue(rawOriginalKey, 0, caps, metaState)
    .privateValue as CoreWriteOriginalKey;
  const expectedTenure =
    rawExpectedTenure === undefined || rawExpectedTenure === null
      ? null
      : (cloneAndFreezePlainValue(rawExpectedTenure, 0, caps, metaState)
          .privateValue as HostTenureBinding);

  // A11: enforce mandatory live tenure binding for current-ready-and-connection Host-authority operations (incl. first empty Sync).
  if (requiresCurrentReadyTenure(rawOperation)) {
    if (expectedTenure === null) {
      throw new CoreWriteEntryError(
        'missing_tenure',
        `Host-authority operation "${rawOperation}" requires an authenticated HostTenureBinding.`
      );
    }
    validateHostTenureBinding(expectedTenure);
  } else if (expectedTenure !== null) {
    validateHostTenureBinding(expectedTenure);
  }

  const payloadState: FreezeBudgetState = { keysVisited: 0, bytesVisited: 0, seen: new Set() };
  const payloadPair = cloneAndFreezePlainValue(rawPayload, 0, caps, payloadState);

  const inputDigest = sha256CanonicalJson(
    encodeCanonicalTaggedValue({
      family: rawFamily,
      operation: rawOperation,
      databaseKey: owner.databaseKey,
      originalKey,
      expectedTenure,
      payload: payloadPair.privateValue,
    })
  );

  const stagePlan = rawStagePlan ?? null;
  const decisionCell =
    rawDecisionCell ?? (stagePlan ? stagePlan.stages[0]!.cell : createCommandDecisionCell());

  const frozen = Object.freeze({
    commandClass: 'write' as const,
    family: rawFamily as Family,
    operation: rawOperation as Operation,
    commandId: rawCommandId,
    databaseKey: owner.databaseKey,
    owner,
    originalKey,
    inputDigest,
    expectedTenure,
    deadline: Object.freeze({
      deadlineMs: effectiveDeadline.deadlineMs,
      originBudgetMs: effectiveDeadline.originBudgetMs,
    }),
    decisionCell,
    stagePlan,
    continuation,
    payload: payloadPair.publicValue as Readonly<Payload>,
  });

  MINTED_FROZEN_COMMANDS.add(frozen);
  PRIVATE_FROZEN_PAYLOADS.set(frozen, payloadPair.privateValue);
  return frozen;
}

/**
 * Main-local constructor identity check verifying `value` is the exact instance minted by `freezeCoreWriteCommand` (A8).
 * Spread clones (`{ ...cmd }`) and `structuredClone(cmd)` return `false`; workers validate envelopes via `isCoreWriteWireCommandEnvelope`.
 */
export function isFrozenCoreWriteCommand(value: unknown): value is FrozenCoreWriteCommand {
  return value !== null && typeof value === 'object' && MINTED_FROZEN_COMMANDS.has(value);
}

/**
 * Extracts a fresh copy of the private owned payload (including private `Uint8Array` bytes) exclusively for a
 * `FrozenCoreWriteCommand` minted on Main (A8). Mutating the returned copy never affects the command's stored bytes.
 */
export function projectFrozenCommandPayloadCopy<Payload>(
  command: FrozenCoreWriteCommand<CoreWriteFamily, Payload>
): Payload {
  if (!isFrozenCoreWriteCommand(command)) {
    throw new CoreWriteEntryError(
      'forbidden_value',
      'Only commands minted by freezeCoreWriteCommand may project wire payloads.'
    );
  }
  return deepCopyPrivatePayload(PRIVATE_FROZEN_PAYLOADS.get(command)) as Payload;
}
