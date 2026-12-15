import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { canonicalJsonText, compareCodeUnits } from '@openkit/protocol';
import { z } from 'zod';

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
