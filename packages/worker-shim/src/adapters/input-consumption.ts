import { isRecord } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import type { WorkerCanonicalEventRecord } from '@openkit/worker-protocol';

/** Reads only the final user message of an active native inference request. */
function processingInput(
  adapter: string,
  path: string,
  request: Record<string, unknown>,
  kind?: string
): string | undefined {
  if ((adapter === 'opencode' || adapter === 'pi') && path === '/inference/v1/chat/completions') {
    if (adapter === 'opencode' && kind !== 'primary') return;
    const current = Array.isArray(request.messages) ? request.messages.at(-1) : undefined;
    if (!isRecord(current) || current.role !== 'user') return;
    if (typeof current.content === 'string') return current.content;
    const part =
      Array.isArray(current.content) && current.content.length === 1
        ? current.content[0]
        : undefined;
    if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') return part.text;
    return;
  }
  if (adapter !== 'codex' || path !== '/inference/v1/responses') return;
  const hint = request.openkit_runtime_hint;
  if (
    !isRecord(hint) ||
    hint.runtimeFamily !== 'codex' ||
    hint.requestKind !== 'turn' ||
    !hint.nativeTurnId ||
    hint.parentNativeThreadId ||
    hint.subagentKind
  )
    return;
  const current = Array.isArray(request.input) ? request.input.at(-1) : undefined;
  if (
    !isRecord(current) ||
    current.role !== 'user' ||
    !Array.isArray(current.content) ||
    current.content.length !== 1
  )
    return;
  const part = current.content[0];
  if (isRecord(part) && part.type === 'input_text' && typeof part.text === 'string')
    return part.text;
}

/** One observation belongs to one original turn.start lease. No history or response text participates. */
export function createInputConsumptionObserver(
  adapter: string,
  leaseId: string,
  rendered: string,
  append: (
    event: Extract<WorkerCanonicalEventRecord['event'], { type: 'input.consumed' }>
  ) => Promise<unknown>
) {
  const submissionId = sha256Hex(leaseId);
  if (!rendered.endsWith('OpenKit submission ' + submissionId)) return;
  let publication: Promise<unknown> | undefined;
  return async (path: string, request: Record<string, unknown>, kind?: string) => {
    const observed = processingInput(adapter, path, request, kind);
    if (observed !== rendered) return;
    publication ??= append({
      type: 'input.consumed',
      data: { submissionId, inputDigest: sha256Hex(observed) },
    });
    await publication;
  };
}
