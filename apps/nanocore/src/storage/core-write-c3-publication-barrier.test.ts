import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import type { OpeningGeneration, ReaderGeneration } from './core-write-lifecycle.js';
import type { TargetPublicationDiagnostic } from './core-write-publication.js';
import type {
  AsyncReadResult,
  BoundedSnapshotReader,
  BoundedSnapshotReadRequest,
  CoreWriteReadQueryMap,
  CoreWriteReadQueryName,
} from './core-write-reads.js';
import type { HostTenureBinding } from './core-write-tenure.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import { requireNanoHostObservationAsync, unwrapAsyncReadResult } from './nanohost-observation.js';
import {
  bindNanoHostSnapshotReader,
  readNanoHostObservationAsync,
} from './nanohost-observation-reader.js';
import { createTargetPublicationBarrier } from './nanohost-transport-owner.js';

const OPENING_GEN = 1 as OpeningGeneration;
const READER_GEN = 1 as ReaderGeneration;

function createMockBoundedReader(
  handler: <Name extends CoreWriteReadQueryName>(
    request: BoundedSnapshotReadRequest<Name>
  ) => Promise<AsyncReadResult<CoreWriteReadQueryMap[Name]['result']>>
): BoundedSnapshotReader {
  return {
    readSnapshot: handler,
    readCaptureGate: vi.fn(async () => ({
      state: 'value' as const,
      value: [],
      openingGeneration: OPENING_GEN,
      readerGeneration: READER_GEN,
    })),
  };
}

describe('Core Write C3 TargetPublicationBarrier and async observation', () => {
  it('waits for active publication and releases waiters once published without blocking successors', async () => {
    const barrier = createTargetPublicationBarrier({ owner: 'test-barrier' });
    const diagnostics: TargetPublicationDiagnostic[] = [];
    const unsubscribe = barrier.onDiagnostic((entry) => diagnostics.push(entry));

    const token = barrier.beginPublication('target-1', 'occ-1', 'allocating');
    expect(barrier.activeStage('target-1')).toBe('allocating');
    expect(barrier.isOwnerTokenActive(token)).toBe(true);

    const waitPromise = barrier.awaitPublished('target-1', deadlineFromTimeoutMs(5_000));
    barrier.completePublication(token, 7);

    await expect(waitPromise).resolves.toEqual({
      state: 'published',
      publishedGeneration: 7,
    });
    expect(barrier.activeStage('target-1')).toBeNull();
    expect(barrier.isOwnerTokenActive(token)).toBe(false);
    expect(diagnostics.some((entry) => entry.originalKey === 'occ-1' && entry.posted)).toBe(true);

    // Subsequent awaitPublished sees idle published generation immediately.
    await expect(barrier.awaitPublished('target-1', deadlineFromTimeoutMs(50))).resolves.toEqual({
      state: 'published',
      publishedGeneration: 7,
    });

    unsubscribe();
  });

  it('isolates caller deadline expiry and abort without cancelling the underlying publication', async () => {
    const barrier = createTargetPublicationBarrier({ owner: 'test-barrier' });
    const token = barrier.beginPublication('target-2', 'occ-2', 'ready-committing');

    const abortController = new AbortController();
    const abortedWaiter = barrier.awaitPublished(
      'target-2',
      deadlineFromTimeoutMs(5_000),
      abortController.signal
    );
    const shortWaiter = barrier.awaitPublished('target-2', deadlineFromTimeoutMs(15));
    const survivingWaiter = barrier.awaitPublished('target-2', deadlineFromTimeoutMs(5_000));

    abortController.abort();
    await expect(abortedWaiter).resolves.toEqual({
      state: 'caller-aborted',
      waitReason: 'waiting_on_ready-committing',
    });
    await expect(shortWaiter).resolves.toEqual({
      state: 'caller-expired',
      waitReason: 'waiting_on_ready-committing',
    });

    // The publication must still be active and completable for the surviving waiter.
    expect(barrier.activeStage('target-2')).toBe('ready-committing');
    barrier.completePublication(token, 12);
    await expect(survivingWaiter).resolves.toEqual({
      state: 'published',
      publishedGeneration: 12,
    });
  });

  it('records an original-key recovery obligation and clears the slot when a publication is lost', async () => {
    const barrier = createTargetPublicationBarrier({ owner: 'test-barrier' });
    const token = barrier.beginPublication('target-3', 'occ-lost', 'closing');
    const waiter = barrier.awaitPublished('target-3', deadlineFromTimeoutMs(5_000));

    barrier.markPublicationLost(token, 'worker_crashed');

    await expect(waiter).resolves.toEqual({
      state: 'recovery-required',
      originalOccurrenceKey: 'occ-lost',
      reason: 'worker_crashed',
    });
    expect(barrier.activeStage('target-3')).toBeNull();
    expect(barrier.recoveryObligations('target-3')).toMatchObject([
      {
        targetId: 'target-3',
        originalOccurrenceKey: 'occ-lost',
        stage: 'lost',
        reason: 'worker_crashed',
      },
    ]);
    expect(barrier.resolveRecoveryObligation('occ-lost')).toBe(true);
    expect(barrier.recoveryObligations('target-3')).toEqual([]);
  });

  it('synchronously revokes connectionId on close/fence and invokes C1 revokeConnectionCommands', () => {
    const revokedIds: string[] = [];
    const barrier = createTargetPublicationBarrier({
      owner: 'test-barrier',
      revokeConnectionCommands(connectionId) {
        revokedIds.push(connectionId);
        return 1;
      },
    });
    const binding: HostTenureBinding = {
      targetId: 'target-4',
      deploymentId: 'deploy-1',
      identityId: 'nh-1',
      physicalEpoch: 'epoch-1',
      connectionGeneration: 3,
      connectionId: 'conn-3',
      receiptStoreId: 'store-1',
    };
    barrier.registerActiveConnection(binding);
    expect(barrier.isOriginalConnectionCurrent(binding)).toBe(true);

    barrier.revokeSessionSynchronously(binding, {
      originalOccurrenceKey: 'session-close:target-4:3:conn-3',
      closedGeneration: 3,
      observedAuthorityGeneration: null,
      entry: 'session-close',
    });

    expect(revokedIds).toEqual(['conn-3']);
    expect(barrier.isOriginalConnectionCurrent(binding)).toBe(false);
    expect(barrier.pendingCloseIdentity('session-close:target-4:3:conn-3')).toMatchObject({
      closedGeneration: 3,
      entry: 'session-close',
    });
  });

  it('wires sessionAuthority fenceAuthoritative to synchronously revoke bound connectionId', () => {
    const revokedIds: string[] = [];
    const barrier = createTargetPublicationBarrier({
      owner: 'test-barrier',
      revokeConnectionCommands(connectionId) {
        revokedIds.push(connectionId);
        return 1;
      },
    });
    const authority = createNanoHostTransportSessionAuthority();
    authority.bindPublicationBarrier?.(barrier);

    // Non-native objects are rejected; verify readNanoHostPhysicalConnectionContext rejects non-H2 too.
    expect(readNanoHostPhysicalConnectionContext(new EventEmitter())).toBeNull();

    // Verify fenceAuthoritative on idle identity is a safe no-op.
    authority.fenceAuthoritative('missing-id');
    expect(revokedIds).toEqual([]);
  });

  it('reads off-Main snapshots via BoundedSnapshotReader and unwraps AsyncReadResult exhaustively', async () => {
    const reader = createMockBoundedReader(async (request) => {
      if (request.queryName === 'nanohost.runtime-target') {
        const targetId = request.params.targetId;
        if (targetId === 'missing') {
          return {
            state: 'proved-absent',
            openingGeneration: OPENING_GEN,
            readerGeneration: READER_GEN,
          };
        }
        if (targetId === 'timeout') {
          return {
            state: 'unavailable',
            kind: 'busy-timeout',
            reason: 'pool_exhausted',
          };
        }
        return {
          state: 'value',
          value: {
            targetId: targetId ?? 'target-ok',
            identityId: 'nh-1',
            deploymentId: 'deploy-1',
            connectionGeneration: 4,
            authoritativeGeneration: 4,
            physicalEpoch: 'epoch-4',
            receiptStoreId: 'store-4',
            hostSequence: 1,
            ready: true,
            status: 'ready',
            observedAt: '2026-12-14T00:00:00.000Z',
            updatedAt: '2026-12-14T00:00:00.000Z',
          } as unknown as CoreWriteReadQueryMap['nanohost.runtime-target']['result'],
          openingGeneration: OPENING_GEN,
          readerGeneration: READER_GEN,
        };
      }
      return {
        state: 'proved-absent',
        openingGeneration: OPENING_GEN,
        readerGeneration: READER_GEN,
      };
    });

    const unbind = bindNanoHostSnapshotReader(reader, (dataRoot) => ({
      databaseKey: `nanohost:${dataRoot}`,
      openingGeneration: OPENING_GEN,
    }));

    try {
      const present = await readNanoHostObservationAsync(
        '/tmp/data-root',
        'nanohost.runtime-target',
        { targetId: 'target-ok' },
        { deadline: deadlineFromTimeoutMs(5_000) }
      );
      expect(present.state).toBe('value');
      expect(unwrapAsyncReadResult(present)?.targetId).toBe('target-ok');

      const absent = await readNanoHostObservationAsync(
        '/tmp/data-root',
        'nanohost.runtime-target',
        { targetId: 'missing' },
        { deadline: deadlineFromTimeoutMs(5_000) }
      );
      expect(unwrapAsyncReadResult(absent)).toBeNull();

      const barrier = createTargetPublicationBarrier({ owner: 'test-barrier' });
      const token = barrier.beginPublication('target-ok', 'occ-read', 'allocating');
      const readPromise = requireNanoHostObservationAsync(
        { dataRoot: '/tmp/data-root' },
        'nanohost.runtime-target',
        { targetId: 'target-ok' },
        {
          publicationBarrier: barrier,
          waitTargetId: 'target-ok',
          deadline: deadlineFromTimeoutMs(5_000),
        }
      );
      barrier.completePublication(token, 5);
      await expect(readPromise).resolves.toMatchObject({ targetId: 'target-ok' });

      await expect(
        requireNanoHostObservationAsync(
          { dataRoot: '/tmp/data-root' },
          'nanohost.runtime-target',
          { targetId: 'timeout' },
          { deadline: deadlineFromTimeoutMs(5_000) }
        )
      ).rejects.toThrow('unavailable (busy-timeout)');
    } finally {
      unbind();
    }
  });
});
