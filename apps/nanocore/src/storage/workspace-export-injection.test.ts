// openkit-test-platform: posix
import { describe, expect, it } from 'vitest';
import { injectionRowsAtCopy } from './workspace-export-files.js';

const GRANT = 'grant_in_the_copy';
const LATER_GRANT = 'grant_after_the_copy';
const COPIED_AT = '2026-12-24T03:00:00.000Z';
const BEFORE = '2026-12-24T02:00:00.000Z';
const AFTER = '2026-12-24T03:00:01.000Z';

describe('injection rows of one export', () => {
  it('keeps a plan and a receipt from the moment the copy was taken', () => {
    const plan = { planId: 'plan_kept', grantId: GRANT, createdAt: BEFORE };
    const receipt = {
      receiptId: 'rcpt_kept',
      planId: plan.planId,
      grantId: GRANT,
      injectedAt: COPIED_AT,
    };
    expect(injectionRowsAtCopy(new Set([GRANT]), [plan], [receipt], COPIED_AT)).toEqual({
      plans: [plan],
      receipts: [receipt],
    });
  });

  it('leaves a later row, and a grant that was not copied, for the next export', () => {
    const kept = { planId: 'plan_kept', grantId: GRANT, createdAt: BEFORE };
    const laterPlan = { planId: 'plan_later', grantId: GRANT, createdAt: AFTER };
    const otherGrant = { planId: 'plan_other', grantId: LATER_GRANT, createdAt: BEFORE };
    const keptReceipt = {
      receiptId: 'rcpt_kept',
      planId: kept.planId,
      grantId: GRANT,
      injectedAt: BEFORE,
    };
    const laterReceipt = {
      receiptId: 'rcpt_later',
      planId: kept.planId,
      grantId: GRANT,
      injectedAt: AFTER,
    };
    const plans = [kept, laterPlan, otherGrant];
    const receipts = [keptReceipt, laterReceipt];
    expect(injectionRowsAtCopy(new Set([GRANT]), plans, receipts, COPIED_AT)).toEqual({
      plans: [kept],
      receipts: [keptReceipt],
    });
    const next = injectionRowsAtCopy(new Set([GRANT, LATER_GRANT]), plans, receipts, AFTER);
    expect(next.plans.map((plan) => plan.planId).sort()).toEqual(
      ['plan_kept', 'plan_later', 'plan_other'].sort()
    );
    expect(next.receipts.map((receipt) => receipt.receiptId).sort()).toEqual(
      ['rcpt_kept', 'rcpt_later'].sort()
    );
  });
});
