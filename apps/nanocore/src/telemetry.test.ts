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
import { Hono, type MiddlewareHandler } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKER_ADAPTERS } from '../../../packages/worker-shim/src/adapter-registry.js';
import { startMainLoopObserver, withMainLoopOperation } from './main-loop-observer.js';
import {
  captureTelemetryContext,
  createHttpTelemetryMiddleware,
  injectTelemetryContext,
  type QueueWaitOutcome,
  readLocalTelemetryBudget,
  recordNanoHostEffectAcceptance,
  resolveTelemetryConfiguration,
  shutdownTelemetry,
  startTelemetry as startProductionTelemetry,
  startTurnQueueWaitTelemetry,
  tracesExportUrl,
  withLifecycleStageTelemetry,
} from './telemetry.js';

const VALID_ENDPOINT = 'http://127.0.0.1:4318';
const TEST_BOOT_ID = 'boot_telemetry-instance';
const readFilesystemStats = fs.statfs;
let tempParent: string;
let telemetryDirectory: string;

beforeEach(async () => {
  tempParent = await mkdtemp(join(tmpdir(), 'telemetry-lifecycle-'));
  telemetryDirectory = join(tempParent, 'data.telemetry');
  vi.spyOn(fs, 'statfs').mockImplementation(finiteFilesystemStats);
});

afterEach(async () => {
  try {
    await shutdownTelemetry();
  } finally {
    vi.restoreAllMocks();
    await rm(tempParent, { recursive: true, force: true });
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
  const localOptions = { ...options, telemetryDirectory, readReserveBytes: () => 1_000_000_000 };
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
    withMainLoopOperation('thread.read', () => {
      const end = performance.now() + 110;
      while (performance.now() < end) {}
    });
    // Flush any observer left running after shutdown; if shutdown stopped it, this starts a fresh silent observer with zero prior records.
    const probe = startMainLoopObserver({ emit: () => {} });
    try {
      probe.flush();
    } finally {
      probe.stop();
    }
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
    const queueWait = startTurnQueueWaitTelemetry({ turnId: 'turn-existing' });
    const work = queueWait.runInDispatchContext(async () => {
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
    queueWait.finish('success');
    expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual([
      'worker.turn.dispatch',
      'worker.queue.wait',
    ]);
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
    const queueWait = startTurnQueueWaitTelemetry({ turnId: 'turn-existing' });
    queueWait.runInDispatchContext(() => recordNanoHostEffectAcceptance(headers));
    queueWait.finish('success');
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
      method: 'POST',
      headers: { 'x-openkit-request-id': 'untrusted-caller-header' },
    });

    expect(response.status).toBe(200);
    const span = soleSpan(exporter);
    expect(span.name).toBe('http.server.request');
    expect(span.attributes['http.request.method']).toBe('POST');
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
      `nanocore http.server.request method=POST route=/items/:id status=200 phase=handoff trace_id=${span.spanContext().traceId}`,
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
    const response = await httpApp().request('/items/abc', { method: 'POST' });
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
      const response = await httpApp().request('/items/abc', { method: 'POST' });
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
    const matched = await app.request('/api/items/abc', { method: 'POST' });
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
    await httpApp().request('/items/abc', { method: 'POST' });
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
    await httpApp().request('/items/abc', { method: 'POST' });
    expect(disabled.getFinishedSpans()).toEqual([]);
    await shutdownTelemetry();

    const restarted = new InMemorySpanExporter();
    startTelemetry({
      bootId: TEST_BOOT_ID,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT },
      exporter: restarted,
    });
    await httpApp().request('/items/abc', { method: 'POST' });
    expect(restarted.getFinishedSpans()).toHaveLength(1);
  });

  it('keeps product requests succeeding when export fails', async () => {
    const baseExporter = failingExporter();
    let exportedSpanCount = 0;
    let shutdownAttempts = 0;
    const observedExporter: SpanExporter = {
      export(spans, resultCallback) {
        exportedSpanCount += spans.length;
        baseExporter.export(spans, resultCallback);
      },
      shutdown() {
        shutdownAttempts += 1;
        return baseExporter.shutdown();
      },
    };
    startTelemetry({
      bootId: TEST_BOOT_ID,
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT },
      exporter: observedExporter,
    });
    const response = await httpApp().request('/items/abc', { method: 'POST' });
    expect(response.status).toBe(200);
    expect(exportedSpanCount).toBeGreaterThanOrEqual(1);
    await expect(shutdownTelemetry()).resolves.toBeUndefined();
    expect(shutdownAttempts).toBe(1);
  });

  it('disables only external export for unsupported header env without leaking values', async () => {
    const warnings: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((message: unknown) => {
      warnings.push(String(message));
    });
    const baseExporter = new InMemorySpanExporter();
    let externalExportCalls = 0;
    let exportedSpanCount = 0;
    const observedExporter: SpanExporter = {
      export(spans, resultCallback) {
        externalExportCalls += 1;
        exportedSpanCount += spans.length;
        baseExporter.export(spans, resultCallback);
      },
      shutdown() {
        return baseExporter.shutdown();
      },
    };
    expect(
      startTelemetry({
        bootId: TEST_BOOT_ID,
        env: {
          OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT,
          OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=secret-token',
        },
        exporter: observedExporter,
      })
    ).toEqual({ enabled: true, exportConfigured: true });
    await httpApp().request('/items/abc', { method: 'POST' });
    expect(baseExporter.getFinishedSpans()).toEqual([]);
    await shutdownTelemetry();
    expect(externalExportCalls).toBe(0);
    expect(exportedSpanCount).toBe(0);
    const localFiles = await fs.readdir(telemetryDirectory);
    expect(localFiles.some((name) => name.endsWith('.jsonl.gz'))).toBe(true);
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
        method: 'POST',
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

describe('worker queue-wait and dispatch telemetry (gh-219)', () => {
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

  it('isolates disabled telemetry and span startup, completion, or pre-invocation context faults', async () => {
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

    // 1. Dispatch span startup fault leaves sync, Promise identity, and thrown error untouched.
    vi.spyOn(TracerProvider.prototype, 'getTracer').mockReturnValue({
      startSpan: () => {
        throw new Error('startup fault');
      },
    } as unknown as Tracer);
    const afterStartFault = startTurnQueueWaitTelemetry({ turnId: 'tu_fault_1' });
    let startSyncCalls = 0;
    expect(
      afterStartFault.runInDispatchContext(() => {
        startSyncCalls += 1;
        return 'ok-1';
      })
    ).toBe('ok-1');
    expect(startSyncCalls).toBe(1);
    const startPromise = Promise.resolve('async-1');
    expect(afterStartFault.runInDispatchContext(() => startPromise)).toBe(startPromise);
    expect(await startPromise).toBe('async-1');
    const startupDispatchError = new Error('dispatch fault on startup');
    expect(() =>
      afterStartFault.runInDispatchContext(() => {
        throw startupDispatchError;
      })
    ).toThrow(startupDispatchError);
    expect(() => afterStartFault.finish('cancelled')).not.toThrow();

    // 2. Span completion faults (setAttribute, setStatus, and end independently) preserve sync, Promise identity, and thrown error.
    for (const [faultStage, turnId] of [
      ['attribute', 'tu_fault_attr'],
      ['status', 'tu_fault_status'],
      ['end', 'tu_fault_end'],
    ] as const) {
      let statusCalled = false;
      let endCalled = false;
      vi.spyOn(TracerProvider.prototype, 'getTracer').mockReturnValue({
        startSpan: () =>
          ({
            spanContext: () => ({ traceId: '0'.repeat(32), spanId: '0'.repeat(16), traceFlags: 0 }),
            setAttribute: () => {
              if (faultStage === 'attribute') throw new Error('attribute fault');
            },
            setStatus: () => {
              statusCalled = true;
              if (faultStage === 'status') throw new Error('status fault');
            },
            end: () => {
              endCalled = true;
              if (faultStage === 'end') throw new Error('end fault');
            },
          }) as unknown as Span,
      } as unknown as Tracer);
      const handle = startTurnQueueWaitTelemetry({ turnId });
      expect(handle.runInDispatchContext(() => `ok-${faultStage}`)).toBe(`ok-${faultStage}`);
      const endPromise = Promise.resolve(`async-${faultStage}`);
      expect(handle.runInDispatchContext(() => endPromise)).toBe(endPromise);
      expect(await endPromise).toBe(`async-${faultStage}`);
      const failure = new Error(`runner fault ${faultStage}`);
      let caught: unknown;
      try {
        handle.runInDispatchContext(() => {
          throw failure;
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(failure);
      expect(() => handle.finish('failure')).not.toThrow();
      if (faultStage === 'status') expect(statusCalled).toBe(true);
      if (faultStage === 'end') {
        expect(statusCalled).toBe(true);
        expect(endCalled).toBe(true);
      }
    }
    const afterEndFault = startTurnQueueWaitTelemetry({ turnId: 'tu_fault_2' });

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

  it('keeps the original result or error when the context frame fails at exit after invocation', async () => {
    startTelemetry({ bootId: TEST_BOOT_ID, env: {} });
    const handle = startTurnQueueWaitTelemetry({ turnId: 'tu_frame_exit' });
    const originalWith = AsyncLocalStorageContextManager.prototype.with;
    vi.spyOn(AsyncLocalStorageContextManager.prototype, 'with').mockImplementation(function (
      this: AsyncLocalStorageContextManager,
      ...args: Parameters<typeof originalWith>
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
    const syncResult = handle.runInDispatchContext(() => {
      syncCalls += 1;
      return 'sync-result';
    });
    expect(syncCalls).toBe(1);
    expect(syncResult).toBe('sync-result');
    let asyncCalls = 0;
    const original = Promise.resolve('async-result');
    const asyncResult = handle.runInDispatchContext(() => {
      asyncCalls += 1;
      return original;
    });
    expect(asyncCalls).toBe(1);
    expect(asyncResult).toBe(original);
    expect(await asyncResult).toBe('async-result');

    const failure = new Error('dispatch fault');
    let errorCalls = 0;
    let caught: unknown;
    try {
      handle.runInDispatchContext(() => {
        errorCalls += 1;
        throw failure;
      });
    } catch (error) {
      caught = error;
    }
    expect(errorCalls).toBe(1);
    expect(caught).toBe(failure);
    handle.finish('failure');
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
  app.post('/items/:id', (c) => c.json({ ok: true }));
  app.get('/api/items/:id', (c) => c.json({ ok: true }));
  app.post('/api/items/:id', (c) => c.json({ ok: true }));
  return app;
}

describe('bounded HTTP telemetry classification', () => {
  it('suppresses fast successful reads and transport-loop calls while recording failed, slow, and mutating requests', async () => {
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

    let clockMs = 10_000;
    let simulatedLatencyMs = 5;
    let forcedStatus: 200 | 401 | 500 = 200;
    let capturedDispatch: ReturnType<typeof startTurnQueueWaitTelemetry> | undefined;

    const app = new Hono();
    const configureMiddleware = createHttpTelemetryMiddleware as (options?: {
      readonly slowRequestMs?: number;
      readonly nowMs?: () => number;
    }) => MiddlewareHandler;
    app.use(configureMiddleware({ slowRequestMs: 1_000, nowMs: () => clockMs }));
    app.use('/api/*', async (_c, next) => next());
    app.get('/health', (c) => {
      clockMs += simulatedLatencyMs;
      return c.json({ ok: true }, forcedStatus);
    });
    app.on(['GET', 'HEAD', 'OPTIONS'], '/api/health', (c) => {
      clockMs += simulatedLatencyMs;
      if (c.req.method === 'OPTIONS' && forcedStatus === 200) {
        return c.body(null, 204);
      }
      return c.json({ ok: true }, forcedStatus);
    });
    app.get('/api/meta', (c) => {
      clockMs += simulatedLatencyMs;
      return c.json({ mode: 'server' }, forcedStatus);
    });
    app.get('/items/:id', (c) => {
      clockMs += simulatedLatencyMs;
      return c.json({ ok: true }, forcedStatus);
    });
    app.get('/api/items/:id', (c) => {
      clockMs += simulatedLatencyMs;
      return c.json({ ok: true }, forcedStatus);
    });
    app.post('/api/channels/program', (c) => {
      clockMs += simulatedLatencyMs;
      return c.json({ ok: true }, 200);
    });
    app.post('/api/nanohost/transport/objects/exchange', (c) => {
      clockMs += simulatedLatencyMs;
      return c.json({ ok: forcedStatus < 400 }, forcedStatus);
    });
    app.post('/worker-control/heartbeat', (c) => {
      clockMs += simulatedLatencyMs;
      return c.json({ ok: forcedStatus < 400 }, forcedStatus);
    });
    app.post('/worker-control/harness/poll', (c) => {
      clockMs += simulatedLatencyMs;
      if (forcedStatus === 200) {
        return c.body(null, 204);
      }
      return c.json({ ok: false }, forcedStatus);
    });
    app.post('/api/app/operations/:operationId', (c) => {
      clockMs += simulatedLatencyMs;
      if (c.req.param('operationId') === 'thread.create') {
        capturedDispatch = startTurnQueueWaitTelemetry({ turnId: 'tu_mutating_parent' });
        capturedDispatch.finish('success');
      }
      return c.json({ ok: true }, forcedStatus);
    });

    const transportLoops = [
      { route: '/api/nanohost/transport/objects/exchange', okStatus: 200 },
      { route: '/worker-control/heartbeat', okStatus: 200 },
      { route: '/worker-control/harness/poll', okStatus: 204 },
    ] as const;

    for (let index = 0; index < 60; index += 1) {
      expect((await app.request('/health')).status).toBe(200);
      expect((await app.request('/api/health')).status).toBe(200);
      for (const loop of transportLoops) {
        expect((await app.request(loop.route, { method: 'POST' })).status).toBe(loop.okStatus);
      }
    }
    for (let index = 0; index < 40; index += 1) {
      expect((await app.request('/api/meta')).status).toBe(200);
      expect((await app.request('/api/health', { method: 'HEAD' })).status).toBe(200);
      expect((await app.request('/api/health', { method: 'OPTIONS' })).status).toBe(204);
      expect(
        (await app.request('/api/app/operations/attention.list', { method: 'POST' })).status
      ).toBe(200);
      expect(
        (await app.request('/api/app/operations/conversation.navigation', { method: 'POST' }))
          .status
      ).toBe(200);
    }
    expect((await app.request('/api/channels/program', { method: 'POST' })).status).toBe(200);

    expect(exporter.getFinishedSpans()).toEqual([]);
    expect(logs).toEqual([]);

    // 1. Failed GET records route template and status without caller headers, path params, or query secrets.
    forcedStatus = 500;
    const failedGet = await app.request('/api/items/secret-id?token=secret-query', {
      headers: { 'x-openkit-request-id': 'caller-secret' },
    });
    expect(failedGet.status).toBe(500);
    const failedGetSpan = soleSpan(exporter);
    expect(failedGetSpan.attributes['http.request.method']).toBe('GET');
    expect(failedGetSpan.attributes['http.route']).toBe('/api/items/:id');
    expect(failedGetSpan.attributes['http.response.status_code']).toBe(500);
    expect(JSON.stringify(failedGetSpan.attributes)).not.toContain('secret-id');
    expect(JSON.stringify(failedGetSpan.attributes)).not.toContain('secret-query');
    expect(JSON.stringify(failedGetSpan.attributes)).not.toContain('caller-secret');
    expect(logs).toEqual([
      `nanocore http.server.request method=GET route=/api/items/:id status=500 phase=handoff trace_id=${failedGetSpan.spanContext().traceId}`,
    ]);

    // 2. Slow GET (>= 1000 ms) records accurate timestamps, route template, and redaction.
    exporter.reset();
    logs.length = 0;
    forcedStatus = 200;
    simulatedLatencyMs = 1_000;
    const slowGet = await app.request('/items/slow-secret?token=slow-query');
    expect(slowGet.status).toBe(200);
    const slowSpan = soleSpan(exporter);
    expect(slowSpan.attributes['http.request.method']).toBe('GET');
    expect(slowSpan.attributes['http.route']).toBe('/items/:id');
    expect(slowSpan.attributes['http.response.status_code']).toBe(200);
    const slowDurationMs =
      (slowSpan.endTime[0] - slowSpan.startTime[0]) * 1_000 +
      (slowSpan.endTime[1] - slowSpan.startTime[1]) / 1_000_000;
    expect(slowDurationMs).toBeGreaterThanOrEqual(1_000);
    expect(JSON.stringify(slowSpan.attributes)).not.toContain('slow-secret');
    expect(JSON.stringify(slowSpan.attributes)).not.toContain('slow-query');
    expect(logs).toHaveLength(1);

    // 3. Failed and slow calls on each of the three transport-loop routes are recorded with redaction.
    for (const loop of transportLoops) {
      exporter.reset();
      logs.length = 0;
      simulatedLatencyMs = 5;
      forcedStatus = 500;
      const failedLoop = await app.request(`${loop.route}?token=loop-secret`, {
        method: 'POST',
        headers: { authorization: 'Bearer loop-secret' },
      });
      expect(failedLoop.status).toBe(500);
      const failedLoopSpan = soleSpan(exporter);
      expect(failedLoopSpan.attributes['http.request.method']).toBe('POST');
      expect(failedLoopSpan.attributes['http.route']).toBe(loop.route);
      expect(failedLoopSpan.attributes['http.response.status_code']).toBe(500);
      expect(JSON.stringify(failedLoopSpan.attributes)).not.toContain('loop-secret');
      expect(logs).toEqual([
        `nanocore http.server.request method=POST route=${loop.route} status=500 phase=handoff trace_id=${failedLoopSpan.spanContext().traceId}`,
      ]);

      exporter.reset();
      logs.length = 0;
      simulatedLatencyMs = 1_000;
      forcedStatus = 200;
      const slowLoop = await app.request(`${loop.route}?token=slow-loop-secret`, {
        method: 'POST',
      });
      expect(slowLoop.status).toBe(loop.okStatus);
      const slowLoopSpan = soleSpan(exporter);
      expect(slowLoopSpan.attributes['http.request.method']).toBe('POST');
      expect(slowLoopSpan.attributes['http.route']).toBe(loop.route);
      expect(slowLoopSpan.attributes['http.response.status_code']).toBe(loop.okStatus);
      const loopDurationMs =
        (slowLoopSpan.endTime[0] - slowLoopSpan.startTime[0]) * 1_000 +
        (slowLoopSpan.endTime[1] - slowLoopSpan.startTime[1]) / 1_000_000;
      expect(loopDurationMs).toBeGreaterThanOrEqual(1_000);
      expect(JSON.stringify(slowLoopSpan.attributes)).not.toContain('slow-loop-secret');
      expect(logs).toEqual([
        `nanocore http.server.request method=POST route=${loop.route} status=${loop.okStatus} phase=handoff trace_id=${slowLoopSpan.spanContext().traceId}`,
      ]);
    }

    // 4. Failed read operation (>= 400) and prototype-named operation paths are recorded.
    exporter.reset();
    logs.length = 0;
    simulatedLatencyMs = 5;
    forcedStatus = 401;
    expect(
      (await app.request('/api/app/operations/attention.list', { method: 'POST' })).status
    ).toBe(401);
    expect(soleSpan(exporter).attributes['http.response.status_code']).toBe(401);
    exporter.reset();
    forcedStatus = 200;
    expect((await app.request('/api/app/operations/toString', { method: 'POST' })).status).toBe(
      200
    );
    expect(soleSpan(exporter).attributes['http.response.status_code']).toBe(200);

    // 5. Mutating operation starts its span upfront so child Turn spans inherit traceId and parentSpanId.
    exporter.reset();
    logs.length = 0;
    expect(
      (await app.request('/api/app/operations/thread.create', { method: 'POST' })).status
    ).toBe(200);
    const mutatingSpans = exporter.getFinishedSpans();
    const httpSpan = mutatingSpans.find((span) => span.name === 'http.server.request')!;
    const dispatchSpan = mutatingSpans.find((span) => span.name === 'worker.turn.dispatch')!;
    expect(httpSpan).toBeDefined();
    expect(dispatchSpan.spanContext().traceId).toBe(httpSpan.spanContext().traceId);
    expect(dispatchSpan.parentSpanContext?.spanId).toBe(httpSpan.spanContext().spanId);
    expect(logs).toEqual([
      `nanocore http.server.request method=POST route=/api/app/operations/:operationId status=200 phase=handoff trace_id=${httpSpan.spanContext().traceId}`,
    ]);
  });

  it('invokes HTTP handlers once and preserves responses and thrown errors across context and observer faults', async () => {
    startTelemetry({ bootId: TEST_BOOT_ID, env: {} });
    let clockMs = 5_000;
    let latencyMs = 5;
    let handlerCalls = 0;
    const handlerFailure = new Error('owned-http-handler-failure');
    let shouldThrow = false;

    const configureMiddleware = createHttpTelemetryMiddleware as (options?: {
      readonly slowRequestMs?: number;
      readonly nowMs?: () => number;
    }) => MiddlewareHandler;
    const middleware = configureMiddleware({ slowRequestMs: 1_000, nowMs: () => clockMs });
    const app = new Hono();
    app.use(middleware);
    app.get('/probe', (c) => {
      handlerCalls += 1;
      clockMs += latencyMs;
      return c.json({ ok: 'get' }, 200);
    });
    app.post('/mutate', (c) => {
      handlerCalls += 1;
      clockMs += latencyMs;
      return c.json({ ok: 'post' }, 201);
    });

    // 1. Upfront and deferred startSpan faults still run the handler once and return the exact Response.
    const tracerSpy = vi.spyOn(TracerProvider.prototype, 'getTracer').mockReturnValue({
      startSpan: () => {
        throw new Error('startSpan fault');
      },
    } as unknown as Tracer);
    handlerCalls = 0;
    const postStartFault = await app.request('/mutate', { method: 'POST' });
    expect(handlerCalls).toBe(1);
    expect(postStartFault.status).toBe(201);
    expect(await postStartFault.json()).toEqual({ ok: 'post' });

    handlerCalls = 0;
    latencyMs = 1_500;
    const slowGetStartFault = await app.request('/probe');
    expect(handlerCalls).toBe(1);
    expect(slowGetStartFault.status).toBe(200);
    expect(await slowGetStartFault.json()).toEqual({ ok: 'get' });
    tracerSpy.mockRestore();
    latencyMs = 5;

    // 2. Context manager pre-invocation and frame-exit faults never skip or repeat next().
    const preFaultWith = vi
      .spyOn(AsyncLocalStorageContextManager.prototype, 'with')
      .mockImplementation(() => {
        throw new Error('context pre-invocation fault');
      });
    handlerCalls = 0;
    expect((await app.request('/mutate', { method: 'POST' })).status).toBe(201);
    expect(handlerCalls).toBe(1);
    handlerCalls = 0;
    expect((await app.request('/probe')).status).toBe(200);
    expect(handlerCalls).toBe(1);
    preFaultWith.mockRestore();

    const originalWith = AsyncLocalStorageContextManager.prototype.with;
    const exitFaultWith = vi
      .spyOn(AsyncLocalStorageContextManager.prototype, 'with')
      .mockImplementation(function (
        this: AsyncLocalStorageContextManager,
        ...args: Parameters<typeof originalWith>
      ) {
        try {
          return originalWith.apply(this, args);
        } finally {
          // biome-ignore lint/correctness/noUnsafeFinally: injected frame-exit fault after invocation.
          throw new Error('context frame-exit fault');
        }
      } as never);
    handlerCalls = 0;
    expect((await app.request('/mutate', { method: 'POST' })).status).toBe(201);
    expect(handlerCalls).toBe(1);
    handlerCalls = 0;
    latencyMs = 1_500;
    expect((await app.request('/probe')).status).toBe(200);
    expect(handlerCalls).toBe(1);

    // Direct middleware invocation verifies exact thrown handler error preservation across frame-exit and observer faults.
    const brokenObserverTracer = vi.spyOn(TracerProvider.prototype, 'getTracer').mockReturnValue({
      startSpan: () =>
        ({
          isRecording: () => true,
          spanContext: () => ({
            traceId: 'a'.repeat(32),
            spanId: 'b'.repeat(16),
            traceFlags: 1,
          }),
          setAttribute: () => {
            throw new Error('setAttribute fault');
          },
          end: () => {
            throw new Error('span.end fault');
          },
        }) as unknown as Span,
    } as unknown as Tracer);
    const consoleFault = vi.spyOn(console, 'info').mockImplementation(() => {
      throw new Error('console.info fault');
    });

    for (const method of ['GET', 'POST'] as const) {
      shouldThrow = true;
      handlerCalls = 0;
      const fakeContext = {
        req: { method, path: method === 'GET' ? '/probe' : '/mutate', routePath: '/probe' },
        res: new Response(null, { status: 500 }),
      };
      await expect(
        middleware(fakeContext as never, async () => {
          handlerCalls += 1;
          clockMs += 1_500;
          if (shouldThrow) throw handlerFailure;
        })
      ).rejects.toBe(handlerFailure);
      expect(handlerCalls).toBe(1);
    }

    shouldThrow = false;
    handlerCalls = 0;
    expect((await app.request('/mutate', { method: 'POST' })).status).toBe(201);
    expect(handlerCalls).toBe(1);

    consoleFault.mockRestore();
    brokenObserverTracer.mockRestore();
    exitFaultWith.mockRestore();
  });

  it('skips local directory resolution when disabled and continues startup with external capture when resolution throws EIO', async () => {
    const disabledResolver = vi.fn(() => {
      throw Object.assign(new Error('resolver should not run when disabled'), { code: 'EIO' });
    });
    const disabledConfig = startProductionTelemetry({
      bootId: 'boot_disabled_resolver',
      env: { OTEL_SDK_DISABLED: ' true ' },
      telemetryDirectory: disabledResolver,
      readReserveBytes: () => 0,
    });
    expect(disabledConfig.enabled).toBe(false);
    expect(disabledResolver).not.toHaveBeenCalled();
    expect(readLocalTelemetryBudget()).toBeNull();
    await shutdownTelemetry();

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const exporter = new InMemorySpanExporter();
    const throwingResolver = vi.fn(() => {
      throw Object.assign(new Error('Input/output error'), { code: 'EIO' });
    });
    const enabledConfig = startProductionTelemetry({
      bootId: 'boot_throwing_resolver',
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' },
      telemetryDirectory: throwingResolver,
      readReserveBytes: () => 0,
      exporter,
    });
    expect(enabledConfig).toEqual({ enabled: true, exportConfigured: true });
    expect(throwingResolver).toHaveBeenCalledTimes(1);
    expect(readLocalTelemetryBudget()).toBeNull();

    const app = new Hono();
    app.use(createHttpTelemetryMiddleware());
    app.post('/items', (c) => c.json({ ok: true }, 201));
    expect((await app.request('/items', { method: 'POST' })).status).toBe(201);
    expect(soleSpan(exporter).name).toBe('http.server.request');
    warn.mockRestore();
  });
});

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
