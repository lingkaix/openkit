/**
 * Pure closeout decisions over owner verdicts. Each function names the next existing owner
 * operation, or the first missing fact as a computed wait. The owner rechecks its own guard
 * when it runs, so a stale decision becomes an owner refusal, never a second decision.
 * Case IDs (K1..K30) refer to the S5 closeout case table.
 */
import type {
  AttemptEvidence,
  ExposureSinkEvidence,
  IncarnationEvidence,
  MemberCaptureEvidence,
} from './evidence.js';

/** Existing owner operations on the incarnation track. */
export type IncarnationOperation =
  | 'revokeCredentialBinding'
  | 'retirePreGrantCreate'
  | 'create-failed'
  | 'settleCreatePreparationForCloseout'
  | 'assertCurrentSchedulerRetirementSelection'
  | 'member-close'
  | 'capture.collect'
  | 'drainNanoHostSandboxAdmission'
  | 'markSchedulerExecutionAttemptClosing'
  | 'beginIdleCleanupJournal'
  | 'cleanup.claim'
  | 'stopObservation'
  | 'consumeResult'
  | 'retainOriginalNanoHostStopInWorkspace'
  | 'commitClosingSchedulerAttemptFence'
  | 'sealStoppedSandboxIngress'
  | 'recordOriginalNanoHostInspectionNoSend'
  | 'expireNanoHostSealedInspectionSlot'
  | 'admitRetirementInspection'
  | 'inspectDetachedStorage'
  | 'worker-retirement.cover'
  | 'o18.physical-cleaned'
  | 'o18.finish-cleanup';

/** Existing owner operation for one Vault exposure sink. */
export type ExposureOperation = 'endVaultReceiptExposure';

/** Existing owner operations on the attempt track. */
export type AttemptOperation =
  | 'releaseTerminalAttempt'
  | 'releaseUnusedPreparation'
  | 'releaseCoreNanoHostRecoveryInDb'
  | 'applyWorkerCollectionLoss'
  | 'handoffSandboxReleaseRefusal';

export type CloseoutOperation = IncarnationOperation | ExposureOperation | AttemptOperation;

export interface CloseoutStepKey {
  readonly incarnationId?: string;
  readonly attemptId?: string;
  readonly memberId?: string;
  readonly receiptId?: string;
}

export interface CloseoutOwnerStep<Op extends CloseoutOperation = CloseoutOperation> {
  readonly op: Op;
  readonly key: CloseoutStepKey;
}

/**
 * The computed wait groups: 1 local evidence, 2 owner result, 3 invalid authority,
 * 4 scoped intervention. Nothing about a wait is stored.
 */
export interface CloseoutWait {
  readonly group: 1 | 2 | 3 | 4;
  readonly owner: string;
  readonly subject: string;
  readonly missing: string;
  readonly exit: string;
}

export type IncarnationStep = CloseoutOwnerStep<IncarnationOperation> | CloseoutWait | 'settled';
export type ExposureStep = CloseoutOwnerStep<ExposureOperation> | CloseoutWait | 'settled';
export type AttemptStep = CloseoutOwnerStep<AttemptOperation> | CloseoutWait | 'settled';

const NEXT_WAKE = 'owner-result-wake';

function wait(
  group: CloseoutWait['group'],
  owner: string,
  subject: string,
  missing: string,
  exit = NEXT_WAKE
): CloseoutWait {
  return { group, owner, subject, missing, exit };
}

function incarnationOp(
  e: IncarnationEvidence,
  op: IncarnationOperation,
  key: Omit<CloseoutStepKey, 'incarnationId'> = {}
): CloseoutOwnerStep<IncarnationOperation> {
  return { op, key: { incarnationId: e.incarnationId, ...key } };
}

/** Decides the incarnation's own track: containment, Create, resident, Stop, cover and O18. */
export function decideIncarnationStep(e: IncarnationEvidence): IncarnationStep {
  // K24: containment first, never gated by any other row.
  if (e.urgentRevocation === 'pending') return incarnationOp(e, 'revokeCredentialBinding');
  const invalid = invalidAuthority(e);
  if (invalid !== null) return invalid;
  if (e.cover === 'idle' || e.cover === 'unknown') return decidePhysicalCleanup(e);
  if (e.create === 'disposed') return 'settled';
  if (e.runtime === 'absent' && e.cleanup === 'none' && e.stop === 'none') {
    return decidePreparing(e);
  }
  if (e.runtime === 'accepting' || e.runtime === 'member-draining') return decideResident(e);
  return decideRetiring(e);
}

function invalidAuthority(e: IncarnationEvidence): CloseoutWait | null {
  if (e.stop === 'conflict') {
    return wait(3, 'stop-proof readers', e.incarnationId, 'consistent Stop proof', 'owner-repair');
  }
  if (e.cover === 'conflict') {
    return wait(3, 'M6 retirement cover', e.incarnationId, 'consistent cover', 'owner-repair');
  }
  if (e.create === 'conflict') {
    return wait(3, 'Create settlement', e.incarnationId, 'consistent Create', 'owner-repair');
  }
  return null;
}

/** Preparing: a creator pin and no runtime record (K4, K5, K6). */
function decidePreparing(e: IncarnationEvidence): IncarnationStep {
  if (e.create === 'failed-consumed') return incarnationOp(e, 'create-failed');
  const retireCause = e.wholeIncarnationCause !== 'none' || e.creatorAttemptPhase !== 'open';
  if (!retireCause) {
    // An authorized launch is left alone; unknown stays unknown and a deadline never disposes it.
    return wait(1, 'Create settlement', e.incarnationId, 'Create outcome');
  }
  if (e.create === 'pre-grant-no-send') return incarnationOp(e, 'retirePreGrantCreate');
  return incarnationOp(e, 'settleCreatePreparationForCloseout');
}

/** Resident: reversible member path (K9) or the whole-incarnation decision (K8). */
function decideResident(e: IncarnationEvidence): IncarnationStep {
  if (e.wholeIncarnationCause !== 'none' || e.memberClose === 'unknown') {
    return incarnationOp(e, 'drainNanoHostSandboxAdmission');
  }
  if (e.runtime === 'accepting') return 'settled';
  if (e.selection === 'needs-recheck') {
    return incarnationOp(e, 'assertCurrentSchedulerRetirementSelection');
  }
  if (e.memberClose === 'pending') return incarnationOp(e, 'member-close');
  if (e.memberClose === 'dispatched') {
    return wait(2, 'Harness operation slot', e.incarnationId, 'member close result');
  }
  const capture = decideCapture(e, e.capture);
  return capture ?? 'settled';
}

/** Retiring: before Stop (K22, K10, K3, K11-K15) and after Stop (K16-K20). */
function decideRetiring(e: IncarnationEvidence): IncarnationStep {
  if (e.stop === 'older-unproved') {
    return wait(
      4,
      'Host older-epoch Stop',
      e.incarnationId,
      'older-epoch Stop proof',
      'governed-abandonment'
    );
  }
  if (e.stop === 'exact' || e.stop === 'qualified-historical') return decideAfterStop(e);
  if (e.releaseRefusal === 'active') {
    return wait(4, 'release refusal', e.incarnationId, 'refusal handoff', 'refusal-handoff');
  }
  if (e.cleanup === 'result') return incarnationOp(e, 'consumeResult');
  if (e.cleanup === 'possibly-accepted') {
    return wait(2, 'M7 transport', e.incarnationId, 'Delete result by its stored ID');
  }
  if (e.cleanup === 'committed') return wait(2, 'M7 transport', e.incarnationId, 'Stop result');
  if (e.run === 'active') return incarnationOp(e, 'markSchedulerExecutionAttemptClosing');
  if (e.run === 'closing') return wait(1, 'M4 attempt', e.incarnationId, 'admitted work joined');
  // K23 and K24: an origin epoch loss or urgent containment never waits on capture.
  if (e.originEpoch === 'changed') return incarnationOp(e, 'stopObservation');
  if (e.urgentRevocation === 'none') {
    const capture = decideCapture(e, e.capture);
    if (capture !== null) return capture;
  }
  if (e.creatorAttemptPhase === 'closed') return incarnationOp(e, 'beginIdleCleanupJournal');
  return incarnationOp(e, 'cleanup.claim');
}

function decideCapture(
  e: IncarnationEvidence,
  members: readonly MemberCaptureEvidence[]
): IncarnationStep | null {
  for (const member of members) {
    if (member.status === 'pending') {
      return incarnationOp(e, 'capture.collect', { memberId: member.memberId });
    }
    if (member.status === 'collecting' || member.status === 'unknown') {
      return wait(
        1,
        'M2 capture',
        member.memberId,
        'capture receipt or authorized discard',
        member.status === 'unknown' ? 'public-recovery-decision' : NEXT_WAKE
      );
    }
  }
  return null;
}

function decideAfterStop(e: IncarnationEvidence): IncarnationStep {
  // K16: three ordered owner commits, then yield for the Host result ACK (K14).
  if (e.stopRetention === 'none' || e.stopRetention === 'pending') {
    return incarnationOp(e, 'retainOriginalNanoHostStopInWorkspace');
  }
  if (e.m4Fence === 'none' || e.m4Fence === 'pending') {
    return incarnationOp(e, 'commitClosingSchedulerAttemptFence');
  }
  if (e.ingressSeal === 'unsealed') return incarnationOp(e, 'sealStoppedSandboxIngress');
  if (e.hostResultAck === 'pending')
    return wait(2, 'M7 transport', e.incarnationId, 'Host result ACK');
  // K7: a compute-only pin has no inspection or cover.
  if (e.attachment === 'compute-only') return decidePhysicalCleanup(e);
  // K17: the queued original inspection settles before anything reads the slot.
  if (e.queuedInspection === 'needs-workspace-no-send') {
    return incarnationOp(e, 'recordOriginalNanoHostInspectionNoSend');
  }
  if (e.queuedInspection === 'needs-slot-expiry') {
    return incarnationOp(e, 'expireNanoHostSealedInspectionSlot');
  }
  if (e.queuedInspection === 'dispatched' || e.queuedInspection === 'unknown') {
    return wait(2, 'Harness operation slot', e.incarnationId, 'sealed inspection slot no-send');
  }
  // K18: an unknown member close after Stop is never fabricated; the cover refuses it.
  if (e.memberClose === 'unknown') {
    return wait(
      4,
      'Harness operation slot',
      e.incarnationId,
      'member close outcome',
      'governed-abandonment'
    );
  }
  if (e.memberClose === 'pending' || e.memberClose === 'dispatched') {
    return wait(2, 'Harness operation slot', e.incarnationId, 'member close result');
  }
  // K19: a missing inspection result lets the cover commit unknown (quarantine).
  if (e.inspection === 'required') return incarnationOp(e, 'admitRetirementInspection');
  if (e.inspection === 'admitted') return incarnationOp(e, 'inspectDetachedStorage');
  if (e.inspection === 'dispatched') {
    return wait(2, 'inspection owner', e.incarnationId, 'detached Volume inspection result');
  }
  // K20, including the K3 idle arm; the cover owner checks its own authority.
  return incarnationOp(e, 'worker-retirement.cover');
}

/** K21: O18 runs after the cover read back, or after a compute-only Stop. */
function decidePhysicalCleanup(e: IncarnationEvidence): IncarnationStep {
  switch (e.o18) {
    case 'pending':
      return incarnationOp(e, 'o18.physical-cleaned');
    case 'target-not-ready':
      return wait(2, 'O18 Workspace peer', e.incarnationId, 'ready target');
    case 'cleaned':
      return incarnationOp(e, 'o18.finish-cleanup');
    default:
      return 'settled';
  }
}

/** K25: one Vault sink, decided by that sink's own proof arm and independent of other consumers. */
export function decideExposureStep(sink: ExposureSinkEvidence): ExposureStep {
  if (sink.status === 'proof-ready') {
    return {
      op: 'endVaultReceiptExposure',
      key: { attemptId: sink.attemptId, receiptId: sink.receiptId },
    };
  }
  if (sink.status === 'open') {
    return wait(2, 'Vault exposure', sink.receiptId, "the sink's own exposure-end proof");
  }
  return 'settled';
}

/** Decides one attempt's release track (K1, K2, K26, K27). A display reason never releases. */
export function decideAttemptStep(e: AttemptEvidence): AttemptStep {
  const op = (o: AttemptOperation): CloseoutOwnerStep<AttemptOperation> => ({
    op: o,
    key: { attemptId: e.attemptId },
  });
  if (e.phase === 'closed') return 'settled';
  if (e.final === 'accepted') return op('releaseTerminalAttempt');
  if (e.releaseRefusal === 'predecessor-eligible') {
    if (e.workspaceTerminalFence === 'cancelled' && e.o18 === 'cleaned') {
      return op('handoffSandboxReleaseRefusal');
    }
    return wait(
      4,
      'release refusal',
      e.attemptId,
      'cancelled Workspace fence and Native cleaned',
      'refusal-handoff'
    );
  }
  if (e.releaseRefusal === 'active') {
    return wait(4, 'release refusal', e.attemptId, 'refusal handoff', 'refusal-handoff');
  }
  if (e.terminalCause === null) {
    return wait(1, 'M4 attempt', e.attemptId, 'run final or terminal cause');
  }
  if (!e.submitted) return op('releaseUnusedPreparation');
  if (e.stop === 'older-unproved') {
    return wait(
      4,
      'Host older-epoch Stop',
      e.attemptId,
      'older-epoch Stop proof',
      'governed-abandonment'
    );
  }
  if (
    e.cover === 'absent' ||
    e.cover === 'conflict' ||
    (e.o18 !== 'cleaned' && e.o18 !== 'finished')
  ) {
    return wait(2, 'O18 Workspace peer', e.attemptId, 'physical-cleaned proof');
  }
  if (e.m4Fence === 'none' || e.m4Fence === 'pending') {
    return wait(1, 'M4 attempt', e.attemptId, 'closing attempt fence');
  }
  if (!e.turnStartFailedInputConsumed) {
    return wait(1, 'M4 attempt', e.attemptId, 'turn-start-failed input disposition');
  }
  if (e.capture === 'lost') return op('applyWorkerCollectionLoss');
  if (e.capture === 'saved' || e.capture === 'discarded')
    return op('releaseCoreNanoHostRecoveryInDb');
  return wait(
    1,
    'M2 capture',
    e.attemptId,
    'capture receipt or recorded loss',
    e.capture === 'unknown' ? 'public-recovery-decision' : NEXT_WAKE
  );
}
