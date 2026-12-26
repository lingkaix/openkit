import type {
  ApprovalEffectPreview,
  ListThreadItemsResponse,
  ThreadDashboardResponse,
} from '@openkit/app-api-schemas';
import { outputExceedsInlineOutputCap, utf8ByteLength } from '../../primitives/inline-output';

/** Plain-text exact effect used by inline, overview, and phone approval decisions. */
export type PlainApprovalEffect = {
  /** Complete effect detail with object structure rendered as labeled lines. */
  detailText: string;
  /** Bounded summary followed by `detailText`. */
  text: string;
};

type Disposition = NonNullable<
  NonNullable<ThreadDashboardResponse['pendingRequests']>[number]['disposition']
>;

/** The end of an approved call in the words that Core later writes into its Item. */
const CALL_END: Readonly<Record<Disposition, string>> = {
  'approved-executed': 'The approved call ran.',
  'denied-not-executed': 'The call did not run.',
  'execution-error': 'The approved call failed.',
  'outcome-unknown': 'It is not known whether the approved call took effect.',
};

/** Why an undecided request ended, matching Core's invalidation events (`A-POL-106`). */
const ENDING_REASON_TEXT: Readonly<Record<string, string>> = {
  withdrawn: 'This request was withdrawn.',
  expired: 'This request expired. Nobody answered in time.',
  turn_ended: 'This request ended with its Turn.',
  'thread-archived': 'This request ended because its Thread was archived.',
  'thread-not-active': 'This request ended because its Thread was archived.',
  'workspace-archived': 'This request ended because its Workspace began archiving.',
  'workspace-restored': 'This request ended because its Workspace was restored.',
  'member-removed': 'This request ended because the person responsible for it left the Workspace.',
  'responsible-user-lost':
    'This request ended because the person responsible for it left the Workspace.',
  'goal-cancelled': 'This request ended because its Goal was cancelled.',
  'goal-completed': 'This request ended because the result of its Goal was accepted.',
  'task-stopped': 'This request ended because the Task of its Thread was stopped.',
  'plan-superseded': 'This request ended because a newer Plan was proposed.',
  'completion-superseded': 'This request ended because a newer result of the Goal was handed in.',
};

const ENDED_STATUS_TITLES = new Set(['Request ended', 'Request withdrawn', 'Request expired']);

/** What a settled request came to, as far as Core has recorded it. */
export function settledRequestText(
  resolution: 'granted' | 'denied' | 'answered' | null,
  disposition: Disposition | null,
  ending?: 'withdrawn' | 'invalidated' | null,
  invalidatingEvent?: string | null
): string | null {
  if (ending !== null && ending !== undefined) {
    const reason = invalidatingEvent ?? (ending === 'withdrawn' ? 'withdrawn' : null);
    return reason ? (ENDING_REASON_TEXT[reason] ?? null) : null;
  }
  if (disposition && (resolution === 'granted' || resolution === 'denied'))
    return `${resolution === 'granted' ? 'Approved' : 'Denied'}. ${CALL_END[disposition]}`;
  return null;
}

/** What Core wrote about the end of the call of one request. It stands on a later run than the request. */
export function approvedCallEnd(
  items: ListThreadItemsResponse['items'],
  requestItemId: string
): string | undefined {
  for (const item of items)
    if (item.type === 'tool-call' && item.causationId === requestItemId)
      return item.result ?? item.error ?? undefined;
  return undefined;
}

/** What Core wrote when an undecided request ended on a later run. */
export function endedApprovalText(
  items: ListThreadItemsResponse['items'],
  requestItemId: string
): string | undefined {
  for (const item of items)
    if (
      item.type === 'status' &&
      item.causationId === requestItemId &&
      ENDED_STATUS_TITLES.has(item.title) &&
      item.summary
    )
      return item.summary;
  return undefined;
}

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

/**
 * Projects canonical detail JSON into labeled plain-text lines.
 *
 * Every object entry, array item, and scalar remains represented with its exact
 * key, type, and value boundary. Immutable Goal Plan bytes are themselves JSON,
 * so only the typed `goal.plan.approve` bytes field is decoded into the same
 * labeled form; the surrounding digest still names the exact bytes. Malformed,
 * non-object, or excessively nested detail cannot support a grant and returns null.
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
    renderObjectEntries(value, 0, lines, value.operation === 'goal.plan.approve');
  } catch (error) {
    if (error instanceof EffectDepthExceeded) return null;
    throw error;
  }
  return lines.length > 0 ? lines.join('\n') : null;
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
  lines: string[],
  decodePlanBytes = false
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
    const isPlanBytes = decodePlanBytes && key === 'bytes';
    const item = isPlanBytes ? planBytesDisplayValue(original) : original;
    const label = labelForKey(key, isPlanBytes);
    const prefix = `${spaces(indent)}${label}:`;
    if (isScalar(item)) {
      appendScalar(lines, `${prefix} `, item, indent + 2);
    } else if (isEmptyStructured(item)) {
      lines.push(
        `${prefix} ${Array.isArray(item) ? 'array with no items' : 'object with no fields'}`
      );
    } else {
      lines.push(`${prefix} ${Array.isArray(item) ? 'array' : 'object'}`);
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
      const prefix = `${spaces(indent)}Item ${index + 1}:`;
      if (isScalar(item)) {
        appendScalar(lines, `${prefix} `, item, indent + 2);
      } else if (isEmptyStructured(item)) {
        lines.push(
          `${prefix} ${Array.isArray(item) ? 'array with no items' : 'object with no fields'}`
        );
      } else {
        lines.push(`${prefix} ${Array.isArray(item) ? 'array' : 'object'}`);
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
  if (value === null) return 'null';
  if (typeof value === 'boolean') return `boolean ${value ? 'yes' : 'no'}`;
  if (typeof value === 'number') return `number ${String(value)}`;
  return `text ${quotedExactText(value)}`;
}

function planBytesDisplayValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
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

function labelForKey(key: string, planBytes: boolean): string {
  const exactKey = `field ${quotedExactText(key)}`;
  return planBytes ? `Plan content (${exactKey})` : `Field ${quotedExactText(key)}`;
}

function quotedExactText(value: string): string {
  return JSON.stringify(value).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
}

function spaces(count: number): string {
  return ' '.repeat(count);
}

/** Both decision surfaces require the full source and the complete rendered effect. */
export function availableApprovalEffect(preview: ApprovalEffectPreview | undefined) {
  const over = (text: string) => outputExceedsInlineOutputCap(utf8ByteLength(text));
  if (preview?.status === 'available' && (over(preview.summary) || over(preview.detail)))
    return { effect: null, oversized: true };
  const effect = plainApprovalEffect(preview);
  return effect && over(effect.text)
    ? { effect: null, oversized: true }
    : { effect, oversized: false };
}
