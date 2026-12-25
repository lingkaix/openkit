import { randomUUID } from 'node:crypto';
import type { SubscriptionProviderId } from '@openkit/config-schema';
import { canonicalJsonText } from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import type { ResolvedLLMProviderConfig } from '../providers/llm-config.js';
import type {
  OpenAICompatibleChatCompletionRequest,
  OpenAICompatibleResponsesRequest,
} from './openai-compatible-client.js';

/**
 * OpenAI-compatible text generation request shape that accepts prompt cache fields.
 */
export type OpenAICompatiblePromptCacheRequest =
  | OpenAICompatibleChatCompletionRequest
  | OpenAICompatibleResponsesRequest;

/**
 * Stable OpenKit scope values that can improve prompt-cache routing without exposing raw prompts.
 */
export interface PromptCacheKeyScope {
  /** Workspace that owns the request, when known. */
  readonly workspaceId?: string;
  /** Thread that owns the request, when known. */
  readonly threadId?: string;
  /** AgentSession that owns the request, when known. */
  readonly launchId?: string;
  /** Client or app session that owns the request, when known. */
  readonly sessionId?: string;
}

/**
 * Construction options for PromptCacheKeyResolver.
 */
export interface PromptCacheKeyResolverOptions {
  /** Random id source used for request-scoped fallback keys. */
  readonly randomId?: () => string;
}

/** Default cross-Turn upstream prompt-cache stickiness window (5 minutes). */
export const DEFAULT_PROMPT_CACHE_WINDOW_MS = 5 * 60_000;
/** Extended cross-Turn prompt-cache stickiness window (1 hour) for providers with 1h cache retention. */
export const EXTENDED_PROMPT_CACHE_WINDOW_MS = 60 * 60_000;

/**
 * Returns the upstream prompt-cache stickiness window in milliseconds for one concrete provider.
 * Codex subscriptions and direct DeepSeek endpoints retain prompt cache for 1 hour; other providers default to 5 minutes.
 */
export function promptCacheWindowMs(
  provider: Pick<
    ResolvedLLMProviderConfig,
    'adapterId' | 'baseUrl' | 'subscriptionProviderId' | 'vendor'
  >
): number {
  if (provider.subscriptionProviderId === 'openai-codex') {
    return EXTENDED_PROMPT_CACHE_WINDOW_MS;
  }
  const isDeepSeek =
    provider.vendor?.toLowerCase() === 'deepseek' ||
    provider.adapterId.toLowerCase() === 'deepseek';
  if (isDeepSeek && !(provider.baseUrl && /openrouter\.ai/i.test(provider.baseUrl))) {
    return EXTENDED_PROMPT_CACHE_WINDOW_MS;
  }
  return DEFAULT_PROMPT_CACHE_WINDOW_MS;
}

/**
 * Resolves product-safe cache correlation for one trusted worker inference call.
 *
 * @param input Provider, model, workspace, runtime, and optional native cache lineage identity.
 * @returns An upstream prompt cache key, product-safe lineage ref, and degradation marker.
 */
export function resolveWorkerPromptCacheKey(input: {
  /** Resolved provider-scoped subscription account slot, or null. */
  readonly accountSlotId: string | null;
  /** Provider model selected by the trusted Agent Environment Package. */
  readonly model: string;
  /** Runtime-native cache lineage, when explicitly reported. */
  readonly nativeCacheLineageId?: string;
  /** Resolved provider instance id. */
  readonly providerId: string;
  /** Runtime adapter family. */
  readonly runtimeFamily: string;
  /** Resolved subscription provider family, or null for ordinary providers. */
  readonly subscriptionProviderId: SubscriptionProviderId | null;
  /** Owning workspace id. */
  readonly workspaceId: string;
}): {
  /** Whether request-scoped isolation replaced stable lineage correlation. */
  readonly degraded: boolean;
  /** Upstream-only prompt cache key. */
  readonly promptCacheKey: string;
  /** Product-safe cache lineage correlation ref. */
  readonly runtimeCacheLineageRef: string | null;
} {
  if (!input.nativeCacheLineageId) {
    return {
      degraded: true,
      promptCacheKey: `openkit:responses:request:${randomUUID()}`,
      runtimeCacheLineageRef: null,
    };
  }

  const identity = canonicalJsonText({
    accountSlotId: input.accountSlotId,
    model: input.model,
    nativeCacheLineageId: input.nativeCacheLineageId,
    providerId: input.providerId,
    runtimeFamily: input.runtimeFamily,
    subscriptionProviderId: input.subscriptionProviderId,
    workspaceId: input.workspaceId,
  });
  const promptCacheKeyDigest = sha256Hex(`openkit:worker-prompt-cache-key:v1\0${identity}`);
  const runtimeCacheLineageDigest = sha256Hex(`openkit:runtime-cache-lineage-ref:v1\0${identity}`);

  return {
    degraded: false,
    promptCacheKey: `openkit:responses:${promptCacheKeyDigest.slice(0, 32)}`,
    runtimeCacheLineageRef: `rcl_${runtimeCacheLineageDigest.slice(0, 24)}`,
  };
}

/**
 * Adds OpenAI-compatible prompt cache keys to text-generation requests.
 */
export class PromptCacheKeyResolver {
  private readonly randomId: () => string;

  /**
   * Creates one prompt cache key resolver.
   *
   * @param options Resolver dependencies and deterministic test hooks.
   */
  public constructor(options: PromptCacheKeyResolverOptions = {}) {
    this.randomId = options.randomId ?? randomUUID;
  }

  /**
   * Returns a text-generation request with a prompt cache key.
   *
   * @param provider Provider selected for the upstream request.
   * @param request Chat Completions or Responses-shaped request.
   * @param scope Optional stable OpenKit scope supplied by the caller.
   * @returns Request with a prompt_cache_key field.
   */
  public withPromptCacheKey<TRequest extends OpenAICompatiblePromptCacheRequest>(
    provider: ResolvedLLMProviderConfig,
    request: TRequest,
    scope: PromptCacheKeyScope = {}
  ): TRequest {
    const metadataScope = readOpenKitMetadataScope(request.metadata);
    const hint = readNonEmptyString(request.prompt_cache_key) ?? metadataScope.promptCacheKey;
    const stableScope = mergeStableScope(scope, metadataScope);
    let upstreamRequest = request;
    if (
      request.metadata &&
      typeof request.metadata === 'object' &&
      !Array.isArray(request.metadata)
    ) {
      const metadata = { ...(request.metadata as Record<string, unknown>) };
      // OpenKit attribution is a local cache input, never Provider metadata.
      delete metadata.openkit;
      upstreamRequest = { ...request, metadata };
    }

    if (hint || hasStableScope(stableScope)) {
      return {
        ...upstreamRequest,
        prompt_cache_key: derivePromptCacheKey(provider, request.model, stableScope, hint),
      };
    }

    return {
      ...upstreamRequest,
      prompt_cache_key: `openkit:responses:request:${this.randomId()}`,
    };
  }
}

interface OpenKitMetadataScope extends PromptCacheKeyScope {
  promptCacheKey?: string;
}

interface MutableOpenKitMetadataScope {
  promptCacheKey?: string;
  workspaceId?: string;
  threadId?: string;
  launchId?: string;
  sessionId?: string;
}

function readOpenKitMetadataScope(metadata: unknown): OpenKitMetadataScope {
  if (!metadata || typeof metadata !== 'object') {
    return {};
  }

  const openkit = (metadata as Record<string, unknown>).openkit;

  if (!openkit || typeof openkit !== 'object') {
    return {};
  }

  const record = openkit as Record<string, unknown>;
  const promptCacheKey = readNonEmptyString(record.promptCacheKey);
  const workspaceId = readNonEmptyString(record.workspaceId);
  const threadId = readNonEmptyString(record.threadId);
  const launchId = readNonEmptyString(record.launchId);
  const sessionId = readNonEmptyString(record.sessionId);
  const output: MutableOpenKitMetadataScope = {};

  if (promptCacheKey) {
    output.promptCacheKey = promptCacheKey;
  }
  if (workspaceId) {
    output.workspaceId = workspaceId;
  }
  if (threadId) {
    output.threadId = threadId;
  }
  if (launchId) {
    output.launchId = launchId;
  }
  if (sessionId) {
    output.sessionId = sessionId;
  }

  return output;
}

function mergeStableScope(
  callerScope: PromptCacheKeyScope,
  metadataScope: PromptCacheKeyScope
): PromptCacheKeyScope {
  const workspaceId = callerScope.workspaceId ?? metadataScope.workspaceId;
  const threadId = callerScope.threadId ?? metadataScope.threadId;
  const launchId = callerScope.launchId ?? metadataScope.launchId;
  const sessionId = callerScope.sessionId ?? metadataScope.sessionId;
  const output: MutableOpenKitMetadataScope = {};

  if (workspaceId) {
    output.workspaceId = workspaceId;
  }
  if (threadId) {
    output.threadId = threadId;
  }
  if (launchId) {
    output.launchId = launchId;
  }
  if (sessionId) {
    output.sessionId = sessionId;
  }

  return output;
}

function hasStableScope(scope: PromptCacheKeyScope): boolean {
  return Boolean(scope.workspaceId ?? scope.threadId ?? scope.launchId ?? scope.sessionId);
}

function derivePromptCacheKey(
  provider: ResolvedLLMProviderConfig,
  model: string,
  scope: PromptCacheKeyScope,
  hint?: string
): string {
  const digest = sha256CanonicalJson({
    ...(hint ? { promptCacheKey: hint } : {}),
    accountSlotId: provider.accountSlotId ?? null,
    launchId: scope.launchId ?? null,
    model,
    providerId: provider.id,
    sessionId: scope.sessionId ?? null,
    subscriptionProviderId: provider.subscriptionProviderId ?? null,
    threadId: scope.threadId ?? null,
    workspaceId: scope.workspaceId ?? null,
  }).slice(0, 32);

  return `openkit:responses:${digest}`;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}
