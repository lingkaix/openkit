import { sha256Hex } from '@openkit/protocol/digest';
import { expect, it, vi } from 'vitest';
import { qualifyInputConsumption } from '../test-support/input-processing.js';
import { createInputConsumptionObserver } from './input-consumption.js';

const message = (text: string) => ({
  type: 'message',
  role: 'user',
  content: [{ type: 'input_text', text }],
});
const hint = { runtimeFamily: 'codex', requestKind: 'turn', nativeTurnId: 'native-turn' };
qualifyInputConsumption('codex', (active, previous) => [
  '/inference/v1/responses',
  {
    openkit_runtime_hint: hint,
    input: [message(previous), message(active)],
  },
]);
it('ignores prewarm, child and compaction requests with identical current text', async () => {
  const input = 'OpenKit submission ' + sha256Hex('lease');
  const append = vi.fn(async () => {});
  const observe = createInputConsumptionObserver('codex', 'lease', input, append)!;
  for (const other of [
    { requestKind: 'prewarm' },
    { requestKind: 'compaction' },
    { parentNativeThreadId: 'parent' },
  ])
    await observe('/inference/v1/responses', {
      input: [message(input)],
      openkit_runtime_hint: { ...hint, ...other },
    });
  await observe('/worker-control/event-append', {
    input: [message(input)],
    openkit_runtime_hint: hint,
  });
  expect(append).not.toHaveBeenCalled();
});
