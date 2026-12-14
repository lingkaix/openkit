import { types } from 'node:util';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  type CoreWriteCommitStageKind,
  createCommandDecisionCell,
  type DecisionCellRef,
} from './core-write-decision-word.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import type { HostTenureBinding } from './core-write-tenure.js';
import {
  type AbsoluteMonotonicDeadline,
  hasRemainingTime,
  nowMonotonicMs,
} from './core-write-time.js';

const FROZEN_COMMAND_BRAND: unique symbol = Symbol('openkit.coreWrite.frozenCommand');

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

/** Pre-copy size and structure bounds enforced before allocating or copying caller data (D1-W1). */
export interface CoreWriteEntryCaps {
  readonly maxDepth: number;
  readonly maxKeys: number;
  readonly maxArrayLength: number;
  readonly maxStringBytes: number;
  readonly maxByteLength: number;
  readonly maxTotalBytes: number;
}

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
  | 'forbidden_value'
  | 'shared_mutable_body'
  | 'accessor_or_proxy'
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
 * Original-slot continuation metadata for dependent follow-up steps (W2).
 * Carries the parent's absolute deadline and explicit committed dependency; never implies authorization from ACK.
 */
export interface OriginalSlotContinuation {
  readonly parentCommandId: string;
  readonly parentOriginalKey: CoreWriteOriginalKey;
  readonly dependsOnStage: CoreWriteCommitStageKind;
  readonly dependsOnRevision?: number | undefined;
  readonly parentDeadline: AbsoluteMonotonicDeadline;
  readonly slotKind: 'forecast' | 'return' | 'followup-submission';
}

/**
 * Immutable, deeply frozen plain-data command produced exclusively by `freezeCoreWriteCommand` (W1, D1-W1, D1-W11).
 * Contains zero functions, accessors, proxies, `AbortSignal` instances, or shared mutable byte views.
 */
export interface FrozenCoreWriteCommand<
  Family extends CoreWriteFamily = CoreWriteFamily,
  Payload = unknown,
> {
  readonly [FROZEN_COMMAND_BRAND]: true;
  readonly commandClass: 'write';
  readonly family: Family;
  readonly commandId: string;
  readonly databaseKey: string;
  readonly owner: CoreWriteOwnerRef;
  readonly originalKey: CoreWriteOriginalKey;
  readonly inputDigest: string;
  readonly expectedTenure: HostTenureBinding | null;
  readonly deadline: AbsoluteMonotonicDeadline;
  readonly decisionCell: DecisionCellRef;
  readonly continuation: OriginalSlotContinuation | null;
  readonly payload: Readonly<Payload>;
}

/** Input accepted by the sole entry constructor `freezeCoreWriteCommand` (W1, D1-W1). */
export interface FreezeCoreWriteCommandInput<
  Family extends CoreWriteFamily = CoreWriteFamily,
  Payload = unknown,
> {
  readonly family: Family;
  readonly commandId: string;
  readonly owner: CoreWriteOwnerRef;
  readonly originalKey: CoreWriteOriginalKey;
  readonly expectedTenure?: HostTenureBinding | null | undefined;
  readonly deadline: AbsoluteMonotonicDeadline;
  readonly decisionCell?: DecisionCellRef | undefined;
  readonly continuation?: OriginalSlotContinuation | null | undefined;
  readonly payload: Payload;
  readonly caps?: Partial<CoreWriteEntryCaps> | undefined;
  /** Optional live signal checked before entry; never stored on the frozen command. */
  readonly liveControl?: CoreWriteLiveControl | undefined;
}

interface FreezeBudgetState {
  keysVisited: number;
  bytesVisited: number;
  readonly seen: Set<object>;
}

function isPlainObjectPrototype(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertNotSharedBuffer(buffer: ArrayBufferLike): void {
  if (typeof SharedArrayBuffer !== 'undefined' && buffer instanceof SharedArrayBuffer) {
    throw new CoreWriteEntryError(
      'shared_mutable_body',
      'Shared mutable ArrayBuffer/SharedArrayBuffer views are refused at command entry.'
    );
  }
}

function cloneAndFreezePlainValue(
  value: unknown,
  depth: number,
  caps: CoreWriteEntryCaps,
  state: FreezeBudgetState
): unknown {
  if (depth > caps.maxDepth) {
    throw new CoreWriteEntryError(
      'cap_exceeded',
      `Command payload exceeded max depth ${caps.maxDepth}.`
    );
  }
  if (value === null || value === undefined || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new CoreWriteEntryError(
        'forbidden_value',
        'Non-finite numbers are refused at command entry.'
      );
    }
    state.bytesVisited += 8;
    if (state.bytesVisited > caps.maxTotalBytes) {
      throw new CoreWriteEntryError('cap_exceeded', 'Command payload exceeded maxTotalBytes.');
    }
    return value;
  }
  if (typeof value === 'string') {
    const byteLength = Buffer.byteLength(value, 'utf8');
    if (byteLength > caps.maxStringBytes) {
      throw new CoreWriteEntryError(
        'cap_exceeded',
        'String field exceeded maxStringBytes before copy.'
      );
    }
    state.bytesVisited += byteLength;
    if (state.bytesVisited > caps.maxTotalBytes) {
      throw new CoreWriteEntryError('cap_exceeded', 'Command payload exceeded maxTotalBytes.');
    }
    return value;
  }
  if (typeof value === 'bigint') {
    state.bytesVisited += 16;
    if (state.bytesVisited > caps.maxTotalBytes) {
      throw new CoreWriteEntryError('cap_exceeded', 'Command payload exceeded maxTotalBytes.');
    }
    return value;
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

  // Reject SharedArrayBuffer directly or as backing store of any view.
  if (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) {
    throw new CoreWriteEntryError(
      'shared_mutable_body',
      'SharedArrayBuffer is refused inside command payloads.'
    );
  }
  if (value instanceof ArrayBuffer) {
    if (value.byteLength > caps.maxByteLength) {
      throw new CoreWriteEntryError(
        'cap_exceeded',
        'ArrayBuffer exceeded maxByteLength before copy.'
      );
    }
    state.bytesVisited += value.byteLength;
    if (state.bytesVisited > caps.maxTotalBytes) {
      throw new CoreWriteEntryError('cap_exceeded', 'Command payload exceeded maxTotalBytes.');
    }
    return new Uint8Array(value.slice(0));
  }
  if (ArrayBuffer.isView(value)) {
    assertNotSharedBuffer(value.buffer);
    if (value.byteLength > caps.maxByteLength) {
      throw new CoreWriteEntryError(
        'cap_exceeded',
        'Byte view exceeded maxByteLength before copy.'
      );
    }
    state.bytesVisited += value.byteLength;
    if (state.bytesVisited > caps.maxTotalBytes) {
      throw new CoreWriteEntryError('cap_exceeded', 'Command payload exceeded maxTotalBytes.');
    }
    const copy = new Uint8Array(value.byteLength);
    copy.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    return copy;
  }
  if (state.seen.has(value)) {
    throw new CoreWriteEntryError(
      'forbidden_value',
      'Cyclic or aliased shared references are refused.'
    );
  }
  state.seen.add(value);

  if (Array.isArray(value)) {
    if (value.length > caps.maxArrayLength) {
      throw new CoreWriteEntryError('cap_exceeded', 'Array exceeded maxArrayLength before copy.');
    }
    const out: unknown[] = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const desc = Object.getOwnPropertyDescriptor(value, i);
      if (desc && (desc.get !== undefined || desc.set !== undefined)) {
        throw new CoreWriteEntryError(
          'accessor_or_proxy',
          'Getter/setter accessors on arrays are refused at command entry.'
        );
      }
      out[i] = cloneAndFreezePlainValue(desc ? desc.value : undefined, depth + 1, caps, state);
    }
    state.seen.delete(value);
    return Object.freeze(out);
  }

  if (!isPlainObjectPrototype(value)) {
    throw new CoreWriteEntryError(
      'forbidden_value',
      'Non-plain class instances, AbortSignals, Maps, Sets, and Dates are refused at command entry.'
    );
  }

  const keys = Object.keys(value);
  state.keysVisited += keys.length;
  if (state.keysVisited > caps.maxKeys) {
    throw new CoreWriteEntryError('cap_exceeded', 'Command payload exceeded maxKeys before copy.');
  }
  const out: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || desc.get !== undefined || desc.set !== undefined) {
      throw new CoreWriteEntryError(
        'accessor_or_proxy',
        `Accessor property "${key}" is refused at command entry.`
      );
    }
    out[key] = cloneAndFreezePlainValue(desc.value, depth + 1, caps, state);
  }
  state.seen.delete(value);
  return Object.freeze(out);
}

function digestNormalizedValue(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return { __bytesBase64: Buffer.from(value).toString('base64') };
  }
  if (typeof value === 'bigint') {
    return { __bigint: value.toString() };
  }
  if (Array.isArray(value)) {
    return value.map((item) => digestNormalizedValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>)) {
      out[key] = digestNormalizedValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/**
 * Sole entry constructor that mints a `FrozenCoreWriteCommand` at the outermost public boundary (W1, D1-W1, D1-W11).
 * Enforces size/type caps before copying, refuses accessors/functions/shared mutable buffers, computes the canonical
 * `inputDigest`, binds original key / owner / tenure / deadline / decision cell, and keeps `AbortSignal` separate.
 */
export function freezeCoreWriteCommand<Family extends CoreWriteFamily, Payload>(
  input: FreezeCoreWriteCommandInput<Family, Payload>
): FrozenCoreWriteCommand<Family, Payload> {
  if (input.liveControl?.signal?.aborted) {
    throw new CoreWriteEntryError(
      'aborted_before_entry',
      'Command signal was already aborted at entry.'
    );
  }
  if (!hasRemainingTime(input.deadline, nowMonotonicMs())) {
    throw new CoreWriteEntryError('expired_before_entry', 'Command deadline expired before entry.');
  }
  const caps: CoreWriteEntryCaps = {
    ...DEFAULT_CORE_WRITE_ENTRY_CAPS,
    ...(input.caps ?? {}),
  };
  const state: FreezeBudgetState = { keysVisited: 0, bytesVisited: 0, seen: new Set() };
  const owner = cloneAndFreezePlainValue(input.owner, 0, caps, state) as CoreWriteOwnerRef;
  const originalKey = cloneAndFreezePlainValue(
    input.originalKey,
    0,
    caps,
    state
  ) as CoreWriteOriginalKey;
  const expectedTenure =
    input.expectedTenure === undefined || input.expectedTenure === null
      ? null
      : (cloneAndFreezePlainValue(input.expectedTenure, 0, caps, state) as HostTenureBinding);
  const continuation =
    input.continuation === undefined || input.continuation === null
      ? null
      : (cloneAndFreezePlainValue(input.continuation, 0, caps, state) as OriginalSlotContinuation);
  const payload = cloneAndFreezePlainValue(input.payload, 0, caps, state) as Readonly<Payload>;

  const inputDigest = sha256CanonicalJson({
    family: input.family,
    databaseKey: owner.databaseKey,
    originalKey,
    expectedTenure,
    payload: digestNormalizedValue(payload),
  });
  const decisionCell = input.decisionCell ?? createCommandDecisionCell();

  return Object.freeze({
    [FROZEN_COMMAND_BRAND]: true as const,
    commandClass: 'write' as const,
    family: input.family,
    commandId: String(input.commandId),
    databaseKey: owner.databaseKey,
    owner,
    originalKey,
    inputDigest,
    expectedTenure,
    deadline: Object.freeze({
      deadlineMs: input.deadline.deadlineMs,
      originBudgetMs: input.deadline.originBudgetMs,
    }),
    decisionCell,
    continuation,
    payload,
  });
}

/** Runtime brand check verifying a command was minted through `freezeCoreWriteCommand`. */
export function isFrozenCoreWriteCommand(value: unknown): value is FrozenCoreWriteCommand {
  return (
    value !== null &&
    typeof value === 'object' &&
    FROZEN_COMMAND_BRAND in value &&
    (value as Record<symbol, unknown>)[FROZEN_COMMAND_BRAND] === true
  );
}
