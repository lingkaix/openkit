import { once } from 'node:events';
import { type ClientHttp2Session, connect, createServer } from 'node:http2';
import { getRequestListener } from '@hono/node-server';
import { compareCodeUnits, type NanoHostCleanupCarriage } from '@openkit/protocol';
import type {
  HostDesiredObject,
  HostDesiredSet,
  HostObjectInventory,
  HostObjectStatus,
  HostSandboxObjectSpec,
} from '@openkit/worker-protocol';
import { Hono } from 'hono';
import { expect, vi } from 'vitest';
import type { AuthVariables } from '../auth/middleware.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { publishCoreJournal } from '../runtime/core-journal-owner.js';
import { readCoreIdleDeleteReceipt } from '../runtime/core-journal-records.js';
import { readExecutionJournalInvocation } from '../runtime/execution-journal.js';
import type { NanoHostObjectExchange } from '../runtime/nanohost-object-exchange.js';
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
import { readNanoHostDesiredObject } from '../storage/nanohost-desired-objects-native.js';
import {
  currentAdmittedTestNanoHostStorage,
  readAdmittedTestNanoHost,
} from './admitted-nanohost.js';
import { createRealBackedModeledNanoHostExchange } from './modeled-nanohost-exchange.js';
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
 * Adapts a modeled test peer's `effect` handler onto the required `NanoHostObjectExchange`
 * contract over the real `createNanoHostObjectExchange` and Native desired-object store.
 */
export function createModeledNanoHostObjectExchange(input: {
  readonly effect: (request: NanoHostSessionEffectRequest) => Promise<unknown>;
  readonly startSandbox?: (
    request: Parameters<NanoHostObjectExchange['startSandboxObject']>[0]
  ) => Promise<Record<string, unknown>>;
  readonly inspectStorage?: (
    request: Parameters<NanoHostObjectExchange['runStorageObject']>[0]
  ) => Promise<Record<string, unknown>>;
  readonly stopSandbox?: (
    request: Parameters<NanoHostObjectExchange['stopSandboxObject']>[0]
  ) => Promise<Record<string, unknown>>;
}): NanoHostObjectExchange {
  const imageEffectInput = (
    spec: Parameters<NanoHostObjectExchange['admitImageObject']>[0]['spec'],
    dockerfileBody?: Buffer
  ): Record<string, unknown> => {
    if (spec.operation === 'acquire') return { imageReference: spec.imageReference };
    if (spec.operation === 'inspect') return { imageDigest: spec.imageDigest };
    return {
      ...spec,
      dockerfile: dockerfileBody ? dockerfileBody.toString('utf8') : '',
    };
  };

  const sandboxCreateInput = (spec: HostSandboxObjectSpec): Record<string, unknown> =>
    spec.createInput
      ? { ...spec.createInput }
      : {
          incarnationId: spec.incarnationId,
          sandboxId: spec.sandboxId,
          leaseId: spec.leaseId,
          imageDigest: spec.imageDigest,
          policyIntent: spec.policyIntent,
          storage: spec.storage,
          ...(spec.credentialBindings ? { credentialBindings: spec.credentialBindings } : {}),
          ...(spec.environment ? { environment: spec.environment } : {}),
        };

  return createRealBackedModeledNanoHostExchange({
    effect: input.effect,
    startSandbox: input.startSandbox,
    inspectStorage: input.inspectStorage,
    stopSandbox: input.stopSandbox,
    buildImageEffectInput: (request) => imageEffectInput(request.spec, request.dockerfileBody),
    buildSandboxCreateEffectInput: (spec) => sandboxCreateInput(spec as HostSandboxObjectSpec),
    buildBridgeOpenEffectRequest: (request, spec) => ({
      kind: 'bridge.open',
      requestId: spec?.bridgeOpenRequestId ?? request.incarnationId,
      input: spec
        ? {
            attachmentGeneration: spec.storage.attachmentGeneration,
            incarnationId: spec.incarnationId,
            sandboxBindingRef: spec.sandboxBindingRef,
            sandboxIntegrationBindingRef: spec.sandboxIntegrationBindingRef,
          }
        : { incarnationId: request.incarnationId },
      ...(request.signal ? { signal: request.signal } : {}),
    }),
    buildBridgeCloseEffectRequest: (request, spec) => ({
      kind: 'bridge.close',
      requestId: spec?.bridgeCloseRequestId ?? request.incarnationId,
      input: {
        sandboxId: request.sandboxId,
        incarnationId: request.incarnationId,
        ...(spec
          ? {
              attemptId: spec.attemptId,
              attachmentGeneration: spec.storage.attachmentGeneration,
            }
          : {}),
      },
      ...(request.signal ? { signal: request.signal } : {}),
    }),
    buildSandboxStopEffectRequest: (request) => ({
      kind: 'sandbox.delete',
      requestId: request.deleteRequestId,
      input: {
        sandboxId: request.sandboxId,
        incarnationId: request.incarnationId,
        originPhysicalEpoch: request.originPhysicalEpoch,
      },
      ...(request.signal ? { signal: request.signal } : {}),
    }),
    buildStorageEffectRequest: (request) =>
      ({
        kind: request.operation,
        requestId: request.objectId,
        input: {
          storageRef: request.spec.storageRef,
          attachmentGeneration: request.spec.attachmentGeneration,
        },
        ...(request.retirementInspection
          ? { retirementInspection: request.retirementInspection }
          : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      }) as NanoHostSessionEffectRequest,
    buildTransferEffectRequest: (request, consumePass) => {
      const effectInput: Record<string, unknown> =
        request.spec.operation === 'import'
          ? {
              requestId: request.objectId,
              incarnationId: request.spec.incarnationId,
              sandboxId: request.spec.sandboxId,
              attachmentGeneration: request.spec.attachmentGeneration,
              slot: request.spec.slot,
              relativePath: request.spec.relativePath,
              entryKind: request.spec.entryKind,
              ...(request.spec.entryKind === 'file'
                ? {
                    executable:
                      request.importPayload?.executable ?? request.spec.executable ?? false,
                    byteLength: request.importPayload?.byteLength ?? request.spec.byteLength ?? 0,
                    ...((request.importPayload?.sha256 ?? request.spec.sha256)
                      ? { sha256: request.importPayload?.sha256 ?? request.spec.sha256 }
                      : {}),
                    ...(request.importPayload?.body ? { body: request.importPayload.body } : {}),
                    ...(request.importPayload?.source
                      ? { source: request.importPayload.source }
                      : {}),
                    ...(request.importPayload?.providerBinding
                      ? { providerBinding: request.importPayload.providerBinding }
                      : {}),
                  }
                : {}),
            }
          : request.spec.operation === 'export'
            ? {
                requestId: request.objectId,
                sandboxId: request.spec.sandboxId,
                slot: request.spec.slot,
                relativePath: request.spec.relativePath,
                presence: request.spec.presence,
                purpose: request.spec.purpose,
                maxByteLength: request.spec.maxByteLength,
                ...(request.spec.terminalBarrierProved !== undefined
                  ? { terminalBarrierProved: request.spec.terminalBarrierProved }
                  : {}),
                ...(request.spec.finalStatusAccepted !== undefined
                  ? { finalStatusAccepted: request.spec.finalStatusAccepted }
                  : {}),
                ...(request.spec.submissionRequestId !== undefined
                  ? { submissionRequestId: request.spec.submissionRequestId }
                  : {}),
                ...(request.spec.turnId !== undefined ? { turnId: request.spec.turnId } : {}),
                ...(request.spec.launchId !== undefined ? { launchId: request.spec.launchId } : {}),
                ...(request.spec.packageSnapshotId !== undefined
                  ? { packageSnapshotId: request.spec.packageSnapshotId }
                  : {}),
                ...(request.spec.leaseId !== undefined ? { leaseId: request.spec.leaseId } : {}),
                ...(request.spec.backendSessionId !== undefined
                  ? { backendSessionId: request.spec.backendSessionId }
                  : {}),
              }
            : {
                ...(request.spec.extraCommand ?? {}),
                requestId: request.objectId,
                mode: request.spec.mode,
                storageRef: request.spec.storageRef,
                scopeDigest: request.spec.scopeDigest,
                attachmentGeneration: request.spec.attachmentGeneration,
                sandboxId: request.spec.sandboxId,
                workSlot: request.spec.workSlot,
                collectionId: request.spec.collectionId,
                acceptedBase: request.spec.acceptedBase,
                previousHead: request.spec.lastCaptured,
                attemptNonce: request.spec.attemptNonce,
                ...(request.collectChecks ? { checkValues: request.collectChecks } : {}),
              };
      return {
        kind: request.operation,
        requestId: request.objectId,
        input: effectInput,
        ...(consumePass ? { consumeResult: consumePass } : {}),
        ...(request.deliveryDeadlineUnixMs !== undefined
          ? { deliveryDeadlineUnixMs: request.deliveryDeadlineUnixMs }
          : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      };
    },
  });
}

/** Builds one schema-valid upward `HostObjectInventory` snapshot for stock test peers. */
function buildStockInventory(input: {
  readonly physicalEpoch: string;
  readonly connectionGeneration: number;
  readonly receiptStoreId?: string;
  readonly seq: number;
  readonly appliedRevision: number;
  readonly objects: readonly HostObjectStatus[];
}): HostObjectInventory {
  return {
    schemaVersion: 1,
    session: {
      physicalEpoch: input.physicalEpoch,
      connectionGeneration: input.connectionGeneration,
      receiptStoreId: input.receiptStoreId ?? TEST_CREATE_RECEIPT_STORE_ID,
    },
    seq: input.seq,
    appliedRevision: input.appliedRevision,
    health: { status: 'healthy', ownerReviewLagMs: 0 },
    objects: [...input.objects],
  };
}

/** Completes an upward inventory for `desired.revision` so every non-forget object is reported. */
function completeStockInventoryObjects(
  desired: HostDesiredSet,
  reported: readonly HostObjectStatus[]
): HostObjectStatus[] {
  const byId = new Map(reported.map((entry) => [entry.id, entry]));
  for (const obj of desired.objects) {
    if (obj.want !== 'forget' && !byId.has(obj.id)) {
      byId.set(obj.id, {
        id: obj.id,
        kind: obj.kind,
        phase: 'queued',
        waitsFor: [],
      });
    }
  }
  return [...byId.values()];
}

/** Reads the next strictly monotonic Sync sequence for the active session on `target`. */
export function nextStockExchangeSeq(
  coreDb: CoreDb,
  target: {
    readonly targetId: string;
    readonly physicalEpoch: string;
    readonly connectionGeneration: number;
  }
): number {
  const row = coreDb.sqlite
    .prepare(
      `SELECT last_sync_seq AS lastSyncSeq, last_sync_epoch AS lastSyncEpoch, last_sync_generation AS lastSyncGeneration
       FROM host_desired_revisions
       WHERE target_id = ?`
    )
    .get(target.targetId) as
    | {
        lastSyncSeq: number | null;
        lastSyncEpoch: string | null;
        lastSyncGeneration: number | null;
      }
    | undefined;
  const lastSeq =
    row &&
    row.lastSyncEpoch === target.physicalEpoch &&
    row.lastSyncGeneration === target.connectionGeneration &&
    typeof row.lastSyncSeq === 'number'
      ? row.lastSyncSeq
      : 0;
  return lastSeq + 1;
}

/**
 * Takes a modeled Delete reply through the actual receiver only for a server idle occurrence.
 * The fixture retains the original peer and its injected faults, including result loss.
 */
export function withStockIdleDeleteReception(
  coreDb: CoreDb,
  peer: Omit<NanoHostSessionDispatch, 'objectExchange'> & {
    readonly objectExchange?: NanoHostObjectExchange;
    readonly effect?: (
      requestOrConnection: object,
      carried?: NanoHostSessionEffectRequest
    ) => Promise<unknown>;
  }
): NanoHostSessionDispatch {
  const baseExchange =
    peer.objectExchange ??
    createModeledNanoHostObjectExchange({
      effect: (request) => {
        if (!peer.effect) {
          throw new Error('Modeled NanoHost peer provides neither objectExchange nor effect.');
        }
        return peer.effect(request);
      },
    });

  async function settleIdleDeleteThroughObjectExchange(
    deleteRequestId: string,
    incarnationId: string,
    outcome: unknown
  ): Promise<unknown> {
    if (!deleteRequestId || !outcome || typeof outcome !== 'object') return outcome;
    const execution = {
      owner: { kind: 'server' as const },
      executionId: `idle-cleanup:${deleteRequestId}`,
    };
    if (
      !coreDb.sqlite
        .prepare('SELECT 1 FROM control_executions WHERE id = ?')
        .get(execution.executionId)
    )
      return outcome;
    const original = readExecutionJournalInvocation(coreDb, {
      execution,
      stepId: `effect:${deleteRequestId}`,
    });
    if (readCoreIdleDeleteReceipt(coreDb, original)) return outcome;
    const target = readAdmittedTestNanoHost(coreDb, (sqlite) =>
      getNanoHostRuntimeTarget({ sqlite }, original.control.target!.targetId)
    );
    if (!target?.physicalEpoch)
      throw new Error('The fixture has no matching idle Delete observer.');
    const physicalEpoch = target.physicalEpoch;
    const writerObservation =
      (outcome as { readonly writerObservation?: Record<string, unknown> }).writerObservation ?? {};
    return withStockNanoHostStopPeer(
      coreDb,
      { ...target, physicalEpoch },
      async (_dispatch, client) => {
        const exchangePath = '/api/nanohost/transport/objects/exchange';
        let seq = nextStockExchangeSeq(coreDb, {
          targetId: target.targetId,
          physicalEpoch,
          connectionGeneration: target.connectionGeneration,
        });
        const sync1 = await postStockNanoHost(
          client,
          exchangePath,
          buildStockInventory({
            physicalEpoch,
            connectionGeneration: target.connectionGeneration,
            seq,
            appliedRevision: 0,
            objects: [],
          })
        );
        expect(sync1.status, sync1.body).toBe(200);
        const desired = JSON.parse(sync1.body) as HostDesiredSet;
        const targetSandbox = desired.objects.find(
          (entry) =>
            entry.id === incarnationId && entry.kind === 'sandbox' && entry.want === 'absent'
        );
        expect(targetSandbox, sync1.body).toBeDefined();
        seq += 1;
        const sync2 = await postStockNanoHost(
          client,
          exchangePath,
          buildStockInventory({
            physicalEpoch,
            connectionGeneration: target.connectionGeneration,
            seq,
            appliedRevision: desired.revision,
            objects: completeStockInventoryObjects(desired, [
              {
                id: incarnationId,
                kind: 'sandbox',
                phase: 'absent',
                proof: {
                  kind: 'exact_stop',
                  sandboxId: incarnationId,
                  incarnationId,
                  originPhysicalEpoch: physicalEpoch,
                  observingPhysicalEpoch: physicalEpoch,
                  writerObservation,
                },
              },
            ]),
          })
        );
        expect(sync2.status, sync2.body).toBe(200);
        return outcome;
      }
    );
  }

  const resolveRealTargetId = (originPhysicalEpoch: string, fallback?: string): string => {
    try {
      const targetId = readAdmittedTestNanoHost(coreDb, (sqlite) => {
        const row = sqlite
          .prepare(
            `SELECT target_id AS targetId FROM nanohost_runtime_targets
             WHERE physical_epoch = ? ORDER BY updated_at DESC LIMIT 1`
          )
          .get(originPhysicalEpoch) as { readonly targetId: string } | undefined;
        return row?.targetId ?? null;
      });
      if (targetId) return targetId;
    } catch {
      // Fall back when the test fixture has not admitted NanoHost storage.
    }
    return fallback ?? 'target_local';
  };

  async function mirrorAdmittedSandboxToCore(
    spec: HostSandboxObjectSpec,
    requestedTargetId?: string
  ): Promise<void> {
    const targetId = resolveRealTargetId(spec.originPhysicalEpoch, requestedTargetId);
    if (readNanoHostDesiredObject(coreDb.sqlite, targetId, spec.incarnationId)) return;
    await publishCoreJournal(coreDb, {
      kind: 'host-desired-objects',
      mutation: {
        kind: 'upsert',
        targetId,
        originEpochId: spec.originPhysicalEpoch,
        object: {
          id: spec.incarnationId,
          kind: 'sandbox',
          want: 'run',
          spec,
        },
        observedAt: new Date().toISOString(),
      },
    });
  }

  return {
    ...peer,
    objectExchange: {
      ...baseExchange,
      async admitSandboxObject(request) {
        const admitted = await baseExchange.admitSandboxObject(request);
        await mirrorAdmittedSandboxToCore(request.spec, request.targetId);
        return admitted;
      },
      async startSandboxObject(request) {
        const outcome = await baseExchange.startSandboxObject(request);
        if (outcome.state === 'created') {
          await mirrorAdmittedSandboxToCore(request.spec, request.targetId);
        }
        return outcome;
      },
      async stopSandboxObject(request) {
        const outcome = await baseExchange.stopSandboxObject(request);
        return (await settleIdleDeleteThroughObjectExchange(
          request.deleteRequestId,
          request.incarnationId,
          outcome
        )) as Record<string, unknown>;
      },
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
      if (typeof incarnationId !== 'string') return proof;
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
    async inspect(
      request: NanoHostSessionEffectRequest & {
        readonly retirementInspection?: import('../storage/nanohost-transport-owner.js').RetirementInspectionIntent;
      }
    ) {
      const inspection = request.retirementInspection;
      const binding = inspection && detachedWriters.get(inspection.incarnationId);
      if (!inspection || !binding)
        throw new Error('The Host has no detached writer for this inspection.');
      return withStockNanoHostStopPeer(coreDb, inspection.target, async (dispatch, connection) => {
        const controller = new AbortController();
        const requestId = request.requestId!;
        const result = dispatch.objectExchange.runStorageObject({
          operation: 'storage.inspect',
          objectId: requestId,
          spec: {
            operation: 'inspect',
            storageRef: String(request.input.storageRef),
            attachmentGeneration: Number(request.input.attachmentGeneration),
          },
          retirementInspection: inspection,
          signal: controller.signal,
        });
        void result.catch(() => undefined);
        const exchangePath = '/api/nanohost/transport/objects/exchange';
        let seq =
          nextStockExchangeSeq(coreDb, {
            targetId: inspection.target.targetId,
            physicalEpoch: inspection.target.physicalEpoch,
            connectionGeneration: inspection.target.connectionGeneration,
          }) - 1;
        let lastDesired: HostDesiredSet | null = null;
        try {
          await vi.waitFor(async () => {
            seq += 1;
            const sync1 = await postStockNanoHost(
              connection,
              exchangePath,
              buildStockInventory({
                physicalEpoch: inspection.target.physicalEpoch,
                connectionGeneration: inspection.target.connectionGeneration,
                receiptStoreId: inspection.target.receiptStoreId,
                seq,
                appliedRevision: 0,
                objects: [],
              })
            );
            expect(sync1.status, sync1.body).toBe(200);
            const desired = JSON.parse(sync1.body) as HostDesiredSet;
            lastDesired = desired;
            const entry = desired.objects.find(
              (item) => item.id === requestId && item.kind === 'storage'
            );
            expect(entry).toMatchObject({
              id: requestId,
              kind: 'storage',
              want: 'run',
              spec: {
                operation: 'inspect',
                ...request.input,
              },
            });
          });
          seq += 1;
          const sync2 = await postStockNanoHost(
            connection,
            exchangePath,
            buildStockInventory({
              physicalEpoch: inspection.target.physicalEpoch,
              connectionGeneration: inspection.target.connectionGeneration,
              receiptStoreId: inspection.target.receiptStoreId,
              seq,
              appliedRevision: lastDesired!.revision,
              objects: completeStockInventoryObjects(lastDesired!, [
                {
                  id: requestId,
                  kind: 'storage',
                  phase: 'succeeded',
                  attempt: 1,
                  result: stockReleasedWriterInspection(request, binding),
                },
              ]),
            })
          );
          expect(sync2.status, sync2.body).toBe(200);
          return await result;
        } finally {
          controller.abort();
          await result.catch(() => undefined);
        }
      });
    },
  };
}

/** In-memory transport revision 5 peer. All transport decisions travel through the caller's real H2 post. */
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
  let seq = 0;
  let appliedRevision = 0;
  let lastDesired: HostDesiredSet | null = null;

  const inventoryStatuses = (): HostObjectStatus[] => {
    const running: HostObjectStatus[] = [...retained.values()]
      .sort((a, b) => compareCodeUnits(a.sandboxId, b.sandboxId))
      .map((entry) => ({
        id: entry.sandboxId,
        kind: 'sandbox' as const,
        phase: 'running' as const,
        attempt: 1,
        facts: {
          state: 'created',
          outcomeDigest: entry.outcome.outcomeDigest,
          bridgeOpen: true,
          receiptPhysicalEpoch: entry.originPhysicalEpoch,
        },
      }));
    return lastDesired ? completeStockInventoryObjects(lastDesired, running) : running;
  };

  return {
    /** Carries the exact authenticated store and physical Epoch on readiness. */
    ready: () =>
      input.post(`${prefix}/session/readiness`, {
        ...testNanoHostReadiness(input.physicalEpoch, input.generation(), storeInstanceId),
        deleteRepeat: true,
      }),

    /** Syncs the desired set, settles Sandbox Create outside before reporting Running, and optionally drops only the report. */
    async create({ dropResult = false }: { dropResult?: boolean } = {}) {
      seq += 1;
      const response = await input.post(
        `${prefix}/objects/exchange`,
        buildStockInventory({
          physicalEpoch: input.physicalEpoch,
          connectionGeneration: input.generation(),
          receiptStoreId: storeInstanceId,
          seq,
          appliedRevision,
          objects: inventoryStatuses(),
        })
      );
      if (response.status !== 200) return response;
      const desired = JSON.parse(response.body) as HostDesiredSet;
      lastDesired = desired;
      appliedRevision = desired.revision;
      const pending = desired.objects.find(
        (entry): entry is Extract<HostDesiredObject, { kind: 'sandbox' }> =>
          entry.kind === 'sandbox' &&
          entry.want === 'run' &&
          !retained.has(entry.spec.createRequestId)
      );
      if (!pending) return response;
      const spec = pending.spec;
      const requestId = spec.createRequestId;
      const attemptId = spec.leaseId;
      if (retired.has(requestId)) throw new Error('Stock peer refuses a retired Create.');
      const receipt = stockCreateReceipt(
        { sandboxId: spec.sandboxId, storage: spec.storage },
        input.physicalEpoch
      );
      providerCreateCalls += 1;
      retained.set(requestId, {
        schemaVersion: 1,
        requestId,
        operation: 'sandbox.create',
        attemptId,
        identityId: input.identityId,
        deploymentId: input.deploymentId,
        originPhysicalEpoch: input.physicalEpoch,
        sandboxId: spec.sandboxId,
        storageRef: spec.storage.storageRef,
        attachmentGeneration: spec.storage.attachmentGeneration,
        outcome: receipt.disposition,
        extensions: {},
      });
      if (dropResult) return response;
      seq += 1;
      return input.post(
        `${prefix}/objects/exchange`,
        buildStockInventory({
          physicalEpoch: input.physicalEpoch,
          connectionGeneration: input.generation(),
          receiptStoreId: storeInstanceId,
          seq,
          appliedRevision,
          objects: inventoryStatuses(),
        })
      );
    },

    /** Reports retained Sandbox object inventory over the full-snapshot exchange. */
    async exchangeReceipts() {
      seq += 1;
      const response = await input.post(
        `${prefix}/objects/exchange`,
        buildStockInventory({
          physicalEpoch: input.physicalEpoch,
          connectionGeneration: input.generation(),
          receiptStoreId: storeInstanceId,
          seq,
          appliedRevision,
          objects: inventoryStatuses(),
        })
      );
      if (response.status !== 200) return response;
      const desired = JSON.parse(response.body) as HostDesiredSet;
      lastDesired = desired;
      appliedRevision = desired.revision;
      const activeSandboxes = new Set(
        desired.objects
          .filter((entry) => entry.kind === 'sandbox' && entry.want !== 'forget')
          .map((entry) => entry.id)
      );
      for (const [key, entry] of retained.entries()) {
        if (!activeSandboxes.has(entry.sandboxId)) {
          retained.delete(key);
          retired.add(key);
        }
      }
      return response;
    },

    /** Counts the physical Create entry, independent of delivery and report counts. */
    providerCreateCalls: () => providerCreateCalls,
  };
}
