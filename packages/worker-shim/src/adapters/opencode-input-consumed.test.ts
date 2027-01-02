import { sha256Hex } from '@openkit/protocol/digest';
import { expect, it, vi } from 'vitest';
import { qualifyInputConsumption } from '../test-support/input-processing.js';
import { createInputConsumptionObserver } from './input-consumption.js';

const message = (content: string) => ({ role: 'user', content });
qualifyInputConsumption('opencode', (active, previous) => [
  '/inference/v1/chat/completions',
  { messages: [message(previous), message(active)] },
  'primary',
]);
it('excludes title generation and unknown request kinds even with current text', async () => {
  const input = 'OpenKit submission ' + sha256Hex('lease');
  const append = vi.fn(async () => {});
  const observe = createInputConsumptionObserver('opencode', 'lease', input, append)!;
  for (const kind of ['title', 'unknown', undefined])
    await observe('/inference/v1/chat/completions', { messages: [message(input)] }, kind);
  await observe('/worker-control/event-append', { messages: [message(input)] }, 'primary');
  expect(append).not.toHaveBeenCalled();
});
