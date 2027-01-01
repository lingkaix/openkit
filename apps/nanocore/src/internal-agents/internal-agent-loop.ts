import { createHash } from 'node:crypto';
import { isRecord } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { z } from 'zod';
import { redactInternalAgentText } from '../lib/redaction.js';
import { formatToolInputError, modelToolInputSchema } from '../tool-input.js';

/** JSON Schema supplied to a model-visible internal Tool. */
export type JsonSchema = Record<string, unknown>;

/** Text or image content admitted to the internal Agent transcript. */
export type AgentContent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string };

/** One correlated model-requested Tool call. */
export interface AgentToolCall {
  readonly callId: string;
  readonly name: string;
  readonly arguments: unknown;
}

/** Assistant response retained by the bounded internal Agent run. */
export interface AgentAssistantMessage {
  readonly role: 'assistant';
  readonly content: readonly (
    | { readonly type: 'text'; readonly text: string }
    | ({ readonly type: 'toolCall' } & AgentToolCall)
  )[];
  readonly truncated: boolean;
}

/** Private message union used only inside NanoCore internal Agent runs. */
export type AgentMessage =
  | { readonly role: 'user'; readonly content: readonly AgentContent[] }
  | AgentAssistantMessage
  | {
      readonly role: 'tool';
      readonly callId: string;
      readonly content: readonly AgentContent[];
      readonly isError: boolean;
    };

/** Server-side execution context for one admitted Tool call. */
export interface ToolExecutionContext {
  readonly callId: string;
  /** One-based accepted environment touch; model correlation and arguments cannot select it. */
  readonly toolOccurrence: number;
  readonly signal: AbortSignal;
}

/** Server-side result from one internal Agent Tool closure. */
export interface AgentToolResult {
  readonly content: readonly AgentContent[];
  readonly details?: unknown;
  readonly isError?: boolean;
}

/** An effect may have started. The caller must inspect it before any further work. */
export class ToolOutcomeUnknown extends Error {}

/** Canonically named Tool definition bound to one server-side closure; the provider derives its model name. */
export interface AgentTool<TInput = unknown> {
  readonly name: string;
  readonly description: string;
  /** Sole Zod owner of the Tool's input; wire JSON Schema and validation both derive from it. */
  readonly input: z.ZodType;
  execute(input: TInput, context: ToolExecutionContext): Promise<AgentToolResult>;
}

/** Projects internal Agent Tools to their provider-facing definitions from their single Zod owner. */
export function providerToolDefinitions(
  tools: readonly AgentTool[]
): readonly InternalAgentProviderTool[] {
  return tools.map(({ name, description, input }) => ({
    name,
    description,
    inputSchema: modelToolInputSchema(input),
  }));
}

/** Logical-model identity and effective capabilities pinned for one run. */
export interface InternalAgentLogicalModel {
  readonly logicalModelId: string;
  readonly capabilities: readonly string[];
  readonly modelFamilyId: string | null;
}

/** Complete trusted input to one bounded internal Agent run. */
export interface InternalAgentLoopInput {
  readonly systemPrompt: string;
  readonly messages: readonly AgentMessage[];
  readonly tools: readonly AgentTool[];
  readonly model: InternalAgentLogicalModel;
  readonly limits: {
    readonly maxModelTurns: number;
    readonly maxToolCalls: number;
    readonly deadlineMs: number;
  };
  readonly signal: AbortSignal;
  readonly onTextIncrement?: (text: string) => void;
  /** Shared only by calls continuing the same Turn, including its reminder. */
  readonly toolSequence?: { admitted: number };
  /** Whether a Tool has finished the work. The model is not called again after it. */
  readonly isDone?: () => boolean;
}

/** Complete provider-facing definition without a server execution closure. */
export interface InternalAgentProviderTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
}

/** Gateway request for one provider round trip in a bounded internal Agent run. */
export interface InternalAgentProviderRequest {
  readonly systemPrompt: string;
  readonly messages: readonly AgentMessage[];
  readonly tools: readonly InternalAgentProviderTool[];
  readonly model: InternalAgentLogicalModel;
  readonly signal: AbortSignal;
  readonly onTextIncrement?: (text: string) => void;
}

/** Gateway response containing only the completed ordinary inference message. */
export interface InternalAgentProviderResponse {
  readonly message: AgentAssistantMessage;
}

/** Injected Gateway projection used by the product-agnostic loop. */
export type InternalAgentProviderCall = (
  request: InternalAgentProviderRequest
) => Promise<InternalAgentProviderResponse>;

/** Product-safe typed failure returned by an admitted provider projection. */
export class InternalAgentProviderError extends Error {
  public constructor(
    public readonly code: string,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'InternalAgentProviderError';
  }
}

/** Closed terminal outcome of one bounded internal Agent run. */
export type InternalAgentLoopExit =
  | { readonly kind: 'quiescent'; readonly messages: readonly AgentMessage[] }
  | {
      readonly kind: 'limit_reached';
      readonly messages: readonly AgentMessage[];
      readonly limit: 'model_turns' | 'tool_calls' | 'deadline';
    }
  | { readonly kind: 'aborted'; readonly messages: readonly AgentMessage[] }
  | { readonly kind: 'failed'; readonly messages: readonly AgentMessage[]; readonly code: string };

/**
 * Runs one transient, role-agnostic internal Agent loop.
 *
 * @param input Fully assembled trusted role input and emergency fuses.
 * @param callProvider Existing Gateway projection for the pinned logical model.
 * @returns One typed terminal outcome without product-success interpretation.
 */
export async function runInternalAgentLoop(
  input: InternalAgentLoopInput,
  callProvider: InternalAgentProviderCall
): Promise<InternalAgentLoopExit> {
  const messages = Array.isArray(input.messages) ? [...input.messages] : [];
  let providerTools: readonly InternalAgentProviderTool[];
  try {
    assertInput(input);
    providerTools = providerToolDefinitions(input.tools);
  } catch {
    return { kind: 'failed', messages, code: 'internal_agent_input_invalid' };
  }

  const deadlineController = new AbortController();
  const deadlineSignal = deadlineController.signal;
  const deadlineTimer = setTimeout(
    () =>
      deadlineController.abort(
        new DOMException('Internal Agent deadline elapsed.', 'TimeoutError')
      ),
    input.limits.deadlineMs
  );
  deadlineTimer.unref();
  let running = true;
  const signal = AbortSignal.any([input.signal, deadlineSignal]);
  const tools = new Map(input.tools.map((tool) => [tool.name, tool]));
  const callIds = new Set<string>();
  let modelTurns = 0;
  const sequence = input.toolSequence ?? { admitted: 0 };
  const admittedBeforeRun = sequence.admitted;

  const exitForCancellation = (): InternalAgentLoopExit | null => {
    if (!signal.aborted) return null;
    // AbortSignal.any retains the first reason even if the other source later aborts.
    if (deadlineSignal.aborted && signal.reason === deadlineSignal.reason) {
      return { kind: 'limit_reached', messages, limit: 'deadline' };
    }
    return { kind: 'aborted', messages };
  };

  try {
    while (true) {
      const cancelled = exitForCancellation();
      if (cancelled) return cancelled;
      if (input.isDone?.()) return { kind: 'quiescent', messages };
      if (modelTurns >= input.limits.maxModelTurns) {
        return { kind: 'limit_reached', messages, limit: 'model_turns' };
      }

      let response: InternalAgentProviderResponse;
      try {
        response = await raceWithSignal(
          callProvider({
            systemPrompt: input.systemPrompt,
            messages: [...messages],
            tools: providerTools,
            model: input.model,
            signal,
            ...(input.onTextIncrement
              ? {
                  onTextIncrement: (text: string) => {
                    if (!running || signal.aborted) return;
                    try {
                      input.onTextIncrement?.(text);
                    } catch {
                      // Transport observation cannot affect runtime semantics.
                    }
                  },
                }
              : {}),
          }),
          signal
        );
        modelTurns += 1;
      } catch (error) {
        const providerCancelled = exitForCancellation();
        return (
          providerCancelled ?? {
            kind: 'failed',
            messages,
            code: error instanceof InternalAgentProviderError ? error.code : 'provider_call_failed',
          }
        );
      }

      const cancelledAfterProvider = exitForCancellation();
      if (cancelledAfterProvider) return cancelledAfterProvider;
      if (!isAssistantMessage(response.message)) {
        return { kind: 'failed', messages, code: 'provider_response_invalid' };
      }
      messages.push(response.message);

      const requestedCalls = response.message.content.filter(
        (content): content is { readonly type: 'toolCall' } & AgentToolCall =>
          content.type === 'toolCall'
      );
      if (
        requestedCalls.some(
          (call) => !call.callId.trim() || callIds.has(call.callId) || !call.name.trim()
        ) ||
        new Set(requestedCalls.map((call) => call.callId)).size !== requestedCalls.length
      ) {
        return { kind: 'failed', messages, code: 'provider_response_invalid' };
      }
      for (const call of requestedCalls) callIds.add(call.callId);

      if (requestedCalls.length === 0) {
        return { kind: 'quiescent', messages };
      }
      if (response.message.truncated) {
        messages.push(
          ...requestedCalls.map((call) =>
            toolError(call.callId, 'The incomplete Tool call was not executed.')
          )
        );
        continue;
      }

      for (const call of requestedCalls) {
        const cancelledBeforeTool = exitForCancellation();
        if (cancelledBeforeTool) return cancelledBeforeTool;
        const tool = tools.get(call.name);
        if (!tool) {
          messages.push(toolError(call.callId, 'The requested Tool is unavailable.'));
          continue;
        }
        const parsed = tool.input.safeParse(call.arguments);
        if (!parsed.success) {
          messages.push(
            toolError(
              call.callId,
              JSON.stringify({
                code: 'invalid_tool_input',
                message: formatToolInputError(parsed.error),
              })
            )
          );
          continue;
        }
        if (sequence.admitted - admittedBeforeRun >= input.limits.maxToolCalls) {
          return { kind: 'limit_reached', messages, limit: 'tool_calls' };
        }

        sequence.admitted += 1;
        try {
          const result = await raceWithSignal(
            tool.execute(parsed.data, {
              callId: call.callId,
              toolOccurrence: sequence.admitted,
              signal,
            }),
            signal
          );
          const cancelledAfterTool = exitForCancellation();
          if (cancelledAfterTool) return cancelledAfterTool;
          let content: readonly AgentContent[] | null;
          try {
            content = sanitizeToolContent(result.content);
          } catch {
            return { kind: 'failed', messages, code: 'tool_result_invalid' };
          }
          if (!content) {
            return { kind: 'failed', messages, code: 'tool_result_invalid' };
          }
          messages.push({
            role: 'tool',
            callId: call.callId,
            content,
            isError: result.isError === true,
          });
        } catch (error) {
          // Feedback could cause the model to issue the same effect as a new call.
          if (error instanceof ToolOutcomeUnknown) {
            return exitForCancellation() ?? { kind: 'failed', messages, code: 'recovery_required' };
          }
          try {
            logRedactedErrorCause('replaced_error', error);
          } catch {
            // A cause log cannot replace the fixed result.
          }
          const toolCancelled = exitForCancellation();
          if (toolCancelled) return toolCancelled;
          try {
            console.warn(
              JSON.stringify({
                code: 'internal_agent_tool_failed',
                message: 'Internal Agent Tool failed.',
                logicalModelId: redactInternalAgentText(input.model.logicalModelId).slice(0, 128),
                operation: redactInternalAgentText(tool.name).slice(0, 128),
                // Provider call IDs may contain arbitrary prose; diagnostics retain only correlation.
                callIdDigest: createHash('sha256').update(call.callId).digest('hex'),
                exceptionClass:
                  error instanceof TypeError
                    ? 'TypeError'
                    : error instanceof RangeError
                      ? 'RangeError'
                      : error instanceof SyntaxError
                        ? 'SyntaxError'
                        : 'Error',
              })
            );
          } catch {
            // Optional diagnostics cannot replace the original safe Tool failure or closeout.
          }
          messages.push(toolError(call.callId, 'The Tool failed without a safe result.'));
        }
      }
    }
  } finally {
    running = false;
    clearTimeout(deadlineTimer);
  }
}

function assertInput(input: InternalAgentLoopInput): void {
  if (
    !input.systemPrompt.trim() ||
    !input.model.logicalModelId.trim() ||
    !positiveInteger(input.limits.maxModelTurns) ||
    !positiveInteger(input.limits.maxToolCalls) ||
    !positiveInteger(input.limits.deadlineMs) ||
    !input.messages.every(isAgentMessage)
  ) {
    throw new Error('Invalid internal Agent input.');
  }
  const names = input.tools.map((tool) => tool.name);
  if (
    input.tools.some((tool) => !tool.name.trim() || !tool.description.trim()) ||
    new Set(names).size !== names.length
  ) {
    throw new Error('Invalid internal Agent Tool set.');
  }
}

function positiveInteger(value: number): boolean {
  return Number.isInteger(value) && value > 0;
}

function isAgentMessage(value: unknown): value is AgentMessage {
  if (!isRecord(value) || typeof value.role !== 'string') return false;
  if (value.role === 'assistant') return isAssistantMessage(value);
  if (value.role === 'user')
    return Array.isArray(value.content) && value.content.every(isAgentContent);
  return (
    value.role === 'tool' &&
    typeof value.callId === 'string' &&
    value.callId.trim().length > 0 &&
    typeof value.isError === 'boolean' &&
    Array.isArray(value.content) &&
    value.content.every(isAgentContent)
  );
}

function isAssistantMessage(value: unknown): value is AgentAssistantMessage {
  return (
    isRecord(value) &&
    value.role === 'assistant' &&
    typeof value.truncated === 'boolean' &&
    Array.isArray(value.content) &&
    value.content.every(
      (content) =>
        isRecord(content) &&
        ((content.type === 'text' && typeof content.text === 'string') ||
          (content.type === 'toolCall' &&
            typeof content.callId === 'string' &&
            typeof content.name === 'string' &&
            Object.hasOwn(content, 'arguments')))
    )
  );
}

function isAgentContent(value: unknown): value is AgentContent {
  return (
    isRecord(value) &&
    ((value.type === 'text' && typeof value.text === 'string') ||
      (value.type === 'image' &&
        typeof value.data === 'string' &&
        value.data.length > 0 &&
        typeof value.mimeType === 'string' &&
        value.mimeType.length > 0))
  );
}

function sanitizeToolContent(content: readonly AgentContent[]): readonly AgentContent[] | null {
  if (!Array.isArray(content) || !content.every(isAgentContent)) return null;
  return content.map((part) =>
    part.type === 'text' ? { type: 'text', text: redactInternalAgentText(part.text) } : part
  );
}

function toolError(callId: string, text: string): AgentMessage {
  return { role: 'tool', callId, content: [{ type: 'text', text }], isError: true };
}

/** Bounds an already owned asynchronous effect by its existing cancellation and deadline signal. */
export async function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  // Invocation can cancel synchronously before returning a rejecting Promise.
  void promise.catch(() => undefined);
  signal.throwIfAborted();
  let listener: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    listener = () => reject(signal.reason);
    signal.addEventListener('abort', listener, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (listener) signal.removeEventListener('abort', listener);
  }
}
