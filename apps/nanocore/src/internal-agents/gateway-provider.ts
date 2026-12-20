import { randomUUID } from 'node:crypto';
import { assertOperationNames, operationToolName } from '@openkit/app-api-schemas';
import type { ReasoningEffort } from '@openkit/protocol';
import {
  type CapabilityAuditLineage,
  finishCapabilityCall,
  type GatewayCallContext,
  type ServerGatewayCallContext,
  type StartedCapabilityCall,
  startCapabilityCall,
} from '../capability/usage-ledger.js';
import {
  admitModelRequest,
  ModelRequestAdmissionError,
} from '../context/model-request-admission.js';
import {
  GatewayAttemptFailure,
  LogicalModelRoutesExhaustedError,
} from '../llm/gateway-execution.js';
import { dispatchLogicalModel, projectGatewayFailure } from '../llm/gateway-routes.js';
import { openServerGatewayCall, type ServerGatewayCallLedger } from '../llm/gateway-server-work.js';
import { recordInternalLlmGatewayUsage } from '../llm/gateway-usage.js';
import {
  type LogicalModelSupply,
  type ResolvedLogicalModel,
  resolveEffectiveModelMetadata,
} from '../llm/logical-models.js';
import { type ModelCaptureContext, ModelCaptureError } from '../llm/model-capture.js';
import {
  OpenAICompatibleProviderError,
  type OpenAICompatibleResponsesResponse,
} from '../llm/openai-compatible-client.js';
import { GatewayUnsupportedFeatureError } from '../llm/pi-ai-client.js';
import type { PiAiFailure, PiAiFailureKind } from '../llm/pi-ai-failure.js';
import type { LLMGatewayProviderDispatcher } from '../llm/provider-dispatcher.js';
import type { ProviderSubscriptionAccountManager } from '../llm/provider-subscription-accounts.js';
import { TurnStartValidationError } from '../operation-error.js';
import type { RegistryGatewayProviderResolver } from '../providers/llm-config.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openAdmittedWorkspaceReadDb } from '../storage/db.js';
import { serverWorkUnavailable, withServerWorkProducer } from '../storage/server-work-command.js';
import { ObservationCollectionStoppedError } from '../storage/work-observations.js';
import type {
  AgentAssistantMessage,
  AgentMessage,
  InternalAgentProviderCall,
  InternalAgentProviderRequest,
} from './internal-agent-loop.js';
import { InternalAgentProviderError } from './internal-agent-loop.js';

/** Responses function-name admission applies equally to definitions and correction history. */
const RESPONSES_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
/** Reserved non-executable spelling lets the loop correct unadmitted canonical or invalid names. */
const UNAVAILABLE_TOOL_NAME = 'openkit_unavailable_tool';

/** Allowlisted diagnostic phases; stock handoff alone does not establish transport delivery. */
type InternalGatewayFailurePhase =
  | 'pre-transport'
  | 'transport'
  | 'provider-response'
  | 'output-projection';

/** Dependencies that bind the shared internal Agent loop to the existing logical Gateway. */
export interface InternalAgentGatewayProviderOptions {
  /** Live containment check before the first Provider submission; running loops keep their admission. */
  readonly assertExecutionAvailable?: () => void;
  /** Exact entry-admitted Turn; internal Agents never use public metadata as authority. */
  readonly capture: Omit<ModelCaptureContext, 'corr'>;
  /** Entry-admitted model retained for pinned identity, capabilities and known physical limits. */
  readonly logicalModel: ResolvedLogicalModel;
  /** Selected internal-role profile effort, pinned for ordinary and compaction requests. */
  readonly reasoningEffort?: ReasoningEffort;
  /** Captures the current route and its exact registry for each new Provider call. */
  readonly resolveLogicalModelSupply: (logicalModelId: string) => LogicalModelSupply | null;
  /** Entry-owned attribution for each logical model invocation; Turn and database come from admitted capture. */
  readonly callContext?: GatewayCallContext | ServerGatewayCallContext;
  /** Entry-validated command context for audit only; never a call-start request key. */
  readonly auditLineage?: CapabilityAuditLineage;
  readonly dispatcher: Pick<LLMGatewayProviderDispatcher, 'createResponses'>;
  readonly resolveGatewayProvider: RegistryGatewayProviderResolver;
  readonly providerSubscriptionAccountManager?: ProviderSubscriptionAccountManager;
  readonly promptCacheScope: {
    readonly sessionId: string;
    readonly workspaceId?: string;
  };
  readonly usageEndpoint: 'quick_chat' | 'responses';
  /** A failed attempt consumes the run budget at both Gateway and stock transport. */
  readonly singleAttempt?: true;
  readonly onDispatch?: (result: {
    readonly id: string;
    readonly providerId: string;
    readonly usage?: unknown;
  }) => void;
}

/**
 * Creates the private Gateway projection used by one pinned internal Agent run.
 *
 * Trusted role owners assemble the rolling window. Every route attempt checks the complete text request estimate against current Gateway-owned physical context and known output reserve before inference. This projection neither compacts nor truncates history. Internal cache and usage lineage stay on `promptCacheScope` and `usageEndpoint`; they are not authored onto the provider payload.
 *
 * @param options Existing logical-model routing, provider, cache, and usage context.
 * @returns Effect injected into the role-agnostic loop.
 */
export function createInternalAgentGatewayProvider(
  options: InternalAgentGatewayProviderOptions
): InternalAgentProviderCall {
  let executionStarted = false;
  const execute: InternalAgentProviderCall = async (request) => {
    if (!executionStarted) options.assertExecutionAvailable?.();
    if (!options.capture) throw new ModelCaptureError();
    const captureDb = options.capture.workspaceDb;
    const serverCapture = options.capture.serverWork;
    if (captureDb.scope === 'core' && !serverCapture) throw serverWorkUnavailable();
    if (request.model.logicalModelId !== options.logicalModel.id) {
      throw new Error('Internal Agent logical model changed after admission.');
    }
    const { canonicalToAlias, aliasToCanonical, providerInput, providerTools } =
      projectInternalAgentRequest(request);
    const context = options.callContext;
    const lineage = {
      providerRef: null,
      threadId: options.capture.threadId,
      turnId: options.capture.turnId,
    };
    // The database and attribution must have the same admitted immutable owner.
    if (
      captureDb.scope === 'core'
        ? !context || !('owner' in context)
        : context && ('owner' in context || context.workspaceId !== captureDb.workspaceId)
    )
      throw new ModelCaptureError();
    // The bounded role can release capture before the cancelled Provider finishes unwinding.
    // Keep the existing ledger connection alive through this call's own terminal write.
    const workspaceDb =
      !context || captureDb.scope === 'core'
        ? captureDb
        : openAdmittedWorkspaceReadDb(captureDb.dataRoot, captureDb.workspaceId);
    const captureStop = new AbortController();
    const onCollectionStop = (error: ObservationCollectionStoppedError) => {
      if (captureStop.signal.aborted) return;
      captureStop.abort(error);
      options.capture.onCollectionStop?.(error);
    };
    const requireObservationAdmission = async () => {
      const cutoff =
        workspaceDb.scope === 'workspace'
          ? await (async () => {
              const reply = await getControlStoreWorkerClient().readWorkspaceSnapshotAtRoot(
                workspaceDb.dataRoot,
                workspaceDb.workspaceId,
                'workspace.observation-cutoff',
                {
                  workspaceId: workspaceDb.workspaceId,
                  threadId: lineage.threadId,
                  turnId: lineage.turnId,
                }
              );
              if (reply.state !== 'value') {
                throw new Error(`Unable to read Workspace observation cutoff (${reply.state}).`);
              }
              return reply.value ?? undefined;
            })()
          : await serverCapture!.readCutoff();
      if (!cutoff) return;
      const error = new ObservationCollectionStoppedError('closed', cutoff);
      onCollectionStop(error);
      throw error;
    };
    let call: StartedCapabilityCall<GatewayCallContext | ServerGatewayCallContext> | undefined;
    let serverWorkCall: ServerGatewayCallLedger | undefined;
    const serverLedger = () => (serverWorkCall ? { serverWorkCall } : {});
    let callFinished = false;
    let failurePhase: InternalGatewayFailurePhase = 'pre-transport';
    let observedStatus: number | undefined;
    let observedTransportCause: ReturnType<typeof internalGatewayTransportCause>;
    let dispatchCorrelation: { corr: string; attempt: number } | undefined;
    try {
      await requireObservationAdmission();
      request.signal.throwIfAborted();
      if (workspaceDb.scope === 'core' && !executionStarted) options.assertExecutionAvailable?.();
      if (workspaceDb.scope === 'core' && serverCapture && context && 'owner' in context) {
        serverWorkCall = await openServerGatewayCall(serverCapture.binding, {
          context: { ...context, ...lineage, requestId: context.requestId ?? randomUUID() },
          logicalModelId: options.logicalModel.id,
          credentialRef: serverCapture.admission.target.credentialRef,
          ...(options.auditLineage ? { auditLineage: options.auditLineage } : {}),
          ...(options.assertExecutionAvailable
            ? { assertAuthority: options.assertExecutionAvailable }
            : {}),
        });
        call = serverWorkCall.call;
      } else if (context && !('owner' in context) && workspaceDb.scope === 'workspace') {
        call = await startCapabilityCall({
          ...context,
          ...lineage,
          workspaceDb,
          ...(options.auditLineage ? { auditLineage: options.auditLineage } : {}),
        });
      }
      const selectedSupply = options.resolveLogicalModelSupply(options.logicalModel.id);
      if (!selectedSupply) throw new LogicalModelRoutesExhaustedError();
      const { logicalModel, registry } = selectedSupply;
      const selected = await dispatchLogicalModel({
        ...(call ? { ledger: { workspaceDb, call, ...serverLedger() } } : {}),
        logicalModel,
        requiredCapabilities: request.model.capabilities,
        ...(options.reasoningEffort === undefined
          ? {}
          : {
              reasoningEffort: {
                requested: options.reasoningEffort,
                binding: 'auxiliary',
              },
            }),
        ...(options.logicalModel.contract ? { pinnedLimits: options.logicalModel.contract } : {}),
        signal: AbortSignal.any([request.signal, captureStop.signal]),
        ...(options.singleAttempt ? { singleAttempt: true } : {}),
        onAttemptStart: (correlation) => {
          // Resolution can fail before the producer runs; evidence belongs to this member only.
          failurePhase = 'pre-transport';
          observedStatus = undefined;
          observedTransportCause = undefined;
          dispatchCorrelation = correlation;
        },
        resolveGatewayProvider: (id, model, context) =>
          options.resolveGatewayProvider(id, model, context, registry),
        ...(options.providerSubscriptionAccountManager
          ? { providerSubscriptionAccountManager: options.providerSubscriptionAccountManager }
          : {}),
        attempt: async ({
          provider,
          providerModel,
          subscriptionModels,
          corr,
          attempt,
          execution,
          effectiveEffort,
        }) => {
          const limits = resolveEffectiveModelMetadata(
            {
              id: provider.id,
              kind: 'direct',
              displayName: provider.displayName,
              models: [...provider.models],
              ...(provider.vendor ? { vendor: provider.vendor } : {}),
              ...(provider.modelMetadata ? { modelMetadata: provider.modelMetadata } : {}),
            },
            providerModel
          ).limit;
          const maxOutputTokens = options.logicalModel.contract?.output ?? limits?.output;
          const contextWindowTokens =
            limits?.context === undefined
              ? undefined
              : Math.min(limits.context, options.logicalModel.contract?.context ?? limits.context);
          assertPhysicalContextFits(
            { instructions: request.systemPrompt, input: providerInput, tools: providerTools },
            contextWindowTokens,
            maxOutputTokens
          );
          let admissionFailure:
            | InternalAgentProviderError
            | GatewayAttemptFailure
            | OpenAICompatibleProviderError
            | TurnStartValidationError
            | undefined;
          // A late callback from a settled member cannot replace a later attempt's diagnostics.
          let observedHttpRejection: number | undefined;
          if (!executionStarted) options.assertExecutionAvailable?.();
          const response = await options.dispatcher
            .createResponses(
              provider,
              {
                model: providerModel,
                instructions: request.systemPrompt,
                input: providerInput,
                parallel_tool_calls: false,
                tools: providerTools,
                ...(effectiveEffort === undefined
                  ? {}
                  : { reasoning: { effort: effectiveEffort } }),
                ...(maxOutputTokens === undefined ? {} : { max_output_tokens: maxOutputTokens }),
              },
              {
                ...(subscriptionModels ? { models: subscriptionModels } : {}),
                openkitGatewayDispatch: 'internal_agent',
                capture: {
                  ...options.capture,
                  onCollectionStop,
                  ...(call ? { capabilityCallId: call.id } : {}),
                  corr,
                  attempt,
                },
                promptCacheScope: options.promptCacheScope,
                usageEndpoint: options.usageEndpoint,
                onUsage: async (usage) => {
                  if (call && !callFinished)
                    await execution.addUsageRecordIds(
                      await recordInternalLlmGatewayUsage({
                        workspaceDb,
                        ...serverLedger(),
                        call,
                        ...(options.auditLineage ? { auditLineage: options.auditLineage } : {}),
                        logicalModelId: options.logicalModel.id,
                        providerId: provider.id,
                        providerModel,
                        usage,
                        succeeded: false,
                      })
                    );
                },
                transport: {
                  ...(options.singleAttempt ? { singleAttempt: true } : {}),
                  finalRequestAdmission: async (final) => {
                    try {
                      assertPhysicalContextFits(
                        final.payload,
                        contextWindowTokens,
                        final.outputReserveTokens,
                        final.codexTurnState
                      );
                      await execution.assertAuthority?.();
                      await requireObservationAdmission();
                      execution.signal.throwIfAborted();
                      if (!executionStarted) options.assertExecutionAvailable?.();
                      // Stock handoff precedes asynchronous auth; only this final boundary admits the first request.
                      await serverWorkCall?.claimContact();
                      executionStarted = true;
                    } catch (error) {
                      // Stock can flatten hook errors; preserve this trusted refusal for loop closeout.
                      if (
                        error instanceof InternalAgentProviderError ||
                        error instanceof GatewayAttemptFailure ||
                        error instanceof OpenAICompatibleProviderError ||
                        error instanceof TurnStartValidationError
                      )
                        admissionFailure = error;
                      throw error;
                    }
                  },
                  signal: execution.signal,
                  deadline: execution.deadline,
                  onModelEvent: (event) => {
                    // Stock completion precedes adapter output conversion, which can still reject Tool output.
                    if (event.type === 'done') failurePhase = 'output-projection';
                  },
                  onProviderHandoff: async () => {
                    await execution.onProviderHandoff?.();
                    if (!executionStarted) options.assertExecutionAvailable?.();
                    failurePhase = 'transport';
                  },
                  onProviderHttpRejection: (status) => {
                    if (Number.isInteger(status) && status >= 400 && status <= 599)
                      observedHttpRejection = status;
                  },
                },
              }
            )
            .catch((error: unknown) => {
              if (admissionFailure) {
                failurePhase = 'pre-transport';
                observedStatus = undefined;
                throw admissionFailure;
              }
              const failure = (error as { failure?: PiAiFailure } | null)?.failure;
              const status = failure?.status;
              observedStatus =
                typeof status === 'number' &&
                Number.isInteger(status) &&
                status >= 100 &&
                status <= 599
                  ? status
                  : observedHttpRejection;
              // pi-ai 0.99.2 flattens this local serializer rejection into terminal text after stock handoff.
              // Recognize only its fixed signature for diagnostics; never use it for routing or emit the Tool name, schema or exception text.
              if (
                error instanceof Error &&
                /^Tool "[^"]+" requires JSON-schema constrained sampling, but prefixItems schemas are unsupported\.$/.test(
                  error.message
                )
              ) {
                failurePhase = 'pre-transport';
                observedStatus = undefined;
              } else if (observedStatus !== undefined) {
                failurePhase = 'provider-response';
              }
              if (failurePhase === 'transport')
                observedTransportCause = internalGatewayTransportCause(error);
              throw error;
            });
          executionStarted = true;
          failurePhase = 'output-projection';
          const message = fromResponses(response, aliasToCanonical, canonicalToAlias);
          if (call)
            await execution.addUsageRecordIds(
              await recordInternalLlmGatewayUsage({
                workspaceDb,
                ...serverLedger(),
                call,
                ...(options.auditLineage ? { auditLineage: options.auditLineage } : {}),
                logicalModelId: options.logicalModel.id,
                providerId: provider.id,
                providerModel,
                usage: response.usage,
                succeeded: true,
              })
            );
          execution.commit();
          return { providerId: provider.id, response, message };
        },
      });
      callFinished = true;
      if (call)
        await finishCapabilityCall({
          workspaceDb,
          ...serverLedger(),
          callId: call.id,
          status: 'succeeded',
          ...(options.auditLineage ? { auditLineage: options.auditLineage } : {}),
        });
      const message = selected.message;
      options.onDispatch?.({
        id: selected.response.id,
        providerId: selected.providerId,
        ...(selected.response.usage === undefined ? {} : { usage: selected.response.usage }),
      });
      return { message };
    } catch (caught) {
      callFinished = true;
      const error =
        captureStop.signal.aborted && !request.signal.aborted ? captureStop.signal.reason : caught;
      const cancelled =
        request.signal.aborted &&
        (error === request.signal.reason ||
          (error instanceof GatewayAttemptFailure &&
            error.failure.kind === 'cancelled' &&
            error.cause === request.signal.reason));
      const terminalError = cancelled ? request.signal.reason : error;
      if (call)
        await finishCapabilityCall({
          workspaceDb,
          ...serverLedger(),
          callId: call.id,
          // Classify the actual failure; a later caller abort cannot relabel a settled Provider error.
          status:
            (terminalError instanceof DOMException && terminalError.name === 'TimeoutError') ||
            (terminalError instanceof OpenAICompatibleProviderError &&
              (terminalError.status === 408 || terminalError.status === 504))
              ? 'timed-out'
              : cancelled
                ? 'aborted'
                : 'failed',
          ...(options.auditLineage ? { auditLineage: options.auditLineage } : {}),
          errorCode: projectGatewayFailure(error, 'internal_inference_failed').code,
        });
      try {
        console.warn(
          JSON.stringify({
            code: 'internal_gateway_call_failed',
            message: 'Internal Gateway logical call failed.',
            phase: failurePhase,
            failureKind: internalGatewayFailureKind(error),
            ...(observedTransportCause === undefined
              ? {}
              : { transportCause: observedTransportCause }),
            ...(observedStatus === undefined ? {} : { httpStatus: observedStatus }),
            ...(call?.context.requestId ? { requestId: call.context.requestId } : {}),
            ...(workspaceDb.scope === 'workspace'
              ? { workspaceId: workspaceDb.workspaceId }
              : { owner: { kind: 'server' } }),
            threadId: options.capture.threadId,
            turnId: options.capture.turnId,
            ...(call ? { capabilityCallId: call.id } : {}),
            ...dispatchCorrelation,
          })
        );
      } catch {
        // Optional diagnostics must preserve the original product failure and closeout.
      }
      throw error;
    } finally {
      if (workspaceDb !== captureDb) workspaceDb.sqlite.close();
    }
  };
  return (request) =>
    withServerWorkProducer(options.capture?.serverWork?.binding, () => execute(request));
}

/** Maps at most four Error causes to fixed log-only classes without copying codes or text. */
function internalGatewayTransportCause(
  error: unknown
):
  | 'dns_failure'
  | 'connection_reset'
  | 'connection_refused'
  | 'tls_failure'
  | 'timeout'
  | undefined {
  try {
    for (let depth = 0; depth < 4 && error instanceof Error; depth++) {
      switch ((error as NodeJS.ErrnoException).code) {
        case 'ENOTFOUND':
        case 'EAI_AGAIN':
          return 'dns_failure';
        case 'ECONNRESET':
          return 'connection_reset';
        case 'ECONNREFUSED':
          return 'connection_refused';
        case 'ERR_TLS_CERT_ALTNAME_INVALID':
        case 'CERT_HAS_EXPIRED':
          return 'tls_failure';
        case 'ETIMEDOUT':
        case 'UND_ERR_CONNECT_TIMEOUT':
          return 'timeout';
      }
      error = error.cause;
    }
  } catch {
    // Optional diagnostics must not replace an upstream failure if an error property throws.
  }
  return undefined;
}

/** Projects only the existing closed Gateway kind; private codes and exception text stay private. */
function internalGatewayFailureKind(error: unknown): PiAiFailureKind {
  const kind =
    error instanceof LogicalModelRoutesExhaustedError
      ? error.cause
      : (error as { failure?: PiAiFailure } | null)?.failure?.kind;
  switch (kind) {
    case 'auth_rejected':
    case 'quota_exhausted':
    case 'rate_limited':
    case 'provider_unavailable':
    case 'context_overflow':
    case 'unsupported':
    case 'output_limit':
    case 'refused':
    case 'invalid_request':
    case 'cancelled':
      return kind;
    default:
      return error instanceof GatewayUnsupportedFeatureError ? 'unsupported' : 'unknown';
  }
}

/** Projects canonical calls through the admitted map and carries safe unknown names for correction. */
function toResponsesInput(
  message: AgentMessage,
  canonicalToAlias: ReadonlyMap<string, string>
): readonly Record<string, unknown>[] {
  if (message.role === 'user') {
    return [
      {
        role: 'user',
        content: message.content.map((part) =>
          part.type === 'image'
            ? { type: 'input_image', image_url: `data:${part.mimeType};base64,${part.data}` }
            : { type: 'input_text', text: part.text }
        ),
      },
    ];
  }
  if (message.role === 'tool') {
    return [
      {
        type: 'function_call_output',
        call_id: message.callId,
        output: message.content.some((part) => part.type === 'image')
          ? message.content.map((part) =>
              part.type === 'image'
                ? { type: 'input_image', image_url: `data:${part.mimeType};base64,${part.data}` }
                : { type: 'input_text', text: part.text }
            )
          : message.content.map((part) => (part.type === 'text' ? part.text : '')).join(''),
      },
    ];
  }
  return message.content.map((part) => {
    if (part.type === 'text')
      return { role: 'assistant', content: [{ type: 'output_text', text: part.text }] };
    const name = canonicalToAlias.get(part.name) ?? part.name;
    if (!RESPONSES_TOOL_NAME_PATTERN.test(name))
      throw new Error('Gateway returned invalid Tool calls.');
    return {
      type: 'function_call',
      call_id: part.callId,
      name,
      arguments: JSON.stringify(part.arguments),
    };
  });
}

/** Restores admitted canonical IDs by exact lookup; unadmitted spellings stay non-executable for correction. */
function fromResponses(
  response: OpenAICompatibleResponsesResponse,
  aliasToCanonical: ReadonlyMap<string, string>,
  canonicalToAlias: ReadonlyMap<string, string>
): AgentAssistantMessage {
  if (!response || !Array.isArray(response.output)) {
    throw new InternalAgentProviderError(
      'provider_response_invalid',
      'Gateway returned an invalid internal Agent response.'
    );
  }
  const content: AgentAssistantMessage['content'][number][] = [];
  let truncated = response.status === 'incomplete';
  for (const output of response.output) {
    if (!output || typeof output !== 'object')
      throw new InternalAgentProviderError(
        'provider_response_invalid',
        'Gateway returned an invalid internal Agent response.'
      );
    if (output.type === 'message') {
      if (!Array.isArray(output.content)) {
        throw new InternalAgentProviderError(
          'provider_response_invalid',
          'Gateway returned invalid message content.'
        );
      }
      for (const rawPart of output.content) {
        const part = record(rawPart);
        if (part?.type !== 'output_text' || typeof part.text !== 'string') {
          throw new InternalAgentProviderError(
            'provider_response_invalid',
            'Gateway returned unsupported message content.'
          );
        }
        content.push({ type: 'text', text: part.text });
      }
      truncated ||= output.status === 'incomplete';
      continue;
    }
    if (output.type === 'function_call') {
      if (
        typeof output.call_id !== 'string' ||
        !output.call_id ||
        typeof output.name !== 'string' ||
        !output.name ||
        typeof output.arguments !== 'string'
      ) {
        throw new InternalAgentProviderError(
          'provider_response_invalid',
          'Gateway returned invalid Tool calls.'
        );
      }
      const name =
        aliasToCanonical.get(output.name) ??
        (RESPONSES_TOOL_NAME_PATTERN.test(output.name) && !canonicalToAlias.has(output.name)
          ? output.name
          : UNAVAILABLE_TOOL_NAME);
      let args: unknown;
      try {
        args = JSON.parse(output.arguments);
      } catch (cause) {
        throw new InternalAgentProviderError(
          'provider_response_invalid',
          'Gateway returned invalid Tool arguments.',
          { cause }
        );
      }
      content.push({
        type: 'toolCall',
        callId: output.call_id,
        name,
        arguments: args,
      });
      continue;
    }
    if (output.type === 'compaction') {
      throw new InternalAgentProviderError(
        'provider_response_invalid',
        'Internal Agent inference cannot consume a compaction checkpoint.'
      );
    }
  }
  if (content.length === 0)
    throw new InternalAgentProviderError(
      'provider_response_invalid',
      'Gateway returned empty internal Agent content.'
    );
  return { role: 'assistant', content, truncated };
}

/** Checks the same wire projection used by dispatch, without a Provider effect or context mutation. */
export function assertInternalAgentContextFits(
  request: Pick<InternalAgentProviderRequest, 'systemPrompt' | 'messages' | 'tools'>,
  contextLimit: number | undefined,
  outputReserve: number | undefined
): void {
  const { providerInput, providerTools } = projectInternalAgentRequest(request);
  assertPhysicalContextFits(
    { instructions: request.systemPrompt, input: providerInput, tools: providerTools },
    contextLimit,
    outputReserve
  );
}

/** Builds the one wire projection for both conservative admission and actual Provider dispatch. */
function projectInternalAgentRequest(
  request: Pick<InternalAgentProviderRequest, 'systemPrompt' | 'messages' | 'tools'>
) {
  // Transport aliases are request-local; only this exact map may restore canonical identity.
  assertOperationNames(request.tools.map(({ name }) => name));
  const canonicalToAlias = new Map<string, string>();
  const aliasToCanonical = new Map<string, string>();
  for (const { name } of request.tools) {
    const alias = operationToolName(name);
    if (
      !RESPONSES_TOOL_NAME_PATTERN.test(alias) ||
      aliasToCanonical.has(alias) ||
      name === UNAVAILABLE_TOOL_NAME ||
      alias === UNAVAILABLE_TOOL_NAME
    ) {
      throw new Error('Internal Agent Tool aliases must be unique Responses function names.');
    }
    canonicalToAlias.set(name, alias);
    aliasToCanonical.set(alias, name);
  }
  const providerInput = request.messages.flatMap((message) =>
    toResponsesInput(message, canonicalToAlias)
  );
  const providerTools = request.tools.map(({ name, description, inputSchema }) => ({
    type: 'function',
    name: canonicalToAlias.get(name)!,
    description,
    parameters: inputSchema,
    // The loop validates the original schema before execution; stock strict generation rewrites optional fields and rejects valid Tool schemas such as goal.task.dispatch's tuple prefixItems.
    strict: false,
  }));
  return { canonicalToAlias, aliasToCanonical, providerInput, providerTools };
}

/** Uses the same local estimate for rolling-window preparation and final serialized text dispatch. */
function assertPhysicalContextFits(
  payload: unknown,
  contextWindowTokens: number | undefined,
  outputReserveTokens: number | undefined,
  continuity?: string
): void {
  try {
    admitModelRequest({ payload, contextWindowTokens, outputReserveTokens, continuity });
  } catch (error) {
    if (error instanceof ModelRequestAdmissionError)
      throw new InternalAgentProviderError(error.code, error.message);
    throw error;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
