import type { ApprovalEffectPreview, ThreadDashboardResponse } from '@openkit/app-api-schemas';
import type { ListThreadItemsResponse } from '@openkit/protocol';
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
  appDetail?: string;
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

type ActionConditionalWrite =
  | { kind: 'header'; name: string; inputField: string }
  | { kind: 'body-field'; field: string };

type ActionConstant = {
  place: string;
  name: string;
  value: string | number | boolean;
};

type TypedActionPreview = {
  requestId: string;
  turnId: string;
  actor: { kind: string; id: string };
  representedPerson: string;
  requiredApprover: { kind: 'responsible-person-or-admin'; responsibleUserId: string };
  key: { origin: 'connector'; entryId: string; actionId: string };
  version: string;
  bindingRevision: number;
  effect: 'read' | 'write';
  accountId: string;
  endpoint: string;
  url: string;
  method: string;
  targets: Record<string, unknown>;
  constants: readonly ActionConstant[];
  arguments: Record<string, unknown>;
  conditionalWrite: ActionConditionalWrite | null;
  consequence: string;
};

/** Projects only the authorized effect. Invalid or excessively nested detail cannot support a grant. */
export function plainApprovalEffect(
  effect: ApprovalEffectPreview | null | undefined
): PlainApprovalEffect | null {
  if (effect?.status !== 'available') return null;
  if (effect.action !== undefined) {
    if (
      isRecord(effect.action) &&
      isRecord(effect.action.key) &&
      effect.action.key.origin === 'app'
    ) {
      if (!isValidTypedAppActionPreview(effect.action)) return null;
    } else {
      const typed = parseTypedActionPreview(effect.action);
      if (!typed) return null;
      return buildActionApprovalEffect(effect.summary, typed);
    }
  }
  const value = parseJson(effect.detail);
  if (!isRecord(value)) return null;
  if (isLiveConnectorActionDetail(value)) {
    return buildLiveConnectorApprovalEffect(effect.summary, value);
  }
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
  const full = finalizeApprovalEffect(summary, notice, fields);
  const call = value.arguments;
  if (
    (value.serverId === 'openkit-generative' || value.serverId === 'openkit-actions') &&
    isRecord(call) &&
    isRecord(call.key) &&
    call.key.origin === 'app' &&
    isRecord(call.arguments)
  ) {
    // Keep the complete projection for size checks and plain-text review.
    const inputs: ApprovalField[] = [];
    collectFields(call.arguments, 0, inputs);
    return { ...full, fields: inputs, appDetail: effect.detail };
  }
  return full;
}

function finalizeApprovalEffect(
  summary: string,
  notice: string | null,
  fields: ApprovalField[]
): PlainApprovalEffect {
  const lines = fields.map(({ depth, label, value, itemCount }) => {
    const key = /^[\w .-]+$/.test(label) && label.trim() === label ? label : JSON.stringify(label);
    const scalar = value === undefined ? '' : ` ${JSON.stringify(value)}`;
    const line = `${'  '.repeat(depth)}${key}:${itemCount == null ? scalar : ` [${itemCount}]`}`;
    return line.replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
  });
  return { summary, notice, fields, text: [summary, notice, ...lines].filter(Boolean).join('\n') };
}

function pushScalarField(
  fields: ApprovalField[],
  label: string,
  value: string | number | boolean | null
) {
  fields.push({ position: fields.length, label, depth: 0, value });
}

function pushNestedField(
  fields: ApprovalField[],
  label: string,
  value: Record<string, unknown> | unknown[]
) {
  fields.push({
    position: fields.length,
    label,
    depth: 0,
    value: undefined,
    itemCount: Array.isArray(value) ? value.length : undefined,
  });
  collectFields(value, 1, fields);
}

function formatConditionalWrite(value: ActionConditionalWrite): string {
  return value.kind === 'header'
    ? `Header ${value.name} (from ${value.inputField})`
    : `Body field ${value.field}`;
}

function parseConditionalWrite(raw: unknown): ActionConditionalWrite | null | undefined {
  if (raw === null) return null;
  if (!isRecord(raw)) return undefined;
  if (
    raw.kind === 'header' &&
    typeof raw.name === 'string' &&
    raw.name.length > 0 &&
    typeof raw.inputField === 'string' &&
    raw.inputField.length > 0
  ) {
    return { kind: 'header', name: raw.name, inputField: raw.inputField };
  }
  if (raw.kind === 'body-field' && typeof raw.field === 'string' && raw.field.length > 0) {
    return { kind: 'body-field', field: raw.field };
  }
  return undefined;
}

function isValidTypedAppActionPreview(raw: Record<string, unknown>): boolean {
  return (
    typeof raw.requestId === 'string' &&
    raw.requestId.length > 0 &&
    typeof raw.turnId === 'string' &&
    raw.turnId.length > 0 &&
    isRecord(raw.actor) &&
    typeof raw.actor.kind === 'string' &&
    raw.actor.kind.length > 0 &&
    typeof raw.actor.id === 'string' &&
    raw.actor.id.length > 0 &&
    typeof raw.representedPerson === 'string' &&
    raw.representedPerson.length > 0 &&
    isRecord(raw.requiredApprover) &&
    (raw.requiredApprover.kind === 'responsible-person' ||
      raw.requiredApprover.kind === 'responsible-person-or-admin') &&
    typeof raw.requiredApprover.responsibleUserId === 'string' &&
    raw.requiredApprover.responsibleUserId.length > 0 &&
    isRecord(raw.key) &&
    raw.key.origin === 'app' &&
    typeof raw.key.appId === 'string' &&
    raw.key.appId.length > 0 &&
    typeof raw.key.actionId === 'string' &&
    raw.key.actionId.length > 0 &&
    typeof raw.version === 'string' &&
    raw.version.length > 0 &&
    typeof raw.bindingRevision === 'number' &&
    Number.isSafeInteger(raw.bindingRevision) &&
    raw.bindingRevision >= 0 &&
    (raw.effect === 'read' || raw.effect === 'write') &&
    typeof raw.appTitle === 'string' &&
    raw.appTitle.length > 0 &&
    typeof raw.purpose === 'string' &&
    raw.purpose.length > 0 &&
    isRecord(raw.arguments) &&
    typeof raw.consequence === 'string' &&
    raw.consequence.length > 0
  );
}

function parseTypedActionPreview(raw: unknown): TypedActionPreview | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.requestId !== 'string' ||
    !raw.requestId ||
    typeof raw.turnId !== 'string' ||
    !raw.turnId ||
    !isRecord(raw.actor) ||
    typeof raw.actor.kind !== 'string' ||
    !raw.actor.kind ||
    typeof raw.actor.id !== 'string' ||
    !raw.actor.id ||
    typeof raw.representedPerson !== 'string' ||
    !raw.representedPerson ||
    !isRecord(raw.requiredApprover) ||
    raw.requiredApprover.kind !== 'responsible-person-or-admin' ||
    typeof raw.requiredApprover.responsibleUserId !== 'string' ||
    !raw.requiredApprover.responsibleUserId ||
    !isRecord(raw.key) ||
    raw.key.origin !== 'connector' ||
    typeof raw.key.entryId !== 'string' ||
    !raw.key.entryId ||
    typeof raw.key.actionId !== 'string' ||
    !raw.key.actionId ||
    typeof raw.version !== 'string' ||
    !raw.version ||
    typeof raw.bindingRevision !== 'number' ||
    !Number.isSafeInteger(raw.bindingRevision) ||
    raw.bindingRevision < 0 ||
    (raw.effect !== 'read' && raw.effect !== 'write') ||
    typeof raw.accountId !== 'string' ||
    typeof raw.endpoint !== 'string' ||
    !raw.endpoint ||
    typeof raw.url !== 'string' ||
    !raw.url ||
    typeof raw.method !== 'string' ||
    !raw.method ||
    !isRecord(raw.targets) ||
    !Array.isArray(raw.constants) ||
    !isRecord(raw.arguments) ||
    typeof raw.consequence !== 'string'
  ) {
    return null;
  }
  const conditionalWrite = parseConditionalWrite(raw.conditionalWrite);
  if (conditionalWrite === undefined) return null;
  const constants: ActionConstant[] = [];
  for (const item of raw.constants) {
    if (
      !isRecord(item) ||
      typeof item.place !== 'string' ||
      !item.place ||
      typeof item.name !== 'string' ||
      !item.name ||
      !(
        typeof item.value === 'string' ||
        typeof item.value === 'number' ||
        typeof item.value === 'boolean'
      )
    ) {
      return null;
    }
    constants.push({
      place: item.place,
      name: item.name,
      value: item.value,
    });
  }
  return {
    requestId: raw.requestId,
    turnId: raw.turnId,
    actor: { kind: raw.actor.kind, id: raw.actor.id },
    representedPerson: raw.representedPerson,
    requiredApprover: {
      kind: 'responsible-person-or-admin',
      responsibleUserId: raw.requiredApprover.responsibleUserId,
    },
    key: { origin: 'connector', entryId: raw.key.entryId, actionId: raw.key.actionId },
    version: raw.version,
    bindingRevision: raw.bindingRevision,
    effect: raw.effect,
    accountId: raw.accountId,
    endpoint: raw.endpoint,
    url: raw.url,
    method: raw.method,
    targets: raw.targets,
    constants,
    arguments: raw.arguments,
    conditionalWrite,
    consequence: raw.consequence,
  };
}

function buildActionApprovalEffect(
  rawSummary: string,
  action: TypedActionPreview
): PlainApprovalEffect | null {
  const fields: ApprovalField[] = [];
  try {
    pushScalarField(fields, 'Initiator', `${action.actor.kind} · ${action.actor.id}`);
    pushScalarField(fields, 'Represented person', action.representedPerson);
    pushScalarField(
      fields,
      'Eligible responders',
      `${action.requiredApprover.responsibleUserId} or an eligible Server administrator`
    );
    pushScalarField(fields, 'Action', `${action.key.entryId} · ${action.key.actionId}`);
    pushScalarField(fields, 'Effect', action.effect === 'write' ? 'Write' : 'Read');
    pushScalarField(fields, 'Account', action.accountId);
    pushScalarField(fields, 'Destination', `${action.method} ${action.url}`);
    pushScalarField(fields, 'Endpoint', action.endpoint);
    pushNestedField(
      fields,
      action.effect === 'write' ? 'What will change' : 'What will be read',
      action.targets
    );
    if (action.constants.length > 0) {
      pushNestedField(
        fields,
        'Fixed constants',
        action.constants.map((entry) => ({
          place: entry.place,
          name: entry.name,
          value: entry.value,
        }))
      );
    }
    pushNestedField(fields, 'Values to send', action.arguments);
    if (action.conditionalWrite) {
      pushScalarField(fields, 'Only if', formatConditionalWrite(action.conditionalWrite));
    }
    pushScalarField(fields, 'Request ID', action.requestId);
    pushScalarField(fields, 'Version', action.version);
    pushScalarField(fields, 'Binding revision', action.bindingRevision);
  } catch (error) {
    if (error instanceof EffectDepthExceeded) return null;
    throw error;
  }
  const notice =
    action.effect === 'write'
      ? 'OpenKit can’t undo this change.'
      : action.consequence.trim() || null;
  return finalizeApprovalEffect(rawSummary.trim(), notice, fields);
}

function isLiveConnectorActionDetail(value: Record<string, unknown>): boolean {
  return (
    isRecord(value.destination) &&
    (value.effect === 'read' || value.effect === 'write') &&
    typeof value.representedPerson === 'string' &&
    value.representedPerson.length > 0
  );
}

function formatActorLabel(actor: unknown): string | null {
  if (!isRecord(actor)) return null;
  if (typeof actor.kind === 'string' && actor.kind && typeof actor.id === 'string' && actor.id) {
    return `${actor.kind} · ${actor.id}`;
  }
  if (typeof actor.agentId === 'string' && actor.agentId) {
    return `agent · ${actor.agentId}`;
  }
  return null;
}

function buildLiveConnectorApprovalEffect(
  rawSummary: string,
  value: Record<string, unknown>
): PlainApprovalEffect | null {
  const destination = value.destination;
  const effect = value.effect;
  const representedPerson = value.representedPerson;
  const initiator = formatActorLabel(value.actor);
  if (
    !isRecord(destination) ||
    (effect !== 'read' && effect !== 'write') ||
    typeof representedPerson !== 'string' ||
    !representedPerson ||
    !initiator ||
    typeof destination.endpoint !== 'string' ||
    !destination.endpoint ||
    typeof destination.accountId !== 'string' ||
    typeof destination.url !== 'string' ||
    !destination.url ||
    typeof destination.method !== 'string' ||
    !destination.method ||
    !isRecord(destination.targets)
  ) {
    return null;
  }
  const captured = isRecord(value.arguments) ? value.arguments : null;
  const keyRecord = captured && isRecord(captured.key) ? captured.key : null;
  const actionLabel =
    keyRecord && typeof keyRecord.entryId === 'string' && typeof keyRecord.actionId === 'string'
      ? `${keyRecord.entryId} · ${keyRecord.actionId}`
      : typeof value.toolName === 'string'
        ? value.toolName
        : null;
  const callArgs = captured && isRecord(captured.arguments) ? captured.arguments : (captured ?? {});
  const conditionalWrite =
    destination.conditionalWrite !== undefined
      ? parseConditionalWrite(destination.conditionalWrite)
      : null;
  if (conditionalWrite === undefined) return null;
  const fields: ApprovalField[] = [];
  try {
    pushScalarField(fields, 'Initiator', initiator);
    pushScalarField(fields, 'Represented person', representedPerson);
    pushScalarField(
      fields,
      'Eligible responders',
      `${representedPerson} or an eligible Server administrator`
    );
    if (actionLabel) pushScalarField(fields, 'Action', actionLabel);
    pushScalarField(fields, 'Effect', effect === 'write' ? 'Write' : 'Read');
    pushScalarField(fields, 'Account', destination.accountId);
    pushScalarField(fields, 'Destination', `${destination.method} ${destination.url}`);
    pushScalarField(fields, 'Endpoint', destination.endpoint);
    pushNestedField(
      fields,
      effect === 'write' ? 'What will change' : 'What will be read',
      destination.targets
    );
    if (isRecord(destination.headers) && Object.keys(destination.headers).length > 0) {
      pushNestedField(fields, 'Fixed headers', destination.headers);
    }
    pushNestedField(fields, 'Values to send', callArgs);
    if (typeof destination.body === 'string' && destination.body.length > 0) {
      pushScalarField(fields, 'Request body', destination.body);
    }
    if (conditionalWrite) {
      pushScalarField(fields, 'Only if', formatConditionalWrite(conditionalWrite));
    }
    if (captured && typeof captured.requestId === 'string' && captured.requestId) {
      pushScalarField(fields, 'Request ID', captured.requestId);
    }
    if (captured && typeof captured.version === 'string' && captured.version) {
      pushScalarField(fields, 'Version', captured.version);
    }
    if (captured && typeof captured.bindingRevision === 'number') {
      pushScalarField(fields, 'Binding revision', captured.bindingRevision);
    }
  } catch (error) {
    if (error instanceof EffectDepthExceeded) return null;
    throw error;
  }
  const consequence = typeof value.consequence === 'string' ? value.consequence.trim() : '';
  const notice = effect === 'write' ? 'OpenKit can’t undo this change.' : consequence || null;
  return finalizeApprovalEffect(rawSummary.trim(), notice, fields);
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
