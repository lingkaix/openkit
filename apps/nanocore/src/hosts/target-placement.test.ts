// openkit-test-platform: posix
import { NANOHOST_OBJECTS_PER_SANDBOX_BUDGET } from '@openkit/worker-protocol';
import { describe, expect, it } from 'vitest';
import {
  type PlacementPressureToken,
  type PlacementTargetCandidate,
  selectPlacementTarget,
} from './target-placement.js';

function makeCandidate(
  overrides: Partial<PlacementTargetCandidate> & { readonly targetId: string }
): PlacementTargetCandidate {
  return {
    physicalEpoch: `epoch_${overrides.targetId}`,
    receiptStoreId: `store_${overrides.targetId}`,
    ready: true,
    syncReady: true,
    fenced: false,
    slotCount: 4,
    occupiedSlots: 0,
    activePreparations: 0,
    remainingObjectBudget: NANOHOST_OBJECTS_PER_SANDBOX_BUDGET * 4,
    hasObjectHeadroom: true,
    deleteRepeatSupported: true,
    pressureTokens: [],
    hasAcceptingSharedSandbox: false,
    hasSettledImage: false,
    ...overrides,
  };
}

describe('selectPlacementTarget', () => {
  it('balances work across two targets by load ratio and active preparations', () => {
    const a = makeCandidate({ targetId: 'nh_alpha', slotCount: 4, occupiedSlots: 2 });
    const b = makeCandidate({ targetId: 'nh_beta', slotCount: 4, occupiedSlots: 1 });
    expect(selectPlacementTarget([a, b])).toEqual({
      kind: 'selected',
      targetId: 'nh_beta',
      mode: 'new-sandbox',
      reason: 'balanced_target_available',
    });

    const aPrep = makeCandidate({
      targetId: 'nh_alpha',
      slotCount: 4,
      occupiedSlots: 1,
      activePreparations: 2,
    });
    const bPrep = makeCandidate({
      targetId: 'nh_beta',
      slotCount: 4,
      occupiedSlots: 1,
      activePreparations: 0,
    });
    expect(selectPlacementTarget([aPrep, bPrep])).toEqual({
      kind: 'selected',
      targetId: 'nh_beta',
      mode: 'new-sandbox',
      reason: 'balanced_target_available',
    });
  });

  it('prefers warm accepting shared Sandbox and settled image residence over cold targets', () => {
    const warm = makeCandidate({
      targetId: 'nh_alpha',
      slotCount: 4,
      occupiedSlots: 4,
      hasObjectHeadroom: false,
      remainingObjectBudget: 0,
      hasAcceptingSharedSandbox: true,
    });
    const empty = makeCandidate({ targetId: 'nh_beta', slotCount: 4, occupiedSlots: 0 });
    expect(selectPlacementTarget([warm, empty])).toEqual({
      kind: 'selected',
      targetId: 'nh_alpha',
      mode: 'shared-sandbox',
      reason: 'shared_sandbox_residence',
    });

    const settled = makeCandidate({
      targetId: 'nh_beta',
      slotCount: 4,
      occupiedSlots: 2,
      hasSettledImage: true,
    });
    const cold = makeCandidate({
      targetId: 'nh_alpha',
      slotCount: 4,
      occupiedSlots: 0,
      hasSettledImage: false,
    });
    expect(selectPlacementTarget([cold, settled])).toEqual({
      kind: 'selected',
      targetId: 'nh_beta',
      mode: 'new-sandbox',
      reason: 'balanced_target_available',
    });
  });

  it('avoids memory- or disk-pressured targets and waits with host_resource_pressure when all are pressured', () => {
    const pressured = makeCandidate({
      targetId: 'nh_alpha',
      occupiedSlots: 0,
      pressureTokens: ['host:disk'],
    });
    const healthy = makeCandidate({
      targetId: 'nh_beta',
      occupiedSlots: 3,
      slotCount: 4,
      pressureTokens: [],
    });
    expect(selectPlacementTarget([pressured, healthy])).toEqual({
      kind: 'selected',
      targetId: 'nh_beta',
      mode: 'new-sandbox',
      reason: 'balanced_target_available',
    });

    const alsoPressured = makeCandidate({
      targetId: 'nh_beta',
      occupiedSlots: 0,
      pressureTokens: ['host:memory'],
    });
    expect(selectPlacementTarget([pressured, alsoPressured])).toEqual({
      kind: 'wait',
      reason: 'host_resource_pressure',
      blockedTargetIds: ['nh_alpha', 'nh_beta'],
    });
  });

  it('keeps pinned storage on its owning target and refuses when pinned target is fenced', () => {
    const a = makeCandidate({ targetId: 'nh_alpha', occupiedSlots: 3, slotCount: 4 });
    const b = makeCandidate({ targetId: 'nh_beta', occupiedSlots: 0, slotCount: 4 });
    expect(selectPlacementTarget([a, b], { pinnedTargetId: 'nh_alpha' })).toEqual({
      kind: 'selected',
      targetId: 'nh_alpha',
      mode: 'new-sandbox',
      reason: 'pinned_target_available',
    });

    const aFenced = makeCandidate({ targetId: 'nh_alpha', fenced: true });
    expect(selectPlacementTarget([aFenced, b], { pinnedTargetId: 'nh_alpha' })).toEqual({
      kind: 'refuse',
      code: 'pinned_target_fenced',
      reason: 'Pinned target nh_alpha is fenced.',
    });

    const aOffline = makeCandidate({ targetId: 'nh_alpha', ready: false });
    expect(selectPlacementTarget([aOffline, b], { pinnedTargetId: 'nh_alpha' })).toEqual({
      kind: 'wait',
      reason: 'pinned_target_unavailable',
      blockedTargetIds: ['nh_alpha'],
    });
  });

  it('filters by capability and lets atomic-claim contention losers reconsider disjoint targets', () => {
    const incapable = makeCandidate({ targetId: 'nh_alpha', deleteRepeatSupported: false });
    const capable = makeCandidate({ targetId: 'nh_beta', deleteRepeatSupported: true });
    expect(selectPlacementTarget([incapable, capable], { requiresDeleteRepeat: true })).toEqual({
      kind: 'selected',
      targetId: 'nh_beta',
      mode: 'new-sandbox',
      reason: 'balanced_target_available',
    });
    expect(selectPlacementTarget([incapable], { requiresDeleteRepeat: true })).toEqual({
      kind: 'refuse',
      code: 'no_capable_target',
      reason: 'No ready NanoHost target satisfies the required capabilities.',
    });

    // Contention loser excludes nh_alpha and immediately lands on nh_beta.
    const alpha = makeCandidate({ targetId: 'nh_alpha', occupiedSlots: 0 });
    const beta = makeCandidate({ targetId: 'nh_beta', occupiedSlots: 1 });
    expect(
      selectPlacementTarget([alpha, beta], { excludeTargetIds: new Set(['nh_alpha']) })
    ).toEqual({
      kind: 'selected',
      targetId: 'nh_beta',
      mode: 'new-sandbox',
      reason: 'balanced_target_available',
    });
  });

  it('satisfies safety and determinism invariants across 500 seeded multi-target scenarios', () => {
    let seed = 0x9e3779b9;
    const nextUint = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    const nextBool = (num = 1, den = 2) => nextUint() % den < num;

    for (let trial = 0; trial < 500; trial += 1) {
      const targetCount = 1 + (nextUint() % 5);
      const candidates: PlacementTargetCandidate[] = [];
      for (let i = 0; i < targetCount; i += 1) {
        const slotCount = nextUint() % 6;
        const occupiedSlots = slotCount === 0 ? 0 : nextUint() % (slotCount + 2);
        const activePreparations = nextUint() % 3;
        const pressureTokens: PlacementPressureToken[] = [];
        if (nextBool(1, 5)) pressureTokens.push('host:memory');
        if (nextBool(1, 5)) pressureTokens.push('host:disk');
        candidates.push(
          makeCandidate({
            targetId: `nh_t_${i}`,
            ready: nextBool(4, 5),
            syncReady: nextBool(4, 5),
            fenced: nextBool(1, 6),
            slotCount,
            occupiedSlots,
            activePreparations,
            hasObjectHeadroom: nextBool(4, 5),
            remainingObjectBudget: nextUint() % (NANOHOST_OBJECTS_PER_SANDBOX_BUDGET * 3),
            deleteRepeatSupported: nextBool(4, 5),
            pressureTokens,
            hasAcceptingSharedSandbox: nextBool(1, 4),
            hasSettledImage: nextBool(1, 2),
          })
        );
      }

      const pinnedTargetId = nextBool(1, 4) ? candidates[nextUint() % targetCount]!.targetId : null;
      const requiresDeleteRepeat = nextBool(1, 3);
      const excludeTargetIds = new Set<string>();
      for (const c of candidates) {
        if (nextBool(1, 5)) excludeTargetIds.add(c.targetId);
      }

      const decision = selectPlacementTarget(candidates, {
        pinnedTargetId,
        requiresDeleteRepeat,
        excludeTargetIds,
      });
      // Reordering input candidates must never change the decision (determinism).
      const reversed = [...candidates].reverse();
      expect(
        selectPlacementTarget(reversed, {
          pinnedTargetId,
          requiresDeleteRepeat,
          excludeTargetIds,
        })
      ).toEqual(decision);

      if (decision.kind === 'selected') {
        const chosen = candidates.find((c) => c.targetId === decision.targetId)!;
        expect(chosen).toBeDefined();
        expect(chosen.fenced).toBe(false);
        expect(chosen.ready).toBe(true);
        expect(chosen.syncReady).toBe(true);
        expect(excludeTargetIds.has(chosen.targetId)).toBe(false);
        if (pinnedTargetId !== null) {
          expect(chosen.targetId).toBe(pinnedTargetId);
        }
        if (requiresDeleteRepeat) {
          expect(chosen.deleteRepeatSupported).toBe(true);
        }
        if (decision.mode === 'new-sandbox') {
          expect(chosen.pressureTokens).toEqual([]);
          expect(chosen.occupiedSlots + chosen.activePreparations).toBeLessThan(chosen.slotCount);
          expect(chosen.hasObjectHeadroom).toBe(true);
          expect(chosen.remainingObjectBudget).toBeGreaterThanOrEqual(
            NANOHOST_OBJECTS_PER_SANDBOX_BUDGET
          );
        } else {
          expect(chosen.hasAcceptingSharedSandbox).toBe(true);
        }
      }
    }
  });
});
