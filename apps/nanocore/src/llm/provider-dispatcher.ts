import type { Models } from '@earendil-works/pi-ai';
import type { ResolvedLLMProviderConfig } from '../providers/llm-config.js';
import {
  type ModelRequestOperation,
  type ModelRequestTelemetryContext,
  type ModelRequestTelemetryObserver,
  type ModelRequestUsageSnapshot,
  withModelRequestStreamTelemetry,
  withModelRequestTelemetry,
} from '../telemetry.js';
import {
  type GatewayUsageEndpoint,
  type GatewayUsageRecordInput,
  GatewayUsageTracker,
  publicGatewayUsage,
} from './gateway-usage.js';
import { ModelCapture, type ModelCaptureContext } from './model-capture.js';
import type { ModelSemanticEvent } from './model-semantic-content.js';
import {
  type OpenAICompatibleChatCompletionRequest,
  type OpenAICompatibleChatCompletionResponse,
  OpenAICompatibleProviderError,
  type OpenAICompatibleResponsesRequest,
  type OpenAICompatibleResponsesResponse,
} from './openai-compatible-client.js';
import {
  assertChatRequestAdmission,
  assertResponsesRequestAdmission,
  GatewayUnsupportedFeatureError,
  PiAiGatewayClient,
} from './pi-ai-client.js';
import { PromptCacheKeyResolver, type PromptCacheKeyScope } from './prompt-cache-key.js';
import type { ProviderSubscriptionAccountManager } from './provider-subscription-accounts.js';
import type { RawModelOutputPosition } from './raw-provider-output.js';

/**
 * Construction options for the gateway provider dispatcher.
 */
export interface LLMGatewayProviderDispatcherOptions {
  /** pi-ai-backed provider adapter for non-native provider families. */
  readonly piAiClient?: PiAiGatewayClient;
  /** Prompt cache key resolver used before native Responses wire calls. */
  readonly promptCacheKeyResolver?: PromptCacheKeyResolver;
  /** Provider-neutral subscription account manager used to resolve pair-scoped Models. */
  readonly providerSubscriptionAccountManager?: ProviderSubscriptionAccountManager;
  /** Process-local usage tracker used for diagnostics. */
  readonly usageTracker?: GatewayUsageTracker;
}

/** Selected, credential-sanitized Provider error fields for private diagnostics, never routing authority. */
export type ProviderHttpErrorDiagnostic = {
  /** Provider error category, when exposed. */
  readonly type?: string;
  /** Provider error code, when exposed. */
  readonly code?: string;
  /** Provider parameter name, when exposed. */
  readonly param?: string;
  /** Redacted Provider explanation, limited to 200 characters. */
  readonly message?: string;
};

/**
 * Provider transport state shared across one gateway dispatch.
 */
export interface LLMGatewayTransportContext {
  /** Bound Responses callers consume the attempt on a stock transport failure. */
  readonly singleAttempt?: true;
  /**
   * Output limit of the logical model's contract, when it is separate from the context window. A request
   * without a limit of its own is sent with this one when the selected model could write more.
   */
  readonly contractOutputTokens?: number | undefined;
  /** Trusted local admission after stock serialization and native overlays, before HTTP. */
  readonly finalRequestAdmission?: (
    request: {
      readonly payload: unknown;
      readonly contextWindowTokens: number;
      readonly outputReserveTokens: number;
      readonly codexTurnState?: string | undefined;
    },
    signal?: AbortSignal
  ) => void | Promise<void>;
  /** Strong Worker observation boundary. Its failure aborts this inference before output conversion. */
  readonly rawOutput?: {
    /** Opens actual stock source lifetime, independent of public response cancellation. */
    readonly sourceStarted: () => () => void;
    /** Confirms the stock source invokes its native pre-conversion observation hook. */
    readonly sourceEvent: () => void;
    readonly observe: (position: RawModelOutputPosition) => void;
    /** Captures one sufficient source prefix and binds encoded chunks without waiting in the Provider hook. */
    readonly coverAcknowledgement?: () => (chunk: Uint8Array) => void;
    readonly fail: (error: Error) => never | Promise<never>;
  };
  /** Absolute Gateway deadline in milliseconds on the executor clock (production Date.now); never reset per attempt. */
  readonly deadline?: number;
  /** Private observer for admitted semantic events, before public response conversion. */
  readonly onModelEvent?: (event: ModelSemanticEvent) => void | Promise<void>;
  /** Private observer after OpenKit admission/options, immediately before handing the attempt to stock pi-ai. */
  readonly onProviderHandoff?: () => void | Promise<void>;
  /** Synchronous observer for selected Provider HTTP 400-599 rejections; supplies no routing evidence. */
  readonly onProviderHttpRejection?: (
    status: number,
    details?: ProviderHttpErrorDiagnostic
  ) => void;
  /** Optional caller signal used to abort provider work. */
  readonly signal?: AbortSignal;
  /** Opaque Codex turn state replayed to the next provider request. */
  readonly codexTurnState?: string;
  /** Observer for accepted terminal Codex turn state. */
  readonly onCodexTurnState?: (turnState: string) => void;
}

/**
 * Optional per-call context for Gateway dispatch.
 */
export interface LLMGatewayDispatchContext {
  /** Exact trusted Turn admission and logical correlation, absent only for the no-Turn gap. */
  readonly capture?: ModelCaptureContext | undefined;
  /** Usage endpoint family to record for diagnostics. */
  readonly usageEndpoint?: GatewayUsageEndpoint;
  /** Stable OpenKit scope used to derive prompt cache keys. */
  readonly promptCacheScope?: PromptCacheKeyScope;
  /** Pair-scoped pi-ai model collection for subscription-backed dispatch. */
  readonly models?: Models;
  /** Optional side-effect observer for adapter-reported usage payloads. */
  readonly onUsage?: GatewayUsageRecordInput['onUsage'];
  /** Optional provider transport state for cancellation and Codex continuity. */
  readonly transport?: LLMGatewayTransportContext;
  /** Trusted route origin for OpenKit-owned Responses defaults; public `/v1/...` omits this. */
  readonly openkitGatewayDispatch?: 'worker_inference' | 'internal_agent';
}

function openKitOriginatedDispatch(context: LLMGatewayDispatchContext): boolean {
  return context.openkitGatewayDispatch !== undefined;
}

/** Keep one private request and its search values from entry through final admission. */
function beginRequest<T>(
  input: T,
  provider: ResolvedLLMProviderConfig,
  context: ModelCaptureContext | undefined
) {
  if (!context) return { request: input, capture: undefined };
  const key = provider.apiKey;
  return {
    request: copyRequest(input),
    capture: new ModelCapture(context, key ? [key] : [], provider.id),
  };
}

/** Copy the JSON containers only. Cloning or serializing the immutable strings can block Main. */
function copyRequest<T>(value: T): T {
  if (Array.isArray(value)) return value.map(copyRequest) as T;
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, copyRequest(child)])
  ) as T;
}

/**
 * Capability-aware dispatcher for agent-facing LLM Gateway requests.
 */
export class LLMGatewayProviderDispatcher {
  private readonly piAiClient: PiAiGatewayClient;
  private readonly promptCacheKeyResolver: PromptCacheKeyResolver;
  private readonly providerSubscriptionAccountManager:
    | ProviderSubscriptionAccountManager
    | undefined;
  private readonly usageTracker: GatewayUsageTracker;

  /**
   * Creates one dispatcher.
   *
   * @param options Provider clients used for native and bridged calls.
   */
  public constructor(options: LLMGatewayProviderDispatcherOptions) {
    this.piAiClient = options.piAiClient ?? new PiAiGatewayClient();
    this.promptCacheKeyResolver = options.promptCacheKeyResolver ?? new PromptCacheKeyResolver();
    this.providerSubscriptionAccountManager = options.providerSubscriptionAccountManager;
    this.usageTracker = options.usageTracker ?? new GatewayUsageTracker();
  }

  /**
   * Creates a non-streaming Chat Completions response.
   *
   * @param provider Resolved provider config.
   * @param input Chat Completions request.
   * @returns Chat Completions response.
   */
  public async createChatCompletion(
    provider: ResolvedLLMProviderConfig,
    input: OpenAICompatibleChatCompletionRequest,
    context: LLMGatewayDispatchContext = {}
  ): Promise<OpenAICompatibleChatCompletionResponse> {
    const { request, capture } = beginRequest(input, provider, context.capture);
    this.assertConfiguredModel(provider, request.model);
    assertChatRequestAdmission(request, false);
    const capability = provider.gatewayCapabilities.chatCompletions;
    if (
      capability === 'unsupported' ||
      (capability === 'bridged' && provider.gatewayCapabilities.responses !== 'native')
    ) {
      throw new GatewayUnsupportedFeatureError('chat completions');
    }
    const transport = capture
      ? await this.captureTransport(capture, request, context)
      : context.transport;
    const models = await resolveGatewaySubscriptionModels(
      provider,
      this.providerSubscriptionAccountManager,
      context.models
    );
    const keyedRequest = this.promptCacheKeyResolver.withPromptCacheKey(
      provider,
      request,
      context.promptCacheScope
    );
    return withModelRequestTelemetry(
      modelRequestTelemetryContext('chat', provider, request.model, false, context),
      (telemetry) =>
        this.piAiClient.createChatCompletion(
          provider,
          keyedRequest,
          (usage) =>
            this.recordUsage(
              provider,
              request.model,
              context.usageEndpoint ?? 'chat_completions',
              usage,
              context.onUsage,
              telemetry
            ),
          transport,
          models
        )
    );
  }

  /**
   * Creates a streaming Chat Completions response.
   *
   * @param provider Resolved provider config.
   * @param input Chat Completions request.
   * @returns Chat Completions SSE stream.
   */
  public async createChatCompletionStream(
    provider: ResolvedLLMProviderConfig,
    input: OpenAICompatibleChatCompletionRequest,
    context: LLMGatewayDispatchContext = {}
  ): Promise<ReadableStream<Uint8Array>> {
    const { request, capture } = beginRequest(input, provider, context.capture);
    this.assertConfiguredModel(provider, request.model);
    assertChatRequestAdmission(request, true);
    const capability = provider.gatewayCapabilities.chatCompletions;
    if (
      capability === 'unsupported' ||
      (capability === 'bridged' && provider.gatewayCapabilities.responses !== 'native')
    ) {
      throw new GatewayUnsupportedFeatureError('chat completions stream');
    }
    const transport = capture
      ? await this.captureTransport(capture, request, context)
      : context.transport;
    const models = await resolveGatewaySubscriptionModels(
      provider,
      this.providerSubscriptionAccountManager,
      context.models
    );
    const keyedRequest = this.promptCacheKeyResolver.withPromptCacheKey(
      provider,
      request,
      context.promptCacheScope
    );
    return withModelRequestStreamTelemetry(
      modelRequestTelemetryContext('chat', provider, request.model, true, context),
      (telemetry) =>
        this.piAiClient.createChatCompletionStream(
          provider,
          keyedRequest,
          (usage) =>
            this.recordUsage(
              provider,
              request.model,
              context.usageEndpoint ?? 'chat_completions',
              usage,
              context.onUsage,
              telemetry
            ),
          transport,
          models
        )
    );
  }

  /**
   * Creates a non-streaming Responses response.
   *
   * @param provider Resolved provider config.
   * @param input Responses request.
   * @returns Responses response.
   */
  public async createResponses(
    provider: ResolvedLLMProviderConfig,
    input: OpenAICompatibleResponsesRequest,
    context: LLMGatewayDispatchContext = {}
  ): Promise<OpenAICompatibleResponsesResponse> {
    const { request, capture } = beginRequest(input, provider, context.capture);
    assertResponsesRequestAdmission(request, false);
    this.assertConfiguredModel(provider, request.model);
    const models = await resolveGatewaySubscriptionModels(
      provider,
      this.providerSubscriptionAccountManager,
      context.models
    );
    const admittedRequest = this.piAiClient.withOpenKitResponsesReasoningSummary(
      provider,
      request,
      openKitOriginatedDispatch(context),
      models
    );
    const transport = capture
      ? await this.captureTransport(capture, admittedRequest, context)
      : context.transport;
    const capability = provider.gatewayCapabilities.responses;
    const endpoint = context.usageEndpoint ?? 'responses';

    if (
      capability === 'native' ||
      (capability === 'bridged' && provider.gatewayCapabilities.chatCompletions === 'native')
    ) {
      const keyedRequest = this.promptCacheKeyResolver.withPromptCacheKey(
        provider,
        admittedRequest,
        context.promptCacheScope
      );
      const response = await withModelRequestTelemetry(
        modelRequestTelemetryContext('responses', provider, request.model, false, context),
        (telemetry) =>
          this.piAiClient.createResponses(
            provider,
            keyedRequest,
            (usage) =>
              this.recordUsage(
                provider,
                request.model,
                endpoint,
                usage,
                context.onUsage,
                telemetry
              ),
            transport,
            models
          )
      );

      return response;
    }

    throw new GatewayUnsupportedFeatureError('responses');
  }

  /**
   * Creates a streaming Responses response.
   *
   * @param provider Resolved provider config.
   * @param input Responses request.
   * @returns Responses SSE stream.
   */
  public async createResponsesStream(
    provider: ResolvedLLMProviderConfig,
    input: OpenAICompatibleResponsesRequest,
    context: LLMGatewayDispatchContext = {}
  ): Promise<ReadableStream<Uint8Array>> {
    const { request, capture } = beginRequest(input, provider, context.capture);
    assertResponsesRequestAdmission(request, true);
    this.assertConfiguredModel(provider, request.model);
    const models = await resolveGatewaySubscriptionModels(
      provider,
      this.providerSubscriptionAccountManager,
      context.models
    );
    const admittedRequest = this.piAiClient.withOpenKitResponsesReasoningSummary(
      provider,
      request,
      openKitOriginatedDispatch(context),
      models
    );
    const transport = capture
      ? await this.captureTransport(capture, admittedRequest, context)
      : context.transport;
    const capability = provider.gatewayCapabilities.responses;
    const endpoint = context.usageEndpoint ?? 'responses';

    if (
      capability === 'native' ||
      (capability === 'bridged' && provider.gatewayCapabilities.chatCompletions === 'native')
    ) {
      const keyedRequest = this.promptCacheKeyResolver.withPromptCacheKey(
        provider,
        admittedRequest,
        context.promptCacheScope
      );
      return withModelRequestStreamTelemetry(
        modelRequestTelemetryContext('responses', provider, request.model, true, context),
        (telemetry) =>
          this.piAiClient.createResponsesStream(
            provider,
            keyedRequest,
            (usage) =>
              this.recordUsage(
                provider,
                request.model,
                endpoint,
                usage,
                context.onUsage,
                telemetry
              ),
            transport,
            models
          )
      );
    }

    throw new GatewayUnsupportedFeatureError('responses stream');
  }

  /**
   * Requires the request model to be explicitly authorized by the provider profile.
   *
   * @param provider Resolved provider config.
   * @param model Requested model id.
   * @throws OpenAICompatibleProviderError when the model is not configured.
   */
  private assertConfiguredModel(provider: ResolvedLLMProviderConfig, model: string): void {
    if (!provider.models.includes(model)) {
      throw new OpenAICompatibleProviderError({
        code: 'model_not_configured',
        message: 'Requested model is not configured for this provider.',
        status: 400,
        type: 'invalid_request_error',
      });
    }
  }

  /** Captures the admitted semantic request before cache-key injection, Pi adaptation or provider access. */
  private captureTransport(
    capture: ModelCapture,
    request: OpenAICompatibleChatCompletionRequest | OpenAICompatibleResponsesRequest,
    context: LLMGatewayDispatchContext
  ): Promise<LLMGatewayTransportContext> {
    return capture.request(request).then(() => ({
      ...context.transport,
      onModelEvent: async (event) => {
        await capture.event(event);
        if (context.transport?.onModelEvent) await context.transport.onModelEvent(event);
      },
    }));
  }

  private recordUsage(
    provider: ResolvedLLMProviderConfig,
    model: string,
    endpoint: GatewayUsageEndpoint,
    usage: unknown,
    onUsage?: GatewayUsageRecordInput['onUsage'],
    telemetry?: ModelRequestTelemetryObserver
  ): void | Promise<void> {
    if (telemetry) {
      const snapshot = extractModelRequestUsage(usage);
      if (snapshot) telemetry.recordUsage(snapshot);
    }
    return this.usageTracker.recordUsage({
      endpoint,
      model,
      ...(onUsage ? { onUsage } : {}),
      provider,
      usage,
    });
  }
}

function modelRequestTelemetryContext(
  operation: ModelRequestOperation,
  provider: ResolvedLLMProviderConfig,
  model: string,
  streaming: boolean,
  context: LLMGatewayDispatchContext
): ModelRequestTelemetryContext {
  const capture = context.capture;
  const workspaceId = capture?.owner.scope === 'workspace' ? capture.owner.workspaceId : undefined;
  return {
    operation,
    model,
    providerId: provider.id,
    ...(provider.vendor ? { providerVendor: provider.vendor } : {}),
    streaming,
    ...(capture?.turnId ? { turnId: capture.turnId } : {}),
    ...(capture?.threadId ? { threadId: capture.threadId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(capture?.capabilityCallId ? { capabilityCallId: capture.capabilityCallId } : {}),
    ...(context.transport?.signal ? { signal: context.transport.signal } : {}),
  };
}

function extractModelRequestUsage(usage: unknown): ModelRequestUsageSnapshot | undefined {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return undefined;
  const record = usage as Record<string, unknown>;
  const hasInput =
    hasNonNegativeNumber(record.input) ||
    hasNonNegativeNumber(record.prompt_tokens) ||
    hasNonNegativeNumber(record.input_tokens);
  const hasOutput =
    hasNonNegativeNumber(record.output) ||
    hasNonNegativeNumber(record.completion_tokens) ||
    hasNonNegativeNumber(record.output_tokens);
  if (!hasInput && !hasOutput) return undefined;
  const parsed = publicGatewayUsage(usage);
  return {
    ...(hasInput ? { inputTokens: parsed.inputTokens } : {}),
    ...(hasOutput ? { outputTokens: parsed.completionTokens } : {}),
  };
}

function hasNonNegativeNumber(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * Resolves and locally authenticates the exact pair-scoped pi-ai model collection.
 *
 * @param provider Resolved provider selected by authored model authority.
 * @param manager Optional provider-subscription account manager.
 * @param models Explicitly resolved model collection from an upstream authorization boundary.
 * @returns Explicit or pair-scoped models for subscription profiles, otherwise undefined.
 * @throws OpenAICompatibleProviderError with fixed unavailable or authentication failures.
 */
export async function resolveGatewaySubscriptionModels(
  provider: ResolvedLLMProviderConfig,
  manager?: ProviderSubscriptionAccountManager,
  models?: Models
): Promise<Models | undefined> {
  if (models) {
    return models;
  }
  if (!provider.subscriptionProviderId || !provider.accountSlotId) {
    return undefined;
  }
  if (!manager) {
    throw new OpenAICompatibleProviderError({
      code: 'gateway_provider_unavailable',
      message: 'Provider is unavailable.',
      status: 503,
      type: 'provider_error',
    });
  }

  let resolvedModels: Models;
  try {
    const handle = await manager.getPairHandle({
      accountSlotId: provider.accountSlotId,
      subscriptionProviderId: provider.subscriptionProviderId,
    });
    resolvedModels = handle.models;
  } catch (cause) {
    throw new OpenAICompatibleProviderError(
      {
        code: 'gateway_provider_unavailable',
        message: 'Provider is unavailable.',
        status: 503,
        type: 'provider_error',
      },
      { cause }
    );
  }

  let auth: Awaited<ReturnType<Models['checkAuth']>>;
  try {
    auth = await resolvedModels.checkAuth(provider.subscriptionProviderId);
  } catch (cause) {
    throw new OpenAICompatibleProviderError(
      {
        code: 'gateway_provider_unavailable',
        message: 'Provider is unavailable.',
        status: 503,
        type: 'provider_error',
      },
      { cause }
    );
  }
  if (!auth) {
    throw new OpenAICompatibleProviderError({
      code: 'gateway_provider_authentication_failed',
      message: 'Provider authentication failed.',
      status: 401,
      type: 'provider_error',
    });
  }

  return resolvedModels;
}
