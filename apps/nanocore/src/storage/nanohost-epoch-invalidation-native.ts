import { isDeepStrictEqual } from 'node:util';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type Database from 'better-sqlite3';
import type { z } from 'zod';
import {
  mutateNanoHostRuntimeTarget,
  type NanoHostRuntimeTargetRecord,
  retireNanoHostRuntimeTargetEpoch,
  writeNanoHostRuntimeTargetEpochState,
} from '../runtime/nanohost-runtime-target-records.js';
import { assertControlProductWriter } from './control-store-products.js';
import {
  coversLaterNanoHostReadinessClose,
  type EpochTargetRow,
  epochIntent,
  epochPlacementOfIntent,
  epochReceipt,
  matchesEpochIntent,
  matchesNanoHostEpochReceipt,
  type NanoHostCoveredReadinessClose,
  type NanoHostEpochPlacement,
  readEpochFence,
  readNanoHostPhysicalEpochHistory,
  readRetainedTargetState,
  readTarget,
  type retainedTargetState,
  targetSelection,
  vaultEpochFenceOccurrence,
} from './nanohost-epoch-invalidation.js';
import {
  NanoHostEpochPlacementSchema as epochPlacement,
  type NanoHostRuntimeTargetTransition,
  NanoHostRuntimeTargetTransitionSchema,
} from './nanohost-epoch-invalidation-codecs.js';
import type { NanoHostEpochInvalidation, NanoHostEpochReceipt } from './nanohost-port.js';
import {
  type ControlRuntimeTargetInput,
  type ControlRuntimeTargetResult,
  RuntimeTargetRefusal,
} from './runtime-target-codecs.js';
import type { StorageResult } from './storage-owner.js';

export type { NanoHostRuntimeTargetTransition } from './nanohost-epoch-invalidation-codecs.js';

const recoveryRequired = {
  state: 'unavailable',
  owner: 'nanohost',
  reason: 'recovery-required',
} as const;

function readTransitionTarget(sqlite: Database.Database, input: ControlRuntimeTargetInput) {
  if (input.kind !== 'restart') return readTarget(sqlite, input.targetId);
  const targets = sqlite.prepare(`${targetSelection} LIMIT 2`).all() as EpochTargetRow[];
  if (targets.length > 1)
    throw new RuntimeTargetRefusal('NanoHost restart found multiple configured RuntimeTargets.');
  return targets[0];
}

function assertRetiringTarget(
  target: EpochTargetRow | undefined,
  placement: NanoHostEpochPlacement
) {
  if (
    !target ||
    target.targetId !== placement.runtimeTargetId ||
    target.deploymentId !== placement.deploymentId ||
    String(target.generation) !== placement.generation ||
    target.ready !== 0 ||
    target.freshEmpty !== 0 ||
    target.physicalEpoch !== null
  )
    throw new RuntimeTargetRefusal('NanoHost epoch retirement contradicts the current target.');
}

function readRetirement(
  target: EpochTargetRow | undefined,
  input: ControlRuntimeTargetInput,
  fence: ReturnType<typeof readEpochFence>
): NanoHostEpochPlacement | null {
  if (!target) return null;
  if (
    (input.kind === 'allocate' || input.kind === 'ready') &&
    (input.deploymentId !== target.deploymentId || input.identityId !== target.identityId)
  )
    throw new RuntimeTargetRefusal(
      'NanoHost RuntimeTarget transition identity or deployment conflicts.'
    );
  if (input.kind === 'allocate' && target.generation >= Number.MAX_SAFE_INTEGER)
    throw new RuntimeTargetRefusal('NanoHost RuntimeTarget connection generation overflow.');
  if (input.kind === 'close') {
    if (
      input.closedGeneration > target.generation ||
      (input.authoritativeGeneration !== null && input.authoritativeGeneration > target.generation)
    )
      throw new RuntimeTargetRefusal(
        'NanoHost RuntimeTarget close generation exceeds durable high-water.'
      );
    if (input.closedGeneration !== target.generation) return null;
  }

  if (input.kind === 'ready') {
    if (
      input.connectionGeneration !== target.generation ||
      fence?.placement.generation === String(target.generation)
    ) {
      throw new RuntimeTargetRefusal('The NanoHost RuntimeTarget generation cannot become ready.');
    }
    return target.ready === 0 ? (fence?.placement ?? null) : null;
  }
  if (fence && fence.receipt?.disposition !== 'applied') {
    assertRetiringTarget(target, fence.placement);
    return fence.placement;
  }
  if (!target.ready && !target.freshEmpty && target.physicalEpoch === null)
    return fence?.placement ?? null;
  if (!target.ready || !target.freshEmpty || target.physicalEpoch === null)
    throw new RuntimeTargetRefusal('NanoHost RuntimeTarget readiness facts conflict.');
  return epochPlacement.parse({
    deploymentId: target.deploymentId,
    runtimeTargetId: target.targetId,
    physicalEpoch: target.physicalEpoch,
    generation: String(target.generation),
  });
}

/** Captures the predecessor and its fence on one admitted read before any Core request. */
export function prepareNanoHostRuntimeTargetTransition(
  sqlite: Database.Database,
  input: ControlRuntimeTargetInput,
  occurrenceId: string
): NanoHostRuntimeTargetTransition {
  const target = readTransitionTarget(sqlite, input);
  const fence = readEpochFence(target?.epochFence);
  return NanoHostRuntimeTargetTransitionSchema.parse({
    occurrenceId,
    input,
    predecessor: target
      ? {
          targetId: target.targetId,
          generation: target.generation,
          fence: fence?.placement ?? null,
        }
      : null,
    retirement: readRetirement(target, input, fence),
  });
}

function matchesTransitionPredecessor(
  original: NanoHostRuntimeTargetTransition,
  target: EpochTargetRow | undefined
) {
  const { predecessor } = original;
  return predecessor === null
    ? !target
    : target?.targetId === predecessor.targetId && target.generation === predecessor.generation;
}

function readExactTransitionOutcome(
  original: NanoHostRuntimeTargetTransition,
  state: z.infer<typeof retainedTargetState> | null
) {
  const last = state?.lastTransition;
  if (last?.occurrenceId !== original.occurrenceId) return null;
  return last.originalDigest === sha256CanonicalJson(original)
    ? ({ state: 'ready', value: last.result } as const)
    : recoveryRequired;
}

/** Recovers the exact outcome or checks that the original is still pending before Core contact. */
export function inspectNanoHostRuntimeTargetTransition(
  sqlite: Database.Database,
  input: NanoHostRuntimeTargetTransition
): StorageResult<
  'nanohost',
  { state: 'pending' } | { state: 'committed'; result: ControlRuntimeTargetResult }
> {
  const original = NanoHostRuntimeTargetTransitionSchema.parse(input);
  const target = readTransitionTarget(sqlite, original.input);
  const retained = readRetainedTargetState(target?.epochFence);
  const outcome = readExactTransitionOutcome(original, retained);
  if (outcome)
    return outcome.state === 'ready'
      ? { state: 'ready', value: { state: 'committed', result: outcome.value } }
      : outcome;

  const fence = retained?.placement ?? null;
  if (
    !matchesTransitionPredecessor(original, target) ||
    (!isDeepStrictEqual(fence, original.predecessor?.fence ?? null) &&
      !isDeepStrictEqual(fence, original.retirement))
  ) {
    return recoveryRequired;
  }
  return { state: 'ready', value: { state: 'pending' } };
}

/** Independently verifies the exact durable readiness hold from an admitted existing-only read. */
export function verifyNanoHostRetiringPlacement(
  sqlite: Database.Database,
  placement: NanoHostEpochPlacement
): boolean {
  const target = readTarget(sqlite, placement.runtimeTargetId);
  const fence = readEpochFence(target?.epochFence);
  if (
    !fence ||
    fence.receipt?.disposition === 'applied' ||
    !isDeepStrictEqual(fence.placement, placement)
  )
    return false;
  assertRetiringTarget(target, placement);
  return true;
}

/** Verifies the acknowledged close of the exact original physical placement. */
export function hasAcknowledgedNanoHostClosedPlacement(
  sqlite: Database.Database,
  target: NanoHostRuntimeTargetRecord | null,
  placement: NanoHostEpochPlacement
): boolean {
  if (
    !target ||
    target.targetId !== placement.runtimeTargetId ||
    target.deploymentId !== placement.deploymentId ||
    String(target.connectionGeneration) !== placement.generation ||
    target.ready ||
    target.freshEmpty ||
    !target.predecessorFenced ||
    target.physicalEpoch !== null
  )
    return false;
  const history = readNanoHostPhysicalEpochHistory(sqlite, placement);
  return !!history && history.closedUpToGeneration >= Number(placement.generation);
}

/** Independently verifies the exact original intent under the native readiness hold. */
export function verifyNanoHostStagedEpochInvalidation(
  sqlite: Database.Database,
  intent: NanoHostEpochInvalidation
): boolean {
  const target = readTarget(sqlite, intent.target.runtimeTargetId);
  const fence = readEpochFence(target?.epochFence);
  if (
    !fence ||
    fence.receipt ||
    !isDeepStrictEqual(fence.intent, intent) ||
    !matchesEpochIntent(fence.placement, intent)
  )
    return false;
  assertRetiringTarget(target, fence.placement);
  return true;
}

/** Closes readiness and retains the exact retiring placement before Core reserves its holder set. */
export function beginNanoHostEpochRetirement(
  sqlite: Database.Database,
  input: NanoHostEpochPlacement
): void {
  assertControlProductWriter(sqlite);
  const placement = epochPlacement.parse(input);
  const target = readTarget(sqlite, placement.runtimeTargetId);
  if (
    !target ||
    target.deploymentId !== placement.deploymentId ||
    String(target.generation) !== placement.generation
  )
    throw new RuntimeTargetRefusal('NanoHost epoch retirement has no exact target generation.');

  const previous = readRetainedTargetState(target.epochFence);
  if (previous?.placement && isDeepStrictEqual(previous.placement, placement)) {
    assertRetiringTarget(target, placement);
    return;
  }
  if (
    target.ready !== 1 ||
    target.freshEmpty !== 1 ||
    target.physicalEpoch !== placement.physicalEpoch ||
    (previous?.placement &&
      (previous.receipt?.disposition !== 'applied' ||
        previous.placement.generation === placement.generation))
  )
    throw new RuntimeTargetRefusal('NanoHost epoch retirement conflicts with the current target.');

  const fence = {
    schemaVersion: 1,
    placement,
    intent: null,
    receipt: null,
    lastTransition: previous?.lastTransition,
  };
  if (
    !retireNanoHostRuntimeTargetEpoch(
      { sqlite },
      {
        targetId: placement.runtimeTargetId,
        deploymentId: placement.deploymentId,
        identityId: target.identityId,
        generation: target.generation,
        physicalEpoch: placement.physicalEpoch,
        expected: target.epochFence,
        next: JSON.stringify(fence),
      }
    )
  )
    throw new RuntimeTargetRefusal('NanoHost epoch retirement lost its original target.');
}

function replaceTargetState(
  sqlite: Database.Database,
  original: EpochTargetRow,
  next: z.infer<typeof retainedTargetState>
): void {
  if (!writeNanoHostRuntimeTargetEpochState({ sqlite }, original, JSON.stringify(next)))
    throw new RuntimeTargetRefusal('NanoHost epoch fence lost its original record.');
}

/** Stages the exact intent returned by the Core holder reservation. */
export function stageNanoHostEpochInvalidation(
  sqlite: Database.Database,
  input: NanoHostEpochInvalidation
): void {
  assertControlProductWriter(sqlite);
  const intent = epochIntent.parse(input);
  const target = readTarget(sqlite, intent.target.runtimeTargetId);
  const fence = readEpochFence(target?.epochFence);
  if (!target || !fence || !matchesEpochIntent(fence.placement, intent))
    throw new RuntimeTargetRefusal('NanoHost epoch fence intent has no exact retiring placement.');
  if (fence.intent) {
    if (!isDeepStrictEqual(fence.intent, intent))
      throw new RuntimeTargetRefusal('NanoHost epoch fence intent replay conflicts.');
    return;
  }
  assertRetiringTarget(target, fence.placement);
  replaceTargetState(sqlite, target, {
    ...fence,
    intent,
  });
}

function readCurrentEpochFence(sqlite: Database.Database) {
  const targets = sqlite
    .prepare(`${targetSelection} WHERE vault_epoch_fence_json IS NOT NULL LIMIT 2`)
    .all() as EpochTargetRow[];
  if (targets.length > 1)
    throw new RuntimeTargetRefusal('NanoHost epoch fence target is ambiguous.');
  const target = targets[0];
  const fence = readEpochFence(target?.epochFence);
  if (fence && fence.receipt?.disposition !== 'applied')
    assertRetiringTarget(target, fence.placement);
  return fence;
}

/** Recovers the original intent by ID after restart or a lost acknowledgement. */
export function readNanoHostEpochInvalidation(
  sqlite: Database.Database,
  requestId: string
): NanoHostEpochInvalidation | null {
  const fence = readCurrentEpochFence(sqlite);
  return fence?.intent &&
    matchesEpochIntent(fence.placement, fence.intent) &&
    fence.intent.requestId === requestId
    ? fence.intent
    : null;
}

/** Writes only a new Epoch, a higher closure watermark, or the first successor qualification. */
function writePhysicalEpochHistory(
  sqlite: Database.Database,
  placement: Omit<NanoHostEpochPlacement, 'generation'>,
  closed: number,
  qualification?: { readonly successor: string; readonly proof: string }
): boolean {
  return (
    sqlite
      .prepare(`INSERT INTO nanohost_physical_epochs
    (deployment_id, runtime_target_id, physical_epoch, closed_up_to_generation, fenced_by_epoch, fence_proof_ref)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (deployment_id, runtime_target_id, physical_epoch) DO UPDATE SET
    closed_up_to_generation=MAX(closed_up_to_generation, excluded.closed_up_to_generation),
    fenced_by_epoch=COALESCE(fenced_by_epoch, excluded.fenced_by_epoch),
    fence_proof_ref=COALESCE(fence_proof_ref, excluded.fence_proof_ref)
    WHERE closed_up_to_generation < excluded.closed_up_to_generation OR
      (fenced_by_epoch IS NULL AND excluded.fenced_by_epoch IS NOT NULL)`)
      .run(
        placement.deploymentId,
        placement.runtimeTargetId,
        placement.physicalEpoch,
        closed,
        qualification?.successor ?? null,
        qualification?.proof ?? null
      ).changes === 1
  );
}

/** Grows the Host watermark only for an admitted close, not for a staged Vault retirement. */
function recordPhysicalEpochClose(
  sqlite: Database.Database,
  placement: NanoHostEpochPlacement
): void {
  const generation = Number(placement.generation);
  if (
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    !readNanoHostPhysicalEpochHistory(sqlite, placement)
  )
    throw new RuntimeTargetRefusal('NanoHost close has no exact admitted physical Epoch.');
  writePhysicalEpochHistory(sqlite, placement, generation);
}

/** Commits authenticated successor qualification independently of Vault holder receipts. */
function recordPhysicalEpochReadiness(
  sqlite: Database.Database,
  input: Extract<ControlRuntimeTargetInput, { kind: 'ready' }>,
  predecessor: NanoHostEpochPlacement | null
): void {
  const { deploymentId, targetId, physicalEpoch, connectionGeneration, receiptStoreId } = input;
  const placement = { deploymentId, runtimeTargetId: targetId, physicalEpoch };
  const current = readNanoHostPhysicalEpochHistory(sqlite, placement);
  if (current?.fencedByEpoch || (current && current.closedUpToGeneration >= connectionGeneration))
    throw new RuntimeTargetRefusal('A closed NanoHost placement cannot become ready.');
  if (!current && !writePhysicalEpochHistory(sqlite, placement, 0))
    throw new RuntimeTargetRefusal('NanoHost readiness has invalid physical Epoch history.');
  if (!predecessor || predecessor.physicalEpoch === physicalEpoch) return;
  if (predecessor.runtimeTargetId !== targetId || predecessor.deploymentId !== deploymentId)
    throw new RuntimeTargetRefusal('NanoHost successor has a foreign predecessor.');
  const history = readNanoHostPhysicalEpochHistory(sqlite, predecessor);
  // A ready Host can observe an older unqualified origin, but may not certify it.
  if (!history || history.closedUpToGeneration < Number(predecessor.generation)) return;
  if (history.fencedByEpoch === physicalEpoch) return;
  if (history.fencedByEpoch !== null)
    throw new RuntimeTargetRefusal('NanoHost Epoch has a different qualified successor.');
  const proof = sha256CanonicalJson({
    original: predecessor,
    placement,
    connectionGeneration,
    receiptStoreId,
  });
  if (
    !writePhysicalEpochHistory(sqlite, predecessor, history.closedUpToGeneration, {
      successor: physicalEpoch,
      proof,
    })
  )
    throw new RuntimeTargetRefusal('NanoHost successor qualification changed.');
}

/** Reads the delegated holder's replay for the staged placement, not Host closure evidence. */
export function readClosedNanoHostEpochCoverage(
  sqlite: Database.Database,
  placement: NanoHostEpochPlacement
): NanoHostCoveredReadinessClose | null {
  const fence = readEpochFence(readTarget(sqlite, placement.runtimeTargetId)?.epochFence);
  const receipt = fence?.receipt;
  return fence &&
    receipt?.disposition === 'applied' &&
    isDeepStrictEqual(fence.placement, placement) &&
    coversLaterNanoHostReadinessClose(epochPlacementOfIntent(receipt.intent), placement)
    ? { kind: 'covered-close', placement, receipt }
    : null;
}

/** Recovers an unresolved retirement before or after the holder reservation. */
export function readPendingNanoHostEpochRetirement(
  sqlite: Database.Database
): NanoHostEpochPlacement | null {
  const fence = readCurrentEpochFence(sqlite);
  return fence && fence.receipt?.disposition !== 'applied' ? fence.placement : null;
}

/** Records the deciding receipt exactly once against the staged native generation. */
export function settleNanoHostEpochInvalidation(
  sqlite: Database.Database,
  input: NanoHostEpochReceipt,
  coveredPlacement?: NanoHostEpochPlacement
): void {
  assertControlProductWriter(sqlite);
  const receipt = epochReceipt.parse(input);
  const targetId = receipt.intent.target.runtimeTargetId;
  const target = readTarget(sqlite, targetId);
  const fence = readEpochFence(target?.epochFence);
  if (coveredPlacement) {
    const placement = epochPlacement.parse(coveredPlacement);
    const original = epochPlacementOfIntent(receipt.intent);
    if (
      !target ||
      !fence ||
      !isDeepStrictEqual(fence.placement, placement) ||
      receipt.disposition !== 'applied' ||
      !coversLaterNanoHostReadinessClose(original, placement) ||
      !matchesEpochIntent(original, receipt.intent) ||
      !matchesNanoHostEpochReceipt(receipt.intent, receipt)
    )
      throw new RuntimeTargetRefusal('NanoHost covered close conflicts with its staged placement.');
    if (fence.intent || fence.receipt) {
      if (!isDeepStrictEqual(fence.receipt, receipt))
        throw new RuntimeTargetRefusal(
          'NanoHost covered close conflicts with its original receipt.'
        );
      return;
    }
    assertRetiringTarget(target, placement);
    replaceTargetState(sqlite, target, { ...fence, intent: receipt.intent, receipt });
    return;
  }
  if (
    !target ||
    !fence?.intent ||
    !matchesEpochIntent(fence.placement, receipt.intent) ||
    !matchesNanoHostEpochReceipt(fence.intent, receipt)
  )
    throw new RuntimeTargetRefusal('NanoHost epoch fence receipt has no exact original intent.');
  if (fence.receipt) {
    if (!isDeepStrictEqual(fence.receipt, receipt))
      throw new RuntimeTargetRefusal('NanoHost epoch fence receipt replay conflicts.');
    return;
  }
  assertRetiringTarget(target, fence.placement);
  replaceTargetState(sqlite, target, { ...fence, receipt });
}

/** Guards generation replacement and prevents a fenced generation from returning to readiness. */
function assertNanoHostEpochTransition(
  target: EpochTargetRow | undefined,
  retained: z.infer<typeof retainedTargetState> | null,
  input: ControlRuntimeTargetInput
): void {
  if (!target || input.kind === 'close' || input.kind === 'restart') return;

  const fence = retained?.placement;
  if (fence && retained?.receipt?.disposition !== 'applied')
    throw new RuntimeTargetRefusal('NanoHost epoch fence has no applied Vault receipt.');
  if (input.kind === 'ready') {
    if (fence?.generation === String(input.connectionGeneration))
      throw new RuntimeTargetRefusal('The invalidated NanoHost generation cannot become ready.');
    return;
  }
  if (target.physicalEpoch !== null)
    throw new RuntimeTargetRefusal(
      'The current NanoHost epoch must be fenced before invalidation.'
    );
}

/** Applies one target occurrence, including the Host close/readiness projection, atomically. */
export function applyNanoHostRuntimeTargetMutation(
  sqlite: Database.Database,
  input: NanoHostRuntimeTargetTransition
): StorageResult<'nanohost', ControlRuntimeTargetResult> {
  assertControlProductWriter(sqlite);
  const original = NanoHostRuntimeTargetTransitionSchema.parse(input);
  const facts = original.input;
  let target = readTransitionTarget(sqlite, facts);
  let retained = readRetainedTargetState(target?.epochFence);

  const outcome = readExactTransitionOutcome(original, retained);
  if (outcome) return outcome;

  let fence = retained?.placement ?? null;
  const expectedFence = original.retirement ?? original.predecessor?.fence ?? null;
  const closes = facts.kind === 'close' || facts.kind === 'restart';
  if (
    !matchesTransitionPredecessor(original, target) ||
    (!isDeepStrictEqual(fence, expectedFence) &&
      (!closes || !isDeepStrictEqual(fence, original.predecessor?.fence ?? null)))
  ) {
    return recoveryRequired;
  }

  let closedPlacement: NanoHostEpochPlacement | null = null;
  if (closes && target) {
    const closingGeneration = facts.kind === 'restart' ? target.generation : facts.closedGeneration;
    if (target.ready && closingGeneration === target.generation && original.retirement) {
      // Close readiness and retain the original coordinates for a later Vault owner pass.
      beginNanoHostEpochRetirement(sqlite, original.retirement);
      target = readTransitionTarget(sqlite, facts);
      retained = readRetainedTargetState(target?.epochFence);
      fence = retained?.placement ?? null;
    }
    if (target?.ready === 0 && fence?.generation === String(closingGeneration)) {
      // The exact retiring placement can still close after an allocation but before readiness.
      // An unrelated stale disconnect cannot advance any Host history.
      closedPlacement = fence;
    }
  }

  assertNanoHostEpochTransition(target, retained, facts);
  const value = mutateNanoHostRuntimeTarget({ sqlite }, facts);
  if (value) {
    if (closedPlacement) recordPhysicalEpochClose(sqlite, closedPlacement);
    if (facts.kind === 'ready') recordPhysicalEpochReadiness(sqlite, facts, fence);
    replaceTargetState(
      sqlite,
      {
        targetId: value.targetId,
        identityId: value.identityId,
        deploymentId: value.deploymentId,
        physicalEpoch: value.physicalEpoch,
        generation: value.connectionGeneration,
        ready: value.ready ? 1 : 0,
        freshEmpty: value.freshEmpty ? 1 : 0,
        epochFence: target?.epochFence ?? null,
      },
      {
        schemaVersion: 1,
        placement: fence,
        intent: retained?.intent ?? null,
        receipt: retained?.receipt ?? null,
        lastTransition: {
          occurrenceId: original.occurrenceId,
          originalDigest: sha256CanonicalJson(original),
          result: value,
        },
      }
    );
  }
  return { state: 'ready', value };
}
