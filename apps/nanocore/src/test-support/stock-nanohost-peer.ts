import { once } from 'node:events';
import { type ClientHttp2Session, connect, createServer } from 'node:http2';
import { getRequestListener } from '@hono/node-server';
import {
  canonicalJsonText,
  compareCodeUnits,
  type NanoHostCleanupCarriage,
} from '@openkit/protocol';
import type {
  HostDesiredObject,
  HostDesiredSet,
  HostObjectInventory,
  HostObjectStatus,
  HostObjectWant,
  HostSandboxObjectSpec,
} from '@openkit/worker-protocol';
import { Hono } from 'hono';
import { expect, vi } from 'vitest';
import type { AuthVariables } from '../auth/middleware.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { readCoreIdleDeleteReceipt } from '../runtime/core-journal-records.js';
import { readExecutionJournalInvocation } from '../runtime/execution-journal.js';
import {
  type NanoHostObjectExchange,
  NanoHostObjectExchangeError,
  projectSandboxCleanupRecovery,
} from '../runtime/nanohost-object-exchange.js';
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
import { recordModeledSandboxCleanupStatus } from './nanohost-object-adapter.js';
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
 * contract so test fixtures exercise the object-exchange seam without in-production shims.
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
  const sandboxSpecs = new Map<string, HostSandboxObjectSpec>();
  type ModeledObjectEntry = {
    readonly targetId: string;
    readonly objectId: string;
    readonly kind: HostDesiredObject['kind'];
    want: HostObjectWant;
    readonly spec: Record<string, unknown>;
    readonly specCanonical: string;
    revision: number;
    lastStatus: HostObjectStatus | null;
    result?: Record<string, unknown>;
    settledAt: string | null;
    updatedAt: string;
  };
  const objectsByKind: Record<HostDesiredObject['kind'], Map<string, ModeledObjectEntry>> = {
    image: new Map(),
    sandbox: new Map(),
    storage: new Map(),
    transfer: new Map(),
  };
  const findObjectAnyKind = (objectId: string): ModeledObjectEntry | undefined =>
    objectsByKind.sandbox.get(objectId) ??
    objectsByKind.image.get(objectId) ??
    objectsByKind.storage.get(objectId) ??
    objectsByKind.transfer.get(objectId);
  const allObjects = (): ModeledObjectEntry[] => [
    ...objectsByKind.image.values(),
    ...objectsByKind.sandbox.values(),
    ...objectsByKind.storage.values(),
    ...objectsByKind.transfer.values(),
  ];
  let revision = 0;

  const toStored = (
    entry: ModeledObjectEntry
  ): NonNullable<ReturnType<NanoHostObjectExchange['readDesiredObject']>> => ({
    targetId: entry.targetId,
    objectId: entry.objectId,
    kind: entry.kind,
    want: entry.want,
    spec: entry.spec,
    specDigest: commandInputHash(entry.spec),
    desiredRevision: entry.revision,
    settlementMeta: null,
    createdAt: entry.updatedAt,
    updatedAt: entry.updatedAt,
    lastObservedEpoch: null,
    lastObservedSeq: null,
    lastObservedAttempt:
      entry.lastStatus && 'attempt' in entry.lastStatus ? entry.lastStatus.attempt : null,
    lastStatus: entry.lastStatus,
    settledAt: entry.settledAt,
    forgottenAt: entry.want === 'forget' ? entry.updatedAt : null,
  });

  const upsertModeled = (
    targetId: string,
    object: HostDesiredObject
  ): { readonly revision: number; readonly status: HostObjectStatus | null } => {
    const spec = object.spec as Record<string, unknown>;
    const specCanonical = canonicalJsonText(spec);
    const kindObjects = objectsByKind[object.kind];
    const existing = kindObjects.get(object.id);
    if (existing) {
      if (existing.specCanonical !== specCanonical) {
        throw new NanoHostObjectExchangeError(
          409,
          'nanohost_object_spec_conflict',
          `Modeled NanoHost object ${object.id} has conflicting spec.`
        );
      }
      if (existing.want !== object.want) {
        revision += 1;
        existing.want = object.want;
        existing.revision = revision;
        existing.updatedAt = new Date().toISOString();
      }
      return { revision: existing.revision, status: existing.lastStatus };
    }
    revision += 1;
    const now = new Date().toISOString();
    kindObjects.set(object.id, {
      targetId,
      objectId: object.id,
      kind: object.kind,
      want: object.want,
      spec,
      specCanonical,
      revision,
      lastStatus: null,
      settledAt: null,
      updatedAt: now,
    });
    return { revision, status: null };
  };

  const recordSandboxCleanup = (
    operation: 'bridge.close' | 'sandbox.delete',
    request: {
      readonly incarnationId: string;
      readonly sandboxId: string;
      readonly originPhysicalEpoch?: string | undefined;
    },
    outcome: unknown
  ) => {
    const existing = objectsByKind.sandbox.get(request.incarnationId);
    const nextStatus = recordModeledSandboxCleanupStatus(
      existing?.lastStatus ?? null,
      operation,
      request,
      outcome
    );
    if (!nextStatus) return;
    const now = new Date().toISOString();
    if (existing) {
      existing.want = 'absent';
      existing.lastStatus = nextStatus;
      existing.settledAt = now;
      existing.updatedAt = now;
      return;
    }
    revision += 1;
    const spec = (sandboxSpecs.get(request.incarnationId) ?? {
      incarnationId: request.incarnationId,
      sandboxId: request.sandboxId,
    }) as Record<string, unknown>;
    objectsByKind.sandbox.set(request.incarnationId, {
      targetId: 'modeled-target',
      objectId: request.incarnationId,
      kind: 'sandbox',
      want: 'absent',
      spec,
      specCanonical: canonicalJsonText(spec),
      revision,
      lastStatus: nextStatus,
      settledAt: now,
      updatedAt: now,
    });
  };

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

  return {
    async exchange() {
      throw new Error('Modeled NanoHost object exchange does not serve wire Sync.');
    },
    async fetchBuildInput() {
      throw new Error('Modeled NanoHost object exchange does not serve build-input bytes.');
    },
    registerStatusConsumer() {},
    async upsertDesiredObject(targetId, object) {
      return upsertModeled(targetId, object).revision;
    },
    async advanceDesiredWant(_targetId, objectId, want, settledAt) {
      const existing = findObjectAnyKind(objectId);
      if (!existing) return revision;
      revision += 1;
      existing.want = want;
      existing.revision = revision;
      if (settledAt) existing.settledAt = settledAt;
      existing.updatedAt = new Date().toISOString();
      return revision;
    },
    readDesiredObject(_targetId, objectId) {
      const existing = findObjectAnyKind(objectId);
      return existing ? toStored(existing) : null;
    },
    readDesiredSet() {
      return {
        revision,
        objects: allObjects()
          .filter((entry) => entry.want !== 'forget')
          .map(
            (entry) =>
              ({
                id: entry.objectId,
                kind: entry.kind,
                want: entry.want,
                spec: entry.spec,
              }) as HostDesiredObject
          ),
      };
    },
    async reconcileDurableDesiredObjects() {
      return { derived: 0, withdrawn: 0, forgotten: 0 };
    },
    async waitForObjectStatus(_targetId, objectId, predicate) {
      const existing = findObjectAnyKind(objectId);
      if (existing?.lastStatus && predicate(existing.lastStatus, toStored(existing))) {
        return existing.lastStatus;
      }
      throw new Error(`Modeled NanoHost object ${objectId} has no matching status.`);
    },
    async admitImageObject(request) {
      if (request.authorize) await request.authorize();
      const targetId = request.targetId ?? 'modeled-target';
      const admitted = upsertModeled(targetId, {
        id: request.objectId,
        kind: 'image',
        want: 'run',
        spec: request.spec,
      });
      return {
        targetId,
        objectId: request.objectId,
        revision: admitted.revision,
        status: admitted.status,
      };
    },
    readImageObjectStatus(objectId) {
      const existing = objectsByKind.image.get(objectId);
      return existing ? toStored(existing) : null;
    },
    async withdrawImageObject(objectId) {
      const existing = objectsByKind.image.get(objectId);
      if (!existing) return revision;
      revision += 1;
      existing.want = 'absent';
      existing.revision = revision;
      existing.updatedAt = new Date().toISOString();
      return revision;
    },
    async waitForImageObject(request) {
      const existing = objectsByKind.image.get(request.objectId);
      if (existing?.result) return existing.result;
      throw new Error(`Modeled NanoHost image object ${request.objectId} is not settled.`);
    },
    async runImageObject(request) {
      await this.admitImageObject(request);
      const result = (await input.effect({
        kind: request.operation,
        requestId: request.objectId,
        input: imageEffectInput(request.spec, request.dockerfileBody),
        ...(request.signal ? { signal: request.signal } : {}),
      })) as Record<string, unknown>;
      const existing = objectsByKind.image.get(request.objectId);
      if (existing) {
        existing.result = result;
        existing.lastStatus = {
          id: request.objectId,
          kind: 'image',
          phase: 'succeeded',
          attempt: 1,
          result,
        };
        existing.settledAt = new Date().toISOString();
      }
      return result;
    },
    async recoverImageObject(request) {
      const existing = objectsByKind.image.get(request.objectId);
      if (existing?.result) return existing.result;
      throw new NanoHostObjectExchangeError(
        409,
        'recovery_required',
        `Modeled NanoHost image object ${request.objectId} has no settled outcome.`
      );
    },
    async admitSandboxObject(request) {
      if (request.authorize) await request.authorize();
      const targetId = request.targetId ?? 'modeled-target';
      sandboxSpecs.set(request.spec.incarnationId, request.spec);
      const admitted = upsertModeled(targetId, {
        id: request.spec.incarnationId,
        kind: 'sandbox',
        want: 'run',
        spec: request.spec,
      });
      return {
        targetId,
        objectId: request.spec.incarnationId,
        revision: admitted.revision,
        status: admitted.status,
      };
    },
    readSandboxObjectStatus(incarnationId) {
      const existing = objectsByKind.sandbox.get(incarnationId);
      return existing ? toStored(existing) : null;
    },
    async withdrawSandboxObject(request) {
      if (request.authorize) await request.authorize();
      const targetId = request.targetId ?? 'modeled-target';
      const existing = objectsByKind.sandbox.get(request.incarnationId);
      if (existing) {
        revision += 1;
        existing.want = 'absent';
        existing.revision = revision;
        existing.updatedAt = new Date().toISOString();
      }
      return { targetId, objectId: request.incarnationId, revision };
    },
    async startSandboxObject(request) {
      sandboxSpecs.set(request.spec.incarnationId, request.spec);
      if (input.startSandbox) return input.startSandbox(request);
      await this.admitSandboxObject(request);
      const result = (await input.effect({
        kind: 'sandbox.create',
        requestId: request.spec.createRequestId,
        input: sandboxCreateInput(request.spec),
        ...(request.signal ? { signal: request.signal } : {}),
      })) as Record<string, unknown>;
      const existing = objectsByKind.sandbox.get(request.spec.incarnationId);
      if (existing && result && typeof result === 'object' && !Array.isArray(result)) {
        existing.lastStatus = {
          id: request.spec.incarnationId,
          kind: 'sandbox',
          phase: 'running',
          attempt: 1,
          facts: result,
        };
      }
      await request.consumeResult?.(result);
      return result;
    },
    async awaitSandboxBridgeOpen(request) {
      if (request.authorize) await request.authorize();
      const spec = sandboxSpecs.get(request.incarnationId);
      return (await input.effect({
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
      })) as Record<string, unknown>;
    },
    async closeSandboxBridge(request) {
      if (request.authorize) await request.authorize();
      const spec = sandboxSpecs.get(request.incarnationId);
      const result = (await input.effect({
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
      })) as Record<string, unknown>;
      recordSandboxCleanup('bridge.close', request, result);
      return result;
    },
    async stopSandboxObject(request) {
      const result = input.stopSandbox
        ? await input.stopSandbox(request)
        : await (async () => {
            if (request.authorize) await request.authorize();
            return (await input.effect({
              kind: 'sandbox.delete',
              requestId: request.deleteRequestId,
              input: {
                sandboxId: request.sandboxId,
                incarnationId: request.incarnationId,
                originPhysicalEpoch: request.originPhysicalEpoch,
              },
              ...(request.signal ? { signal: request.signal } : {}),
            })) as Record<string, unknown>;
          })();
      recordSandboxCleanup('sandbox.delete', request, result);
      return result;
    },
    async recoverSandboxObject(request) {
      const existing = objectsByKind.sandbox.get(request.incarnationId);
      const result = projectSandboxCleanupRecovery(existing, existing?.lastStatus, request);
      await request.consumeResult?.(result);
      return result;
    },
    async admitStorageObject(request) {
      request.authorize?.();
      const recheck = request.beforeDelivery?.();
      if (typeof recheck === 'function') recheck();
      const targetId = request.targetId ?? 'modeled-target';
      const admitted = upsertModeled(targetId, {
        id: request.objectId,
        kind: 'storage',
        want: 'run',
        spec: request.spec,
      });
      return {
        targetId,
        objectId: request.objectId,
        revision: admitted.revision,
        status: admitted.status,
      };
    },
    readStorageObjectStatus(objectId) {
      const existing = objectsByKind.storage.get(objectId);
      return existing ? toStored(existing) : null;
    },
    async withdrawStorageObject(objectId) {
      const existing = objectsByKind.storage.get(objectId);
      if (!existing) return revision;
      revision += 1;
      existing.want = 'absent';
      existing.revision = revision;
      existing.updatedAt = new Date().toISOString();
      return revision;
    },
    async runStorageObject(request) {
      if (input.inspectStorage && request.operation === 'storage.inspect') {
        return input.inspectStorage(request);
      }
      await this.admitStorageObject(request);
      return (await input.effect({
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
      } as NanoHostSessionEffectRequest)) as Record<string, unknown>;
    },
    async fetchTransferImportBytes() {
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_modeled_peer',
        'Modeled NanoHost peer does not expose raw H2 transfer import streams.'
      );
    },
    async receiveTransferExportBytes() {
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_modeled_peer',
        'Modeled NanoHost peer does not expose raw H2 transfer export streams.'
      );
    },
    async fetchTransferCollectChecks() {
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_modeled_peer',
        'Modeled NanoHost peer does not expose raw H2 transfer collect-checks streams.'
      );
    },
    async receiveTransferCollectCandidate() {
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_modeled_peer',
        'Modeled NanoHost peer does not expose raw H2 transfer collect streams.'
      );
    },
    async admitTransferObject(request) {
      if (request.authorize) await request.authorize();
      const targetId = request.targetId ?? 'modeled-target';
      const admitted = upsertModeled(targetId, {
        id: request.objectId,
        kind: 'transfer',
        want: 'run',
        spec: request.spec,
      });
      return {
        targetId,
        objectId: request.objectId,
        revision: admitted.revision,
        status: admitted.status,
      };
    },
    readTransferObjectStatus(objectId) {
      const existing = objectsByKind.transfer.get(objectId);
      return existing ? toStored(existing) : null;
    },
    async withdrawTransferObject(objectId) {
      const existing = objectsByKind.transfer.get(objectId);
      if (!existing) return revision;
      revision += 1;
      existing.want = 'absent';
      existing.revision = revision;
      existing.updatedAt = new Date().toISOString();
      return revision;
    },
    async runTransferObject(request) {
      await this.admitTransferObject(request);
      const recheck = await request.beforeDelivery?.();
      if (typeof recheck === 'function') recheck();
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
      const result = (await input.effect({
        kind: request.operation,
        requestId: request.objectId,
        input: effectInput,
        ...(request.deliveryDeadlineUnixMs !== undefined
          ? { deliveryDeadlineUnixMs: request.deliveryDeadlineUnixMs }
          : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      })) as Record<string, unknown>;
      await request.consumeResult?.(result);
      return result;
    },
    createNodeDriver(targetId) {
      return {
        nodeId: targetId,
        upsertDesiredObject: (object) => this.upsertDesiredObject(targetId, object),
        advanceDesiredWant: (objectId, want) => this.advanceDesiredWant(targetId, objectId, want),
        readDesiredSet: async () => this.readDesiredSet(targetId),
        readObjectStatus: async (objectId) =>
          this.readDesiredObject(targetId, objectId)?.lastStatus ?? null,
        waitForObjectStatus: (objectId, predicate, signal) =>
          this.waitForObjectStatus(targetId, objectId, (status) => predicate(status), signal),
      };
    },
  };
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
  const lastSeq = readAdmittedTestNanoHost(coreDb, (sqlite) => {
    const row = sqlite
      .prepare(
        `SELECT last_sync_seq AS lastSyncSeq, last_sync_epoch AS lastSyncEpoch, last_sync_generation AS lastSyncGeneration
         FROM nanohost_desired_revisions
         WHERE target_id = ?`
      )
      .get(target.targetId) as
      | {
          lastSyncSeq: number | null;
          lastSyncEpoch: string | null;
          lastSyncGeneration: number | null;
        }
      | undefined;
    if (
      row &&
      row.lastSyncEpoch === target.physicalEpoch &&
      row.lastSyncGeneration === target.connectionGeneration &&
      typeof row.lastSyncSeq === 'number'
    ) {
      return row.lastSyncSeq;
    }
    return 0;
  });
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

  return {
    ...peer,
    objectExchange: {
      ...baseExchange,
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
