import type {
  ApprovalEffectPreview,
  ListThreadItemsResponse,
  ThreadDashboardResponse,
} from '@openkit/app-api-schemas';
import { outputExceedsInlineOutputCap, utf8ByteLength } from '../../primitives/inline-output';

/** Each value stays separate from its label, even if the value looks like another field. */
export type ApprovalField = {
  position: number;
  label: string;
  itemCount?: number;
  depth: number;
  value: string | number | boolean | null | undefined;
};

/** One projection for the decision surfaces and the plain-text grant preview. */
export type PlainApprovalEffect = {
  summary: string;
  notice: string | null;
  fields: ApprovalField[];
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

/** Core's published endings by request Item, including those recorded on a later run. */
export function approvalEndings(items: ListThreadItemsResponse['items']): Map<string, string> {
  const endings = new Map<string, string>();
  for (const item of items) {
    if (
      item.type === 'status' &&
      item.causationId &&
      ENDED_STATUS_TITLES.has(item.title) &&
      item.summary &&
      !endings.has(item.causationId)
    ) {
      endings.set(item.causationId, item.summary);
    }
  }
  return endings;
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

/** Projects only the authorized effect. Invalid or excessively nested detail cannot support a grant. */
export function plainApprovalEffect(
  effect: ApprovalEffectPreview | null | undefined
): PlainApprovalEffect | null {
  if (effect?.status !== 'available') return null;
  const value = parseJson(effect.detail);
  if (!isRecord(value)) return null;
  const fields: ApprovalField[] = [];
  try {
    collectFields(
      value,
      0,
      fields,
      value.operation === 'goal.plan.approve' || value.operation === 'goal.change.propose'
    );
  } catch (error) {
    if (error instanceof EffectDepthExceeded) return null;
    throw error;
  }
  const summary = effect.summary.trim();
  const notice = isRecord(value.goalDomain)
    ? 'This approval includes a scoped grant. Review who may act, the actions, the resources, and when the grant ends.'
    : null;
  const lines = fields.map(({ depth, label, value, itemCount }) => {
    const key = /^[\w .-]+$/.test(label) && label.trim() === label ? label : JSON.stringify(label);
    const scalar = value === undefined ? '' : ` ${JSON.stringify(value)}`;
    const line = `${'  '.repeat(depth)}${key}:${itemCount == null ? scalar : ` [${itemCount}]`}`;
    return line.replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
  });
  return { summary, notice, fields, text: [summary, notice, ...lines].filter(Boolean).join('\n') };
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

/** Keep the recorded keys and array positions. Only Goal Plan bytes contain a second JSON document. */
function collectFields(
  value: Record<string, unknown> | unknown[],
  depth: number,
  fields: ApprovalField[],
  decodePlanBytes = false
): void {
  if (depth > MAX_STRUCTURE_DEPTH) throw new EffectDepthExceeded();
  const entries = Array.isArray(value)
    ? value.map((item, index) => [`Item ${index + 1}`, item] as const)
    : Object.entries(value).toSorted(
        ([left], [right]) =>
          (KEY_RANK.get(left) ?? KEY_ORDER.length) - (KEY_RANK.get(right) ?? KEY_ORDER.length)
      );
  if (!entries.length)
    fields.push({
      position: fields.length,
      label: Array.isArray(value) ? 'No items.' : 'No fields.',
      depth,
      value: undefined,
    });
  for (const [key, original] of entries) {
    const plan = decodePlanBytes && key === 'bytes';
    const item = plan ? planBytesDisplayValue(original) : original;
    const label = plan ? 'Plan content (bytes)' : key;
    if (isScalar(item)) fields.push({ position: fields.length, label, depth, value: item });
    else if (Array.isArray(item) || isRecord(item)) {
      fields.push({
        position: fields.length,
        label,
        depth,
        value: undefined,
        itemCount: Array.isArray(item) ? item.length : undefined,
      });
      collectFields(item, depth + 1, fields);
    }
  }
}

function planBytesDisplayValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const parsed = parseJson(value);
  return isRecord(parsed) || Array.isArray(parsed) ? parsed : value;
}

function isScalar(value: unknown): value is string | number | boolean | null {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value);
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
