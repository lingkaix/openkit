// openkit-test-platform: posix
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { trace } from '@opentelemetry/api';
import { InMemorySpanExporter, type ReadableSpan } from '@opentelemetry/sdk-trace';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as telemetryModule from './telemetry.js';

const {
  captureTelemetryContext,
  createHttpTelemetryMiddleware,
  injectTelemetryContext,
  shutdownTelemetry,
  startTelemetry,
  startTurnQueueWaitTelemetry,
  withLifecycleStageTelemetry,
} = telemetryModule;

type LocalTelemetryBudgetSnapshot = {
  readonly usedBytes: number | null;
  readonly limitBytes: number;
  readonly todayBytes: number | null;
  readonly dailyLimitBytes: number;
  readonly droppedRequests: number;
};

const readLocalTelemetryBudget = (
  telemetryModule as unknown as {
    readLocalTelemetryBudget: (now?: Date) => LocalTelemetryBudgetSnapshot | null;
  }
).readLocalTelemetryBudget;

const require = createRequire(import.meta.url);
const exporterRequire = createRequire(require.resolve('@opentelemetry/exporter-trace-otlp-http'));
const { JsonTraceSerializer } = exporterRequire('@opentelemetry/otlp-transformer') as {
  JsonTraceSerializer: { serializeRequest(spans: ReadableSpan[]): Uint8Array };
};
const BOOT_ID = 'boot-local-telemetry';
const TURN_ID = 'turn-local-telemetry';
const ENDPOINT = 'http://127.0.0.1:4318';
const REQUEST_LIMIT = 1_048_576;
const OWNED_SEGMENT_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl\.gz$/;
const readFilesystemStats = fs.statfs;
let root: string;
let parentDir: string;
let telemetryDirectory: string;

/** Only the stock OTLP/JSON fields inspected by these assertions; JSON.parse reads the bytes. */
interface TraceRequest {
  resourceSpans: Array<{
    resource: { attributes: Array<{ key: string; value: unknown }> };
    scopeSpans: Array<{
      scope: unknown;
      spans: Array<{
        name: string;
        traceId: string;
        spanId: string;
        parentSpanId?: string;
        attributes: Array<{ key: string; value: unknown }>;
      }>;
    }>;
  }>;
}

interface MetricRequest {
  resourceMetrics: Array<{
    scopeMetrics: Array<{
      metrics: Array<{ name: string; histogram?: { dataPoints: unknown[] } }>;
    }>;
  }>;
}

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'telemetry-local-'));
  parentDir = join(root, 'parent');
  await fs.mkdir(parentDir, { mode: 0o700 });
  telemetryDirectory = join(parentDir, 'data.telemetry');
  vi.spyOn(fs, 'statfs').mockImplementation(finiteFilesystemStats);
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  try {
    await shutdownTelemetry();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    await fs.chmod(parentDir, 0o700).catch(() => {});
    await fs.chmod(telemetryDirectory, 0o700).catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  }
});

describe('local telemetry through the production SDK lifecycle', () => {
  it('captures HTTP and dispatch as compressed .jsonl.gz members with stock framing, safe identity and no content', async () => {
    vi.stubEnv('OTEL_RESOURCE_ATTRIBUTES', 'host.name=resource-host-canary');
    start();
    const librarySpan = trace.getTracer('foreign-library').startSpan('foreign-content-canary');
    librarySpan.setAttribute('secret', 'foreign-secret-canary');
    librarySpan.end();
    let headers: Record<string, string> = {};
    const response = await productApp(() => {
      headers = {};
      injectTelemetryContext(captureTelemetryContext(), headers);
    }).request('/items/path-canary?query=query-canary', {
      method: 'POST',
      headers: { authorization: 'Bearer credential-canary', 'x-private': 'header-canary' },
      body: 'prompt-content-canary',
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ ok: true, result: 'response-content-canary' });
    await shutdownTelemetry();

    const files = await segmentFiles();
    expect(
      files.length,
      'default capture must write a local gzipped request without an endpoint'
    ).toBeGreaterThan(0);
    for (const file of files) {
      expect(basename(file)).toMatch(OWNED_SEGMENT_PATTERN);
    }
    const requests = await readRequests(files);
    const spans = requestSpans(requests);
    expect(spans.map((span) => span.name).sort()).toEqual([
      'http.server.request',
      'worker.queue.wait',
      'worker.turn.dispatch',
    ]);
    const http = spans.find((span) => span.name === 'http.server.request')!;
    const dispatch = spans.find((span) => span.name === 'worker.turn.dispatch')!;
    const queueWait = spans.find((span) => span.name === 'worker.queue.wait')!;
    expect(http.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(http.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(dispatch.traceId).toBe(http.traceId);
    expect(dispatch.parentSpanId).toBe(http.spanId);
    expect(queueWait.traceId).toBe(dispatch.traceId);
    expect(queueWait.parentSpanId).toBe(dispatch.spanId);
    expect(headers.traceparent).toBe(`00-${dispatch.traceId}-${dispatch.spanId}-01`);
    expect(http.attributes).toEqual(
      expect.arrayContaining([
        { key: 'http.route', value: { stringValue: '/items/:id' } },
        { key: 'http.response.status_code', value: { intValue: 201 } },
      ])
    );
    expect(dispatch.attributes).toContainEqual({
      key: 'openkit.turn.id',
      value: { stringValue: TURN_ID },
    });
    for (const request of requests) {
      for (const group of request.resourceSpans) {
        expect(group.resource.attributes).toEqual(
          expect.arrayContaining([
            { key: 'service.name', value: { stringValue: 'nanocore' } },
            { key: 'service.instance.id', value: { stringValue: BOOT_ID } },
          ])
        );
      }
    }
    const rawText = (await Promise.all(files.map((file) => fs.readFile(file, 'latin1')))).join('');
    const decompressedText = (
      await Promise.all(
        files.map(async (file) => gunzipSync(await fs.readFile(file)).toString('utf8'))
      )
    ).join('');
    for (const canary of [
      'resource-host-canary',
      'foreign-content-canary',
      'foreign-secret-canary',
      'path-canary',
      'query-canary',
      'credential-canary',
      'header-canary',
      'prompt-content-canary',
      'response-content-canary',
      root,
    ]) {
      expect(rawText).not.toContain(canary);
      expect(decompressedText).not.toContain(canary);
    }
    for (const file of files) expect((await fs.stat(file)).mode & 0o077).toBe(0);
  });

  it('writes the same span model as the lock-matched public stock JSON serializer', async () => {
    const exporter = new InMemorySpanExporter();
    const exported = vi.spyOn(exporter, 'export');
    start({ OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT }, exporter);
    expect((await productApp().request('/items/one', { method: 'POST' })).status).toBe(201);
    await shutdownTelemetry();
    const sdkSpans = exported.mock.calls.flatMap(([spans]) => spans);
    expect(sdkSpans).toHaveLength(3);
    const local = await readRequests(await segmentFiles());
    expect(requestSpans(local)).toHaveLength(3);
    for (const span of sdkSpans) {
      const stock = JSON.parse(
        Buffer.from(JsonTraceSerializer.serializeRequest([span])).toString('utf8')
      ) as TraceRequest;
      expect(requestSpans(local)).toContainEqual(requestSpans([stock])[0]);
      expect(
        local.flatMap((request) => request.resourceSpans.map((group) => group.resource))
      ).toContainEqual(stock.resourceSpans[0]?.resource);
    }
  });

  it('disables local and external capture together without creating .telemetry or altering existing files', async () => {
    const exporter = new InMemorySpanExporter();
    const exported = vi.spyOn(exporter, 'export');
    start({ OTEL_SDK_DISABLED: 'true', OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT }, exporter);
    expect(readLocalTelemetryBudget()).toBeNull();
    const cleanup = vi.fn();
    const failure = new Error('product-failure-canary');
    const queueWait = startTurnQueueWaitTelemetry({ turnId: TURN_ID });
    const work = queueWait.runInDispatchContext(async () => {
      try {
        throw failure;
      } finally {
        queueWait.finish('failure');
        cleanup();
      }
    });
    await expect(work).rejects.toBe(failure);
    expect(cleanup).toHaveBeenCalledOnce();
    expect((await productApp().request('/items/one', { method: 'POST' })).status).toBe(201);
    expect(captureTelemetryContext()).toBeUndefined();
    await shutdownTelemetry();
    expect(exported).not.toHaveBeenCalled();
    await expect(fs.lstat(telemetryDirectory)).rejects.toMatchObject({ code: 'ENOENT' });

    // Pre-existing files inside .telemetry remain untouched when disabled.
    await fs.mkdir(telemetryDirectory, { mode: 0o700 });
    const existingPath = join(telemetryDirectory, 'existing-retained.txt');
    await fs.writeFile(existingPath, 'existing-bytes');
    start({ OTEL_SDK_DISABLED: 'true' }, exporter);
    expect((await productApp().request('/items/two', { method: 'POST' })).status).toBe(201);
    await shutdownTelemetry();
    expect(await fs.readFile(existingPath, 'utf8')).toBe('existing-bytes');
    expect(await fs.readdir(telemetryDirectory)).toEqual(['existing-retained.txt']);
  });

  it('retains local requests when the optional external exporter refuses every batch', async () => {
    const exporter = new InMemorySpanExporter();
    const refused = vi
      .spyOn(exporter, 'export')
      .mockImplementation((_spans, done) => done({ code: 1 }));
    start({ OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT }, exporter);
    const response = await productApp().request('/items/one', { method: 'POST' });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ ok: true, result: 'response-content-canary' });
    await expect(shutdownTelemetry()).resolves.toBeUndefined();
    expect(refused).toHaveBeenCalled();
    expect(requestSpans(await readRequests(await segmentFiles()))).toHaveLength(3);
  });

  it('accepts a 1 MiB request before newline and drops a request one byte larger', async () => {
    const calibration = new InMemorySpanExporter();
    const calibrated = vi.spyOn(calibration, 'export');
    start({ OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT }, calibration);
    startTurnQueueWaitTelemetry({ turnId: 'x' });
    await shutdownTelemetry();
    const oneByte = calibrated.mock.calls.flatMap(([spans]) => spans);
    expect(oneByte).toHaveLength(1);
    const overhead = JsonTraceSerializer.serializeRequest(oneByte).byteLength - 1;
    const initialFiles = new Set(await segmentFiles());

    for (const extra of [0, 1]) {
      const exporter = new InMemorySpanExporter();
      const exported = vi.spyOn(exporter, 'export');
      start({ OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT }, exporter);
      startTurnQueueWaitTelemetry({ turnId: 'x'.repeat(REQUEST_LIMIT - overhead + extra) });
      await new Promise((resolve) => setTimeout(resolve, 60));
      const budgetDuringRun = readLocalTelemetryBudget();
      await shutdownTelemetry();
      const spans = exported.mock.calls.flatMap(([batch]) => batch);
      expect(JsonTraceSerializer.serializeRequest(spans).byteLength).toBe(REQUEST_LIMIT + extra);
      const files = (await segmentFiles()).filter((file) => !initialFiles.has(file));
      const decompressed = (
        await Promise.all(files.map(async (file) => gunzipSync(await fs.readFile(file))))
      ).filter((bytes) => bytes.length > 0);
      if (extra === 0) {
        expect(
          decompressed.map((bytes) => bytes.length),
          'the boundary request includes exactly one extra newline byte after decompression'
        ).toEqual([REQUEST_LIMIT + 1]);
        expect((await fs.stat(files[0]!)).size).toBeLessThan(REQUEST_LIMIT + 1);
        expect(budgetDuringRun?.droppedRequests).toBe(0);
        expect(requestSpans(await readRequests(files))[0]?.attributes).toContainEqual({
          key: 'openkit.turn.id',
          value: { stringValue: 'x'.repeat(REQUEST_LIMIT - overhead) },
        });
      } else {
        expect(decompressed, 'oversize requests must not be truncated or split').toEqual([]);
        expect(budgetDuringRun?.droppedRequests).toBe(1);
      }
      for (const file of files) initialFiles.add(file);
    }
  });

  it('enforces the combined cap across UTC days by pruning prior-day segments, not unrelated retained bytes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const retained = join(root, 'canonical-record.json');
    await fs.writeFile(retained, 'retained-content-canary');
    const cap = 5_500;
    const filesByBoot: string[][] = [];
    for (let boot = 0; boot < 3; boot++) {
      vi.setSystemTime(new Date(`2026-01-0${boot + 1}T12:00:00.000Z`));
      start({ OPENKIT_TELEMETRY_LOCAL_MAX_BYTES: String(cap) });
      startTurnQueueWaitTelemetry({ turnId: `turn-${boot}-${incompressibleToken(boot, 80)}` });
      await shutdownTelemetry();
      const files = await segmentFiles();
      expect(files.length, 'each admissible batch must produce local bytes').toBeGreaterThan(0);
      const sizes = await Promise.all(files.map(async (file) => (await fs.stat(file)).size));
      expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(cap);
      expect(
        requestSpans(await readRequests(files)).some((span) =>
          span.attributes.some(
            (attribute) =>
              attribute.key === 'openkit.turn.id' &&
              JSON.stringify(attribute.value).includes(`turn-${boot}-`)
          )
        )
      ).toBe(true);
      filesByBoot.push(files);
    }
    expect(filesByBoot[2]).not.toContain(filesByBoot[0]?.[0]);
    expect(await fs.readFile(retained, 'utf8')).toBe('retained-content-canary');
  });

  it.each(['sink', 'ancestor'] as const)(
    'preserves external bytes after rejecting a pre-existing %s symlink',
    async (linkAt) => {
      start();
      startTurnQueueWaitTelemetry({ turnId: 'turn-confinement' });
      await shutdownTelemetry();
      const produced = await segmentFiles();
      expect(requestSpans(await readRequests(produced))).toHaveLength(1);
      expect(produced).toHaveLength(1);
      const segment = produced[0]!;
      const bytes = await fs.readFile(segment);
      const sink = dirname(segment);
      await fs.unlink(segment);

      const outside = join(root, 'outside');
      const externalSink = linkAt === 'sink' ? outside : join(outside, basename(sink));
      await fs.mkdir(externalSink, { recursive: true });
      const externalSegment = join(externalSink, basename(segment));
      await fs.writeFile(externalSegment, bytes);
      const linkedPath = linkAt === 'sink' ? sink : parentDir;
      await fs.rm(linkedPath, { recursive: true });
      await fs.symlink(outside, linkedPath, 'dir');
      expect((await fs.lstat(linkedPath)).isSymbolicLink()).toBe(true);

      const warnings = vi.mocked(console.warn).mockClear();
      start();
      startTurnQueueWaitTelemetry({ turnId: 'turn-refused-by-symlink' });
      await vi.waitFor(() => expect(warnings).toHaveBeenCalled());
      expect(await fs.readFile(externalSegment)).toEqual(bytes);
      await shutdownTelemetry();
      expect(await fs.readFile(externalSegment)).toEqual(bytes);
    }
  );

  it.each(['bytes', 'inodes', 'unknown'] as const)(
    'drops batches when filesystem headroom is %s without unlinking prior days on unknown EIO or touching today',
    async (failure) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-01-01T10:00:00.000Z'));
      start();
      startTurnQueueWaitTelemetry({ turnId: 'turn-prior-day' });
      await shutdownTelemetry();
      const priorDayFiles = await segmentFiles();
      expect(priorDayFiles).toHaveLength(1);

      vi.setSystemTime(new Date('2026-01-02T10:00:00.000Z'));
      start();
      startTurnQueueWaitTelemetry({ turnId: 'turn-today-before-pressure' });
      await shutdownTelemetry();
      const beforePressureFiles = await segmentFiles();
      expect(beforePressureFiles).toHaveLength(2);
      const todayFile = beforePressureFiles.find((file) => !priorDayFiles.includes(file))!;

      const checked = vi
        .mocked(fs.statfs)
        .mockClear()
        .mockImplementation(async (...args) => {
          if (failure === 'unknown')
            throw Object.assign(new Error('filesystem unavailable'), { code: 'EIO' });
          const result = await finiteFilesystemStats(...args);
          const zero = typeof result.bavail === 'bigint' ? 0n : 0;
          if (failure === 'bytes') return Object.assign(result, { bavail: zero, bfree: zero });
          return Object.assign(result, { ffree: zero });
        });

      start();
      expect((await productApp().request('/items/one', { method: 'POST' })).status).toBe(201);
      await shutdownTelemetry();
      expect(checked).toHaveBeenCalled();

      const afterPressureFiles = await segmentFiles();
      if (failure === 'unknown') {
        // Ruling 3 / A3: statfs EIO drops the batch and removes NOTHING (prior day survives).
        expect(afterPressureFiles).toEqual(beforePressureFiles);
      } else {
        // Measured low disk headroom evicts prior days only; today's file stays and counts.
        expect(afterPressureFiles).toEqual([todayFile]);
      }
      const requests = await readRequests(afterPressureFiles);
      expect(requestSpans(requests).some((span) => span.name === 'http.server.request')).toBe(
        false
      );
    }
  );

  it('applies only the byte reserve when the filesystem reports no inode limit', async () => {
    const checked = vi.mocked(fs.statfs).mockImplementation(async (...args) => {
      const result = await finiteFilesystemStats(...args);
      const zero = typeof result.bavail === 'bigint' ? 0n : 0;
      return Object.assign(result, { files: zero, ffree: zero });
    });
    start();
    expect((await productApp().request('/items/one', { method: 'POST' })).status).toBe(201);
    await shutdownTelemetry();
    expect(checked).toHaveBeenCalled();
    const requests = await readRequests(await segmentFiles());
    expect(requestSpans(requests).some((span) => span.name === 'http.server.request')).toBe(true);
    checked.mockImplementation(async (...args) => {
      const result = await finiteFilesystemStats(...args);
      const zero = typeof result.bavail === 'bigint' ? 0n : 0;
      return Object.assign(result, { files: zero, ffree: zero, bavail: zero, bfree: zero });
    });
    start();
    startTurnQueueWaitTelemetry({ turnId: 'turn-unreported-inodes-no-bytes' });
    await shutdownTelemetry();
    expect(JSON.stringify(await readRequests(await segmentFiles()))).not.toContain(
      'turn-unreported-inodes-no-bytes'
    );
  });

  it('reads the existing reserve and drops on low or unknown allowance without unlinking prior days on unknown', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T12:00:00.000Z'));
    const reserve = vi.fn(() => 1_000_000_000);
    const options = {
      bootId: BOOT_ID,
      env: {},
      telemetryDirectory,
      readReserveBytes: reserve,
    };
    startTelemetry(options as never);
    startTurnQueueWaitTelemetry({ turnId: 'turn-before-reserve-change' });
    await shutdownTelemetry();
    const priorFiles = await segmentFiles();
    expect(requestSpans(await readRequests(priorFiles))).toHaveLength(1);
    expect(reserve).toHaveBeenCalled();

    // Test unknown reserve (NaN, unsafe integer) first: Ruling 3 requires prior-day files to survive untouched.
    vi.setSystemTime(new Date('2026-01-02T12:00:00.000Z'));
    for (const unknownReserve of [Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      reserve.mockReturnValue(unknownReserve);
      startTelemetry(options as never);
      startTurnQueueWaitTelemetry({ turnId: 'turn-reserve-refused' });
      await shutdownTelemetry();
      expect(await segmentFiles()).toEqual(priorFiles);
      expect(JSON.stringify(await readRequests(await segmentFiles()))).not.toContain(
        'turn-reserve-refused'
      );
    }

    // Measured low headroom (9 PB safe-integer reserve > 4 GiB available) evicts prior-day files and still drops.
    reserve.mockReturnValue(Number.MAX_SAFE_INTEGER);
    startTelemetry(options as never);
    startTurnQueueWaitTelemetry({ turnId: 'turn-reserve-low' });
    await shutdownTelemetry();
    expect(await segmentFiles()).toEqual([]);
  });

  it('starts a fresh segment after restart rather than appending behind a truncated fragment', async () => {
    start();
    startTurnQueueWaitTelemetry({ turnId: 'turn-before-restart' });
    await shutdownTelemetry();
    const old = await segmentFiles();
    expect(old).toHaveLength(1);
    const file = old[0]!;
    await fs.appendFile(file, Buffer.from([0x1f, 0x8b, 0x08]));
    const torn = await fs.readFile(file);
    start();
    startTurnQueueWaitTelemetry({ turnId: 'turn-after-restart' });
    await shutdownTelemetry();
    expect(await fs.readFile(file)).toEqual(torn);
    const fresh = (await segmentFiles()).filter((path) => path !== file);
    expect(fresh).toHaveLength(1);
    expect(JSON.stringify(await readRequests(fresh))).toContain('turn-after-restart');
    expect(JSON.stringify(await readRequests(fresh))).not.toContain('turn-before-restart');
  });

  it('keeps product return, rejection and cleanup independent of a deleted or unwritable sink', async () => {
    start();
    startTurnQueueWaitTelemetry({ turnId: 'turn-before-deletion' });
    await shutdownTelemetry();
    const files = await segmentFiles();
    expect(requestSpans(await readRequests(files))).toHaveLength(1);
    await fs.rm(telemetryDirectory, { recursive: true });
    await fs.chmod(parentDir, 0o500);
    start();
    const result = Promise.resolve({ accepted: true });
    const first = startTurnQueueWaitTelemetry({ turnId: TURN_ID });
    expect(first.runInDispatchContext(() => result)).toBe(result);
    first.finish('success');
    const cleanup = vi.fn();
    const failure = new Error('owned-product-failure');
    const second = startTurnQueueWaitTelemetry({ turnId: TURN_ID });
    await expect(
      second.runInDispatchContext(async () => {
        try {
          throw failure;
        } finally {
          second.finish('failure');
          cleanup();
        }
      })
    ).rejects.toBe(failure);
    expect(cleanup).toHaveBeenCalledOnce();
    expect((await productApp().request('/items/one', { method: 'POST' })).status).toBe(201);
    await expect(shutdownTelemetry()).resolves.toBeUndefined();
    await fs.chmod(parentDir, 0o700);
    await expect(fs.lstat(telemetryDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
    start();
    startTurnQueueWaitTelemetry({ turnId: 'turn-after-permission-restored' });
    await shutdownTelemetry();
    expect(JSON.stringify(await readRequests(await segmentFiles()))).toContain(
      'turn-after-permission-restored'
    );
  });

  it('leaves local telemetry empty across repeated fast polls while recording failed and mutating requests', async () => {
    const app = productApp();
    app.get('/api/health', (c) => c.json({ ok: true }));
    app.post('/api/app/operations/attention.list', (c) => c.json({ items: [] }));

    start();
    for (let index = 0; index < 50; index += 1) {
      expect((await app.request('/api/health')).status).toBe(200);
      expect(
        (await app.request('/api/app/operations/attention.list', { method: 'POST' })).status
      ).toBe(200);
    }
    await shutdownTelemetry();
    expect(await segmentFiles()).toEqual([]);

    start();
    for (let index = 0; index < 50; index += 1) {
      expect((await app.request('/api/health')).status).toBe(200);
      expect(
        (await app.request('/api/app/operations/attention.list', { method: 'POST' })).status
      ).toBe(200);
    }
    expect((await app.request('/missing')).status).toBe(404);
    expect((await app.request('/items/one', { method: 'POST' })).status).toBe(201);
    await shutdownTelemetry();

    const spans = requestSpans(await readRequests(await segmentFiles()));
    const httpSpans = spans.filter((span) => span.name === 'http.server.request');
    expect(httpSpans).toHaveLength(2);
    expect(
      httpSpans.map(
        (span) =>
          span.attributes.find((attribute) => attribute.key === 'http.response.status_code')?.value
      )
    ).toEqual([{ intValue: 404 }, { intValue: 201 }]);
  });

  it('holds total and daily byte caps after every file operation across interleaved traces and metrics over multiple UTC days', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const dailyCap = 3_200;
    const totalCap = 5_200;
    const observations: Array<{ readonly total: number; readonly maxDay: number }> = [];

    const recordCapsNow = async () => {
      const entries = await fs.readdir(telemetryDirectory).catch(() => [] as string[]);
      let total = 0;
      const byDay = new Map<string, number>();
      for (const name of entries) {
        if (!OWNED_SEGMENT_PATTERN.test(name)) continue;
        const stat = await fs.lstat(join(telemetryDirectory, name));
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        total += stat.size;
        const day = name.slice(0, 10);
        byDay.set(day, (byDay.get(day) ?? 0) + stat.size);
      }
      observations.push({
        total,
        maxDay: byDay.size > 0 ? Math.max(...byDay.values()) : 0,
      });
    };

    const realOpen = fs.open.bind(fs);
    const realUnlink = fs.unlink.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation((async (...args) => {
      const handle = await realOpen(...args);
      const realWrite = handle.write.bind(handle);
      vi.spyOn(handle, 'write').mockImplementation((async (...writeArgs: unknown[]) => {
        const res = await (realWrite as (...a: unknown[]) => Promise<{ bytesWritten: number }>)(
          ...writeArgs
        );
        await recordCapsNow();
        return res;
      }) as FileHandle['write']);
      return handle;
    }) as typeof fs.open);
    vi.spyOn(fs, 'unlink').mockImplementation((async (...args) => {
      await realUnlink(...args);
      await recordCapsNow();
    }) as typeof fs.unlink);

    for (let dayOffset = 0; dayOffset < 4; dayOffset += 1) {
      vi.setSystemTime(new Date(`2026-01-0${dayOffset + 1}T14:00:00.000Z`));
      start(
        {
          OPENKIT_TELEMETRY_LOCAL_MAX_BYTES: String(totalCap),
          OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY: String(dailyCap),
        },
        new InMemorySpanExporter()
      );
      const rounds = dayOffset === 3 ? 1 : 6;
      const tokenChunks = dayOffset === 3 ? 4 : 25;
      for (let round = 0; round < rounds; round += 1) {
        const wait = startTurnQueueWaitTelemetry({
          turnId: `turn-d${dayOffset}-r${round}-${incompressibleToken(dayOffset * 10 + round, tokenChunks)}`,
        });
        wait.finish('success');
        await withLifecycleStageTelemetry(
          {
            stage: 'validation',
            workerKind: 'internal',
            turnId: `turn-d${dayOffset}-r${round}`,
          },
          async () => undefined
        );
      }
      await shutdownTelemetry();
      await recordCapsNow();
    }

    // Assert every recorded post-operation snapshot outside filesystem callbacks (so assertions cannot be swallowed as drops).
    expect(observations.length).toBeGreaterThan(0);
    for (const snapshot of observations) {
      expect(snapshot.total).toBeLessThanOrEqual(totalCap);
      expect(snapshot.maxDay).toBeLessThanOrEqual(dailyCap);
    }

    const files = await segmentFiles();
    expect(files.length).toBeGreaterThan(0);
    const mixed = await readMixedRecords(files);
    expect(mixed.traces.length).toBeGreaterThan(0);
    expect(mixed.metrics.length).toBeGreaterThan(0);
  });

  it('recovers from single injected filesystem faults and a shorter active file without exceeding caps or mutating foreign bytes', async () => {
    const exporter = new InMemorySpanExporter();
    start(
      {
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES: '32768',
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY: '16384',
      },
      exporter
    );

    startTurnQueueWaitTelemetry({ turnId: 'turn-initial-owned' }).finish('success');
    await vi.waitFor(async () => expect((await segmentFiles()).length).toBe(1));
    const firstFile = (await segmentFiles())[0]!;
    const firstSize = (await fs.lstat(firstFile)).size;

    // A cut/shorter active file must not get another gzip member; a new segment starts instead.
    const truncated = Buffer.alloc(Math.max(1, firstSize - 4), 0x42);
    await fs.unlink(firstFile);
    await fs.writeFile(firstFile, truncated);

    startTurnQueueWaitTelemetry({ turnId: 'turn-after-shorter-file' }).finish('success');
    await vi.waitFor(async () => expect((await segmentFiles()).length).toBe(2));
    expect(await fs.readFile(firstFile)).toEqual(truncated);
    // Remove our planted non-gzip replacement so the remaining owned files are valid gzip.
    await fs.unlink(firstFile);

    const realReaddir = fs.readdir.bind(fs);
    const realLstat = fs.lstat.bind(fs);
    const realOpen = fs.open.bind(fs);

    for (const fault of ['readdir', 'lstat', 'open', 'short-write', 'close'] as const) {
      const beforeDrops = readLocalTelemetryBudget()!.droppedRequests;
      let injected = false;
      const spy =
        fault === 'readdir'
          ? vi.spyOn(fs, 'readdir').mockImplementation((async (...args) => {
              if (!injected && String(args[0]) === telemetryDirectory) {
                injected = true;
                throw Object.assign(new Error('readdir EIO'), { code: 'EIO' });
              }
              return realReaddir(...(args as Parameters<typeof realReaddir>));
            }) as typeof fs.readdir)
          : fault === 'lstat'
            ? vi.spyOn(fs, 'lstat').mockImplementation((async (...args) => {
                if (!injected && String(args[0]).startsWith(telemetryDirectory)) {
                  injected = true;
                  throw Object.assign(new Error('lstat EIO'), { code: 'EIO' });
                }
                return realLstat(...args);
              }) as typeof fs.lstat)
            : fault === 'open'
              ? vi.spyOn(fs, 'open').mockImplementation((async (...args) => {
                  if (!injected && String(args[0]).startsWith(telemetryDirectory)) {
                    injected = true;
                    throw Object.assign(new Error('open EACCES'), { code: 'EACCES' });
                  }
                  return realOpen(...args);
                }) as typeof fs.open)
              : fault === 'short-write'
                ? vi.spyOn(fs, 'open').mockImplementation((async (...args) => {
                    const handle = await realOpen(...args);
                    if (!injected && String(args[0]).startsWith(telemetryDirectory)) {
                      injected = true;
                      const realWrite = handle.write.bind(handle);
                      vi.spyOn(handle, 'write').mockImplementation(((buf: Uint8Array) =>
                        realWrite(buf, 0, 4)) as FileHandle['write']);
                    }
                    return handle;
                  }) as typeof fs.open)
                : vi.spyOn(fs, 'open').mockImplementation((async (...args) => {
                    const handle = await realOpen(...args);
                    if (!injected && String(args[0]).startsWith(telemetryDirectory)) {
                      injected = true;
                      const realClose = handle.close.bind(handle);
                      vi.spyOn(handle, 'close').mockImplementation(async () => {
                        await realClose();
                        throw Object.assign(new Error('close EIO'), { code: 'EIO' });
                      });
                    }
                    return handle;
                  }) as typeof fs.open);

      startTurnQueueWaitTelemetry({ turnId: `turn-fault-${fault}` }).finish('success');
      await vi.waitFor(() =>
        expect(readLocalTelemetryBudget()!.droppedRequests).toBe(beforeDrops + 1)
      );
      spy.mockRestore();

      // A4: Live budget read after a short write or close fault matches actual bytes on disk before another export.
      const diskSum = (
        await Promise.all((await segmentFiles()).map(async (f) => (await fs.lstat(f)).size))
      ).reduce((a, b) => a + b, 0);
      expect(readLocalTelemetryBudget()!.usedBytes).toBe(diskSum);

      // Recovery: next batch lands in a clean new segment and is readable.
      startTurnQueueWaitTelemetry({ turnId: `turn-recovered-${fault}` }).finish('success');
      await vi.waitFor(async () => {
        const readableFiles = [];
        for (const candidate of await segmentFiles()) {
          try {
            gunzipSync(await fs.readFile(candidate));
            readableFiles.push(candidate);
          } catch {
            // The 4-byte torn file from short-write is never appended behind.
          }
        }
        const text = JSON.stringify(await readRequests(readableFiles));
        expect(text).toContain(`turn-recovered-${fault}`);
      });
    }

    await shutdownTelemetry();
  });

  it('does not block export or shutdown when a FIFO without a reader replaces the active segment before or after listing', async () => {
    const fifos: string[] = [];
    const realOpen = fs.open.bind(fs);
    const pendingFifoOpens = new Set<Promise<unknown>>();
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(((path, flags, mode) => {
      const promise = realOpen(path, flags, mode);
      if (fifos.includes(String(path))) {
        pendingFifoOpens.add(promise);
        const done = () => {
          pendingFifoOpens.delete(promise);
        };
        promise.then(done, done);
      }
      return promise;
    }) as typeof fs.open);
    let lstatSpy: ReturnType<typeof vi.spyOn> | undefined;
    let shutdownPromise: Promise<void> | undefined;
    let failed = false;

    try {
      start(
        {
          OPENKIT_TELEMETRY_LOCAL_MAX_BYTES: '32768',
          OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY: '16384',
        },
        new InMemorySpanExporter()
      );

      startTurnQueueWaitTelemetry({ turnId: 'turn-before-fifo' }).finish('success');
      await vi.waitFor(async () => expect((await segmentFiles()).length).toBe(1), {
        timeout: 1500,
      });
      const firstFile = (await segmentFiles())[0]!;

      // 1. Replace active file with a FIFO before the next admission; inventory skips non-regular entries.
      await fs.unlink(firstFile);
      execFileSync('mkfifo', [firstFile]);
      fifos.push(firstFile);

      startTurnQueueWaitTelemetry({ turnId: 'turn-after-prelist-fifo' }).finish('success');
      await vi.waitFor(
        async () => {
          const text = JSON.stringify(await readRequests(await segmentFiles()));
          expect(text).toContain('turn-after-prelist-fifo');
        },
        { timeout: 1500 }
      );
      expect((await fs.lstat(firstFile)).isFIFO()).toBe(true);
      const secondFile = (await segmentFiles())[0]!;

      // 2. Replace the new active file with a FIFO right after listing's lstat and before open; O_NONBLOCK prevents hanging.
      const realLstat = fs.lstat.bind(fs);
      let swapped = false;
      lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation((async (...args) => {
        const result = await realLstat(...args);
        if (!swapped && String(args[0]) === secondFile) {
          swapped = true;
          await fs.unlink(secondFile);
          execFileSync('mkfifo', [secondFile]);
          fifos.push(secondFile);
        }
        return result;
      }) as typeof fs.lstat);

      startTurnQueueWaitTelemetry({ turnId: 'turn-after-postlist-fifo' }).finish('success');
      shutdownPromise = shutdownTelemetry();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        shutdownPromise.then(() => 'done' as const),
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), 1500);
        }),
      ]);
      if (timer) clearTimeout(timer);
      lstatSpy.mockRestore();

      expect(outcome).toBe('done');
      expect(pendingFifoOpens.size).toBe(0);
      expect((await fs.lstat(firstFile)).isFIFO()).toBe(true);
      expect((await fs.lstat(secondFile)).isFIFO()).toBe(true);
      const remainingFiles = await segmentFiles();
      expect(remainingFiles.length).toBe(1);
      const text = JSON.stringify(await readRequests(remainingFiles));
      expect(text).toContain('turn-after-postlist-fifo');
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      lstatSpy?.mockRestore();
      openSpy.mockRestore();
      if (failed || pendingFifoOpens.size > 0) {
        const blockedOpens = [...pendingFifoOpens];
        for (const fifo of fifos) {
          const reader = await realOpen(fifo, constants.O_RDONLY | constants.O_NONBLOCK).catch(
            () => null
          );
          await reader?.close().catch(() => {});
        }
        if (blockedOpens.length > 0) {
          let rescueTimer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            Promise.allSettled(blockedOpens),
            new Promise<void>((resolve) => {
              rescueTimer = setTimeout(resolve, 1500);
            }),
          ]);
          if (rescueTimer) clearTimeout(rescueTimer);
          await vi
            .waitFor(async () => expect((await segmentFiles()).length).toBeGreaterThan(0), {
              timeout: 1500,
            })
            .catch(() => {});
        }
        if (shutdownPromise) {
          let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            shutdownPromise.catch(() => {}),
            new Promise<void>((resolve) => {
              shutdownTimer = setTimeout(resolve, 1500);
            }),
          ]);
          if (shutdownTimer) clearTimeout(shutdownTimer);
        }
      }
    }
  });

  it('preserves spent today bytes across restarts, lower-then-raise limit changes on the same UTC day, and foreign entries', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T18:00:00.000Z'));

    // Day 1: write one prior-day file plus plant foreign file, directory, and segment-named symlink.
    start(
      {
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES: '6000',
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY: '4000',
      },
      new InMemorySpanExporter()
    );
    startTurnQueueWaitTelemetry({
      turnId: `turn-day1-${incompressibleToken(1, 35)}`,
    }).finish('success');
    await shutdownTelemetry();
    const day1Files = await segmentFiles();
    expect(day1Files).toHaveLength(1);

    const externalTarget = join(root, 'external-keep.txt');
    await fs.writeFile(externalTarget, 'external-target-bytes');
    const foreignFile = join(telemetryDirectory, 'foreign.txt');
    const foreignDir = join(
      telemetryDirectory,
      '2025-12-31T00-00-00.000Z-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl.gz'
    );
    const foreignSymlink = join(
      telemetryDirectory,
      '2025-12-30T00-00-00.000Z-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jsonl.gz'
    );
    await fs.writeFile(foreignFile, 'foreign-file-bytes');
    await fs.mkdir(foreignDir, { mode: 0o700 });
    await fs.symlink(externalTarget, foreignSymlink);

    // Day 2: write ~2,400 gz bytes under 4,000 daily / 6,000 total.
    vi.setSystemTime(new Date('2026-01-02T09:00:00.000Z'));
    start(
      {
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES: '6000',
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY: '4000',
      },
      new InMemorySpanExporter()
    );
    startTurnQueueWaitTelemetry({
      turnId: `turn-day2-a-${incompressibleToken(2, 45)}`,
    }).finish('success');
    startTurnQueueWaitTelemetry({
      turnId: `turn-day2-b-${incompressibleToken(3, 45)}`,
    }).finish('success');
    await shutdownTelemetry();

    const day2OwnedFiles = (await ownedSegmentFiles()).filter((f) =>
      basename(f).startsWith('2026-01-02')
    );
    expect(day2OwnedFiles).toHaveLength(1);
    const spentDay2Bytes = (await fs.lstat(day2OwnedFiles[0]!)).size;
    expect(spentDay2Bytes).toBeGreaterThan(1_200);
    expect(spentDay2Bytes).toBeLessThanOrEqual(4_000);
    const intactDay2Content = await fs.readFile(day2OwnedFiles[0]!);

    // Ruling 1 / A1: Lower both limits below spentDay2Bytes on the same UTC day and restart.
    const loweredCap = Math.floor(spentDay2Bytes / 2);
    start(
      {
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES: String(loweredCap),
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY: String(loweredCap),
      },
      new InMemorySpanExporter()
    );
    // startTurnQueueWaitTelemetry ends worker.turn.dispatch (1 request), and .finish ends worker.queue.wait (2nd request).
    startTurnQueueWaitTelemetry({ turnId: 'turn-blocked-under-lowered' }).finish('success');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(readLocalTelemetryBudget(new Date('2026-01-02T10:00:00.000Z'))).toEqual({
      usedBytes: spentDay2Bytes,
      limitBytes: loweredCap,
      todayBytes: spentDay2Bytes,
      dailyLimitBytes: loweredCap,
      droppedRequests: 2,
    });
    await shutdownTelemetry();

    // Prior-day file was removed; today's file was neither removed nor truncated (still valid gzip!).
    await expect(fs.lstat(day1Files[0]!)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(day2OwnedFiles[0]!)).toEqual(intactDay2Content);
    expect(() => gunzipSync(intactDay2Content)).not.toThrow();

    // Restore original limit + 200 bytes on the SAME UTC day and restart: spentDay2Bytes still counts!
    const tightRestoredDaily = spentDay2Bytes + 200;
    start(
      {
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES: '6000',
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY: String(tightRestoredDaily),
      },
      new InMemorySpanExporter()
    );
    startTurnQueueWaitTelemetry({
      turnId: `turn-exceeds-remaining-budget-${incompressibleToken(4, 30)}`,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(readLocalTelemetryBudget(new Date('2026-01-02T11:00:00.000Z'))!.droppedRequests).toBe(1);
    expect(readLocalTelemetryBudget(new Date('2026-01-02T11:00:00.000Z'))!.todayBytes).toBe(
      spentDay2Bytes
    );
    await shutdownTelemetry();

    // Next UTC day under the lowered cap: yesterday's larger file is now a prior day and rolls off, and new writes resume.
    vi.setSystemTime(new Date('2026-01-03T01:00:00.000Z'));
    start(
      {
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES: '2500',
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY: '2500',
      },
      new InMemorySpanExporter()
    );
    startTurnQueueWaitTelemetry({ turnId: 'turn-day3-resumed' }).finish('success');
    await shutdownTelemetry();

    await expect(fs.lstat(day2OwnedFiles[0]!)).rejects.toMatchObject({ code: 'ENOENT' });
    const day3Files = await ownedSegmentFiles();
    expect(day3Files).toHaveLength(1);
    expect(JSON.stringify(await readRequests(day3Files))).toContain('turn-day3-resumed');

    // Foreign entries and symlink target survived every prune pass untouched.
    expect(await fs.readFile(foreignFile, 'utf8')).toBe('foreign-file-bytes');
    expect((await fs.lstat(foreignDir)).isDirectory()).toBe(true);
    expect((await fs.lstat(foreignSymlink)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(externalTarget, 'utf8')).toBe('external-target-bytes');
  });

  it('refuses to evict a symlink swapped between listing and removal, a failed unlink, a future UTC day, or prior days when only the daily cap is lowered', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });

    // 1. Seed Day 1 segment, then step to Day 2 with tight total cap requiring Day 1 eviction.
    vi.setSystemTime(new Date('2026-01-01T12:00:00.000Z'));
    start(
      {
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES: '4000',
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY: '4000',
      },
      new InMemorySpanExporter()
    );
    startTurnQueueWaitTelemetry({
      turnId: `turn-day1-seed-${incompressibleToken(11, 20)}`,
    }).finish('success');
    await shutdownTelemetry();
    const [day1File] = await ownedSegmentFiles();
    expect(day1File).toBeDefined();
    const day1Bytes = (await fs.lstat(day1File!)).size;

    // 1a. Lowering ONLY daily cap while total cap still has room removes NO prior-day files at startup or on refused write.
    vi.setSystemTime(new Date('2026-01-02T09:00:00.000Z'));
    start(
      {
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES: String(day1Bytes * 4),
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY: '100',
      },
      new InMemorySpanExporter()
    );
    startTurnQueueWaitTelemetry({ turnId: 'turn-over-lowered-daily-only' }).finish('success');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect((await fs.lstat(day1File!)).size).toBe(day1Bytes);
    expect(readLocalTelemetryBudget(new Date('2026-01-02T09:01:00.000Z'))).toEqual({
      usedBytes: day1Bytes,
      limitBytes: day1Bytes * 4,
      todayBytes: 0,
      dailyLimitBytes: 100,
      droppedRequests: 2,
    });
    await shutdownTelemetry();
    expect((await fs.lstat(day1File!)).size).toBe(day1Bytes);

    // 1b. Inject one failed unlink under total pressure: batch drops (never written over cap), Day 1 survives, then retry succeeds.
    const tightCap = day1Bytes + 100;
    const realUnlink = fs.unlink.bind(fs);
    let failUnlinkOnce = true;
    const unlinkSpy = vi.spyOn(fs, 'unlink').mockImplementation((async (...args) => {
      if (failUnlinkOnce && String(args[0]) === day1File) {
        failUnlinkOnce = false;
        throw Object.assign(new Error('unlink EIO'), { code: 'EIO' });
      }
      return realUnlink(...args);
    }) as typeof fs.unlink);

    start(
      {
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES: String(tightCap),
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY: String(tightCap),
      },
      new InMemorySpanExporter()
    );
    startTurnQueueWaitTelemetry({ turnId: 'turn-blocked-by-unlink-fault' });
    await vi.waitFor(() => expect(readLocalTelemetryBudget()!.droppedRequests).toBe(1));
    expect((await fs.lstat(day1File!)).size).toBe(day1Bytes);
    expect(await ownedSegmentFiles()).toEqual([day1File]);
    unlinkSpy.mockRestore();

    // Retry after unlink fault clears: Day 1 is evicted and the new Day 2 batch lands.
    startTurnQueueWaitTelemetry({ turnId: 'turn-after-unlink-recovers' });
    await vi.waitFor(async () => {
      const files = await ownedSegmentFiles();
      expect(files).toHaveLength(1);
      expect(basename(files[0]!)).toMatch(/^2026-01-02/);
    });
    await shutdownTelemetry();

    // 2. A1: Swap an earlier segment for a symlink at the statfs headroom read between listing and removal.
    const [day2File] = await ownedSegmentFiles();
    expect(day2File).toBeDefined();
    const day2Bytes = (await fs.lstat(day2File!)).size;
    const swapCap = day2Bytes + 50;
    const externalTarget = join(root, 'swap-target.txt');
    await fs.writeFile(externalTarget, 'never-delete-target');

    vi.setSystemTime(new Date('2026-01-03T10:00:00.000Z'));
    start(
      {
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES: String(swapCap),
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY: String(swapCap),
      },
      new InMemorySpanExporter()
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    let swapped = false;
    const statfsSpy = vi.spyOn(fs, 'statfs').mockImplementation(async (...args) => {
      const stats = await finiteFilesystemStats(...args);
      if (!swapped && String(args[0]) === telemetryDirectory) {
        swapped = true;
        await fs.unlink(day2File!);
        await fs.symlink(externalTarget, day2File!);
      }
      return stats;
    });
    startTurnQueueWaitTelemetry({ turnId: 'turn-triggers-symlink-swap' });
    await vi.waitFor(() => expect(readLocalTelemetryBudget()!.droppedRequests).toBe(1));
    await shutdownTelemetry();
    statfsSpy.mockRestore();

    // Both the swapped symlink and its target survive untouched, and no Day 3 file was written over cap.
    expect((await fs.lstat(day2File!)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(externalTarget, 'utf8')).toBe('never-delete-target');
    expect(await ownedSegmentFiles()).toEqual([]);
    await fs.unlink(day2File!);

    // 3. A2: Clock step backward never evicts a future UTC day; returning to that day still honors its spent bytes.
    vi.setSystemTime(new Date('2026-01-05T12:00:00.000Z'));
    start(
      {
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES: '4000',
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY: '4000',
      },
      new InMemorySpanExporter()
    );
    startTurnQueueWaitTelemetry({
      turnId: `turn-day5-${incompressibleToken(12, 10)}`,
    });
    await vi.waitFor(async () => expect((await ownedSegmentFiles()).length).toBe(1));
    await shutdownTelemetry();
    const [day5File] = await ownedSegmentFiles();
    const day5Bytes = (await fs.lstat(day5File!)).size;
    const exactDay5Cap = day5Bytes + 20;

    // Step clock back to Jan 4 under exactDay5Cap: Jan 5 is a future day, counts in total, and must not be evicted.
    vi.setSystemTime(new Date('2026-01-04T12:00:00.000Z'));
    start(
      {
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES: String(exactDay5Cap),
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY: String(exactDay5Cap),
      },
      new InMemorySpanExporter()
    );
    startTurnQueueWaitTelemetry({ turnId: 'turn-day4-clock-rollback' });
    await vi.waitFor(() => expect(readLocalTelemetryBudget()!.droppedRequests).toBe(1));
    await shutdownTelemetry();
    expect(await ownedSegmentFiles()).toEqual([day5File]);

    // Step clock forward back to Jan 5: already spent day5Bytes, so another batch still drops.
    vi.setSystemTime(new Date('2026-01-05T13:00:00.000Z'));
    start(
      {
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES: String(exactDay5Cap),
        OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY: String(exactDay5Cap),
      },
      new InMemorySpanExporter()
    );
    startTurnQueueWaitTelemetry({ turnId: 'turn-day5-second-blocked' });
    await vi.waitFor(() => expect(readLocalTelemetryBudget()!.droppedRequests).toBe(1));
    await shutdownTelemetry();
    expect(await ownedSegmentFiles()).toEqual([day5File]);
  });
});

function incompressibleToken(seed: number, chunks: number): string {
  const parts: string[] = [];
  for (let index = 0; index < chunks; index += 1) {
    parts.push(createHash('sha256').update(`${seed}:${index}`).digest('base64url'));
  }
  return parts.join('');
}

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

function start(env: NodeJS.ProcessEnv = {}, exporter?: InMemorySpanExporter): void {
  startTelemetry({
    bootId: BOOT_ID,
    env,
    ...(exporter ? { exporter } : {}),
    telemetryDirectory,
    readReserveBytes: () => 1_000_000_000,
  } as never);
}

function productApp(dispatch: () => void = () => {}): Hono {
  const app = new Hono();
  app.use(createHttpTelemetryMiddleware());
  app.post('/items/:id', async (c) => {
    await c.req.text();
    const queueWait = startTurnQueueWaitTelemetry({ turnId: TURN_ID });
    return queueWait.runInDispatchContext(() => {
      dispatch();
      queueWait.finish('success');
      return c.json({ ok: true, result: 'response-content-canary' }, 201);
    });
  });
  return app;
}

async function segmentFiles(directory = telemetryDirectory): Promise<string[]> {
  const entries = await fs
    .readdir(directory, { withFileTypes: true })
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isFile()) files.push(path);
  }
  return files.sort();
}

async function ownedSegmentFiles(): Promise<string[]> {
  return (await segmentFiles()).filter((file) => OWNED_SEGMENT_PATTERN.test(basename(file)));
}

async function readRequests(files: string[]): Promise<TraceRequest[]> {
  const requests: TraceRequest[] = [];
  for (const file of files) {
    const compressed = await fs.readFile(file);
    if (compressed.length === 0) continue;
    const bytes = gunzipSync(compressed);
    expect(bytes.at(-1), 'each complete request ends with one newline').toBe(10);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    for (const line of text.slice(0, -1).split('\n')) {
      expect(Buffer.byteLength(line)).toBeLessThanOrEqual(REQUEST_LIMIT);
      const request = JSON.parse(line) as TraceRequest;
      expect(Object.keys(request)).toEqual(['resourceSpans']);
      expect(Array.isArray(request.resourceSpans)).toBe(true);
      requests.push(request);
    }
  }
  return requests;
}

async function readMixedRecords(
  files: string[]
): Promise<{ traces: TraceRequest[]; metrics: MetricRequest[] }> {
  const traces: TraceRequest[] = [];
  const metrics: MetricRequest[] = [];
  for (const file of files) {
    const compressed = await fs.readFile(file);
    if (compressed.length === 0) continue;
    const bytes = gunzipSync(compressed);
    expect(bytes.at(-1)).toBe(10);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    for (const line of text.slice(0, -1).split('\n')) {
      expect(Buffer.byteLength(line)).toBeLessThanOrEqual(REQUEST_LIMIT);
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if ('resourceSpans' in parsed) traces.push(parsed as unknown as TraceRequest);
      else if ('resourceMetrics' in parsed) metrics.push(parsed as unknown as MetricRequest);
      else throw new Error(`Unexpected record keys: ${Object.keys(parsed).join(',')}`);
    }
  }
  return { traces, metrics };
}

function requestSpans(requests: TraceRequest[]) {
  return requests.flatMap((request) =>
    request.resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans))
  );
}
