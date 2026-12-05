import { type Item, readRetainedV1 } from '@openkit/protocol';
import { StoredServerEventV1Schema } from './retained-server-work-v1.js';
import { StoredEventV1Schema } from './retained-work-events-v1.js';
import { StoredItemV1Schema } from './retained-work-items-v1.js';

function readEvent(value: unknown) {
  return readRetainedV1(value, () =>
    value && typeof value === 'object' && 'workspaceId' in value
      ? StoredEventV1Schema.parse(value)
      : StoredServerEventV1Schema.parse(value)
  );
}

/** A recorded failure is an explicit status, nonzero exit, or tool error; absence is never a failure. */
export function isRecordedItemFailure(item: Item): boolean {
  return (
    item.status === 'failed' ||
    (item.type === 'command-execution' && item.exitCode !== null && item.exitCode !== 0) ||
    (item.type === 'tool-call' && Boolean(item.error))
  );
}

/** Derived seek facts only; every selected body still uses its original verified descriptor. */
export function prepareControlReadMetadata(kind: 'item' | 'event', value: unknown): string {
  if (
    value &&
    typeof value === 'object' &&
    'requiredFeatures' in value &&
    (!Array.isArray(value.requiredFeatures) || value.requiredFeatures.length > 0)
  )
    throw new TypeError('Unsupported retained product read features.');
  if (kind === 'event') {
    const event = readEvent(value);
    return JSON.stringify({ timestamp: event.timestamp });
  }
  const item = readRetainedV1(value, StoredItemV1Schema.parse);
  return JSON.stringify({
    status: item.status,
    failed: isRecordedItemFailure(item),
    createdAt: item.createdAt,
    completedAt: item.completedAt,
    ...(item.type === 'user-message' && item.steerDisposition
      ? { steerDisposition: item.steerDisposition }
      : {}),
    requestId:
      'approvalRequestId' in item
        ? item.approvalRequestId
        : 'userInputRequestId' in item
          ? item.userInputRequestId
          : null,
  });
}
