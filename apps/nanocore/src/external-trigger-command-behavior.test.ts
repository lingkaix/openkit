import { sha256Hex } from '@openkit/protocol/digest';
import { describe, expect, it, vi } from 'vitest';
import { externalTriggerFixture } from '../test-support/external-trigger-behavior.fixture.js';

vi.mock('./runtime/scheduler-dispatch-loop.js', () => ({
  runSchedulerDispatchLoop: vi.fn(async () => ({ started: [] })),
}));

const EVENT = 'external-s1-event';

describe('external event command-log behavior', () => {
  it('retains the original external event after eight days, ordinary Core pruning and reopen', async () => {
    const f = await externalTriggerFixture(EVENT, 'Original event.');
    const first = f.original;
    expect(first.entry.inputRef.digest).toBe(sha256Hex('Original event.'));
    const sourceTurnId = first.source.turnId;
    await f.ordinaryCoreCommand();
    const repeated = await f.admit(EVENT, 'Changed later payload.');
    expect(repeated.duplicate).toBe(true);
    expect(repeated.admission.queueEntryId).toBe(first.entry.queueEntryId);
    expect(repeated.admission.sourceTurnId).toBe(sourceTurnId);
    expect(repeated.turn.id).toBe(first.turn.id);
    expect(repeated.turn.threadId).toBe(first.turn.threadId);
    expect(repeated.entry.inputRef).toEqual(first.entry.inputRef);
    await f.reopen();
    const reopened = await f.admit(EVENT, 'Changed after reopening.');
    expect(reopened.duplicate).toBe(true);
    expect(reopened.admission).toEqual(repeated.admission);
    expect(reopened.turn.id).toBe(first.turn.id);
    expect(reopened.entry.inputRef).toEqual(first.entry.inputRef);
  });

  it('keeps offline event admission pending after a later poll and reopen without Worker evidence', async () => {
    const f = await externalTriggerFixture(
      EVENT,
      'Draft a reply; wait for human approval before sending.'
    );
    const first = f.original;
    expect(first.record.outcome?.kind).toBe('accepted');
    expect(first.turn.threadId).not.toBe(f.source.threadId);
    await f.reopen();
    const repeated = await f.admit(EVENT, 'Changed source content must not restart the case.');
    expect(repeated.duplicate).toBe(true);
    expect(repeated.admission).toMatchObject({
      queueEntryId: first.entry.queueEntryId,
      sourceTurnId: first.source.turnId,
      scheduleId: f.scheduleId,
      eventKey: EVENT,
    });
    expect(repeated.turn.id).toBe(first.turn.id);
    // Scheduled-pull acceptance requires real Worker and effect evidence beyond this admission seam.
    for (const result of [first, repeated]) {
      expect(result.turn.status).toBe('pending');
      expect(f.store.getTurnLineage(result.turn)?.launchId).toBeNull();
      expect(result.turn.items).toEqual([]);
    }
  });

  it('refuses a corrupt retained sourceTurnId with 409 recovery_required', async () => {
    const f = await externalTriggerFixture(EVENT, 'Original event.');
    const first = f.original;
    await f.corruptOriginalSourceTurnId(first.source.turnId);
    await expect(f.admit(EVENT, 'Must not replace the damaged original.')).rejects.toMatchObject({
      code: 'recovery_required',
      status: 409,
    });
  });
});
