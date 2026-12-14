import { describe, expect, it } from 'vitest';
import {
  CoreWriteEntryError,
  DEFAULT_CORE_WRITE_ENTRY_CAPS,
  freezeCoreWriteCommand,
  isFrozenCoreWriteCommand,
  projectFrozenCommandPayloadCopy,
} from './core-write-command.js';
import {
  attachNonSuppressibleAbortRevoke,
  type CommandFinalAck,
  createCommandDecisionCell,
  createMultiStageDecisionPlan,
  MAX_DECISION_GENERATION,
  readDecisionWord,
  sealDecisionFinal,
  tryMainRevoke,
  tryMainRevokeStagePlan,
  tryWorkerDecide,
} from './core-write-decision-word.js';
import { type CoreWriteClassifiedOutcome, projectOutcomeForRoute } from './core-write-outcomes.js';
import { buildCoreWriteFailureResult } from './core-write-ports.js';
import {
  defineHostTenurePredicateRegistry,
  HOST_AUTHORITY_WRITE_FAMILIES,
  type HostTenureBinding,
  type HostTenurePredicateRegistry,
} from './core-write-tenure.js';
import {
  bindCoreWriteTestSeams,
  CORE_WRITE_TEST_SEAM_OWNERS,
  CoreWriteTestSeamNotBoundError,
  type CoreWriteTestSeams,
  getCoreWriteTestSeams,
  type WorkerPauseCutpoint,
} from './core-write-test-seams.js';
import {
  clampRemainingMs,
  deadlineFromTimeoutMs,
  hasRemainingTime,
  type MonotonicMs,
  narrowDeadline,
  nowMonotonicMs,
  remainingTimeMs,
} from './core-write-time.js';

describe('core-write C0 shared interfaces (incl. R1 & R2 A1-A13 fixes)', () => {
  const baseOwner = {
    kind: 'server' as const,
    ownerId: 'core',
    databaseKey: 'core:/tmp/core.sqlite',
    openingGeneration: 1,
  };
  const baseOriginalKey = {
    kind: 'receipt' as const,
    scope: 'core',
    key: 'req-c0-1',
  };
  const validTenure: HostTenureBinding = {
    deploymentId: 'dep-1',
    identityId: 'id-1',
    targetId: 'target-1',
    physicalEpoch: 'epoch-1',
    connectionGeneration: 2,
    receiptStoreId: 'rs-1',
    connectionId: 'conn-1',
  };

  it('A8: rejects outer getters without calling them, keeps bytes privately owned, refuses Uint16Array, and prevents brand cloning', () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const payload = { nested: { label: 'original' }, blob: bytes };
    const deadline = deadlineFromTimeoutMs(5_000);
    const frozen = freezeCoreWriteCommand({
      family: 'core-journal',
      operation: 'core-journal',
      commandId: 1,
      owner: baseOwner,
      originalKey: baseOriginalKey,
      deadline,
      payload,
    });

    // Mutate caller inputs after entry: frozen private copy and digest remain unaffected.
    payload.nested.label = 'mutated';
    bytes[0] = 99;
    expect(isFrozenCoreWriteCommand(frozen)).toBe(true);
    expect(frozen.payload.nested.label).toBe('original');
    expect(frozen.payload.blob).toMatchObject({ __frozenBytes: true, byteLength: 4 });
    expect(Object.isFrozen(frozen.payload.blob)).toBe(true);
    const extracted = projectFrozenCommandPayloadCopy(frozen) as unknown as {
      nested: { label: string };
      blob: Uint8Array;
    };
    expect(Array.from(extracted.blob)).toEqual([1, 2, 3, 4]);
    // Mutating extracted copy never affects subsequent extractions.
    extracted.blob[0] = 77;
    const extracted2 = projectFrozenCommandPayloadCopy(frozen) as unknown as { blob: Uint8Array };
    expect(Array.from(extracted2.blob)).toEqual([1, 2, 3, 4]);

    // Spread clone and structuredClone do NOT carry Main constructor identity.
    const spreadClone = { ...frozen, payload: {} };
    expect(isFrozenCoreWriteCommand(spreadClone)).toBe(false);
    expect(isFrozenCoreWriteCommand(structuredClone({ ...frozen, decisionCell: undefined }))).toBe(
      false
    );

    // Outer getter flipping family from core-journal to vault must be rejected with 0 invocations.
    let getterCalls = 0;
    const flippingOuter = {
      operation: 'core-journal',
      commandId: 2,
      owner: baseOwner,
      originalKey: baseOriginalKey,
      deadline,
      payload: { ok: true },
    };
    Object.defineProperty(flippingOuter, 'family', {
      enumerable: true,
      get() {
        getterCalls += 1;
        return getterCalls === 1 ? 'core-journal' : 'vault';
      },
    });
    expect(() =>
      freezeCoreWriteCommand(flippingOuter as Parameters<typeof freezeCoreWriteCommand>[0])
    ).toThrow(CoreWriteEntryError);
    expect(getterCalls).toBe(0);

    // Reject Uint16Array (only Uint8Array and ArrayBuffer are accepted), Proxies, functions, SharedArrayBuffer.
    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        operation: 'core-journal',
        commandId: 3,
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: { words: new Uint16Array([1, 2]) },
      })
    ).toThrow(CoreWriteEntryError);

    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        operation: 'core-journal',
        commandId: 4,
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: new Proxy({ a: 1 }, {}),
      })
    ).toThrow(CoreWriteEntryError);

    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        operation: 'core-journal',
        commandId: 5,
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: { cb: () => {} },
      })
    ).toThrow(CoreWriteEntryError);

    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        operation: 'core-journal',
        commandId: 6,
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: { sabView: new Uint8Array(new SharedArrayBuffer(8)) },
      })
    ).toThrow(CoreWriteEntryError);
  });

  it('A9: charges nulls, arrays, object keys, and rejects aliased DAG repeats and cap-raising overrides before copy', () => {
    const deadline = deadlineFromTimeoutMs(5_000);
    // 2048 nulls with maxTotalBytes=128 must fail before copy.
    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        operation: 'core-journal',
        commandId: 10,
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: new Array(2048).fill(null),
        caps: { maxTotalBytes: 128, maxStringBytes: 64 },
      })
    ).toThrow(CoreWriteEntryError);

    // Single 2048-byte object key with maxStringBytes=64 / maxTotalBytes=128 must fail.
    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        operation: 'core-journal',
        commandId: 11,
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: { ['k'.repeat(2048)]: 1 },
        caps: { maxTotalBytes: 128, maxStringBytes: 64 },
      })
    ).toThrow(CoreWriteEntryError);

    // Repeated aliased sub-array (DAG amplification) must be refused.
    const sharedSub = [1, 2, 3];
    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        operation: 'core-journal',
        commandId: 12,
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: [sharedSub, sharedSub],
      })
    ).toThrow(CoreWriteEntryError);

    // Caller caps cannot exceed DEFAULT_CORE_WRITE_ENTRY_CAPS.
    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        operation: 'core-journal',
        commandId: 13,
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: { a: 1 },
        caps: { maxTotalBytes: DEFAULT_CORE_WRITE_ENTRY_CAPS.maxTotalBytes + 1 },
      })
    ).toThrow(CoreWriteEntryError);
  });

  it('A10: produces collision-free digests for Uint8Array vs {__bytesBase64} and bigint vs {__bigint}', () => {
    const deadline = deadlineFromTimeoutMs(5_000);
    const bytesCmd = freezeCoreWriteCommand({
      family: 'core-journal',
      operation: 'core-journal',
      commandId: 20,
      owner: baseOwner,
      originalKey: baseOriginalKey,
      deadline,
      payload: Uint8Array.of(1),
    });
    const fakeBytesObjCmd = freezeCoreWriteCommand({
      family: 'core-journal',
      operation: 'core-journal',
      commandId: 21,
      owner: baseOwner,
      originalKey: baseOriginalKey,
      deadline,
      payload: { __bytesBase64: 'AQ==' },
    });
    expect(bytesCmd.inputDigest).not.toBe(fakeBytesObjCmd.inputDigest);

    const bigintCmd = freezeCoreWriteCommand({
      family: 'core-journal',
      operation: 'core-journal',
      commandId: 22,
      owner: baseOwner,
      originalKey: baseOriginalKey,
      deadline,
      payload: 1n,
    });
    const fakeBigintObjCmd = freezeCoreWriteCommand({
      family: 'core-journal',
      operation: 'core-journal',
      commandId: 23,
      owner: baseOwner,
      originalKey: baseOriginalKey,
      deadline,
      payload: { __bigint: '1' },
    });
    expect(bigintCmd.inputDigest).not.toBe(fakeBigintObjCmd.inputDigest);
  });

  it('A3: narrows follow-up submission deadline against parentDeadline and rejects expired parents', () => {
    const expiredParent = deadlineFromTimeoutMs(0, (nowMonotonicMs() - 10) as MonotonicMs);
    const freshChild = deadlineFromTimeoutMs(8_000);
    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        operation: 'core-journal',
        commandId: 30,
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline: freshChild,
        continuation: {
          parentCommandId: 29,
          parentOriginalKey: baseOriginalKey,
          dependsOnStage: 'outer-core-sql',
          parentDeadline: expiredParent,
          slotKind: 'followup-submission',
        },
        payload: { step: 2 },
      })
    ).toThrow(CoreWriteEntryError);
  });

  it('A7 + A6 + C2a: handles unsigned 60-bit high generations, multi-stage revoke windows, OPEN->NOT_COMMITTED, and REVOKED->UNKNOWN', () => {
    // A7: test sign-boundary (2^59) and max generation (2^60 - 1) on both decide and revoke paths.
    for (const highGen of [1n << 59n, MAX_DECISION_GENERATION]) {
      const decideCell = createCommandDecisionCell(highGen);
      expect(readDecisionWord(decideCell)).toMatchObject({ generation: highGen, state: 'OPEN' });
      expect(tryWorkerDecide(decideCell)).toMatchObject({
        won: true,
        observed: { generation: highGen, state: 'DECIDING' },
      });
      expect(sealDecisionFinal(decideCell, 'DECIDING', 'COMMITTED')).toBe(true);
      expect(readDecisionWord(decideCell)).toMatchObject({
        generation: highGen,
        state: 'COMMITTED',
      });

      const revokeCell = createCommandDecisionCell(highGen);
      expect(tryMainRevoke(revokeCell)).toMatchObject({
        revoked: true,
        observed: { generation: highGen, state: 'REVOKED' },
      });
      expect(sealDecisionFinal(revokeCell, 'REVOKED', 'UNKNOWN')).toBe(true);
      expect(readDecisionWord(revokeCell)).toMatchObject({
        generation: highGen,
        state: 'UNKNOWN',
      });

      // Mismatched generation fails cleanly.
      const wrongGen = { ...revokeCell, generation: highGen - 1n };
      expect(tryMainRevoke(wrongGen).revoked).toBe(false);
    }

    // C2a #2: OPEN -> NOT_COMMITTED succeeds without entering DECIDING; OPEN/REVOKED -> COMMITTED throws.
    const preDecideFail = createCommandDecisionCell(50n);
    expect(sealDecisionFinal(preDecideFail, 'OPEN', 'NOT_COMMITTED')).toBe(true);
    expect(readDecisionWord(preDecideFail)).toMatchObject({
      generation: 50n,
      state: 'NOT_COMMITTED',
    });
    const illegalCell = createCommandDecisionCell(51n);
    expect(() => sealDecisionFinal(illegalCell, 'OPEN', 'COMMITTED')).toThrow();
    tryMainRevoke(illegalCell);
    expect(() => sealDecisionFinal(illegalCell, 'REVOKED', 'COMMITTED')).toThrow();

    // A6: Multi-stage Vault flow: tenant commits, outer Core still has an OPEN revoke window!
    const plan = createMultiStageDecisionPlan(['vault-tenant-sql', 'outer-core-sql'], 100n);
    const tenantCell = plan.stages[0]!.cell;
    const outerCell = plan.stages[1]!.cell;
    expect(tryWorkerDecide(tenantCell).won).toBe(true);
    expect(sealDecisionFinal(tenantCell, 'DECIDING', 'COMMITTED')).toBe(true);

    const revokeResult = tryMainRevokeStagePlan(plan);
    expect(revokeResult.revokedStages).toEqual(['outer-core-sql']);
    expect(revokeResult.alreadyPastOpenStages).toMatchObject([
      { stage: 'vault-tenant-sql', observed: { state: 'COMMITTED' } },
    ]);
    expect(tryWorkerDecide(outerCell).won).toBe(false);
    expect(sealDecisionFinal(outerCell, 'REVOKED', 'UNKNOWN')).toBe(true);

    // Non-suppressible abort listener revokes OPEN -> REVOKED.
    const cell2 = createCommandDecisionCell(43n);
    const controller = new AbortController();
    let revokedCount = 0;
    const detach = attachNonSuppressibleAbortRevoke(controller.signal, cell2, () => {
      revokedCount += 1;
    });
    controller.abort();
    detach();
    expect(revokedCount).toBe(1);
    expect(tryWorkerDecide(cell2).won).toBe(false);
  });

  it('A11: enforces mandatory tenure on real Host-authority operations and rejects prototype-inherited registries', () => {
    const deadline = deadlineFromTimeoutMs(5_000);
    // host-desired-objects.apply-sync MUST fail when expectedTenure is missing.
    expect(() =>
      freezeCoreWriteCommand({
        family: 'host-desired-objects',
        operation: 'core-journal.host-desired-objects.apply-sync',
        commandId: 40,
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: { objects: [] },
      })
    ).toThrow(CoreWriteEntryError);

    // With valid 7-tuple tenure binding (including connectionId), first empty Sync succeeds.
    const syncCmd = freezeCoreWriteCommand({
      family: 'host-desired-objects',
      operation: 'core-journal.host-desired-objects.apply-sync',
      commandId: 41,
      owner: baseOwner,
      originalKey: baseOriginalKey,
      expectedTenure: validTenure,
      deadline,
      payload: { objects: [] },
    });
    expect(syncCmd.expectedTenure?.connectionId).toBe('conn-1');

    // Prototype-inherited predicate registry MUST be rejected!
    const proto = Object.fromEntries(
      HOST_AUTHORITY_WRITE_FAMILIES.map((family) => [family, () => ({ ok: true as const })])
    );
    const inheritedRegistry = Object.create(proto) as HostTenurePredicateRegistry;
    expect(() => defineHostTenurePredicateRegistry(inheritedRegistry)).toThrow(
      /Missing own mandatory tenure predicate/
    );

    // Own-property complete registry succeeds and preserves all own keys.
    const fullOwn = Object.fromEntries(
      HOST_AUTHORITY_WRITE_FAMILIES.map((family) => [family, () => ({ ok: true as const })])
    ) as unknown as HostTenurePredicateRegistry;
    const defined = defineHostTenurePredicateRegistry(fullOwn);
    expect(Object.isFrozen(defined)).toBe(true);
    expect(Object.keys(defined)).toHaveLength(HOST_AUTHORITY_WRITE_FAMILIES.length);
  });

  it('A12 + C2a #1: prevents contradictory ACK/outcome pairs, protects route refusal contracts, and uses process-wide hrtime clock', () => {
    const now1 = nowMonotonicMs();
    const now2 = nowMonotonicMs();
    expect(now1).toBeGreaterThan(0);
    expect(now2).toBeGreaterThanOrEqual(now1);

    const start = 1_000 as MonotonicMs;
    const parent = deadlineFromTimeoutMs(500, start);
    const child = deadlineFromTimeoutMs(900, start);
    expect(narrowDeadline(parent, child).deadlineMs).toBe(1_500);
    expect(remainingTimeMs(parent, 1_200 as MonotonicMs)).toBe(300);
    expect(clampRemainingMs(parent, 100, 1_200 as MonotonicMs)).toBe(100);
    expect(hasRemainingTime(parent, 1_500 as MonotonicMs)).toBe(false);

    // Contradictory ACK (unknown stage / productWritten='unknown') + refused candidate MUST force outcomeClass='unknown'.
    const uncertainAck: CommandFinalAck = {
      hostIncarnation: 'host-0#1',
      commandId: 99,
      operation: 'vault',
      originalKey: baseOriginalKey,
      decisionState: 'UNKNOWN',
      stages: [
        {
          stage: 'vault-tenant-sql',
          disposition: 'unknown',
          originalKey: baseOriginalKey,
        },
      ],
      productWritten: 'unknown',
      auditWritten: false,
      observedAtMs: now1,
    };
    const refusedCandidate: CoreWriteClassifiedOutcome = {
      outcomeClass: 'refused',
      provedNotCommitted: true,
      productWritten: false,
      auditWritten: false,
      domainCode: 'conflict',
      message: 'refused',
    };
    const reconciled = buildCoreWriteFailureResult({
      originalKey: baseOriginalKey,
      ack: uncertainAck,
      candidate: refusedCandidate,
    });
    expect(reconciled.outcome.outcomeClass).toBe('unknown');

    // Refused with Audit written preserves productWritten=false AND auditWritten=true.
    const auditAck: CommandFinalAck = {
      hostIncarnation: 'host-0#1',
      commandId: 100,
      operation: 'nanohost-transport',
      originalKey: baseOriginalKey,
      decisionState: 'NOT_COMMITTED',
      stages: [{ stage: 'refusal-audit', disposition: 'committed', originalKey: baseOriginalKey }],
      productWritten: false,
      auditWritten: true,
      observedAtMs: now1,
    };
    const refusedWithAudit = buildCoreWriteFailureResult({
      originalKey: baseOriginalKey,
      ack: auditAck,
      candidate: refusedCandidate,
    });
    expect(refusedWithAudit.outcome).toMatchObject({
      outcomeClass: 'refused',
      productWritten: false,
      auditWritten: true,
    });

    // Refused outcomes delegate to route-specific mappers (no smuggled 422 on transport-admission or 404 on objects-exchange).
    expect(projectOutcomeForRoute('transport-admission', refusedWithAudit.outcome)).toMatchObject({
      canSendStatus: true,
      httpStatus: null,
      action: 'delegate-route-refusal-mapper',
      renewHostLease: false,
    });
    expect(projectOutcomeForRoute('objects-exchange', refusedWithAudit.outcome)).toMatchObject({
      canSendStatus: true,
      httpStatus: null,
      action: 'delegate-route-refusal-mapper',
      renewHostLease: false,
    });

    // Stream closed before headers sent must never emit a status.
    const temporary: CoreWriteClassifiedOutcome = {
      outcomeClass: 'temporary',
      provedNotStarted: true,
      selfClearingCause: 'checkpoint-pressure',
      retryableWithinBudget: true,
      detail: 'checkpoint busy before start',
    };
    expect(projectOutcomeForRoute('objects-exchange', temporary)).toMatchObject({
      httpStatus: 503,
      action: 'reply-status',
      renewHostLease: false,
    });
    expect(
      projectOutcomeForRoute('objects-exchange', temporary, {
        headersSent: false,
        streamClosed: true,
      })
    ).toMatchObject({
      canSendStatus: false,
      httpStatus: null,
      action: 'already-sent-noop',
    });
  });

  it('C0 R1 + R2 notes: supports all 8 cutpoints (incl. before-withdraw-decision) and per-binding disposer tokens', async () => {
    const inert = getCoreWriteTestSeams();
    const cutpoints: readonly WorkerPauseCutpoint[] = [
      'before-dequeue',
      'after-lock-before-handler',
      'before-withdraw-decision',
      'before-deciding-cas',
      'after-deciding-before-commit',
      'after-tenant-commit-before-outer-commit',
      'after-file-replace-before-commit',
      'after-commit-before-reply',
    ];
    expect(cutpoints).toHaveLength(8);
    expect(() => inert.pauseWorkerAt('before-withdraw-decision')).toThrow(
      CoreWriteTestSeamNotBoundError
    );
    expect(CORE_WRITE_TEST_SEAM_OWNERS.armDropReplyKeepWorkerAlive).toBe('C2');
    expect(CORE_WRITE_TEST_SEAM_OWNERS.armFailNextReattach).toBe('C1');

    // Re-binding the SAME seams instance twice: calling the FIRST disposer must NOT clear the second binding!
    const custom: CoreWriteTestSeams = {
      ...inert,
      seedNextCommandId() {
        return () => {};
      },
    };
    const dispose1 = bindCoreWriteTestSeams(custom);
    const dispose2 = bindCoreWriteTestSeams(custom);
    dispose1();
    expect(getCoreWriteTestSeams()).toBe(custom);
    dispose2();
    expect(() => getCoreWriteTestSeams().seedNextCommandId(14)).toThrow(
      CoreWriteTestSeamNotBoundError
    );
  });
});
