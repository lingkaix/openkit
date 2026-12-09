/**
 * Custody re-cut witness W6 (formats). The rc2 card check, edit 5, requires that the Host
 * `slot_count` result accepts a positive integer other than one in the RuntimeTarget result codec
 * that types the owner's projection, while rc2 allocation still admits one slot. Test governance
 * forbids a raw row write in a new test file and no owner writes another count, so this witness
 * decodes the owner's actual allocation result with a changed count. Singleton retirement proof
 * readback (edit 4) stays guarded by the owner-driven cover cases in
 * `storage/s5-m5-recovery-witnesses.test.ts`; this file hand-assembles no retained proof.
 */
import { describe, expect, it } from 'vitest';
import { ControlRuntimeTargetResultSchema } from '../storage/runtime-target-codecs.js';
import { openNanoHostTestOwner } from '../test-support/nanohost-owner.js';

const TARGET = {
  targetId: 'custody-w6-target',
  identityId: 'custody-w6-identity',
  deploymentId: 'custody-w6-deployment',
};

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
});
