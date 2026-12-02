import { allocateEntityId } from '@openkit/protocol';
import { expect, it } from 'vitest';
import {
  ControlCoreImageResultSchema,
  ControlCoreJournalInputSchema,
  ControlNanoHostOrphanRetirementInputSchema,
  ControlNanoHostTerminalReleaseInputSchema,
} from './core-journal-codecs.js';
import { NanoHostEpochPlacementSchema } from './nanohost-epoch-invalidation-codecs.js';
import { ControlRuntimeTargetResultSchema } from './runtime-target-codecs.js';
import { ControlBackendSessionResultSchema } from './worker-backend-session-codecs.js';

const liveEpoch = 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa';
const digest = 'a'.repeat(64);
const idleIntent = ControlCoreJournalInputSchema.options.find(
  (option) => option.shape.kind.value === 'idle-intent'
);
if (!idleIntent || !('originPhysicalEpoch' in idleIntent.shape)) {
  throw new Error('Missing current idle-intent stored-origin decoder.');
}
const idleOriginSchema = idleIntent.shape.originPhysicalEpoch;

/** Supplies an otherwise valid target tuple at each private decoder boundary. */
function target(physicalEpoch: string) {
  return {
    targetId: 'target',
    identityId: 'host',
    deploymentId: 'deployment',
    connectionGeneration: 1,
    physicalEpoch,
  };
}

it.each([
  [
    'ready target result',
    (physicalEpoch: string) =>
      ControlRuntimeTargetResultSchema.safeParse({
        ...target(physicalEpoch),
        ready: true,
        freshEmpty: true,
        predecessorFenced: true,
        observedAt: '2026-11-21T00:00:00.000Z',
        slotCount: 1,
      }).success,
  ],
  [
    'image target',
    (physicalEpoch: string) =>
      ControlCoreImageResultSchema.shape.target.safeParse(target(physicalEpoch)).success,
  ],
  [
    'image intent target',
    (physicalEpoch: string) =>
      ControlCoreJournalInputSchema.safeParse({
        kind: 'image-intent',
        intentJson: '{}',
        processWitness: 'process',
        target: target(physicalEpoch),
      }).success,
  ],
  [
    'orphan retirement target',
    (physicalEpoch: string) =>
      ControlNanoHostOrphanRetirementInputSchema.shape.target.safeParse(target(physicalEpoch))
        .success,
  ],
  [
    'terminal release target',
    (physicalEpoch: string) =>
      ControlNanoHostTerminalReleaseInputSchema.shape.target.safeParse(target(physicalEpoch))
        .success,
  ],
  [
    'sandbox release refusal target',
    (physicalEpoch: string) =>
      ControlCoreJournalInputSchema.safeParse({
        kind: 'sandbox-release-refusal',
        sandboxBindingRef: 'sandbox-binding',
        integrationBindingRef: 'integration-binding',
        target: target(physicalEpoch),
      }).success,
  ],
  [
    'epoch invalidation placement',
    (physicalEpoch: string) =>
      NanoHostEpochPlacementSchema.safeParse({
        deploymentId: 'deployment',
        runtimeTargetId: 'target',
        physicalEpoch,
        generation: '1',
      }).success,
  ],
] as const)('requires a canonical live epoch at the %s decoder', (_name, accepts) => {
  expect(accepts(liveEpoch)).toBe(true);
  expect(accepts(allocateEntityId('hepoch'))).toBe(true);
  for (const invalid of [
    '',
    'pre-witness',
    digest,
    liveEpoch.toUpperCase(),
    liveEpoch.replace('-7abc-', '-4abc-'),
    `${liveEpoch}\n`,
  ]) {
    expect(accepts(invalid), JSON.stringify(invalid)).toBe(false);
  }
});

it('still admits null physicalEpoch on an unready runtime target result', () => {
  expect(
    ControlRuntimeTargetResultSchema.safeParse({
      targetId: 'target',
      identityId: 'host',
      deploymentId: 'deployment',
      connectionGeneration: 1,
      predecessorFenced: false,
      ready: false,
      freshEmpty: false,
      physicalEpoch: null,
      observedAt: '2026-11-21T00:00:00.000Z',
      slotCount: 1,
    }).success
  ).toBe(true);
});

it.each([
  ['backend session result', ControlBackendSessionResultSchema.shape.originPhysicalEpoch],
  ['idle intent', idleOriginSchema],
] as const)(
  'allows cold provenance only as a %s stored origin and rejects legacy digests',
  (_name, schema) => {
    expect(schema.safeParse(liveEpoch).success).toBe(true);
    expect(schema.safeParse(allocateEntityId('hepoch')).success).toBe(true);
    expect(schema.safeParse('pre-witness').success).toBe(true);
    for (const invalid of [
      '',
      digest,
      liveEpoch.toUpperCase(),
      liveEpoch.replace('-7abc-', '-4abc-'),
      `${liveEpoch}\n`,
    ]) {
      expect(schema.safeParse(invalid).success, JSON.stringify(invalid)).toBe(false);
    }
  }
);
