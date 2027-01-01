// openkit-test-platform: posix
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import * as vaultStorage from '../vault/vault-storage.js';
import * as executionStorage from './execution-turn-storage-ops.js';
import type { WorkerHarnessBroker } from './worker-harness-broker.js';
import { canReleaseCredentialHolder, createWorkerTurnRunner } from './worker-turn-runner.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('credential holder release fails closed on incomplete observation', () => {
  it('canReleaseCredentialHolder fails closed when observation is incomplete, sandboxes unreadable, or holder still open', () => {
    expect(canReleaseCredentialHolder(false, true, new Set(), 'launch_1')).toBe(false);
    expect(canReleaseCredentialHolder(true, false, new Set(), 'launch_1')).toBe(false);
    expect(canReleaseCredentialHolder(true, true, new Set(['launch_1']), 'launch_1')).toBe(false);
    expect(canReleaseCredentialHolder(true, true, new Set(['launch_other']), 'launch_1')).toBe(
      true
    );
  });

  it.each([
    ['exact launch', true],
    ['no proof', false],
    ['both places', true],
    ['one place missing', false],
  ] as const)('checks physical stop proof despite unread stores (%s)', async (scenario, proved) => {
    vi.useFakeTimers();
    const launchId = allocateEntityId('launch');
    const shutdown = new AbortController();

    // Simulate an unreadable Vault store: uses is empty and unread is non-empty!
    vi.spyOn(vaultStorage, 'listOpenStopRequestedUsesOffMain').mockResolvedValue({
      uses: [],
      unread: [
        {
          storeKey: 'workspace:ws_unreadable',
          workspaceId: 'ws_unreadable',
          error: new Error('unreadable'),
        },
      ],
    });
    vi.spyOn(executionStorage, 'listOpenExecutionSandboxesOffMain').mockResolvedValue([]);
    vi.spyOn(executionStorage, 'listOpenWorkerAttemptsOffMain').mockResolvedValue([]);
    vi.spyOn(executionStorage, 'listUnfinishedWorkerTurnsOffMain').mockResolvedValue({
      turns: [],
      damaged: [],
    });
    const knownPlaces =
      scenario === 'both places' || scenario === 'one place missing'
        ? ['first', 'second'].map((key) => ({
            key,
            launchId,
            hostId: 'host',
            receiptStoreId: 'store',
            physicalEpoch: 'epoch',
            sandboxIncarnationId: key,
          }))
        : [];
    const readEnds = vi
      .spyOn(executionStorage, 'readWorkerHolderEndProofsOffMain')
      .mockImplementation(
        async (_root, queries) =>
          new Map(
            queries
              .filter(
                (q) =>
                  q.launchId === launchId &&
                  scenario !== 'no proof' &&
                  (scenario !== 'one place missing' || q.key !== 'second')
              )
              .map(({ key }) => [
                key,
                { proof: 'release' as const, endedAt: new Date().toISOString() },
              ])
          )
      );

    let hostOnline = true;
    const runner = holderRunner(shutdown, () => hostOnline);

    try {
      let settled = false;
      const outcomePromise = runner.stopWorkersOf([launchId], { knownPlaces }).then((result) => {
        settled = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(1_000);
      const expected: executionStorage.WorkerHolderEndProofQuery[] = knownPlaces.length
        ? knownPlaces
        : [{ key: launchId, launchId }];
      expect(readEnds.mock.calls.map(([, queries]) => queries)).toContainEqual(
        expect.arrayContaining(expected)
      );
      expect(settled).toBe(proved);
      hostOnline = false;
      await vi.advanceTimersByTimeAsync(500);
      const outcomes = await outcomePromise;
      expect(outcomes.get(launchId)).toBe(proved ? 'proved' : 'unproved');
    } finally {
      shutdown.abort();
      await vi.advanceTimersByTimeAsync(100);
    }
  });
});

function holderRunner(shutdown: AbortController, hostOnline: () => boolean) {
  return createWorkerTurnRunner({
    dataRoot: '/tmp/nonexistent-incomplete-holder-test',
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    hosts: {
      readCurrentReadiness: () => (hostOnline() ? { targetId: 'target-1' } : null),
      watchEpochEnd: () => () => {},
      objectExchange: {
        waitForSessionReady: (signal: AbortSignal) =>
          hostOnline()
            ? Promise.resolve()
            : new Promise<void>((_resolve, reject) => {
                signal.throwIfAborted();
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
              }),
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
}
