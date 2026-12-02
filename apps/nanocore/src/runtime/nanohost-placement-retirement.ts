import { isEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { z } from 'zod';
import type { ExecutionStepRef } from './execution-step-journal.js';
import { isNanoHostPhysicalEpoch } from './nanohost-physical-epoch.js';
import type { WorkerStoragePlacementRecord } from './worker-storage-binding-records.js';

const requestIdPattern = /^[0-9a-f]{64}$/;

/** Original owner facts committed by the adopted v1 digest, not caller-supplied release permission. */
export interface NanoHostPlacementRetirementBinding {
  readonly requestId: string;
  readonly operation: 'bridge.close' | 'sandbox.delete';
  readonly hostId: string;
  readonly deploymentId: string;
  readonly placement: Pick<
    WorkerStoragePlacementRecord,
    | 'sandboxRuntimeId'
    | 'createAttemptId'
    | 'createOperationId'
    | 'createPayloadDigest'
    | 'runtimeTargetId'
    | 'originHostEpochId'
    | 'storageRef'
    | 'writerGeneration'
  >;
}

/** Unknown additive members are ignored; unknown core versions and malformed evidence fail closed. */
export const NanoHostPlacementRetirementReceiptSchema = z.object({
  version: z.literal(1),
  placementRef: z.string().refine((value) => isEntityId('sbxi', value)),
  digest: z.string().length(64).regex(requestIdPattern),
});

/** Closure attestation stored only by the verified Core admission writer on its original effect step. */
export type NanoHostPlacementRetirementReceipt = z.output<
  typeof NanoHostPlacementRetirementReceiptSchema
>;

/**
 * Encodes the adopted ordered UTF-8 array without changing the original effect request ID.
 * @param binding Original facts read from their deciding owners at first retirement admission.
 * @returns The v1 member; constructing it alone proves neither ingress closure nor Host detachment.
 * @throws For invalid original identity, request ID, operation or writer generation.
 */
export function createNanoHostPlacementRetirementReceipt(
  binding: NanoHostPlacementRetirementBinding
): NanoHostPlacementRetirementReceipt {
  const { placement } = binding;
  const values = [
    'placement-retirement/v1',
    binding.requestId,
    binding.operation,
    placement.sandboxRuntimeId,
    placement.createAttemptId,
    placement.createOperationId,
    placement.createPayloadDigest,
    binding.hostId,
    binding.deploymentId,
    placement.runtimeTargetId,
    placement.originHostEpochId,
    placement.storageRef,
    placement.writerGeneration,
  ];
  if (
    binding.requestId.length !== 64 ||
    !requestIdPattern.test(binding.requestId) ||
    !['bridge.close', 'sandbox.delete'].includes(binding.operation) ||
    values.slice(1, -1).some((value) => typeof value !== 'string' || value.length === 0) ||
    !isEntityId('sbxi', placement.sandboxRuntimeId) ||
    !isNanoHostPhysicalEpoch(placement.originHostEpochId) ||
    !Number.isSafeInteger(placement.writerGeneration) ||
    placement.writerGeneration < 1
  )
    throw new Error('Original placement retirement binding is invalid.');
  return {
    version: 1,
    placementRef: placement.sandboxRuntimeId,
    digest: sha256Hex(JSON.stringify(values)),
  };
}

/**
 * Checks an existing member against exact original owner facts, never current placement or inspection.
 * @param value The original invocation's retained placementRetirement member; absence is not closure.
 * @param binding Original Create, retirement and physical identity from their accepted owners.
 * @returns The decoded v1 member; physical epoch, readiness and Host detachment still require proof.
 * @throws For missing, malformed, unsupported or mismatched evidence without exposing its contents.
 */
export function requireNanoHostPlacementRetirementReceipt(
  value: unknown,
  binding: NanoHostPlacementRetirementBinding
): NanoHostPlacementRetirementReceipt {
  const parsed = NanoHostPlacementRetirementReceiptSchema.safeParse(value);
  if (!parsed.success) throw new Error('Original placement retirement receipt is unavailable.');
  const expected = createNanoHostPlacementRetirementReceipt(binding);
  if (parsed.data.placementRef !== expected.placementRef || parsed.data.digest !== expected.digest)
    throw new Error('Original placement retirement receipt conflicts with its original binding.');
  return parsed.data;
}

/**
 * Encodes only the actual original server idle-cleanup step; this pointer grants no new effect.
 * @param ref Actual first-admission ref returned by the Core journal, not a newly selected request.
 * @returns The adopted core-execution-step/v1 pointer with the same request ID in both positions.
 * @throws For another owner, execution, step or request ID.
 */
export function encodeNanoHostPlacementRetirementRef(ref: ExecutionStepRef): string {
  const requestId = ref.execution.executionId.slice('idle-cleanup:'.length);
  if (
    ref.execution.owner.kind !== 'server' ||
    ref.execution.executionId !== `idle-cleanup:${requestId}` ||
    requestId.length !== 64 ||
    !requestIdPattern.test(requestId) ||
    ref.stepId !== `effect:${requestId}`
  )
    throw new Error('Original placement retirement step reference is invalid.');
  return `core-execution-step/v1:server:idle-cleanup:${requestId}:effect:${requestId}`;
}

/**
 * Decodes the original release pointer without selecting a current or later successful cleanup.
 * @param value Retained release_proof_ref from the original claim.
 * @returns The exact original Core step for journal and receipt verification.
 * @throws For malformed, unsupported, foreign or unequal-request references.
 */
export function readNanoHostPlacementRetirementRef(value: string): ExecutionStepRef {
  const matched =
    /^core-execution-step\/v1:server:idle-cleanup:([0-9a-f]{64}):effect:([0-9a-f]{64})$/.exec(
      value
    );
  if (!matched || matched[0] !== value || matched[1] !== matched[2])
    throw new Error('Original placement retirement step reference is invalid.');
  return {
    execution: { owner: { kind: 'server' }, executionId: `idle-cleanup:${matched[1]}` },
    stepId: `effect:${matched[1]}`,
  };
}
