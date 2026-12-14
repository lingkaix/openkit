import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  type CoreWriteCommitStageKind,
  createCommandDecisionCell,
  type DecisionCellRef,
  type MultiStageDecisionPlan,
} from './core-write-decision-word.js';
import type { WorkerBarrierEntry } from './core-write-lifecycle.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import {
  type HostAuthorityWriteFamily,
  type HostTenureBinding,
  isHostAuthorityWriteFamily,
  requiresCurrentReadyTenure,
  resolveHostAuthorityWriteFamily,
} from './core-write-tenure.js';
import { type AbsoluteMonotonicDeadline, narrowDeadline } from './core-write-time.js';
import type { ControlPhysicalForecastFiles, CoreWriteOperationName } from './core-write-types.js';

// Built-in unforgeable intrinsic prototype getters captured once at module load (A8, A18).
const arrayBufferByteLengthGetter = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  'byteLength'
)!.get!;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const typedArrayBufferGetter = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'buffer')!.get!;
const typedArrayByteOffsetGetter = Object.getOwnPropertyDescriptor(
  typedArrayPrototype,
  'byteOffset'
)!.get!;
const typedArrayByteLengthGetter = Object.getOwnPropertyDescriptor(
  typedArrayPrototype,
  'byteLength'
)!.get!;
const FORBIDDEN_TYPED_ARRAY_OWN_PROPS: readonly string[] = [
  'buffer',
  'byteLength',
  'byteOffset',
  'length',
  'BYTES_PER_ELEMENT',
  'slice',
  'subarray',
  'set',
  'constructor',
  'valueOf',
  'toString',
  'toJSON',
];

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
 * Immutable public placeholder for copied binary buffers inside `FrozenCoreWriteCommand.payload` (A8, A15).
 * Preserves the exact original binary kind (`'arraybuffer' | 'uint8array'`). Actual private bytes live
 * out-of-band in `core-write-command.ts` and are extracted only via `projectFrozenCommandPayloadCopy`.
 */
export interface FrozenBytesSummary {
  readonly __frozenBytes: true;
  readonly binaryKind: 'arraybuffer' | 'uint8array';
  readonly byteLength: number;
  readonly sha256: string;
}

/**
 * Publicly exposed frozen payload projection mapping `ArrayBuffer | Uint8Array` to `FrozenBytesSummary`,
 * preserving readonly mapped fields on named interfaces and exact positions on tuples (A15, A19).
 */
export type FrozenPublicPayload<T> = T extends ArrayBuffer | Uint8Array
  ? FrozenBytesSummary
  : T extends (...args: never[]) => unknown
    ? T
    : T extends object
      ? { readonly [K in keyof T]: FrozenPublicPayload<T[K]> }
      : T;

/**
 * Immutable, deeply frozen plain-data command produced exclusively by `freezeCoreWriteCommand` (W1, D1-W1, A8, A11, A15).
 * Contains zero functions, accessors, proxies, `AbortSignal` instances, or mutable byte views.
 * Constructor identity is tracked in a Main-local `WeakSet` (not a copyable property).
 */
export interface FrozenCoreWriteCommand<
  Family extends CoreWriteFamily = CoreWriteFamily,
  Payload = unknown,
  Operation extends CoreWriteOperationName = CoreWriteOperationName,
> {
  readonly commandClass: 'write';
  readonly family: Family;
  readonly operation: Operation;
  /** Uniquely derived Host-authority predicate key from the real operation + subkind, or `null` for non-Host writes (A11). */
  readonly hostAuthorityFamily: HostAuthorityWriteFamily | null;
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
  /** Publicly inspectable frozen summary view (binary fields accurately typed as `FrozenBytesSummary`). */
  readonly payload: FrozenPublicPayload<Payload>;
}

/** Input accepted by the sole entry constructor `freezeCoreWriteCommand` (W1, D1-W1, A3, A8-A11, A14-A15). */
export interface FreezeCoreWriteCommandInput<
  Family extends CoreWriteFamily = CoreWriteFamily,
  Payload = unknown,
  Operation extends CoreWriteOperationName = CoreWriteOperationName,
> {
  readonly family: Family;
  /** Real `ControlWorkerCommand['operation']` from `control-store-worker-protocol.ts` (A11). */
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

/** Single cumulative budget shared across ALL metadata and payload in one command freeze (A9). */
interface FreezeBudgetCounters {
  keysVisited: number;
  bytesVisited: number;
}

/** Main-local constructor identity table; spread copies and structured clones are NOT members (A2, A8). */
const MINTED_FROZEN_COMMANDS = new WeakSet<object>();

/** Private owned deep payload (preserving `ArrayBuffer` vs `Uint8Array`) inaccessible via public properties (A8, A15). */
const PRIVATE_FROZEN_PAYLOADS = new WeakMap<object, unknown>();

function isPlainObjectPrototype(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function chargeBytes(
  counters: FreezeBudgetCounters,
  delta: number,
  caps: CoreWriteEntryCaps
): void {
  counters.bytesVisited += delta;
  if (counters.bytesVisited > caps.maxTotalBytes) {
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

interface ClonedPair {
  readonly privateValue: unknown;
  readonly publicValue: unknown;
}

/**
 * Copies a genuine `ArrayBuffer` using intrinsic prototype getters and byte-by-byte Uint8Array copy (never `ab.slice()`).
 * Rejects any custom own properties, accessors, methods, or subclasses on the `ArrayBuffer` (A8, A15).
 */
function copyGenuineArrayBuffer(
  value: ArrayBuffer,
  caps: CoreWriteEntryCaps,
  counters: FreezeBudgetCounters
): ClonedPair {
  if (Object.getPrototypeOf(value) !== ArrayBuffer.prototype || Reflect.ownKeys(value).length > 0) {
    throw new CoreWriteEntryError(
      'accessor_or_proxy',
      'Custom properties, accessors, or overridden methods on ArrayBuffer are refused at command entry.'
    );
  }
  const byteLength = arrayBufferByteLengthGetter.call(value) as number;
  if (byteLength > caps.maxByteLength) {
    throw new CoreWriteEntryError(
      'cap_exceeded',
      'ArrayBuffer exceeded maxByteLength before copy.'
    );
  }
  chargeBytes(counters, byteLength + 16, caps);
  const privateAb = new ArrayBuffer(byteLength);
  const dstView = new Uint8Array(privateAb);
  dstView.set(new Uint8Array(value, 0, byteLength));
  const summary: FrozenBytesSummary = Object.freeze({
    __frozenBytes: true,
    binaryKind: 'arraybuffer',
    byteLength,
    sha256: createHash('sha256').update(dstView).digest('hex'),
  });
  return { privateValue: privateAb, publicValue: summary };
}

/**
 * Copies a genuine `Uint8Array` (or Node `Buffer`) using intrinsic prototype getters without invoking user getters
 * or enumerating integer indices (A8, A15, A18).
 * Enforces single and total byte caps BEFORE allocating or copying, rejects overridden own fields/symbols in O(1)
 * without calling caller code, and rejects `SharedArrayBuffer` or tampered backing buffers.
 */
function copyGenuineUint8Array(
  value: Uint8Array,
  caps: CoreWriteEntryCaps,
  counters: FreezeBudgetCounters
): ClonedPair {
  const proto = Object.getPrototypeOf(value);
  if (proto !== Uint8Array.prototype && proto !== Buffer.prototype) {
    throw new CoreWriteEntryError(
      'accessor_or_proxy',
      'Subclassed Uint8Array views are refused at command entry.'
    );
  }
  const backingBuffer = typedArrayBufferGetter.call(value) as ArrayBufferLike;
  if (types.isSharedArrayBuffer(backingBuffer)) {
    throw new CoreWriteEntryError(
      'shared_mutable_body',
      'Shared mutable SharedArrayBuffer views are refused at command entry.'
    );
  }
  if (
    !types.isArrayBuffer(backingBuffer) ||
    Object.getPrototypeOf(backingBuffer) !== ArrayBuffer.prototype ||
    Reflect.ownKeys(backingBuffer).length > 0
  ) {
    throw new CoreWriteEntryError(
      'accessor_or_proxy',
      'Tampered backing ArrayBuffer is refused at command entry.'
    );
  }
  // A18: read length and offset from intrinsic getters and enforce caps BEFORE any copy or allocation.
  const byteOffset = typedArrayByteOffsetGetter.call(value) as number;
  const byteLength = typedArrayByteLengthGetter.call(value) as number;
  if (byteLength > caps.maxByteLength) {
    throw new CoreWriteEntryError('cap_exceeded', 'Uint8Array exceeded maxByteLength before copy.');
  }
  chargeBytes(counters, byteLength + 16, caps);
  // A18: O(1) refusal of custom symbols or overridden view fields without enumerating 0..byteLength-1 or invoking getters.
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new CoreWriteEntryError(
      'accessor_or_proxy',
      'Custom symbol properties on Uint8Array are refused at command entry.'
    );
  }
  for (const prop of FORBIDDEN_TYPED_ARRAY_OWN_PROPS) {
    if (Object.hasOwn(value, prop)) {
      throw new CoreWriteEntryError(
        'accessor_or_proxy',
        `Overridden property "${prop}" on Uint8Array is refused at command entry.`
      );
    }
  }
  const privateCopy = new Uint8Array(byteLength);
  privateCopy.set(new Uint8Array(backingBuffer, byteOffset, byteLength));
  const summary: FrozenBytesSummary = Object.freeze({
    __frozenBytes: true,
    binaryKind: 'uint8array',
    byteLength,
    sha256: createHash('sha256').update(privateCopy).digest('hex'),
  });
  return { privateValue: privateCopy, publicValue: summary };
}

function cloneAndFreezePlainValue(
  value: unknown,
  depth: number,
  caps: CoreWriteEntryCaps,
  counters: FreezeBudgetCounters,
  seen: Set<object>
): ClonedPair {
  if (depth > caps.maxDepth) {
    throw new CoreWriteEntryError(
      'cap_exceeded',
      `Command payload exceeded max depth ${caps.maxDepth}.`
    );
  }
  if (value === null || value === undefined || typeof value === 'boolean') {
    chargeBytes(counters, 4, caps);
    return { privateValue: value, publicValue: value };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new CoreWriteEntryError(
        'forbidden_value',
        'Non-finite numbers are refused at command entry.'
      );
    }
    chargeBytes(counters, 8, caps);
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
    chargeBytes(counters, byteLength + 4, caps);
    return { privateValue: value, publicValue: value };
  }
  if (typeof value === 'bigint') {
    const byteCost = 16 + Math.ceil(value.toString(16).length / 2);
    chargeBytes(counters, byteCost, caps);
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
  if (types.isSharedArrayBuffer(value)) {
    throw new CoreWriteEntryError(
      'shared_mutable_body',
      'SharedArrayBuffer is refused inside command payloads.'
    );
  }
  if (types.isArrayBuffer(value)) {
    return copyGenuineArrayBuffer(value, caps, counters);
  }
  if (ArrayBuffer.isView(value)) {
    if (!types.isUint8Array(value)) {
      throw new CoreWriteEntryError(
        'forbidden_value',
        `Unsupported typed-array view "${value.constructor.name}"; only Uint8Array and ArrayBuffer are accepted.`
      );
    }
    return copyGenuineUint8Array(value, caps, counters);
  }

  // Keep every visited container in `seen` for this traversal (no delete on exit) so cycles & DAG repeats are rejected (A9).
  if (seen.has(value)) {
    throw new CoreWriteEntryError(
      'shared_mutable_body',
      'Cyclic or repeated aliased object references are refused at command entry.'
    );
  }
  seen.add(value);

  if (Array.isArray(value)) {
    if (value.length > caps.maxArrayLength) {
      throw new CoreWriteEntryError('cap_exceeded', 'Array exceeded maxArrayLength before copy.');
    }
    chargeBytes(counters, 8 + value.length * 4, caps);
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
      const pair = cloneAndFreezePlainValue(
        desc ? desc.value : undefined,
        depth + 1,
        caps,
        counters,
        seen
      );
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
  counters.keysVisited += keys.length;
  if (counters.keysVisited > caps.maxKeys) {
    throw new CoreWriteEntryError('cap_exceeded', 'Command payload exceeded maxKeys before copy.');
  }
  chargeBytes(counters, 8, caps);
  for (const key of keys) {
    const keyBytes = Buffer.byteLength(key, 'utf8');
    if (keyBytes > caps.maxStringBytes) {
      throw new CoreWriteEntryError(
        'cap_exceeded',
        'Object key exceeded maxStringBytes before copy.'
      );
    }
    chargeBytes(counters, keyBytes + 8, caps);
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
    const pair = cloneAndFreezePlainValue(desc.value, depth + 1, caps, counters, seen);
    privOut[key] = pair.privateValue;
    pubOut[key] = pair.publicValue;
  }
  return { privateValue: Object.freeze(privOut), publicValue: Object.freeze(pubOut) };
}

/**
 * Collision-free, injective tagged encoding for canonical SHA-256 input digesting (A10, A15).
 * Every JS value domain (`null`, `undef`, `bool`, `num`, `bigint`, `str`, `arraybuffer`, `bytes`, `arr`, `obj`)
 * occupies a disjoint tagged tuple.
 */
function encodeCanonicalTaggedValue(value: unknown): unknown {
  if (value === null) return ['null'];
  if (value === undefined) return ['undef'];
  if (typeof value === 'boolean') return ['bool', value];
  if (typeof value === 'number') return ['num', Object.is(value, -0) ? '-0' : value];
  if (typeof value === 'bigint') return ['bigint', value.toString()];
  if (typeof value === 'string') return ['str', value];
  if (types.isArrayBuffer(value)) {
    return ['arraybuffer', Buffer.from(new Uint8Array(value)).toString('base64')];
  }
  if (types.isUint8Array(value)) {
    return ['bytes', Buffer.from(value).toString('base64')];
  }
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
  if (types.isArrayBuffer(value)) {
    const len = arrayBufferByteLengthGetter.call(value) as number;
    const copyAb = new ArrayBuffer(len);
    new Uint8Array(copyAb).set(new Uint8Array(value, 0, len));
    return copyAb;
  }
  if (types.isUint8Array(value)) {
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
 * Sole entry constructor that mints a `FrozenCoreWriteCommand` at the outermost public boundary (W1, D1-W1, A3, A8-A11, A14-A15).
 * - Validates outer input descriptors and reads each metadata field strictly once (no double-read getters).
 * - Enforces ONE cumulative pre-copy budget across ALL metadata (`family`, `operation`, `owner`, `originalKey`, `deadline`, `continuation`, `expectedTenure`) and `payload` (A9).
 * - Projects immutable metadata structs by value so reusing a frozen `deadline` or `originalKey` as `parentDeadline`/`parentOriginalKey` is allowed while payload cycles/DAG repeats remain refused (A14).
 * - Preserves `ArrayBuffer` vs `Uint8Array` in private copies without invoking user `.slice`/getters so `transferList` works cleanly (A8, A15).
 * - Uniquely derives `hostAuthorityFamily` from real `Q` `operation` + `payload` subkind and enforces mandatory `HostTenureBinding` for `current-ready-and-connection` operations (incl. first empty Sync) (A11).
 */
export function freezeCoreWriteCommand<
  Family extends CoreWriteFamily,
  Payload,
  Operation extends CoreWriteOperationName = CoreWriteOperationName,
>(
  input: FreezeCoreWriteCommandInput<Family, Payload, Operation>
): FrozenCoreWriteCommand<Family, Payload, Operation> {
  const outer = assertPlainOuterObject(input, 'FreezeCoreWriteCommandInput');

  const rawLiveControl = readOwnDataField(outer, 'liveControl');
  if (rawLiveControl !== undefined) {
    assertPlainOuterObject(rawLiveControl, 'liveControl');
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
  // A9: ONE cumulative budget shared by ALL metadata + operation/family + payload.
  const counters: FreezeBudgetCounters = { keysVisited: 0, bytesVisited: 0 };

  const familyBytes = Buffer.byteLength(rawFamily, 'utf8');
  if (familyBytes > caps.maxStringBytes) {
    throw new CoreWriteEntryError('cap_exceeded', 'Command family exceeded maxStringBytes.');
  }
  chargeBytes(counters, familyBytes + 4, caps);

  const opBytes = Buffer.byteLength(rawOperation, 'utf8');
  if (opBytes > caps.maxStringBytes) {
    throw new CoreWriteEntryError('cap_exceeded', 'Command operation exceeded maxStringBytes.');
  }
  chargeBytes(counters, opBytes + 4 + 8, caps);

  // A14: each immutable metadata value gets its own cycle-detection Set so reusing a frozen deadline/originalKey succeeds while still charging into `counters`.
  const deadlineObj = cloneAndFreezePlainValue(rawDeadline, 0, caps, counters, new Set())
    .privateValue as AbsoluteMonotonicDeadline;
  const continuation =
    rawContinuation === undefined || rawContinuation === null
      ? null
      : (cloneAndFreezePlainValue(rawContinuation, 0, caps, counters, new Set())
          .privateValue as OriginalSlotContinuation);

  // A3: narrow effective deadline against parentDeadline so a follow-up can never reset its budget.
  // Live deadline and abort admission checks live solely in `core-write-entry.ts`.
  const effectiveDeadline = continuation
    ? narrowDeadline(continuation.parentDeadline, deadlineObj)
    : deadlineObj;

  const owner = cloneAndFreezePlainValue(rawOwner, 0, caps, counters, new Set())
    .privateValue as CoreWriteOwnerRef;
  const originalKey = cloneAndFreezePlainValue(rawOriginalKey, 0, caps, counters, new Set())
    .privateValue as CoreWriteOriginalKey;
  const expectedTenure =
    rawExpectedTenure === undefined || rawExpectedTenure === null
      ? null
      : (cloneAndFreezePlainValue(rawExpectedTenure, 0, caps, counters, new Set())
          .privateValue as HostTenureBinding);

  // Payload keeps ONE `seen` set for its entire traversal (blocking cycles and aliased DAG repeats) while sharing `counters` (A9, A14).
  const payloadPair = cloneAndFreezePlainValue(rawPayload, 0, caps, counters, new Set());

  // A11: derive the canonical Host-authority predicate key from the REAL `operation` + `payload` subkind.
  const payloadObj =
    payloadPair.privateValue !== null &&
    typeof payloadPair.privateValue === 'object' &&
    !Array.isArray(payloadPair.privateValue)
      ? (payloadPair.privateValue as Record<string, unknown>)
      : null;
  const hostAuthorityFamily: HostAuthorityWriteFamily | null =
    resolveHostAuthorityWriteFamily({
      operation: rawOperation,
      input: payloadObj?.input,
      mutation: payloadObj?.mutation,
    }) ?? (isHostAuthorityWriteFamily(rawOperation) ? rawOperation : null);

  if (hostAuthorityFamily !== null && requiresCurrentReadyTenure(hostAuthorityFamily)) {
    if (expectedTenure === null) {
      throw new CoreWriteEntryError(
        'missing_tenure',
        `Host-authority operation "${hostAuthorityFamily}" requires an authenticated HostTenureBinding.`
      );
    }
    validateHostTenureBinding(expectedTenure);
  } else if (expectedTenure !== null) {
    validateHostTenureBinding(expectedTenure);
  }

  const inputDigest = computeCanonicalOperationDigest({
    operation: rawOperation,
    databaseKey: owner.databaseKey,
    originalKey,
    payload: payloadPair.privateValue,
  });

  const stagePlan = rawStagePlan ?? null;
  const decisionCell =
    rawDecisionCell ?? (stagePlan ? stagePlan.stages[0]!.cell : createCommandDecisionCell());

  const frozen = Object.freeze({
    commandClass: 'write' as const,
    family: rawFamily as Family,
    operation: rawOperation as Operation,
    hostAuthorityFamily,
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
    payload: payloadPair.publicValue as FrozenPublicPayload<Payload>,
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
 * Extracts a fresh copy of the private owned payload (preserving genuine transferable `ArrayBuffer` and `Uint8Array`
 * instances) exclusively for a `FrozenCoreWriteCommand` minted on Main (A8, A15).
 * Mutating the returned copy never affects the command's stored private bytes.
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

/**
 * Strips per-call generated IDs, random trace/span IDs, and wall-clock timestamps from an
 * `image-intent` journal JSON payload so two identical caller requests hash identically (R1, R2,
 * ruling 4a step 1). Returns the raw string unchanged if it is not valid JSON.
 */
function normalizeImageIntentJsonForDigest(intentJson: unknown): unknown {
  if (typeof intentJson !== 'string') return intentJson;
  try {
    const parsed = JSON.parse(intentJson) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return intentJson;
    }
    const intent = parsed as Record<string, unknown>;
    const execution =
      intent.execution !== null &&
      typeof intent.execution === 'object' &&
      !Array.isArray(intent.execution)
        ? (intent.execution as Record<string, unknown>)
        : null;
    const executionRef =
      execution &&
      execution.ref !== null &&
      typeof execution.ref === 'object' &&
      !Array.isArray(execution.ref)
        ? (execution.ref as Record<string, unknown>)
        : null;
    const control =
      intent.control !== null &&
      typeof intent.control === 'object' &&
      !Array.isArray(intent.control)
        ? (intent.control as Record<string, unknown>)
        : null;
    const normalizedExecution = execution
      ? (() => {
          const { exclusionRefs: _ex, span: _es, ref: _ref, ...restExecution } = execution;
          return {
            ...restExecution,
            ...(executionRef
              ? {
                  ref: (() => {
                    const { executionId: _eid, ...restRef } = executionRef;
                    return restRef;
                  })(),
                }
              : {}),
          };
        })()
      : intent.execution;
    const normalizedControl = control
      ? (() => {
          const { invocationId: _iid, deadlineUnixNano: _dl, ...restControl } = control;
          return restControl;
        })()
      : intent.control;
    const { stepId: _sid, span: _sp, ...restIntent } = intent;
    return {
      ...restIntent,
      execution: normalizedExecution,
      control: normalizedControl,
    };
  } catch {
    return intentJson;
  }
}

/**
 * Normalizes a frozen command payload for the single canonical semantic input digest (R2):
 * excludes non-semantic per-call/per-open values (`nanoHostOwnerIdentity`, `observedAt`,
 * `processWitness`, and generated `image-intent` execution/step/invocation/span/deadline fields)
 * so identical logical repeats produce the exact same deciding digest (RA14, RA15, RB09, RB10, RB26).
 */
function normalizePayloadForSemanticDigest(operation: string, payload: unknown): unknown {
  if (
    operation === 'core-journal' &&
    payload !== null &&
    typeof payload === 'object' &&
    !Array.isArray(payload)
  ) {
    const { nanoHostOwnerIdentity: _ownerIdentity, ...baseRecord } = payload as Record<
      string,
      unknown
    >;
    const input = baseRecord.input;
    if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
      const inputRec = input as Record<string, unknown>;
      if (inputRec.kind === 'host-desired-objects') {
        const mutation = inputRec.mutation;
        if (mutation !== null && typeof mutation === 'object' && !Array.isArray(mutation)) {
          const mutRec = mutation as Record<string, unknown>;
          if ('observedAt' in mutRec) {
            const { observedAt: _wallTime, ...semanticMutation } = mutRec;
            return {
              ...baseRecord,
              input: {
                ...inputRec,
                mutation: semanticMutation,
              },
            };
          }
        }
      } else if (inputRec.kind === 'image-intent') {
        const { processWitness: _witness, intentJson, ...restInput } = inputRec;
        return {
          ...baseRecord,
          input: {
            ...restInput,
            intent: normalizeImageIntentJsonForDigest(intentJson),
          },
        };
      }
    }
    return 'nanoHostOwnerIdentity' in (payload as Record<string, unknown>) ? baseRecord : payload;
  }
  return payload;
}

/**
 * Single canonical semantic input digester shared across all write entries, replays, and W8
 * readback (R2, RA14, RA15, RB09, RB10, RB26). Never hashes wall-clock send time, retry count,
 * deadline, connection occurrence, or attempt ID.
 */
export function computeCanonicalOperationDigest(input: {
  readonly operation: string;
  readonly databaseKey: string;
  readonly originalKey: CoreWriteOriginalKey;
  readonly payload: unknown;
}): string {
  return sha256CanonicalJson(
    encodeCanonicalTaggedValue({
      operation: input.operation,
      databaseKey: input.databaseKey,
      originalKey: input.originalKey,
      payload: normalizePayloadForSemanticDigest(input.operation, input.payload),
    })
  );
}

/**
 * Copies and freezes any caller-supplied plain data record synchronously at entry before any `await`
 * (A-P1, D9, D13, D14, D17). Refuses proxies, functions, non-plain prototypes, and accessors without
 * executing any getter.
 */
export function freezePlainEntryValue<T>(value: T, capsOverride?: Partial<CoreWriteEntryCaps>): T {
  const caps = resolveValidatedCaps(capsOverride);
  const counters: FreezeBudgetCounters = { keysVisited: 0, bytesVisited: 0 };
  return cloneAndFreezePlainValue(value, 0, caps, counters, new Set()).privateValue as T;
}

/** Frozen live-control + business call options snapshot produced synchronously before any `await` (R1, R2). */
export interface FrozenCoreWriteCallOptions {
  readonly signal?: AbortSignal | undefined;
  readonly deadline?: AbsoluteMonotonicDeadline | undefined;
  readonly originalKey?: CoreWriteOriginalKey | undefined;
  readonly expectedTenure?: HostTenureBinding | null | undefined;
}

const ALLOWED_CALL_OPTION_KEYS = new Set<PropertyKey>([
  'signal',
  'deadline',
  'originalKey',
  'expectedTenure',
]);

/**
 * Synchronously validates own data descriptors on caller `options` (refusing accessors and
 * forbidden internal control fields without invoking getters) and copies + freezes every plain
 * metadata field (`deadline`, `originalKey`, `expectedTenure`) before the first `await` (R1, R2).
 */
export function freezeCallOptions<T extends FrozenCoreWriteCallOptions | undefined>(
  rawOptions: T,
  capsOverride?: Partial<CoreWriteEntryCaps>
): T {
  if (rawOptions === undefined) return undefined as T;
  const outer = assertPlainOuterObject(rawOptions, 'CoreWriteCallOptions');
  const caps = resolveValidatedCaps(capsOverride);
  const counters: FreezeBudgetCounters = { keysVisited: 0, bytesVisited: 0 };

  // Validate every own property descriptor and key allowlist up front so no getter or leaked
  // internal control field (decisionCell, stagePlan, stagePermit, onFinalAck, etc.) can enter.
  for (const key of Reflect.ownKeys(outer)) {
    const desc = Object.getOwnPropertyDescriptor(outer, key);
    if (!desc || 'get' in desc || 'set' in desc || !('value' in desc)) {
      throw new CoreWriteEntryError(
        'accessor_or_proxy',
        `Call options property "${String(key)}" must be a plain data property.`
      );
    }
    if (!ALLOWED_CALL_OPTION_KEYS.has(key)) {
      throw new CoreWriteEntryError(
        'forbidden_value',
        `Call options property "${String(key)}" is forbidden on the public call surface.`
      );
    }
  }

  const signal = readOwnDataField(outer, 'signal') as AbortSignal | undefined;
  const rawDeadline = readOwnDataField(outer, 'deadline');
  const rawOriginalKey = readOwnDataField(outer, 'originalKey');
  const rawExpectedTenure = readOwnDataField(outer, 'expectedTenure');

  const deadline =
    rawDeadline === undefined
      ? undefined
      : (cloneAndFreezePlainValue(rawDeadline, 0, caps, counters, new Set())
          .privateValue as AbsoluteMonotonicDeadline);
  if (deadline !== undefined) {
    if (
      typeof deadline.deadlineMs !== 'number' ||
      !Number.isFinite(deadline.deadlineMs) ||
      typeof deadline.originBudgetMs !== 'number' ||
      !Number.isFinite(deadline.originBudgetMs) ||
      deadline.originBudgetMs < 0
    ) {
      throw new CoreWriteEntryError('forbidden_value', 'Call options deadline is invalid.');
    }
  }

  const originalKey =
    rawOriginalKey === undefined
      ? undefined
      : (cloneAndFreezePlainValue(rawOriginalKey, 0, caps, counters, new Set())
          .privateValue as CoreWriteOriginalKey);

  const expectedTenure =
    rawExpectedTenure === undefined
      ? undefined
      : rawExpectedTenure === null
        ? null
        : (cloneAndFreezePlainValue(rawExpectedTenure, 0, caps, counters, new Set())
            .privateValue as HostTenureBinding);

  return Object.freeze({
    ...(signal !== undefined ? { signal } : {}),
    ...(deadline !== undefined ? { deadline } : {}),
    ...(originalKey !== undefined ? { originalKey } : {}),
    ...(expectedTenure !== undefined ? { expectedTenure } : {}),
  }) as T;
}

/**
 * Synchronously copies and freezes a `WorkerBarrierEntry` before any `await` (A-P1, A3, D9, D17).
 * Keeps `decisionCell` as the live `DecisionCellRef` while copying every data field (`pauseTokenId`,
 * `rootScope`, `deadline`, `openInput`, `input`, etc.) via own-data-descriptor plain-data copy.
 */
export function freezeBarrierEntry<Entry extends WorkerBarrierEntry>(
  rawBarrier: Entry,
  capsOverride?: Partial<CoreWriteEntryCaps>
): Entry {
  const outer = assertPlainOuterObject(rawBarrier, 'WorkerBarrierEntry');
  const caps = resolveValidatedCaps(capsOverride);
  const counters: FreezeBudgetCounters = { keysVisited: 0, bytesVisited: 0 };
  const result: Record<string, unknown> = Object.create(null);

  for (const key of Reflect.ownKeys(outer)) {
    if (typeof key === 'symbol') {
      throw new CoreWriteEntryError(
        'forbidden_value',
        'Symbol keys are forbidden on WorkerBarrierEntry.'
      );
    }
    const desc = Object.getOwnPropertyDescriptor(outer, key);
    if (!desc || 'get' in desc || 'set' in desc || !('value' in desc)) {
      throw new CoreWriteEntryError(
        'accessor_or_proxy',
        `Barrier property "${key}" must be a plain data property.`
      );
    }
    if (key === 'decisionCell') {
      result[key] = desc.value;
    } else if (desc.value !== undefined) {
      result[key] = cloneAndFreezePlainValue(desc.value, 0, caps, counters, new Set()).privateValue;
    }
  }
  return Object.freeze(result) as unknown as Entry;
}

/** Alias matching the static entry-copy vocabulary for barrier inputs. */
export const freezeBarrierInput = freezeBarrierEntry;

const LIVE_HANDLE_METHOD_NAMES = new Set<string>([
  'close',
  'dispose',
  'destroy',
  'write',
  'read',
  'submitWrite',
  'publish',
  'emit',
  'send',
  'open',
  'transitionRuntimeTarget',
  'applySync',
  'readSnapshot',
  'awaitPublished',
  'revokeSessionSynchronously',
  'readTarget',
]);

function isLiveRuntimeHandlePlainObject(value: Record<PropertyKey, unknown>): boolean {
  let fnCount = 0;
  for (const key of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || 'get' in desc || 'set' in desc || !('value' in desc)) {
      return false;
    }
    const v = desc.value;
    if (key === 'sqlite' && v !== null && typeof v === 'object') return true;
    if (key === 'inFlightReads' && v instanceof Set) return true;
    if (key === 'hold' && v !== null && typeof v === 'object') return true;
    if (key === 'binding' && v !== null && typeof v === 'object') return true;
    if (key === 'buffer' && typeof v === 'object' && v !== null && types.isSharedArrayBuffer(v)) {
      return true;
    }
    if (typeof v === 'function') {
      fnCount += 1;
      if (fnCount >= 2 || (typeof key === 'string' && LIVE_HANDLE_METHOD_NAMES.has(key))) {
        return true;
      }
    }
  }
  return false;
}

function freezeEntryInner(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (types.isProxy(value)) {
    throw new CoreWriteEntryError('accessor_or_proxy', 'Entry input must not be a Proxy.');
  }
  if (isFrozenCoreWriteCommand(value)) return value;
  if (seen.has(value)) return seen.get(value);

  if (Array.isArray(value)) {
    const out: unknown[] = new Array(value.length);
    seen.set(value, out);
    for (let i = 0; i < value.length; i += 1) {
      if (!Object.hasOwn(value, i)) continue;
      const desc = Object.getOwnPropertyDescriptor(value, i);
      if (!desc || 'get' in desc || 'set' in desc || !('value' in desc)) {
        throw new CoreWriteEntryError(
          'accessor_or_proxy',
          `Entry array element [${i}] must be a plain data property.`
        );
      }
      out[i] = freezeEntryInner(desc.value, seen);
    }
    return Object.freeze(out);
  }

  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    if (types.isUint8Array(value)) {
      if (types.isSharedArrayBuffer(value.buffer)) {
        throw new CoreWriteEntryError(
          'forbidden_value',
          'SharedArrayBuffer-backed byte views are forbidden in entry payloads.'
        );
      }
      const copied = Buffer.isBuffer(value)
        ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
        : new Uint8Array(value);
      return Buffer.isBuffer(value) ? Buffer.from(copied) : copied;
    }
    if (types.isArrayBuffer(value)) {
      return value.slice(0);
    }
    if (
      value instanceof AbortSignal ||
      types.isSharedArrayBuffer(value) ||
      value instanceof Error ||
      value instanceof RegExp ||
      value instanceof URL ||
      value instanceof Date ||
      value instanceof Map ||
      value instanceof Set ||
      value instanceof Promise ||
      (typeof MessagePort !== 'undefined' && value instanceof MessagePort)
    ) {
      return value instanceof Date ? new Date(value.getTime()) : value;
    }
    // Reject arbitrary non-plain class instances (and any prototype accessors) without reading getters (R2 / RA01).
    throw new CoreWriteEntryError(
      'accessor_or_proxy',
      'Entry input must be plain data; non-plain class instances are forbidden.'
    );
  }

  const record = value as Record<PropertyKey, unknown>;
  if (isLiveRuntimeHandlePlainObject(record)) {
    return value;
  }

  const copy: Record<PropertyKey, unknown> = proto === null ? Object.create(null) : {};
  seen.set(value, copy);
  for (const key of Reflect.ownKeys(record)) {
    const desc = Object.getOwnPropertyDescriptor(record, key);
    if (!desc || 'get' in desc || 'set' in desc || !('value' in desc)) {
      throw new CoreWriteEntryError(
        'accessor_or_proxy',
        `Entry property "${String(key)}" must be a plain data property.`
      );
    }
    if (!desc.enumerable) continue;
    copy[key] = freezeEntryInner(desc.value, seen);
  }
  return Object.freeze(copy);
}

/**
 * Synchronously copies and deeply freezes caller-supplied plain data structures at public entry
 * before any `await`, refusing Proxies and accessors without executing getters while preserving
 * non-plain instances and live runtime handles (A-P1, Static Rule A1).
 */
export function freezeEntry<T>(value: T): T {
  return freezeEntryInner(value, new WeakMap<object, unknown>()) as T;
}
