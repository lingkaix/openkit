import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type { HostObjectStatus } from '@openkit/worker-protocol';
import { describe, expect, it } from 'vitest';

import {
  type DesiredBoundObligation as Duty,
  decideDesiredObjectTransition,
  type DesiredObjectDecideEvent as Event,
  type DesiredObjectDecideOutput as Output,
  type DesiredObjectRecordState as Row,
  type DesiredObjectDecisionState as State,
} from './desired-object-decide.js';

type Kind = Row['kind'];

// Internal decision test. Expectations come from desired-settle S1–S10 and
// the object exchange contract. No production transition builds a starting row.
const createdAt = '2026-12-14T00:00:00.000Z';
const observedAt = '2026-12-14T00:00:05.000Z';
const epoch = 'hepoch_01950000-0000-7000-8000-000000000010';
const successor = 'hepoch_01950000-0000-7000-8000-000000000011';
const ready = {
  targetId: 'host-1',
  deploymentId: 'deployment-1',
  identityId: 'host-1',
  physicalEpoch: epoch,
  connectionGeneration: 4,
  receiptStoreId: 'store-1',
  connectionId: 'connection-4',
};
const imageDigest = `sha256:${'a'.repeat(64)}`;
const sandbox = 'sbxi_01950000-0000-7000-8000-000000000041';
const create = 'c'.repeat(64);
const deletion = 'd'.repeat(64);
const ids = { image: 'a'.repeat(64), sandbox, transfer: 'b'.repeat(64), storage: 'e'.repeat(64) };
const specs = {
  image: { operation: 'acquire', imageReference: 'local/image:1' },
  sandbox: {
    incarnationId: sandbox,
    sandboxId: sandbox,
    backendSessionId: sandbox,
    originPhysicalEpoch: epoch,
    createRequestId: create,
    deleteRequestId: deletion,
    attemptId: 'attempt-1',
    leaseId: 'lease-1',
    packageSnapshotId: 'package-1',
    sandboxBindingRef: 'binding-1',
    sandboxIntegrationBindingRef: 'integration-1',
    imageDigest,
    policyIntent: { additionalNetworkEndpoints: [], additionalFilesystemGrants: [] },
    storage: {
      storageRef: 'storage-1',
      attachmentGeneration: 1,
      layoutDigest: imageDigest,
      scopeDigest: imageDigest,
      targets: [{ target: '/work', volumeRef: 'volume-1' }],
    },
  },
  storage: { operation: 'inspect', storageRef: 'storage-1', attachmentGeneration: 1 },
  transfer: {
    operation: 'export',
    incarnationId: sandbox,
    sandboxId: sandbox,
    relativePath: 'result.txt',
    slot: 'result',
    presence: 'required',
    purpose: 'terminal',
    maxByteLength: 100,
    finalStatusAccepted: true,
  },
};
const kinds = ['image', 'sandbox', 'storage', 'transfer'] as const;
const obligationKinds = {
  image: 'image-acquire',
  sandbox: 'sandbox-allocation',
  storage: 'retirement-inspection',
  transfer: 'transfer-step',
} as const;

function duty(kind: Kind): Duty {
  return {
    kind: obligationKinds[kind],
    obligationId: `original-step-${kind}`,
    occurrenceId: kind === 'sandbox' ? create : ids[kind],
    open: true,
    receiptRequired: kind === 'storage',
  };
}

function initial(kind: Kind): State {
  return {
    kind,
    objectId: ids[kind],
    targetId: ready.targetId,
    currentRevision: 17,
    authoritativeReady: ready,
    existing: null,
  };
}

function stored(kind: Kind, changes: Partial<Row> = {}): State {
  const observed = changes.contactLevel === 2;
  const evidence = {
    releaseProved: false,
    retainedExactStopProof: null,
    lastObservedEpoch: observed ? epoch : null,
    lastObservedSeq: observed ? 20 : null,
    lastObservedAttempt: observed ? 1 : null,
    forgetSentRevision: null,
    lastSentRevision: null,
    settlementMeta: null,
  };
  return {
    ...initial(kind),
    existing: {
      targetId: ready.targetId,
      objectId: ids[kind],
      kind,
      want: 'run',
      spec: specs[kind],
      specDigest: sha256CanonicalJson(specs[kind]),
      desiredRevision: 12,
      contactLevel: 0,
      originEpochId: epoch,
      incarnationId: kind === 'sandbox' ? sandbox : null,
      createRequestId: kind === 'sandbox' ? create : null,
      stepOutcome: { state: 'open' },
      handoff: { state: 'none' },
      allocationState: kind === 'sandbox' ? 'open' : 'none',
      obligations: [duty(kind)],
      lastStatus:
        changes.contactLevel === 2
          ? {
              id: ids[kind],
              kind,
              phase: 'attempting',
              attempt: 1,
              step: 'started',
              startedAtMs: 1000,
              deadlineMs: 60000,
            }
          : null,
      ...evidence,
      refusalRecords: [],
      createdAt,
      updatedAt: createdAt,
      settledAt: null,
      forgottenAt: null,
      ...changes,
    },
  };
}

type Keyed = Exclude<Event, { kind: 'sync-emit' }>;
type Body<T> = T extends Keyed ? Omit<T, 'originalKey' | 'inputDigest' | 'observedAt'> : never;
type Withdrawal = Extract<Event, { kind: 'withdraw' }>;
function keyed(kind: Kind, body: Body<Keyed>): Keyed {
  const key =
    body.kind === 'sync-report'
      ? {
          kind: 'revision' as const,
          key: `sync:${body.syncEpoch}:${body.connectionGeneration}:${body.syncSeq}`,
        }
      : { kind: 'host-desired-object' as const, key: `${body.kind}:${ids[kind]}` };
  return {
    ...body,
    originalKey: { ...key, scope: ready.targetId },
    inputDigest: sha256CanonicalJson({ target: ready.targetId, objectId: ids[kind], body }),
    observedAt,
  };
}

// Only negative controls remove a field. Start from the same complete input
// and check that the property was actually present before deleting it.
function without<T extends object>(input: T, field: string): T {
  expect(Object.hasOwn(input, field)).toBe(true);
  const partial = structuredClone(input);
  Reflect.deleteProperty(partial, field);
  return partial;
}

function admit(kind: Kind, pinnedReady: State['authoritativeReady'] = ready) {
  const body = {
    kind: 'admit' as const,
    initialWant: 'run' as const,
    originEpochId: null,
    initialSettlementMeta: null,
    spec: specs[kind],
    specDigest: sha256CanonicalJson(specs[kind]),
    incarnationId: kind === 'sandbox' ? sandbox : null,
    createRequestId: kind === 'sandbox' ? create : null,
    pinnedReady,
    initialObligations: [duty(kind)],
    admitAllocation: kind === 'sandbox',
  };
  return keyed(kind, body);
}

function withdraw(
  kind: Kind,
  reason: Withdrawal['reason'] = 'advance-want',
  explicitObligation: Duty | null = null
) {
  const body = {
    kind: 'withdraw' as const,
    reason,
    targetWant: 'absent' as const,
    explicitObligation,
    settlementMetaPatch: null,
  };
  return keyed(kind, body);
}

const emit = {
  kind: 'sync-emit',
  syncEpoch: epoch,
  syncSeq: 21,
  sentRevision: 17,
  observedAt,
} as const;
function reportEvidence(refusalEpoch: string) {
  return {
    refusalEpoch,
    acquisitionDecisionDigest: null,
    awaitsAttachedStorageDelete: false,
    sandboxStopHandoffDigest: null,
    sandboxStopHandoffProjection: null,
    observer: null,
    sanitizedStorageResult: null,
    epochReplacementFenceVerified: false,
    operatorFenceAttestationVerified: false,
    contradictoryFinal: null,
  };
}
function report(kind: Kind, status: HostObjectStatus | null, applied = 17, seq = 22) {
  return keyed(kind, {
    kind: 'sync-report',
    ...reportEvidence(epoch),
    syncEpoch: epoch,
    connectionGeneration: 4,
    syncSeq: seq,
    appliedDesiredRevision: applied,
    status,
    requiresPreparedImageHandoff: kind === 'image',
  });
}

function neverStarted(kind: Kind, applied: number) {
  return report(
    kind,
    { id: ids[kind], kind, phase: 'absent', proof: { kind: 'never_started' } },
    applied
  );
}
function unknown(kind: Kind, seq = 22) {
  return report(
    kind,
    {
      id: ids[kind],
      kind,
      phase: 'unknown',
      attempt: 1,
      what: 'result unavailable',
      inspection: 'inconclusive',
    },
    17,
    seq
  );
}
function imageSuccess(digest: string | null, seq = 22) {
  return report(
    'image',
    {
      id: ids.image,
      kind: 'image',
      phase: 'succeeded',
      attempt: 1,
      result: digest === null ? {} : { digest },
    },
    17,
    seq
  );
}

function committedState(state: State, result: Output): State {
  return {
    ...state,
    existing: result.nextObject,
    currentRevision: result.nextRevision,
  };
}

function noEffects(out: Output) {
  expect(out.stepTransitions).toEqual([]);
  expect(out.allocationTransitions).toEqual([]);
  expect(out.handoffsToStart).toEqual([]);
}

function decide(state: State, event: Event) {
  const before = structuredClone({ state, event });
  const out = decideDesiredObjectTransition(state, event);
  expect({ state, event }).toEqual(before);
  expect(decideDesiredObjectTransition(state, event)).toEqual(out);
  const prior = state.existing;
  const next = out.nextObject;
  // I1. A report or command cannot change the original occurrence.
  if (next) {
    expect([next.targetId, next.objectId, next.kind]).toEqual([
      state.targetId,
      state.objectId,
      state.kind,
    ]);
    if (prior) {
      for (const key of [
        'originEpochId',
        'incarnationId',
        'createRequestId',
        'specDigest',
        'spec',
        'createdAt',
      ] as const) {
        expect(next[key], key).toEqual(prior[key]);
      }
    }
    // I2. Exposure never falls. Only a later revision can carry a new want.
    const order = { run: 0, absent: 1, forget: 2 };
    if (prior) {
      expect(order[next.want]).toBeGreaterThanOrEqual(order[prior.want]);
      expect(next.contactLevel).toBeGreaterThanOrEqual(prior.contactLevel);
    }
    if (next.want !== prior?.want) {
      expect(out.nextRevision).toBeGreaterThan(state.currentRevision);
      expect(next.desiredRevision).toBe(out.nextRevision);
    }
    // I3. No bound duty or allocation may remain open at Forget.
    if (next.want === 'forget') {
      expect(next.obligations.filter((o) => o.open)).toEqual([]);
      expect(next.allocationState).not.toBe('open');
      expect(next.handoff.state).not.toBe('pending');
    }
    // I4. Neither a new observation nor cleanup rewrites an adjudicated outcome.
    if (prior && prior.stepOutcome.state !== 'open')
      expect(next.stepOutcome).toEqual(prior.stepOutcome);
    if (out.refusalRecord?.disposition === 'non-proof') {
      expect(next.lastStatus).toEqual(prior?.lastStatus);
      expect(next.stepOutcome).toEqual(prior?.stepOutcome);
      expect(out.waiterAnswers).toEqual([]);
      expect(out.stepTransitions).toEqual([]);
    }
  }
  const bound = [...(prior?.obligations ?? []), ...(next?.obligations ?? [])];
  for (const step of out.stepTransitions) {
    expect(
      bound.some((o) => o.obligationId === step.obligationId && o.kind === step.obligationKind)
    ).toBe(true);
  }
  for (const allocation of out.allocationTransitions)
    expect(allocation.createRequestId).toBe(create);
  // I5. No answer from a refused observation or an unconfirmed handoff.
  for (const answer of out.waiterAnswers) {
    expect(answer.objectId).toBe(state.objectId);
    expect(answer.revision).toBe(out.nextRevision);
    if (answer.obligationId !== null)
      expect(bound.map((o) => o.obligationId)).toContain(answer.obligationId);
    if (answer.outcome.state === 'succeeded') expect(next?.handoff.state).not.toBe('pending');
  }
  // B-1: receipt, digest conflict and exact replay belong to the outer writer.
  // The pure decision only describes the requested transition.
  if (out.disposition === 'no-change') {
    noEffects(out);
    expect(next).toEqual(prior);
    expect(out.nextRevision).toBe(state.currentRevision);
  }
  return out;
}

function refused(state: State, event: Event) {
  const out = decide(state, event);
  expect(out.disposition).toBe('refused');
  expect(out.refusalError?.code).toBeTruthy();
  expect(out.nextRevision).toBe(state.currentRevision);
  expect(out.nextObject).toEqual(state.existing);
  expect(out.waiterAnswers).toEqual([]);
  noEffects(out);
}

function expectStep(out: Output, kind: Kind, outcome: Row['stepOutcome']['state']) {
  expect(out.stepTransitions).toContainEqual(
    expect.objectContaining({
      obligationId: duty(kind).obligationId,
      obligationKind: obligationKinds[kind],
      outcome: expect.objectContaining({ state: outcome }),
    })
  );
}

function expectNoProof(out: Output, kind: Kind) {
  expect(out.refusalRecord).toMatchObject({
    objectId: ids[kind],
    seq: 22,
    disposition: 'non-proof',
  });
  expect(out.nextObject?.want).toBe('absent');
  expect(out.nextObject?.stepOutcome.state).toBe('open');
  expect(out.nextObject?.obligations).toContainEqual(duty(kind));
}

// The Cartesian table has seven independent starting states per kind. The same
// withdrawal and emission edges are checked from both sides of first exposure.
const phases = [
  { want: 'run', contactLevel: 0 },
  { want: 'run', contactLevel: 1 },
  { want: 'run', contactLevel: 2 },
  { want: 'absent', contactLevel: 1 },
  { want: 'absent', contactLevel: 2 },
] as const;
// The nonzero-contact rows in this table have already been emitted at r12.
const sentAt12 = { lastSentRevision: 12 };
const sentForgetAt12 = { ...sentAt12, forgetSentRevision: 12 };
const table = kinds.flatMap((kind) => [
  { name: `${kind}/missing`, state: initial(kind) },
  {
    name: `${kind}/forget/cancelled`,
    state: stored(kind, {
      contactLevel: 1,
      want: 'forget',
      ...sentForgetAt12,
      settledAt: createdAt,
      stepOutcome: {
        state: 'cancelled',
        reason: 'withdrawn before exposure',
        settledAt: createdAt,
      },
      obligations: [{ ...duty(kind), open: false }],
      allocationState: kind === 'sandbox' ? 'closed-cancelled' : 'none',
    }),
  },
  ...phases.map(({ want, contactLevel }) => ({
    name: `${kind}/${want}/${contactLevel}`,
    state: stored(kind, {
      want,
      contactLevel,
      ...(contactLevel === 0 ? {} : sentAt12),
    }),
  })),
]);

// B-1: neither a physical epoch nor caller-supplied origin identifies a Ready
// connection. Keep omitted and explicit null separate at the decision boundary.
it.each([
  { label: 'epoch only', stored: { authoritativeEpoch: epoch }, origin: {} },
  { label: 'origin only', stored: {}, origin: { originEpochId: epoch } },
  { label: 'explicit null origin', stored: {}, origin: { originEpochId: null } },
  { label: 'omitted origin', stored: {}, origin: {} },
])('[B-1] missing both Ready facts refuses Run: $label', ({ stored, origin }) => {
  const state = { ...initial('image'), authoritativeReady: null, ...stored };
  const event = {
    ...admit('image', null),
    initialWant: 'run' as const,
    initialSettlementMeta: null,
    ...origin,
  };
  refused(state, Object.hasOwn(origin, 'originEpochId') ? event : without(event, 'originEpochId'));
});

describe('desired object state × event', () => {
  it.each(table)('$name', ({ state }) => {
    const { kind, existing } = state;
    if (!existing) {
      const accepted = decide(state, admit(kind));
      expect(accepted.disposition).toBe('mutated');
      expect(accepted.nextObject).toMatchObject({
        want: 'run',
        contactLevel: 0,
        originEpochId: epoch,
        obligations: [duty(kind)],
        spec: specs[kind],
        specDigest: sha256CanonicalJson(specs[kind]),
      });
      if (kind === 'sandbox') expect(accepted.nextObject?.allocationState).toBe('open');
      refused({ ...state, authoritativeReady: null }, admit(kind));
      refused(state, admit(kind, null));
      refused(state, admit(kind, { ...ready, physicalEpoch: successor }));
      refused(state, admit(kind, { ...ready, connectionId: 'replaced' }));
      refused(state, admit(kind, { ...ready, targetId: 'host-2' }));
      return;
    }
    const emitted = decide(state, emit);
    expect(emitted.nextObject?.contactLevel).toBe(Math.max(1, existing.contactLevel));
    expect(emitted.nextObject?.want).toBe(existing.want);
    expect(emitted.nextRevision).toBe(state.currentRevision);
    expect(emitted.disposition).toBe(existing.contactLevel === 0 ? 'mutated' : 'no-change');
    expect(emitted.waiterAnswers).toEqual([]);
    noEffects(emitted);
    const repeated = decide(committedState(state, emitted), { ...emit, syncSeq: 23 });
    expect(repeated.disposition).toBe('no-change');

    if (existing.want === 'forget') {
      const late = decide(state, unknown(kind));
      expect(late.nextObject?.want).toBe('forget');
      expect(late.stepTransitions).toEqual([]);
      expect(late.waiterAnswers.some((a) => a.outcome.state !== 'cancelled')).toBe(false);
      return;
    }
    if (existing.want === 'run' && existing.contactLevel === 2) {
      // A new inventory sequence alone is not a durable change (S9).
      const heartbeat = decide(state, report(kind, existing.lastStatus));
      expect(heartbeat.disposition).toBe('no-change');
      expect(heartbeat.waiterAnswers).toEqual([]);
    }
    if (existing.want === 'absent') {
      expectNoProof(decide(state, neverStarted(kind, existing.desiredRevision - 1)), kind);
      if (existing.contactLevel === 2) {
        expectNoProof(decide(state, neverStarted(kind, existing.desiredRevision)), kind);
      }
      return;
    }
    const reasons: Withdrawal['reason'][] = ['advance-want', 'turn-cancel'];
    if (kind === 'sandbox') reasons.push('withdraw-allocation', 'turn-cleanup');
    if (kind === 'image') reasons.push('image-abandon');
    for (const reason of reasons) {
      const out = decide(state, withdraw(kind, reason));
      expect(out.disposition, reason).toBe('mutated');
      if (existing.contactLevel > 0) {
        expect(out.nextObject).toMatchObject({
          want: 'absent',
          stepOutcome: { state: 'open' },
          obligations: [duty(kind)],
        });
        expect(out.stepTransitions).toEqual([]);
        expect(out.allocationTransitions).toEqual([]);
        expect(out.waiterAnswers).toEqual([]);
        if (kind === 'sandbox') expect(out.nextObject?.allocationState).toBe('open');
      } else {
        expect(out.nextObject?.want).toBe('forget');
        expectStep(out, kind, 'cancelled');
        if (kind === 'sandbox') {
          expect(out.nextObject?.allocationState).toBe('closed-cancelled');
          expect(out.allocationTransitions).toMatchObject([
            { createRequestId: create, nextState: 'closed-cancelled' },
          ]);
        }
      }
    }
  });
});

const idle: Duty = {
  kind: 'idle-delete',
  occurrenceId: deletion,
  obligationId: 'original-delete',
  open: true,
  receiptRequired: true,
};
const deleting = stored('sandbox', {
  contactLevel: 2,
  want: 'absent',
  allocationState: 'settled-ready',
  obligations: [idle],
});
function stop(incarnationId: string, originPhysicalEpoch: string) {
  return report('sandbox', {
    id: sandbox,
    kind: 'sandbox',
    phase: 'absent',
    proof: {
      kind: 'exact_stop',
      incarnationId,
      sandboxId: sandbox,
      originPhysicalEpoch,
      observingPhysicalEpoch: epoch,
      writerObservation: {},
    },
  });
}

const pending = stored('image', {
  contactLevel: 2,
  handoff: {
    state: 'pending',
    handoffKind: 'image-prepared',
    originalKey: ids.image,
    resultDigest: imageDigest,
  },
  stepOutcome: { state: 'succeeded', imageDigest, settledAt: createdAt },
  settledAt: createdAt,
  obligations: [{ ...duty('image'), open: false }],
  lastStatus: {
    id: ids.image,
    kind: 'image',
    phase: 'succeeded',
    attempt: 1,
    result: { digest: imageDigest },
  },
});

function complete(
  receiverDecision: 'committed' | 'refused',
  handoffOriginalKey = ids.image,
  resultDigest = imageDigest
) {
  return keyed('image', {
    kind: 'complete-handoff',
    handoffKind: 'image-prepared',
    handoffOriginalKey,
    resultDigest,
    ...(receiverDecision === 'refused'
      ? { receiverDecision, refusalReason: 'Native receiver refused the handoff' }
      : { receiverDecision }),
  });
}

describe('evidence and original duties', () => {
  it('requires the idle occurrence both at registration and when consuming a Stop', () => {
    refused(
      stored('sandbox', { contactLevel: 1 }),
      withdraw('sandbox', 'idle-delete', { ...idle, occurrenceId: null })
    );
    for (const event of [
      stop('another-incarnation', epoch),
      stop(sandbox, successor),
      neverStarted('sandbox', 17),
    ]) {
      const out = decide(deleting, event);
      expect(out.refusalRecord?.disposition).toBe('non-proof');
      expect(out.nextObject?.obligations).toContainEqual(idle);
      expect(out.nextObject?.want).toBe('absent');
    }
    const proved = decide(deleting, stop(sandbox, epoch));
    expect(proved.stepTransitions).toContainEqual(
      expect.objectContaining({
        obligationId: idle.obligationId,
        outcome: expect.objectContaining({ state: 'succeeded' }),
      })
    );
  });

  it('allows never_started only after this Host applied the withdrawal', () => {
    const sentWithdrawal = {
      contactLevel: 1 as const,
      want: 'absent' as const,
      lastSentRevision: 12,
    };
    const state = stored('sandbox', sentWithdrawal);
    const out = decide(state, neverStarted('sandbox', 12));
    expect(out.nextObject?.want).toBe('forget');
    expectStep(out, 'sandbox', 'cancelled');
    expect(out.nextObject?.allocationState).toBe('closed-cancelled');
    const later = {
      ...state,
      authoritativeReady: { ...ready, physicalEpoch: successor, connectionGeneration: 5 },
    };
    const event = keyed('sandbox', {
      kind: 'sync-report',
      ...reportEvidence(successor),
      syncEpoch: successor,
      connectionGeneration: 5,
      syncSeq: 22,
      appliedDesiredRevision: 17,
      requiresPreparedImageHandoff: false,
      status: { id: sandbox, kind: 'sandbox', phase: 'absent', proof: { kind: 'never_started' } },
    });
    expectNoProof(decide(later, event), 'sandbox');
  });

  it('a qualified replacement proves absence without claiming a successful old Create', () => {
    const state = {
      ...stored('sandbox', { contactLevel: 1, want: 'absent' }),
      authoritativeReady: {
        ...ready,
        physicalEpoch: successor,
        connectionGeneration: 5,
        connectionId: 'connection-5',
      },
    };
    const out = decide(
      state,
      keyed('sandbox', {
        kind: 'qualify-epoch-closure',
        closedEpochId: epoch,
        closedGeneration: 4,
        successorEpochId: successor,
        successorGeneration: 5,
      })
    );
    expect(out.disposition).toBe('mutated');
    expect(out.nextObject?.stepOutcome.state).toBe('unknown');
    expectStep(out, 'sandbox', 'unknown');
    expect(out.nextObject?.allocationState).not.toBe('open');
  });

  it('distinguishes unknown inspection from an unresolved acquisition', () => {
    const inspection = decide(stored('storage', { contactLevel: 1 }), unknown('storage'));
    expectStep(inspection, 'storage', 'unknown');
    expect(inspection.nextObject?.stepOutcome.state).toBe('unknown');
    const acquisition = decide(stored('image', { contactLevel: 1 }), unknown('image'));
    expect(acquisition.nextObject?.obligations).toContainEqual(duty('image'));
    expect(acquisition.nextObject?.want).not.toBe('forget');
    expect(acquisition.stepTransitions).toEqual([]);
  });

  it.each(['image', 'transfer'] as const)(
    'locks a contradictory %s final while cleanup is pending',
    (kind) => {
      const event =
        kind === 'image'
          ? imageSuccess(null)
          : report(kind, {
              id: ids.transfer,
              kind,
              phase: 'succeeded',
              attempt: 1,
              result: { state: 'exported', byteLength: 10, sha256: 'invalid' },
            });
      const state = stored(kind, { contactLevel: 1 });
      const failed = decide(state, event);
      expect(failed.refusalRecord?.disposition).toBe('contradictory-final');
      expect(failed.nextObject).toMatchObject({ want: 'absent', stepOutcome: { state: 'failed' } });
      expectStep(failed, kind, 'failed');
      expect(failed.waiterAnswers).toContainEqual(
        expect.objectContaining({
          objectId: ids[kind],
          outcome: expect.objectContaining({ state: 'failed' }),
        })
      );
      const late =
        kind === 'image'
          ? imageSuccess(imageDigest, 23)
          : report(
              kind,
              {
                id: ids.transfer,
                kind,
                phase: 'succeeded',
                attempt: 1,
                result: { state: 'exported', byteLength: 10, sha256: imageDigest },
              },
              17,
              23
            );
      const ignored = decide(committedState(state, failed), late);
      expect(ignored.stepTransitions).toEqual([]);
      expect(ignored.waiterAnswers.some((a) => a.outcome.state === 'succeeded')).toBe(false);
    }
  );

  it('rejects forged and refused completion and rechecks remaining duties', () => {
    refused(pending, complete('committed', 'other'));
    refused(pending, complete('committed', ids.image, `sha256:${'b'.repeat(64)}`));
    const refusal = decide(pending, complete('refused'));
    expect(refusal.nextObject?.want).not.toBe('forget');
    expect(refusal.waiterAnswers.some((a) => a.outcome.state === 'succeeded')).toBe(false);
    const unconsumed = stored('image', { ...pending.existing, obligations: [duty('image')] });
    const result = decide(unconsumed, complete('committed'));
    if (!result.stepTransitions.some((step) => step.obligationId === duty('image').obligationId)) {
      expect(result.nextObject?.want).not.toBe('forget');
    }
  });
});

// The four-kind receipt witness lives at the public exchange in w1-u3-delta-b-acceptance.
function mutation(state: State, event: Keyed) {
  const committed = decide(state, event);
  expect(committed.disposition).toBe('mutated');
  return committed;
}

describe('[B-1] complete persistence decisions', () => {
  const handoffId = `${ready.targetId}:${ids.image}:image-prepared`;
  const completion = {
    handoffId,
    handoffKind: 'image-prepared',
    originalKey: ids.image,
    resultDigest: imageDigest,
    completedAt: observedAt,
  };
  const withMeta = {
    ...pending,
    existing: { ...pending.existing!, settlementMeta: {} },
  };

  it('refuses admission with omitted initialSettlementMeta', () => {
    refused(initial('image'), without(admit('image'), 'initialSettlementMeta'));
  });

  it('admit with explicit null metadata decides an insert', () => {
    const result = mutation(initial('image'), admit('image'));
    expect(result).toMatchObject({
      persistenceOp: 'insert',
      nextObject: { want: 'run', settlementMeta: null },
      handoffsToComplete: [],
    });
  });

  it('refuses completion with omitted persisted settlementMeta', () => {
    const partial = { ...pending, existing: without(pending.existing!, 'settlementMeta') };
    const event = { ...complete('committed'), handoffId };
    refused(partial, event);
  });

  it.each(['null', 'empty'])('complete with %s metadata decides one outbox update', (mode) => {
    const event = { ...complete('committed'), handoffId };
    const result = mutation(mode === 'null' ? pending : withMeta, event);
    expect(result).toMatchObject({
      persistenceOp: 'update',
      nextObject: { handoff: { state: 'completed' } },
      handoffsToComplete: [completion],
    });
  });

  it('refuses a mismatched handoffId both before and after completion', () => {
    const event = { ...complete('committed'), handoffId };
    const wrong = { ...event, handoffId: `${handoffId}-other` };
    refused(withMeta, wrong);
    const done = mutation(withMeta, event);
    expect(done).toMatchObject({ handoffsToComplete: [completion] });
    const closed = committedState(withMeta, done);
    expect(decide(closed, event).disposition).toBe('no-change');
    refused(closed, wrong);
  });

  it('missing handoffId cannot complete only the desired side', () => {
    const event = complete('committed');
    const result = decide(withMeta, event);
    // A refusal is safe. If the owner derives the canonical id, the same
    // decision must include the exact corresponding durable outbox update.
    if (result.disposition === 'refused') {
      refused(withMeta, event);
      return;
    }
    expect(result).toMatchObject({
      disposition: 'mutated',
      persistenceOp: 'update',
      nextObject: { handoff: { state: 'completed' } },
      handoffsToComplete: [completion],
    });
  });
});

it.each([
  { label: 'missing', sentRevision: undefined, closes: false },
  { label: 'stale', sentRevision: 11, closes: false },
  { label: 'current', sentRevision: 17, closes: true },
])(
  '[B-2] $label sent revision: only an emitted Forget authorizes closure',
  ({ sentRevision, closes }) => {
    // Forget first exists at r12. The Host later acknowledges the whole set at r17.
    const forgotten = {
      want: 'forget' as const,
      desiredRevision: 12,
      contactLevel: 2 as const,
      obligations: [],
      releaseProved: true,
      settlementMeta: null,
    };
    const state = stored('image', forgotten);
    const event =
      sentRevision === undefined ? without(emit, 'sentRevision') : { ...emit, sentRevision };
    const sent = decide(state, event);
    const closure = decide(committedState(state, sent), report('image', null, 17));
    expect(closure.nextObject?.forgottenAt).toBe(closes ? observedAt : null);
  }
);

describe('[R5] unavailable facts must not decide transitions', () => {
  it('does not convert a missing receiverDecision to a committed handoff', () => {
    const event = complete('committed');
    expect(decide(pending, event).nextObject?.handoff.state).toBe('completed');
    const out = decide(pending, without(event, 'receiverDecision'));
    expect.soft(out.nextObject?.handoff.state).toBe('pending');
    expect(out.disposition).toBe('refused');
  });
  it('does not admit a Sandbox without the allocation decision', () => {
    const state = initial('sandbox');
    const event = admit('sandbox');
    expect(decide(state, event).nextObject?.allocationState).toBe('open');
    refused(state, without(event, 'admitAllocation'));
  });
  it('cannot skip a prepared handoff when requiresPreparedImageHandoff is missing', () => {
    const state = stored('image', { contactLevel: 1 });
    const report = imageSuccess(imageDigest);
    expect(decide(state, report).handoffsToStart).toHaveLength(1);
    const out = decide(state, without(report, 'requiresPreparedImageHandoff'));
    expect.soft(out.nextObject?.want).not.toBe('forget');
    expect(out.disposition).toBe('refused');
  });
  it('never_started cannot acknowledge a send without appliedDesiredRevision', () => {
    const state = stored('sandbox', { contactLevel: 1, want: 'absent', ...sentAt12 });
    const report = neverStarted('sandbox', 12);
    expect(decide(state, report).nextObject?.want).toBe('forget');
    const out = decide(state, without(report, 'appliedDesiredRevision'));
    expect(out.nextObject?.want).not.toBe('forget');
  });
});

describe('[R4] closed decision inputs', () => {
  it('does not infer Run from a missing initialWant', () => {
    const complete = {
      ...admit('image'),
      initialWant: 'run' as const,
      originEpochId: epoch,
      incarnationId: null,
      createRequestId: null,
      initialSettlementMeta: null,
    };
    const state = initial('image');
    expect(decide(state, complete).nextObject?.want).toBe('run');
    const partial = structuredClone(complete);
    Reflect.deleteProperty(partial, 'initialWant');
    const out = decide(state, partial);
    expect.soft(out.nextObject?.want).not.toBe('run');
    expect(out.disposition).toBe('refused');
  });

  it('does not expose a never-sent Run without a reply revision', () => {
    const state = stored('image');
    const sent = { ...emit, sentRevision: 17 };
    expect(decide(state, sent).nextObject?.contactLevel).toBe(1);
    const partial = decide(state, without(emit, 'sentRevision'));
    expect.soft(partial.nextObject?.contactLevel).not.toBe(1);
    expect(partial.disposition).toBe('refused');
  });

  it('does not treat missing send evidence as stronger than explicit null', () => {
    const row = { contactLevel: 1 as const, want: 'absent' as const };
    const input = neverStarted('sandbox', 12);
    const sent = { ...row, lastSentRevision: 12 };
    const unsent = { ...row, lastSentRevision: null };
    expect(decide(stored('sandbox', sent), input).nextObject?.want).toBe('forget');
    expect(decide(stored('sandbox', unsent), input).nextObject?.want).not.toBe('forget');
    const partial = stored('sandbox', row);
    expect(
      decide({ ...partial, existing: without(partial.existing!, 'lastSentRevision') }, input)
        .nextObject?.want
    ).not.toBe('forget');
  });

  it('does not allow an identity field through the pure transfer Stage', () => {
    const state = stored('transfer');
    // This adversarial wire value deliberately bypasses the owner's patch validation.
    const body: unknown = {
      kind: 'record-staged-transfer',
      pinnedReady: ready,
      settlementMetaPatch: { operation: 'image.build' },
    };
    const stage = keyed('transfer', body as Body<Keyed>);
    const out = decide(state, stage);
    expect.soft(out.nextObject).not.toMatchObject({ settlementMeta: { operation: 'image.build' } });
    expect(out.disposition).toBe('refused');
  });
});

describe('adjacent orders and rollback', () => {
  it.each(kinds)('%s exposure before and after withdrawal', (kind) => {
    const state = stored(kind);
    const cancellation = withdraw(kind);
    const exposed = committedState(state, decide(state, emit));
    const mayHaveRun = mutation(exposed, cancellation);
    expect(mayHaveRun.nextObject?.want).toBe('absent');
    expect(mayHaveRun.stepTransitions).toEqual([]);
    const cancelled = mutation(state, cancellation);
    const sentForget = { ...emit, sentRevision: cancelled.nextRevision };
    const tombstone = decide(committedState(state, cancelled), sentForget);
    expect(tombstone.nextObject?.want).toBe('forget');
    expect(tombstone.nextObject?.stepOutcome.state).toBe('cancelled');
    expect(tombstone.stepTransitions).toEqual([]);
  });

  it.each(kinds)('%s admission decides one transition from an empty state', (kind) => {
    const admitted = mutation(initial(kind), admit(kind));
    expect(admitted.nextObject).toMatchObject({ kind, objectId: ids[kind], want: 'run' });
  });

  it.each([true, false])('unknown before success = %s', (unknownFirst) => {
    let state = stored('image', { contactLevel: 1 });
    if (unknownFirst) state = committedState(state, decide(state, unknown('image')));
    const success = imageSuccess(imageDigest, unknownFirst ? 23 : 22);
    // Rollback discards the output. An identical retry must still produce all work.
    const rolledBack = decide(state, success);
    const accepted = mutation(state, success);
    expect(accepted).toEqual(rolledBack);
    expect(accepted.nextObject?.stepOutcome).toMatchObject({ state: 'succeeded', imageDigest });
    expectStep(accepted, 'image', 'succeeded');
    expect(accepted.nextObject?.want).not.toBe('forget');
    expect(accepted.handoffsToStart).toHaveLength(1);
    const [handoff] = accepted.handoffsToStart;
    expect(handoff).toMatchObject({ objectId: ids.image, handoffKind: 'image-prepared' });
    if (!handoff) throw new Error('Missing acquisition handoff');
    expect(accepted.nextObject?.handoff).toMatchObject({
      state: 'pending',
      originalKey: handoff.originalKey,
      resultDigest: handoff.resultDigest,
    });
    state = committedState(state, accepted);
    if (!unknownFirst) {
      const later = decide(state, unknown('image', 23));
      expect(later.nextObject?.handoff).toEqual(state.existing?.handoff);
      expect(later.nextObject?.want).not.toBe('forget');
      state = committedState(state, later);
    }
    const completion = complete('committed', handoff.originalKey, handoff.resultDigest);
    const finished = mutation(state, completion);
    expect(finished.nextObject?.handoff.state).toBe('completed');
    expect(finished.nextObject?.want).toBe('forget');
    expect(finished.waiterAnswers).toContainEqual(
      expect.objectContaining({
        objectId: ids.image,
        outcome: expect.objectContaining({ state: 'succeeded', imageDigest }),
      })
    );
  });

  it.each([true, false])(
    'completion before a later conflicting report = %s',
    (confirmationFirst) => {
      const confirmation = complete('committed');
      const late = imageSuccess(`sha256:${'f'.repeat(64)}`, 24);
      const first = decide(pending, confirmationFirst ? confirmation : late);
      const second = decide(
        committedState(pending, first),
        confirmationFirst ? late : confirmation
      );
      expect(second.nextObject?.handoff.state).toBe('completed');
      expect(second.nextObject?.want).toBe('forget');
      expect(second.nextObject?.stepOutcome).toEqual(pending.existing?.stepOutcome);
      expect([...first.handoffsToStart, ...second.handoffsToStart]).toEqual([]);
    }
  );
});

// Host transitions describe physical state. Core projects them onto the lifetime
// of the original claim. T17 can start release. Only its absent branch, T02/T05
// or T20 can finish it. A failure report never replaces that proof.
type Contract = {
  standingKinds: Kind[];
  runToCompletionKinds: Kind[];
  wants: Row['want'][];
  phases: HostObjectStatus['phase'][];
  transitions: { id: string; from: string; guard: string; to: string }[];
};
type Residue = Extract<HostObjectStatus, { phase: 'failed' }>['residue'];

function modelStatus(
  kind: Kind,
  phase: HostObjectStatus['phase'],
  residue: Residue
): HostObjectStatus {
  const object = { id: ids[kind], kind };
  switch (phase) {
    case 'queued':
      return { ...object, phase, waitsFor: [] };
    case 'attempting':
    case 'releasing':
      return { ...object, phase, attempt: 1, step: phase, startedAtMs: 1, deadlineMs: 60_000 };
    case 'running':
      return { ...object, phase, attempt: 1, facts: {} };
    case 'succeeded':
      return { ...object, phase, attempt: 1, result: { digest: imageDigest } };
    case 'failed':
      return { ...object, phase, attempt: 1, cause: 'create failed', residue };
    case 'unknown':
      return { ...object, phase, attempt: 1, what: 'release', inspection: 'pending' };
    case 'absent':
      return { ...object, phase, proof: { kind: 'never_started' } };
  }
}

// Internal architecture witness. The transaction is a write capability, never
// another source of desired state. Check the real definition AND the driver:
// a decoy compliant overload or a wrapper assembling a parallel patch is not enough.
async function readDecisionApply() {
  const ts = await import('typescript6');
  const file = 'nanohost-desired-objects-native.ts';
  const source = ts.createSourceFile(
    file,
    readFileSync(new URL('./nanohost-desired-objects-native.ts', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true
  );
  const name = 'applyDesiredObjectDecisionInTx';
  // Top-level, so no captured per-command values or callbacks.
  const definitions = source.statements
    .filter(ts.isFunctionDeclaration)
    .filter((fn) => fn.name?.text === name && fn.body);
  expect(definitions).toHaveLength(1);
  return { ts, source, name, apply: definitions[0]! };
}

it.each(['projection', 'handoffsToComplete'])(
  '[B-1] apply cannot supply a fallback for %s',
  async (field) => {
    const { ts, apply } = await readDecisionApply();
    const defaults: string[] = [];
    function inspect(node: import('typescript6').Node) {
      if (
        ts.isBinaryExpression(node) &&
        (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
          node.operatorToken.kind === ts.SyntaxKind.BarBarToken) &&
        ts.isPropertyAccessExpression(node.left) &&
        node.left.name.text === field
      ) {
        defaults.push(node.getText());
      }
      ts.forEachChild(node, inspect);
    }
    inspect(apply.body!);
    expect(defaults).toEqual([]);
  }
);

it('[B-1] apply consumes only the decision returned by decide', async () => {
  const { ts, source, name, apply } = await readDecisionApply();
  const parameters = apply.parameters.map((p) => p.name.getText());
  const sink = parameters[0] === 'orm' ? ['orm'] : [];
  expect.soft(parameters).toEqual([...sink, 'decision']);
  // No implicit arguments, captured receiver, or second read through the writer.
  function checkInputs(node: import('typescript6').Node) {
    if (
      node.kind === ts.SyntaxKind.ThisKeyword ||
      (ts.isIdentifier(node) && node.text === 'arguments')
    ) {
      throw new Error(`Implicit apply input: ${node.getText()}`);
    }
    if (ts.isIdentifier(node) && node.text === 'orm') {
      const use = node.parent;
      if (ts.isPropertyAccessExpression(use)) {
        expect(['insert', 'update', 'delete']).toContain(use.name.text);
      } else {
        expect(ts.isCallExpression(use) && use.expression.getText()).toBe(
          'upsertNativeHandoffOutboxInTx'
        );
      }
    }
    ts.forEachChild(node, checkInputs);
  }
  checkInputs(apply.body!);
  const calls: import('typescript6').CallExpression[] = [];
  function visit(node: import('typescript6').Node) {
    if (ts.isCallExpression(node) && node.expression.getText() === name) calls.push(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
  expect(calls).toHaveLength(1);
  const call = calls[0]!;
  expect.soft(call.arguments.map((arg) => arg.getText())).toEqual([...sink, 'decision']);
  const block = ts.findAncestor(call, ts.isBlock);
  expect(block).toBeDefined();
  const bindings = block!.statements
    .filter(ts.isVariableStatement)
    .flatMap((s) => s.declarationList.declarations)
    .filter((d) => d.name.getText() === 'decision');
  expect(bindings).toHaveLength(1);
  const binding = bindings[0]!;
  expect(binding.parent.flags & ts.NodeFlags.Const).not.toBe(0);
  const value = binding.initializer;
  expect(value && ts.isCallExpression(value) && value.expression.getText()).toBe(
    'decideDesiredObjectTransition'
  );
});

it('T02/T05, T08–T10, T13–T21 keep physical release separate from a locked result', () => {
  const contract: Contract = JSON.parse(
    readFileSync(
      new URL('../../../../docs/core/nanohost-object-contract.json', import.meta.url),
      'utf8'
    )
  );
  const edges = new Map(contract.transitions.map((t) => [t.id, t]));
  const classes = [...contract.standingKinds, ...contract.runToCompletionKinds];
  expect(classes.toSorted()).toEqual(kinds.toSorted());
  expect(contract.wants).toEqual(['run', 'absent', 'forget']);
  expect(edges.get('T02')).toMatchObject({ from: 'none', to: 'absent' });
  expect(edges.get('T05')).toMatchObject({ from: 'queued', guard: 'never_started', to: 'absent' });
  expect(edges.get('T08')?.guard).toContain('standing_kind');
  expect(edges.get('T09')?.guard).toContain('run_to_completion');
  expect(edges.get('T17')?.to.split('|')).toEqual(['releasing', 'absent']);
  expect(edges.get('T18')?.guard).toBe('no_held_standing_claims');
  const cleared = edges.get('T20');
  expect(cleared).toMatchObject({ from: 'releasing', to: 'absent' });
  // Cover every Host phase by a transition that can produce it.
  const incoming = ['T01', 'T04', 'T08', 'T09', 'T10', 'T11', 'T13', 'T20'].map(
    (id) => edges.get(id)?.to
  );
  expect(incoming).toEqual(contract.phases);
  const mismatches: string[] = [];
  for (const kind of classes) {
    const standing = contract.standingKinds.includes(kind);
    for (const want of contract.wants) {
      for (const contactLevel of [0, 1, 2] as const) {
        const forgotten = want === 'forget';
        const active = stored(kind, {
          want,
          contactLevel,
          ...(forgotten
            ? {
                obligations: [],
                allocationState: 'none',
                settledAt: createdAt,
                forgottenAt: createdAt,
                stepOutcome: { state: 'cancelled', reason: 'withdrawn', settledAt: createdAt },
              }
            : {}),
        });
        const withdrawal = decideDesiredObjectTransition(active, withdraw(kind));
        const local = forgotten || contactLevel === 0;
        const label = [kind, want, contactLevel].join('/');
        expect(withdrawal.nextObject?.want, label).toBe(local ? 'forget' : 'absent');
        if (!local || forgotten) expect(withdrawal.stepTransitions, label).toEqual([]);
        else expectStep(withdrawal, kind, 'cancelled');

        const afterWithdrawal = committedState(active, withdrawal);
        if (!local) {
          // T02/T05: first commit the reply carrying Absent. The next inventory
          // acknowledges it; a receipt-bound duty still needs independent evidence.
          const sentAbsent = { ...emit, sentRevision: withdrawal.nextRevision };
          const emitted = decide(afterWithdrawal, sentAbsent);
          expect(emitted.nextObject, label).toMatchObject({
            want: 'absent',
            lastSentRevision: withdrawal.nextRevision,
          });
          const early = decideDesiredObjectTransition(
            committedState(afterWithdrawal, emitted),
            neverStarted(kind, withdrawal.nextRevision)
          );
          const canCancel = contactLevel === 1 && !duty(kind).receiptRequired;
          expect(early.nextObject?.want, label).toBe(canCancel ? 'forget' : 'absent');
          if (canCancel) expectStep(early, kind, 'cancelled');
          else expect(early.stepTransitions, label).toEqual([]);
        }

        for (const residue of ['none', 'present', 'unknown'] as const) {
          // T10 locks the create result. A later proof may release the physical
          // claim without changing the failure. Vary the actual Host residue.
          const failure = decideDesiredObjectTransition(
            afterWithdrawal,
            report(kind, modelStatus(kind, 'failed', residue), withdrawal.nextRevision, 21)
          );
          expect(failure.nextObject?.want, label).toBe(local ? 'forget' : 'absent');
          if (!local) expect(failure.nextObject?.stepOutcome.state, label).toBe('failed');
          const previous = committedState(afterWithdrawal, failure);
          for (const phase of contract.phases) {
            const exact = standing && phase === cleared?.to;
            const event = exact
              ? stop(sandbox, epoch)
              : report(kind, modelStatus(kind, phase, residue));
            const result = decideDesiredObjectTransition(previous, event);
            const expected = local || exact ? 'forget' : 'absent';
            if (
              result.nextObject?.want !== expected ||
              result.stepTransitions.length ||
              result.waiterAnswers.length ||
              !isDeepStrictEqual(result.nextObject?.stepOutcome, previous.existing?.stepOutcome)
            ) {
              mismatches.push([label, phase, residue, expected, result.nextObject?.want].join('/'));
            }
          }
        }
      }
    }
  }
  expect(mismatches).toEqual([]);
});
