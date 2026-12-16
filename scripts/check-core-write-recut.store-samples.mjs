// SUP-W1-TESTS-B-1215. Source fragments for check-core-write-recut.mjs examples().
// Each control keeps the same operation, but uses the authorized decision/evidence path.
const priorEpochOmission = `function decideApplySync(state, event) {
  for (const id of event.priorEpochStops ?? []) {
    const row = workingById.get(id);
    if (!row || row.kind !== 'sandbox' || !row.originEpochId || row.originEpochId === ready.physicalEpoch) continue;
    const reported = reportedById.get(id);
    if (reported && reported.phase !== 'queued' && reported.phase !== 'failed' && !(reported.phase === 'unknown' && reported.inspection !== 'release_cleanup_failed')) continue;
    const withdrawn = { ...row, want: 'absent' as const };
    if (!canDischargeToForget(withdrawn, row.handoff.state === 'pending', true)) continue;
    workingById.set(id, { ...row, want: 'forget', desiredRevision: bumpRevisionOnce(), settledAt: row.settledAt ?? observedAt, });
    closableOmittedIds.add(id);
  }
}`;

const priorEpochProof = `if (
  row.kind === 'sandbox' && row.originEpochId !== null &&
  row.originEpochId !== authoritativeReady.physicalEpoch &&
  typeof row.spec.sandboxBindingRef === 'string' &&
  obligationHooks.verifyPhysicalEpochReplacementFence({
    deploymentId: authoritativeReady.deploymentId, targetId: row.targetId,
    originPhysicalEpoch: row.originEpochId, observingPhysicalEpoch: authoritativeReady.physicalEpoch,
    observingGeneration: authoritativeReady.connectionGeneration,
    incarnationId: row.objectId, sandboxBindingRef: row.spec.sandboxBindingRef,
  })
) priorEpochStops.add(row.objectId);`;

export const w1StoreSamples = [
  [
    'B-2',
    'storage/nanohost-desired-objects-native.ts',
    priorEpochProof.replace('incarnationId: row.objectId', 'incarnationId: sibling.objectId'),
    priorEpochProof,
  ],
  ...[
    ['event.priorEpochStops ?? []', 'workingById.keys()'],
    ['row.originEpochId === ready.physicalEpoch', 'row.originEpochId !== ready.physicalEpoch'],
    ["reported.phase !== 'queued'", "reported.phase !== 'running'"],
    ["!canDischargeToForget(withdrawn, row.handoff.state === 'pending', true)", 'false'],
  ].map(([guard, bypass]) => [
    'B-2',
    'storage/desired-object-decide.ts',
    priorEpochOmission.replace(guard, bypass),
    priorEpochOmission,
  ]),
  [
    'B-1',
    'storage/nanohost-desired-objects-native.ts',
    'function persist(decision: DesiredObjectDecideOutput) { applyDesiredObjectDecisionInTx(decision, { want: "absent" }); }',
    'function persist(decision: DesiredObjectDecideOutput) { applyDesiredObjectDecisionInTx(decision); }',
  ],
  [
    'B-2',
    'storage/desired-object-decide.ts',
    'function release(state) { if (state.contactLevel >= 1 && state.withdrawn && state.completedNativeHandoff) return { ...state, want: "forget" }; return state; }',
    'function release(state) { if (state.contactLevel >= 1 && state.withdrawn && state.releaseProof && !state.hasBlockingDuty && !state.pendingNativeHandoff) return { ...state, want: "forget" }; return state; }',
  ],
  [
    'B-3',
    'storage/nanohost-desired-objects-native.ts',
    'function prune(db, digest) { db.delete(hostObjectBlobs).where(eq(hostObjectBlobs.digest, digest)).run(); }',
    'function prune(db, digest) { runExactChanges(1, "delete blob", db.delete(hostObjectBlobs).where(eq(hostObjectBlobs.digest, digest))); }',
  ],
  [
    'B-4',
    'storage/nanohost-desired-objects-native.ts',
    'function bind(raw) { return raw as ValidatedDesiredAdmission; }',
    'function bind(raw) { return validateHostDesiredObjectAdmission(raw); }',
  ],
  [
    'B-5',
    'runtime/nanohost-session-dispatch.ts',
    'function deliver(owner, input) { return owner.settlePreparedImage({ settlement: input.settlement, target: input.target, originalExecution: input.originalExecution }); }',
    'function deliver(owner, input) { return owner.settlePreparedImage({ settlement: input.settlement, target: input.target }); }',
  ],
];
