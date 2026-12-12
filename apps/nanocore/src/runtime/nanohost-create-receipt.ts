import {
  isEntityId,
  NanoHostPhysicalEpochSchema,
  SandboxIncarnationIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';

/** Symmetric application bound below the native control-carriage ceiling. */
export const CREATE_RECEIPT_REPORT_MAX_BYTES = 192 * 1024;

/** A Host store id or request ID in first-party carriage. */
export const NanoHostSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const identity = z.string().min(1).max(512);
const generation = z.number().int().positive().safe();
const storageEvidence = z.strictObject({
  kind: z.enum(['not_touched', 'prior_available', 'detached_available', 'unusable']),
});

/** One Create outcome persisted by NanoHost, without any unbounded outcome values. */
export const CreateReceiptOutcomeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('created'), outcomeDigest: digest }),
  z.strictObject({
    kind: z.literal('effect_failed'),
    outcomeDigest: digest,
    storageEvidence,
  }),
]);

/** Complete compact disposition for journal consumption and storage verification. */
export type CreateReceiptOutcome = z.infer<typeof CreateReceiptOutcomeSchema>;

// The Host owns these opaque diagnostics. They never grant Core placement authority.
const hostBinding = z.object({
  locator: z.string().regex(/^nh-[a-z2-7]{16}$/),
  backendSessionId: identity.refine(
    (binding) =>
      isEntityId('sbxi', binding.slice(0, -17)) && /^-[0-9a-f]{16}$/.test(binding.slice(-17)),
    'NanoHost receipt has an invalid package binding.'
  ),
  mappingVersion: z.literal(1),
});

/** Live results carry the same compact outcome under their fixed effect path. */
export const CreateReceiptLiveResultSchema = z.union([
  z.strictObject({
    requestId: NanoHostSha256Schema,
    state: z.literal('created'),
    hostBinding: hostBinding.optional(),
    outcomeDigest: digest,
  }),
  z.strictObject({
    requestId: NanoHostSha256Schema,
    failureCode: z.literal('effect_failed'),
    hostBinding: hostBinding.optional(),
    storageEvidence,
    outcomeDigest: digest,
  }),
]);

/** A retained request/attempt inventory page carried by the authenticated Host. */
export const CreateReceiptPollSchema = z.strictObject({
  schemaVersion: z.literal(1),
  retained: z
    .array(z.strictObject({ requestId: NanoHostSha256Schema, attemptId: identity }))
    .max(64),
});

const receipt = z.strictObject({
  schemaVersion: z.literal(1),
  requestId: NanoHostSha256Schema,
  operation: z.literal('sandbox.create'),
  attemptId: identity,
  identityId: identity,
  deploymentId: identity,
  originPhysicalEpoch: NanoHostPhysicalEpochSchema,
  sandboxId: SandboxIncarnationIdSchema,
  storageRef: identity,
  attachmentGeneration: generation,
  outcome: CreateReceiptOutcomeSchema.nullable(),
  extensions: z.object({ hostBinding: hostBinding.optional() }).passthrough(),
});

/** A requested lookup. Only a settled record carries a Create disposition. */
export const CreateReceiptReportSchema = z.strictObject({
  schemaVersion: z.literal(1),
  storeInstanceId: NanoHostSha256Schema,
  currentPhysicalEpoch: NanoHostPhysicalEpochSchema,
  lastReadinessGeneration: z.number().int().nonnegative().safe(),
  reports: z
    .array(
      z.strictObject({
        requestId: NanoHostSha256Schema,
        status: z.enum(['absent', 'admitted', 'settled', 'retired', 'unknown']),
        record: receipt.nullable(),
      })
    )
    .min(1)
    .max(8),
});

/** Process-private carriage candidate used to correlate an exact requested receipt. */
export type CreateReceiptReport = z.infer<typeof CreateReceiptReportSchema>['reports'][number];

/** Converts a live result to the identical decision stored and returned on lookup. */
export function liveCreateReceiptOutcome(
  result: z.infer<typeof CreateReceiptLiveResultSchema>
): CreateReceiptOutcome {
  return 'state' in result
    ? { kind: 'created', outcomeDigest: result.outcomeDigest }
    : {
        kind: 'effect_failed',
        storageEvidence: result.storageEvidence,
        outcomeDigest: result.outcomeDigest,
      };
}

/** One original Create selected by the journal owner for correlation on the current transport. */
export interface CreateReceiptRecoveryLookup {
  readonly requestId: string;
  readonly attemptId: string;
  readonly originPhysicalEpoch: string;
  readonly sandboxId: string;
  readonly storageRef: string;
  readonly attachmentGeneration: number;
  /** Acknowledges a compact decision using local owners only. */
  accept(outcome: CreateReceiptOutcome): Promise<void>;
  /** Preserves the local disposition and records any exact physical fence already applied. */
  hold(status: 'absent' | 'admitted' | 'retired' | 'unknown'): Promise<void>;
}

/** Port from authenticated transport to the existing Create journal and recovery owner. */
export type ReadCreateReceiptRecovery = (input: {
  readonly coreDb: import('../storage/db.js').CoreDb;
  readonly target: {
    readonly identityId: string;
    readonly deploymentId: string;
    readonly targetId: string;
  };
  readonly currentPhysicalEpoch: string;
  readonly readNative: <Value>(read: (sqlite: import('better-sqlite3').Database) => Value) => Value;
  readonly retained: ReadonlyArray<{ readonly requestId: string; readonly attemptId?: string }>;
  /** A late result may recover this exact original only; never discover other attempts. */
  readonly exactRequestId?: string;
  readonly seen: ReadonlySet<string>;
  readonly budget: number;
}) => Promise<{
  readonly queries: readonly CreateReceiptRecoveryLookup[];
  readonly ackRequestIds: readonly string[];
}>;
