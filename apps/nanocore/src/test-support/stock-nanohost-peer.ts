import { once } from 'node:events';
import type { ClientHttp2Session } from 'node:http2';
import { compareCodeUnits } from '@openkit/protocol';
import { commandInputHash } from '../storage/control-store-input.js';

/** Common fixture readiness identity for one uninterrupted Host store. */
export const TEST_CREATE_RECEIPT_STORE_ID = 'b'.repeat(64);

export const TEST_NANOHOST_PHYSICAL_EPOCH = 'hepoch_019af584-0000-7abc-8123-456789abcdef';

/** Projects the real compact result for an admitted Create in a stock fixture. */
export function stockCreateReceipt(
  command: Readonly<Record<string, unknown>>,
  physicalEpoch: string
) {
  const storage = command.storage as {
    readonly targets: readonly { readonly target: string; readonly volumeRef: string }[];
  };
  const observed = {
    sandboxId: command.sandboxId,
    state: 'created',
    storage: {
      ...storage,
      targets: storage.targets
        .map((target) => ({ ...target, initialized: true }))
        .sort((left, right) => compareCodeUnits(left.target, right.target)),
    },
  };
  const outcomeDigest = commandInputHash(observed);
  return {
    disposition: { kind: 'created', outcomeDigest } as const,
    live: { state: 'created', outcomeDigest } as const,
    consumer: { state: 'created', outcomeDigest, receiptPhysicalEpoch: physicalEpoch } as const,
  };
}

/** Supplies the original same-Epoch stop proof to a fixture's result consumer. */
export function stockExactStopProof(
  command: Readonly<Record<string, unknown>>,
  physicalEpoch: string
) {
  return {
    incarnationId: command.incarnationId,
    observingPhysicalEpoch: physicalEpoch,
    originPhysicalEpoch: physicalEpoch,
    proofKind: 'exact',
    sandboxId: command.sandboxId,
    state: 'deleted',
  } as const;
}

type StockReply = { readonly status: number; readonly body: string };

/** Posts one stock fixture request on its authenticated native connection. */
export async function postStockNanoHost(
  client: ClientHttp2Session | undefined,
  path: string,
  body: Readonly<Record<string, unknown>>
): Promise<StockReply> {
  if (!client) throw new Error('Stock NanoHost peer has no H2 connection.');
  const stream = client.request({
    ':method': 'POST',
    ':path': path,
    'content-type': 'application/json',
  });
  const response = once(stream, 'response');
  stream.end(JSON.stringify(body));
  const [headers] = await response;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return { status: Number(headers[':status']), body: Buffer.concat(chunks).toString() };
}

/** In-memory revision 3 peer. All transport decisions travel through the caller's real H2 post. */
export function createStockNanoHostPeer(input: {
  readonly identityId: string;
  readonly deploymentId: string;
  readonly physicalEpoch: string;
  readonly storeId?: string;
  readonly generation: () => number;
  readonly post: (path: string, body: Readonly<Record<string, unknown>>) => Promise<StockReply>;
}) {
  const prefix = '/api/nanohost/transport';
  const storeInstanceId = input.storeId ?? TEST_CREATE_RECEIPT_STORE_ID;
  const retained = new Map<
    string,
    {
      schemaVersion: 1;
      requestId: string;
      operation: 'sandbox.create';
      attemptId: string;
      identityId: string;
      deploymentId: string;
      originPhysicalEpoch: string;
      sandboxId: string;
      storageRef: string;
      attachmentGeneration: number;
      outcome: ReturnType<typeof stockCreateReceipt>['disposition'];
      extensions: Record<string, never>;
    }
  >();
  const retired = new Set<string>();
  let providerCreateCalls = 0;
  let cursor = 0;
  return {
    /** Carries the exact authenticated store and physical Epoch on readiness. */
    ready: () =>
      input.post(`${prefix}/session/readiness`, {
        physicalEpoch: input.physicalEpoch,
        receiptStoreId: storeInstanceId,
      }),

    /** Polls Create, settles outside before reply, and optionally drops only the reply. */
    async create({ dropResult = false }: { dropResult?: boolean } = {}) {
      const response = await input.post(`${prefix}/effects/sandbox.create`, {});
      if (response.status !== 200) return response;
      const command = JSON.parse(response.body) as Readonly<Record<string, unknown>>;
      const requestId = String(command.requestId);
      const attemptId = String(command.leaseId);
      const storage = command.storage as { storageRef: string; attachmentGeneration: number };
      if (retired.has(requestId)) throw new Error('Stock peer refuses a retired Create.');
      const receipt = stockCreateReceipt(command, input.physicalEpoch);
      if (!retained.has(requestId)) {
        providerCreateCalls += 1;
        retained.set(requestId, {
          schemaVersion: 1,
          requestId,
          operation: 'sandbox.create',
          attemptId,
          identityId: input.identityId,
          deploymentId: input.deploymentId,
          originPhysicalEpoch: input.physicalEpoch,
          sandboxId: String(command.sandboxId),
          storageRef: storage.storageRef,
          attachmentGeneration: storage.attachmentGeneration,
          outcome: receipt.disposition,
          extensions: {},
        });
      } else if (
        retained.get(requestId)?.outcome.outcomeDigest !== receipt.disposition.outcomeDigest
      ) {
        throw new Error('Stock peer refuses conflicting Create lineage.');
      }
      return dropResult
        ? response
        : input.post(`${prefix}/effects/sandbox.create/result`, {
            requestId,
            ...receipt.live,
          });
    },

    /** Applies bounded acknowledgements first, then answers the current exact lookup batch. */
    async exchangeReceipts() {
      const ordered = [...retained.values()].sort((a, b) =>
        compareCodeUnits(a.requestId, b.requestId)
      );
      const page = ordered.slice(cursor, cursor + 64);
      cursor = cursor + page.length < ordered.length ? cursor + page.length : 0;
      const response = await input.post(`${prefix}/receipts/poll`, {
        schemaVersion: 1,
        retained: page.map(({ requestId, attemptId }) => ({ requestId, attemptId })),
      });
      if (response.status !== 200) return response;
      const poll = JSON.parse(response.body) as { queries: string[]; ackRequestIds: string[] };
      for (const key of poll.ackRequestIds) {
        if (retained.delete(key)) retired.add(key);
      }
      if (!poll.queries.length) return response;
      return input.post(`${prefix}/receipts/report`, {
        schemaVersion: 1,
        storeInstanceId,
        currentPhysicalEpoch: input.physicalEpoch,
        lastReadinessGeneration: input.generation(),
        reports: poll.queries.map((requestId) => ({
          requestId,
          status: retained.has(requestId)
            ? 'settled'
            : retired.has(requestId)
              ? 'retired'
              : 'absent',
          record: retained.get(requestId) ?? null,
        })),
      });
    },

    /** Counts the physical Create entry, independent of delivery and report counts. */
    providerCreateCalls: () => providerCreateCalls,
  };
}
