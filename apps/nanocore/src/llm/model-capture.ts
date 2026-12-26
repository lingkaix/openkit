import { randomUUID } from 'node:crypto';
import { setImmediate as yieldToIo } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { ReleaseBuildIdentity } from '@openkit/app-api-schemas';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type { CapabilityLedgerOwner } from '../capability/usage-ledger.js';
import type { NewTurnObservation } from '../runtime/turn-observation-records.js';
import { recordTurnObservation } from '../runtime/turn-observations.js';
import {
  getTurnCaptureCoverage,
  type HistoryScope,
  serverHistory,
  workspaceHistory,
} from '../runtime/work-history.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { checkLargeModelText, containsModelCredential } from './model-credential-check.js';
import type { ModelSemanticEvent } from './model-semantic-content.js';
import { digestLlmSystemPrompt } from './system-prompt-digest.js';

/** The largest request or response that is kept with its Turn. */
const CONTENT_LIMIT_BYTES = 16 * 1024 * 1024;

/** The model call of one Turn. The caller has admitted the Turn; provider data never names it. */
export interface ModelCaptureContext {
  readonly owner: CapabilityLedgerOwner;
  readonly threadId: string;
  readonly turnId: string;
  readonly corr: string;
  readonly attempt?: number | undefined;
  readonly capabilityCallId?: string | undefined;
  readonly runtimeOriginRef?: string | null | undefined;
}

/** What Core could not keep, although the Turn must have it. No provider is asked then. */
export class ModelCaptureError extends Error {
  public readonly code = 'model_capture_unavailable';
  public constructor(options?: ErrorOptions) {
    super('Model observation retention is unavailable.', options);
    this.name = 'ModelCaptureError';
  }
}

/** History of the owner of a model call, as Core writes it. */
function historyOf(owner: CapabilityLedgerOwner): HistoryScope {
  return owner.scope === 'workspace'
    ? workspaceHistory(owner.dataRoot, owner.workspaceId, CORE_CALLER)
    : serverHistory(owner.dataRoot, CORE_CALLER);
}

/** Records what one Turn runs with, before its first model call. */
export async function recordTurnEnvironment(
  history: HistoryScope,
  turnId: string,
  environment: {
    /** Startup release identity read once at process boot (never re-read from disk on Main). */
    readonly release: ReleaseBuildIdentity;
    readonly systemPrompt: string;
    readonly tools: readonly {
      readonly name: string;
      readonly inputSchema: Readonly<Record<string, unknown>>;
    }[];
    /** The Skills that were selected for the Turn; an empty selection is a fact too. */
    readonly assistantSkillAdmission?: unknown;
  }
): Promise<void> {
  const { release, systemPrompt, tools, assistantSkillAdmission } = environment;
  await keep(history, turnId, {
    id: 'env',
    type: 'env.bound',
    ts: new Date().toISOString(),
    obs: 'nanocore',
    payload: {
      release,
      systemPromptDigest: digestLlmSystemPrompt({
        endpoint: 'responses',
        request: { instructions: systemPrompt },
      }),
      tools: tools.map(({ name, inputSchema }) => ({
        name,
        inputSchemaDigest: sha256CanonicalJson(inputSchema),
      })),
      ...(assistantSkillAdmission === undefined ? {} : { assistantSkillAdmission }),
    },
  });
}

/** Records one mandatory observation. A full Turn says so itself, which is a kept gap. */
async function keep(
  history: HistoryScope,
  turnId: string,
  observation: NewTurnObservation
): Promise<void> {
  let intake: Awaited<ReturnType<typeof recordTurnObservation>>;
  try {
    intake = await recordTurnObservation(history, turnId, observation);
  } catch (error) {
    throw new ModelCaptureError({ cause: error });
  }
  if (intake === 'ended') throw new ModelCaptureError();
}

type Content =
  | { readonly state: 'off' | 'kept'; readonly body?: string }
  | {
      readonly state: 'unavailable';
      readonly reason:
        | 'credential-excluded'
        | 'limit-exceeded'
        | 'capture-failed'
        /** The Turn does not say which capture setting it was admitted with. */
        | 'setting-unknown';
    };

/**
 * Keeps one model call with its Turn: the configuration and the request before the provider is
 * asked, and one response when it ends.
 *
 * Content is kept only when the Turn was admitted with capture on. Content that cannot be kept
 * leaves its reason instead. A response that cannot be stored never fails the work it belongs to.
 */
export class ModelCapture {
  private readonly history: HistoryScope;
  private readonly variants: readonly string[];
  private readonly id = randomUUID();
  /** What was received so far, by the place of its part in the response. */
  private readonly received = new Map<unknown, ReceivedPart>();
  private partialBytes = 0;
  private reportedModel: string | undefined;
  private setting: 'on' | 'off' | 'unknown' = 'unknown';

  public constructor(
    private readonly context: ModelCaptureContext,
    secrets: readonly string[],
    private readonly providerRef: string
  ) {
    this.history = historyOf(context.owner);
    this.variants = secrets
      .filter(Boolean)
      .flatMap((secret) => [
        secret,
        encodeURIComponent(secret),
        new URLSearchParams({ value: secret }).toString().slice('value='.length),
      ]);
  }

  /** Records what is asked of which model. The provider may be asked only after this. */
  public async request(request: unknown): Promise<void> {
    const input = record(request);
    const reasoning = record(input.reasoning);
    const configuration = {
      providerRef: this.providerRef,
      model: input.model,
      sampling: select(
        {
          temperature: input.temperature,
          topP: input.top_p,
          maxOutputTokens:
            input.max_output_tokens ?? input.max_completion_tokens ?? input.max_tokens,
          reasoningEffort: reasoning.effort ?? input.reasoning_effort,
          reasoningSummary: reasoning.summary,
          reasoningContext: reasoning.context,
        },
        [
          'temperature',
          'topP',
          'maxOutputTokens',
          'reasoningEffort',
          'reasoningSummary',
          'reasoningContext',
        ]
      ),
    };
    if (this.excludedMetadata(configuration)) throw new ModelCaptureError();
    try {
      const coverage = await getTurnCaptureCoverage(this.history, this.context.turnId);
      this.setting = coverage?.value ?? 'unknown';
    } catch (error) {
      throw new ModelCaptureError({ cause: error });
    }
    await keep(
      this.history,
      this.context.turnId,
      await this.observation('request', 'request', () => admittedModelRequest(request), {
        ...configuration,
        systemPromptDigest: digestLlmSystemPrompt({
          endpoint: Array.isArray(input.messages) ? 'chat_completions' : 'responses',
          request,
        }),
      })
    );
  }

  /** Follows the response and records it once, when it ends. */
  public async event(event: ModelSemanticEvent): Promise<void> {
    if (typeof event.reportedModel === 'string') this.reportedModel = event.reportedModel;
    if (this.receive(event)) return;
    if (!['done', 'error', 'interrupted', 'failed', 'truncated'].includes(event.type)) return;
    const response = await this.observation(
      'response',
      event.type,
      () => {
        if (event.type === 'done' && event.message !== undefined) return event.message;
        if (this.partialBytes > CONTENT_LIMIT_BYTES) throw new ContentTooLargeError();
        return this.observed(event.message);
      },
      this.reportedModel ? { reportedModel: this.reportedModel } : {}
    );
    this.received.clear();
    try {
      await recordTurnObservation(this.history, this.context.turnId, response);
    } catch (error) {
      // The request stays without a response, which is how this gap shows.
      console.warn('A model response could not be kept with its Turn.', error);
    }
  }

  /** Keeps one received piece of content until the response ends. */
  private receive(event: ModelSemanticEvent): boolean {
    const { type, delta, contentIndex } = event;
    const finished =
      type === 'text_end'
        ? { text: event.content, ...select(event, ['id', 'phase']) }
        : type === 'toolcall_end'
          ? record(event.toolCall)
          : undefined;
    if (typeof delta !== 'string' && finished === undefined) return false;
    const size = typeof delta === 'string' ? delta : (JSON.stringify(finished) ?? '');
    this.partialBytes += Buffer.byteLength(size);
    if (this.setting !== 'on' || this.partialBytes > CONTENT_LIMIT_BYTES) {
      this.received.clear();
      return true;
    }
    const part = this.received.get(contentIndex) ?? {
      type: type.startsWith('text_') ? ('text' as const) : ('toolCall' as const),
      pieces: [],
    };
    this.received.set(contentIndex, part);
    if (typeof delta === 'string') part.pieces.push(delta);
    else if (finished) part.finished = finished;
    return true;
  }

  /**
   * What was received before the response stopped. The provider's last message counts first, and
   * every received part that it does not hold in full is added, so that nothing seen is lost.
   */
  private observed(message: unknown): Record<string, unknown> {
    const last = record(message);
    const kept: readonly unknown[] = Array.isArray(last.content) ? last.content : [];
    // One part of the last message stands for one received part. Its place says nothing, because
    // the message leaves out the parts that are not kept.
    const open = kept.map(record);
    const missing = [...this.received.values()].flatMap(receivedContents).filter((part) => {
      const holder = open.findIndex((candidate) => holds(candidate, part));
      if (holder >= 0) open.splice(holder, 1);
      return holder < 0;
    });
    return { type: 'partial', ...last, content: [...kept, ...missing] };
  }

  /** Configuration and observation metadata are checked synchronously, even with capture off. */
  private excludedMetadata(metadata: unknown): boolean {
    for (const text of distinctTexts(metadata)) {
      if (containsModelCredential(text, this.variants)) return true;
    }
    return false;
  }

  private async observation(
    direction: 'request' | 'response',
    event: string,
    content: () => unknown,
    metadata: Readonly<Record<string, unknown>>
  ): Promise<NewTurnObservation> {
    const excluded = this.excludedMetadata(metadata);
    const { body, ...state } = excluded
      ? { state: 'unavailable' as const, reason: 'credential-excluded' as const, body: undefined }
      : { body: undefined, ...(await this.admit(content)) };
    const { attempt = 0, capabilityCallId, runtimeOriginRef = null } = this.context;
    return {
      id: `${this.id}:${direction}`,
      type: 'model.observed',
      ts: new Date().toISOString(),
      obs: 'llm-gateway',
      corr: this.context.corr,
      ...(direction === 'response' ? { parent: `${this.id}:request` } : {}),
      payload: {
        direction,
        event,
        attempt,
        runtimeOriginRef,
        ...(capabilityCallId ? { capabilityCallId } : {}),
        ...(excluded ? {} : metadata),
        content: state,
      },
      ...(body === undefined ? {} : { body }),
    };
  }

  /** Decides whether the content is kept, or what is said in its place. */
  private async admit(content: () => unknown): Promise<Content> {
    if (this.setting === 'off') return { state: 'off' };
    if (this.setting === 'unknown') return { state: 'unavailable', reason: 'setting-unknown' };
    try {
      const admitted = content();
      const texts = distinctTexts(admitted);
      // Each code unit needs at least one JSON byte, plus two quotes per string. Still check
      // every text first so that exclusion and check failure take precedence over size.
      const tooLarge = [...texts].some((text) => text.length + 2 > CONTENT_LIMIT_BYTES);
      const body = tooLarge ? null : JSON.stringify(admitted);
      if (await containsExcludedCredential(texts, this.variants)) {
        return { state: 'unavailable', reason: 'credential-excluded' };
      }
      return body === null || Buffer.byteLength(body) > CONTENT_LIMIT_BYTES
        ? { state: 'unavailable', reason: 'limit-exceeded' }
        : { state: 'kept', body };
    } catch (error) {
      return {
        state: 'unavailable',
        reason: error instanceof ContentTooLargeError ? 'limit-exceeded' : 'capture-failed',
      };
    }
  }
}

class ContentTooLargeError extends Error {}

/** One part of a response as it arrived: in pieces, and as a whole when it was finished. */
interface ReceivedPart {
  readonly type: 'text' | 'toolCall';
  readonly pieces: string[];
  finished?: Readonly<Record<string, unknown>>;
}

type ReceivedContent =
  | { readonly type: 'toolCall'; readonly partialArguments: string }
  | (Readonly<Record<string, unknown>> & { readonly type: 'text' | 'toolCall' });

/** The content of one received part: the finished form, and the pieces unless it holds them. */
function receivedContents({ type, pieces, finished }: ReceivedPart): ReceivedContent[] {
  const text = pieces.join('');
  const whole: ReceivedContent[] = finished === undefined ? [] : [{ ...finished, type }];
  if (!text) return whole;
  const partial: ReceivedContent =
    type === 'text' ? { type, text } : { type, partialArguments: text };
  return whole[0] && holds(record(whole[0]), partial) ? whole : [...whole, partial];
}

/** Whether a part shows everything that a received one does. */
function holds(part: Readonly<Record<string, unknown>>, received: ReceivedContent): boolean {
  if (part.type !== received.type) return false;
  if (!('partialArguments' in received)) {
    return Object.entries(received).every(([field, value]) =>
      field === 'text'
        ? String(part.text ?? '').startsWith(String(value))
        : isDeepStrictEqual(part[field], value)
    );
  }
  try {
    return isDeepStrictEqual(part.arguments, JSON.parse(String(received.partialArguments)));
  } catch {
    // Arguments that broke off are no value yet, so no finished call can hold them.
    return false;
  }
}

/** Positive-selects admitted request fields while preserving exact content strings and Tool JSON. */
export function admittedModelRequest(value: unknown): Record<string, unknown> {
  const request = record(value);
  const result = select(request, [
    'model',
    'stream',
    'instructions',
    'temperature',
    'top_p',
    'max_tokens',
    'max_completion_tokens',
    'max_output_tokens',
    'parallel_tool_calls',
    'stop',
    'response_format',
    'text',
  ]);
  if (request.reasoning !== undefined)
    result.reasoning = select(record(request.reasoning), ['effort', 'summary', 'context']);
  if (request.reasoning_effort !== undefined) result.reasoning_effort = request.reasoning_effort;
  if (Array.isArray(request.messages))
    result.messages = request.messages.map(admittedInput).filter((item) => item !== null);
  if (typeof request.input === 'string') result.input = request.input;
  else if (Array.isArray(request.input))
    result.input = request.input.map(admittedInput).filter((item) => item !== null);
  if (Array.isArray(request.tools)) result.tools = request.tools.map(admittedTool);
  if (typeof request.tool_choice === 'string') result.tool_choice = request.tool_choice;
  else if (request.tool_choice) {
    const choice = record(request.tool_choice);
    result.tool_choice = {
      ...select(choice, ['type', 'name']),
      ...(choice.function ? { function: select(record(choice.function), ['name']) } : {}),
    };
  }
  return result;
}

/** Selects message and Tool input fields; private reasoning items and carriers are never copied. */
function admittedInput(value: unknown): Record<string, unknown> | null {
  const input = record(value);
  if (['reasoning', 'compaction'].includes(String(input.type))) return null;
  const result = select(input, [
    'type',
    'role',
    'id',
    'name',
    'namespace',
    'call_id',
    'tool_call_id',
    'arguments',
    'input',
    'output',
    'status',
    'phase',
    'execution',
  ]);
  if (typeof input.content === 'string' || input.content === null) result.content = input.content;
  else if (Array.isArray(input.content))
    result.content = input.content.flatMap((value) => {
      const part = record(value);
      if (['text', 'input_text', 'output_text'].includes(String(part.type)))
        return [select(part, ['type', 'text'])];
      if (['image_url', 'input_image'].includes(String(part.type)))
        return [
          {
            ...select(part, ['type', 'detail']),
            image_url:
              typeof part.image_url === 'string'
                ? part.image_url
                : select(record(part.image_url), ['url', 'detail']),
          },
        ];
      return [];
    });
  if (Array.isArray(input.tool_calls))
    result.tool_calls = input.tool_calls.map((value) => {
      const call = record(value);
      return {
        ...select(call, ['type', 'id']),
        function: select(record(call.function), ['name', 'arguments']),
      };
    });
  if (Array.isArray(input.tools)) result.tools = input.tools.map(admittedTool);
  return result;
}

/** Selects Tool definitions, retaining the admitted argument schema as authored JSON. */
function admittedTool(value: unknown): Record<string, unknown> {
  const tool = record(value);
  return {
    ...select(tool, [
      'type',
      'name',
      'description',
      'parameters',
      'strict',
      'format',
      'defer_loading',
      'execution',
    ]),
    ...(tool.function
      ? { function: select(record(tool.function), ['name', 'description', 'parameters', 'strict']) }
      : {}),
    ...(Array.isArray(tool.tools) ? { tools: tool.tools.map(admittedTool) } : {}),
  };
}

/** Collect the immutable keys and values in admission order before the first yield. */
function distinctTexts(value: unknown): Set<string> {
  const texts = new Set<string>();
  const pending: unknown[] = [value];
  const seen = new Set<object>();
  while (pending.length) {
    const entry = pending.pop();
    if (typeof entry === 'string') texts.add(entry);
    else if (entry && typeof entry === 'object' && !seen.has(entry)) {
      seen.add(entry);
      pending.push(...Object.keys(entry), ...Object.values(entry));
    }
  }
  return texts;
}

const SLICE_CHARS = 64 * 1024;

/** Yield between texts. A single large text must still be searched as a whole, including nested JSON. */
async function containsExcludedCredential(
  texts: Set<string>,
  variants: readonly string[]
): Promise<boolean> {
  let deadline = performance.now() + 1;
  let timeout: AbortSignal | undefined;
  for (const text of texts) {
    if (text.length > SLICE_CHARS) {
      // A timeout retires the reader, so other calls waiting on it also record a capture gap.
      timeout ??= AbortSignal.timeout(5_000);
      // Transfer the original UTF-16 code units, including any unpaired surrogate, without a large synchronous clone.
      const bytes = Buffer.from(new ArrayBuffer(text.length * 2));
      for (let offset = 0; offset < text.length; offset += SLICE_CHARS) {
        timeout.throwIfAborted();
        bytes.write(text.slice(offset, offset + SLICE_CHARS), offset * 2, 'utf16le');
        if (offset + SLICE_CHARS < text.length) await yieldToIo();
      }
      if (await checkLargeModelText(bytes.buffer, variants, timeout)) return true;
      deadline = performance.now() + 1;
    } else {
      if (containsModelCredential(text, variants)) return true;
      if (performance.now() >= deadline) {
        await yieldToIo();
        deadline = performance.now() + 1;
      }
    }
  }
  return false;
}

/** Copies only named semantic fields, never arbitrary transport extensions. */
function select(value: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(
    keys.filter((key) => value[key] !== undefined).map((key) => [key, value[key]])
  );
}

/** Narrows a candidate semantic object without trusting its prototype or arbitrary fields. */
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
