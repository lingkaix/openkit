import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  type ItemSchema,
  PROTOCOL_VERSION,
  responsibleUserIdForActor,
  SseEventEnvelopeSchema,
  type Turn,
  WorkOwnerSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import type { CaptureCoverageBinding } from '@openkit/worker-protocol';
import type { z } from 'zod';
import type { ControlPendingCommandInput } from '../runtime/pending-requests.js';
import { assertImmutableItemAttribution, ControlItemAppendError } from './control-store-input.js';
import type {
  ControlProductContentMount,
  ControlProductEntry,
  ControlProductMutation,
  ControlProductOwner,
} from './control-store-product-records.js';
import type { ControlItemAppend, ControlTerminalTransition } from './control-store-products.js';
import type { getControlStoreWorkerClient } from './control-store-worker-client.js';
import { StoredTurnSnapshotV1Schema } from './retained-work-events-v1.js';
import { StoredItemPayloadV1Schema } from './retained-work-items-v1.js';
import type { StoredTurnV1Schema } from './retained-work-metadata-v1.js';
import { serverWorkUnavailable } from './server-work-command.js';

/** Publishes a born-terminal Turn and returns its acknowledged original event. */
export async function publishNativeTerminalTurn(
  dataRoot: string,
  client: Pick<ReturnType<typeof getControlStoreWorkerClient>, 'open' | 'terminal'>,
  prepareRetainedProductJson: (
    mount: ControlProductContentMount,
    owner: ControlProductOwner,
    stagingRoot: string,
    value: unknown
  ) => Promise<Pick<ControlProductEntry, 'content' | 'publication'>>,
  scope: {
    readonly path: string;
    readonly owner: ControlProductOwner;
    readonly contentMount: ControlProductContentMount;
  },
  turn: Turn,
  captureCoverage: CaptureCoverageBinding,
  products: ControlProductMutation[],
  entries: ControlProductEntry[],
  pending: readonly ControlPendingCommandInput[],
  artifactReceipt?: ControlTerminalTransition['artifactReceipt']
) {
  if (scope.owner.kind === 'server') throw serverWorkUnavailable();
  const event = SseEventEnvelopeSchema.parse({
    protocolVersion: PROTOCOL_VERSION,
    workspaceId: scope.owner.workspaceId,
    threadId: turn.threadId,
    turnId: turn.id,
    requestId: null,
    timestamp: turn.completedAt,
    sequence: 1,
    event: 'turn.completed',
    data: {
      type: 'turn-completed',
      stopReason:
        turn.status === 'completed' ? 'completed' : turn.status === 'failed' ? 'error' : 'aborted',
      turn,
    },
  });
  entries.push({
    kind: 'event',
    turnId: turn.id,
    sequence: 1,
    expectedRevision: 0,
    ...(await prepareRetainedProductJson(
      scope.contentMount,
      scope.owner,
      join(dirname(dirname(scope.contentMount.root)), 'runtime', 'staging'),
      writeRetainedV1(event)
    )),
  });
  const database = `workspace:${scope.path}`;
  await client.open({
    database,
    path: scope.path,
    dataRoot,
    create: false,
    initialize: 'workspace',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
  await client.terminal(database, {
    owner: scope.owner,
    turn: {
      kind: 'turn',
      expectedRevision: 0,
      record: writeRetainedV1({ ...turn, items: [], captureCoverage }),
    },
    products,
    entries,
    pending: [...pending],
    ...(artifactReceipt && { artifactReceipt }),
    reap: { reason: turn.status, inferredBy: 'native-terminal-creation' },
    evidence: [],
    evidenceContent: [],
    command: null,
    execution: null,
  });
  return event;
}

const terminalFillableFields = new Set([
  'error',
  'completedAt',
  'durationMs',
  'agentId',
  'agentProfileId',
  'triggerSource',
  'configVersion',
]);

/** Keeps the existing sealed outcome mapping, including bounded successful stopping conditions. */
function terminalStopReasonMatches(reason: unknown, status: unknown): boolean {
  if (status === 'completed')
    return ['completed', 'length', 'budget_exhausted'].includes(String(reason));
  if (status === 'failed') return reason === 'error';
  return (status === 'cancelled' || status === 'interrupted') && reason === 'aborted';
}

/** A sealed snapshot remains immutable when an absent field is later filled in canonical metadata. */
function terminalSnapshotFieldMatches(
  field: string,
  actual: unknown,
  expected: unknown,
  sealedTurn: Record<string, unknown> | undefined
): boolean {
  return (
    isDeepStrictEqual(actual, expected) ||
    (sealedTurn !== undefined && terminalFillableFields.has(field) && actual == null)
  );
}

/** Shares original Item identity, human attribution and post-terminal rules between native and in-memory Stores. */
export function checkControlItemAppend(
  item: z.infer<typeof ItemSchema>,
  turn: Pick<
    z.infer<typeof StoredTurnV1Schema>,
    'id' | 'status' | 'threadId' | 'triggerActor' | 'owner'
  >,
  previous: z.infer<typeof ItemSchema> | undefined,
  stored: readonly z.infer<typeof ItemSchema>[],
  category?: ControlItemAppend['category']
): boolean {
  if (
    !isDeepStrictEqual(item.owner, turn.owner) ||
    item.threadId !== turn.threadId ||
    item.turnId !== turn.id
  )
    throw new ControlItemAppendError(`Item has invalid turn lineage: ${item.id}`);
  const sealed = !['pending', 'running'].includes(turn.status);
  if (
    item.type === 'user-input-request' &&
    item.responsibleUserId !== responsibleUserIdForActor(turn.triggerActor)
  )
    throw new ControlItemAppendError(`User-input request has invalid responsible user: ${item.id}`);
  if (item.type === 'user-input-response') {
    const request = stored.find(
      (value) =>
        value.type === 'user-input-request' && value.userInputRequestId === item.userInputRequestId
    );
    if (request?.type === 'user-input-request' && request.responsibleUserId !== item.actor.id)
      throw new ControlItemAppendError(
        `User-input response has invalid responsible user: ${item.id}`
      );
  }
  if (sealed && previous && isDeepStrictEqual(previous, item)) return true;
  if (
    sealed &&
    (previous ||
      !(
        category === 'already-decided-publication' ||
        (category === 'display-projection-refresh' && item.type === 'status')
      ))
  )
    throw new ControlItemAppendError(
      previous
        ? `Turn ${item.turnId} is terminal and the publication conflicts with the already-decided record.`
        : `Turn ${item.turnId} is terminal and does not admit this write.`
    );
  if (previous) {
    if (
      !isDeepStrictEqual(previous.owner, item.owner) ||
      previous.threadId !== item.threadId ||
      previous.turnId !== item.turnId ||
      previous.type !== item.type ||
      previous.createdAt !== item.createdAt
    )
      throw new ControlItemAppendError(`Item immutable identity cannot change: ${item.id}`);
    try {
      assertImmutableItemAttribution(previous, item);
    } catch (cause) {
      throw new ControlItemAppendError(`Item attribution cannot change: ${item.id}.`, { cause });
    }
  }
  return false;
}

type EventTurn = Pick<
  z.infer<typeof StoredTurnV1Schema>,
  'id' | 'owner' | 'threadId' | 'status' | 'error'
>;

/**
 * Returns whether an event payload is the sealed Turn's missing terminal publication.
 *
 * @param turn Sealed Turn.
 * @param event Candidate event input.
 * @returns True when the event publishes that Turn's sealed outcome, not merely names it.
 */
export function eventAgreesWithSealedTurnOutcome(
  turn: EventTurn,
  event: Pick<z.infer<typeof SseEventEnvelopeSchema>, 'data'>
): boolean {
  const data = event.data as {
    type?: unknown;
    stopReason?: unknown;
    turn?: {
      id?: unknown;
      owner?: unknown;
      threadId?: unknown;
      status?: unknown;
      error?: unknown;
    };
  };
  if (data.type !== 'turn-completed' && data.type !== 'turn-updated') {
    return false;
  }
  const carried = data.turn;
  if (!carried || typeof carried !== 'object') {
    return false;
  }
  const owner = WorkOwnerSchema.safeParse(carried.owner);
  if (
    !owner.success ||
    !isDeepStrictEqual(owner.data, turn.owner) ||
    carried.id !== turn.id ||
    carried.threadId !== turn.threadId ||
    carried.status !== turn.status
  ) {
    return false;
  }
  if (
    carried.error !== undefined &&
    !isDeepStrictEqual(carried.error ?? null, turn.error ?? null)
  ) {
    return false;
  }
  if (data.stopReason !== undefined && !terminalStopReasonMatches(data.stopReason, turn.status)) {
    return false;
  }
  return true;
}

/**
 * Returns whether an event payload names this Turn but disagrees with its decided outcome.
 *
 * @param turn Sealed Turn.
 * @param event Candidate event input.
 * @returns True when the event identifies this Turn and contradicts its sealed status, error, or stopReason.
 */
export function eventConflictsWithSealedTurnOutcome(
  turn: EventTurn,
  event: Pick<z.infer<typeof SseEventEnvelopeSchema>, 'data'>
): boolean {
  const data = event.data as {
    stopReason?: unknown;
    turn?: { id?: unknown; status?: unknown; error?: unknown };
  };
  const carried = data.turn;
  if (!carried || typeof carried !== 'object' || carried.id !== turn.id) {
    return false;
  }
  if (carried.status !== undefined && carried.status !== turn.status) {
    return true;
  }
  if (
    carried.error !== undefined &&
    !isDeepStrictEqual(carried.error ?? null, turn.error ?? null)
  ) {
    return true;
  }
  if (data.stopReason !== undefined && !terminalStopReasonMatches(data.stopReason, turn.status)) {
    return true;
  }
  return false;
}

/**
 * The terminal tuple's snapshot proof: its completion snapshot names exactly the terminal record.
 * A sealed record may still fill only its fillable fields that the snapshot leaves empty.
 *
 * @param snapshot Turn carried by the completion event.
 * @param record Terminal Turn record of the same tuple.
 * @param sealedTurn The retained record when the Turn was already sealed.
 */
export function terminalSnapshotMatchesRecord(
  snapshot: Record<string, unknown>,
  record: Record<string, unknown>,
  sealedTurn: Record<string, unknown> | undefined
): boolean {
  // Transcript snapshots deliberately omit capture declarations; use that family's existing projection.
  const snapshotMetadata = StoredTurnSnapshotV1Schema.parse({ ...snapshot, items: [] });
  const terminalMetadata = StoredTurnSnapshotV1Schema.parse({ ...record, items: [] });
  return Object.keys({ ...snapshotMetadata, ...terminalMetadata }).every((field) =>
    terminalSnapshotFieldMatches(
      field,
      snapshotMetadata[field as keyof typeof snapshotMetadata],
      terminalMetadata[field as keyof typeof terminalMetadata],
      sealedTurn
    )
  );
}

/**
 * The terminal tuple's Item proof: the completion snapshot carries the public Item payload.
 * The retained row's private disposition stays a CAS dependency, not part of this comparison.
 */
export function terminalSnapshotItemMatches(payload: unknown, snapshotItem: unknown): boolean {
  return isDeepStrictEqual(
    StoredItemPayloadV1Schema.parse(payload),
    StoredItemPayloadV1Schema.parse(snapshotItem)
  );
}

/**
 * The terminal tuple's completion-envelope rule: a terminal event names its tuple's terminal Turn
 * and carries that Turn's status, error and completion time, and a completion's stop reason maps
 * to that status. A sealed record may still fill a fillable field that the event leaves empty.
 *
 * @param data Decoded payload of one terminal event.
 * @param turnId Turn that the event entry is addressed to.
 * @param terminal Terminal Turn record of the same tuple, absent when the post carries none.
 * @param sealedTurn The retained record when the Turn was already sealed.
 */
export function terminalEventMatchesTerminal(
  data: object & { readonly type: string },
  turnId: string,
  terminal: Record<string, unknown> | undefined,
  sealedTurn: Record<string, unknown> | undefined
): boolean {
  if (!terminal || terminal.id !== turnId || !('turn' in data)) return false;
  const turn = data.turn as { status?: unknown; error?: unknown; completedAt?: unknown };
  return (
    turn.status === terminal.status &&
    terminalSnapshotFieldMatches('error', turn.error, terminal.error, sealedTurn) &&
    terminalSnapshotFieldMatches(
      'completedAt',
      turn.completedAt,
      terminal.completedAt,
      sealedTurn
    ) &&
    (data.type !== 'turn-completed' ||
      terminalStopReasonMatches((data as { stopReason?: unknown }).stopReason, terminal.status))
  );
}

let terminalProofOwners:
  | {
      task: typeof import('../runtime/task-terminal-fact.js');
      observations: typeof import('./work-observations.js');
    }
  | undefined;

/** Loads the History terminal proof owners once for Store boot proofs without importing worker writers. */
export async function loadControlTerminalProofOwners(): Promise<
  NonNullable<typeof terminalProofOwners>
> {
  if (!terminalProofOwners) {
    const [task, observations] = await Promise.all([
      import('../runtime/task-terminal-fact.js'),
      import('./work-observations.js'),
    ]);
    terminalProofOwners = { task, observations };
  }
  return terminalProofOwners;
}
