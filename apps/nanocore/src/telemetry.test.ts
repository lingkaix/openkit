import fs, { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Span, SpanStatusCode, type Tracer, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
  type SpanExporter,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKER_ADAPTERS } from '../../../packages/worker-shim/src/adapter-registry.js';
import { withMainLoopOperation } from './main-loop-observer.js';
import {
  captureTelemetryContext,
  createHttpTelemetryMiddleware,
  injectTelemetryContext,
  type QueueWaitOutcome,
  recordNanoHostEffectAcceptance,
  resolveTelemetryConfiguration,
  shutdownTelemetry,
  startTelemetry as startProductionTelemetry,
  startTurnQueueWaitTelemetry,
  tracesExportUrl,
  withLifecycleStageTelemetry,
  withTurnDispatchTelemetry,
} from './telemetry.js';

const VALID_ENDPOINT = 'http://127.0.0.1:4318';
const TEST_BOOT_ID = 'boot_telemetry-instance';
const readFilesystemStats = fs.statfs;
let logDirectory: string;

beforeEach(async () => {
  logDirectory = await mkdtemp(join(tmpdir(), 'telemetry-lifecycle-'));
  vi.spyOn(fs, 'statfs').mockImplementation(finiteFilesystemStats);
});

afterEach(async () => {
  try {
    await shutdownTelemetry();
  } finally {
    vi.restoreAllMocks();
    await rm(logDirectory, { recursive: true, force: true });
  }
});

/**
 * Supplies finite, healthy capacity without interpreting the backing filesystem's inode zeros.
 * The capacity fixture is not a production threshold; all file operations remain real.
 */
async function finiteFilesystemStats(...args: Parameters<typeof fs.statfs>) {
  const stats = await readFilesystemStats(...args);
  const capacity = {
    type: 0xef53,
    bsize: 4096,
    blocks: 1_048_576,
    bfree: 1_048_576,
    bavail: 1_048_576,
    files: 1_000_000,
    ffree: 900_000,
  };
  return Object.assign(
    stats,
    typeof stats.bsize === 'bigint'
      ? Object.fromEntries(Object.entries(capacity).map(([key, value]) => [key, BigInt(value)]))
      : capacity
  );
}

/** Keeps every lifecycle test's optional local sink inside its own disposable directory. */
function startTelemetry(options: Parameters<typeof startProductionTelemetry>[0]) {
  const localOptions = { ...options, logDirectory, readReserveBytes: () => 1_000_000_000 };
  return startProductionTelemetry(localOptions);
}

describe('process.telemetry configuration', () => {
  it('keeps local capture enabled when external export is absent or malformed', () => {
    for (const endpoint of [
      undefined,
      'not-a-url',
      'http://FAKE_user:FAKE_pass@127.0.0.1:4318',
      'http://127.0.0.1:4318?q=1',
      'http://127.0.0.1:4318#frag',
    ]) {
      expect(resolveTelemetryConfiguration({ OTEL_EXPORTER_OTLP_ENDPOINT: endpoint })).toEqual({
        enabled: true,
        exportConfigured: false,
      });
    }
  });

  it('disables all capture only by SDK disablement, not unsupported external headers', () => {
    expect(resolveTelemetryConfiguration({ OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT })).toEqual({
      enabled: true,
      exportConfigured: true,
    });
    expect(
      resolveTelemetryConfiguration({
        OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT,
        OTEL_SDK_DISABLED: 'TRUE',
      })
    ).toEqual({ enabled: false, exportConfigured: true });
    for (const header of ['OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_EXPORTER_OTLP_TRACES_HEADERS']) {
      expect(
        resolveTelemetryConfiguration({
          OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT,
          [header]: 'Authorization=secret-token',
        })
      ).toEqual({ enabled: true, exportConfigured: true });
    }
  });

  it('appends the stock traces suffix to the base OTLP endpoint', () => {
    expect(tracesExportUrl(VALID_ENDPOINT)).toBe(`${VALID_ENDPOINT}/v1/traces`);
    expect(tracesExportUrl(`${VALID_ENDPOINT}/`)).toBe(`${VALID_ENDPOINT}/v1/traces`);
  });
});

describe('telemetry lifecycle', () => {
  it('starts the internal Main-loop observer and stops it with telemetry ownership', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    startTelemetry({ bootId: TEST_BOOT_ID, env: {} });
    withMainLoopOperation('thread.read', () => {
      const end = performance.now() + 110;
      while (performance.now() < end) {}
    });
    await shutdownTelemetry();
    expect(warn.mock.calls.map(([message]) => String(message))).toContainEqual(
      expect.stringContaining('"event":"main_loop_long_task"')
    );
    const count = warn.mock.calls.length;
    withMainLoopOperation('thread.read', () => 'after shutdown');
    expect(warn).toHaveBeenCalledTimes(count);
  });

  it('keeps ended Turn initiation context through deferred work without inheriting a later poll', async () => {
    const exporter = new InMemorySpanExporter();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    startTelemetry({
      bootId: TEST_BOOT_ID,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT },
      exporter,
    });
    let resume!: () => void;
    const held = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const work = withTurnDispatchTelemetry('turn-existing', async () => {
      await held;
      const headers: Record<string, string> = {};
      injectTelemetryContext(captureTelemetryContext(), headers);
      return headers;
    });
    const initiation = soleSpan(exporter);
    expect(initiation.name).toBe('worker.turn.dispatch');
    expect(initiation.attributes).toEqual({ 'openkit.turn.id': 'turn-existing' });
    await httpApp().request('/items/poll-private-canary');
    const outside: Record<string, string> = {};
    injectTelemetryContext(captureTelemetryContext(), outside);
    expect(outside).toEqual({});
    resume();
    expect((await work).traceparent).toBe(
      `00-${initiation.spanContext().traceId}-${initiation.spanContext().spanId}-01`
    );
    expect(exporter.getFinishedSpans()).toHaveLength(2);
  });

  it.each([
    undefined,
    new Headers({ traceparent: 'malformed-private-canary', tracestate: 'also=private' }),
  ])('accepts a result without valid returned context as a bounded root: %s', (headers) => {
    const exporter = new InMemorySpanExporter();
    startTelemetry({
      bootId: TEST_BOOT_ID,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT },
      exporter,
    });
    withTurnDispatchTelemetry('turn-existing', () => recordNanoHostEffectAcceptance(headers));
    const spans = exporter.getFinishedSpans();
    const acceptance = spans.find((span) => span.name === 'nanohost.effect.accept')!;
    const initiation = spans.find((span) => span.name === 'worker.turn.dispatch')!;
    expect(acceptance.parentSpanContext).toBeUndefined();
    expect(acceptance.spanContext().traceId).not.toBe(initiation.spanContext().traceId);
    expect(acceptance.attributes).toEqual({});
    expect(acceptance.events).toEqual([]);
    expect(acceptance.status).toEqual({ code: SpanStatusCode.UNSET });
  });

  it('records HTTP handoff spans without caller headers, URLs, or host paths', async () => {
    const exporter = new InMemorySpanExporter();
    const logs: string[] = [];
    vi.spyOn(console, 'info').mockImplementation((message: unknown) => {
      logs.push(String(message));
    });
    startTelemetry({
      bootId: TEST_BOOT_ID,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT },
      exporter,
    });
    const app = httpApp();
    const response = await app.request('/items/abc?secret=1', {
      headers: { 'x-openkit-request-id': 'untrusted-caller-header' },
    });

    expect(response.status).toBe(200);
    const span = soleSpan(exporter);
    expect(span.name).toBe('http.server.request');
    expect(span.attributes['http.request.method']).toBe('GET');
    expect(span.attributes['http.route']).toBe('/items/:id');
    expect(span.attributes['http.response.status_code']).toBe(200);
    expect(span.attributes['openkit.http.response_phase']).toBe('handoff');
    expect(span.resource.attributes['service.name']).toBe('nanocore');
    expect(span.resource.attributes['service.instance.id']).toBe(TEST_BOOT_ID);
    expect(span.attributes).not.toHaveProperty('openkit.request_id');
    expect(JSON.stringify(span.attributes)).not.toContain('untrusted-caller-header');
    expect(JSON.stringify(span.attributes)).not.toContain('/items/abc');
    expect(JSON.stringify(span.attributes)).not.toContain('secret=1');
    expect(logs).toEqual([
      `nanocore http.server.request method=GET route=/items/:id status=200 phase=handoff trace_id=${span.spanContext().traceId}`,
    ]);
  });

  it('does not export library global tracer spans that carry error or context content', async () => {
    const exporter = new InMemorySpanExporter();
    startTelemetry({
      bootId: TEST_BOOT_ID,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT },
      exporter,
    });
    const library = trace.getTracer('better-auth');
    const leaked = library.startSpan('db findOne session');
    leaked.setAttribute('better_auth.context', 'plugin:credential-canary');
    leaked.recordException(new Error('Authorization=secret-token'));
    leaked.setStatus({
      code: SpanStatusCode.ERROR,
      message: 'session token okt_canary leaked',
    });
    leaked.end();
    const response = await httpApp().request('/items/abc');
    expect(response.status).toBe(200);
    const span = soleSpan(exporter);
    expect(span.name).toBe('http.server.request');
    expect(span.attributes['http.route']).toBe('/items/:id');
    const exported = JSON.stringify({
      names: exporter.getFinishedSpans().map((item) => item.name),
      attributes: exporter.getFinishedSpans().map((item) => item.attributes),
      status: exporter.getFinishedSpans().map((item) => item.status),
      events: exporter
        .getFinishedSpans()
        .map((item) =>
          item.events.map((event) => ({ name: event.name, attributes: event.attributes }))
        ),
    });
    expect(exported).not.toContain('better-auth');
    expect(exported).not.toContain('better_auth.context');
    expect(exported).not.toContain('plugin:credential-canary');
    expect(exported).not.toContain('secret-token');
    expect(exported).not.toContain('okt_canary');
  });

  it('does not export HTTP spans through a foreign global provider when NanoCore is disabled', async () => {
    startTelemetry({
      bootId: TEST_BOOT_ID,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT },
      exporter: new InMemorySpanExporter(),
    });
    await shutdownTelemetry();

    const foreign = new InMemorySpanExporter();
    const foreignProvider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter: foreign })],
    });
    trace.setGlobalTracerProvider(foreignProvider);
    const logs: string[] = [];
    vi.spyOn(console, 'info').mockImplementation((message: unknown) => {
      logs.push(String(message));
    });
    try {
      const response = await httpApp().request('/items/abc');
      expect(response.status).toBe(200);
      expect(foreign.getFinishedSpans()).toEqual([]);
      expect(logs).toEqual([]);
    } finally {
      await foreignProvider.shutdown();
      trace.disable();
    }
  });

  it('uses the fixed unknown route label when no template matched', async () => {
    const exporter = new InMemorySpanExporter();
    startTelemetry({
      bootId: TEST_BOOT_ID,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT },
      exporter,
    });
    const app = httpApp();
    for (const path of ['/missing', '/api/not-a-cataloged-operation', '/v1/not-a-gateway-route']) {
      exporter.reset();
      const response = await app.request(path);
      expect(response.status).toBe(404);
      const span = soleSpan(exporter);
      expect(span.attributes['http.route']).toBe('unknown');
      expect(JSON.stringify(span.attributes)).not.toContain(path);
      expect(JSON.stringify(span.attributes)).not.toContain('/api/*');
      expect(JSON.stringify(span.attributes)).not.toContain('/v1/*');
    }
    exporter.reset();
    const matched = await app.request('/api/items/abc');
    expect(matched.status).toBe(200);
    expect(soleSpan(exporter).attributes['http.route']).toBe('/api/items/:id');
  });

  it('does not export spans after shutdown and records again after a later start', async () => {
    const first = new InMemorySpanExporter();
    startTelemetry({
      bootId: TEST_BOOT_ID,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT },
      exporter: first,
    });
    await httpApp().request('/items/abc');
    expect(first.getFinishedSpans()).toHaveLength(1);
    await shutdownTelemetry();

    const disabled = new InMemorySpanExporter();
    expect(
      startTelemetry({
        bootId: TEST_BOOT_ID,
        env: { OTEL_SDK_DISABLED: 'true' },
        exporter: disabled,
      })
    ).toEqual({ enabled: false, exportConfigured: false });
    await httpApp().request('/items/abc');
    expect(disabled.getFinishedSpans()).toEqual([]);
    await shutdownTelemetry();

    const restarted = new InMemorySpanExporter();
    startTelemetry({
      bootId: TEST_BOOT_ID,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT },
      exporter: restarted,
    });
    await httpApp().request('/items/abc');
    expect(restarted.getFinishedSpans()).toHaveLength(1);
  });

  it('keeps product requests succeeding when export fails', async () => {
    startTelemetry({
      bootId: TEST_BOOT_ID,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT },
      exporter: failingExporter(),
    });
    const response = await httpApp().request('/items/abc');
    expect(response.status).toBe(200);
    await expect(shutdownTelemetry()).resolves.toBeUndefined();
  });

  it('disables only external export for unsupported header env without leaking values', async () => {
    const warnings: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((message: unknown) => {
      warnings.push(String(message));
    });
    const exporter = new InMemorySpanExporter();
    expect(
      startTelemetry({
        bootId: TEST_BOOT_ID,
        env: {
          OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT,
          OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=secret-token',
        },
        exporter,
      })
    ).toEqual({ enabled: true, exportConfigured: true });
    await httpApp().request('/items/abc');
    expect(exporter.getFinishedSpans()).toEqual([]);
    expect(warnings).toEqual([
      'Telemetry export is disabled because OTEL_EXPORTER_OTLP_HEADERS is unsupported.',
    ]);
    expect(warnings.join('\n')).not.toContain('secret-token');
  });

  it('exports to /v1/traces with NanoCore boot identity and does not inherit env resource maps', async () => {
    const captured: Array<{
      authorization: string | undefined;
      body: string;
      url: string | undefined;
    }> = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      request.on('end', () => {
        captured.push({
          authorization: headerValue(request, 'authorization'),
          body: Buffer.concat(chunks).toString('utf8'),
          url: request.url,
        });
        response.writeHead(200);
        response.end();
      });
    });
    const port = await listen(server);
    const previous = snapshotEnv([
      'OTEL_EXPORTER_OTLP_ENDPOINT',
      'OTEL_EXPORTER_OTLP_HEADERS',
      'OTEL_EXPORTER_OTLP_TRACES_HEADERS',
      'OTEL_RESOURCE_ATTRIBUTES',
      'OTEL_SDK_DISABLED',
    ]);
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${port}`;
    delete process.env.OTEL_EXPORTER_OTLP_HEADERS;
    delete process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS;
    process.env.OTEL_RESOURCE_ATTRIBUTES = 'host.name=leaked.example';
    delete process.env.OTEL_SDK_DISABLED;
    try {
      startTelemetry({ bootId: TEST_BOOT_ID });
      await httpApp().request('/items/abc', {
        headers: { 'x-openkit-request-id': 'untrusted-caller-header' },
      });
      await shutdownTelemetry();
      await waitFor(() => captured.length > 0);
    } finally {
      restoreEnv(previous);
      server.close();
    }

    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe('/v1/traces');
    expect(captured[0]?.authorization).toBeUndefined();
    expect(captured[0]?.body).toContain('service.name');
    expect(captured[0]?.body).toContain('nanocore');
    expect(captured[0]?.body).toContain('service.instance.id');
    expect(captured[0]?.body).toContain(TEST_BOOT_ID);
    expect(captured[0]?.body).not.toContain('unknown_service');
    expect(captured[0]?.body).not.toContain('leaked.example');
    expect(captured[0]?.body).not.toContain('untrusted-caller-header');
    expect(captured[0]?.body).not.toContain('host.name');
  });
});

describe('Turn dispatch telemetry failure isolation', () => {
  function startupFaultTracer(): Tracer {
    return {
      startSpan: () => {
        throw new Error('telemetry startup fault');
      },
    } as unknown as Tracer;
  }

  function completionFaultTracer(): Tracer {
    return {
      startSpan: () =>
        ({
          end: () => {
            throw new Error('telemetry completion fault');
          },
        }) as unknown as Span,
    } as unknown as Tracer;
  }

  it('runs dispatch exactly once with its original result when span startup fails', async () => {
    startTelemetry({ bootId: TEST_BOOT_ID, env: {} });
    vi.spyOn(TracerProvider.prototype, 'getTracer').mockReturnValue(startupFaultTracer());
    let syncCalls = 0;
    const syncResult = withTurnDispatchTelemetry('turn-existing', () => {
      syncCalls += 1;
      return 'sync-result';
    });
    expect(syncCalls).toBe(1);
    expect(syncResult).toBe('sync-result');
    let asyncCalls = 0;
    const original = Promise.resolve('async-result');
    const asyncResult = withTurnDispatchTelemetry('turn-existing', () => {
      asyncCalls += 1;
      return original;
    });
    expect(asyncCalls).toBe(1);
    expect(asyncResult).toBe(original);
    expect(await asyncResult).toBe('async-result');
  });

  it('propagates the dispatch error unmasked when span startup fails', () => {
    startTelemetry({ bootId: TEST_BOOT_ID, env: {} });
    vi.spyOn(TracerProvider.prototype, 'getTracer').mockReturnValue(startupFaultTracer());
    const failure = new Error('dispatch fault');
    let calls = 0;
    let caught: unknown;
    try {
      withTurnDispatchTelemetry('turn-existing', () => {
        calls += 1;
        throw failure;
      });
    } catch (error) {
      caught = error;
    }
    expect(calls).toBe(1);
    expect(caught).toBe(failure);
  });

  it('runs dispatch exactly once with its original result when span completion fails', async () => {
    startTelemetry({ bootId: TEST_BOOT_ID, env: {} });
    vi.spyOn(TracerProvider.prototype, 'getTracer').mockReturnValue(completionFaultTracer());
    let syncCalls = 0;
    const syncResult = withTurnDispatchTelemetry('turn-existing', () => {
      syncCalls += 1;
      return 'sync-result';
    });
    expect(syncCalls).toBe(1);
    expect(syncResult).toBe('sync-result');
    let asyncCalls = 0;
    const original = Promise.resolve('async-result');
    const asyncResult = withTurnDispatchTelemetry('turn-existing', () => {
      asyncCalls += 1;
      return original;
    });
    expect(asyncCalls).toBe(1);
    expect(asyncResult).toBe(original);
    expect(await asyncResult).toBe('async-result');
  });

  it('propagates the dispatch error unmasked when span completion also fails', () => {
    startTelemetry({ bootId: TEST_BOOT_ID, env: {} });
    vi.spyOn(TracerProvider.prototype, 'getTracer').mockReturnValue(completionFaultTracer());
    const failure = new Error('dispatch fault');
    let calls = 0;
    let caught: unknown;
    try {
      withTurnDispatchTelemetry('turn-existing', () => {
        calls += 1;
        throw failure;
      });
    } catch (error) {
      caught = error;
    }
    expect(calls).toBe(1);
    expect(caught).toBe(failure);
  });

  it('runs dispatch exactly once with its original result when the context frame fails first', () => {
    startTelemetry({ bootId: TEST_BOOT_ID, env: {} });
    vi.spyOn(AsyncLocalStorageContextManager.prototype, 'with').mockImplementationOnce(() => {
      throw new Error('context frame fault');
    });
    let calls = 0;
    const result = withTurnDispatchTelemetry('turn-existing', () => {
      calls += 1;
      return 'frame-result';
    });
    expect(calls).toBe(1);
    expect(result).toBe('frame-result');
  });

  it('keeps the original result when the context frame fails at exit after invocation', async () => {
    startTelemetry({ bootId: TEST_BOOT_ID, env: {} });
    const originalWith = AsyncLocalStorageContextManager.prototype.with;
    vi.spyOn(AsyncLocalStorageContextManager.prototype, 'with').mockImplementation(function (
      this: AsyncLocalStorageContextManager,
      ...args
    ) {
      try {
        return originalWith.apply(this, args);
      } finally {
        // The frame exit fails only after the invocation already settled inside it.
        // biome-ignore lint/correctness/noUnsafeFinally: the overwritten control flow is the injected fault itself.
        throw new Error('context frame exit fault');
      }
    } as never);
    let syncCalls = 0;
    const syncResult = withTurnDispatchTelemetry('turn-existing', () => {
      syncCalls += 1;
      return 'sync-result';
    });
    expect(syncCalls).toBe(1);
    expect(syncResult).toBe('sync-result');
    let asyncCalls = 0;
    const original = Promise.resolve('async-result');
    const asyncResult = withTurnDispatchTelemetry('turn-existing', () => {
      asyncCalls += 1;
      return original;
    });
    expect(asyncCalls).toBe(1);
    expect(asyncResult).toBe(original);
    expect(await asyncResult).toBe('async-result');
  });

  it('propagates the dispatch error unmasked when the context frame fails at exit', () => {
    startTelemetry({ bootId: TEST_BOOT_ID, env: {} });
    const originalWith = AsyncLocalStorageContextManager.prototype.with;
    vi.spyOn(AsyncLocalStorageContextManager.prototype, 'with').mockImplementationOnce(function (
      this: AsyncLocalStorageContextManager,
      ...args
    ) {
      try {
        return originalWith.apply(this, args);
      } finally {
        // biome-ignore lint/correctness/noUnsafeFinally: the overwritten control flow is the injected fault itself.
        throw new Error('context frame exit fault');
      }
    } as never);
    const failure = new Error('dispatch fault');
    let calls = 0;
    let caught: unknown;
    try {
      withTurnDispatchTelemetry('turn-existing', () => {
        calls += 1;
        throw failure;
      });
    } catch (error) {
      caught = error;
    }
    expect(calls).toBe(1);
    expect(caught).toBe(failure);
  });
});

describe('worker queue-wait telemetry (gh-219)', () => {
  it('parents worker.queue.wait under worker.turn.dispatch, inherits HTTP trace, and ends once with safe attributes', async () => {
    const exporter = new InMemorySpanExporter();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    startTelemetry({
      bootId: TEST_BOOT_ID,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT },
      exporter,
    });

    let capturedHandle: ReturnType<typeof startTurnQueueWaitTelemetry> | undefined;
    const app = new Hono();
    app.use(createHttpTelemetryMiddleware());
    app.post('/api/app/operations/task.start', (c) => {
      capturedHandle = startTurnQueueWaitTelemetry({
        turnId: 'tu_queue-1',
        threadId: 'th_queue-1',
        workspaceId: 'ws_queue-1',
      });
      return c.json({ ok: true });
    });

    const response = await app.request('/api/app/operations/task.start', { method: 'POST' });
    expect(response.status).toBe(200);
    expect(capturedHandle).toBeDefined();

    await capturedHandle!.runInDispatchContext(async () => {
      capturedHandle!.finish('success');
      // A second finish call must be a no-op and must not overwrite the outcome.
      capturedHandle!.finish('cancelled');
      await withLifecycleStageTelemetry(
        {
          stage: 'preparation',
          workerKind: 'codex',
          turnId: 'tu_queue-1',
          threadId: 'th_queue-1',
          workspaceId: 'ws_queue-1',
        },
        async () => undefined
      );
    });

    const spans = exporter.getFinishedSpans();
    const http = spans.find((span) => span.name === 'http.server.request')!;
    const dispatch = spans.find((span) => span.name === 'worker.turn.dispatch')!;
    const queueWait = spans.find((span) => span.name === 'worker.queue.wait')!;
    const prep = spans.find((span) => span.name === 'worker.preparation')!;

    expect(dispatch.parentSpanContext?.spanId).toBe(http.spanContext().spanId);
    expect(dispatch.spanContext().traceId).toBe(http.spanContext().traceId);
    expect(queueWait.parentSpanContext?.spanId).toBe(dispatch.spanContext().spanId);
    expect(queueWait.spanContext().traceId).toBe(dispatch.spanContext().traceId);
    expect(prep.parentSpanContext?.spanId).toBe(dispatch.spanContext().spanId);
    expect(prep.spanContext().traceId).toBe(dispatch.spanContext().traceId);

    expect(queueWait.status).toEqual({ code: SpanStatusCode.OK });
    expect(queueWait.attributes).toEqual({
      'openkit.turn.id': 'tu_queue-1',
      'openkit.thread.id': 'th_queue-1',
      'openkit.workspace.id': 'ws_queue-1',
      'openkit.reporting.owner': 'core',
      'openkit.outcome.class': 'success',
    });
    expect(queueWait.attributes).not.toHaveProperty('openkit.lifecycle.stage');
  });

  it('maps each closed queue-wait outcome to its status code without setting status.message', () => {
    const exporter = new InMemorySpanExporter();
    startTelemetry({
      bootId: TEST_BOOT_ID,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT },
      exporter,
    });
    const cases: readonly (readonly [QueueWaitOutcome, SpanStatusCode])[] = [
      ['success', SpanStatusCode.OK],
      ['cancelled', SpanStatusCode.UNSET],
      ['rejected', SpanStatusCode.ERROR],
      ['failure', SpanStatusCode.ERROR],
      ['unknown', SpanStatusCode.UNSET],
    ];
    for (const [outcome, expectedCode] of cases) {
      const handle = startTurnQueueWaitTelemetry({ turnId: `tu_${outcome}` });
      handle.finish(outcome);
      const wait = exporter
        .getFinishedSpans()
        .find(
          (span) =>
            span.name === 'worker.queue.wait' &&
            span.attributes['openkit.turn.id'] === `tu_${outcome}`
        )!;
      expect(wait.attributes['openkit.outcome.class']).toBe(outcome);
      expect(wait.status).toEqual({ code: expectedCode });
      expect(wait.status.message).toBeUndefined();
    }
  });

  it('isolates disabled telemetry and span or context faults without altering dispatch', async () => {
    const exporter = new InMemorySpanExporter();
    startTelemetry({
      bootId: TEST_BOOT_ID,
      env: { OTEL_SDK_DISABLED: 'true' },
      exporter,
    });
    const disabled = startTurnQueueWaitTelemetry({ turnId: 'tu_disabled' });
    expect(disabled.runInDispatchContext(() => 'disabled-result')).toBe('disabled-result');
    disabled.finish('success');
    expect(exporter.getFinishedSpans()).toHaveLength(0);

    await shutdownTelemetry();
    startTelemetry({ bootId: TEST_BOOT_ID, env: {} });

    // 1. Dispatch span startup fault leaves dispatch untouched.
    vi.spyOn(TracerProvider.prototype, 'getTracer').mockReturnValue({
      startSpan: () => {
        throw new Error('startup fault');
      },
    } as unknown as Tracer);
    const afterStartFault = startTurnQueueWaitTelemetry({ turnId: 'tu_fault_1' });
    expect(afterStartFault.runInDispatchContext(() => 'ok-1')).toBe('ok-1');
    expect(() => afterStartFault.finish('cancelled')).not.toThrow();

    // 2. Queue-wait span attribute/status/end faults never mask dispatch errors or throw on finish.
    vi.spyOn(TracerProvider.prototype, 'getTracer').mockReturnValue({
      startSpan: () =>
        ({
          spanContext: () => ({ traceId: '0'.repeat(32), spanId: '0'.repeat(16), traceFlags: 0 }),
          setAttribute: () => {
            throw new Error('attribute fault');
          },
          setStatus: () => {
            throw new Error('status fault');
          },
          end: () => {
            throw new Error('end fault');
          },
        }) as unknown as Span,
    } as unknown as Tracer);
    const afterEndFault = startTurnQueueWaitTelemetry({ turnId: 'tu_fault_2' });
    const failure = new Error('runner fault');
    let caught: unknown;
    try {
      afterEndFault.runInDispatchContext(() => {
        throw failure;
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(failure);
    expect(() => afterEndFault.finish('failure')).not.toThrow();

    // 3. Context frame fault before invocation still invokes dispatch once.
    vi.spyOn(AsyncLocalStorageContextManager.prototype, 'with').mockImplementationOnce(() => {
      throw new Error('context frame fault');
    });
    let calls = 0;
    expect(
      afterEndFault.runInDispatchContext(() => {
        calls += 1;
        return 'frame-ok';
      })
    ).toBe('frame-ok');
    expect(calls).toBe(1);
  });
});

describe('worker-kind admission', () => {
  it('records each registered adapter kind and internal as itself', async () => {
    const exporter = new InMemorySpanExporter();
    startTelemetry({
      bootId: TEST_BOOT_ID,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT },
      exporter,
    });
    const admitted = new Set<string>([...Object.keys(WORKER_ADAPTERS), 'internal']);
    for (const workerKind of [...admitted, 'claude-code']) {
      await withLifecycleStageTelemetry(
        { stage: 'validation', workerKind, turnId: `probe-${workerKind}` },
        async () => undefined
      );
    }
    for (const workerKind of [...admitted, 'claude-code']) {
      const span = exporter
        .getFinishedSpans()
        .find((item) => item.attributes['openkit.turn.id'] === `probe-${workerKind}`);
      expect(span?.attributes['openkit.worker.kind']).toBe(
        admitted.has(workerKind) ? workerKind : 'unknown'
      );
    }
  });
});

/** Creates one Hono app with HTTP telemetry plus the real wildcard middleware mounts. */
function httpApp(): Hono {
  const app = new Hono();
  app.use(createHttpTelemetryMiddleware());
  app.use('/api/*', async (_c, next) => next());
  app.use('/v1/*', async (_c, next) => next());
  app.get('/items/:id', (c) => c.json({ ok: true }));
  app.get('/api/items/:id', (c) => c.json({ ok: true }));
  return app;
}

/** Returns the single finished span. */
function soleSpan(exporter: InMemorySpanExporter): ReadableSpan {
  const spans = exporter.getFinishedSpans();
  expect(spans).toHaveLength(1);
  const span = spans[0];
  expect(span).toBeDefined();
  return span as ReadableSpan;
}

/** Creates an exporter that fails both export and shutdown. */
function failingExporter(): SpanExporter {
  return {
    export(_spans, resultCallback) {
      resultCallback({ code: 1 });
    },
    shutdown: () => Promise.reject(new Error('otlp unavailable')),
  };
}

/** Reads one optional request header. */
function headerValue(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** Starts an HTTP server on an ephemeral loopback port. */
function listen(server: ReturnType<typeof createServer>): Promise<number> {
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('loopback server did not bind a port'));
        return;
      }
      resolve(address.port);
    });
  });
}

/** Waits until a condition is true or the timeout elapses. */
async function waitFor(isReady: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!isReady()) {
    if (Date.now() >= deadline) {
      throw new Error('OTLP export was not observed');
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Copies named env values for later restore. */
function snapshotEnv(names: readonly string[]): Array<readonly [string, string | undefined]> {
  return names.map((name) => [name, process.env[name]]);
}

/** Restores named env values from a snapshot. */
function restoreEnv(entries: Array<readonly [string, string | undefined]>): void {
  for (const [name, value] of entries) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
}
