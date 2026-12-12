import {
  type CapabilityAuditLineage,
  type GatewayCallLedgerBinding,
  recordUsage,
} from '../capability/usage-ledger.js';
import type { ResolvedLLMProviderConfig } from '../providers/llm-config.js';

/**
 * Gateway endpoint family used for usage aggregation.
 */
export type GatewayUsageEndpoint = 'chat_completions' | 'responses' | 'quick_chat' | 'decision';

/**
 * One usage aggregation input.
 */
export interface GatewayUsageRecordInput {
  /** Provider that served the request. */
  readonly provider: ResolvedLLMProviderConfig;
  /** Model requested by the client. */
  readonly model: string;
  /** Gateway endpoint family that handled the request. */
  readonly endpoint: GatewayUsageEndpoint;
  /** Provider-native usage payload. */
  readonly usage?: unknown;
  /** Optional side-effect observer for each adapter-reported usage payload. */
  readonly onUsage?: (usage: unknown) => void | Promise<void>;
}

/**
 * Aggregated gateway usage summary returned through diagnostics.
 */
export interface GatewayUsageSummary {
  /** Provider id used for routing. */
  readonly providerId: string;
  /** Model requested by the client. */
  readonly model: string;
  /** Gateway endpoint family that handled the request. */
  readonly endpoint: GatewayUsageEndpoint;
  /** Number of responses observed for this bucket. */
  readonly requestCount: number;
  /** Input tokens including cache reads and writes, each counted once. */
  readonly inputTokens: number;
  /** Total output or completion tokens observed for this bucket. */
  readonly completionTokens: number;
  /** Total tokens observed for this bucket. */
  readonly totalTokens: number;
  /** Total cache-read tokens observed for this bucket when reported by the provider. */
  readonly cacheReadTokens?: number;
  /** Total cache-write tokens observed for this bucket when reported by the provider. */
  readonly cacheWriteTokens?: number;
  /** ISO timestamp for the latest observation. */
  readonly lastObservedAt: string;
}

/**
 * Gateway usage diagnostics payload.
 */
export interface GatewayUsageSnapshot {
  /** Aggregated usage summaries. */
  readonly summaries: GatewayUsageSummary[];
}

/**
 * Construction options for GatewayUsageTracker.
 */
export interface GatewayUsageTrackerOptions {
  /** Clock used for deterministic tests. */
  readonly now?: () => Date;
}

/**
 * Process-local usage tracker for Gateway diagnostics.
 */
export class GatewayUsageTracker {
  private readonly buckets = new Map<string, MutableGatewayUsageSummary>();
  private readonly now: () => Date;

  /**
   * Creates one usage tracker.
   *
   * @param options Tracker dependencies and deterministic test hooks.
   */
  public constructor(options: GatewayUsageTrackerOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Records one provider usage payload.
   *
   * @param input Usage payload and routing metadata.
   */
  public recordUsage(input: GatewayUsageRecordInput): void | Promise<void> {
    const parsed = publicGatewayUsage(input.usage);
    const key = usageBucketKey(input);
    const existing = this.buckets.get(key);
    const next: MutableGatewayUsageSummary = existing ?? {
      completionTokens: 0,
      endpoint: input.endpoint,
      inputTokens: 0,
      lastObservedAt: this.now().toISOString(),
      model: input.model,
      providerId: input.provider.id,
      requestCount: 0,
      totalTokens: 0,
    };

    if (parsed.cacheReadTokens !== undefined) {
      next.cacheReadTokens = (next.cacheReadTokens ?? 0) + parsed.cacheReadTokens;
    }
    if (parsed.cacheWriteTokens !== undefined) {
      next.cacheWriteTokens = (next.cacheWriteTokens ?? 0) + parsed.cacheWriteTokens;
    }
    next.completionTokens += parsed.completionTokens;
    next.inputTokens += parsed.inputTokens;
    next.totalTokens += parsed.totalTokens;
    next.requestCount += 1;
    next.lastObservedAt = this.now().toISOString();

    this.buckets.set(key, next);
    if (input.usage !== undefined) {
      return input.onUsage?.(input.usage);
    }
  }

  /**
   * Observes SSE usage payloads while preserving the original stream bytes.
   *
   * @param stream Provider SSE stream.
   * @param input Routing metadata for usage aggregation.
   * @returns Stream with the original event bytes and native cancellation propagation.
   */
  public observeSseUsage(
    stream: ReadableStream<Uint8Array>,
    input: Omit<GatewayUsageRecordInput, 'usage'>
  ): ReadableStream<Uint8Array> {
    const decoder = new TextDecoder();
    let buffer = '';
    const reader = stream.getReader();
    let cancelled = false;
    let readerReleased = false;

    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        try {
          const result = await reader.read();

          if (result.done) {
            if (!cancelled && buffer.trim()) {
              await this.recordSseEventUsage(buffer, input);
            }
            if (!readerReleased) {
              readerReleased = true;
              reader.releaseLock();
            }
            if (!cancelled) {
              controller.close();
            }
            return;
          }

          buffer += decoder.decode(result.value, { stream: true });
          const events = buffer.split('\n\n');
          buffer = events.pop() ?? '';

          for (const event of events) {
            await this.recordSseEventUsage(event, input);
          }

          controller.enqueue(result.value);
        } catch (error) {
          if (!readerReleased) {
            readerReleased = true;
            reader.releaseLock();
          }
          if (!cancelled) {
            controller.error(error);
          }
        }
      },
      cancel: async (reason) => {
        cancelled = true;
        try {
          await reader.cancel(reason);
        } finally {
          if (!readerReleased) {
            readerReleased = true;
            reader.releaseLock();
          }
        }
      },
    });
  }

  /**
   * Returns current usage summaries.
   *
   * @returns Diagnostics usage snapshot.
   */
  public snapshot(): GatewayUsageSnapshot {
    return {
      summaries: [...this.buckets.values()].map((bucket) => ({
        ...(bucket.cacheReadTokens === undefined
          ? {}
          : { cacheReadTokens: bucket.cacheReadTokens }),
        ...(bucket.cacheWriteTokens === undefined
          ? {}
          : { cacheWriteTokens: bucket.cacheWriteTokens }),
        completionTokens: bucket.completionTokens,
        endpoint: bucket.endpoint,
        inputTokens: bucket.inputTokens,
        lastObservedAt: bucket.lastObservedAt,
        model: bucket.model,
        providerId: bucket.providerId,
        requestCount: bucket.requestCount,
        totalTokens: bucket.totalTokens,
      })),
    };
  }

  private recordSseEventUsage(
    event: string,
    input: Omit<GatewayUsageRecordInput, 'usage'>
  ): void | Promise<void> {
    const usage = usageFromSseEvent(event);

    if (usage) {
      return this.recordUsage({ ...input, usage });
    }
  }
}

interface MutableGatewayUsageSummary {
  providerId: string;
  model: string;
  endpoint: GatewayUsageEndpoint;
  requestCount: number;
  inputTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  lastObservedAt: string;
}

interface ParsedUsage {
  inputTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costEstimateUsd?: number;
}

/**
 * Converts provider-native usage payloads into normalized token counts.
 *
 * @param usage Provider usage payload.
 * @returns Normalized usage counts.
 */
export function parseUsage(usage: unknown): ParsedUsage {
  const record = readRecord(usage);
  const cost = readRecord(record.cost);
  const promptDetails = readRecord(record.prompt_tokens_details);
  const inputDetails = readRecord(record.input_tokens_details);
  const cacheReadTokens =
    readNumber(record.cacheRead) ??
    readNumber(record.cache_read) ??
    readNumber(promptDetails.cached_tokens) ??
    readNumber(inputDetails.cached_tokens) ??
    readNumber(record.cached_tokens);
  const cacheWriteTokens =
    readNumber(record.cacheWrite) ??
    readNumber(record.cache_write) ??
    readNumber(inputDetails.cache_write_tokens);
  const costEstimateUsd = readNumber(cost.total);

  return {
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(costEstimateUsd === undefined ? {} : { costEstimateUsd }),
    completionTokens:
      readNumber(record.output) ??
      readNumber(record.completion_tokens) ??
      readNumber(record.output_tokens) ??
      0,
    inputTokens:
      readNumber(record.input) ??
      readNumber(record.prompt_tokens) ??
      readNumber(record.input_tokens) ??
      0,
    totalTokens: readNumber(record.totalTokens) ?? readNumber(record.total_tokens) ?? 0,
  };
}

/** pi-ai reports disjoint counters. OpenAI prompt and input tokens already include cache. */
export function publicGatewayUsage(usage: unknown): ParsedUsage {
  const parsed = parseUsage(usage);
  if (readNumber(readRecord(usage).input) === undefined) return parsed;

  const inputTokens =
    parsed.inputTokens + (parsed.cacheReadTokens ?? 0) + (parsed.cacheWriteTokens ?? 0);
  return { ...parsed, inputTokens, totalTokens: inputTokens + parsed.completionTokens };
}

function usageBucketKey(input: GatewayUsageRecordInput): string {
  return [input.provider.id, input.model, input.endpoint].join('\0');
}

function usageFromSseEvent(event: string): unknown {
  const payload = dataPayloadFromSseEvent(event);

  if (!payload || payload === '[DONE]') {
    return null;
  }

  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    const response = readRecord(parsed.response);

    return parsed.usage ?? response.usage ?? null;
  } catch {
    return null;
  }
}

function dataPayloadFromSseEvent(event: string): string | null {
  const line = event
    .split('\n')
    .map((item) => item.trim())
    .find((item) => item.startsWith('data:'));

  return line ? line.slice('data:'.length).trim() : null;
}

function readRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Retains internal reported consumption; a successful unmetered call keeps its existing observed-request measurement. */
export async function recordInternalLlmGatewayUsage(
  input: GatewayCallLedgerBinding & {
    /** Trusted command lineage for audit if usage recording fails; never a call start key. */
    readonly auditLineage?: CapabilityAuditLineage;
    readonly logicalModelId: string;
    readonly providerId: string;
    /** Actual selected native model; omitted only when the measurement has no such evidence. */
    readonly providerModel?: string | null;
    readonly usage?: unknown;
    readonly succeeded: boolean;
  }
): Promise<string[]> {
  const parsed = parseUsage(input.usage);
  const records = [
    {
      quantity: parsed.inputTokens,
      source: 'llm-gateway-adapter-reported:input',
      unit: 'tokens' as const,
    },
    {
      quantity: parsed.completionTokens,
      source: 'llm-gateway-adapter-reported:output',
      unit: 'tokens' as const,
    },
    {
      quantity: parsed.cacheReadTokens,
      source: 'llm-gateway-adapter-reported:cache_read',
      unit: 'tokens' as const,
    },
    {
      quantity: parsed.cacheWriteTokens,
      source: 'llm-gateway-adapter-reported:cache_write',
      unit: 'tokens' as const,
    },
    {
      quantity:
        parsed.inputTokens ||
        parsed.completionTokens ||
        (parsed.cacheReadTokens ?? 0) ||
        (parsed.cacheWriteTokens ?? 0)
          ? 0
          : parsed.totalTokens,
      source: 'llm-gateway-adapter-reported:total',
      unit: 'tokens' as const,
    },
    {
      quantity: parsed.costEstimateUsd,
      source: 'llm-gateway-adapter-reported:cost_estimate',
      unit: 'usd' as const,
    },
  ].flatMap((record) =>
    record.quantity !== undefined &&
    (record.quantity > 0 ||
      record.source === 'llm-gateway-adapter-reported:cache_read' ||
      record.source === 'llm-gateway-adapter-reported:cache_write')
      ? [
          {
            category: 'llm' as const,
            modelId: input.logicalModelId,
            providerRef: input.providerId,
            providerModel: input.providerModel ?? null,
            quantity: record.quantity,
            source: record.source,
            unit: record.unit,
          },
        ]
      : []
  );
  if (records.length) return recordUsage({ ...input, records });
  if (!input.succeeded) return [];
  return recordUsage({
    ...input,
    records: [
      {
        category: 'llm',
        modelId: input.logicalModelId,
        providerRef: input.providerId,
        providerModel: input.providerModel ?? null,
        quantity: 1,
        source: 'gateway-observed',
        unit: 'requests',
      },
    ],
  });
}
