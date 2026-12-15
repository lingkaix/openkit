import { readFileSync } from 'node:fs';
import type { HostObjectStatus } from '@openkit/worker-protocol';
import { describe, expect, it } from 'vitest';
import {
  type DesiredBoundObligation,
  decideDesiredObjectTransition,
  type DesiredObjectDecideEvent as Event,
  type DesiredObjectDecideOutput as Output,
  type DesiredObjectRecordState as Row,
  type DesiredObjectDecisionState as State,
} from './desired-object-decide.js';
import type {
  ParsedStoredOutboxRow,
  StoredRefusedEvidenceEntry,
  StoredSettlementMeta,
} from './nanohost-desired-objects-codecs.js';

// Target-level decide. Handoff, step outcome, and sent revisions are loaded facts.
// settlement_meta_json does not mirror them. Sync is one apply-sync event.
const createdAt = '2026-12-14T00:00:00.000Z';
const observedAt = '2026-12-14T00:00:05.000Z';
const epoch = 'hepoch_01950000-0000-7000-8000-000000000010';
const successor = 'hepoch_01950000-0000-7000-8000-000000000011';
const imageDigest = `sha256:${'a'.repeat(64)}`;
const imageId = 'a'.repeat(64);
const sandboxId = 'sbxi_01950000-0000-7000-8000-000000000041';
const storageId = 'e'.repeat(64);
const transferId = 'b'.repeat(64);
const createRequestId = 'c'.repeat(64);
const imageSpec = { operation: 'acquire' as const, imageReference: 'local/image:1' };
const storageSpec = {
  operation: 'inspect' as const,
  storageRef: 'storage-1',
  attachmentGeneration: 1,
};
const sandboxSpec = {
  incarnationId: sandboxId,
  sandboxId,
  attemptId: 'attempt-1',
  leaseId: 'lease-1',
  packageSnapshotId: 'package-1',
  backendSessionId: sandboxId,
  originPhysicalEpoch: epoch,
  createRequestId,
  deleteRequestId: 'd'.repeat(64),
  imageDigest,
  sandboxBindingRef: 'binding-1',
  sandboxIntegrationBindingRef: 'integration-1',
  policyIntent: {},
  storage: {
    attachmentGeneration: 1,
    layoutDigest: imageDigest,
    scopeDigest: imageDigest,
    storageRef: 'storage-1',
    targets: [{ target: '/work', volumeRef: 'volume-1' }],
  },
};
const ready = {
  targetId: 'host-1',
  deploymentId: 'deployment-1',
  identityId: 'host-1',
  physicalEpoch: epoch,
  connectionGeneration: 4,
  receiptStoreId: 'store-1',
  connectionId: 'connection-4',
};
const refusedEvidence: readonly StoredRefusedEvidenceEntry[] = [];
const unsent = {
  runSentRevision: null,
  absentSentRevision: null,
  forgetSentRevision: null,
  refusedEvidence,
};

function imageMeta(): StoredSettlementMeta {
  return { ...unsent, metaKind: 'image-unprepared' };
}
function sandboxMeta(): StoredSettlementMeta {
  return {
    ...unsent,
    metaKind: 'sandbox',
    originalExecutionRef: null,
    attemptId: null,
    createRequestId,
    stopMode: null,
    idleDeleteReceiptRequired: false,
    bridgeCloseObligationRegistered: false,
    deleteObligationRegistered: false,
    retainedExactStopProof: null,
  };
}
function storageMeta(): StoredSettlementMeta {
  return { ...unsent, metaKind: 'storage', retirementInspection: false, writerHold: null };
}
function transferMeta(): StoredSettlementMeta {
  return { ...unsent, metaKind: 'transfer', stagedExport: null, stagedCollect: null };
}

function duty(kind: DesiredBoundObligation['kind'], id: string): DesiredBoundObligation {
  return {
    kind,
    obligationId: `original-step-${kind}`,
    occurrenceId: id,
    open: true,
    receiptRequired: false,
  };
}

function row(partial: Partial<Row> & Pick<Row, 'objectId' | 'kind' | 'meta'>): Row {
  return {
    targetId: ready.targetId,
    want: 'run',
    spec: {},
    specDigest: 'digest-1',
    desiredRevision: 17,
    contactLevel: 0,
    originEpochId: epoch,
    stepOutcome: { state: 'open' },
    handoff: { state: 'none' },
    allocationState: 'none',
    obligations: [],
    lastStatus: null,
    lastObservedEpoch: null,
    lastObservedSeq: null,
    lastObservedAttempt: null,
    createdAt,
    updatedAt: createdAt,
    settledAt: null,
    forgottenAt: null,
    ...partial,
  };
}

function freshRevision(revision = 17): State['targetRevision'] {
  return { exists: true, revision, lastSync: null };
}
function sentRevision(
  revision = 17,
  seq = 1,
  generation = ready.connectionGeneration
): State['targetRevision'] {
  return {
    exists: true,
    revision,
    lastSync: {
      epoch: ready.physicalEpoch,
      generation,
      seq,
      digest: 'prior-digest',
      sentRevision: revision,
    },
  };
}

function target(
  subject: Row | null,
  revision: State['targetRevision'] = freshRevision(),
  pin: State['authoritativeReady'] = ready
): State {
  return {
    targetId: ready.targetId,
    targetRevision: revision,
    activeObjects: subject !== null && subject.forgottenAt === null ? [subject] : [],
    subject,
    historicalObjectIds: [],
    pendingOutbox: [],
    authoritativeReady: pin,
  };
}

function decide(state: State, event: Event): Output {
  return decideDesiredObjectTransition(state, event);
}
function written(out: Output): Row {
  const op = out.objectOps[0];
  if (op === undefined) throw new Error(`expected an object write, got ${out.disposition}`);
  return op.record;
}

function admit(want: 'run' | 'absent' | 'forget' = 'run'): Event {
  return {
    kind: 'admit',
    replyKind: 'upsert',
    object: {
      id: imageId,
      kind: 'image',
      want,
      spec: { operation: 'acquire', imageReference: 'local/image:1' },
    },
    specDigest: 'digest-1',
    resolvedOriginEpochId: epoch,
    pinnedReady: ready,
    callerMeta: imageMeta(),
    initialObligations: [duty('image-acquire', imageId)],
    admitAllocation: false,
    sandboxAllocation: null,
    blobInsert: null,
    observedAt,
  };
}

function withdraw(objectId: string, explicit: DesiredBoundObligation | null = null): Event {
  return {
    kind: 'withdraw',
    objectId,
    advanceRequestId: 'withdraw-1',
    explicitObligation: explicit,
    sandboxWithdrawPatch: null,
    observedAt,
  };
}

type ReportFact = NonNullable<
  Extract<Event, { kind: 'apply-sync' }>['reportFactsByObjectId'][string]
>;
function syncOf(
  state: State,
  objects: HostObjectStatus[],
  appliedRevision: number,
  seq: number,
  facts: Readonly<Record<string, ReportFact>> = {},
  digest = `digest-${seq}`
): Event {
  const pin = state.authoritativeReady;
  if (pin === null) throw new Error('sync fixture requires Ready');
  return {
    kind: 'apply-sync',
    pinnedReady: pin,
    inventory: {
      schemaVersion: 1,
      session: {
        physicalEpoch: pin.physicalEpoch,
        connectionGeneration: pin.connectionGeneration,
        receiptStoreId: pin.receiptStoreId,
      },
      seq,
      appliedRevision,
      health: { status: 'healthy', ownerReviewLagMs: 10 },
      objects,
    },
    inventoryDigest: digest,
    observer: {
      targetId: pin.targetId,
      identityId: pin.identityId,
      deploymentId: pin.deploymentId,
      physicalEpoch: pin.physicalEpoch,
      connectionGeneration: pin.connectionGeneration,
      receiptStoreId: pin.receiptStoreId,
    },
    reportFactsByObjectId: facts,
    observedAt,
  };
}

function absentStatus(
  id: string,
  kind: 'image' | 'sandbox' | 'storage',
  proof: Extract<HostObjectStatus, { phase: 'absent' }>['proof']
): HostObjectStatus {
  return { id, kind, phase: 'absent', proof };
}

const pendingOutbox: ParsedStoredOutboxRow = {
  handoffId: 'handoff-1',
  targetId: ready.targetId,
  objectId: imageId,
  handoffKind: 'image-prepared',
  originalKey: imageId,
  resultDigest: imageDigest,
  projection: {
    handoffKind: 'image-prepared',
    operation: 'image.acquire',
    authoredArtifactId: 'artifact-1',
    authoredArtifactVersion: 1,
    authoredContentDigest: imageDigest,
    inputDigest: imageDigest,
    requestId: imageId,
    resultDigest: imageDigest,
    originalExecutionRef: null,
    acquisitionDecisionDigest: null,
  },
  rawProjection: {},
  state: 'pending',
  createdAt,
  completedAt: null,
};

function complete(
  receiverDecision: 'pending' | 'verified' | 'refused',
  stepTerminalVerified = true
): Event {
  return {
    kind: 'complete-handoff',
    objectId: imageId,
    handoffId: pendingOutbox.handoffId,
    handoffKind: 'image-prepared',
    originalKey: imageId,
    resultDigest: imageDigest,
    receiverDecision,
    refusalReason: receiverDecision === 'refused' ? 'receiver refused' : null,
    stepTerminalVerified,
    idleDeleteClosed: false,
    observedAt,
  };
}

describe('admission', () => {
  it('admits Run at contact 0 with the caller meta and the open duty', () => {
    const out = decide(target(null), admit());
    expect(out.disposition).toBe('mutated');
    expect(out.nextRevision).toBe(18);
    const next = written(out);
    expect(next).toMatchObject({
      want: 'run',
      contactLevel: 0,
      handoff: { state: 'none' },
      stepOutcome: { state: 'open' },
      allocationState: 'none',
    });
    expect(next.obligations).toEqual([duty('image-acquire', imageId)]);
    expect(next.meta).toEqual(imageMeta());
    expect(next.meta).not.toHaveProperty('pendingNativeHandoff');
    expect(next.meta).not.toHaveProperty('releaseProved');
    expect(out.outboxOps).toEqual([]);
  });

  it('does not infer Run from a missing or non-run want', () => {
    const absent = decide(target(null), admit('absent'));
    expect(written(absent).want).toBe('absent');
    const missing = {
      ...admit(),
      object: { ...admit().object, want: undefined },
    } as unknown as Event;
    const refused = decide(target(null), missing);
    expect(refused.disposition).toBe('refused');
    expect(refused.objectOps).toEqual([]);
    const forget = decide(target(null), admit('forget'));
    expect(forget.disposition).toBe('refused');
    expect(forget.refusalError?.wireCode).toBe('nanohost_object_protocol_fault');
    expect(forget.objectOps).toEqual([]);
  });

  it('refuses Run admission without Ready and refuses an omitted caller meta', () => {
    const unready = decide(
      { ...target(null), authoritativeReady: null },
      { ...admit(), pinnedReady: null }
    );
    expect(unready.disposition).toBe('refused');
    expect(unready.refusalError?.code).toBe('missing_authoritative_epoch');
    expect(unready.objectOps).toEqual([]);
    const omitted = { ...admit(), callerMeta: undefined } as unknown as Event;
    const refused = decide(target(null), omitted);
    expect(refused.disposition).toBe('refused');
    expect(refused.refusalError?.code).toBe('invalid_event_input');
    expect(refused.objectOps).toEqual([]);
  });

  it('refuses a second admission that rewrites the spec', () => {
    const existing = row({
      objectId: imageId,
      kind: 'image',
      meta: imageMeta(),
      spec: { operation: 'acquire', imageReference: 'local/image:1' },
    });
    const out = decide(target(existing), { ...admit(), specDigest: 'digest-2' });
    expect(out.disposition).toBe('refused');
    expect(out.refusalError?.code).toBe('spec_digest_mismatch');
    expect(out.objectOps).toEqual([]);
  });
});

describe('withdrawal', () => {
  it('mark-zero withdrawal settles to forget and cancels the open step', () => {
    const existing = row({
      objectId: sandboxId,
      kind: 'sandbox',
      meta: sandboxMeta(),
      spec: { createRequestId },
      contactLevel: 0,
      allocationState: 'open',
      obligations: [duty('sandbox-allocation', createRequestId)],
    });
    const out = decide(target(existing), withdraw(sandboxId));
    const next = written(out);
    expect(next.want).toBe('forget');
    expect(next.stepOutcome).toMatchObject({
      state: 'cancelled',
      reason: 'withdrawn before exposure',
    });
    expect(next.allocationState).toBe('closed-cancelled');
    expect(out.allocationTransitions).toEqual([
      { createRequestId, nextState: 'closed-cancelled', observedAt },
    ]);
    expect(out.stepTransitions).toHaveLength(1);
    expect(out.outboxOps).toEqual([]);
  });

  it.each([1, 2] as const)(
    'exposed contact %s withdrawal stays absent with the duty open',
    (contact) => {
      const obligation = duty('image-acquire', imageId);
      const existing = row({
        objectId: imageId,
        kind: 'image',
        meta: imageMeta(),
        contactLevel: contact,
        obligations: [obligation],
      });
      const out = decide(target(existing), withdraw(imageId));
      const next = written(out);
      expect(next.want).toBe('absent');
      expect(next.obligations).toEqual([obligation]);
      expect(next.stepOutcome).toEqual({ state: 'open' });
      expect(out.stepTransitions).toEqual([]);
    }
  );

  it('a forget row does not change', () => {
    const existing = row({
      objectId: imageId,
      kind: 'image',
      meta: imageMeta(),
      want: 'forget',
      forgottenAt: createdAt,
    });
    const out = decide(target(existing), withdraw(imageId));
    expect(out.disposition).toBe('no-change');
    expect(out.objectOps).toEqual([]);
  });

  it('an explicit obligation without an occurrence is refused', () => {
    const existing = row({ objectId: imageId, kind: 'image', meta: imageMeta(), contactLevel: 0 });
    const out = decide(
      target(existing),
      withdraw(imageId, {
        kind: 'idle-delete',
        obligationId: 'idle-1',
        occurrenceId: null,
        open: true,
        receiptRequired: true,
      })
    );
    expect(out.disposition).toBe('refused');
    expect(out.refusalError?.code).toBe('protocol_fault');
    expect(out.objectOps).toEqual([]);
  });
});

describe('apply-sync', () => {
  it('emits a never-sent Run and stamps runSentRevision with the reply revision', () => {
    const existing = row({
      objectId: imageId,
      kind: 'image',
      meta: imageMeta(),
      spec: imageSpec,
      contactLevel: 0,
    });
    const state = target(existing);
    const out = decide(state, syncOf(state, [], 0, 1));
    expect(out.disposition).toBe('mutated');
    const next = written(out);
    expect(next.contactLevel).toBe(1);
    expect(next.meta.runSentRevision).toBe(out.nextRevision);
    if (out.reply?.kind !== 'apply-sync') throw new Error('expected apply-sync reply');
    expect(out.reply.revision).toBe(out.nextRevision);
    expect(out.reply.objects).toMatchObject([{ id: imageId, want: 'run' }]);
    expect(out.reply).not.toHaveProperty('exactCursorReplay');
  });

  it('refuses a repeated sequence and an applied revision above the sent bound', () => {
    const existing = row({ objectId: imageId, kind: 'image', meta: imageMeta(), contactLevel: 1 });
    const repeated = target(existing, sentRevision());
    const duplicate = decide(repeated, syncOf(repeated, [], 0, 1, {}, 'prior-digest'));
    expect(duplicate.disposition).toBe('refused');
    expect(duplicate.refusalError?.code).toBe('sync_rejected');
    expect(duplicate.objectOps).toEqual([]);
    const ahead = decide(repeated, syncOf(repeated, [], 18, 2));
    expect(ahead.disposition).toBe('refused');
    expect(ahead.refusalError?.code).toBe('protocol_fault');
    expect(ahead.objectOps).toEqual([]);
  });

  it('bumps the reply revision when the same Epoch reconnects at a new generation', () => {
    const state = target(null, sentRevision(17, 1, 3));
    const out = decide(state, syncOf(state, [], 0, 1));
    expect(out.nextRevision).toBe(18);
    if (out.reply?.kind !== 'apply-sync') throw new Error('expected apply-sync reply');
    expect(out.reply.revision).toBe(18);
  });

  it('never_started forgets only after this Host applied the sent withdrawal', () => {
    const base = row({
      objectId: imageId,
      kind: 'image',
      meta: { ...imageMeta(), absentSentRevision: 17 },
      spec: imageSpec,
      want: 'absent',
      contactLevel: 1,
      obligations: [duty('image-acquire', imageId)],
    });
    const covered = target(base, sentRevision());
    const accepted = decide(
      covered,
      syncOf(covered, [absentStatus(imageId, 'image', { kind: 'never_started' })], 17, 2)
    );
    expect(written(accepted).want).toBe('forget');
    expect(written(accepted).stepOutcome).toMatchObject({
      state: 'cancelled',
      reason: 'never_started',
    });
    const unsentRow = row({
      objectId: imageId,
      kind: 'image',
      meta: imageMeta(),
      spec: imageSpec,
      want: 'absent',
      contactLevel: 1,
    });
    const open = target(unsentRow);
    const rejected = decide(
      open,
      syncOf(open, [absentStatus(imageId, 'image', { kind: 'never_started' })], 0, 1)
    );
    expect(written(rejected).want).toBe('absent');
    if (rejected.reply?.kind !== 'apply-sync') throw new Error('expected apply-sync reply');
    expect(rejected.reply.perObjectRefusals).toEqual([
      expect.objectContaining({ objectId: imageId, disposition: 'non-proof' }),
    ]);
  });

  it('never_started does not discharge an open idle-delete obligation', () => {
    const existing = row({
      objectId: imageId,
      kind: 'image',
      meta: { ...imageMeta(), absentSentRevision: 17 },
      spec: imageSpec,
      want: 'absent',
      contactLevel: 1,
      obligations: [
        {
          kind: 'idle-delete',
          obligationId: 'idle-1',
          occurrenceId: imageId,
          open: true,
          receiptRequired: true,
        },
      ],
    });
    const state = target(existing, sentRevision());
    const out = decide(
      state,
      syncOf(state, [absentStatus(imageId, 'image', { kind: 'never_started' })], 17, 2)
    );
    expect(written(out).want).toBe('absent');
    if (out.reply?.kind !== 'apply-sync') throw new Error('expected apply-sync reply');
    expect(out.reply.perObjectRefusals?.[0]).toMatchObject({ disposition: 'non-proof' });
  });

  it('a verified epoch fence releases without recording a successful Create', () => {
    const pin = { ...ready, physicalEpoch: successor };
    const existing = row({
      objectId: sandboxId,
      kind: 'sandbox',
      meta: sandboxMeta(),
      spec: sandboxSpec,
      want: 'absent',
      contactLevel: 1,
      allocationState: 'open',
      originEpochId: epoch,
    });
    const state = target(existing, freshRevision(), pin);
    const proof = {
      kind: 'epoch_replacement' as const,
      originPhysicalEpoch: epoch,
      observingPhysicalEpoch: successor,
      fenceRef: 'fence-1',
    };
    const accepted = decide(
      state,
      syncOf(state, [absentStatus(sandboxId, 'sandbox', proof)], 0, 1, {
        [sandboxId]: {
          epochReplacementFenceVerified: true,
          operatorFenceAttestationVerified: false,
          acquisitionDecisionDigest: null,
          storageInspectRefusedReason: null,
          sanitizedStorageResult: null,
          sandboxStopHandoffDigest: null,
          sandboxStopHandoffProjection: null,
          awaitsAttachedStorageDelete: false,
        },
      })
    );
    const next = written(accepted);
    expect(next.want).toBe('forget');
    expect(next.stepOutcome).toMatchObject({ state: 'unknown', reason: 'epoch_replacement' });
    expect(next.allocationState).toBe('released');
    expect(accepted.allocationTransitions).toEqual([
      { createRequestId, nextState: 'released', observedAt },
    ]);
    const unverified = decide(
      state,
      syncOf(state, [absentStatus(sandboxId, 'sandbox', proof)], 0, 1)
    );
    expect(written(unverified).want).toBe('absent');
    expect(written(unverified).stepOutcome).toEqual({ state: 'open' });
  });

  it('unknown leaves an open acquire running and does not forget an inspection', () => {
    const acquire = row({
      objectId: imageId,
      kind: 'image',
      meta: { ...imageMeta(), runSentRevision: 17 },
      spec: imageSpec,
      contactLevel: 1,
      obligations: [duty('image-acquire', imageId)],
    });
    const acquireState = target(acquire);
    const held = decide(
      acquireState,
      syncOf(
        acquireState,
        [
          {
            id: imageId,
            kind: 'image',
            phase: 'unknown',
            attempt: 1,
            what: 'pull',
            inspection: 'indeterminate',
          },
        ],
        0,
        1
      )
    );
    expect(written(held).want).toBe('run');
    expect(written(held).stepOutcome).toEqual({ state: 'open' });
    const inspection = row({
      objectId: storageId,
      kind: 'storage',
      meta: { ...storageMeta(), runSentRevision: 17 },
      spec: storageSpec,
      contactLevel: 1,
      obligations: [duty('retirement-inspection', storageId)],
    });
    const inspectionState = target(inspection);
    const unknown = decide(
      inspectionState,
      syncOf(
        inspectionState,
        [
          {
            id: storageId,
            kind: 'storage',
            phase: 'unknown',
            attempt: 1,
            what: 'inspect',
            inspection: 'indeterminate',
          },
        ],
        0,
        1
      )
    );
    expect(written(unknown).want).toBe('absent');
    expect(written(unknown).stepOutcome).toMatchObject({ state: 'unknown' });
    const refused = decide(
      inspectionState,
      syncOf(
        inspectionState,
        [{ id: storageId, kind: 'storage', phase: 'succeeded', attempt: 1, result: {} }],
        0,
        1,
        {
          [storageId]: {
            epochReplacementFenceVerified: false,
            operatorFenceAttestationVerified: false,
            acquisitionDecisionDigest: null,
            storageInspectRefusedReason: 'inspection payload is not a stored result',
            sanitizedStorageResult: null,
            sandboxStopHandoffDigest: null,
            sandboxStopHandoffProjection: null,
            awaitsAttachedStorageDelete: false,
          },
        }
      )
    );
    expect(refused.disposition).toBe('refused');
    expect(refused.objectOps).toEqual([]);
  });
});

describe('complete-handoff', () => {
  function pendingImage(obligations: Row['obligations'] = [duty('image-acquire', imageId)]): State {
    const subject = row({
      objectId: imageId,
      kind: 'image',
      meta: imageMeta(),
      want: 'absent',
      contactLevel: 2,
      handoff: {
        state: 'pending',
        handoffKind: 'image-prepared',
        originalKey: imageId,
        resultDigest: imageDigest,
      },
      obligations,
      lastStatus:
        obligations.length === 0
          ? absentStatus(imageId, 'image', { kind: 'operator_fence', attestationRef: 'operator/1' })
          : null,
    });
    return { ...target(subject), pendingOutbox: [pendingOutbox] };
  }

  it('a receiverDecision outside the closed union refuses before any write', () => {
    const state = pendingImage();
    const malformed = decide(state, {
      ...complete('pending'),
      receiverDecision: 'omitted' as 'pending',
    });
    expect(malformed.disposition).toBe('refused');
    expect(malformed.refusalError).toMatchObject({
      code: 'invalid_event_input',
      wireCode: 'nanohost_object_protocol_fault',
    });
    expect(malformed.objectOps).toEqual([]);
    expect(malformed.outboxOps).toEqual([]);
  });

  it('pending and refused receiver decisions do not complete the outbox', () => {
    const state = pendingImage();
    const pending = decide(state, complete('pending'));
    expect(pending.disposition).toBe('no-change');
    expect(pending.outboxOps).toEqual([]);
    const refused = decide(state, complete('refused'));
    expect(refused.disposition).toBe('refused');
    expect(refused.refusalError?.code).toBe('handoff_mismatch');
    expect(refused.objectOps).toEqual([]);
    expect(refused.outboxOps).toEqual([]);
  });

  it('a missing or unverified step does not complete only the desired side', () => {
    const state = pendingImage();
    const missing = decide(state, { ...complete('verified'), handoffId: 'handoff-missing' });
    expect(missing.disposition).toBe('no-change');
    expect(missing.objectOps).toEqual([]);
    const unverified = decide(state, complete('verified', false));
    expect(unverified.disposition).toBe('no-change');
    expect(unverified.outboxOps).toEqual([]);
    const mismatched = decide(state, {
      ...complete('verified'),
      resultDigest: `sha256:${'b'.repeat(64)}`,
    });
    expect(mismatched.disposition).toBe('refused');
    expect(mismatched.objectOps).toEqual([]);
  });

  it('verified completion writes the outbox and forgets only when no duty remains', () => {
    const held = decide(pendingImage(), complete('verified'));
    const heldRow = written(held);
    expect(heldRow.want).toBe('absent');
    expect(heldRow.handoff).toMatchObject({ state: 'completed', resultDigest: imageDigest });
    expect(heldRow.meta).not.toHaveProperty('completedNativeHandoff');
    expect(held.outboxOps).toEqual([
      { kind: 'complete', handoffId: 'handoff-1', completedAt: observedAt },
    ]);
    const released = decide(pendingImage([]), complete('verified'));
    expect(written(released).want).toBe('forget');
    expect(released.outboxOps).toEqual([
      { kind: 'complete', handoffId: 'handoff-1', completedAt: observedAt },
    ]);
  });

  it('an omitted result digest refuses before any write', () => {
    const omitted = { ...complete('verified'), resultDigest: '' } as Event;
    const out = decide(pendingImage(), omitted);
    expect(out.disposition).toBe('refused');
    expect(out.refusalError?.code).toBe('invalid_event_input');
    expect(out.objectOps).toEqual([]);
    expect(out.outboxOps).toEqual([]);
  });
});

describe('stage-transfer', () => {
  const subject = row({
    objectId: transferId,
    kind: 'transfer',
    meta: transferMeta(),
    specDigest: 'transfer-digest',
    want: 'run',
  });
  const staged = {
    stagingPath: '/tmp/export',
    byteLength: 4,
    sha256: imageDigest,
    relativePath: 'result.txt',
    slot: 'result',
  };

  it('stages export metadata without changing object identity', () => {
    const out = decide(target(subject), {
      kind: 'stage-transfer',
      objectId: transferId,
      advanceRequestId: 'stage-1',
      pinnedReady: ready,
      stagePatch: { kind: 'export', stagedExport: staged },
      observedAt,
    });
    const next = written(out);
    expect(next.objectId).toBe(transferId);
    expect(next.specDigest).toBe('transfer-digest');
    expect(next.kind).toBe('transfer');
    if (next.meta.metaKind !== 'transfer') throw new Error('expected transfer meta');
    expect(next.meta.stagedExport).toEqual(staged);
    const again = decide(target(next), {
      kind: 'stage-transfer',
      objectId: transferId,
      advanceRequestId: 'stage-2',
      pinnedReady: ready,
      stagePatch: { kind: 'export', stagedExport: { ...staged, stagingPath: '/tmp/other' } },
      observedAt,
    });
    expect(again.disposition).toBe('refused');
    expect(again.refusalError?.code).toBe('spec_digest_mismatch');
    expect(again.objectOps).toEqual([]);
  });

  it('refuses staging on a non-transfer row', () => {
    const image = row({ objectId: imageId, kind: 'image', meta: imageMeta() });
    const out = decide(target(image), {
      kind: 'stage-transfer',
      objectId: imageId,
      advanceRequestId: 'stage-1',
      pinnedReady: ready,
      stagePatch: { kind: 'export', stagedExport: staged },
      observedAt,
    });
    expect(out.disposition).toBe('refused');
    expect(out.objectOps).toEqual([]);
  });
});

describe('apply driver', () => {
  it('apply consumes only the decision and does not default a deleted handoff field', async () => {
    const ts = await import('typescript6');
    const source = ts.createSourceFile(
      'nanohost-desired-objects-native.ts',
      readFileSync(new URL('./nanohost-desired-objects-native.ts', import.meta.url), 'utf8'),
      ts.ScriptTarget.Latest,
      true
    );
    const functions = source.statements.filter(ts.isFunctionDeclaration);
    const apply = functions.find((fn) => fn.name?.text === 'applyDesiredObjectDecisionInTx');
    const driver = functions.find((fn) => fn.name?.text === 'runDesiredTransaction');
    expect(apply).toBeDefined();
    expect(driver).toBeDefined();
    expect(apply!.parameters.map((p) => p.name.getText())).toEqual(['sqlite', 'decision']);
    const defaults: string[] = [];
    function inspect(node: import('typescript6').Node) {
      if (
        ts.isBinaryExpression(node) &&
        (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
          node.operatorToken.kind === ts.SyntaxKind.BarBarToken) &&
        ts.isPropertyAccessExpression(node.left) &&
        (node.left.name.text === 'handoffsToComplete' ||
          node.left.name.text === 'objectOps' ||
          node.left.name.text === 'outboxOps' ||
          node.left.name.text === 'stepTransitions')
      ) {
        defaults.push(node.getText());
      }
      ts.forEachChild(node, inspect);
    }
    inspect(apply!.body!);
    expect(defaults).toEqual([]);
    expect(apply!.getText()).not.toContain('handoffsToComplete');
    const calls: string[] = [];
    function visit(node: import('typescript6').Node) {
      if (
        ts.isCallExpression(node) &&
        node.expression.getText() === 'applyDesiredObjectDecisionInTx'
      ) {
        calls.push(node.arguments.map((arg) => arg.getText()).join(','));
      }
      ts.forEachChild(node, visit);
    }
    visit(driver!.body!);
    expect(calls).toEqual(['sqlite,decision']);
    expect(driver!.getText()).toContain(
      'const decision = decideDesiredObjectTransition(state, event)'
    );
  });
});

it('T02/T05, T08–T10, T13–T21 keep physical release separate from a locked result', () => {
  type Contract = {
    standingKinds: string[];
    runToCompletionKinds: string[];
    wants: string[];
    phases: string[];
    transitions: { id: string; from: string; guard: string; to: string }[];
  };
  const contract: Contract = JSON.parse(
    readFileSync(
      new URL('../../../../docs/core/nanohost-object-contract.json', import.meta.url),
      'utf8'
    )
  );
  const edges = new Map(contract.transitions.map((item) => [item.id, item]));
  const classes = [...contract.standingKinds, ...contract.runToCompletionKinds];
  expect(classes.toSorted()).toEqual(['image', 'sandbox', 'storage', 'transfer']);
  expect(contract.wants).toEqual(['run', 'absent', 'forget']);
  expect(edges.get('T02')).toMatchObject({ from: 'none', to: 'absent' });
  expect(edges.get('T05')).toMatchObject({ from: 'queued', guard: 'never_started', to: 'absent' });
  expect(edges.get('T08')?.guard).toContain('standing_kind');
  expect(edges.get('T09')?.guard).toContain('run_to_completion');
  expect(edges.get('T17')?.to.split('|')).toEqual(['releasing', 'absent']);
  expect(edges.get('T18')?.guard).toBe('no_held_standing_claims');
  expect(edges.get('T20')).toMatchObject({ from: 'releasing', to: 'absent' });
  const incoming = ['T01', 'T04', 'T08', 'T09', 'T10', 'T11', 'T13', 'T20'].map(
    (id) => edges.get(id)?.to
  );
  expect(incoming).toEqual(contract.phases);
});
