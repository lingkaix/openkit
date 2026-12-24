import { createHash } from 'node:crypto';
import type { Item, Thread, Turn } from '@openkit/protocol';
import { compareCodeUnits, deriveEntityId } from '@openkit/protocol';
import type { PiAiFailure } from '../llm/pi-ai-failure.js';
import { contextRestartId } from '../runtime/core-run-turns.js';
import type { TurnMetadata } from '../runtime/history-records.js';
import { getThread, type HistoryScope, listThreadTurns } from '../runtime/work-history.js';
import { recordTurn } from '../runtime/work-history-writes.js';
import { contextIsExternallyInfluenced } from '../security/context-influence.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { threadSegmentHistory } from '../storage/thread-segmentation.js';
import { assertInternalAgentContextFits } from './gateway-provider.js';
import {
  type AgentMessage,
  type AgentTool,
  type InternalAgentLogicalModel,
  type InternalAgentLoopInput,
  type InternalAgentProviderCall,
  InternalAgentProviderError,
  raceWithSignal,
} from './internal-agent-loop.js';
import { redactInternalAgentText } from './redaction.js';

/** What a run of the Knowledge Manager works on. */
export type KnowledgeWork = NonNullable<Turn['internalExecution']>['knowledge'];

type Summary = Extract<Item, { type: 'context-summary' }>;

/** The largest summary that a model may write. */
const SUMMARY_LIMIT_BYTES = 65_536;

/** What one run needs to build the messages that its model sees. */
export interface InternalAgentContextInput {
  /** History as the person of this run may read it. */
  readonly history: HistoryScope;
  /** The running Turn. It is the only unfinished one of its Thread. */
  readonly turn: TurnMetadata;
  readonly systemPrompt: string;
  /** Admitted facts about resources and configuration, without credentials. */
  readonly environmentFacts?: unknown;
  readonly tools: readonly AgentTool[];
  readonly model: InternalAgentLogicalModel;
  readonly profileId?: string | null;
  readonly bounds: {
    readonly context: number | null | undefined;
    readonly output: number | null | undefined;
  };
  readonly requiredMessages: readonly AgentMessage[];
  /** Fixed messages that stay before the history on every call. */
  readonly prefixMessages?: readonly AgentMessage[];
  readonly limits: InternalAgentLoopInput['limits'];
  readonly signal: AbortSignal;
  /** Throws when the person may not continue this run. It reads current facts each time. */
  readonly assertCurrent: () => Promise<void>;
  /**
   * Checks what these Items were based on. Evidence that cannot be read is an error.
   */
  readonly readEvidence?:
    | ((items: readonly Item[], signal: AbortSignal) => Promise<ContextEvidence>)
    | undefined;
  readonly callProvider: InternalAgentProviderCall;
  /** For a run of the Knowledge Manager: what it works on. The Turn keeps it. */
  readonly knowledge?: KnowledgeWork;
}

/** Why the answers of a conversation are not used any more, as a person reads it. */
const LAPSED = {
  withdrawn: 'The Knowledge behind them was changed or withdrawn.',
  unknown: 'They are from before an update of OpenKit, and their sources cannot be checked.',
};
type LapsedReason = keyof typeof LAPSED;

/** What Items were based on: a digest of it while all of it holds, or why it does not. */
export type ContextEvidence = { readonly digest: string } | { readonly lapsed: LapsedReason };

/** The messages of one run and what is left of its limits. */
export interface InternalAgentContext {
  readonly messages: readonly AgentMessage[];
  readonly limits: InternalAgentLoopInput['limits'];
  readonly signal: AbortSignal;
  /** Checks deadline, authority and evidence again, before each call and before the answer. */
  readonly assertCurrent: () => Promise<void>;
}

/** Hashes a normalized known canonical representation without allocating a record identity. */
export function internalContextDigest(value: unknown): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
}

/** Reads the Turns of a conversation, with the earlier segments that it continues, oldest first. */
export async function readConversationTurns(
  history: HistoryScope,
  threadId: string
): Promise<Turn[]> {
  const threads = new Map<string, Thread>();
  let next: string | null | undefined = threadId;
  while (next && !threads.has(next)) {
    const thread: Thread = await getThread(history, next);
    threads.set(thread.id, thread);
    next = thread.segment ? thread.parentThreadId : null;
  }
  const chain = threadSegmentHistory((id) => {
    const thread = threads.get(id);
    if (!thread) throw new Error('recovery_required: unresolved Thread segment');
    return thread;
  }, threads.get(threadId) as Thread);
  const turns: Turn[] = [];
  for (const { id } of chain) turns.push(...(await listThreadTurns(history, id)));
  return turns;
}

/** The Items of a conversation that a model may be shown again, in order. */
export function internalContextItems(turns: readonly Turn[], runningTurnId?: string): Item[] {
  return turns
    .filter((turn) => turn.id !== runningTurnId)
    .flatMap(({ items }) => items)
    .filter(
      (item) =>
        item.type !== 'reasoning' &&
        item.type !== 'context-summary' &&
        ((item.type !== 'assistant-message' && item.type !== 'user-message') ||
          item.status === 'completed')
    );
}

/** Whether a person wrote this Item. Everything else can repeat what its author was given. */
export const isFromPerson = ({ type }: Pick<Item, 'type'>): boolean => type === 'user-message';

/** Whether the conversation goes on from this Turn without the answers before it. */
export const isRestart = ({ id, items }: Turn): boolean =>
  items.some((item) => item.id === contextRestartId(id));

/**
 * The Items that this run may show its model again. Any answer before a restart can repeat the
 * evidence that was withdrawn, so only the words of the person stay from there.
 */
function carriedItems(turns: readonly Turn[], runningTurnId: string): Item[] {
  const restart = Math.max(turns.findLastIndex(isRestart), 0);
  return [
    ...internalContextItems(turns.slice(0, restart)).filter(isFromPerson),
    ...internalContextItems(turns.slice(restart), runningTurnId),
  ];
}

/** Identifies the exact Items of a range, and for a rolling one how each of their Turns ended. */
export function internalContextSourceDigest(
  turns: readonly Pick<Turn, 'id' | 'status' | 'error'>[],
  items: readonly Item[],
  strategy: Summary['strategy'] = 'rolling'
): string {
  if (strategy === 'compaction') return internalContextDigest({ version: 1, sources: items });
  const outcomes = new Map(turns.map(({ id, status, error }) => [id, { status, error }]));
  return internalContextDigest({
    version: 1,
    sources: items.map((item) => ({ item, turnOutcome: outcomes.get(item.turnId) })),
  });
}

/** Projects accepted history as inert observations; Tool records never execute or acquire instruction authority. */
export function internalContextMessage(item: Item): AgentMessage {
  const text =
    item.type === 'user-message' || item.type === 'assistant-message'
      ? redactInternalAgentText(item.text)
      : `<retained_item>${redactInternalAgentText(JSON.stringify(item))}</retained_item>`;
  return item.type === 'assistant-message'
    ? { role: 'assistant', content: [{ type: 'text', text }], truncated: false }
    : { role: 'user', content: [{ type: 'text', text }] };
}

/** Shows Items to a model, and beside them how a Turn ended that did not simply complete. */
function contextMessages(
  outcomes: ReadonlyMap<string, Turn>,
  items: readonly Item[]
): AgentMessage[] {
  const observedTurns = new Set<string>();
  return items.flatMap((item) => {
    const messages = [internalContextMessage(item)];
    const turn = outcomes.get(item.turnId);
    if (turn && !observedTurns.has(turn.id) && (turn.status !== 'completed' || turn.error)) {
      messages.push(
        userMessage(
          `<retained_turn_outcome>${redactInternalAgentText(JSON.stringify({ turnId: turn.id, status: turn.status, error: turn.error }))}</retained_turn_outcome>`
        )
      );
    }
    observedTurns.add(item.turnId);
    return messages;
  });
}

function userMessage(text: string): AgentMessage {
  return { role: 'user', content: [{ type: 'text', text }] };
}

/** Digest of the evidence of a run whose Tools leave none behind. */
const NO_EVIDENCE = internalContextDigest({ version: 1, entries: [] });

/**
 * Builds the messages of one run from the history of its conversation.
 *
 * Ended Turns never change, so the history is read once. When it does not fit, the model first
 * writes summaries of whole earlier parts, with this run's own budget and without Tools. Each
 * summary is stored as an Item, and later runs use it as long as what it covers is still the same.
 *
 * @throws InternalAgentProviderError when the history cannot fit, a summary is not usable, or the
 * deadline passes. Other failures come from the person's authority, the evidence or the provider.
 */
export async function prepareInternalAgentContext(
  input: InternalAgentContextInput
): Promise<InternalAgentContext> {
  const { history, turn, systemPrompt, tools, model, limits } = input;
  const startedAt = Date.now();
  const deadline = AbortSignal.timeout(limits.deadlineMs);
  const signal = AbortSignal.any([input.signal, deadline]);
  const deadlineError = () =>
    new InternalAgentProviderError(
      'internal_agent_context_deadline',
      'Internal Agent deadline elapsed.'
    );
  const assertFits = (messages: readonly AgentMessage[]) =>
    assertInternalAgentContextFits(
      { systemPrompt, messages, tools },
      input.bounds.context ?? undefined,
      input.bounds.output ?? undefined
    );
  const fits = (messages: readonly AgentMessage[]) => {
    try {
      assertFits(messages);
      return true;
    } catch (error) {
      if (
        error instanceof InternalAgentProviderError &&
        error.code === 'internal_agent_context_exceeded'
      )
        return false;
      throw error;
    }
  };
  assertFits([]);

  const turns = await readConversationTurns(history, turn.threadId);
  const byId = new Map(turns.map((earlier) => [earlier.id, earlier]));
  // Work on a notebook starts fresh. What runs share is the notebook, so what was taken out of it, for
  // example what a person forgot, does not come back through what an earlier run said.
  const reusable = input.knowledge ? [] : carriedItems(turns, turn.id);
  const evidenceOf = async (sources: readonly Item[]): Promise<ContextEvidence> =>
    input.readEvidence
      ? input.readEvidence(
          sources.filter((item) => !isFromPerson(item)),
          signal
        )
      : { digest: NO_EVIDENCE };
  const held = await evidenceOf(reusable);
  const restart = 'lapsed' in held ? contextRestart(history, turn, held.lapsed) : null;
  const items = restart ? reusable.filter(isFromPerson) : reusable;
  const evidence = restart ? await evidenceOf(items) : held;
  const holds = async (sources: readonly Item[], digest: string) => {
    const now = await evidenceOf(sources);
    return 'digest' in now && now.digest === digest;
  };
  const assertCurrent = async () => {
    if (input.signal.aborted) throw input.signal.reason;
    if (deadline.aborted) throw deadlineError();
    await input.assertCurrent();
    if ('lapsed' in evidence || !(await holds(items, evidence.digest)))
      throw internalContextSourceUnavailable('readInternalContextEvidence');
  };
  await assertCurrent();

  const internalExecution = {
    profileId: input.profileId ?? null,
    limits,
    roleId: turn.agentId ?? '',
    logicalModelId: model.logicalModelId,
    contextStrategy: 'rolling' as const,
    threshold: (input.bounds.context ?? 0) - (input.bounds.output ?? 0),
    ...(input.knowledge ? { knowledge: input.knowledge } : {}),
  };
  const core = { ...history, caller: CORE_CALLER };
  await recordTurn(core, turn.id, {
    facts: {
      internalExecution,
      // A run that reads external content passes that on, also through its summaries.
      ...(items.some((item) => contextIsExternallyInfluenced(byId.get(item.turnId) ?? {}))
        ? { externallyInfluenced: true }
        : {}),
    },
    // Later runs find it, so it is stored before a model answers without the earlier answers.
    items: restart ? [restart] : [],
  });

  const environmentDigest = internalContextDigest({
    version: 1,
    strategy: 'rolling',
    systemPrompt,
    tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    model,
    environmentFacts: input.environmentFacts,
  });
  const summaries = new Map(
    turns
      .flatMap((earlier) => earlier.items)
      .filter((item): item is Summary => item.type === 'context-summary')
      .map((item) => [item.id, item])
  );
  /** Whether a summary was written for this same work, and what it covers is unchanged. */
  const isValid = async (summary: Summary): Promise<boolean> => {
    const { sourceRange, previousSummary } = summary;
    const range = items.slice(0, sourceRange.itemCount);
    if (
      summary.strategy !== 'rolling' ||
      summary.logicalModelId !== model.logicalModelId ||
      byId.get(summary.turnId)?.agentId !== turn.agentId ||
      summary.environmentDigest !== environmentDigest ||
      range.length !== sourceRange.itemCount ||
      range[0]?.id !== sourceRange.firstItemId ||
      range.at(-1)?.id !== sourceRange.lastItemId ||
      internalContextSourceDigest(turns, range) !== sourceRange.sourceDigest ||
      !(await holds(range, sourceRange.evidenceDigest))
    )
      return false;
    if (!previousSummary) return true;
    const previous = summaries.get(previousSummary.itemId);
    return (
      previous !== undefined &&
      internalContextDigest(previous) === previousSummary.digest &&
      // Each earlier summary covers less, so this ends.
      previous.sourceRange.itemCount < sourceRange.itemCount &&
      (await isValid(previous))
    );
  };

  let summary: Summary | undefined;
  let boundary = 0;
  let usedModelTurns = 0;
  const prefix = input.prefixMessages ?? [];
  const required = [
    ...(restart ? [internalContextMessage(restart)] : []),
    ...input.requiredMessages,
  ];
  const covered = (end?: number) => [
    ...(summary ? [internalContextSummaryMessage(summary)] : []),
    ...contextMessages(byId, items.slice(boundary, end)),
  ];
  const assemble = () => [...prefix, ...covered(), ...required];
  if (!fits(assemble())) {
    const newest = [...summaries.values()].sort(
      (left, right) =>
        right.sourceRange.itemCount - left.sourceRange.itemCount ||
        compareCodeUnits(right.createdAt, left.createdAt) ||
        compareCodeUnits(right.id, left.id)
    );
    // An unusable summary only costs the work to write a new one.
    for (const candidate of newest) {
      if (!(await isValid(candidate))) continue;
      summary = candidate;
      boundary = candidate.sourceRange.itemCount;
      break;
    }
  }
  while (!fits(assemble())) {
    if (
      usedModelTurns >= limits.maxModelTurns - 1 ||
      boundary >= items.length ||
      !fits([
        ...prefix,
        { role: 'assistant', content: [{ type: 'text', text: 'Continuation.' }], truncated: false },
        ...required,
      ])
    )
      throw capacity();
    const requestFor = (end: number): AgentMessage[] => [
      ...prefix,
      ...covered(end),
      userMessage(
        `<openkit_context_summary_task>${JSON.stringify({
          firstItemId: items[0]?.id,
          lastItemId: items[end - 1]?.id,
          itemCount: end,
          maximumSummaryBytes: SUMMARY_LIMIT_BYTES,
        })}</openkit_context_summary_task>`
      ),
    ];
    // A longer part never makes a smaller request, so the longest one that fits is found by halves.
    let low = boundary + 1;
    let high = items.length;
    let end = boundary;
    while (low <= high) {
      const candidate = Math.floor((low + high) / 2);
      if (fits(requestFor(candidate))) {
        end = candidate;
        low = candidate + 1;
      } else high = candidate - 1;
    }
    if (end === boundary) throw capacity();
    const beforeBytes = Buffer.byteLength(JSON.stringify(covered(end)));
    await assertCurrent();
    const { message } = await raceWithSignal(
      input.callProvider({
        systemPrompt,
        messages: requestFor(end),
        tools: tools.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        })),
        model,
        signal,
      }),
      signal
    ).catch((error: unknown) => {
      if (deadline.aborted && !input.signal.aborted) throw deadlineError();
      throw error;
    });
    usedModelTurns += 1;
    const range = items.slice(0, end);
    const rangeEvidence = await evidenceOf(range);
    if ('lapsed' in rangeEvidence)
      throw internalContextSourceUnavailable('readInternalContextEvidence');
    const sourceRange = {
      firstItemId: (range[0] as Item).id,
      lastItemId: (range.at(-1) as Item).id,
      itemCount: range.length,
      sourceDigest: internalContextSourceDigest(turns, range),
      evidenceDigest: rangeEvidence.digest,
    };
    const now = new Date().toISOString();
    const next: Summary = {
      id: deriveEntityId('it', {
        kind: 'internal-context-summary',
        turnId: turn.id,
        environmentDigest,
        sourceRange,
      }),
      owner: history.owner,
      threadId: turn.threadId,
      turnId: turn.id,
      type: 'context-summary',
      ingress: 'provider',
      strategy: 'rolling',
      logicalModelId: model.logicalModelId,
      status: 'completed',
      text: summaryText(message),
      environmentDigest,
      sourceRange,
      ...(summary
        ? { previousSummary: { itemId: summary.id, digest: internalContextDigest(summary) } }
        : {}),
      createdAt: now,
      completedAt: now,
    };
    if (Buffer.byteLength(JSON.stringify([internalContextSummaryMessage(next)])) >= beforeBytes)
      throw invalidSummary();
    await assertCurrent();
    await recordTurn(core, turn.id, { items: [next] });
    summaries.set(next.id, next);
    summary = next;
    boundary = end;
  }
  await assertCurrent();
  return {
    messages: assemble(),
    limits: {
      ...limits,
      maxModelTurns: limits.maxModelTurns - usedModelTurns,
      deadlineMs: Math.max(1, limits.deadlineMs - (Date.now() - startedAt)),
    },
    signal,
    assertCurrent,
  };
}

/** Tells people and later runs that a conversation goes on without its earlier answers. */
function contextRestart(
  { owner }: HistoryScope,
  { id, threadId }: TurnMetadata,
  reason: LapsedReason
): Extract<Item, { type: 'status' }> {
  const at = new Date().toISOString();
  return {
    id: contextRestartId(id),
    owner,
    threadId,
    turnId: id,
    type: 'status',
    ingress: 'core',
    level: 'info',
    title: 'Earlier answers are not used any more',
    summary: `${LAPSED[reason]} Ask again for what is current.`,
    status: 'completed',
    createdAt: at,
    completedAt: at,
  };
}

/** The text of a complete summary. Anything else is no summary. */
function summaryText(message: Extract<AgentMessage, { role: 'assistant' }>): string {
  const text = message.content
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('');
  if (
    message.truncated ||
    message.content.some((part) => part.type !== 'text') ||
    !text.trim() ||
    text.trim() === '<context_capacity_failure/>' ||
    Buffer.byteLength(text) > SUMMARY_LIMIT_BYTES ||
    redactInternalAgentText(text) !== text
  )
    throw invalidSummary();
  return text;
}

/** Range annotation remains model-visible untrusted context and gives exact history retrieval endpoints. */
export function internalContextSummaryMessage(summary: Summary): AgentMessage {
  return {
    role: 'assistant',
    truncated: false,
    content: [
      {
        type: 'text',
        text: `<context_summary>${JSON.stringify({
          summaryItemId: summary.id,
          owner: summary.owner,
          threadId: summary.threadId,
          strategy: summary.strategy,
          logicalModelId: summary.logicalModelId,
          sourceRange: summary.sourceRange,
          text: summary.text,
          exactHistory:
            'Use thread.history.read with this source range to retrieve original Items.',
        })}</context_summary>`,
      },
    ],
  };
}

function capacity(): InternalAgentProviderError {
  return new InternalAgentProviderError(
    'internal_agent_context_exceeded',
    'Required internal Agent history cannot fit with verified source continuity.'
  );
}
/** Fixed verifier names make source failures diagnosable without disclosing exception or source bytes. */
export function internalContextSourceUnavailable(
  check:
    | 'assertCurrent'
    | 'readInternalContextEvidence'
    | 'readTurnRetrievalTraces'
    | 'readThreadRetrievalTraces'
    | 'assertConversationRetrievalTraceReadable'
    | 'assertKnowledgeRetrievalTraceReadable'
    | 'assertKnowledgeRetrievalSelectionReadable'
    | 'resolveWorkspaceKnowledgeRetrievalPages'
): InternalAgentProviderError {
  return new InternalAgentProviderError(
    'internal_agent_context_source_unavailable',
    `Required internal context source verification failed: ${check}.`
  );
}

function invalidSummary(): InternalAgentProviderError {
  return new InternalAgentProviderError(
    'internal_agent_summary_invalid',
    'The continuation summary was incomplete or did not reduce the verified window.'
  );
}

/** Projects only closed context failures into existing durable Turn diagnostics. */
export function internalContextFailure(error: unknown): { code: string; message: string } | null {
  const exceededMessage =
    'The selected model context capacity was exceeded. Reduce input or retrieve a smaller excerpt.';
  const failure = (error as { failure?: PiAiFailure } | null)?.failure;
  if (failure?.kind === 'context_overflow')
    return { code: 'internal_agent_context_exceeded', message: exceededMessage };
  if (!(error instanceof InternalAgentProviderError)) return null;
  const messages: Record<string, string> = {
    internal_agent_context_exceeded: exceededMessage,
    internal_agent_context_unavailable: 'The selected model has no usable context bounds.',
    internal_agent_context_source_unavailable:
      'Required internal Agent history source evidence is unavailable. Inspect source access and history before a new request.',
    internal_agent_summary_invalid:
      'Continuation summary production failed. Its source boundary did not advance.',
    internal_agent_model_turns_exceeded:
      'The admitted model-call budget expired before a bounded answer could complete.',
    internal_agent_context_deadline: 'The admitted internal Agent deadline expired.',
  };
  const message = messages[error.code];
  return message ? { code: error.code, message } : null;
}
