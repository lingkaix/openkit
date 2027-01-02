import { sha256Hex } from '@openkit/protocol/digest';
import { expect, it, vi } from 'vitest';
import { qualifyInputConsumption } from '../test-support/input-processing.js';
import { createInputConsumptionObserver } from './input-consumption.js';

qualifyInputConsumption('pi', (active, previous) => [
  '/inference/v1/chat/completions',
  {
    messages: [
      { role: 'user', content: previous },
      { role: 'user', content: [{ type: 'text', text: active }] },
    ],
  },
]);
it('rejects Pi prompt echoes in tool output and accepts a current text message', async () => {
  const input = `OpenKit submission ${sha256Hex('lease')}`;
  const append = vi.fn(async () => {});
  const observe = createInputConsumptionObserver('pi', 'lease', input, append)!;
  for (const role of ['assistant', 'tool', 'system'])
    await observe('/inference/v1/chat/completions', { messages: [{ role, content: input }] });
  await observe('/worker-control/event-append', { messages: [{ role: 'user', content: input }] });
  expect(append).not.toHaveBeenCalled();
  await observe('/inference/v1/chat/completions', { messages: [{ role: 'user', content: input }] });
  expect(append).toHaveBeenCalledOnce();
});
