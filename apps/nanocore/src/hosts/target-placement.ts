import { compareCodeUnits } from '@openkit/protocol';
import { NANOHOST_OBJECTS_PER_SANDBOX_BUDGET } from '@openkit/worker-protocol';

/**
 * Pure Core target placement decider.
 *
 * Filters ready, sync-ready, non-fenced Host targets by pinned data affinity, required
 * capabilities, pressure, and available slot/object-budget capacity, then ranks feasible
 * targets deterministically by compatible warm residence, health, lower effective load,
 * and stable `targetId` tie-break.
 *
 * Placement decisions are hints until the deciding Core transaction rechecks eligibility
 * and reserves conflicting claims atomically (A-FLT-13, A-FLT-44, A-FLT-45).
 */

export type PlacementPressureToken = 'host:memory' | 'host:disk';

/** Snapshot of one candidate execution target supplied to `selectPlacementTarget`. */
export interface PlacementTargetCandidate {
  readonly targetId: string;
  readonly physicalEpoch: string;
  readonly receiptStoreId: string;
  readonly ready: boolean;
  readonly syncReady: boolean;
  readonly fenced: boolean;
  readonly slotCount: number;
  readonly occupiedSlots: number;
  readonly activePreparations: number;
  readonly remainingObjectBudget: number;
  readonly hasObjectHeadroom: boolean;
  readonly deleteRepeatSupported: boolean;
  /** Live pressure tokens reported by the Host (`host:memory`, `host:disk`). */
  readonly pressureTokens: readonly PlacementPressureToken[];
  /** True when this target already has an accepting compatible shared Sandbox for the Turn. */
  readonly hasAcceptingSharedSandbox: boolean;
  /** True when the Turn's required Worker image digest is already settled on this target. */
  readonly hasSettledImage: boolean;
}

/** Placement request constraints for one waiting Turn. */
export interface PlacementSelectionRequest {
  /**
   * Required target when the Turn must attach existing pinned storage or resume a conversation.
   * Pinned work never drifts to another target.
   */
  readonly pinnedTargetId?: string | null | undefined;
  /**
   * Targets already attempted and rejected by pre-contact atomic claim contention in this pass.
   * Allows a contention loser to reconsider another eligible target before Host contact.
   */
  readonly excludeTargetIds?: ReadonlySet<string> | undefined;
  /** True when the caller requires a Host that supports bounded Delete repetition. */
  readonly requiresDeleteRepeat?: boolean | undefined;
  /** Required object budget per new Sandbox (defaults to `NANOHOST_OBJECTS_PER_SANDBOX_BUDGET`). */
  readonly requiredObjectBudget?: number | undefined;
}

/** Typed placement verdict returned by `selectPlacementTarget`. */
export type PlacementSelectionDecision =
  | {
      readonly kind: 'selected';
      readonly targetId: string;
      readonly mode: 'shared-sandbox' | 'new-sandbox';
      readonly reason:
        | 'shared_sandbox_residence'
        | 'pinned_target_available'
        | 'balanced_target_available';
    }
  | {
      readonly kind: 'wait';
      readonly reason:
        | 'no_host_connected'
        | 'pinned_target_unavailable'
        | 'host_places_in_use'
        | 'host_resource_pressure';
      readonly blockedTargetIds: readonly string[];
    }
  | {
      readonly kind: 'refuse';
      readonly code: 'pinned_target_fenced' | 'no_capable_target';
      readonly reason: string;
    };

function hasNewSandboxCapacity(
  candidate: PlacementTargetCandidate,
  requiredObjectBudget: number
): boolean {
  const effectiveOccupied = candidate.occupiedSlots + Math.max(0, candidate.activePreparations);
  return (
    candidate.slotCount > 0 &&
    effectiveOccupied < candidate.slotCount &&
    candidate.hasObjectHeadroom &&
    candidate.remainingObjectBudget >= requiredObjectBudget
  );
}

function effectiveLoadRatio(candidate: PlacementTargetCandidate): number {
  if (candidate.slotCount <= 0) return Number.POSITIVE_INFINITY;
  const effectiveOccupied = candidate.occupiedSlots + Math.max(0, candidate.activePreparations);
  return effectiveOccupied / candidate.slotCount;
}

function effectiveFreeSlots(candidate: PlacementTargetCandidate): number {
  return Math.max(
    0,
    candidate.slotCount - candidate.occupiedSlots - Math.max(0, candidate.activePreparations)
  );
}

function compareFeasibleTargets(a: PlacementTargetCandidate, b: PlacementTargetCandidate): number {
  // 1. Compatible warm shared Sandbox residence first (avoids allocating a new Sandbox slot).
  if (a.hasAcceptingSharedSandbox !== b.hasAcceptingSharedSandbox) {
    return a.hasAcceptingSharedSandbox ? -1 : 1;
  }
  // 2. Non-pressured target before memory/disk-pressured target.
  const aPressured = a.pressureTokens.length > 0;
  const bPressured = b.pressureTokens.length > 0;
  if (aPressured !== bPressured) {
    return aPressured ? 1 : -1;
  }
  // 3. Local settled image residence before cold pull.
  if (a.hasSettledImage !== b.hasSettledImage) {
    return a.hasSettledImage ? -1 : 1;
  }
  // 4. Lower load ratio (occupied + preparing) / slotCount.
  const aLoad = effectiveLoadRatio(a);
  const bLoad = effectiveLoadRatio(b);
  if (aLoad !== bLoad) return aLoad < bLoad ? -1 : 1;
  // 5. More absolute free slots.
  const freeDiff = effectiveFreeSlots(b) - effectiveFreeSlots(a);
  if (freeDiff !== 0) return freeDiff;
  // 6. Stable deterministic tie-break by targetId.
  return compareCodeUnits(a.targetId, b.targetId);
}

/**
 * Selects one eligible target for a waiting Turn, or returns a typed wait/refusal verdict.
 * Pure, synchronous, and deterministic: performs no I/O and mutates nothing.
 */
export function selectPlacementTarget(
  candidates: readonly PlacementTargetCandidate[],
  request: PlacementSelectionRequest = {}
): PlacementSelectionDecision {
  const requiredObjectBudget = request.requiredObjectBudget ?? NANOHOST_OBJECTS_PER_SANDBOX_BUDGET;
  const excluded = request.excludeTargetIds;
  const pinnedTargetId = request.pinnedTargetId ?? null;

  if (pinnedTargetId !== null) {
    const pinned = candidates.find((candidate) => candidate.targetId === pinnedTargetId);
    if (!pinned) {
      return {
        kind: 'wait',
        reason: 'pinned_target_unavailable',
        blockedTargetIds: [pinnedTargetId],
      };
    }
    if (pinned.fenced) {
      return {
        kind: 'refuse',
        code: 'pinned_target_fenced',
        reason: `Pinned target ${pinnedTargetId} is fenced.`,
      };
    }
    if (!pinned.ready || !pinned.syncReady) {
      return {
        kind: 'wait',
        reason: 'pinned_target_unavailable',
        blockedTargetIds: [pinnedTargetId],
      };
    }
    if (request.requiresDeleteRepeat && !pinned.deleteRepeatSupported) {
      return {
        kind: 'refuse',
        code: 'no_capable_target',
        reason: `Pinned target ${pinnedTargetId} does not support required delete repetition.`,
      };
    }
    if (excluded?.has(pinned.targetId)) {
      return {
        kind: 'wait',
        reason: 'host_places_in_use',
        blockedTargetIds: [pinnedTargetId],
      };
    }
    if (pinned.hasAcceptingSharedSandbox) {
      return {
        kind: 'selected',
        targetId: pinned.targetId,
        mode: 'shared-sandbox',
        reason: 'shared_sandbox_residence',
      };
    }
    if (!hasNewSandboxCapacity(pinned, requiredObjectBudget)) {
      return {
        kind: 'wait',
        reason: pinned.pressureTokens.length > 0 ? 'host_resource_pressure' : 'host_places_in_use',
        blockedTargetIds: [pinnedTargetId],
      };
    }
    if (pinned.pressureTokens.length > 0) {
      return {
        kind: 'wait',
        reason: 'host_resource_pressure',
        blockedTargetIds: [pinnedTargetId],
      };
    }
    return {
      kind: 'selected',
      targetId: pinned.targetId,
      mode: 'new-sandbox',
      reason: 'pinned_target_available',
    };
  }

  const activeTargets = candidates.filter(
    (candidate) => !candidate.fenced && candidate.ready && candidate.syncReady
  );
  if (activeTargets.length === 0) {
    return {
      kind: 'wait',
      reason: 'no_host_connected',
      blockedTargetIds: candidates.map((candidate) => candidate.targetId).sort(compareCodeUnits),
    };
  }

  const capableTargets = activeTargets.filter(
    (candidate) => !request.requiresDeleteRepeat || candidate.deleteRepeatSupported
  );
  if (capableTargets.length === 0) {
    return {
      kind: 'refuse',
      code: 'no_capable_target',
      reason: 'No ready NanoHost target satisfies the required capabilities.',
    };
  }

  const unexcludedTargets = excluded
    ? capableTargets.filter((candidate) => !excluded.has(candidate.targetId))
    : capableTargets;
  const feasible: PlacementTargetCandidate[] = [];
  const pressuredOnly: string[] = [];
  const capacityBlocked: string[] = [];

  for (const candidate of unexcludedTargets) {
    if (candidate.hasAcceptingSharedSandbox) {
      feasible.push(candidate);
      continue;
    }
    if (!hasNewSandboxCapacity(candidate, requiredObjectBudget)) {
      capacityBlocked.push(candidate.targetId);
      continue;
    }
    if (candidate.pressureTokens.length > 0) {
      pressuredOnly.push(candidate.targetId);
      continue;
    }
    feasible.push(candidate);
  }

  if (feasible.length > 0) {
    const chosen = [...feasible].sort(compareFeasibleTargets)[0]!;
    return {
      kind: 'selected',
      targetId: chosen.targetId,
      mode: chosen.hasAcceptingSharedSandbox ? 'shared-sandbox' : 'new-sandbox',
      reason: chosen.hasAcceptingSharedSandbox
        ? 'shared_sandbox_residence'
        : 'balanced_target_available',
    };
  }

  if (pressuredOnly.length > 0 && capacityBlocked.length === 0) {
    return {
      kind: 'wait',
      reason: 'host_resource_pressure',
      blockedTargetIds: pressuredOnly.sort(compareCodeUnits),
    };
  }

  const blocked = [
    ...capacityBlocked,
    ...pressuredOnly,
    ...(excluded
      ? capableTargets.filter((c) => excluded.has(c.targetId)).map((c) => c.targetId)
      : []),
  ].sort(compareCodeUnits);

  return {
    kind: 'wait',
    reason: 'host_places_in_use',
    blockedTargetIds: [...new Set(blocked)],
  };
}
