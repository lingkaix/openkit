import { readFileSync } from 'node:fs';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type { HostObjectStatus } from '@openkit/worker-protocol';
import { describe, expect, it } from 'vitest';
import {
  computeDesiredObjectBudget,
  type DesiredBoundObligation,
  type DesiredStepTransition,
  decideDesiredObjectTransition,
  desiredObjectBudgetError,
  type DesiredObjectDecideEvent as Event,
  type DesiredObjectDecideOutput as Output,
  type DesiredObjectRecordState as Row,
  type DesiredObjectDecisionState as State,
} from '../hosts/desired-object-decide.js';
import {
  NanoHostDesiredObjectsRefusal,
  type ParsedStoredOutboxRow,
  parseCallerSettlementMeta,
  parseStoredDesiredObjectRow,
  parseStoredSettlementMetaJson,
  type StoredRefusedEvidenceEntry,
  type StoredSettlementMeta,
} from '../hosts/nanohost-desired-objects-codecs.js';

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
  createInput: {},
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
function sandboxMeta(): Extract<StoredSettlementMeta, { metaKind: 'sandbox' }> {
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
    blobDigestsReferencedElsewhere: [],
  };
}

const planKeys = [
  'allocationTransitions',
  'blobOp',
  'blobPruneDigests',
  'disposition',
  'journalAllocationOps',
  'journalStepOps',
  'nextRevision',
  'objectOps',
  'outboxOps',
  'refusalError',
  'reply',
  'revisionOp',
  'stepTransitions',
] as const;

function priorOf(state: State, objectId: string): Row | undefined {
  return (
    state.activeObjects.find((row) => row.objectId === objectId) ??
    (state.subject?.objectId === objectId ? state.subject : undefined)
  );
}

function assertClosedPlan(state: State, event: Event, out: Output): void {
  expect(Object.keys(out).sort()).toEqual([...planKeys].sort());
  expect(out.journalStepOps.map((op) => op.transition)).toEqual([...out.stepTransitions]);
  expect(out.journalAllocationOps.map((op) => op.transition)).toEqual([
    ...out.allocationTransitions,
  ]);
  const wantOrder = { run: 0, absent: 1, forget: 2 } as const;
  for (const op of out.objectOps) {
    const next = op.record;
    if (op.kind === 'update') {
      const prior = priorOf(state, next.objectId);
      expect(prior, `update ${next.objectId} has no prior`).toBeDefined();
      if (prior === undefined) continue;
      expect([next.targetId, next.objectId, next.kind]).toEqual([
        prior.targetId,
        prior.objectId,
        prior.kind,
      ]);
      expect(next.originEpochId).toEqual(prior.originEpochId);
      expect(next.specDigest).toEqual(prior.specDigest);
      expect(next.spec).toEqual(prior.spec);
      expect(next.createdAt).toEqual(prior.createdAt);
      expect(wantOrder[next.want]).toBeGreaterThanOrEqual(wantOrder[prior.want]);
      expect(next.contactLevel).toBeGreaterThanOrEqual(prior.contactLevel);
      if (next.want !== prior.want) {
        expect(out.nextRevision).toBeGreaterThan(state.targetRevision.revision);
        expect(next.desiredRevision).toBe(out.nextRevision);
      }
      if (prior.stepOutcome.state !== 'open') expect(next.stepOutcome).toEqual(prior.stepOutcome);
    } else {
      expect(event.kind, `insert ${next.objectId} is not an admission`).toBe('admit');
      if (event.kind !== 'admit') continue;
      expect([next.targetId, next.objectId, next.kind]).toEqual([
        state.targetId,
        event.object.id,
        event.object.kind,
      ]);
      expect(next.spec).toEqual(event.object.spec);
      expect(next.specDigest).toEqual(event.specDigest);
      expect(next.originEpochId).toEqual(event.resolvedOriginEpochId);
      expect(next.createdAt).toEqual(event.observedAt);
    }
    if (next.want === 'forget') {
      expect(next.obligations.filter((item) => item.open)).toEqual([]);
      expect(next.allocationState).not.toBe('open');
      expect(next.handoff.state).not.toBe('pending');
    }
  }
  if (out.reply !== null && out.reply.kind === 'apply-sync') {
    for (const refusal of out.reply.perObjectRefusals ?? []) {
      if (refusal.disposition !== 'non-proof') continue;
      const prior = priorOf(state, refusal.objectId);
      expect(prior, `non-proof ${refusal.objectId} has no prior`).toBeDefined();
      const next = out.objectOps.find((op) => op.record.objectId === refusal.objectId)?.record;
      if (prior !== undefined && next !== undefined) {
        expect(next.lastStatus).toEqual(prior.lastStatus);
        expect(next.stepOutcome).toEqual(prior.stepOutcome);
      }
      const ids = new Set((prior?.obligations ?? []).map((item) => item.obligationId));
      expect(out.stepTransitions.filter((step) => ids.has(step.obligationId))).toEqual([]);
    }
  }
  const boundIds = new Set<string>();
  for (const row of state.activeObjects) {
    for (const item of row.obligations) boundIds.add(`${item.kind}:${item.obligationId}`);
  }
  if (state.subject !== null) {
    for (const item of state.subject.obligations) boundIds.add(`${item.kind}:${item.obligationId}`);
  }
  for (const op of out.objectOps) {
    for (const item of op.record.obligations) boundIds.add(`${item.kind}:${item.obligationId}`);
  }
  for (const step of out.stepTransitions) {
    expect(boundIds.has(`${step.obligationKind}:${step.obligationId}`)).toBe(true);
  }
  for (const allocation of out.allocationTransitions) {
    const carrier =
      out.objectOps.find((op) => op.record.kind === 'sandbox')?.record ?? state.subject;
    if (carrier !== null && typeof carrier.spec.createRequestId === 'string') {
      expect(allocation.createRequestId).toBe(carrier.spec.createRequestId);
    }
  }
  if (out.disposition === 'refused') {
    expect(out.refusalError).not.toBeNull();
    expect(out.nextRevision).toBe(state.targetRevision.revision);
    expect(out.revisionOp).toEqual({ kind: 'none' });
    expect(out.blobOp).toEqual({ kind: 'none' });
    expect(out.blobPruneDigests).toEqual([]);
    expect(out.objectOps).toEqual([]);
    expect(out.outboxOps).toEqual([]);
    expect(out.stepTransitions).toEqual([]);
    expect(out.allocationTransitions).toEqual([]);
    expect(out.journalStepOps).toEqual([]);
    expect(out.journalAllocationOps).toEqual([]);
    expect(out.reply).toBeNull();
  }
  if (out.disposition === 'no-change') {
    expect(out.refusalError).toBeNull();
    expect(out.nextRevision).toBe(state.targetRevision.revision);
    expect(out.revisionOp).toEqual({ kind: 'none' });
    expect(out.blobOp).toEqual({ kind: 'none' });
    expect(out.blobPruneDigests).toEqual([]);
    expect(out.objectOps).toEqual([]);
    expect(out.outboxOps).toEqual([]);
    expect(out.stepTransitions).toEqual([]);
    expect(out.allocationTransitions).toEqual([]);
  } else if (out.disposition === 'mutated') {
    expect(out.refusalError).toBeNull();
  }
}

function decide(state: State, event: Event): Output {
  const before = structuredClone({ state, event });
  const out = decideDesiredObjectTransition(state, event);
  expect({ state, event }).toEqual(before);
  expect(decideDesiredObjectTransition(state, event)).toEqual(out);
  assertClosedPlan(state, event, out);
  return out;
}
function written(out: Output): Row {
  const op = out.objectOps[0];
  if (op === undefined) throw new Error(`expected an object write, got ${out.disposition}`);
  return op.record;
}

function admit(want: 'run' | 'absent' | 'forget' = 'run'): Extract<Event, { kind: 'admit' }> {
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

function withdraw(
  objectId: string,
  explicit: DesiredBoundObligation | null = null
): Extract<Event, { kind: 'withdraw' }> {
  return {
    kind: 'withdraw',
    objectId,
    advanceRequestId: 'withdraw-1',
    pinnedReady: null,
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
  receiverDecision: 'pending' | 'verified' | 'refused'
): Extract<Event, { kind: 'complete-handoff' }> {
  return {
    kind: 'complete-handoff',
    objectId: imageId,
    handoffId: pendingOutbox.handoffId,
    handoffKind: 'image-prepared',
    originalKey: imageId,
    resultDigest: imageDigest,
    receiverDecision,
    refusalReason: receiverDecision === 'refused' ? 'receiver refused' : null,
    idleDeleteClosed: false,
    observedAt,
  };
}

describe('admission', () => {
  it('checks the first absent transfer path without blocking withdrawal of a retained export', () => {
    const event = admitKind('transfer', ready);
    if (event.kind !== 'admit' || event.object.kind !== 'transfer')
      throw new Error('Expected transfer admission.');
    const object = { ...event.object, want: 'absent' as const };
    expect(written(decide(target(null), { ...event, object })).want).toBe('absent');

    const directories = Array(18).fill('界'.repeat(80)).join('/');
    const spec = {
      ...transferExportSpec,
      relativePath: `launch_00000000-0000-7000-8000-000000000001/outputs/${directories}/report.md`,
    };
    const request = { ...event, object: { ...object, spec } };
    const retained = row({
      kind: 'transfer',
      objectId: transferId,
      spec,
      specDigest: event.specDigest,
      meta: transferMeta(),
      contactLevel: 1,
    });
    expect(written(decide(target(retained), request)).want).toBe('absent');
    const fresh = decide(target(null), request);
    expect(fresh.disposition).toBe('refused');
    expect(fresh.refusalError?.wireCode).toBe('nanohost_object_protocol_fault');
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

  it('a withdrawal whose pin no longer matches the current authority is refused', () => {
    const existing = row({
      objectId: imageId,
      kind: 'image',
      meta: imageMeta(),
      contactLevel: 1,
      obligations: [duty('image-acquire', imageId)],
    });
    const out = decide(target(existing), {
      ...withdraw(imageId),
      pinnedReady: { ...ready, connectionGeneration: 3 },
    });
    expect(out.disposition).toBe('refused');
    expect(out.refusalError?.code).toBe('connection_mismatch');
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

  it.each(['image', 'transfer', 'storage'] as const)(
    'decides whether to forget the failed %s after withdrawal without changing the failure',
    (kind) => {
      // T17b: the Host reports absence after a run-to-completion failure with no residue.
      const running = target(matrixRow(kind, 'run', 1), sentRevision());
      const failed = decide(running, syncOf(running, [modelStatus(kind, 'failed', 'none')], 17, 2));
      const record = written(failed);
      expect(record.want).toBe('absent');
      expect(record.stepOutcome).toMatchObject({ state: 'failed', owner: 'host' });
      const sent = record.meta.absentSentRevision;
      if (sent === null) throw new Error('Core did not send the withdrawal');
      const withdrawn = commit(running, failed);
      const proof = modelStatus(kind, 'absent', 'none');
      const result = decide(withdrawn, syncOf(withdrawn, [proof], sent, 3));
      expect(written(result).want).toBe(kind === 'storage' ? 'absent' : 'forget');
      expect(written(result).stepOutcome).toEqual(record.stepOutcome);
      expect(result.stepTransitions).toEqual([]);
      expect(result.outboxOps).toEqual([]);
    }
  );

  it('does not accept a failed image withdrawal without the evidence for T17b', () => {
    const running = target(matrixRow('image', 'run', 1), sentRevision());
    const failed = decide(
      running,
      syncOf(running, [modelStatus('image', 'failed', 'none')], 17, 2)
    );
    const record = written(failed);
    const sent = record.meta.absentSentRevision;
    if (sent === null || record.stepOutcome.state !== 'failed')
      throw new Error('Expected a failed image and a sent withdrawal');
    const refuses = (row: Row, applied = sent) => {
      const state = target(row, sentRevision(sent));
      const out = decide(
        state,
        syncOf(state, [modelStatus('image', 'absent', 'none')], applied, 3)
      );
      expect(written(out).want).toBe('absent');
      expect(written(out).stepOutcome).toEqual(row.stepOutcome);
      expect(out.stepTransitions).toEqual([]);
    };
    refuses(record, sent - 1);
    refuses({ ...record, meta: { ...record.meta, absentSentRevision: null } });
    refuses({ ...record, lastObservedEpoch: successor });
    refuses({ ...record, obligations: [idleDuty()] });
    refuses({ ...record, stepOutcome: { ...record.stepOutcome, owner: 'core' } });
    refuses({ ...record, lastStatus: modelStatus('image', 'failed', 'present') });
    refuses({ ...record, lastStatus: modelStatus('image', 'failed', 'unknown') });
    refuses({ ...record, lastStatus: modelStatus('image', 'unknown', 'none') });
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
    const sibling = row({
      objectId: imageId,
      kind: 'image',
      meta: { ...imageMeta(), runSentRevision: 17 },
      spec: imageSpec,
      contactLevel: 1,
      obligations: [duty('image-acquire', imageId)],
    });
    const paired = { ...inspectionState, activeObjects: [inspection, sibling] };
    const failedInspection = decide(
      paired,
      syncOf(
        paired,
        [
          {
            id: imageId,
            kind: 'image',
            phase: 'succeeded',
            attempt: 1,
            result: { digest: imageDigest },
          },
          { id: storageId, kind: 'storage', phase: 'succeeded', attempt: 1, result: {} },
        ],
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
          },
        }
      )
    );
    expect(failedInspection.disposition).toBe('mutated');
    expect(failedInspection.refusalError).toBeNull();
    if (failedInspection.reply?.kind !== 'apply-sync') throw new Error('expected apply-sync reply');
    expect(failedInspection.reply.perObjectRefusals).toEqual([
      expect.objectContaining({
        objectId: storageId,
        disposition: 'contradictory-final',
        reason: 'inspection payload is not a stored result',
      }),
    ]);
    const locked = recordOf(failedInspection, storageId, inspection);
    expect(locked.want).toBe('absent');
    expect(locked.stepOutcome).toMatchObject({
      state: 'failed',
      owner: 'core',
      failedCheck: 'storage.inspect',
    });
    const proceeded = recordOf(failedInspection, imageId, sibling);
    expect(proceeded.want).toBe('forget');
    expect(proceeded.stepOutcome).toMatchObject({ state: 'succeeded', imageDigest });
    expect(failedInspection.objectOps.map((op) => op.record.objectId).sort()).toEqual(
      [imageId, storageId].sort()
    );
  });
});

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
    lastStatus: absentStatus(imageId, 'image', {
      kind: 'operator_fence',
      attestationRef: 'operator/1',
    }),
  });
  return { ...target(subject), pendingOutbox: [pendingOutbox] };
}

describe('complete-handoff', () => {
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

const kinds = ['image', 'sandbox', 'storage', 'transfer'] as const;
type Kind = (typeof kinds)[number];
const objectIds: Record<Kind, string> = {
  image: imageId,
  sandbox: sandboxId,
  storage: storageId,
  transfer: transferId,
};
const transferExportSpec = {
  operation: 'export' as const,
  incarnationId: sandboxId,
  sandboxId,
  relativePath: 'result.txt',
  slot: 'result',
  presence: 'required' as const,
  purpose: 'terminal' as const,
  maxByteLength: 100,
  finalStatusAccepted: true,
};
const deleteRequestId = 'd'.repeat(64);
const hostPhases = [
  'queued',
  'attempting',
  'running',
  'succeeded',
  'failed',
  'unknown',
  'releasing',
  'absent',
] as const satisfies readonly HostObjectStatus['phase'][];
type Residue = 'none' | 'present' | 'unknown';

function metaFor(kind: Kind): StoredSettlementMeta {
  if (kind === 'image') return imageMeta();
  if (kind === 'sandbox') return sandboxMeta();
  if (kind === 'storage') return storageMeta();
  return transferMeta();
}
function specFor(kind: Kind): Row['spec'] {
  if (kind === 'image') return imageSpec;
  if (kind === 'sandbox') return sandboxSpec;
  if (kind === 'storage') return storageSpec;
  return transferExportSpec;
}
function dutyFor(kind: Kind): DesiredBoundObligation {
  const obligationKind = {
    image: 'image-acquire',
    sandbox: 'sandbox-allocation',
    storage: 'retirement-inspection',
    transfer: 'transfer-step',
  } as const;
  return {
    kind: obligationKind[kind],
    obligationId: `original-step-${kind}`,
    occurrenceId: kind === 'sandbox' ? createRequestId : objectIds[kind],
    open: true,
    receiptRequired: kind === 'storage',
  };
}
function idleDuty(): DesiredBoundObligation {
  return {
    kind: 'idle-delete',
    obligationId: 'original-delete',
    occurrenceId: deleteRequestId,
    open: true,
    receiptRequired: true,
  };
}
function preparedImageMeta(): StoredSettlementMeta {
  return {
    ...unsent,
    metaKind: 'image-prepared',
    operation: 'image.acquire',
    authoredArtifactId: 'artifact-1',
    authoredArtifactVersion: 1,
    authoredContentDigest: imageDigest,
    inputDigest: imageDigest,
    originalExecutionRef: null,
    requiresNativeImageHandoff: true,
  };
}
function admitKind(kind: Kind, pin: typeof ready | null): Event {
  const object =
    kind === 'image'
      ? { id: imageId, kind, want: 'run' as const, spec: imageSpec }
      : kind === 'sandbox'
        ? { id: sandboxId, kind, want: 'run' as const, spec: sandboxSpec }
        : kind === 'storage'
          ? { id: storageId, kind, want: 'run' as const, spec: storageSpec }
          : { id: transferId, kind, want: 'run' as const, spec: transferExportSpec };
  return {
    kind: 'admit',
    replyKind: 'upsert',
    object,
    specDigest: `${kind}-digest`,
    resolvedOriginEpochId: epoch,
    pinnedReady: pin,
    callerMeta: metaFor(kind),
    initialObligations: [dutyFor(kind)],
    admitAllocation: kind === 'sandbox',
    sandboxAllocation: kind === 'sandbox' ? { executionId: 'exec-1', stepId: 'step-1' } : null,
    blobInsert: null,
    observedAt,
  };
}
function commit(state: State, out: Output): State {
  const objectId = state.subject?.objectId;
  const subject =
    (objectId === undefined
      ? undefined
      : out.objectOps.find((op) => op.record.objectId === objectId)?.record) ?? state.subject;
  let targetRevision = state.targetRevision;
  if (out.revisionOp.kind !== 'none') {
    const op = out.revisionOp;
    targetRevision = {
      exists: true,
      revision: op.revision,
      lastSync:
        op.lastSyncEpoch === null ||
        op.lastSyncGeneration === null ||
        op.lastSyncSeq === null ||
        op.lastSyncDigest === null ||
        op.lastSentRevision === null
          ? null
          : {
              epoch: op.lastSyncEpoch,
              generation: op.lastSyncGeneration,
              seq: op.lastSyncSeq,
              digest: op.lastSyncDigest,
              sentRevision: op.lastSentRevision,
            },
    };
  }
  return {
    ...state,
    targetRevision,
    subject,
    activeObjects: subject !== null && subject.forgottenAt === null ? [subject] : [],
  };
}
function recordOf(out: Output, objectId: string, fallback: Row): Row {
  return out.objectOps.find((op) => op.record.objectId === objectId)?.record ?? fallback;
}
function observerOf(pin: typeof ready) {
  return {
    targetId: pin.targetId,
    identityId: pin.identityId,
    deploymentId: pin.deploymentId,
    physicalEpoch: pin.physicalEpoch,
    connectionGeneration: pin.connectionGeneration,
    receiptStoreId: pin.receiptStoreId,
  };
}
function reportFact(patch: Partial<ReportFact> = {}): ReportFact {
  return {
    epochReplacementFenceVerified: false,
    operatorFenceAttestationVerified: false,
    acquisitionDecisionDigest: null,
    storageInspectRefusedReason: null,
    sanitizedStorageResult: null,
    sandboxStopHandoffDigest: null,
    sandboxStopHandoffProjection: null,
    ...patch,
  };
}
function matrixRow(kind: Kind, want: Row['want'], contact: 0 | 1 | 2): Row {
  const forgotten = want === 'forget';
  const sent = contact === 0 ? null : 12;
  return row({
    objectId: objectIds[kind],
    kind,
    meta: {
      ...metaFor(kind),
      runSentRevision: want === 'run' ? sent : null,
      absentSentRevision: want === 'absent' ? sent : null,
      forgetSentRevision: want === 'forget' ? sent : null,
    },
    spec: specFor(kind),
    specDigest: `${kind}-digest`,
    want,
    desiredRevision: contact === 0 ? 17 : 12,
    contactLevel: contact,
    allocationState: kind !== 'sandbox' ? 'none' : forgotten ? 'closed-cancelled' : 'open',
    obligations: forgotten ? [{ ...dutyFor(kind), open: false }] : [dutyFor(kind)],
    stepOutcome: forgotten
      ? { state: 'cancelled', reason: 'withdrawn before exposure', settledAt: createdAt }
      : { state: 'open' },
    settledAt: forgotten ? createdAt : null,
    ...(contact === 2 ? { lastStatus: modelStatus(kind, 'queued', 'none') } : {}),
  });
}
function modelStatus(
  kind: Kind,
  phase: HostObjectStatus['phase'],
  residue: Residue
): HostObjectStatus {
  const id = objectIds[kind];
  const base = { id, kind };
  switch (phase) {
    case 'queued':
      return { ...base, phase, waitsFor: [] };
    case 'attempting':
    case 'releasing':
      return { ...base, phase, attempt: 1, step: phase, startedAtMs: 1, deadlineMs: 60_000 };
    case 'running':
      return { ...base, phase, attempt: 1, facts: {} };
    case 'succeeded':
      return { ...base, phase, attempt: 1, result: { digest: imageDigest } };
    case 'failed':
      return { ...base, phase, attempt: 1, cause: 'create failed', residue };
    case 'unknown':
      return { ...base, phase, attempt: 1, what: 'release', inspection: 'pending' };
    case 'absent':
      return kind === 'sandbox'
        ? {
            ...base,
            phase,
            proof: {
              kind: 'exact_stop',
              incarnationId: sandboxId,
              sandboxId,
              originPhysicalEpoch: epoch,
              observingPhysicalEpoch: epoch,
              writerObservation: {},
            },
          }
        : { ...base, phase, proof: { kind: 'never_started' } };
  }
}
function stopStatus(incarnationId: string, originPhysicalEpoch: string): HostObjectStatus {
  return {
    id: sandboxId,
    kind: 'sandbox',
    phase: 'absent',
    proof: {
      kind: 'exact_stop',
      incarnationId,
      sandboxId,
      originPhysicalEpoch,
      observingPhysicalEpoch: epoch,
      writerObservation: {},
    },
  };
}

describe('per-kind admission and stored metadata', () => {
  it.each(kinds)('%s admission inserts one row and no outbox', (kind) => {
    const event = admitKind(kind, ready);
    const out = decide(target(null), event);
    expect(out.disposition).toBe('mutated');
    expect(out.nextRevision).toBe(18);
    expect(out.revisionOp).toEqual({
      kind: 'update',
      targetId: ready.targetId,
      revision: 18,
      lastSyncEpoch: null,
      lastSyncGeneration: null,
      lastSyncSeq: null,
      lastSyncDigest: null,
      lastSentRevision: null,
      updatedAt: observedAt,
    });
    expect(out.blobOp).toEqual({ kind: 'none' });
    expect(out.blobPruneDigests).toEqual([]);
    expect(out.outboxOps).toEqual([]);
    expect(out.stepTransitions).toEqual([]);
    expect(out.allocationTransitions).toEqual([]);
    expect(out.objectOps).toEqual([
      {
        kind: 'insert',
        record: {
          targetId: ready.targetId,
          objectId: objectIds[kind],
          kind,
          want: 'run',
          spec: specFor(kind),
          specDigest: `${kind}-digest`,
          desiredRevision: 18,
          contactLevel: 0,
          originEpochId: epoch,
          meta: metaFor(kind),
          stepOutcome: { state: 'open' },
          handoff: { state: 'none' },
          allocationState: kind === 'sandbox' ? 'open' : 'none',
          obligations: [dutyFor(kind)],
          lastStatus: null,
          lastObservedEpoch: null,
          lastObservedSeq: null,
          lastObservedAttempt: null,
          createdAt: observedAt,
          updatedAt: observedAt,
          settledAt: null,
          forgottenAt: null,
        },
      },
    ]);
    if (out.reply?.kind !== 'upsert') throw new Error('expected upsert reply');
    expect(out.reply.revision).toBe(18);
    expect(out.reply.record).toMatchObject({ objectId: objectIds[kind], want: 'run' });
  });

  it.each(kinds)('%s refuses each missing or stale Ready field on its own', (kind) => {
    const cases: {
      label: string;
      auth: typeof ready | null;
      pin: typeof ready | null;
      code: string;
    }[] = [
      {
        label: 'authoritative missing',
        auth: null,
        pin: ready,
        code: 'missing_authoritative_epoch',
      },
      { label: 'pin missing', auth: ready, pin: null, code: 'missing_authoritative_epoch' },
      { label: 'both missing', auth: null, pin: null, code: 'missing_authoritative_epoch' },
      {
        label: 'stale epoch',
        auth: ready,
        pin: { ...ready, physicalEpoch: successor },
        code: 'epoch_mismatch',
      },
      {
        label: 'stale generation',
        auth: ready,
        pin: { ...ready, connectionGeneration: 3 },
        code: 'connection_mismatch',
      },
      {
        label: 'stale connection',
        auth: ready,
        pin: { ...ready, connectionId: 'connection-3' },
        code: 'connection_mismatch',
      },
      {
        label: 'stale deployment',
        auth: ready,
        pin: { ...ready, deploymentId: 'deployment-0' },
        code: 'connection_mismatch',
      },
      {
        label: 'stale identity',
        auth: ready,
        pin: { ...ready, identityId: 'host-0' },
        code: 'connection_mismatch',
      },
      {
        label: 'stale store',
        auth: ready,
        pin: { ...ready, receiptStoreId: 'store-0' },
        code: 'connection_mismatch',
      },
      {
        label: 'stale target',
        auth: ready,
        pin: { ...ready, targetId: 'host-2' },
        code: 'connection_mismatch',
      },
    ];
    for (const item of cases) {
      const out = decide(target(null, freshRevision(), item.auth), admitKind(kind, item.pin));
      expect(out.disposition, item.label).toBe('refused');
      expect(out.refusalError?.code, item.label).toBe(item.code);
      expect(out.objectOps, item.label).toEqual([]);
    }
  });

  it('decodes legal metadata and refuses omitted or alien stored fields', () => {
    const legalJson = JSON.stringify({
      runSentRevision: null,
      absentSentRevision: null,
      forgetSentRevision: null,
      refusedEvidence: [],
    });
    const legal = parseStoredSettlementMetaJson('image', imageSpec, legalJson, imageId);
    expect(legal).toEqual(imageMeta());
    const admitted = decide(target(null), { ...admit(), callerMeta: legal });
    expect(admitted.objectOps).toEqual([
      expect.objectContaining({
        kind: 'insert',
        record: expect.objectContaining({ meta: legal, want: 'run' }),
      }),
    ]);
    expect(admitted.outboxOps).toEqual([]);
    expect(parseCallerSettlementMeta('image', imageSpec, null, imageId)).toEqual(imageMeta());
    expect(() => parseStoredSettlementMetaJson('image', imageSpec, null, imageId)).toThrow(
      expect.objectContaining({
        name: 'NanoHostDesiredObjectsRefusal',
        code: 'nanohost_object_protocol_fault',
      })
    );
    const preparedWithoutDigest = {
      operation: 'image.acquire',
      authoredArtifactId: 'ar_01950000000070008000000000000001',
      authoredArtifactVersion: 1,
      authoredContentDigest: imageDigest,
      originalExecutionRef: null,
      requiresNativeImageHandoff: false,
      runSentRevision: null,
      absentSentRevision: null,
      forgetSentRevision: null,
      refusedEvidence: [],
    };
    expect(() =>
      parseStoredSettlementMetaJson(
        'image',
        imageSpec,
        JSON.stringify(preparedWithoutDigest),
        imageId
      )
    ).toThrow(NanoHostDesiredObjectsRefusal);
    expect(() =>
      parseStoredSettlementMetaJson(
        'image',
        imageSpec,
        JSON.stringify({ ...JSON.parse(legalJson), retainedExactStopProof: {} }),
        imageId
      )
    ).toThrow(NanoHostDesiredObjectsRefusal);
  });

  function storedImageRow(settlementMetaJson: string | null) {
    return {
      targetId: ready.targetId,
      objectId: imageId,
      kind: 'image' as const,
      want: 'absent' as const,
      specJson: JSON.stringify(imageSpec),
      specDigest: sha256CanonicalJson(imageSpec),
      desiredRevision: 17,
      everContacted: 0 as const,
      originEpochId: epoch,
      settlementMetaJson,
      createdAt,
      updatedAt: createdAt,
      lastObservedEpoch: null,
      lastObservedSeq: null,
      lastObservedAttempt: null,
      lastStatusJson: null,
      settledAt: null,
      forgottenAt: null,
      schemaVersion: 1,
    };
  }

  it.each(['{}', null] as const)(
    'stored settlementMetaJson %s refuses with nanohost_object_protocol_fault and writes no row',
    (representation) => {
      const protocolFault = expect.objectContaining({
        name: 'NanoHostDesiredObjectsRefusal',
        code: 'nanohost_object_protocol_fault',
      });
      expect(() => parseStoredDesiredObjectRow(storedImageRow(representation))).toThrow(
        protocolFault
      );
      expect(() =>
        parseStoredSettlementMetaJson('image', imageSpec, representation, imageId)
      ).toThrow(protocolFault);
    }
  );

  it('row decode of the closed null settlement object and contacted settlement object completes pending handoff', () => {
    const uncontacted = JSON.stringify({
      runSentRevision: null,
      absentSentRevision: null,
      forgetSentRevision: null,
      refusedEvidence: [],
    });
    const decodedUncontacted = parseStoredDesiredObjectRow(storedImageRow(uncontacted));
    expect(decodedUncontacted.record.contactLevel).toBe(0);
    expect(decodedUncontacted.meta).toEqual(imageMeta());
    expect(parseStoredSettlementMetaJson('image', imageSpec, uncontacted, imageId)).toEqual(
      decodedUncontacted.meta
    );

    const base = pendingImage([]);
    const subject = base.subject;
    if (subject === null || subject.lastStatus === null) throw new Error('expected pending image');
    const contacted = JSON.stringify({
      runSentRevision: 17,
      absentSentRevision: 17,
      forgetSentRevision: null,
      refusedEvidence: [],
    });
    const decodedContacted = parseStoredDesiredObjectRow({
      ...storedImageRow(contacted),
      everContacted: 2,
      want: 'absent',
      lastObservedEpoch: epoch,
      lastObservedSeq: 1,
      lastObservedAttempt: 1,
      lastStatusJson: JSON.stringify(subject.lastStatus),
    });
    expect(decodedContacted.record.contactLevel).toBe(2);
    expect(decodedContacted.meta).toEqual({
      ...imageMeta(),
      runSentRevision: 17,
      absentSentRevision: 17,
    });
    const withDecoded = {
      ...subject,
      ...decodedContacted.record,
      meta: decodedContacted.meta,
      handoff: subject.handoff,
      obligations: [],
    };
    const state = { ...base, subject: withDecoded, activeObjects: [withDecoded] };
    const finished = decide(state, complete('verified'));
    expect(finished.disposition).toBe('mutated');
    expect(finished.objectOps).toEqual([
      expect.objectContaining({
        kind: 'update',
        record: expect.objectContaining({
          want: 'forget',
          handoff: {
            state: 'completed',
            handoffId: pendingOutbox.handoffId,
            handoffKind: 'image-prepared',
            originalKey: imageId,
            resultDigest: imageDigest,
            completedAt: observedAt,
          },
        }),
      }),
    ]);
    expect(finished.outboxOps).toEqual([
      { kind: 'complete', handoffId: pendingOutbox.handoffId, completedAt: observedAt },
    ]);
    expect(finished.stepTransitions).toEqual([]);
  });

  it.each([1, 2] as const)(
    'stored contact %s with all-null send stamps refuses nanohost_object_protocol_fault',
    (everContacted) => {
      const representation = JSON.stringify({
        runSentRevision: null,
        absentSentRevision: null,
        forgetSentRevision: null,
        refusedEvidence: [],
      });
      expect(() =>
        parseStoredDesiredObjectRow({ ...storedImageRow(representation), everContacted })
      ).toThrow(
        expect.objectContaining({
          name: 'NanoHostDesiredObjectsRefusal',
          code: 'nanohost_object_protocol_fault',
        })
      );
    }
  );

  it('omitted settlementMetaJson refuses at row decode', () => {
    const stored = {
      targetId: ready.targetId,
      objectId: imageId,
      kind: 'image' as const,
      want: 'absent' as const,
      specJson: JSON.stringify(imageSpec),
      specDigest: sha256CanonicalJson(imageSpec),
      desiredRevision: 17,
      everContacted: 2 as const,
      originEpochId: epoch,
      settlementMetaJson: null,
      createdAt,
      updatedAt: createdAt,
      lastObservedEpoch: null,
      lastObservedSeq: null,
      lastObservedAttempt: null,
      lastStatusJson: null,
      settledAt: null,
      forgottenAt: null,
      schemaVersion: 1,
    };
    Reflect.deleteProperty(stored, 'settlementMetaJson');
    expect(() => parseStoredDesiredObjectRow(stored)).toThrow(NanoHostDesiredObjectsRefusal);
    expect(() =>
      parseStoredSettlementMetaJson(
        'image',
        imageSpec,
        undefined as unknown as string | null,
        imageId
      )
    ).toThrow(NanoHostDesiredObjectsRefusal);
  });

  it.each(kinds)('%s refuses an omitted caller meta before any write', (kind) => {
    const event = admitKind(kind, ready);
    Reflect.deleteProperty(event, 'callerMeta');
    const out = decide(target(null), event);
    expect(out.disposition).toBe('refused');
    expect(out.refusalError?.code).toBe('invalid_event_input');
    expect(out.objectOps).toEqual([]);
    expect(out.outboxOps).toEqual([]);
  });
});

describe('four-kind exposure, withdrawal and late reports', () => {
  it.each(kinds)('%s cancels before exposure and keeps the duty after it', (kind) => {
    const subject = matrixRow(kind, 'run', 0);
    const state = target(subject, sentRevision());
    const emitted = decide(state, syncOf(state, [], 0, 2));
    const emittedRow = written(emitted);
    expect(emittedRow.want).toBe('run');
    expect(emittedRow.contactLevel).toBe(1);
    expect(emittedRow.meta.runSentRevision).toBe(emitted.nextRevision);
    expect(emitted.outboxOps).toEqual([]);
    expect(emitted.stepTransitions).toEqual([]);
    expect(emitted.revisionOp).toMatchObject({
      kind: 'update',
      revision: emitted.nextRevision,
      lastSentRevision: emitted.nextRevision,
      lastSyncSeq: 2,
    });
    const afterEmit = commit(state, emitted);
    const withdrawn = decide(afterEmit, withdraw(objectIds[kind]));
    const withdrawnRow = written(withdrawn);
    expect(withdrawnRow.want).toBe('absent');
    expect(withdrawnRow.stepOutcome).toEqual({ state: 'open' });
    expect(withdrawnRow.obligations).toEqual([dutyFor(kind)]);
    expect(withdrawn.stepTransitions).toEqual([]);
    expect(withdrawn.allocationTransitions).toEqual([]);
    expect(withdrawn.outboxOps).toEqual([]);
    const fresh = decide(afterEmit, syncOf(afterEmit, [], 0, 3));
    expect(fresh.disposition).toBe('mutated');
    expect(fresh.stepTransitions).toEqual([]);
    expect(fresh.allocationTransitions).toEqual([]);
    expect(fresh.outboxOps).toEqual([]);
    const progressed = recordOf(fresh, objectIds[kind], emittedRow);
    expect(progressed.contactLevel).toBe(emittedRow.contactLevel);
    expect(progressed.want).toBe(emittedRow.want);
    expect(progressed.obligations).toEqual(emittedRow.obligations);
    expect(progressed.stepOutcome).toEqual(emittedRow.stepOutcome);
    expect(progressed.handoff).toEqual(emittedRow.handoff);
    expect(progressed.allocationState).toBe(emittedRow.allocationState);
    expect(progressed.meta.runSentRevision).toBe(emittedRow.meta.runSentRevision);
    expect(fresh.revisionOp).toMatchObject({
      kind: 'update',
      lastSyncSeq: 3,
      lastSentRevision: emittedRow.meta.runSentRevision,
    });

    const cancelled = decide(state, withdraw(objectIds[kind]));
    const cancelledRow = written(cancelled);
    const cancelOutcome = {
      state: 'cancelled' as const,
      reason: 'withdrawn before exposure',
      settledAt: observedAt,
    };
    expect(cancelledRow.want).toBe('forget');
    expect(cancelledRow.stepOutcome).toEqual(cancelOutcome);
    expect(cancelledRow.obligations).toEqual([{ ...dutyFor(kind), open: false }]);
    expect(cancelled.stepTransitions).toEqual([
      {
        obligationId: dutyFor(kind).obligationId,
        obligationKind: dutyFor(kind).kind,
        outcome: cancelOutcome,
        observer: null,
        sanitizedStorageResult: null,
      },
    ]);
    expect(cancelled.outboxOps).toEqual([]);
    if (kind === 'sandbox') {
      expect(cancelled.allocationTransitions).toEqual([
        { createRequestId, nextState: 'closed-cancelled', observedAt },
      ]);
      expect(cancelledRow.allocationState).toBe('closed-cancelled');
    } else {
      expect(cancelled.allocationTransitions).toEqual([]);
    }
    const afterCancel = commit(state, cancelled);
    const tombstone = decide(afterCancel, syncOf(afterCancel, [], 0, 2));
    const tomb = written(tombstone);
    expect(tomb.want).toBe('forget');
    expect(tomb.stepOutcome).toEqual(cancelOutcome);
    expect(tombstone.stepTransitions).toEqual([]);
    expect(tomb.meta.forgetSentRevision).toBe(tombstone.nextRevision);
  });

  it.each(kinds)('%s late report on a forget row does not open a step', (kind) => {
    const subject = matrixRow(kind, 'forget', 1);
    const state = target(subject, sentRevision());
    const late = decide(state, syncOf(state, [modelStatus(kind, 'unknown', 'none')], 12, 2));
    expect(late.stepTransitions).toEqual([]);
    expect(late.outboxOps).toEqual([]);
    expect(recordOf(late, objectIds[kind], subject).want).toBe('forget');
    expect(recordOf(late, objectIds[kind], subject).stepOutcome).toEqual(subject.stepOutcome);
  });

  // Core asks the Host again after such an end, and the Host then lets go of the first answer.
  it.each(['failed', 'unknown'] as const)(
    'a transfer that ended %s takes no later answer',
    (phase) => {
      const subject = matrixRow('transfer', 'run', 2);
      const state = target(subject, sentRevision());
      const ended = commit(
        state,
        decide(state, syncOf(state, [modelStatus('transfer', phase, 'none')], 17, 2))
      );
      expect(ended.subject?.stepOutcome.state).toBe(phase);
      const late = decide(
        ended,
        syncOf(ended, [modelStatus('transfer', 'succeeded', 'none')], 17, 3)
      );
      const row = recordOf(late, objectIds.transfer, ended.subject ?? subject);
      expect(row.lastStatus).toEqual(ended.subject?.lastStatus);
      expect(row.stepOutcome).toEqual(ended.subject?.stepOutcome);
      expect(late.stepTransitions).toEqual([]);
    }
  );
});

describe('sandbox stop, epoch fence and keyed inspection', () => {
  function deleting(): Row {
    return row({
      objectId: sandboxId,
      kind: 'sandbox',
      meta: { ...sandboxMeta(), absentSentRevision: 17 },
      spec: sandboxSpec,
      specDigest: 'sandbox-digest',
      want: 'absent',
      desiredRevision: 12,
      contactLevel: 2,
      allocationState: 'settled-ready',
      obligations: [idleDuty()],
    });
  }

  it('restores an omitted stop in the next answer and replays that answer unchanged', () => {
    // A-FLT-53, A-FLT-54. The Host never reported the Sandbox. Answer 5 named it and 6 did not.
    const stopped = row({
      ...matrixRow('sandbox', 'absent', 1),
      desiredRevision: 6,
      meta: { ...sandboxMeta(), runSentRevision: 4, absentSentRevision: 5 },
    });
    const siblingId = 'sbxi_01950000-0000-7000-8000-000000000042';
    const running = { ...modelStatus('sandbox', 'running', 'none'), id: siblingId };
    const siblingRequest = 'f'.repeat(64);
    const sibling = row({
      objectId: siblingId,
      kind: 'sandbox',
      desiredRevision: 4,
      contactLevel: 2,
      allocationState: 'settled-ready',
      lastStatus: structuredClone(running),
      lastObservedEpoch: epoch,
      lastObservedSeq: 1,
      lastObservedAttempt: 1,
      obligations: [duty('sandbox-allocation', siblingRequest)],
      meta: { ...sandboxMeta(), createRequestId: siblingRequest, runSentRevision: 4 },
      spec: {
        ...sandboxSpec,
        incarnationId: siblingId,
        sandboxId: siblingId,
        backendSessionId: siblingId,
        createRequestId: siblingRequest,
        deleteRequestId: 'e'.repeat(64),
      },
    });
    const state = {
      ...target(stopped, sentRevision(6)),
      activeObjects: [stopped, sibling],
    };
    const refused = decide(state, syncOf(state, [running], 5, 2));
    expect(refused.refusalError?.wireCode).toBe('nanohost_object_protocol_fault');

    const report = syncOf(state, [running], 6, 2);
    if (report.kind !== 'apply-sync') throw new Error('Expected a Host report.');
    const restored = decide(state, report);
    if (restored.reply?.kind !== 'apply-sync') throw new Error('Expected a Host answer.');
    expect(restored.reply.revision).toBe(7);
    expect(restored.reply.objects).toMatchObject([
      { id: sandboxId, want: 'absent', spec: { deleteRequestId } },
      { id: siblingId, want: 'run' },
    ]);
    const bytes = JSON.stringify(restored.reply.objects);
    const after = {
      ...commit(state, restored),
      activeObjects: state.activeObjects.map((entry) => recordOf(restored, entry.objectId, entry)),
    };
    const replay = decide(after, { ...report, isExactRepeat: true });
    if (replay.reply?.kind !== 'apply-sync') throw new Error('Expected a replay.');
    expect(replay.reply.revision).toBe(7);
    expect(JSON.stringify(replay.reply.objects)).toBe(bytes);
    for (const result of [restored, replay]) {
      expect(
        result.allocationTransitions.some((step) => step.createRequestId === createRequestId)
      ).toBe(false);
      expect(result.outboxOps).toEqual([]);
    }
  });

  it('rejects a Stop whose incarnation or epoch is not the original occurrence', () => {
    const state = target(deleting(), sentRevision());
    for (const status of [
      stopStatus('other-incarnation', epoch),
      stopStatus(sandboxId, successor),
    ]) {
      const out = decide(state, syncOf(state, [status], 17, 2));
      expect(out.disposition).toBe('refused');
      expect(out.refusalError?.code).toBe('protocol_fault');
      expect(out.objectOps).toEqual([]);
      expect(out.outboxOps).toEqual([]);
      expect(out.stepTransitions).toEqual([]);
      expect(out.allocationTransitions).toEqual([]);
    }
  });

  it('never_started at contact 2 keeps the idle duty and does not forget', () => {
    const subject = {
      ...deleting(),
      lastStatus: modelStatus('sandbox', 'queued', 'none'),
    };
    const state = target(subject, sentRevision());
    const out = decide(
      state,
      syncOf(state, [absentStatus(sandboxId, 'sandbox', { kind: 'never_started' })], 17, 2)
    );
    const next = written(out);
    expect(next.want).toBe('absent');
    expect(next.obligations).toEqual([idleDuty()]);
    expect(next.stepOutcome).toEqual({ state: 'open' });
    expect(out.stepTransitions).toEqual([]);
    expect(out.outboxOps).toEqual([]);
    if (out.reply?.kind !== 'apply-sync') throw new Error('expected apply-sync reply');
    expect(out.reply.perObjectRefusals).toEqual([
      expect.objectContaining({ objectId: sandboxId, seq: 2, disposition: 'non-proof' }),
    ]);
  });

  it.each([
    ['queued', undefined, 'none', true],
    ['failed', 'deadline_exceeded_before_start', 'none', true],
    ['failed', 'create failed', 'present', false],
    ['failed', 'contradictory_final', 'unknown', false],
    ['attempting', undefined, 'none', false],
    ['running', undefined, 'none', false],
  ] as const)(
    'believes that a Sandbox which was %s (%s, left behind: %s) never started: %s',
    (phase, cause, residue, isBelieved) => {
      const lastStatus = {
        ...modelStatus('sandbox', phase, residue),
        ...(cause ? { cause } : {}),
      } as HostObjectStatus;
      const outcome =
        phase === 'failed'
          ? {
              state: 'failed',
              owner: 'host',
              reason: cause!,
              failedCheck: null,
              settledAt: createdAt,
            }
          : { state: 'open' };
      const state = target(
        { ...matrixRow('sandbox', 'absent', 2), lastStatus, stepOutcome: outcome } as Row,
        sentRevision()
      );
      const never = absentStatus(sandboxId, 'sandbox', { kind: 'never_started' });
      const next = written(decide(state, syncOf(state, [never], 17, 2)));
      expect(next.want).toBe(isBelieved ? 'forget' : 'absent');
      expect('neverStarted' in next.meta).toBe(isBelieved);
      if (phase === 'failed') expect(next.lastStatus).toEqual(lastStatus);
    }
  );

  it('a matching Stop opens one sandbox handoff and completion closes that occurrence', () => {
    const projection = {
      deleteRequestId,
      receiptResult: { stopped: true },
      observer: null,
    };
    const state = target(deleting(), sentRevision());
    const proved = decide(
      state,
      syncOf(state, [stopStatus(sandboxId, epoch)], 17, 2, {
        [sandboxId]: reportFact({
          sandboxStopHandoffDigest: imageDigest,
          sandboxStopHandoffProjection: projection,
        }),
      })
    );
    const handoffId = `${ready.targetId}:${sandboxId}:sandbox-runtime`;
    expect(proved.outboxOps).toEqual([
      {
        kind: 'insert',
        handoffId,
        targetId: ready.targetId,
        objectId: sandboxId,
        handoffKind: 'sandbox-runtime',
        originalKey: deleteRequestId,
        resultDigest: imageDigest,
        projection,
        createdAt: observedAt,
      },
    ]);
    expect(proved.stepTransitions).toEqual([]);
    const held = written(proved);
    expect(held.want).toBe('absent');
    expect(held.obligations).toEqual([idleDuty()]);
    expect(held.stepOutcome).toEqual({
      state: 'succeeded',
      imageDigest: null,
      settledAt: observedAt,
    });
    expect(held.handoff).toEqual({
      state: 'pending',
      handoffKind: 'sandbox-runtime',
      originalKey: deleteRequestId,
      resultDigest: imageDigest,
    });
    if (held.meta.metaKind !== 'sandbox') throw new Error('expected sandbox meta');
    expect(held.meta.retainedExactStopProof).toMatchObject({
      incarnationId: sandboxId,
      sandboxId,
      originPhysicalEpoch: epoch,
      observingPhysicalEpoch: epoch,
    });
    const pending = proved.outboxOps[0];
    if (pending?.kind !== 'insert') throw new Error('expected outbox insert');
    const readyToClose = {
      ...commit(state, proved),
      pendingOutbox: [
        {
          handoffId: pending.handoffId,
          targetId: pending.targetId,
          objectId: pending.objectId,
          handoffKind: pending.handoffKind,
          originalKey: pending.originalKey,
          resultDigest: pending.resultDigest,
          projection: pending.projection as ParsedStoredOutboxRow['projection'],
          rawProjection: pending.projection,
          state: 'pending' as const,
          createdAt: pending.createdAt,
          completedAt: null,
        },
      ],
    };
    const wrongKey = decide(readyToClose, {
      kind: 'complete-handoff',
      objectId: sandboxId,
      handoffId,
      handoffKind: 'sandbox-runtime',
      originalKey: 'e'.repeat(64),
      resultDigest: imageDigest,
      receiverDecision: 'verified',
      refusalReason: null,
      idleDeleteClosed: true,
      observedAt,
    });
    expect(wrongKey.disposition).toBe('refused');
    expect(wrongKey.refusalError?.code).toBe('handoff_mismatch');
    expect(wrongKey.objectOps).toEqual([]);
    expect(wrongKey.outboxOps).toEqual([]);
    const closed = decide(readyToClose, {
      kind: 'complete-handoff',
      objectId: sandboxId,
      handoffId,
      handoffKind: 'sandbox-runtime',
      originalKey: deleteRequestId,
      resultDigest: imageDigest,
      receiverDecision: 'verified',
      refusalReason: null,
      idleDeleteClosed: true,
      observedAt,
    });
    expect(closed.outboxOps).toEqual([{ kind: 'complete', handoffId, completedAt: observedAt }]);
    expect(closed.stepTransitions).toEqual([]);
    const forgotten = written(closed);
    expect(forgotten.want).toBe('forget');
    expect(forgotten.obligations).toEqual([{ ...idleDuty(), open: false }]);
    expect(forgotten.handoff).toMatchObject({
      state: 'completed',
      originalKey: deleteRequestId,
      resultDigest: imageDigest,
    });
    expect(forgotten.stepOutcome).toEqual(held.stepOutcome);
  });

  it('refuses a cross-epoch applied revision and does not forget an uncovered never_started', () => {
    const pin = {
      ...ready,
      physicalEpoch: successor,
      connectionGeneration: 5,
      connectionId: 'connection-5',
    };
    const subject = row({
      objectId: sandboxId,
      kind: 'sandbox',
      meta: { ...sandboxMeta(), absentSentRevision: 12 },
      spec: sandboxSpec,
      want: 'absent',
      desiredRevision: 12,
      contactLevel: 1,
      obligations: [dutyFor('sandbox')],
    });
    const state = target(subject, sentRevision(), pin);
    const ahead = decide(
      state,
      syncOf(state, [absentStatus(sandboxId, 'sandbox', { kind: 'never_started' })], 17, 2)
    );
    expect(ahead.disposition).toBe('refused');
    expect(ahead.refusalError?.code).toBe('protocol_fault');
    expect(ahead.objectOps).toEqual([]);
    const uncovered = decide(
      state,
      syncOf(state, [absentStatus(sandboxId, 'sandbox', { kind: 'never_started' })], 0, 2)
    );
    expect(written(uncovered).want).toBe('absent');
    expect(written(uncovered).obligations).toEqual([dutyFor('sandbox')]);
    expect(uncovered.stepTransitions).toEqual([]);
    if (uncovered.reply?.kind !== 'apply-sync') throw new Error('expected apply-sync reply');
    expect(uncovered.reply.perObjectRefusals?.[0]).toMatchObject({ disposition: 'non-proof' });
  });

  it('epoch replacement emits the keyed unknown step and releases the allocation', () => {
    const pin = {
      ...ready,
      physicalEpoch: successor,
      connectionGeneration: 5,
      connectionId: 'connection-5',
    };
    const subject = row({
      objectId: sandboxId,
      kind: 'sandbox',
      meta: sandboxMeta(),
      spec: sandboxSpec,
      want: 'absent',
      contactLevel: 1,
      allocationState: 'open',
      originEpochId: epoch,
      obligations: [dutyFor('sandbox')],
    });
    const state = target(subject, freshRevision(), pin);
    const proof = {
      kind: 'epoch_replacement' as const,
      originPhysicalEpoch: epoch,
      observingPhysicalEpoch: successor,
      fenceRef: 'fence-1',
    };
    const outcome = {
      state: 'unknown' as const,
      reason: 'epoch_replacement',
      settledAt: observedAt,
    };
    const accepted = decide(
      state,
      syncOf(state, [absentStatus(sandboxId, 'sandbox', proof)], 0, 1, {
        [sandboxId]: reportFact({ epochReplacementFenceVerified: true }),
      })
    );
    const step: DesiredStepTransition = {
      obligationId: dutyFor('sandbox').obligationId,
      obligationKind: 'sandbox-allocation',
      outcome,
      observer: observerOf(pin),
      sanitizedStorageResult: null,
    };
    expect(accepted.stepTransitions).toEqual([step]);
    expect(accepted.journalStepOps).toEqual([
      expect.objectContaining({ objectId: sandboxId, kind: 'sandbox', transition: step }),
    ]);
    expect(accepted.allocationTransitions).toEqual([
      { createRequestId, nextState: 'released', observedAt },
    ]);
    expect(accepted.outboxOps).toEqual([]);
    const next = written(accepted);
    expect(next.want).toBe('forget');
    expect(next.stepOutcome).toEqual(outcome);
    expect(next.allocationState).toBe('released');
    expect(next.obligations).toEqual([{ ...dutyFor('sandbox'), open: false }]);
    const unverified = decide(
      state,
      syncOf(state, [absentStatus(sandboxId, 'sandbox', proof)], 0, 1)
    );
    expect(unverified.stepTransitions).toEqual([]);
    expect(unverified.journalStepOps).toEqual([]);
    expect(unverified.allocationTransitions).toEqual([]);
    expect(written(unverified).want).toBe('absent');
    expect(written(unverified).stepOutcome).toEqual({ state: 'open' });
    expect(written(unverified).obligations).toEqual([dutyFor('sandbox')]);
  });

  it('unknown inspection emits its step and an open acquire emits none', () => {
    const inspection = row({
      objectId: storageId,
      kind: 'storage',
      meta: { ...storageMeta(), runSentRevision: 17 },
      spec: storageSpec,
      contactLevel: 1,
      obligations: [dutyFor('storage')],
    });
    const inspectionState = target(inspection);
    const unknownOutcome = {
      state: 'unknown' as const,
      reason: 'result unavailable',
      settledAt: observedAt,
    };
    const inspected = decide(
      inspectionState,
      syncOf(
        inspectionState,
        [
          {
            id: storageId,
            kind: 'storage',
            phase: 'unknown',
            attempt: 1,
            what: 'result unavailable',
            inspection: 'inconclusive',
          },
        ],
        0,
        1
      )
    );
    const inspectionStep: DesiredStepTransition = {
      obligationId: dutyFor('storage').obligationId,
      obligationKind: 'retirement-inspection',
      outcome: unknownOutcome,
      observer: observerOf(ready),
      sanitizedStorageResult: null,
    };
    expect(inspected.stepTransitions).toEqual([inspectionStep]);
    expect(inspected.journalStepOps).toEqual([
      expect.objectContaining({ objectId: storageId, transition: inspectionStep }),
    ]);
    expect(written(inspected).want).toBe('absent');
    expect(written(inspected).stepOutcome).toEqual(unknownOutcome);
    expect(written(inspected).obligations).toEqual([{ ...dutyFor('storage'), open: false }]);

    const acquire = row({
      objectId: imageId,
      kind: 'image',
      meta: { ...imageMeta(), runSentRevision: 17 },
      spec: imageSpec,
      contactLevel: 1,
      obligations: [dutyFor('image')],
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
            what: 'result unavailable',
            inspection: 'inconclusive',
          },
        ],
        0,
        1
      )
    );
    expect(held.stepTransitions).toEqual([]);
    expect(held.journalStepOps).toEqual([]);
    expect(held.outboxOps).toEqual([]);
    expect(written(held).want).toBe('run');
    expect(written(held).stepOutcome).toEqual({ state: 'open' });
    expect(written(held).obligations).toEqual([dutyFor('image')]);
  });
});

describe('contradictory finals stay locked', () => {
  it('locks an image success without a digest so a later digest cannot succeed', () => {
    const subject = row({
      objectId: imageId,
      kind: 'image',
      meta: { ...imageMeta(), runSentRevision: 17 },
      spec: imageSpec,
      contactLevel: 1,
      obligations: [dutyFor('image')],
    });
    const state = target(subject, sentRevision());
    const failed = decide(
      state,
      syncOf(
        state,
        [{ id: imageId, kind: 'image', phase: 'succeeded', attempt: 1, result: {} }],
        17,
        2
      )
    );
    expect(failed.disposition).toBe('mutated');
    if (failed.reply?.kind !== 'apply-sync') throw new Error('expected apply-sync reply');
    expect(failed.reply.perObjectRefusals).toEqual([
      expect.objectContaining({ objectId: imageId, disposition: 'contradictory-final' }),
    ]);
    const locked = written(failed);
    expect(locked.want).toBe('absent');
    expect(locked.stepOutcome).toMatchObject({ state: 'failed', owner: 'core' });
    expect(failed.stepTransitions).toEqual([
      expect.objectContaining({
        obligationId: dutyFor('image').obligationId,
        obligationKind: 'image-acquire',
        outcome: expect.objectContaining({ state: 'failed' }),
      }),
    ]);
    expect(failed.outboxOps).toEqual([]);
    const later = decide(
      commit(state, failed),
      syncOf(
        commit(state, failed),
        [
          {
            id: imageId,
            kind: 'image',
            phase: 'succeeded',
            attempt: 1,
            result: { digest: imageDigest },
          },
        ],
        17,
        3
      )
    );
    expect(later.stepTransitions).toEqual([]);
    expect(later.outboxOps).toEqual([]);
    expect(recordOf(later, imageId, locked).stepOutcome).toEqual(locked.stepOutcome);
    expect(recordOf(later, imageId, locked).want).not.toBe('run');
  });

  it('locks a transfer export that does not match staged bytes', () => {
    const stagedExport = {
      stagingPath: '/tmp/export',
      byteLength: 4,
      sha256: imageDigest,
      relativePath: transferExportSpec.relativePath,
      slot: transferExportSpec.slot,
    };
    const makeState = () =>
      target(
        row({
          objectId: transferId,
          kind: 'transfer',
          meta: {
            ...unsent,
            metaKind: 'transfer',
            runSentRevision: 17,
            stagedExport,
            stagedCollect: null,
          },
          spec: transferExportSpec,
          contactLevel: 1,
          obligations: [dutyFor('transfer')],
        }),
        sentRevision()
      );
    const otherValidDigest = 'b'.repeat(64);
    for (const mismatch of [
      { byteLength: 4, sha256: otherValidDigest },
      { byteLength: 10, sha256: imageDigest },
    ]) {
      const state = makeState();
      const failed = decide(
        state,
        syncOf(
          state,
          [
            {
              id: transferId,
              kind: 'transfer',
              phase: 'succeeded',
              attempt: 1,
              result: { state: 'exported', ...mismatch },
            },
          ],
          17,
          2
        )
      );
      if (failed.reply?.kind !== 'apply-sync') throw new Error('expected apply-sync reply');
      expect(failed.reply.perObjectRefusals).toEqual([
        expect.objectContaining({
          objectId: transferId,
          disposition: 'contradictory-final',
        }),
      ]);
      const locked = written(failed);
      expect(locked.want).toBe('absent');
      expect(locked.stepOutcome).toMatchObject({
        state: 'failed',
        owner: 'core',
        failedCheck: 'transfer.stagedExport',
      });
      expect(failed.stepTransitions).toEqual([
        expect.objectContaining({
          obligationId: dutyFor('transfer').obligationId,
          obligationKind: 'transfer-step',
          outcome: expect.objectContaining({
            state: 'failed',
            failedCheck: 'transfer.stagedExport',
          }),
        }),
      ]);
      expect(failed.outboxOps).toEqual([]);
      const committed = commit(state, failed);
      const later = decide(
        committed,
        syncOf(
          committed,
          [
            {
              id: transferId,
              kind: 'transfer',
              phase: 'succeeded',
              attempt: 1,
              result: { state: 'exported', byteLength: 4, sha256: imageDigest },
            },
          ],
          17,
          3
        )
      );
      expect(later.stepTransitions).toEqual([]);
      expect(later.outboxOps).toEqual([]);
      expect(recordOf(later, transferId, locked).stepOutcome).toEqual(locked.stepOutcome);
    }
  });
});

describe('handoff binding', () => {
  it('refuses a wrong handoff id while the handoff is pending', () => {
    const state = pendingImage();
    const wrong = decide(state, {
      ...complete('verified'),
      handoffId: `${pendingOutbox.handoffId}-other`,
    });
    expect(wrong.disposition).toBe('refused');
    expect(wrong.refusalError?.code).toBe('handoff_mismatch');
    expect(wrong.objectOps).toEqual([]);
    expect(wrong.outboxOps).toEqual([]);
    expect(wrong.stepTransitions).toEqual([]);
    expect(wrong.revisionOp).toEqual({ kind: 'none' });
  });

  it('keeps an exact completed binding and refuses a conflicting one', () => {
    const done = decide(pendingImage([]), complete('verified'));
    const closed = {
      ...commit(pendingImage([]), done),
      pendingOutbox: [] as ParsedStoredOutboxRow[],
    };
    const replay = decide(closed, complete('verified'));
    expect(replay.disposition).toBe('no-change');
    expect(replay.objectOps).toEqual([]);
    expect(replay.outboxOps).toEqual([]);
    const otherId = decide(closed, {
      ...complete('verified'),
      handoffId: `${pendingOutbox.handoffId}-other`,
    });
    expect(otherId.disposition).toBe('refused');
    expect(otherId.refusalError?.code).toBe('handoff_mismatch');
    expect(otherId.objectOps).toEqual([]);
    expect(otherId.outboxOps).toEqual([]);
    for (const event of [
      { ...complete('verified'), resultDigest: `sha256:${'b'.repeat(64)}` },
      { ...complete('verified'), originalKey: 'other-key' },
      { ...complete('verified'), handoffKind: 'sandbox-runtime' as const },
    ]) {
      const conflict = decide(closed, event);
      expect(conflict.disposition).toBe('refused');
      expect(conflict.refusalError?.code).toBe('handoff_mismatch');
      expect(conflict.objectOps).toEqual([]);
      expect(conflict.outboxOps).toEqual([]);
      expect(conflict.stepTransitions).toEqual([]);
    }
  });

  it('refuses the wrong original key and an omitted handoff id with no write', () => {
    const state = pendingImage();
    const wrongKey = decide(state, { ...complete('verified'), originalKey: 'other-key' });
    expect(wrongKey.disposition).toBe('refused');
    expect(wrongKey.refusalError?.code).toBe('handoff_mismatch');
    expect(wrongKey.objectOps).toEqual([]);
    expect(wrongKey.outboxOps).toEqual([]);
    const omitted = { ...complete('verified') };
    Reflect.deleteProperty(omitted, 'handoffId');
    const out = decide(state, omitted);
    expect(out.disposition).toBe('refused');
    expect(out.refusalError?.code).toBe('invalid_event_input');
    expect(out.objectOps).toEqual([]);
    expect(out.outboxOps).toEqual([]);
  });

  it('completion writes the object and the outbox together, or neither', () => {
    const held = decide(pendingImage(), complete('verified'));
    expect(written(held).handoff).toMatchObject({ state: 'completed', resultDigest: imageDigest });
    expect(written(held).want).toBe('absent');
    expect(written(held).obligations).toEqual([duty('image-acquire', imageId)]);
    expect(held.outboxOps).toEqual([
      { kind: 'complete', handoffId: pendingOutbox.handoffId, completedAt: observedAt },
    ]);
    expect(held.objectOps).toHaveLength(1);
  });
});

describe('forget stamp and prepared handoff', () => {
  function forgotten(forgetSent: number | null): Row {
    return row({
      objectId: imageId,
      kind: 'image',
      meta: { ...imageMeta(), forgetSentRevision: forgetSent },
      spec: imageSpec,
      want: 'forget',
      desiredRevision: 12,
      contactLevel: 2,
      obligations: [],
      stepOutcome: {
        state: 'cancelled',
        reason: 'withdrawn before exposure',
        settledAt: createdAt,
      },
      settledAt: createdAt,
    });
  }

  it.each([
    { label: 'missing', sent: null, closes: false },
    { label: 'stale', sent: 11, closes: false },
    { label: 'current', sent: 17, closes: true },
  ])('$label Forget stamp closes only when the omission covers it', ({ sent, closes }) => {
    const state = target(forgotten(sent), sentRevision());
    const out = decide(state, syncOf(state, [], 17, 2));
    if (sent === 11) {
      expect(out.disposition).toBe('refused');
      expect(out.refusalError?.code).toBe('protocol_fault');
      expect(out.objectOps).toEqual([]);
      return;
    }
    const next = recordOf(out, imageId, forgotten(sent));
    expect(next.forgottenAt).toBe(closes ? observedAt : null);
    if (closes) {
      expect(out.objectOps).toEqual([expect.objectContaining({ kind: 'update' })]);
      if (out.reply?.kind !== 'apply-sync') throw new Error('expected apply-sync reply');
      expect(out.reply.objects).toEqual([]);
    } else {
      expect(next.want).toBe('forget');
      if (out.reply?.kind !== 'apply-sync') throw new Error('expected apply-sync reply');
      expect(out.reply.objects.map((item) => item.id)).toContain(imageId);
    }
  });

  function runningPrepared(): Row {
    return row({
      objectId: imageId,
      kind: 'image',
      meta: { ...preparedImageMeta(), runSentRevision: 17 },
      spec: imageSpec,
      contactLevel: 1,
      obligations: [dutyFor('image')],
    });
  }
  function successStatus(digest: string, attempt = 1): HostObjectStatus {
    return { id: imageId, kind: 'image', phase: 'succeeded', attempt, result: { digest } };
  }
  const preparedProjection = {
    operation: 'image.acquire',
    authoredArtifactId: 'artifact-1',
    authoredArtifactVersion: 1,
    authoredContentDigest: imageDigest,
    inputDigest: imageDigest,
    requestId: imageId,
    resultDigest: imageDigest,
    originalExecutionRef: null,
    acquisitionDecisionDigest: null,
  };

  it('keeps the failed image readable until handoff and accepts the repeated withdrawal proof', () => {
    const state = target(runningPrepared(), sentRevision());
    const failure = modelStatus('image', 'failed', 'none');
    const failed = decide(state, syncOf(state, [failure], 17, 2));
    const insert = failed.outboxOps[0];
    const sent = written(failed).meta.absentSentRevision;
    if (insert?.kind !== 'insert' || sent === null)
      throw new Error('Expected a pending failure and withdrawal');
    const pending: State = {
      ...commit(state, failed),
      pendingOutbox: [
        {
          ...pendingOutbox,
          handoffId: insert.handoffId,
          resultDigest: insert.resultDigest,
          projection: insert.projection as ParsedStoredOutboxRow['projection'],
          rawProjection: insert.projection,
        },
      ],
    };
    const proof = modelStatus('image', 'absent', 'none');
    const early = decide(pending, syncOf(pending, [proof], sent, 3));
    expect(written(early)).toMatchObject({
      want: 'absent',
      lastStatus: failure,
      handoff: { state: 'pending' },
    });
    const waiting = commit(pending, early);
    const completed = decide(waiting, {
      ...complete('verified'),
      handoffId: insert.handoffId,
      resultDigest: insert.resultDigest,
    });
    const after = { ...commit(waiting, completed), pendingOutbox: [] };
    const result = decide(after, syncOf(after, [proof], sent, 4));
    expect(written(result)).toMatchObject({
      want: 'forget',
      lastStatus: failure,
      handoff: { state: 'completed' },
    });
    expect(written(result).stepOutcome).toEqual(written(failed).stepOutcome);
  });

  it('image success inserts one pending outbox and completion does not rewrite it', () => {
    const state = target(runningPrepared(), sentRevision());
    const unknownFirst = decide(
      state,
      syncOf(
        state,
        [
          {
            id: imageId,
            kind: 'image',
            phase: 'unknown',
            attempt: 1,
            what: 'result unavailable',
            inspection: 'inconclusive',
          },
        ],
        0,
        2
      )
    );
    const afterUnknown = commit(state, unknownFirst);
    const rolled = decide(afterUnknown, syncOf(afterUnknown, [successStatus(imageDigest)], 0, 3));
    const direct = decide(state, syncOf(state, [successStatus(imageDigest)], 0, 2));
    for (const out of [rolled, direct]) {
      expect(out.outboxOps).toEqual([
        {
          kind: 'insert',
          handoffId: `${ready.targetId}:${imageId}:image-prepared`,
          targetId: ready.targetId,
          objectId: imageId,
          handoffKind: 'image-prepared',
          originalKey: imageId,
          resultDigest: imageDigest,
          projection: preparedProjection,
          createdAt: observedAt,
        },
      ]);
      expect(out.stepTransitions).toEqual([
        expect.objectContaining({
          obligationId: dutyFor('image').obligationId,
          outcome: expect.objectContaining({ state: 'succeeded', imageDigest }),
        }),
      ]);
      const next = written(out);
      expect(next.want).toBe('run');
      expect(next.handoff).toEqual({
        state: 'pending',
        handoffKind: 'image-prepared',
        originalKey: imageId,
        resultDigest: imageDigest,
      });
      expect(next.stepOutcome).toMatchObject({ state: 'succeeded', imageDigest });
    }
    const directInsert = direct.outboxOps[0];
    const rolledInsert = rolled.outboxOps[0];
    if (directInsert?.kind !== 'insert' || rolledInsert?.kind !== 'insert') {
      throw new Error('expected handoff insert');
    }
    function keptOutbox(insert: typeof directInsert): ParsedStoredOutboxRow {
      if (insert?.kind !== 'insert') throw new Error('expected handoff insert');
      return {
        handoffId: insert.handoffId,
        targetId: insert.targetId,
        objectId: insert.objectId,
        handoffKind: insert.handoffKind,
        originalKey: insert.originalKey,
        resultDigest: insert.resultDigest,
        projection: insert.projection as ParsedStoredOutboxRow['projection'],
        rawProjection: insert.projection,
        state: 'pending',
        createdAt: insert.createdAt,
        completedAt: null,
      };
    }
    const accepted = {
      ...commit(state, direct),
      pendingOutbox: [keptOutbox(directInsert)],
    };
    const laterUnknown = decide(
      accepted,
      syncOf(
        accepted,
        [
          {
            id: imageId,
            kind: 'image',
            phase: 'unknown',
            attempt: 1,
            what: 'result unavailable',
            inspection: 'inconclusive',
          },
        ],
        0,
        3
      )
    );
    expect(laterUnknown.outboxOps).toEqual([]);
    expect(laterUnknown.stepTransitions).toEqual([]);
    expect(recordOf(laterUnknown, imageId, written(direct)).handoff).toEqual(
      written(direct).handoff
    );
    expect(recordOf(laterUnknown, imageId, written(direct)).stepOutcome).toEqual(
      written(direct).stepOutcome
    );
    const orders = [
      { ...commit(afterUnknown, rolled), pendingOutbox: [keptOutbox(rolledInsert)] },
      { ...commit(accepted, laterUnknown), pendingOutbox: [keptOutbox(directInsert)] },
    ];
    for (const pending of orders) {
      const insert = pending.pendingOutbox[0];
      if (insert === undefined) throw new Error('expected the inserted outbox to survive');
      const finished = decide(pending, {
        kind: 'complete-handoff',
        objectId: imageId,
        handoffId: insert.handoffId,
        handoffKind: 'image-prepared',
        originalKey: insert.originalKey,
        resultDigest: insert.resultDigest,
        receiverDecision: 'verified',
        refusalReason: null,
        idleDeleteClosed: false,
        observedAt,
      });
      expect(finished.outboxOps).toEqual([
        { kind: 'complete', handoffId: insert.handoffId, completedAt: observedAt },
      ]);
      expect(finished.objectOps).toEqual([expect.objectContaining({ kind: 'update' })]);
      expect(written(finished).want).toBe('forget');
      expect(written(finished).handoff).toEqual({
        state: 'completed',
        handoffId: insert.handoffId,
        handoffKind: 'image-prepared',
        originalKey: insert.originalKey,
        resultDigest: insert.resultDigest,
        completedAt: observedAt,
      });
      expect(written(finished).stepOutcome).toEqual(written(direct).stepOutcome);
    }
  });

  it.each([true, false])(
    'a conflicting digest does not rewrite the prepared result (confirmation first = %s)',
    (confirmationFirst) => {
      const subject = row({
        objectId: imageId,
        kind: 'image',
        meta: { ...preparedImageMeta(), runSentRevision: 17 },
        spec: imageSpec,
        want: 'run',
        contactLevel: 2,
        handoff: {
          state: 'pending',
          handoffKind: 'image-prepared',
          originalKey: imageId,
          resultDigest: imageDigest,
        },
        stepOutcome: { state: 'succeeded', imageDigest, settledAt: createdAt },
        settledAt: createdAt,
        obligations: [{ ...dutyFor('image'), open: false }],
        lastStatus: successStatus(imageDigest),
      });
      const pendingState: State = {
        ...target(subject, sentRevision()),
        pendingOutbox: [
          {
            ...pendingOutbox,
            handoffId: `${ready.targetId}:${imageId}:image-prepared`,
            projection: preparedProjection as ParsedStoredOutboxRow['projection'],
          },
        ],
      };
      const confirm: Event = {
        kind: 'complete-handoff',
        objectId: imageId,
        handoffId: `${ready.targetId}:${imageId}:image-prepared`,
        handoffKind: 'image-prepared',
        originalKey: imageId,
        resultDigest: imageDigest,
        receiverDecision: 'verified',
        refusalReason: null,
        idleDeleteClosed: false,
        observedAt,
      };
      const conflict = syncOf(pendingState, [successStatus(`sha256:${'f'.repeat(64)}`)], 17, 2);
      const first = decide(pendingState, confirmationFirst ? confirm : conflict);
      const mid = commit(pendingState, first);
      const secondState = confirmationFirst ? { ...mid, pendingOutbox: [] } : mid;
      const second = decide(
        secondState,
        confirmationFirst
          ? syncOf(secondState, [successStatus(`sha256:${'f'.repeat(64)}`)], 17, 3)
          : confirm
      );
      const end = recordOf(second, imageId, recordOf(first, imageId, subject));
      expect(end.handoff.state).toBe('completed');
      expect(end.want).toBe('forget');
      expect(end.stepOutcome).toEqual(subject.stepOutcome);
      expect(
        [...first.outboxOps, ...second.outboxOps].filter((op) => op.kind === 'insert')
      ).toEqual([]);
      expect([...first.outboxOps, ...second.outboxOps]).toEqual([
        {
          kind: 'complete',
          handoffId: `${ready.targetId}:${imageId}:image-prepared`,
          completedAt: observedAt,
        },
      ]);
    }
  );
});

it('executes kind × want × contact × residue × phase and keeps a locked failure', () => {
  const contract: {
    standingKinds: string[];
    runToCompletionKinds: string[];
    wants: string[];
    phases: string[];
    transitions: { id: string; from: string; guard: string; to: string }[];
  } = JSON.parse(
    readFileSync(
      new URL('../../../../docs/core/nanohost-object-contract.json', import.meta.url),
      'utf8'
    )
  );
  const edges = new Map(contract.transitions.map((item) => [item.id, item]));
  const classes = [...contract.standingKinds, ...contract.runToCompletionKinds];
  expect(classes.toSorted()).toEqual([...kinds].toSorted());
  expect(contract.wants).toEqual(['run', 'absent', 'forget']);
  expect(edges.get('T02')).toMatchObject({ from: 'none', to: 'absent' });
  expect(edges.get('T05')).toMatchObject({ from: 'queued', guard: 'never_started', to: 'absent' });
  expect(edges.get('T08')?.guard).toContain('standing_kind');
  expect(edges.get('T09')?.guard).toContain('run_to_completion');
  expect(edges.get('T17')?.to.split('|')).toEqual(['releasing']);
  expect(edges.get('T18')?.guard).toBe('no_held_standing_claims');
  expect(edges.get('T20')).toMatchObject({ from: 'releasing', to: 'absent' });
  const incoming = ['T01', 'T04', 'T08', 'T09', 'T10', 'T11', 'T13', 'T20'].map(
    (id) => edges.get(id)?.to
  );
  expect(incoming).toEqual(contract.phases);

  const mismatches: string[] = [];
  for (const kind of kinds) {
    for (const want of ['run', 'absent', 'forget'] as const) {
      for (const contact of [0, 1, 2] as const) {
        const label = [kind, want, contact].join('/');
        const local = want === 'forget' || contact === 0;
        const subject = matrixRow(kind, want, contact);
        const state = target(subject, sentRevision());
        const withdrawal = decide(state, withdraw(objectIds[kind]));
        const withdrawn = recordOf(withdrawal, objectIds[kind], subject);
        if (want === 'forget') {
          if (
            withdrawal.disposition !== 'refused' ||
            withdrawal.refusalError?.code !== 'protocol_fault' ||
            withdrawal.objectOps.length !== 0 ||
            withdrawal.stepTransitions.length !== 0
          ) {
            mismatches.push(`${label}/forget-withdraw`);
          }
        } else if (contact === 0) {
          if (
            withdrawn.want !== 'forget' ||
            withdrawn.stepOutcome.state !== 'cancelled' ||
            withdrawal.stepTransitions.length !== 1 ||
            withdrawal.outboxOps.length !== 0
          ) {
            mismatches.push(`${label}/mark-zero`);
          }
        } else if (
          withdrawn.want !== 'absent' ||
          withdrawal.stepTransitions.length !== 0 ||
          withdrawn.obligations.some((item) => !item.open) ||
          withdrawal.outboxOps.length !== 0
        ) {
          mismatches.push(`${label}/exposed-withdraw`);
        }
        const afterWithdrawal = commit(state, withdrawal);
        if (!local) {
          const emittedOut = decide(afterWithdrawal, syncOf(afterWithdrawal, [], 0, 30));
          const emitted = commit(afterWithdrawal, emittedOut);
          const absentSent = emitted.subject?.meta.absentSentRevision;
          if (typeof absentSent !== 'number' || emitted.subject === null) {
            mismatches.push(`${label}/absent-stamp`);
          } else {
            const early = decide(
              emitted,
              syncOf(
                emitted,
                [{ id: objectIds[kind], kind, phase: 'absent', proof: { kind: 'never_started' } }],
                absentSent,
                31
              )
            );
            const earlyRow = recordOf(early, objectIds[kind], emitted.subject);
            // The Host may say of a Sandbox in its queue that it never started.
            const canCancel = kind === 'sandbox' || (contact === 1 && kind !== 'storage');
            if (canCancel) {
              if (
                earlyRow.want !== 'forget' ||
                !early.stepTransitions.some(
                  (step) =>
                    step.obligationId === dutyFor(kind).obligationId &&
                    step.outcome.state === 'cancelled'
                )
              ) {
                mismatches.push(`${label}/never-started`);
              }
            } else if (earlyRow.want !== 'absent' || early.stepTransitions.length !== 0) {
              mismatches.push(`${label}/never-started-hold`);
            }
          }
        }
        for (const residue of ['none', 'present', 'unknown'] as const) {
          const failure = decide(
            afterWithdrawal,
            syncOf(afterWithdrawal, [modelStatus(kind, 'failed', residue)], 17, 21)
          );
          if (failure.disposition === 'refused') {
            mismatches.push(`${label}/${residue}/failure-refused`);
            continue;
          }
          const failedRow = recordOf(failure, objectIds[kind], afterWithdrawal.subject ?? subject);
          if (failedRow.want !== (local ? 'forget' : 'absent')) {
            mismatches.push(`${label}/${residue}/failure-want/${failedRow.want}`);
          }
          if (!local && failedRow.stepOutcome.state !== 'failed') {
            mismatches.push(`${label}/${residue}/failure-outcome/${failedRow.stepOutcome.state}`);
          }
          const previous = commit(afterWithdrawal, failure);
          const locked = previous.subject?.stepOutcome;
          for (const phase of hostPhases) {
            const result = decide(
              previous,
              syncOf(previous, [modelStatus(kind, phase, residue)], 17, 22)
            );
            const next = recordOf(result, objectIds[kind], previous.subject ?? failedRow);
            const exact = kind === 'sandbox' && phase === 'absent';
            // T17b: only a previously sent withdrawal is covered by revision 17 here.
            const confirmedWithdrawal =
              (kind === 'image' || kind === 'transfer') &&
              want === 'absent' &&
              contact !== 0 &&
              residue === 'none' &&
              phase === 'absent';
            const expected = local || exact || confirmedWithdrawal ? 'forget' : 'absent';
            if (
              next.want !== expected ||
              result.stepTransitions.length !== 0 ||
              result.outboxOps.length !== 0 ||
              JSON.stringify(next.stepOutcome) !== JSON.stringify(locked)
            ) {
              mismatches.push(
                [label, residue, phase, expected, next.want, next.stepOutcome.state].join('/')
              );
            }
          }
        }
      }
    }
  }
  expect(mismatches).toEqual([]);
});

describe('unified desired-object budget U(D, R) and boundKind classification', () => {
  it('computes U(D, R) = |D| + sum_{r in R}[(1 - s_r) + max(0, 3 - t_r)] and gives reserved Sandboxes zero-delta admission', () => {
    const removing = Array.from({ length: 252 }, (_, i) => ({
      objectId: `sbxi_01950000-0000-7000-8001-${String(i).padStart(12, '0')}`,
      kind: 'sandbox' as const,
      want: 'absent' as const,
      spec: {},
    }));
    const r1 = sandboxId;
    const r2 = 'sbxi_01950000-0000-7000-8000-000000000042';

    // Before r1 reserves: |D| = 252, R = {}, U = 252 -> adding r1 gives U = 256 (allowed).
    expect(computeDesiredObjectBudget(removing, [])).toMatchObject({
      activeCount: 252,
      reservedSandboxCount: 0,
      committedUsage: 252,
      remainingFree: 4,
    });
    expect(desiredObjectBudgetError(removing, [], { addingSandboxId: r1 })).toBeNull();

    // After r1 reserves (s_r1 = 0, t_r1 = 0): U = 252 + 4 = 256 -> adding r2 or an unrelated transfer is refused.
    expect(computeDesiredObjectBudget(removing, [r1])).toMatchObject({
      activeCount: 252,
      reservedSandboxCount: 1,
      committedUsage: 256,
      remainingFree: 0,
    });
    expect(desiredObjectBudgetError(removing, [r1], { addingSandboxId: r2 })).not.toBeNull();

    // Redeeming r1's Sandbox object (s_r1: 0 -> 1) and 3 own transfers (t_r1: 0 -> 3) keeps U = 256 (delta U = 0).
    const withSandbox = [
      ...removing,
      { objectId: r1, kind: 'sandbox' as const, want: 'run' as const, spec: sandboxSpec },
    ];
    expect(computeDesiredObjectBudget(withSandbox, [r1]).committedUsage).toBe(256);

    const withThreeOwnTransfers = [
      ...withSandbox,
      ...[0, 1, 2].map((k) => ({
        objectId: `${String(k).repeat(64)}`,
        kind: 'transfer' as const,
        want: 'run' as const,
        spec: { ...transferExportSpec, incarnationId: r1, sandboxId: r1 },
      })),
    ];
    expect(computeDesiredObjectBudget(withThreeOwnTransfers, [r1])).toMatchObject({
      activeCount: 256,
      committedUsage: 256,
      remainingFree: 0,
    });

    // A 4th transfer for r1 or an unrelated transfer exceeds 256.
    const withUnrelatedTransfer = [
      ...withSandbox,
      {
        objectId: '9'.repeat(64),
        kind: 'transfer' as const,
        want: 'run' as const,
        spec: { ...transferExportSpec, incarnationId: r2, sandboxId: r2 },
      },
    ];
    expect(computeDesiredObjectBudget(withUnrelatedTransfer, [r1]).committedUsage).toBe(257);
  });

  it('classifies single-object-too-large as 413, object-budget overflow as 409 object_count, and aggregate snapshot overflow as 409 snapshot_bytes', () => {
    const baseState: State = {
      targetId: ready.targetId,
      targetRevision: { exists: true, revision: 10, lastSync: null },
      activeObjects: [],
      subject: null,
      historicalObjectIds: [],
      pendingOutbox: [],
      authoritativeReady: ready,
      blobDigestsReferencedElsewhere: [],
      reservedSandboxIds: [],
    };

    // 1. Single object exceeding 1 MiB alone -> 413 nanohost_object_payload_too_large (single_object_too_large).
    const giantSpec = { ...sandboxSpec, policyIntent: { oversized: 'x'.repeat(1_050_000) } };
    const baseSandboxAdmit = admitKind('sandbox', ready) as Extract<Event, { kind: 'admit' }>;
    const singleTooLarge = decideDesiredObjectTransition(baseState, {
      ...baseSandboxAdmit,
      object: { id: sandboxId, kind: 'sandbox', want: 'run', spec: giantSpec },
    });
    expect(singleTooLarge.disposition).toBe('refused');
    if (singleTooLarge.disposition === 'refused') {
      expect(singleTooLarge.refusalError?.httpStatus).toBe(413);
      expect(singleTooLarge.refusalError?.wireCode).toBe('nanohost_object_payload_too_large');
      expect(singleTooLarge.refusalError?.boundKind).toBe('single_object_too_large');
    }

    // 2. Unrelated transfer while reserved Sandbox holds the last 4 slots -> 409 object_count.
    const removing252: Row[] = Array.from({ length: 252 }, (_, i) =>
      row({
        objectId: `sbxi_01950000-0000-7000-8001-${String(i).padStart(12, '0')}`,
        kind: 'sandbox',
        want: 'absent',
        contactLevel: 1,
        meta: sandboxMeta(),
        spec: sandboxSpec,
      })
    );
    const otherSandboxId = 'sbxi_01950000-0000-7000-8000-000000000099';
    const baseTransferAdmit = admitKind('transfer', ready) as Extract<Event, { kind: 'admit' }>;
    const budgetBlocked = decideDesiredObjectTransition(
      { ...baseState, activeObjects: removing252, reservedSandboxIds: [sandboxId] },
      {
        ...baseTransferAdmit,
        object: {
          id: transferId,
          kind: 'transfer',
          want: 'run',
          spec: { ...transferExportSpec, incarnationId: otherSandboxId, sandboxId: otherSandboxId },
        },
      }
    );
    expect(budgetBlocked.disposition).toBe('refused');
    if (budgetBlocked.disposition === 'refused') {
      expect(budgetBlocked.refusalError?.httpStatus).toBe(409);
      expect(budgetBlocked.refusalError?.wireCode).toBe('nanohost_object_set_bound_exceeded');
      expect(budgetBlocked.refusalError?.boundKind).toBe('object_count');
    }

    // Reserved Sandbox's own admission succeeds at delta U = 0.
    const reservedOwn = decideDesiredObjectTransition(
      { ...baseState, activeObjects: removing252, reservedSandboxIds: [sandboxId] },
      admitKind('sandbox', ready)
    );
    expect(reservedOwn.disposition).toBe('mutated');

    // 3. Aggregate snapshot bytes > 1 MiB with fewer than 256 objects and small subject -> 409 snapshot_bytes.
    const largeRemoving: Row[] = Array.from({ length: 6 }, (_, i) =>
      row({
        objectId: `sbxi_01950000-0000-7000-8001-${String(900 + i).padStart(12, '0')}`,
        kind: 'sandbox',
        want: 'absent',
        contactLevel: 1,
        meta: sandboxMeta(),
        spec: { ...sandboxSpec, policyIntent: { pad: 'y'.repeat(174_500) } },
      })
    );
    const snapshotTooLarge = decideDesiredObjectTransition(
      { ...baseState, activeObjects: largeRemoving, reservedSandboxIds: [sandboxId] },
      admitKind('sandbox', ready)
    );
    expect(snapshotTooLarge.disposition).toBe('refused');
    if (snapshotTooLarge.disposition === 'refused') {
      expect(snapshotTooLarge.refusalError?.httpStatus).toBe(409);
      expect(snapshotTooLarge.refusalError?.wireCode).toBe('nanohost_object_set_bound_exceeded');
      expect(snapshotTooLarge.refusalError?.boundKind).toBe('snapshot_bytes');
    }
  });
});
