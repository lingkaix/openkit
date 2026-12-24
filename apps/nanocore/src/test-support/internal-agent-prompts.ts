import { operationToolName } from '@openkit/app-api-schemas';
import { expect } from 'vitest';
import { type ModelRequest, toolNames } from './model-provider-stub.js';

/* Operation-like dotted text that a prompt uses as Policy vocabulary, not as a Tool call. */
const NOT_A_TOOL = new Set(['tool.use']);

/** Reads the fixed instructions exactly as the Provider received them. */
export function systemPromptOf({ body }: ModelRequest): string {
  if (typeof body?.instructions === 'string') return body.instructions;
  const message = body?.messages?.find(
    ({ role }: { role?: string }) => role === 'system' || role === 'developer'
  );
  if (!message) throw new Error('The provider request carries no system prompt.');
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part: unknown) => {
        if (typeof part === 'string') return part;
        if (typeof part === 'object' && part !== null && 'text' in part)
          return typeof part.text === 'string' ? part.text : '';
        return '';
      })
      .join('');
  }
  throw new Error('The provider request carries no readable system prompt.');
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
