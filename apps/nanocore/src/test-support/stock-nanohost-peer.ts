import { once } from 'node:events';
import { type ClientHttp2Session, connect, createServer } from 'node:http2';
import { getRequestListener } from '@hono/node-server';
import { compareCodeUnits, type NanoHostCleanupCarriage } from '@openkit/protocol';
import { Hono } from 'hono';
import { expect, vi } from 'vitest';
import type { AuthVariables } from '../auth/middleware.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { readCoreIdleDeleteReceipt } from '../runtime/core-journal-records.js';
import { readExecutionJournalInvocation } from '../runtime/execution-journal.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import {
  createNanoHostSessionDispatch,
  type NanoHostSessionDispatch,
  type NanoHostSessionEffectRequest,
  registerNanoHostSessionEffectRoutes,
  registerNanoHostSessionSemanticRoutes,
} from '../runtime/nanohost-session-dispatch.js';
import {
  getWorkerStorageBindingForSandbox,
  type WorkerStorageBinding,
} from '../runtime/worker-storage-binding-records.js';
import { commandInputHash } from '../storage/control-store-input.js';
import type { CoreDb } from '../storage/db.js';
import {
  currentAdmittedTestNanoHostStorage,
  readAdmittedTestNanoHost,
} from './admitted-nanohost.js';
import { testNanoHostReadiness } from './nanohost-readiness.js';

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

/** Models a current Host reading a detached writer at the original generation. */
export function stockReleasedWriterInspection(
  request: NanoHostSessionEffectRequest,
  binding: WorkerStorageBinding
) {
  expect(request.kind).toBe('storage.inspect');
  expect(request.input).toEqual({
    storageRef: binding.storageRef,
    attachmentGeneration: binding.attachmentGeneration,
  });
  return {
    requestId: request.requestId,
    storageRef: binding.storageRef,
    scopeDigest: binding.scopeDigest,
    layoutDigest: binding.layoutDigest,
    state: 'available',
    attachment: null,
    capacity: { availableBytes: 100, totalBytes: 200 },
    // NanoHost reports the stored association, including targets inactive in the current image.
    targets: binding.targets.map(({ target, volumeRef, initialized }) => ({
      target,
      volumeRef,
      initialized,
    })),
  };
}

type StockReply = { readonly status: number; readonly body: string };

/** Posts one stock fixture request on its authenticated native connection. */
export async function postStockNanoHost(
  client: ClientHttp2Session | undefined,
  path: string,
  body: Readonly<Record<string, unknown>>,
  requestHeaders?: Readonly<Record<string, string>>
): Promise<StockReply> {
  if (!client) throw new Error('Stock NanoHost peer has no H2 connection.');
  const stream = client.request({
    ':method': 'POST',
    ':path': path,
    'content-type': 'application/json',
    ...requestHeaders,
  });
  const response = once(stream, 'response');
  stream.end(JSON.stringify(body));
  const [headers] = await response;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return { status: Number(headers[':status']), body: Buffer.concat(chunks).toString() };
}

type StockStopObserver = Pick<
  NanoHostCleanupCarriage['target'],
  'targetId' | 'identityId' | 'deploymentId' | 'connectionGeneration' | 'physicalEpoch'
>;

/** Gives the modeled Host one real authenticated HTTP/2 connection to the normal Stop receiver. */
export async function withStockNanoHostStopPeer<T>(
  coreDb: CoreDb,
  observer: StockStopObserver,
  use: (
    dispatch: NanoHostSessionDispatch,
    client: ClientHttp2Session,
    reconnect: (successor: StockStopObserver) => Promise<ClientHttp2Session>
  ) => Promise<T>,
  harness?: Pick<
    Parameters<typeof registerNanoHostSessionSemanticRoutes>[0],
    | 'harnessCommandDispatched'
    | 'harnessCommandDeliveryFailed'
    | 'harnessResultSettled'
    | 'nativeHarnessLifecycle'
    | 'releaseIdentity'
  > & {
    readonly sandboxId?: string;
    readonly liveMounts: readonly string[];
    readonly slotCount: number;
  }
): Promise<T> {
  const sessionAuthority = createNanoHostTransportSessionAuthority();
  const nativeStorage = currentAdmittedTestNanoHostStorage(coreDb);
  if (!nativeStorage) throw new Error('The fixture has no admitted NanoHost storage.');
  const dispatch = createNanoHostSessionDispatch({
    coreDb,
    nativeStorage: { state: 'ready', value: nativeStorage },
    sessionAuthority,
  });
  const app = new Hono<{ Variables: AuthVariables }>();
  registerNanoHostSessionEffectRoutes({ app, dispatch });
  if (harness) {
    registerNanoHostSessionSemanticRoutes({
      app,
      coreDb,
      dispatch,
      nativeStorage: { state: 'ready', value: nativeStorage },
      nanoHostConfig: observer,
      ...harness,
    });
  }
  const listener = getRequestListener(app.fetch);
  let currentObserver = observer;
  let physical = Promise.withResolvers<object>();
  const server = createServer((incoming, response) => {
    const connection = readNanoHostPhysicalConnectionContext(incoming);
    if (incoming.url === '/' && connection) {
      sessionAuthority.admit({
        identityId: currentObserver.identityId,
        connectionGeneration: currentObserver.connectionGeneration,
        physicalConnection: connection,
      });
      physical.resolve(connection);
      response.writeHead(204).end();
    } else {
      void listener(incoming, response);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture address.');
  const clients: ClientHttp2Session[] = [];
  const connectPeer = async (next: StockStopObserver, predecessor?: StockStopObserver) => {
    currentObserver = next;
    physical = Promise.withResolvers<object>();
    const client = connect(`http://127.0.0.1:${address.port}`);
    clients.push(client);
    expect((await postStockNanoHost(client, '/', {})).status).toBe(204);
    const connection = await physical.promise;
    if (predecessor) {
      sessionAuthority.fencePredecessor(predecessor.identityId, predecessor.connectionGeneration);
    }
    const sequence = readAdmittedTestNanoHost(coreDb, (sqlite) =>
      sqlite
        .prepare(`SELECT MAX(json_extract(intent_json, '$.hostSequence')) FROM lifecycle_original_commits
          WHERE object_name='Host' AND edge_id='H2'
            AND json_extract(intent_json, '$.targetId')=?
            AND json_extract(intent_json, '$.physicalEpoch')=?`)
        .pluck()
        .get(next.targetId, next.physicalEpoch)
    ) as number | null;
    await dispatch.readiness!(
      connection,
      Buffer.from(
        JSON.stringify({
          physicalEpoch: next.physicalEpoch,
          receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
          freshEmpty: !harness?.sandboxId && !harness?.liveMounts.length,
          predecessorFenced: true,
          ready: true,
          deleteRepeat: true,
          hostSequence: Math.max(next.connectionGeneration, (sequence ?? 0) + 1),
          liveSandboxes: harness?.sandboxId ? [harness.sandboxId] : [],
          liveMounts: harness?.liveMounts ?? [],
          ...(harness ? { slotCount: harness.slotCount } : {}),
        })
      ),
      { ...next, nativeStorage, coreDb }
    );
    return client;
  };
  try {
    const client = await connectPeer(observer);
    return await use(dispatch, client, (successor) => connectPeer(successor, currentObserver));
  } finally {
    for (const client of clients) client.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
}

/**
 * Takes a modeled Delete reply through the actual receiver only for a server idle occurrence.
 * The fixture retains the original peer and its injected faults, including result loss.
 */
export function withStockIdleDeleteReception(
  coreDb: CoreDb,
  peer: NanoHostSessionDispatch
): NanoHostSessionDispatch {
  return {
    ...peer,
    async effect(requestOrConnection: object, carried?: NanoHostSessionEffectRequest) {
      const request = carried ?? (requestOrConnection as NanoHostSessionEffectRequest);
      const outcome = await (carried
        ? peer.effect(requestOrConnection, carried)
        : peer.effect(request));
      if (
        request.kind !== 'sandbox.delete' ||
        !request.requestId ||
        !outcome ||
        typeof outcome !== 'object'
      )
        return outcome;
      const execution = {
        owner: { kind: 'server' as const },
        executionId: `idle-cleanup:${request.requestId}`,
      };
      if (
        !coreDb.sqlite
          .prepare('SELECT 1 FROM control_executions WHERE id = ?')
          .get(execution.executionId)
      )
        return outcome;
      const original = readExecutionJournalInvocation(coreDb, {
        execution,
        stepId: `effect:${request.requestId}`,
      });
      if (readCoreIdleDeleteReceipt(coreDb, original)) return outcome;
      const target = readAdmittedTestNanoHost(coreDb, (sqlite) =>
        getNanoHostRuntimeTarget({ sqlite }, original.control.target!.targetId)
      );
      if (!target?.physicalEpoch)
        throw new Error('The fixture has no matching idle Delete observer.');
      const requestId = request.requestId;
      const physicalEpoch = target.physicalEpoch;
      return withStockNanoHostStopPeer(
        coreDb,
        { ...target, physicalEpoch },
        async (dispatch, client) => {
          // The modeled peer already took the effect. Recover its exact result without another poll.
          const result = dispatch.expectResultOnly!([
            { kind: 'sandbox.delete', requestId, originPhysicalEpoch: physicalEpoch },
          ]);
          void result.catch(() => undefined);
          const path = '/api/nanohost/transport/effects/sandbox.delete';
          expect(
            (
              await postStockNanoHost(client, `${path}/result`, {
                requestId,
                ...outcome,
              })
            ).status
          ).toBe(204);
          return (await result).result;
        }
      );
    },
  };
}

/**
 * Models a Host that keeps the Volume across an idle whole Stop: the idle Delete reply reports the
 * detached writer, and the later retirement `storage.inspect` travels through the actual receiver.
 */
export function createStockDetachedWriterHost(coreDb: CoreDb) {
  const detachedWriters = new Map<string, WorkerStorageBinding>();
  return {
    deleted(request: NanoHostSessionEffectRequest, physicalEpoch: string) {
      const proof = stockExactStopProof(request.input, physicalEpoch);
      const incarnationId = request.input.incarnationId;
      if (!request.idleDeleteReceiptRequired || typeof incarnationId !== 'string') return proof;
      const writer = readAdmittedTestNanoHost(coreDb, (sqlite) => {
        const sandboxBindingRef = sqlite
          .prepare(
            'SELECT sandbox_binding_ref FROM sandbox_runtime_records WHERE sandbox_runtime_id=?'
          )
          .pluck()
          .get(incarnationId);
        return typeof sandboxBindingRef === 'string'
          ? getWorkerStorageBindingForSandbox({ sqlite }, { sandboxBindingRef })
          : undefined;
      });
      if (!writer) return proof;
      detachedWriters.set(incarnationId, writer);
      return {
        ...proof,
        writerObservation: {
          state: 'detached',
          storageRef: writer.storageRef,
          scopeDigest: writer.scopeDigest,
          attachmentGeneration: writer.attachmentGeneration,
        },
      } as const;
    },
    async inspect(request: NanoHostSessionEffectRequest) {
      const inspection = request.retirementInspection;
      const binding = inspection && detachedWriters.get(inspection.incarnationId);
      if (!inspection || !binding)
        throw new Error('The Host has no detached writer for this inspection.');
      return withStockNanoHostStopPeer(coreDb, inspection.target, async (dispatch, connection) => {
        const controller = new AbortController();
        const result = dispatch.effect({ ...request, signal: controller.signal });
        void result.catch(() => undefined);
        const path = '/api/nanohost/transport/effects/storage.inspect';
        try {
          await vi.waitFor(async () => {
            const poll = await postStockNanoHost(connection, path, {});
            expect(poll.status, poll.body).toBe(200);
            expect(JSON.parse(poll.body)).toMatchObject({
              requestId: request.requestId,
              ...request.input,
            });
          });
          const reply = await postStockNanoHost(
            connection,
            `${path}/result`,
            stockReleasedWriterInspection(request, binding)
          );
          expect(reply.status, reply.body).toBe(204);
          return await result;
        } finally {
          controller.abort();
          await result.catch(() => undefined);
        }
      });
    },
  };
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
        ...testNanoHostReadiness(input.physicalEpoch, input.generation(), storeInstanceId),
        deleteRepeat: true,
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
