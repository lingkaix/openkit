/**
 * Custody re-cut witness W6 (formats). The rc2 card check, edits 4 and 5, requires that the Host
 * `slot_count` result accepts a positive integer other than one in the RuntimeTarget result codec
 * that types the owner's projection, while rc2 allocation still admits one slot, and that an
 * existing singleton retirement proof stays readable after the retirement cover moves to a member
 * set. Test governance forbids a raw row write in a new test file and no owner writes another
 * count, so this witness decodes the owner's actual allocation result with a changed count.
 */
import { describe, expect, it } from 'vitest';
import { ControlRuntimeTargetResultSchema } from '../storage/runtime-target-codecs.js';
import { openNanoHostTestOwner } from '../test-support/nanohost-owner.js';
import { NanoHostRetirementProofSchema } from './nanohost-create-journal.js';

const TARGET = {
  targetId: 'custody-w6-target',
  identityId: 'custody-w6-identity',
  deploymentId: 'custody-w6-deployment',
};
const HEPOCH = 'hepoch_019af584-0006-7abc-8123-456789abcdef';
const SBXI = 'sbxi_019af584-0006-7abc-8123-456789abcdef';

describe('custody W6: retained formats', () => {
  it('W6a decodes a slot count above one in the owner result codec while allocation admits one', async () => {
    const owner = openNanoHostTestOwner();
    const allocated = await owner.transition({
      kind: 'allocate',
      ...TARGET,
      observedAt: '2026-12-07T00:00:00.000Z',
    });
    expect(allocated?.slotCount).toBe(1);

    const decoded = ControlRuntimeTargetResultSchema.safeParse({ ...allocated, slotCount: 2 });
    expect(decoded.error?.issues).toBeUndefined();
    expect(decoded.data?.slotCount).toBe(2);
    for (const invalid of [0, -1, 1.5])
      expect(
        ControlRuntimeTargetResultSchema.safeParse({ ...allocated, slotCount: invalid }).success
      ).toBe(false);
  });

  it('W6b keeps an existing singleton retirement proof readable', () => {
    const singleton = {
      attemptId: 'attempt_019af584-0006-7abc-8123-456789abcdef',
      createRequestId: 'a'.repeat(64),
      placementDigest: `sha256:${'b'.repeat(64)}`,
      fenceRef: `sha256:${'c'.repeat(64)}`,
      claim: {
        participantId: 'sp_019af584-0006-7abc-8123-456789abcdef',
        originalLaunchRef: 'launch-w6',
        sandboxIncarnation: SBXI,
        dbGeneration: 7,
      },
      stop: {
        requestId: 'd'.repeat(64),
        state: 'deleted',
        proofKind: 'exact',
        incarnationId: SBXI,
        sandboxId: 'nh-keplbp5c6sa3ohuf',
        originPhysicalEpoch: HEPOCH,
        observingPhysicalEpoch: HEPOCH,
        writerObservation: {
          storageRef: 'storage-w6',
          scopeDigest: `sha256:${'e'.repeat(64)}`,
          attachmentGeneration: 3,
          state: 'detached',
        },
      },
      observer: { ...TARGET, connectionGeneration: 1 },
    };
    const parsed = NanoHostRetirementProofSchema.safeParse(singleton);
    expect(parsed.success).toBe(true);
    expect(JSON.stringify(parsed.data)).toContain(singleton.claim.participantId);
  });
});
