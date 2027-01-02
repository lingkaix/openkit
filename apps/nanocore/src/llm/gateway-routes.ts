import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { constants as zlibConstants, zstdDecompress } from 'node:zlib';
import {
  type AgentEnvironmentPackage,
  type ProviderProfile,
  WORKER_RUNTIME_PROVENANCE_FEATURE,
} from '@openkit/config-schema';
import type { PolicyDecision } from '@openkit/policy-kernel';
import {
  type ActorRef,
  type AuditEvent,
  allocateEntityId,
  type GatewayRouteLineageEntry,
  type PolicyEvaluatedRulesV1,
  type PolicyEvaluatedRuleV1,
  REASONING_EFFORT_LEVELS,
  type ReasoningEffort,
  ReasoningEffortSchema,
} from '@openkit/protocol';
import { effectivePolicyStatementDigest } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { resolveAgentAllowedLogicalModelsDeclaration } from '../agents/setup-resolver.js';
import { asApiError } from '../api-errors.js';
import { auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import type { Actor } from '../auth/identity.js';
import type { AuthVariables } from '../auth/middleware.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import {
  readTurnReasoningEffortOffMain,
  writeCapabilityCallCacheOffMain,
} from '../capability/gateway-storage.js';
import {
  type CapabilityCallAdmissionProof,
  type CapabilityLedgerOwner,
  finishCapabilityCall,
  type GatewayCallLedgerBinding,
  recordUsage,
  type StartedCapabilityCall,
  startCapabilityCall,
  writeGatewayRouteLineage,
} from '../capability/usage-ledger.js';
import {
  checkWorkerRawOutputAdmissionOffMain,
  createWorkerRawOutputCoalescer,
  invalidateWorkerRawOutputOffMain,
  observeWorkerRawOutputOffMain,
  settleWorkerRawOutputOffMain,
  WorkerRawOutputAuthorityError,
  WorkerRawOutputBudgetExceededError,
  type WorkerRawOutputTurnWatermark,
} from '../capability/worker-raw-output.js';
import { createWorkerRuntimeOriginRef } from '../capability/worker-runtime-provenance.js';
import type { RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { projectedWorkspaceSettings } from '../config/workspace-config-lookup.js';
import { mayUseThread, workspaceResourcePolicy } from '../history/thread-access.js';
import { getThreadAudience, workspaceHistory } from '../history/work-history.js';
import { isSqliteError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { OperationError } from '../operation-error-core.js';
import { isRoutineBaselineCallAllow } from '../policy/interception.js';
import {
  type AuthorityDataRoot,
  currentWorkspaceAuthority,
  isPublicGatewayUserAuthorized,
  type PublicGatewayUserEvaluation,
  type WorkspaceAuthorityEvaluation,
} from '../policy/operation-authorizer.js';
import {
  type PreparedControlPermissionDecision,
  recordGatewayPolicyDecision,
  recordProductPermissionDecision,
} from '../policy/permission-decisions.js';
import {
  currentWorkerLineageWorkspaceAuthority,
  type SchedulerAdmissionAuthorityRecord,
  selectorForSchedulerAdmission,
} from '../policy/worker-lineage-authorizer.js';
import {
  buildEvaluatedRulesOrUndefined,
  evaluatedRulesOfKernelDecision,
} from '../policy/workspace-access.js';
import {
  type RegistryGatewayProviderResolver,
  type ResolvedLLMProviderConfig,
  resolveLiveProviderProfileAuthority,
} from '../providers/llm-config.js';
import {
  gatewayCapabilitiesForProfile,
  readProviderAdapterId,
} from '../providers/profile-capabilities.js';
import {
  type ProviderCredentialConfigured,
  type ProviderCredentialUseContext,
  ProviderRegistry,
} from '../providers/registry.js';
import type { ProviderCredentialAuthorityChecker } from '../providers/vault-credential-resolver.js';
import {
  type WorkerControlGateway,
  WorkerControlGatewayError,
} from '../runtime/worker-control-gateway.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { providerProblem } from '../turns/turn-error-presentation.js';
import {
  clearGatewayRouteCooldown,
  evictGatewayStickyRoute,
  executeGatewayPlan,
  type GatewayAttemptContext,
  GatewayAttemptFailure,
  type GatewayClock,
  type GatewaySelection,
  type GatewayStickyKey,
  gatewayMemberPathKey,
  isGatewayCancellation,
  LogicalModelRoutesExhaustedError,
  parseGatewayCooldownUntilMs,
  planLogicalModel,
  planLogicalModelAsync,
  recordGatewayRouteCooldown,
  recordGatewayStickySuccess,
  updateGatewayStickyUsage,
} from './gateway-execution.js';
import {
  openServerGatewayCall,
  type ServerWorkCommandBinding,
  withServerGatewayResponseProducer,
} from './gateway-server-work.js';
import { admitModelRequest, ModelRequestAdmissionError } from './model-request-admission.js';
import { GatewayInvalidModelOutputError, GatewayUnsupportedFeatureError } from './pi-ai-client.js';
import type { PiAiFailure, PiAiFailureKind } from './pi-ai-failure.js';

export { LogicalModelRoutesExhaustedError } from './gateway-execution.js';

import { parseUsage, publicGatewayUsage } from './gateway-usage.js';
import {
  collectEmptyPresetReasons,
  hasSelectableAvailableLeaf,
  type LogicalModelSupply,
  type ResolvedLogicalModel,
  resolveEffectiveModelMetadata,
  resolveLogicalModelCatalog,
  resolveLogicalModelSupply,
  resolveProviderModelDiagnostic,
} from './logical-models.js';
import type { ModelCaptureContext } from './model-capture.js';
import {
  type OpenAICompatibleChatCompletionRequest,
  type OpenAICompatibleChatCompletionResponse,
  type OpenAICompatibleChatMessage,
  OpenAICompatibleProviderError,
  type OpenAICompatibleResponsesRequest,
  type OpenAICompatibleResponsesResponse,
} from './openai-compatible-client.js';
import { promptCacheWindowMs, resolveWorkerPromptCacheKey } from './prompt-cache-key.js';
import {
  type LLMGatewayDispatchContext,
  type LLMGatewayProviderDispatcher,
  type ProviderHttpErrorDiagnostic,
  resolveGatewaySubscriptionModels,
} from './provider-dispatcher.js';
import type {
  CachedSubscriptionQuotaSnapshot,
  ProviderSubscriptionAccountManager,
} from './provider-subscription-accounts.js';
import { digestLlmSystemPrompt } from './system-prompt-digest.js';
import {
  readWorkerInferenceRuntimeHint,
  type WorkerInferenceRuntimeHint,
} from './worker-inference-runtime-hint.js';
import { isWorkerInferenceToolList } from './worker-inference-tool-policy.js';

const GatewayChatCompletionRequestSchema = z
  .object({
    model: z.string().min(1),
    messages: z
      .array(
        z
          .object({
            role: z.enum(['system', 'developer', 'user', 'assistant', 'tool']),
            content: z.union([z.string(), z.array(z.unknown()), z.null()]),
            tool_call_id: z.string().optional(),
          })
          .passthrough()
      )
      .min(1),
    stream: z.boolean().optional(),
    reasoning_effort: ReasoningEffortSchema.optional(),
  })
  .passthrough();
const GatewayResponsesRequestSchema = z
  .object({
    model: z.string().min(1),
    input: z.union([z.string(), z.array(z.unknown())]),
    stream: z.boolean().optional(),
    reasoning: z
      .object({ effort: ReasoningEffortSchema.optional() })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();
const WORKER_INFERENCE_BODY_LIMIT_BYTES = 16 * 1024 * 1024;
const WORKER_INFERENCE_HEARTBEAT_INTERVAL_MS = 1000;
const SOURCE_CANCEL_TIMEOUT_MS = 3_000;
const WORKER_INFERENCE_HEARTBEAT_SSE = ': openkit-worker-inference-heartbeat\n\n';

/** Public LLM gateway lineage accepted from `metadata.openkit`. */
interface PublicLlmGatewayLineage {
  /** Workspace that owns the gateway request. */
  workspaceId: string;
  /** Thread lineage when available. */
  threadId?: string;
  /** Turn lineage when available. */
  turnId?: string;
  /** Item lineage when available. */
  itemId?: string;
  /** Agent lineage when available. */
  agentId?: string;
  /** AgentSession lineage when available. */
  launchId?: string;
  /** Client-supplied request id used for durable idempotency. */
  requestId?: string;
  /** Workspace source ids attributed to the call. */
  sourceIds?: string[];
}

/** Started durable LLM gateway call with its workspace database handle. */
interface DurableLlmGatewayCall extends GatewayCallLedgerBinding {
  /** Whether the capability call and database handle already reached a terminal boundary. */
  finished: boolean;
  /** Value-free raw-source failure retained even when public stream framing changes. */
  rawOutputFailureCode?: 'worker_raw_output_exhausted' | 'worker_raw_output_unavailable';
  /** Releases process-local inference cancellation ownership after the durable call settles. */
  onFinished?: () => void;
  /** Seals exact native observation before terminal status becomes visible. */
  beforeFinished?: (
    status: 'succeeded' | 'failed' | 'denied' | 'aborted' | 'timed-out'
  ) => Promise<void>;
  /** Rechecks live authority after every storage wait and before Provider contact or disclosure. */
  assertAuthority?: () => void | Promise<void>;
}

/**
 * Starts one durable public LLM gateway call when the call is attributable.
 *
 * @param input Provider, request, and storage context.
 * @returns Started call or null when durable attribution is unavailable.
 */
async function startPublicLlmGatewayCall(input: {
  /** Exact authenticated actor that authorized the workspace call. */
  authorityActor: ActorRef;
  /** Authenticated credential used to resolve the owning store (S3 §4.4). */
  requestActor?: Actor;
  /** Non-secret credential identity from the same authenticated request. */
  authentication: NonNullable<AuditEvent['authentication']>;
  /** Optional Core data root for durable off-Main storage. */
  coreDb?: AuthorityDataRoot;
  serverWork?: ServerWorkCommandBinding | undefined;
  retainProducer?: ((terminal: Promise<void>) => void) | undefined;
  logicalModelId: string;
  assertAuthority: () => void | Promise<void>;
  /** Gateway endpoint family. */
  endpoint: 'chat_completions' | 'responses';
  /** Request identifier shared across admission evidence and capability ledger. */
  requestId?: string | undefined;
  /** S3 §4.4 XOR baseline or decision admission proof from the actual Policy evaluation. */
  admissionProof?: CapabilityCallAdmissionProof | undefined;
  /** Governed winning PermissionDecision stored atomically with the call when not baseline. */
  decision?: PreparedControlPermissionDecision | undefined;
  /** Require complete baseline or decision proof before opening the call for dispatch. */
  requireAdmissionProof?: boolean | undefined;
  /** OpenAI-compatible request metadata. */
  metadata: unknown;
  /** Pre-adapter Chat Completions or Responses request. */
  request: unknown;
}): Promise<DurableLlmGatewayCall | null> {
  if (!input.coreDb) {
    return null;
  }

  const lineage = resolvePublicLlmGatewayLineage(input.requestActor, input.metadata);
  if (!lineage) {
    const serverWorkCall = await openServerGatewayCall(input.serverWork, {
      logicalModelId: input.logicalModelId,
      assertAuthority: input.assertAuthority,
      ...(input.decision !== undefined ? { decision: input.decision } : {}),
      ...(input.admissionProof !== undefined ? { admissionProof: input.admissionProof } : {}),
      ...(input.requireAdmissionProof !== undefined
        ? { requireAdmissionProof: input.requireAdmissionProof }
        : {}),
      systemPromptDigest: digestLlmSystemPrompt({
        endpoint: input.endpoint,
        request: input.request,
      }),
      context: {
        owner: { kind: 'server' },
        authorityActor: input.authorityActor,
        authentication: input.authentication,
        capabilityId: `llm.${input.endpoint}`,
        family: 'llm',
        operation: input.endpoint,
        providerRef: null,
        redactionClass: 'metadata-only',
        requestId: input.requestId ?? readPublicGatewayRequestId(input.metadata) ?? randomUUID(),
        serviceRef: 'llm-gateway',
        summary: `Public ${input.endpoint} LLM gateway call. Model capture unavailable: no Turn admission.`,
      },
    });
    let resolveProducer: (() => void) | undefined;
    if (input.retainProducer) {
      const producerPromise = new Promise<void>((resolve) => {
        resolveProducer = resolve;
      });
      input.retainProducer(producerPromise);
    }
    return {
      call: serverWorkCall.call,
      workspaceDb: { scope: 'core', dataRoot: input.coreDb.dataRoot },
      serverWorkCall,
      finished: false,
      ...(resolveProducer ? { onFinished: resolveProducer } : {}),
    };
  }
  const workspaceDb: Extract<CapabilityLedgerOwner, { readonly scope: 'workspace' }> = {
    scope: 'workspace',
    dataRoot: input.coreDb.dataRoot,
    workspaceId: lineage.workspaceId,
  };

  const call = await startPublicLlmGatewayCallOnOwner(workspaceDb, { ...input, lineage });

  return {
    call,
    finished: false,
    workspaceDb,
  };
}

/** Admits the complete public Gateway tuple through its existing database owner. */
async function startPublicLlmGatewayCallOnOwner(
  workspaceDb: Extract<CapabilityLedgerOwner, { readonly scope: 'workspace' }>,
  input: Pick<
    Parameters<typeof startPublicLlmGatewayCall>[0],
    | 'authorityActor'
    | 'authentication'
    | 'endpoint'
    | 'requestId'
    | 'admissionProof'
    | 'decision'
    | 'requireAdmissionProof'
    | 'request'
  > & {
    readonly lineage: NonNullable<ReturnType<typeof readPublicLlmGatewayLineage>>;
  }
): Promise<DurableLlmGatewayCall['call']> {
  const { lineage } = input;
  const callInput = {
    agentId: lineage?.agentId ?? null,
    launchId: lineage?.launchId ?? null,
    authorityActor: input.authorityActor,
    authentication: input.authentication,
    capabilityId: `llm.${input.endpoint}`,
    family: 'llm',
    itemId: lineage?.itemId ?? null,
    operation: input.endpoint,
    providerRef: null,
    redactionClass: 'metadata-only',
    requestId: lineage?.requestId ?? input.requestId ?? randomUUID(),
    serviceRef: 'llm-gateway',
    sourceIds: lineage?.sourceIds ?? [],
    summary:
      lineage?.threadId && lineage?.turnId
        ? `Public ${input.endpoint} LLM gateway call.`
        : `Public ${input.endpoint} LLM gateway call. Model capture unavailable: no Turn admission.`,
    threadId: lineage?.threadId ?? null,
    turnId: lineage?.turnId ?? null,
  };
  const systemPromptDigest = digestLlmSystemPrompt({
    endpoint: input.endpoint,
    request: input.request,
  });
  return startCapabilityCall({
    ...callInput,
    family: 'llm',
    workspaceDb,
    workspaceId: workspaceDb.workspaceId,
    ...(input.decision !== undefined ? { decision: input.decision } : {}),
    ...(input.admissionProof !== undefined ? { admissionProof: input.admissionProof } : {}),
    ...(input.requireAdmissionProof !== undefined
      ? { requireAdmissionProof: input.requireAdmissionProof }
      : {}),
    freshSystemPromptDigest: systemPromptDigest,
    singleUseRequestId: true,
  });
}

/** Selects capture lineage only after the route has authenticated and authorized the exact owner. */
function captureForCall(
  call: DurableLlmGatewayCall | null,
  corr: string,
  attempt: number
): ModelCaptureContext | undefined {
  const lineage = call?.call.context;
  if (!call || !lineage?.threadId || !lineage.turnId) return undefined;
  return {
    owner: call.workspaceDb,
    threadId: lineage.threadId,
    turnId: lineage.turnId,
    corr,
    attempt,
    capabilityCallId: call.call.id,
    runtimeOriginRef: lineage.runtimeOriginRef ?? null,
  };
}

/** Reads only the exact persisted admission; current Agent defaults never supply bound inference effort. */
async function recordedEffortForCall(
  call: DurableLlmGatewayCall | null
): Promise<ReasoningEffort | undefined> {
  const lineage = call?.call.context;
  if (!call || call.workspaceDb.scope !== 'workspace' || !lineage?.threadId || !lineage.turnId) {
    return undefined;
  }
  const info = await readTurnReasoningEffortOffMain(call.workspaceDb.dataRoot, {
    workspaceId: call.workspaceDb.workspaceId,
    threadId: lineage.threadId,
    turnId: lineage.turnId,
  });
  return info ?? undefined;
}

/** Replaces only the endpoint's effort control, preserving other admitted reasoning fields and omission. */
function withGatewayEffort<T extends Record<string, unknown>>(
  request: T,
  endpoint: WorkerInferenceEndpoint,
  effectiveEffort: ReasoningEffort | undefined
): T {
  if (
    effectiveEffort === undefined &&
    (endpoint === 'chat_completions'
      ? request.reasoning_effort === undefined
      : !request.reasoning ||
        typeof request.reasoning !== 'object' ||
        !('effort' in request.reasoning))
  )
    return request;
  const output = { ...request };
  if (endpoint === 'chat_completions') {
    delete output.reasoning_effort;
    if (effectiveEffort !== undefined) Object.assign(output, { reasoning_effort: effectiveEffort });
  } else {
    const reasoning = request.reasoning;
    if (reasoning && typeof reasoning === 'object' && !Array.isArray(reasoning)) {
      const rest = { ...reasoning } as Record<string, unknown>;
      delete rest.effort;
      if (effectiveEffort !== undefined) rest.effort = effectiveEffort;
      if (Object.keys(rest).length) Object.assign(output, { reasoning: rest });
      else delete output.reasoning;
    } else if (effectiveEffort !== undefined)
      Object.assign(output, { reasoning: { effort: effectiveEffort } });
  }
  return output;
}

/** Fits against the existing resolver's member levels; no control means a truthful Provider default. */
function fitGatewayEffort(
  provider: ResolvedLLMProviderConfig,
  model: string,
  effort: {
    requested?: ReasoningEffort;
    recorded?: ReasoningEffort;
    binding?: 'primary' | 'auxiliary';
  }
): Pick<
  Extract<GatewayRouteLineageEntry, { kind: 'attempt' }>,
  'requestedEffort' | 'effectiveEffort' | 'effectiveEffortReason'
> {
  const metadata = resolveProviderModelDiagnostic(
    {
      id: provider.id,
      kind: 'direct',
      displayName: provider.displayName,
      models: [...provider.models],
      ...(provider.vendor ? { vendor: provider.vendor } : {}),
      ...(provider.modelMetadata ? { modelMetadata: provider.modelMetadata } : {}),
    },
    model
  );
  const primaryTurn = effort.binding === 'primary' && effort.recorded !== undefined;
  const chosen = primaryTurn ? effort.recorded : (effort.requested ?? effort.recorded);
  const requested = effort.requested === undefined ? {} : { requestedEffort: effort.requested };
  const overrideReason =
    primaryTurn && effort.requested !== undefined && effort.requested !== effort.recorded
      ? ({ effectiveEffortReason: 'recorded_turn_effort_overrides_request' } as const)
      : {};
  if (metadata.reasoning.value !== true)
    return { ...requested, effectiveEffortReason: 'model_without_reasoning' };
  const levels = metadata.reasoningEffortLevels.value;
  if (!levels?.length)
    return { ...requested, effectiveEffortReason: 'provider_default_no_options' };
  if (chosen === undefined)
    return { ...requested, effectiveEffortReason: 'provider_default_no_effort' };
  const effectiveEffort =
    levels.find(
      (level) => REASONING_EFFORT_LEVELS.indexOf(level) >= REASONING_EFFORT_LEVELS.indexOf(chosen)
    ) ?? levels[levels.length - 1]!;
  return { ...requested, ...overrideReason, effectiveEffort };
}

/**
 * Records durable usage for one LLM gateway response.
 *
 * @param input Started call and response usage.
 */
async function recordLlmGatewayUsage(input: {
  /** Started durable call. */
  durableCall: DurableLlmGatewayCall | null;
  /** Provider selected for the call. */
  provider: ResolvedLLMProviderConfig;
  /** Model requested by the client. */
  model: string;
  /** Resolved provider-native model dispatched for this measurement. */
  providerModel: string;
  /** Provider usage payload. */
  usage: unknown;
}): Promise<string[]> {
  if (!input.durableCall || input.durableCall.finished) {
    return [];
  }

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
            modelId: input.model,
            providerModel: input.providerModel,
            providerRef: input.provider.id,
            quantity: record.quantity,
            source: record.source,
            unit: record.unit,
          },
        ]
      : []
  );

  if (!records.length) {
    return [];
  }

  return recordUsage({
    call: input.durableCall.call,
    records,
    workspaceDb: input.durableCall.workspaceDb,
    ...(input.durableCall.serverWorkCall
      ? { serverWorkCall: input.durableCall.serverWorkCall }
      : {}),
  });
}

/**
 * Marks an LLM gateway call terminal and closes its workspace database.
 *
 * @param durableCall Started durable call, when any.
 * @param status Terminal status.
 * @param errorCode Stable error code for non-success calls.
 * @param beforeDisclosure Rechecks authority after settlement while the owner read is still open.
 */
async function finishDurableLlmGatewayCall(
  durableCall: DurableLlmGatewayCall | null,
  status: 'succeeded' | 'failed' | 'denied' | 'aborted' | 'timed-out',
  errorCode?: string,
  beforeDisclosure?: () => void | Promise<void>
): Promise<void> {
  if (!durableCall || durableCall.finished) {
    return;
  }
  await durableCall.beforeFinished?.(status);
  durableCall.finished = true;
  const failureCode = durableCall.rawOutputFailureCode ?? errorCode;

  try {
    await finishCapabilityCall({
      callId: durableCall.call.id,
      ...(failureCode ? { errorCode: failureCode } : {}),
      status: durableCall.rawOutputFailureCode && status === 'succeeded' ? 'failed' : status,
      workspaceDb: durableCall.workspaceDb,
      ...(durableCall.serverWorkCall ? { serverWorkCall: durableCall.serverWorkCall } : {}),
    });
    if (beforeDisclosure) await beforeDisclosure();
  } finally {
    durableCall.onFinished?.();
  }
  // A dispatcher result is not native coverage. Refuse a non-stream success before its
  // response escapes; committed streams retain their existing terminal error boundary.
  if (status === 'succeeded' && durableCall.rawOutputFailureCode) {
    if (durableCall.rawOutputFailureCode === 'worker_raw_output_exhausted')
      throw new WorkerRawOutputBudgetExceededError();
    throw new WorkerRawOutputAuthorityError();
  }
}

/**
 * Finalizes a call after SSE headers have started without exposing persistence failures.
 *
 * @param durableCall Durable capability call, when attributable.
 * @param status Terminal capability status.
 * @param errorCode Optional stable failure or cancellation code.
 */
async function finishDurableLlmGatewayStreamCall(
  durableCall: DurableLlmGatewayCall | null,
  status: 'succeeded' | 'failed' | 'aborted' | 'timed-out',
  errorCode?: string
): Promise<void> {
  try {
    await finishDurableLlmGatewayCall(durableCall, status, errorCode);
  } catch {
    // Response framing owns the post-header boundary and must remain product-safe.
  }
}

/**
 * Reads public LLM gateway attribution from OpenAI-compatible metadata.
 *
 * @param metadata Request metadata object.
 * @returns Durable lineage when workspace attribution is present.
 * @throws When an explicit Workspace identifier is not a non-empty string.
 */
function readPublicLlmGatewayLineage(metadata: unknown): PublicLlmGatewayLineage | null {
  if (!metadata || typeof metadata !== 'object') {
    return null;
  }

  const openkit = (metadata as Record<string, unknown>).openkit;

  if (!openkit || typeof openkit !== 'object') {
    return null;
  }

  const record = openkit as Record<string, unknown>;
  if (!Object.hasOwn(record, 'workspaceId')) return null;
  const workspaceId = z.string().trim().min(1).parse(record.workspaceId);

  const threadId = readPublicGatewayString(record.threadId);
  const turnId = readPublicGatewayString(record.turnId);
  const itemId = readPublicGatewayString(record.itemId);
  const agentId = readPublicGatewayString(record.agentId);
  const launchId = readPublicGatewayString(record.launchId);
  const requestId = readPublicGatewayString(record.requestId);
  const sourceIds = readPublicGatewayStringArray(record.sourceIds);

  return {
    workspaceId,
    ...(agentId ? { agentId } : {}),
    ...(launchId ? { launchId } : {}),
    ...(itemId ? { itemId } : {}),
    ...(requestId ? { requestId } : {}),
    ...(sourceIds ? { sourceIds } : {}),
    ...(threadId ? { threadId } : {}),
    ...(turnId ? { turnId } : {}),
  };
}

/**
 * Checks current Workspace authority for one explicitly attributed public Gateway call.
 *
 * @param input Authenticated actor, request metadata, and current Core authority.
 * @returns True only when explicit Workspace attribution is present but no longer authorized.
 */
/**
 * Resolves the owning store lineage for public `/v1/chat/completions` and `/v1/responses` calls
 * from the authenticated credential and optional metadata (S3 §4.4).
 *
 * A Workspace-scoped Token (`workspace` or `workspace-readonly`) MUST target one exact authorized
 * Workspace (W) and NEVER falls back to C: ambiguous (multiple Workspaces without selection),
 * missing (empty scope), or contradictory bindings are refused. Direct API calls never manufacture
 * a Thread or Turn.
 */
function resolvePublicLlmGatewayLineage(
  requestActor: Actor | undefined,
  metadata: unknown
): PublicLlmGatewayLineage | null {
  const metadataLineage = readPublicLlmGatewayLineage(metadata);
  if (
    requestActor?.kind === 'token' &&
    (requestActor.tokenScope === 'workspace' || requestActor.tokenScope === 'workspace-readonly')
  ) {
    const allowed = requestActor.tokenWorkspaceIds ?? [];
    if (metadataLineage) {
      if (!allowed.includes(metadataLineage.workspaceId)) {
        throw new OpenAICompatibleProviderError({
          ...WORKSPACE_ACCESS_DENIED,
          type: 'invalid_request_error',
        });
      }
      return metadataLineage;
    }
    if (allowed.length === 1) {
      return {
        workspaceId: allowed[0]!,
      };
    }
    throw new OpenAICompatibleProviderError({
      code: 'workspace_scope_ambiguous',
      message:
        allowed.length === 0
          ? 'Workspace-scoped Token has no authorized Workspace binding.'
          : 'Workspace-scoped Token spans multiple Workspaces; specify metadata.openkit.workspaceId.',
      status: 400,
      type: 'invalid_request_error',
    });
  }
  return metadataLineage;
}

/** Reads optional caller-supplied `metadata.openkit.requestId` without requiring `workspaceId`. */
function readPublicGatewayRequestId(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined;
  const openkit = (metadata as Record<string, unknown>).openkit;
  if (!openkit || typeof openkit !== 'object') return undefined;
  return readPublicGatewayString((openkit as Record<string, unknown>).requestId);
}

interface PublicGatewayAdmissionResult {
  readonly allowed: boolean;
  readonly ownerScope: 'server' | 'workspace';
  readonly workspaceId: string | null;
  readonly lineage: PublicLlmGatewayLineage | null;
  readonly proofUnavailable?: boolean | undefined;
  readonly admissionProof?: CapabilityCallAdmissionProof | undefined;
  readonly decision?: PreparedControlPermissionDecision | undefined;
  readonly denialDecision?: PreparedControlPermissionDecision | undefined;
}

function mergeKernelEvaluatedRules(
  decisions: readonly PolicyDecision[],
  extraRules: readonly PolicyEvaluatedRuleV1[] = []
): PolicyEvaluatedRulesV1 | undefined {
  const entries: PolicyEvaluatedRuleV1[] = [...extraRules];
  for (const decision of decisions) {
    const rules = evaluatedRulesOfKernelDecision(decision);
    if (rules === undefined) return undefined;
    entries.push(...rules);
  }
  return buildEvaluatedRulesOrUndefined(entries);
}

function buildPublicGatewayPreparedDecision(input: {
  readonly endpoint: 'chat_completions' | 'responses';
  readonly result: 'allow' | 'deny';
  readonly reasonCode: string;
  readonly policySnapshotId: string;
  readonly actor: ActorRef;
  readonly ownerScope: 'server' | 'workspace';
  readonly workspaceId: string | null;
  readonly logicalModelId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly lineage?: PublicLlmGatewayLineage | null | undefined;
  readonly decidingUserId?: string | undefined;
  readonly evaluatedRules?: PolicyEvaluatedRulesV1 | undefined;
  readonly decisions: readonly PolicyDecision[];
}): PreparedControlPermissionDecision {
  const action = `llm.gateway.${input.endpoint}`;
  const route = input.endpoint === 'responses' ? '/v1/responses' : '/v1/chat/completions';
  const matchedAssociations = [
    ...new Set(input.decisions.flatMap((d) => d.trace.matchedAssociations)),
  ];
  const matchedProhibitions = [
    ...new Set(input.decisions.flatMap((d) => d.trace.matchedProhibitions)),
  ];
  return {
    decisionId: allocateEntityId('pd'),
    policyEngineVersion: 'nanocore-policy:v1',
    policySnapshotId: input.policySnapshotId,
    subjectSummary: {
      actor: input.actor,
      ...(input.decidingUserId ? { decidingUserId: input.decidingUserId } : {}),
    },
    action,
    resourceSummary:
      input.ownerScope === 'workspace' && input.workspaceId
        ? {
            kind: 'workspace',
            workspaceId: input.workspaceId,
            route,
            ...(input.logicalModelId ? { logicalModelId: input.logicalModelId } : {}),
          }
        : {
            kind: 'server',
            route,
            ...(input.logicalModelId ? { logicalModelId: input.logicalModelId } : {}),
          },
    contextSummary: {
      route,
      ...(input.requestId ? { requestId: input.requestId } : {}),
      ...(input.lineage?.threadId ? { threadId: input.lineage.threadId } : {}),
      ...(input.lineage?.turnId ? { turnId: input.lineage.turnId } : {}),
      kernelTrace: { matchedAssociations, matchedProhibitions },
    },
    result: input.result,
    reasonCode: input.reasonCode,
    enforcementPoint: action,
    ...(input.evaluatedRules !== undefined ? { evaluatedRules: input.evaluatedRules } : {}),
    auditActor: input.actor,
    now: new Date().toISOString(),
  };
}

async function recordPublicGatewayDenialDecision(
  coreDb: AuthorityDataRoot,
  ownerScope: 'server' | 'workspace',
  workspaceId: string | null,
  decision: PreparedControlPermissionDecision
): Promise<void> {
  const base = {
    decisionId: decision.decisionId,
    policyEngineVersion: decision.policyEngineVersion,
    policySnapshotId: decision.policySnapshotId,
    subjectSummary: decision.subjectSummary,
    action: decision.action,
    resourceSummary: decision.resourceSummary,
    contextSummary: decision.contextSummary,
    result: decision.result,
    reasonCode: decision.reasonCode,
    enforcementPoint: decision.enforcementPoint,
    ...(decision.evaluatedRules !== undefined ? { evaluatedRules: decision.evaluatedRules } : {}),
    ...(decision.auditActor !== undefined ? { auditActor: decision.auditActor } : {}),
    now: new Date(decision.now),
  };
  if (ownerScope === 'workspace' && workspaceId) {
    await recordProductPermissionDecision({
      ...base,
      ownerScope: 'workspace',
      workspaceId,
      workspaceDb: { scope: 'workspace', dataRoot: coreDb.dataRoot, workspaceId },
    });
    return;
  }
  await recordProductPermissionDecision({
    ...base,
    ownerScope: 'server',
    workspaceId: null,
    coreDb,
  });
}

async function evaluatePublicGatewayAdmission(input: {
  /** Fresh authenticated actor responsible for the pending provider effect. */
  actor: ActorRef;
  /** Actual authenticated credential, preserved for every live authority recheck. */
  requestActor: Actor;
  /** Optional Core data root containing current Workspace authority. */
  coreDb?: AuthorityDataRoot;
  /** Current loaded runtime configuration snapshot for resource Policy evaluation. */
  runtimeConfig: () => RuntimeConfigSnapshot;
  /** OpenAI-compatible request metadata. */
  metadata: unknown;
  /** Public Gateway endpoint when evaluating a model call (omitted on discovery `/v1/models`). */
  endpoint?: 'chat_completions' | 'responses' | undefined;
  /** Requested logical model ID for deciding evidence when known. */
  logicalModelId?: string | undefined;
  /** Request identifier shared with the call ledger when known. */
  requestId?: string | undefined;
}): Promise<PublicGatewayAdmissionResult> {
  const lineage = resolvePublicLlmGatewayLineage(input.requestActor, input.metadata);
  const ownerScope = lineage ? 'workspace' : 'server';
  const workspaceId = lineage?.workspaceId ?? null;
  const selectorActor =
    input.requestActor.kind === 'token'
      ? {
          kind: 'token' as const,
          userId: input.requestActor.userId,
          tokenId: input.requestActor.tokenId,
        }
      : input.requestActor.kind === 'session'
        ? {
            kind: 'session' as const,
            userId: input.requestActor.userId,
            sessionId: input.requestActor.sessionId,
            ...(input.requestActor.adminTokenId
              ? { adminTokenId: input.requestActor.adminTokenId }
              : {}),
          }
        : undefined;

  if (!input.coreDb) {
    return { allowed: false, ownerScope, workspaceId, lineage };
  }
  const { coreDb } = input;

  if (!lineage) {
    let serverEval: PublicGatewayUserEvaluation | undefined;
    const allowed = await withWorkerWorkspaceMembership(
      coreDb,
      {
        mode: 'none',
        ...(selectorActor ? { actor: selectorActor } : {}),
        extraUserIds: [input.requestActor.userId],
      },
      () =>
        isPublicGatewayUserAuthorized(coreDb, input.requestActor, {
          onEvaluation: (event) => {
            serverEval = event;
          },
        })
    );
    if (!allowed) {
      let denialDecision: PreparedControlPermissionDecision | undefined;
      if (
        input.endpoint &&
        serverEval &&
        serverEval.effect !== 'allow' &&
        serverEval.policyRevision
      ) {
        const decisions = serverEval.decisions.map((d) => d.decision);
        const evaluatedRules = mergeKernelEvaluatedRules(decisions);
        const reasonCode = decisions.some((d) => d.reasons.some((r) => r.code === 'restriction'))
          ? 'prohibited'
          : 'not_granted';
        denialDecision = buildPublicGatewayPreparedDecision({
          endpoint: input.endpoint,
          result: 'deny',
          reasonCode,
          policySnapshotId: serverEval.policyRevision,
          actor: input.actor,
          ownerScope: 'server',
          workspaceId: null,
          logicalModelId: input.logicalModelId,
          requestId: input.requestId,
          lineage: null,
          decidingUserId: serverEval.decidingUserId,
          evaluatedRules,
          decisions,
        });
      }
      return {
        allowed: false,
        ownerScope: 'server',
        workspaceId: null,
        lineage: null,
        ...(denialDecision ? { denialDecision } : {}),
      };
    }
    if (!input.endpoint) {
      return { allowed: true, ownerScope: 'server', workspaceId: null, lineage: null };
    }
    if (!serverEval?.policyRevision) {
      return {
        allowed: true,
        ownerScope: 'server',
        workspaceId: null,
        lineage: null,
        proofUnavailable: true,
      };
    }
    const decisions = serverEval.decisions.map((d) => d.decision);
    const evaluatedRules = mergeKernelEvaluatedRules(decisions);
    const isBaseline = isRoutineBaselineCallAllow({
      forAdmittedCall: true,
      requiresDecisionRow: false,
      current: true,
      result: 'allow',
      kernelEvaluated: decisions.length > 0,
      evaluatedRules,
      participantCount: 0,
      consumedCount: 0,
      humanApproved: false,
      hasDelegation: serverEval.hasIssuerLineage,
      hasApprovalLineage: false,
    });
    if (isBaseline) {
      return {
        allowed: true,
        ownerScope: 'server',
        workspaceId: null,
        lineage: null,
        admissionProof: {
          kind: 'baseline',
          policySnapshotId: serverEval.policyRevision,
          enforcementPoint: `llm.gateway.${input.endpoint}`,
        },
      };
    }
    const decision = buildPublicGatewayPreparedDecision({
      endpoint: input.endpoint,
      result: 'allow',
      reasonCode: 'granted',
      policySnapshotId: serverEval.policyRevision,
      actor: input.actor,
      ownerScope: 'server',
      workspaceId: null,
      logicalModelId: input.logicalModelId,
      requestId: input.requestId,
      lineage: null,
      evaluatedRules,
      decisions,
    });
    return {
      allowed: true,
      ownerScope: 'server',
      workspaceId: null,
      lineage: null,
      decision,
      admissionProof: {
        kind: 'decision',
        admissionDecisionId: decision.decisionId,
      },
    };
  }

  let workspaceEval: WorkspaceAuthorityEvaluation | undefined;
  const threadEvaluatedRules: PolicyEvaluatedRuleV1[] = [];
  let threadGoverned = false;
  const allowed = await withWorkerWorkspaceMembership(
    coreDb,
    {
      mode: 'workspace',
      workspaceId: lineage.workspaceId,
      memberUserIds: [input.requestActor.userId],
      ...(selectorActor ? { actor: selectorActor } : {}),
    },
    async () => {
      const authority = currentWorkspaceAuthority(
        coreDb,
        lineage.workspaceId,
        input.actor,
        'llm.gateway.use',
        true,
        input.requestActor,
        {
          onEvaluation: (event) => {
            workspaceEval = event;
          },
        }
      );
      if (!authority) return false;
      if (lineage.threadId && lineage.turnId) {
        if (input.actor.kind !== 'user') return false;
        const audience = await getThreadAudience(
          workspaceHistory(coreDb.dataRoot, lineage.workspaceId, CORE_CALLER),
          lineage.threadId
        );
        if (
          !audience ||
          !mayUseThread(
            { dataRoot: coreDb.dataRoot, runtimeConfig: { current: input.runtimeConfig } },
            { kind: 'public', actor: input.requestActor },
            lineage.workspaceId,
            audience,
            'thread.read'
          )
        ) {
          return false;
        }
        const wsPolicy = workspaceResourcePolicy(coreDb, lineage.workspaceId);
        if (wsPolicy && wsPolicy.statements.length > 0) {
          const threadChain = new Set([lineage.threadId, ...audience.ancestorThreadIds]);
          for (const stmt of wsPolicy.statements) {
            if (stmt.state === 'inactive') continue;
            const targetsThread = stmt.scope.resources.some(
              (r) =>
                r.kind === 'container' &&
                r.container.owner.kind === 'workspace' &&
                r.container.owner.workspaceId === lineage.workspaceId &&
                (r.container.kind === 'thread' || r.container.kind === 'goal') &&
                threadChain.has(r.container.id)
            );
            if (targetsThread) {
              threadGoverned = true;
              threadEvaluatedRules.push({
                document: 'workspace',
                statementId: stmt.id,
                digest: effectivePolicyStatementDigest(stmt, wsPolicy),
                role: 'decided',
              });
            }
          }
        }
      }
      return true;
    }
  );

  if (!allowed) {
    let denialDecision: PreparedControlPermissionDecision | undefined;
    if (
      input.endpoint &&
      workspaceEval &&
      workspaceEval.decision.effect !== 'allow' &&
      workspaceEval.policyRevision
    ) {
      const evaluatedRules = mergeKernelEvaluatedRules([workspaceEval.decision]);
      const reasonCode = workspaceEval.decision.reasons.some((r) => r.code === 'restriction')
        ? 'prohibited'
        : 'not_granted';
      denialDecision = buildPublicGatewayPreparedDecision({
        endpoint: input.endpoint,
        result: 'deny',
        reasonCode,
        policySnapshotId: workspaceEval.policyRevision,
        actor: input.actor,
        ownerScope: 'workspace',
        workspaceId: lineage.workspaceId,
        logicalModelId: input.logicalModelId,
        requestId: input.requestId ?? lineage.requestId,
        lineage,
        evaluatedRules,
        decisions: [workspaceEval.decision],
      });
    }
    return {
      allowed: false,
      ownerScope: 'workspace',
      workspaceId: lineage.workspaceId,
      lineage,
      ...(denialDecision ? { denialDecision } : {}),
    };
  }
  if (!input.endpoint) {
    return { allowed: true, ownerScope: 'workspace', workspaceId: lineage.workspaceId, lineage };
  }
  if (!workspaceEval?.policyRevision) {
    return {
      allowed: true,
      ownerScope: 'workspace',
      workspaceId: lineage.workspaceId,
      lineage,
      proofUnavailable: true,
    };
  }
  const evaluatedRules = mergeKernelEvaluatedRules([workspaceEval.decision], threadEvaluatedRules);
  const isBaseline = isRoutineBaselineCallAllow({
    forAdmittedCall: true,
    requiresDecisionRow: threadGoverned,
    current: true,
    result: 'allow',
    kernelEvaluated: true,
    evaluatedRules,
    participantCount: 0,
    consumedCount: 0,
    humanApproved: false,
    hasDelegation: workspaceEval.hasIssuerLineage === true,
    hasApprovalLineage: false,
  });
  if (isBaseline) {
    return {
      allowed: true,
      ownerScope: 'workspace',
      workspaceId: lineage.workspaceId,
      lineage,
      admissionProof: {
        kind: 'baseline',
        policySnapshotId: workspaceEval.policyRevision,
        enforcementPoint: `llm.gateway.${input.endpoint}`,
      },
    };
  }
  const decision = buildPublicGatewayPreparedDecision({
    endpoint: input.endpoint,
    result: 'allow',
    reasonCode: 'granted',
    policySnapshotId: workspaceEval.policyRevision,
    actor: input.actor,
    ownerScope: 'workspace',
    workspaceId: lineage.workspaceId,
    logicalModelId: input.logicalModelId,
    requestId: input.requestId ?? lineage.requestId,
    lineage,
    evaluatedRules,
    decisions: [workspaceEval.decision],
  });
  return {
    allowed: true,
    ownerScope: 'workspace',
    workspaceId: lineage.workspaceId,
    lineage,
    decision,
    admissionProof: {
      kind: 'decision',
      admissionDecisionId: decision.decisionId,
    },
  };
}

async function publicGatewayAuthorityDenied(input: {
  /** Fresh authenticated actor responsible for the pending provider effect. */
  actor: ActorRef;
  /** Actual authenticated credential, preserved for every live authority recheck. */
  requestActor: Actor;
  /** Optional Core data root containing current Workspace authority. */
  coreDb?: AuthorityDataRoot;
  /** Current loaded runtime configuration snapshot for resource Policy evaluation. */
  runtimeConfig: () => RuntimeConfigSnapshot;
  /** OpenAI-compatible request metadata. */
  metadata: unknown;
}): Promise<boolean> {
  return !(await evaluatePublicGatewayAdmission(input)).allowed;
}

/**
 * Reads a non-empty metadata string.
 *
 * @param value Candidate metadata value.
 * @returns Trimmed string when present.
 */
function readPublicGatewayString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Reads a metadata string array.
 *
 * @param value Candidate metadata value.
 * @returns Trimmed string array when present.
 */
function readPublicGatewayStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const values = value.flatMap((item) => {
    const text = readPublicGatewayString(item);

    return text ? [text] : [];
  });

  return values.length ? [...new Set(values)].sort() : undefined;
}

/** Worker-only OpenAI-compatible inference endpoint family. */
type WorkerInferenceEndpoint = 'chat_completions' | 'responses';

/** Authoritative worker inference route carried by one trusted AEP. */
type WorkerInferenceLlmRoute = AgentEnvironmentPackage['llm']['routes'][number];

/** Stable worker inference route error projected without internal gateway details. */
class WorkerInferenceRouteError extends Error {
  /** Machine-readable worker inference error code. */
  public readonly code: string;
  /** HTTP status for the worker-facing response. */
  public readonly status: number;
  /** Existing OpenAI-compatible error category. */
  public readonly type: 'invalid_request_error' | 'provider_error';

  /**
   * Creates one worker inference route error.
   *
   * @param code Stable machine-readable code.
   * @param message Product-safe error message.
   * @param status HTTP response status.
   * @param type Existing public error category.
   */
  public constructor(
    code: string,
    message: string,
    status: number,
    type: 'invalid_request_error' | 'provider_error' = 'invalid_request_error',
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'WorkerInferenceRouteError';
    this.code = code;
    this.status = status;
    this.type = type;
  }
}

/** Stable public Gateway error used when caller cancellation wins provider dispatch. */
class GatewayRequestCancelledError extends Error {
  /** OpenAI-compatible cancellation code. */
  public readonly code = 'gateway_request_cancelled';
  /** HTTP status used by disconnected or explicitly cancelling clients. */
  public readonly status = 499;
  /** OpenAI-compatible error category. */
  public readonly type = 'request_cancelled';

  /** Creates one product-safe Gateway cancellation error. */
  public constructor() {
    super('Gateway request was cancelled.');
    this.name = 'GatewayRequestCancelledError';
  }
}

/**
 * Reads and parses one bounded worker inference JSON request.
 *
 * @param request Worker HTTP request.
 * @returns Parsed JSON value.
 * @throws WorkerInferenceRouteError for unsupported or invalid representations.
 */
async function parseWorkerInferenceJsonRequest(request: Request): Promise<unknown> {
  const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') {
    throw new WorkerInferenceRouteError(
      'worker_inference_unsupported_media_type',
      'Worker inference requires application/json.',
      415
    );
  }

  const contentEncoding = (request.headers.get('content-encoding') ?? 'identity')
    .trim()
    .toLowerCase();
  if (contentEncoding !== 'identity' && contentEncoding !== 'zstd') {
    throw new WorkerInferenceRouteError(
      'worker_inference_unsupported_content_encoding',
      'Worker inference content encoding is unsupported.',
      415
    );
  }

  const encoded = await readBoundedWorkerInferenceBody(request);
  const decoded =
    contentEncoding === 'zstd' ? await decompressWorkerInferenceBody(encoded) : encoded;
  let text: string;

  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(decoded);
  } catch {
    throw invalidWorkerInferenceRequest();
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw invalidWorkerInferenceRequest();
  }
}

/**
 * Reads request bytes without allowing encoded input to exceed the transport limit.
 *
 * @param request Worker HTTP request.
 * @returns Encoded request bytes.
 */
async function readBoundedWorkerInferenceBody(request: Request): Promise<Uint8Array> {
  const contentLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > WORKER_INFERENCE_BODY_LIMIT_BYTES) {
    throw workerInferencePayloadTooLarge();
  }

  if (!request.body) {
    return new Uint8Array();
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const result = await reader.read();
      if (result.done) {
        break;
      }

      totalBytes += result.value.byteLength;
      if (totalBytes > WORKER_INFERENCE_BODY_LIMIT_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw workerInferencePayloadTooLarge();
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return body;
}

/**
 * Decompresses one bounded Zstd request using Node's native implementation.
 *
 * @param encoded Encoded Zstd bytes.
 * @returns Decoded bytes within the transport limit.
 */
async function decompressWorkerInferenceBody(encoded: Uint8Array): Promise<Uint8Array> {
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      zstdDecompress(
        encoded,
        {
          maxOutputLength: WORKER_INFERENCE_BODY_LIMIT_BYTES,
          params: { [zlibConstants.ZSTD_d_windowLogMax]: 24 },
        },
        (error, result) => {
          if (error) {
            reject(error);
            return;
          }
          resolve(result);
        }
      );
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
      throw workerInferencePayloadTooLarge();
    }
    throw invalidWorkerInferenceRequest();
  }
}

/**
 * Creates the stable invalid worker representation error.
 *
 * @returns Invalid-request error.
 */
function invalidWorkerInferenceRequest(): WorkerInferenceRouteError {
  return new WorkerInferenceRouteError(
    'worker_inference_invalid_request',
    'Worker inference request is invalid.',
    400
  );
}

/**
 * Creates the stable worker inference size-limit error.
 *
 * @returns Payload-too-large error.
 */
function workerInferencePayloadTooLarge(): WorkerInferenceRouteError {
  return new WorkerInferenceRouteError(
    'worker_inference_payload_too_large',
    'Worker inference request exceeds the size limit.',
    413
  );
}

/**
 * Starts one AEP-attributed worker inference capability call.
 *
 * @param input Trusted package, route, endpoint, and durable storage context.
 * @returns Started durable capability call.
 * @throws WorkerInferenceRouteError when durable attribution cannot be established.
 */
async function startWorkerInferenceCall(input: {
  /** Existing call identity registered for cancellation before native publication. */
  readonly callId: string;
  /** Optional Core data root used to locate workspace storage off Main. */
  readonly coreDb?: AuthorityDataRoot;
  /** Authenticated Agent Environment Package. */
  readonly environmentPackage: AgentEnvironmentPackage;
  /** Worker inference endpoint family. */
  readonly endpoint: WorkerInferenceEndpoint;
  /** AEP-selected provider reference. */
  readonly providerRef: string | null;
  /** Product-safe runtime origin reference when provenance is required. */
  readonly runtimeOriginRef: string | null;
  /** Product-safe runtime cache lineage reference when explicitly reported. */
  readonly runtimeCacheLineageRef: string | null;
  /** Whether this request used request-scoped cache isolation. */
  readonly cacheDegraded: boolean;
  /** Pre-adapter Chat Completions or Responses request. */
  readonly request: unknown;
}): Promise<
  DurableLlmGatewayCall & {
    workspaceDb: Extract<CapabilityLedgerOwner, { readonly scope: 'workspace' }>;
    call: StartedCapabilityCall;
  }
> {
  if (!input.coreDb) {
    throw new WorkerInferenceRouteError(
      'worker_inference_unavailable',
      'Worker inference durable attribution is unavailable.',
      503
    );
  }

  const { environmentPackage } = input;
  const { scope } = environmentPackage;
  const workspaceDb: Extract<CapabilityLedgerOwner, { readonly scope: 'workspace' }> = {
    scope: 'workspace',
    dataRoot: input.coreDb.dataRoot,
    workspaceId: scope.workspaceId,
  };

  try {
    const call = await startCapabilityCall({
      workspaceDb,
      callId: input.callId,
      workspaceId: scope.workspaceId,
      initializeRaw: true,

      agentId: environmentPackage.agent.agentId,
      launchId: scope.launchId,
      authorityActor: scope.triggerActor,
      capabilityId: `llm.${input.endpoint}`,
      family: 'llm',
      itemId: scope.itemId ?? null,
      operation: input.endpoint,
      packageSnapshotId: environmentPackage.snapshotId,
      providerRef: input.providerRef,
      redactionClass: 'metadata-only',
      requestId: randomUUID(),
      runtimeCacheLineageRef: input.runtimeCacheLineageRef,
      runtimeOriginRef: input.runtimeOriginRef,
      serviceRef: 'worker-inference-gateway',
      sourceIds: [],
      summary: input.cacheDegraded
        ? `Worker ${input.endpoint} inference gateway call with request-scoped cache isolation.`
        : `Worker ${input.endpoint} inference gateway call.`,
      threadId: scope.threadId,
      turnId: scope.turnId,

      freshSystemPromptDigest: digestLlmSystemPrompt({
        endpoint: input.endpoint,
        request: input.request,
      }),
    });
    if (!call.inserted) throw new WorkerRawOutputAuthorityError();

    return {
      call,
      finished: false,
      workspaceDb,
    };
  } catch (cause) {
    throw new WorkerInferenceRouteError(
      'worker_inference_unavailable',
      'Worker inference durable attribution is unavailable.',
      503,
      undefined,
      { cause }
    );
  }
}

/** Top-level request fields whose presence would supply private runtime authority. */
const WORKER_INFERENCE_FORBIDDEN_FIELDS = [
  'access_token',
  'agentId',
  'launchId',
  'agent_id',
  'launch_id',
  'apiKey',
  'api_key',
  'authorization',
  'automationId',
  'automation_id',
  'background',
  'budget',
  'budgets',
  'cacheKey',
  'cache_key',
  'client_secret',
  'conversation',
  'credential',
  'credentialRef',
  'credential_ref',
  'credentials',
  'lineage',
  'itemId',
  'item_id',
  'modelId',
  'model_id',
  'openkit',
  'organizationId',
  'organization_id',
  'packageId',
  'packageSnapshotId',
  'package_id',
  'package_snapshot_id',
  'policy',
  'policies',
  'policyRef',
  'policySnapshotId',
  'policy_ref',
  'policy_snapshot_id',
  'provider',
  'providerId',
  'providerInstanceId',
  'providerRef',
  'provider_id',
  'provider_instance_id',
  'provider_ref',
  'providerSelection',
  'provider_selection',
  'previous_response_id',
  'requestId',
  'request_id',
  'routeId',
  'route_id',
  'scope',
  'secret',
  'secretRef',
  'secret_ref',
  'secrets',
  'service_tier',
  'sourceId',
  'source_id',
  'sourceIds',
  'source_ids',
  'snapshotId',
  'snapshot_id',
  'threadId',
  'thread_id',
  'token',
  'turnId',
  'turn_id',
  'userId',
  'user_id',
  'vault',
  'vaultGrantId',
  'vault_grant_id',
  'workspaceId',
  'workspace_id',
] as const;

/**
 * Rejects request headers that attempt to supply OpenKit authority.
 *
 * @param headers Worker request headers.
 */
function rejectWorkerInferenceAuthorityHeaders(headers: Headers): void {
  headers.forEach((_value, name) => {
    if (name.toLowerCase().startsWith('x-openkit-')) {
      throw workerInferenceLineageMismatch();
    }
  });
}

/**
 * Rejects caller authority aliases and rebuilds a provider request from one trusted AEP.
 *
 * @param input Parsed OpenAI-compatible worker request.
 * @param route AEP-selected provider route.
 * @returns Sanitized request safe to pass to the shared provider dispatcher.
 */
function sanitizeWorkerInferenceRequest(
  input: Record<string, unknown>,
  route: WorkerInferenceLlmRoute
): Record<string, unknown> {
  const request = { ...input };
  if (Object.hasOwn(request, 'model') && request.model !== route.model) {
    throw workerInferenceLineageMismatch();
  }

  if (Object.hasOwn(request, 'store') && request.store !== false) {
    throw workerInferenceLineageMismatch();
  }

  for (const field of WORKER_INFERENCE_FORBIDDEN_FIELDS) {
    if (Object.hasOwn(request, field)) {
      throw workerInferenceLineageMismatch();
    }
  }
  rejectProviderExecutedWorkerTools(request.tools);

  request.metadata = sanitizeWorkerInferenceMetadata(request.metadata);
  if (request.metadata === undefined) {
    delete request.metadata;
  }

  delete request.openkit_runtime_hint;
  delete request.client_metadata;
  delete request.promptCacheKey;
  delete request.prompt_cache_key;
  delete request.safety_identifier;
  delete request.sessionId;
  delete request.session_id;
  delete request.user;
  request.model = route.model;
  request.store = false;
  request.stream = request.stream ?? false;

  return request;
}

/**
 * Rejects provider-executed tools while preserving local function and shell declarations.
 *
 * @param tools OpenAI-compatible tool declarations.
 */
function rejectProviderExecutedWorkerTools(tools: unknown): void {
  if (tools === undefined) {
    return;
  }
  if (!isWorkerInferenceToolList(tools)) {
    throw workerInferenceLineageMismatch();
  }
}

/**
 * Rejects OpenKit authority and preserves ordinary metadata.
 *
 * @param metadata Caller metadata.
 * @returns Metadata without caller authority.
 */
function sanitizeWorkerInferenceMetadata(metadata: unknown): Record<string, unknown> | undefined {
  if (metadata === undefined) {
    return undefined;
  }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new WorkerInferenceRouteError(
      'worker_inference_invalid_request',
      'Worker inference metadata must be an object.',
      400
    );
  }

  const sanitized = { ...(metadata as Record<string, unknown>) };
  if (Object.hasOwn(sanitized, 'openkit')) {
    throw workerInferenceLineageMismatch();
  }
  return sanitized;
}

/**
 * Creates the stable error used for caller attempts to override AEP authority.
 *
 * @returns Worker inference lineage mismatch error.
 */
function workerInferenceLineageMismatch(): WorkerInferenceRouteError {
  return new WorkerInferenceRouteError(
    'worker_inference_lineage_mismatch',
    'Worker inference request authority does not match the authenticated package.',
    403
  );
}

/**
 * Requires the trusted relay capability and one AEP-authorized logical model route.
 *
 * @param environmentPackage Authenticated Agent Environment Package.
 * @param logicalModelId Worker-requested logical model id.
 * @returns AEP-owned inference route.
 */
function requireTrustedWorkerInferenceRoute(
  environmentPackage: AgentEnvironmentPackage,
  logicalModelId: string
): WorkerInferenceLlmRoute {
  const trustedRelay = environmentPackage.backend.requiredCapabilities.includes(
    'trusted-worker-inference-relay'
  );

  if (
    !trustedRelay ||
    environmentPackage.llm.mode !== 'gateway' ||
    environmentPackage.llm.routes.length === 0 ||
    environmentPackage.llm.routes.some(
      (route) =>
        route.credentialVisibility !== 'placeholder' ||
        route.endpoint.upstream?.kind !== 'nanocore-gateway'
    )
  ) {
    throw new WorkerInferenceRouteError(
      'worker_inference_unauthorized',
      'Worker inference requires a trusted relay package.',
      401
    );
  }

  const route = environmentPackage.llm.routes.find(
    (candidate) => candidate.model === logicalModelId
  );
  if (!route) {
    throw new WorkerInferenceRouteError(
      'worker_logical_model_not_allowed',
      'Worker logical model is not allowed by its environment package.',
      403
    );
  }
  return route;
}

const WORKER_INFERENCE_STORAGE_MESSAGE = 'NanoHost Worker control storage is unavailable.';

function isWorkerInferenceStorageRefusal(error: unknown): error is WorkerControlGatewayError {
  return (
    error instanceof WorkerControlGatewayError &&
    error.status === 503 &&
    error.code === 'worker_observation_storage_unavailable'
  );
}

/**
 * Converts worker inference failures into stable OpenAI-compatible envelopes.
 *
 * @param error Unknown route or provider failure.
 * @returns Sanitized worker-facing response.
 */
function asWorkerInferenceError(error: unknown): Response {
  if (
    error instanceof WorkerRawOutputBudgetExceededError ||
    error instanceof WorkerRawOutputAuthorityError
  ) {
    return asWorkerInferenceError(
      new WorkerInferenceRouteError(
        error instanceof WorkerRawOutputBudgetExceededError
          ? 'worker_raw_output_exhausted'
          : 'worker_raw_output_unavailable',
        error.message,
        error instanceof WorkerRawOutputBudgetExceededError ? 409 : 503
      )
    );
  }
  if (error instanceof WorkerInferenceRouteError) {
    return Response.json(
      {
        error: {
          code: error.code,
          message: error.message,
          type: error.type,
        },
      },
      { status: error.status }
    );
  }

  if (isWorkerInferenceStorageRefusal(error)) {
    return Response.json(
      {
        error: {
          code: error.code,
          message: WORKER_INFERENCE_STORAGE_MESSAGE,
          type: 'service_unavailable',
        },
      },
      { status: error.status }
    );
  }

  if (error instanceof WorkerControlGatewayError) {
    if (error.status === 503) {
      return Response.json(
        {
          error: {
            code: 'worker_inference_unavailable',
            message:
              'OpenKit could not check the access of this Worker right now. Try the request again.',
            type: 'service_unavailable',
          },
        },
        { status: 503 }
      );
    }
    return Response.json(
      {
        error: {
          code: 'worker_inference_unauthorized',
          message: 'Worker inference authorization failed.',
          type: 'invalid_request_error',
        },
      },
      { status: error.status === 403 ? 403 : 401 }
    );
  }

  if (error instanceof z.ZodError || error instanceof SyntaxError) {
    return Response.json(
      {
        error: {
          code: 'worker_inference_invalid_request',
          message: 'Worker inference request is invalid.',
          type: 'invalid_request_error',
        },
      },
      { status: 400 }
    );
  }

  if (
    localContextExceeded(error) ||
    error instanceof GatewayAttemptFailure ||
    (error as { failure?: PiAiFailure } | null)?.failure ||
    error instanceof LogicalModelRoutesExhaustedError ||
    error instanceof GatewayUnsupportedFeatureError ||
    error instanceof OpenAICompatibleProviderError
  ) {
    return asOpenAIGatewayError(error);
  }

  return Response.json(
    {
      error: {
        code: 'worker_inference_request_failed',
        message: 'Worker inference request failed.',
        type: 'invalid_request_error',
      },
    },
    { status: 400 }
  );
}

/**
 * Converts gateway dispatch failures into OpenAI-compatible error envelopes.
 * Exhaustion exposes only the final closed kind; selection without an attempt omits cause.
 */
function asOpenAIGatewayError(error: unknown): Response {
  if (
    error instanceof OperationError &&
    (error.code === 'operation_storage_unavailable' ||
      error.code === 'policy_admission_unavailable' ||
      error.code === 'authority_snapshot_unavailable')
  ) {
    return Response.json(
      {
        error: {
          message:
            error.code === 'operation_storage_unavailable'
              ? 'Gateway work storage is unavailable.'
              : error.message,
          type: 'provider_error',
          code: error.code,
        },
      },
      { status: 503 }
    );
  }

  if (error instanceof LogicalModelRoutesExhaustedError) {
    return Response.json(
      {
        error: {
          message: error.message,
          type: error.type,
          code: error.code,
          ...(error.cause === undefined ? {} : { cause: error.cause }),
        },
      },
      { status: error.status }
    );
  }

  if (error instanceof GatewayRequestCancelledError) {
    return Response.json(
      {
        error: {
          message: error.message,
          type: error.type,
          code: error.code,
        },
      },
      { status: error.status }
    );
  }

  if (error instanceof GatewayUnsupportedFeatureError) {
    return Response.json(
      {
        error: {
          message: 'Requested features are not supported by the Gateway.',
          type: 'invalid_request_error',
          code: error.code,
        },
      },
      { status: error.status }
    );
  }

  if (error instanceof OpenAICompatibleProviderError) {
    // These existing public refusals can now precede dispatch after the native evidence wait.
    // Keep their declared status and fixed messages rather than the generic request failure.
    const refusals: Record<string, { message: string; status: number; type: string }> = {
      agent_work_paused: {
        message: 'Agent work is paused by a server administrator.',
        status: 503,
        type: 'invalid_request_error',
      },
      model_not_configured: {
        message: 'Requested logical model is not configured.',
        status: 400,
        type: 'invalid_request_error',
      },
      workspace_access_denied: {
        message: 'Workspace access denied.',
        status: 403,
        type: 'invalid_request_error',
      },
      gateway_not_configured: {
        message: 'Gateway logical model configuration is unavailable.',
        status: 503,
        type: 'provider_error',
      },
    };
    const refusal = Object.hasOwn(refusals, error.code) ? refusals[error.code] : undefined;
    if (refusal)
      return Response.json(
        { error: { message: refusal.message, type: refusal.type, code: error.code } },
        { status: refusal.status }
      );
  }

  if (localContextExceeded(error)) {
    return Response.json(
      {
        error: {
          code: 'gateway_request_context_exceeded',
          type: 'invalid_request_error',
          message: gatewayProviderFailureMessage('gateway_request_context_exceeded'),
        },
      },
      { status: 400 }
    );
  }

  const failure = (error as { failure?: PiAiFailure } | null)?.failure;
  if (failure) {
    const code = GATEWAY_FAILURE_CODES[failure.kind];
    const status = invalidOutput(error)
      ? 502
      : (failure.status ??
        (
          {
            auth_rejected: 401,
            quota_exhausted: 429,
            rate_limited: 429,
            provider_unavailable: 503,
            cancelled: 499,
          } as Partial<Record<PiAiFailureKind, number>>
        )[failure.kind] ??
        400);
    return Response.json(
      {
        error: {
          code,
          type: failure.kind === 'unsupported' ? 'invalid_request_error' : 'provider_error',
          message: gatewayProviderFailureMessage(code),
        },
      },
      { status }
    );
  }

  return Response.json(
    {
      error: {
        message: 'Gateway request failed.',
        type: 'invalid_request_error',
        code: 'gateway_request_failed',
      },
    },
    { status: 400 }
  );
}

/**
 * Gateway streaming endpoint family used for terminal SSE normalization.
 */
type GatewayStreamingEndpoint = 'chat_completions' | 'responses';

/** Terminal behavior owned by one Gateway SSE response wrapper. */
interface GatewayTerminalStreamOptions {
  /** Durable capability call completed with the stream, when attributable. */
  readonly durableCall?: DurableLlmGatewayCall | null;
  /** Stable ledger error code used when downstream consumption is cancelled. */
  readonly cancellationCode?: string;
  /** Envelope ledger error code used as the projection fallback when upstream streaming fails. */
  readonly failureCode?: string;
  /** Optional product-safe SSE message that hides internal provider details. */
  readonly failureMessage?: string;
  /** Optional interval that emits worker-safe SSE comments while the upstream is idle. */
  readonly heartbeatIntervalMs?: number;
  /** Request cancellation signal used to distinguish aborts from provider failures. */
  readonly signal?: AbortSignal;
  /** Records the Worker diagnostic and returns its durable failure code. */
  readonly onFailure?: (error: unknown) => string | undefined;
}

/**
 * Wraps a provider SSE stream so post-start read failures become terminal SSE events.
 *
 * @param stream Upstream or bridged provider SSE stream.
 * @param endpoint Gateway endpoint family being streamed.
 * @param options Durable completion, cancellation, and error-normalization options. Non-cancelled failures store the classified OpenKit code with `failureCode` as the uncoded fallback.
 * @returns Stream that preserves bytes and appends a terminal error event on read failure.
 */
function normalizeGatewayTerminalStream(
  stream: ReadableStream<Uint8Array>,
  endpoint: GatewayStreamingEndpoint,
  options: GatewayTerminalStreamOptions = {}
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const reader = stream.getReader();
  let pendingRead: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  let released = false;
  let terminal = false;
  let terminalFailureCode: string | undefined;
  let responseCompleted = false;
  let frames = '';
  const decoder = new TextDecoder();

  /** Retains terminal frames after delivery checks so disconnect does not replace their outcome. */
  function observeTerminalFrames(chunk: Uint8Array): void {
    frames += decoder.decode(chunk, { stream: true });
    let boundary = /\r?\n\r?\n/.exec(frames);
    while (boundary?.index !== undefined) {
      const data = frames
        .slice(0, boundary.index)
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      try {
        const event = JSON.parse(data);
        if (
          event?.error ||
          event?.type === 'response.failed' ||
          event?.response?.status === 'failed'
        ) {
          const code = event.error?.code ?? event.response?.error?.code;
          const fallback = options.failureCode ?? 'llm_gateway_stream_failed';
          if (terminalFailureCode === undefined) {
            terminalFailureCode =
              typeof code === 'string' &&
              (Object.values(GATEWAY_FAILURE_CODES).includes(code) ||
                isInnerStreamDiagnosticCode(code))
                ? code
                : fallback;
            // A public failure code supplies no upstream status or replay evidence.
            const kind =
              Object.entries(GATEWAY_FAILURE_CODES).find(
                ([, publicCode]) => publicCode === terminalFailureCode
              )?.[0] ?? 'unknown';
            options.onFailure?.({ failure: { kind, settled: false } });
          }
        } else if (endpoint === 'responses' && event?.type === 'response.completed') {
          responseCompleted = true;
        }
      } catch {
        /* Non-JSON comments and DONE carry no Responses outcome. */
      }
      frames = frames.slice(boundary.index + boundary[0].length);
      boundary = /\r?\n\r?\n/.exec(frames);
    }
  }

  /** Releases the upstream reader lock exactly once. */
  function releaseReader(): void {
    if (released) {
      return;
    }
    released = true;
    reader.releaseLock();
  }

  const source = {
    async cancel(reason: unknown) {
      if (terminal) {
        return;
      }
      terminal = true;

      try {
        await reader.cancel(reason);
      } finally {
        try {
          await finishDurableLlmGatewayStreamCall(
            options.durableCall ?? null,
            terminalFailureCode ? 'failed' : responseCompleted ? 'succeeded' : 'aborted',
            terminalFailureCode ??
              (responseCompleted
                ? undefined
                : (options.cancellationCode ?? 'llm_gateway_cancelled'))
          );
        } finally {
          releaseReader();
        }
      }
    },
    async pull(controller: ReadableStreamDefaultController<Uint8Array>) {
      if (terminal) {
        return;
      }

      let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
      let result: ReadableStreamReadResult<Uint8Array> | null = null;
      try {
        pendingRead ??= reader.read();
        result = options.heartbeatIntervalMs
          ? await Promise.race([
              pendingRead,
              new Promise<null>((resolve) => {
                heartbeatTimer = setTimeout(resolve, options.heartbeatIntervalMs, null);
              }),
            ])
          : await pendingRead;
        if (result && !result.done) await options.durableCall?.assertAuthority?.();
      } catch (error) {
        if (terminal) {
          return;
        }
        terminal = true;
        if (result && !result.done) {
          pendingRead = null;
          await reader.cancel(error).catch(() => undefined);
        }
        const cancelled = isGatewayCancellation(error, options.signal);
        if (cancelled && responseCompleted && terminalFailureCode === undefined) {
          try {
            await finishDurableLlmGatewayStreamCall(options.durableCall ?? null, 'succeeded');
          } finally {
            releaseReader();
          }
          controller.close();
          return;
        }
        const envelopeFailureCode = options.failureCode ?? 'llm_gateway_stream_failed';
        const workerCode =
          !cancelled && terminalFailureCode === undefined ? options.onFailure?.(error) : undefined;
        try {
          await finishDurableLlmGatewayStreamCall(
            options.durableCall ?? null,
            terminalFailureCode
              ? 'failed'
              : cancelled
                ? 'aborted'
                : isGatewayTimeout(error)
                  ? 'timed-out'
                  : 'failed',
            terminalFailureCode ??
              (cancelled
                ? (options.cancellationCode ?? 'llm_gateway_cancelled')
                : (workerCode ?? projectGatewayFailure(error, envelopeFailureCode).code))
          );
        } finally {
          releaseReader();
        }
        controller.enqueue(
          encoder.encode(
            createGatewayTerminalErrorSse(
              error,
              endpoint,
              options.failureMessage,
              cancelled ? 'aborted' : 'error',
              cancelled ? (options.cancellationCode ?? 'llm_gateway_cancelled') : undefined
            )
          )
        );
        controller.close();
        return;
      } finally {
        if (heartbeatTimer) {
          clearTimeout(heartbeatTimer);
        }
      }

      if (terminal) {
        return;
      }
      if (result === null) {
        controller.enqueue(encoder.encode(WORKER_INFERENCE_HEARTBEAT_SSE));
        return;
      }
      pendingRead = null;
      if (result.done) {
        terminal = true;
        try {
          await finishDurableLlmGatewayStreamCall(
            options.durableCall ?? null,
            terminalFailureCode ? 'failed' : 'succeeded',
            terminalFailureCode
          );
        } finally {
          releaseReader();
        }
        controller.close();
        return;
      }

      observeTerminalFrames(result.value);
      controller.enqueue(result.value);
    },
  };
  if (options.durableCall?.serverWorkCall && options.durableCall.onFinished) {
    // Downstream readers can pull or cancel outside the request's producer context.
    source.pull = AsyncLocalStorage.bind(source.pull);
    source.cancel = AsyncLocalStorage.bind(source.cancel);
  }
  return new ReadableStream(source);
}

/**
 * Completes one non-streaming or pre-response call according to its cancellation signal.
 *
 * @param durableCall Durable capability call, when attributable.
 * @param error Provider or transport failure.
 * @param signal Request cancellation signal.
 * @param failureCode Stable ordinary failure code.
 * @param cancellationCode Stable cancellation code.
 * @param workerErrorCode Fixed reason known to Core for a Worker's call.
 * @returns True when cancellation caused the failure.
 */
async function finishDurableLlmGatewayFailure(
  durableCall: DurableLlmGatewayCall | null,
  error: unknown,
  signal: AbortSignal,
  failureCode: string,
  cancellationCode: string,
  workerErrorCode?: string
): Promise<boolean> {
  const cancelled = isGatewayCancellation(error, signal);
  await finishDurableLlmGatewayCall(
    durableCall,
    cancelled ? 'aborted' : isGatewayTimeout(error) ? 'timed-out' : 'failed',
    cancelled
      ? cancellationCode
      : isWorkerInferenceStorageRefusal(error)
        ? error.code
        : error instanceof GatewayUnsupportedFeatureError ||
            (error as { failure?: PiAiFailure } | null)?.failure?.kind === 'unsupported'
          ? 'unsupported_gateway_feature'
          : (workerErrorCode ??
            (error instanceof LogicalModelRoutesExhaustedError ? error.code : failureCode))
  );
  return cancelled;
}

/** Returns whether the provider failure proves a timeout rather than a generic failure. */
function isGatewayTimeout(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'TimeoutError') ||
    (error instanceof OpenAICompatibleProviderError &&
      (error.status === 408 || error.status === 504))
  );
}

/** OpenKit-owned inner stream diagnostics preserved by the fixed failure projection. */
const INNER_STREAM_DIAGNOSTIC_CODES = new Set([
  'provider_stream_truncated',
  'provider_stream_failed',
]);

/**
 * Returns whether one failure code is an allowlisted inner stream diagnostic.
 *
 * @param code Candidate failure code.
 * @returns True when the code must be preserved on durable capability metadata.
 */
function isInnerStreamDiagnosticCode(code: string): boolean {
  return INNER_STREAM_DIAGNOSTIC_CODES.has(code);
}

/**
 * Projects a classified failure onto the fixed public Gateway error vocabulary.
 *
 * @param code Classified durable or public failure code.
 * @param publicFallback Public stream class used when the classified code is inner-only.
 * @returns Code allowed on public JSON or SSE.
 */
function publicGatewayFailureCode(code: string, publicFallback: string): string {
  return isInnerStreamDiagnosticCode(code) ? publicFallback : code;
}

/**
 * Creates an OpenAI-compatible terminal SSE error payload with a stable stop reason.
 *
 * @param error Unknown stream read error.
 * @param endpoint Gateway endpoint family being streamed.
 * @param failureMessage Optional stable worker-facing failure message.
 * @param stopReason Stable terminal stop reason.
 * @param errorCode Optional stable error-code override.
 * @returns Terminal SSE bytes as text.
 */
function createGatewayTerminalErrorSse(
  error: unknown,
  endpoint: GatewayStreamingEndpoint,
  failureMessage?: string,
  stopReason: 'error' | 'aborted' = 'error',
  errorCode?: string
): string {
  const normalized = projectGatewayFailure(error, 'gateway_stream_failed');
  const publicCode =
    errorCode ?? publicGatewayFailureCode(normalized.code, 'gateway_stream_failed');
  const payload = {
    error: {
      message: isWorkerInferenceStorageRefusal(error)
        ? WORKER_INFERENCE_STORAGE_MESSAGE
        : publicCode === 'gateway_context_overflow' ||
            publicCode === 'gateway_request_context_exceeded'
          ? gatewayProviderFailureMessage(publicCode)
          : (failureMessage ?? gatewayProviderFailureMessage(publicCode)),
      type: normalized.type,
      code: publicCode,
      endpoint,
    },
    stopReason,
  };

  const event =
    endpoint === 'responses'
      ? {
          type: 'response.failed',
          response: { status: 'failed', error: payload.error },
          stopReason,
        }
      : payload;
  return `data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`;
}

/**
 * Projects the boundary failure value into stable public Gateway error identity.
 *
 * Allowlisted inner stream diagnostic codes are preserved for durable capability
 * metadata. Public JSON and SSE still project the fixed Gateway class.
 *
 * @param error Unknown provider or stream failure.
 * @param fallbackCode Stable code used when the boundary reports an unknown kind.
 * @returns Public gateway error type and code.
 */
export function projectGatewayFailure(error: unknown, fallbackCode: string) {
  if (isWorkerInferenceStorageRefusal(error))
    return { type: 'service_unavailable', code: error.code };
  if (localContextExceeded(error))
    return { type: 'invalid_request_error', code: 'gateway_request_context_exceeded' };
  if (error instanceof LogicalModelRoutesExhaustedError)
    return { type: error.type, code: error.code };
  const failure = (error as { failure?: PiAiFailure } | null)?.failure;
  const type = 'provider_error';
  if (invalidOutput(error)) return { type, code: 'provider_error' };
  if (failure)
    return {
      type: failure.kind === 'unsupported' ? 'invalid_request_error' : type,
      code: failure.kind === 'unknown' ? fallbackCode : GATEWAY_FAILURE_CODES[failure.kind],
    };
  if (error instanceof GatewayUnsupportedFeatureError)
    return { type, code: 'gateway_provider_request_invalid' };
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && isInnerStreamDiagnosticCode(code)) return { type, code };
  return { type, code: fallbackCode };
}

/** Fixed public identities project the accepted closed kinds; they never classify upstream evidence. */
const GATEWAY_FAILURE_CODES: Record<PiAiFailureKind, string> = {
  auth_rejected: 'gateway_provider_authentication_failed',
  quota_exhausted: 'gateway_provider_quota_exhausted',
  rate_limited: 'gateway_provider_rate_limited',
  provider_unavailable: 'gateway_provider_unavailable',
  context_overflow: 'gateway_context_overflow',
  unsupported: 'unsupported_gateway_feature',
  output_limit: 'gateway_output_limit',
  refused: 'gateway_provider_refused',
  invalid_request: 'gateway_provider_request_invalid',
  cancelled: 'gateway_request_cancelled',
  unknown: 'provider_error',
};

// Dispatch wraps attempt failures once. A committed stream can still report the original error.
function invalidOutput(error: unknown) {
  const original = error instanceof GatewayAttemptFailure ? error.cause : error;
  return original instanceof GatewayInvalidModelOutputError ? original : undefined;
}

/** Returns the Core pre-dispatch context refusal when a Gateway failure came from local estimation. */
function localContextExceeded(error: unknown): ModelRequestAdmissionError | undefined {
  let current: unknown = error;
  while (current instanceof GatewayAttemptFailure) {
    current = current.cause;
  }
  return current instanceof ModelRequestAdmissionError &&
    current.code === 'internal_agent_context_exceeded'
    ? current
    : undefined;
}

/** Single classification for missing (`400 model_not_configured`) vs broken (`503 gateway_not_configured`) logical model catalog lookups. */
function resolveRequiredLogicalModel(resolve: () => LogicalModelSupply | null): LogicalModelSupply {
  let supply: LogicalModelSupply | null;
  try {
    supply = resolve();
  } catch (cause) {
    throw new OpenAICompatibleProviderError(
      {
        code: 'gateway_not_configured',
        message: 'Gateway logical model configuration is unavailable.',
        status: 503,
        type: 'provider_error',
      },
      { cause }
    );
  }
  if (!supply) {
    throw new OpenAICompatibleProviderError({
      code: 'model_not_configured',
      message: 'Requested logical model is not configured.',
      status: 400,
      type: 'invalid_request_error',
    });
  }
  return supply;
}

/** A Turn can explain the last attempted member even when the public Gateway reports exhaustion. */
export function gatewayProviderProblem(error: unknown) {
  if (localContextExceeded(error)) return providerProblem('gateway_request_context_exceeded');
  const failure = (error as { failure?: PiAiFailure } | null)?.failure;
  if (invalidOutput(error)) return providerProblem('gateway_invalid_model_output');
  const kind =
    error instanceof LogicalModelRoutesExhaustedError
      ? error.cause
      : (failure?.turnKind ?? failure?.kind);
  return providerProblem(kind && GATEWAY_FAILURE_CODES[kind]);
}

/** Classifies trusted exception identity without reading private text or arbitrary fields. */
function workerInferenceExceptionClass(error: unknown) {
  if (error instanceof TypeError) return 'type_error';
  if (error instanceof RangeError) return 'range_error';
  if (error instanceof SyntaxError) return 'syntax_error';
  return error instanceof Error ? 'error' : 'non_error';
}

/** Projects trusted raw-stop identity without exception text or arbitrary codes. */
function workerRawOutputExceptionClass(error: unknown): string {
  if (isSqliteError(error)) return error.code;
  if (error instanceof WorkerRawOutputAuthorityError) return 'raw-authority';
  if (error instanceof WorkerRawOutputBudgetExceededError) return 'budget';
  if (
    error instanceof GatewayUnsupportedFeatureError &&
    error.feature === 'Worker raw output observation'
  )
    return 'raw-observer';
  return 'other';
}

/**
 * Projects one normalized provider failure code onto a fixed public message.
 *
 * @param code Stable OpenKit provider failure code.
 * @returns Generic public message that contains no upstream text.
 */
function gatewayProviderFailureMessage(code: string): string {
  switch (code) {
    case 'gateway_provider_authentication_failed':
      return 'Provider authentication failed.';
    case 'gateway_provider_quota_exhausted':
      return 'Provider quota is exhausted.';
    case 'gateway_provider_refused':
      return 'Provider refused the request.';
    case 'gateway_output_limit':
      return 'Requested output limit is not supported.';
    case 'unsupported_gateway_feature':
      return 'Requested features are not supported by the Gateway.';
    case 'gateway_request_cancelled':
      return 'Request was cancelled.';
    case 'gateway_provider_rate_limited':
      return 'Provider rate limit exceeded.';
    case 'gateway_request_context_exceeded':
      return "Request exceeds OpenKit's estimated model context capacity. Reduce input or retrieve a smaller excerpt.";
    case 'gateway_context_overflow':
      return 'Provider context limit exceeded. Reduce input or retrieve a smaller excerpt.';
    case 'gateway_provider_request_invalid':
      return 'Provider rejected the request.';
    case 'gateway_provider_unavailable':
      return 'Provider is unavailable.';
    case 'gateway_stream_failed':
      return 'Provider stream failed.';
    case 'llm_gateway_cancelled':
    case 'worker_inference_cancelled':
      return 'Request was cancelled.';
    default:
      return 'Provider request failed.';
  }
}

/**
 * Registers token-only worker inference routes backed by AEP authority, with current candidates constrained by the owning Turn's admitted model limits.
 *
 * @param dependencies Hono app, worker identity gateway, dispatcher, and durable storage.
 */
export function registerWorkerInferenceRoutes({
  app,
  isOn,
  providerCredentialAuthority,
  providerCredentialConfigured,
  coreDb,
  llmGatewayDispatcher,
  providerSubscriptionAccountManager,
  readWorkerAdmission,
  resolveGatewayProvider,
  runtimeConfig,
  workerControlGateway,
  onRawOutputStop,
}: {
  /** Hono application receiving the internal routes. */
  readonly app: Hono<{ Variables: AuthVariables }>;
  /** Optional Core data root used for durable capability attribution off Main. */
  readonly coreDb?: AuthorityDataRoot;
  /** Shared provider dispatcher. */
  readonly llmGatewayDispatcher: LLMGatewayProviderDispatcher;
  /** Optional subscription-account supply used by private Gateway routes. */
  readonly providerSubscriptionAccountManager?: ProviderSubscriptionAccountManager;
  /** Uncached non-decrypting live credential authority check for in-flight stream revalidation. */
  readonly providerCredentialAuthority?: ProviderCredentialAuthorityChecker;
  /** Live API-key presence without Vault material resolution. */
  readonly providerCredentialConfigured?: ProviderCredentialConfigured;
  /** Off-Main scheduler admission reader supplied by Execution for Worker lineage authority checks. */
  readonly readWorkerAdmission?: (scope: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly launchId: string;
    readonly packageSnapshotId: string;
  }) => Promise<SchedulerAdmissionAuthorityRecord | null>;
  /** Resolves a private Provider route selected by the current Gateway config. */
  readonly resolveGatewayProvider: RegistryGatewayProviderResolver;
  /** Returns the current hot-reloadable Gateway configuration snapshot. */
  readonly runtimeConfig: () => RuntimeConfigSnapshot;
  /** Worker token and durable lease authority. */
  readonly workerControlGateway: WorkerControlGateway;
  /** Whether the administrators leave this group of entries on. */
  readonly isOn: () => Promise<boolean>;
  /** Existing native stop owner; missing coverage blocks Worker inference before Provider access. */
  readonly onRawOutputStop?: (
    scope: { workspaceId: string; threadId: string; turnId: string },
    reason: 'budget_exhausted' | 'error'
  ) => Promise<void>;
}): void {
  const assertExposureAvailable = async () => {
    if (!(await isOn()))
      throw new WorkerInferenceRouteError(
        'worker_inference_unavailable',
        'Worker inference resource is unavailable.',
        403
      );
  };
  const activeRawCalls = new Map<
    string,
    {
      calls: Map<
        string,
        {
          controller: AbortController;
          call: Pick<DurableLlmGatewayCall, 'rawOutputFailureCode'>;
          cover?: (force?: boolean) => Promise<void>;
        }
      >;
      stopRequested: boolean;
      watermark?: WorkerRawOutputTurnWatermark;
      inFlight?: Promise<void>;
      crossing?: Promise<void>;
      failure?: { error: unknown };
    }
  >();
  /**
   * Handles one authenticated worker inference request.
   *
   * @param c Hono request context.
   * @param endpoint OpenAI-compatible endpoint family.
   * @returns Provider response or stable worker inference error.
   */
  async function handleWorkerInferenceRequest(
    c: Context<{ Variables: AuthVariables }>,
    endpoint: WorkerInferenceEndpoint
  ): Promise<Response> {
    const startedAt = performance.now();
    try {
      const authorization = c.req.header('authorization') ?? null;
      const authenticate = () =>
        workerControlGateway.authenticatePackageToken(authorization, { tokenFamily: 'inference' });
      c.req.raw.signal.throwIfAborted();
      const environmentPackage = await authenticate();
      c.req.raw.signal.throwIfAborted();

      await assertExposureAvailable();
      rejectWorkerInferenceAuthorityHeaders(c.req.raw.headers);
      const json = await parseWorkerInferenceJsonRequest(c.req.raw);
      const input =
        endpoint === 'chat_completions'
          ? GatewayChatCompletionRequestSchema.parse(json)
          : GatewayResponsesRequestSchema.parse(json);
      const route = requireTrustedWorkerInferenceRoute(environmentPackage, input.model);
      let runtimeHint: WorkerInferenceRuntimeHint | undefined;
      try {
        runtimeHint = readWorkerInferenceRuntimeHint(
          input.openkit_runtime_hint,
          environmentPackage.control.adapter.targetRuntime
        );
      } catch {
        throw invalidWorkerInferenceRequest();
      }
      const provenanceRequired = environmentPackage.backend.requiredCapabilities.includes(
        WORKER_RUNTIME_PROVENANCE_FEATURE
      );
      if (provenanceRequired && !runtimeHint) {
        throw invalidWorkerInferenceRequest();
      }
      const sanitized = sanitizeWorkerInferenceRequest(input, route);
      const workerRequestKind = runtimeHint?.requestKind;
      const turnBinding =
        workerRequestKind === 'prewarm' ||
        workerRequestKind === 'compaction' ||
        runtimeHint?.subagentKind !== undefined ||
        runtimeHint?.parentNativeThreadId !== undefined
          ? 'auxiliary'
          : 'primary';
      if (
        turnBinding === 'primary' &&
        route.model !== environmentPackage.llm.preferredLogicalModelId
      ) {
        throw new WorkerInferenceRouteError(
          'worker_logical_model_not_allowed',
          'Worker logical model does not match its Turn selection.',
          403
        );
      }
      const runtimeOriginRef = runtimeHint
        ? createWorkerRuntimeOriginRef(environmentPackage.snapshotId, runtimeHint.nativeThreadId)
        : null;
      const assertAuthority = async (signal = c.req.raw.signal) => {
        signal.throwIfAborted();
        const current = await authenticate();
        signal.throwIfAborted();
        if (
          current.snapshotId !== environmentPackage.snapshotId ||
          !coreDb ||
          !readWorkerAdmission
        ) {
          throw new WorkerInferenceRouteError(
            'worker_inference_unavailable',
            'Worker inference durable attribution is unavailable.',
            503
          );
        }
        const admission = await readWorkerAdmission({
          workspaceId: environmentPackage.scope.workspaceId,
          threadId: environmentPackage.scope.threadId,
          turnId: environmentPackage.scope.turnId,
          launchId: environmentPackage.scope.launchId,
          packageSnapshotId: environmentPackage.snapshotId,
        });
        signal.throwIfAborted();
        const authorized = admission
          ? await withWorkerWorkspaceMembership(
              coreDb,
              selectorForSchedulerAdmission(admission),
              () =>
                currentWorkerLineageWorkspaceAuthority(
                  coreDb,
                  admission,
                  environmentPackage.scope.triggerActor,
                  'llm.gateway.use',
                  true
                )
            )
          : null;
        if (!authorized) {
          throw new WorkerInferenceRouteError(
            'worker_inference_unavailable',
            'Worker inference durable attribution is unavailable.',
            503
          );
        }
        await assertExposureAvailable();
      };
      await assertAuthority();
      const currentConfig = runtimeConfig();
      const resolveSupply = (config: typeof currentConfig) =>
        resolveLogicalModelSupply(
          config,
          route.model,
          providerSubscriptionAccountManager,
          providerCredentialConfigured
        );
      const requiredCapabilities = [endpoint === 'responses' ? 'responses' : 'chat-completions'];
      const pinnedLimits = route.modelParameters
        ? {
            context: route.modelParameters.contextWindow,
            output: route.modelParameters.maxOutputTokens,
          }
        : undefined;
      let isLogicalModelAllowed: ((id: string) => boolean) | undefined;
      const scope = environmentPackage.scope;
      const rawKey = JSON.stringify([scope.workspaceId, scope.threadId, scope.turnId]);
      const rawGroup: NonNullable<ReturnType<typeof activeRawCalls.get>> = activeRawCalls.get(
        rawKey
      ) ?? { calls: new Map(), stopRequested: false };
      activeRawCalls.set(rawKey, rawGroup);
      const rawController = new AbortController();
      const callId = allocateEntityId('cap');
      const rawCall: Pick<DurableLlmGatewayCall, 'rawOutputFailureCode'> = {};
      // Native publication can be visible before its ACK resumes this request.
      rawGroup.calls.set(callId, { controller: rawController, call: rawCall });
      let durableCall: Awaited<ReturnType<typeof startWorkerInferenceCall>>;
      try {
        durableCall = Object.assign(
          rawCall,
          await startWorkerInferenceCall({
            callId,
            ...(coreDb ? { coreDb } : {}),
            cacheDegraded: false,
            endpoint,
            environmentPackage,
            providerRef: null,
            request: sanitized,
            runtimeCacheLineageRef: null,
            runtimeOriginRef,
          })
        );
      } catch (error) {
        rawGroup.calls.delete(callId);
        if (!rawGroup.calls.size) activeRawCalls.delete(rawKey);
        throw error;
      }
      durableCall.assertAuthority = assertAuthority;
      const rawSignal = AbortSignal.any([c.req.raw.signal, rawController.signal]);
      durableCall.onFinished = () => {
        rawGroup.calls.delete(durableCall.call.id);
        if (!rawGroup.calls.size) activeRawCalls.delete(rawKey);
      };
      let rawCoalescer: ReturnType<typeof createWorkerRawOutputCoalescer> | undefined;
      const rawAcknowledgements = new WeakMap<Uint8Array, Promise<void>>();
      const beforeRawChunk = async (chunk: Uint8Array) => {
        const covering = rawAcknowledgements.get(chunk);
        if (!covering) throw new WorkerRawOutputAuthorityError();
        await covering;
        await durableCall.assertAuthority?.();
      };
      let rawPersistenceFailure: unknown;
      const failRaw = async (
        error: Error,
        stage: 'admission' | 'source' | 'stream-prepare' | 'settlement' = 'source',
        causeCode:
          | 'raw_authority_unavailable'
          | 'raw_source_incomplete'
          | 'raw_persistence_failed' = 'raw_authority_unavailable'
      ): Promise<never> => {
        let exhausted = error instanceof WorkerRawOutputBudgetExceededError;
        try {
          await rawGroup.crossing;
          await rawCoalescer?.cover(exhausted);
        } catch (persistenceError) {
          rawPersistenceFailure = persistenceError;
          exhausted = false;
        }
        const firstStop = !rawGroup.stopRequested;
        if (firstStop) {
          rawGroup.stopRequested = true;
          try {
            const errorClass = workerRawOutputExceptionClass(rawPersistenceFailure ?? error);
            if (errorClass.startsWith('SQLITE_')) causeCode = 'raw_persistence_failed';
            console.warn(
              JSON.stringify({
                code: 'worker_raw_output_stopped',
                capabilityCallId: durableCall.call.id,
                phase,
                stage,
                errorClass,
                causeCode: exhausted ? 'budget_exhausted' : causeCode,
              })
            );
          } catch {
            /* Optional diagnostics never replace raw stop or durable failure. */
          }
        }
        if (!exhausted) {
          try {
            await invalidateWorkerRawOutputOffMain(
              durableCall.workspaceDb.dataRoot,
              scope,
              durableCall.call.id
            );
          } catch {
            /* The existing native stop and session fence retain unknown persistence. */
          }
        }
        for (const entry of rawGroup.calls.values()) {
          if (!exhausted || !entry.call.rawOutputFailureCode)
            entry.call.rawOutputFailureCode = exhausted
              ? 'worker_raw_output_exhausted'
              : 'worker_raw_output_unavailable';
          entry.controller.abort(error);
        }
        if (firstStop) {
          if (onRawOutputStop)
            void onRawOutputStop(scope, exhausted ? 'budget_exhausted' : 'error').catch(() => {
              workerControlGateway.unregisterSession(environmentPackage.snapshotId);
            });
          else workerControlGateway.unregisterSession(environmentPackage.snapshotId);
        }
        throw error;
      };
      const pendingSources = new Set<Promise<void>>();
      const rawObservers: Array<{
        started: number;
        events: number;
        locallyRefused: boolean;
      }> = [];
      durableCall.beforeFinished = async (status) => {
        // A rejected chunk ends the outward stream before the native source acknowledges cancellation.
        // Stop this call first. Only real source settlement can prove coverage, never the timeout.
        if (status === 'failed' && providerCheck === 'provider_profile' && pendingSources.size) {
          rawController.abort();
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              Promise.all(pendingSources),
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, SOURCE_CANCEL_TIMEOUT_MS);
              }),
            ]);
          } finally {
            clearTimeout(timer);
          }
        }
        const complete =
          pendingSources.size === 0 &&
          (status !== 'succeeded' || rawObservers.length > 0) &&
          rawObservers.every(
            (observer) =>
              observer.locallyRefused ||
              (observer.started > 0 && observer.events > 0) ||
              (status !== 'succeeded' && !activeExecution?.outputBegan && observer.events === 0)
          );
        let persisted = false;
        try {
          await rawGroup.crossing;
          await rawCoalescer?.cover();
          await settleWorkerRawOutputOffMain(
            durableCall.workspaceDb.dataRoot,
            scope,
            durableCall.call.id,
            complete
          );
          persisted = true;
        } catch (error) {
          rawPersistenceFailure = error;
          /* A pending proof remains non-completable if persistence fails. */
        }
        if (!complete || !persisted) {
          try {
            await failRaw(
              new WorkerRawOutputAuthorityError(),
              'settlement',
              complete ? 'raw_persistence_failed' : 'raw_source_incomplete'
            );
          } catch {
            /* The durable unavailable marker precedes public terminalization. */
          }
        }
      };
      // Diagnostics follow the last attempt only; routing and closeout remain their existing owners.
      let phase: 'selection' | 'dispatch' | 'stream-prepare' = 'selection';
      let correlation: { corr: string; attempt: number } | undefined;
      let activeExecution: GatewayAttemptContext | undefined;
      let observedFailure: PiAiFailure | undefined;
      let requestCheck: string | undefined;
      let providerCheck: 'provider_selection' | 'provider_profile' | undefined;
      let observedExceptionClass: ReturnType<typeof workerInferenceExceptionClass> | undefined;
      let observedHttpRejection: number | undefined;
      let observedProviderError: ProviderHttpErrorDiagnostic | undefined;
      /** Public diagnostic fields stay free of exception text. The cause chain is a separate redacted record. */
      function reportFailure(
        error: unknown,
        failurePhase: 'selection' | 'dispatch' | 'stream-prepare' | 'stream-read' = phase
      ): string | undefined {
        const failure = (error as { failure?: PiAiFailure } | null)?.failure ?? observedFailure;
        const kind =
          failure?.kind ??
          (error instanceof LogicalModelRoutesExhaustedError ? error.cause : undefined);
        let code: string | undefined =
          error instanceof OpenAICompatibleProviderError &&
          (error.code === 'model_not_configured' || error.code === 'gateway_not_configured')
            ? error.code
            : (gatewayProviderProblem(error)?.code ??
              (kind === 'context_overflow' ? GATEWAY_FAILURE_CODES.context_overflow : undefined));
        const storageRefusal = isWorkerInferenceStorageRefusal(error) ? error : undefined;
        let check = invalidOutput(error)?.check ?? requestCheck;
        // Only local selection and provider authority failures ask about current supply.
        // A provider rejection or invalid answer keeps its own reason across a reload.
        if (providerCheck && !check && !storageRefusal && !durableCall.rawOutputFailureCode) {
          code = 'gateway_provider_unavailable';
          check = providerCheck;
          try {
            const live = resolveSupply(runtimeConfig());
            if (
              !live ||
              !hasSelectableAvailableLeaf(live.logicalModel, isLogicalModelAllowed, (leaf) => {
                const profile = live.registry.get(leaf.providerProfileId);
                return (
                  !!profile &&
                  isGatewayMemberEligible(
                    profile,
                    leaf.providerModel,
                    gatewayCapabilitiesForProfile(profile),
                    requiredCapabilities,
                    pinnedLimits
                  )
                );
              })
            ) {
              code = 'worker_inference_provider_unavailable';
              check = 'no_usable_provider';
            }
          } catch {
            // An inconclusive lookup cannot prove the last provider is gone.
          }
        }
        try {
          const status = storageRefusal?.status ?? failure?.status ?? observedHttpRejection;
          try {
            logRedactedErrorCause('worker.inference.failed', error, {
              phase: failurePhase,
              requestId: durableCall.call.context.requestId ?? null,
              capabilityCallId: durableCall.call.id,
              workspaceId: environmentPackage.scope.workspaceId,
              threadId: environmentPackage.scope.threadId ?? null,
              turnId: environmentPackage.scope.turnId ?? null,
            });
          } catch {
            // A cause-chain sink failure still leaves the public diagnostic line intact.
          }
          console.warn(
            JSON.stringify({
              code: 'worker_inference_failed',
              message: 'Worker inference call failed.',
              phase: failurePhase,
              ...(storageRefusal ? { storageCode: storageRefusal.code } : {}),
              check,
              failureKind: kind && Object.hasOwn(GATEWAY_FAILURE_CODES, kind) ? kind : 'unknown',
              ...(kind === undefined || kind === 'unknown'
                ? { exceptionClass: observedExceptionClass ?? workerInferenceExceptionClass(error) }
                : {}),
              ...(typeof status === 'number' &&
              Number.isInteger(status) &&
              status >= 100 &&
              status <= 599
                ? { httpStatus: status }
                : {}),
              ...(observedProviderError ? { providerError: observedProviderError } : {}),
              elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
              outputBegan: activeExecution?.outputBegan ?? false,
              requestId: durableCall.call.context.requestId,
              capabilityCallId: durableCall.call.id,
              workspaceId: environmentPackage.scope.workspaceId,
              threadId: environmentPackage.scope.threadId,
              turnId: environmentPackage.scope.turnId,
              ...correlation,
            })
          );
        } catch {
          // Optional logging cannot replace the original failure or prevent durable closeout.
        }
        return code;
      }
      try {
        if (!onRawOutputStop)
          throw new WorkerInferenceRouteError(
            'worker_inference_unavailable',
            'Worker raw output stop coverage is unavailable.',
            503
          );
        try {
          const admissionCheck = await checkWorkerRawOutputAdmissionOffMain(
            durableCall.workspaceDb.dataRoot,
            scope,
            durableCall.call.id
          );
          rawGroup.watermark ??= {
            rawOutputBytes: admissionCheck.rawOutputBytes,
            exhausted: admissionCheck.exhausted,
          };
          rawCoalescer = createWorkerRawOutputCoalescer(
            { byteLength: 0, coverage: 'pending', positions: {} },
            rawGroup.watermark,
            async (positions) => {
              while (rawGroup.inFlight) await rawGroup.inFlight;
              if (rawGroup.failure) throw rawGroup.failure.error;
              const sending = observeWorkerRawOutputOffMain(durableCall.workspaceDb.dataRoot, {
                ...scope,
                callId: durableCall.call.id,
                positions: [...positions],
              }).then(() => {});
              rawGroup.inFlight = sending;
              try {
                await sending;
              } catch (error) {
                rawGroup.failure = { error };
                rawPersistenceFailure = error;
                queueMicrotask(() => {
                  void failRaw(new WorkerRawOutputAuthorityError()).catch(() => {});
                });
                throw error;
              } finally {
                delete rawGroup.inFlight;
              }
            }
          );
          rawGroup.calls.get(durableCall.call.id)!.cover = (force) => rawCoalescer!.cover(force);
          if (
            admissionCheck.previousCalls.some(
              (call) => call.status !== 'running' || !rawGroup.calls.has(call.callId)
            )
          )
            throw new WorkerRawOutputAuthorityError();
        } catch (error) {
          await failRaw(
            error instanceof Error ? error : new WorkerRawOutputAuthorityError(),
            'admission'
          );
        }
        const admittedRoute = resolveRequiredLogicalModel(() => resolveSupply(currentConfig));
        providerCheck = 'provider_selection';
        const { logicalModel, registry } = admittedRoute;
        const requestedEffort =
          endpoint === 'chat_completions'
            ? (input as z.infer<typeof GatewayChatCompletionRequestSchema>).reasoning_effort
            : (input as z.infer<typeof GatewayResponsesRequestSchema>).reasoning?.effort;
        const recordedEffort = environmentPackage.llm.reasoningEffort;
        const allowedWorkerLogicalModels = new Set(
          environmentPackage.llm.routes.map((candidate) => candidate.model)
        );
        const agentManifest = currentConfig.agentManifests?.find(
          (candidate) => candidate.id === environmentPackage.agent.agentId
        );
        const workspaceConfig = projectedWorkspaceSettings(
          currentConfig,
          environmentPackage.scope.workspaceId
        )?.config;
        const declaredAllowlist = agentManifest
          ? resolveAgentAllowedLogicalModelsDeclaration(agentManifest, {
              profileId: environmentPackage.agent.profileId,
              ...(workspaceConfig ? { workspaceConfig } : {}),
            })
          : null;
        const allowedNestedLogicalModels =
          declaredAllowlist === 'all'
            ? null
            : new Set(declaredAllowlist ?? allowedWorkerLogicalModels);
        if (allowedNestedLogicalModels)
          isLogicalModelAllowed = (id) =>
            id === logicalModel.id || allowedNestedLogicalModels.has(id);
        const result = await dispatchLogicalModel<Response>({
          ledger: durableCall,
          ...(isLogicalModelAllowed ? { isLogicalModelAllowed } : {}),
          reasoningEffort: {
            ...(requestedEffort === undefined ? {} : { requested: requestedEffort }),
            ...(recordedEffort === undefined ? {} : { recorded: recordedEffort }),
            binding: turnBinding,
          },
          logicalModel,
          ...(pinnedLimits ? { pinnedLimits } : {}),
          requiredCapabilities,
          ...(providerSubscriptionAccountManager ? { providerSubscriptionAccountManager } : {}),
          ...(providerCredentialAuthority ? { providerCredentialAuthority } : {}),
          ...bindGatewayProvider(
            registry,
            resolveGatewayProvider,
            () => runtimeConfig().providerRegistry
          ),
          signal: rawSignal,
          onAttemptStart: (context) => {
            correlation = context;
            phase = 'selection';
            providerCheck = 'provider_selection';
            activeExecution = undefined;
            observedFailure = undefined;
            requestCheck = undefined;
            observedExceptionClass = undefined;
            observedHttpRejection = undefined;
            observedProviderError = undefined;
          },
          attempt: async ({
            provider,
            providerModel,
            subscriptionModels,
            corr,
            attempt,
            execution,
            effectiveEffort,
          }) => {
            activeExecution = execution;
            phase = 'dispatch';
            providerCheck = undefined;
            let admissionFailure:
              | GatewayAttemptFailure
              | ModelRequestAdmissionError
              | WorkerControlGatewayError
              | undefined;
            try {
              const cache = resolveWorkerPromptCacheKey({
                accountSlotId: provider.accountSlotId ?? null,
                model: providerModel,
                ...(runtimeHint?.nativeCacheLineageId
                  ? { nativeCacheLineageId: runtimeHint.nativeCacheLineageId }
                  : {}),
                providerId: provider.id,
                runtimeFamily:
                  runtimeHint?.runtimeFamily ?? environmentPackage.control.adapter.targetRuntime,
                subscriptionProviderId: provider.subscriptionProviderId ?? null,
                workspaceId: environmentPackage.scope.workspaceId,
              });
              const requestBody = withGatewayEffort(
                { ...sanitized, prompt_cache_key: cache.promptCacheKey },
                endpoint,
                effectiveEffort
              );
              await writeCapabilityCallCacheOffMain(durableCall.workspaceDb.dataRoot, {
                workspaceId: scope.workspaceId,
                callId: durableCall.call.id,
                runtimeCacheLineageRef: cache.runtimeCacheLineageRef,
                summary: cache.degraded
                  ? `Worker ${endpoint} inference gateway call with request-scoped cache isolation.`
                  : `Worker ${endpoint} inference gateway call.`,
              });
              let responseTurnState: string | undefined;
              const requestTurnState = c.req.header('x-codex-turn-state');
              const rawObserver = { started: 0, events: 0, locallyRefused: false };
              rawObservers.push(rawObserver);
              const assertProviderAuthority = async () => {
                try {
                  await execution.assertAuthority?.();
                } catch (error) {
                  providerCheck = 'provider_profile';
                  throw error;
                }
              };
              durableCall.assertAuthority = async () => {
                await assertProviderAuthority();
                await assertAuthority(rawSignal);
              };
              // The limits that this Turn started with, else those of the present contract.
              const contractContext =
                route.modelParameters?.contextWindow ?? logicalModel.contract?.context;
              const contractOutput =
                route.modelParameters?.maxOutputTokens ?? logicalModel.contract?.output;
              const dispatchContext: LLMGatewayDispatchContext = {
                openkitGatewayDispatch: 'worker_inference',
                capture: captureForCall(durableCall, corr, attempt),
                onUsage: async (usage: unknown) => {
                  execution.observeUsage(usage);
                  await execution.addUsageRecordIds(
                    await recordLlmGatewayUsage({
                      durableCall,
                      model: logicalModel.id,
                      providerModel,
                      provider,
                      usage,
                    })
                  );
                },
                ...(subscriptionModels ? { models: subscriptionModels } : {}),
                transport: {
                  ...(contractOutput != null &&
                  contractContext != null &&
                  contractOutput < contractContext
                    ? { contractOutputTokens: contractOutput }
                    : {}),
                  finalRequestAdmission: async (final) => {
                    try {
                      admitModelRequest({
                        payload: final.payload,
                        continuity: final.codexTurnState,
                        contextWindowTokens: Math.min(
                          final.contextWindowTokens,
                          contractContext ?? Infinity
                        ),
                        outputReserveTokens: final.outputReserveTokens,
                      });
                      await assertProviderAuthority();
                      const remaining = Math.max(0, execution.deadline - Date.now());
                      await assertAuthority(
                        AbortSignal.any([rawSignal, AbortSignal.timeout(Math.ceil(remaining))])
                      );
                    } catch (error) {
                      if (
                        error instanceof GatewayAttemptFailure ||
                        error instanceof ModelRequestAdmissionError ||
                        error instanceof WorkerControlGatewayError
                      ) {
                        admissionFailure = error;
                        // This trusted callback runs before inference, so its refusal has known zero output.
                        // Source settlement remains required by the existing raw-output closeout.
                        rawObserver.locallyRefused = true;
                      }
                      throw error;
                    }
                  },
                  rawOutput: {
                    sourceStarted: () => {
                      rawObserver.started += 1;
                      const source = Promise.withResolvers<void>();
                      pendingSources.add(source.promise);
                      return () => {
                        pendingSources.delete(source.promise);
                        source.resolve();
                      };
                    },
                    sourceEvent: () => {
                      rawObserver.events += 1;
                    },
                    observe: (
                      position: import('./raw-provider-output.js').RawModelOutputPosition
                    ) => {
                      if (!rawCoalescer || rawGroup.failure)
                        throw new WorkerRawOutputAuthorityError();
                      if (rawGroup.watermark?.exhausted)
                        throw new WorkerRawOutputBudgetExceededError();
                      const result = rawCoalescer.observe({
                        ...position,
                        attemptId: JSON.stringify([corr, attempt]),
                      });
                      if (result.exhausted) {
                        rawGroup.crossing = Promise.all(
                          [...rawGroup.calls.values()].map((entry) => entry.cover?.(true))
                        ).then(() => {});
                        void rawGroup.crossing.catch(() => {});
                        throw new WorkerRawOutputBudgetExceededError();
                      }
                    },
                    coverAcknowledgement: () => {
                      const coalescer = rawCoalescer;
                      if (!coalescer) throw new WorkerRawOutputAuthorityError();
                      return (chunk) => {
                        // Bind this immutable event's frontier, not the stream's initial position.
                        const covering = coalescer.cover();
                        void covering.catch(() => {});
                        rawAcknowledgements.set(chunk, covering);
                      };
                    },
                    fail: failRaw,
                  },
                  deadline: execution.deadline,
                  ...(execution.onProviderHandoff
                    ? { onProviderHandoff: execution.onProviderHandoff }
                    : {}),
                  ...(requestTurnState ? { codexTurnState: requestTurnState } : {}),
                  onCodexTurnState: (value: string) => {
                    responseTurnState = value;
                  },
                  onProviderHttpRejection: (
                    status: number,
                    details?: ProviderHttpErrorDiagnostic
                  ) => {
                    // The producer supplies sanitized diagnostic evidence, never routing authority.
                    observedHttpRejection = status;
                    const { type, code, param, message } = details ?? {};
                    const selected = {
                      ...(typeof type === 'string' ? { type: type.slice(0, 200) } : {}),
                      ...(typeof code === 'string' ? { code: code.slice(0, 200) } : {}),
                      ...(typeof param === 'string' ? { param: param.slice(0, 200) } : {}),
                      ...(typeof message === 'string' ? { message: message.slice(0, 200) } : {}),
                    };
                    observedProviderError = Object.keys(selected).length ? selected : undefined;
                  },
                  signal: rawSignal,
                },
              };

              if (endpoint === 'chat_completions') {
                const chatInput = input as z.infer<typeof GatewayChatCompletionRequestSchema>;
                const request: OpenAICompatibleChatCompletionRequest = {
                  ...requestBody,
                  messages: chatInput.messages.map((message): OpenAICompatibleChatMessage => {
                    const { tool_call_id: toolCallId, ...rest } = message;
                    return toolCallId ? { ...rest, tool_call_id: toolCallId } : rest;
                  }),
                  model: providerModel,
                  stream: chatInput.stream ?? false,
                };
                if (request.stream) {
                  const stream = await llmGatewayDispatcher.createChatCompletionStream(
                    provider,
                    { ...request, stream: true },
                    dispatchContext
                  );
                  phase = 'stream-prepare';
                  const prepared = await execution.prepareStream(stream);
                  if (!rawObserver.started || !rawObserver.events) {
                    void prepared.cancel().catch(() => undefined);
                    await failRaw(new WorkerRawOutputAuthorityError(), 'stream-prepare');
                  }
                  return workerInferenceStreamResponse(
                    rewriteGatewayStreamModel(prepared, logicalModel.id, beforeRawChunk),
                    durableCall,
                    endpoint,
                    c.req.raw.signal,
                    (error) => reportFailure(error, 'stream-read'),
                    responseTurnState
                  );
                }
                const response = await llmGatewayDispatcher.createChatCompletion(
                  provider,
                  { ...request, stream: false },
                  dispatchContext
                );
                const workerResponse = Response.json(
                  { ...response, model: logicalModel.id },
                  responseTurnState
                    ? { headers: { 'x-codex-turn-state': responseTurnState } }
                    : undefined
                );
                return workerResponse;
              }

              const responsesInput = input as z.infer<typeof GatewayResponsesRequestSchema>;
              const request: OpenAICompatibleResponsesRequest = {
                ...requestBody,
                input: responsesInput.input,
                model: providerModel,
                stream: responsesInput.stream ?? false,
              };
              if (request.stream) {
                const stream = await llmGatewayDispatcher.createResponsesStream(
                  provider,
                  { ...request, stream: true },
                  dispatchContext
                );
                phase = 'stream-prepare';
                const prepared = await execution.prepareStream(stream);
                if (!rawObserver.started || !rawObserver.events) {
                  void prepared.cancel().catch(() => undefined);
                  await failRaw(new WorkerRawOutputAuthorityError(), 'stream-prepare');
                }
                return workerInferenceStreamResponse(
                  rewriteGatewayStreamModel(prepared, logicalModel.id, beforeRawChunk),
                  durableCall,
                  endpoint,
                  c.req.raw.signal,
                  (error) => reportFailure(error, 'stream-read'),
                  responseTurnState
                );
              }
              const response = await llmGatewayDispatcher.createResponses(
                provider,
                { ...request, stream: false },
                dispatchContext
              );
              const workerResponse = Response.json(
                { ...response, model: logicalModel.id },
                responseTurnState
                  ? { headers: { 'x-codex-turn-state': responseTurnState } }
                  : undefined
              );
              return workerResponse;
            } catch (error) {
              if (error instanceof GatewayUnsupportedFeatureError) requestCheck = error.feature;
              observedExceptionClass = workerInferenceExceptionClass(error);
              // Stock can normalize callback errors; retain the trusted pre-inference refusal category.
              const failure =
                admissionFailure instanceof ModelRequestAdmissionError
                  ? new GatewayAttemptFailure(
                      {
                        kind:
                          admissionFailure.code === 'internal_agent_context_exceeded'
                            ? 'context_overflow'
                            : 'invalid_request',
                        settled: true,
                      },
                      admissionFailure,
                      true
                    )
                  : (admissionFailure ?? error);
              observedFailure = (failure as { failure?: PiAiFailure } | null)?.failure;
              throw failure;
            }
          },
        });
        if (!input.stream) {
          await finishDurableLlmGatewayCall(
            durableCall,
            'succeeded',
            undefined,
            durableCall.assertAuthority
          );
        }
        return result;
      } catch (error) {
        // The native stop signal can wrap the private authority failure as cancellation.
        // Preserve its durable cause instead of reporting a caller disconnect.
        const failure =
          !isWorkerInferenceStorageRefusal(error) && durableCall.rawOutputFailureCode
            ? durableCall.rawOutputFailureCode === 'worker_raw_output_exhausted'
              ? new WorkerRawOutputBudgetExceededError()
              : new WorkerRawOutputAuthorityError()
            : error;
        const workerCode = isGatewayCancellation(failure, c.req.raw.signal)
          ? undefined
          : reportFailure(failure);
        const cancelled = await finishDurableLlmGatewayFailure(
          durableCall,
          failure,
          c.req.raw.signal,
          'worker_inference_failed',
          'worker_inference_cancelled',
          workerCode
        );
        if (cancelled)
          throw new WorkerInferenceRouteError(
            'worker_inference_cancelled',
            'Worker inference request was cancelled.',
            499,
            undefined,
            { cause: error }
          );
        const providerFailure =
          (failure as { failure?: PiAiFailure } | null)?.failure ?? observedFailure;
        // Unavailable supply can end admitted compaction before a Provider attempt starts.
        if (
          !durableCall.rawOutputFailureCode &&
          !isWorkerInferenceStorageRefusal(failure) &&
          runtimeHint?.requestKind === 'compaction' &&
          !activeExecution?.outputBegan &&
          (failure instanceof LogicalModelRoutesExhaustedError ||
            providerFailure?.kind === 'provider_unavailable' ||
            providerFailure?.kind === 'auth_rejected') &&
          providerFailure?.kind !== 'cancelled'
        ) {
          throw new WorkerInferenceRouteError(
            'context_compaction_unavailable',
            'Context compaction is unavailable.',
            503,
            'provider_error',
            { cause: error }
          );
        }
        throw failure;
      }
    } catch (error) {
      return asWorkerInferenceError(error);
    }
  }

  app.post('/api/worker-inference/v1/chat/completions', (c) =>
    handleWorkerInferenceRequest(c, 'chat_completions')
  );
  app.post('/api/worker-inference/v1/responses', (c) =>
    handleWorkerInferenceRequest(c, 'responses')
  );
}

/**
 * Creates a byte-preserving SSE response that completes its durable call on consumption.
 *
 * @param stream Provider SSE stream.
 * @param durableCall Started capability call, when storage is available.
 * @param endpoint Worker inference endpoint family.
 * @param signal Worker request cancellation signal.
 * @param onFailure Records the Worker diagnostic and returns its durable failure code.
 * @param codexTurnState Optional final Codex turn state returned by the provider.
 * @returns OpenAI-compatible SSE response.
 */
function workerInferenceStreamResponse(
  stream: ReadableStream<Uint8Array>,
  durableCall: DurableLlmGatewayCall | null,
  endpoint: WorkerInferenceEndpoint,
  signal: AbortSignal,
  onFailure: (error: unknown) => string | undefined,
  codexTurnState?: string
): Response {
  return new Response(
    normalizeGatewayTerminalStream(stream, endpoint, {
      cancellationCode: 'worker_inference_cancelled',
      durableCall,
      failureCode: 'worker_inference_stream_failed',
      failureMessage: 'Worker inference stream failed.',
      heartbeatIntervalMs: WORKER_INFERENCE_HEARTBEAT_INTERVAL_MS,
      signal,
      onFailure,
    }),
    {
      headers: {
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'content-type': 'text/event-stream; charset=utf-8',
        ...(codexTurnState ? { 'x-codex-turn-state': codexTurnState } : {}),
      },
    }
  );
}

/** Rewrites provider-native model fields in one JSON SSE payload to the public logical ID. */
function rewriteGatewaySseEventModel(event: string, logicalModelId: string): string {
  return event
    .split(/(\r?\n)/)
    .map((line) => {
      const match = /^data:\s*(.+)$/.exec(line);
      if (!match || match[1] === '[DONE]') return line;
      try {
        const payload = JSON.parse(match[1]!) as Record<string, unknown>;
        if (typeof payload.model === 'string') payload.model = logicalModelId;
        if (payload.response && typeof payload.response === 'object') {
          const response = payload.response as Record<string, unknown>;
          if (typeof response.model === 'string') response.model = logicalModelId;
        }
        return `data: ${JSON.stringify(payload)}`;
      } catch {
        return line;
      }
    })
    .join('');
}

/** Hides provider-native model fields in an OpenAI-compatible SSE stream. */
function rewriteGatewayStreamModel(
  stream: ReadableStream<Uint8Array>,
  logicalModelId: string,
  beforeChunk?: (chunk: Uint8Array) => void | Promise<void>
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';

  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      async transform(chunk, controller) {
        await beforeChunk?.(chunk);
        buffer += decoder.decode(chunk, { stream: true });
        let boundary = /\r?\n\r?\n/.exec(buffer);
        while (boundary?.index !== undefined) {
          const end = boundary.index + boundary[0].length;
          controller.enqueue(
            encoder.encode(
              `${rewriteGatewaySseEventModel(buffer.slice(0, boundary.index), logicalModelId)}${boundary[0]}`
            )
          );
          buffer = buffer.slice(end);
          boundary = /\r?\n\r?\n/.exec(buffer);
        }
      },
      flush(controller) {
        buffer += decoder.decode();
        if (buffer)
          controller.enqueue(encoder.encode(rewriteGatewaySseEventModel(buffer, logicalModelId)));
      },
    })
  );
}

/**
 * Requires authored provider authority for a public Gateway model before subscription work.
 *
 * @param provider Resolved provider selected by the route.
 * @param model Requested model id.
 * @throws OpenAICompatibleProviderError when the model is not authored on the profile.
 */
function assertGatewayModelAuthorized(provider: ResolvedLLMProviderConfig, model: string): void {
  if (!provider.models.includes(model)) {
    throw new OpenAICompatibleProviderError({
      code: 'model_not_configured',
      message: 'Requested model is not configured for this provider.',
      status: 400,
      type: 'invalid_request_error',
    });
  }
}

/** Keep the invocation's profiles, taking only a replacement credential reference from live supply. */
export function bindGatewayProvider(
  registry: ProviderRegistry,
  resolve: RegistryGatewayProviderResolver,
  getLiveProviderRegistry: () => ProviderRegistry
) {
  return {
    registry,
    getLiveProviderRegistry,
    resolveGatewayProvider: (id: string, model: string, context?: ProviderCredentialUseContext) => {
      const admitted = registry.get(id);
      const live = getLiveProviderRegistry().get(id);
      if (!live || !admitted || (admitted.secretRef && !live.secretRef))
        throw new GatewayAttemptFailure({ kind: 'auth_rejected', settled: true }, undefined, true);
      const supply =
        live.secretRef && live.secretRef !== admitted.secretRef
          ? new ProviderRegistry([{ ...admitted, secretRef: live.secretRef }])
          : registry;
      return resolve(id, model, context, supply);
    },
  };
}

function isGatewayMemberEligible(
  profile: ProviderProfile,
  model: string,
  capabilities: ResolvedLLMProviderConfig['gatewayCapabilities'],
  required: readonly string[],
  pinnedLimits?: Pick<NonNullable<ResolvedLogicalModel['contract']>, 'context' | 'output'>
) {
  const metadata = resolveEffectiveModelMetadata(profile, model);
  if (
    (pinnedLimits?.context != null &&
      metadata.limit?.context != null &&
      metadata.limit.context < pinnedLimits.context) ||
    (pinnedLimits?.output != null &&
      metadata.limit?.output != null &&
      metadata.limit.output < pinnedLimits.output)
  )
    return false;
  return required.every((capability) => {
    if (capability === 'responses') return capabilities.responses !== 'unsupported';
    if (capability === 'chat-completions') return capabilities.chatCompletions !== 'unsupported';
    if (capability === 'tool-calling') return metadata.tool_call === true;
    if (capability === 'reasoning') return metadata.reasoning === true;
    if (capability === 'attachment') return metadata.attachment === true;
    if (capability === 'temperature') return metadata.temperature === true;
    if (capability.startsWith('input:'))
      return metadata.modalities?.input?.includes(capability.slice(6)) === true;
    if (capability.startsWith('output:'))
      return metadata.modalities?.output?.includes(capability.slice(7)) === true;
    return false;
  });
}

/**
 * Plans and executes a logical request with shared retry, certainty and commit rules. Known current member limits must meet optional entry-admitted minimums; unknown limits add no restriction and ineligible members use the existing pinned-capability selection reason.
 * @param input Current tier, pinned capabilities and optional limits, cancellation and validated consumer effect.
 * @returns The selected result; authority and retention errors remain terminal.
 */
export async function dispatchLogicalModel<T>(input: {
  /** Already-opened attributed logical invocation; absence retains the blind coverage gap. */
  ledger?: GatewayCallLedgerBinding;
  logicalModel: ResolvedLogicalModel;
  signal: AbortSignal;
  /** The entry budget admits one attempt before retry, failover or quota recovery. */
  singleAttempt?: true;
  /** Optional nested Logical Model allowlist predicate enforced at every layer. */
  isLogicalModelAllowed?: (logicalModelId: string) => boolean;
  /** Optional observer invoked with this call's exact finalized plan before any attempt runs. */
  onPlanSelected?: (selections: readonly GatewaySelection[]) => void | Promise<void>;
  requiredCapabilities?: readonly string[];
  /** Native request evidence and immutable bound-Turn fallback; absence leaves internal producers unchanged. */
  reasoningEffort?: {
    requested?: ReasoningEffort;
    recorded?: ReasoningEffort;
    binding?: 'primary' | 'auxiliary';
  };
  /** Entry-admitted coherent minimums; absent or unknown limits constrain nothing. */
  pinnedLimits?: Pick<NonNullable<ResolvedLogicalModel['contract']>, 'context' | 'output'>;
  clock?: GatewayClock;
  /** Supply admitted with the logical model, including members first used on failover. */
  registry?: ProviderRegistry;
  /** Live provider registry accessor for retries and non-decrypting stream authority checks. */
  getLiveProviderRegistry?: () => ProviderRegistry;
  /** Uncached non-decrypting live credential authority check for in-flight stream revalidation. */
  providerCredentialAuthority?: ProviderCredentialAuthorityChecker;
  resolveGatewayProvider: (
    providerId: string,
    model: string,
    context?: ProviderCredentialUseContext
  ) => ResolvedLLMProviderConfig | Promise<ResolvedLLMProviderConfig>;
  providerSubscriptionAccountManager?: ProviderSubscriptionAccountManager;
  /** Private diagnostic observer before member resolution, including failures that never reach the producer. */
  onAttemptStart?: (context: { corr: string; attempt: number }) => void;
  attempt: (route: {
    provider: ResolvedLLMProviderConfig;
    providerModel: string;
    subscriptionModels: Awaited<ReturnType<typeof resolveGatewaySubscriptionModels>>;
    corr: string;
    attempt: number;
    execution: GatewayAttemptContext;
    /** Member-fitted control; absent when dropped or left to the Provider default. */
    effectiveEffort?: ReasoningEffort;
  }) => Promise<T>;
}): Promise<T> {
  const corr = randomUUID();
  const callContext = input.ledger?.call.context;
  const credentialUseContext: ProviderCredentialUseContext | undefined = callContext?.authorityActor
    ? {
        actor: callContext.authorityActor,
        capabilityCallId: input.ledger!.call.id,
        ...(callContext.workspaceId ? { consumerWorkspaceId: callContext.workspaceId } : {}),
        ...(callContext.launchId ? { launchId: callContext.launchId } : {}),
      }
    : undefined;
  const providers = new Map<string, ResolvedLLMProviderConfig>();
  const resolutionFailures = new Map<string, unknown>();
  const stickyContext:
    | { readonly key: GatewayStickyKey; readonly turnId: string | null }
    | undefined =
    input.ledger && callContext?.threadId
      ? {
          key: {
            ownerScope:
              input.ledger.workspaceDb.scope === 'workspace'
                ? `workspace:${input.ledger.workspaceDb.workspaceId}`
                : callContext.authorityActor
                  ? `server:${callContext.authorityActor.kind}:${callContext.authorityActor.id}`
                  : 'server',
            threadId: callContext.threadId,
            rootLogicalModelId: input.logicalModel.id,
          },
          turnId: callContext.turnId ?? null,
        }
      : undefined;
  const bindingFingerprints = new Map<string, string>();
  const resolveBindingFingerprint = async (
    provider: ResolvedLLMProviderConfig
  ): Promise<string> => {
    let bindingIdentity: string | null = null;
    if (
      provider.subscriptionProviderId &&
      provider.accountSlotId &&
      input.providerSubscriptionAccountManager
    ) {
      try {
        const handle = await input.providerSubscriptionAccountManager.getPairHandle({
          subscriptionProviderId: provider.subscriptionProviderId,
          accountSlotId: provider.accountSlotId,
        });
        bindingIdentity = (await handle.getBindingIdentity()) ?? null;
      } catch {
        bindingIdentity = null;
      }
    }
    const apiKeyDigest = provider.apiKey
      ? createHash('sha256').update(provider.apiKey).digest('hex')
      : null;
    return JSON.stringify([
      provider.adapterId,
      provider.baseUrl ?? null,
      provider.subscriptionProviderId ?? null,
      provider.accountSlotId ?? null,
      bindingIdentity,
      apiKeyDigest,
    ]);
  };
  const writeEntry = (
    entry: import('@openkit/protocol').GatewayRouteLineageEntry,
    entryIndex?: number
  ) =>
    input.ledger
      ? writeGatewayRouteLineage({
          ...input.ledger,
          logicalModelId: input.logicalModel.id,
          entry,
          ...(entryIndex === undefined ? {} : { entryIndex }),
        })
      : undefined;
  // Both normal and deadline-settled preflight failures keep this original error/lineage owner.
  const failPreflight = async (selection: GatewaySelection, error: unknown): Promise<never> => {
    const route = selection.route;
    const pKey = gatewayMemberPathKey(selection.path);
    const preflightFailure =
      error instanceof GatewayAttemptFailure && error.beforeDispatch ? error.failure : undefined;
    const profileReason =
      error instanceof GatewayAttemptFailure &&
      (error.cause === 'provider_not_dispatchable' ||
        error.cause === 'pinned_capability_unavailable')
        ? error.cause
        : undefined;
    const code = error instanceof OpenAICompatibleProviderError ? error.code : 'unknown';
    const unavailable = [
      'gateway_provider_unavailable',
      'provider_not_configured',
      'provider_not_dispatchable',
      'vault-locked',
      'backend-unavailable',
    ].includes(code);
    const authentication = [
      'gateway_provider_authentication_failed',
      'reference-not-found',
      'reference-revoked',
      'reference-expired',
      'version-expired',
      'destination-mismatch',
      'restore-confirmation-required',
    ].includes(code);
    await writeEntry({
      kind: 'unavailable',
      routeMemberId: route.id,
      ...(providers.get(pKey)
        ? { providerProfileId: providers.get(pKey)!.id, providerModel: route.providerModel }
        : {}),
      selectionReason: selection.reason,
      failureKind:
        preflightFailure?.kind ??
        (authentication
          ? 'auth_rejected'
          : unavailable
            ? 'provider_unavailable'
            : code === 'model_not_configured'
              ? 'invalid_request'
              : 'unknown'),
      unavailableReason:
        profileReason ??
        (preflightFailure
          ? preflightFailure.kind === 'quota_exhausted'
            ? 'subscription_credits_disabled'
            : preflightFailure.kind === 'auth_rejected'
              ? 'gateway_provider_authentication_failed'
              : 'subscription_admission_deadline'
          : unavailable || authentication || code === 'model_not_configured'
            ? code
            : 'provider_unavailable'),
    });
    // Only this resolver owns these pre-dispatch mappings; no text/status reclassification.
    if (error instanceof OpenAICompatibleProviderError) {
      if (unavailable || authentication) {
        // These local resolver outcomes have no Provider effect. Their HTTP values are
        // Error Contract projections, never claimed as exposed upstream HTTP status.
        throw new GatewayAttemptFailure(
          { kind: unavailable ? 'provider_unavailable' : 'auth_rejected', settled: true },
          error,
          true
        );
      }
    }
    throw error;
  };
  const subscriptionVersions = new Map<string, string | undefined>();
  const resolvedByConcrete = new Map<string, ResolvedLLMProviderConfig>();
  const resolveProviderCached = async (
    providerProfileId: string,
    providerModel: string,
    pKey?: string
  ): Promise<ResolvedLLMProviderConfig | null> => {
    if (pKey && providers.has(pKey)) return providers.get(pKey)!;
    const cKey = `${providerProfileId}\0${providerModel}`;
    const existing = resolvedByConcrete.get(cKey);
    if (existing) {
      if (pKey) providers.set(pKey, existing);
      return existing;
    }
    try {
      const resolved = await input.resolveGatewayProvider(
        providerProfileId,
        providerModel,
        credentialUseContext
      );
      resolvedByConcrete.set(cKey, resolved);
      if (pKey) providers.set(pKey, resolved);
      return resolved;
    } catch (error) {
      if (pKey) resolutionFailures.set(pKey, error);
      return null;
    }
  };

  function liveAuthority(
    provider: ResolvedLLMProviderConfig,
    model: string,
    beforeDispatch: boolean
  ) {
    if (!input.getLiveProviderRegistry) return;
    const profile = input.getLiveProviderRegistry().get(provider.id);
    if (
      profile &&
      profile === input.registry?.get(provider.id) &&
      !input.providerCredentialAuthority
    )
      return;
    const live = profile && resolveLiveProviderProfileAuthority(profile, model);
    if (
      !profile ||
      !live?.ok ||
      live.baseUrl !== provider.baseUrl ||
      (live.subscriptionProviderId ?? readProviderAdapterId(profile)) !== provider.adapterId ||
      live.subscriptionProviderId !== provider.subscriptionProviderId ||
      live.accountSlotId !== provider.accountSlotId ||
      live.requiresApiKey !== provider.requiresApiKey
    ) {
      const disabled = live && !live.ok && live.reason === 'provider_not_dispatchable';
      throw new GatewayAttemptFailure(
        {
          kind: disabled ? 'provider_unavailable' : 'auth_rejected',
          settled: true,
        },
        disabled ? live.reason : undefined,
        beforeDispatch
      );
    }
    if (
      !isGatewayMemberEligible(
        profile,
        model,
        gatewayCapabilitiesForProfile(profile),
        input.requiredCapabilities ?? [],
        input.pinnedLimits
      )
    )
      throw new GatewayAttemptFailure(
        { kind: 'provider_unavailable', settled: true },
        'pinned_capability_unavailable',
        beforeDispatch
      );
    return live;
  }

  const emptyPresetReasons = collectEmptyPresetReasons(
    input.logicalModel,
    input.isLogicalModelAllowed
  );
  return executeGatewayPlan({
    logicalModelId: input.logicalModel.id,
    emptyUnavailableDetail:
      emptyPresetReasons.length > 0 ? emptyPresetReasons.join(' ') : undefined,
    selections: async (execution) => {
      const assertSelectionWindow = async (selections: readonly GatewaySelection[]) => {
        execution.signal.throwIfAborted();
        if ((input.clock?.now() ?? Date.now()) < execution.deadline) return;
        const first = selections.find((selection) => selection.selected);
        const firstKey = first ? gatewayMemberPathKey(first.path) : undefined;
        if (first && firstKey && resolutionFailures.has(firstKey)) {
          const error = resolutionFailures.get(firstKey);
          resolutionFailures.delete(firstKey);
          return failPreflight(first, error);
        }
        throw new LogicalModelRoutesExhaustedError(undefined, input.logicalModel.id);
      };
      await assertSelectionWindow([]);
      const nowMs = input.clock?.now() ?? Date.now();
      const selections = await planLogicalModelAsync(
        input.logicalModel,
        input.requiredCapabilities ?? [],
        async (route, required, selections, path) => {
          await assertSelectionWindow(selections);
          const pKey = gatewayMemberPathKey(path);
          if (
            required.length === 0 &&
            input.pinnedLimits?.context == null &&
            input.pinnedLimits?.output == null
          )
            return true;
          const provider = await resolveProviderCached(
            route.providerProfileId,
            route.providerModel,
            pKey
          );
          if (!provider) return true; // Consume first owned failure once at attempt preflight.
          await assertSelectionWindow(selections);
          return isGatewayMemberEligible(
            {
              id: provider.id,
              kind: 'direct',
              displayName: provider.displayName,
              models: [...provider.models],
              ...(provider.vendor ? { vendor: provider.vendor } : {}),
              ...(provider.modelMetadata ? { modelMetadata: provider.modelMetadata } : {}),
            },
            route.providerModel,
            provider.gatewayCapabilities,
            required,
            input.pinnedLimits
          );
        },
        {
          nowMs,
          ...(input.isLogicalModelAllowed
            ? { isLogicalModelAllowed: input.isLogicalModelAllowed }
            : {}),
          ...(stickyContext ? { sticky: stickyContext } : {}),
          readQuota: async (route) => {
            const manager = input.providerSubscriptionAccountManager;
            if (!manager) return null;
            const provider = await resolveProviderCached(
              route.providerProfileId,
              route.providerModel
            );
            if (!provider?.subscriptionProviderId || !provider.accountSlotId) return null;
            return manager.getCachedQuotaForSmart(
              {
                subscriptionProviderId: provider.subscriptionProviderId,
                accountSlotId: provider.accountSlotId,
              },
              nowMs
            );
          },
          readBindingFingerprint: async (route) => {
            const provider = await resolveProviderCached(
              route.providerProfileId,
              route.providerModel
            );
            return provider ? resolveBindingFingerprint(provider) : null;
          },
        }
      );
      for (const selection of selections) {
        if (!selection.selected) {
          const pKey = gatewayMemberPathKey(selection.path);
          await writeEntry({
            kind: 'unavailable',
            routeMemberId: selection.route.id,
            ...(providers.get(pKey)
              ? {
                  providerProfileId: providers.get(pKey)!.id,
                  providerModel: selection.route.providerModel,
                }
              : {}),
            selectionReason: selection.reason,
            failureKind:
              selection.reason === 'pinned_capability_unavailable'
                ? 'unsupported'
                : selection.reason === 'provider_api_key_missing'
                  ? 'auth_rejected'
                  : 'provider_unavailable',
            unavailableReason: selection.reason,
          });
        }
      }
      await assertSelectionWindow(selections);
      await input.onPlanSelected?.(selections);
      return selections;
    },
    advanceRotate: true,
    onAttemptFailure: async (selection, failure, nowMs) => {
      // B-R2-1: evict a failed sticky route immediately, before any fallback runs.
      if (selection.stickyHit && stickyContext) {
        evictGatewayStickyRoute(stickyContext.key);
      }
      await recordFailureCooldown({
        selection,
        failure,
        nowMs,
        providers,
        resolvedByConcrete,
        bindingFingerprints,
        resolveBindingFingerprint,
        providerSubscriptionAccountManager: input.providerSubscriptionAccountManager,
      });
    },
    onAttemptSuccess: (selection, usage, nowMs, { attemptToken, streamPrepared }) => {
      clearGatewayRouteCooldown(selection.route.providerProfileId, selection.route.providerModel);
      if (!stickyContext) return;
      const pKey = gatewayMemberPathKey(selection.path);
      const provider =
        providers.get(pKey) ??
        resolvedByConcrete.get(
          `${selection.route.providerProfileId}\0${selection.route.providerModel}`
        );
      if (!provider) return;
      const bindingFingerprint = bindingFingerprints.get(pKey);
      if (!bindingFingerprint) return;
      recordGatewayStickySuccess({
        key: stickyContext.key,
        turnId: stickyContext.turnId,
        providerProfileId: selection.route.providerProfileId,
        providerModel: selection.route.providerModel,
        bindingFingerprint,
        succeededAtMs: nowMs,
        cacheSignalTokens: cacheSignalTokensOf(usage),
        cacheWindowMs: promptCacheWindowMs(provider),
        token: attemptToken,
        usageObserved: usage !== undefined || !streamPrepared,
      });
    },
    onAttemptUsage: (_selection, usage, nowMs, { attemptToken }) => {
      if (!stickyContext) return;
      updateGatewayStickyUsage({
        key: stickyContext.key,
        token: attemptToken,
        cacheSignalTokens: cacheSignalTokensOf(usage),
        nowMs,
      });
    },
    onCommittedStreamFailure: async (selection, failure, nowMs, { attemptToken }) => {
      // B-R2-1: a committed stream that breaks or truncates drops its warm route immediately.
      if (stickyContext) {
        evictGatewayStickyRoute(stickyContext.key, attemptToken);
      }
      if (failure) {
        await recordFailureCooldown({
          selection,
          failure,
          nowMs,
          providers,
          resolvedByConcrete,
          bindingFingerprints,
          resolveBindingFingerprint,
          providerSubscriptionAccountManager: input.providerSubscriptionAccountManager,
        });
      }
    },
    quotaRecoveryEligible: async (selection, execution) => {
      const pKey = gatewayMemberPathKey(selection.path);
      const provider = providers.get(pKey);
      const manager = input.providerSubscriptionAccountManager;
      if (
        !manager ||
        provider?.subscriptionProviderId !== 'openai-codex' ||
        !provider.accountSlotId
      )
        return false;
      const pair = {
        subscriptionProviderId: 'openai-codex' as const,
        accountSlotId: provider.accountSlotId,
      };
      const handle = await manager.getPairHandle(pair);
      const version = subscriptionVersions.get(pKey);
      if (!version || (await handle.getCredentialVersion()) !== version) return false;
      const account = await manager.getStatus(pair);
      if (account.codexAutoUseWeeklyReset === false) return false;
      const remaining = execution.deadline - (input.clock?.now() ?? Date.now());
      if (remaining <= 0 || execution.signal.aborted) return false;
      const signal = AbortSignal.any([execution.signal, AbortSignal.timeout(Math.ceil(remaining))]);
      const { quota } = await manager.getCodexQuota(pair, signal, true);
      return (
        quota?.availability === 'available' &&
        (quota.resetCredits?.available.length ?? 0) > 0 &&
        quota.windows.some(
          (window) => window.limitWindowSeconds === 604_800 && window.usedPercent >= 100
        )
      );
    },
    recoverSettledQuota: async (selection, execution) => {
      const pKey = gatewayMemberPathKey(selection.path);
      const provider = providers.get(pKey);
      const manager = input.providerSubscriptionAccountManager;
      if (
        !manager ||
        provider?.subscriptionProviderId !== 'openai-codex' ||
        !provider.accountSlotId
      )
        return false;
      const pair = {
        subscriptionProviderId: 'openai-codex' as const,
        accountSlotId: provider.accountSlotId,
      };
      const handle = await manager.getPairHandle(pair);
      const version = subscriptionVersions.get(pKey);
      if (!version || (await handle.getCredentialVersion()) !== version) return false;
      const remaining = execution.deadline - (input.clock?.now() ?? Date.now());
      if (remaining <= 0 || execution.signal.aborted) return false;
      const signal = AbortSignal.any([execution.signal, AbortSignal.timeout(Math.ceil(remaining))]);
      return manager.tryWeeklyCodexReset(pair, signal, version);
    },
    ...(input.singleAttempt || input.ledger?.serverWorkCall ? { singleAttempt: true } : {}),
    signal: input.signal,
    ...(input.clock ? { clock: input.clock } : {}),
    attempt: async (selection, execution) => {
      input.onAttemptStart?.({ corr, attempt: execution.attemptOrder });
      const route = selection.route;
      const pKey = gatewayMemberPathKey(selection.path);
      const cKey = `${route.providerProfileId}\0${route.providerModel}`;
      if (execution.attemptOrder > 0) {
        providers.delete(pKey);
        resolvedByConcrete.delete(cKey);
        resolutionFailures.delete(pKey);
        bindingFingerprints.delete(pKey);
      }
      let provider: ResolvedLLMProviderConfig;
      let subscriptionModels: Awaited<ReturnType<typeof resolveGatewaySubscriptionModels>>;
      try {
        if (resolutionFailures.has(pKey)) {
          const error = resolutionFailures.get(pKey);
          resolutionFailures.delete(pKey);
          throw error;
        }
        provider =
          providers.get(pKey) ??
          resolvedByConcrete.get(cKey) ??
          (await input.resolveGatewayProvider(
            route.providerProfileId,
            route.providerModel,
            credentialUseContext
          ));
        liveAuthority(provider, route.providerModel, true);
        providers.set(pKey, provider);
        resolvedByConcrete.set(cKey, provider);
        bindingFingerprints.set(pKey, await resolveBindingFingerprint(provider));
        assertGatewayModelAuthorized(provider, route.providerModel);
        subscriptionModels = await resolveGatewaySubscriptionModels(
          provider,
          input.providerSubscriptionAccountManager
        );
        if (
          provider.subscriptionProviderId === 'openai-codex' &&
          provider.accountSlotId &&
          input.providerSubscriptionAccountManager
        ) {
          const pair = {
            subscriptionProviderId: 'openai-codex' as const,
            accountSlotId: provider.accountSlotId,
          };
          const manager = input.providerSubscriptionAccountManager;
          const handle = await manager.getPairHandle(pair);
          subscriptionVersions.set(pKey, await handle.getCredentialVersion());
          const remaining = execution.deadline - (input.clock?.now() ?? Date.now());
          if (remaining <= 0)
            throw new GatewayAttemptFailure(
              { kind: 'provider_unavailable', settled: true },
              undefined,
              true
            );
          const admissionSignal = AbortSignal.any([
            execution.signal,
            AbortSignal.timeout(Math.ceil(remaining)),
          ]);
          const allowed = await manager.codexInferenceAllowed(pair, admissionSignal);
          execution.signal.throwIfAborted();
          if ((input.clock?.now() ?? Date.now()) >= execution.deadline)
            throw new GatewayAttemptFailure(
              { kind: 'provider_unavailable', settled: true },
              undefined,
              true
            );
          if (!allowed)
            throw new GatewayAttemptFailure(
              { kind: 'quota_exhausted', settled: true },
              undefined,
              true
            );
        }
      } catch (error) {
        return await failPreflight(selection, error);
      }
      const effort = input.reasoningEffort
        ? fitGatewayEffort(provider, route.providerModel, input.reasoningEffort)
        : {};
      const entry: Extract<
        import('@openkit/protocol').GatewayRouteLineageEntry,
        { kind: 'attempt' }
      > = {
        kind: 'attempt',
        routeMemberId: route.id,
        providerProfileId: provider.id,
        providerModel: route.providerModel,
        selectionReason: selection.reason,
        attemptOrder: execution.attemptOrder,
        retryIndex: execution.retryIndex,
        outputBegan: false,
        terminalResult: 'unknown',
        ...(effort.requestedEffort === undefined
          ? {}
          : { requestedEffort: effort.requestedEffort }),
      };
      const entryIndex = await writeEntry(entry);
      const retain = async () => {
        entry.outputBegan = execution.outputBegan;
        await writeEntry(entry, entryIndex);
      };
      const observedExecution: GatewayAttemptContext = {
        ...execution,
        assertAuthority: async () => {
          execution.signal.throwIfAborted();
          const beforeDispatch = !execution.outputBegan && !execution.streamPrepared;
          const live = liveAuthority(provider, route.providerModel, beforeDispatch);
          const check = input.providerCredentialAuthority;
          if (live && check) {
            if (provider.requiresApiKey) {
              if (!live.secretRef)
                throw new GatewayAttemptFailure(
                  { kind: 'auth_rejected', settled: true },
                  undefined,
                  beforeDispatch
                );
              const checkSecretRef = async (secretRef: string) => {
                const status = await check(
                  secretRef,
                  live.destination ? { destination: live.destination } : undefined
                );
                execution.signal.throwIfAborted();
                if (!status.authorized) {
                  const kind =
                    status.code === 'vault-locked' ||
                    status.code === 'backend-unavailable' ||
                    status.code === 'restore-confirmation-required'
                      ? 'provider_unavailable'
                      : 'auth_rejected';
                  throw new GatewayAttemptFailure(
                    { kind, settled: true },
                    undefined,
                    beforeDispatch
                  );
                }
              };
              await checkSecretRef(live.secretRef);
              if (provider.secretRef && provider.secretRef !== live.secretRef)
                await checkSecretRef(provider.secretRef);
            }
          } else {
            const current = await input.resolveGatewayProvider(
              route.providerProfileId,
              route.providerModel,
              credentialUseContext
            );
            execution.signal.throwIfAborted();
            assertGatewayModelAuthorized(current, route.providerModel);
            if (
              current.adapterId !== provider.adapterId ||
              current.baseUrl !== provider.baseUrl ||
              current.subscriptionProviderId !== provider.subscriptionProviderId ||
              current.accountSlotId !== provider.accountSlotId ||
              (provider.apiKey && !current.apiKey)
            )
              throw new GatewayAttemptFailure(
                { kind: 'auth_rejected', settled: true },
                undefined,
                beforeDispatch
              );
          }
          if (beforeDispatch && (input.clock?.now() ?? Date.now()) >= execution.deadline)
            throw new GatewayAttemptFailure(
              { kind: 'provider_unavailable', settled: true },
              undefined,
              true
            );
        },
        onProviderHandoff: async () => {
          if (!input.reasoningEffort) return;
          Object.assign(entry, effort);
          await retain();
        },
        get outputBegan() {
          return execution.outputBegan;
        },
        get streamPrepared() {
          return execution.streamPrepared;
        },
        addUsageRecordIds: async (ids) => {
          if (!ids.length) return;
          entry.usageRecordIds = [...new Set([...(entry.usageRecordIds ?? []), ...ids])];
          await retain();
        },
        prepareStream: (stream) =>
          execution.prepareStream(stream, async (state, error) => {
            if (state === 'completed' && entry.terminalResult === 'unknown')
              entry.terminalResult = 'succeeded';
            else if (state === 'incomplete') entry.terminalResult = 'incomplete';
            else if (state === 'failed') {
              entry.terminalResult = 'failed';
              entry.failureKind =
                (error as { failure?: PiAiFailure } | null)?.failure?.kind ?? 'unknown';
            } else if (state === 'unknown' || state === 'interrupted') entry.terminalResult = state;
            await retain();
          }),
      };
      try {
        const result = await input.attempt({
          provider,
          providerModel: route.providerModel,
          subscriptionModels,
          corr,
          attempt: execution.attemptOrder,
          execution: observedExecution,
          ...(effort.effectiveEffort === undefined
            ? {}
            : { effectiveEffort: effort.effectiveEffort }),
        });
        if (!execution.streamPrepared) {
          execution.commit();
          entry.terminalResult = 'succeeded';
          await retain();
        }
        return result;
      } catch (original) {
        const error =
          original instanceof GatewayUnsupportedFeatureError
            ? new GatewayAttemptFailure({ kind: 'unsupported', settled: true }, original)
            : original;
        const failure = (error as { failure?: PiAiFailure } | null)?.failure;
        entry.failureKind =
          failure?.kind ??
          (input.signal.aborted && error === input.signal.reason ? 'cancelled' : 'unknown');
        entry.terminalResult = 'failed';
        await retain();
        throw error;
      }
    },
  });
}

function cacheSignalTokensOf(usage: unknown): number {
  const parsed = publicGatewayUsage(usage);
  return Math.max(
    (parsed.cacheReadTokens ?? 0) + (parsed.cacheWriteTokens ?? 0),
    parsed.inputTokens
  );
}

/** Derives cooldown expiry from a valid quota cache only when a future reset timestamp exists. */
function quotaCooldownUntilMs(
  quota: CachedSubscriptionQuotaSnapshot | null,
  nowMs: number
): number | undefined {
  if (!quota || quota.windows.length === 0) return undefined;
  const exhaustedResets = quota.windows
    .filter(
      (window) =>
        window.usedPercent >= 100 &&
        window.resetsAtMs !== undefined &&
        Number.isFinite(window.resetsAtMs) &&
        window.resetsAtMs > nowMs
    )
    .map((window) => window.resetsAtMs!);
  if (exhaustedResets.length > 0) return Math.max(...exhaustedResets);
  const futureResets = quota.windows
    .filter(
      (window) =>
        window.resetsAtMs !== undefined &&
        Number.isFinite(window.resetsAtMs) &&
        window.resetsAtMs > nowMs
    )
    .map((window) => window.resetsAtMs!);
  return futureResets.length > 0 ? Math.min(...futureResets) : undefined;
}

async function recordFailureCooldown(input: {
  readonly selection: GatewaySelection;
  readonly failure: PiAiFailure;
  readonly nowMs: number;
  readonly providers: ReadonlyMap<string, ResolvedLLMProviderConfig>;
  readonly resolvedByConcrete: ReadonlyMap<string, ResolvedLLMProviderConfig>;
  readonly bindingFingerprints: ReadonlyMap<string, string>;
  readonly resolveBindingFingerprint: (provider: ResolvedLLMProviderConfig) => Promise<string>;
  readonly providerSubscriptionAccountManager?: ProviderSubscriptionAccountManager | undefined;
}): Promise<void> {
  const { selection, failure, nowMs } = input;
  if (
    failure.kind !== 'rate_limited' &&
    failure.kind !== 'provider_unavailable' &&
    failure.kind !== 'quota_exhausted'
  ) {
    return;
  }
  const pKey = gatewayMemberPathKey(selection.path);
  const provider =
    input.providers.get(pKey) ??
    input.resolvedByConcrete.get(
      `${selection.route.providerProfileId}\0${selection.route.providerModel}`
    );
  let cooldownUntil = parseGatewayCooldownUntilMs(failure, nowMs);
  if (
    cooldownUntil === undefined &&
    failure.kind === 'quota_exhausted' &&
    input.providerSubscriptionAccountManager &&
    provider?.subscriptionProviderId &&
    provider.accountSlotId
  ) {
    try {
      const cachedQuota = await input.providerSubscriptionAccountManager.getCachedQuotaForSmart(
        {
          subscriptionProviderId: provider.subscriptionProviderId,
          accountSlotId: provider.accountSlotId,
        },
        nowMs
      );
      cooldownUntil = quotaCooldownUntilMs(cachedQuota, nowMs);
    } catch {
      /* Read-only cache lookup failures never invent cooldowns or mask the Provider failure. */
    }
  }
  if (cooldownUntil !== undefined) {
    const bindingFingerprint =
      input.bindingFingerprints.get(pKey) ??
      (provider ? await input.resolveBindingFingerprint(provider) : undefined);
    recordGatewayRouteCooldown(
      selection.route.providerProfileId,
      selection.route.providerModel,
      cooldownUntil,
      nowMs,
      bindingFingerprint
    );
  }
}

/**
 * Registers the public OpenAI-compatible LLM Gateway routes.
 *
 * @param dependencies Hono app and current Gateway runtime dependencies.
 */
export function registerLlmGatewayRoutes({
  app,
  isOn,
  providerCredentialAuthority,
  providerCredentialConfigured,
  coreDb,
  serverWork,
  llmGatewayDispatcher,
  providerSubscriptionAccountManager,
  resolveGatewayProvider,
  runtimeConfig,
}: {
  readonly app: Hono<{ Variables: AuthVariables }>;
  readonly coreDb?: AuthorityDataRoot;
  readonly serverWork?: ServerWorkCommandBinding;
  /** Whether the administrators leave this group of entries on. */
  readonly isOn: () => Promise<boolean>;
  readonly llmGatewayDispatcher: LLMGatewayProviderDispatcher;
  readonly providerSubscriptionAccountManager?: ProviderSubscriptionAccountManager;
  /** Uncached non-decrypting live credential authority check for in-flight stream revalidation. */
  readonly providerCredentialAuthority?: ProviderCredentialAuthorityChecker;
  /** Live API-key presence without Vault material resolution. */
  readonly providerCredentialConfigured?: ProviderCredentialConfigured;
  readonly resolveGatewayProvider: RegistryGatewayProviderResolver;
  readonly runtimeConfig: () => RuntimeConfigSnapshot;
}): void {
  /**
   * Checks whether the runtime config and the administrators leave the Gateway on.
   *
   * @returns True when Gateway routes are enabled.
   */
  async function isGatewayEnabled(): Promise<boolean> {
    return runtimeConfig().gatewayConfig.enabled && (await isOn());
  }

  /** Remote Gateway calls are new execution even when no Workspace metadata is supplied. */
  function assertAgentWorkAvailable(): void {
    if (runtimeConfig().openKitConfig.security?.pauseAgentWork)
      throw new OpenAICompatibleProviderError({
        code: 'agent_work_paused',
        message: 'Agent work is paused by a server administrator.',
        type: 'invalid_request_error',
        status: 503,
      });
  }

  /** Rechecks current public Workspace authority at each effect or disclosure boundary. */
  async function assertPublicAuthority(
    context: Context<{ Variables: AuthVariables }>,
    actor: ActorRef,
    metadata: unknown,
    details?: {
      readonly endpoint?: 'chat_completions' | 'responses' | undefined;
      readonly logicalModelId?: string | undefined;
      readonly requestId?: string | undefined;
    }
  ): Promise<void> {
    assertAgentWorkAvailable();
    if (!(await isGatewayEnabled())) {
      throw new OpenAICompatibleProviderError({
        ...WORKSPACE_ACCESS_DENIED,
        type: 'invalid_request_error',
      });
    }
    const check = await evaluatePublicGatewayAdmission({
      actor,
      requestActor: context.get('actor'),
      ...(coreDb ? { coreDb } : {}),
      runtimeConfig,
      metadata,
      ...(details?.endpoint ? { endpoint: details.endpoint } : {}),
      ...(details?.logicalModelId ? { logicalModelId: details.logicalModelId } : {}),
      ...(details?.requestId ? { requestId: details.requestId } : {}),
    });
    if (!check.allowed) {
      if (coreDb && check.denialDecision) {
        await recordPublicGatewayDenialDecision(
          coreDb,
          check.ownerScope,
          check.workspaceId,
          check.denialDecision
        );
      }
      throw new OpenAICompatibleProviderError({
        ...WORKSPACE_ACCESS_DENIED,
        type: 'invalid_request_error',
      });
    }
  }

  /**
   * Records an LLM gateway policy decision when durable storage is available.
   *
   * @param input Gateway policy decision details.
   */
  async function recordLlmGatewayPolicyDecision(input: {
    action: 'llm.gateway.chat_completions' | 'llm.gateway.responses';
    /** Actual native-assigned call whose dispatch requires this decision. */
    capabilityCallId?: string;
    providerId?: string | null;
    reasonCode: 'gateway_allowed' | 'gateway_disabled' | 'gateway_provider_not_allowed';
    result: 'allow' | 'deny';
    route: '/v1/chat/completions' | '/v1/responses';
  }): Promise<void> {
    if (!coreDb) {
      return;
    }

    try {
      await recordGatewayPolicyDecision({ coreDb, ...input });
    } catch (error) {
      // The opened call must settle through its existing failure handler before any dispatch.
      if (input.capabilityCallId !== undefined) throw error;
      console.warn(
        `Failed to record gateway policy decision: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  function requireLogicalModel(logicalModelId: string): LogicalModelSupply {
    return resolveRequiredLogicalModel(() =>
      resolveLogicalModelSupply(
        runtimeConfig(),
        logicalModelId,
        providerSubscriptionAccountManager,
        providerCredentialConfigured
      )
    );
  }

  app.get('/v1/models', async (c) => {
    try {
      const requestActor = c.get('actor');
      if (
        coreDb &&
        requestActor &&
        (await publicGatewayAuthorityDenied({
          actor: { kind: 'user', id: requestActor.userId },
          requestActor,
          coreDb,
          runtimeConfig,
          metadata: undefined,
        }))
      ) {
        return asApiError(
          WORKSPACE_ACCESS_DENIED.message,
          WORKSPACE_ACCESS_DENIED.code,
          WORKSPACE_ACCESS_DENIED.status
        );
      }
    } catch (error) {
      return asOpenAIGatewayError(error);
    }

    if (!(await isGatewayEnabled())) {
      return c.json(
        {
          error: {
            message: 'Gateway is disabled by policy.',
            type: 'invalid_request_error',
            code: 'gateway_disabled',
          },
        },
        403
      );
    }

    try {
      const snapshot = runtimeConfig();
      const data = resolveLogicalModelCatalog(
        snapshot.gatewayConfig,
        snapshot.providerRegistry,
        providerSubscriptionAccountManager,
        providerCredentialConfigured,
        snapshot.modelPresets
      )
        .filter((model) =>
          planLogicalModel(model, [], () => true).some((member) => member.selected)
        )
        .map((model) => ({
          id: model.id,
          object: 'model',
          owned_by: 'openkit',
          display_name: model.displayName,
          capabilities: model.capabilities,
          ...(model.reasoningEffortLevels === undefined
            ? {}
            : { reasoningEffortLevels: model.reasoningEffortLevels }),
        }));
      return c.json({ object: 'list', data });
    } catch (cause) {
      try {
        logRedactedErrorCause('replaced_error', cause);
      } catch {
        // A cause log cannot replace the fixed result.
      }
      return asOpenAIGatewayError(
        new OpenAICompatibleProviderError({
          code: 'gateway_not_configured',
          message: 'Gateway logical model configuration is unavailable.',
          status: 503,
          type: 'provider_error',
        })
      );
    }
  });

  app.post('/v1/chat/completions', async (c) => {
    try {
      assertAgentWorkAvailable();
      const input = GatewayChatCompletionRequestSchema.parse(await c.req.json());

      const authorityActor = { kind: 'user', id: c.get('actor').userId } as const;
      const inputMetadata = (input as { metadata?: unknown }).metadata;
      const requestId = readPublicGatewayRequestId(inputMetadata) ?? randomUUID();
      const admission = await evaluatePublicGatewayAdmission({
        actor: authorityActor,
        requestActor: c.get('actor'),
        ...(coreDb ? { coreDb } : {}),
        runtimeConfig,
        metadata: inputMetadata,
        endpoint: 'chat_completions',
        logicalModelId: input.model,
        requestId,
      });
      if (!admission.allowed) {
        if (coreDb && admission.denialDecision) {
          await recordPublicGatewayDenialDecision(
            coreDb,
            admission.ownerScope,
            admission.workspaceId,
            admission.denialDecision
          );
        }
        return asApiError(
          WORKSPACE_ACCESS_DENIED.message,
          WORKSPACE_ACCESS_DENIED.code,
          WORKSPACE_ACCESS_DENIED.status
        );
      }

      if (!(await isGatewayEnabled())) {
        const metadata = (input as { metadata?: unknown }).metadata;
        const requestActor = c.get('actor');
        const resolvedLineage = resolvePublicLlmGatewayLineage(requestActor, metadata);
        const producer = coreDb && !resolvedLineage ? serverWork : undefined;
        return await withServerGatewayResponseProducer(producer, async () => {
          // Policy refusal is still a call, but never a Provider-contact admission.
          const durableCall = await startPublicLlmGatewayCall({
            ...(coreDb ? { coreDb } : {}),
            authorityActor,
            requestActor,
            authentication: auditAuthenticationFromActor(requestActor),
            serverWork,
            logicalModelId: input.model,
            assertAuthority: async () => {
              if (
                await publicGatewayAuthorityDenied({
                  actor: authorityActor,
                  requestActor: c.get('actor'),
                  ...(coreDb ? { coreDb } : {}),
                  runtimeConfig,
                  metadata,
                })
              )
                throw new OpenAICompatibleProviderError({
                  ...WORKSPACE_ACCESS_DENIED,
                  type: 'invalid_request_error',
                });
            },
            endpoint: 'chat_completions',
            metadata,
            request: input,
          });
          try {
            await recordLlmGatewayPolicyDecision({
              action: 'llm.gateway.chat_completions',
              ...(durableCall ? { capabilityCallId: durableCall.call.id } : {}),
              providerId: null,
              reasonCode: 'gateway_disabled',
              result: 'deny',
              route: '/v1/chat/completions',
            });
          } finally {
            await finishDurableLlmGatewayCall(durableCall, 'denied', 'gateway_disabled');
          }
          return c.json(
            {
              error: {
                message: 'Gateway is disabled by policy.',
                type: 'invalid_request_error',
                code: 'gateway_disabled',
              },
            },
            403
          );
        });
      }

      const assertAuthority = () =>
        assertPublicAuthority(c, authorityActor, inputMetadata, {
          endpoint: 'chat_completions',
          logicalModelId: input.model,
          requestId,
        });
      const { logicalModel, registry } = requireLogicalModel(input.model);

      const request = {
        ...input,
        messages: input.messages.map((message): OpenAICompatibleChatMessage => {
          const { tool_call_id, ...rest } = message;
          return { ...rest, ...(tool_call_id === undefined ? {} : { tool_call_id }) };
        }),
      };

      const metadata = (request as { metadata?: unknown }).metadata;
      const requestActor = c.get('actor');
      const resolvedLineage = admission.lineage;
      if (
        coreDb &&
        (admission.proofUnavailable || (!admission.admissionProof && !admission.decision))
      ) {
        throw new OperationError(
          'policy_admission_unavailable',
          'Admitted Policy revision snapshot is unavailable.',
          503
        );
      }
      const producer = coreDb && !resolvedLineage ? serverWork : undefined;
      return await withServerGatewayResponseProducer(producer, async (retainProducer) => {
        const durableCall = await startPublicLlmGatewayCall({
          ...(coreDb ? { coreDb } : {}),
          authorityActor,
          requestActor,
          authentication: auditAuthenticationFromActor(requestActor),
          serverWork,
          retainProducer: input.stream ? retainProducer : undefined,
          logicalModelId: logicalModel.id,
          assertAuthority,
          endpoint: 'chat_completions',
          requestId,
          ...(admission.decision !== undefined ? { decision: admission.decision } : {}),
          ...(admission.admissionProof !== undefined
            ? { admissionProof: admission.admissionProof }
            : {}),
          requireAdmissionProof: true,
          metadata,
          request,
        });
        if (durableCall) durableCall.assertAuthority = assertAuthority;
        try {
          await assertAuthority();
          const recordedEffort = await recordedEffortForCall(durableCall);
          const result = await dispatchLogicalModel<Response>({
            ...(durableCall ? { ledger: durableCall } : {}),
            onPlanSelected: async () => {
              await assertAuthority();
            },
            reasoningEffort: {
              ...(input.reasoning_effort === undefined
                ? {}
                : { requested: input.reasoning_effort }),
              ...(recordedEffort === undefined ? {} : { recorded: recordedEffort }),
              binding: 'auxiliary',
            },
            logicalModel,
            requiredCapabilities: ['chat-completions'],
            ...(providerSubscriptionAccountManager ? { providerSubscriptionAccountManager } : {}),
            ...(providerCredentialAuthority ? { providerCredentialAuthority } : {}),
            ...bindGatewayProvider(
              registry,
              resolveGatewayProvider,
              () => runtimeConfig().providerRegistry
            ),
            signal: c.req.raw.signal,
            attempt: async ({
              provider,
              providerModel,
              subscriptionModels,
              corr,
              attempt,
              execution,
              effectiveEffort,
            }) => {
              const assertAttemptAuthority = async () => {
                await execution.assertAuthority?.();
                await assertAuthority();
              };
              if (durableCall) durableCall.assertAuthority = assertAttemptAuthority;
              const admitTransport = async () => {
                await assertAttemptAuthority();
                await durableCall?.serverWorkCall?.claimContact();
              };
              const fittedRequest = withGatewayEffort(request, 'chat_completions', effectiveEffort);
              if (input.stream) {
                const stream = await llmGatewayDispatcher.createChatCompletionStream(
                  provider,
                  { ...fittedRequest, model: providerModel, stream: true },
                  {
                    capture: captureForCall(durableCall, corr, attempt),
                    onUsage: async (usage) => {
                      execution.observeUsage(usage);
                      await execution.addUsageRecordIds(
                        await recordLlmGatewayUsage({
                          durableCall,
                          model: logicalModel.id,
                          providerModel,
                          provider,
                          usage,
                        })
                      );
                    },
                    ...(subscriptionModels ? { models: subscriptionModels } : {}),
                    transport: {
                      finalRequestAdmission: admitTransport,
                      signal: c.req.raw.signal,
                      deadline: execution.deadline,
                      ...(execution.onProviderHandoff
                        ? { onProviderHandoff: execution.onProviderHandoff }
                        : {}),
                    },
                  }
                );
                return new Response(
                  normalizeGatewayTerminalStream(
                    rewriteGatewayStreamModel(
                      await execution.prepareStream(stream),
                      logicalModel.id
                    ),
                    'chat_completions',
                    { durableCall, signal: c.req.raw.signal }
                  ),
                  {
                    headers: {
                      'content-type': 'text/event-stream; charset=utf-8',
                      'cache-control': 'no-cache',
                      connection: 'keep-alive',
                    },
                  }
                );
              }

              const completion: OpenAICompatibleChatCompletionResponse =
                await llmGatewayDispatcher.createChatCompletion(
                  provider,
                  { ...fittedRequest, model: providerModel, stream: false },
                  {
                    capture: captureForCall(durableCall, corr, attempt),
                    onUsage: async (usage) => {
                      execution.observeUsage(usage);
                      await execution.addUsageRecordIds(
                        await recordLlmGatewayUsage({
                          durableCall,
                          model: logicalModel.id,
                          providerModel,
                          provider,
                          usage,
                        })
                      );
                    },
                    ...(subscriptionModels ? { models: subscriptionModels } : {}),
                    transport: {
                      finalRequestAdmission: admitTransport,
                      signal: c.req.raw.signal,
                      deadline: execution.deadline,
                      ...(execution.onProviderHandoff
                        ? { onProviderHandoff: execution.onProviderHandoff }
                        : {}),
                    },
                  }
                );
              return c.json({ ...completion, model: logicalModel.id });
            },
          });
          if (!input.stream) {
            await finishDurableLlmGatewayCall(durableCall, 'succeeded');
            await durableCall?.assertAuthority?.();
          }
          return result;
        } catch (error) {
          const cancelled = await finishDurableLlmGatewayFailure(
            durableCall,
            error,
            c.req.raw.signal,
            'llm_gateway_failed',
            'llm_gateway_cancelled'
          );
          if (cancelled) throw new GatewayRequestCancelledError();
          throw error;
        }
      });
    } catch (error) {
      return asOpenAIGatewayError(error);
    }
  });

  app.post('/v1/responses', async (c) => {
    try {
      assertAgentWorkAvailable();
      const input = GatewayResponsesRequestSchema.parse(await c.req.json());

      const authorityActor = { kind: 'user', id: c.get('actor').userId } as const;
      const inputMetadata = (input as { metadata?: unknown }).metadata;
      const requestId = readPublicGatewayRequestId(inputMetadata) ?? randomUUID();
      const admission = await evaluatePublicGatewayAdmission({
        actor: authorityActor,
        requestActor: c.get('actor'),
        ...(coreDb ? { coreDb } : {}),
        runtimeConfig,
        metadata: inputMetadata,
        endpoint: 'responses',
        logicalModelId: input.model,
        requestId,
      });
      if (!admission.allowed) {
        if (coreDb && admission.denialDecision) {
          await recordPublicGatewayDenialDecision(
            coreDb,
            admission.ownerScope,
            admission.workspaceId,
            admission.denialDecision
          );
        }
        return asApiError(
          WORKSPACE_ACCESS_DENIED.message,
          WORKSPACE_ACCESS_DENIED.code,
          WORKSPACE_ACCESS_DENIED.status
        );
      }

      if (!(await isGatewayEnabled())) {
        const metadata = (input as { metadata?: unknown }).metadata;
        const requestActor = c.get('actor');
        const resolvedLineage = resolvePublicLlmGatewayLineage(requestActor, metadata);
        const producer = coreDb && !resolvedLineage ? serverWork : undefined;
        return await withServerGatewayResponseProducer(producer, async () => {
          // Policy refusal is still a call, but never a Provider-contact admission.
          const durableCall = await startPublicLlmGatewayCall({
            ...(coreDb ? { coreDb } : {}),
            authorityActor,
            requestActor,
            authentication: auditAuthenticationFromActor(requestActor),
            serverWork,
            logicalModelId: input.model,
            assertAuthority: async () => {
              if (
                await publicGatewayAuthorityDenied({
                  actor: authorityActor,
                  requestActor: c.get('actor'),
                  ...(coreDb ? { coreDb } : {}),
                  runtimeConfig,
                  metadata,
                })
              )
                throw new OpenAICompatibleProviderError({
                  ...WORKSPACE_ACCESS_DENIED,
                  type: 'invalid_request_error',
                });
            },
            endpoint: 'responses',
            metadata,
            request: input,
          });
          try {
            await recordLlmGatewayPolicyDecision({
              action: 'llm.gateway.responses',
              ...(durableCall ? { capabilityCallId: durableCall.call.id } : {}),
              providerId: null,
              reasonCode: 'gateway_disabled',
              result: 'deny',
              route: '/v1/responses',
            });
          } finally {
            await finishDurableLlmGatewayCall(durableCall, 'denied', 'gateway_disabled');
          }
          return c.json(
            {
              error: {
                message: 'Gateway is disabled by policy.',
                type: 'invalid_request_error',
                code: 'gateway_disabled',
              },
            },
            403
          );
        });
      }

      const assertAuthority = () =>
        assertPublicAuthority(c, authorityActor, inputMetadata, {
          endpoint: 'responses',
          logicalModelId: input.model,
          requestId,
        });
      const { logicalModel, registry } = requireLogicalModel(input.model);

      const request = {
        ...input,
        stream: input.stream ?? false,
      };

      const metadata = (request as { metadata?: unknown }).metadata;
      const requestActor = c.get('actor');
      const resolvedLineage = admission.lineage;
      if (
        coreDb &&
        (admission.proofUnavailable || (!admission.admissionProof && !admission.decision))
      ) {
        throw new OperationError(
          'policy_admission_unavailable',
          'Admitted Policy revision snapshot is unavailable.',
          503
        );
      }
      const producer = coreDb && !resolvedLineage ? serverWork : undefined;
      return await withServerGatewayResponseProducer(producer, async (retainProducer) => {
        const durableCall = await startPublicLlmGatewayCall({
          ...(coreDb ? { coreDb } : {}),
          authorityActor,
          requestActor,
          authentication: auditAuthenticationFromActor(requestActor),
          serverWork,
          retainProducer: input.stream ? retainProducer : undefined,
          logicalModelId: logicalModel.id,
          assertAuthority,
          endpoint: 'responses',
          requestId,
          ...(admission.decision !== undefined ? { decision: admission.decision } : {}),
          ...(admission.admissionProof !== undefined
            ? { admissionProof: admission.admissionProof }
            : {}),
          requireAdmissionProof: true,
          metadata,
          request,
        });
        if (durableCall) durableCall.assertAuthority = assertAuthority;
        try {
          await assertAuthority();
          const recordedEffort = await recordedEffortForCall(durableCall);
          const result = await dispatchLogicalModel<Response>({
            ...(durableCall ? { ledger: durableCall } : {}),
            onPlanSelected: async () => {
              await assertAuthority();
            },
            reasoningEffort: {
              ...(input.reasoning?.effort === undefined
                ? {}
                : { requested: input.reasoning?.effort }),
              ...(recordedEffort === undefined ? {} : { recorded: recordedEffort }),
              binding: 'auxiliary',
            },
            logicalModel,
            requiredCapabilities: ['responses'],
            ...(providerSubscriptionAccountManager ? { providerSubscriptionAccountManager } : {}),
            ...(providerCredentialAuthority ? { providerCredentialAuthority } : {}),
            ...bindGatewayProvider(
              registry,
              resolveGatewayProvider,
              () => runtimeConfig().providerRegistry
            ),
            signal: c.req.raw.signal,
            attempt: async ({
              provider,
              providerModel,
              subscriptionModels,
              corr,
              attempt,
              execution,
              effectiveEffort,
            }) => {
              const assertAttemptAuthority = async () => {
                await execution.assertAuthority?.();
                await assertAuthority();
              };
              if (durableCall) durableCall.assertAuthority = assertAttemptAuthority;
              const admitTransport = async () => {
                await assertAttemptAuthority();
                await durableCall?.serverWorkCall?.claimContact();
              };
              const fittedRequest = withGatewayEffort(request, 'responses', effectiveEffort);
              if (input.stream) {
                const stream = await llmGatewayDispatcher.createResponsesStream(
                  provider,
                  { ...fittedRequest, model: providerModel, stream: true },
                  {
                    capture: captureForCall(durableCall, corr, attempt),
                    onUsage: async (usage) => {
                      execution.observeUsage(usage);
                      await execution.addUsageRecordIds(
                        await recordLlmGatewayUsage({
                          durableCall,
                          model: logicalModel.id,
                          providerModel,
                          provider,
                          usage,
                        })
                      );
                    },
                    ...(subscriptionModels ? { models: subscriptionModels } : {}),
                    transport: {
                      finalRequestAdmission: admitTransport,
                      signal: c.req.raw.signal,
                      deadline: execution.deadline,
                      ...(execution.onProviderHandoff
                        ? { onProviderHandoff: execution.onProviderHandoff }
                        : {}),
                    },
                  }
                );
                return new Response(
                  normalizeGatewayTerminalStream(
                    rewriteGatewayStreamModel(
                      await execution.prepareStream(stream),
                      logicalModel.id
                    ),
                    'responses',
                    { durableCall, signal: c.req.raw.signal }
                  ),
                  {
                    headers: {
                      'content-type': 'text/event-stream; charset=utf-8',
                      'cache-control': 'no-cache',
                      connection: 'keep-alive',
                    },
                  }
                );
              }

              const response: OpenAICompatibleResponsesResponse =
                await llmGatewayDispatcher.createResponses(
                  provider,
                  { ...fittedRequest, model: providerModel },
                  {
                    capture: captureForCall(durableCall, corr, attempt),
                    onUsage: async (usage) => {
                      execution.observeUsage(usage);
                      await execution.addUsageRecordIds(
                        await recordLlmGatewayUsage({
                          durableCall,
                          model: logicalModel.id,
                          providerModel,
                          provider,
                          usage,
                        })
                      );
                    },
                    ...(subscriptionModels ? { models: subscriptionModels } : {}),
                    transport: {
                      finalRequestAdmission: admitTransport,
                      signal: c.req.raw.signal,
                      deadline: execution.deadline,
                      ...(execution.onProviderHandoff
                        ? { onProviderHandoff: execution.onProviderHandoff }
                        : {}),
                    },
                  }
                );
              return c.json({ ...response, model: logicalModel.id });
            },
          });
          if (!input.stream) {
            await finishDurableLlmGatewayCall(durableCall, 'succeeded');
            await durableCall?.assertAuthority?.();
          }
          return result;
        } catch (error) {
          const cancelled = await finishDurableLlmGatewayFailure(
            durableCall,
            error,
            c.req.raw.signal,
            'llm_gateway_failed',
            'llm_gateway_cancelled'
          );
          if (cancelled) throw new GatewayRequestCancelledError();
          throw error;
        }
      });
    } catch (error) {
      return asOpenAIGatewayError(error);
    }
  });
}
