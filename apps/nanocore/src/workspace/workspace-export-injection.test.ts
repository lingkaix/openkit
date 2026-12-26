// openkit-test-platform: posix
import { describe, expect, it } from 'vitest';
import { injectionRowsAtCopy, sameInjectionExport } from './workspace-export-files.js';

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

const PLAN = {
  planId: 'plan_kept',
  status: 'active',
  createdAt: '2026-12-24T02:00:00.000Z',
};
const RECEIPT = {
  receiptId: 'rcpt_kept',
  planId: PLAN.planId,
  revocationStatus: 'active',
  injectedAt: '2026-12-24T02:00:00.000Z',
};

describe('a withdrawal while an export reads its plans and receipts', () => {
  it('keeps the pair when both reads are from before the withdrawal', () => {
    const history = { plans: [PLAN], receipts: [RECEIPT] };
    expect(sameInjectionExport(history, history)).toBe(true);
  });

  it('keeps the pair when both reads are from after the withdrawal', () => {
    const withdrawn = {
      plans: [{ ...PLAN, status: 'revoked' }],
      receipts: [{ ...RECEIPT, revocationStatus: 'stale-session' }],
    };
    expect(sameInjectionExport(withdrawn, withdrawn)).toBe(true);
  });

  it('refuses when the withdrawal lands between the two reads', () => {
    const before = { plans: [PLAN], receipts: [RECEIPT] };
    const after = {
      plans: [{ ...PLAN, status: 'revoked' }],
      receipts: [{ ...RECEIPT, revocationStatus: 'stale-session' }],
    };
    expect(sameInjectionExport(before, after)).toBe(false);
    expect(
      sameInjectionExport(before, {
        plans: [PLAN],
        receipts: [{ ...RECEIPT, revocationStatus: 'stale-session' }],
      })
    ).toBe(false);
  });
});
