import { describe, expect, it } from 'vitest';
import type { CoreWriteOperationOkReply } from './control-store-worker-protocol.js';
import {
  CoreWriteEntryError,
  DEFAULT_CORE_WRITE_ENTRY_CAPS,
  freezeCoreWriteCommand,
  isFrozenCoreWriteCommand,
  projectFrozenCommandPayloadCopy,
} from './core-write-command.js';
import {
  attachNonSuppressibleAbortRevoke,
  createCommandDecisionCell,
  createMultiStageDecisionPlan,
  MAX_DECISION_GENERATION,
  readDecisionWord,
  sealDecisionFinal,
  tryMainRevoke,
  tryMainRevokeStagePlan,
  tryWorkerDecide,
} from './core-write-decision-word.js';
import type { WorkerBarrierReply } from './core-write-lifecycle.js';
import { classifyOutcomeFromAckEvidence, projectOutcomeForRoute } from './core-write-outcomes.js';
import {
  buildCoreWriteFailureResult,
  type CoreWriteSubmitResult,
  isCoreWriteWireCommandEnvelope,
} from './core-write-ports.js';
import type { CoreWriteReadQueryMap } from './core-write-reads.js';
import {
  HOST_AUTHORITY_WRITE_FAMILIES,
  type HostTenureBinding,
  resolveHostAuthorityWriteFamily,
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

describe('core-write C0 shared interfaces (R1 + R2 + R3 A1-A17)', () => {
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

  it('A8 + A15: refuses spoofed ArrayBuffer.slice, Uint8Array byteLength getter (0 calls), keeps ArrayBuffer transferable, and prevents brand cloning', () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const ab = new ArrayBuffer(4);
    new Uint8Array(ab).set([7, 8, 9, 10]);
    const payload = { nested: { label: 'original' }, blob: bytes, content: ab };
    const deadline = deadlineFromTimeoutMs(5_000);
    const frozen = freezeCoreWriteCommand({
      family: 'communication',
      operation: 'communication-owner',
      commandId: 1,
      owner: baseOwner,
      originalKey: baseOriginalKey,
      deadline,
      payload,
    });

    // Mutate caller inputs after entry: frozen private copies and digest remain unaffected.
    payload.nested.label = 'mutated';
    bytes[0] = 99;
    new Uint8Array(ab)[0] = 88;
    expect(isFrozenCoreWriteCommand(frozen)).toBe(true);
    expect(frozen.payload.nested.label).toBe('original');
    expect(frozen.payload.blob).toMatchObject({
      __frozenBytes: true,
      binaryKind: 'uint8array',
      byteLength: 4,
    });
    expect(frozen.payload.content).toMatchObject({
      __frozenBytes: true,
      binaryKind: 'arraybuffer',
      byteLength: 4,
    });

    // A15: projected payload preserves ArrayBuffer for transferList without DataCloneError!
    const extracted = projectFrozenCommandPayloadCopy(frozen);
    expect(extracted.blob).toBeInstanceOf(Uint8Array);
    expect(Array.from(extracted.blob)).toEqual([1, 2, 3, 4]);
    expect(extracted.content).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array(extracted.content))).toEqual([7, 8, 9, 10]);
    const transferred = structuredClone(extracted, { transfer: [extracted.content] });
    expect(transferred.content).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array(transferred.content))).toEqual([7, 8, 9, 10]);

    // Original private copy stays intact even after transfer detached `extracted.content`.
    const extracted2 = projectFrozenCommandPayloadCopy(frozen);
    expect(Array.from(new Uint8Array(extracted2.content))).toEqual([7, 8, 9, 10]);

    // A8: ArrayBuffer with own slice returning this MUST be refused.
    const spoofedAb = new ArrayBuffer(4);
    new Uint8Array(spoofedAb).set([7, 0, 0, 0]);
    Object.defineProperty(spoofedAb, 'slice', {
      value() {
        return this;
      },
    });
    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        operation: 'core-journal',
        commandId: 2,
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: { spoofedAb },
      })
    ).toThrow(CoreWriteEntryError);

    // A8: Uint8Array with custom byteLength getter MUST be refused with 0 getter calls.
    let getterHits = 0;
    const spoofedU8 = new Uint8Array([1, 2, 3]);
    Object.defineProperty(spoofedU8, 'byteLength', {
      get() {
        getterHits += 1;
        return 3;
      },
    });
    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        operation: 'core-journal',
        commandId: 3,
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: { spoofedU8 },
      })
    ).toThrow(CoreWriteEntryError);
    expect(getterHits).toBe(0);

    // Spread clone and structuredClone do NOT carry Main constructor identity.
    const spreadClone = { ...frozen, payload: {} };
    expect(isFrozenCoreWriteCommand(spreadClone)).toBe(false);
    expect(isFrozenCoreWriteCommand(structuredClone({ ...frozen, decisionCell: undefined }))).toBe(
      false
    );

    // Reject Uint16Array, Proxies, functions, SharedArrayBuffer.
    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        operation: 'core-journal',
        commandId: 4,
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: { words: new Uint16Array([1, 2]) },
      })
    ).toThrow(CoreWriteEntryError);
  });

  it('A9 + A14: shares one cumulative budget across metadata + operation + payload while allowing reused frozen deadline/originalKey', () => {
    const deadline = deadlineFromTimeoutMs(5_000);

    // A9: 350-byte originalKey + 450-byte payload MUST exceed maxTotalBytes=768!
    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        operation: 'core-journal',
        commandId: 10,
        owner: baseOwner,
        originalKey: { kind: 'receipt', scope: 'core', key: 'a'.repeat(350) },
        deadline,
        payload: 'b'.repeat(450),
        caps: { maxTotalBytes: 768 },
      })
    ).toThrow(CoreWriteEntryError);

    // A9: 2048 nulls, 2048-byte key, DAG sub-array repeat, cap-raising override all fail.
    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        operation: 'core-journal',
        commandId: 11,
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: new Array(2048).fill(null),
        caps: { maxTotalBytes: 128, maxStringBytes: 64 },
      })
    ).toThrow(CoreWriteEntryError);

    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        operation: 'core-journal',
        commandId: 12,
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: { ['k'.repeat(2048)]: 1 },
        caps: { maxTotalBytes: 128, maxStringBytes: 64 },
      })
    ).toThrow(CoreWriteEntryError);

    const sharedSub = [1, 2, 3];
    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        operation: 'core-journal',
        commandId: 13,
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: [sharedSub, sharedSub],
      })
    ).toThrow(CoreWriteEntryError);

    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        operation: 'core-journal',
        commandId: 14,
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: { a: 1 },
        caps: { maxTotalBytes: DEFAULT_CORE_WRITE_ENTRY_CAPS.maxTotalBytes + 1 },
      })
    ).toThrow(CoreWriteEntryError);

    // A14: reusing the exact same frozen deadline & originalKey for parentDeadline & parentOriginalKey MUST SUCCEED!
    const followup = freezeCoreWriteCommand({
      family: 'core-journal',
      operation: 'core-journal',
      commandId: 15,
      owner: baseOwner,
      originalKey: baseOriginalKey,
      deadline,
      continuation: {
        parentCommandId: 14,
        parentOriginalKey: baseOriginalKey,
        dependsOnStage: 'outer-core-sql',
        parentDeadline: deadline,
        slotKind: 'followup-submission',
      },
      payload: { step: 2 },
    });
    expect(followup.deadline.deadlineMs).toBe(deadline.deadlineMs);
    expect(followup.continuation?.parentOriginalKey).toEqual(baseOriginalKey);
  });

  it('A10 + A3: produces collision-free digests and preserves expired parent deadlines for admission', () => {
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

    const expiredParent = deadlineFromTimeoutMs(0, (nowMonotonicMs() - 10) as MonotonicMs);
    const followup = freezeCoreWriteCommand({
      family: 'core-journal',
      operation: 'core-journal',
      commandId: 24,
      owner: baseOwner,
      originalKey: baseOriginalKey,
      deadline: deadlineFromTimeoutMs(8_000),
      continuation: {
        parentCommandId: 23,
        parentOriginalKey: baseOriginalKey,
        dependsOnStage: 'outer-core-sql',
        parentDeadline: expiredParent,
        slotKind: 'followup-submission',
      },
      payload: { step: 2 },
    });
    // C1 exercises the live rejection through coreJournal.
    expect(followup.deadline.deadlineMs).toBe(expiredParent.deadlineMs);
    expect(hasRemainingTime(followup.deadline, nowMonotonicMs())).toBe(false);
  });

  it('A7 + A6 + C2a #2: handles unsigned 60-bit high generations, multi-stage revoke windows, and restricts OPEN/REVOKED seal to NOT_COMMITTED only', () => {
    for (const highGen of [1n << 59n, MAX_DECISION_GENERATION]) {
      const decideCell = createCommandDecisionCell(highGen);
      expect(readDecisionWord(decideCell)).toMatchObject({ generation: highGen, state: 'OPEN' });
      expect(tryWorkerDecide(decideCell)).toMatchObject({
        won: true,
        observed: { generation: highGen, state: 'DECIDING' },
      });
      expect(sealDecisionFinal(decideCell, 'DECIDING', 'COMMITTED')).toBe(true);

      const revokeCell = createCommandDecisionCell(highGen);
      expect(tryMainRevoke(revokeCell)).toMatchObject({
        revoked: true,
        observed: { generation: highGen, state: 'REVOKED' },
      });
      expect(sealDecisionFinal(revokeCell, 'REVOKED', 'NOT_COMMITTED')).toBe(true);
      expect(readDecisionWord(revokeCell)).toMatchObject({
        generation: highGen,
        state: 'NOT_COMMITTED',
      });
    }

    // C2a #2: OPEN -> NOT_COMMITTED succeeds; OPEN/REVOKED -> UNKNOWN and OPEN/REVOKED -> COMMITTED MUST throw!
    const preDecideFail = createCommandDecisionCell(50n);
    expect(sealDecisionFinal(preDecideFail, 'OPEN', 'NOT_COMMITTED')).toBe(true);
    const illegalOpen = createCommandDecisionCell(51n);
    expect(() => sealDecisionFinal(illegalOpen, 'OPEN', 'UNKNOWN')).toThrow();
    expect(() => sealDecisionFinal(illegalOpen, 'OPEN', 'COMMITTED')).toThrow();
    tryMainRevoke(illegalOpen);
    expect(() => sealDecisionFinal(illegalOpen, 'REVOKED', 'UNKNOWN')).toThrow();
    expect(() => sealDecisionFinal(illegalOpen, 'REVOKED', 'COMMITTED')).toThrow();

    // DECIDING -> UNKNOWN remains valid (for post-DECIDING uncertainty).
    const decidingUnknown = createCommandDecisionCell(52n);
    expect(tryWorkerDecide(decidingUnknown).won).toBe(true);
    expect(sealDecisionFinal(decidingUnknown, 'DECIDING', 'UNKNOWN')).toBe(true);

    // A6: Multi-stage Vault flow: tenant commits, outer Core still revokes OPEN -> REVOKED -> NOT_COMMITTED!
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
    expect(sealDecisionFinal(outerCell, 'REVOKED', 'NOT_COMMITTED')).toBe(true);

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

  it('A11: derives Host-authority predicate uniquely from real Q operation + subkind and enforces mandatory tenure on real apply-sync', () => {
    const deadline = deadlineFromTimeoutMs(5_000);
    const syncPayload = {
      operation: 'core-journal' as const,
      database: baseOwner.databaseKey,
      input: {
        kind: 'host-desired-objects' as const,
        mutation: {
          kind: 'apply-sync' as const,
          objects: [],
        },
      },
    };
    expect(resolveHostAuthorityWriteFamily(syncPayload)).toBe(
      'core-journal.host-desired-objects.apply-sync'
    );

    // Real Q core-journal host-desired-objects apply-sync WITHOUT expectedTenure MUST throw missing_tenure!
    expect(() =>
      freezeCoreWriteCommand({
        family: 'host-desired-objects',
        operation: 'core-journal',
        commandId: 40,
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: syncPayload,
      })
    ).toThrow(CoreWriteEntryError);

    // With valid 7-tuple tenure binding (including connectionId), succeeds and carries derived hostAuthorityFamily!
    const syncCmd = freezeCoreWriteCommand({
      family: 'host-desired-objects',
      operation: 'core-journal',
      commandId: 41,
      owner: baseOwner,
      originalKey: baseOriginalKey,
      expectedTenure: validTenure,
      deadline,
      payload: syncPayload,
    });
    expect(syncCmd.hostAuthorityFamily).toBe('core-journal.host-desired-objects.apply-sync');
    expect(syncCmd.expectedTenure?.connectionId).toBe('conn-1');
    expect(HOST_AUTHORITY_WRITE_FAMILIES.length).toBeGreaterThan(0);
  });

  it('A2 + A12 + A1 + A5 + A16 + A17: validates wire envelopes strictly, enforces ACK precedence, and types barriers/replies/no-write success', () => {
    const now1 = nowMonotonicMs();
    const start = 1_000 as MonotonicMs;
    expect(
      narrowDeadline(deadlineFromTimeoutMs(500, start), deadlineFromTimeoutMs(900, start))
        .deadlineMs
    ).toBe(1_500);
    expect(remainingTimeMs(deadlineFromTimeoutMs(500, start), 1_200 as MonotonicMs)).toBe(300);
    expect(clampRemainingMs(deadlineFromTimeoutMs(500, start), 100, 1_200 as MonotonicMs)).toBe(
      100
    );
    expect(hasRemainingTime(deadlineFromTimeoutMs(500, start), 1_500 as MonotonicMs)).toBe(false);

    // A2: mismatched outer/inner operation OR missing crossPortOrder MUST fail isCoreWriteWireCommandEnvelope!
    const validCell = createCommandDecisionCell(60n);
    const dl = deadlineFromTimeoutMs(5_000);
    expect(
      isCoreWriteWireCommandEnvelope({
        kind: 'core-write-command',
        protocolVersion: 101,
        hostIncarnation: 'h0#1',
        id: 1,
        operation: 'core-journal',
        portKind: 'ordinary',
        originalKey: baseOriginalKey,
        inputDigest: 'd',
        deadline: dl,
        decisionCell: validCell,
        command: { operation: 'vault', database: 'd' },
      })
    ).toBe(false);
    expect(
      isCoreWriteWireCommandEnvelope({
        kind: 'core-write-command',
        protocolVersion: 101,
        hostIncarnation: 'h0#1',
        id: 1,
        operation: 'core-journal',
        portKind: 'ordinary',
        crossPortOrder: { causalLaneKey: 'core', barrierEpoch: 1 },
        originalKey: baseOriginalKey,
        inputDigest: 'd',
        deadline: dl,
        decisionCell: validCell,
        command: { operation: 'vault', database: 'd' },
      })
    ).toBe(false);
    expect(
      isCoreWriteWireCommandEnvelope({
        kind: 'core-write-command',
        protocolVersion: 101,
        hostIncarnation: 'h0#1',
        id: 1,
        operation: 'core-journal',
        portKind: 'ordinary',
        crossPortOrder: { causalLaneKey: 'core', barrierEpoch: 1 },
        originalKey: baseOriginalKey,
        inputDigest: 'd',
        deadline: dl,
        decisionCell: validCell,
        command: { operation: 'core-journal', database: 'd' },
      })
    ).toBe(true);

    // A12: auditWritten='unknown' MUST produce outcomeClass='unknown' (never refused with auditWritten=false)!
    const auditUnknownOutcome = classifyOutcomeFromAckEvidence({
      originalKey: baseOriginalKey,
      ack: {
        hostIncarnation: 'h0#1',
        commandId: 90,
        operation: 'vault',
        originalKey: baseOriginalKey,
        decisionState: 'NOT_COMMITTED',
        stages: [],
        productWritten: false,
        auditWritten: 'unknown',
        observedAtMs: now1,
      },
      candidate: {
        outcomeClass: 'refused',
        provedNotCommitted: true,
        productWritten: false,
        auditWritten: false,
        domainCode: 'c',
        message: 'm',
      },
    });
    expect(auditUnknownOutcome.outcomeClass).toBe('unknown');

    // A12: committed refusal-audit paired with Temporary candidate MUST NOT project 503!
    const refusalAuditWithTemp = classifyOutcomeFromAckEvidence({
      originalKey: baseOriginalKey,
      ack: {
        hostIncarnation: 'h0#1',
        commandId: 91,
        operation: 'nanohost-transport',
        originalKey: baseOriginalKey,
        decisionState: 'NOT_COMMITTED',
        stages: [
          { stage: 'refusal-audit', disposition: 'committed', originalKey: baseOriginalKey },
        ],
        productWritten: false,
        auditWritten: true,
        observedAtMs: now1,
      },
      candidate: {
        outcomeClass: 'temporary',
        provedNotStarted: true,
        selfClearingCause: 'checkpoint-pressure',
        retryableWithinBudget: true,
        detail: 'busy',
      },
    });
    expect(refusalAuditWithTemp.outcomeClass).toBe('unknown');
    expect(projectOutcomeForRoute('objects-exchange', refusalAuditWithTemp)).toMatchObject({
      httpStatus: null,
      action: 'reconcile-original-key',
      triggerReadback: true,
    });

    // A12: buildCoreWriteFailureResult forces unknown on unknown stage.
    const failed = buildCoreWriteFailureResult({
      originalKey: baseOriginalKey,
      ack: {
        hostIncarnation: 'h0#1',
        commandId: 92,
        operation: 'vault',
        originalKey: baseOriginalKey,
        decisionState: 'UNKNOWN',
        stages: [
          { stage: 'vault-tenant-sql', disposition: 'unknown', originalKey: baseOriginalKey },
        ],
        productWritten: 'unknown',
        auditWritten: false,
        observedAtMs: now1,
      },
      candidate: {
        outcomeClass: 'refused',
        provedNotCommitted: true,
        productWritten: false,
        auditWritten: false,
        domainCode: 'conflict',
        message: 'refused',
      },
    });
    expect(failed.outcome.outcomeClass).toBe('unknown');

    // A16 + A17 + A5 + A1 compile-time & runtime shape verification.
    const productsReply: CoreWriteOperationOkReply<'products'> = {
      version: 101,
      id: 1,
      status: 'ok',
      operation: 'products',
    };
    const evidenceReply: CoreWriteOperationOkReply<'worker-control-evidence'> = {
      version: 101,
      id: 2,
      status: 'ok',
      operation: 'worker-control-evidence',
    };
    const noWriteSyncResult: CoreWriteSubmitResult<CoreWriteOperationOkReply<'core-journal'>> = {
      ok: true,
      writeDisposition: 'no-write-verified',
      ack: {
        hostIncarnation: 'h0#1',
        commandId: 93,
        operation: 'core-journal',
        originalKey: baseOriginalKey,
        decisionState: 'NOT_COMMITTED',
        stages: [],
        productWritten: false,
        auditWritten: false,
        observedAtMs: now1,
      },
      value: { version: 101, id: 93, status: 'ok', operation: 'core-journal', result: null },
    };
    const policyReply: WorkerBarrierReply<'policy-publication'> = {
      ok: true,
      barrierId: 'b1',
      barrierKind: 'policy-publication',
      databaseKey: baseOwner.databaseKey,
      openingGeneration: 1 as never,
      barrierEpoch: 1,
      result: {
        changed: false,
        state: {
          openingId: 'o1',
          publisherId: 'p1',
          transitionId: 't1',
          policyRevision: 1,
          status: 'open',
        } as never,
      } as never,
    };
    const desiredSetCheck: CoreWriteReadQueryMap['nanohost.desired-set']['params'] = {
      targetId: 't1',
    };
    expect(productsReply.operation).toBe('products');
    expect(evidenceReply.operation).toBe('worker-control-evidence');
    expect(noWriteSyncResult.writeDisposition).toBe('no-write-verified');
    expect(policyReply.ok).toBe(true);
    expect(desiredSetCheck.targetId).toBe('t1');
  });

  it('C0 R1 + R2 notes: supports all 8 cutpoints and per-binding disposer tokens', async () => {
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
    expect(CORE_WRITE_TEST_SEAM_OWNERS.awaitWorkerExit).toBe('C1');
    expect(CORE_WRITE_TEST_SEAM_OWNERS.isHostIsolated).toBe('C1');
    expect(CORE_WRITE_TEST_SEAM_OWNERS.observeCoreSnapshot).toBe('C1');
    await expect(inert.awaitWorkerExit('host-incarnation')).rejects.toBeInstanceOf(
      CoreWriteTestSeamNotBoundError
    );
    expect(() => inert.isHostIsolated(0)).toThrow(CoreWriteTestSeamNotBoundError);
    expect(() => inert.observeCoreSnapshot(() => {})).toThrow(CoreWriteTestSeamNotBoundError);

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
