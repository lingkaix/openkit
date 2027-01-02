import { Buffer } from 'node:buffer';
import type { TimelineItem } from '@openkit/app-api-schemas';
import { contractsPort, type Item, ItemSchema } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { previewUtf8 } from '../bounded-read-text.js';
import {
  findCapabilityCallByIdInTx,
  readCapabilityAdmissionProofInTx,
} from '../capability/usage-ledger.js';
import { readPermissionDecisionResultInTx } from '../policy/permission-decisions.js';
import { readAuditEventRowV1, readPermissionDecisionRowV1 } from '../policy/retained-records-v1.js';
import { isBuiltInToolServer } from '../runtime/built-in-tool-servers.js';
import { steerRefusalOf } from '../runtime/turn-execution.js';
import { writersOf } from './actor-names.js';
import { readSteerMembers } from './history-items.js';
import {
  StoredTaskSteerDispositionV1ReaderSchema,
  StoredTaskSteerReportV1Schema,
} from './retained-work-items-v1.js';
import { serverCallDecisionId, serverCallItemId } from './server-call-item.js';
import { itemBodyText } from './thread-item-body.js';
import { type ItemPlace, readItemPlace, type TimelineReader } from './thread-timeline-windows.js';

/** Size of a value in the JSON of the response. */
export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/**
 * Presents one Item with the names that the answer still needs for it. The Item gets smaller when both
 * together do not fit into the room. The caller adds the names if it shows the Item.
 */
export function presentNamedItem(
  reader: TimelineReader,
  item: Item,
  budget: number,
  room: number,
  place: Pick<ItemPlace, 'sequence'>
) {
  const present = (bytes: number) => {
    const shown = presentItem(reader, item, bytes, place);
    const newNames = reader.names.missing(writersOf(shown));
    const nameBytes = newNames.reduce((total, name) => total + jsonBytes(name) + 1, 0);
    return { shown, newNames, nameBytes, bytes: jsonBytes(shown) + 1 + nameBytes };
  };
  const first = present(budget);
  return first.bytes > room ? present(room - first.nameBytes) : first;
}

/** Presents one Item: complete when it is small, otherwise the head or tail of its text. */
export function presentItem(
  reader: TimelineReader,
  stored: Item,
  budget: number,
  place: Pick<ItemPlace, 'sequence'> | undefined = readItemPlace(reader, stored.id)
): TimelineItem {
  const item = ItemSchema.parse(stored);
  const base = {
    id: item.id,
    firstPublicationSequence: place?.sequence ?? null,
    turnId: item.turnId,
    type: item.type,
    placement: reader.shape.placement[item.type],
    status: item.status,
    createdAt: item.createdAt,
    completedAt: item.completedAt,
    actor: 'actor' in item ? item.actor : null,
    argumentDigest: argumentDigest(item),
    steer: steerState(reader, item),
    ...policyResult(reader, item),
  };
  const complete = { ...base, detail: { kind: 'complete' as const, value: item } };
  const { previewBytes } = reader.shape.limits;
  const body = itemBodyText(item);
  // A body that is already larger than the preview cannot fit as a complete Item.
  if (
    Buffer.byteLength(body.text) <= previewBytes &&
    jsonBytes(item) <= previewBytes &&
    jsonBytes(complete) <= budget
  ) {
    return complete;
  }

  const text = Buffer.from(body.text);
  for (let size = Math.min(previewBytes, text.byteLength); ; size = Math.floor(size * 0.75)) {
    const preview = previewUtf8(text, body.side, size);
    const result = {
      ...base,
      detail: {
        kind: 'preview' as const,
        text: preview,
        field: body.field,
        sizeBytes: text.byteLength,
        side: body.side,
        truncated: preview !== body.text,
      },
    };
    if (size === 0 || jsonBytes(result) <= budget) return result;
  }
}

/**
 * What Policy decided about a call to a tool server of the team, for a reader of the audit records.
 * Only a call that completed was surely allowed, and only a declined one refused: Policy can also stop
 * a call that it let start, and that later decision is not named by the call. Silence is no permission.
 */
function policyResult(
  { tx, owner, threadId, mayReadAudit }: TimelineReader,
  item: Item
): Pick<TimelineItem, 'policy'> {
  const callId = item.causationId;
  if (
    !mayReadAudit ||
    item.type !== 'tool-call' ||
    (item.status !== 'completed' && item.status !== 'declined') ||
    !callId ||
    item.id !== serverCallItemId(callId) ||
    !item.server ||
    isBuiltInToolServer(item.server) ||
    item.threadId !== threadId ||
    item.owner.kind !== 'workspace' ||
    item.owner.workspaceId !== owner.workspaceId
  )
    return {};

  // Earlier Items can have a first decision but no retained call. A derived ID
  // is only a lookup key. Never use it to replace conflicting admission evidence.
  const firstId = serverCallDecisionId(callId);
  const call = findCapabilityCallByIdInTx(tx, callId);
  const proof = readCapabilityAdmissionProofInTx(tx, callId);
  if (
    call &&
    (call.workspace_id !== owner.workspaceId ||
      call.thread_id !== threadId ||
      call.turn_id !== item.turnId ||
      call.item_id !== item.id ||
      call.family !== 'mcp' ||
      call.operation !== 'tools/call' ||
      call.service_ref !== item.server ||
      call.capability_id !== `mcp.${item.server}.${item.tool}` ||
      call.status !== (item.status === 'completed' ? 'succeeded' : 'denied'))
  )
    return {};

  if (proof.kind === 'missing' && proof.reason !== 'call-not-found' && proof.reason !== 'no-proof')
    return {};
  if (proof.kind === 'baseline') {
    if (
      !call ||
      item.status !== 'completed' ||
      proof.enforcementPoint !== 'worker.tool-call' ||
      proof.policySnapshotId !== call.policy_snapshot_id ||
      !/^sha256:[a-f0-9]{64}$/.test(proof.policySnapshotId) ||
      proof.actor?.kind !== 'agent' ||
      proof.actor.id !== call.agent_id ||
      proof.occurredAt !== call.started_at ||
      readPermissionDecisionResultInTx(tx, owner.workspaceId, firstId) !== null
    )
      return {};
    // Admission predates the visible Item. Check the original execution and
    // resource, including uniqueness of the admission, before showing an allow.
    const admissions = tx.all(
      `SELECT * FROM audit_events WHERE capability_call_id = ? AND action = 'capability.admit' LIMIT 2`,
      callId
    );
    if (admissions.length !== 1) return {};
    const audit = readAuditEventRowV1(admissions[0]);
    if (
      audit.id !== proof.auditEventId ||
      audit.workspaceId !== owner.workspaceId ||
      audit.threadId !== threadId ||
      audit.turnId !== item.turnId ||
      audit.agentId !== call.agent_id ||
      audit.resource !== `capability:${call.capability_id}`
    )
      return {};
    return { policy: { outcome: 'allowed', permissionDecisionId: null, capabilityCallId: callId } };
  }

  const permissionDecisionId = proof.kind === 'decision' ? proof.admissionDecisionId : firstId;
  const row = tx.get(
    `SELECT * FROM permission_decisions WHERE decision_id = ? AND owner_scope = 'workspace' AND workspace_id = ?`,
    permissionDecisionId,
    owner.workspaceId
  );
  if (!row) return {};
  const { result, action, contextSummary } = readPermissionDecisionRowV1(row);
  if (
    action !== 'tool.use' ||
    !contextSummary ||
    typeof contextSummary !== 'object' ||
    !('capabilityCallId' in contextSummary) ||
    contextSummary.capabilityCallId !== callId
  )
    return {};
  const outcome =
    result === 'allow' && item.status === 'completed'
      ? 'allowed'
      : result === 'deny' && item.status === 'declined'
        ? 'denied'
        : null;
  return outcome ? { policy: { outcome, permissionDecisionId, capabilityCallId: callId } } : {};
}

/** Identifies the complete input of a call, so that a reader can tell a retry from another call. */
function argumentDigest(item: Item): string | null {
  const input =
    item.type === 'tool-call' && item.arguments !== null
      ? { type: item.type, server: item.server, tool: item.tool, arguments: item.arguments }
      : item.type === 'command-execution'
        ? { type: item.type, command: item.command, cwd: item.cwd }
        : null;
  if (!input) return null;
  try {
    return `sha256:${sha256Hex(contractsPort.canonicalize(input))}`;
  } catch {
    // Stored text can be valid JSON without a canonical form. No identity is better than a wrong one.
    return null;
  }
}

const STEER_CAUSATION = 'task.steer:';

const STEER_STATES = {
  accepted: 'accepted',
  succeeded: 'accepted',
  refused: 'not-delivered',
  unknown: 'unknown',
} as const;

/**
 * What is known about an instruction that a person sent into a running Turn: the answer that the
 * person got, and the report of the Worker when it came later than that answer. An instruction without
 * an answer is on its way only while somebody still waits for it. Otherwise it was perhaps delivered.
 */
function steerState(reader: TimelineReader, item: Item): TimelineItem['steer'] {
  if (item.type !== 'user-message' || !item.causationId?.startsWith(STEER_CAUSATION)) return null;
  const requestId = item.causationId.slice(STEER_CAUSATION.length);
  if (!requestId || requestId.length > 128) return null;
  const { steerDisposition, steerReport } = readSteerMembers(reader, item.id);
  const answer = StoredTaskSteerDispositionV1ReaderSchema.safeParse(steerDisposition);
  if (!answer.success) {
    const { itemIds, asOf } = reader.itemsOnTheirWay;
    const isOnItsWay =
      item.status === 'in_progress' && (itemIds.includes(item.id) || item.createdAt >= asOf);
    return { requestId, state: isOnItsWay ? 'sending' : 'unknown', reason: null };
  }
  const { disposition, reason } = answer.data;
  const report = StoredTaskSteerReportV1Schema.strip().safeParse(steerReport);
  return {
    requestId,
    state: STEER_STATES[disposition],
    reason,
    ...(report.data?.isLate
      ? {
          lateReport: {
            state: STEER_STATES[report.data.disposition],
            reason:
              report.data.disposition === 'refused'
                ? steerRefusalOf(report.data.reasonCode).code
                : null,
          },
        }
      : {}),
  };
}
