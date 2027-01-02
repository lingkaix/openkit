import { createRequire, syncBuiltinESMExports } from 'node:module';
import { Worker } from 'node:worker_threads';
import { afterEach, expect, it, vi } from 'vitest';
import * as observations from '../history/turn-observations.js';
import * as history from '../history/work-history.js';
import type { ResolvedLLMProviderConfig } from '../providers/llm-config.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { asPiAiGatewayClientDouble } from '../test-support/pi-ai-gateway-client-double.js';
import { ModelCapture, ModelCaptureError, recordTurnEnvironment } from './model-capture.js';
import type { ModelTextCheck } from './model-credential-check.js';
import {
  LLMGatewayProviderDispatcher,
  type LLMGatewayTransportContext,
} from './provider-dispatcher.js';

const marker = 'synthetic /+? & sample';
const excluded = { state: 'unavailable', reason: 'credential-excluded' };
const context = {
  owner: { scope: 'core' as const, dataRoot: 'unused' },
  threadId: 'thread',
  turnId: 'turn',
  corr: 'call',
};

afterEach(() => vi.restoreAllMocks());

/** Observe the exact decision and bytes handed to History, before storage can change either. */
function watchCapture() {
  vi.spyOn(history, 'getTurnCaptureCoverage').mockResolvedValue({ scope: 'server', value: 'on' });
  return vi.spyOn(observations, 'recordTurnObservation').mockResolvedValue('open');
}

it('checks keys and values of the request and answer and keeps safe JSON byte for byte', async () => {
  const writes = watchCapture();
  const hidden = [
    marker,
    encodeURIComponent(marker),
    new URLSearchParams({ v: marker }).toString().slice(2),
    marker.replace('s', '\\u0073'),
    marker.replace('/', '\\/'),
    'Bearer test.example',
    'AUTHORIZATION: Bearer sample',
    'account-id = example',
    'api_key: "example"',
    'secret=example',
    'sk-' + 'sample',
    'hf_' + 'sample',
    'ghp_' + 'sample',
    JSON.stringify({ nested: JSON.stringify({ value: 'token=example' }) }),
    '{"\\u0074oken=example":1}',
  ];
  const safe = [
    '',
    'plain text 🟢',
    ' { "token": "two separate strings", "items" : [1, true, null] } ',
    'not-a-bearer',
    'max_tokens=123',
    'xsk-sample',
    'incomplete {"object":',
    'line\\nbreak',
    '\ud800',
    marker.slice(1),
  ];
  for (const sample of [...hidden, ...safe]) {
    for (const text of [sample, `${'a'.repeat(65535)}🟢 ${sample}`]) {
      for (const nested of [{ [text]: true }, { items: [null, { text }] }]) {
        const capture = new ModelCapture(context, [marker], 'provider');
        const request = { model: 'model', tools: [{ name: 'read', parameters: nested }] };
        const message = { type: 'message', content: [{ type: 'toolCall', arguments: nested }] };
        const expectedBodies = [JSON.stringify(request), JSON.stringify(message)];
        await capture.request(request);
        await capture.event({ type: 'done', message });
        for (const [index, expectedBody] of expectedBodies.entries()) {
          const observed = writes.mock.calls[index]?.[2];
          const omit = hidden.includes(sample);
          expect(observed?.payload.content).toEqual(omit ? excluded : { state: 'kept' });
          expect(observed?.body === (omit ? undefined : expectedBody)).toBe(true);
        }
        writes.mockClear();
      }
    }
  }
});

it('checks the whole interrupted answer across every split of an escaped value', async () => {
  const writes = watchCapture();
  const escaped = marker.replace('s', '\\u0073');
  for (let i = 1; i < escaped.length; i++) {
    const capture = new ModelCapture(context, [marker], 'provider');
    await capture.request({ model: 'model', input: 'Read the log.' });
    for (const delta of ['a'.repeat(65536 - i), escaped.slice(0, i), escaped.slice(i)]) {
      await capture.event({ type: 'text_delta', contentIndex: 0, delta });
    }
    expect(writes).toHaveBeenCalledTimes(1);
    await capture.event({ type: 'interrupted' });
    const response = writes.mock.calls[1]?.[2];
    expect(response?.payload.content).toEqual(excluded);
    expect(response?.body).toBeUndefined();
    writes.mockClear();
  }
});

it('refuses excluded configuration before writing and omits excluded response metadata', async () => {
  const writes = watchCapture();
  const capture = new ModelCapture(context, [marker], 'provider');
  await expect(capture.request({ model: marker })).rejects.toBeInstanceOf(ModelCaptureError);
  expect(writes).not.toHaveBeenCalled();
  await capture.request({ model: 'model', input: 'safe' });
  await capture.event({ type: 'done', reportedModel: marker, message: { content: [] } });
  const response = writes.mock.calls[1]?.[2];
  expect(response?.payload.content).toEqual(excluded);
  expect(response?.payload).not.toHaveProperty('reportedModel');
  expect(response?.body).toBeUndefined();
});

const provider: ResolvedLLMProviderConfig = {
  id: 'test',
  displayName: 'Test',
  adapterId: 'openai',
  apiKey: marker,
  models: ['model'],
  baseUrl: null,
  requiresApiKey: true,
  gatewayCapabilities: { chatCompletions: 'native', responses: 'native' },
};

function callWithAnswer(text: string) {
  const createChatCompletion = vi.fn(
    async (_provider, _request, _usage, transport: LLMGatewayTransportContext) => {
      await transport.onModelEvent?.({
        type: 'done',
        message: { content: [{ type: 'text', text }] },
      });
    }
  );
  const dispatcher = new LLMGatewayProviderDispatcher({
    piAiClient: asPiAiGatewayClientDouble({ createChatCompletion }),
  });
  const call = (profile = provider) =>
    dispatcher.createChatCompletion(
      profile,
      { model: 'model', messages: [{ role: 'user', content: text }] },
      { capture: context }
    );
  return { call, createChatCompletion };
}

it('checks the request and answer with the same values and reads them anew on the next call', async () => {
  const writes = watchCapture();
  const profile = { ...provider };
  const { call, createChatCompletion } = callWithAnswer(marker);
  const pending = call(profile);
  profile.apiKey = 'changed';
  await pending;
  await call(profile);
  expect(createChatCompletion).toHaveBeenCalledTimes(2);
  expect(writes.mock.calls.map(([, , observation]) => observation.payload.content)).toEqual([
    excluded,
    excluded,
    { state: 'kept' },
    { state: 'kept' },
  ]);
});

it.each(['loss', 'timeout'] as const)(
  'records only gaps on worker %s and still calls the provider once',
  async (failure) => {
    const writes = watchCapture();
    const { call, createChatCompletion } = callWithAnswer('example '.repeat(10_000));
    let deadline: AbortController;
    if (failure === 'timeout') {
      vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
        deadline = new AbortController();
        return deadline.signal;
      });
    }
    const post = Worker.prototype.postMessage;
    const tasks = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
      this: Worker,
      ...args
    ) {
      if (failure === 'loss') {
        // Lose the reader before handoff. The unsent port must close without a verdict.
        const { reply } = args[0] as ModelTextCheck;
        void this.terminate().then(() => reply.close());
      } else {
        post.apply(this, args);
        deadline.abort();
      }
    });
    await call();
    expect(tasks).toHaveBeenCalledTimes(2);
    if (failure === 'timeout') expect(AbortSignal.timeout).toHaveBeenCalledWith(5_000);
    expect(createChatCompletion).toHaveBeenCalledTimes(1);
    expect(writes).toHaveBeenCalledTimes(2);
    for (const [, , observation] of writes.mock.calls) {
      expect(observation.payload.content).toEqual({
        state: 'unavailable',
        reason: 'capture-failed',
      });
      expect(observation.body).toBeUndefined();
    }
    tasks.mockRestore();
    await call();
    expect(writes.mock.calls[2]?.[2].payload.content).toEqual({ state: 'kept' });
    expect(writes.mock.calls[3]?.[2].payload.content).toEqual({ state: 'kept' });
  }
);

it('keeps the complete answer as checked even when a caller changes it during the check', async () => {
  const writes = watchCapture();
  const capture = new ModelCapture(context, [marker], 'provider');
  await capture.request({ model: 'model', input: 'read' });
  const part = { type: 'text', text: `${'a'.repeat(65535)}🟢` };
  const message = { content: [part] };
  const expected = JSON.stringify(message);
  const recording = capture.event({ type: 'done', message });
  part.text = marker;
  await recording;
  expect(writes.mock.calls[1]?.[2].body === expected).toBe(true);
});

it('refuses before dispatch when the capture setting or mandatory request record is unavailable', async () => {
  const writes = watchCapture();
  const { call, createChatCompletion } = callWithAnswer('review');
  vi.mocked(history.getTurnCaptureCoverage).mockRejectedValueOnce(new Error('unreadable'));
  await expect(call()).rejects.toBeInstanceOf(ModelCaptureError);
  expect(writes).not.toHaveBeenCalled();
  writes.mockRejectedValueOnce(new Error('unwritable')).mockResolvedValueOnce('ended');
  await expect(call()).rejects.toBeInstanceOf(ModelCaptureError);
  await expect(call()).rejects.toBeInstanceOf(ModelCaptureError);
  expect(createChatCompletion).not.toHaveBeenCalled();
});

it('keeps exactly 16 MiB of JSON and still checks content beyond that limit', async () => {
  const writes = watchCapture();
  const limit = 16 * 1024 * 1024;
  const length = limit - Buffer.byteLength(JSON.stringify({ model: 'model', input: '' }));
  const text = 'x'.repeat(limit + 1);
  for (const [input, expected] of [
    [text.slice(0, length), { state: 'kept' }],
    [text.slice(0, length + 1), { state: 'unavailable', reason: 'limit-exceeded' }],
    [text, { state: 'unavailable', reason: 'limit-exceeded' }],
    [`${text}${marker}`, excluded],
  ] as const) {
    await new ModelCapture(context, [marker], 'provider').request({ model: 'model', input });
    const observed = writes.mock.calls[0]?.[2];
    expect(observed?.payload.content).toEqual(expected);
    expect(observed?.body?.length).toBe(expected.state === 'kept' ? limit : undefined);
    writes.mockClear();
  }
});

it('records the startup release identity in turn environment without touching the filesystem on Main', async () => {
  const writes = watchCapture();
  const cjsFs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
  const readSpy = vi.spyOn(cjsFs, 'readFileSync');
  const statSpy = vi.spyOn(cjsFs, 'statSync');
  const existsSpy = vi.spyOn(cjsFs, 'existsSync');
  syncBuiltinESMExports();
  try {
    const release = { releaseTag: 'v0.2.0-rc.8', sourceCommit: 'a'.repeat(40) };
    const expectedRelease = structuredClone(release);
    await recordTurnEnvironment(history.serverHistory('unused', CORE_CALLER), 'turn', {
      release,
      systemPrompt: 'Be concise.',
      tools: [{ name: 'read', inputSchema: { type: 'object' } }],
    });
    expect(writes).toHaveBeenCalledTimes(1);
    expect(writes.mock.calls[0]?.[2].payload.release).toEqual(expectedRelease);
    expect(readSpy).not.toHaveBeenCalled();
    expect(statSpy).not.toHaveBeenCalled();
    expect(existsSpy).not.toHaveBeenCalled();
  } finally {
    readSpy.mockRestore();
    statSpy.mockRestore();
    existsSpy.mockRestore();
    syncBuiltinESMExports();
  }
});
