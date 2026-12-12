import { dirname, join } from 'node:path';
import {
  PROTOCOL_VERSION,
  SseEventEnvelopeSchema,
  type Turn,
  writeRetainedV1,
} from '@openkit/protocol';
import type { CaptureCoverageBinding } from '@openkit/worker-protocol';
import type { ControlPendingCommandInput } from '../runtime/pending-requests.js';
import type {
  ControlProductContentMount,
  ControlProductEntry,
  ControlProductMutation,
  ControlProductOwner,
} from './control-store-product-records.js';
import type { ControlTerminalTransition } from './control-store-products.js';
import type { getControlStoreWorkerClient } from './control-store-worker-client.js';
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
