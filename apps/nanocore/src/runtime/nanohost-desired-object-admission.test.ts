import { WORKER_CREDENTIAL_FILE_REQUIREMENT } from '@openkit/config-schema';
import {
  HostSandboxObjectSpecSchema,
  HostTransferCollectSpecSchema,
} from '@openkit/worker-protocol';
import { expect, it } from 'vitest';
import { stableNanoHostEffectJson } from './nanohost-effect-identity.js';
import {
  validateDesiredObjectAdmission,
  validateImageSettlementRequestId,
  validatePreparedImageAdmission,
} from './nanohost-object-exchange.js';
import { buildTurnSandboxObjectSpec } from './nanohost-sandbox-objects.js';
import { buildTurnTransferObjectInput } from './nanohost-transfer-objects.js';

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
      createInput: {},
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

it('keeps pre-change createInput bytes and createRequestId identical, requires createInput, and refuses the ten removed Host object fields', () => {
  const sandboxId = 'sbxi_00000000-0000-7000-8000-000000000001';
  const attemptId = 'attempt_00000000-0000-7000-8000-000000000001';
  const packageSnapshotId = 'aepsnap_host-commands';
  const imageDigest = 'sha256:6105d6cc76af400325e94d588ce511be5bfdbb73b437dc51eca43917d7a43e3d';
  const layoutDigest = 'sha256:1dc5ae5b68174891b6aa9850aa05ee0d9ae8a20468d9517259951a2dd9e9c0f0';
  const scopeDigest = 'sha256:5f161c9149882e0e10124bc5dd5c11f0fbe8ec452edd52bcec76b01e9252cb33';
  const expectedCreateRequestId =
    'f46d7e141569593e7f4e44b9d26700888e73e4d43739a6979ea99fb15302f2b6';
  const expectedCreateInputCanonical =
    '{"backendSessionId":"sbxi_00000000-0000-7000-8000-000000000001","credentialBindings":[{"access":"read-only","declarationId":"registry","material":{"format":"utf8","referenceId":"vault_00000000-0000-7000-8000-000000000001","version":1},"planId":"plan-1","receiptId":"receipt-1","requiredProtection":{"ephemeral":true,"excludedFromCapture":true,"excludedFromExport":true,"outsideRetainedStorage":true},"target":{"kind":"file","path":"/sandbox/.registry/token"}}],"imageDigest":"sha256:6105d6cc76af400325e94d588ce511be5bfdbb73b437dc51eca43917d7a43e3d","incarnationId":"sbxi_00000000-0000-7000-8000-000000000001","leaseId":"attempt_00000000-0000-7000-8000-000000000001","packageSnapshotId":"aepsnap_host-commands","policyIntent":{"additionalFilesystemGrants":[{"access":"read-only","path":"/openkit/sessions"},{"access":"read-write","path":"/workspace/worktrees/wsl_1"}],"additionalNetworkEndpoints":[]},"sandboxId":"sbxi_00000000-0000-7000-8000-000000000001","storage":{"attachmentGeneration":1,"layoutDigest":"sha256:1dc5ae5b68174891b6aa9850aa05ee0d9ae8a20468d9517259951a2dd9e9c0f0","scopeDigest":"sha256:5f161c9149882e0e10124bc5dd5c11f0fbe8ec452edd52bcec76b01e9252cb33","storageRef":"wst_00000000-0000-7000-8000-000000000001","targets":[{"target":"/openkit/threads","volumeRef":"wsv_00000000000000000000000000000001"},{"target":"/sandbox","volumeRef":"wsv_00000000000000000000000000000002"},{"target":"/workspace","volumeRef":"wsv_00000000000000000000000000000003"}]}}';
  const { format, access, requiredProtection } = WORKER_CREDENTIAL_FILE_REQUIREMENT;
  const spec = buildTurnSandboxObjectSpec({
    identity: { backendSessionId: sandboxId, packageSnapshotId },
    attemptId,
    originPhysicalEpoch: 'hepoch_00000000-0000-7000-8000-000000000001',
    create: {
      imageDigest,
      policyIntent: {
        additionalFilesystemGrants: [
          { access: 'read-only', path: '/openkit/sessions' },
          { access: 'read-write', path: '/workspace/worktrees/wsl_1' },
        ],
        additionalNetworkEndpoints: [],
      },
      storage: {
        attachmentGeneration: 1,
        layoutDigest,
        scopeDigest,
        storageRef: 'wst_00000000-0000-7000-8000-000000000001',
        targets: [
          { target: '/openkit/threads', volumeRef: 'wsv_00000000000000000000000000000001' },
          { target: '/sandbox', volumeRef: 'wsv_00000000000000000000000000000002' },
          { target: '/workspace', volumeRef: 'wsv_00000000000000000000000000000003' },
        ],
      },
      credentialBindings: [
        {
          declarationId: 'registry',
          planId: 'plan-1',
          receiptId: 'receipt-1',
          material: {
            referenceId: 'vault_00000000-0000-7000-8000-000000000001',
            version: 1,
            format,
          },
          target: { kind: 'file', path: '/sandbox/.registry/token' },
          access,
          requiredProtection,
        },
      ],
    },
    binding: { sandboxBindingRef: 'binding-1', sandboxIntegrationBindingRef: 'integration-1' },
  });
  expect(spec.createRequestId).toBe(expectedCreateRequestId);
  expect(stableNanoHostEffectJson(spec.createInput)).toBe(expectedCreateInputCanonical);
  expect(HostSandboxObjectSpecSchema.safeParse(spec).success).toBe(true);

  const withoutCreateInput = { ...spec } as Record<string, unknown>;
  delete withoutCreateInput.createInput;
  expect(HostSandboxObjectSpecSchema.safeParse(withoutCreateInput).success).toBe(false);

  for (const [field, value] of [
    ['credentialBindings', []],
    ['environment', {}],
  ] as const) {
    expect(HostSandboxObjectSpecSchema.safeParse({ ...spec, [field]: value }).success).toBe(false);
  }
  for (const [field, value] of [
    ['ownerUid', 1000],
    ['ownerGid', 1000],
    ['workingDirectory', '/workspace'],
    ['platformOs', 'linux'],
    ['platformArchitecture', 'x86_64'],
    ['layoutFamily', 'openkit-worker'],
    ['layoutVersion', '1'],
  ] as const) {
    expect(
      HostSandboxObjectSpecSchema.safeParse({
        ...spec,
        storage: { ...spec.storage, [field]: value },
      }).success
    ).toBe(false);
  }

  expect(() =>
    buildTurnTransferObjectInput('workspace.collect', {
      identity: { backendSessionId: sandboxId, packageSnapshotId },
      attemptId,
      carriage: {
        mode: 'baseline',
        storageRef: 'wst_00000000-0000-7000-8000-000000000001',
        scopeDigest,
        attachmentGeneration: 1,
        sandboxId,
        workSlot: 'wsl_1',
        collectionId: 'baseline',
        unsupportedExtra: true,
        anotherUnknown: 'x',
      },
    })
  ).toThrow('unsupported keys: anotherUnknown, unsupportedExtra');

  expect(
    HostTransferCollectSpecSchema.safeParse({
      operation: 'collect',
      incarnationId: sandboxId,
      sandboxId,
      mode: 'baseline',
      storageRef: 'wst_00000000-0000-7000-8000-000000000001',
      scopeDigest,
      attachmentGeneration: 1,
      workSlot: 'wsl_1',
      collectionId: 'baseline',
      acceptedBase: null,
      lastCaptured: null,
      hasCredentialChecks: false,
      attemptNonce: attemptId,
      extraCommand: { legacy: true },
    }).success
  ).toBe(false);
});
