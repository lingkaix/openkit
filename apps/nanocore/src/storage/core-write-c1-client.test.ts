// openkit-test-platform: posix
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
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
import type { CaptureGeneration, OpeningGeneration } from './core-write-lifecycle.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import type { TargetPublicationBarrier } from './core-write-ports.js';
import { CoreWriteTestSeamNotBoundError, getCoreWriteTestSeams } from './core-write-test-seams.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import { openCoreDb } from './db.js';
import { nativeProductScope } from './workspace-file-records.js';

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
    const postMessageMatches = clientSource.match(/\.postMessage\(/g) ?? [];
    expect(postMessageMatches).toHaveLength(1);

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

    // C1-owned command id seed forces exact ids 14, 1038, 2^31, and BigInt values.
    for (const id of [14, 1038, 2 ** 31, 42n] as const) {
      const dispose = seams.seedNextCommandId(id);
      try {
        expect(client.allocateCommandId()).toBe(Number(id));
      } finally {
        dispose();
      }
    }

    // C2-owned worker seams fail fast with typed CoreWriteTestSeamNotBoundError(ownerLane='C2') before C2 merges.
    expect(() => seams.pauseWorkerAt('before-deciding-cas')).toThrowError(
      CoreWriteTestSeamNotBoundError
    );
    try {
      seams.pauseWorkerAt('before-deciding-cas');
    } catch (error) {
      expect(error).toBeInstanceOf(CoreWriteTestSeamNotBoundError);
      expect((error as CoreWriteTestSeamNotBoundError).ownerLane).toBe('C2');
      expect((error as CoreWriteTestSeamNotBoundError).seamName).toBe('pauseWorkerAt');
    }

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

    // Readback while worker is alive MUST return still-unknown('worker-alive').
    expect(
      await reconciler.readbackByOriginalKey({
        databaseKey: 'core:/tmp/core.sqlite',
        originalKey,
        inputDigest: 'sha256:abc',
      })
    ).toEqual({
      kind: 'still-unknown',
      originalKey,
      reason: 'worker-alive',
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
      stages: [{ stage: 'outer-core-sql', disposition: 'committed' }],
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
      provedNotStartedTemporaryCause: 'sqlite-busy-lock',
    });
    expect(busyProved.outcomeClass).toBe('temporary');

    // commit === 'unknown' is ALWAYS unknown even if a temporary cause is passed.
    const unknownCommit = classifyControlStoreWorkerFailure({
      originalKey,
      ack: null,
      error: new ControlStoreWorkerError('unavailable', 'unknown'),
      provedNotStartedTemporaryCause: 'sqlite-busy-lock',
    });
    expect(unknownCommit.outcomeClass).toBe('unknown');

    // An ACK with auditWritten=true can NEVER be downgraded to temporary (F258).
    const auditedRefusalAck: CommandFinalAck = {
      hostIncarnation: 'host-0:inc-1',
      commandId: 9,
      operation: 'core-journal',
      originalKey,
      decisionState: 'NOT_COMMITTED',
      stages: [{ stage: 'refusal-audit', disposition: 'committed' }],
      productWritten: false,
      auditWritten: true,
    };
    const auditedOutcome = classifyControlStoreWorkerFailure({
      originalKey,
      ack: auditedRefusalAck,
      error: new ControlStoreWorkerError('busy', 'not-committed'),
      provedNotStartedTemporaryCause: 'sqlite-busy-lock',
    });
    expect(auditedOutcome.outcomeClass).not.toBe('temporary');
  });

  it('enforces exact pauseTokenId and captureGeneration on submitBarrier and wires bindAdmittedNanoHostOwnerV2 on host 0', async () => {
    const dataRoot = makeTempDir('c1-v2-');
    const coreDb = openCoreDb(dataRoot);
    try {
      const scope = nativeProductScope(dataRoot, { kind: 'server' });
      const coreDatabase = `core:${scope.path}`;
      const client = getControlStoreWorkerClient();
      await client.open({
        database: coreDatabase,
        path: scope.path,
        dataRoot,
        create: false,
        initialize: 'core',
        productOwner: scope.owner,
        contentMount: scope.contentMount,
      });

      const paused = await client.submitBarrier({
        commandClass: 'lifecycle-barrier',
        barrierId: 'b-pause-1',
        barrierKind: 'backup-pause',
        hostIndex: 0,
        databaseKey: coreDatabase,
        openingGeneration: 1 as OpeningGeneration,
        deadline: deadlineFromTimeoutMs(5000),
        decisionCell: createCommandDecisionCell(),
        crossPortOrder: { causalLaneKey: coreDatabase, barrierEpoch: 0 },
        rootScope: dataRoot,
        pauseTokenId: 'tok-exact-1',
      });
      expect(paused.ok).toBe(true);

      // Stale pauseTokenId MUST be rejected with generation-mismatch.
      const staleResume = await client.submitBarrier({
        commandClass: 'lifecycle-barrier',
        barrierId: 'b-resume-stale',
        barrierKind: 'backup-resume',
        hostIndex: 0,
        databaseKey: coreDatabase,
        openingGeneration: 1 as OpeningGeneration,
        deadline: deadlineFromTimeoutMs(5000),
        decisionCell: createCommandDecisionCell(),
        crossPortOrder: { causalLaneKey: coreDatabase, barrierEpoch: 0 },
        pauseTokenId: 'tok-wrong',
        reason: 'completed',
      });
      expect(staleResume).toMatchObject({ ok: false, code: 'generation-mismatch' });

      const exactResume = await client.submitBarrier({
        commandClass: 'lifecycle-barrier',
        barrierId: 'b-resume-1',
        barrierKind: 'backup-resume',
        hostIndex: 0,
        databaseKey: coreDatabase,
        openingGeneration: 1 as OpeningGeneration,
        deadline: deadlineFromTimeoutMs(5000),
        decisionCell: createCommandDecisionCell(),
        crossPortOrder: { causalLaneKey: coreDatabase, barrierEpoch: 0 },
        pauseTokenId: 'tok-exact-1',
        reason: 'completed',
      });
      expect(exactResume.ok).toBe(true);

      // Stale capture-cut-release generation MUST be rejected.
      const staleRelease = await client.submitBarrier({
        commandClass: 'lifecycle-barrier',
        barrierId: 'b-cap-stale',
        barrierKind: 'capture-cut-release',
        hostIndex: 0,
        databaseKey: coreDatabase,
        openingGeneration: 1 as OpeningGeneration,
        deadline: deadlineFromTimeoutMs(5000),
        decisionCell: createCommandDecisionCell(),
        crossPortOrder: { causalLaneKey: coreDatabase, barrierEpoch: 0 },
        cutId: 'cut-1',
        captureGeneration: 99 as CaptureGeneration,
        reason: 'completed',
      });
      expect(staleRelease).toMatchObject({ ok: false, code: 'generation-mismatch' });

      // bindAdmittedNanoHostOwnerV2 co-locates Core & NanoHost on host 0 and revokes synchronously before awaiting publication.
      await openAdmittedTestNanoHost(coreDb);
      const callOrder: string[] = [];
      const mockBarrier: TargetPublicationBarrier = {
        beginPublication: vi.fn(() => {
          throw new Error('not used');
        }),
        awaitPublished: vi.fn(async () => {
          callOrder.push('awaitPublished');
          return { state: 'aborted', waitReason: 'test-stop' } as const;
        }),
        revokeSessionSynchronously: vi.fn(() => {
          callOrder.push('revokeSessionSynchronously');
        }),
        inspectPublicationState: vi.fn(() => ({ state: 'idle' as const })),
      };

      const bound = await client.bindAdmittedNanoHostOwnerV2({
        dataRoot,
        publicationBarrier: mockBarrier,
      });
      expect(bound.state).toBe('ready');
      if (bound.state !== 'ready') throw new Error('expected ready');
      expect(bound.value.coreOpening.openingGeneration).toBeGreaterThan(0);
      expect(bound.value.nanoHostOpening.openingGeneration).toBeGreaterThan(0);
      expect(bound.value.publicationBarrier).toBe(mockBarrier);

      // Register a cell on conn-close-1 and confirm submitTargetClose revokes it + hands closeIdentity BEFORE awaiting barrier.
      const inFlightCell = createCommandDecisionCell();
      client.registerConnectionCommand('conn-close-1', inFlightCell);
      const closeRes = await bound.value.submitTargetClose({
        targetId: 'host-1',
        closeIdentity: {
          targetId: 'host-1',
          closedGeneration: 1,
          authoritativeGeneration: 1,
          originalOccurrenceKey: 'occ-close-1',
          reason: 'session-close',
        },
        expectedTenure: {
          deploymentId: 'dep-1',
          targetId: 'host-1',
          identityId: 'host-1',
          physicalEpoch: 'epoch-1',
          receiptStoreId: 'store-1',
          connectionGeneration: 1,
          connectionId: 'conn-close-1',
        },
        deadline: deadlineFromTimeoutMs(5000),
      });
      expect(closeRes.ok).toBe(false);
      expect(callOrder).toEqual(['revokeSessionSynchronously', 'awaitPublished']);
      expect(readDecisionWord(inFlightCell).state).toBe('REVOKED');
    } finally {
      coreDb.sqlite.close();
    }
  });
});
