// openkit-test-platform: posix
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import {
  evaluateHostDeploymentWriterExclusion,
  inspectHostDeploymentWriterExclusion,
  type LiveHostExclusionObserver,
} from './host-exclusion-evidence.js';
import type { HostDeploymentWriterSnapshot } from './host-fence-storage.js';
import { createNanoHostCalls } from './nanohost-calls.js';

const tempRoots: string[] = [];

afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await shutdownCoreStorageClient(root).catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

function baseSnapshot(
  overrides: Partial<HostDeploymentWriterSnapshot> = {}
): HostDeploymentWriterSnapshot {
  return {
    deploymentId: 'dep_m4_excl',
    identities: [],
    targets: [],
    tokens: [],
    epochs: [],
    openSandboxes: [],
    activeParticipants: [],
    retainedVolumes: [],
    ...overrides,
  };
}

describe('host deployment writer exclusion evidence (A-FLT-74 / M1 & M5)', () => {
  it('fails closed with complete=false when the NanoHost store is unreadable', async () => {
    const emptyRoot = mkdtempSync(join(tmpdir(), 'openkit-m4-excl-unreadable-'));
    tempRoots.push(emptyRoot);

    const evidence = await inspectHostDeploymentWriterExclusion({
      dataRoot: emptyRoot,
      deploymentId: 'dep_missing',
      now: () => '2026-12-27T18:20:00.000Z',
    });

    expect(evidence).toEqual({
      deploymentId: 'dep_missing',
      observedAt: '2026-12-27T18:20:00.000Z',
      complete: false,
      unreadableOwners: ['nanohost'],
      allRemoteWritersExcluded: false,
      targets: [],
    });
  });

  it('never counts a disconnected Unreachable Host or active tokens as excluded', () => {
    const snapshot = baseSnapshot({
      identities: [
        {
          identityId: 'nh_a',
          deploymentId: 'dep_m4_excl',
          status: 'active',
          createdAt: '2026-12-27T18:00:00.000Z',
          decommissionedAt: null,
        },
        {
          identityId: 'nh_b',
          deploymentId: 'dep_m4_excl',
          status: 'active',
          createdAt: '2026-12-27T18:00:00.000Z',
          decommissionedAt: null,
        },
      ],
      targets: [
        {
          targetId: 'nh_a',
          deploymentId: 'dep_m4_excl',
          identityId: 'nh_a',
          lifecycleState: 'Unreachable',
          connectionGeneration: 3,
          ready: false,
          physicalEpoch: 'epoch_a_3',
          receiptStoreId: 'store_a',
          observedAt: '2026-12-27T18:10:00.000Z',
        },
        {
          targetId: 'nh_b',
          deploymentId: 'dep_m4_excl',
          identityId: 'nh_b',
          lifecycleState: 'Fenced',
          connectionGeneration: 2,
          ready: false,
          physicalEpoch: 'epoch_b_2',
          receiptStoreId: 'store_b',
          observedAt: '2026-12-27T18:12:00.000Z',
        },
      ],
      tokens: [
        {
          tokenId: 'tok_a_1',
          ownerNanoHostIdentityId: 'nh_a',
          deploymentId: 'dep_m4_excl',
          status: 'active',
          expiresAt: '2027-01-01T00:00:00.000Z',
          revokedAt: null,
          lastUsedAt: '2026-12-27T18:09:00.000Z',
        },
        {
          tokenId: 'tok_b_1',
          ownerNanoHostIdentityId: 'nh_b',
          deploymentId: 'dep_m4_excl',
          status: 'revoked',
          expiresAt: '2027-01-01T00:00:00.000Z',
          revokedAt: '2026-12-27T18:12:00.000Z',
          lastUsedAt: null,
        },
      ],
    });

    const result = evaluateHostDeploymentWriterExclusion(snapshot, {
      observedAt: '2026-12-27T18:20:00.000Z',
    });

    expect(result.complete).toBe(true);
    expect(result.allRemoteWritersExcluded).toBe(false);
    expect(result.targets).toHaveLength(2);
    expect(result.targets[0]).toMatchObject({
      targetId: 'nh_a',
      lifecycleState: 'Unreachable',
      physicalEpoch: 'epoch_a_3',
      exclusion: 'unproved_disconnected',
      blockingReasons: ['host_disconnected_not_fenced', 'usable_transport_tokens_present'],
    });
    expect(result.targets[1]).toMatchObject({
      targetId: 'nh_b',
      lifecycleState: 'Fenced',
      physicalEpoch: 'epoch_b_2',
      exclusion: 'excluded_fenced',
      blockingReasons: [],
    });
  });

  it('marks a fenced target unproved_unknown if open Sandboxes, active participants, held Volumes, or recent contact remain', () => {
    const calls = createNanoHostCalls();
    calls.record('tok_busy_revoked');
    const liveObserver: LiveHostExclusionObserver = {
      sessionAuthority: {
        authoritativeConnection: () => null,
      },
      calls,
    };

    const snapshot = baseSnapshot({
      identities: [
        {
          identityId: 'nh_fenced_busy',
          deploymentId: 'dep_m4_excl',
          status: 'decommissioned',
          createdAt: '2026-12-27T18:00:00.000Z',
          decommissionedAt: '2026-12-27T18:15:00.000Z',
        },
      ],
      targets: [
        {
          targetId: 'nh_fenced_busy',
          deploymentId: 'dep_m4_excl',
          identityId: 'nh_fenced_busy',
          lifecycleState: 'Fenced',
          connectionGeneration: 4,
          ready: false,
          physicalEpoch: 'epoch_busy_4',
          receiptStoreId: 'store_busy',
          observedAt: '2026-12-27T18:15:00.000Z',
        },
      ],
      tokens: [
        {
          tokenId: 'tok_busy_revoked',
          ownerNanoHostIdentityId: 'nh_fenced_busy',
          deploymentId: 'dep_m4_excl',
          status: 'revoked',
          expiresAt: '2027-01-01T00:00:00.000Z',
          revokedAt: '2026-12-27T18:15:00.000Z',
          lastUsedAt: '2026-12-27T18:14:00.000Z',
        },
      ],
      openSandboxes: [
        {
          sandboxRuntimeId: 'sbx_lingering',
          runtimeTargetId: 'nh_fenced_busy',
          originPhysicalEpoch: 'epoch_busy_4',
          lifecycleState: 'closing',
          cleanupState: 'pending',
          membershipRevision: 1,
          stopRequestId: 'stop_req_1',
        },
      ],
      activeParticipants: [
        {
          participantId: 'sp_1',
          sandboxIncarnation: 'sbx_lingering',
          runtimeTargetId: 'nh_fenced_busy',
          workspaceId: 'ws_1',
          threadId: 'thr_1',
          turnId: 'turn_1',
          attemptId: 'att_1',
          storageRef: 'wsb_1',
          attachmentGeneration: 1,
          state: 'closing',
        },
      ],
      retainedVolumes: [
        {
          storageRef: 'wsb_1',
          runtimeTargetId: 'nh_fenced_busy',
          workspaceId: 'ws_1',
          state: 'attached',
          attachmentGeneration: 1,
          currentSandboxBindingRef: 'sbind_1',
          hostStoreId: 'store_busy',
          writerHold: true,
        },
      ],
    });

    const result = evaluateHostDeploymentWriterExclusion(snapshot, {
      observedAt: '2026-12-27T18:20:00.000Z',
      liveObserver,
    });

    expect(result.allRemoteWritersExcluded).toBe(false);
    expect(result.targets[0]).toMatchObject({
      targetId: 'nh_fenced_busy',
      exclusion: 'unproved_unknown',
      recentContact: true,
      blockingReasons: [
        'active_participants_present',
        'attached_or_held_volumes_present',
        'open_sandboxes_present',
        'recent_host_contact',
      ],
    });
  });

  it('keeps a clean local fence distinct from deployment-wide exclusion', () => {
    const liveObserver: LiveHostExclusionObserver = {
      sessionAuthority: {
        authoritativeConnection: () => null,
      },
      calls: {
        of: () => ({ lastAt: null, isRecent: false }),
        hasListened: () => true,
      },
    };

    const snapshot = baseSnapshot({
      identities: [
        {
          identityId: 'nh_clean_1',
          deploymentId: 'dep_m4_excl',
          status: 'decommissioned',
          createdAt: '2026-12-27T17:00:00.000Z',
          decommissionedAt: '2026-12-27T18:00:00.000Z',
        },
      ],
      targets: [
        {
          targetId: 'nh_clean_1',
          deploymentId: 'dep_m4_excl',
          identityId: 'nh_clean_1',
          lifecycleState: 'Fenced',
          connectionGeneration: 5,
          ready: false,
          physicalEpoch: 'epoch_5',
          receiptStoreId: 'store_1',
          observedAt: '2026-12-27T18:00:00.000Z',
        },
      ],
      tokens: [
        {
          tokenId: 'tok_revoked',
          ownerNanoHostIdentityId: 'nh_clean_1',
          deploymentId: 'dep_m4_excl',
          status: 'revoked',
          expiresAt: '2027-01-01T00:00:00.000Z',
          revokedAt: '2026-12-27T18:00:00.000Z',
          lastUsedAt: null,
        },
      ],
      epochs: [
        {
          deploymentId: 'dep_m4_excl',
          runtimeTargetId: 'nh_clean_1',
          physicalEpoch: 'epoch_5',
          closedUpToGeneration: 5,
          fencedByEpoch: null,
          fenceProofRef: 'fence_1',
        },
      ],
      retainedVolumes: [
        {
          storageRef: 'wsb_idle',
          runtimeTargetId: 'nh_clean_1',
          workspaceId: 'ws_1',
          state: 'idle',
          attachmentGeneration: 1,
          currentSandboxBindingRef: null,
          hostStoreId: 'store_1',
          writerHold: false,
        },
      ],
    });

    const result = evaluateHostDeploymentWriterExclusion(snapshot, {
      observedAt: '2026-12-27T18:20:00.000Z',
      liveObserver,
    });

    expect(result.complete).toBe(true);
    expect(result.allRemoteWritersExcluded).toBe(false);
    expect(result.targets[0]).toMatchObject({
      targetId: 'nh_clean_1',
      exclusion: 'excluded_fenced',
      recentContact: false,
      blockingReasons: [],
    });
  });
});

it('cannot exclude former remote writers from an empty local inventory', () => {
  const result = evaluateHostDeploymentWriterExclusion(baseSnapshot(), {
    observedAt: '2026-12-27T18:20:00.000Z',
  });
  expect(result.complete).toBe(true);
  expect(result.targets).toEqual([]);
  expect(result.allRemoteWritersExcluded).toBe(false);
});

it('does not infer a physical fence from a decommissioned identity with no target', () => {
  const observedAt = '2026-12-27T18:20:00.000Z';
  const result = evaluateHostDeploymentWriterExclusion(
    baseSnapshot({
      identities: [
        {
          identityId: 'former',
          deploymentId: 'dep_m4_excl',
          status: 'decommissioned',
          createdAt: '2026-12-27T17:00:00.000Z',
          decommissionedAt: observedAt,
        },
      ],
    }),
    { observedAt }
  );
  expect(result.targets[0]?.exclusion).toBe('unproved_disconnected');
  expect(result.allRemoteWritersExcluded).toBe(false);
});
