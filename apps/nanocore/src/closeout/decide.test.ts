import { describe, expect, it } from 'vitest';
import { decideExposureStep } from './decide.js';
import type { AttemptEvidence, IncarnationEvidence } from './evidence.js';
import {
  advanceCloseout,
  type CloseoutOwners,
  decideAttemptStep,
  decideIncarnationStep,
} from './index.js';

const X = 'sbxi_unit';
const A = 'attempt_unit_a';

function retiring(overrides: Partial<IncarnationEvidence> = {}): IncarnationEvidence {
  return {
    incarnationId: X,
    creatorAttemptId: A,
    creatorAttemptPhase: 'closing',
    create: 'created',
    runtime: 'draining',
    attachment: 'storage',
    originEpoch: 'current',
    wholeIncarnationCause: 'turn-failed',
    urgentRevocation: 'none',
    releaseRefusal: 'none',
    run: 'fenced',
    capture: [{ memberId: A, status: 'saved' }],
    memberClose: 'settled',
    selection: 'none',
    bridge: 'closed',
    cleanup: 'none',
    stop: 'none',
    hostResultAck: 'not-applicable',
    stopRetention: 'none',
    m4Fence: 'none',
    ingressSeal: 'unsealed',
    queuedInspection: 'none',
    inspection: 'not-required',
    cover: 'absent',
    o18: 'pending',
    exposure: [],
    ...overrides,
  };
}

const stopped = {
  cleanup: 'result',
  stop: 'exact',
  stopRetention: 'retained',
  m4Fence: 'committed',
  ingressSeal: 'sealed',
  hostResultAck: 'acknowledged',
} as const satisfies Partial<IncarnationEvidence>;

function attempt(overrides: Partial<AttemptEvidence> = {}): AttemptEvidence {
  return {
    attemptId: A,
    incarnationId: X,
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
  };
}

function opOf(step: unknown): string | null {
  return typeof step === 'object' && step !== null && 'op' in step ? String(step.op) : null;
}

function groupOf(step: unknown): number | null {
  return typeof step === 'object' && step !== null && 'group' in step ? Number(step.group) : null;
}

describe('decideIncarnationStep', () => {
  it.each<[string, Partial<IncarnationEvidence>, string]>([
    [
      'K24 urgent containment before any other row',
      { urgentRevocation: 'pending', stop: 'conflict' },
      'revokeCredentialBinding',
    ],
    [
      'K5 positive pre-grant proof after the closing fence',
      { runtime: 'absent', create: 'pre-grant-no-send' },
      'retirePreGrantCreate',
    ],
    [
      'K6 consumed failed Create',
      { runtime: 'absent', create: 'failed-consumed' },
      'create-failed',
    ],
    [
      'K4 possibly-sent Create with a retire cause',
      { runtime: 'absent', create: 'possibly-sent' },
      'settleCreatePreparationForCloseout',
    ],
    [
      'K8 whole-incarnation decision drains a resident',
      { runtime: 'accepting' },
      'drainNanoHostSandboxAdmission',
    ],
    [
      'K8 an unknown member close is a recorded cause',
      { runtime: 'member-draining', wholeIncarnationCause: 'none', memberClose: 'unknown' },
      'drainNanoHostSandboxAdmission',
    ],
    [
      'K9 selection recheck before the member close',
      {
        runtime: 'member-draining',
        wholeIncarnationCause: 'none',
        selection: 'needs-recheck',
        memberClose: 'pending',
      },
      'assertCurrentSchedulerRetirementSelection',
    ],
    [
      'K9 member close',
      { runtime: 'member-draining', wholeIncarnationCause: 'none', memberClose: 'pending' },
      'member-close',
    ],
    [
      'K9 departure capture after the member close',
      {
        runtime: 'member-draining',
        wholeIncarnationCause: 'none',
        capture: [{ memberId: A, status: 'pending' }],
      },
      'capture.collect',
    ],
    ['K8 pre-Stop M4 authority closure', { run: 'active' }, 'markSchedulerExecutionAttemptClosing'],
    [
      'K22 capture before planned Delete',
      { capture: [{ memberId: A, status: 'pending' }] },
      'capture.collect',
    ],
    ['K10 one claim on the origin epoch', {}, 'cleanup.claim'],
    [
      'K3 closed idle creator goes through the original idle journal',
      { creatorAttemptPhase: 'closed', wholeIncarnationCause: 'incompatible-eviction' },
      'beginIdleCleanupJournal',
    ],
    [
      'K11 fresh historical observation across epochs',
      { originEpoch: 'changed', capture: [{ memberId: A, status: 'pending' }] },
      'stopObservation',
    ],
    [
      'K24 contained revocation skips the capture wait',
      { urgentRevocation: 'contained', capture: [{ memberId: A, status: 'unknown' }] },
      'cleanup.claim',
    ],
    ['K14 consume a new Delete result', { cleanup: 'result' }, 'consumeResult'],
    [
      'K16 Workspace Stop retention first',
      { cleanup: 'result', stop: 'exact' },
      'retainOriginalNanoHostStopInWorkspace',
    ],
    [
      'K16 post-proof M4 fence second',
      { ...stopped, m4Fence: 'pending' },
      'commitClosingSchedulerAttemptFence',
    ],
    ['K16 Native seal third', { ...stopped, ingressSeal: 'unsealed' }, 'sealStoppedSandboxIngress'],
    [
      'K17 sealed queued inspection Workspace no-send',
      { ...stopped, queuedInspection: 'needs-workspace-no-send' },
      'recordOriginalNanoHostInspectionNoSend',
    ],
    [
      'K17 sealed queued inspection slot expiry',
      { ...stopped, queuedInspection: 'needs-slot-expiry' },
      'expireNanoHostSealedInspectionSlot',
    ],
    [
      'K19 inspection admission',
      { ...stopped, inspection: 'required' },
      'admitRetirementInspection',
    ],
    [
      'K19 inspection of detached bytes',
      { ...stopped, inspection: 'admitted' },
      'inspectDetachedStorage',
    ],
    [
      'K20 cover once the chain is complete',
      { ...stopped, inspection: 'clean' },
      'worker-retirement.cover',
    ],
    [
      'K19 a missing inspection result still reaches the cover',
      { ...stopped, inspection: 'missing' },
      'worker-retirement.cover',
    ],
    [
      'K20 qualified historical Stop reaches the cover',
      { ...stopped, stop: 'qualified-historical' },
      'worker-retirement.cover',
    ],
    [
      'K7 compute-only skips inspection and cover',
      { ...stopped, attachment: 'compute-only', inspection: 'required' },
      'o18.physical-cleaned',
    ],
    ['K21 O18 after the cover', { ...stopped, cover: 'idle' }, 'o18.physical-cleaned'],
    [
      'K21 finish-cleanup after physical-cleaned',
      { ...stopped, cover: 'unknown', o18: 'cleaned' },
      'o18.finish-cleanup',
    ],
  ])('%s', (_name, overrides, expected) => {
    expect(opOf(decideIncarnationStep(retiring(overrides)))).toBe(expected);
  });

  it.each<[string, Partial<IncarnationEvidence>, number, string]>([
    [
      'an authorized launch waits on its Create',
      {
        runtime: 'absent',
        create: 'pending',
        creatorAttemptPhase: 'open',
        wholeIncarnationCause: 'none',
      },
      1,
      'Create outcome',
    ],
    ['admitted work not yet joined', { run: 'closing' }, 1, 'admitted work joined'],
    [
      'capture outcome unknown',
      { capture: [{ memberId: A, status: 'unknown' }] },
      1,
      'capture receipt or authorized discard',
    ],
    ['claimed Delete without a result', { cleanup: 'committed' }, 2, 'Stop result'],
    [
      'possibly accepted Delete waits on its stored ID',
      { cleanup: 'possibly-accepted' },
      2,
      'Delete result by its stored ID',
    ],
    [
      'the Host result ACK yields before inspection',
      { ...stopped, hostResultAck: 'pending', inspection: 'required' },
      2,
      'Host result ACK',
    ],
    [
      'a dispatched sealed inspection slot is not no-send',
      { ...stopped, queuedInspection: 'dispatched' },
      2,
      'sealed inspection slot no-send',
    ],
    [
      'an unready O18 target',
      { ...stopped, cover: 'idle', o18: 'target-not-ready' },
      2,
      'ready target',
    ],
    ['conflicting Stop proof', { stop: 'conflict' }, 3, 'consistent Stop proof'],
    ['conflicting cover', { cover: 'conflict' }, 3, 'consistent cover'],
    ['older-epoch Stop unproved', { stop: 'older-unproved' }, 4, 'older-epoch Stop proof'],
    [
      'release refusal kept while its resident row exists',
      { releaseRefusal: 'active' },
      4,
      'refusal handoff',
    ],
    [
      'an unknown member close after Stop is never fabricated',
      { ...stopped, memberClose: 'unknown' },
      4,
      'member close outcome',
    ],
  ])('waits: %s', (_name, overrides, group, missing) => {
    const step = decideIncarnationStep(retiring(overrides));
    expect(groupOf(step)).toBe(group);
    expect(step).toMatchObject({ missing, subject: expect.any(String), owner: expect.any(String) });
  });

  it('separates the two scoped interventions by their exits', () => {
    const older = decideIncarnationStep(retiring({ stop: 'older-unproved' }));
    const refusal = decideIncarnationStep(retiring({ releaseRefusal: 'active' }));
    expect(older).toMatchObject({ exit: 'governed-abandonment' });
    expect(refusal).toMatchObject({ exit: 'refusal-handoff' });
  });

  it.each<[string, Partial<IncarnationEvidence>]>([
    ['healthy accepting resident', { runtime: 'accepting', wholeIncarnationCause: 'none' }],
    ['member path complete', { runtime: 'member-draining', wholeIncarnationCause: 'none' }],
    ['no-effect Create disposed', { runtime: 'absent', create: 'disposed' }],
    ['O18 finished', { ...stopped, cover: 'idle', o18: 'finished' }],
  ])('settles: %s', (_name, overrides) => {
    expect(decideIncarnationStep(retiring(overrides))).toBe('settled');
  });
});

describe('decideExposureStep', () => {
  it('ends a sink only on its own proof', () => {
    expect(opOf(decideExposureStep({ receiptId: 'r', attemptId: A, status: 'proof-ready' }))).toBe(
      'endVaultReceiptExposure'
    );
    expect(groupOf(decideExposureStep({ receiptId: 'r', attemptId: A, status: 'open' }))).toBe(2);
    expect(decideExposureStep({ receiptId: 'r', attemptId: A, status: 'ended' })).toBe('settled');
  });
});

describe('decideAttemptStep', () => {
  it.each<[string, Partial<AttemptEvidence>, string]>([
    [
      'K1 healthy accepted final',
      {
        phase: 'open',
        terminalCause: null,
        final: 'accepted',
        cover: 'absent',
        o18: 'not-applicable',
      },
      'releaseTerminalAttempt',
    ],
    ['K2 unused preparation', { submitted: false }, 'releaseUnusedPreparation'],
    ['K26 recovery release with a saved capture', {}, 'releaseCoreNanoHostRecoveryInDb'],
    [
      'K26 recovery release with an authorized discard',
      { capture: 'discarded', cover: 'unknown', o18: 'finished' },
      'releaseCoreNanoHostRecoveryInDb',
    ],
    ['S5-7 collection loss', { capture: 'lost', cover: 'unknown' }, 'applyWorkerCollectionLoss'],
    [
      'K27 proved unsubmitted refusal handoff',
      {
        phase: 'open',
        submitted: false,
        terminalCause: null,
        releaseRefusal: 'predecessor-eligible',
        workspaceTerminalFence: 'cancelled',
      },
      'handoffSandboxReleaseRefusal',
    ],
  ])('%s', (_name, overrides, expected) => {
    expect(opOf(decideAttemptStep(attempt(overrides)))).toBe(expected);
  });

  it.each<[string, Partial<AttemptEvidence>, number]>([
    ['a running attempt', { phase: 'open', terminalCause: null }, 1],
    ['the closing fence is missing', { m4Fence: 'pending' }, 1],
    ['the turn-start-failed input is not consumed', { turnStartFailedInputConsumed: false }, 1],
    ['capture is pending', { capture: 'pending' }, 1],
    ['no cover yet', { cover: 'absent', o18: 'pending' }, 2],
    ['cover without physical-cleaned', { o18: 'pending' }, 2],
    [
      'a display older-epoch reason never releases',
      { cover: 'absent', o18: 'pending', stop: 'older-unproved' },
      4,
    ],
    ['an active refusal', { releaseRefusal: 'active' }, 4],
    [
      'refusal handoff without its Workspace fence',
      { submitted: false, terminalCause: null, releaseRefusal: 'predecessor-eligible' },
      4,
    ],
  ])('waits: %s', (_name, overrides, group) => {
    expect(groupOf(decideAttemptStep(attempt(overrides)))).toBe(group);
  });

  it('settles a closed attempt', () => {
    expect(decideAttemptStep(attempt({ phase: 'closed' }))).toBe('settled');
  });
});

describe('advanceCloseout', () => {
  function portOver(
    states: Array<{ incarnation: IncarnationEvidence | null; attempts: AttemptEvidence[] }>,
    refuse: (op: string) => boolean
  ) {
    const executed: string[] = [];
    let index = 0;
    let reads = 0;
    const port: CloseoutOwners = {
      async readEvidence() {
        reads += 1;
        return states[Math.min(index, states.length - 1)]!;
      },
      async execute(step) {
        executed.push(step.op);
        if (refuse(step.op)) return { outcome: 'refused' };
        index += 1;
        return { outcome: 'applied' };
      },
    };
    return { port, executed, reads: () => reads };
  }

  it('walks owner commits until the first wait', async () => {
    const { port, executed } = portOver(
      [
        { incarnation: retiring({ cleanup: 'result' }), attempts: [] },
        { incarnation: retiring({ cleanup: 'result', stop: 'exact' }), attempts: [] },
        { incarnation: retiring({ ...stopped, hostResultAck: 'pending' }), attempts: [] },
      ],
      () => false
    );
    const result = await advanceCloseout(port, { incarnationId: X });
    expect(executed).toEqual(['consumeResult', 'retainOriginalNanoHostStopInWorkspace']);
    expect(result).toMatchObject({ group: 2, missing: 'Host result ACK' });
  });

  it('advances an independent consumer while another refuses, without repeating the refusal', async () => {
    const before = retiring({
      ...stopped,
      cover: 'idle',
      o18: 'cleaned',
      exposure: [{ receiptId: 'r1', attemptId: A, status: 'proof-ready' }],
    });
    const after = {
      ...before,
      exposure: [{ receiptId: 'r1', attemptId: A, status: 'ended' as const }],
    };
    const { port, executed, reads } = portOver(
      [
        { incarnation: before, attempts: [attempt({ capture: 'pending' })] },
        { incarnation: after, attempts: [attempt({ capture: 'pending' })] },
      ],
      (op) => op === 'o18.finish-cleanup'
    );
    const result = await advanceCloseout(port, { incarnationId: X });
    expect(executed).toEqual(['o18.finish-cleanup', 'endVaultReceiptExposure']);
    expect(reads()).toBe(2);
    expect(result).toMatchObject({ group: 3, exit: 'driver-fact-change' });
  });

  it('settles when every track is settled', async () => {
    const { port, executed } = portOver(
      [
        {
          incarnation: retiring({ ...stopped, cover: 'idle', o18: 'finished' }),
          attempts: [attempt({ phase: 'closed' })],
        },
      ],
      () => false
    );
    expect(await advanceCloseout(port, { incarnationId: X })).toBe('settled');
    expect(executed).toEqual([]);
  });

  it('turns an applied step with an unchanged verdict into an invalid-authority wait', async () => {
    const executed: string[] = [];
    const port: CloseoutOwners = {
      async readEvidence() {
        return { incarnation: retiring(), attempts: [] };
      },
      async execute(step) {
        executed.push(step.op);
        return { outcome: 'applied' };
      },
    };
    const result = await advanceCloseout(port, { incarnationId: X });
    expect(executed).toEqual(['cleanup.claim']);
    expect(result).toMatchObject({ group: 3, owner: 'cleanup.claim', subject: X });
  });
});
