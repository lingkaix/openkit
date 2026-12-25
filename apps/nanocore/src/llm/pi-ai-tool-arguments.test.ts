import { createAssistantMessageEventStream, fauxAssistantMessage } from '@earendil-works/pi-ai';
import { processResponsesStream } from '@earendil-works/pi-ai/api/openai-responses-shared';
import { expect, it, vi } from 'vitest';
import { admittedModelEvent } from './model-semantic-content.js';

const item = { type: 'function_call', call_id: 'call_test', id: 'fc_test', name: 'write' };
const model = { id: 'test', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

type ResponsesEvents = Parameters<typeof processResponsesStream>[0];

/** Adds raw deltas followed by either a complete call or the provider's failure. */
async function* responses(deltas: readonly string[], argumentsJson?: string) {
  yield { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } };
  for (const delta of deltas) {
    yield { type: 'response.function_call_arguments.delta', output_index: 0, delta };
  }
  if (argumentsJson === undefined) {
    yield { type: 'error', code: 'test_error', message: 'Provider interrupted the tool call.' };
    return;
  }
  const final = { ...item, arguments: argumentsJson };
  yield {
    type: 'response.function_call_arguments.done',
    output_index: 0,
    arguments: argumentsJson,
  };
  yield { type: 'response.output_item.done', output_index: 0, item: final };
  yield { type: 'response.completed', response: { status: 'completed', output: [final] } };
}

it('emits every Responses tool delta without parsing its growing prefix', async () => {
  const deltas = ['{"body":"', ...Array.from({ length: 128 }, () => 'a')];
  const tail = '"}';
  const complete = deltas.join('') + tail;
  const output = fauxAssistantMessage([]);
  const stream = createAssistantMessageEventStream();
  const sent = vi.spyOn(stream, 'push');
  const parse = vi.spyOn(JSON, 'parse');
  try {
    await processResponsesStream(
      responses(deltas, complete) as ResponsesEvents,
      output,
      stream,
      model as Parameters<typeof processResponsesStream>[3]
    );
    const parsedArguments = parse.mock.calls
      .map(([text]) => text)
      .filter((text): text is string => typeof text === 'string' && text.startsWith('{"body"'));
    expect(parsedArguments).not.toEqual([]);
    for (const text of parsedArguments) expect(text).toBe(complete);
  } finally {
    parse.mockRestore();
  }
  const events = sent.mock.calls.map(([event]) => admittedModelEvent(event));
  expect(events.map((event) => event?.type)).toEqual([
    'toolcall_start',
    ...deltas.map(() => 'toolcall_delta'),
    'toolcall_delta',
    'toolcall_end',
  ]);
  expect(events.slice(1, -1).map((event) => event?.delta)).toEqual([...deltas, tail]);
  expect(output.content).toEqual([
    {
      type: 'toolCall',
      id: 'call_test|fc_test',
      name: 'write',
      arguments: { body: 'a'.repeat(128) },
    },
  ]);
});

it('keeps the tool argument prefix in the partial result when the Responses provider fails', async () => {
  const output = fauxAssistantMessage([]);
  await expect(
    processResponsesStream(
      responses(['{"body":"', 'partial']) as ResponsesEvents,
      output,
      createAssistantMessageEventStream(),
      model as Parameters<typeof processResponsesStream>[3]
    )
  ).rejects.toThrow('Provider interrupted the tool call.');
  expect(output.content[0]).toMatchObject({ type: 'toolCall', arguments: { body: 'partial' } });
});
