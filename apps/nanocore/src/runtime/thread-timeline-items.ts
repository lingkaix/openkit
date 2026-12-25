import { Buffer } from 'node:buffer';
import type { TimelineItem } from '@openkit/app-api-schemas';
import { contractsPort, type Item, ItemSchema } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { previewUtf8 } from '../bounded-read-text.js';
import { readPermissionDecisionResultInTx } from '../policy/policy-storage.js';
import {
  StoredTaskSteerDispositionV1ReaderSchema,
  StoredTaskSteerReportV1Schema,
} from '../storage/retained-work-items-v1.js';
import { itemBodyText } from '../thread-item-body.js';
import { readSteerMembers } from './history-items.js';
import { serverCallDecisionId, serverCallItemId } from './server-call-item.js';
import { type ItemPlace, readItemPlace, type TimelineReader } from './thread-timeline-windows.js';
import { steerRefusalOf } from './turn-execution.js';

/** Size of a value in the JSON of the response. */
export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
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
  { tx, owner, mayReadAudit }: TimelineReader,
  item: Item
): Pick<TimelineItem, 'policy'> {
  const callId = item.causationId;
  if (!mayReadAudit || item.type !== 'tool-call' || !callId || item.id !== serverCallItemId(callId))
    return {};
  const permissionDecisionId = serverCallDecisionId(callId);
  const result = readPermissionDecisionResultInTx(tx, owner.workspaceId, permissionDecisionId);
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
