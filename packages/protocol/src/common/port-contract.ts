import { z } from 'zod';
import { WorkOwnerSchema } from '../models/work-owner.js';

/**
 * Closed set of the 20 OpenKit Core module owners agreed in M2 §0.
 * Identifies the deciding or reporting owner on refusals, holds, and read-back keys.
 */
export const MODULE_OWNERS = [
  'contracts',
  'files',
  'database',
  'identity',
  'policy',
  'history',
  'hosts',
  'execution',
  'workspace',
  'vault',
  'gateway',
  'channels',
  'supply',
  'knowledge',
  'light-apps',
  'environment-provider',
  'nanohost-node-link',
  'harness-adapter',
  'worker-shim',
  'entry',
] as const;

/** Schema validating one of the 20 M2 Core module owners. */
export const ModuleOwnerSchema = z.enum(MODULE_OWNERS);

/** Closed identifier of one of the 20 OpenKit Core module owners. */
export type ModuleOwner = z.infer<typeof ModuleOwnerSchema>;

/**
 * Physical storage scope extending `WorkOwner` (`server` | `workspace`) with `user` and `light-app`.
 * Every existing `WorkOwner` and `KnowledgeOwnerScope` value is directly assignable to `PortStorageScope`.
 */
export const PortStorageScopeSchema = z.discriminatedUnion('kind', [
  ...WorkOwnerSchema.options,
  z.object({
    kind: z.literal('user'),
    userId: z.string().min(1),
  }),
  z.object({
    kind: z.literal('light-app'),
    workspaceId: z.string().min(1),
    appId: z.string().min(1),
  }),
]);

/** Physical storage scope (`server`, `user`, `workspace`, or `light-app`). */
export type PortStorageScope = z.infer<typeof PortStorageScopeSchema>;

/** Exact Thread scope preserving its immutable Workspace or CoreServer owner. */
export const PortThreadScopeSchema = z.object({
  kind: z.literal('thread'),
  owner: WorkOwnerSchema,
  threadId: z.string().min(1),
});

/** Exact Thread scope preserving its immutable Workspace or CoreServer owner. */
export type PortThreadScope = z.infer<typeof PortThreadScopeSchema>;

/** Unified port addressing scope across installation, user, workspace, light-app, and thread. */
export const PortScopeSchema = z.union([PortStorageScopeSchema, PortThreadScopeSchema]);

/** Unified port addressing scope across installation, user, workspace, light-app, and thread. */
export type PortScope = z.infer<typeof PortScopeSchema>;

/**
 * Effect admission and replay class (`docs/core/fault-tolerance.md`, M1 §2):
 * - `'a'`: idempotent or CAS-guarded mutation with receiver-enforced key, digest, or compare-and-swap.
 * - `'b'`: exclusive-resource effect requiring durable fence and proved external stop/absence before release.
 * - `'c'`: one-shot external effect consuming its sole durable send claim before contact; never retried on unknown.
 */
export const EFFECT_CLASSES = ['a', 'b', 'c'] as const;

/** Schema validating an effect admission and replay class. */
export const EffectClassSchema = z.enum(EFFECT_CLASSES);

/** Effect admission and replay class (`'a' | 'b' | 'c'`). */
export type EffectClass = z.infer<typeof EffectClassSchema>;

/** Receiver-enforced command deduplication tuple (`docs/core/protocol.md` §Command Idempotency). */
export const PortIdempotencyKeySchema = z.object({
  scope: PortScopeSchema,
  operation: z.string().min(1),
  requestId: z.string().min(1),
  turnId: z.string().min(1).optional(),
  inputDigest: z.string().min(1).optional(),
});

/** Receiver-enforced command deduplication tuple. */
export type PortIdempotencyKey = z.infer<typeof PortIdempotencyKeySchema>;

/**
 * Durable correlation key used by a caller or reconciler to inspect an operation
 * whose acknowledgement was lost after crossing an effect boundary (`docs/core/fault-tolerance.md`).
 */
export const PortReadBackKeySchema = z.object({
  owner: ModuleOwnerSchema,
  scope: PortScopeSchema,
  operation: z.string().min(1),
  requestId: z.string().min(1),
  correlationId: z.string().min(1).optional(),
});

/** Durable correlation key used to inspect an `unknown-after-post` operation. */
export type PortReadBackKey = z.infer<typeof PortReadBackKeySchema>;

/**
 * Closed-code, secret-safe refusal returned by the deciding module owner.
 * Never carries raw secrets, tool arguments, provider-native payloads, or host-private paths/handles.
 */
export interface PortRefusal<Code extends string = string> {
  readonly code: Code;
  readonly message: string;
  readonly owner: ModuleOwner;
  readonly requestId?: string;
  readonly safeRecoveryAction?: string;
}

/** Schema validating a port refusal payload with an arbitrary non-empty code string. */
export const PortRefusalSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  owner: ModuleOwnerSchema,
  requestId: z.string().min(1).optional(),
  safeRecoveryAction: z.string().min(1).optional(),
});

/**
 * Three-state outcome for any operation crossing an effect domain (`AGENTS.md` S-5, M2 N3).
 * - `committed`: durable acknowledgement point or definite external effect reached.
 * - `refused-before-post`: owner proved no mutation or external effect started.
 * - `unknown-after-post`: request crossed the post boundary and acknowledgement was lost or unproved;
 *   automatic replay is forbidden. A null key means no durable read-back key exists.
 */
export type PortOutcome<T, Code extends string = string> =
  | {
      readonly status: 'committed';
      readonly value: T;
    }
  | {
      readonly status: 'refused-before-post';
      readonly refusal: PortRefusal<Code>;
    }
  | {
      readonly status: 'unknown-after-post';
      readonly readBackKey: PortReadBackKey | null;
      readonly reason: string;
    };

/**
 * Settle one effect using the owner's typed proof of a pre-post refusal. A rollback reported by
 * an effect owner is not, by itself, proof that the request was never posted. Diagnostics stay
 * with the owner; an unknown result must not include the thrown value or authorize a replay.
 */
export async function settle<T, Code extends string>(
  run: () => Promise<T>,
  readBackKey: PortReadBackKey | null,
  prePostRefusal?: (error: unknown) => PortRefusal<Code> | undefined
): Promise<PortOutcome<T, Code>> {
  try {
    return { status: 'committed', value: await run() };
  } catch (error) {
    const refusal = prePostRefusal?.(error);
    return refusal
      ? { status: 'refused-before-post', refusal }
      : {
          status: 'unknown-after-post',
          readBackKey,
          reason: 'The effect acknowledgement is unproved.',
        };
  }
}

/**
 * Two-state result strictly for pure validation, pure policy/failure-policy calculation,
 * or synchronous in-memory observation checks that never post across an effect domain.
 */
export type PortResult<T, Code extends string = string> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly refusal: PortRefusal<Code> };

/** Visible hold descriptor naming owner, bound, and exit (`docs/core/fault-tolerance.md` §Exit Of Every Hold). */
export const PortHoldSchema = z.object({
  owner: ModuleOwnerSchema,
  reason: z.string().min(1),
  bound: z.string().min(1).optional(),
  exit: z.enum(['automatic', 'human']),
  exitAction: z.string().min(1),
});

/** Visible hold descriptor naming owner, bound, and exit. */
export type PortHold = z.infer<typeof PortHoldSchema>;

/** Bounded cursor pagination request shared across collection reads. */
export interface PortPageRequest {
  readonly cursor?: string;
  readonly limit?: number;
}

/** Bounded cursor pagination response shared across collection reads. */
export interface PortPage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}
