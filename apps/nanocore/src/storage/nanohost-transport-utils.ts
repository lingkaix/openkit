import { Buffer } from 'node:buffer';
import { types } from 'node:util';
import type { HostObjectStatus } from '@openkit/worker-protocol';
import type { ControlCoreJournalInput } from './core-journal-codecs.js';
import type {
  CommandFinalAck,
  CoreWriteClassifiedOutcome,
  CoreWriteOriginalKey,
} from './core-write-outcomes.js';
import type { AbsoluteMonotonicDeadline } from './core-write-time.js';

/** Close occurrence descriptor used to form canonical NanoHost close occurrence keys. */
export type CloseOccurrence =
  | {
      readonly form: 'session-close' | 'disconnected' | 'session-fence';
      readonly targetId: string;
      readonly generation: number;
      readonly id: string;
    }
  | {
      readonly form: 'close-disconnected' | 'close-allocated';
      readonly targetId: string;
      readonly generation?: number | null | undefined;
      readonly id: string;
    };

/** Builds the canonical allocation occurrence key for one NanoHost transport connection. */
export function formatAllocationOccurrenceKey(
  targetId: string,
  id: string,
  generation?: number
): string {
  return generation === undefined
    ? `allocate:${targetId}:${id}`
    : `allocate:${targetId}:${generation}:${id}`;
}

/** Builds the canonical close occurrence key for one NanoHost transport connection. */
export function formatCloseOccurrenceKey(occurrence: CloseOccurrence): string {
  switch (occurrence.form) {
    case 'session-close':
      return `session-close:${occurrence.targetId}:${occurrence.generation}:${occurrence.id}`;
    case 'disconnected':
      return `close-disconnected:${occurrence.targetId}:${occurrence.generation}:${occurrence.id}`;
    case 'session-fence':
      return `session-close:fence:${occurrence.targetId}:${occurrence.generation}:${occurrence.id}`;
    case 'close-disconnected':
    case 'close-allocated':
      return `${occurrence.form}:${formatAllocationOccurrenceKey(
        occurrence.targetId,
        occurrence.id,
        occurrence.generation ?? undefined
      )}`;
  }
}

/** Authenticated 7-tuple tenure binding for one ready NanoHost transport connection. */
export interface HostTenureBinding {
  readonly targetId: string;
  readonly deploymentId: string;
  readonly identityId: string;
  readonly physicalEpoch: string;
  readonly connectionGeneration: number;
  readonly connectionId: string;
  readonly receiptStoreId: string;
}

/** Both authenticated close entries covered by the per-target publication barrier. */
export type TargetCloseEntryKind = 'session-close' | 'close-disconnected';

/** Exact close identity pinned while an external close waits on target publication. */
export interface ExactCloseIdentity {
  readonly originalOccurrenceKey: string;
  readonly closedGeneration: number;
  readonly observedAuthorityGeneration: number | null;
  readonly entry: TargetCloseEntryKind;
}

/** Stages tracked inside one per-target publication barrier. */
export type TargetPublicationStage =
  | 'allocating'
  | 'ready-committing'
  | 'closing'
  | 'recovery-closing'
  | 'published'
  | 'lost';

/** Opaque token held exclusively by the transition owner. */
export interface TargetPublicationToken {
  readonly targetId: string;
  readonly originalOccurrenceKey: string;
  readonly stage: TargetPublicationStage;
}

/** Diagnostic instrumentation recorded across close entries and target transitions. */
export interface TargetPublicationDiagnostic {
  readonly owner: string;
  readonly originalKey: string;
  readonly stage: TargetPublicationStage;
  readonly firstFailedCheck: string | null;
  readonly waitReason: string | null;
  readonly posted: boolean;
}

/** Outcome returned to a dependent caller awaiting target publication within its own deadline. */
export type TargetPublicationWaitResult =
  | { readonly state: 'published'; readonly publishedGeneration: number }
  | {
      readonly state: 'recovery-required';
      readonly originalOccurrenceKey: string;
      readonly reason: string;
    }
  | { readonly state: 'caller-expired'; readonly waitReason: string }
  | { readonly state: 'caller-aborted'; readonly waitReason: string };

/** Per-target publication barrier and synchronous session invalidation contract. */
export interface TargetPublicationBarrier {
  beginPublication(
    targetId: string,
    originalOccurrenceKey: string,
    stage: Exclude<TargetPublicationStage, 'published' | 'lost'>
  ): TargetPublicationToken;
  completePublication(token: TargetPublicationToken, publishedGeneration: number): void;
  markPublicationLost(token: TargetPublicationToken, reason: string): void;
  awaitPublished(
    targetId: string,
    deadline: AbsoluteMonotonicDeadline,
    signal?: AbortSignal
  ): Promise<TargetPublicationWaitResult>;
  revokeSessionSynchronously(
    binding: Pick<HostTenureBinding, 'targetId' | 'connectionId' | 'connectionGeneration'>,
    closeIdentity: ExactCloseIdentity
  ): void;
  isOriginalConnectionCurrent(expected: HostTenureBinding): boolean;
  bindActiveConnectionObserver?(observer: (binding: HostTenureBinding) => void): void;
  listActiveConnections?(): readonly HostTenureBinding[];
}

let defaultRevokeConnectionCommands: ((connectionId: string) => number) | null = null;

/** Registers the connection-command revocation callback without creating cross-module cycles. */
export function registerDefaultRevokeConnectionCommands(
  revoke: (connectionId: string) => number
): void {
  defaultRevokeConnectionCommands = revoke;
}

/** Returns the registered connection-command revocation callback, if any. */
export function getDefaultRevokeConnectionCommands(): ((connectionId: string) => number) | null {
  return defaultRevokeConnectionCommands;
}

/** Owning database scope identity carried on an admitted NanoHost owner binding. */
export interface NanoHostOpeningRef {
  readonly kind: 'server' | 'workspace' | 'nanohost' | 'app' | 'communication' | 'vault';
  readonly ownerId: string;
  readonly databaseKey: string;
  readonly openingGeneration: number;
}

/** Acknowledgement fields inspected by Hosts after a classified submission. */
export type NanoHostSubmitAck = CommandFinalAck & {
  readonly exactReplay?: boolean | undefined;
  readonly replyNotRetained?: boolean | undefined;
};

/** Classified submission outcome consumed by Hosts transport and desired-object routes. */
export type NanoHostSubmitResult<Result> =
  | {
      readonly ok: true;
      readonly writeDisposition:
        | 'committed'
        | 'exact-replay'
        | 'audit-only-committed'
        | 'no-write-verified';
      readonly ack: NanoHostSubmitAck;
      readonly value: Result;
    }
  | {
      readonly ok: false;
      readonly ack: NanoHostSubmitAck | null;
      readonly outcome: CoreWriteClassifiedOutcome;
    };

/** Minimal off-Main client contract consumed by Hosts object exchange and transport dispatch. */
export interface NanoHostClientPort {
  readonly reconciler: {
    readbackByOriginalKey(input: {
      readonly databaseKey: string;
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly deadline?: AbsoluteMonotonicDeadline | undefined;
      readonly signal?: AbortSignal | undefined;
    }): Promise<unknown>;
  };
  coreJournalClassified(
    database: string,
    input: Extract<ControlCoreJournalInput, { kind: 'host-desired-objects' }>,
    options?: {
      readonly signal?: AbortSignal | undefined;
      readonly deadline?: AbsoluteMonotonicDeadline | undefined;
      readonly expectedTenure?: HostTenureBinding | null | undefined;
      readonly originalKey?: CoreWriteOriginalKey | undefined;
    },
    context?: {
      readonly authenticatedCapabilityHash?: string | undefined;
      readonly nanoHostOwnerIdentity?: string | undefined;
      readonly observedAt?: string | undefined;
      readonly processWitness?: string | undefined;
    }
  ): Promise<{
    readonly result: NanoHostSubmitResult<{
      readonly status: 'ok';
      readonly operation: 'core-journal';
      readonly result: string | null;
    }>;
    readonly inputDigest: string;
  }>;
  pumpNativeHandoffOutbox(input: {
    readonly databaseKey: string;
    readonly targetId: string;
    readonly objectId: string;
    readonly handoffKind: 'image-prepared' | 'sandbox-runtime';
  }): Promise<string | null>;
  readHostCensus(input: {
    readonly databaseKey: string;
    readonly targetId: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<{
    readonly targetId: string;
    readonly lastSync: {
      readonly epoch: string | null;
      readonly generation: number | null;
      readonly seq: number | null;
      readonly digest: string | null;
    };
    readonly untrackedObjects: readonly HostObjectStatus[];
  } | null>;
  revokeConnectionCommands?(connectionId: string): number;
}

export type NanoHostSnapshotQuery = `nanohost.${string}`;

/** One read off Main. An unavailable owner is never an absence. */
export type NanoHostSnapshotResult =
  | { readonly state: 'value'; readonly value: unknown }
  | { readonly state: 'proved-absent' }
  | { readonly state: 'unavailable'; readonly reason: string }
  | { readonly state: 'failed-verification'; readonly reason: string };

/** Structural owner binding consumed by Hosts transport, observations, and desired-object exchange. */
export interface NanoHostAdmittedOwnerPort {
  readonly coreOpening: NanoHostOpeningRef;
  readonly nanoHostOpening: NanoHostOpeningRef;
  readonly client: NanoHostClientPort;
  readonly publicationBarrier: TargetPublicationBarrier;
  subscribeCoreCommits?(onCommit: () => void): () => void;
  readNanoHostSnapshot(
    queryName: NanoHostSnapshotQuery,
    params: unknown,
    deadline: AbsoluteMonotonicDeadline,
    signal?: AbortSignal
  ): Promise<NanoHostSnapshotResult>;
  submitTargetClose(input: {
    readonly targetId: string;
    readonly closeIdentity: ExactCloseIdentity;
    readonly expectedTenure: HostTenureBinding | null;
    readonly deadline: AbsoluteMonotonicDeadline;
    readonly liveControl?: { readonly signal?: AbortSignal | undefined } | undefined;
  }): Promise<
    NanoHostSubmitResult<{
      readonly status: 'ok';
      readonly operation: 'nanohost-owner';
      readonly result: unknown;
    }>
  >;
}

const classifiedWriteInputDigests = new WeakMap<object, string>();

/** Associates the exact deciding command `inputDigest` with a classified write error. */
export function attachClassifiedWriteInputDigest(error: object, inputDigest: string): void {
  if (typeof inputDigest === 'string' && inputDigest.length > 0) {
    classifiedWriteInputDigests.set(error, inputDigest);
  }
}

/** Reads the deciding command `inputDigest` associated with a classified write error. */
export function readClassifiedWriteInputDigest(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  return classifiedWriteInputDigests.get(error) ?? '';
}

/** Exact persisted `control_execution_steps.state` domain values shared by image-intent admission. */
export const CORE_IMAGE_INTENT_STEP_STATES = [
  'intent',
  'completed',
  'failed',
  'unknown',
  'cancelled',
] as const;

export type CoreImageIntentStepState = (typeof CORE_IMAGE_INTENT_STEP_STATES)[number];

/** Type guard verifying a persisted `control_execution_steps.state` matches the closed domain. */
export function isCoreImageIntentStepState(value: unknown): value is CoreImageIntentStepState {
  return (
    typeof value === 'string' &&
    (CORE_IMAGE_INTENT_STEP_STATES as readonly string[]).includes(value)
  );
}

/** Typed admission result decided atomically inside the storage worker for `image-intent`. */
export interface CoreImageIntentAdmissionResult {
  readonly admission: 'fresh' | 'replay';
  readonly stepState: CoreImageIntentStepState;
  readonly invocationJson: string;
}

/** Validates and narrows one serialized `CoreImageIntentAdmissionResult` JSON object. */
export function parseCoreImageIntentAdmissionResult(
  raw: unknown
): CoreImageIntentAdmissionResult | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (Object.keys(record).length !== 3) return null;
  const { admission, stepState, invocationJson } = record;
  if (admission !== 'fresh' && admission !== 'replay') return null;
  if (!isCoreImageIntentStepState(stepState)) return null;
  if (typeof invocationJson !== 'string' || invocationJson.length === 0) return null;
  return { admission, stepState, invocationJson };
}

/** Pre-copy size and structure bounds enforced before copying caller entry data. */
export interface CoreWriteEntryCaps {
  readonly maxDepth: number;
  readonly maxKeys: number;
  readonly maxArrayLength: number;
  readonly maxStringBytes: number;
  readonly maxByteLength: number;
  readonly maxTotalBytes: number;
}

/** System ceiling for pre-copy entry caps; caller overrides may only tighten these bounds. */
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

/** Typed synchronous refusal thrown before any copy or await on invalid entry data. */
export class CoreWriteEntryError extends Error {
  constructor(
    readonly code: CoreWriteEntryErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'CoreWriteEntryError';
  }
}

/** Frozen live-control and call-options snapshot produced synchronously before any `await`. */
export interface FrozenCoreWriteCallOptions {
  readonly signal?: AbortSignal | undefined;
  readonly deadline?: AbsoluteMonotonicDeadline | undefined;
  readonly originalKey?: CoreWriteOriginalKey | undefined;
  readonly expectedTenure?: HostTenureBinding | null | undefined;
}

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
const signalAbortedGetter = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;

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

const ALLOWED_CALL_OPTION_KEYS = new Set<PropertyKey>([
  'signal',
  'deadline',
  'originalKey',
  'expectedTenure',
]);

interface FreezeBudgetCounters {
  keysVisited: number;
  bytesVisited: number;
}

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
    throw new CoreWriteEntryError('cap_exceeded', 'Command body exceeded maxTotalBytes.');
  }
}

function readOwnDataField(container: Record<string, unknown>, key: string): unknown {
  if (!Object.hasOwn(container, key)) return undefined;
  const desc = Object.getOwnPropertyDescriptor(container, key);
  if (!desc || desc.get !== undefined || desc.set !== undefined) {
    throw new CoreWriteEntryError(
      'accessor_or_proxy',
      `Accessor property "${key}" is refused at entry.`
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
      throw new CoreWriteEntryError('forbidden_value', `Symbol key on ${label} is refused.`);
    }
    const desc = Object.getOwnPropertyDescriptor(record, key);
    if (!desc || desc.get !== undefined || desc.set !== undefined) {
      throw new CoreWriteEntryError(
        'accessor_or_proxy',
        `Accessor property "${key}" on ${label} is refused.`
      );
    }
  }
  return record;
}

function resolveValidatedCaps(rawCaps: unknown): CoreWriteEntryCaps {
  if (rawCaps === undefined) return DEFAULT_CORE_WRITE_ENTRY_CAPS;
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

function copyGenuineArrayBuffer(
  value: ArrayBuffer,
  caps: CoreWriteEntryCaps,
  counters: FreezeBudgetCounters
): ArrayBuffer {
  if (Object.getPrototypeOf(value) !== ArrayBuffer.prototype || Reflect.ownKeys(value).length > 0) {
    throw new CoreWriteEntryError(
      'accessor_or_proxy',
      'Custom properties or overridden methods on ArrayBuffer are refused at entry.'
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
  new Uint8Array(privateAb).set(new Uint8Array(value, 0, byteLength));
  return privateAb;
}

function copyGenuineUint8Array(
  value: Uint8Array,
  caps: CoreWriteEntryCaps,
  counters: FreezeBudgetCounters
): Uint8Array {
  const proto = Object.getPrototypeOf(value);
  if (proto !== Uint8Array.prototype && proto !== Buffer.prototype) {
    throw new CoreWriteEntryError(
      'accessor_or_proxy',
      'Subclassed Uint8Array views are refused at entry.'
    );
  }
  const backingBuffer = typedArrayBufferGetter.call(value) as ArrayBufferLike;
  if (types.isSharedArrayBuffer(backingBuffer)) {
    throw new CoreWriteEntryError(
      'shared_mutable_body',
      'Shared mutable SharedArrayBuffer views are refused at entry.'
    );
  }
  if (
    !types.isArrayBuffer(backingBuffer) ||
    Object.getPrototypeOf(backingBuffer) !== ArrayBuffer.prototype ||
    Reflect.ownKeys(backingBuffer).length > 0
  ) {
    throw new CoreWriteEntryError(
      'accessor_or_proxy',
      'Invalid backing ArrayBuffer is refused at entry.'
    );
  }
  const byteOffset = typedArrayByteOffsetGetter.call(value) as number;
  const byteLength = typedArrayByteLengthGetter.call(value) as number;
  if (byteLength > caps.maxByteLength) {
    throw new CoreWriteEntryError('cap_exceeded', 'Uint8Array exceeded maxByteLength before copy.');
  }
  chargeBytes(counters, byteLength + 16, caps);
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new CoreWriteEntryError(
      'accessor_or_proxy',
      'Custom symbol properties on Uint8Array are refused at entry.'
    );
  }
  for (const prop of FORBIDDEN_TYPED_ARRAY_OWN_PROPS) {
    if (Object.hasOwn(value, prop)) {
      throw new CoreWriteEntryError(
        'accessor_or_proxy',
        `Overridden property "${prop}" on Uint8Array is refused at entry.`
      );
    }
  }
  const privateCopy = new Uint8Array(byteLength);
  privateCopy.set(new Uint8Array(backingBuffer, byteOffset, byteLength));
  return privateCopy;
}

function cloneAndFreezePlainValue(
  value: unknown,
  depth: number,
  caps: CoreWriteEntryCaps,
  counters: FreezeBudgetCounters,
  seen: Set<object>
): unknown {
  if (depth > caps.maxDepth) {
    throw new CoreWriteEntryError('cap_exceeded', `Entry exceeded max depth ${caps.maxDepth}.`);
  }
  if (value === null || value === undefined || typeof value === 'boolean') {
    chargeBytes(counters, 4, caps);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new CoreWriteEntryError('forbidden_value', 'Non-finite numbers are refused at entry.');
    }
    chargeBytes(counters, 8, caps);
    return value;
  }
  if (typeof value === 'string') {
    const byteLength = Buffer.byteLength(value, 'utf8');
    if (byteLength > caps.maxStringBytes) {
      throw new CoreWriteEntryError('cap_exceeded', 'String field exceeded maxStringBytes.');
    }
    chargeBytes(counters, byteLength + 4, caps);
    return value;
  }
  if (typeof value === 'bigint') {
    chargeBytes(counters, 16 + Math.ceil(value.toString(16).length / 2), caps);
    return value;
  }
  if (typeof value === 'function' || typeof value === 'symbol') {
    throw new CoreWriteEntryError(
      'forbidden_value',
      `Values of type ${typeof value} are forbidden in frozen entry data.`
    );
  }
  if (typeof value !== 'object') {
    throw new CoreWriteEntryError('forbidden_value', 'Unsupported value in entry data.');
  }
  if (types.isProxy(value)) {
    throw new CoreWriteEntryError('accessor_or_proxy', 'Proxy objects are refused at entry.');
  }
  if (types.isSharedArrayBuffer(value)) {
    throw new CoreWriteEntryError(
      'shared_mutable_body',
      'SharedArrayBuffer is refused inside entry data.'
    );
  }
  if (types.isArrayBuffer(value)) {
    return copyGenuineArrayBuffer(value, caps, counters);
  }
  if (ArrayBuffer.isView(value)) {
    if (!types.isUint8Array(value)) {
      throw new CoreWriteEntryError(
        'forbidden_value',
        'Unsupported typed-array view; only Uint8Array and ArrayBuffer are accepted.'
      );
    }
    return copyGenuineUint8Array(value, caps, counters);
  }
  if (seen.has(value)) {
    throw new CoreWriteEntryError(
      'shared_mutable_body',
      'Cyclic or repeated aliased object references are refused at entry.'
    );
  }
  seen.add(value);

  if (Array.isArray(value)) {
    if (value.length > caps.maxArrayLength) {
      throw new CoreWriteEntryError('cap_exceeded', 'Array exceeded maxArrayLength before copy.');
    }
    chargeBytes(counters, 8 + value.length * 4, caps);
    const out: unknown[] = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const desc = Object.getOwnPropertyDescriptor(value, i);
      if (desc && (desc.get !== undefined || desc.set !== undefined)) {
        throw new CoreWriteEntryError(
          'accessor_or_proxy',
          'Getter/setter accessors on arrays are refused at entry.'
        );
      }
      out[i] = cloneAndFreezePlainValue(
        desc ? desc.value : undefined,
        depth + 1,
        caps,
        counters,
        seen
      );
    }
    return Object.freeze(out);
  }

  if (!isPlainObjectPrototype(value)) {
    throw new CoreWriteEntryError(
      'forbidden_value',
      'Non-plain class instances, AbortSignals, Maps, Sets, and Dates are refused at entry.'
    );
  }

  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.some((key) => typeof key === 'symbol')) {
    throw new CoreWriteEntryError('forbidden_value', 'Symbol properties are forbidden.');
  }
  const keys = Object.keys(value);
  counters.keysVisited += keys.length;
  if (counters.keysVisited > caps.maxKeys) {
    throw new CoreWriteEntryError('cap_exceeded', 'Entry exceeded maxKeys before copy.');
  }
  chargeBytes(counters, 8, caps);
  for (const key of keys) {
    const keyBytes = Buffer.byteLength(key, 'utf8');
    if (keyBytes > caps.maxStringBytes) {
      throw new CoreWriteEntryError('cap_exceeded', 'Object key exceeded maxStringBytes.');
    }
    chargeBytes(counters, keyBytes + 8, caps);
  }

  const out: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || desc.get !== undefined || desc.set !== undefined) {
      throw new CoreWriteEntryError(
        'accessor_or_proxy',
        `Accessor property "${key}" is refused at entry.`
      );
    }
    out[key] = cloneAndFreezePlainValue(desc.value, depth + 1, caps, counters, seen);
  }
  return Object.freeze(out);
}

function entrySignal(value: unknown): AbortSignal | undefined {
  if (value === undefined) return undefined;
  if (
    value !== null &&
    typeof value === 'object' &&
    !types.isProxy(value) &&
    Object.getPrototypeOf(value) === AbortSignal.prototype &&
    !Object.hasOwn(value, 'aborted') &&
    !Object.hasOwn(value, 'reason') &&
    Reflect.ownKeys(value).every((key) => 'value' in Object.getOwnPropertyDescriptor(value, key)!)
  ) {
    try {
      signalAbortedGetter.call(value);
      return AbortSignal.any([value as AbortSignal]);
    } catch {
      // Forged signal falls through to invalid input refusal.
    }
  }
  throw new CoreWriteEntryError('forbidden_value', 'An entry signal must be an AbortSignal.');
}

/** Copies and freezes caller-supplied plain data synchronously before any `await`. */
export function freezePlainEntryValue<T>(value: T, capsOverride?: Partial<CoreWriteEntryCaps>): T {
  const caps = resolveValidatedCaps(capsOverride);
  const counters: FreezeBudgetCounters = { keysVisited: 0, bytesVisited: 0 };
  return cloneAndFreezePlainValue(value, 0, caps, counters, new Set()) as T;
}

/** Synchronously validates own data descriptors on caller options and freezes plain metadata. */
export function freezeCallOptions<T extends FrozenCoreWriteCallOptions | undefined>(
  rawOptions: T,
  capsOverride?: Partial<CoreWriteEntryCaps>
): T {
  if (rawOptions === undefined) return undefined as T;
  const outer = assertPlainOuterObject(rawOptions, 'CoreWriteCallOptions');
  const caps = resolveValidatedCaps(capsOverride);
  const counters: FreezeBudgetCounters = { keysVisited: 0, bytesVisited: 0 };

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

  const signal = entrySignal(readOwnDataField(outer, 'signal'));
  const rawDeadline = readOwnDataField(outer, 'deadline');
  const rawOriginalKey = readOwnDataField(outer, 'originalKey');
  const rawExpectedTenure = readOwnDataField(outer, 'expectedTenure');

  const deadline =
    rawDeadline === undefined
      ? undefined
      : (cloneAndFreezePlainValue(
          rawDeadline,
          0,
          caps,
          counters,
          new Set()
        ) as AbsoluteMonotonicDeadline);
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
      : (cloneAndFreezePlainValue(
          rawOriginalKey,
          0,
          caps,
          counters,
          new Set()
        ) as CoreWriteOriginalKey);

  const expectedTenure =
    rawExpectedTenure === undefined
      ? undefined
      : rawExpectedTenure === null
        ? null
        : (cloneAndFreezePlainValue(
            rawExpectedTenure,
            0,
            caps,
            counters,
            new Set()
          ) as HostTenureBinding);

  return Object.freeze({
    ...(signal !== undefined ? { signal } : {}),
    ...(deadline !== undefined ? { deadline } : {}),
    ...(originalKey !== undefined ? { originalKey } : {}),
    ...(expectedTenure !== undefined ? { expectedTenure } : {}),
  }) as T;
}

function freezeEntryInner(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return value;
  if (types.isProxy(value)) {
    throw new CoreWriteEntryError('accessor_or_proxy', 'Entry input must not be a Proxy.');
  }
  if (typeof value === 'function') return value;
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
      if (proto !== Uint8Array.prototype && proto !== Buffer.prototype) {
        throw new CoreWriteEntryError(
          'accessor_or_proxy',
          'Subclassed Uint8Array views are refused at entry.'
        );
      }
      if (Object.getOwnPropertySymbols(value).length > 0) {
        throw new CoreWriteEntryError(
          'accessor_or_proxy',
          'Custom symbol properties on Uint8Array are refused at entry.'
        );
      }
      for (const prop of FORBIDDEN_TYPED_ARRAY_OWN_PROPS) {
        if (Object.hasOwn(value, prop)) {
          throw new CoreWriteEntryError(
            'accessor_or_proxy',
            `Overridden property "${prop}" on Uint8Array is refused at entry.`
          );
        }
      }
      const backingBuffer = typedArrayBufferGetter.call(value) as ArrayBufferLike;
      if (types.isSharedArrayBuffer(backingBuffer)) {
        throw new CoreWriteEntryError(
          'forbidden_value',
          'SharedArrayBuffer-backed byte views are forbidden at entry.'
        );
      }
      if (
        !types.isArrayBuffer(backingBuffer) ||
        Object.getPrototypeOf(backingBuffer) !== ArrayBuffer.prototype ||
        Reflect.ownKeys(backingBuffer).length > 0
      ) {
        throw new CoreWriteEntryError(
          'accessor_or_proxy',
          'Invalid backing ArrayBuffer is refused at entry.'
        );
      }
      const byteOffset = typedArrayByteOffsetGetter.call(value) as number;
      const byteLength = typedArrayByteLengthGetter.call(value) as number;
      const copy = new Uint8Array(byteLength);
      copy.set(new Uint8Array(backingBuffer, byteOffset, byteLength));
      return Buffer.isBuffer(value)
        ? Buffer.from(copy.buffer, copy.byteOffset, copy.byteLength)
        : copy;
    }
    if (types.isArrayBuffer(value)) {
      if (proto !== ArrayBuffer.prototype || Reflect.ownKeys(value).length > 0) {
        throw new CoreWriteEntryError(
          'accessor_or_proxy',
          'Invalid ArrayBuffer is refused at entry.'
        );
      }
      const byteLength = arrayBufferByteLengthGetter.call(value) as number;
      const copy = new Uint8Array(byteLength);
      copy.set(new Uint8Array(value, 0, byteLength));
      return copy.buffer;
    }
    if (types.isDate(value)) return new Date(Date.prototype.getTime.call(value));
    if (proto === AbortSignal.prototype) return entrySignal(value);
    if (types.isSharedArrayBuffer(value)) return value;
    throw new CoreWriteEntryError(
      'accessor_or_proxy',
      'Entry input must be plain data; non-plain class instances are forbidden.'
    );
  }

  const record = value as Record<PropertyKey, unknown>;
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
    Object.defineProperty(copy, key, {
      value: freezeEntryInner(desc.value, seen),
      enumerable: true,
    });
  }
  return Object.freeze(copy);
}

/** Synchronously copies and freezes caller-supplied plain structures at public entry before any `await`. */
export function freezeEntry<T>(value: T): T {
  return freezeEntryInner(value, new WeakMap<object, unknown>()) as T;
}

/** Keeps the original HTTP/2 session identity for physical admission while freezing plain facts. */
export function freezeTransportAdmission<T extends { readonly physicalConnection: object | null }>(
  input: T
): T {
  const outer = assertPlainOuterObject(input, 'Transport admission');
  const connection = readOwnDataField(outer, 'physicalConnection');
  if (connection !== null && (typeof connection !== 'object' || types.isProxy(connection))) {
    throw new CoreWriteEntryError('accessor_or_proxy', 'Invalid physical connection.');
  }
  const { physicalConnection: _connection, ...facts } = input;
  return Object.freeze({ ...freezeEntry(facts), physicalConnection: connection }) as T;
}
