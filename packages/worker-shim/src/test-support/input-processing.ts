import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { WORKER_ADAPTERS, type WorkerResidentAdapter } from '../adapter-registry.js';
import { residentTurnFixture } from './resident-turn.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const attempt = 'attempt_00000000-0000-7000-8000-000000000011';
const submissionId = digest(attempt);
const text = 'Answer both questions.\n\nRead the overview.\n\nOpenKit submission ';

/** Drives the adapter's inference reader with a current request and a prior equal submission. */
export function qualifyInputConsumption(
  adapter: string,
  request: (
    active: string,
    previous: string
  ) => Parameters<
    NonNullable<ReturnType<NonNullable<WorkerResidentAdapter['createInputConsumptionObserver']>>>
  >
) {
  const rendered = text + submissionId;
  const stale = text + digest('previous-attempt');
  const setup = () => {
    const append = vi.fn(async () => {});
    const observe = WORKER_ADAPTERS[adapter]?.createInputConsumptionObserver?.(
      adapter,
      attempt,
      rendered,
      append
    );
    if (!observe) throw new Error('Missing receiver for this adapter.');
    return { observe, append };
  };
  describe(`input.consumed ${adapter} processing read-back`, () => {
    it('reports the observed bytes of the active submission', async () => {
      const { observe, append } = setup();
      await observe(...request(rendered, stale));
      expect(append).toHaveBeenCalledExactlyOnceWith({
        type: 'input.consumed',
        data: { submissionId, inputDigest: digest(rendered) },
      });
    });
    it('reports nothing after intake without an inference request', async () => {
      const { observe, append } = setup();
      await observe('/worker-control/event-append', { prompt: rendered, status: 'started' });
      expect(append).not.toHaveBeenCalled();
      const fixture = residentTurnFixture(undefined, adapter, rendered);
      const onStarted = vi.fn();
      const onInputAccepted = vi.fn();
      const events: string[] = [];
      fixture.startTurn.mockImplementationOnce(async (input) => {
        input.onInputAccepted?.();
        return {
          interrupt: async () => {},
          settled: Promise.resolve({
            assistantText: null,
            status: 'failed',
            stopReason: 'setup-failed',
          }),
        };
      });
      try {
        await fixture.run({
          leaseId: attempt,
          onStarted,
          onInputAccepted,
          fetch: async (url, init) => {
            if (url.endsWith('/events/append'))
              events.push(JSON.parse(init.body).record.event.type);
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({ accepted: true, diagnostics: [], schemaVersion: 2 }),
            };
          },
        });
        expect(onInputAccepted).toHaveBeenCalledOnce();
        expect(onStarted).toHaveBeenCalledOnce();
        expect(events).toContain('worker.ready');
        expect(events).not.toContain('input.consumed');
      } finally {
        rmSync(fixture.root, { recursive: true, force: true });
      }
    });
    it('rejects history, a stale submission and changed bytes under the current identity', async () => {
      const { observe, append } = setup();
      await observe(...request(stale, rendered));
      await observe(...request('changed ' + rendered, stale));
      expect(append).not.toHaveBeenCalled();
    });
    it('coalesces concurrent and later replay of the same observation', async () => {
      const { observe, append } = setup();
      const current = request(rendered, stale);
      await Promise.all([observe(...current), observe(...current)]);
      await observe(...current);
      expect(append).toHaveBeenCalledOnce();
    });
  });
}
