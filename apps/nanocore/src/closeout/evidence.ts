/**
 * The closeout evidence: one read that composes the existing owner readers into owner verdicts.
 * The reader lives at composition, behind `CloseoutOwners.readEvidence`; this file holds only
 * its reply shape. Each field is a verdict that its owner already decides, so N13 never sees a
 * generation, digest, request ID or Volume coordinate and never re-implements an owner check.
 */

/** M4 attempt phase of the incarnation's original creator. */
export type CreatorAttemptPhase = 'open' | 'closing' | 'closed';

/** Create settlement verdict for the incarnation's original Create. */
export type CreateVerdict =
  | 'pending'
  | 'pre-grant-no-send'
  | 'possibly-sent'
  | 'created'
  | 'failed-consumed'
  | 'disposed'
  | 'conflict';

/** Runtime record of the incarnation: absent, resident (accepting or member-draining), or drained. */
export type RuntimeVerdict = 'absent' | 'accepting' | 'member-draining' | 'draining';

/** A whole-incarnation cause recorded by its owner; a bare trigger never counts. */
export type WholeIncarnationCause =
  | 'none'
  | 'turn-failed'
  | 'turn-cancelled'
  | 'harness-failed'
  | 'cleanup-required'
  | 'member-close-unknown'
  | 'urgent-revocation'
  | 'workspace-inactive'
  | 'epoch-changed'
  | 'incompatible-eviction'
  | 'release-refusal'
  | 'boot-recovery';

export type UrgentRevocationVerdict = 'none' | 'pending' | 'contained';
export type RunVerdict = 'active' | 'closing' | 'fenced' | 'idle';
export type CaptureVerdict = 'saved' | 'discarded' | 'pending' | 'collecting' | 'unknown';
export type MemberCloseVerdict = 'none' | 'pending' | 'dispatched' | 'settled' | 'unknown';
export type SelectionVerdict = 'none' | 'needs-recheck' | 'current';
export type BridgeVerdict = 'none' | 'open' | 'closed';
export type CleanupVerdict = 'none' | 'committed' | 'possibly-accepted' | 'result';
export type StopVerdict = 'none' | 'exact' | 'qualified-historical' | 'older-unproved' | 'conflict';
export type StopRetentionVerdict = 'none' | 'pending' | 'retained' | 'not-applicable';
export type FenceVerdict = 'none' | 'pending' | 'committed' | 'not-applicable';
export type IngressSealVerdict = 'unsealed' | 'sealed';
export type QueuedInspectionVerdict =
  | 'none'
  | 'needs-workspace-no-send'
  | 'needs-slot-expiry'
  | 'dispatched'
  | 'unknown';
export type InspectionVerdict =
  | 'not-required'
  | 'required'
  | 'admitted'
  | 'dispatched'
  | 'clean'
  | 'missing';
export type CoverVerdict = 'absent' | 'idle' | 'unknown' | 'conflict';
export type O18Verdict = 'not-applicable' | 'pending' | 'target-not-ready' | 'cleaned' | 'finished';
export type ExposureVerdict = 'open' | 'proof-ready' | 'ended';
export type OriginEpochVerdict = 'current' | 'changed';
export type AttachmentVerdict = 'storage' | 'compute-only';
export type HostResultAckVerdict = 'not-applicable' | 'pending' | 'acknowledged';

export interface MemberCaptureEvidence {
  readonly memberId: string;
  readonly status: CaptureVerdict;
}

export interface ExposureSinkEvidence {
  readonly receiptId: string;
  readonly attemptId: string;
  readonly status: ExposureVerdict;
}

export interface IncarnationEvidence {
  readonly incarnationId: string;
  readonly creatorAttemptId: string;
  readonly creatorAttemptPhase: CreatorAttemptPhase;
  readonly create: CreateVerdict;
  readonly runtime: RuntimeVerdict;
  readonly attachment: AttachmentVerdict;
  readonly originEpoch: OriginEpochVerdict;
  readonly wholeIncarnationCause: WholeIncarnationCause;
  readonly urgentRevocation: UrgentRevocationVerdict;
  readonly releaseRefusal: 'none' | 'active';
  readonly run: RunVerdict;
  readonly capture: readonly MemberCaptureEvidence[];
  readonly memberClose: MemberCloseVerdict;
  readonly selection: SelectionVerdict;
  readonly bridge: BridgeVerdict;
  readonly cleanup: CleanupVerdict;
  readonly stop: StopVerdict;
  readonly hostResultAck: HostResultAckVerdict;
  readonly stopRetention: StopRetentionVerdict;
  readonly m4Fence: FenceVerdict;
  readonly ingressSeal: IngressSealVerdict;
  readonly queuedInspection: QueuedInspectionVerdict;
  readonly inspection: InspectionVerdict;
  readonly cover: CoverVerdict;
  readonly o18: O18Verdict;
  readonly exposure: readonly ExposureSinkEvidence[];
}

export interface AttemptEvidence {
  readonly attemptId: string;
  readonly incarnationId: string | null;
  readonly phase: CreatorAttemptPhase;
  readonly submitted: boolean;
  /** The recorded terminal cause, or null while none is recorded. A display reason is not a cause. */
  readonly terminalCause: string | null;
  readonly deadlineExpired: boolean;
  readonly final: 'none' | 'accepted';
  readonly turnStartFailedInputConsumed: boolean;
  readonly m4Fence: FenceVerdict;
  readonly cover: CoverVerdict;
  readonly o18: O18Verdict;
  readonly capture: CaptureVerdict | 'lost';
  readonly workspaceTerminalFence: 'none' | 'cancelled';
  readonly releaseRefusal: 'none' | 'active' | 'predecessor-eligible';
  readonly stop: StopVerdict;
}

export interface CloseoutEvidence {
  readonly incarnation: IncarnationEvidence | null;
  readonly attempts: readonly AttemptEvidence[];
}

/** The key a driver wakes: one incarnation (with its attempts) or one attempt without an incarnation. */
export type CloseoutKey =
  | { readonly incarnationId: string; readonly attemptId?: undefined }
  | { readonly attemptId: string; readonly incarnationId?: undefined };
