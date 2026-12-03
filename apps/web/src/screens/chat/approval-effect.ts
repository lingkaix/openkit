import type { ApprovalEffectPreview } from '@openkit/app-api-schemas';

/** Plain-text exact effect used by inline, overview, and phone approval decisions. */
export type PlainApprovalEffect = {
  /** Complete effect detail with object structure rendered as labeled lines. */
  detailText: string;
  /** Bounded summary followed by `detailText`. */
  text: string;
};

const KEY_ORDER = [
  'operation',
  'serverId',
  'toolName',
  'argumentsDigest',
  'arguments',
  'goalId',
  'planVersionId',
  'digest',
  'bytes',
  'goalDomain',
  'candidate',
  'scope',
  'subjects',
  'actions',
  'resources',
  'lifetime',
  'anchor',
  'notAfter',
  'uses',
] as const;
const KEY_RANK = new Map<string, number>(KEY_ORDER.map((key, index) => [key, index]));
const MAX_STRUCTURE_DEPTH = 512;

class EffectDepthExceeded extends Error {}

const KEY_LABELS: Record<string, string> = {
  arguments: 'Arguments',
  argumentsDigest: 'Arguments fingerprint',
  bytes: 'Plan content',
  goalDomain: 'Scoped grant',
  goalId: 'Goal',
  lifetime: 'Lifetime',
  mcpId: 'MCP server',
  notAfter: 'Not after',
  planVersionId: 'Plan version',
  resources: 'Resources',
  scope: 'Scope',
  serverId: 'Server',
  subjects: 'Who may act',
  threadId: 'Thread ID',
  toolName: 'Tool',
  turnId: 'Turn ID',
  uses: 'Use limit',
  workspaceId: 'Workspace ID',
  userId: 'User ID',
};

/**
 * Projects canonical detail JSON into labeled plain-text lines.
 *
 * Every object entry, array item, and scalar remains represented. Immutable Plan
 * bytes are themselves JSON, so they are decoded into the same labeled form; the
 * surrounding digest still names the exact bytes. Malformed, non-object, or
 * excessively nested detail cannot support a grant and returns null.
 */
export function approvalEffectDetailPlainText(detail: string): string | null {
  const value = parseJson(detail);
  if (!isRecord(value)) return null;
  const lines: string[] = [];
  if (isRecord(value.goalDomain)) {
    lines.push(
      'This approval includes a scoped grant. Review who may act, the actions, the resources, and when the grant ends.',
      ''
    );
  }
  try {
    renderObjectEntries(value, 0, lines);
  } catch (error) {
    if (error instanceof EffectDepthExceeded) return null;
    throw error;
  }
  return lines.length > 0 ? lines.join('\n') : 'No effect fields.';
}

/** Projects the authorized server preview, or null when its detail cannot be shown completely. */
export function plainApprovalEffect(
  effect: ApprovalEffectPreview | null | undefined
): PlainApprovalEffect | null {
  if (!effect || effect.status !== 'available') return null;
  const detailText = approvalEffectDetailPlainText(effect.detail);
  if (detailText === null) return null;
  const summary = effect.summary.trim();
  return { detailText, text: summary ? `${summary}\n${detailText}` : detailText };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function renderObjectEntries(
  value: Record<string, unknown>,
  indent: number,
  lines: string[]
): void {
  const entries = Object.entries(value).toSorted(
    ([left], [right]) =>
      (KEY_RANK.get(left) ?? KEY_ORDER.length) - (KEY_RANK.get(right) ?? KEY_ORDER.length)
  );
  if (entries.length === 0) {
    lines.push(`${spaces(indent)}No fields.`);
    return;
  }
  for (const [key, original] of entries) {
    const item = displayValue(key, original);
    const label = labelForKey(key);
    const prefix = `${spaces(indent)}${label}:`;
    if (isScalar(item)) {
      appendScalar(lines, `${prefix} `, item, indent + 2);
    } else if (isEmptyStructured(item)) {
      lines.push(`${prefix} ${Array.isArray(item) ? 'No items.' : 'No fields.'}`);
    } else {
      lines.push(prefix);
      renderStructured(item, indent + 2, lines);
    }
  }
}

function renderStructured(value: unknown, indent: number, lines: string[]): void {
  // Nested arguments originate outside this client. Bound projection recursion;
  // the approval remains visible but fails closed instead of risking the decision surface.
  if (indent > MAX_STRUCTURE_DEPTH * 2) throw new EffectDepthExceeded();
  if (Array.isArray(value)) {
    if (value.length === 0) {
      lines.push(`${spaces(indent)}No items.`);
      return;
    }
    value.forEach((item, index) => {
      const prefix = `${spaces(indent)}${index + 1}:`;
      if (isScalar(item)) {
        appendScalar(lines, `${prefix} `, item, indent + 2);
      } else if (isEmptyStructured(item)) {
        lines.push(`${prefix} ${Array.isArray(item) ? 'No items.' : 'No fields.'}`);
      } else {
        lines.push(prefix);
        renderStructured(item, indent + 2, lines);
      }
    });
    return;
  }
  if (isRecord(value)) renderObjectEntries(value, indent, lines);
}

function appendScalar(
  lines: string[],
  prefix: string,
  value: string | number | boolean | null,
  continuationIndent: number
): void {
  const [first, ...rest] = scalarText(value).split('\n');
  lines.push(`${prefix}${first}`);
  for (const line of rest) lines.push(`${spaces(continuationIndent)}${line}`);
}

function scalarText(value: string | number | boolean | null): string {
  if (value === null) return 'None';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number') return String(value);
  return value.length > 0 ? value : 'Empty text';
}

function displayValue(key: string, value: unknown): unknown {
  if (key !== 'bytes' || typeof value !== 'string') return value;
  const parsed = parseJson(value);
  return isRecord(parsed) || Array.isArray(parsed) ? parsed : value;
}

function isScalar(value: unknown): value is string | number | boolean | null {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value);
}

function isEmptyStructured(value: unknown): boolean {
  return Array.isArray(value)
    ? value.length === 0
    : isRecord(value) && Object.keys(value).length === 0;
}

function labelForKey(key: string): string {
  if (KEY_LABELS[key]) return KEY_LABELS[key];
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim();
  if (!spaced) return 'Unnamed field';
  return spaced
    .split(/\s+/)
    .map((word, index) => {
      const lower = word.toLowerCase();
      if (['id', 'mcp', 'api', 'uri', 'url'].includes(lower)) return lower.toUpperCase();
      return index === 0 ? `${lower.slice(0, 1).toUpperCase()}${lower.slice(1)}` : lower;
    })
    .join(' ');
}

function spaces(count: number): string {
  return ' '.repeat(count);
}
