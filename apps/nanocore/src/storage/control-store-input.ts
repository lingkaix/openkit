import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { types } from 'node:util';
import { isMainThread } from 'node:worker_threads';
import {
  AutomationIdSchema,
  canonicalJsonText,
  compareCodeUnits,
  type Item,
  ItemIdSchema,
  UserIdSchema,
  WorkOwnerSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import type { UserDb } from './db.js';
import { userDbPath } from './fs-layout.js';

export { McpToolDefinitionSchema as WorkerCapabilityMcpToolSchema } from '@openkit/config-schema/mcp-credentials';

type PresentFacts<T> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};

/** Projects validated wire facts to exact optional owner inputs; null and nested JSON remain unchanged. */
export function presentControlFacts<const T extends object>(input: T): PresentFacts<T> {
  return Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== undefined)
  ) as PresentFacts<T>;
}

/** One complete scalar in the existing request-owned UTF-8 binary carrier. */
export const ControlScalarTextSchema = z
  .object({
    byteLength: z.number().int().nonnegative().safe(),
    digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  })
  .strict();
/** Closed scalar framing; it carries no field selector or executable binding. */
export type ControlScalarText = z.infer<typeof ControlScalarTextSchema>;

/** Computes exact framing after shared binary capacity admission, without allocating a payload buffer. */
export function frameControlScalarText(text: string): ControlScalarText {
  if (!(text as string & { isWellFormed(): boolean }).isWellFormed())
    throw new TypeError('Native scalar text has no exact UTF-8 representation.');
  return {
    byteLength: Buffer.byteLength(text),
    digest: `sha256:${createHash('sha256').update(text).digest('hex')}`,
  };
}

/** Verifies the complete transferred scalar before SQL; BOM is content and malformed UTF-8 refuses. */
export function readControlScalarText(span: ControlScalarText, content?: ArrayBuffer): string {
  if (!(content instanceof ArrayBuffer) || content.byteLength !== span.byteLength)
    throw new TypeError('Native scalar binary length is inconsistent.');
  const bytes = new Uint8Array(content);
  if (`sha256:${createHash('sha256').update(bytes).digest('hex')}` !== span.digest)
    throw new TypeError('Native scalar binary digest is inconsistent.');
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

/**
 * Canonicalizes one value for stable hashing without storing raw command input.
 *
 * @param value Value to canonicalize.
 * @returns Stable JSON text.
 */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value ?? null);
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(',')}]`;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => compareCodeUnits(left, right));

  return `{${entries
    .map(([key, entryValue]) => `${JSON.stringify(key)}:${stableJson(entryValue)}`)
    .join(',')}}`;
}

/**
 * Hashes command input for idempotency conflict detection.
 *
 * @param input Canonical command input.
 * @returns SHA-256-prefixed input hash.
 */
export function commandInputHash(input: unknown): string {
  return `sha256:${createHash('sha256').update(stableJson(input)).digest('hex')}`;
}

export const workerCollectionLossKind = 'output-not-collected-sandbox-cleaned-first' as const;
export const workerCollectionOperations = [
  'worker.collect.publication',
  'worker.collect.transcript',
  'worker.collect.capture',
] as const;
const lossSchema = z.strictObject({
  kind: z.literal(workerCollectionLossKind),
  operation: z.enum(workerCollectionOperations),
  fenceRef: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  coverDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
});
export type WorkerCollectionLoss = z.output<typeof lossSchema>;
export type WorkerCollectionOperation = WorkerCollectionLoss['operation'];

export function encodeWorkerCollectionLoss(value: WorkerCollectionLoss): string {
  return `${workerCollectionLossKind}:${canonicalJsonText(lossSchema.parse(value))}`;
}

/** Only a local loss proof has this projection. It never asserts bytes or a collect result. */
export function readWorkerCollectionLoss(refs: readonly string[]): WorkerCollectionLoss | null {
  const prefix = `${workerCollectionLossKind}:`;
  if (refs.length !== 1 || !refs[0]!.startsWith(prefix)) return null;
  try {
    const loss = lossSchema.parse(JSON.parse(refs[0]!.slice(prefix.length)));
    return encodeWorkerCollectionLoss(loss) === refs[0] ? loss : null;
  } catch {
    return null;
  }
}

/** A close replay compares the original placement and Native observation across Core phase changes. */
export function hashNanoHostRecoveryObservation({
  lease,
  session,
  proof,
}: {
  readonly lease: {
    readonly grant: unknown;
    readonly attempt: {
      readonly queueEntryId: unknown;
      readonly workspaceId: unknown;
      readonly threadId: unknown;
      readonly launchId: unknown;
      readonly createdAt: unknown;
    };
  };
  readonly session: unknown;
  readonly proof: unknown;
}): string {
  const { queueEntryId, workspaceId, threadId, launchId, createdAt } = lease.attempt;
  return commandInputHash({
    grant: lease.grant,
    queueEntryId,
    workspaceId,
    threadId,
    launchId,
    createdAt,
    session,
    proof,
  });
}

/**
 * Produces an un-aliased tree for internal FsStore turn-publication tuples so non-cyclic shared
 * plain references meet the single R2 copy contract (`core-write-command.ts:544`), while leaving
 * proxies, accessors, cycles, and non-plain values untouched so R2 still refuses them identically (P2).
 */
export function dealiasPlainTurnInput<T>(value: T): T {
  const budget = { nodes: 0 };
  const visit = (current: unknown, depth: number, ancestors: Set<object>): unknown => {
    if (current === null || typeof current !== 'object') return current;
    if (depth > 32 || budget.nodes > 8_192) return current;
    if (types.isProxy(current) || ancestors.has(current)) return current;
    if (Array.isArray(current)) {
      budget.nodes += 1;
      ancestors.add(current);
      const out = new Array<unknown>(current.length);
      try {
        for (let i = 0; i < current.length; i += 1) {
          const desc = Object.getOwnPropertyDescriptor(current, i);
          if (desc && (desc.get !== undefined || desc.set !== undefined)) return current;
          out[i] = desc ? visit(desc.value, depth + 1, ancestors) : undefined;
        }
      } finally {
        ancestors.delete(current);
      }
      return out;
    }
    const proto = Object.getPrototypeOf(current);
    if (proto !== Object.prototype && proto !== null) return current;
    budget.nodes += 1;
    ancestors.add(current);
    const out: Record<string, unknown> = proto === null ? Object.create(null) : {};
    try {
      for (const key of Object.keys(current)) {
        const desc = Object.getOwnPropertyDescriptor(current, key);
        if (!desc || desc.get !== undefined || desc.set !== undefined) return current;
        out[key] = visit(desc.value, depth + 1, ancestors);
      }
    } finally {
      ancestors.delete(current);
    }
    return out;
  };
  return visit(value, 0, new Set()) as T;
}

/** Carries an existing Store validation refusal, never a native SQL or filesystem diagnostic. */
export class ControlItemAppendError extends Error {}

/** Fixed retained actor accountability fields, stripping unknown descriptive additions. */
const RetainedActorIdentitySchema = z.union([
  z.object({ kind: z.literal('user'), id: UserIdSchema }),
  z.object({
    kind: z.enum(['agent', 'integration', 'system']),
    id: z.string().min(1),
    responsibleUserId: UserIdSchema.nullable(),
  }),
  z.object({
    kind: z.literal('automation'),
    id: AutomationIdSchema,
    responsibleUserId: UserIdSchema.nullable(),
  }),
]);

/**
 * Rejects a valid revision that rewrites immutable human attribution.
 *
 * @param previousRecord Previous canonical Item revision.
 * @param nextRecord Proposed later revision for the same Item.
 * @throws Error when owner, actor, responsible user, or command causation changes.
 */
export function assertImmutableItemAttribution(previousRecord: Item, nextRecord: Item): void {
  const previous = previousRecord;
  const next = nextRecord;
  ItemIdSchema.parse(previous.id);
  ItemIdSchema.parse(next.id);
  const previousOwner = WorkOwnerSchema.parse(previous.owner);
  const nextOwner = WorkOwnerSchema.parse(next.owner);
  const actorChanged =
    ((previous.type === 'user-message' && next.type === 'user-message') ||
      (previous.type === 'approval-decision' && next.type === 'approval-decision') ||
      (previous.type === 'user-input-response' && next.type === 'user-input-response')) &&
    JSON.stringify(RetainedActorIdentitySchema.parse(previous.actor)) !==
      JSON.stringify(RetainedActorIdentitySchema.parse(next.actor));
  const responsibleUserChanged =
    previous.type === 'user-input-request' &&
    next.type === 'user-input-request' &&
    previous.responsibleUserId !== next.responsibleUserId;
  const causationChanged =
    ((previous.type === 'approval-decision' && next.type === 'approval-decision') ||
      (previous.type === 'user-input-response' && next.type === 'user-input-response')) &&
    previous.causationId !== next.causationId;

  const ownerChanged =
    previousOwner.kind !== nextOwner.kind ||
    (previousOwner.kind === 'workspace' &&
      nextOwner.kind === 'workspace' &&
      previousOwner.workspaceId !== nextOwner.workspaceId);
  if (
    ownerChanged ||
    actorChanged ||
    responsibleUserChanged ||
    causationChanged ||
    previous.ingress !== next.ingress
  ) {
    throw new Error(`Item attribution cannot change: ${next.id}.`);
  }
}

/** Checks the existing User physical binding without introducing a retained product owner. */
export function nativeUserDatabasePath(db: UserDb): string {
  if (db.scope !== 'user' || !UserIdSchema.safeParse(db.userId).success)
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  const path = userDbPath(db.dataRoot, db.userId);
  if (resolve(db.sqlite.name) !== path)
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  return path;
}

// Prepared values are native-local capabilities, not trusted descriptors supplied over transport.
export const preparedControlEntryPayloads = new WeakMap<object, unknown>();

/** Reads only an actual native-prepared payload so dependent SQL owners can validate its exact tuple before writing. */
export function readPreparedControlEntry(entry: object): unknown {
  if (isMainThread || !preparedControlEntryPayloads.has(entry))
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  return preparedControlEntryPayloads.get(entry);
}
