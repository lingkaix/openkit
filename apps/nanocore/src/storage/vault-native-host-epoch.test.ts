import { expect, it } from 'vitest';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  HarnessLoginContextSchema,
  HarnessLoginNativeEffectSchema,
  HarnessLoginRemovalSchema,
} from './vault-native-codecs.js';

const epoch = 'hepoch_00000000-0000-7000-8000-000000000001';
const otherEpoch = 'hepoch_00000000-0000-7000-8000-000000000002';
const digest = 'a'.repeat(64);
const context = {
  workspaceId: 'epoch-workspace',
  threadId: 'epoch-thread',
  agentSessionId: 'epoch-session',
  agentSessionRuntimeBindingId: 'epoch-runtime-binding',
  packageSnapshotId: 'epoch-snapshot',
  turnId: 'epoch-turn',
  leaseId: 'epoch-lease',
  turnSequence: 0,
  runtimeTargetId: 'epoch-target',
  physicalEpoch: epoch,
  connectionGeneration: 1,
};

it('accepts only live Host Epoch IDs in the public Login context', () => {
  expect(HarnessLoginContextSchema.parse(context).physicalEpoch).toBe(epoch);
  expect(HarnessLoginContextSchema.safeParse({ ...context, physicalEpoch: digest }).success).toBe(
    false
  );
  expect(
    HarnessLoginContextSchema.safeParse({ ...context, physicalEpoch: 'pre-witness' }).success
  ).toBe(false);
  // A schema validates the value class; the binding owner compares its exact identity.
  expect(
    HarnessLoginContextSchema.parse({ ...context, physicalEpoch: otherEpoch }).physicalEpoch
  ).toBe(otherEpoch);
});

it('retains the exact Host Epoch ID through the public Login native effect', () => {
  const input = {
    context,
    referenceId: testEntityId('vault', 'host-epoch-login'),
    grantId: 'epoch-grant',
    planId: 'epoch-plan',
    receiptId: 'epoch-receipt',
    materialGeneration: 1,
    accountId: 'epoch-test-account',
    now: '2026-10-21T00:00:00.000Z',
  };
  expect(HarnessLoginNativeEffectSchema.parse(input).context.physicalEpoch).toBe(epoch);
  expect(
    HarnessLoginNativeEffectSchema.safeParse({
      ...input,
      context: { ...context, physicalEpoch: digest },
    }).success
  ).toBe(false);
  expect(
    HarnessLoginNativeEffectSchema.safeParse({
      ...input,
      context: { ...context, physicalEpoch: 'pre-witness' },
    }).success
  ).toBe(false);
  expect(
    HarnessLoginNativeEffectSchema.parse({
      ...input,
      context: { ...context, physicalEpoch: otherEpoch },
    }).context.physicalEpoch
  ).toBe(otherEpoch);
});

it('accepts only live Host Epoch IDs on public Login removal, leaving its operation digest intact', () => {
  const input = {
    workspaceId: context.workspaceId,
    threadId: context.threadId,
    agentSessionId: context.agentSessionId,
    agentSessionRuntimeBindingId: context.agentSessionRuntimeBindingId,
    harnessInstanceId: 'epoch-harness',
    runtimeTargetId: context.runtimeTargetId,
    physicalEpoch: epoch,
    connectionGeneration: 1,
    deadline: '2026-10-21T00:01:00.000Z',
    operationId: digest,
    sequence: 1,
    completedAt: '2026-10-21T00:00:00.000Z',
    expectedReferenceId: null,
  };
  expect(HarnessLoginRemovalSchema.parse(input)).toMatchObject({
    physicalEpoch: epoch,
    operationId: digest,
  });
  expect(HarnessLoginRemovalSchema.safeParse({ ...input, physicalEpoch: digest }).success).toBe(
    false
  );
  expect(
    HarnessLoginRemovalSchema.safeParse({ ...input, physicalEpoch: 'pre-witness' }).success
  ).toBe(false);
  expect(
    HarnessLoginRemovalSchema.parse({ ...input, physicalEpoch: otherEpoch }).physicalEpoch
  ).toBe(otherEpoch);
  expect(HarnessLoginRemovalSchema.safeParse({ ...input, operationId: epoch }).success).toBe(false);
});
