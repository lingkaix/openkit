import { OPERATION_DEFINITIONS, operationToolName } from '@openkit/app-api-schemas';
import { expect } from 'vitest';
import { type ModelRequest, toolNames } from './model-provider-stub.js';

/* Operation-like dotted text that a prompt uses as Policy vocabulary, not as a Tool call. */
const NOT_A_TOOL = new Set(['tool.use', 'vault.use', 'network.egress']);

/* Non-API canonical Tool names owned by NanoCore internal roles. */
const INTERNAL_ONLY_TOOLS = [
  'administration.configuration.read',
  'administration.schema.read',
  'administration.configuration.propose',
  'administration.configuration.dispatch',
  'goal.task.dispatch',
  'policy.gate-result',
  'skill.read',
  'thread.history.read',
] as const;

const KNOWN_DOTTED_TOOLS = new Set<string>([
  ...Object.keys(OPERATION_DEFINITIONS),
  ...INTERNAL_ONLY_TOOLS,
]);
const KNOWN_WIRE_TOOLS = new Set<string>(
  [...KNOWN_DOTTED_TOOLS].map((name) => operationToolName(name))
);

function textContentOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: unknown) => {
        if (typeof part === 'string') return part;
        if (typeof part === 'object' && part !== null && 'text' in part)
          return typeof part.text === 'string' ? part.text : '';
        return '';
      })
      .join('');
  }
  return '';
}

/** Reads the text of the newest message with `role` as the Provider received it. */
export function lastMessageTextOf({ body }: ModelRequest, role: 'user' | 'tool'): string {
  const messages = body?.messages as readonly { role?: string; content?: unknown }[] | undefined;
  const found = messages ? [...messages].reverse().find((message) => message.role === role) : null;
  if (!found) throw new Error(`The provider request carries no ${role} message.`);
  return textContentOf(found.content);
}

/** Reads the fixed instructions exactly as the Provider received them. */
export function systemPromptOf({ body }: ModelRequest): string {
  if (typeof body?.instructions === 'string') return body.instructions;
  const message = body?.messages?.find(
    ({ role }: { role?: string }) => role === 'system' || role === 'developer'
  );
  if (!message) throw new Error('The provider request carries no system prompt.');
  const text = textContentOf(message.content);
  if (typeof message.content === 'string' || Array.isArray(message.content)) return text;
  throw new Error('The provider request carries no readable system prompt.');
}

/**
 * Proves that every Tool name in server-authored texts delivered to the model on `request` uses
 * the exact wire spelling of a Tool that this request actually offers.
 */
export function expectMessageToolsOffered(
  request: ModelRequest,
  serverTexts: readonly string[],
  options?: { readonly conditionalTools?: ReadonlySet<string> }
): readonly string[] {
  const offered = new Set(toolNames(request));
  const conditional = options?.conditionalTools ?? new Set<string>();
  const offeredFamilies = new Set([...offered].map((name) => name.split('_')[0]!));
  const mentionedWireTools: string[] = [];
  for (const text of serverTexts) {
    const dotted = [...text.matchAll(/\b([a-z][a-z0-9-]*)(?:\.[a-z0-9-]+)+\b/g)]
      .filter(([name, family]) => {
        if (NOT_A_TOOL.has(name)) return false;
        return (
          KNOWN_DOTTED_TOOLS.has(name) ||
          offered.has(operationToolName(name)) ||
          offeredFamilies.has(family!)
        );
      })
      .map(([name]) => name);
    expect(dotted, `server text teaches dotted Tool name instead of wire name: ${text}`).toEqual(
      []
    );
    for (const [name, family] of text.matchAll(/\b([a-z][a-z0-9-]*)(?:_[a-z0-9-]+)+\b/g)) {
      if (!offeredFamilies.has(family!) && !KNOWN_WIRE_TOOLS.has(name)) continue;
      if (conditional.has(name)) continue;
      expect(
        offered.has(name),
        `server text names ${name}, which is not in offered wire tools [${[...offered].join(', ')}]`
      ).toBe(true);
      mentionedWireTools.push(name);
    }
  }
  return mentionedWireTools;
}

/** Proves that the Tool names a prompt teaches are the names on the Provider wire. */
export function expectPromptToolAgreement(
  request: ModelRequest,
  canonicalTools: readonly string[]
): void {
  const prompt = systemPromptOf(request);
  const offered = toolNames(request);
  const dotted = [...prompt.matchAll(/\b[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+\b/g)]
    .map(([name]) => name)
    .filter((name) => !NOT_A_TOOL.has(name));
  expect(dotted, 'a prompt teaches no dotted canonical Tool name').toEqual([]);
  for (const canonical of canonicalTools) {
    const wire = operationToolName(canonical);
    expect(prompt, `${canonical} is taught as ${wire}`).toContain(wire);
    expect(offered, `${wire} is on the Provider wire`).toContain(wire);
  }
}
