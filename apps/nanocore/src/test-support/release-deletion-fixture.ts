import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer } from 'node:http2';
import { isDeepStrictEqual } from 'node:util';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { vi } from 'vitest';
import { createApp, prepareNanoHostOwner } from '../app.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { isThreadIdVisible } from '../auth/thread-visibility.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { ProviderRegistry } from '../providers/registry.js';
import { createNanoHostSessionDispatch } from '../runtime/nanohost-session-dispatch.js';
import * as productTurn from '../runtime/product-turn-start.js';
import {
  getWorkerStorageBinding,
  getWorkerStorageParticipant,
  getWorkerStoragePlacement,
  listWorkerStorageBindings,
  prepareWorkerStorageContributor,
  type WorkerStorageBinding,
  workerStorageSchedulerRows,
} from '../runtime/worker-storage-binding-records.js';
import { type CoreDb, serverStoragePath } from '../storage/db.js';
import {
  currentAdmittedTestNanoHostOwner,
  currentAdmittedTestNanoHostStorage,
  readAdmittedTestNanoHost,
} from './admitted-nanohost.js';
import { createTestAgentSetup, createTestGatewayConfig } from './agent-environment.js';
import { testEntityId } from './entity-ids.js';
import {
  factoryLoginProviderReadiness,
  installFactoryLoginCreatePeer,
  type ModeledRetainedVolume,
} from './nanohost-retained-peer.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from './native-environment.js';
import { createNativeTaskAdmissionFixture } from './native-task-admission.js';
import { TEST_WORKER_RELEASE_IDENTITY } from './release-identity.js';

/** A contributor that the deleting actor cannot inspect. */
const hiddenContributor = { responsibleUserId: 'removed-user', threadId: 'private-thread' };

const layout = {
  family: null,
  version: null,
  uid: 1000,
  gid: 1000,
  workingDirectory: '/workspace',
  platform: { architecture: 'amd64' as const, os: 'linux' as const },
  targets: [{ target: '/workspace' }],
};

export type DeletionStorageFault = 'unsupported-schema' | 'invalid-targets' | 'orphan-contributor';

/** Root and user owned by the surrounding Workspace route fixture. */
interface DeletionStorageFixture {
  readonly coreDb: CoreDb;
  readonly workspace: { readonly id: string };
  readonly actorId: string;
  readonly store: FsStore;
  readonly app: ReturnType<typeof createApp>;
}

/** Identifies the exact held generation the surrounding deletion case observes. */
export type PlantedDeletionStorage = Pick<
  WorkerStorageBinding,
  'storageRef' | 'revision' | 'state'
>;

/** Applies the same Workspace, contributor and Thread checks as the public environment list. */
export function deletionStorageAudience(f: DeletionStorageFixture) {
  return ({
    workspaceId,
    responsibleUserId,
    threadId,
  }: WorkerStorageBinding['contributors'][number]) =>
    workspaceId === f.workspace.id &&
    responsibleUserId === f.actorId &&
    isThreadIdVisible(f.store, workspaceId, threadId, responsibleUserId, false, 'thread.read');
}

function requiredOwner(coreDb: CoreDb) {
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!owner) throw new Error('Deletion storage requires its admitted NanoHost owner.');
  return owner;
}

/** Reserves the generation, claim and contributor together through the admitted Native writer. */
export async function reserveDeletionStorage(
  coreDb: CoreDb,
  workspaceId: string,
  shape: 'reserved' | 'unknown'
) {
  const target = await recordTestNativeRuntimeTarget(coreDb);
  if (!target.physicalEpoch) throw new Error('Deletion storage requires a ready Host.');
  const owner = requiredOwner(coreDb);
  const now = new Date().toISOString();
  const attemptId = allocateEntityId('attempt');
  const storageRef = allocateEntityId('wst');
  const selection = {
    storageRef,
    workspaceId,
    expectedRevision: 1,
    runtimeTargetId: target.targetId,
    deploymentId: target.deploymentId,
    layout,
    agentSessionId: 'former-session',
    ...hiddenContributor,
    purpose: 'work' as const,
    now,
  };
  const contributor = prepareWorkerStorageContributor(
    { storageRef, workspaceId, contributors: [] },
    { ...selection, authorizeContributor: () => false },
    now,
    1
  );
  const fixtureDigest = `sha256:${'a'.repeat(64)}`;
  const reservation = {
    ...selection,
    kind: 'create-and-reserve' as const,
    authorizedContributorRefs: [contributor.contributorRef],
    placement: {
      createAttemptId: attemptId,
      createOperationId: `create:${attemptId}`,
      createPayloadDigest: fixtureDigest,
      createPrincipalRef: 'deletion-fixture',
      createDeadline: new Date(Date.parse(now) + 60_000).toISOString(),
      providerGatewayRef: 'deletion-fixture',
      providerWorkspace: 'deletion-fixture',
      providerMappingVersion: 1 as const,
      providerRequestUuid: null,
      target: {
        identityId: target.identityId,
        deploymentId: target.deploymentId,
        connectionGeneration: target.connectionGeneration,
        originHostEpochId: target.physicalEpoch,
      },
      projection: {
        sandboxBindingRef: `sandbox:${attemptId}`,
        sandboxIntegrationBindingRef: `integration:${attemptId}`,
        sandboxCompatibilityKey: fixtureDigest,
        imageDigest: fixtureDigest,
        environmentClass: 'deletion',
        maxOpenSessions: 2,
        maxHarnesses: 2,
        maxActiveTurns: 1,
      },
    },
  };
  // These deletion tests begin at Native ingress. Admit only this fixture's original request;
  // keep the production transaction, capacity checks, participant and contributor writers.
  const admitted = await prepareNanoHostOwner(coreDb, {
    enabled: () => true,
    verifyStorageBinding: (candidate) => isDeepStrictEqual(candidate, reservation),
  });
  if (admitted.state !== 'ready')
    throw new Error('Reservation fixture could not join the Native owner.');
  const reserved = await admitted.value.owner.workerStorageBinding(reservation);
  const binding =
    shape === 'reserved'
      ? reserved
      : await owner.workerStorageBinding({
          kind: 'mark-unknown',
          storageRef,
          expectedRevision: reserved.revision,
          attachmentGeneration: reserved.attachmentGeneration,
        });
  readAdmittedTestNanoHost(coreDb, (sqlite) => {
    const placement = getWorkerStoragePlacement({ sqlite }, { createAttemptId: attemptId });
    const participant = getWorkerStorageParticipant({ sqlite }, { admissionAttemptId: attemptId });
    if (
      binding.attachmentGeneration !== 1 ||
      placement?.storageRef !== storageRef ||
      placement.writerGeneration !== binding.attachmentGeneration ||
      placement.releaseProofRef !== null ||
      participant?.storageRef !== storageRef ||
      participant.attachmentGeneration !== binding.attachmentGeneration ||
      participant.releaseProofRef !== null
    )
      throw new Error('Deletion fixture lacks its held reservation claim and participant.');
  });
  return binding;
}

/** Makes an actual detached generation using two App Turns on one slot and an authenticated Host peer. */
async function qualifyDeletionStorage(f: DeletionStorageFixture) {
  const { coreDb, actorId } = f;
  // The temporary App must not replace the deletion Store's policy publisher.
  const store = new FsStore({ dataRoot: coreDb.dataRoot });
  const agent = createTestAgentSetup({
    requiredCapabilities: ['trusted-worker-inference-relay'],
  }).manifest;
  await admitTestNativeEnvironmentForRoot(coreDb, agent);
  const hostId = testEntityId('host', 'deletion-retained-peer');
  const target = await recordTestNativeRuntimeTarget(coreDb, 'target_local', {
    identityId: hostId,
  });
  await requiredOwner(coreDb).enrollTransport({
    kind: 'enroll',
    actor: { kind: 'local', userId: actorId },
    record: {
      tokenId: testEntityId('nhtok', 'deletion-retained-peer'),
      tokenHash: `sha256:${'e'.repeat(64)}`,
      ownerNanoHostIdentityId: hostId,
      deploymentId: target.deploymentId,
      responsibleServerAdminActorId: actorId,
      expiresAt: '2099-01-01T00:00:00.000Z',
    },
  });
  const successorResponse = await f.app.request('/api/app/operations/workspace.create', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-openkit-request-id': randomUUID() },
    body: JSON.stringify({ name: 'Evict the original Worker storage' }),
  });
  if (!successorResponse.ok)
    throw new Error(`Successor Workspace setup returned ${successorResponse.status}.`);
  const { id: successor } = (await successorResponse.json()) as { id: string };
  const config = createInMemoryRuntimeConfigSnapshot({
    ...loadRuntimeConfig(coreDb.dataRoot),
    dataRoot: coreDb.dataRoot,
    agentManifests: [agent],
    gatewayConfig: createTestGatewayConfig(),
    providerRegistry: new ProviderRegistry([
      {
        id: 'agent-openrouter',
        displayName: 'Test peer',
        kind: 'local',
        models: ['openai/gpt-5.2'],
      },
    ]),
  });
  const authority = createNanoHostTransportSessionAuthority();
  const dispatch = createNanoHostSessionDispatch({ coreDb, sessionAuthority: authority });
  const enqueue = dispatch.effect.bind(dispatch);
  const native = await createNativeTaskAdmissionFixture(coreDb, store, {
    readRuntimeConfig: () => config,
    nanoHostSessionDispatch: dispatch,
  });
  const storage = currentAdmittedTestNanoHostStorage(coreDb)!;
  const app = createApp({
    coreDb,
    dataRoot: coreDb.dataRoot,
    store,
    mode: 'local',
    localUserId: actorId,
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    fileAdmission: native.fileAdmission,
    nanoHostSessionDispatch: dispatch,
    nanoHostStorage: { state: 'ready', value: storage },
    workerControlGateway: native.workerControlGateway,
    turnExecutor: native.executor,
    // Match the Factory settings used by admission and by the release pump.
    runtimeConfigManager: createRuntimeConfigManager({
      dataRoot: coreDb.dataRoot,
      initialSnapshot: config,
    }),
  });
  const connected = Promise.withResolvers<object>();
  const server = createServer((incoming, response) => {
    connected.resolve(readNanoHostPhysicalConnectionContext(incoming)!);
    response.writeHead(204).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Deletion Host fixture has no port.');
  const client = connect(`http://127.0.0.1:${address.port}`);
  const admissions = vi.spyOn(productTurn, 'observeTurnAdmission');
  try {
    const stream = client.request({ ':method': 'POST', ':path': '/' });
    const ended = once(stream, 'end');
    stream.resume();
    stream.end();
    const physical = await connected.promise;
    await ended;
    authority.admit({
      identityId: target.identityId,
      connectionGeneration: target.connectionGeneration,
      physicalConnection: physical,
    });
    await dispatch.readiness?.(physical, factoryLoginProviderReadiness(target.physicalEpoch), {
      ...target,
      coreDb,
      nativeStorage: storage,
    });
    installFactoryLoginCreatePeer(
      dispatch,
      () => physical,
      enqueue,
      new Map<string, ModeledRetainedVolume>()
    );
    const request = (operation: string, input: object) => {
      const requestId = randomUUID();
      return app.request(`/api/app/operations/${operation}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-openkit-request-id': requestId },
        body: JSON.stringify({ ...input, requestId }),
      });
    };
    const create = async (operation: 'thread.create', input: object) => {
      const response = await request(operation, input);
      if (!response.ok)
        throw new Error(`Deletion storage ${operation} returned ${response.status}.`);
      return ((await response.json()) as { id: string }).id;
    };
    const turn = async (workspaceId: string) => {
      const threadId = await create('thread.create', {
        workspaceId,
        name: 'Worker storage setup',
        visibility: 'workspace',
      });
      const prior = admissions.mock.results.length;
      const response = await request('turn.start', {
        workspaceId,
        threadId,
        agentId: agent.id,
        input: 'Complete this Turn.',
      });
      if (response.status !== 202)
        throw new Error(
          `Deletion storage Turn returned ${response.status}: ${await response.text()}`
        );
      const { id } = (await response.json()) as { id: string };
      const result = admissions.mock.results[prior];
      if (result?.type !== 'return')
        throw new Error('Deletion storage Turn has no observed closeout.');
      const work = native.executionFor(id);
      if (
        await Promise.race([
          work.launched.promise.then(() => true),
          result.value.closeout.then(() => false),
        ])
      ) {
        await native.waitForStartup(id);
        work.completion.resolve();
        await work.execution;
      }
      await result.value.closeout;
      if (store.getTurnById(id)?.status !== 'completed')
        throw new Error('Deletion storage Turn did not complete.');
    };
    const read = () =>
      readAdmittedTestNanoHost(coreDb, (sqlite) =>
        listWorkerStorageBindings(
          { sqlite },
          { workspaceId: f.workspace.id, authorizeContributor: deletionStorageAudience(f) }
        )
      ).find(({ state }) => state === 'attached' || state === 'idle');
    await turn(f.workspace.id);
    const original = read();
    if (!original || original.state !== 'attached')
      throw new Error('Deletion storage did not attach its original placement.');
    await turn(successor);
    const idle = read();
    if (
      !idle ||
      idle.state !== 'idle' ||
      idle.storageRef !== original.storageRef ||
      idle.attachmentGeneration !== original.attachmentGeneration ||
      idle.attachmentGeneration < 1
    ) {
      throw new Error('Deletion storage did not release its original generation.');
    }
    return {
      idle,
      async purge() {
        const response = await request('worker-environment.purge', {
          workspaceId: f.workspace.id,
          storageRef: idle.storageRef,
          expectedRevision: idle.revision,
          confirmation: `purge-worker-environment:${idle.storageRef}:${idle.revision}`,
        });
        if (response.status !== 200)
          throw new Error(`Setup purge returned ${response.status}: ${await response.text()}`);
      },
      restore: async () => {
        admissions.mockRestore();
        await native.restore();
        dispatch.close?.();
        client.destroy();
        server.close();
      },
    };
  } catch (error) {
    admissions.mockRestore();
    await native.restore();
    dispatch.close?.();
    client.destroy();
    server.close();
    throw error;
  }
}

/** Leaves the generation idle, or commits its exact pending purge without delivering the effect. */
export async function releaseDeletionStorage(
  f: DeletionStorageFixture,
  shape: 'idle' | 'purge-pending'
) {
  const fixture = await qualifyDeletionStorage(f);
  try {
    const { idle } = fixture;
    const binding =
      shape === 'idle'
        ? idle
        : await requiredOwner(f.coreDb).reserveStoragePurge(
            {
              kind: 'purge-pending',
              storageRef: idle.storageRef,
              expectedRevision: idle.revision,
              schedulerRows: workerStorageSchedulerRows(f.coreDb, idle.storageRef, f.workspace.id),
            },
            () => idle.contributors.every(deletionStorageAudience(f))
          );
    return binding;
  } finally {
    await fixture.restore();
  }
}

/** Purges real storage first, then returns the explicit fault that resurrects its prior metadata. */
export async function prepareLateDeletionStorageFault(f: DeletionStorageFixture) {
  const fixture = await qualifyDeletionStorage(f);
  try {
    await fixture.purge();
  } finally {
    await fixture.restore();
  }
  const { idle } = fixture;
  return () => {
    const sqlite = openCorruptionHandle(f.coreDb);
    try {
      // RAW-SQL(corruption): roll a proved purged record back to its qualified idle state during deletion or retry; admission cannot resurrect purged storage.
      const changed = sqlite
        .prepare(
          `UPDATE worker_storage_bindings SET state='idle', purged_at=NULL, revision=?, updated_at=? WHERE storage_ref=? AND state='purged' AND attachment_generation=?`
        )
        .run(idle.revision, idle.updatedAt, idle.storageRef, idle.attachmentGeneration);
      if (changed.changes !== 1)
        throw new Error('Late retained storage fault lost its purged original.');
      const binding = getWorkerStorageBinding({ sqlite }, { storageRef: idle.storageRef });
      if (!binding) throw new Error('Late retained storage fault has no binding.');
      return binding;
    } finally {
      sqlite.close();
    }
  };
}

function openCorruptionHandle(coreDb: CoreDb) {
  const sqlite = new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), {
    fileMustExist: true,
  });
  sqlite.pragma('busy_timeout = 5000');
  return sqlite;
}

/** Damages one lawful binding so absence proof fails closed. */
export function damageDeletionStorageRecord(coreDb: CoreDb, kind: DeletionStorageFault): void {
  const sqlite = openCorruptionHandle(coreDb);
  try {
    if (kind === 'orphan-contributor') {
      sqlite.pragma('foreign_keys = OFF');
      // RAW-SQL(corruption): orphan one retained contributor without cascading its history.
      const deleted = sqlite.prepare('DELETE FROM worker_storage_bindings').run();
      if (deleted.changes !== 1)
        throw new Error(`Orphan fault deleted ${deleted.changes} bindings.`);
      return;
    }
    let sql: string;
    if (kind === 'unsupported-schema') {
      // RAW-SQL(corruption): retain an unsupported version the product writer cannot emit.
      sql = "UPDATE worker_storage_bindings SET schema_version = 999 WHERE state = 'idle'";
    } else {
      // RAW-SQL(corruption): retain invalid targets the product writer cannot emit.
      sql = "UPDATE worker_storage_bindings SET targets_json = 'invalid' WHERE state = 'idle'";
    }
    const changed = sqlite.prepare(sql).run();
    if (changed.changes !== 1)
      throw new Error(`Deletion storage fault changed ${changed.changes} bindings.`);
  } finally {
    sqlite.close();
  }
}
