import { ASSISTANT_RUN_DEADLINE_MS } from '@openkit/config-schema';
import type { ActorRef, Item, ReasoningEffort } from '@openkit/protocol';
import type { CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import { projectedWorkspaceSettings } from '../config/workspace-config-lookup.js';
import type { ConversationMessage } from '../history/conversation-turns.js';
import { gatewayProviderProblem, projectGatewayFailure } from '../llm/gateway-routes.js';
import { resolveLogicalModelSupply } from '../llm/logical-models.js';
import { recordTurnEnvironment } from '../llm/model-capture.js';
import { OperationError } from '../operation-error.js';
import { assertAgentWorkNotPaused } from '../runtime/agent-work-pause.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import type { AssistantOutcome, AssistantRun } from './assistant-turn.js';
import { createInternalAgentGatewayProvider } from './gateway-provider.js';
import {
  type AgentMessage,
  type AgentTool,
  type InternalAgentLoopInput,
  type InternalAgentProviderCall,
  InternalAgentProviderError,
  providerToolDefinitions,
  runInternalAgentLoop,
} from './internal-agent-loop.js';
import { inspectInternalRoleModel, type ResolvedInternalRoleProfile } from './profile-resolver.js';
import {
  internalContextFailure,
  type KnowledgeWork,
  prepareInternalAgentContext,
  type TurnEvidence,
} from './rolling-context.js';

const DEFAULT_LIMITS = {
  maxModelTurns: 16,
  maxToolCalls: 48,
  deadlineMs: ASSISTANT_RUN_DEADLINE_MS,
} as const;

export type AssistantRefusal = Extract<AssistantOutcome, { kind: 'refused' }>;

export const refused = (code: string, explanation: string): AssistantRefusal => ({
  kind: 'refused',
  code,
  explanation,
});

/** What one Assistant asks a model, and on whose authority. */
export interface AssistantQuestion {
  /** Its name at the start of a sentence that a person reads. */
  readonly name: string;
  readonly actorRef: ActorRef;
  readonly authentication: ConversationMessage['authentication'];
  readonly selection: ResolvedInternalRoleProfile | null;
  readonly reasoningEffort?: ReasoningEffort | undefined;
  readonly systemPrompt: string;
  /** What the person asked, as the model shall read it. */
  readonly text: string;
  /** Fresh non-persisted messages placed before conversation history on every call of this Turn. */
  readonly prefixMessages?: readonly AgentMessage[] | undefined;
  readonly tools: readonly AgentTool[];
  /** Bounds of the run, when the chosen profile sets none. */
  readonly limits?: InternalAgentLoopInput['limits'] | undefined;
  /** Throws when the person may no longer have this answer. It reads current facts each time. */
  readonly assertCurrent: () => Promise<void>;
  /** Runs once on the first model reply to this question, before any requested Tool runs. */
  readonly onInputConsumed?: () => Promise<void>;
  /** Tells what the Turns of these earlier Items were based on. */
  readonly readEvidence?:
    | ((items: readonly Item[]) => Promise<readonly TurnEvidence[]>)
    | undefined;
  /** The refusal for an error that this Assistant knows, such as a loss of authority. */
  readonly refusalOf?: (error: unknown) => AssistantRefusal | null;
  /** Reads the answer from the messages of the run. By default it is the last text. */
  readonly readAnswer?: (messages: readonly AgentMessage[]) => string;
  /** For an answer that the model hands in with a Tool. */
  readonly handedIn?: {
    /** Whether the answer is there. The model is not called again after it. */
    readonly isDone: () => boolean;
    /** What the model is told, once, when it stops without handing in an answer. */
    readonly reminder: string;
  };
  /**
   * Tells what became stale of what this run was given itself, or null. Such an answer does not count.
   * It is asked when the model stops, and again after the model was reminded.
   */
  readonly staleAnswer?: () => Promise<{
    /** Makes what the model is told, once, so that it can read again. Called only when that is sent. */
    readonly remind: (() => string) | null;
    readonly refusal: AssistantRefusal;
  } | null>;
  /** For a run of the Knowledge Manager: what it works on. The Turn keeps it. */
  readonly knowledge?: KnowledgeWork;
  /** When true, omits earlier Turns and summaries from the Thread so each run sees only its own case. */
  readonly freshContext?: boolean;
  /** How the use of the model is attributed. */
  readonly usage: {
    readonly agentId: string;
    readonly operation: string;
    readonly summary: string;
    readonly endpoint: 'quick_chat' | 'responses';
  };
}

/** Failures of one call that come from what was asked, or from what was answered. */
const REQUEST_FAILURES = [
  'gateway_request_context_exceeded',
  'gateway_context_overflow',
  'gateway_output_limit',
  'gateway_provider_refused',
  'gateway_provider_request_invalid',
  'gateway_request_cancelled',
  'unsupported_gateway_feature',
];

/** Whether a failed call says that no model can be asked now. */
const isWithoutModel = (error: unknown): boolean =>
  !(error instanceof InternalAgentProviderError || error instanceof OperationError) &&
  !REQUEST_FAILURES.includes(projectGatewayFailure(error, 'provider_call_failed').code);

const isToolCall = ({ type }: { readonly type: string }): boolean => type === 'toolCall';

/** The text of the last message of a run. */
export function lastAnswerText(messages: readonly AgentMessage[]): string {
  const last = messages.at(-1);
  if (last?.role !== 'assistant') return '';
  return last.content
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('')
    .trim();
}

/** Resolves the configured role and its current availability for one person from current config. */
export function inspectRoleModel(
  { runtimeConfig }: CoreServices,
  gateway: GatewayModule,
  role: {
    readonly roleId: string;
    readonly userId: string;
    /** Missing for work of the server itself. */
    readonly workspaceId?: string | undefined;
    readonly logicalModelId?: string | null | undefined;
  }
) {
  const { roleId, userId, workspaceId, logicalModelId } = role;
  const snapshot = runtimeConfig.current();
  const workspaceConfig = workspaceId && projectedWorkspaceSettings(snapshot, workspaceId)?.config;
  const userConfig = snapshot.userConfigs.find((entry) => entry.userId === userId)?.config;
  return inspectInternalRoleModel({
    roleId,
    ...(workspaceId ? { workspaceId } : {}),
    gatewayConfig: snapshot.gatewayConfig,
    modelPresets: snapshot.modelPresets,
    profilesConfig: snapshot.internalRoleProfiles,
    providerRegistry: snapshot.providerRegistry,
    providerSubscriptionAccountManager: gateway.providerSubscriptionAccountManager,
    providerCredentialConfigured: gateway.providerCredentialConfigured,
    ...(logicalModelId ? { requestedLogicalModelId: logicalModelId } : {}),
    ...(workspaceConfig ? { workspaceConfig } : {}),
    ...(userConfig ? { userConfig } : {}),
  });
}

/** Chooses the model of a role for one person, from the configuration that is in force. */
export function selectRoleModel(
  ...args: Parameters<typeof inspectRoleModel>
): ResolvedInternalRoleProfile | null {
  return inspectRoleModel(...args).selection;
}

/**
 * Has a model answer one question inside a running Turn, with the conversation before it.
 *
 * Authority is read again before each call of the model and before the answer counts. An end that is
 * no answer is always a refusal with its reason; an unknown failure is thrown.
 */
export async function answerWithModel(
  { runtimeConfig, releaseIdentity }: CoreServices,
  gateway: GatewayModule,
  run: AssistantRun,
  question: AssistantQuestion
): Promise<AssistantOutcome> {
  const { history, turn, signal } = run;
  const { name, selection, systemPrompt, tools, assertCurrent, usage } = question;
  const { dataRoot, owner } = history;
  const place = owner.kind === 'workspace' ? { workspaceId: owner.workspaceId } : { owner };
  const assertNotPaused = () =>
    assertAgentWorkNotPaused(runtimeConfig.current().openKitConfig.security?.pauseAgentWork);
  let answering = false;
  let hasNoModel = false;
  let providerRefusal: AssistantRefusal | undefined;
  const withoutModel = (code: string, explanation: string): AssistantRefusal => ({
    ...refused(code, explanation),
    isUnavailable: true,
  });
  try {
    assertNotPaused();
    const executionFailed = `${usage.operation}_execution_failed`;
    if (!selection)
      return withoutModel(
        executionFailed,
        `${name} has no admitted logical model for this request.`
      );
    const { logicalModel, profile } = selection;
    if (
      !logicalModel.capabilities.includes('responses') ||
      !logicalModel.capabilities.includes('tool-calling')
    )
      return withoutModel(
        executionFailed,
        `${name} requires an admitted logical model with responses and tool-calling capabilities.`
      );
    await recordTurnEnvironment({ ...history, caller: CORE_CALLER }, turn.id, {
      release: releaseIdentity,
      systemPrompt,
      tools: providerToolDefinitions(tools),
    });
    const reasoningEffort = question.reasoningEffort ?? profile?.reasoningEffort;
    const { dispatcher, resolveGatewayProvider } = gateway;
    const { providerSubscriptionAccountManager, providerCredentialConfigured } = gateway;
    const callModel = createInternalAgentGatewayProvider({
      assertExecutionAvailable: assertNotPaused,
      capture: {
        owner:
          owner.kind === 'workspace'
            ? { scope: 'workspace', dataRoot, workspaceId: owner.workspaceId }
            : { scope: 'core', dataRoot },
        threadId: turn.threadId,
        turnId: turn.id,
      },
      logicalModel,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      resolveLogicalModelSupply: (logicalModelId) =>
        resolveLogicalModelSupply(
          runtimeConfig.current(),
          logicalModelId,
          providerSubscriptionAccountManager,
          providerCredentialConfigured
        ),
      dispatcher,
      getLiveProviderRegistry: () => runtimeConfig.current().providerRegistry,
      providerCredentialAuthority: gateway.providerCredentialAuthority,
      resolveGatewayProvider,
      providerSubscriptionAccountManager,
      promptCacheScope: {
        sessionId: `${usage.operation}:${turn.threadId}`,
        ...(owner.kind === 'workspace' ? { workspaceId: owner.workspaceId } : {}),
      },
      usageEndpoint: usage.endpoint,
      callContext: {
        authorityActor: question.actorRef,
        ...(question.authentication ? { authentication: question.authentication } : {}),
        agentId: usage.agentId,
        ...place,
        family: 'llm',
        operation: usage.operation,
        capabilityId: `inference.local.${usage.operation}`,
        providerRef: null,
        requestId: null,
        serviceRef: 'llm-gateway',
        redactionClass: 'metadata-only',
        summary: usage.summary,
      },
    });
    const provider: InternalAgentProviderCall = async (call) => {
      try {
        return await callModel(call);
      } catch (error) {
        hasNoModel = !call.signal.aborted && isWithoutModel(error);
        const problem = !call.signal.aborted && gatewayProviderProblem(error);
        providerRefusal = problem
          ? (hasNoModel ? withoutModel : refused)(problem.code, problem.message)
          : undefined;
        throw error;
      }
    };
    const model = {
      logicalModelId: logicalModel.id,
      capabilities: logicalModel.capabilities,
      modelFamilyId: logicalModel.modelFamilyId,
    };
    const window = await prepareInternalAgentContext({
      history,
      turn,
      systemPrompt,
      tools,
      model,
      bounds: logicalModel.contract ?? { context: undefined, output: undefined },
      requiredMessages: [{ role: 'user', content: [{ type: 'text', text: question.text }] }],
      ...(question.prefixMessages && question.prefixMessages.length > 0
        ? { prefixMessages: question.prefixMessages }
        : {}),
      profileId: profile?.id ?? null,
      limits: profile?.limits ?? question.limits ?? DEFAULT_LIMITS,
      signal,
      assertCurrent,
      readEvidence: question.readEvidence,
      callProvider: provider,
      knowledge: question.knowledge,
      ...(question.freshContext ? { freshContext: true } : {}),
    });
    answering = true;
    const { handedIn, staleAnswer } = question;
    let confirm = question.onInputConsumed;
    const toolSequence = { admitted: 0 };
    const ask = (messages: readonly AgentMessage[], limits: InternalAgentLoopInput['limits']) =>
      runInternalAgentLoop(
        {
          systemPrompt,
          tools,
          model,
          messages,
          limits,
          signal: window.signal,
          toolSequence,
          ...(handedIn ? { isDone: handedIn.isDone } : {}),
        },
        async (call) => {
          await window.assertCurrent();
          const reply = await provider(call);
          if (confirm) {
            await confirm();
            confirm = undefined;
          }
          return reply;
        }
      );
    let exit = await ask(window.messages, window.limits);
    const remind =
      exit.kind !== 'quiescent'
        ? null
        : handedIn && !handedIn.isDone()
          ? () => handedIn.reminder
          : (await staleAnswer?.())?.remind;
    if (remind) {
      const answers = exit.messages
        .slice(window.messages.length)
        .flatMap((message) => (message.role === 'assistant' ? [message] : []));
      const toolCalls = answers.flatMap(({ content }) => content).filter(isToolCall).length;
      const { maxModelTurns, maxToolCalls } = window.limits;
      if (answers.length < maxModelTurns && toolCalls < maxToolCalls)
        exit = await ask(
          [...exit.messages, { role: 'user', content: [{ type: 'text', text: remind() }] }],
          {
            ...window.limits,
            maxModelTurns: maxModelTurns - answers.length,
            maxToolCalls: maxToolCalls - toolCalls,
          }
        );
    }
    await window.assertCurrent();
    if (exit.kind === 'quiescent') {
      const stale = await staleAnswer?.();
      if (stale) return stale.refusal;
      const text = (question.readAnswer ?? lastAnswerText)(exit.messages);
      return text
        ? { kind: 'answered', text }
        : refused('internal_agent_empty_answer', `${name} returned no publishable answer.`);
    }
    if (exit.kind === 'failed' && providerRefusal) return providerRefusal;
    if (exit.kind === 'failed' && hasNoModel)
      return withoutModel(exit.code, `${name} could not reach its model.`);
    return refused(
      exit.kind === 'failed'
        ? exit.code
        : exit.kind === 'limit_reached'
          ? `internal_agent_${exit.limit}_limit`
          : 'internal_agent_aborted',
      `${name} could not complete this bounded run.`
    );
  } catch (error) {
    if (signal.aborted) return refused('internal_agent_aborted', `${name} was interrupted.`);
    const known = question.refusalOf?.(error);
    if (known) return known;
    if (providerRefusal) return providerRefusal;
    if (hasNoModel)
      return withoutModel('provider_call_failed', `${name} could not reach its model.`);
    const failure = internalContextFailure(error);
    if (!failure) throw error;
    return answering && failure.code === 'internal_agent_context_deadline'
      ? refused(
          'internal_agent_deadline_limit',
          `The admitted deadline expired during ${name} answer production.`
        )
      : refused(failure.code, failure.message);
  }
}
