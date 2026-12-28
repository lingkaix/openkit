import { allocateEntityId, ItemTypeSchema } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import {
  THREAD_TIMELINE_PLACEMENT,
  ThreadTimelineInputSchema,
  TimelineDigestSchema,
  TimelineEarlierUnreadSchema,
  TimelineItemDetailSchema,
  TimelinePlanSegmentsSchema,
  TimelinePolicyBadgeSchema,
  TimelineRunEntrySchema,
  TimelineStatisticsSchema,
} from './thread-timeline.js';

const selector = {
  workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  threadId: 'th_00000000-0000-7000-8000-000000000001',
};

describe('bounded Thread timeline contract', () => {
  it('keeps earlier-unread exact and requires the oldest Item when a count exists', () => {
    const oldest = {
      turnId: 'tu_00000000-0000-7000-8000-000000000001',
      itemId: 'it_00000000-0000-7000-8000-000000000001',
    };
    for (const value of [
      { count: 0, capped: false, oldest: null },
      { count: 3, capped: false, oldest },
      { count: 100, capped: false, oldest },
      { count: 100, capped: true, oldest },
    ])
      expect(TimelineEarlierUnreadSchema.parse(value)).toEqual(value);
    for (const value of [
      { count: 101, capped: true, oldest },
      { count: 0, capped: true, oldest: null },
      { count: 0, capped: false, oldest },
      { count: 3, capped: false, oldest: null },
      { count: 3, capped: false, oldest: { turnId: oldest.turnId } },
    ])
      expect(TimelineEarlierUnreadSchema.safeParse(value).success).toBe(false);
  });
  it('keeps recorded metric qualifiers, units and zero distinct from absent observations', () => {
    const usage = TimelineRunEntrySchema.shape.usage;
    const measurement = {
      category: 'llm',
      unit: 'tokens',
      source: 'llm-gateway-adapter-reported:input',
      quantity: 0,
    };
    expect(usage.parse({ measurements: [measurement], coverage: 'partial' })).toEqual({
      measurements: [measurement],
      coverage: 'partial',
    });
    expect(usage.parse(null)).toBeNull();
    expect(usage.parse(undefined)).toBeUndefined();
    for (const changed of [
      { quantity: -1 },
      { quantity: Infinity },
      { unit: 'estimated-usd' },
      { source: 'x'.repeat(97) },
    ])
      expect(
        usage.safeParse({ measurements: [{ ...measurement, ...changed }], coverage: 'partial' })
          .success
      ).toBe(false);
    expect(usage.safeParse({ measurements: [], coverage: 'partial' }).success).toBe(false);
    expect(
      usage.safeParse({ measurements: Array(9).fill(measurement), coverage: 'partial' }).success
    ).toBe(false);
  });

  it('counts recorded fallbacks without a maximum and without defaulting historical absence to zero', () => {
    const fallback = TimelineRunEntrySchema.shape.fallback;
    expect(fallback.parse({ callsWithFallback: 0, coverage: 'complete' })).toEqual({
      callsWithFallback: 0,
      coverage: 'complete',
    });
    expect(fallback.parse(null)).toBeNull();
    expect(fallback.parse(undefined)).toBeUndefined();
    expect(fallback.safeParse({ callsWithFallback: 17, coverage: 'complete' }).success).toBe(true);
    for (const callsWithFallback of [-1, 0.5])
      expect(fallback.safeParse({ callsWithFallback, coverage: 'complete' }).success).toBe(false);
  });
  it('classifies every protocol Item with only the shared narrative/step fact', () => {
    expect(Object.keys(THREAD_TIMELINE_PLACEMENT).sort()).toEqual(
      [...ItemTypeSchema.options].sort()
    );
    expect(new Set(Object.values(THREAD_TIMELINE_PLACEMENT))).toEqual(
      new Set(['narrative', 'step'])
    );
    expect(THREAD_TIMELINE_PLACEMENT['user-message']).toBe('narrative');
    expect(THREAD_TIMELINE_PLACEMENT['command-execution']).toBe('step');
  });

  it('accepts latest, run, Item, exact request, attention and catch-up anchors and bounded Item windows', () => {
    for (const anchor of [
      { kind: 'latest' },
      { kind: 'turn', turnId: 'tu_00000000-0000-7000-8000-000000000001' },
      { kind: 'item', itemId: 'it_00000000-0000-7000-8000-000000000001' },
      { kind: 'approval-request', approvalRequestId: 'original-approval' },
      { kind: 'user-input-request', userInputRequestId: 'original-question' },
      { kind: 'attention', rowId: 'question:request' },
      { kind: 'catch-up' },
    ])
      expect(ThreadTimelineInputSchema.safeParse({ ...selector, anchor }).success).toBe(true);
    expect(
      ThreadTimelineInputSchema.safeParse({
        ...selector,
        view: 'items',
        turnId: 'tu_00000000-0000-7000-8000-000000000001',
        placement: 'step',
        limit: 50,
      }).success
    ).toBe(true);
  });

  it('rejects unbounded windows, ambiguous selectors and unknown effect-bearing fields', () => {
    for (const invalid of [
      { limit: 51 },
      { limit: 0 },
      { view: 'items' },
      { cursor: 'position', anchor: { kind: 'latest' } },
      { view: 'runs', placement: 'step' },
      { userId: 'another-viewer' },
      { anchor: { kind: 'approval-request', approvalRequestId: 'a', userInputRequestId: 'q' } },
      { anchor: { kind: 'user-input-request', approvalRequestId: 'a' } },
      { anchor: { kind: 'approval-request', approvalRequestId: '' } },
    ])
      expect(ThreadTimelineInputSchema.safeParse({ ...selector, ...invalid }).success).toBe(false);
  });

  it('bounds deterministic digest lines and requires positive counts with real anchor kinds', () => {
    const line = {
      kind: 'new-messages',
      count: 2,
      anchor: { kind: 'item', itemId: 'it_00000000-0000-7000-8000-000000000001' },
    };
    expect(TimelineDigestSchema.safeParse({ lines: [line], coverage: 'complete' }).success).toBe(
      true
    );
    for (const invalid of [
      { lines: Array(8).fill(line), coverage: 'complete' },
      { lines: [{ ...line, count: 0 }], coverage: 'complete' },
      { lines: [{ ...line, anchor: { kind: 'unknown' } }], coverage: 'partial' },
      { lines: [line], coverage: 'guessed' },
    ])
      expect(TimelineDigestSchema.safeParse(invalid).success).toBe(false);
  });

  it('requires explicit nonnegative current failure counts instead of a fabricated zero default', () => {
    const statistics = {
      steps: 3,
      failedStepCount: 2,
      failedCommandCount: 1,
      filesChanged: 0,
      messages: 0,
      itemCounts: {},
      coverage: 'complete',
    };
    expect(TimelineStatisticsSchema.safeParse(statistics).success).toBe(true);
    const { failedCommandCount: _omitted, ...missing } = statistics;
    expect(TimelineStatisticsSchema.safeParse(missing).success).toBe(false);
    expect(TimelineStatisticsSchema.safeParse({ ...statistics, failedStepCount: -1 }).success).toBe(
      false
    );
  });

  it('requires exact typed policy references and a recorded outcome', () => {
    const badge = {
      outcome: 'allowed',
      permissionDecisionId: 'pd_00000000-0000-7000-8000-000000000001',
      capabilityCallId: 'cap_00000000-0000-7000-8000-000000000001',
    };
    expect(TimelinePolicyBadgeSchema.safeParse(badge).success).toBe(true);
    expect(
      TimelinePolicyBadgeSchema.safeParse({ ...badge, outcome: 'probably-allowed' }).success
    ).toBe(false);
    expect(
      TimelinePolicyBadgeSchema.safeParse({ ...badge, permissionDecisionId: 'missing' }).success
    ).toBe(false);
  });

  it('requires a call and an explicit null for an allow without a decision', () => {
    const call = { outcome: 'allowed', capabilityCallId: allocateEntityId('cap') };
    const baseline = { ...call, permissionDecisionId: null };
    expect(TimelinePolicyBadgeSchema.parse(baseline)).toEqual(baseline);
    expect(TimelinePolicyBadgeSchema.safeParse(call).success).toBe(false);
    expect(TimelinePolicyBadgeSchema.safeParse({ ...baseline, outcome: 'denied' }).success).toBe(
      false
    );
    expect(
      TimelinePolicyBadgeSchema.safeParse({ ...baseline, capabilityCallId: 'missing' }).success
    ).toBe(false);
    expect(
      TimelinePolicyBadgeSchema.safeParse({ outcome: 'allowed', permissionDecisionId: null })
        .success
    ).toBe(false);
  });

  it('bounds plan intervals and rejects negative counts', () => {
    const segment = {
      planItemId: 'it_00000000-0000-7000-8000-000000000001',
      planRevision: 1,
      stepId: 'first',
      title: 'First',
      startSequence: 1,
      endSequence: null,
      steps: 0,
    };
    expect(
      TimelinePlanSegmentsSchema.safeParse({ segments: [segment], coverage: 'complete' }).success
    ).toBe(true);
    expect(
      TimelinePlanSegmentsSchema.safeParse({
        segments: Array(9).fill(segment),
        coverage: 'partial',
      }).success
    ).toBe(false);
    expect(
      TimelinePlanSegmentsSchema.safeParse({
        segments: [{ ...segment, steps: -1 }],
        coverage: 'complete',
      }).success
    ).toBe(false);
  });

  it('bounds preview UTF-8 bytes rather than JavaScript code units', () => {
    const preview = {
      kind: 'preview',
      text: '🙂'.repeat(1024),
      field: 'output',
      sizeBytes: 5_000_000,
      side: 'tail',
      truncated: true,
    };
    expect(TimelineItemDetailSchema.safeParse(preview).success).toBe(true);
    expect(
      TimelineItemDetailSchema.safeParse({ ...preview, text: `${preview.text}x` }).success
    ).toBe(false);
  });
});
