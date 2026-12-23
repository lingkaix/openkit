import { expect, it } from 'vitest';
import {
  validateDesiredObjectAdmission,
  validateImageSettlementRequestId,
  validatePreparedImageAdmission,
} from './nanohost-object-exchange.js';

it('admits a desired object only with a full image request ID, and a Sandbox only with its origin Epoch', () => {
  expect(() => validateImageSettlementRequestId('short')).toThrow('64-character lowercase hex');
  expect(() => validateImageSettlementRequestId('a'.repeat(64))).not.toThrow();

  expect(() =>
    validateDesiredObjectAdmission({
      object: {
        id: 'short',
        kind: 'image',
        want: 'run',
        spec: { operation: 'acquire', imageReference: `sha256:${'a'.repeat(64)}` },
      },
      settlementMeta: {
        operation: 'image.acquire',
        authoredArtifactId: 'ar_00000000-0000-7ce7-b2d8-9d02176fb5b5',
        authoredArtifactVersion: 1,
        authoredContentDigest: `sha256:${'a'.repeat(64)}`,
        inputDigest: `sha256:${'b'.repeat(64)}`,
      },
      validatePreparedImage: validatePreparedImageAdmission,
    })
  ).toThrow('64-character lowercase hex');

  const sandboxId = 'sbxi_01950000-0000-7000-8000-000000000301';
  const sandboxObj = {
    id: sandboxId,
    kind: 'sandbox' as const,
    want: 'run' as const,
    spec: {
      attemptId: 'att_01950000-0000-7000-8000-000000000301',
      backendSessionId: sandboxId,
      createRequestId: 'b'.repeat(64),
      deleteRequestId: 'c'.repeat(64),
      imageDigest: `sha256:${'a'.repeat(64)}`,
      incarnationId: sandboxId,
      leaseId: 'lease_01950000-0000-7000-8000-000000000301',
      originPhysicalEpoch: 'hepoch_01950000-0000-7000-8000-000000000001',
      packageSnapshotId: 'pkg_01950000-0000-7000-8000-000000000301',
      policyIntent: {},
      sandboxBindingRef: `sandbox-binding:${sandboxId}`,
      sandboxId,
      sandboxIntegrationBindingRef: `integration-binding:${sandboxId}`,
      storage: {
        attachmentGeneration: 1,
        layoutDigest: `sha256:${'d'.repeat(64)}`,
        scopeDigest: `sha256:${'e'.repeat(64)}`,
        storageRef: 'wst_test_1',
        targets: [{ target: '/openkit/threads', volumeRef: 'vol_test_1' }],
      },
    },
  };
  expect(() =>
    validateDesiredObjectAdmission({
      object: sandboxObj,
      originEpochId: null,
    })
  ).toThrow('immutable origin Epoch');
  expect(() =>
    validateDesiredObjectAdmission({
      object: sandboxObj,
      originEpochId: 'hepoch_01950000-0000-7000-8000-000000000002',
    })
  ).toThrow('immutable origin Epoch');
  expect(
    validateDesiredObjectAdmission({
      object: sandboxObj,
    })
  ).toEqual({ derivedOriginEpochId: 'hepoch_01950000-0000-7000-8000-000000000001' });
});
