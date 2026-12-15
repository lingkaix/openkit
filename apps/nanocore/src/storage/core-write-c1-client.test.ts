// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { markNanoHostPhysicalConnection } from '../auth/nanohost-physical-connections.js';
import { createNanoHostTransportSessionAuthority } from '../auth/nanohost-transport-session.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import {
  ControlStoreWorkerError,
  classifyControlStoreWorkerFailure,
} from './control-store-worker-error.js';
import {
  CoreWriteC1ConnectionRegistry,
  CoreWriteC1Reconciler,
} from './core-write-c1-reconciler.js';
import {
  type CommandFinalAck,
  createCommandDecisionCell,
  createMultiStageDecisionPlan,
  readDecisionWord,
  tryWorkerDecide,
} from './core-write-decision-word.js';
import { formatCloseOccurrenceKey } from './core-write-operation-table.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import { observeCoreWriteEntry } from './core-write-test-points.js';
import { CoreWriteTestSeamNotBoundError, getCoreWriteTestSeams } from './core-write-test-seams.js';
import { deadlineFromTimeoutMs, nowMonotonicMs } from './core-write-time.js';
import { host } from './core-write-witness-host.fixture.js';
import { arm, journal, watchDecision, within } from './core-write-witness-journal.fixture.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Core Write Re-Cut Lane C1 (Main client, reconciler, and test seams)', () => {
  it('enforces D1-W11-2 single worker post site and D1-W11-7 removal of legacy Main hold/callback machinery', () => {
    const clientSource = readFileSync(
      join(import.meta.dirname, 'control-store-worker-client.ts'),
      'utf8'
    );
    const entrySource = readFileSync(join(import.meta.dirname, 'core-write-entry.ts'), 'utf8');
    const posts = (source: string) => source.match(/^\s*[\w.]+\.postMessage\(/gm) ?? [];
    expect(posts(clientSource)).toHaveLength(0);
    expect(posts(entrySource)).toHaveLength(1);

    for (const deletedSymbol of [
      'withCoreHold',
      'withNativeReadForCore',
      'afterAcknowledgement',
      'verifyNanoHostPost',
      'verifyNanoHostResultPost',
      'NanoHostServingAcknowledgementTimeout',
      'withNanoHostProofHold',
      'nanoHostWritePending',
      'nanoHostWriteAcknowledgement',
      'nanoHostCoreHoldPending',
      'nanoHostTargetTransition',
    ]) {
      expect(clientSource, `${deletedSymbol} must be deleted from client`).not.toContain(
        deletedSymbol
      );
    }
  });

  it('binds CoreWriteTestSeams live on client creation and unbinds cleanly on shutdown', async () => {
    const client = getControlStoreWorkerClient();
    const seams = getCoreWriteTestSeams();

    const h = await host();
    const f = journal(h);
    await client.runtimePolicyPublication(h.core, { kind: 'inspect' });
    for (const id of [14, 1038, 2 ** 31, 42n] as const) {
      const dispose = seams.seedNextCommandId(id);
      const ids: number[] = [];
      const stop = observeCoreWriteEntry((event) => {
        if (
          event.kind === 'post' &&
          event.operation === 'write' &&
          event.databaseKey === f.database
        )
          ids.push(event.attemptId);
      });
      try {
        await client.write(f.database, [{ mode: 'get', sql: 'SELECT 1 AS n', parameters: [] }]);
        expect(ids).toEqual([Number(id)]);
      } finally {
        stop();
        dispose();
      }
    }

    // C2a worker seams are bound live in INT1 and return a controllable handle that disarms cleanly.
    const pauseHandle = seams.pauseWorkerAt('before-deciding-cas');
    expect(typeof pauseHandle.release).toBe('function');
    expect(typeof pauseHandle.disarm).toBe('function');
    pauseHandle.disarm();

    // Real SQLite external lock seam blocks a competing writer and releases cleanly.
    const dir = makeTempDir('c1-lock-');
    const dbPath = join(dir, 'lock-test.sqlite');
    const setup = new Database(dbPath);
    setup.pragma('journal_mode = WAL');
    setup.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    setup.close();

    const lock = await seams.holdSqliteLock(dbPath, 'immediate');
    try {
      const competitor = new Database(dbPath, { timeout: 0 });
      try {
        expect(() => competitor.exec('BEGIN IMMEDIATE')).toThrow(/SQLITE_BUSY|database is locked/);
      } finally {
        competitor.close();
      }
    } finally {
      lock.release();
    }

    // After shutdown, getCoreWriteTestSeams returns the inert placeholder again.
    await shutdownControlStoreWorkerClient();
    expect(() => getCoreWriteTestSeams().seedNextCommandId(14)).toThrowError(
      CoreWriteTestSeamNotBoundError
    );
  });

  it('synchronously revokes all undecided cells per connectionId without affecting other connections or DECIDING cells', () => {
    const registry = new CoreWriteC1ConnectionRegistry();
    const openCell = createCommandDecisionCell();
    const decidingCell = createCommandDecisionCell();
    const otherConnCell = createCommandDecisionCell();
    const multiStage = createMultiStageDecisionPlan(['vault-tenant-sql', 'outer-core-sql']);

    tryWorkerDecide(decidingCell);
    tryWorkerDecide(multiStage.stages[0]!.cell);

    const detachOpen = registry.register('conn-1', openCell);
    const detachDeciding = registry.register('conn-1', decidingCell);
    const detachMulti = registry.register('conn-1', multiStage);
    registry.register('conn-2', otherConnCell);
    expect(registry.activeCount('conn-1')).toBe(3);

    const revokedCount = registry.revoke('conn-1');
    expect(revokedCount).toBe(2); // openCell + stage 1 of multiStage
    expect(readDecisionWord(openCell).state).toBe('REVOKED');
    expect(readDecisionWord(decidingCell).state).toBe('DECIDING');
    expect(readDecisionWord(multiStage.stages[0]!.cell).state).toBe('DECIDING');
    expect(readDecisionWord(multiStage.stages[1]!.cell).state).toBe('REVOKED');
    expect(readDecisionWord(otherConnCell).state).toBe('OPEN');

    detachOpen();
    expect(registry.activeCount('conn-1')).toBe(2);
    detachDeciding();
    detachMulti();
    expect(registry.activeCount('conn-1')).toBe(0);
    expect(registry.activeCount('conn-2')).toBe(1);
  });

  it('enforces W8 host isolation, real-exit reattach gate, reattach failure, and once-only late ACK settlement', async () => {
    let exited = false;
    const exitDeferred = Promise.withResolvers<void>();
    const reconciler = new CoreWriteC1Reconciler({
      listPossiblyDeliveredCommandIds: () => ['14'],
      getHostIncarnation: () => 'host-0:inc-1',
      isHostExited: () => exited,
      awaitHostExit: () => exitDeferred.promise,
      hostIndexForDatabase: (db) => (db === 'core:/tmp/core.sqlite' ? 0 : undefined),
    });

    const originalKey: CoreWriteOriginalKey = {
      kind: 'host-desired-object',
      scope: 'host-1',
      key: 'obj-1',
    };

    const isolation = reconciler.isolateHost(0, 'lost-reply');
    expect(isolation.hostIncarnation).toBe('host-0:inc-1');
    expect(reconciler.isHostIsolated(0)).toBe(true);

    // Cannot reattach before observing real worker exit.
    expect(() => reconciler.markHostReattached(0, 'host-0:inc-1')).toThrow(/real worker exit/);

    // With no receipt and no ended attempt, isolation alone proves nothing.
    expect(
      await reconciler.readbackByOriginalKey({
        databaseKey: 'core:/tmp/core.sqlite',
        originalKey,
        inputDigest: 'sha256:abc',
      })
    ).toEqual({
      kind: 'still-unknown',
      originalKey,
      reason: 'attempt-running',
    });

    // Mark reattach failed -> returns still-unknown('reattach-failed') and keeps host isolated.
    reconciler.markHostReattachFailed(0);
    expect(reconciler.isReattachFailed(0)).toBe(true);
    expect(
      await reconciler.readbackByOriginalKey({
        databaseKey: 'core:/tmp/core.sqlite',
        originalKey,
        inputDigest: 'sha256:abc',
      })
    ).toEqual({
      kind: 'still-unknown',
      originalKey,
      reason: 'reattach-failed',
    });

    // After real exit, reattach succeeds and lifts isolation.
    exited = true;
    exitDeferred.resolve();
    await reconciler.awaitWorkerExit('host-0:inc-1');
    reconciler.markHostReattached(0, 'host-0:inc-1');
    expect(reconciler.isHostIsolated(0)).toBe(false);

    // Late ACK deduplicates strictly once.
    const ack: CommandFinalAck = {
      hostIncarnation: 'host-0:inc-1',
      commandId: 14,
      operation: 'core-journal',
      originalKey,
      decisionState: 'COMMITTED',
      observedAtMs: nowMonotonicMs(),
      stages: [{ stage: 'outer-core-sql', disposition: 'committed', originalKey }],
      productWritten: true,
      auditWritten: false,
    };
    expect(reconciler.settleLateAckOnce(ack)).toBe(true);
    expect(reconciler.settleLateAckOnce(ack)).toBe(false);
  });

  it('enforces F258 outcome classification strictly on classifyControlStoreWorkerFailure', () => {
    const originalKey: CoreWriteOriginalKey = {
      kind: 'receipt',
      scope: 'core:/tmp/core.sqlite',
      key: 'req-1',
    };

    // busy without provedNotStartedTemporaryCause is NEVER temporary.
    const busyNoProof = classifyControlStoreWorkerFailure({
      originalKey,
      ack: null,
      error: new ControlStoreWorkerError('busy', 'not-committed'),
    });
    expect(busyNoProof.outcomeClass).toBe('refused');

    // busy WITH explicit provedNotStartedTemporaryCause and null ack IS temporary.
    const busyProved = classifyControlStoreWorkerFailure({
      originalKey,
      ack: null,
      error: new ControlStoreWorkerError('busy', 'not-committed'),
      provedNotStartedTemporaryCause: 'wal-busy-before-start',
    });
    expect(busyProved.outcomeClass).toBe('temporary');

    // commit === 'unknown' is ALWAYS unknown even if a temporary cause is passed.
    const unknownCommit = classifyControlStoreWorkerFailure({
      originalKey,
      ack: null,
      error: new ControlStoreWorkerError('unavailable', 'unknown'),
      provedNotStartedTemporaryCause: 'wal-busy-before-start',
    });
    expect(unknownCommit.outcomeClass).toBe('unknown');

    // An ACK with auditWritten=true can NEVER be downgraded to temporary (F258).
    const auditedRefusalAck: CommandFinalAck = {
      hostIncarnation: 'host-0:inc-1',
      commandId: 9,
      operation: 'core-journal',
      originalKey,
      decisionState: 'NOT_COMMITTED',
      observedAtMs: nowMonotonicMs(),
      stages: [{ stage: 'refusal-audit', disposition: 'committed', originalKey }],
      productWritten: false,
      auditWritten: true,
    };
    const auditedOutcome = classifyControlStoreWorkerFailure({
      originalKey,
      ack: auditedRefusalAck,
      error: new ControlStoreWorkerError('busy', 'not-committed'),
      provedNotStartedTemporaryCause: 'wal-busy-before-start',
    });
    expect(auditedOutcome.outcomeClass).not.toBe('temporary');
  });

  it('A10 + A3 rejects an expired follow-up deadline before posting the journal write', async () => {
    const h = await host();
    const f = journal(h, h.readiness.connectionId);
    const client = getControlStoreWorkerClient();
    const posts: string[] = [];
    const stop = observeCoreWriteEntry((event) => {
      if (event.kind === 'post' && event.databaseKey === f.database)
        posts.push(event.originalKey.key);
    });
    try {
      const { input, options } = f.admission('expired-parent');
      await expect(
        client.coreJournal(f.database, input, {
          ...options,
          deadline: deadlineFromTimeoutMs(0),
        })
      ).rejects.toMatchObject({ code: 'busy', commit: 'not-committed' });
      expect(f.object('expired-parent')).toBeNull();
      expect((await f.submit('live-parent')).ok).toBe(true);
      expect(posts).toContain('live-parent');
      expect(posts).not.toContain('expired-parent');
    } finally {
      stop();
    }
  });

  it('binds resume to the owned pause and revokes the live operation before publication', async () => {
    const h = await host();
    const f = journal(h, h.readiness.connectionId);
    const stale = await f.pause();
    stale();
    const resume = await f.pause();
    try {
      stale();
      expect((await f.submit('wrong-pause', undefined, 150)).ok).toBe(false);
    } finally {
      resume();
    }
    expect((await f.submit('exact-pause')).ok).toBe(true);
    // PauseId and StaleCut also reject caller-supplied tokens at compile time.
    const barrier = h.storage.publicationBarrier;
    const submitClose = h.storage.v2?.submitTargetClose.bind(h.storage.v2);
    if (!barrier || !submitClose)
      throw new Error('Admitted connection has no publication barrier.');
    const live = f.admission('close-live').options.expectedTenure;
    const unrelated = {
      ...live,
      targetId: 'host-other',
      connectionId: randomUUID(),
    };
    barrier.registerActiveConnection(unrelated);
    expect(barrier.isOriginalConnectionCurrent(live)).toBe(true);
    expect(barrier.isOriginalConnectionCurrent(unrelated)).toBe(true);
    const authority = createNanoHostTransportSessionAuthority();
    authority.bindPublicationBarrier?.(barrier);
    const physical = new EventEmitter();
    markNanoHostPhysicalConnection(physical);
    const revoked = (originalOccurrenceKey: string) =>
      barrier
        .diagnostics()
        .filter(
          (item) =>
            item.originalKey === originalOccurrenceKey &&
            item.firstFailedCheck?.startsWith('session_revoked:')
        );
    let publications = 0;
    const closeKey = formatCloseOccurrenceKey({
      form: 'session-close',
      targetId: live.targetId,
      generation: live.connectionGeneration,
      id: live.connectionId,
    });
    expect(
      authority.admit({
        identityId: live.identityId,
        connectionGeneration: live.connectionGeneration,
        connectionId: live.connectionId,
        physicalConnection: physical,
        targetId: live.targetId,
        deploymentId: live.deploymentId,
        onClose: async (result) => {
          publications += 1;
          expect(result.originalOccurrenceKey).toBe(closeKey);
          expect(barrier.isOriginalConnectionCurrent(live)).toBe(false);
          expect(barrier.isOriginalConnectionCurrent(unrelated)).toBe(true);
          expect(revoked(closeKey)).toHaveLength(1);
          const submitted = await submitClose({
            targetId: live.targetId,
            expectedTenure: live,
            deadline: deadlineFromTimeoutMs(5000),
            closeIdentity: {
              entry: 'session-close',
              originalOccurrenceKey: closeKey,
              closedGeneration: live.connectionGeneration,
              observedAuthorityGeneration: result.authoritativeGeneration,
            },
          });
          expect(submitted.ok).toBe(true);
        },
      }).role
    ).toBe('authoritative');
    expect(
      authority.bindSessionTargetTenure?.(physical, {
        targetId: live.targetId,
        deploymentId: live.deploymentId,
        physicalEpoch: live.physicalEpoch,
        receiptStoreId: live.receiptStoreId,
      })?.connectionId
    ).toBe(live.connectionId);
    const client = getControlStoreWorkerClient();
    const { input, options } = f.admission('in-flight');
    expect(options.expectedTenure).toEqual(live);
    const paused = arm((s) => s.pauseWorkerAt('before-deciding-cas', f.target('in-flight')));
    const verify = watchDecision(f.database, 'core-journal');
    const inFlight = client.coreJournalClassified(f.database, input, options);
    let first: Awaited<ReturnType<typeof authority.closePhysicalConnection>>;
    try {
      const attempt = await within(paused.reached);
      expect(attempt.decisionWord.state).toBe('OPEN');
      const closing = authority.closePhysicalConnection(physical);
      expect(barrier.isOriginalConnectionCurrent(live)).toBe(false);
      expect(revoked(closeKey)).toHaveLength(1);
      expect(barrier.isOriginalConnectionCurrent(unrelated)).toBe(true);
      paused.release();
      const { result } = await within(inFlight);
      expect(result.ok).toBe(false);
      expect(result.ack).toMatchObject({ decisionState: 'NOT_COMMITTED' });
      expect(f.object('in-flight')).toBeNull();
      await verify(attempt.commandId);
      first = await closing;
    } finally {
      paused.release();
      paused.disarm();
      await inFlight;
    }
    expect(first.originalOccurrenceKey).toBe(closeKey);
    expect(publications).toBe(1);
    expect(h.target()?.ready).toBe(false);
    const replay = await authority.closePhysicalConnection(physical);
    expect(replay.originalOccurrenceKey).toBe(closeKey);
    expect(publications).toBe(1);
    expect(revoked(closeKey)).toHaveLength(1);
    expect(
      barrier
        .diagnostics()
        .flatMap((item) =>
          item.firstFailedCheck?.startsWith('session_revoked:') ? [item.originalKey] : []
        )
    ).toEqual([closeKey]);
    expect(barrier.isOriginalConnectionCurrent(live)).toBe(false);
    expect(barrier.isOriginalConnectionCurrent(unrelated)).toBe(true);
  });
});
