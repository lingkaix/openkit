import { isRecord } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import type { WorkerCanonicalEventRecord } from '@openkit/worker-protocol';

/** The text of one user message of an active native inference request. */
function textOf(message: unknown, partType: 'text' | 'input_text'): string | undefined {
  if (!isRecord(message) || message.role !== 'user') return;
  if (partType === 'text' && typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content) || message.content.length !== 1) return;
  const part = message.content[0];
  if (isRecord(part) && part.type === partType && typeof part.text === 'string') return part.text;
}

/** Reads the messages of an active native inference request, each as its text when a user sent it. */
function processingInputs(
  adapter: string,
  path: string,
  request: Record<string, unknown>,
  kind?: string
): readonly (string | undefined)[] {
  if ((adapter === 'opencode' || adapter === 'pi') && path === '/inference/v1/chat/completions') {
    if (adapter === 'opencode' && kind !== 'primary') return [];
    return Array.isArray(request.messages)
      ? request.messages.map((message) => textOf(message, 'text'))
      : [];
  }
  if (adapter !== 'codex' || path !== '/inference/v1/responses') return [];
  const hint = request.openkit_runtime_hint;
  if (
    !isRecord(hint) ||
    hint.runtimeFamily !== 'codex' ||
    hint.requestKind !== 'turn' ||
    !hint.nativeTurnId ||
    hint.parentNativeThreadId ||
    hint.subagentKind
  )
    return [];
  return Array.isArray(request.input)
    ? request.input.map((message) => textOf(message, 'input_text'))
    : [];
}

/**
 * Reports once when the active native work processes exactly this input. No history or response text
 * participates: the input ends with the mark of its one submission, so an equal text of another one
 * never matches.
 *
 * The input of a Turn is the last message of the request that processes it. Behind an instruction to
 * the running Turn there can already be the next one, so that one counts wherever it stands.
 *
 * @param identity The original lease of a Turn, or the Item of an instruction.
 */
export function createInputConsumptionObserver(
  adapter: string,
  identity: string,
  rendered: string,
  append: (
    event: Extract<WorkerCanonicalEventRecord['event'], { type: 'input.consumed' }>
  ) => Promise<unknown>,
  isInstruction = false
) {
  const submissionId = sha256Hex(identity);
  if (!rendered.endsWith('OpenKit submission ' + submissionId)) return;
  let publication: Promise<unknown> | undefined;
  return async (path: string, request: Record<string, unknown>, kind?: string) => {
    const observed = processingInputs(adapter, path, request, kind);
    if (!(isInstruction ? observed.includes(rendered) : observed.at(-1) === rendered)) return;
    publication ??= append({
      type: 'input.consumed',
      data: { submissionId, inputDigest: sha256Hex(rendered) },
    });
    await publication;
  };
}
