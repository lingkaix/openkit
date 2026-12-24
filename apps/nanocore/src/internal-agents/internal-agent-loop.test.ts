import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  type AgentAssistantMessage,
  type AgentMessage,
  type AgentTool,
  type InternalAgentProviderRequest,
  runInternalAgentLoop,
} from './internal-agent-loop.js';

const model = {
  logicalModelId: 'assistant',
  capabilities: ['chat-completions', 'tool-calling'],
  modelFamilyId: 'gpt-5',
};

function userMessage(text = 'Inspect the environment.'): AgentMessage {
  return { role: 'user', content: [{ type: 'text', text }] };
}

function assistantMessage(
  content: AgentAssistantMessage['content'],
  truncated = false
): AgentAssistantMessage {
  return { role: 'assistant', content, truncated };
}

function input(tools: readonly AgentTool[] = []) {
  return {
    systemPrompt: 'Act only through the supplied tools.',
    messages: [userMessage()],
    tools,
    model,
    limits: { maxModelTurns: 4, maxToolCalls: 3, deadlineMs: 5_000 },
    signal: new AbortController().signal,
  };
}

/** Reads the diagnostic bridge without prescribing object-versus-JSON sink formatting. */
function warningRecord(args: readonly unknown[]): Record<string, unknown> {
  const object = args.find((value) => value !== null && typeof value === 'object');
  if (object) return object as Record<string, unknown>;
  const json = args.find((value) => typeof value === 'string' && value.startsWith('{'));
  expect(json).toBeDefined();
  return JSON.parse(json as string) as Record<string, unknown>;
}

/** Observes the warning's call correlation independently of its encoding or digest choice. */
function warningCallCorrelation(record: Record<string, unknown>): string {
  const field = Object.entries(record).find(
    ([key, value]) => /call|correlation/i.test(key) && typeof value === 'string'
  );
  expect(field).toBeDefined();
  expect(field![1]).not.toBe('');
  return field![1] as string;
}

describe('internal Agent loop', () => {
  it('terminates with tool_result_invalid when Tool result sanitization throws', async () => {
    const privateValue = randomUUID();
    const rawResult = JSON.stringify({ privateValue });
    const privateFailure = randomUUID();
    let executed = false;
    let sanitizerFaults = 0;
    const parse = JSON.parse;
    const parseSpy = vi.spyOn(JSON, 'parse').mockImplementation((text, reviver) => {
      if (executed && text === rawResult) {
        sanitizerFaults += 1;
        throw new RangeError(privateFailure);
      }
      return parse(text, reviver);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const execute = vi.fn(async () => {
      executed = true;
      return { content: [{ type: 'text' as const, text: rawResult }] };
    });
    const tool: AgentTool = {
      name: 'environment.status',
      description: 'Read admitted native state.',
      inputSchema: { type: 'object', additionalProperties: false },
      input: z.strictObject({}),
      execute,
    };
    const call = vi
      .fn()
      .mockResolvedValueOnce({
        message: assistantMessage([
          { type: 'toolCall', callId: 'sanitize-result', name: tool.name, arguments: {} },
        ]),
      })
      .mockResolvedValueOnce({ message: assistantMessage([{ type: 'text', text: 'Stopped.' }]) });
    try {
      const result = await runInternalAgentLoop(input([tool]), call);

      expect(execute).toHaveBeenCalledTimes(1);
      expect(sanitizerFaults).toBe(1);
      // Model-Visible Results And Errors: sanitizer failure is terminal before another model turn.
      expect.soft(result).toMatchObject({ kind: 'failed', code: 'tool_result_invalid' });
      expect.soft(call).toHaveBeenCalledTimes(1);
      const visible = JSON.stringify({
        result,
        requests: call.mock.calls,
        warnings: warn.mock.calls,
      });
      expect(visible).not.toContain(privateValue);
      expect(visible).not.toContain(privateFailure);
    } finally {
      parseSpy.mockRestore();
      warn.mockRestore();
    }
  });

  it.each([false, true])(
    'logs one safe warning per unexpected Tool failure with failing sink=%s',
    async (failingSink) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {
        if (failingSink) throw new Error('Synthetic diagnostic sink failure.');
      });
      try {
        const tool: AgentTool = {
          name: 'environment.status',
          description: 'Read admitted native state.',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
          input: z.object({ query: z.string().optional() }),
          execute: async () => {
            const error = Object.assign(
              new TypeError('exception-body-canary token=secret-canary'),
              {
                code: 'token=code-value-canary',
                body: 'result-body-canary',
              }
            );
            error.stack =
              'TypeError: exception-body-canary\n at /private/fixture/host-path-canary:1:1';
            throw error;
          },
        };
        const calls = ['unexpected-1', 'unexpected-2'];
        const call = vi
          .fn()
          .mockResolvedValueOnce({
            message: assistantMessage(
              calls.map((callId) => ({
                type: 'toolCall' as const,
                callId,
                name: tool.name,
                arguments: { query: 'argument-body-canary' },
              }))
            ),
          })
          .mockResolvedValueOnce({
            message: assistantMessage([{ type: 'text', text: 'Stopped.' }]),
          });
        const result = await runInternalAgentLoop(input([tool]), call);
        expect(result.kind).toBe('quiescent');
        const feedback = call.mock.calls[1]?.[0].messages.filter(
          (message: AgentMessage) => message.role === 'tool'
        );
        // MEM-1 preserves the existing model-visible unexpected-failure observation verbatim.
        expect(feedback).toEqual(
          calls.map((callId) => ({
            role: 'tool',
            callId,
            isError: true,
            content: [{ type: 'text', text: 'The Tool failed without a safe result.' }],
          }))
        );
        expect(warn).toHaveBeenCalledTimes(2);
        const records = warn.mock.calls.map(warningRecord);
        const correlations = records.map(warningCallCorrelation);
        expect(new Set(correlations).size).toBe(calls.length);
        for (const record of records) {
          const values = JSON.stringify(record);
          expect(values).toContain(model.logicalModelId);
          expect(values).toContain(tool.name);
          expect(values).toContain('TypeError');
        }
        // The Log Contract permits a fixed event code, not arbitrary exception properties.
        const eventCodes = records.map((record) =>
          Object.entries(record)
            .filter(([key, value]) => /(?:code|event)/i.test(key) && typeof value === 'string')
            .map(([, value]) => value)
        );
        expect(eventCodes[0]?.length).toBeGreaterThan(0);
        expect(eventCodes[1]).toEqual(eventCodes[0]);
        const logged = JSON.stringify(warn.mock.calls);
        for (const canary of [
          'argument-body-canary',
          'result-body-canary',
          'exception-body-canary',
          'secret-canary',
          'code-value-canary',
          '/private/fixture/host-path-canary',
        ])
          expect(logged).not.toContain(canary);
      } finally {
        warn.mockRestore();
      }
    }
  );

  it('keeps hostile provider call IDs out of warnings while retaining deterministic call correlation', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const tool: AgentTool = {
        name: 'environment.status',
        description: 'Read admitted native state.',
        inputSchema: { type: 'object' },
        input: z.object({}),
        execute: async () => {
          throw new TypeError('Synthetic Tool failure.');
        },
      };
      const hostileIds = [
        '/private/fixture/host-path-call-id-canary',
        'private prose with source-body-call-id-canary',
        '/private/fixture/host-path-call-id-canary',
      ];
      for (const callId of hostileIds) {
        const call = vi
          .fn()
          .mockResolvedValueOnce({
            message: assistantMessage([
              { type: 'toolCall', callId, name: tool.name, arguments: {} },
            ]),
          })
          .mockResolvedValueOnce({
            message: assistantMessage([{ type: 'text', text: 'Stopped.' }]),
          });
        const result = await runInternalAgentLoop(input([tool]), call);
        expect(result.kind).toBe('quiescent');
        expect(call.mock.calls[1]?.[0].messages.at(-1)).toEqual({
          role: 'tool',
          callId,
          isError: true,
          content: [{ type: 'text', text: 'The Tool failed without a safe result.' }],
        });
      }
      // S64 correlation-only IDs do not override the telemetry Data Safety boundary.
      expect(warn).toHaveBeenCalledTimes(hostileIds.length);
      const correlations = warn.mock.calls.map(warningRecord).map(warningCallCorrelation);
      expect(correlations[0]).toBe(correlations[2]);
      expect(correlations[0]).not.toBe(correlations[1]);
      const logged = JSON.stringify(warn.mock.calls);
      for (const canary of ['host-path-call-id-canary', 'source-body-call-id-canary'])
        expect(logged).not.toContain(canary);
    } finally {
      warn.mockRestore();
    }
  });

  it('binds one-based accepted Tool occurrences independently of model call IDs', async () => {
    const accepted: unknown[] = [];
    const tool: AgentTool = {
      name: 'native.test',
      description: 'Read native state.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      input: z.strictObject({}),
      execute: async (_value, context) => {
        accepted.push({
          callId: context.callId,
          occurrence: Reflect.get(context, 'toolOccurrence'),
        });
        return { content: [{ type: 'text', text: 'Observed.' }] };
      },
    };
    const call = vi
      .fn()
      .mockResolvedValueOnce({
        message: assistantMessage([
          { type: 'toolCall', callId: 'unknown', name: 'missing', arguments: {} },
          {
            type: 'toolCall',
            callId: 'invalid',
            name: tool.name,
            arguments: { toolOccurrence: 900 },
          },
          { type: 'toolCall', callId: 'provider-900', name: tool.name, arguments: {} },
        ]),
      })
      .mockResolvedValueOnce({
        message: assistantMessage([
          { type: 'toolCall', callId: 'provider-1', name: tool.name, arguments: {} },
        ]),
      })
      .mockResolvedValueOnce({ message: assistantMessage([{ type: 'text', text: 'Done.' }]) });
    expect((await runInternalAgentLoop(input([tool]), call)).kind).toBe('quiescent');
    expect(accepted).toEqual([
      { callId: 'provider-900', occurrence: 1 },
      { callId: 'provider-1', occurrence: 2 },
    ]);
  });

  it('executes complete tool calls in provider order after strict schema validation', async () => {
    const executionOrder: string[] = [];
    const tools: AgentTool[] = [
      {
        name: 'environment.status',
        description: 'Read one environment status.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
        input: z.strictObject({ id: z.string() }),
        execute: async (value) => {
          executionOrder.push((value as { id: string }).id);
          return { content: [{ type: 'text', text: `ready:${(value as { id: string }).id}` }] };
        },
      },
    ];
    const call = vi
      .fn()
      .mockResolvedValueOnce({
        message: assistantMessage([
          {
            type: 'toolCall',
            callId: 'call_1',
            name: 'environment.status',
            arguments: { id: 'one' },
          },
          {
            type: 'toolCall',
            callId: 'call_2',
            name: 'environment.status',
            arguments: { id: 'two' },
          },
        ]),
      })
      .mockResolvedValueOnce({
        message: assistantMessage([{ type: 'text', text: 'Both ready.' }]),
      });

    const result = await runInternalAgentLoop(input(tools), call);

    expect(result.kind).toBe('quiescent');
    expect(executionOrder).toEqual(['one', 'two']);
    expect(call).toHaveBeenCalledTimes(2);
    expect(call.mock.calls[0]?.[0].tools).toEqual([
      {
        name: 'environment.status',
        description: 'Read one environment status.',
        inputSchema: tools[0]?.inputSchema,
      },
    ]);
    expect(call.mock.calls[1]?.[0].messages.slice(-2)).toEqual([
      {
        role: 'tool',
        callId: 'call_1',
        content: [{ type: 'text', text: 'ready:one' }],
        isError: false,
      },
      {
        role: 'tool',
        callId: 'call_2',
        content: [{ type: 'text', text: 'ready:two' }],
        isError: false,
      },
    ]);
  });

  it('does not execute invalid or truncated calls and bounds correction by model turns', async () => {
    const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'unsafe' }] }));
    const tool: AgentTool = {
      name: 'environment.prepare',
      description: 'Prepare one environment candidate.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { image: { type: 'string' } },
        required: ['image'],
      },
      input: z.strictObject({ image: z.string() }),
      execute,
    };
    const invalid = await runInternalAgentLoop(
      { ...input([tool]), limits: { maxModelTurns: 2, maxToolCalls: 2, deadlineMs: 5_000 } },
      vi
        .fn()
        .mockResolvedValueOnce({
          message: assistantMessage([
            {
              type: 'toolCall',
              callId: 'invalid',
              name: tool.name,
              arguments: { image: 'ok', extra: true },
            },
          ]),
        })
        .mockResolvedValueOnce({
          message: assistantMessage([{ type: 'text', text: 'Cannot prepare.' }]),
        })
    );
    const truncated = await runInternalAgentLoop(
      { ...input([tool]), limits: { maxModelTurns: 1, maxToolCalls: 2, deadlineMs: 5_000 } },
      vi.fn().mockResolvedValue({
        message: assistantMessage(
          [
            {
              type: 'toolCall',
              callId: 'truncated',
              name: tool.name,
              arguments: { image: 'ok' },
            },
          ],
          true
        ),
      })
    );

    expect(invalid.kind).toBe('quiescent');
    expect(truncated).toMatchObject({ kind: 'limit_reached', limit: 'model_turns' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('still refuses a bad Tool argument after the same schema was used in an earlier run', async () => {
    const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'unsafe' }] }));
    const tool: AgentTool = {
      name: 'environment.prepare',
      description: 'Prepare one environment candidate.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { image: { type: 'string' } },
        required: ['image'],
      },
      input: z.strictObject({ image: z.string() }),
      execute,
    };
    const refuse = () =>
      runInternalAgentLoop(
        { ...input([tool]), limits: { maxModelTurns: 2, maxToolCalls: 2, deadlineMs: 5_000 } },
        vi
          .fn()
          .mockResolvedValueOnce({
            message: assistantMessage([
              {
                type: 'toolCall',
                callId: 'invalid-again',
                name: tool.name,
                arguments: { image: 'ok', extra: true },
              },
            ]),
          })
          .mockResolvedValueOnce({
            message: assistantMessage([{ type: 'text', text: 'Cannot prepare.' }]),
          })
      );
    expect((await refuse()).kind).toBe('quiescent');
    expect((await refuse()).kind).toBe('quiescent');
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses a bad argument with the Zod owner of the Tool', async () => {
    const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'unsafe' }] }));
    const tool: AgentTool = {
      name: 'environment.prepare',
      description: 'Prepare one environment candidate.',
      inputSchema: { type: 'object' },
      input: z.strictObject({ image: z.string() }),
      execute,
    };
    const result = await runInternalAgentLoop(
      { ...input([tool]), limits: { maxModelTurns: 2, maxToolCalls: 2, deadlineMs: 5_000 } },
      vi
        .fn()
        .mockResolvedValueOnce({
          message: assistantMessage([
            {
              type: 'toolCall',
              callId: 'invalid-zod',
              name: tool.name,
              arguments: { image: 'ok', extra: true },
            },
          ]),
        })
        .mockResolvedValueOnce({
          message: assistantMessage([{ type: 'text', text: 'Cannot prepare.' }]),
        })
    );
    expect(result.kind).toBe('quiescent');
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects duplicate call ids before executing any closure', async () => {
    const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }));
    const tool: AgentTool = {
      name: 'environment.status',
      description: 'Read status.',
      inputSchema: { type: 'object' },
      input: z.object({}),
      execute,
    };
    const result = await runInternalAgentLoop(
      input([tool]),
      vi.fn().mockResolvedValue({
        message: assistantMessage([
          { type: 'toolCall', callId: 'duplicate', name: tool.name, arguments: {} },
          { type: 'toolCall', callId: 'duplicate', name: tool.name, arguments: {} },
        ]),
      })
    );

    expect(result).toMatchObject({ kind: 'failed', code: 'provider_response_invalid' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('stops a hanging tool at the deadline and ignores its late result', async () => {
    let resolveTool!: (value: { content: readonly [{ type: 'text'; text: string }] }) => void;
    const toolPromise = new Promise<{ content: readonly [{ type: 'text'; text: string }] }>(
      (resolve) => {
        resolveTool = resolve;
      }
    );
    const onTextIncrement = vi.fn();
    const tool: AgentTool = {
      name: 'environment.status',
      description: 'Read status.',
      inputSchema: { type: 'object' },
      input: z.object({}),
      execute: () => toolPromise,
    };
    const result = await runInternalAgentLoop(
      {
        ...input([tool]),
        limits: { maxModelTurns: 2, maxToolCalls: 2, deadlineMs: 10 },
        onTextIncrement,
      },
      vi.fn().mockImplementation(async (request) => {
        request.onTextIncrement?.('starting');
        return {
          message: assistantMessage([
            { type: 'toolCall', callId: 'hang', name: tool.name, arguments: {} },
          ]),
        };
      })
    );
    resolveTool({ content: [{ type: 'text', text: 'late' }] });
    await Promise.resolve();

    expect(result).toMatchObject({ kind: 'limit_reached', limit: 'deadline' });
    expect(onTextIncrement).toHaveBeenCalledWith('starting');
    expect(result.messages).not.toContainEqual(
      expect.objectContaining({ role: 'tool', content: [{ type: 'text', text: 'late' }] })
    );
  });

  it('discards a Provider result when the caller cancels before it settles', async () => {
    const controller = new AbortController();
    const initial = input();
    const call = vi.fn(async () => {
      // Cancel after the dependency race settles, before the loop consumes its result.
      queueMicrotask(() => queueMicrotask(() => controller.abort()));
      return { message: assistantMessage([{ type: 'text', text: 'Too late.' }]) };
    });

    const result = await runInternalAgentLoop({ ...initial, signal: controller.signal }, call);

    expect(result).toEqual({ kind: 'aborted', messages: initial.messages });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('discards a Tool result when the closure cancels its run', async () => {
    const controller = new AbortController();
    const tool: AgentTool = {
      name: 'environment.status',
      description: 'Read status.',
      inputSchema: { type: 'object' },
      input: z.object({}),
      execute: async () => {
        queueMicrotask(() => queueMicrotask(() => controller.abort()));
        return { content: [{ type: 'text', text: 'Too late.' }] };
      },
    };
    const message = assistantMessage([
      { type: 'toolCall', callId: 'cancel', name: tool.name, arguments: {} },
    ]);
    const initial = input([tool]);
    const call = vi.fn(async () => ({ message }));

    const result = await runInternalAgentLoop({ ...initial, signal: controller.signal }, call);

    expect(result).toEqual({ kind: 'aborted', messages: [...initial.messages, message] });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('observes a dependency rejection when invocation synchronously cancels the run', async () => {
    const controller = new AbortController();
    const initial = input();
    let calls = 0;
    // A mock wrapper can observe rejections itself and hide the loop's missing handler.
    const call = () => {
      calls += 1;
      controller.abort();
      return Promise.reject(new Error('Cancelled dependency failed.'));
    };

    const result = await runInternalAgentLoop({ ...initial, signal: controller.signal }, call);
    // Give the runner a turn to detect an unobserved dependency rejection.
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(result).toEqual({ kind: 'aborted', messages: initial.messages });
    expect(calls).toBe(1);
  });

  it.each(['quiescent', 'failed', 'limit_reached'] as const)(
    'ignores saved text callbacks after a %s exit',
    async (kind) => {
      vi.useFakeTimers();
      try {
        let emit!: NonNullable<InternalAgentProviderRequest['onTextIncrement']>;
        const onTextIncrement = vi.fn();
        const call = vi.fn(async (request: InternalAgentProviderRequest) => {
          emit = request.onTextIncrement!;
          emit('Before exit.');
          if (kind === 'failed') throw new Error('Provider failed.');
          return {
            message: assistantMessage(
              kind === 'limit_reached'
                ? [{ type: 'toolCall', callId: 'unknown', name: 'unavailable', arguments: {} }]
                : [{ type: 'text', text: 'Done.' }]
            ),
          };
        });
        const initial = input();

        const result = await runInternalAgentLoop(
          { ...initial, limits: { ...initial.limits, maxModelTurns: 1 }, onTextIncrement },
          call
        );
        emit('After exit.');

        expect(result.kind).toBe(kind);
        expect(call).toHaveBeenCalledTimes(1);
        expect(onTextIncrement.mock.calls).toEqual([['Before exit.']]);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('keeps the first cancellation cause when a deadline precedes caller cancellation', async () => {
    const controller = new AbortController();
    const initial = input();
    const call = vi.fn((request: InternalAgentProviderRequest) => {
      request.signal.addEventListener('abort', () => controller.abort(), { once: true });
      return new Promise<never>(() => undefined);
    });

    const result = await runInternalAgentLoop(
      {
        ...initial,
        signal: controller.signal,
        limits: { ...initial.limits, deadlineMs: 10 },
      },
      call
    );

    expect(controller.signal.aborted).toBe(true);
    expect(result).toEqual({
      kind: 'limit_reached',
      limit: 'deadline',
      messages: initial.messages,
    });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('redacts model-visible tool text and ignores observer failures', async () => {
    const tool: AgentTool = {
      name: 'environment.status',
      description: 'Read status.',
      inputSchema: { type: 'object' },
      input: z.object({}),
      execute: async () => ({
        content: [{ type: 'text', text: 'authorization: Bearer secret-value token=abc123' }],
        details: { private: 'must stay server-side' },
      }),
    };
    const call = vi
      .fn()
      .mockImplementationOnce(async (request) => {
        request.onTextIncrement?.('ignored observer exception');
        return {
          message: assistantMessage([
            { type: 'toolCall', callId: 'safe', name: tool.name, arguments: {} },
          ]),
        };
      })
      .mockResolvedValueOnce({ message: assistantMessage([{ type: 'text', text: 'Done.' }]) });

    const result = await runInternalAgentLoop(
      {
        ...input([tool]),
        onTextIncrement: () => {
          throw new Error('disconnected');
        },
      },
      call
    );

    expect(result.kind).toBe('quiescent');
    expect(JSON.stringify(call.mock.calls[1]?.[0].messages)).not.toContain('secret-value');
    expect(JSON.stringify(call.mock.calls[1]?.[0].messages)).not.toContain('abc123');
    expect(JSON.stringify(call.mock.calls[1]?.[0].messages)).not.toContain('must stay server-side');
  });
});

describe('internal Agent assembled context', () => {
  it('consumes a completed caller-assembled Tool exchange without replay or input mutation', async () => {
    const execute = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'Unexpected replay.' }],
    }));
    const tool: AgentTool = {
      name: 'source.read',
      description: 'Read an admitted source.',
      inputSchema: { type: 'object', additionalProperties: false },
      input: z.strictObject({}),
      execute,
    };
    const messages: readonly AgentMessage[] = Object.freeze([
      userMessage('Read the admitted source.'),
      assistantMessage([
        { type: 'toolCall', callId: 'settled-read', name: tool.name, arguments: {} },
      ]),
      {
        role: 'tool' as const,
        callId: 'settled-read',
        content: [{ type: 'text' as const, text: 'Settled observation.' }],
        isError: false,
      },
      userMessage('Explain that observation without another read.'),
    ]);
    const before = structuredClone(messages);
    const call = vi.fn(async (_request: InternalAgentProviderRequest) => ({
      message: assistantMessage([{ type: 'text', text: 'The retained observation is available.' }]),
    }));
    const assembled = { ...input([tool]), messages };

    const result = await runInternalAgentLoop(assembled, call);

    expect(result.kind).toBe('quiescent');
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0]?.[0].messages).toEqual(before);
    expect(messages).toEqual(before);
    expect(result.messages.slice(0, before.length)).toEqual(before);
    expect(execute).not.toHaveBeenCalled();
  });

  it('uses only newly assembled history and the current Tool closure in a fresh run', async () => {
    const earlierExecute = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'earlier-source-only' }],
    }));
    const currentExecute = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'Current source access is denied.' }],
      isError: true,
    }));
    const definition = {
      name: 'source.read',
      description: 'Read an admitted source.',
      inputSchema: { type: 'object', additionalProperties: false },
      input: z.strictObject({}),
    };
    const earlierProvider = vi
      .fn()
      .mockResolvedValueOnce({
        message: assistantMessage([
          { type: 'toolCall', callId: 'earlier-read', name: definition.name, arguments: {} },
        ]),
      })
      .mockResolvedValueOnce({
        message: assistantMessage([{ type: 'text', text: 'Earlier answer.' }]),
      });
    const earlier = await runInternalAgentLoop(
      {
        ...input([{ ...definition, execute: earlierExecute }]),
        messages: [userMessage('earlier-user-only')],
      },
      earlierProvider
    );
    expect(earlier.kind).toBe('quiescent');
    expect(earlierExecute).toHaveBeenCalledTimes(1);

    const rebuiltMessages = Object.freeze([userMessage('current-authorized-input-only')]);
    const currentProvider = vi
      .fn()
      .mockResolvedValueOnce({
        message: assistantMessage([
          { type: 'toolCall', callId: 'current-read', name: definition.name, arguments: {} },
        ]),
      })
      .mockResolvedValueOnce({
        message: assistantMessage([{ type: 'text', text: 'Access remains denied.' }]),
      });
    const current = await runInternalAgentLoop(
      { ...input([{ ...definition, execute: currentExecute }]), messages: rebuiltMessages },
      currentProvider
    );

    expect(current.kind).toBe('quiescent');
    expect(currentProvider.mock.calls[0]?.[0].messages).toEqual(rebuiltMessages);
    expect(currentExecute).toHaveBeenCalledTimes(1);
    expect(earlierExecute).toHaveBeenCalledTimes(1);
    expect(currentProvider.mock.calls[1]?.[0].messages.at(-1)).toMatchObject({
      role: 'tool',
      callId: 'current-read',
      isError: true,
    });
    expect(JSON.stringify(currentProvider.mock.calls)).not.toContain('earlier-source-only');
    expect(JSON.stringify(currentProvider.mock.calls)).not.toContain('earlier-user-only');
  });
});

describe('internal Agent context ownership', () => {
  it('accepts the complete private input without a compaction field', async () => {
    const call = vi.fn(async (_request: InternalAgentProviderRequest) => ({
      message: assistantMessage([{ type: 'text', text: 'Ready.' }]),
    }));

    const result = await runInternalAgentLoop(input(), call);

    expect(result.kind).toBe('quiescent');
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0]?.[0]).not.toHaveProperty('contextManagement');
  });

  it('keeps admitted history when a dependency returns an obsolete compaction checkpoint', async () => {
    const initial = input();
    const message = assistantMessage([{ type: 'text', text: 'Answer.' }]);
    const response = {
      message,
      compactedMessages: [userMessage('Provider-owned replacement.')],
    };

    const result = await runInternalAgentLoop(initial, async () => response);

    expect(result).toEqual({ kind: 'quiescent', messages: [...initial.messages, message] });
    expect(initial.messages).toEqual([userMessage()]);
  });
});
