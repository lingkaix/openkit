import { describe, expect, it } from 'vitest';
import {
  CoreWriteEntryError,
  freezeCoreWriteCommand,
  isFrozenCoreWriteCommand,
} from './core-write-command.js';
import {
  attachNonSuppressibleAbortRevoke,
  createCommandDecisionCell,
  readDecisionWord,
  sealDecisionFinal,
  tryMainRevoke,
  tryWorkerDecide,
} from './core-write-decision-word.js';
import { type CoreWriteClassifiedOutcome, projectOutcomeForRoute } from './core-write-outcomes.js';
import {
  defineHostTenurePredicateRegistry,
  HOST_AUTHORITY_WRITE_FAMILIES,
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
  remainingTimeMs,
} from './core-write-time.js';

describe('core-write C0 shared interfaces', () => {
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

  it('freezes plain payloads, copies byte views, and refuses accessors/proxies/functions/SharedArrayBuffer/oversized inputs before copy', () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const payload = { nested: { label: 'original' }, bytes };
    const deadline = deadlineFromTimeoutMs(5_000);
    const frozen = freezeCoreWriteCommand({
      family: 'core-journal',
      commandId: 'cmd-1',
      owner: baseOwner,
      originalKey: baseOriginalKey,
      deadline,
      payload,
    });

    // Mutate caller inputs after entry: frozen snapshot and digest remain unaffected.
    payload.nested.label = 'mutated';
    bytes[0] = 99;
    expect(isFrozenCoreWriteCommand(frozen)).toBe(true);
    expect(frozen.payload.nested.label).toBe('original');
    expect(Array.from(frozen.payload.bytes)).toEqual([1, 2, 3, 4]);
    expect(frozen.inputDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(Object.isFrozen(frozen.payload)).toBe(true);
    expect(Object.isFrozen(frozen.payload.nested)).toBe(true);

    // Refuse getters, Proxies, functions, SharedArrayBuffer, and pre-copy size cap violations.
    const withGetter = {};
    Object.defineProperty(withGetter, 'trap', {
      enumerable: true,
      get() {
        throw new Error('getter must not execute');
      },
    });
    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        commandId: 'cmd-getter',
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: withGetter,
      })
    ).toThrow(CoreWriteEntryError);

    const proxied = new Proxy({ a: 1 }, {});
    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        commandId: 'cmd-proxy',
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: proxied,
      })
    ).toThrow(CoreWriteEntryError);

    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        commandId: 'cmd-fn',
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: { cb: () => {} },
      })
    ).toThrow(CoreWriteEntryError);

    const sabView = new Uint8Array(new SharedArrayBuffer(8));
    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        commandId: 'cmd-sab',
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: { sabView },
      })
    ).toThrow(CoreWriteEntryError);

    expect(() =>
      freezeCoreWriteCommand({
        family: 'core-journal',
        commandId: 'cmd-cap',
        owner: baseOwner,
        originalKey: baseOriginalKey,
        deadline,
        payload: { huge: 'x'.repeat(256) },
        caps: { maxStringBytes: 64 },
      })
    ).toThrow(CoreWriteEntryError);
  });

  it('enforces single-CAS 64-bit (generation, state) decision word transitions and non-suppressible abort revoke', () => {
    const cell = createCommandDecisionCell(42n);
    expect(readDecisionWord(cell)).toMatchObject({ generation: 42n, state: 'OPEN' });

    // Mismatched generation cannot revoke or decide.
    const staleRef = { ...cell, generation: 41n };
    expect(tryMainRevoke(staleRef).revoked).toBe(false);
    expect(tryWorkerDecide(staleRef).won).toBe(false);

    // Worker wins DECIDING -> Main revoke now loses; finalization to COMMITTED succeeds once.
    expect(tryWorkerDecide(cell).won).toBe(true);
    expect(tryMainRevoke(cell)).toMatchObject({
      revoked: false,
      observed: { generation: 42n, state: 'DECIDING' },
    });
    expect(sealDecisionFinal(cell, 'DECIDING', 'COMMITTED')).toBe(true);
    expect(readDecisionWord(cell)).toMatchObject({ generation: 42n, state: 'COMMITTED' });

    // Non-suppressible abort listener revokes OPEN -> REVOKED and prevents worker DECIDING.
    const cell2 = createCommandDecisionCell(43n);
    const controller = new AbortController();
    let revokedCount = 0;
    const detach = attachNonSuppressibleAbortRevoke(controller.signal, cell2, () => {
      revokedCount += 1;
    });
    controller.abort();
    detach();
    expect(revokedCount).toBe(1);
    expect(tryWorkerDecide(cell2)).toMatchObject({
      won: false,
      observed: { generation: 43n, state: 'REVOKED' },
    });
    expect(sealDecisionFinal(cell2, 'REVOKED', 'NOT_COMMITTED')).toBe(true);
  });

  it('bounds remaining time cleanly and enforces exhaustive tenure registry and D1-W9 route projection', () => {
    const start = 1_000 as MonotonicMs;
    const parent = deadlineFromTimeoutMs(500, start);
    const child = deadlineFromTimeoutMs(900, start);
    expect(narrowDeadline(parent, child).deadlineMs).toBe(1_500);
    expect(remainingTimeMs(parent, 1_200 as MonotonicMs)).toBe(300);
    expect(clampRemainingMs(parent, 100, 1_200 as MonotonicMs)).toBe(100);
    expect(hasRemainingTime(parent, 1_500 as MonotonicMs)).toBe(false);

    const partial = {} as Record<string, unknown>;
    expect(() => defineHostTenurePredicateRegistry(partial as HostTenurePredicateRegistry)).toThrow(
      /Missing mandatory tenure predicate/
    );
    const full = Object.fromEntries(
      HOST_AUTHORITY_WRITE_FAMILIES.map((family) => [family, () => ({ ok: true as const })])
    ) as unknown as HostTenurePredicateRegistry;
    expect(Object.isFrozen(defineHostTenurePredicateRegistry(full))).toBe(true);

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
    expect(projectOutcomeForRoute('effect-create-result', temporary)).toMatchObject({
      httpStatus: null,
      action: 'keep-existing-route-failure',
      renewHostLease: false,
    });
    expect(projectOutcomeForRoute('objects-exchange', temporary, true)).toMatchObject({
      canSendStatus: false,
      httpStatus: null,
      action: 'already-sent-noop',
    });

    const unknown: CoreWriteClassifiedOutcome = {
      outcomeClass: 'unknown',
      reason: 'lost-ack',
      originalKey: baseOriginalKey,
      stages: [],
    };
    expect(projectOutcomeForRoute('objects-exchange', unknown)).toMatchObject({
      canSendStatus: false,
      httpStatus: null,
      action: 'reconcile-original-key',
      triggerReadback: true,
      renewHostLease: false,
    });
  });

  it('exposes inert test seams with typed not-bound errors before C1 binding and supports C0 R1 seams', async () => {
    const inert = getCoreWriteTestSeams();
    const cutpoints: readonly WorkerPauseCutpoint[] = [
      'before-dequeue',
      'after-lock-before-handler',
      'before-deciding-cas',
      'after-deciding-before-commit',
      'after-tenant-commit-before-outer-commit',
      'after-file-replace-before-commit',
      'after-commit-before-reply',
    ];
    expect(cutpoints).toHaveLength(7);

    expect(() => inert.pauseWorkerAt('after-file-replace-before-commit')).toThrow(
      CoreWriteTestSeamNotBoundError
    );
    try {
      inert.seedNextCommandId(2 ** 31);
      expect.unreachable('expected not-bound error');
    } catch (error) {
      expect(error).toBeInstanceOf(CoreWriteTestSeamNotBoundError);
      expect(error).toMatchObject({
        code: 'CORE_WRITE_TEST_SEAM_NOT_BOUND',
        seamName: 'seedNextCommandId',
        ownerLane: 'C1',
      });
    }
    expect(() => inert.armDropReplyKeepWorkerAlive({ databaseKey: baseOwner.databaseKey })).toThrow(
      CoreWriteTestSeamNotBoundError
    );
    expect(() => inert.armFailNextReattach({ hostIndex: 0 })).toThrow(
      CoreWriteTestSeamNotBoundError
    );
    await expect(
      inert.readbackByOriginalKey({
        databaseKey: baseOwner.databaseKey,
        originalKey: baseOriginalKey,
        inputDigest: '0'.repeat(64),
      })
    ).rejects.toMatchObject({
      code: 'CORE_WRITE_TEST_SEAM_NOT_BOUND',
      seamName: 'readbackByOriginalKey',
      ownerLane: 'C1',
    });
    expect(CORE_WRITE_TEST_SEAM_OWNERS.armDropReplyKeepWorkerAlive).toBe('C2');
    expect(CORE_WRITE_TEST_SEAM_OWNERS.armFailNextReattach).toBe('C1');

    const seededIds: Array<number | bigint> = [];
    const custom: CoreWriteTestSeams = {
      ...inert,
      seedNextCommandId(nextId) {
        seededIds.push(nextId);
        return () => {};
      },
      async readbackByOriginalKey(request) {
        return {
          kind: 'proved-not-committed',
          originalKey: request.originalKey,
          inputDigest: request.inputDigest,
          historyComplete: true,
        };
      },
    };
    const unbind = bindCoreWriteTestSeams(custom);
    try {
      expect(getCoreWriteTestSeams()).toBe(custom);
      getCoreWriteTestSeams().seedNextCommandId(14);
      getCoreWriteTestSeams().seedNextCommandId(1038);
      getCoreWriteTestSeams().seedNextCommandId(2 ** 31);
      expect(seededIds).toEqual([14, 1038, 2 ** 31]);
      await expect(
        getCoreWriteTestSeams().readbackByOriginalKey({
          databaseKey: baseOwner.databaseKey,
          originalKey: baseOriginalKey,
          inputDigest: 'a'.repeat(64),
        })
      ).resolves.toMatchObject({
        kind: 'proved-not-committed',
        historyComplete: true,
      });
    } finally {
      unbind();
    }
    expect(() => getCoreWriteTestSeams().seedNextCommandId(14)).toThrow(
      CoreWriteTestSeamNotBoundError
    );
  });
});
