import { describe, expect, it } from 'vitest';
import type { ExecutionStepRef } from './execution-step-journal.js';
import {
  createNanoHostPlacementRetirementReceipt,
  encodeNanoHostPlacementRetirementRef,
  type NanoHostPlacementRetirementBinding,
  readNanoHostPlacementRetirementRef,
  requireNanoHostPlacementRetirementReceipt,
} from './nanohost-placement-retirement.js';

// Codec vectors are not admitted closure, Host detachment or release evidence.
const original: NanoHostPlacementRetirementBinding = {
  requestId: 'a'.repeat(64),
  operation: 'bridge.close',
  hostId: 'host-original',
  deploymentId: 'deployment-original',
  placement: {
    sandboxRuntimeId: 'sbxi_018f0c00-0000-7000-8000-000000000001',
    createAttemptId: 'attempt-original',
    createOperationId: 'create-original-é',
    createPayloadDigest: `sha256:${'b'.repeat(64)}`,
    runtimeTargetId: 'target-original',
    originHostEpochId: 'hepoch_018f0c00-0000-7000-8000-000000000002',
    storageRef: 'storage-original',
    writerGeneration: 7,
  },
};
const ref: ExecutionStepRef = {
  execution: { owner: { kind: 'server' }, executionId: `idle-cleanup:${original.requestId}` },
  stepId: `effect:${original.requestId}`,
};

describe('adopted NanoHost placement retirement v1 encoding', () => {
  it('commits the exact ordered UTF-8 binding without changing the original request or step', () => {
    const receipt = createNanoHostPlacementRetirementReceipt(original);
    expect(receipt).toEqual({
      version: 1,
      placementRef: original.placement.sandboxRuntimeId,
      // Independent Python hashlib over the adopted compact JSON vector, including its UTF-8 ID.
      digest: 'e2a3a50f270ecba5bd9ccae9b7e41622fa7a335d9c0e0db907bf744288f53b60',
    });
    const pointer = `core-execution-step/v1:server:idle-cleanup:${original.requestId}:effect:${original.requestId}`;
    expect(encodeNanoHostPlacementRetirementRef(ref)).toBe(pointer);
    expect(readNanoHostPlacementRetirementRef(pointer)).toEqual(ref);
    expect(
      requireNanoHostPlacementRetirementReceipt({ ...receipt, futureInfo: 'descriptive' }, original)
    ).toEqual(receipt);
  });

  it('holds missing, unsupported, malformed or differently bound original evidence', () => {
    const receipt = createNanoHostPlacementRetirementReceipt(original);
    const placement = original.placement;
    const changed: NanoHostPlacementRetirementBinding[] = [
      { ...original, requestId: 'c'.repeat(64) },
      { ...original, operation: 'sandbox.delete' },
      { ...original, hostId: 'another-host' },
      { ...original, deploymentId: 'another-deployment' },
      {
        ...original,
        placement: { ...placement, sandboxRuntimeId: 'sbxi_018f0c00-0000-7000-8000-000000000003' },
      },
      { ...original, placement: { ...placement, createAttemptId: 'another-create-attempt' } },
      { ...original, placement: { ...placement, createOperationId: 'another-create-operation' } },
      { ...original, placement: { ...placement, createPayloadDigest: `sha256:${'d'.repeat(64)}` } },
      { ...original, placement: { ...placement, runtimeTargetId: 'another-target' } },
      {
        ...original,
        placement: {
          ...placement,
          originHostEpochId: 'hepoch_018f0c00-0000-7000-8000-000000000004',
        },
      },
      { ...original, placement: { ...placement, storageRef: 'another-storage' } },
      { ...original, placement: { ...placement, writerGeneration: 8 } },
    ];
    for (const binding of changed)
      expect(() => requireNanoHostPlacementRetirementReceipt(receipt, binding)).toThrow(
        'conflicts'
      );
    for (const invalid of [
      undefined,
      null,
      {},
      { ...receipt, version: 2 },
      { ...receipt, digest: receipt.digest.toUpperCase() },
      { ...receipt, digest: `${receipt.digest}\n` },
      { ...receipt, placementRef: 'a-physical-name' },
    ])
      expect(() => requireNanoHostPlacementRetirementReceipt(invalid, original)).toThrow(
        'unavailable'
      );
    expect(() =>
      requireNanoHostPlacementRetirementReceipt(
        { ...receipt, placementRef: changed[4]!.placement.sandboxRuntimeId },
        original
      )
    ).toThrow('conflicts');
    for (const requestId of ['', original.requestId.toUpperCase(), `${original.requestId}\n`])
      expect(() => createNanoHostPlacementRetirementReceipt({ ...original, requestId })).toThrow(
        'invalid'
      );
    for (const generation of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
      expect(() =>
        createNanoHostPlacementRetirementReceipt({
          ...original,
          placement: { ...placement, writerGeneration: generation },
        })
      ).toThrow('invalid');
  });

  it('rejects another owner, step, version or request instead of selecting a replacement effect', () => {
    for (const pointer of [
      `core-execution-step/v1:server:idle-cleanup:${original.requestId}:effect:${'e'.repeat(64)}`,
      `core-execution-step/v2:server:idle-cleanup:${original.requestId}:effect:${original.requestId}`,
      `core-execution-step/v1:workspace:idle-cleanup:${original.requestId}:effect:${original.requestId}`,
      `core-execution-step/v1:server:idle-cleanup:${original.requestId.toUpperCase()}:effect:${original.requestId.toUpperCase()}`,
      `core-execution-step/v1:server:idle-cleanup:${original.requestId}:effect:${original.requestId}\n`,
    ])
      expect(() => readNanoHostPlacementRetirementRef(pointer)).toThrow('invalid');
    expect(() =>
      encodeNanoHostPlacementRetirementRef({ ...ref, stepId: 'replacement-step' })
    ).toThrow('invalid');
    expect(() =>
      encodeNanoHostPlacementRetirementRef({
        ...ref,
        execution: {
          owner: { kind: 'workspace', workspaceId: 'workspace-original' },
          executionId: ref.execution.executionId,
        },
      })
    ).toThrow('invalid');
  });
});
