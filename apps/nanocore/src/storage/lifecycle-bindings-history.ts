import { type CoreObjectName, type LifecycleEdgeId, LifecycleGateError } from '@openkit/protocol';
import { decodeStoredTurnRow } from '../history/turn-record.js';
import { toolCallNeedsRunningTurn } from '../runtime/built-in-tool-servers.js';
import type { StorageReadTx } from './control-store.js';
import {
  type DeclarativeLifecycleBinding,
  type EdgeGuard,
  type EdgeGuardInput,
  parseJsonObject,
  requireNonEmptyId,
  requirePlainJsonObject,
  startStateOnly,
} from './lifecycle-binding.js';
import { agentMayRun } from './lifecycle-bindings-agents.js';

/** Canonical stored `pending_requests` row loaded privately by the runner. */
export interface StoredGateRow {
  readonly request_id: string;
  readonly workspace_id: string;
  readonly thread_id: string;
  readonly raising_turn_id: string;
  readonly request_item_id: string;
  readonly kind: 'approval' | 'user-input';
  readonly requester_kind:
    | 'worker'
    | 'assistant'
    | 'coordinator'
    | 'person'
    | 'automation'
    | 'external-agent';
  readonly agent_id: string | null;
  readonly launch_id: string | null;
  readonly responsible_user_id: string;
  readonly state: 'pending' | 'resolved' | 'ended';
  readonly resolution: 'granted' | 'denied' | 'answered' | null;
  readonly deciding_actor_kind: 'user' | 'system' | null;
  readonly deciding_actor_id: string | null;
  readonly deciding_actor_context_json: string | null;
  readonly decided_at: string | null;
  readonly answer_map_json: string | null;
  readonly ending: 'withdrawn' | 'invalidated' | null;
  readonly invalidating_event: string | null;
  readonly ending_actor_kind: 'user' | 'system' | null;
  readonly ending_actor_id: string | null;
  readonly ended_at: string | null;
  readonly server_id: string | null;
  readonly catalog_revision: string | null;
  readonly schema_snapshot_id: string | null;
  readonly tool_name: string | null;
  readonly canonical_arguments_json: string | null;
  readonly arguments_digest: string | null;
  readonly package_digest: string | null;
  readonly policy_decision_id: string | null;
  readonly authorization_context_json: string | null;
  readonly governed_intent_json: string | null;
  readonly questions_json: string | null;
  readonly approval_kind: 'permission' | 'destructive-action' | null;
  readonly title: string | null;
  readonly description: string | null;
  readonly claim: 'unclaimed' | 'claimed' | 'finished';
  readonly execution_call_id: string | null;
  readonly disposition:
    | 'approved-executed'
    | 'denied-not-executed'
    | 'execution-error'
    | 'outcome-unknown'
    | null;
  readonly disposition_reason: string | null;
  readonly held_result_json: string | null;
  readonly publication_turn_id: string | null;
  readonly invalidation_turn_id: string | null;
  readonly delivery: 'undelivered' | 'frozen' | 'delivered' | 'delivery-unknown' | 'closed-out';
  readonly delivery_turn_id: string | null;
  readonly delivery_cause: 'outcome' | 'carried' | null;
  readonly assistant_handoff_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

/** Canonical stored `control_turns` row loaded privately by the runner. */
export interface StoredTurnRow {
  readonly id: string;
  readonly thread_id: string;
  readonly status: string;
  readonly schema_version: number;
  readonly revision: number;
  readonly record_json: string;
  readonly admission_order: number;
  readonly thread_read_order: number;
}

/** Canonical stored `control_product_entries` Item row loaded privately by the runner. */
export interface StoredItemRow {
  readonly kind: 'item';
  readonly turn_id: string;
  readonly sequence: number;
  readonly id: string;
  readonly revision: number;
  readonly schema_version: number;
  readonly content_json: string;
  readonly identity_json: string;
  readonly read_metadata_json: string | null;
  readonly is_current: number;
  readonly turn_admission_order: number;
  readonly item_order: number;
}

/** Canonical stored `control_product_entries` Event row loaded privately by the runner. */
export interface StoredControlEventRow {
  readonly kind: 'event';
  readonly turn_id: string;
  readonly sequence: number;
  readonly id: string;
  readonly revision: number;
  readonly schema_version: number;
  readonly content_json: string;
  readonly identity_json: string;
  readonly read_metadata_json: string | null;
  readonly is_current: number;
  readonly turn_admission_order: number;
  readonly item_order: number;
}

export interface GateCreateData {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly raisingTurnId: string;
  readonly requestItemId: string;
  readonly kind: 'approval' | 'user-input';
  readonly requesterKind: StoredGateRow['requester_kind'];
  readonly agentId?: string | null | undefined;
  readonly launchId?: string | null | undefined;
  readonly responsibleUserId: string;
  readonly serverId?: string | null | undefined;
  readonly catalogRevision?: string | null | undefined;
  readonly schemaSnapshotId?: string | null | undefined;
  readonly toolName?: string | null | undefined;
  readonly canonicalArgumentsJson?: string | null | undefined;
  readonly argumentsDigest?: string | null | undefined;
  readonly packageDigest?: string | null | undefined;
  readonly policyDecisionId?: string | null | undefined;
  readonly authorizationContextJson?: string | null | undefined;
  readonly governedIntentJson?: string | null | undefined;
  readonly questionsJson?: string | null | undefined;
  readonly approvalKind?: 'permission' | 'destructive-action' | null | undefined;
  readonly title?: string | null | undefined;
  readonly description?: string | null | undefined;
  readonly assistantHandoffJson?: string | null | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TurnCreateData {
  readonly threadId: string;
  readonly record: Readonly<Record<string, unknown>>;
}

export interface ItemCreateData {
  readonly turnId: string;
  readonly sequence?: number | undefined;
  readonly openStatus?: 'in_progress' | 'open' | 'streaming' | undefined;
  readonly completeStatus?: 'completed' | 'declined' | undefined;
  readonly content: Readonly<Record<string, unknown>>;
  readonly identity: Readonly<Record<string, unknown>>;
  readonly readMetadata: Readonly<Record<string, unknown>>;
}

export interface GateTransitionPatch {
  /** Required for `G_2` (`Pending -> Denied`); forbidden for `G_1` (`Pending -> Approved`). */
  readonly outcome?: 'denied' | 'withdrawn' | 'invalidated' | undefined;
  readonly decidingActorKind?: 'user' | 'system' | null | undefined;
  readonly decidingActorId?: string | null | undefined;
  readonly decidingActorContextJson?: string | null | undefined;
  readonly decidedAt?: string | null | undefined;
  readonly answerMapJson?: string | null | undefined;
  readonly invalidatingEvent?: string | null | undefined;
  readonly endingActorKind?: 'user' | 'system' | null | undefined;
  readonly endingActorId?: string | null | undefined;
  readonly endedAt?: string | null | undefined;
  readonly claim: StoredGateRow['claim'];
  readonly executionCallId?: string | null | undefined;
  readonly disposition?: StoredGateRow['disposition'] | undefined;
  readonly dispositionReason?: string | null | undefined;
  /** The Turn that waits for this Gate, whose history shows the outcome in the same commit. */
  readonly publicationTurnId?: string | null | undefined;
  readonly updatedAt: string;
}

export interface TurnTransitionPatch {
  readonly record: Readonly<Record<string, unknown>>;
}

export interface ItemTransitionPatch {
  readonly turnId: string;
  readonly sequence?: number | undefined;
  readonly completeStatus?: 'completed' | 'declined' | undefined;
  readonly incompleteStatus?: 'incomplete' | 'failed' | 'cancelled' | 'interrupted' | undefined;
  readonly content: Readonly<Record<string, unknown>>;
  readonly identity: Readonly<Record<string, unknown>>;
  readonly readMetadata: Readonly<Record<string, unknown>>;
}

export interface GateFactPatch {
  readonly claim?: StoredGateRow['claim'] | undefined;
  readonly executionCallId?: string | null | undefined;
  readonly disposition?: StoredGateRow['disposition'] | undefined;
  readonly dispositionReason?: string | null | undefined;
  readonly heldResultJson?: string | null | undefined;
  readonly publicationTurnId?: string | null | undefined;
  readonly invalidationTurnId?: string | null | undefined;
  readonly delivery?: StoredGateRow['delivery'] | undefined;
  readonly deliveryTurnId?: string | null | undefined;
  readonly deliveryCause?: StoredGateRow['delivery_cause'] | undefined;
  readonly updatedAt: string;
}

export interface TurnFactPatch {
  readonly record: Readonly<Record<string, unknown>>;
}

export interface ItemFactPatch {
  readonly turnId: string;
  readonly sequence?: number | undefined;
  readonly status?: string | undefined;
  readonly content: Readonly<Record<string, unknown>>;
  readonly identity: Readonly<Record<string, unknown>>;
  readonly readMetadata: Readonly<Record<string, unknown>>;
}

const SELECT_STORED_GATE_COLUMNS = `
  request_id, workspace_id, thread_id, raising_turn_id, request_item_id,
  kind, requester_kind, agent_id, launch_id, responsible_user_id,
  state, resolution, deciding_actor_kind, deciding_actor_id, deciding_actor_context_json,
  decided_at, answer_map_json, ending, invalidating_event, ending_actor_kind,
  ending_actor_id, ended_at, server_id, catalog_revision, schema_snapshot_id,
  tool_name, canonical_arguments_json, arguments_digest, package_digest, policy_decision_id,
  authorization_context_json, governed_intent_json, questions_json, approval_kind,
  title, description, claim, execution_call_id, disposition, disposition_reason,
  held_result_json, publication_turn_id, invalidation_turn_id, delivery,
  delivery_turn_id, delivery_cause, assistant_handoff_json, created_at, updated_at
`;

export const SELECT_STORED_ITEM_COLUMNS = `
  kind, turn_id, sequence, id, revision, schema_version,
  content_json, identity_json, read_metadata_json,
  is_current, turn_admission_order, item_order
`;

const OPEN_ITEM_STATUSES = new Set(['in_progress', 'open', 'streaming']);

/** A declined Item is a definitive result, so it is sealed as Complete. */
const COMPLETE_ITEM_STATUSES = new Set(['completed', 'declined']);
const INCOMPLETE_ITEM_STATUSES = new Set(['incomplete', 'failed', 'cancelled', 'interrupted']);

const TERMINAL_TURN_STATES = new Set(['Completed', 'Failed', 'Cancelled']);

function decodeGateStateStrict(row: StoredGateRow, edgeId?: LifecycleEdgeId): string {
  if (row.kind !== 'approval' && row.kind !== 'user-input') {
    throw new LifecycleGateError(
      'History',
      'Gate',
      'state_mismatch',
      `Gate row has invalid kind ${String(row.kind)}.`,
      edgeId
    );
  }
  if (row.state === 'pending' && row.resolution === null && row.ending === null) {
    return 'Pending';
  }
  if (row.state === 'resolved' && row.ending === null) {
    if (row.kind === 'approval' && row.resolution === 'granted') return 'Approved';
    if (row.kind === 'approval' && row.resolution === 'denied') return 'Denied';
    if (row.kind === 'user-input' && row.resolution === 'answered') return 'Approved';
  }
  if (row.state === 'ended' && (row.ending === 'withdrawn' || row.ending === 'invalidated')) {
    if (row.kind === 'approval' && row.resolution === 'denied') return 'Denied';
    if (row.kind === 'user-input' && row.resolution === null) return 'Denied';
  }
  throw new LifecycleGateError(
    'History',
    'Gate',
    'state_mismatch',
    'Gate row holds an inconsistent composite lifecycle encoding.',
    edgeId
  );
}

function decodeTurnStateStrict(row: StoredTurnRow, edgeId?: LifecycleEdgeId): string {
  // The History owner decides a damaged Turn record. parseJsonObject would name it state_mismatch.
  const record = decodeStoredTurnRow(row).record;
  if (
    Object.hasOwn(record, 'status') ||
    Object.hasOwn(record, 'lifecycleState') ||
    Object.hasOwn(record, 'launchId')
  ) {
    throw new LifecycleGateError(
      'History',
      'Turn',
      'state_mismatch',
      'Turn record_json must not hold redundant status, lifecycleState, or launchId.',
      edgeId
    );
  }
  if (
    row.status === 'Cancelled' &&
    (typeof record.terminalReason !== 'string' || record.terminalReason.trim().length === 0)
  ) {
    throw new LifecycleGateError(
      'History',
      'Turn',
      'state_mismatch',
      'Cancelled Turn requires a non-empty terminalReason.',
      edgeId
    );
  }
  return row.status;
}

function validateTurnRecordInput(
  record: Readonly<Record<string, unknown>>,
  targetStatus: string,
  edgeId?: LifecycleEdgeId
): string {
  const obj = requirePlainJsonObject(record, 'History', 'Turn', 'record', edgeId);
  if (
    Object.hasOwn(obj, 'status') ||
    Object.hasOwn(obj, 'lifecycleState') ||
    Object.hasOwn(obj, 'launchId')
  ) {
    throw new LifecycleGateError(
      'History',
      'Turn',
      'state_mismatch',
      'Turn record patch must not put status, lifecycleState, or launchId into record_json.',
      edgeId
    );
  }
  if (
    targetStatus === 'Cancelled' &&
    (typeof obj.terminalReason !== 'string' || obj.terminalReason.trim().length === 0)
  ) {
    throw new LifecycleGateError(
      'History',
      'Turn',
      'state_mismatch',
      'Cancelled Turn patch requires a non-empty terminalReason.',
      edgeId
    );
  }
  return JSON.stringify(obj);
}

function decodeItemStatusString(
  status: unknown,
  edgeId?: LifecycleEdgeId
): 'Open' | 'Complete' | 'Incomplete' {
  if (typeof status !== 'string') {
    throw new LifecycleGateError(
      'History',
      'Item',
      'state_mismatch',
      'Item status must be a string.',
      edgeId
    );
  }
  if (OPEN_ITEM_STATUSES.has(status)) return 'Open';
  if (COMPLETE_ITEM_STATUSES.has(status)) return 'Complete';
  if (INCOMPLETE_ITEM_STATUSES.has(status)) return 'Incomplete';
  throw new LifecycleGateError(
    'History',
    'Item',
    'state_mismatch',
    `Unknown Item status "${status}".`,
    edgeId
  );
}

function decodeItemRowStrict(
  row: StoredItemRow,
  edgeId?: LifecycleEdgeId
): 'Open' | 'Complete' | 'Incomplete' {
  if (row.kind !== 'item') {
    throw new LifecycleGateError(
      'History',
      'Item',
      'object_mismatch',
      'Expected Item row with kind="item".',
      edgeId
    );
  }
  const content = parseJsonObject(row.content_json, 'History', 'Item', 'content_json', edgeId);
  const identity = parseJsonObject(row.identity_json, 'History', 'Item', 'identity_json', edgeId);
  if (identity.id !== row.id || identity.turnId !== row.turn_id) {
    throw new LifecycleGateError(
      'History',
      'Item',
      'state_mismatch',
      'Item identity_json disagrees with row (id, turn_id).',
      edgeId
    );
  }
  const contentState = decodeItemStatusString(content.status, edgeId);
  if (row.read_metadata_json !== null) {
    const meta = parseJsonObject(
      row.read_metadata_json,
      'History',
      'Item',
      'read_metadata_json',
      edgeId
    );
    if (meta.status !== undefined) {
      if (meta.status !== content.status) {
        throw new LifecycleGateError(
          'History',
          'Item',
          'state_mismatch',
          'Item content_json.status and read_metadata_json.status disagree.',
          edgeId
        );
      }
      decodeItemStatusString(meta.status, edgeId);
    }
  }
  return contentState;
}

export function resolveNextItemSequence(
  readTx: StorageReadTx,
  kind: 'item' | 'event',
  turnId: string,
  requestedSequence: number | undefined,
  object: CoreObjectName,
  edgeId?: LifecycleEdgeId
): number {
  if (requestedSequence !== undefined) {
    if (!Number.isSafeInteger(requestedSequence) || requestedSequence < 1) {
      throw new LifecycleGateError(
        'History',
        object,
        'state_mismatch',
        `${object} sequence must be a positive safe integer.`,
        edgeId
      );
    }
    return requestedSequence;
  }
  const seqRow = readTx.get<{ readonly maxSeq: number }>(
    `SELECT COALESCE(MAX(sequence), 0) AS maxSeq
     FROM control_product_entries
     WHERE kind = ? AND turn_id = ?`,
    kind,
    turnId
  );
  return (seqRow?.maxSeq ?? 0) + 1;
}

function encodeItemRowJson(input: {
  readonly itemId: string;
  readonly turnId: string;
  readonly targetState: 'Open' | 'Complete' | 'Incomplete';
  readonly encodedStatus: string;
  readonly content: Readonly<Record<string, unknown>>;
  readonly identity: Readonly<Record<string, unknown>>;
  readonly readMetadata: Readonly<Record<string, unknown>>;
  readonly edgeId?: LifecycleEdgeId | undefined;
}): {
  readonly contentJson: string;
  readonly identityJson: string;
  readonly readMetadataJson: string;
} {
  const contentObj = requirePlainJsonObject(
    input.content,
    'History',
    'Item',
    'content',
    input.edgeId
  );
  const identityObj = requirePlainJsonObject(
    input.identity,
    'History',
    'Item',
    'identity',
    input.edgeId
  );
  const metaObj = requirePlainJsonObject(
    input.readMetadata,
    'History',
    'Item',
    'readMetadata',
    input.edgeId
  );
  if (
    (identityObj.id !== undefined && identityObj.id !== input.itemId) ||
    (identityObj.turnId !== undefined && identityObj.turnId !== input.turnId)
  ) {
    throw new LifecycleGateError(
      'History',
      'Item',
      'state_mismatch',
      'Item identity payload disagrees with bound (id, turnId).',
      input.edgeId
    );
  }
  if (contentObj.status !== undefined) {
    const contentDecoded = decodeItemStatusString(contentObj.status, input.edgeId);
    if (contentDecoded !== input.targetState || contentObj.status !== input.encodedStatus) {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        `Item content.status contradicts target state ${input.targetState}.`,
        input.edgeId
      );
    }
  }
  if (metaObj.status !== undefined) {
    const metaDecoded = decodeItemStatusString(metaObj.status, input.edgeId);
    if (metaDecoded !== input.targetState || metaObj.status !== input.encodedStatus) {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        `Item readMetadata.status contradicts target state ${input.targetState}.`,
        input.edgeId
      );
    }
  }
  return {
    contentJson: JSON.stringify({ ...contentObj, status: input.encodedStatus }),
    identityJson: JSON.stringify({ ...identityObj, id: input.itemId, turnId: input.turnId }),
    readMetadataJson: JSON.stringify({ ...metaObj, status: input.encodedStatus }),
  };
}

function hasOpenItem(tx: StorageReadTx, turnId: string): boolean {
  return (
    tx.get(
      `SELECT 1 FROM control_product_entries
       WHERE kind = 'item' AND turn_id = ? AND is_current = 1
         AND json_extract(content_json, '$.status') IN (${[...OPEN_ITEM_STATUSES].map((status) => `'${status}'`).join(', ')})
       LIMIT 1`,
      turnId
    ) !== undefined
  );
}

function hasPendingGate(tx: StorageReadTx, turnId: string, requestId?: string): boolean {
  return (
    tx.get(
      `SELECT 1 FROM pending_requests
       WHERE raising_turn_id = ? AND state = 'pending' AND request_id = coalesce(?, request_id)
       LIMIT 1`,
      turnId,
      requestId ?? null
    ) !== undefined
  );
}

/** Whether a stored deadline has been reached. A deadline that is present but unreadable has. */
function isPast(deadline: unknown, at: string): boolean {
  return (
    deadline !== undefined && deadline !== null && !(Date.parse(at) < Date.parse(String(deadline)))
  );
}

/** A completed Turn may leave a request that did not block it; a later Turn delivers its outcome. */
const turnItemsAreClosed: EdgeGuard<'Turn'> = ({ tx, current }) =>
  hasOpenItem(tx, current.id) ? 'no open Item in the Turn' : null;

/** Any other ending leaves nothing behind: no open Item, and no request that waits for a person. */
const turnWorkIsClosed: EdgeGuard<'Turn'> = ({ tx, current }) =>
  hasOpenItem(tx, current.id)
    ? 'no open Item in the Turn'
    : isWorkspaceTurn(current) && hasPendingGate(tx, current.id)
      ? 'no pending Gate of the Turn'
      : null;

/** A server Turn has no Gates, and its database has no table for them. */
function isWorkspaceTurn(turn: StoredTurnRow): boolean {
  const owner = decodeStoredTurnRow(turn).record.owner as { kind?: unknown } | undefined;
  return owner?.kind !== 'server';
}

const turnHasTime = ({ current, at }: EdgeGuardInput<'Turn'>): string | null => {
  const { deadlineAt } = decodeStoredTurnRow(current).record;
  return isPast(deadlineAt, at) ? 'time left before the deadline of the Turn' : null;
};

const turnMayStart: EdgeGuard<'Turn'> = (input) => {
  const conflict = agentMayRun(
    input.tx,
    input.current.id,
    input.current.thread_id,
    input.patch.record,
    input.evidence?.generation
  );
  if (conflict) return conflict;
  const { queueDeadlineAt } = decodeStoredTurnRow(input.current).record;
  return isPast(queueDeadlineAt, input.at)
    ? 'time left before the queue deadline of the Turn'
    : turnHasTime(input);
};

/** A Turn waits only for a request that a person can still answer. */
const turnMayWait: EdgeGuard<'Turn'> = (input) => {
  const { tx, current, patch } = input;
  const gateId = patch.record.waitingGateId;
  return hasOpenItem(tx, current.id)
    ? 'no open Item in the Turn'
    : typeof gateId !== 'string' || !hasPendingGate(tx, current.id, gateId)
      ? 'a pending Gate of the Turn to wait for'
      : turnHasTime(input);
};

const turnMayContinue: EdgeGuard<'Turn'> = (input) => {
  const conflict = agentMayRun(
    input.tx,
    input.current.id,
    input.current.thread_id,
    input.patch.record,
    input.evidence?.generation
  );
  if (conflict) return conflict;
  const { waitingGateId } = decodeStoredTurnRow(input.current).record;
  return typeof waitingGateId === 'string' &&
    hasPendingGate(input.tx, input.current.id, waitingGateId)
    ? 'an answer to the Gate that the Turn waits for'
    : turnHasTime(input);
};

/**
 * States of the raising Turn in which its request can be decided.
 *
 * A Turn that fails or is cancelled ends its requests. A completed Turn does not: a request that
 * did not block it still waits for a person.
 */
export const DECIDABLE_TURN_STATES: ReadonlySet<string> = new Set([
  'Queued',
  'Running',
  'Waiting',
  'Completed',
]);

const gateMayBeApproved: EdgeGuard<'Gate'> = ({ tx, current, at }) => {
  const { expiresAt } = JSON.parse(current.authorization_context_json ?? '{}') as {
    expiresAt?: unknown;
  };
  if (isPast(expiresAt, at)) return 'time left before the Gate expires';
  const parent = tx.get<{ status: string }>(
    'SELECT status FROM control_turns WHERE id = ? AND thread_id = ?',
    current.raising_turn_id,
    current.thread_id
  );
  const outlivesFailedTurn =
    current.kind === 'approval' &&
    current.server_id === null &&
    current.requester_kind === 'person' &&
    current.governed_intent_json !== null;
  if (!parent || (!outlivesFailedTurn && !DECIDABLE_TURN_STATES.has(parent.status))) {
    return 'a Turn that did not fail and was not stopped';
  }
  if (
    parent.status === 'Completed' &&
    current.kind === 'approval' &&
    toolCallNeedsRunningTurn(current.server_id, current.tool_name)
  ) {
    return 'a Turn that is still running';
  }
  return null;
};

const itemMayComplete: EdgeGuard<'Item'> = ({ tx, current }) => {
  const parent = tx.get<{ status: string }>(
    'SELECT status FROM control_turns WHERE id = ?',
    current.turn_id
  );
  return parent?.status === 'Running' || parent?.status === 'Cancelling'
    ? null
    : 'a Turn that is running or stopping';
};

export const GATE_BINDING: DeclarativeLifecycleBinding<'Gate'> = {
  object: 'Gate',
  table: 'pending_requests',
  scopes: ['workspace'],
  initialStates: ['Pending'],
  mode: 'in-place',
  versionKind: 'generation',
  subjectIdOf: (key) => requireNonEmptyId(key?.requestId, 'History', 'Gate', 'requestId'),
  hasPriorRecord: (readTx, key) =>
    readTx.get(`SELECT 1 FROM pending_requests WHERE request_id = ? LIMIT 1`, key.requestId) !==
    undefined,
  loadCurrent: (readTx, key, edgeId) => {
    const row = readTx.get<StoredGateRow>(
      `SELECT ${SELECT_STORED_GATE_COLUMNS} FROM pending_requests WHERE request_id = ?`,
      key.requestId
    );
    if (!row) return null;
    decodeGateStateStrict(row, edgeId);
    return row;
  },
  decodeState: (row, edgeId) => decodeGateStateStrict(row, edgeId),
  decodeVersion: (row) => row.updated_at,
  guards: { G_1: gateMayBeApproved, G_2: startStateOnly },
  buildCreateStatement: (_readTx, key, initialState, data) => {
    if (initialState !== 'Pending') {
      throw new LifecycleGateError(
        'History',
        'Gate',
        'state_mismatch',
        `Gate can only be created in Pending state, not ${initialState}.`
      );
    }
    return {
      // `pending_requests_goal_scope_insert` (audited) maintains `read_goal_id` on INSERT.
      permits: [
        { table: 'pending_requests', action: 'INSERT' },
        { table: 'pending_requests', action: 'UPDATE' },
      ],
      sql: `INSERT OR ABORT INTO pending_requests (
              request_id, workspace_id, thread_id, raising_turn_id, request_item_id,
              kind, requester_kind, agent_id, launch_id, responsible_user_id,
              state, resolution, ending,
              server_id, catalog_revision, schema_snapshot_id, tool_name,
              canonical_arguments_json, arguments_digest, package_digest, policy_decision_id,
              authorization_context_json, governed_intent_json, questions_json,
              approval_kind, title, description, assistant_handoff_json,
              claim, delivery, created_at, updated_at, schema_version
            ) VALUES (
              ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
              'pending', NULL, NULL,
              ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
              'unclaimed', 'undelivered', ?, ?, 1
            )`,
      params: [
        key.requestId,
        data.workspaceId,
        data.threadId,
        data.raisingTurnId,
        data.requestItemId,
        data.kind,
        data.requesterKind,
        data.agentId ?? null,
        data.launchId ?? null,
        data.responsibleUserId,
        data.serverId ?? null,
        data.catalogRevision ?? null,
        data.schemaSnapshotId ?? null,
        data.toolName ?? null,
        data.canonicalArgumentsJson ?? null,
        data.argumentsDigest ?? null,
        data.packageDigest ?? null,
        data.policyDecisionId ?? null,
        data.authorizationContextJson ?? null,
        data.governedIntentJson ?? null,
        data.questionsJson ?? null,
        data.approvalKind ?? null,
        data.title ?? null,
        data.description ?? null,
        data.assistantHandoffJson ?? null,
        data.createdAt,
        data.updatedAt,
      ],
    };
  },
  verifyCreated: (readTx, key, initialState, data) => {
    const row = GATE_BINDING.loadCurrent(readTx, key);
    if (
      !row ||
      decodeGateStateStrict(row) !== initialState ||
      row.workspace_id !== data.workspaceId ||
      row.thread_id !== data.threadId ||
      row.raising_turn_id !== data.raisingTurnId ||
      row.request_item_id !== data.requestItemId ||
      row.kind !== data.kind
    ) {
      throw new LifecycleGateError(
        'History',
        'Gate',
        'state_mismatch',
        'Created Gate row failed post-insert verification.'
      );
    }
    return row;
  },
  buildTransitionStatement: (_readTx, key, current, currentState, nextState, patch, edgeId) => {
    if (currentState !== 'Pending') {
      throw new LifecycleGateError(
        'History',
        'Gate',
        'terminal_state_immutable',
        'Resolved or ended Gate is terminal and immutable.',
        edgeId
      );
    }
    let dbState: 'resolved' | 'ended';
    let dbResolution: 'granted' | 'denied' | 'answered' | null;
    let dbEnding: 'withdrawn' | 'invalidated' | null;
    if (nextState === 'Approved') {
      if (patch.outcome !== undefined) {
        throw new LifecycleGateError(
          'History',
          'Gate',
          'state_mismatch',
          'Approved transition must not specify a denial/ending outcome.',
          edgeId
        );
      }
      dbState = 'resolved';
      dbResolution = current.kind === 'approval' ? 'granted' : 'answered';
      dbEnding = null;
    } else if (nextState === 'Denied') {
      if (
        patch.outcome !== 'denied' &&
        patch.outcome !== 'withdrawn' &&
        patch.outcome !== 'invalidated'
      ) {
        throw new LifecycleGateError(
          'History',
          'Gate',
          'state_mismatch',
          'Denied transition requires outcome denied, withdrawn, or invalidated.',
          edgeId
        );
      }
      if (patch.outcome === 'denied') {
        if (current.kind !== 'approval') {
          throw new LifecycleGateError(
            'History',
            'Gate',
            'state_mismatch',
            'Only approval Gates can settle with resolution=denied.',
            edgeId
          );
        }
        dbState = 'resolved';
        dbResolution = 'denied';
        dbEnding = null;
      } else {
        dbState = 'ended';
        dbResolution = current.kind === 'approval' ? 'denied' : null;
        dbEnding = patch.outcome;
      }
    } else {
      throw new LifecycleGateError(
        'History',
        'Gate',
        'state_mismatch',
        `Unsupported Gate target state ${nextState}.`,
        edgeId
      );
    }
    return {
      permits: [{ table: 'pending_requests', action: 'UPDATE' }],
      sql: `UPDATE OR ABORT pending_requests
            SET state = ?,
                resolution = ?,
                deciding_actor_kind = ?,
                deciding_actor_id = ?,
                deciding_actor_context_json = ?,
                decided_at = ?,
                answer_map_json = ?,
                ending = ?,
                invalidating_event = ?,
                ending_actor_kind = ?,
                ending_actor_id = ?,
                ended_at = ?,
                claim = ?,
                execution_call_id = ?,
                disposition = ?,
                disposition_reason = ?,
                publication_turn_id = ?,
                updated_at = ?
            WHERE request_id = ?
              AND kind = ?
              AND state = 'pending'
              AND resolution IS NULL
              AND ending IS NULL
              AND updated_at = ?`,
      params: [
        dbState,
        dbResolution,
        patch.decidingActorKind ?? null,
        patch.decidingActorId ?? null,
        patch.decidingActorContextJson ?? null,
        patch.decidedAt ?? null,
        patch.answerMapJson ?? null,
        dbEnding,
        patch.invalidatingEvent ?? null,
        patch.endingActorKind ?? null,
        patch.endingActorId ?? null,
        patch.endedAt ?? null,
        patch.claim,
        patch.executionCallId ?? null,
        patch.disposition ?? null,
        patch.dispositionReason ?? null,
        patch.publicationTurnId ?? null,
        patch.updatedAt,
        key.requestId,
        current.kind,
        current.updated_at,
      ],
    };
  },
  verifyAfterTransition: (readTx, key, before, nextState, patch, edgeId) => {
    const after = GATE_BINDING.loadCurrent(readTx, key, edgeId);
    if (
      !after ||
      decodeGateStateStrict(after, edgeId) !== nextState ||
      after.updated_at !== patch.updatedAt ||
      after.workspace_id !== before.workspace_id ||
      after.thread_id !== before.thread_id ||
      after.raising_turn_id !== before.raising_turn_id ||
      after.request_item_id !== before.request_item_id ||
      after.kind !== before.kind
    ) {
      throw new LifecycleGateError(
        'History',
        'Gate',
        'state_mismatch',
        'Gate post-transition verification failed.',
        edgeId
      );
    }
    return after;
  },
  buildFactStatement: (_readTx, key, current, _currentState, patch) => ({
    permits: [{ table: 'pending_requests', action: 'UPDATE' }],
    sql: `UPDATE OR ABORT pending_requests
          SET claim = ?,
              execution_call_id = ?,
              disposition = ?,
              disposition_reason = ?,
              held_result_json = ?,
              publication_turn_id = ?,
              invalidation_turn_id = ?,
              delivery = ?,
              delivery_turn_id = ?,
              delivery_cause = ?,
              updated_at = ?
          WHERE request_id = ?
            AND kind = ?
            AND state = ?
            AND resolution IS ?
            AND ending IS ?
            AND updated_at = ?`,
    params: [
      patch.claim ?? current.claim,
      patch.executionCallId !== undefined ? patch.executionCallId : current.execution_call_id,
      patch.disposition !== undefined ? patch.disposition : current.disposition,
      patch.dispositionReason !== undefined ? patch.dispositionReason : current.disposition_reason,
      patch.heldResultJson !== undefined ? patch.heldResultJson : current.held_result_json,
      patch.publicationTurnId !== undefined ? patch.publicationTurnId : current.publication_turn_id,
      patch.invalidationTurnId !== undefined
        ? patch.invalidationTurnId
        : current.invalidation_turn_id,
      patch.delivery ?? current.delivery,
      patch.deliveryTurnId !== undefined ? patch.deliveryTurnId : current.delivery_turn_id,
      patch.deliveryCause !== undefined ? patch.deliveryCause : current.delivery_cause,
      patch.updatedAt,
      key.requestId,
      current.kind,
      current.state,
      current.resolution,
      current.ending,
      current.updated_at,
    ],
  }),
  verifyAfterFact: (readTx, key, before, currentState, patch) => {
    const after = GATE_BINDING.loadCurrent(readTx, key);
    if (
      !after ||
      decodeGateStateStrict(after) !== currentState ||
      after.state !== before.state ||
      after.resolution !== before.resolution ||
      after.ending !== before.ending ||
      after.updated_at !== patch.updatedAt ||
      after.workspace_id !== before.workspace_id ||
      after.thread_id !== before.thread_id ||
      after.raising_turn_id !== before.raising_turn_id ||
      after.request_item_id !== before.request_item_id ||
      after.kind !== before.kind
    ) {
      throw new LifecycleGateError(
        'History',
        'Gate',
        'state_mismatch',
        'Gate post-fact verification failed.'
      );
    }
    return after;
  },
};

export const TURN_BINDING: DeclarativeLifecycleBinding<'Turn'> = {
  object: 'Turn',
  table: 'control_turns',
  scopes: ['workspace', 'core'],
  initialStates: ['Queued'],
  mode: 'in-place',
  versionKind: 'revision',
  subjectIdOf: (key) => requireNonEmptyId(key?.id, 'History', 'Turn', 'id'),
  hasPriorRecord: (readTx, key) =>
    readTx.get(`SELECT 1 FROM control_turns WHERE id = ? LIMIT 1`, key.id) !== undefined,
  loadCurrent: (readTx, key, edgeId) => {
    const row = readTx.get<StoredTurnRow>(
      `SELECT id, thread_id, status, schema_version, revision, record_json,
              admission_order, thread_read_order
       FROM control_turns WHERE id = ?`,
      key.id
    );
    if (!row) return null;
    decodeTurnStateStrict(row, edgeId);
    return row;
  },
  decodeState: (row, edgeId) => decodeTurnStateStrict(row, edgeId),
  decodeVersion: (row) => row.revision,
  guards: {
    T1: turnMayStart,
    T2: turnWorkIsClosed,
    T3: turnWorkIsClosed,
    T4: turnMayWait,
    T5: turnMayContinue,
    T6: turnWorkIsClosed,
    T7: turnWorkIsClosed,
    T9: turnItemsAreClosed,
    T10: turnWorkIsClosed,
    T11: turnWorkIsClosed,
    T12: ({ tx, current }) =>
      hasOpenItem(tx, current.id) ? null : 'an open Item whose effect has to be settled first',
    T13: turnWorkIsClosed,
  },
  buildCreateStatement: (_readTx, key, initialState, data) => {
    if (initialState !== 'Queued') {
      throw new LifecycleGateError(
        'History',
        'Turn',
        'state_mismatch',
        `Turn can only be created in Queued state, not ${initialState}.`
      );
    }
    const threadId = requireNonEmptyId(data.threadId, 'History', 'Turn', 'threadId');
    const recordJson = validateTurnRecordInput(data.record, 'Queued');
    return {
      // Audited `control_turns_assign_admission_order` and `control_turns_read_order_insert` run on INSERT.
      permits: [
        { table: 'control_turns', action: 'INSERT' },
        { table: 'control_turns', action: 'UPDATE' },
      ],
      sql: `INSERT OR ABORT INTO control_turns (
              id, thread_id, status, schema_version, revision, record_json
            ) VALUES (?, ?, 'Queued', 1, 1, ?)`,
      params: [key.id, threadId, recordJson],
    };
  },
  verifyCreated: (readTx, key, initialState, data) => {
    const row = TURN_BINDING.loadCurrent(readTx, key);
    if (
      !row ||
      row.status !== initialState ||
      row.revision !== 1 ||
      row.thread_id !== data.threadId ||
      row.admission_order < 1
    ) {
      throw new LifecycleGateError(
        'History',
        'Turn',
        'state_mismatch',
        'Created Turn row failed post-insert verification.'
      );
    }
    return row;
  },
  buildTransitionStatement: (_readTx, key, current, currentState, nextState, patch, edgeId) => {
    const recordJson = validateTurnRecordInput(patch.record, nextState, edgeId);
    return {
      permits: [{ table: 'control_turns', action: 'UPDATE' }],
      sql: `UPDATE OR ABORT control_turns
            SET status = ?, revision = ?, record_json = ?
            WHERE id = ? AND thread_id = ? AND status = ? AND revision = ?`,
      params: [
        nextState,
        current.revision + 1,
        recordJson,
        key.id,
        current.thread_id,
        currentState,
        current.revision,
      ],
    };
  },
  verifyAfterTransition: (readTx, key, before, nextState, _patch, edgeId) => {
    const after = TURN_BINDING.loadCurrent(readTx, key, edgeId);
    if (
      !after ||
      after.status !== nextState ||
      after.revision !== before.revision + 1 ||
      after.thread_id !== before.thread_id ||
      after.admission_order !== before.admission_order
    ) {
      throw new LifecycleGateError(
        'History',
        'Turn',
        'state_mismatch',
        'Turn post-transition verification failed.',
        edgeId
      );
    }
    return after;
  },
  buildFactStatement: (_readTx, key, current, currentState, patch) => {
    if (TERMINAL_TURN_STATES.has(currentState)) {
      throw new LifecycleGateError(
        'History',
        'Turn',
        'terminal_state_immutable',
        `Terminal Turn state ${currentState} is immutable.`
      );
    }
    const recordJson = validateTurnRecordInput(patch.record, currentState);
    return {
      permits: [{ table: 'control_turns', action: 'UPDATE' }],
      sql: `UPDATE OR ABORT control_turns
            SET revision = ?, record_json = ?
            WHERE id = ? AND thread_id = ? AND status = ? AND revision = ?`,
      params: [
        current.revision + 1,
        recordJson,
        key.id,
        current.thread_id,
        currentState,
        current.revision,
      ],
    };
  },
  verifyAfterFact: (readTx, key, before, currentState) => {
    const after = TURN_BINDING.loadCurrent(readTx, key);
    if (
      !after ||
      after.status !== currentState ||
      after.revision !== before.revision + 1 ||
      after.thread_id !== before.thread_id ||
      after.admission_order !== before.admission_order
    ) {
      throw new LifecycleGateError(
        'History',
        'Turn',
        'state_mismatch',
        'Turn post-fact verification failed.'
      );
    }
    return after;
  },
};

function verifyItemCurrentConsistency(
  readTx: StorageReadTx,
  itemId: string,
  edgeId?: LifecycleEdgeId
): StoredItemRow | null {
  const currentRows = readTx.all<StoredItemRow>(
    `SELECT ${SELECT_STORED_ITEM_COLUMNS}
     FROM control_product_entries
     WHERE kind = 'item' AND id = ? AND is_current = 1`,
    itemId
  );
  if (currentRows.length === 0) {
    const anyRow = readTx.get(
      `SELECT 1 FROM control_product_entries WHERE kind = 'item' AND id = ? LIMIT 1`,
      itemId
    );
    if (anyRow !== undefined) {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        'Item history exists without a current head revision.',
        edgeId
      );
    }
    return null;
  }
  if (currentRows.length !== 1) {
    throw new LifecycleGateError(
      'History',
      'Item',
      'state_mismatch',
      'Item has multiple current head revisions.',
      edgeId
    );
  }
  const current = currentRows[0]!;
  const stats = readTx.get<{ readonly maxRev: number; readonly distinctTurns: number }>(
    `SELECT MAX(revision) AS maxRev, COUNT(DISTINCT turn_id) AS distinctTurns
     FROM control_product_entries
     WHERE kind = 'item' AND id = ?`,
    itemId
  );
  if (!stats || stats.maxRev !== current.revision || stats.distinctTurns !== 1) {
    throw new LifecycleGateError(
      'History',
      'Item',
      'state_mismatch',
      'Item current revision disagrees with latest revision or lineage turn_id.',
      edgeId
    );
  }
  decodeItemRowStrict(current, edgeId);
  return current;
}

function verifyItemSuccessorAfterInsert(
  readTx: StorageReadTx,
  before: StoredItemRow,
  expectedState: 'Open' | 'Complete' | 'Incomplete',
  edgeId?: LifecycleEdgeId
): StoredItemRow {
  const after = verifyItemCurrentConsistency(readTx, before.id, edgeId);
  if (
    !after ||
    after.revision !== before.revision + 1 ||
    after.turn_id !== before.turn_id ||
    after.is_current !== 1 ||
    decodeItemRowStrict(after, edgeId) !== expectedState
  ) {
    throw new LifecycleGateError(
      'History',
      'Item',
      'state_mismatch',
      'Item successor row failed post-insert verification.',
      edgeId
    );
  }
  const priorAfter = readTx.get<StoredItemRow>(
    `SELECT ${SELECT_STORED_ITEM_COLUMNS}
     FROM control_product_entries
     WHERE kind = 'item' AND id = ? AND revision = ?`,
    before.id,
    before.revision
  );
  if (
    !priorAfter ||
    priorAfter.is_current !== 0 ||
    priorAfter.turn_id !== before.turn_id ||
    priorAfter.sequence !== before.sequence ||
    priorAfter.content_json !== before.content_json ||
    priorAfter.identity_json !== before.identity_json ||
    priorAfter.read_metadata_json !== before.read_metadata_json
  ) {
    throw new LifecycleGateError(
      'History',
      'Item',
      'state_mismatch',
      'Item prior head was not cleanly demoted with intact history bytes.',
      edgeId
    );
  }
  return after;
}

export const ITEM_BINDING: DeclarativeLifecycleBinding<'Item'> = {
  object: 'Item',
  table: 'control_product_entries',
  scopes: ['workspace', 'core'],
  initialStates: ['Open', 'Complete'],
  mode: 'append-only',
  versionKind: 'revision',
  subjectIdOf: (key) => requireNonEmptyId(key?.id, 'History', 'Item', 'id'),
  hasPriorRecord: (readTx, key) =>
    readTx.get(
      `SELECT 1 FROM control_product_entries WHERE kind = 'item' AND id = ? LIMIT 1`,
      key.id
    ) !== undefined,
  loadCurrent: (readTx, key, edgeId) => verifyItemCurrentConsistency(readTx, key.id, edgeId),
  decodeState: (row, edgeId) => decodeItemRowStrict(row, edgeId),
  decodeVersion: (row) => row.revision,
  guards: { I1: itemMayComplete, I2: startStateOnly },
  buildCreateStatement: (readTx, key, initialState, data) => {
    if (initialState !== 'Open' && initialState !== 'Complete') {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        `Item cannot be created directly in state ${initialState}.`
      );
    }
    const turnId = requireNonEmptyId(data.turnId, 'History', 'Item', 'turnId');
    const encodedStatus =
      initialState === 'Complete'
        ? (data.completeStatus ?? 'completed')
        : (data.openStatus ?? 'in_progress');
    if (initialState === 'Open' && !OPEN_ITEM_STATUSES.has(encodedStatus)) {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        `Invalid Open Item status "${encodedStatus}".`
      );
    }
    const sequence = resolveNextItemSequence(readTx, 'item', turnId, data.sequence, 'Item');
    const { contentJson, identityJson, readMetadataJson } = encodeItemRowJson({
      itemId: key.id,
      turnId,
      targetState: initialState,
      encodedStatus,
      content: data.content,
      identity: data.identity,
      readMetadata: data.readMetadata,
    });
    return {
      // Audited `control_product_read_index_insert` maintains `is_current`, `turn_admission_order`, `item_order`.
      permits: [
        { table: 'control_product_entries', action: 'INSERT' },
        { table: 'control_product_entries', action: 'UPDATE' },
      ],
      sql: `INSERT OR ABORT INTO control_product_entries (
              kind, turn_id, sequence, id, revision, schema_version,
              content_json, identity_json, read_metadata_json
            ) VALUES ('item', ?, ?, ?, 1, 1, ?, ?, ?)`,
      params: [turnId, sequence, key.id, contentJson, identityJson, readMetadataJson],
    };
  },
  verifyCreated: (readTx, key, initialState, data) => {
    const created = verifyItemCurrentConsistency(readTx, key.id);
    if (
      !created ||
      created.revision !== 1 ||
      created.is_current !== 1 ||
      created.turn_id !== data.turnId ||
      decodeItemRowStrict(created) !== initialState
    ) {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        'Created Item row failed post-insert verification.'
      );
    }
    return created;
  },
  buildTransitionStatement: (readTx, key, current, _currentState, nextState, patch, edgeId) => {
    if (nextState !== 'Complete' && nextState !== 'Incomplete') {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        `Unsupported Item target state ${nextState}.`,
        edgeId
      );
    }
    if (patch.turnId !== current.turn_id) {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        'Item successor cannot change its immutable parent turn_id.',
        edgeId
      );
    }
    const encodedStatus =
      nextState === 'Complete'
        ? (patch.completeStatus ?? 'completed')
        : (patch.incompleteStatus ?? 'incomplete');
    if (nextState === 'Incomplete' && !INCOMPLETE_ITEM_STATUSES.has(encodedStatus)) {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        `Invalid Incomplete Item status "${encodedStatus}".`,
        edgeId
      );
    }
    const sequence = resolveNextItemSequence(
      readTx,
      'item',
      current.turn_id,
      patch.sequence,
      'Item',
      edgeId
    );
    const { contentJson, identityJson, readMetadataJson } = encodeItemRowJson({
      itemId: key.id,
      turnId: current.turn_id,
      targetState: nextState,
      encodedStatus,
      content: patch.content,
      identity: patch.identity,
      readMetadata: patch.readMetadata,
      edgeId,
    });
    return {
      permits: [
        { table: 'control_product_entries', action: 'INSERT' },
        { table: 'control_product_entries', action: 'UPDATE' },
      ],
      sql: `INSERT OR ABORT INTO control_product_entries (
              kind, turn_id, sequence, id, revision, schema_version,
              content_json, identity_json, read_metadata_json
            ) VALUES ('item', ?, ?, ?, ?, 1, ?, ?, ?)`,
      params: [
        current.turn_id,
        sequence,
        key.id,
        current.revision + 1,
        contentJson,
        identityJson,
        readMetadataJson,
      ],
    };
  },
  verifyAfterTransition: (readTx, _key, before, nextState, _patch, edgeId) =>
    verifyItemSuccessorAfterInsert(
      readTx,
      before,
      nextState as 'Open' | 'Complete' | 'Incomplete',
      edgeId
    ),
  buildFactStatement: (readTx, key, current, currentState, patch) => {
    if (currentState === 'Complete') {
      throw new LifecycleGateError(
        'History',
        'Item',
        'terminal_state_immutable',
        'Completed Item is immutable and cannot accept further revisions.'
      );
    }
    if (currentState !== 'Open' && currentState !== 'Incomplete') {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        `Unsupported Item state ${currentState} for same-state fact append.`
      );
    }
    if (patch.turnId !== current.turn_id) {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        'Item fact revision cannot change its immutable parent turn_id.'
      );
    }
    const currentContent = parseJsonObject(current.content_json, 'History', 'Item', 'content_json');
    const encodedStatus =
      patch.status ??
      (typeof currentContent.status === 'string'
        ? currentContent.status
        : currentState === 'Open'
          ? 'in_progress'
          : 'incomplete');
    if (decodeItemStatusString(encodedStatus) !== currentState) {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        `Item fact write cannot change lifecycle state (${currentState} -> ${encodedStatus}).`
      );
    }
    const sequence = resolveNextItemSequence(
      readTx,
      'item',
      current.turn_id,
      patch.sequence,
      'Item'
    );
    const { contentJson, identityJson, readMetadataJson } = encodeItemRowJson({
      itemId: key.id,
      turnId: current.turn_id,
      targetState: currentState,
      encodedStatus,
      content: patch.content,
      identity: patch.identity,
      readMetadata: patch.readMetadata,
    });
    return {
      permits: [
        { table: 'control_product_entries', action: 'INSERT' },
        { table: 'control_product_entries', action: 'UPDATE' },
      ],
      sql: `INSERT OR ABORT INTO control_product_entries (
              kind, turn_id, sequence, id, revision, schema_version,
              content_json, identity_json, read_metadata_json
            ) VALUES ('item', ?, ?, ?, ?, 1, ?, ?, ?)`,
      params: [
        current.turn_id,
        sequence,
        key.id,
        current.revision + 1,
        contentJson,
        identityJson,
        readMetadataJson,
      ],
    };
  },
  verifyAfterFact: (readTx, _key, before, currentState) =>
    verifyItemSuccessorAfterInsert(readTx, before, currentState as 'Open' | 'Incomplete'),
};
