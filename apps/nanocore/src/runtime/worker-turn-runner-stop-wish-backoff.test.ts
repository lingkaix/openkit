// openkit-test-platform: posix
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import * as vaultStopWishes from '../vault/vault-stop-wishes.js';
import * as vaultStorage from '../vault/vault-storage.js';
import * as executionStorage from './execution-turn-storage-ops.js';
import type { WorkerHarnessBroker } from './worker-harness-broker.js';
import { createWorkerTurnRunner } from './worker-turn-runner.js';

/*
 * Backoff and wake proofs for the durable emergency stop-wish watcher loop (A-VLT-13).
 * Verifies that after any synchronous wait ends, the watcher backs off up to ~60s instead of
 * polling every 250ms, while Sandbox release and Host reconnect still trigger a pass at once.
 */

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function createMinimalRunner(options: {
  readonly readCurrentReadiness: () => unknown;
  readonly waitForSessionReady: (signal?: AbortSignal) => Promise<void>;
}) {
  const shutdown = new AbortController();
  const runner = createWorkerTurnRunner({
    dataRoot: '/tmp/nonexistent-stop-wish-backoff-test',
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    hosts: {
      readCurrentReadiness: options.readCurrentReadiness,
      watchEpochEnd: () => () => {},
      objectExchange: {
        waitForSessionReady: options.waitForSessionReady,
        startSandboxObject: vi.fn(),
        stopSandboxObject: vi.fn(),
      },
    } as unknown as HostsCoreModule,
    gateway: {} as GatewayModule,
    runtimeConfig: {
      current: () => ({ openKitConfig: {}, agentManifests: [] }),
    } as unknown as RuntimeConfigManager,
    runtimeEffects: {
      inspectImage: vi.fn(),
      inspectStorage: vi.fn(),
    },
    broker: {
      unregisterWorkerSession: vi.fn(),
      unregisterHarness: vi.fn(),
    } as unknown as WorkerHarnessBroker,
    vault: {} as never,
    shutdown: shutdown.signal,
  });
  return { runner, shutdown };
}

/** The owner of recorded ends. It gets each launch with an end to record, and says whether it recorded it. */
function recordEnds(record: () => boolean) {
  return vi
    .spyOn(vaultStopWishes, 'settleProvedStopWishesOffMain')
    .mockImplementation(async (_dataRoot, input) => {
      const ended = input.openUses.filter(
        ({ useId, launchId }) =>
          launchId !== null &&
          !input.openSandboxLaunches.has(launchId) &&
          !input.activeStopWaits.has(launchId) &&
          input.provedEnds.has(useId)
      );
      const launchIds = ended.map(({ launchId }) => launchId!);
      const isRecorded = launchIds.length > 0 && record();
      return {
        settledLaunchIds: isRecorded ? launchIds : [],
        retryPendingLaunchIds: isRecorded ? [] : launchIds,
      };
    });
}

describe('stop-wish watcher backoff and immediate wake', () => {
  it('backs off up to ~60s when a Sandbox stays open and wakes immediately on releaseSandboxes or Host reconnect', async () => {
    vi.useFakeTimers();
    const launchId = allocateEntityId('launch');
    const workspaceId = allocateEntityId('ws');
    const referenceId = allocateEntityId('vault');
    const useRecord = {
      useId: 'vuse_stop_wish_backoff_1',
      ownerScope: 'workspace' as const,
      workspaceId,
      vaultReferenceId: referenceId,
      materialVersion: 1,
      resolvingPath: 'grant' as const,
      grantId: allocateEntityId('grant'),
      launchId,
      capabilityCallId: null,
      outcome: 'succeeded' as const,
      failureCode: null,
      auditEventId: null,
      usedAt: new Date().toISOString(),
      stopRequestedAt: new Date().toISOString(),
    };

    const listWishes = vi
      .spyOn(vaultStorage, 'listOpenStopRequestedUsesOffMain')
      .mockResolvedValue({ uses: [useRecord], unread: [] });
    vi.spyOn(executionStorage, 'listOpenExecutionSandboxesOffMain').mockResolvedValue([
      {
        sandboxRuntimeId: allocateEntityId('sbxi'),
        runtimeTargetId: 'target-1',
        workspaceId,
        launchId,
        members: [{ workspaceId, launchId, threadId: 'th_1', turnId: 'tu_1' }],
        historicalLaunchIds: [],
      },
    ] as never);
    vi.spyOn(executionStorage, 'listOpenWorkerAttemptsOffMain').mockResolvedValue([]);
    vi.spyOn(executionStorage, 'listUnfinishedWorkerTurnsOffMain').mockResolvedValue({
      turns: [],
      damaged: [],
    });

    let hostOnline = true;
    const hostReady = { resolve: null as (() => void) | null };
    const { runner, shutdown } = createMinimalRunner({
      readCurrentReadiness: () => (hostOnline ? { targetId: 'target-1' } : null),
      waitForSessionReady: () =>
        hostOnline
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              hostReady.resolve = resolve;
            }),
    });

    // Seed the watcher via stopWorkersOf with Host offline so stopWorkersOf returns immediately as unproved
    // and arms ensureStopWishHostWatcher(), then bring Host online for the 120s backoff measurement.
    hostOnline = false;
    const outcomes = await runner.stopWorkersOf([launchId]);
    expect(outcomes.get(launchId)).toBe('unproved');

    // Reconnect Host -> watcher wakes immediately without waiting for any timer.
    const callsBeforeReconnect = listWishes.mock.calls.length;
    hostOnline = true;
    hostReady.resolve?.();
    await vi.advanceTimersByTimeAsync(50);
    expect(listWishes.mock.calls.length).toBeGreaterThan(callsBeforeReconnect);

    // Advance 120 seconds while Sandbox stays open: with 1s->2s->4s->8s->16s->32s->60s backoff
    // there must be at most 10 passes (not ~480 passes from a flat 250ms loop).
    const callsAtStartOfBackoff = listWishes.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    const passesInTwoMinutes = listWishes.mock.calls.length - callsAtStartOfBackoff;
    expect(passesInTwoMinutes).toBeGreaterThanOrEqual(4);
    expect(passesInTwoMinutes).toBeLessThanOrEqual(10);

    // Now we are in the ~60s pause; calling releaseSandboxes() must wake a pass immediately (< 100ms).
    const callsBeforeWake = listWishes.mock.calls.length;
    runner.releaseSandboxes();
    await vi.advanceTimersByTimeAsync(100);
    expect(listWishes.mock.calls.length).toBeGreaterThan(callsBeforeWake);

    shutdown.abort();
    await vi.advanceTimersByTimeAsync(100);
  });

  it('catches failing open-Sandbox reads without unhandledRejection and logs repeated failures once', async () => {
    vi.useFakeTimers();
    const launchId = allocateEntityId('launch');
    const workspaceId = allocateEntityId('ws');
    const referenceId = allocateEntityId('vault');
    const useRecord = {
      useId: 'vuse_stop_wish_unhandled_1',
      ownerScope: 'workspace' as const,
      workspaceId,
      vaultReferenceId: referenceId,
      materialVersion: 1,
      resolvingPath: 'grant' as const,
      grantId: allocateEntityId('grant'),
      launchId,
      capabilityCallId: null,
      outcome: 'succeeded' as const,
      failureCode: null,
      auditEventId: null,
      usedAt: new Date().toISOString(),
      stopRequestedAt: new Date().toISOString(),
    };
    const sandbox = {
      sandboxRuntimeId: allocateEntityId('sbxi'),
      runtimeTargetId: 'target-1',
      workspaceId,
      launchId,
      members: [{ workspaceId, launchId, threadId: 'th_1', turnId: 'tu_1' }],
      historicalLaunchIds: [],
    };

    vi.spyOn(vaultStorage, 'listOpenStopRequestedUsesOffMain').mockResolvedValue({
      uses: [useRecord],
      unread: [],
    });
    let failSandboxReads = false;
    let failedReads = 0;
    vi.spyOn(executionStorage, 'listOpenExecutionSandboxesOffMain').mockImplementation(async () => {
      if (failSandboxReads) {
        failedReads += 1;
        throw new Error('Sandbox store temporarily locked');
      }
      return [sandbox] as never;
    });
    vi.spyOn(executionStorage, 'listOpenWorkerAttemptsOffMain').mockResolvedValue([]);
    vi.spyOn(executionStorage, 'listUnfinishedWorkerTurnsOffMain').mockResolvedValue({
      turns: [],
      damaged: [],
    });

    const stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      let hostOnline = false;
      const hostReady = { resolve: null as (() => void) | null };
      const { runner, shutdown } = createMinimalRunner({
        readCurrentReadiness: () => (hostOnline ? { targetId: 'target-1' } : null),
        waitForSessionReady: () =>
          hostOnline
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                hostReady.resolve = resolve;
              }),
      });
      await runner.stopWorkersOf([launchId]);

      failSandboxReads = true;
      hostOnline = true;
      hostReady.resolve?.();
      await vi.advanceTimersByTimeAsync(10_000);

      expect(failedReads).toBeGreaterThanOrEqual(3);
      expect(unhandled).toEqual([]);
      const syncFailLogs = stderrSpy.mock.calls.filter((args) =>
        args.some((arg) => String(arg).includes('worker.stop_wish_sync_failed'))
      );
      expect(syncFailLogs.length).toBe(1);

      shutdown.abort();
      await vi.advanceTimersByTimeAsync(100);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('records the end of a Worker in the same Core when the first record fails after its Sandbox ended', async () => {
    vi.useFakeTimers();
    const launchId = allocateEntityId('launch');
    const workspaceId = allocateEntityId('ws');
    const referenceId = allocateEntityId('vault');
    const useRecord = {
      useId: 'vuse_stop_wish_clear_retry_1',
      ownerScope: 'workspace' as const,
      workspaceId,
      vaultReferenceId: referenceId,
      materialVersion: 1,
      resolvingPath: 'grant' as const,
      grantId: allocateEntityId('grant'),
      launchId,
      capabilityCallId: null,
      outcome: 'succeeded' as const,
      failureCode: null,
      auditEventId: null,
      usedAt: new Date().toISOString(),
      stopRequestedAt: new Date().toISOString(),
    };
    const sandbox = {
      sandboxRuntimeId: allocateEntityId('sbxi'),
      runtimeTargetId: 'target-1',
      workspaceId,
      launchId,
      members: [{ workspaceId, launchId, threadId: 'th_1', turnId: 'tu_1' }],
      historicalLaunchIds: [],
    };

    let sandboxOpen = true;
    let wishCleared = false;
    let recordAttempts = 0;

    vi.spyOn(vaultStorage, 'listOpenStopRequestedUsesOffMain').mockImplementation(async () => ({
      uses: wishCleared ? [] : [useRecord],
      unread: [],
    }));
    vi.spyOn(executionStorage, 'listOpenExecutionSandboxesOffMain').mockImplementation(async () =>
      sandboxOpen ? ([sandbox] as never) : ([] as never)
    );
    vi.spyOn(executionStorage, 'readWorkerHolderEndProofsOffMain').mockImplementation(
      async (_root, queries) =>
        sandboxOpen
          ? new Map()
          : new Map(
              queries.map((q) => [
                q.key,
                { proof: 'release' as const, endedAt: new Date().toISOString() },
              ])
            )
    );
    recordEnds(() => {
      recordAttempts += 1;
      wishCleared = recordAttempts > 1;
      return wishCleared;
    });
    vi.spyOn(executionStorage, 'listOpenWorkerAttemptsOffMain').mockResolvedValue([]);
    vi.spyOn(executionStorage, 'listUnfinishedWorkerTurnsOffMain').mockResolvedValue({
      turns: [],
      damaged: [],
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    let hostOnline = false;
    const hostReady = { resolve: null as (() => void) | null };
    const { runner, shutdown } = createMinimalRunner({
      readCurrentReadiness: () => (hostOnline ? { targetId: 'target-1' } : null),
      waitForSessionReady: () =>
        hostOnline
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              hostReady.resolve = resolve;
            }),
    });

    await runner.stopWorkersOf([launchId]);

    // Sandbox closes and Host reconnects; the first record fails, and the next one must follow without a request.
    sandboxOpen = false;
    hostOnline = true;
    hostReady.resolve?.();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(recordAttempts).toBeGreaterThanOrEqual(2);
    expect(wishCleared).toBe(true);

    shutdown.abort();
    await vi.advanceTimersByTimeAsync(100);
  });

  // A transient unread Workspace between Host loss and Host return must retain the known
  // open target, keep the watcher alive, and re-read when the Host returns and the store recovers.
  it('retains known open stop targets across a transient unread Workspace between Host loss and Host return', async () => {
    vi.useFakeTimers();
    const launchId = allocateEntityId('launch');
    const workspaceId = allocateEntityId('ws');
    const referenceId = allocateEntityId('vault');
    const useRecord = {
      useId: 'vuse_stop_wish_unread_offline_1',
      ownerScope: 'workspace' as const,
      workspaceId,
      vaultReferenceId: referenceId,
      materialVersion: 1,
      resolvingPath: 'grant' as const,
      grantId: allocateEntityId('grant'),
      launchId,
      capabilityCallId: null,
      outcome: 'succeeded' as const,
      failureCode: null,
      auditEventId: null,
      usedAt: new Date().toISOString(),
      stopRequestedAt: new Date().toISOString(),
    };
    const sandbox = {
      sandboxRuntimeId: allocateEntityId('sbxi'),
      runtimeTargetId: 'target-1',
      workspaceId,
      launchId,
      members: [{ workspaceId, launchId, threadId: 'th_1', turnId: 'tu_1' }],
      historicalLaunchIds: [],
    };

    let workspaceReadable = true;
    let sandboxOpen = true;
    let wishCleared = false;
    const listWishes = vi
      .spyOn(vaultStorage, 'listOpenStopRequestedUsesOffMain')
      .mockImplementation(async () => {
        if (!workspaceReadable) {
          return {
            uses: [],
            unread: [
              {
                storeKey: `workspace:${workspaceId}`,
                workspaceId,
                error: new Error('Workspace DB transiently unreadable while Host is offline'),
              },
            ],
          };
        }
        return { uses: wishCleared ? [] : [useRecord], unread: [] };
      });
    vi.spyOn(executionStorage, 'listOpenExecutionSandboxesOffMain').mockImplementation(async () =>
      sandboxOpen ? ([sandbox] as never) : ([] as never)
    );
    vi.spyOn(executionStorage, 'readWorkerHolderEndProofsOffMain').mockImplementation(
      async (_root, queries) =>
        sandboxOpen
          ? new Map()
          : new Map(
              queries.map((q) => [
                q.key,
                { proof: 'release' as const, endedAt: new Date().toISOString() },
              ])
            )
    );
    recordEnds(() => {
      wishCleared = true;
      return true;
    });
    vi.spyOn(executionStorage, 'listOpenWorkerAttemptsOffMain').mockResolvedValue([]);
    vi.spyOn(executionStorage, 'listUnfinishedWorkerTurnsOffMain').mockResolvedValue({
      turns: [],
      damaged: [],
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    let hostOnline = false;
    const hostReady = { resolve: null as (() => void) | null };
    const { runner, shutdown } = createMinimalRunner({
      readCurrentReadiness: () => (hostOnline ? { targetId: 'target-1' } : null),
      waitForSessionReady: () =>
        hostOnline
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              hostReady.resolve = resolve;
            }),
    });

    // Host is offline; stopWorkersOf discovers launchId and arms the watcher.
    await runner.stopWorkersOf([launchId]);

    // While Host is still offline, Workspace becomes unreadable and a scan runs (triggered via releaseSandboxes).
    workspaceReadable = false;
    runner.releaseSandboxes();
    await vi.advanceTimersByTimeAsync(1_500);

    // Workspace recovers and Host returns: watcher must still be alive, re-read, and clear once Sandbox ends.
    const callsBeforeReturn = listWishes.mock.calls.length;
    workspaceReadable = true;
    sandboxOpen = false;
    hostOnline = true;
    hostReady.resolve?.();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(listWishes.mock.calls.length).toBeGreaterThan(callsBeforeReturn);
    expect(wishCleared).toBe(true);

    shutdown.abort();
    await vi.advanceTimersByTimeAsync(100);
  });

  // Pending workspace and all-workspaces stop-wish marks retry while Host is offline,
  // persist stop_requested_at as soon as storage recovers, and clear once Host returns and stops the Sandbox.
  it.each(['workspace', 'all-workspaces'] as const)(
    'retries pending %s stop-wish marks while Host is offline and stops/clears once storage and Host recover',
    async (scope) => {
      vi.useFakeTimers();
      const launchId = allocateEntityId('launch');
      const workspaceId = allocateEntityId('ws');
      const referenceId = allocateEntityId('vault');
      const requestedAt = new Date().toISOString();
      const useRecord = {
        useId: `vuse_pending_mark_${scope}`,
        ownerScope: 'workspace' as const,
        workspaceId,
        vaultReferenceId: referenceId,
        materialVersion: 1,
        resolvingPath: 'grant' as const,
        grantId: allocateEntityId('grant'),
        launchId,
        capabilityCallId: null,
        outcome: 'succeeded' as const,
        failureCode: null,
        auditEventId: null,
        usedAt: requestedAt,
        stopRequestedAt: requestedAt,
      };
      const sandbox = {
        sandboxRuntimeId: allocateEntityId('sbxi'),
        runtimeTargetId: 'target-1',
        workspaceId,
        launchId,
        members: [{ workspaceId, launchId, threadId: 'th_1', turnId: 'tu_1' }],
        historicalLaunchIds: [],
      };

      let storageHealthy = false;
      let wishPersisted = false;
      let wishCleared = false;
      let sandboxOpen = true;
      let markCalls = 0;

      vi.spyOn(vaultStorage, 'listVaultHomesOffMain').mockImplementation(async () => {
        if (!storageHealthy) throw new Error('Homes DB transiently unavailable');
        return {
          workspaces: [{ workspaceId, generation: 1, lifecycleState: 'active' }],
          users: [],
        } as never;
      });
      vi.spyOn(vaultStorage, 'markReferenceStopRequestedOffMain').mockImplementation(async () => {
        markCalls += 1;
        if (!storageHealthy) throw new Error('vault_use_records transiently unwritable');
        wishPersisted = true;
        return { markedCount: 1 };
      });
      vi.spyOn(vaultStorage, 'listOpenStopRequestedUsesOffMain').mockImplementation(async () => ({
        uses: wishPersisted && !wishCleared ? [useRecord] : [],
        unread: [],
      }));
      recordEnds(() => {
        wishCleared = true;
        return true;
      });
      vi.spyOn(executionStorage, 'listOpenExecutionSandboxesOffMain').mockImplementation(
        async () => (sandboxOpen ? ([sandbox] as never) : ([] as never))
      );
      vi.spyOn(executionStorage, 'readWorkerHolderEndProofsOffMain').mockImplementation(
        async (_root, queries) =>
          sandboxOpen
            ? new Map()
            : new Map(
                queries.map((q) => [
                  q.key,
                  { proof: 'release' as const, endedAt: new Date().toISOString() },
                ])
              )
      );
      vi.spyOn(executionStorage, 'listOpenWorkerAttemptsOffMain').mockResolvedValue([]);
      vi.spyOn(executionStorage, 'listUnfinishedWorkerTurnsOffMain').mockResolvedValue({
        turns: [],
        damaged: [],
      });
      vi.spyOn(console, 'error').mockImplementation(() => {});

      let hostOnline = false;
      const hostReady = { resolve: null as (() => void) | null };
      const { runner, shutdown } = createMinimalRunner({
        readCurrentReadiness: () => (hostOnline ? { targetId: 'target-1' } : null),
        waitForSessionReady: () =>
          hostOnline
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                hostReady.resolve = resolve;
              }),
      });

      const outcomes = await runner.stopWorkersOf([launchId], {
        pendingMarks: [
          scope === 'workspace'
            ? { ownerScope: 'workspace', workspaceId, referenceId, requestedAt }
            : { ownerScope: 'all-workspaces', referenceId, requestedAt },
        ],
      });
      expect(outcomes.get(launchId)).toBe('unproved');
      expect(wishPersisted).toBe(false);

      // Storage recovers while Host is STILL offline: existing watcher must backfill stop_requested_at.
      storageHealthy = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(markCalls).toBeGreaterThanOrEqual(1);
      expect(wishPersisted).toBe(true);
      expect(wishCleared).toBe(false);

      // Host returns and Sandbox stops: watcher clears the stored wish automatically.
      sandboxOpen = false;
      hostOnline = true;
      hostReady.resolve?.();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(wishCleared).toBe(true);

      shutdown.abort();
      await vi.advanceTimersByTimeAsync(100);
    }
  );
});
