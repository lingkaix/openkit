import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { connect, createServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrepareWorkerEnvironmentResponse } from '@openkit/app-api-schemas';
import type { HostDesiredSet, HostObjectStatus } from '@openkit/worker-protocol';
import { afterEach, expect, it, vi } from 'vitest';
import { settlePreparedNanoHostImage } from '../app.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import {
  createNanoHostSessionDispatch,
  type NanoHostSessionDispatch,
} from '../runtime/nanohost-session-dispatch.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createAppWithLocalIdentity } from '../test-support/app.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import {
  admitTestNativeEnvironmentForRoot,
  transitionTestNativeRuntimeTargetFields,
} from '../test-support/native-environment.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { operationRequest } from '../test-support/operation-request.js';
import type { FixtureEffect } from '../test-support/preparation-image-peer.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { TEST_CREATE_RECEIPT_STORE_ID } from '../test-support/stock-nanohost-peer.js';
import { createTestCoreDb, disposeTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { ensureUserQuickChatWorkspace } from '../workspace-membership.js';

const imageDigest = `sha256:${'d'.repeat(64)}`;
const mismatch = { sourceCommit: 'b'.repeat(40), releaseTag: null };
const safeMessage =
  'Worker build identity is absent, invalid or different from the running Core release.';
const fixtures: Array<{
  root: string;
  coreDb: ReturnType<typeof createTestCoreDb>;
  stop?: () => Promise<void>;
}> = [];

afterEach(async () => {
  for (const fixture of fixtures) await fixture.stop?.();
  for (const { root, coreDb } of fixtures.splice(0)) await disposeTestStore(root, coreDb);
});

/** Admits one real NanoHost Ready session on Core and models only the Host image effect replies. */
async function openAdmittedImageDispatch(
  coreDb: ReturnType<typeof createTestCoreDb>,
  effect: (request: FixtureEffect) => Promise<unknown>
) {
  const target = {
    deploymentId: readDataRootLayoutMarker(coreDb.dataRoot).deploymentId,
    identityId: 'target_local',
    targetId: 'target_local',
  };
  const allocated = await transitionTestNativeRuntimeTargetFields('allocate', coreDb, {
    ...target,
    observedAt: new Date().toISOString(),
  });
  const nanoHostStorage = await openAdmittedTestNanoHost(coreDb);
  const barrier =
    nanoHostStorage.value.v2?.publicationBarrier ?? nanoHostStorage.value.publicationBarrier;
  if (!barrier) throw new Error('Missing publication barrier for image fixture.');
  const authority = createNanoHostTransportSessionAuthority();
  authority.bindPublicationBarrier!(barrier);
  const dispatch = createNanoHostSessionDispatch({
    coreDb,
    nativeStorage: nanoHostStorage,
    sessionAuthority: authority,
    settlePreparedImage: (input) => settlePreparedNanoHostImage(coreDb, nanoHostStorage, input),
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
  if (!address || typeof address === 'string') throw new Error('Missing H2 loopback endpoint.');
  const client = connect(`http://127.0.0.1:${address.port}`);
  client.request({ ':method': 'POST', ':path': '/' }).end();
  const peer = await ready.promise;
  const session = {
    connectionGeneration: allocated.connectionGeneration,
    physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
    receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
  };
  authority.admit({
    physicalConnection: peer,
    identityId: target.identityId,
    connectionGeneration: session.connectionGeneration,
  });
  await dispatch.readiness!(
    peer,
    Buffer.from(
      JSON.stringify(
        testNanoHostReadiness(
          session.physicalEpoch,
          session.connectionGeneration,
          session.receiptStoreId
        )
      )
    ),
    { coreDb, ...target, nativeStorage: nanoHostStorage.value }
  );
  const exchange = dispatch.objectExchange;
  let seq = 0;
  let appliedRevision = 0;
  const held = new Map<string, HostObjectStatus>();
  const sync = async (update?: HostObjectStatus): Promise<HostDesiredSet> => {
    if (update) held.set(update.id, update);
    const reply = await exchange.exchange(
      peer,
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          session,
          seq: ++seq,
          appliedRevision,
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects: [...held.values()],
        })
      )
    );
    appliedRevision = reply.revision;
    for (const object of reply.objects) {
      if (object.want === 'forget') {
        held.delete(object.id);
      } else if (!held.has(object.id)) {
        held.set(object.id, { id: object.id, kind: object.kind, phase: 'queued', waitsFor: [] });
      }
    }
    return reply;
  };
  const boundDispatch: NanoHostSessionDispatch = {
    ...dispatch,
    objectExchange: {
      ...exchange,
      async runImageObject(input) {
        if (input.operation !== 'image.inspect') return exchange.runImageObject(input);
        const { objectId: id } = await exchange.admitImageObject(input);
        await sync();
        const observed = (await effect({ kind: 'image.inspect' })) as Record<string, unknown>;
        await sync({ id, kind: 'image', phase: 'succeeded', attempt: 1, result: observed });
        return exchange.waitForImageObject({ objectId: id, signal: input.signal });
      },
      async waitForImageObject(input) {
        const prior = await exchange.readImageObjectStatus(input.objectId, input.targetId);
        if (prior?.want === 'run') {
          const operation = prior.settlementMeta?.operation;
          if (operation !== 'image.acquire' && operation !== 'image.build') {
            throw new Error('Missing admission metadata.');
          }
          await sync();
          const start = Date.now();
          await sync({
            id: input.objectId,
            kind: 'image',
            phase: 'attempting',
            attempt: 1,
            step: operation,
            startedAtMs: start,
            deadlineMs: start + 900_000,
          });
          const result = (await effect({ kind: operation })) as Record<string, unknown>;
          await sync({
            id: input.objectId,
            kind: 'image',
            phase: 'succeeded',
            attempt: 1,
            result,
          });
        }
        return exchange.waitForImageObject(input);
      },
    },
  };
  return {
    dispatch: boundDispatch,
    nanoHostStorage,
    async stop() {
      await authority.closeAllPhysicalConnections();
      client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Uses the actual App, private administration products and image result settlement. */
async function administrationFixture() {
  const root = mkdtempSync(join(tmpdir(), 'worker-release-public-'));
  const store = await createDemoStore({ dataRoot: root });
  const coreDb = createTestCoreDb(root);
  const owned: (typeof fixtures)[number] = { root, coreDb };
  fixtures.push(owned);
  const userId = ensureLocalUser(coreDb);
  await ensureUserQuickChatWorkspace({ coreDb, store, userId });
  const home = await store.ensureQuickChatWorkspace(userId);
  const thread = await store.createThread(home.id, 'Administration', undefined, 'administration', {
    privateOwnerUserId: userId,
    visibility: 'private',
  });
  const fileId = 'agents/codex.agent.jsonc';
  const initial = readFileSync(join(root, 'config', fileId), 'utf8');
  let releaseIdentity = TEST_WORKER_RELEASE_IDENTITY as {
    sourceCommit: string;
    releaseTag: string | null;
  };
  const effects: FixtureEffect[] = [];
  const { dispatch, nanoHostStorage, stop } = await openAdmittedImageDispatch(
    coreDb,
    async (request) => {
      effects.push(request);
      if (request.kind === 'image.acquire') {
        return { digest: imageDigest };
      }
      if (request.kind === 'image.inspect')
        return {
          digest: imageDigest,
          releaseIdentity,
          platform: { architecture: 'amd64', os: 'linux' },
          storageLayout: {
            family: 'openkit-worker',
            gid: 1000,
            uid: 1000,
            version: '1',
            targets: [{ target: '/sandbox' }, { target: '/workspace' }],
            workingDirectory: '/tmp/openkit-bootstrap',
          },
          environmentDefaults: {
            defaultsDigest: `sha256:${createHash('sha256').update('{}').digest('hex')}`,
            values: {},
          },
        };
      throw new Error(`Unexpected release witness effect: ${request.kind}`);
    }
  );
  owned.stop = stop;
  const app = createAppWithLocalIdentity({
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    coreDb,
    dataRoot: root,
    store,
    nanoHostStorage,
    nanoHostSessionDispatch: dispatch,
    llmGatewayDispatcher: {
      async createResponses() {
        throw new Error('Environment administration must not dispatch a model.');
      },
    },
  });
  const prepare = () =>
    app.request(
      ...operationRequest(
        'worker-environment.prepare',
        {},
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            administrationThreadId: thread.id,
            configuration: {
              expectedRevision: `sha256:${createHash('sha256').update(initial).digest('hex')}`,
              fileId,
            },
            declaration: {
              kind: 'reference',
              pullPolicy: 'if-not-present',
              ref: 'registry.example.com/openkit/worker:release-witness',
            },
            replaceNow: null,
            requestId: randomUUID(),
            target: { agentId: 'agent_codex_host', kind: 'agent' },
          }),
        }
      )
    );
  const readTurn = (handle: { readonly turnId: string; readonly workspaceId: string }) =>
    app.request(
      ...operationRequest(
        'turn.read',
        {},
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            threadId: thread.id,
            turnId: handle.turnId,
            workspaceId: handle.workspaceId,
          }),
        }
      )
    );
  return {
    app,
    effects,
    initial,
    filePath: join(root, 'config', fileId),
    prepare,
    readTurn,
    changeImageRelease() {
      releaseIdentity = mismatch;
    },
  };
}

it('returns the trusted incompatibility from public preparation before accepting image defaults', async () => {
  const f = await administrationFixture();
  f.changeImageRelease();
  const response = await f.prepare();
  expect(response.status).toBe(202);
  const handle = (await response.json()) as { turnId: string; workspaceId: string };
  await vi.waitFor(
    async () =>
      expect(await (await f.readTurn(handle)).json()).toMatchObject({
        status: 'failed',
        preparation: { state: 'failed' },
        error: { code: 'worker_release_incompatible', message: safeMessage },
      }),
    { timeout: 5000 }
  );
  expect(f.effects.map((effect) => effect.kind)).toEqual(['image.acquire', 'image.inspect']);
  expect(readFileSync(f.filePath, 'utf8')).toBe(f.initial);
});

it('returns the trusted incompatibility from public activation after a genuine successful preparation', async () => {
  const f = await administrationFixture();
  const preparation = await f.prepare();
  expect(preparation.status).toBe(202);
  const handle = (await preparation.json()) as { turnId: string; workspaceId: string };
  let prepared!: PrepareWorkerEnvironmentResponse;
  await vi.waitFor(
    async () => {
      const view = (await (await f.readTurn(handle)).json()) as {
        preparation?: { result?: PrepareWorkerEnvironmentResponse; state: string };
      };
      expect(view.preparation?.state).toBe('resolved');
      prepared = view.preparation!.result!;
    },
    { timeout: 5000 }
  );
  f.effects.length = 0;
  f.changeImageRelease();
  const response = await f.app.request(
    ...operationRequest(
      'worker-environment.activate',
      {},
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          affectedStorage: prepared.affectedStorage,
          configuration: prepared.configuration,
          confirmation: prepared.activationConfirmation,
          replaceNow: prepared.replaceNow,
          requestId: randomUUID(),
          resolvedCandidate: prepared.resolvedCandidate,
          target: prepared.target,
        }),
      }
    )
  );
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    code: 'worker_release_incompatible',
    message: safeMessage,
  });
  expect(f.effects.map((effect) => effect.kind)).toEqual(['image.inspect']);
  expect(readFileSync(f.filePath, 'utf8')).toBe(f.initial);
});

it('publishes the specific incompatibility on the public failed Turn before native material delivery', async () => {
  const root = mkdtempSync(join(tmpdir(), 'worker-release-turn-'));
  const store = await createDemoStore({ dataRoot: root });
  const coreDb = createTestCoreDb(root);
  const owned: (typeof fixtures)[number] = { root, coreDb };
  fixtures.push(owned);
  const ownerUserId = ensureLocalUser(coreDb);
  recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: DEMO_WORKSPACE_ID });
  const agent = createTestAgentSetup({
    imageRef: imageDigest,
    requiredCapabilities: ['trusted-worker-inference-relay'],
  });
  const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, agent.manifest);
  const configuration = createInMemoryRuntimeConfigSnapshot({
    ...loadRuntimeConfig(root),
    agentManifests: [agent.manifest],
    gatewayConfig: createTestGatewayConfig(),
    providerRegistry: new ProviderRegistry([
      {
        id: 'agent-openrouter',
        displayName: 'Release witness',
        kind: 'local',
        models: ['openai/gpt-5.2'],
      },
    ]),
  });
  const native = await createNativeTaskAdmissionFixture(coreDb, store, {
    releaseIdentity: mismatch,
    readRuntimeConfig: () => configuration,
  });
  const entered: Array<{ turnId: string; work: Promise<void> }> = [];
  const start = native.executor.startTurn.bind(native.executor);
  native.executor.startTurn = (...args) => {
    const work = start(...args);
    entered.push({ turnId: args[1], work });
    void work.catch(() => undefined);
    return work;
  };
  owned.stop = async () => {
    for (const execution of entered) native.executionFor(execution.turnId).completion.resolve();
    await Promise.allSettled(entered.map((execution) => execution.work));
    await native.restore();
  };
  const app = createAppWithLocalIdentity({
    nanoHostStorage,
    releaseIdentity: mismatch,
    coreDb,
    dataRoot: root,
    store,
    agentManifests: [agent.manifest],
    gatewayConfig: configuration.gatewayConfig,
    providerRegistry: configuration.providerRegistry,
    openKitConfig: { defaults: { defaultAgentId: agent.manifest.id } },
    fileAdmission: native.fileAdmission,
    workerControlGateway: native.workerControlGateway,
    turnExecutor: native.executor,
  });
  const response = await app.request(
    ...operationRequest(
      'turn.start',
      {},
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          input: 'Refuse an incompatible Worker image.',
          requestId: randomUUID(),
          threadId: DEMO_THREAD_ID,
          workspaceId: DEMO_WORKSPACE_ID,
        }),
      }
    )
  );
  const turn = (await response.json()) as { id: string };
  expect(response.status, JSON.stringify(turn)).toBe(202);
  await vi.waitFor(() => expect(entered).toHaveLength(1));
  await Promise.allSettled(entered.map((execution) => execution.work));
  expect(native.effects.map((effect) => effect.kind)).toEqual(['image.acquire', 'image.inspect']);
  const read = await app.request(
    ...operationRequest('turn.read', {
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: DEMO_THREAD_ID,
      turnId: turn.id,
    })
  );
  expect(read.status).toBe(200);
  expect(await read.json()).toMatchObject({
    id: turn.id,
    status: 'failed',
    error: { code: 'worker_release_incompatible', message: safeMessage },
  });
});
