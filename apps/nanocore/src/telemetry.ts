import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { RELEASE_ADAPTER_KINDS } from '@openkit/worker-protocol';
import {
  type Context,
  type Histogram,
  ROOT_CONTEXT,
  type Span,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  AggregationTemporalityPreference,
  OTLPMetricExporter,
} from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  createAllowListAttributesProcessor,
  MeterProvider,
  PeriodicExportingMetricReader,
  type PushMetricExporter,
} from '@opentelemetry/sdk-metrics';
import {
  BatchSpanProcessor,
  SimpleSpanProcessor,
  type SpanExporter,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import type { MiddlewareHandler } from 'hono';
import { matchedRoutes } from 'hono/route';
import { type MainLoopObserver, startMainLoopObserver } from './main-loop-observer.js';
import {
  createLocalTraceExporter,
  type LocalTelemetryBudgetSnapshot,
  type LocalTelemetryExporter,
} from './telemetry-local-exporter.js';

export type { LocalTelemetryBudgetSnapshot } from './telemetry-local-exporter.js';

/** Nested process.telemetry flags describing local configuration only. */
export interface TelemetryConfiguration {
  /** True when private SDK capture is configured; it does not claim destination delivery. */
  readonly enabled: boolean;
  /** True when OTEL_EXPORTER_OTLP_ENDPOINT is an admitted absolute HTTP(S) URL. */
  readonly exportConfigured: boolean;
}

const UNKNOWN_HTTP_ROUTE = 'unknown';
const HTTP_RESPONSE_HANDOFF = 'handoff';
const DEFAULT_SLOW_HTTP_REQUEST_MS = 1_000;
const APP_OPERATION_ROUTE_PREFIX = '/api/app/operations/';
const QUIET_TRANSPORT_LOOP_POST_PATHS = new Set<string>([
  '/api/nanohost/transport/objects/exchange',
  '/worker-control/heartbeat',
  '/worker-control/harness/poll',
]);
const TRACES_PATH = 'v1/traces';
const STAGE_DURATION_METRIC = 'openkit.turn.stage.duration';
const STAGE_DIMENSIONS = [
  'openkit.lifecycle.stage',
  'openkit.outcome.class',
  'openkit.worker.kind',
];
// Milliseconds through the current 25-minute preparation limit, expressed in seconds.
const STAGE_BUCKETS = [
  0, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300, 1500,
];
const RELEASE_WORKER_KINDS = new Set<string>([...RELEASE_ADAPTER_KINDS, 'internal']);
const SERVICE_NAME = 'nanocore';
const MAX_QUEUE_SIZE = 512;
const EXPORT_TIMEOUT_MS = 1_000;
const HEADER_ENV_VARS = [
  'OTEL_EXPORTER_OTLP_HEADERS',
  'OTEL_EXPORTER_OTLP_TRACES_HEADERS',
  'OTEL_EXPORTER_OTLP_METRICS_HEADERS',
] as const;
const INVALID_ENDPOINT_DIAGNOSTIC =
  'Telemetry export is disabled because OTEL_EXPORTER_OTLP_ENDPOINT is not a valid HTTP(S) URL.';
const START_FAILURE_DIAGNOSTIC = 'Telemetry export could not start; product boot continues.';

let activeMainLoopObserver: MainLoopObserver | undefined;
let activeProvider: TracerProvider | null = null;
let activeMeterProvider: MeterProvider | null = null;
let activeLocalExporter: LocalTelemetryExporter | null = null;
let stageDuration: Histogram | null = null;
let activeContextManager: AsyncLocalStorageContextManager | null = null;
const traceContextPropagator = new W3CTraceContextPropagator();

/**
 * Reads live on-disk byte usage and limits for the active built-in local telemetry sink.
 * Returns `null` when local telemetry capture is disabled or unmounted.
 */
export function readLocalTelemetryBudget(now?: Date): LocalTelemetryBudgetSnapshot | null {
  return activeLocalExporter?.readBudget(now) ?? null;
}

/**
 * Resolves nested process.telemetry truth conditions from standard OTEL env vars.
 *
 * @param env Process environment, defaulting to the current process.
 * @returns Local configuration flags that do not claim successful delivery.
 */
export function resolveTelemetryConfiguration(
  env: NodeJS.ProcessEnv = process.env
): TelemetryConfiguration {
  const exportConfigured = isValidOtlpEndpoint(env.OTEL_EXPORTER_OTLP_ENDPOINT);
  const sdkDisabled = env.OTEL_SDK_DISABLED?.trim().toLowerCase() === 'true';
  return {
    exportConfigured,
    enabled: !sdkDisabled,
  };
}

/**
 * Builds the standard traces export URL from a validated OTEL_EXPORTER_OTLP_ENDPOINT base.
 *
 * @param endpoint Admitted absolute HTTP(S) base endpoint without query or fragment.
 * @returns Endpoint with the stock `/v1/traces` suffix.
 */
export function tracesExportUrl(endpoint: string): string {
  return endpoint.endsWith('/') ? `${endpoint}${TRACES_PATH}` : `${endpoint}/${TRACES_PATH}`;
}

/**
 * Starts private SDK capture, independently attaching local and optional external destinations.
 *
 * Only explicit product instrumentation uses this provider. Local I/O is asynchronous and disposable; invalid external settings never disable admitted local capture.
 * @param options Existing boot/log identity, live reserve reader, and optional test exporter.
 * @returns Configuration intent, never successful delivery.
 */
export function startTelemetry(options: {
  bootId: string;
  telemetryDirectory?: string | (() => string | undefined) | undefined;
  readReserveBytes?: () => number;
  serviceVersion?: string | undefined;
  deploymentEnvironment?: 'local' | 'server' | 'test' | undefined;
  env?: NodeJS.ProcessEnv;
  exporter?: SpanExporter;
}): TelemetryConfiguration {
  if (activeProvider) throw new Error('Telemetry is already started.');
  const env = options.env ?? process.env;
  const configuration = resolveTelemetryConfiguration(env);
  const rawEndpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const unsupportedHeader = unsupportedExporterHeaderName(env);
  if (hasPresentEndpoint(rawEndpoint) && !configuration.exportConfigured) {
    console.warn(INVALID_ENDPOINT_DIAGNOSTIC);
  } else if (
    configuration.exportConfigured &&
    unsupportedHeader !== undefined &&
    configuration.enabled
  ) {
    console.warn(`Telemetry export is disabled because ${unsupportedHeader} is unsupported.`);
  }
  if (!configuration.enabled) return configuration;
  activeMainLoopObserver ??= startMainLoopObserver();

  const processors: (SimpleSpanProcessor | BatchSpanProcessor)[] = [];
  const metricExporters: PushMetricExporter[] = [];
  let resolvedTelemetryDirectory: string | undefined;
  if (options.telemetryDirectory && options.readReserveBytes) {
    try {
      resolvedTelemetryDirectory =
        typeof options.telemetryDirectory === 'function'
          ? options.telemetryDirectory()
          : options.telemetryDirectory;
    } catch {
      console.warn('Local telemetry directory could not be resolved; product boot continues.');
    }
  }
  if (resolvedTelemetryDirectory && options.readReserveBytes) {
    const local = createLocalTraceExporter({
      telemetryDirectory: resolvedTelemetryDirectory,
      readReserveBytes: options.readReserveBytes,
      env,
    });
    if (local) {
      activeLocalExporter = local;
      metricExporters.push(local.metrics);
      processors.push(
        options.exporter
          ? new SimpleSpanProcessor({ exporter: local })
          : new BatchSpanProcessor({
              exporter: local,
              maxQueueSize: MAX_QUEUE_SIZE,
              exportTimeoutMillis: EXPORT_TIMEOUT_MS,
            })
      );
    }
  }
  if (
    configuration.exportConfigured &&
    unsupportedHeader === undefined &&
    rawEndpoint !== undefined
  ) {
    try {
      const exporter =
        options.exporter ?? new OTLPTraceExporter({ url: tracesExportUrl(rawEndpoint) });
      processors.push(
        options.exporter
          ? new SimpleSpanProcessor({ exporter })
          : new BatchSpanProcessor({
              exporter: exporter,
              maxQueueSize: MAX_QUEUE_SIZE,
              exportTimeoutMillis: EXPORT_TIMEOUT_MS,
            })
      );
    } catch {
      console.warn(START_FAILURE_DIAGNOSTIC);
    }
    // The injected trace exporter is an in-process test destination, not a network opt-in.
    if (!options.exporter) {
      try {
        metricExporters.push(
          new OTLPMetricExporter({
            url: `${rawEndpoint.replace(/\/$/, '')}/v1/metrics`,
            temporalityPreference: AggregationTemporalityPreference.DELTA,
            timeoutMillis: EXPORT_TIMEOUT_MS,
          })
        );
      } catch {
        console.warn(START_FAILURE_DIAGNOSTIC);
      }
    }
  }
  try {
    const resource = resourceFromAttributes({
      'service.name': SERVICE_NAME,
      'service.instance.id': options.bootId,
      ...(options.serviceVersion ? { 'service.version': options.serviceVersion } : {}),
      ...(options.deploymentEnvironment
        ? { 'deployment.environment.name': options.deploymentEnvironment }
        : {}),
    });
    const provider = new TracerProvider({
      resource,
      spanProcessors: processors,
    });
    activeContextManager = new AsyncLocalStorageContextManager().enable();
    activeProvider = provider;
    try {
      activeMeterProvider = new MeterProvider({
        resource,
        readers: metricExporters.map(
          (exporter) =>
            new PeriodicExportingMetricReader({
              exporter,
              exportTimeoutMillis: EXPORT_TIMEOUT_MS,
            })
        ),
        views: [
          {
            instrumentName: STAGE_DURATION_METRIC,
            attributesProcessors: [createAllowListAttributesProcessor(STAGE_DIMENSIONS)],
          },
        ],
      });
      stageDuration = activeMeterProvider
        .getMeter(SERVICE_NAME)
        .createHistogram(STAGE_DURATION_METRIC, {
          unit: 's',
          description: 'Duration of one observed Worker lifecycle operation.',
          advice: { explicitBucketBoundaries: STAGE_BUCKETS },
        });
    } catch {
      console.warn('Lifecycle metrics could not start; product execution continues.');
    }
  } catch {
    console.warn(START_FAILURE_DIAGNOSTIC);
  }
  return configuration;
}

/**
 * Makes one bounded best-effort flush and clears the installed tracer provider.
 * Exporter failure does not throw.
 */
export async function shutdownTelemetry(): Promise<void> {
  activeMainLoopObserver?.stop();
  activeMainLoopObserver = undefined;
  const provider = activeProvider;
  const meterProvider = activeMeterProvider;
  const contextManager = activeContextManager;
  activeProvider = null;
  activeMeterProvider = null;
  activeLocalExporter = null;
  stageDuration = null;
  activeContextManager = null;
  contextManager?.disable();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (provider || meterProvider) {
      await Promise.race([
        (async () => {
          // Drain metric readers before the trace provider closes their shared local writer.
          try {
            await meterProvider?.shutdown();
          } finally {
            await provider?.shutdown();
          }
        })(),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            console.warn('Telemetry shutdown flush timed out; product shutdown continues.');
            resolve();
          }, EXPORT_TIMEOUT_MS);
        }),
      ]);
    }
  } catch {
    console.warn('Telemetry shutdown flush failed; product shutdown continues.');
  } finally {
    clearTimeout(timer);
  }
}

/** Existing awaited operation families; no admission, human-wait or durable-root lifetime is invented. */
export type LifecycleStage =
  | 'preparation'
  | 'validation'
  | 'materialization'
  | 'session.open.inspect'
  | 'turn.start.delivery'
  | 'native.run'
  | 'collection'
  | 'cleanup.release';

/** Closed diagnostic classifications, never product outcome authority. */
export type LifecycleOutcome =
  | 'success'
  | 'failure'
  | 'cancelled'
  | 'timeout'
  | 'rejected'
  | 'unknown'
  | 'degraded';

/** Known Core ids and one operation classification; this is not an arbitrary attribute map. */
export interface LifecycleStageContext {
  readonly stage: LifecycleStage;
  readonly workerKind: string;
  readonly turnId?: string;
  readonly threadId?: string;
  readonly workspaceId?: string;
  readonly launchId?: string;
  readonly packageSnapshotId?: string;
  /** A rejected delivery wait does not prove native non-receipt or failure. */
  readonly rejectionOutcome?: LifecycleOutcome;
}

/** Admitted Gateway operation names for one outbound model request. */
export type ModelRequestOperation = 'chat' | 'responses';

/** Closed outcome classes for one outbound model request span. */
export type ModelRequestOutcome = 'success' | 'failure' | 'cancelled' | 'timeout';

/** Known Core correlation and routing facts for one model request; never prompts, answers, or secrets. */
export interface ModelRequestTelemetryContext {
  readonly operation: ModelRequestOperation;
  readonly model: string;
  readonly providerId: string;
  readonly providerVendor?: string | undefined;
  readonly streaming: boolean;
  readonly turnId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly capabilityCallId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Normalized non-negative token counts reported by the provider for one model request. */
export interface ModelRequestUsageSnapshot {
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
}

/** Optional usage hook bound to one in-flight model request span; telemetry faults are ignored. */
export interface ModelRequestTelemetryObserver {
  recordUsage(usage: ModelRequestUsageSnapshot): void;
}

const NOOP_MODEL_REQUEST_OBSERVER: ModelRequestTelemetryObserver = {
  recordUsage: () => undefined,
};

interface OpenModelRequestSpan {
  readonly manager: AsyncLocalStorageContextManager;
  readonly spanContext: Context;
  readonly observer: ModelRequestTelemetryObserver;
  readonly finish: (outcome: ModelRequestOutcome) => void;
}

/**
 * Observes one non-streaming outbound model request without replacing its Promise, result, or error.
 *
 * Records only closed metadata, existing correlation IDs, and optional token counts; never prompts,
 * answers, headers, credentials, or provider error text. Telemetry faults never change the answer.
 * @param request Existing routing metadata and correlation IDs.
 * @param operation Original provider call, invoked exactly once.
 * @returns The original operation Promise, including when telemetry capture is disabled.
 */
export function withModelRequestTelemetry<T>(
  request: ModelRequestTelemetryContext,
  operation: (observer: ModelRequestTelemetryObserver) => Promise<T>
): Promise<T> {
  const handle = openModelRequestSpan(request);
  if (!handle) return operation(NOOP_MODEL_REQUEST_OBSERVER);
  const result = invokeInModelRequestSpan(handle, request.signal, operation);
  try {
    void result.then(
      () => handle.finish('success'),
      (error) => handle.finish(classifyModelRequestError(error, request.signal))
    );
  } catch {
    /* A broken observation hook cannot replace the operation Promise. */
  }
  return result;
}

/**
 * Observes one streaming outbound model request until stream completion, error, cancellation, or abort.
 *
 * Ends the span when the reader finishes, fails, cancels, or aborts via signal.
 * Telemetry faults never alter streamed chunks, cancellation propagation, or provider errors.
 * @param request Existing routing metadata and correlation IDs.
 * @param operation Original streaming provider call, invoked exactly once.
 * @returns Stream carrying identical bytes and errors, with span lifecycle attached.
 */
export function withModelRequestStreamTelemetry(
  request: ModelRequestTelemetryContext,
  operation: (observer: ModelRequestTelemetryObserver) => Promise<ReadableStream<Uint8Array>>
): Promise<ReadableStream<Uint8Array>> {
  const handle = openModelRequestSpan(request);
  if (!handle) return operation(NOOP_MODEL_REQUEST_OBSERVER);
  const result = invokeInModelRequestSpan(handle, request.signal, operation);
  return result.then(
    (source) => wrapObservedModelStream(source, handle.finish, request.signal),
    (error) => {
      handle.finish(classifyModelRequestError(error, request.signal));
      throw error;
    }
  );
}

function openModelRequestSpan(
  request: ModelRequestTelemetryContext
): OpenModelRequestSpan | undefined {
  const provider = activeProvider;
  const manager = activeContextManager;
  if (!provider || !manager) return undefined;
  let span: Span;
  let spanContext: Context;
  try {
    const parent = manager.active();
    span = provider.getTracer(SERVICE_NAME).startSpan(
      'llm.model.request',
      {
        kind: SpanKind.CLIENT,
        attributes: {
          'gen_ai.operation.name': request.operation,
          'gen_ai.request.model': request.model,
          'openkit.provider.id': request.providerId,
          ...(request.providerVendor ? { 'gen_ai.provider.name': request.providerVendor } : {}),
          'openkit.model.streaming': request.streaming,
          'openkit.reporting.owner': 'core',
          ...(request.turnId ? { 'openkit.turn.id': request.turnId } : {}),
          ...(request.threadId ? { 'openkit.thread.id': request.threadId } : {}),
          ...(request.workspaceId ? { 'openkit.workspace.id': request.workspaceId } : {}),
          ...(request.capabilityCallId
            ? { 'openkit.capability_call.id': request.capabilityCallId }
            : {}),
        },
      },
      parent
    );
    spanContext = trace.setSpan(parent, span);
  } catch {
    return undefined;
  }
  let ended = false;
  const observer: ModelRequestTelemetryObserver = {
    recordUsage(usage: ModelRequestUsageSnapshot): void {
      if (ended) return;
      try {
        if (isSafeNonNegativeInteger(usage.inputTokens)) {
          span.setAttribute('gen_ai.usage.input_tokens', usage.inputTokens);
        }
        if (isSafeNonNegativeInteger(usage.outputTokens)) {
          span.setAttribute('gen_ai.usage.output_tokens', usage.outputTokens);
        }
      } catch {
        /* Telemetry faults never alter provider usage callbacks. */
      }
    },
  };
  const finish = (outcome: ModelRequestOutcome): void => {
    if (ended) return;
    ended = true;
    try {
      span.setAttribute('openkit.outcome.class', outcome);
      span.setStatus({
        code:
          outcome === 'success'
            ? SpanStatusCode.OK
            : outcome === 'failure' || outcome === 'timeout'
              ? SpanStatusCode.ERROR
              : SpanStatusCode.UNSET,
      });
    } catch {
      /* Diagnostics cannot change product settlement. */
    }
    try {
      span.end();
    } catch {
      /* Diagnostics cannot change product settlement. */
    }
  };
  return { manager, spanContext, observer, finish };
}

function invokeInModelRequestSpan<T>(
  handle: OpenModelRequestSpan,
  signal: AbortSignal | undefined,
  operation: (observer: ModelRequestTelemetryObserver) => Promise<T>
): Promise<T> {
  let invoked = false;
  let operationThrew = false;
  let operationError: unknown;
  let result: Promise<T> | undefined;
  const invoke = (): void => {
    if (invoked) return;
    invoked = true;
    try {
      result = operation(handle.observer);
    } catch (error) {
      operationThrew = true;
      operationError = error;
    }
  };
  try {
    handle.manager.with(handle.spanContext, invoke);
  } catch {
    /* Context failure before or after the callback cannot replace its result. */
  }
  if (!invoked) invoke();
  if (operationThrew) {
    handle.finish(classifyModelRequestError(operationError, signal));
    throw operationError;
  }
  return result!;
}

function wrapObservedModelStream(
  source: ReadableStream<Uint8Array>,
  finishSpan: (outcome: ModelRequestOutcome) => void,
  signal: AbortSignal | undefined
): ReadableStream<Uint8Array> {
  let spanClosed = false;
  let streamCancelled = false;
  let onAbort: (() => void) | undefined;
  const finish = (outcome: ModelRequestOutcome): void => {
    if (spanClosed) return;
    spanClosed = true;
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
      onAbort = undefined;
    }
    finishSpan(outcome);
  };
  try {
    if (signal) {
      if (signal.aborted) {
        finish(classifyAbortSignal(signal));
      } else {
        onAbort = () => finish(classifyAbortSignal(signal));
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    let sourceReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    return new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            sourceReader ??= source.getReader();
            const chunk = await sourceReader.read();
            if (streamCancelled) return;
            if (chunk.done) {
              finish('success');
              controller.close();
              return;
            }
            controller.enqueue(chunk.value);
          } catch (error) {
            finish(classifyModelRequestError(error, signal));
            if (!streamCancelled) throw error;
          }
        },
        cancel(reason) {
          streamCancelled = true;
          finish(signal?.aborted ? classifyAbortSignal(signal) : 'cancelled');
          return sourceReader ? sourceReader.cancel(reason) : source.cancel(reason);
        },
      },
      { highWaterMark: 0 }
    );
  } catch {
    finish('failure');
    return source;
  }
}

function classifyAbortSignal(signal: AbortSignal): 'cancelled' | 'timeout' {
  const reason = signal.reason;
  if (reason && typeof reason === 'object' && 'name' in reason && reason.name === 'TimeoutError') {
    return 'timeout';
  }
  return 'cancelled';
}

function classifyModelRequestError(
  error: unknown,
  signal: AbortSignal | undefined
): Exclude<ModelRequestOutcome, 'success'> {
  if (signal?.aborted) return classifyAbortSignal(signal);
  if (error && typeof error === 'object') {
    const record = error as { name?: unknown; code?: unknown };
    if (
      record.name === 'TimeoutError' ||
      record.code === 'ETIMEDOUT' ||
      record.code === 'UND_ERR_HEADERS_TIMEOUT' ||
      record.code === 'UND_ERR_BODY_TIMEOUT'
    ) {
      return 'timeout';
    }
    if (record.name === 'AbortError') return 'cancelled';
  }
  return 'failure';
}

function isSafeNonNegativeInteger(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Observes one awaited invocation without replacing its Promise, result, error or controls.
 *
 * The private active/captured context contains this span until the invocation settles. Trusted callers can attach admitted observations before settlement; ended spans are never reopened. SDK/setup/classifier/recording failures cannot suppress or retry the operation. No error content is recorded.
 * @param stage Existing operation family and known correlation, not a generated execution identity.
 * @param operation Original call, invoked exactly once.
 * @param classify Classifies returned facts; fulfillment alone need not mean success.
 * @returns The original operation Promise, including when SDK capture is disabled.
 */
export function withLifecycleStageTelemetry<T>(
  stage: LifecycleStageContext,
  operation: () => Promise<T>,
  classify?: (result: T) => LifecycleOutcome
): Promise<T> {
  const provider = activeProvider;
  const manager = activeContextManager;
  if (!provider || !manager) return operation();
  let span: Span;
  let spanContext: Context;
  let started: bigint;
  const histogram = stageDuration;
  const workerKind = RELEASE_WORKER_KINDS.has(stage.workerKind) ? stage.workerKind : 'unknown';
  try {
    const parent = manager.active();
    started = process.hrtime.bigint();
    span = provider.getTracer(SERVICE_NAME).startSpan(
      `worker.${stage.stage}`,
      {
        attributes: {
          'openkit.lifecycle.stage': stage.stage,
          'openkit.reporting.owner': 'core',
          'openkit.stage.reached': true,
          'openkit.worker.kind': workerKind,
          ...(stage.turnId ? { 'openkit.turn.id': stage.turnId } : {}),
          ...(stage.threadId ? { 'openkit.thread.id': stage.threadId } : {}),
          ...(stage.workspaceId ? { 'openkit.workspace.id': stage.workspaceId } : {}),
          ...(stage.launchId ? { 'openkit.launch.id': stage.launchId } : {}),
          ...(stage.packageSnapshotId
            ? { 'openkit.package.snapshot.id': stage.packageSnapshotId }
            : {}),
        },
      },
      parent
    );
    spanContext = trace.setSpan(parent, span);
  } catch {
    return operation();
  }
  let ended = false;
  const finish = (outcome: LifecycleOutcome): void => {
    if (ended) return;
    ended = true;
    let duration: number | undefined;
    try {
      duration = Number(process.hrtime.bigint() - started) / 1e9;
    } catch {
      /* No guessed duration. */
    }
    try {
      span.setAttribute('openkit.outcome.class', outcome);
      span.setAttribute('openkit.lifecycle.status', 'ended');
      span.setStatus({
        code:
          outcome === 'success'
            ? SpanStatusCode.OK
            : outcome === 'failure' || outcome === 'rejected' || outcome === 'timeout'
              ? SpanStatusCode.ERROR
              : SpanStatusCode.UNSET,
      });
    } catch {
      /* Diagnostics cannot change product settlement. */
    }
    try {
      span.end();
    } catch {
      /* Diagnostics cannot change product settlement. */
    }
    try {
      if (duration !== undefined && Number.isFinite(duration) && duration >= 0)
        histogram?.record(duration, {
          'openkit.lifecycle.stage': stage.stage,
          'openkit.outcome.class': outcome,
          'openkit.worker.kind': workerKind,
        });
    } catch {
      /* Diagnostics cannot change product settlement. */
    }
  };
  let invoked = false;
  let operationThrew = false;
  let operationError: unknown;
  let result: Promise<T> | undefined;
  const invoke = (): void => {
    if (invoked) return;
    invoked = true;
    try {
      result = operation();
    } catch (error) {
      operationThrew = true;
      operationError = error;
    }
  };
  try {
    manager.with(spanContext, invoke);
  } catch {
    /* Context failure before or after the callback cannot replace its result. */
  }
  if (!invoked) invoke();
  if (operationThrew) {
    finish(stage.rejectionOutcome ?? 'failure');
    throw operationError;
  }
  try {
    void result!.then(
      (value) => {
        let outcome: LifecycleOutcome = 'unknown';
        try {
          outcome = classify ? classify(value) : 'success';
        } catch {
          /* Unknown is truthful. */
        }
        finish(outcome);
      },
      () => finish(stage.rejectionOutcome ?? 'failure')
    );
  } catch {
    /* A broken observation hook cannot replace the operation Promise. */
  }
  return result!;
}

/** Options for HTTP telemetry classification and deterministic slow-threshold testing. */
export interface HttpTelemetryMiddlewareOptions {
  /** Minimum elapsed duration in milliseconds for recording an otherwise quiet request (default 1000). */
  readonly slowRequestMs?: number | undefined;
  /** Optional monotonic millisecond clock override for deterministic tests. */
  readonly nowMs?: (() => number) | undefined;
}

/**
 * Records bounded HTTP-boundary spans and correlated handoff lines while suppressing fast
 * successful reads and transport-loop calls.
 *
 * Product handlers run at most once and preserve their exact returned Response or thrown error across
 * context-manager and span/log observer faults. No URL, query, body, header, or error content is recorded.
 *
 * @param options Optional slow-request threshold and clock override.
 * @returns Hono middleware that classifies and ends the span at response handoff.
 */
export function createHttpTelemetryMiddleware(
  options?: HttpTelemetryMiddlewareOptions
): MiddlewareHandler {
  const slowRequestMs =
    options?.slowRequestMs !== undefined &&
    Number.isFinite(options.slowRequestMs) &&
    options.slowRequestMs >= 0
      ? options.slowRequestMs
      : DEFAULT_SLOW_HTTP_REQUEST_MS;
  const nowMs = options?.nowMs ?? defaultMonotonicEpochMs;

  return async (c, next) => {
    const method = c.req.method;
    const path = c.req.path;
    // The connection program address has no request log, including when tracing is on.
    if (method === 'POST' && path === '/api/channels/program') return next();

    const quietRoute = isQuietHttpTelemetryRoute(method, path);
    const startedAtMs = safeNowMs(nowMs);
    const manager = activeContextManager;

    let upfrontSpan: Span | undefined;
    if (!quietRoute && activeProvider) {
      try {
        upfrontSpan = activeProvider.getTracer(SERVICE_NAME).startSpan(
          'http.server.request',
          {
            kind: SpanKind.SERVER,
            ...(startedAtMs !== undefined ? { startTime: startedAtMs } : {}),
            attributes: {
              'http.request.method': method,
            },
          },
          ROOT_CONTEXT
        );
      } catch {
        upfrontSpan = undefined;
      }
    }

    let requestContext = ROOT_CONTEXT;
    if (upfrontSpan) {
      try {
        requestContext = trace.setSpan(ROOT_CONTEXT, upfrontSpan);
      } catch {
        requestContext = ROOT_CONTEXT;
      }
    }

    let handlerInvoked = false;
    const invokeNextOnce = (): Promise<void> => {
      if (handlerInvoked) return Promise.resolve();
      handlerInvoked = true;
      return next();
    };

    let handlerError: { readonly thrown: unknown } | undefined;
    try {
      if (manager) {
        await runWithContextSafely(manager, requestContext, invokeNextOnce);
      } else {
        await invokeNextOnce();
      }
    } catch (error) {
      handlerError = { thrown: error };
    }

    const endedAtMs = safeNowMs(nowMs);
    const fastCompleted =
      startedAtMs !== undefined &&
      endedAtMs !== undefined &&
      Math.max(0, endedAtMs - startedAtMs) < slowRequestMs;
    const rawStatus = typeof c.res?.status === 'number' ? c.res.status : undefined;
    const status =
      handlerError !== undefined
        ? rawStatus !== undefined && rawStatus >= 400
          ? rawStatus
          : 500
        : (rawStatus ?? 200);
    const shouldRecord =
      !quietRoute || handlerError !== undefined || status >= 400 || !fastCompleted;

    if (shouldRecord) {
      observeHttpSettlementSafely({
        context: c,
        method,
        status,
        upfrontSpan,
        startedAtMs,
        endedAtMs,
      });
    }

    if (handlerError !== undefined) {
      throw handlerError.thrown;
    }
  };
}

/** Closed outcome classes for one Worker queue-wait span. */
export type QueueWaitOutcome = 'success' | 'cancelled' | 'rejected' | 'failure' | 'unknown';

/** Known Core correlation facts for one queued Worker Turn; never prompts, inputs, or secrets. */
export interface QueueWaitTelemetryContext {
  readonly turnId: string;
  readonly threadId?: string | undefined;
  readonly workspaceId?: string | undefined;
}

/**
 * Private handle for one queued Worker Turn's dispatch context and `worker.queue.wait` span.
 *
 * `runInDispatchContext` runs the Turn's runner work under the `worker.turn.dispatch` context
 * captured at enqueue. `finish` ends the queue-wait span at most once. Telemetry faults never
 * alter dispatch execution, returned values, or thrown errors.
 */
export interface QueueWaitTelemetryHandle {
  runInDispatchContext<T>(dispatch: () => T): T;
  finish(outcome: QueueWaitOutcome): void;
}

const NOOP_QUEUE_WAIT_HANDLE: QueueWaitTelemetryHandle = {
  runInDispatchContext: (dispatch) => dispatch(),
  finish: () => undefined,
};

function runWithContextSafely<T>(
  manager: AsyncLocalStorageContextManager,
  context: Context,
  dispatch: () => T,
  onFinally?: () => void
): T {
  let outcome:
    | { readonly kind: 'return'; readonly value: T }
    | { readonly kind: 'throw'; readonly error: unknown }
    | undefined;
  try {
    manager.with(context, () => {
      // The invocation settles inside the callback, before any frame exit path can interfere.
      try {
        const value = dispatch();
        outcome = { kind: 'return', value };
        return value;
      } catch (error) {
        outcome = { kind: 'throw', error };
        throw error;
      }
    });
  } catch {
    // A frame failure is telemetry damage only. When it follows the invocation, the invocation's
    // own outcome below still decides; a frame error can never replace the result or mask the
    // dispatch exception. When it precedes the invocation, dispatch runs once after the frame.
  } finally {
    if (onFinally) {
      try {
        onFinally();
      } catch {
        // A telemetry completion failure can never replace the dispatch result or mask its error.
      }
    }
  }
  if (outcome === undefined) {
    // The broken frame never reached the invocation; dispatch still runs exactly once.
    return dispatch();
  }
  if (outcome.kind === 'throw') throw outcome.error;
  return outcome.value;
}

/**
 * Starts one Turn's dispatch context and `worker.queue.wait` span when the Turn enters the runner
 * queue, before waiting for earlier queued work, an agent-work pause, or a free Host place.
 *
 * `worker.turn.dispatch` ends immediately so it stays the first span of the Turn and parent of
 * both `worker.queue.wait` and later lifecycle stages. `worker.queue.wait` records only closed
 * metadata and existing correlation IDs and stays outside the closed eight-stage histogram.
 * @param queueContext Existing admitted Turn correlation IDs, never minted for telemetry.
 * @returns Handle that runs dispatch in the captured context and ends the wait span once.
 */
export function startTurnQueueWaitTelemetry(
  queueContext: QueueWaitTelemetryContext
): QueueWaitTelemetryHandle {
  const provider = activeProvider;
  const manager = activeContextManager;
  if (!provider || !manager) return NOOP_QUEUE_WAIT_HANDLE;
  let dispatchContext: Context;
  try {
    const tracer = provider.getTracer(SERVICE_NAME);
    const parent = manager.active();
    const dispatchSpan = tracer.startSpan(
      'worker.turn.dispatch',
      {
        attributes: { 'openkit.turn.id': queueContext.turnId },
      },
      parent
    );
    dispatchContext = trace.setSpan(parent, dispatchSpan);
    try {
      dispatchSpan.end();
    } catch {
      /* Diagnostics cannot change enqueue settlement. */
    }
  } catch {
    return NOOP_QUEUE_WAIT_HANDLE;
  }
  let waitSpan: Span | undefined;
  try {
    waitSpan = provider.getTracer(SERVICE_NAME).startSpan(
      'worker.queue.wait',
      {
        attributes: {
          'openkit.turn.id': queueContext.turnId,
          'openkit.reporting.owner': 'core',
          ...(queueContext.threadId ? { 'openkit.thread.id': queueContext.threadId } : {}),
          ...(queueContext.workspaceId ? { 'openkit.workspace.id': queueContext.workspaceId } : {}),
        },
      },
      dispatchContext
    );
  } catch {
    waitSpan = undefined;
  }
  let ended = false;
  return {
    runInDispatchContext: <T>(dispatch: () => T): T =>
      runWithContextSafely(manager, dispatchContext, dispatch),
    finish(outcome: QueueWaitOutcome): void {
      if (ended || !waitSpan) return;
      ended = true;
      try {
        waitSpan.setAttribute('openkit.outcome.class', outcome);
        waitSpan.setStatus({
          code:
            outcome === 'success'
              ? SpanStatusCode.OK
              : outcome === 'failure' || outcome === 'rejected'
                ? SpanStatusCode.ERROR
                : SpanStatusCode.UNSET,
        });
      } catch {
        /* Diagnostics cannot change product settlement. */
      }
      try {
        waitSpan.end();
      } catch {
        /* Diagnostics cannot change product settlement. */
      }
    },
  };
}

/** Returns only the current private initiating context, without consulting global instrumentation. */
export function captureTelemetryContext(): Context | undefined {
  return activeProvider ? activeContextManager?.active() : undefined;
}

/**
 * Injects admitted stock W3C context into command response headers, outside command identity.
 * @param initiatingContext Context captured when the process-local effect was enqueued.
 * @param headers Native response header carrier; command bytes are never changed.
 */
export function injectTelemetryContext(
  initiatingContext: Context | undefined,
  headers: Record<string, string>
): void {
  if (!activeProvider || !initiatingContext) return;
  traceContextPropagator.inject(initiatingContext, headers, {
    set: (carrier, name, value) => {
      carrier[name] = value;
    },
  });
}

/**
 * Records one short accepted-result boundary using only the returned host context.
 * Invoke after ordinary first settlement; refused/deferred results and duplicate delivery do not emit spans.
 * @param headers Existing native result request headers; no header becomes a span attribute.
 */
export function recordNanoHostEffectAcceptance(headers: Headers | undefined): void {
  if (!activeProvider) return;
  try {
    const parent = headers
      ? traceContextPropagator.extract(ROOT_CONTEXT, headers, {
          keys: (carrier) => [...carrier.keys()],
          get: (carrier, name) => carrier.get(name) ?? undefined,
        })
      : ROOT_CONTEXT;
    activeProvider.getTracer(SERVICE_NAME).startSpan('nanohost.effect.accept', {}, parent).end();
  } catch {
    // Optional telemetry cannot change an already accepted product result.
  }
}

/** Returns the first nonempty unsupported exporter-header env var name. */
function unsupportedExporterHeaderName(env: NodeJS.ProcessEnv): string | undefined {
  return HEADER_ENV_VARS.find((name) => hasPresentEndpoint(env[name]));
}

/** Returns whether an env value is present for endpoint validation. */
function hasPresentEndpoint(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Returns whether one endpoint is an admitted absolute HTTP(S) URL. */
function isValidOtlpEndpoint(value: string | undefined): boolean {
  if (!hasPresentEndpoint(value) || value === undefined) {
    return false;
  }

  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.hostname.length > 0 &&
      url.username === '' &&
      url.password === '' &&
      url.search === '' &&
      url.hash === ''
    );
  } catch {
    return false;
  }
}

function defaultMonotonicEpochMs(): number {
  return performance.timeOrigin + performance.now();
}

function safeNowMs(nowMs: () => number): number | undefined {
  try {
    const value = nowMs();
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isQuietHttpTelemetryRoute(method: string, path: string): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }
  if (method !== 'POST') {
    return false;
  }
  if (QUIET_TRANSPORT_LOOP_POST_PATHS.has(path)) {
    return true;
  }
  if (path.startsWith(APP_OPERATION_ROUTE_PREFIX)) {
    const id = path.slice(APP_OPERATION_ROUTE_PREFIX.length);
    return (
      Object.hasOwn(OPERATION_DEFINITIONS, id) &&
      OPERATION_DEFINITIONS[id as keyof typeof OPERATION_DEFINITIONS].mutating === false
    );
  }
  return false;
}

/** Ends the HTTP span at response handoff and emits one product-safe correlated diagnostic without escaping faults. */
function observeHttpSettlementSafely(input: {
  readonly context: Parameters<MiddlewareHandler>[0];
  readonly method: string;
  readonly status: number;
  readonly upfrontSpan: Span | undefined;
  readonly startedAtMs: number | undefined;
  readonly endedAtMs: number | undefined;
}): void {
  let span = input.upfrontSpan;
  if (!span && activeProvider) {
    try {
      span = activeProvider.getTracer(SERVICE_NAME).startSpan(
        'http.server.request',
        {
          kind: SpanKind.SERVER,
          ...(input.startedAtMs !== undefined ? { startTime: input.startedAtMs } : {}),
          attributes: {
            'http.request.method': input.method,
          },
        },
        ROOT_CONTEXT
      );
    } catch {
      span = undefined;
    }
  }
  if (!span) return;

  let route = UNKNOWN_HTTP_ROUTE;
  try {
    route = matchedRouteTemplate(matchedRoutes(input.context));
  } catch {
    route = UNKNOWN_HTTP_ROUTE;
  }

  try {
    span.setAttribute('http.route', route);
    span.setAttribute('http.response.status_code', input.status);
    span.setAttribute('openkit.http.response_phase', HTTP_RESPONSE_HANDOFF);
  } catch {
    // Attribute faults never suppress span closure or replace handler settlement.
  }

  try {
    if (span.isRecording()) {
      const { traceId } = span.spanContext();
      console.info(
        `nanocore http.server.request method=${input.method} route=${route} status=${input.status} phase=${HTTP_RESPONSE_HANDOFF} trace_id=${traceId}`
      );
    }
  } catch {
    // Console faults never suppress span closure or replace handler settlement.
  }

  try {
    if (input.endedAtMs !== undefined) {
      span.end(input.endedAtMs);
    } else {
      span.end();
    }
  } catch {
    // Span end faults never replace handler settlement.
  }
}

/** Returns the last concrete matched route template, or the fixed unknown label. */
function matchedRouteTemplate(matchedRoutes: readonly { path: string }[]): string {
  const templates = matchedRoutes
    .map((route) => route.path)
    .filter((path) => path.length > 0 && !path.endsWith('/*'));
  return templates.at(-1) ?? UNKNOWN_HTTP_ROUTE;
}
