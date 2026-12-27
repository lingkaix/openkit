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
    expect(
      canReleaseCredentialHolder(
        {
          complete: false,
          openSandboxesReadable: true,
          openWithValueLaunchIds: new Set(),
        },
        'launch_1'
      )
    ).toBe(false);
    expect(
      canReleaseCredentialHolder(
        {
          complete: true,
          openSandboxesReadable: false,
          openWithValueLaunchIds: new Set(),
        },
        'launch_1'
      )
    ).toBe(false);
    expect(
      canReleaseCredentialHolder(
        {
          complete: true,
          openSandboxesReadable: true,
          openWithValueLaunchIds: new Set(['launch_1']),
        },
        'launch_1'
      )
    ).toBe(false);
    expect(
      canReleaseCredentialHolder(
        {
          complete: true,
          openSandboxesReadable: true,
          openWithValueLaunchIds: new Set(['launch_other']),
        },
        'launch_1'
      )
    ).toBe(true);
  });

  it('never marks a credential holder proved when stop-wish observation has unread stores', async () => {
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
    vi.spyOn(executionStorage, 'readWorkerHolderEndProofsOffMain').mockResolvedValue(
      new Map([
        [
          launchId,
          {
            proof: 'release' as const,
            endedAt: new Date().toISOString(),
          },
        ],
      ])
    );

    let hostOnline = true;
    const runner = createWorkerTurnRunner({
      dataRoot: '/tmp/nonexistent-incomplete-holder-test',
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      hosts: {
        readCurrentReadiness: () => (hostOnline ? { targetId: 'target-1' } : null),
        watchEpochEnd: () => () => {},
        objectExchange: {
          waitForSessionReady: () => (hostOnline ? Promise.resolve() : new Promise(() => {})),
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

    let settled = false;
    const outcomePromise = runner.stopWorkersOf([launchId]).then((result) => {
      settled = true;
      return result;
    });
    // While unread stores persist and Host stays online, stopWorkersOf MUST NOT resolve as proved.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(false);

    // Once the Host disconnects, stopWorkersOf exits and returns 'unproved' (never 'proved').
    hostOnline = false;
    await vi.advanceTimersByTimeAsync(500);
    const outcomes = await outcomePromise;
    expect(outcomes.get(launchId)).toBe('unproved');

    shutdown.abort();
    await vi.advanceTimersByTimeAsync(100);
  });
});
