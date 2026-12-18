import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer } from 'node:http2';
import { ActorRefSchema } from '@openkit/protocol';
import type { HostObjectStatus } from '@openkit/worker-protocol';
import { settlePreparedNanoHostImage } from '../app.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { publishCoreJournal } from '../runtime/core-journal-owner.js';
import { decodeExecutionJournalInvocation } from '../runtime/execution-journal.js';
import type { ExecutionStepRef } from '../runtime/execution-step-journal.js';
import {
  createNanoHostObjectExchange,
  type NanoHostExchangeReadiness,
  type NanoHostObjectExchange,
} from '../runtime/nanohost-object-exchange.js';
import type { NanoHostRuntimeTargetRecord } from '../runtime/nanohost-runtime-target-records.js';
import type {
  NanoHostSessionDispatch,
  NanoHostSessionEffectRequest,
} from '../runtime/nanohost-session-dispatch.js';
import { createNanoHostSessionDispatch } from '../runtime/nanohost-session-dispatch.js';
import { insertWorkerImageSettlementInTransaction } from '../runtime/worker-image-settlements-records.js';
import {
  deadlineFromTimeoutMs,
  parseCoreImageIntentAdmissionResult,
} from '../storage/core-write-ports.js';
import type { CoreDb } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import {
  currentAdmittedTestNanoHostStorage,
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
} from './admitted-nanohost.js';
import { imageContext } from './image-intent-context.js';
import { readNextSharedSyncSeq } from './modeled-nanohost-exchange.js';
import { testNanoHostReadiness } from './nanohost-readiness.js';
import { transitionTestNativeRuntimeTargetFields } from './native-environment.js';
import {
  createModeledNanoHostObjectExchange,
  TEST_CREATE_RECEIPT_STORE_ID,
} from './stock-nanohost-peer.js';

export type FixtureEffect =
  | NanoHostSessionEffectRequest
  | { kind: 'image.acquire' | 'image.build' | 'image.inspect' };

async function abandonFixtureImageExecution(
  coreDb: CoreDb,
  ref: ExecutionStepRef,
  accepted: boolean
): Promise<void> {
  if (ref.execution.owner.kind !== 'server') throw new Error('Core journal owner conflicts.');
  await publishCoreJournal(
    coreDb,
    {
      kind: 'image-abandon',
      ref: {
        ...ref,
        execution: { owner: { kind: 'server' }, executionId: ref.execution.executionId },
      },
      accepted,
    },
    {
      deadline: deadlineFromTimeoutMs(15_000),
      originalKey: {
        kind: 'execution-step',
        scope: ref.execution.executionId,
        key: `${ref.execution.executionId}:${ref.stepId}:abandon`,
      },
    }
  );
}

/** A new physical peer and real Core dispatch on each side of a cold restart.
 * Only the Host's inventory and image effects are controlled by the test. */
export async function openPreparationHost(
  coreDb: CoreDb,
  generation: number,
  retained: { sentRevision: number } = preparationHostInventory()
) {
  const target = {
    deploymentId: readDataRootLayoutMarker(coreDb.dataRoot).deploymentId,
    identityId: 'prepare-host',
    targetId: 'prepare-host',
  };
  const allocated = await transitionTestNativeRuntimeTargetFields('allocate', coreDb, {
    ...target,
    observedAt: new Date().toISOString(),
  });
  const nativeStorage = await openAdmittedTestNanoHost(coreDb);
  const sessionAuthority = createNanoHostTransportSessionAuthority();
  const dispatch = createNanoHostSessionDispatch({
    coreDb,
    nativeStorage,
    sessionAuthority,
    settlePreparedImage: (input) => settlePreparedNanoHostImage(coreDb, nativeStorage, input),
  });
  const ready = Promise.withResolvers<object>();
  const server = createServer((request, response) => {
    const connection = readNanoHostPhysicalConnectionContext(request);
    if (connection) ready.resolve(connection);
    response.writeHead(204).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No physical peer address.');
  const client = connect(`http://127.0.0.1:${address.port}`);
  client.request({ ':method': 'POST', ':path': '/' }).end();
  const physicalConnection = await ready.promise;
  const session = {
    connectionGeneration: allocated.connectionGeneration,
    physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
    receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
  };
  sessionAuthority.admit({
    physicalConnection,
    identityId: target.identityId,
    connectionGeneration: session.connectionGeneration,
  });
  const objectsExchange = dispatch.objectExchange;
  // The caller carries this across reopen. Core's sent row is not the Host's memory.
  let sentRevision = retained.sentRevision;
  let seq = 0;
  /** Inventory of every object Core sent, overlaid with the caller's fresh statuses. */
  const fullInventory = async (fresh: readonly HostObjectStatus[]) => {
    const byId = new Map<string, HostObjectStatus>();
    for (const object of (await objectsExchange.readDesiredSet(target.targetId)).objects) {
      const stored = await objectsExchange.readDesiredObject(target.targetId, object.id);
      if (!stored || stored.contactLevel === 0) continue;
      byId.set(
        object.id,
        stored.lastStatus ?? { id: object.id, kind: object.kind, phase: 'queued', waitsFor: [] }
      );
    }
    for (const status of fresh) byId.set(status.id, status);
    return [...byId.values()];
  };
  return {
    dispatch,
    nativeStorage,
    physicalConnection,
    ready: () =>
      dispatch.readiness!(
        physicalConnection,
        Buffer.from(
          JSON.stringify(
            testNanoHostReadiness(session.physicalEpoch, generation, session.receiptStoreId)
          )
        ),
        { coreDb, ...target, nativeStorage: nativeStorage.value }
      ),
    async poll(objects: readonly HostObjectStatus[] = []) {
      const reply = await objectsExchange.exchange(
        physicalConnection,
        Buffer.from(
          JSON.stringify({
            schemaVersion: 1,
            session,
            seq: ++seq,
            appliedRevision: sentRevision,
            health: { status: 'healthy', ownerReviewLagMs: 0 },
            objects: await fullInventory(objects),
          })
        )
      );
      sentRevision = reply.revision;
      retained.sentRevision = sentRevision;
      return reply;
    },
    async sync(status: HostObjectStatus) {
      const reply = await objectsExchange.exchange(
        physicalConnection,
        Buffer.from(
          JSON.stringify({
            schemaVersion: 1,
            session,
            seq: ++seq,
            appliedRevision: Math.min(
              sentRevision,
              (await objectsExchange.readDesiredSet(target.targetId)).revision
            ),
            health: { status: 'healthy', ownerReviewLagMs: 0 },
            objects: await fullInventory([status]),
          })
        )
      );
      sentRevision = reply.revision;
      retained.sentRevision = sentRevision;
      return reply;
    },
    async close() {
      client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** The simulated Host retains its observation when only the App is recomposed. */
export function preparationHostInventory() {
  return { seq: 0, revision: 0, sentRevision: 0, objects: [] as HostObjectStatus[] };
}

/** The injected peer observes committed wants and reports full snapshots. As in
 * openTestNativeImagePeer, only the external effect and Core journal are fixture
 * seams. The object writer, status consumption and settlement rows are real. */
export function preparationImagePeer(
  core: CoreDb,
  effect: (input: FixtureEffect) => Promise<unknown>,
  resumed?: (input: {
    candidate: { artifactId: string };
    operation: string;
  }) => Promise<{ digest: string }>,
  inventory = preparationHostInventory()
): NanoHostSessionDispatch & { syncInventory(): Promise<void> } {
  const targetId = 'target_local';
  const peer = { connectionId: randomUUID() };
  const storage = () => {
    const value = currentAdmittedTestNanoHostStorage(core);
    if (!value) throw new Error('Missing admitted image fixture storage.');
    return value;
  };
  let observedTarget: NanoHostRuntimeTargetRecord | null = null;
  async function loadFixtureTarget(): Promise<void> {
    const currentStorage = storage();
    const read = await currentStorage.owner.readRuntimeTarget(targetId);
    if (
      read.state !== 'ready' ||
      read.value === null ||
      read.value.physicalEpoch === null ||
      read.value.receiptStoreId === null
    ) {
      observedTarget = null;
      throw new Error('Missing fixture target.');
    }
    observedTarget = read.value;
    currentStorage.publicationBarrier?.registerActiveConnection({
      targetId,
      identityId: read.value.identityId,
      deploymentId: read.value.deploymentId,
      connectionGeneration: read.value.connectionGeneration,
      connectionId: peer.connectionId,
      physicalEpoch: read.value.physicalEpoch,
      receiptStoreId: read.value.receiptStoreId,
    });
  }
  function ready(): NanoHostExchangeReadiness {
    const read = observedTarget;
    if (read === null || read.physicalEpoch === null || read.receiptStoreId === null) {
      throw new Error('Missing fixture target.');
    }
    const { identityId, deploymentId, physicalEpoch, connectionGeneration, receiptStoreId } = read;
    return {
      targetId,
      identityId,
      deploymentId,
      physicalEpoch,
      connectionGeneration,
      connectionId: peer.connectionId,
      receiptStoreId,
    };
  }
  async function syncInventory() {
    await loadFixtureTarget();
    const { connectionGeneration, physicalEpoch, receiptStoreId } = ready();
    // The Turn and preparation peers model a single Host. The joint inventory covers
    // every object Core sent — any kind, any want — until its Forget is received and
    // applied (desired-object-decide). Fresh report() statuses overlay the stored ones.
    const byId = new Map<string, HostObjectStatus>();
    for (const desired of (await objectExchange.readDesiredSet(targetId)).objects) {
      const resident = await objectExchange.readDesiredObject(targetId, desired.id);
      if (!resident || resident.contactLevel === 0) continue;
      byId.set(
        desired.id,
        resident.lastStatus ?? {
          id: desired.id,
          kind: desired.kind,
          phase: 'queued',
          waitsFor: [],
        }
      );
    }
    for (const status of inventory.objects) byId.set(status.id, status);
    const objects = [...byId.values()];
    // An unchanged Sync advances the peer's sequence without a Core write.
    inventory.seq = Math.max(
      inventory.seq + 1,
      readNextSharedSyncSeq(core, targetId, physicalEpoch, connectionGeneration)
    );
    const emitted = await objectExchange.exchange(
      peer,
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          session: { connectionGeneration, physicalEpoch, receiptStoreId },
          seq: inventory.seq,
          appliedRevision: Math.min(inventory.revision, inventory.sentRevision),
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects,
        })
      )
    );
    inventory.sentRevision = emitted.revision;
    // The Host applies the reply: an object whose Forget was received, or one Core
    // closed out of the desired set, leaves the joint inventory.
    const desiredNow = new Map(emitted.objects.map((object) => [object.id, object]));
    inventory.objects = objects.filter((status) => {
      const desired = desiredNow.get(status.id);
      return desired !== undefined && desired.want !== 'forget';
    });
  }
  async function report(revision: number, status: HostObjectStatus) {
    if (revision > inventory.sentRevision) await syncInventory();
    inventory.revision = revision;
    inventory.objects = [...inventory.objects.filter((object) => object.id !== status.id), status];
    await syncInventory();
  }
  function withFreshTarget(exchange: NanoHostObjectExchange): NanoHostObjectExchange {
    const next: NanoHostObjectExchange = { ...exchange };
    const keep = new Set<keyof NanoHostObjectExchange>([
      'createNodeDriver',
      'registerStatusConsumer',
    ]);
    type ExchangeArgs = readonly (string | number | boolean | object | null | undefined)[];
    for (const name of Object.keys(next) as Array<keyof NanoHostObjectExchange>) {
      if (keep.has(name)) continue;
      const method = next[name];
      if (typeof method !== 'function') continue;
      const call = method as (
        this: NanoHostObjectExchange,
        ...args: ExchangeArgs
      ) => Promise<object | number | string | undefined | null>;
      Object.defineProperty(next, name, {
        enumerable: true,
        value: async (...args: ExchangeArgs) => {
          await loadFixtureTarget();
          return call.apply(exchange, [...args]);
        },
      });
    }
    return next;
  }
  const objectExchange = withFreshTarget(
    createNanoHostObjectExchange({
      requireExchangeReadiness: ready,
      readCurrentReadiness: ready,
      readFallbackTargetId: () => targetId,
      onHealthySync() {},
      readNativeStorage: storage,
      readCoreDb: () => core,
      createNotEnqueuedError: (_op, _id, message) => new Error(message),
      async admitCoreImageJournal({
        readiness,
        objectId,
        imageReference,
        imageExecution,
        settlementMeta,
        signal,
        deadline,
      }) {
        if (!readiness.connectionId)
          throw new Error('Fixture image connection identity is missing.');
        const executionId = randomUUID();
        const stepId = randomUUID();
        const admittedJson = await publishCoreJournal(
          core,
          {
            kind: 'image-intent',
            objectId,
            imageReference,
            workId: imageExecution.workId,
            actor: ActorRefSchema.parse(imageExecution.actor),
            target: {
              targetId: readiness.targetId,
              identityId: readiness.identityId,
              deploymentId: readiness.deploymentId,
              connectionGeneration: readiness.connectionGeneration,
              physicalEpoch: readiness.physicalEpoch,
            },
            settlementMeta: { ...settlementMeta, operation: 'image.acquire' },
          },
          {
            ...(signal ? { signal } : {}),
            ...(deadline ? { deadline } : {}),
            originalKey: {
              kind: 'host-desired-object',
              scope: readiness.targetId,
              key: objectId,
            },
            expectedTenure: {
              targetId: readiness.targetId,
              identityId: readiness.identityId,
              deploymentId: readiness.deploymentId,
              connectionGeneration: readiness.connectionGeneration,
              physicalEpoch: readiness.physicalEpoch,
              receiptStoreId: readiness.receiptStoreId,
              connectionId: readiness.connectionId,
            },
          },
          imageContext(executionId, stepId, randomUUID())
        );
        if (admittedJson === null)
          throw new Error('Fixture image intent acknowledgement is missing.');
        const admission = parseCoreImageIntentAdmissionResult(JSON.parse(admittedJson));
        if (!admission) throw new Error('Fixture image intent acknowledgement shape is invalid.');
        const admitted = decodeExecutionJournalInvocation(admission.invocationJson);
        if (admission.stepState !== 'intent')
          throw new Error('Fixture image intent replayed a non-intent step.');
        return {
          originalExecutionRef: {
            executionId: admitted.ref.execution.executionId,
            stepId: admitted.ref.stepId,
          },
          desiredCommitted: true,
          abandon: (accepted) => abandonFixtureImageExecution(core, admitted.ref, accepted),
        };
      },
      async readSettledPreparedImage(id) {
        const settled = await storage().owner.readSnapshot('nanohost.image-settlement', {
          requestId: id,
        });
        if (settled.state !== 'ready') throw new Error(`NanoHost fixture read: ${settled.reason}`);
        return settled.value?.outcome.kind === 'success'
          ? { digest: settled.value.outcome.imageDigest }
          : null;
      },
      async settlePreparedImage({ objectId, meta, outcome }) {
        await mutateAdmittedTestNanoHost(core, (sqlite) =>
          insertWorkerImageSettlementInTransaction(
            { sqlite },
            { ...meta, requestId: objectId, outcome }
          )
        );
      },
    })
  );
  const modeled = createModeledNanoHostObjectExchange({ effect });
  async function waitForImageObject(
    input: Parameters<typeof objectExchange.waitForImageObject>[0]
  ) {
    const prior = await objectExchange.readImageObjectStatus(input.objectId, input.targetId);
    if (prior?.want === 'run') {
      const operation = prior.settlementMeta?.operation;
      const artifactId = prior.settlementMeta?.authoredArtifactId;
      if (
        (operation !== 'image.acquire' && operation !== 'image.build') ||
        typeof artifactId !== 'string'
      )
        throw new Error('Missing admission metadata.');
      let result: Record<string, unknown>;
      if (prior.lastStatus?.phase === 'attempting' && resumed) {
        result = await resumed({
          candidate: { artifactId },
          operation,
        });
      } else {
        const start = Date.now();
        await report(prior.desiredRevision, {
          id: input.objectId,
          kind: 'image',
          phase: 'attempting',
          attempt: 1,
          step: operation,
          startedAtMs: start,
          deadlineMs: start + 900000,
        });
        result = (await effect({ kind: operation })) as Record<string, unknown>;
      }
      await report(prior.desiredRevision, {
        id: input.objectId,
        kind: 'image',
        phase: 'succeeded',
        attempt: 1,
        result,
      });
    }
    return objectExchange.waitForImageObject(input);
  }
  const bound = {
    ...objectExchange,
    runStorageObject: modeled.runStorageObject.bind(modeled),
    async runImageObject(input: Parameters<typeof objectExchange.runImageObject>[0]) {
      // A Host reports after admission, never from inside the serialized Native mutation.
      const admitted = await objectExchange.admitImageObject(input);
      if (admitted.alreadySettled) return { digest: admitted.alreadySettled.digest };
      if (input.operation === 'image.inspect') {
        const observed = await effect({ kind: 'image.inspect' });
        await report(admitted.revision, {
          id: admitted.objectId,
          kind: 'image',
          phase: 'succeeded',
          attempt: 1,
          result: observed as Record<string, unknown>,
        });
        return objectExchange.waitForImageObject({
          objectId: admitted.objectId,
          signal: input.signal,
        });
      }
      return waitForImageObject({
        targetId: admitted.targetId,
        objectId: admitted.objectId,
        requireDurableSettlement: Boolean(input.settlementMeta),
        signal: input.signal,
      });
    },
    waitForImageObject,
  };
  return {
    objectExchange: bound,
    syncInventory,
    async route() {
      throw new Error('Unexpected semantic route.');
    },
  };
}
