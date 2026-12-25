import { z } from 'zod';

/** Plain JSON Schema object published to a model or MCP client for a Tool's arguments. */
export type ToolInputJsonSchema = Record<string, unknown>;

const MAX_ISSUES = 8;
const MAX_CHARS = 1024;

const schemaCache = new WeakMap<z.ZodType, ToolInputJsonSchema>();

/**
 * Derives the published JSON Schema from a validating Zod schema (`io: 'input'`, no `$schema`).
 * Fails closed when the result is not a top-level object with declared `properties`.
 */
export function modelToolInputSchema(schema: z.ZodType): ToolInputJsonSchema {
  const cached = schemaCache.get(schema);
  if (cached) return cached;
  const { $schema: _dialect, ...root } = z.toJSONSchema(schema, {
    io: 'input',
  }) as Record<string, unknown>;
  if (
    root.type !== 'object' ||
    typeof root.properties !== 'object' ||
    root.properties === null ||
    Array.isArray(root.properties) ||
    root.oneOf !== undefined ||
    root.anyOf !== undefined ||
    root.allOf !== undefined
  ) {
    throw new Error('Tool input schema must be a top-level object with properties.');
  }
  schemaCache.set(schema, root);
  return root;
}

/**
 * Formats a `ZodError` into bounded, safe text naming each failing path and Zod's own message.
 * Never repeats caller-supplied unknown field names, invalid record keys, or custom refinement messages.
 */
export function formatToolInputError(error: z.ZodError): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const issue of error.issues) {
    const path = formatPath(issue.code === 'invalid_key' ? issue.path.slice(0, -1) : issue.path);
    const detail =
      issue.code === 'unrecognized_keys'
        ? 'Unknown field.'
        : issue.code === 'custom'
          ? 'Invalid value.'
          : issue.message;
    const text = path ? `${path}: ${detail}` : detail;
    if (seen.has(text)) continue;
    seen.add(text);
    parts.push(text);
  }
  if (parts.length === 0) return 'Invalid input.';
  return boundErrorParts(parts);
}

/** Bounds an error string (such as `ajv.errorsText`) to `MAX_CHARS` without slicing mid-word. */
export function boundErrorText(text: string): string {
  if (text.length <= MAX_CHARS) return text;
  const cut = text.lastIndexOf(' ', MAX_CHARS - 3);
  return `${text.slice(0, cut > 0 ? cut : MAX_CHARS - 3)}...`;
}

function formatPath(path: readonly PropertyKey[]): string {
  let out = '';
  for (const step of path) {
    if (typeof step === 'number') out += `[${step}]`;
    else if (typeof step === 'string') out = out ? `${out}.${step}` : step;
  }
  return out;
}

function boundErrorParts(parts: readonly string[]): string {
  const shown: string[] = [];
  const suffix = (hidden: number) =>
    hidden === 1 ? '1 more problem is not shown.' : `${hidden} more problems are not shown.`;
  for (const part of parts) {
    if (shown.length >= MAX_ISSUES) break;
    const rest = parts.length - (shown.length + 1);
    const body = shown.length > 0 ? `${shown.join('; ')}; ${part}` : part;
    const full = rest > 0 ? `${body}. ${suffix(rest)}` : body;
    if (full.length > MAX_CHARS) {
      if (shown.length === 0) return boundErrorText(part);
      break;
    }
    shown.push(part);
  }
  const hidden = parts.length - shown.length;
  return hidden > 0 ? `${shown.join('; ')}. ${suffix(hidden)}` : shown.join('; ');
}
