// SUP-W1-TESTS-B-1215. Source fragments for check-core-write-recut.mjs examples().
// Each control keeps the same operation, but uses the authorized decision/evidence path.
export const w1StoreSamples = [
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
