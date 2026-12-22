import { ASSISTANT_RUN_DEADLINE_MS } from '@openkit/config-schema';
import type { ActorRef, ReasoningEffort } from '@openkit/protocol';
import type { CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import { resolveLogicalModelSupply } from '../llm/logical-models.js';
import { recordTurnEnvironment } from '../llm/model-capture.js';
import type { ConversationMessage } from '../runtime/conversation-turns.js';
import { assertAgentWorkNotPaused } from '../security/agent-work-pause.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import type { AssistantOutcome, AssistantRun } from './assistant-turn.js';
import { createInternalAgentGatewayProvider } from './gateway-provider.js';
import {
  type AgentMessage,
  type AgentTool,
  type InternalAgentLoopInput,
  runInternalAgentLoop,
} from './internal-agent-loop.js';
import {
  type ResolvedInternalRoleProfile,
  resolveInternalRoleProfile,
} from './profile-resolver.js';
import { internalContextFailure, prepareInternalAgentContext } from './rolling-context.js';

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
  readonly tools: readonly AgentTool[];
  /** Bounds of the run, when the chosen profile sets none. */
  readonly limits?: InternalAgentLoopInput['limits'] | undefined;
  /** Throws when the person may no longer have this answer. It reads current facts each time. */
  readonly assertCurrent: () => Promise<void>;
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
  /** How the use of the model is attributed. */
  readonly usage: {
    readonly agentId: string;
    readonly operation: string;
    readonly summary: string;
    readonly endpoint: 'quick_chat' | 'responses';
  };
}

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

/** Chooses the model of a role for one person, from the configuration that is in force. */
export function selectRoleModel(
  { runtimeConfig }: CoreServices,
  gateway: GatewayModule,
  role: {
    readonly roleId: string;
    readonly userId: string;
    readonly workspaceId: string;
    readonly logicalModelId?: string | null | undefined;
  }
): ResolvedInternalRoleProfile | null {
  const { roleId, userId, workspaceId, logicalModelId } = role;
  const snapshot = runtimeConfig.current();
  const workspaceConfig = findWorkspaceConfig(snapshot, workspaceId)?.config;
  const userConfig = snapshot.userConfigs.find((entry) => entry.userId === userId)?.config;
  return resolveInternalRoleProfile({
    roleId,
    workspaceId,
    gatewayConfig: snapshot.gatewayConfig,
    profilesConfig: snapshot.internalRoleProfiles,
    providerRegistry: snapshot.providerRegistry,
    providerSubscriptionAccountManager: gateway.providerSubscriptionAccountManager,
    providerCredentialConfigured: gateway.providerCredentialConfigured,
    ...(logicalModelId ? { requestedLogicalModelId: logicalModelId } : {}),
    ...(workspaceConfig ? { workspaceConfig } : {}),
    ...(userConfig ? { userConfig } : {}),
  });
}

/**
 * Has a model answer one question inside a running Turn, with the conversation before it.
 *
 * Authority is read again before each call of the model and before the answer counts. An end that is
 * no answer is always a refusal with its reason; an unknown failure is thrown.
 */
export async function answerWithModel(
  { runtimeConfig }: CoreServices,
  gateway: GatewayModule,
  run: AssistantRun,
  question: AssistantQuestion
): Promise<AssistantOutcome> {
  const { history, turn, signal } = run;
  const { name, selection, systemPrompt, tools, assertCurrent, usage } = question;
  const { workspaceId } = history.owner;
  const assertNotPaused = () =>
    assertAgentWorkNotPaused(runtimeConfig.current().openKitConfig.security?.pauseAgentWork);
  let answering = false;
  try {
    assertNotPaused();
    const executionFailed = `${usage.operation}_execution_failed`;
    if (!selection)
      return refused(executionFailed, `${name} has no admitted logical model for this request.`);
    const { logicalModel, profile } = selection;
    if (
      !logicalModel.capabilities.includes('responses') ||
      !logicalModel.capabilities.includes('tool-calling')
    )
      return refused(
        executionFailed,
        `${name} requires an admitted logical model with responses and tool-calling capabilities.`
      );
    await recordTurnEnvironment({ ...history, caller: CORE_CALLER }, turn.id, {
      systemPrompt,
      tools,
    });
    const reasoningEffort = question.reasoningEffort ?? profile?.reasoningEffort;
    const { dispatcher, resolveGatewayProvider } = gateway;
    const { providerSubscriptionAccountManager, providerCredentialConfigured } = gateway;
    const provider = createInternalAgentGatewayProvider({
      assertExecutionAvailable: assertNotPaused,
      capture: {
        owner: { scope: 'workspace', dataRoot: history.dataRoot, workspaceId },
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
      resolveGatewayProvider,
      providerSubscriptionAccountManager,
      promptCacheScope: { sessionId: `${usage.operation}:${turn.threadId}`, workspaceId },
      usageEndpoint: usage.endpoint,
      callContext: {
        authorityActor: question.actorRef,
        ...(question.authentication ? { authentication: question.authentication } : {}),
        agentId: usage.agentId,
        workspaceId,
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
      profileId: profile?.id ?? null,
      limits: profile?.limits ?? question.limits ?? DEFAULT_LIMITS,
      signal,
      assertCurrent,
      callProvider: provider,
    });
    answering = true;
    const { handedIn } = question;
    const ask = (messages: readonly AgentMessage[], limits: InternalAgentLoopInput['limits']) =>
      runInternalAgentLoop(
        { systemPrompt, tools, model, messages, limits, signal: window.signal },
        async (call) => {
          if (handedIn?.isDone())
            return { message: { role: 'assistant', content: [], truncated: false } };
          await window.assertCurrent();
          return provider(call);
        }
      );
    let exit = await ask(window.messages, window.limits);
    if (handedIn && exit.kind === 'quiescent' && !handedIn.isDone()) {
      const answers = exit.messages
        .slice(window.messages.length)
        .flatMap((message) => (message.role === 'assistant' ? [message] : []));
      const toolCalls = answers.flatMap(({ content }) => content).filter(isToolCall).length;
      const { maxModelTurns, maxToolCalls } = window.limits;
      if (answers.length < maxModelTurns && toolCalls < maxToolCalls)
        exit = await ask(
          [
            ...exit.messages,
            { role: 'user', content: [{ type: 'text', text: handedIn.reminder }] },
          ],
          {
            ...window.limits,
            maxModelTurns: maxModelTurns - answers.length,
            maxToolCalls: maxToolCalls - toolCalls,
          }
        );
    }
    await window.assertCurrent();
    if (exit.kind === 'quiescent') {
      const text = (question.readAnswer ?? lastAnswerText)(exit.messages);
      return text
        ? { kind: 'answered', text }
        : refused('internal_agent_empty_answer', `${name} returned no publishable answer.`);
    }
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
