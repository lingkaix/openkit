import { isDeepStrictEqual } from 'node:util';
import { canonicalIdentifierName } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { ControlKernelStore } from './control-kernel-port.js';
import type {
  CurrentHostReadyFacts,
  HostTenureBinding,
  HostTenureCheckResult,
} from './core-write-ports.js';
import { executeRegisteredCommitWithReadback } from './lifecycle-commit-p03.js';
import {
  NanoHostEpochPlacementSchema as epochPlacement,
  type NanoHostRuntimeTargetTransition,
  NanoHostRuntimeTargetTransitionSchema,
} from './nanohost-epoch-invalidation-codecs.js';
import type {
  NanoHostEpochInvalidation,
  NanoHostEpochReceipt,
  NanoHostStore,
} from './nanohost-port.js';
import {
  type ControlRuntimeTargetResult,
  ControlRuntimeTargetResultSchema,
  RuntimeTargetRefusal,
} from './runtime-target-codecs.js';
import {
  type StorageDecision,
  type StorageOccurrence,
  type StorageResult,
  storageRequestId,
} from './storage-owner.js';

export const epochIntent = z.object({
  deploymentId: epochPlacement.shape.deploymentId,
  sourceOwner: z.literal('nanohost'),
  verb: z.literal('fence-vault-epoch'),
  occurrenceKey: z.string().min(1),
  requestId: z.string().min(1),
  expectedGeneration: epochPlacement.shape.generation,
  inputDigest: z.string().min(1),
  target: epochPlacement.omit({ deploymentId: true, generation: true }).extend({
    holderReceiptIds: z.array(z.string().min(1)),
  }),
});

export const epochReceipt = z.intersection(
  z.object({ intent: epochIntent, receiptDigest: z.string().min(1) }),
  z.discriminatedUnion('disposition', [
    z.object({
      disposition: z.literal('applied'),
      result: z.object({ fencedHolderReceiptIds: z.array(z.string().min(1)) }),
    }),
    z.object({ disposition: z.literal('refused'), reason: z.string().min(1) }),
  ])
);

export const retainedTargetState = z.object({
  schemaVersion: z.literal(1),
  placement: epochPlacement.nullable(),
  intent: epochIntent.nullable(),
  receipt: epochReceipt.nullable(),
  readyPlacement: epochPlacement.optional(),
  lastTransition: z
    .object({
      occurrenceId: NanoHostRuntimeTargetTransitionSchema.shape.occurrenceId,
      originalDigest: z.string().regex(/^[a-f0-9]{64}$/),
      result: ControlRuntimeTargetResultSchema.unwrap(),
    })
    .optional(),
});

export function matchesEpochIntent(
  placement: NanoHostEpochPlacement,
  intent: NanoHostEpochInvalidation
) {
  const occurrence = vaultEpochFenceOccurrence(placement);
  return (
    isDeepStrictEqual(placement, epochPlacementOfIntent(intent)) &&
    intent.occurrenceKey === occurrence.occurrenceKey &&
    intent.requestId === storageRequestId(occurrence) &&
    intent.inputDigest === sha256CanonicalJson(intent.target) &&
    new Set(intent.target.holderReceiptIds).size === intent.target.holderReceiptIds.length
  );
}

export function readRetainedTargetState(raw: string | null | undefined) {
  if (raw === null || raw === undefined) return null;
  const state = retainedTargetState.parse(JSON.parse(raw));
  const original = state.intent ? epochPlacementOfIntent(state.intent) : null;
  if (
    (state.intent &&
      (!original ||
        !state.placement ||
        !matchesEpochIntent(original, state.intent) ||
        (!isDeepStrictEqual(state.placement, original) &&
          !(
            coversLaterNanoHostReadinessClose(original, state.placement) &&
            state.receipt?.disposition === 'applied'
          )))) ||
    (state.receipt && (!state.intent || !matchesNanoHostEpochReceipt(state.intent, state.receipt)))
  )
    throw new RuntimeTargetRefusal('Retained NanoHost epoch fence conflicts.');
  return state;
}

export function readEpochFence(raw: string | null | undefined) {
  const state = readRetainedTargetState(raw);
  return state?.placement ? { ...state, placement: state.placement } : null;
}

export const targetSelection = `SELECT target_id AS targetId, identity_id AS identityId,
  deployment_id AS deploymentId, physical_epoch AS physicalEpoch,
  connection_generation AS generation, ready, fresh_empty AS freshEmpty,
  lifecycle_state AS lifecycleState, reattach_pending AS reattachPending,
  vault_epoch_fence_json AS epochFence FROM nanohost_runtime_targets`;

export type EpochTargetRow = {
  readonly targetId: string;
  readonly identityId: string;
  readonly deploymentId: string;
  readonly physicalEpoch: string | null;
  readonly generation: number;
  readonly ready: 0 | 1;
  readonly freshEmpty: 0 | 1;
  readonly lifecycleState?: 'Online' | 'Unreachable' | 'Fenced';
  readonly reattachPending?: 0 | 1;
  readonly epochFence: string | null;
};

export function readTarget(sqlite: Database.Database, targetId: string) {
  return sqlite.prepare(`${targetSelection} WHERE target_id = ?`).get(targetId) as
    | EpochTargetRow
    | undefined;
}

const hostEpochHistory = z.object({
  closedUpToGeneration: z.number().int().nonnegative().safe(),
  fencedByEpoch: epochPlacement.shape.physicalEpoch.nullable(),
  fenceProofRef: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
});

/** Reads Native Host closure by its complete key. A successor is not proof of Sandbox Stop. */
export function readNanoHostPhysicalEpochHistory(
  sqlite: Database.Database,
  original: Omit<NanoHostEpochPlacement, 'generation'>
): z.infer<typeof hostEpochHistory> | null {
  const result = hostEpochHistory.safeParse(
    sqlite
      .prepare(`SELECT closed_up_to_generation AS closedUpToGeneration,
      fenced_by_epoch AS fencedByEpoch, fence_proof_ref AS fenceProofRef
      FROM nanohost_physical_epochs WHERE deployment_id=? AND runtime_target_id=? AND physical_epoch=?`)
      .get(original.deploymentId, original.runtimeTargetId, original.physicalEpoch)
  );
  if (!result.success) return null;
  const row = result.data;
  return (row.fencedByEpoch === null) !== (row.fenceProofRef === null) ||
    row.fencedByEpoch === original.physicalEpoch
    ? null
    : row;
}

/** Physical writer scope of one original NanoHost target generation. */
export interface NanoHostEpochPlacement {
  readonly deploymentId: string;
  readonly runtimeTargetId: string;
  readonly physicalEpoch: string;
  readonly generation: string;
}

/** The original holder fence is addressed by the retiring target, Epoch and generation. */
export function vaultEpochFenceOccurrence(placement: NanoHostEpochPlacement) {
  return {
    deploymentId: placement.deploymentId,
    sourceOwner: 'nanohost',
    verb: 'fence-vault-epoch',
    occurrenceKey: canonicalIdentifierName([
      placement.runtimeTargetId,
      placement.physicalEpoch,
      placement.generation,
    ]),
  } as const;
}

/** An older proof for this physical Epoch may close later readiness, not supply send authority. */
export function coversLaterNanoHostReadinessClose(
  original: Omit<NanoHostEpochPlacement, 'generation'> & { readonly generation: string | null },
  closing: NanoHostEpochPlacement
): original is NanoHostEpochPlacement {
  const from = Number(original.generation);
  const to = Number(closing.generation);
  return (
    original.deploymentId === closing.deploymentId &&
    original.runtimeTargetId === closing.runtimeTargetId &&
    original.physicalEpoch === closing.physicalEpoch &&
    Number.isSafeInteger(from) &&
    Number.isSafeInteger(to) &&
    from >= 1 &&
    from < to
  );
}

/** Private owner reply: an older, unchanged Core receipt may close only this staged placement. */
export interface NanoHostCoveredReadinessClose {
  readonly kind: 'covered-close';
  readonly placement: NanoHostEpochPlacement;
  readonly receipt: Extract<NanoHostEpochReceipt, { disposition: 'applied' }>;
}

export type NanoHostEpochReservation = NanoHostEpochInvalidation | NanoHostCoveredReadinessClose;

type ReserveHolderIntent = (
  placement: NanoHostEpochPlacement
) => Promise<StorageResult<'control-kernel', NanoHostEpochReservation | null>>;

interface NanoHostEpochRetirementStore extends Pick<NanoHostStore, 'readEpochInvalidation'> {
  beginEpochRetirement(placement: NanoHostEpochPlacement): Promise<StorageResult<'nanohost', void>>;
  readCoveredRetirement?(
    placement: NanoHostEpochPlacement
  ): Promise<StorageResult<'nanohost', NanoHostCoveredReadinessClose | null>>;
}

/** A2 binds these calls to the admitted NanoHost reader and FULL writer. */
export interface NanoHostRuntimeTargetEpochStore
  extends NanoHostEpochRetirementStore,
    Pick<NanoHostStore, 'stageEpochInvalidation' | 'settleEpochInvalidation'> {
  settleCoveredRetirement?(
    close: NanoHostCoveredReadinessClose
  ): Promise<StorageResult<'nanohost', void>>;
  inspectRuntimeTargetTransition(
    original: NanoHostRuntimeTargetTransition
  ): Promise<
    StorageResult<
      'nanohost',
      { state: 'pending' } | { state: 'committed'; result: ControlRuntimeTargetResult }
    >
  >;
  mutateRuntimeTarget(
    original: NanoHostRuntimeTargetTransition
  ): Promise<StorageResult<'nanohost', ControlRuntimeTargetResult>>;
}

/** A2 binds the private reservation and the existing deciding Core ports. */
export interface NanoHostRuntimeTargetEpochKernel
  extends Pick<ControlKernelStore, 'fenceNanoHostEpoch' | 'inspectNanoHostEpochFence'> {
  reserveHolderIntent: ReserveHolderIntent;
}

async function commitRuntimeTargetWithReadback(
  store: NanoHostRuntimeTargetEpochStore,
  transition: NanoHostRuntimeTargetTransition
): Promise<StorageResult<'nanohost', ControlRuntimeTargetResult>> {
  let lastUnavailable: StorageResult<'nanohost', ControlRuntimeTargetResult> | undefined;
  const outcome = await executeRegisteredCommitWithReadback({
    originalKey: transition.occurrenceId,
    postRegisteredMutation: async () => {
      const result = await store.mutateRuntimeTarget(transition);
      if (result.state !== 'ready') {
        lastUnavailable = result;
        throw result;
      }
      return result.value;
    },
    isUnknownCommitError: (error) =>
      typeof error === 'object' &&
      error !== null &&
      'state' in error &&
      (error as { state?: unknown }).state === 'unavailable',
    readBackByOriginalKey: async () => {
      const check = await store.inspectRuntimeTargetTransition(transition);
      if (check.state !== 'ready') {
        return { kind: 'read_failed', reason: check.reason };
      }
      if (check.value.state === 'committed') {
        return { kind: 'committed', value: check.value.result };
      }
      return { kind: 'verified_absent' };
    },
  });
  if (outcome.status === 'committed') {
    return { state: 'ready', value: outcome.committed };
  }
  return (
    lastUnavailable ?? { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' }
  );
}

/**
 * Applies an authenticated target transition after settling the original Epoch's Vault fence.
 * The caller captures one original per occurrence and retains it across retries.
 * The native target writer rechecks that predecessor and records the result atomically.
 */
export async function transitionNanoHostRuntimeTarget(
  store: NanoHostRuntimeTargetEpochStore,
  kernel: NanoHostRuntimeTargetEpochKernel,
  original: NanoHostRuntimeTargetTransition
): Promise<StorageResult<'nanohost' | 'control-kernel', ControlRuntimeTargetResult>> {
  const transition = structuredClone(original);
  const observed = await store.inspectRuntimeTargetTransition(transition);
  if (observed.state !== 'ready') return observed;
  if (observed.value.state === 'committed') {
    return { state: 'ready', value: observed.value.result };
  }
  // Transport closure, Core-boot lease restart, lease expiry, and operator fencing belong to Native.
  if (
    transition.input.kind === 'close' ||
    transition.input.kind === 'restart' ||
    transition.input.kind === 'lease-expired' ||
    transition.input.kind === 'fence'
  )
    return await commitRuntimeTargetWithReadback(store, transition);
  const retirement = transition.retirement;
  if (retirement) {
    const intent = await prepareNanoHostEpochInvalidation(
      store,
      vaultEpochFenceOccurrence(retirement),
      retirement,
      (placement) => kernel.reserveHolderIntent(placement)
    );
    if (intent.state !== 'ready') return intent;
    if ('kind' in intent.value) {
      const close = intent.value;
      // Read back by the older receipt's own key, even when Native already committed P(h).
      const old = await kernel.inspectNanoHostEpochFence(close.receipt.intent);
      if (old.state !== 'ready') return old;
      if (
        old.value.state !== 'settled' ||
        !isDeepStrictEqual(old.value.receipt, close.receipt) ||
        !store.settleCoveredRetirement
      ) {
        return { state: 'unavailable', owner: 'control-kernel', reason: 'recovery-required' };
      }
      const acknowledged = await store.settleCoveredRetirement(close);
      if (acknowledged.state !== 'ready') return acknowledged;
    } else {
      const fence = await fenceNanoHostEpochBeforeSuccessor(store, kernel, intent.value);
      if (fence.state !== 'ready') return fence;
      if (fence.value.state !== 'settled' || fence.value.receipt.disposition !== 'applied') {
        return { state: 'unavailable', owner: 'control-kernel', reason: 'recovery-required' };
      }
    }
  }
  return await commitRuntimeTargetWithReadback(store, transition);
}

/** Reuses the retained intent or reserves the exact holder set after closing native readiness. */
export async function prepareNanoHostEpochInvalidation(
  store: NanoHostEpochRetirementStore,
  occurrence: StorageOccurrence<'nanohost', 'fence-vault-epoch'>,
  placement: NanoHostEpochPlacement,
  reserveHolderIntent: ReserveHolderIntent
): Promise<StorageResult<'nanohost' | 'control-kernel', NanoHostEpochReservation>> {
  const local = await store.readCoveredRetirement?.(placement);
  if (local && local.state !== 'ready') return local;
  if (local?.value)
    return matchesCoveredReadinessClose(local.value, placement)
      ? { state: 'ready', value: local.value }
      : { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' };
  const requestId = storageRequestId(occurrence);
  const original = await store.readEpochInvalidation(requestId);
  if (original.state !== 'ready') return original;
  if (original.value) {
    return matchesOriginalEpochIntent(original.value, occurrence, placement)
      ? { state: 'ready', value: original.value }
      : { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' };
  }

  const retiring = await store.beginEpochRetirement(placement);
  if (retiring.state !== 'ready') return retiring;
  const reserved = await reserveHolderIntent(placement);
  if (reserved.state !== 'ready') return reserved;
  const value = reserved.value;
  if (
    !value ||
    !('kind' in value
      ? matchesCoveredReadinessClose(value, placement)
      : matchesOriginalEpochIntent(value, occurrence, placement))
  )
    return { state: 'unavailable', owner: 'control-kernel', reason: 'recovery-required' };
  return { state: 'ready', value };
}

function matchesCoveredReadinessClose(
  close: NanoHostCoveredReadinessClose,
  placement: NanoHostEpochPlacement
): boolean {
  const { intent } = close.receipt;
  const original = epochPlacementOfIntent(intent);
  return (
    close.kind === 'covered-close' &&
    isDeepStrictEqual(close.placement, placement) &&
    close.receipt.disposition === 'applied' &&
    coversLaterNanoHostReadinessClose(original, placement) &&
    matchesOriginalEpochIntent(intent, vaultEpochFenceOccurrence(original), original) &&
    matchesNanoHostEpochReceipt(intent, close.receipt)
  );
}

function matchesOriginalEpochIntent(
  intent: NanoHostEpochInvalidation,
  occurrence: StorageOccurrence<'nanohost', 'fence-vault-epoch'>,
  placement: NanoHostEpochPlacement
): boolean {
  return (
    intent.requestId === storageRequestId(occurrence) &&
    intent.occurrenceKey === occurrence.occurrenceKey &&
    isDeepStrictEqual(epochPlacementOfIntent(intent), placement) &&
    intent.inputDigest === sha256CanonicalJson(intent.target)
  );
}

/** Projects the same placement from a retained original holder intent. */
export function epochPlacementOfIntent<Generation extends string | null>(
  intent: NanoHostEpochInvalidation & { readonly expectedGeneration: Generation }
): Omit<NanoHostEpochPlacement, 'generation'> & { readonly generation: Generation } {
  return {
    deploymentId: intent.deploymentId,
    runtimeTargetId: intent.target.runtimeTargetId,
    physicalEpoch: intent.target.physicalEpoch,
    generation: intent.expectedGeneration,
  };
}

/**
 * Commits the original invalidation and obtains its exact Vault fence before successor readiness.
 * The source owner stages idempotently and blocks readiness until its local settlement commits.
 * A lost kernel acknowledgement leaves the original source intent available for inspection.
 */
export async function fenceNanoHostEpochBeforeSuccessor(
  store: Pick<NanoHostStore, 'stageEpochInvalidation' | 'settleEpochInvalidation'>,
  kernel: Pick<ControlKernelStore, 'fenceNanoHostEpoch' | 'inspectNanoHostEpochFence'>,
  intent: NanoHostEpochInvalidation
): Promise<StorageResult<'nanohost' | 'control-kernel', StorageDecision<NanoHostEpochReceipt>>> {
  const original = structuredClone(intent);
  const staged = await store.stageEpochInvalidation(original);
  if (staged.state !== 'ready') return staged;

  const lookup = await kernel.inspectNanoHostEpochFence(original);
  if (lookup.state !== 'ready') return lookup;
  const decision =
    lookup.value.state === 'absent'
      ? await kernel.fenceNanoHostEpoch(original)
      : ({ state: 'ready', value: lookup.value } as const);
  if (decision.state !== 'ready' || decision.value.state !== 'settled') return decision;

  const { receipt } = decision.value;
  if (!matchesNanoHostEpochReceipt(original, receipt)) {
    return { state: 'ready', value: { state: 'conflict' } };
  }

  const settled = await store.settleEpochInvalidation(receipt);
  return settled.state === 'ready' ? decision : settled;
}

/** Matches the original staged tuple and the full holder set for an applied fence. */
export function matchesNanoHostEpochReceipt(
  intent: NanoHostEpochInvalidation,
  receipt: NanoHostEpochReceipt
): boolean {
  return (
    isDeepStrictEqual(receipt.intent, intent) &&
    (receipt.disposition === 'refused' ||
      isDeepStrictEqual(
        [...receipt.result.fencedHolderReceiptIds].sort(),
        [...intent.target.holderReceiptIds].sort()
      ))
  );
}

/**
 * Pure W5 / A11 tenure comparison helper for `'current-ready-and-connection'` Host-authority writes.
 * Checks exact deployment/identity/target, live Ready + predecessorFenced state, exact physicalEpoch,
 * exact connectionGeneration (closing X4 stale gen-1 empty first Sync while Ready gen-2 is committed),
 * exact receiptStoreId, and non-empty live connectionId.
 */
export function evaluateCurrentReadyHostTenure(
  expected: HostTenureBinding | null,
  current: CurrentHostReadyFacts | null
): HostTenureCheckResult {
  if (!expected) {
    return {
      ok: false,
      code: 'tenure_mismatch',
      reason: 'Current-ready Host-authority operation requires an explicit HostTenureBinding.',
    };
  }
  if (!expected.connectionId || expected.connectionId.length === 0) {
    return {
      ok: false,
      code: 'connection_revoked',
      reason: 'HostTenureBinding has no active authenticated connectionId.',
    };
  }
  if (!current) {
    return {
      ok: false,
      code: 'target_not_ready',
      reason: `RuntimeTarget ${expected.targetId} is absent in the fresh Native snapshot.`,
    };
  }
  if (
    current.deploymentId !== expected.deploymentId ||
    current.identityId !== expected.identityId ||
    current.targetId !== expected.targetId
  ) {
    return {
      ok: false,
      code: 'tenure_mismatch',
      reason: `RuntimeTarget identity (${current.targetId}) disagrees with expected Host tenure (${expected.targetId}).`,
    };
  }
  if (!current.ready || !current.predecessorFenced) {
    return {
      ok: false,
      code: 'target_not_ready',
      reason: `RuntimeTarget ${expected.targetId} is not ready or predecessor is not fenced.`,
    };
  }
  if (current.physicalEpoch === null || current.physicalEpoch !== expected.physicalEpoch) {
    return {
      ok: false,
      code: 'epoch_fenced',
      reason: `RuntimeTarget physicalEpoch (${current.physicalEpoch ?? 'null'}) does not match expected Epoch (${expected.physicalEpoch}).`,
    };
  }
  if (current.connectionGeneration !== expected.connectionGeneration) {
    return {
      ok: false,
      code: 'tenure_mismatch',
      reason: `RuntimeTarget connectionGeneration (${current.connectionGeneration}) does not match expected generation (${expected.connectionGeneration}).`,
    };
  }
  if (current.receiptStoreId === null || current.receiptStoreId !== expected.receiptStoreId) {
    return {
      ok: false,
      code: 'receipt_store_mismatch',
      reason: `RuntimeTarget receiptStoreId (${current.receiptStoreId ?? 'null'}) does not match expected store (${expected.receiptStoreId}).`,
    };
  }
  if (
    current.activeConnectionId !== undefined &&
    current.activeConnectionId !== expected.connectionId
  ) {
    return {
      ok: false,
      code: 'connection_revoked',
      reason: `RuntimeTarget active connectionId does not match expected connection (${expected.connectionId}).`,
    };
  }
  return { ok: true };
}

/**
 * Pure W5 / A11 tenure comparison helper for `'original-record-or-allocation'` Host-authority writes.
 * Never blocks original-record settlement, recovery, or Epoch-transition writes merely because a Host
 * reconnected on a newer connectionGeneration or went offline; only rejects cross-target identity conflicts.
 */
export function evaluateOriginalRecordHostTenure(
  expected: HostTenureBinding | null,
  current: CurrentHostReadyFacts | null
): HostTenureCheckResult {
  if (!expected || !current) {
    return { ok: true };
  }
  if (
    current.deploymentId !== expected.deploymentId ||
    current.identityId !== expected.identityId ||
    current.targetId !== expected.targetId
  ) {
    return {
      ok: false,
      code: 'tenure_mismatch',
      reason: `Original-record operation target (${expected.targetId}) conflicts with RuntimeTarget (${current.targetId}).`,
    };
  }
  return { ok: true };
}
