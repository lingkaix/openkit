import { randomUUID } from 'node:crypto';
import type { ActorRef } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import {
  type CapabilityLedgerOwner,
  finishCapabilityCall,
  startCapabilityCall,
} from '../capability/usage-ledger.js';
import type { CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import { getThread, workspaceHistory } from '../history/work-history.js';
import { updateThread } from '../history/work-history-writes.js';
import { trackLocalTitleAbort } from '../local-ai/title-abort.js';
import { workspaceAuthority } from '../operation-admission.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { authorizeWorkspace, currentWorkspaceAuthority } from '../policy/operation-authorizer.js';
import { assertAgentWorkNotPaused } from '../runtime/agent-work-pause.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { bindGatewayProvider, dispatchLogicalModel } from './gateway-routes.js';
import { recordInternalLlmGatewayUsage } from './gateway-usage.js';
import { hasSelectableAvailableLeaf, resolveLogicalModel } from './logical-models.js';
import { admitModelRequest } from './model-request-admission.js';
import {
  type OpenAICompatibleChatCompletionRequest,
  type OpenAICompatibleChatCompletionResponse,
  OpenAICompatibleProviderError,
} from './openai-compatible-client.js';
import type { LLMGatewayDispatchContext } from './provider-dispatcher.js';

/** Prompt measured in bench.md section 3. */
export const TITLE_SYSTEM_PROMPT = `Summarize the user's message into a short, natural title (3-6 words in English, or 6-14 characters in Chinese).
Rules:
1. Match the user's language: if the message contains Chinese, write a Chinese title (keeping English technical terms like Gateway, SQLite, OAuth intact); if the message is purely English, write an English title in normal words with spaces.
2. Never use snake_case or kebab-case.
3. Output ONLY the title, no quotes, no punctuation at the end.
Examples:
User: 帮我看看为什么 worker container 启动的时候挂载 volume 失败了
Title: 排查 Worker 容器挂载失败
User: Fix the memory leak in the WebSocket heartbeat timer when a client disconnects abruptly.
Title: Fix WebSocket Heartbeat Memory Leak`;

/** Admission window for a title call. There is no local exemption. */
export const TITLE_CONTEXT_TOKENS = 6144;

/** Output reserve passed to admitModelRequest. */
export const TITLE_OUTPUT_RESERVE = 32;

/** Title attempt budget, including time waiting for the single llama slot. */
export const TITLE_DEADLINE_MS = 10_000;

/** Product input cap, in Unicode code points. */
export const TITLE_INPUT_CODE_POINTS = 500;

/** Sanitizer reject cap, in Unicode code points. */
export const TITLE_MAX_CODE_POINTS = 80;

/** A Thread that Core just opened for the words of a person or of a Coordinator. */
export interface NewThread {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly words: string;
  /** Who is responsible for the work, and so for the use of the model. */
  readonly actor: ActorRef;
  /** Authenticated caller when known, used to check current `llm.gateway.use` authority. */
  readonly requestActor?: Actor | undefined;
}

/** Asks for a better name of a new Thread. It returns at once. */
export type NameNewThread = (thread: NewThread) => void;

/** First 500 code points of the product input. */
export function titleSource(text: string): string {
  return [...text].slice(0, TITLE_INPUT_CODE_POINTS).join('');
}

/**
 * Strips one think block, one leading Title:, markdown marks, surrounding quotes,
 * and trailing punctuation, then collapses whitespace.
 *
 * @returns The title, or null when the result is empty or longer than 80 code points.
 */
export function sanitizeTitle(raw: string): string | null {
  let text = raw.replace(/<think>[\s\S]*?<\/think>/gi, '');
  text = text.replace(/^Title:\s*/i, '');
  text = text.replace(/[*#`]/g, '');
  text = text.replace(/^[\s"'“”‘’]+|[\s"'“”‘’]+$/g, '');
  const chars = [...text];
  while (chars.length > 0) {
    const last = chars[chars.length - 1] ?? '';
    if (last === '_' || last === '-' || !/^\p{P}$/u.test(last)) break;
    chars.pop();
  }
  text = chars.join('').replace(/\s+/g, ' ').trim();
  if (text.length === 0 || [...text].length > TITLE_MAX_CODE_POINTS) return null;
  return text;
}

/**
 * Names the Threads that Core opens for a Task or a Goal, when the Gateway has a title model.
 *
 * Such a Thread starts with the first words of its text as name. It keeps that name when no model is
 * chosen, when the call fails and when Core stops. A name that a person gave meanwhile always stays.
 */
export function createThreadNames(
  services: Pick<CoreServices, 'admission' | 'dataRoot' | 'runtimeConfig' | 'shutdown'>,
  gateway: Pick<
    GatewayModule,
    | 'dispatcher'
    | 'providerCredentialConfigured'
    | 'providerSubscriptionAccountManager'
    | 'resolveGatewayProvider'
  > &
    Partial<Pick<GatewayModule, 'providerCredentialAuthority'>>
): NameNewThread {
  const { admission, dataRoot, runtimeConfig } = services;
  const isPaused = () => runtimeConfig.current().openKitConfig.security?.pauseAgentWork;

  async function mayUseModel(input: NewThread): Promise<boolean> {
    if (input.requestActor) {
      const { requestActor } = input;
      return withWorkerWorkspaceMembership(
        admission,
        workspaceAuthority(admission, requestActor, input.workspaceId),
        () =>
          authorizeWorkspace(admission, requestActor, input.workspaceId, {
            mutating: false,
            policyOperation: 'llm.gateway.use',
          }) !== null
      );
    }
    const userId = input.actor.kind === 'user' ? input.actor.id : input.actor.responsibleUserId;
    if (!userId) return false;
    return withWorkerWorkspaceMembership(
      admission,
      {
        mode: 'workspace',
        workspaceId: input.workspaceId,
        memberUserIds: [userId],
        extraUserIds: [userId],
        includeAdminTokensForUserIds: [userId],
      },
      () =>
        currentWorkspaceAuthority(
          admission,
          input.workspaceId,
          input.actor,
          'llm.gateway.use',
          true,
          undefined,
          { mutating: false, retainedPolicyAuthor: true }
        ) !== null
    );
  }

  async function nameThread(input: NewThread, logicalModelId: string): Promise<void> {
    if (!(await mayUseModel(input))) return;
    const history = workspaceHistory(dataRoot, input.workspaceId, CORE_CALLER);
    const { name } = await getThread(history, input.threadId);
    const title = await generateTitle(input, logicalModelId);
    if (title && name) await updateThread(history, input.threadId, { name: title }, name);
  }

  async function generateTitle(input: NewThread, logicalModelId: string): Promise<string | null> {
    const { workspaceId, threadId, actor } = input;
    const { gatewayConfig, modelPresets, providerRegistry } = runtimeConfig.current();
    const { providerSubscriptionAccountManager } = gateway;
    const logicalModel = resolveLogicalModel(
      gatewayConfig,
      providerRegistry,
      logicalModelId,
      providerSubscriptionAccountManager,
      gateway.providerCredentialConfigured,
      modelPresets
    );
    if (!logicalModel || !hasSelectableAvailableLeaf(logicalModel)) return null;
    const messages = [
      { role: 'system' as const, content: TITLE_SYSTEM_PROMPT },
      { role: 'user' as const, content: `User: ${titleSource(input.words)}\nTitle:` },
    ];
    const caller = new AbortController();
    const signal = AbortSignal.any([
      AbortSignal.timeout(TITLE_DEADLINE_MS),
      caller.signal,
      services.shutdown,
    ]);
    const workspaceDb: Extract<CapabilityLedgerOwner, { readonly scope: 'workspace' }> = {
      scope: 'workspace',
      dataRoot,
      workspaceId,
    };
    const call = await startCapabilityCall({
      workspaceDb,
      workspaceId,
      authorityActor: actor,
      threadId,
      family: 'llm',
      operation: 'llm.title_generation',
      capabilityId: 'llm.chat_completions',
      providerRef: logicalModelId,
      serviceRef: 'llm-gateway',
      redactionClass: 'metadata-only',
      summary: 'Thread title.',
      requestId: randomUUID(),
      sourceIds: [],
    });
    let executionStarted = false;
    const assertMayStart = () => {
      if (!executionStarted) assertAgentWorkNotPaused(isPaused());
    };
    try {
      const response = await dispatchLogicalModel<OpenAICompatibleChatCompletionResponse>({
        ledger: { workspaceDb, call },
        logicalModel,
        signal,
        ...(gateway.providerCredentialAuthority
          ? { providerCredentialAuthority: gateway.providerCredentialAuthority }
          : {}),
        ...bindGatewayProvider(
          providerRegistry,
          gateway.resolveGatewayProvider,
          () => runtimeConfig.current().providerRegistry
        ),
        providerSubscriptionAccountManager,
        attempt: async ({ provider, providerModel, subscriptionModels, execution }) => {
          const request: OpenAICompatibleChatCompletionRequest = {
            model: providerModel,
            messages,
            temperature: 0,
            max_tokens: TITLE_OUTPUT_RESERVE,
          };
          admitModelRequest({
            payload: request,
            contextWindowTokens: TITLE_CONTEXT_TOKENS,
            outputReserveTokens: TITLE_OUTPUT_RESERVE,
          });
          const context: LLMGatewayDispatchContext = {
            ...(subscriptionModels ? { models: subscriptionModels } : {}),
            onUsage: async (usage) => {
              await execution.addUsageRecordIds(
                await recordInternalLlmGatewayUsage({
                  workspaceDb,
                  call,
                  logicalModelId,
                  providerId: provider.id,
                  providerModel,
                  usage,
                  succeeded: false,
                })
              );
            },
            transport: {
              signal,
              finalRequestAdmission: async () => {
                assertMayStart();
                await execution.assertAuthority?.();
                if (!executionStarted && !(await mayUseModel(input))) {
                  const { code, message, status } = WORKSPACE_ACCESS_DENIED;
                  throw new OperationError(code, message, status);
                }
              },
              onProviderHandoff: () => {
                assertMayStart();
                executionStarted = true;
              },
            },
          };
          const release = provider.baseUrl
            ? trackLocalTitleAbort(provider.baseUrl, caller)
            : () => undefined;
          try {
            assertMayStart();
            const response = await gateway.dispatcher.createChatCompletion(
              provider,
              request,
              context
            );
            execution.commit();
            await execution.assertAuthority?.();
            return response;
          } finally {
            release();
          }
        },
      });
      await finishCapabilityCall({ workspaceDb, callId: call.id, status: 'succeeded' });
      const content = response.choices[0]?.message.content;
      return typeof content === 'string' ? sanitizeTitle(content) : null;
    } catch (error) {
      await finishCapabilityCall({
        workspaceDb,
        callId: call.id,
        status: titleFinishStatus(error, signal),
      });
      throw error;
    }
  }

  return (input) => {
    const { titleLogicalModelId } = runtimeConfig.current().gatewayConfig;
    if (!titleLogicalModelId || !input.words.trim() || isPaused()) return;
    nameThread(input, titleLogicalModelId).catch((error: unknown) =>
      logRedactedErrorCause('thread_title_failed', error)
    );
  };
}

function titleFinishStatus(
  error: unknown,
  signal: AbortSignal
): 'failed' | 'timed-out' | 'aborted' {
  if (error instanceof DOMException && error.name === 'TimeoutError') return 'timed-out';
  if (
    error instanceof OpenAICompatibleProviderError &&
    (error.status === 408 || error.status === 504)
  ) {
    return 'timed-out';
  }
  const reason = signal.reason;
  if (signal.aborted && reason instanceof DOMException && reason.name === 'TimeoutError') {
    return 'timed-out';
  }
  if (signal.aborted) return 'aborted';
  return 'failed';
}
