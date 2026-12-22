import type { CoreDb } from '../storage/db.js';
import {
  type AllocateNanoHostRuntimeTargetConnectionGenerationInput,
  type ControlRuntimeTargetInput,
  mutateNanoHostRuntimeTargetOffMain,
  type UpsertNanoHostRuntimeTargetInput,
} from './nanohost-runtime-target-records.js';

export {
  type AllocateNanoHostRuntimeTargetConnectionGenerationInput,
  type ControlRuntimeTargetInput,
  type ControlRuntimeTargetResult,
  getNanoHostRuntimeTarget,
  isNanoHostReadyObservation,
  mutateNanoHostRuntimeTargetOffMain,
  NanoHostCleanupFencePendingError,
  NanoHostHarnessOutageError,
  NanoHostPhysicalAuthorityUnavailableError,
  type NanoHostRuntimeTargetRecord,
  type RecordNanoHostRuntimeTargetConnectionCloseInput,
  RuntimeTargetRefusal,
  readNanoHostFencingTargetOffMain,
  readNanoHostRuntimeTargetOffMain,
  requireNanoHostPhysicalEpoch,
  requireStoredNanoHostPhysicalEpoch,
  type UpsertNanoHostRuntimeTargetInput,
} from './nanohost-runtime-target-records.js';
export type { NanoHostRuntimeTargetStatusObservation } from './nanohost-runtime-target-status.js';

/** Captures exact coordinates before posting to the shared off-Main NanoHost storage owner. */
async function publishRuntimeTarget(db: CoreDb, input: ControlRuntimeTargetInput) {
  return mutateNanoHostRuntimeTargetOffMain(db.dataRoot, structuredClone(input));
}

/** Allocates durable high-water before publishing physical connection authority. */
export async function allocateNanoHostRuntimeTargetConnectionGeneration(
  db: CoreDb,
  input: AllocateNanoHostRuntimeTargetConnectionGenerationInput
) {
  return (await publishRuntimeTarget(db, {
    kind: 'allocate',
    targetId: input.targetId,
    identityId: input.identityId,
    deploymentId: input.deploymentId,
    observedAt: input.observedAt,
  }))!;
}

/** Commits the original exact readiness tuple before local readiness is published. */
export async function upsertNanoHostRuntimeTarget(
  db: CoreDb,
  input: UpsertNanoHostRuntimeTargetInput
) {
  return (await publishRuntimeTarget(db, {
    kind: 'ready',
    targetId: input.targetId,
    identityId: input.identityId,
    deploymentId: input.deploymentId,
    observedAt: input.observedAt,
    connectionGeneration: input.connectionGeneration,
    predecessorFenced: input.predecessorFenced,
    ready: input.ready,
    freshEmpty: input.freshEmpty,
    physicalEpoch: input.physicalEpoch,
    receiptStoreId: input.receiptStoreId,
    hostSequence: input.hostSequence,
    liveSandboxes: input.liveSandboxes?.slice(),
    liveMounts: input.liveMounts?.slice(),
  }))!;
}

/** Selects and fences the sole current target inside one native deciding section. */
export async function fenceNanoHostRuntimeTargetAfterRestart(db: CoreDb, observedAt: string) {
  return await publishRuntimeTarget(db, { kind: 'restart', observedAt });
}
