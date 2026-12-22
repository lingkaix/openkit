import { canonicalJsonText, SystemPromptDigestSchema } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  type CapabilityLedgerOwner,
  persistLlmCapabilityCallSystemPromptDigestOffMain,
} from '../capability/gateway-storage.js';

/** Gateway endpoint family that carries a pre-adapter system prompt. */
export type LlmSystemPromptEndpoint = 'chat_completions' | 'responses';

function normalizeSystemPromptStrings(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.normalize('NFC');
  }
  if (Array.isArray(value)) {
    return value.map((entry) => normalizeSystemPromptStrings(entry));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(record).map(([key, entry]) => [key, normalizeSystemPromptStrings(entry)])
    );
  }
  return value;
}

function readChatSystemPromptMessage(message: unknown): Record<string, unknown> | null {
  if (!message || typeof message !== 'object') {
    return null;
  }
  const item = message as { content?: unknown; name?: unknown; role?: unknown };
  if (item.role !== 'system' && item.role !== 'developer') {
    return null;
  }
  const canonical: Record<string, unknown> = {
    content: item.content ?? null,
    role: item.role,
  };
  if (Object.hasOwn(item, 'name')) {
    canonical.name = item.name ?? null;
  }
  return canonical;
}

function canonicalizeLlmSystemPrompt(input: {
  readonly endpoint: LlmSystemPromptEndpoint;
  readonly request: unknown;
}): string {
  const request =
    input.request && typeof input.request === 'object'
      ? (input.request as Record<string, unknown>)
      : {};

  if (input.endpoint === 'chat_completions') {
    const messages = Array.isArray(request.messages) ? request.messages : [];
    const systemPrompt = messages.flatMap((message) => {
      const canonical = readChatSystemPromptMessage(message);
      return canonical ? [canonical] : [];
    });

    return canonicalJsonText(
      normalizeSystemPromptStrings({
        endpoint: 'chat_completions',
        presence: systemPrompt.length > 0 ? 'present' : 'absent',
        ...(systemPrompt.length > 0 ? { systemPrompt } : {}),
      })
    );
  }

  const hasInstructions = Object.hasOwn(request, 'instructions');
  return canonicalJsonText(
    normalizeSystemPromptStrings({
      endpoint: 'responses',
      presence: hasInstructions ? 'present' : 'absent',
      ...(hasInstructions ? { systemPrompt: request.instructions ?? null } : {}),
    })
  );
}

/**
 * Digests the system prompt Core intended for one gateway-entry family llm CapabilityCall, before provider adaptation.
 */
export function digestLlmSystemPrompt(input: {
  readonly endpoint: LlmSystemPromptEndpoint;
  readonly request: unknown;
}): string {
  return SystemPromptDigestSchema.parse(`sha256:${sha256Hex(canonicalizeLlmSystemPrompt(input))}`);
}

/** Publishes exact system-prompt digest attribution off Main through the Call database owner. */
export async function persistLlmCapabilityCallSystemPromptDigest(input: {
  readonly workspaceDb: CapabilityLedgerOwner;
  readonly callId: string;
  readonly systemPromptDigest: string;
}): Promise<void> {
  await persistLlmCapabilityCallSystemPromptDigestOffMain(
    input.workspaceDb,
    input.callId,
    SystemPromptDigestSchema.parse(input.systemPromptDigest)
  );
}
