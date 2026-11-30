import { expect, it } from 'vitest';
import {
  ControlCoreImageResultSchema,
  ControlCoreJournalInputSchema,
  ControlNanoHostOrphanRetirementInputSchema,
  ControlNanoHostTerminalReleaseInputSchema,
} from './core-journal-codecs.js';
import { ControlRuntimeTargetResultSchema } from './runtime-target-codecs.js';
import { ControlBackendSessionResultSchema } from './worker-backend-session-codecs.js';

const current = 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa';
const idleIntent = ControlCoreJournalInputSchema.options.find(
  (option) => option.shape.kind.value === 'idle-intent'
);
if (!idleIntent || !('originPhysicalEpoch' in idleIntent.shape))
  throw new Error('Missing current idle-origin decoder.');
const idleOrigin = idleIntent.shape.originPhysicalEpoch;
/** Builds the same current target tuple at each existing private decoder boundary. */
const target = (physicalEpoch: string) => ({
  targetId: 'target',
  identityId: 'identity',
  deploymentId: 'deployment',
  connectionGeneration: 1,
  physicalEpoch,
});
const observation = (physicalEpoch: string) => ({
  ...target(physicalEpoch),
  ready: true,
  freshEmpty: true,
  predecessorFenced: true,
  observedAt: '2026-11-21T00:00:00.000Z',
});

it.each([
  [
    'current target result',
    (value: string) =>
      ControlRuntimeTargetResultSchema.safeParse({ ...observation(value), slotCount: 1 }).success,
  ],
  [
    'image result target',
    (value: string) => ControlCoreImageResultSchema.shape.target.safeParse(target(value)).success,
  ],
  [
    'orphan retirement target',
    (value: string) =>
      ControlNanoHostOrphanRetirementInputSchema.shape.target.safeParse(target(value)).success,
  ],
  [
    'terminal release target',
    (value: string) =>
      ControlNanoHostTerminalReleaseInputSchema.shape.target.safeParse(target(value)).success,
  ],
  [
    'image intent target',
    (value: string) =>
      ControlCoreJournalInputSchema.safeParse({
        kind: 'image-intent',
        intentJson: '{}',
        processWitness: 'process',
        target: target(value),
      }).success,
  ],
] as const)('requires a canonical live epoch at the %s decoder', (_name, accepts) => {
  expect(accepts(current)).toBe(true);
  expect(accepts('hepoch_019af584-8888-7abc-8123-bbbbbbbbbbbb')).toBe(true);
  for (const invalid of [
    '',
    'a'.repeat(64),
    'pre-witness',
    current.toUpperCase(),
    current.replace('-7abc-', '-4abc-'),
    `${current}\n`,
  ]) {
    expect(accepts(invalid)).toBe(false);
  }
});

it.each([
  ['backend result', ControlBackendSessionResultSchema.shape.originPhysicalEpoch],
  ['idle intent', idleOrigin],
] as const)(
  'validates the %s stored origin without promoting cold provenance to a live epoch',
  (_name, schema) => {
    expect(schema.safeParse(current).success).toBe(true);
    expect(schema.safeParse('pre-witness').success).toBe(true);
    for (const invalid of ['', 'a'.repeat(64), current.toUpperCase(), `${current}\n`]) {
      expect(schema.safeParse(invalid).success).toBe(false);
    }
  }
);
