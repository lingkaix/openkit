import { isDeepStrictEqual } from 'node:util';
import { verifyLifecycleGate } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type Database from 'better-sqlite3';
import type { z } from 'zod';
import {
  getNanoHostRuntimeTarget,
  mutateNanoHostRuntimeTarget,
  type NanoHostLossEvent,
  type NanoHostRuntimeTargetRecord,
  nanoHostLeaseStillHeld,
  retireNanoHostRuntimeTargetEpoch,
  writeNanoHostRuntimeTargetEpochState,
} from '../runtime/nanohost-runtime-target-records.js';
import { assertControlProductWriter } from './control-store-product-records.js';
import type {
  CoreWriteOriginalKey,
  CoreWriteReadbackEvidence,
  HostTenurePredicateRegistry,
  StorageResult,
} from './core-write-ports.js';
import { readDecidingReceiptAsEvidence, readDecidingReceiptRow } from './core-write-ports.js';
import {
  commitInSingleFileTransaction,
  notifyHostLossInTransaction,
} from './lifecycle-commit-p03.js';
import {
  coversLaterNanoHostReadinessClose,
  type EpochTargetRow,
  epochIntent,
  epochPlacementOfIntent,
  epochReceipt,
  evaluateCurrentReadyHostTenure,
  evaluateOriginalRecordHostTenure,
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

export type { NanoHostRuntimeTargetTransition } from './nanohost-epoch-invalidation-codecs.js';
export { prepareNanoHostRuntimeTargetTransition } from './nanohost-epoch-transition-prep.js';

import {
  assertRetiringTarget,
  readRetirement,
  readTransitionTarget,
} from './nanohost-epoch-transition-prep.js';

const recoveryRequired = {
  state: 'unavailable',
  owner: 'nanohost',
  reason: 'recovery-required',
} as const;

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
  input: NanoHostEpochPlacement,
  onHostLoss?: (sqlite: Database.Database, loss: NanoHostLossEvent) => void,
  lease?: {
    readonly observedAt: string;
    readonly expectedObservedAt?: string | undefined;
    readonly leaseTtlMs?: number | undefined;
  }
): boolean {
  assertControlProductWriter(sqlite);
  const placement = epochPlacement.parse(input);
  return commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const target = readTarget(db, placement.runtimeTargetId);
      if (
        !target ||
        target.deploymentId !== placement.deploymentId ||
        String(target.generation) !== placement.generation
      )
        throw new RuntimeTargetRefusal('NanoHost epoch retirement has no exact target generation.');

      const previous = readRetainedTargetState(target.epochFence);
      if (previous?.placement && isDeepStrictEqual(previous.placement, placement)) {
        assertRetiringTarget(target, placement);
        return { kind: 'idempotent', value: true };
      }
      const holdingEpoch =
        target.ready === 1 || (target.lifecycleState === 'Online' && target.reattachPending === 1);
      if (
        !holdingEpoch ||
        target.physicalEpoch !== placement.physicalEpoch ||
        (previous?.placement &&
          (previous.receipt?.disposition !== 'applied' ||
            previous.placement.generation === placement.generation))
      )
        throw new RuntimeTargetRefusal(
          'NanoHost epoch retirement conflicts with the current target.'
        );
      if (lease && target.lifecycleState === 'Online') {
        const current = getNanoHostRuntimeTarget({ sqlite: db }, placement.runtimeTargetId);
        if (current && nanoHostLeaseStillHeld(current.observedAt, lease)) {
          return { kind: 'idempotent', value: false };
        }
      }
      return { kind: 'proceed', evidence: { target, previous } };
    },
    ({ target }) => {
      if (target.lifecycleState === 'Online') {
        verifyLifecycleGate({
          ownerModule: 'Hosts',
          object: 'Host',
          edgeId: 'H1',
          originalKey: placement.runtimeTargetId,
          currentState: 'Online',
          nextState: 'Unreachable',
          versionEvidence: {
            kind: 'revision',
            expected: target.generation,
            actual: target.generation,
          },
          liveAuthority: true,
        });
      }
    },
    (db, { target, previous }) => {
      const unclosedReady = readActiveReadyPlacement(target, previous);
      const fence = {
        schemaVersion: 1,
        placement,
        intent: null,
        receipt: null,
        ...(unclosedReady && unclosedReady.physicalEpoch === placement.physicalEpoch
          ? { readyPlacement: unclosedReady }
          : {}),
        lastTransition: previous?.lastTransition,
      };
      if (
        !retireNanoHostRuntimeTargetEpoch(
          { sqlite: db },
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

      const lossEvent = {
        targetId: placement.runtimeTargetId,
        lostPhysicalEpoch: placement.physicalEpoch,
        observedAt: new Date().toISOString(),
      };
      if (onHostLoss) onHostLoss(db, lossEvent);
      else notifyHostLossInTransaction({ db, ...lossEvent });
      return true;
    }
  );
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
  // On reattach the Vault retirement uses the new connection generation. Only
  // the Host's original close watermark can cover a Create on the old Epoch.
  if (
    !history ||
    history.closedUpToGeneration < 1 ||
    history.closedUpToGeneration >= connectionGeneration ||
    (Number(predecessor.generation) !== connectionGeneration &&
      history.closedUpToGeneration < Number(predecessor.generation))
  )
    return;
  if (history.fencedByEpoch === physicalEpoch) return;
  if (history.fencedByEpoch !== null)
    throw new RuntimeTargetRefusal('NanoHost Epoch has a different qualified successor.');
  const proof = sha256CanonicalJson({
    original: { ...predecessor, generation: String(history.closedUpToGeneration) },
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

/** Identifies the exact generation that held readiness on the current or retiring Epoch. */
function readActiveReadyPlacement(
  target: EpochTargetRow | undefined,
  retained: z.infer<typeof retainedTargetState> | null
): NanoHostEpochPlacement | null {
  if (!target) return null;
  if (target.ready === 1 && target.physicalEpoch !== null) {
    return {
      deploymentId: target.deploymentId,
      runtimeTargetId: target.targetId,
      physicalEpoch: target.physicalEpoch,
      generation: String(target.generation),
    };
  }
  const ready = retained?.readyPlacement;
  if (
    !ready ||
    ready.deploymentId !== target.deploymentId ||
    ready.runtimeTargetId !== target.targetId
  ) {
    return null;
  }
  const readyGeneration = Number(ready.generation);
  if (
    target.physicalEpoch !== null &&
    target.lifecycleState === 'Online' &&
    target.reattachPending === 1 &&
    ready.physicalEpoch === target.physicalEpoch &&
    readyGeneration < target.generation
  ) {
    return ready;
  }
  if (
    target.physicalEpoch === null &&
    retained?.placement?.physicalEpoch === ready.physicalEpoch &&
    readyGeneration <= target.generation
  ) {
    return ready;
  }
  return null;
}

/** Guards generation replacement and prevents a fenced generation from returning to readiness. */
function assertNanoHostEpochTransition(
  target: EpochTargetRow | undefined,
  retained: z.infer<typeof retainedTargetState> | null,
  input: ControlRuntimeTargetInput
): void {
  if (
    !target ||
    input.kind === 'close' ||
    input.kind === 'restart' ||
    input.kind === 'lease-expired' ||
    input.kind === 'fence'
  )
    return;

  const fence = retained?.placement;
  if (fence && retained?.receipt?.disposition !== 'applied')
    throw new RuntimeTargetRefusal('NanoHost epoch fence has no applied Vault receipt.');
  if (input.kind === 'ready') {
    if (
      fence?.generation === String(input.connectionGeneration) &&
      fence.physicalEpoch === input.physicalEpoch
    )
      throw new RuntimeTargetRefusal('The invalidated NanoHost generation cannot become ready.');
    return;
  }
  if (target.physicalEpoch !== null && target.lifecycleState !== 'Online')
    throw new RuntimeTargetRefusal(
      'The current NanoHost epoch must be fenced before invalidation.'
    );
}

/** Applies one target occurrence, including the Host close/readiness projection, atomically. */
export function applyNanoHostRuntimeTargetMutation(
  sqlite: Database.Database,
  input: NanoHostRuntimeTargetTransition,
  onHostLoss?: (sqlite: Database.Database, loss: NanoHostLossEvent) => void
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
  const retiresHost = facts.kind === 'lease-expired' || facts.kind === 'fence';
  if (
    !matchesTransitionPredecessor(original, target) ||
    (!isDeepStrictEqual(fence, expectedFence) &&
      (!retiresHost || !isDeepStrictEqual(fence, original.predecessor?.fence ?? null)))
  ) {
    return recoveryRequired;
  }

  const activeReadyPlacement = readActiveReadyPlacement(target, retained);
  let closedPlacement: NanoHostEpochPlacement | null = null;
  // Only closing the exact generation that held readiness on the retained Epoch
  // advances its Host watermark; allocation and discarded-candidate closes cannot.
  if (
    facts.kind === 'close' &&
    target &&
    activeReadyPlacement !== null &&
    String(facts.closedGeneration) === activeReadyPlacement.generation &&
    facts.authoritativeGeneration !== facts.closedGeneration
  ) {
    closedPlacement = activeReadyPlacement;
  }
  let preRetiredEpoch: string | null = null;
  if (retiresHost && target) {
    const closingGeneration = target.generation;
    const holdsEpoch =
      target.ready === 1 || (target.lifecycleState === 'Online' && target.reattachPending === 1);
    if (holdsEpoch && closingGeneration === target.generation && original.retirement) {
      preRetiredEpoch = target.physicalEpoch;
      const lease =
        facts.kind === 'lease-expired'
          ? {
              observedAt: facts.observedAt,
              expectedObservedAt: facts.expectedObservedAt,
              leaseTtlMs: facts.leaseTtlMs,
            }
          : undefined;
      // Read the original lease and the latest heartbeat in this retirement transaction.
      const retired = beginNanoHostEpochRetirement(sqlite, original.retirement, undefined, lease);
      if (facts.kind === 'lease-expired' && !retired) {
        return {
          state: 'ready',
          value: getNanoHostRuntimeTarget({ sqlite }, facts.targetId),
        };
      }
      target = readTransitionTarget(sqlite, facts);
      retained = readRetainedTargetState(target?.epochFence);
      fence = retained?.placement ?? null;
    }
    if (target?.ready === 0 && fence?.generation === String(closingGeneration)) {
      closedPlacement = fence;
    }
  }

  assertNanoHostEpochTransition(target, retained, facts);
  let lossFired = false;
  const emitLoss = (loss: NanoHostLossEvent) => {
    lossFired = true;
    if (onHostLoss) onHostLoss(sqlite, loss);
    else notifyHostLossInTransaction({ db: sqlite, ...loss });
  };
  const value = mutateNanoHostRuntimeTarget({ sqlite }, facts, emitLoss);
  if (value && preRetiredEpoch !== null && !lossFired) {
    emitLoss({
      targetId: value.targetId,
      lostPhysicalEpoch: preRetiredEpoch,
      observedAt: facts.observedAt,
    });
  }
  if (value) {
    if (closedPlacement) recordPhysicalEpochClose(sqlite, closedPlacement);
    if (facts.kind === 'ready') recordPhysicalEpochReadiness(sqlite, facts, fence);
    const nextReadyPlacement: NanoHostEpochPlacement | null =
      value.ready && value.physicalEpoch !== null
        ? {
            deploymentId: value.deploymentId,
            runtimeTargetId: value.targetId,
            physicalEpoch: value.physicalEpoch,
            generation: String(value.connectionGeneration),
          }
        : (facts.kind === 'allocate' || facts.kind === 'close') &&
            activeReadyPlacement !== null &&
            closedPlacement === null &&
            (value.physicalEpoch === activeReadyPlacement.physicalEpoch ||
              (value.physicalEpoch === null &&
                fence?.physicalEpoch === activeReadyPlacement.physicalEpoch))
          ? activeReadyPlacement
          : null;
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
        ...(nextReadyPlacement ? { readyPlacement: nextReadyPlacement } : {}),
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

/**
 * Dispatches standard tenure checks strictly from the single C0 discipline table
 * (`HOST_AUTHORITY_OPERATION_DISCIPLINE` in `core-write-tenure.ts`), removing any second
 * copy of the discipline choice in `HOST_TENURE_PREDICATE_REGISTRY` (`04:30Z SUP-ANSWER`).
 */
function evaluateHostTenureByDiscipline(input: {
  readonly discipline:
    | 'current-ready-and-connection'
    | 'worker-control'
    | 'original-connection-close'
    | 'original-record-or-allocation';
  readonly expected: Parameters<typeof evaluateCurrentReadyHostTenure>[0];
  readonly current: Parameters<typeof evaluateCurrentReadyHostTenure>[1];
}) {
  if (input.discipline === 'current-ready-and-connection') {
    return evaluateCurrentReadyHostTenure(input.expected, input.current);
  }
  if (input.discipline === 'original-connection-close') {
    if (input.expected === null) {
      return evaluateOriginalRecordHostTenure(input.expected, input.current);
    }
    const base = evaluateOriginalRecordHostTenure(input.expected, input.current);
    if (!base.ok) return base;
    if (
      input.current &&
      input.current.ready &&
      input.current.connectionGeneration !== input.expected.connectionGeneration
    ) {
      return {
        ok: false as const,
        code: 'tenure_mismatch' as const,
        reason: `Close session generation (${input.expected.connectionGeneration}) does not match current Ready generation (${input.current.connectionGeneration}).`,
      };
    }
    return { ok: true as const };
  }
  if (input.discipline === 'worker-control') {
    // Worker-control writes are authenticated by Worker lineage, admitted binding, tokenHash, lease, and sequence
    // inside the worker transaction; they never require a live Host connection binding (A-P3, D12).
    return input.expected === null
      ? { ok: true as const }
      : evaluateOriginalRecordHostTenure(input.expected, input.current);
  }
  return evaluateOriginalRecordHostTenure(input.expected, input.current);
}

/**
 * Exhaustive 39-operation Host-authority tenure predicate registry (W5, D1-W5, D1-W11-5, A11).
 * Single authoritative owner in C2b (`01:10Z SUP-ANSWER (3)`); imported directly by `control-store-worker.ts`.
 * Every entry in `HOST_AUTHORITY_OPERATION_DISCIPLINE` is registered explicitly with ZERO default fallback,
 * reading its discipline from the one C0 table in `core-write-tenure.ts`.
 */
export const HOST_TENURE_PREDICATE_REGISTRY: HostTenurePredicateRegistry = Object.freeze({
  'core-journal.host-desired-objects.apply-sync': evaluateHostTenureByDiscipline,
  'core-journal.host-desired-objects.upsert': evaluateHostTenureByDiscipline,
  'core-journal.host-desired-objects.advance-want': evaluateHostTenureByDiscipline,
  'core-journal.host-desired-objects.admit-sandbox-allocation': evaluateHostTenureByDiscipline,
  'core-journal.host-desired-objects.withdraw-core-sandbox-allocation':
    evaluateHostTenureByDiscipline,
  'core-journal.host-desired-objects.complete-handoff': evaluateHostTenureByDiscipline,
  'core-journal.image-intent': evaluateHostTenureByDiscipline,
  'core-journal.image-result': evaluateHostTenureByDiscipline,
  'core-journal.image-abandon': evaluateHostTenureByDiscipline,
  'core-journal.idle-intent': ({ expected, current }) => {
    // 02:12Z SUP-ANSWER INT1 (2): idle-intent is a server-side cleanup write with no Host-session
    // connection binding; enforce exact Ready + predecessorFenced + physicalEpoch without weakening.
    if (!current) {
      return {
        ok: false,
        code: 'target_not_ready',
        reason: 'Core idle-intent requires a Ready RuntimeTarget in the fresh Native snapshot.',
      };
    }
    if (!current.ready || !current.predecessorFenced || current.physicalEpoch === null) {
      return {
        ok: false,
        code: 'target_not_ready',
        reason: `RuntimeTarget ${current.targetId} is not ready or predecessor is not fenced for idle-intent.`,
      };
    }
    if (expected) {
      if (
        current.deploymentId !== expected.deploymentId ||
        current.identityId !== expected.identityId ||
        current.targetId !== expected.targetId
      ) {
        return {
          ok: false,
          code: 'tenure_mismatch',
          reason: `RuntimeTarget identity (${current.targetId}) conflicts with idle-intent target (${expected.targetId}).`,
        };
      }
      if (current.physicalEpoch !== expected.physicalEpoch) {
        return {
          ok: false,
          code: 'epoch_fenced',
          reason: `RuntimeTarget physicalEpoch (${current.physicalEpoch}) conflicts with idle-intent Epoch (${expected.physicalEpoch}).`,
        };
      }
    }
    return { ok: true };
  },
  'core-journal.idle-delete-scope': evaluateHostTenureByDiscipline,
  'core-journal.idle-delete-result': evaluateHostTenureByDiscipline,
  'core-journal.idle-settle': evaluateHostTenureByDiscipline,
  'core-journal.retirement-inspection-intent': evaluateHostTenureByDiscipline,
  'core-journal.retirement-inspection-scope': evaluateHostTenureByDiscipline,
  'core-journal.retirement-inspection-result': evaluateHostTenureByDiscipline,
  'core-journal.containment-intent': evaluateHostTenureByDiscipline,
  'core-journal.containment-stop-outcome': evaluateHostTenureByDiscipline,
  'core-journal.sandbox-release-refusal': evaluateHostTenureByDiscipline,
  'core-journal.sandbox-release-refusal-handoff': evaluateHostTenureByDiscipline,
  'nanohost-owner.runtime-target': evaluateHostTenureByDiscipline,
  'nanohost-owner.runtime-target.close': evaluateHostTenureByDiscipline,
  'nanohost-owner.transport': evaluateHostTenureByDiscipline,
  'nanohost-owner.stage-invalidation': evaluateHostTenureByDiscipline,
  'nanohost-owner.settle-invalidation': evaluateHostTenureByDiscipline,
  'nanohost-owner.begin-retirement': evaluateHostTenureByDiscipline,
  'nanohost-owner.harness-lifecycle': evaluateHostTenureByDiscipline,
  'nanohost-owner.harness-turn-lifecycle': evaluateHostTenureByDiscipline,
  'nanohost-owner.harness-idle-sandbox': evaluateHostTenureByDiscipline,
  'nanohost-owner.worker-storage-binding': evaluateHostTenureByDiscipline,
  'nanohost-owner.worker-storage-purge': evaluateHostTenureByDiscipline,
  'nanohost-owner.backend-session': evaluateHostTenureByDiscipline,
  'nanohost-owner.backend-session-materialize': evaluateHostTenureByDiscipline,
  'nanohost-owner.worker-image': evaluateHostTenureByDiscipline,
  'nanohost-owner.prepared-image-result': evaluateHostTenureByDiscipline,
  'nanohost-owner.task-ingress-close': evaluateHostTenureByDiscipline,
  'nanohost-owner.recovery-classification': evaluateHostTenureByDiscipline,
  'nanohost-owner.cleanup-only-classification': evaluateHostTenureByDiscipline,
  'nanohost-owner.sandbox-release-refusal-drain': evaluateHostTenureByDiscipline,
  'nanohost-owner.sandbox-release-refusal-detach': evaluateHostTenureByDiscipline,
  'nanohost-owner.undelivered-refusal-successor': evaluateHostTenureByDiscipline,
  'nanohost-epoch-kernel.transition': evaluateHostTenureByDiscipline,
  'worker-control-heartbeat': evaluateHostTenureByDiscipline,
  'worker-control-record': evaluateHostTenureByDiscipline,
  'worker-control-final-status': evaluateHostTenureByDiscipline,
});

/**
 * W8 / A-P5 product readback for NanoHost Native extension SQLite records.
 * Reads strictly from Native's existing receipt owner (`lifecycle_original_commits`) and
 * `nanohost_runtime_targets.lastTransition`, never guessing from mutable domain rows.
 * Defaults `writerRealEndObserved` strictly to `false` (Static Rule 6).
 */
export function readbackNanoHostNativeByOriginalKey(
  nativeSqlite: Database.Database,
  originalKey: CoreWriteOriginalKey,
  options?: {
    readonly inputDigest?: string | undefined;
    readonly expectedDigest?: string | undefined;
    readonly writerRealEndObserved?: boolean | undefined;
  }
): CoreWriteReadbackEvidence {
  const key = originalKey.key;
  const expectedDigest = options?.expectedDigest ?? options?.inputDigest;
  const reportDigest = expectedDigest ?? '';
  const hasTable = (name: string): boolean =>
    nativeSqlite
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) !== undefined;

  // 1. Check Native's existing receipt owner (`lifecycle_original_commits`) under internal verb scope (A-P5, D6).
  // When `options` is supplied, enforce non-empty `expectedDigest` via `readDecidingReceiptAsEvidence` (DA22).
  // When `options` is omitted (2-arg on-disk inspection), return the deciding receipt row with its stored digest (A21, D1, D6).
  if (options !== undefined) {
    const receiptEvidence = readDecidingReceiptAsEvidence(
      nativeSqlite,
      'nanohost-native-original-owner',
      originalKey,
      expectedDigest
    );
    if (receiptEvidence !== null) {
      return receiptEvidence;
    }
  } else {
    const receipt = readDecidingReceiptRow(
      nativeSqlite,
      'nanohost-native-original-owner',
      originalKey
    );
    if (receipt !== null) {
      return {
        kind: 'committed',
        originalKey,
        inputDigest: receipt.inputDigest,
        historyComplete: true,
        ...(receipt.revision !== null ? { revision: receipt.revision } : {}),
        receiptRef: receipt.requestKey,
        stages: [...receipt.stages],
      };
    }
  }

  // 2. Check `nanohost_runtime_targets` lastTransition occurrenceId (immutable transition record, A21/D14).
  if (
    (originalKey.kind === 'business-key' ||
      originalKey.kind === 'transport-occurrence' ||
      originalKey.kind === 'receipt') &&
    hasTable('nanohost_runtime_targets')
  ) {
    const target = readTarget(nativeSqlite, originalKey.scope);
    const retained = readRetainedTargetState(target?.epochFence);
    if (retained?.lastTransition?.occurrenceId === key) {
      if (
        expectedDigest !== undefined &&
        expectedDigest.length > 0 &&
        retained.lastTransition.originalDigest !== expectedDigest
      ) {
        return {
          kind: 'input-conflict',
          originalKey,
          expectedDigest,
          observedDigest: retained.lastTransition.originalDigest,
        };
      }
      return {
        kind: 'committed',
        originalKey,
        inputDigest: reportDigest || retained.lastTransition.originalDigest,
        historyComplete: true,
        revision: target?.generation,
        receiptRef: `runtime-target:${originalKey.scope}:${key}`,
        stages: [{ stage: 'nanohost-native-sql', disposition: 'committed', originalKey }],
      };
    }
  }

  if (options?.writerRealEndObserved === true) {
    return {
      kind: 'proved-not-committed',
      originalKey,
      inputDigest: reportDigest,
      historyComplete: true,
    };
  }
  return {
    kind: 'still-unknown',
    originalKey,
    reason: 'worker-alive',
  };
}
