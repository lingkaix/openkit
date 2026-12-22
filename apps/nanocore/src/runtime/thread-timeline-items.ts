import { Buffer } from 'node:buffer';
import type { TimelineItem } from '@openkit/app-api-schemas';
import { contractsPort, type Item, ItemSchema } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { previewUtf8 } from '../bounded-read-text.js';
import { StoredTaskSteerDispositionV1ReaderSchema } from '../storage/retained-work-items-v1.js';
import { itemBodyText } from '../thread-item-body.js';
import {
  type ItemPlace,
  readItemPlace,
  readStoredItemField,
  type TimelineReader,
} from './thread-timeline-windows.js';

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
  };
  const complete = { ...base, detail: { kind: 'complete' as const, value: item } };
  const { previewBytes } = reader.shape.limits;
  if (jsonBytes(item) <= previewBytes && jsonBytes(complete) <= budget) return complete;

  const body = itemBodyText(item);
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

/**
 * What is known about an instruction that a person sent into a running Turn. The Item is open while
 * the instruction is on its way. One that is closed without a recorded result was perhaps delivered.
 */
function steerState(reader: TimelineReader, item: Item): TimelineItem['steer'] {
  if (item.type !== 'user-message' || !item.causationId?.startsWith(STEER_CAUSATION)) return null;
  const requestId = item.causationId.slice(STEER_CAUSATION.length);
  if (!requestId || requestId.length > 128) return null;
  if (item.status === 'in_progress') return { requestId, state: 'sending', reason: null };
  const stored = StoredTaskSteerDispositionV1ReaderSchema.safeParse(
    readStoredItemField(reader, item.id, 'steerDisposition')
  );
  if (!stored.success) return { requestId, state: 'unknown', reason: null };
  const { disposition, reason } = stored.data;
  return { requestId, state: disposition === 'refused' ? 'not-delivered' : disposition, reason };
}
