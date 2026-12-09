import { describe, expect, it } from 'vitest';
import { advanceCloseout, decideAttemptStep, decideIncarnationStep } from './index.js';

type IncarnationEvidence = Parameters<typeof decideIncarnationStep>[0];
type AttemptEvidence = Parameters<typeof decideAttemptStep>[0];
type CloseoutOwners = Parameters<typeof advanceCloseout>[0];
type CloseoutKey = Parameters<typeof advanceCloseout>[1];

const SAMPLE_INCARNATION_KEY = 'sbxi_019af584-0000-7000-8000-000000000001';
const SAMPLE_CREATOR_ATTEMPT_ID = 'attempt_019af584-0000-7000-8000-0000000000a1';
const SAMPLE_SUCCESSOR_ATTEMPT_ID = 'attempt_019af584-0000-7000-8000-0000000000b2';

function isOperationStep(step: unknown): step is { readonly op: string; readonly key?: unknown } {
  return Boolean(
    step &&
      typeof step === 'object' &&
      'op' in step &&
      typeof (step as { op: unknown }).op === 'string'
  );
}

function isWaitStep(step: unknown): step is {
  readonly group: 1 | 2 | 3 | 4;
  readonly owner: string;
  readonly subject: unknown;
  readonly missing: string;
  readonly exit: string;
} {
  return Boolean(
    step &&
      typeof step === 'object' &&
      'group' in step &&
      typeof (step as { group: unknown }).group === 'number' &&
      'owner' in step &&
      'subject' in step &&
      'missing' in step &&
      'exit' in step
  );
}

function buildBaseRetiringEvidence(overrides: Record<string, unknown> = {}): IncarnationEvidence {
  return {
    incarnationId: SAMPLE_INCARNATION_KEY,
    creatorAttemptId: SAMPLE_CREATOR_ATTEMPT_ID,
    creatorAttemptPhase: 'closing',
    create: 'created',
    runtime: 'draining',
    wholeIncarnationCause: 'turn-failed',
    urgentRevocation: 'none',
    run: 'fenced',
    capture: [{ memberId: SAMPLE_CREATOR_ATTEMPT_ID, status: 'saved' }],
    memberClose: 'settled',
    selection: 'none',
    bridge: 'closed',
    cleanup: 'result',
    stop: 'qualified-historical',
    stopRetention: 'retained',
    m4Fence: 'committed',
    ingressSeal: 'sealed',
    queuedInspection: 'none',
    inspection: 'clean',
    cover: 'absent',
    o18: 'pending',
    exposure: [],
    ...overrides,
  } as unknown as IncarnationEvidence;
}

function buildBaseAttemptEvidence(overrides: Record<string, unknown> = {}): AttemptEvidence {
  return {
    attemptId: SAMPLE_CREATOR_ATTEMPT_ID,
    incarnationId: SAMPLE_INCARNATION_KEY,
    phase: 'closing',
    submitted: true,
    terminalCause: 'turn-failed',
    deadlineExpired: false,
    final: 'none',
    turnStartFailedInputConsumed: true,
    m4Fence: 'committed',
    cover: 'idle',
    o18: 'cleaned',
    capture: 'saved',
    workspaceTerminalFence: 'none',
    releaseRefusal: 'none',
    stop: 'exact',
    ...overrides,
  } as unknown as AttemptEvidence;
}

describe('W1-1 N13 closeout decision mapping contract [S5-M6-REP, S5-ORDINARY-RELEASE, S5-7-NO-FINAL-EXIT, S5-4-RELEASE-PROOF, S5-M4-FENCE, S5-INGRESS-SEAL, S5-INSPECTION-NO-SEND, S5-INSPECTION-EXPIRE, S5-O18-CLEANED]', () => {
  it('keeps healthy active resident, warm idle resident, and pre-seal reversible member draining off whole-incarnation retirement [S5-M6-REP, S5-ORDINARY-RELEASE]', () => {
    const activeResident = decideIncarnationStep(
      buildBaseRetiringEvidence({
        creatorAttemptPhase: 'open',
        runtime: 'accepting',
        wholeIncarnationCause: 'none',
        run: 'active',
        capture: [{ memberId: SAMPLE_CREATOR_ATTEMPT_ID, status: 'pending' }],
        cleanup: 'none',
        stop: 'none',
        stopRetention: 'none',
        m4Fence: 'none',
        ingressSeal: 'unsealed',
        inspection: 'not-required',
      })
    );
    expect(isOperationStep(activeResident) ? activeResident.op : null).not.toBe(
      'drainNanoHostSandboxAdmission'
    );
    expect(isOperationStep(activeResident) ? activeResident.op : null).not.toBe(
      'worker-retirement.cover'
    );

    const warmIdle = decideIncarnationStep(
      buildBaseRetiringEvidence({
        creatorAttemptPhase: 'closed',
        runtime: 'accepting',
        wholeIncarnationCause: 'none',
        run: 'idle',
        capture: [{ memberId: SAMPLE_CREATOR_ATTEMPT_ID, status: 'saved' }],
        cleanup: 'none',
        stop: 'none',
        stopRetention: 'none',
        m4Fence: 'none',
        ingressSeal: 'unsealed',
        inspection: 'not-required',
        o18: 'not-applicable',
      })
    );
    expect(isOperationStep(warmIdle)).toBe(false);

    const reversibleMemberDraining = decideIncarnationStep(
      buildBaseRetiringEvidence({
        creatorAttemptPhase: 'closed',
        runtime: 'member-draining',
        wholeIncarnationCause: 'none',
        run: 'idle',
        selection: 'needs-recheck',
        memberClose: 'pending',
        cleanup: 'none',
        stop: 'none',
        stopRetention: 'none',
        m4Fence: 'none',
        ingressSeal: 'unsealed',
        inspection: 'not-required',
      })
    );
    if (isOperationStep(reversibleMemberDraining)) {
      expect([
        'assertCurrentSchedulerRetirementSelection',
        'member-close',
        'session.close',
        'capture.collect',
      ]).toContain(reversibleMemberDraining.op);
      expect(reversibleMemberDraining.op).not.toBe('drainNanoHostSandboxAdmission');
    } else {
      expect(isWaitStep(reversibleMemberDraining)).toBe(true);
    }
  });

  it('distinguishes Preparing pre-grant no-effect retirement from open launch and possibly-sent Create without runtime row [S5-ORIGINAL-CENSUS, S5-M4-FENCE]', () => {
    const preGrantNoSend = decideIncarnationStep(
      buildBaseRetiringEvidence({
        runtime: 'absent',
        create: 'pre-grant-no-send',
        creatorAttemptPhase: 'closing',
        m4Fence: 'committed',
        wholeIncarnationCause: 'turn-cancelled',
        cleanup: 'none',
        stop: 'none',
        stopRetention: 'none',
        ingressSeal: 'unsealed',
        inspection: 'not-required',
      })
    );
    expect(isOperationStep(preGrantNoSend)).toBe(true);
    if (isOperationStep(preGrantNoSend)) {
      expect(preGrantNoSend.op).toBe('retirePreGrantCreate');
    }

    const openAuthorizedLaunch = decideIncarnationStep(
      buildBaseRetiringEvidence({
        runtime: 'absent',
        create: 'pending',
        creatorAttemptPhase: 'open',
        m4Fence: 'none',
        wholeIncarnationCause: 'none',
        cleanup: 'none',
        stop: 'none',
        stopRetention: 'none',
        ingressSeal: 'unsealed',
        inspection: 'not-required',
      })
    );
    expect(isOperationStep(openAuthorizedLaunch)).toBe(false);
    expect(isWaitStep(openAuthorizedLaunch)).toBe(true);
    if (isWaitStep(openAuthorizedLaunch)) {
      expect(openAuthorizedLaunch.group).toBe(1);
    }

    const possiblySentWithoutRuntime = decideIncarnationStep(
      buildBaseRetiringEvidence({
        runtime: 'absent',
        create: 'possibly-sent',
        creatorAttemptPhase: 'closing',
        m4Fence: 'committed',
        wholeIncarnationCause: 'boot-recovery',
        cleanup: 'none',
        stop: 'none',
        stopRetention: 'none',
        ingressSeal: 'unsealed',
        inspection: 'not-required',
      })
    );
    if (isOperationStep(possiblySentWithoutRuntime)) {
      expect(possiblySentWithoutRuntime.op).not.toBe('retirePreGrantCreate');
      expect(possiblySentWithoutRuntime.op).not.toBe('worker-retirement.cover');
    } else {
      expect(isWaitStep(possiblySentWithoutRuntime)).toBe(true);
    }
  });

  it('projects the four computed wait groups without asserting internal phase or hold enums [S5-1-NARROW, S5-ORDINARY-RELEASE]', () => {
    const localCaptureWait = decideIncarnationStep(
      buildBaseRetiringEvidence({
        cleanup: 'none',
        stop: 'none',
        stopRetention: 'none',
        m4Fence: 'none',
        ingressSeal: 'unsealed',
        capture: [{ memberId: SAMPLE_CREATOR_ATTEMPT_ID, status: 'pending' }],
      })
    );
    if (isWaitStep(localCaptureWait)) {
      expect(localCaptureWait.group).toBe(1);
      expect(localCaptureWait.owner.length).toBeGreaterThan(0);
    }

    const ownerStopWait = decideIncarnationStep(
      buildBaseRetiringEvidence({
        cleanup: 'possibly-accepted',
        stop: 'none',
        stopRetention: 'none',
        m4Fence: 'none',
        ingressSeal: 'unsealed',
      })
    );
    expect(isWaitStep(ownerStopWait)).toBe(true);
    if (isWaitStep(ownerStopWait)) {
      expect(ownerStopWait.group).toBe(2);
    }

    const corruptAuthorityWait = decideIncarnationStep(
      buildBaseRetiringEvidence({
        stop: 'conflict',
        stopRetention: 'none',
        m4Fence: 'none',
        ingressSeal: 'unsealed',
      })
    );
    expect(isWaitStep(corruptAuthorityWait)).toBe(true);
    if (isWaitStep(corruptAuthorityWait)) {
      expect(corruptAuthorityWait.group).toBe(3);
      expect(corruptAuthorityWait.owner.length).toBeGreaterThan(0);
      expect(corruptAuthorityWait.subject).toBeTruthy();
    }

    const olderEpochWait = decideIncarnationStep(
      buildBaseRetiringEvidence({
        stop: 'older-unproved',
        stopRetention: 'none',
        m4Fence: 'none',
        ingressSeal: 'unsealed',
      })
    );
    const releaseRefusalWait = decideIncarnationStep(
      buildBaseRetiringEvidence({
        releaseRefusal: 'active',
        cleanup: 'none',
        stop: 'none',
        stopRetention: 'none',
        m4Fence: 'none',
        ingressSeal: 'unsealed',
      })
    );
    expect(isWaitStep(olderEpochWait)).toBe(true);
    expect(isWaitStep(releaseRefusalWait)).toBe(true);
    if (isWaitStep(olderEpochWait) && isWaitStep(releaseRefusalWait)) {
      expect(olderEpochWait.group).toBe(4);
      expect(releaseRefusalWait.group).toBe(4);
      expect(olderEpochWait.exit).not.toBe(releaseRefusalWait.exit);
    }
  });

  it('refuses to select M6 cover from historical Stop + absent cover alone until retention, M4, seal, slot ACKs, and inspection are satisfied [S5-4-RELEASE-PROOF, S5-M4-FENCE, S5-INGRESS-SEAL, S5-INSPECTION-NO-SEND, S5-INSPECTION-EXPIRE, S5-M6-REP]', () => {
    const needsRetention = decideIncarnationStep(
      buildBaseRetiringEvidence({
        stopRetention: 'pending',
        m4Fence: 'pending',
        ingressSeal: 'unsealed',
      })
    );
    expect(isOperationStep(needsRetention)).toBe(true);
    if (isOperationStep(needsRetention)) {
      expect(needsRetention.op).toBe('retainOriginalNanoHostStopInWorkspace');
    }

    const needsM4 = decideIncarnationStep(
      buildBaseRetiringEvidence({
        stopRetention: 'retained',
        m4Fence: 'pending',
        ingressSeal: 'unsealed',
      })
    );
    expect(isOperationStep(needsM4)).toBe(true);
    if (isOperationStep(needsM4)) {
      expect(needsM4.op).toBe('commitClosingSchedulerAttemptFence');
    }

    const needsSeal = decideIncarnationStep(
      buildBaseRetiringEvidence({
        stopRetention: 'retained',
        m4Fence: 'committed',
        ingressSeal: 'unsealed',
      })
    );
    expect(isOperationStep(needsSeal)).toBe(true);
    if (isOperationStep(needsSeal)) {
      expect(needsSeal.op).toBe('sealStoppedSandboxIngress');
    }

    const needsInspectionNoSend = decideIncarnationStep(
      buildBaseRetiringEvidence({
        queuedInspection: 'needs-workspace-no-send',
      })
    );
    expect(isOperationStep(needsInspectionNoSend)).toBe(true);
    if (isOperationStep(needsInspectionNoSend)) {
      expect(needsInspectionNoSend.op).not.toBe('worker-retirement.cover');
    }

    const needsInspectionExpire = decideIncarnationStep(
      buildBaseRetiringEvidence({
        queuedInspection: 'needs-slot-expiry',
      })
    );
    expect(isOperationStep(needsInspectionExpire)).toBe(true);
    if (isOperationStep(needsInspectionExpire)) {
      expect(needsInspectionExpire.op).not.toBe('worker-retirement.cover');
    }

    const needsVolumeInspection = decideIncarnationStep(
      buildBaseRetiringEvidence({
        inspection: 'required',
      })
    );
    if (isOperationStep(needsVolumeInspection)) {
      expect(['admitRetirementInspection', 'inspectDetachedStorage']).toContain(
        needsVolumeInspection.op
      );
      expect(needsVolumeInspection.op).not.toBe('worker-retirement.cover');
    } else {
      expect(isWaitStep(needsVolumeInspection)).toBe(true);
    }

    const readyForCover = decideIncarnationStep(buildBaseRetiringEvidence());
    expect(isOperationStep(readyForCover)).toBe(true);
    if (isOperationStep(readyForCover)) {
      expect(readyForCover.op).toBe('worker-retirement.cover');
    }
  });

  it('reaches M6 cover for an evicted idle incarnation whose creator attempt is already closed without reopening the creator [S5-M6-REP]', () => {
    const closedIdleReadyForCover = decideIncarnationStep(
      buildBaseRetiringEvidence({
        creatorAttemptPhase: 'closed',
        wholeIncarnationCause: 'incompatible-eviction',
        stop: 'exact',
        stopRetention: 'not-applicable',
        m4Fence: 'not-applicable',
        ingressSeal: 'sealed',
        queuedInspection: 'none',
        inspection: 'clean',
        cover: 'absent',
      })
    );
    expect(isOperationStep(closedIdleReadyForCover)).toBe(true);
    if (isOperationStep(closedIdleReadyForCover)) {
      expect(closedIdleReadyForCover.op).toBe('worker-retirement.cover');
    }
  });

  it('routes healthy accepted-final release, recovery release, collection loss, and unsubmitted refusal handoff while barring display-reason closes [S5-ORDINARY-RELEASE, S5-7-NO-FINAL-EXIT]', () => {
    const healthyAcceptedFinal = decideAttemptStep(
      buildBaseAttemptEvidence({
        phase: 'open',
        terminalCause: null,
        final: 'accepted',
        capture: 'saved',
        cover: 'absent',
        o18: 'not-applicable',
      })
    );
    expect(isOperationStep(healthyAcceptedFinal)).toBe(true);
    if (isOperationStep(healthyAcceptedFinal)) {
      expect(healthyAcceptedFinal.op).not.toBe('releaseCoreNanoHostRecoveryInDb');
      expect(healthyAcceptedFinal.op).not.toBe('applyWorkerCollectionLoss');
    }

    const recoveryRelease = decideAttemptStep(
      buildBaseAttemptEvidence({
        final: 'none',
        cover: 'idle',
        o18: 'cleaned',
        capture: 'saved',
      })
    );
    expect(isOperationStep(recoveryRelease)).toBe(true);
    if (isOperationStep(recoveryRelease)) {
      expect(recoveryRelease.op).toBe('releaseCoreNanoHostRecoveryInDb');
    }

    const collectionLoss = decideAttemptStep(
      buildBaseAttemptEvidence({
        final: 'none',
        cover: 'unknown',
        o18: 'cleaned',
        capture: 'lost',
      })
    );
    expect(isOperationStep(collectionLoss)).toBe(true);
    if (isOperationStep(collectionLoss)) {
      expect(collectionLoss.op).toBe('applyWorkerCollectionLoss');
    }

    const unsubmittedRefusalHandoff = decideAttemptStep(
      buildBaseAttemptEvidence({
        attemptId: SAMPLE_SUCCESSOR_ATTEMPT_ID,
        phase: 'open',
        submitted: false,
        terminalCause: null,
        deadlineExpired: false,
        final: 'none',
        workspaceTerminalFence: 'cancelled',
        o18: 'cleaned',
        releaseRefusal: 'predecessor-eligible',
      })
    );
    expect(isOperationStep(unsubmittedRefusalHandoff)).toBe(true);

    const displayOlderEpoch = decideAttemptStep(
      buildBaseAttemptEvidence({
        cover: 'absent',
        o18: 'pending',
        stop: 'older-unproved',
      })
    );
    expect(isOperationStep(displayOlderEpoch)).toBe(false);
    expect(isWaitStep(displayOlderEpoch)).toBe(true);

    const submittedReleaseRefused = decideAttemptStep(
      buildBaseAttemptEvidence({
        submitted: true,
        cover: 'absent',
        o18: 'pending',
        releaseRefusal: 'active',
      })
    );
    expect(isOperationStep(submittedReleaseRefused)).toBe(false);
    expect(isWaitStep(submittedReleaseRefused)).toBe(true);
  });

  it('advances an independently eligible post-cover consumer while another consumer waits and stops on unchanged owner refusal [S5-O18-CLEANED, S5-M6-REP]', async () => {
    const executedOps: string[] = [];
    let exposureSettled = false;
    let reads = 0;

    const port = {
      async readEvidence() {
        reads += 1;
        return {
          incarnation: buildBaseRetiringEvidence({
            creatorAttemptPhase: 'closed',
            cover: 'idle',
            o18: 'cleaned',
            capture: [{ memberId: SAMPLE_CREATOR_ATTEMPT_ID, status: 'pending' }],
            exposure: [
              {
                receiptId: 'vir_b_prelaunch',
                attemptId: SAMPLE_SUCCESSOR_ATTEMPT_ID,
                status: exposureSettled ? 'ended' : 'proof-ready',
              },
            ],
          }),
          attempts: [
            buildBaseAttemptEvidence({
              capture: 'pending',
              o18: 'cleaned',
              cover: 'idle',
            }),
          ],
        };
      },
      async execute(step: { readonly op: string }) {
        executedOps.push(step.op);
        if (step.op.includes('exposure') || step.op.includes('Vault')) {
          exposureSettled = true;
          return { outcome: 'applied' as const };
        }
        return { outcome: 'refused' as const };
      },
    } as unknown as CloseoutOwners;

    const outcome = await advanceCloseout(port, {
      incarnationId: SAMPLE_INCARNATION_KEY,
    } as unknown as CloseoutKey);

    expect(exposureSettled).toBe(true);
    expect(executedOps.length).toBeGreaterThanOrEqual(1);
    expect(reads).toBeLessThan(10);
    expect(outcome).not.toBe('settled');
  });
});
