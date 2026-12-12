import { z } from 'zod';
import {
  AgentSessionIdSchema,
  SandboxIncarnationIdSchema,
  SandboxParticipantIdSchema,
  WorkspaceIdSchema,
} from './ids.js';

const Ref = z.string().min(1).max(512);
const Generation = z.number().int().positive().safe();
const RequestId = z.string().regex(/^[0-9a-f]{64}$/);
const DiskDigest = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/** Original incarnation on the authenticated Host wire. Neither a group nor a volume selects it. */
export const SandboxParticipantIncarnationSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  dbGeneration: Generation,
  sandboxId: z.union([SandboxIncarnationIdSchema, z.string().regex(/^nh-[a-z2-7]{16}$/)]),
  incarnationId: SandboxIncarnationIdSchema,
});

/** The immutable member and run subject shared by P2 admissions and P3 calls. */
export const SandboxParticipantSubjectSchema = SandboxParticipantIncarnationSchema.extend({
  participantId: SandboxParticipantIdSchema,
  runOccurrenceId: Ref,
});

/** An original command key, independent of a transport retry request ID. */
export const SandboxParticipantCommandKeySchema = SandboxParticipantSubjectSchema.extend({
  callId: Ref,
});

export const SandboxParticipantRevocationSchema = z.strictObject({
  revocationRef: Ref,
  revokedVersion: Ref,
  scope: z.enum(['member', 'whole']),
});

/** An observation of a matching Host fence; a failed or absent reply is not this proof. */
export const SandboxParticipantRevocationObservationSchema = z.discriminatedUnion('state', [
  SandboxParticipantRevocationSchema.extend({
    state: z.literal('observed'),
    observer: z.literal('host'),
    fenceProofRef: Ref,
  }),
  SandboxParticipantRevocationSchema.extend({ state: z.literal('not-observed') }),
]);

/** Retained source disposition for the exact call/Item/offset before destructive close. */
const SourceIdentity = SandboxParticipantCommandKeySchema.extend({
  itemId: Ref,
  offset: z.number().int().nonnegative().safe(),
  digest: DiskDigest,
});

export const SandboxParticipantSourceDispositionSchema = z.discriminatedUnion('kind', [
  SourceIdentity.extend({ kind: z.literal('handed-off'), receiptRef: Ref }),
  SourceIdentity.extend({ kind: z.literal('pinned'), sourceRef: Ref }),
  SourceIdentity.extend({ kind: z.literal('authorized-unacknowledged-loss'), decisionRef: Ref }),
]);

const CloseReply = SandboxParticipantSubjectSchema.extend({ requestId: RequestId, closeRef: Ref });

/** A close result is independent of the existing whole-incarnation S6 Stop receipt. */
export const SandboxParticipantCloseResultSchema = z.discriminatedUnion('state', [
  CloseReply.extend({
    state: z.literal('closed'),
    proofKind: z.literal('exact-member'),
    physicalGroupId: Ref,
    fenceProofRef: Ref,
    operationsProofRef: Ref,
    groupAbsenceProofRef: Ref,
    sourceDispositions: z.array(SandboxParticipantSourceDispositionSchema),
    attachmentGeneration: Generation.optional(),
    revocationObservation: SandboxParticipantRevocationObservationSchema.optional(),
  }),
  CloseReply.extend({
    state: z.literal('close-pending'),
    stage: z.enum(['fence', 'join', 'source', 'group', 'observation']),
    revocationObservation: SandboxParticipantRevocationObservationSchema.optional(),
  }),
]);

/** Unit of whole-retirement accounting. Live readiness is not a final census. */
export const SandboxParticipantFrozenCensusKeySchema = SandboxParticipantIncarnationSchema.extend({
  retirementRef: Ref,
  membershipRevision: z.number().int().nonnegative().safe(),
  originalMemberSet: z
    .array(SandboxParticipantIdSchema)
    .refine(
      (members) => new Set(members).size === members.length,
      'Original member set must not contain duplicates.'
    ),
});

const CensusMember = SandboxParticipantSubjectSchema.extend({
  admissionProofRef: Ref.optional(),
  physicalGroupId: Ref.optional(),
  closureProofRef: Ref.optional(),
}).refine((member) => member.admissionProofRef || member.closureProofRef, {
  message: 'A census member requires an admission or closure observation.',
});

/**
 * Independent Host evidence for the frozen original, carried alongside (not inside) S6 Stop.
 * A consumer must still reconcile this report with the original claims and issuer evidence.
 */
export const SandboxParticipantFrozenCensusResultSchema =
  SandboxParticipantFrozenCensusKeySchema.extend({
    requestId: RequestId,
    state: z.literal('censused'),
    wholeIngressFenceRef: Ref,
    joinedOrFencedMutationsRef: Ref,
    continuityProofRef: Ref,
    physicalObservationRef: Ref,
    revocationObservation: SandboxParticipantRevocationObservationSchema.optional(),
    participants: z.array(CensusMember),
    unattributedActivity: z.array(
      z.strictObject({ physicalGroupId: Ref, parentPhysicalGroupId: Ref.optional() })
    ),
  });

const LaunchCommand = SandboxParticipantSubjectSchema.extend({
  originalLaunchRef: Ref,
  launchSpecDigest: DiskDigest,
  // A locator in a command, not a physical observation.
  physicalGroupId: Ref,
  agentSessionId: AgentSessionIdSchema,
  agentId: Ref,
  threadId: Ref,
  turnId: Ref,
  taskId: Ref.nullable(),
  goalId: Ref.nullable(),
  role: z.enum(['harness', 'worker']),
  principalId: Ref,
  sharingGroup: Ref,
  authorityRef: Ref,
  exposureDigest: DiskDigest,
  exposureVersion: Ref,
  volumeId: Ref.optional(),
  volumeGeneration: Generation.optional(),
  attachmentGeneration: Generation.optional(),
}).refine((value) => {
  const count = [value.volumeId, value.volumeGeneration, value.attachmentGeneration].filter(
    (field) => field !== undefined
  ).length;
  return count === 0 || count === 3;
});
const ExecCommand = SandboxParticipantCommandKeySchema.extend({
  receiver: Ref,
  payloadDigest: DiskDigest,
  argv: z.array(z.string().max(16_384)).min(1).max(256),
});
const CloseCommand = SandboxParticipantSubjectSchema.extend({
  closeRef: Ref,
  closeDeadlineAt: z.iso.datetime(),
  cause: Ref,
  revocation: SandboxParticipantRevocationSchema.optional(),
}).refine((value) => !value.revocation || value.revocation.scope === 'member');
const FrozenCensusCommand = SandboxParticipantFrozenCensusKeySchema.extend({
  revocation: SandboxParticipantRevocationSchema.optional(),
}).refine((value) => !value.revocation || value.revocation.scope === 'whole');

/** Closed vocabulary of participant commands carried by NanoHost's authenticated effect transport. */
export const SandboxParticipantCommandSchemas = {
  'participant.launch': LaunchCommand,
  'participant.exec': ExecCommand,
  'participant.close': CloseCommand,
  'participant.census': FrozenCensusCommand,
} as const;

const LaunchReply = SandboxParticipantSubjectSchema.extend({
  requestId: RequestId,
  originalLaunchRef: Ref,
});
const ExecReply = SandboxParticipantCommandKeySchema.extend({
  requestId: RequestId,
  admissionProofRef: Ref,
});

/** Positive launch and command results require original proof references, not a transport ACK alone. */
export const SandboxParticipantResultSchemas = {
  'participant.launch': z.discriminatedUnion('state', [
    LaunchReply.extend({
      state: z.literal('launched'),
      physicalGroupId: Ref,
      groupProofRef: Ref,
    }),
    LaunchReply.extend({ state: z.literal('launch-unproved'), admissionProofRef: Ref }),
  ]),
  'participant.exec': z.discriminatedUnion('state', [
    ExecReply.extend({
      state: z.literal('completed'),
      resultRef: Ref,
      durableOutputOffset: z.number().int().nonnegative().safe(),
      durableOutputRef: Ref,
    }),
    ExecReply.extend({ state: z.literal('unknown'), evidenceRef: Ref }),
  ]),
  'participant.close': SandboxParticipantCloseResultSchema,
  'participant.census': SandboxParticipantFrozenCensusResultSchema,
} as const;

export type SandboxParticipantSubject = z.infer<typeof SandboxParticipantSubjectSchema>;

/** Match the original ACK subject, including the actual Workspace generation echo (B4). */
export function sameSandboxParticipantSubject(
  original: SandboxParticipantSubject,
  observed: SandboxParticipantSubject
): boolean {
  return (
    original.workspaceId === observed.workspaceId &&
    original.dbGeneration === observed.dbGeneration &&
    original.sandboxId === observed.sandboxId &&
    original.incarnationId === observed.incarnationId &&
    original.participantId === observed.participantId &&
    original.runOccurrenceId === observed.runOccurrenceId
  );
}

/** Identifies an original cleanup command at the physical transport boundary. */
export interface NanoHostCleanupCommand {
  readonly kind: 'bridge.close' | 'sandbox.delete';
  readonly requestId: string;
}

/** Structural target coordinates carried on cleanup carriage without coupling Hosts to Execution. */
export interface NanoHostCleanupTarget {
  readonly targetId: string;
  readonly identityId: string;
  readonly deploymentId: string;
  readonly connectionGeneration: number;
  readonly predecessorFenced: boolean;
  readonly ready: boolean;
  readonly freshEmpty: boolean;
  readonly physicalEpoch: string | null;
  readonly receiptStoreId: string | null;
  readonly observedAt: string;
  readonly slotCount: number;
}

/** Structural stop occurrence coordinates carried on cleanup carriage. */
export interface NanoHostCleanupStopOccurrence {
  readonly targetId: string;
  readonly identityId: string;
  readonly deploymentId: string;
  readonly connectionGeneration: number;
  readonly physicalEpoch: string;
  readonly firstOperation: 'bridge.close' | 'sandbox.delete';
  readonly firstRequestId: string;
  readonly deleteRequestId: string;
}

/** Claim-specific authority supplied only to the configured physical dispatcher. */
export interface NanoHostCleanupCarriage {
  readonly target: NanoHostCleanupTarget;
  readonly admit: (command: NanoHostCleanupCommand) => void;
  readonly assertCurrent: () => void;
  readonly stopOccurrence?: NanoHostCleanupStopOccurrence;
  readonly captureReadOnly?: boolean;
  readonly cleanupOnly?: true;
}

/** Definite proof returned by the configured cleanup producer. */
export type NanoHostClaimedCleanupResult =
  | {
      readonly kind: 'deleted';
      readonly requestId: string;
      readonly exactStop?: {
        readonly state: 'deleted';
        readonly sandboxId: string;
        readonly incarnationId: string;
        readonly originPhysicalEpoch: string;
        readonly storage?: {
          readonly storageRef: string;
          readonly attachmentGeneration: number;
          readonly layoutDigest: string;
          readonly scopeDigest: string;
          readonly targets: readonly {
            readonly target: string;
            readonly volumeRef: string;
            readonly initialized: boolean;
          }[];
        };
      };
    }
  | { readonly kind: 'idle-deleted'; readonly requestId: string; readonly observedAt: string }
  | {
      readonly kind: 'epoch-qualified';
      readonly qualification: {
        readonly fenceRef: string;
        readonly coveredGeneration: number;
        readonly observingGeneration: number;
      };
    };
