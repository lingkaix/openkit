import { compareCodeUnits } from '@openkit/protocol';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { nanohostTarget } from '../storage/workspace-target.js';
import {
  type HostDeploymentWriterSnapshot,
  hostFenceStorageOperations,
} from './host-fence-storage.js';
import type { NanoHostCalls } from './nanohost-calls.js';
import type { HostLifecycleState } from './nanohost-lifecycle.js';
import type { NanoHostTransportSessionAuthority } from './nanohost-transport-session.js';

/*
 * Deployment-wide Host and remote-writer exclusion evidence for M1 whole-deployment restore
 * (`A-FLT-74`) and M5 retained-volume writer exclusion.
 *
 * A disconnected Host, an enrolled Host with usable Tokens, an unstopped Sandbox, an active
 * participant, or an unreadable NanoHost store NEVER counts as excluded.
 */

export type RemoteTargetExclusionVerdict =
  | 'excluded_fenced'
  | 'unproved_online'
  | 'unproved_disconnected'
  | 'unproved_unknown';

export interface HostTargetExclusionEvidence {
  readonly targetId: string;
  readonly identityId: string;
  readonly identityStatus: string | null;
  readonly lifecycleState: HostLifecycleState | 'Unregistered';
  readonly connectionGeneration: number;
  readonly physicalEpoch: string | null;
  readonly receiptStoreId: string | null;
  readonly liveConnectionActive: boolean;
  /** True if heard recently, false if silent for the listen window, null when live observer is absent or listen window is incomplete. */
  readonly recentContact: boolean | null;
  readonly activeTokenIds: readonly string[];
  readonly epochs: HostDeploymentWriterSnapshot['epochs'];
  readonly openSandboxes: HostDeploymentWriterSnapshot['openSandboxes'];
  readonly activeParticipants: HostDeploymentWriterSnapshot['activeParticipants'];
  readonly retainedVolumes: HostDeploymentWriterSnapshot['retainedVolumes'];
  readonly exclusion: RemoteTargetExclusionVerdict;
  readonly blockingReasons: readonly string[];
}

export interface HostDeploymentWriterExclusionEvidence {
  readonly deploymentId: string;
  readonly observedAt: string;
  /** False when the NanoHost store could not be read completely. */
  readonly complete: boolean;
  readonly unreadableOwners: readonly string[];
  /** True ONLY when complete, a live or explicit post-capture check confirms zero live/disconnected writers, and every target is `excluded_fenced`. */
  readonly allRemoteWritersExcluded: boolean;
  readonly targets: readonly HostTargetExclusionEvidence[];
}

export interface LiveHostExclusionObserver {
  readonly sessionAuthority: Pick<NanoHostTransportSessionAuthority, 'authoritativeConnection'>;
  readonly calls: Pick<NanoHostCalls, 'of' | 'hasListened'>;
}

/**
 * Pure classification of one deployment's Host writer snapshot into conservative exclusion verdicts.
 *
 * Local records alone cannot prove that a disconnected Host or an active enrollment stopped after
 * capture (`A-FLT-74`). Only a `Fenced` target with zero active tokens, zero open Sandboxes, zero
 * active participants, zero live connection, and no recent contact reaches `excluded_fenced`.
 */
export function evaluateHostDeploymentWriterExclusion(
  snapshot: HostDeploymentWriterSnapshot,
  input: {
    readonly observedAt: string;
    readonly liveObserver?: LiveHostExclusionObserver | undefined;
  }
): HostDeploymentWriterExclusionEvidence {
  const { observedAt, liveObserver } = input;
  const targetByIdentity = new Map(snapshot.targets.map((target) => [target.identityId, target]));
  const identityById = new Map(
    snapshot.identities.map((identity) => [identity.identityId, identity])
  );
  const allIdentityIds = [
    ...new Set([
      ...snapshot.identities.map((identity) => identity.identityId),
      ...snapshot.targets.map((target) => target.identityId),
    ]),
  ].sort(compareCodeUnits);

  const targets: HostTargetExclusionEvidence[] = allIdentityIds.map((identityId) => {
    const identity = identityById.get(identityId) ?? null;
    const target = targetByIdentity.get(identityId) ?? null;
    const targetId = target?.targetId ?? identityId;
    const tokens = snapshot.tokens.filter((token) => token.ownerNanoHostIdentityId === identityId);
    const activeTokenIds = tokens
      .filter((token) => token.status === 'active' || token.status === 'rotated')
      .map((token) => token.tokenId);
    const epochs = snapshot.epochs.filter((epoch) => epoch.runtimeTargetId === targetId);
    const openSandboxes = snapshot.openSandboxes.filter(
      (sandbox) => sandbox.runtimeTargetId === targetId
    );
    const activeParticipants = snapshot.activeParticipants.filter(
      (participant) => participant.runtimeTargetId === targetId
    );
    const retainedVolumes = snapshot.retainedVolumes.filter(
      (volume) => volume.runtimeTargetId === targetId
    );

    const liveConnectionActive = Boolean(
      liveObserver?.sessionAuthority.authoritativeConnection(identityId)
    );
    const callInfo = liveObserver
      ? liveObserver.calls.of(tokens.map((token) => token.tokenId))
      : null;
    const recentContact: boolean | null =
      liveObserver === undefined
        ? null
        : callInfo?.isRecent
          ? true
          : liveObserver.calls.hasListened()
            ? false
            : null;

    const blockingReasons: string[] = [];
    if (liveConnectionActive) blockingReasons.push('live_connection_active');
    if (recentContact === true) blockingReasons.push('recent_host_contact');
    if (activeTokenIds.length > 0) blockingReasons.push('usable_transport_tokens_present');
    if (openSandboxes.length > 0) blockingReasons.push('open_sandboxes_present');
    if (activeParticipants.length > 0) blockingReasons.push('active_participants_present');
    if (retainedVolumes.some((volume) => volume.writerHold || volume.state === 'attached')) {
      blockingReasons.push('attached_or_held_volumes_present');
    }

    const lifecycleState: HostLifecycleState | 'Unregistered' =
      target?.lifecycleState ?? 'Unregistered';
    let exclusion: RemoteTargetExclusionVerdict;
    if (lifecycleState === 'Online' || liveConnectionActive) {
      blockingReasons.push('host_online');
      exclusion = 'unproved_online';
    } else if (lifecycleState === 'Unreachable') {
      blockingReasons.push('host_disconnected_not_fenced');
      exclusion = 'unproved_disconnected';
    } else if (lifecycleState === 'Unregistered') {
      if (identity?.status === 'decommissioned' && blockingReasons.length === 0) {
        exclusion = 'excluded_fenced';
      } else {
        blockingReasons.push('enrolled_identity_not_fenced');
        exclusion = 'unproved_disconnected';
      }
    } else if (blockingReasons.length > 0) {
      exclusion = 'unproved_unknown';
    } else {
      exclusion = 'excluded_fenced';
    }

    return {
      targetId,
      identityId,
      identityStatus: identity?.status ?? null,
      lifecycleState,
      connectionGeneration: target?.connectionGeneration ?? 0,
      physicalEpoch: target?.physicalEpoch ?? null,
      receiptStoreId: target?.receiptStoreId ?? null,
      liveConnectionActive,
      recentContact,
      activeTokenIds,
      epochs,
      openSandboxes,
      activeParticipants,
      retainedVolumes,
      exclusion,
      blockingReasons: [...new Set(blockingReasons)].sort(compareCodeUnits),
    };
  });

  const allRemoteWritersExcluded = targets.every(
    (target) => target.exclusion === 'excluded_fenced'
  );

  return {
    deploymentId: snapshot.deploymentId,
    observedAt,
    complete: true,
    unreadableOwners: [],
    allRemoteWritersExcluded,
    targets,
  };
}

/**
 * Reads complete deployment-wide NanoHost writer-exclusion evidence off-Main.
 * Never throws on an unreadable NanoHost store: returns `complete: false` and
 * `allRemoteWritersExcluded: false` so M1 and M5 always fail closed.
 */
export async function inspectHostDeploymentWriterExclusion(input: {
  readonly dataRoot: string;
  readonly deploymentId: string;
  readonly liveObserver?: LiveHostExclusionObserver | undefined;
  readonly now?: () => string;
  readonly signal?: AbortSignal | undefined;
}): Promise<HostDeploymentWriterExclusionEvidence> {
  const observedAt = (input.now ?? (() => new Date().toISOString()))();
  try {
    const snapshot = await getCoreStorageClient(input.dataRoot).read(
      nanohostTarget(input.dataRoot),
      hostFenceStorageOperations.ops.deploymentWriters,
      { caller: CORE_CALLER, deploymentId: input.deploymentId },
      ...(input.signal ? [{ signal: input.signal }] : [])
    );
    return evaluateHostDeploymentWriterExclusion(snapshot, {
      observedAt,
      liveObserver: input.liveObserver,
    });
  } catch {
    return {
      deploymentId: input.deploymentId,
      observedAt,
      complete: false,
      unreadableOwners: ['nanohost'],
      allRemoteWritersExcluded: false,
      targets: [],
    };
  }
}
