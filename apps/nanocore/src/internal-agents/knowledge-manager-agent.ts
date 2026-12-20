import { KNOWLEDGE_MANAGER_RUN_DEADLINE_MS } from '@openkit/config-schema';
import type { ActorRef, Item } from '@openkit/protocol';
import {
  allocateEntityId,
  ItemSchema,
  isSealedTurnTerminal,
  responsibleUserIdForActor,
  workspaceIdForOwner,
} from '@openkit/protocol';
import type { RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import type { FsStore, TerminalTurnPublication } from '../lib/store.js';
import { resolveLogicalModelSupply } from '../llm/logical-models.js';
import { withTurnModelCapture } from '../llm/model-capture.js';
import type { LLMGatewayProviderDispatcher } from '../llm/provider-dispatcher.js';
import type { ProviderSubscriptionAccountManager } from '../llm/provider-subscription-accounts.js';
import type { RegistryGatewayProviderResolver } from '../providers/llm-config.js';
import type { ProviderCredentialConfigured } from '../providers/registry.js';
import type { TurnCommandRuntimeContext } from '../runtime/types.js';
import { assertAgentWorkNotPaused } from '../security/agent-work-pause.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { ObservationCollectionStoppedError } from '../storage/work-observations.js';
import { assembleBuiltInSystemPrompt } from './builtin-prompts.js';
import { createCompactingInternalAgentProvider } from './compacting-context.js';
import { createInternalAgentGatewayProvider } from './gateway-provider.js';
import {
  type AgentMessage,
  type AgentTool,
  type InternalAgentProviderCall,
  InternalAgentProviderError,
  type JsonSchema,
  runInternalAgentLoop,
} from './internal-agent-loop.js';
import { resolveInternalRoleProfile } from './profile-resolver.js';
import { internalContextFailure } from './rolling-context.js';

type Turn = ReturnType<FsStore['getTurnById']>;

// Live handles exist only during this process; retained Turns never restart a model after reboot.
const activeKnowledgeRuns = new WeakMap<
  FsStore,
  Map<string, { controller: AbortController; finished: Promise<void> }>
>();

/** Stops an active KM Turn and waits for its ordinary terminal record before accepting Stop. */
export async function interruptKnowledgeManagerTurn(
  store: FsStore,
  turnId: string,
  context?: TurnCommandRuntimeContext
): Promise<boolean> {
  const run = activeKnowledgeRuns.get(store)?.get(turnId);
  if (!run) return false;
  if (context?.command && context.command.receipt.command !== 'turn.interrupt')
    throw new Error('Internal interruption requires its original interrupt command.');
  if (
    run.controller.signal.aborted &&
    context?.command?.receipt.key !==
      (run.controller.signal.reason as TurnCommandRuntimeContext | undefined)?.command?.receipt.key
  )
    throw new Error('Another interruption already owns this run.');
  // The existing cancellation reason carries the original command to the first terminal publisher.
  run.controller.abort(context);
  await run.finished;
  return true;
}

/** Existing Gateway dependencies; the role adds no transport, execution store or scheduler. */
export interface KnowledgeManagerAgentDependencies {
  readonly store: FsStore;
  readonly runtimeConfig: () => RuntimeConfigSnapshot;
  readonly dispatcher: Pick<LLMGatewayProviderDispatcher, 'createResponses'>;
  readonly resolveGatewayProvider: RegistryGatewayProviderResolver;
  readonly providerSubscriptionAccountManager?: ProviderSubscriptionAccountManager;
  readonly providerCredentialConfigured?: ProviderCredentialConfigured;
}

/** Trusted admission supplies the scope, fixed base, current audience and finite Tool closures. */
export interface KnowledgeManagerAgentRun {
  readonly turn: Turn;
  readonly workspaceDb: WorkspaceDb;
  readonly inputs: NonNullable<Turn['internalExecution']>['knowledge'];
  readonly messages: readonly AgentMessage[];
  readonly tools: readonly AgentTool[];
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
  /** Prepares exact trace content before the synchronous evidence predicate. */
  readonly prepareEvidence?:
    | ((items: readonly Item[], signal: AbortSignal) => Promise<void>)
    | undefined;
  readonly readEvidence: (items: readonly Item[]) => string;
  /** The existing loop validates this result Tool schema before role output admission. */
  readonly resultSchema: JsonSchema;
  /** Returns safe repair guidance for a missing prerequisite; throws for other admission failures. */
  readonly validateResult: (text: string) => undefined | string;
  /** Prepares the domain's original result Items before the shared role seals its Turn. */
  readonly terminalItems?: (patch: Parameters<FsStore['updateTurn']>[1]) => readonly Item[];
}

/** Server runs use the same bounded role loop and the existing Core evidence owner. */
export interface ServerKnowledgeManagerAgentRun
  extends Omit<KnowledgeManagerAgentRun, 'turn' | 'workspaceDb' | 'readEvidence'> {
  readonly kind: 'server';
  readonly turn: Turn;
  readonly coreDb: CoreDb;
  readonly readEvidence: (items: readonly Item[]) => string;
}

type AnyKnowledgeManagerAgentRun = KnowledgeManagerAgentRun | ServerKnowledgeManagerAgentRun;

/** Selects the original canonical owner without a Workspace alias. */
async function runTurn(
  store: FsStore,
  input: Pick<AnyKnowledgeManagerAgentRun, 'turn'>
): Promise<Turn> {
  return input.turn.owner.kind === 'server'
    ? store.getServerTurnById(input.turn.id)
    : store.getTurnById(input.turn.id);
}

/** Writes only the Turn whose immutable owner admitted this run. */
async function updateRunTurn(
  store: FsStore,
  turn: Turn,
  patch: Parameters<FsStore['updateTurn']>[1],
  items?: readonly Item[],
  interruptCommand?: TerminalTurnPublication['interruptCommand']
) {
  if (patch.status && isSealedTurnTerminal(patch.status))
    return await store.completeTurn(turn.id, patch, {
      ...(items ? { items } : {}),
      interruptCommand,
    });
  return turn.owner.kind === 'server'
    ? await store.updateServerTurn(turn.id, patch)
    : await store.updateTurn(turn.id, patch);
}

/** Pins finite role admission before a daily trigger returns; this performs no Provider effect. */
export async function pinKnowledgeManagerExecution(
  dependencies: KnowledgeManagerAgentDependencies,
  input: Pick<AnyKnowledgeManagerAgentRun, 'turn' | 'inputs'>
) {
  const turn = await runTurn(dependencies.store, input);
  const userId = responsibleUserIdForActor(turn.triggerActor);
  if (!userId || !input.inputs || turn.agentId !== 'knowledge-manager' || turn.status !== 'running')
    throw new Error('Knowledge Manager input is unavailable.');
  const snapshot = dependencies.runtimeConfig();
  const userConfig = snapshot.userConfigs.find((entry) => entry.userId === userId)?.config;
  const workspaceId = turn.owner.kind === 'server' ? undefined : workspaceIdForOwner(turn.owner);
  const workspaceConfig = workspaceId
    ? findWorkspaceConfig(snapshot, workspaceId)?.config
    : undefined;
  const pinned = turn.internalExecution;
  const selection = resolveInternalRoleProfile({
    roleId: 'knowledge-manager',
    ...(workspaceId ? { workspaceId } : {}),
    gatewayConfig: snapshot.gatewayConfig,
    profilesConfig: snapshot.internalRoleProfiles,
    providerRegistry: snapshot.providerRegistry,
    providerSubscriptionAccountManager: dependencies.providerSubscriptionAccountManager,
    providerCredentialConfigured: dependencies.providerCredentialConfigured,
    ...(pinned ? { requestedLogicalModelId: pinned.logicalModelId } : {}),
    ...(userConfig ? { userConfig } : {}),
    ...(workspaceConfig ? { workspaceConfig } : {}),
  });
  if (
    !selection ||
    !selection.logicalModel.capabilities.includes('responses') ||
    !selection.logicalModel.capabilities.includes('tool-calling')
  )
    throw new Error('Knowledge Manager logical model is unavailable.');
  const threshold = pinned?.threshold ?? selection.logicalModel.contextManagement.compactThreshold;
  if (
    pinned &&
    (pinned.contextStrategy !== 'compaction' ||
      JSON.stringify(pinned.knowledge) !== JSON.stringify(input.inputs))
  )
    throw new Error('Knowledge Manager admitted inputs changed.');
  const limits = selection.profile?.limits ?? {
    maxModelTurns: 8,
    maxToolCalls: 24,
    deadlineMs: KNOWLEDGE_MANAGER_RUN_DEADLINE_MS,
  };
  await updateRunTurn(dependencies.store, turn, {
    internalExecution: {
      roleId: 'knowledge-manager',
      logicalModelId: selection.logicalModel.id,
      contextStrategy: 'compaction',
      threshold,
      profileId:
        pinned?.profileId !== undefined ? pinned.profileId : (selection.profile?.id ?? null),
      limits: pinned?.limits ?? { ...limits },
      knowledge: input.inputs,
    },
  });
  return {
    selection,
    threshold,
    limits,
  };
}

/**
 * Executes one fresh, bounded Knowledge Manager Turn with its own model usage and canonical transcript.
 *
 * The caller owns query isolation, notebook admission and output validation. A settled or interrupted Turn is never replayed. Maintenance Tools publish only their admitted fixed-base candidate; model text cannot authorize publication.
 */
export async function runKnowledgeManagerAgent(
  dependencies: KnowledgeManagerAgentDependencies,
  input: KnowledgeManagerAgentRun
): Promise<{ readonly turnId: string; readonly text: string }> {
  if (
    input.turn.owner.kind !== 'workspace' ||
    input.turn.owner.workspaceId !== input.workspaceDb.workspaceId
  )
    throw new Error('Knowledge Manager Workspace owner mismatch.');
  return runBoundedKnowledgeManagerAgent(dependencies, input);
}

/** Executes a Server role on the same loop, capture, compaction and cancellation owners. */
export async function runServerKnowledgeManagerAgent(
  dependencies: KnowledgeManagerAgentDependencies,
  input: ServerKnowledgeManagerAgentRun
): Promise<{ readonly turnId: string; readonly text: string }> {
  if (input.turn.owner.kind !== 'server')
    throw new Error('Knowledge Manager Server owner mismatch.');
  return runBoundedKnowledgeManagerAgent(dependencies, input);
}

/** Owns the single live cancellation handle for either canonical Thread owner. */
async function runBoundedKnowledgeManagerAgent(
  dependencies: KnowledgeManagerAgentDependencies,
  input: AnyKnowledgeManagerAgentRun
): Promise<{ readonly turnId: string; readonly text: string }> {
  assertAgentWorkNotPaused(dependencies.runtimeConfig().openKitConfig.security?.pauseAgentWork);
  const { store } = dependencies;
  const controller = new AbortController();
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let runs = activeKnowledgeRuns.get(store);
  if (!runs) {
    runs = new Map();
    activeKnowledgeRuns.set(store, runs);
  }
  if (runs.has(input.turn.id)) throw new Error('Knowledge Manager Turn is already running.');
  runs.set(input.turn.id, { controller, finished });
  try {
    return await executeKnowledgeManagerAgent(
      dependencies,
      { ...input, signal: AbortSignal.any([input.signal, controller.signal]) },
      controller
    );
  } finally {
    runs.delete(input.turn.id);
    finish();
  }
}

/** Executes within the caller's live cancellation handle, retaining the normal Turn lifecycle. */
async function executeKnowledgeManagerAgent(
  dependencies: KnowledgeManagerAgentDependencies,
  input: AnyKnowledgeManagerAgentRun,
  controller: AbortController
): Promise<{ readonly turnId: string; readonly text: string }> {
  const { store } = dependencies;
  const interruptSignal = controller.signal;
  const turn = await runTurn(store, input);
  if (turn.agentId !== 'knowledge-manager' || turn.status !== 'running')
    throw new Error('Knowledge Manager Turn is not admitted.');
  let deadlineSignal: AbortSignal | undefined;
  try {
    input.signal.throwIfAborted();
    input.assertCurrent();
    const { selection, threshold, limits } = await pinKnowledgeManagerExecution(
      dependencies,
      input
    );
    const logicalModel = selection.logicalModel;
    const systemPrompt = assembleBuiltInSystemPrompt('knowledge-manager');
    deadlineSignal = AbortSignal.timeout(limits.deadlineMs);
    const signal = AbortSignal.any([input.signal, deadlineSignal]);
    let resultText: string | undefined;
    let usedToolCalls = 0;
    let repairUsed = false;
    let notebookSubmissionAttempted = false;
    const tools: AgentTool[] = [
      ...input.tools.map(
        (tool): AgentTool => ({
          ...tool,
          execute: async (value: unknown, context: Parameters<AgentTool['execute']>[1]) => {
            if (resultText !== undefined) throw new Error('Knowledge result is already submitted.');
            usedToolCalls += 1;
            // Repair can read evidence or supply a missing submission, but cannot repeat an edit effect.
            if (
              repairUsed &&
              (tool.name === 'knowledge.notebook-workspace.update' ||
                (tool.name === 'knowledge.notebook.update' && notebookSubmissionAttempted))
            )
              return {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: 'Repair cannot repeat notebook effects. Start a new request.',
                  },
                ],
              };
            if (tool.name === 'knowledge.notebook.update') notebookSubmissionAttempted = true;
            return tool.execute(value, context);
          },
        })
      ),
      {
        name: 'knowledge.result',
        description:
          'Finish this run by submitting the structured result. Use this Tool instead of a text answer. For maintenance, first submit the notebook candidate or no-change outcome through knowledge.notebook.update. A result grants no publication authority.',
        inputSchema: input.resultSchema,
        execute: async (value) => {
          signal.throwIfAborted();
          input.assertCurrent();
          if (resultText !== undefined) throw new Error('Knowledge result is already submitted.');
          usedToolCalls += 1;
          const text = JSON.stringify(value);
          const guidance = input.validateResult(text);
          if (guidance) return { isError: true, content: [{ type: 'text', text: guidance }] };
          resultText = text;
          return { content: [{ type: 'text', text: 'Result accepted.' }] };
        },
      },
    ];
    const commitMessages = createKnowledgeManagerTranscript(store, turn, turn.triggerActor);
    const result = await withTurnModelCapture(
      'kind' in input
        ? {
            store,
            turn: await store.getServerTurnById(turn.id),
            coreDb: input.coreDb,
            environment: { systemPrompt, tools },
            onCollectionStop: (error) => controller.abort(error),
          }
        : {
            store,
            turn: store.getTurnById(turn.id),
            workspaceDb: input.workspaceDb,
            environment: { systemPrompt, tools },
            onCollectionStop: (error) => controller.abort(error),
          },
      async (capture) => {
        const ordinary = createInternalAgentGatewayProvider({
          assertExecutionAvailable: () =>
            assertAgentWorkNotPaused(
              dependencies.runtimeConfig().openKitConfig.security?.pauseAgentWork
            ),
          capture,
          logicalModel,
          ...(selection.profile?.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: selection.profile.reasoningEffort }),
          resolveLogicalModelSupply: (id) =>
            resolveLogicalModelSupply(
              dependencies.runtimeConfig(),
              id,
              dependencies.providerSubscriptionAccountManager,
              dependencies.providerCredentialConfigured
            ),
          dispatcher: dependencies.dispatcher,
          resolveGatewayProvider: dependencies.resolveGatewayProvider,
          ...(dependencies.providerSubscriptionAccountManager
            ? {
                providerSubscriptionAccountManager: dependencies.providerSubscriptionAccountManager,
              }
            : {}),
          promptCacheScope: {
            sessionId: turn.threadId,
            ...(turn.owner.kind === 'server'
              ? {}
              : { workspaceId: workspaceIdForOwner(turn.owner) }),
          },
          usageEndpoint: 'responses',
          callContext: {
            authorityActor: turn.triggerActor,
            agentId: 'knowledge-manager',
            ...(turn.owner.kind === 'server'
              ? { owner: { kind: 'server' as const } }
              : { workspaceId: workspaceIdForOwner(turn.owner) }),
            family: 'llm',
            operation: 'knowledge.run',
            capabilityId: 'inference.local.knowledge-manager',
            providerRef: null,
            requestId: null,
            serviceRef: 'llm-gateway',
            redactionClass: 'metadata-only',
            summary: 'Knowledge Manager bounded Turn.',
          },
        });
        const provider = createCompactingInternalAgentProvider({
          store,
          turn,
          compactThreshold: threshold,
          limits,
          assertCurrent: input.assertCurrent,
          prepareEvidence: input.prepareEvidence,
          readEvidence: (items: readonly Item[]) =>
            'kind' in input
              ? input.readEvidence(items.map((item) => ItemSchema.parse(item)))
              : input.readEvidence(items.map((item) => ItemSchema.parse(item))),
          commitMessages,
          callProvider: ordinary,
        });
        // One repair turn may read missing evidence or submit an unsubmitted candidate. It shares
        // the captured Provider, compaction call budget and absolute deadline; effects are not repeated.
        let resultRequested = false;
        const callIds = new Set<string>();
        const resultProvider: InternalAgentProviderCall = async (request) => {
          request.signal.throwIfAborted();
          // The compacting Provider owns pre-dispatch and post-response source validation.
          // The result Tool is terminal. End the loop without another Provider effect.
          if (resultText !== undefined)
            return { message: { role: 'assistant', content: [], truncated: false } };
          if (resultRequested) {
            if (repairUsed) throw new Error('Knowledge result repair failed.');
            repairUsed = true;
          }
          const response = await provider(request);
          for (const part of response.message.content) {
            if (part.type !== 'toolCall') continue;
            if (callIds.has(part.callId))
              throw new Error('Knowledge result repair has invalid Tool calls.');
            callIds.add(part.callId);
          }
          resultRequested = response.message.content.some(
            (part) => part.type === 'toolCall' && part.name === 'knowledge.result'
          );
          return response;
        };
        const loopInput = {
          systemPrompt,
          messages: input.messages,
          tools,
          model: {
            logicalModelId: logicalModel.id,
            capabilities: logicalModel.capabilities,
            modelFamilyId: logicalModel.modelFamilyId,
          },
          limits,
          signal,
        };
        let exit = await runInternalAgentLoop(loopInput, resultProvider);
        await commitMessages(exit.messages);
        if (resultText === undefined && exit.kind === 'quiescent' && !repairUsed) {
          repairUsed = true;
          if (usedToolCalls >= limits.maxToolCalls)
            throw new Error('Knowledge Tool budget is exhausted.');
          exit = await runInternalAgentLoop(
            {
              ...loopInput,
              messages: [
                ...exit.messages,
                {
                  role: 'user',
                  content: [
                    {
                      type: 'text',
                      text: 'The run has no accepted result. Complete missing evidence reads or the unsubmitted native notebook outcome, then call knowledge.result with its required fields. Plain text is not a result. Do not repeat notebook effects.',
                    },
                  ],
                },
              ],
              limits: {
                ...limits,
                maxToolCalls: limits.maxToolCalls - usedToolCalls,
              },
            },
            resultProvider
          );
          await commitMessages(exit.messages);
        }
        signal.throwIfAborted();
        if (exit.kind === 'failed')
          throw new InternalAgentProviderError(exit.code, 'Knowledge Manager provider failed.');
        input.assertCurrent();
        if (resultText === undefined)
          throw new Error(`Knowledge Manager returned no accepted result (${exit.kind}).`);
        return resultText;
      }
    );
    const terminal = {
      status: 'completed',
      completedAt: new Date().toISOString(),
    } as const;
    await updateRunTurn(store, turn, terminal, input.terminalItems?.(terminal));
    return { turnId: turn.id, text: result };
  } catch (error) {
    // Only this role's deadline is a KM timeout; caller cancellation keeps its original cause.
    const timeout =
      !input.signal.aborted && deadlineSignal?.aborted
        ? {
            code: 'knowledge_manager_timeout',
            message: 'knowledge_manager_timeout: Knowledge Manager reached its run deadline.',
          }
        : undefined;
    if (!isSealedTurnTerminal((await runTurn(store, input)).status)) {
      const collectionStop =
        input.signal.reason instanceof ObservationCollectionStoppedError
          ? input.signal.reason
          : undefined;
      const terminal = {
        status: collectionStop ? 'interrupted' : input.signal.aborted ? 'cancelled' : 'failed',
        completedAt: new Date().toISOString(),
        error: collectionStop
          ? { code: collectionStop.code, message: collectionStop.message }
          : (timeout ??
            internalContextFailure(error) ?? {
              code:
                error instanceof InternalAgentProviderError && error.code === 'provider_call_failed'
                  ? error.code
                  : 'knowledge_manager_failed',
              message:
                'Knowledge Manager run failed. Inspect the retained Turn before a new request.',
            }),
      } as const;
      await updateRunTurn(
        store,
        turn,
        terminal,
        input.terminalItems?.(terminal),
        (interruptSignal.reason as TurnCommandRuntimeContext | undefined)?.command ?? undefined
      );
    }
    throw timeout
      ? Object.assign(new Error(timeout.message, { cause: error }), { code: timeout.code })
      : error;
  }
}

/**
 * Awaits acknowledged ordinary Items for accepted loop messages, including each completed Tool pair.
 *
 * Model call IDs correlate retained calls but select no effect. The full ordered source inventory is returned for compaction; summaries are never copied into that inventory.
 */

export function createKnowledgeManagerTranscript(
  store: FsStore,
  turn: Turn,
  actor: ActorRef
): (messages: readonly AgentMessage[]) => Promise<readonly Item[]> {
  const committed = new Map<string, Item>();
  const create = (value: unknown): Promise<Item> =>
    turn.owner.kind === 'server'
      ? store.createServerItem(ItemSchema.parse(value))
      : store.createItem(ItemSchema.parse(value));
  return async (messages) => {
    const items: Item[] = [];
    for (const [index, message] of messages.entries()) {
      if (message.role === 'tool') continue;
      const text = message.content
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('');
      if (text) {
        const key = `message:${index}`;
        if (!committed.has(key)) {
          const timestamp = new Date().toISOString();
          const base = {
            id: allocateEntityId('it'),
            owner: turn.owner,
            threadId: turn.threadId,
            turnId: turn.id,
            status: 'completed' as const,
            createdAt: timestamp,
            completedAt: timestamp,
            text,
          };
          committed.set(
            key,
            await create(
              message.role === 'user'
                ? { ...base, type: 'user-message', actor }
                : { ...base, type: 'assistant-message' }
            )
          );
        }
        items.push(committed.get(key)!);
      }
      if (message.role !== 'assistant') continue;
      for (const part of message.content) {
        if (part.type !== 'toolCall') continue;
        const result = messages.find(
          (candidate) => candidate.role === 'tool' && candidate.callId === part.callId
        );
        // A cancelled run can end with an unsettled call. It has no accepted result to summarize.
        if (!result || result.role !== 'tool') continue;
        const key = `call:${part.callId}`;
        if (!committed.has(key)) {
          const timestamp = new Date().toISOString();
          committed.set(
            key,
            await create({
              id: allocateEntityId('it'),
              owner: turn.owner,
              threadId: turn.threadId,
              turnId: turn.id,
              type: 'tool-call',
              causationId: part.callId,
              status: result.isError ? 'failed' : 'completed',
              tool: part.name,
              server: null,
              arguments:
                typeof part.arguments === 'object' &&
                part.arguments !== null &&
                !Array.isArray(part.arguments)
                  ? (part.arguments as Record<string, unknown>)
                  : null,
              result: JSON.stringify(result.content),
              error: result.isError ? 'Tool failed.' : null,
              durationMs: null,
              createdAt: timestamp,
              completedAt: timestamp,
            })
          );
        }
        items.push(committed.get(key)!);
      }
    }
    // Native publication outcomes can be committed between a call and its loop result.
    // Include that accepted canonical prefix so exact history ranges and summary source counts agree.
    return (
      turn.owner.kind === 'server'
        ? await store.getServerTurnById(turn.id)
        : store.getTurnById(turn.id)
    ).items.filter(
      (item) =>
        item.type !== 'context-summary' &&
        item.type !== 'reasoning' &&
        ['completed', 'failed'].includes(item.status)
    );
  };
}
