import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import {
  type ActiveTelemetrySegment,
  checkTelemetryHeadroom,
  listTelemetrySegments,
  measureTelemetrySegmentsSync,
  removeTelemetrySegment,
  writeTelemetrySegment,
} from '@openkit/storage';
import { JsonMetricsSerializer, JsonTraceSerializer } from '@opentelemetry/otlp-transformer';
import {
  AggregationTemporality,
  type PushMetricExporter,
  type ResourceMetrics,
} from '@opentelemetry/sdk-metrics';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';

const gzipAsync = promisify(gzip);
const REQUEST_BYTES = 1_048_576;
const MAX_QUEUED_BYTES = 16 * 1_048_576;
const MAX_QUEUED_REQUESTS = 512;
const DEFAULT_TOTAL_LIMIT_BYTES = 256 * 1_048_576;
const DEFAULT_DAILY_LIMIT_CEILING_BYTES = 32 * 1_048_576;

/** Live on-disk byte usage, configured limits, and in-memory drop count without host paths. */
export interface LocalTelemetryBudgetSnapshot {
  readonly usedBytes: number | null;
  readonly limitBytes: number;
  readonly todayBytes: number | null;
  readonly dailyLimitBytes: number;
  readonly droppedRequests: number;
}

/** Both signals share one queue, compressed multi-member `.jsonl.gz` active file, and byte budget. */
export interface LocalTelemetryExporter extends SpanExporter {
  /** The meter drains first; only the trace exporter's shutdown closes the shared writer. */
  readonly metrics: PushMetricExporter;
  /** Reads live on-disk byte usage when asked; returns `null` byte fields on disk read failure. */
  readBudget(now?: Date): LocalTelemetryBudgetSnapshot;
}

/** Existing composition facts and accepted sink limits; no capacity policy is created here. */
export interface LocalTelemetryOptions {
  readonly telemetryDirectory: string;
  readonly readReserveBytes: () => number;
  readonly env: NodeJS.ProcessEnv;
}

/** Creates the optional local exporter; invalid limits (`daily > total` or non-positive) disable only this destination. */
export function createLocalTraceExporter(
  options: LocalTelemetryOptions
): LocalTelemetryExporter | undefined {
  const limitBytes = positiveInteger(
    options.env.OPENKIT_TELEMETRY_LOCAL_MAX_BYTES,
    DEFAULT_TOTAL_LIMIT_BYTES
  );
  const dailyLimitBytes =
    limitBytes === undefined
      ? undefined
      : positiveInteger(
          options.env.OPENKIT_TELEMETRY_LOCAL_MAX_BYTES_PER_DAY,
          Math.min(DEFAULT_DAILY_LIMIT_CEILING_BYTES, limitBytes)
        );
  if (limitBytes === undefined || dailyLimitBytes === undefined || dailyLimitBytes > limitBytes) {
    console.warn('Local telemetry is disabled because its retention limits are invalid.');
    return undefined;
  }
  return new LocalTraceExporter(options, limitBytes, dailyLimitBytes);
}

function positiveInteger(value: string | undefined, fallback: number): number | undefined {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value.trim())) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

class LocalTraceExporter implements LocalTelemetryExporter {
  readonly metrics: PushMetricExporter = {
    export: (metrics, done) => this.export(metrics, done),
    selectAggregationTemporality: () => AggregationTemporality.DELTA,
    forceFlush: () => this.tail,
    shutdown: async () => {},
  };
  private readonly directory: string;
  private tail: Promise<void>;
  private queued = 0;
  private queuedBytes = 0;
  private droppedRequests = 0;
  private accepting = true;
  private warned = false;
  private active: ActiveTelemetrySegment | undefined;

  constructor(
    private readonly options: LocalTelemetryOptions,
    private readonly limitBytes: number,
    private readonly dailyLimitBytes: number
  ) {
    this.directory = resolve(options.telemetryDirectory);
    this.tail = this.admit(undefined).catch(() => this.warn());
  }

  readBudget(now: Date = new Date()): LocalTelemetryBudgetSnapshot {
    const measured = measureTelemetrySegmentsSync(this.directory, now.toISOString().slice(0, 10));
    return {
      usedBytes: measured === 'unknown' ? null : measured.usedBytes,
      limitBytes: this.limitBytes,
      todayBytes: measured === 'unknown' ? null : measured.todayBytes,
      dailyLimitBytes: this.dailyLimitBytes,
      droppedRequests: this.droppedRequests,
    };
  }

  export(
    data: ReadableSpan[] | ResourceMetrics,
    done: Parameters<SpanExporter['export']>[1]
  ): void {
    let bytes: Uint8Array;
    try {
      const empty = Array.isArray(data)
        ? data.length === 0
        : !data.scopeMetrics.some((scope) =>
            scope.metrics.some((metric) => metric.dataPoints.length > 0)
          );
      if (empty) {
        done({ code: 0 });
        return;
      }
      const request = Array.isArray(data)
        ? JsonTraceSerializer.serializeRequest(data)
        : JsonMetricsSerializer.serializeRequest(data);
      if (!request || request.byteLength > REQUEST_BYTES) {
        this.droppedRequests += 1;
        done({ code: 0 });
        return;
      }
      bytes = Buffer.concat([request, Buffer.from('\n')]);
    } catch {
      this.droppedRequests += 1;
      this.warn();
      done({ code: 0 });
      return;
    }
    if (!this.accepting) {
      done({ code: 0 });
      return;
    }
    if (
      this.queued >= MAX_QUEUED_REQUESTS ||
      bytes.byteLength > MAX_QUEUED_BYTES - this.queuedBytes
    ) {
      this.droppedRequests += 1;
      done({ code: 0 });
      return;
    }
    this.queued += 1;
    this.queuedBytes += bytes.byteLength;
    this.tail = this.tail
      .then(async () => {
        try {
          await this.admit(await gzipAsync(bytes));
        } catch {
          this.active = undefined;
          this.droppedRequests += 1;
          this.warn();
        } finally {
          this.queued -= 1;
          this.queuedBytes -= bytes.byteLength;
          done({ code: 0 });
        }
      })
      .catch(() => this.warn());
  }

  async shutdown(): Promise<void> {
    this.accepting = false;
    await this.tail;
  }

  private async admit(compressed: Uint8Array | undefined): Promise<void> {
    const now = new Date();
    const todayUtc = now.toISOString().slice(0, 10);
    const files = await listTelemetrySegments(this.directory);
    let totalBytes = 0;
    let todayBytes = 0;
    for (const file of files) {
      if (file.bytes > Number.MAX_SAFE_INTEGER - totalBytes) {
        throw new Error('Invalid telemetry size.');
      }
      totalBytes += file.bytes;
      if (file.day === todayUtc) todayBytes += file.bytes;
    }
    const incoming = compressed?.byteLength ?? 0;
    if (compressed !== undefined && todayBytes + incoming > this.dailyLimitBytes) {
      this.droppedRequests += 1;
      return;
    }

    let hasRoom = await checkTelemetryHeadroom(this.options, this.directory, incoming);
    for (const file of files) {
      if (totalBytes + incoming <= this.limitBytes && hasRoom) break;
      if (file.day >= todayUtc) continue;
      await removeTelemetrySegment(this.directory, file);
      totalBytes -= file.bytes;
      if (totalBytes + incoming <= this.limitBytes && !hasRoom) {
        hasRoom = await checkTelemetryHeadroom(this.options, this.directory, incoming);
      }
    }
    if (compressed === undefined) return;
    if (totalBytes + incoming > this.limitBytes || !hasRoom) {
      this.droppedRequests += 1;
      if (!hasRoom) this.warn();
      return;
    }

    const listed = this.active && files.find((entry) => entry.name === this.active?.name);
    const candidateActive =
      this.active &&
      this.active.day === todayUtc &&
      listed &&
      listed.dev === this.active.dev &&
      listed.ino === this.active.ino &&
      listed.bytes === this.active.bytes
        ? this.active
        : undefined;
    this.active = undefined;
    this.active = await writeTelemetrySegment(
      this.directory,
      candidateActive,
      () => ({
        name: `${now.toISOString().replaceAll(':', '-')}-${randomUUID()}.jsonl.gz`,
        day: todayUtc,
      }),
      compressed
    );
  }

  private warn(): void {
    if (!this.warned) {
      this.warned = true;
      console.warn('Local telemetry was dropped; product work continues.');
    }
  }
}
