import { once } from 'node:events';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import type { AuthVariables } from '../auth/middleware.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import {
  createNanoHostSessionDispatch,
  type NanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
} from '../runtime/nanohost-session-dispatch.js';
import {
  currentAdmittedTestNanoHostStorage,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import {
  postStockNanoHost,
  TEST_CREATE_RECEIPT_STORE_ID,
} from '../test-support/stock-nanohost-peer.js';

function admittedReadinessTarget<Target extends { readonly coreDb: ReturnType<typeof openCoreDb> }>(
  target: Target
) {
  const nativeStorage = currentAdmittedTestNanoHostStorage(target.coreDb);
  return nativeStorage ? { ...target, nativeStorage } : target;
}

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import {
  createNativeCommandTurn,
  createNativeTaskAdmissionFixture,
} from '../test-support/native-task-admission.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  ControlStoreWorkerError,
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { openCoreDb } from './db.js';
import { applyMigrations } from './migrate.js';
import { readSandboxRuntimeRecordsByCreateRequestId } from './test-support/desired-settle-witness-allocation.fixture.js';

it.each([
  [
    'S10 a lost Native reservation reply reads back the original committed allocation without withdrawal',
    'native',
  ],
  ['S10 a refusal before the allocation write leaves no desired Sandbox', 'denied'],
  ['S10 an uninterrupted allocation admits the Sandbox', 'allow'],
] as const)('%s', async (_title, mode) => {
  const root = mkdtempSync(join(tmpdir(), 'resident-replacement-'));
  const coreDb = openCoreDb(root);
  let h2client: ReturnType<typeof connectHttp2> | undefined;
  const authority = createNanoHostTransportSessionAuthority();
  const connected = Promise.withResolvers<object>();
  let effectListener: ReturnType<typeof getRequestListener> | undefined;
  const server = createHttp2Server((request, response) => {
    if (request.url !== '/' && effectListener) {
      void effectListener(request, response);
      return;
    }
    const physical = readNanoHostPhysicalConnectionContext(request);
    if (!physical) connected.reject(new Error('Actual native H2 identity is unavailable.'));
    else connected.resolve(physical);
    response.writeHead(204).end();
  });
  const stockTransport = (dispatch: NanoHostSessionDispatch) => {
    const app = new Hono<{ Variables: AuthVariables }>();
    registerNanoHostSessionEffectRoutes({ app, dispatch });
    effectListener = getRequestListener(app.fetch);
    return {
      dispatch,
      post: (path: string, body: Readonly<Record<string, unknown>>) =>
        postStockNanoHost(h2client, path, body),
    };
  };
  const readyStock = async (dispatch: NanoHostSessionDispatch) => {
    const target = await recordTestNativeRuntimeTarget(coreDb);
    if (!h2client) {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('H2 fixture has no address.');
      h2client = connectHttp2(`http://127.0.0.1:${address.port}`);
      const stream = h2client.request({ ':method': 'POST', ':path': '/' });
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
    }
    const physical = await connected.promise;
    if (!dispatch.readiness) throw new Error('Actual dispatcher readiness is unavailable.');
    await dispatch.readiness(
      physical,
      Buffer.from(
        JSON.stringify(
          testNanoHostReadiness(
            target.physicalEpoch!,
            target.connectionGeneration + 1,
            TEST_CREATE_RECEIPT_STORE_ID
          )
        )
      ),
      admittedReadinessTarget({
        coreDb,
        targetId: target.targetId,
        deploymentId: target.deploymentId,
        identityId: target.identityId,
      })
    );
    return { target, physical };
  };

  let native: Awaited<ReturnType<typeof createNativeTaskAdmissionFixture>> | undefined;
  try {
    applyMigrations(coreDb);
    const userId = ensureLocalUser(coreDb);
    const actor = { kind: 'user', id: userId } as const;
    const manifests = ['agent_original', 'agent_successor'].map(
      (agentId) =>
        createTestAgentSetup({
          agentId,
          // An Agent name alone no longer requires physical retirement under custody.
          imageRef: `sha256:${'a'.repeat(64)}`,
          requiredCapabilities: ['trusted-worker-inference-relay'],
        }).manifest
    );
    for (const manifest of manifests) await admitTestNativeEnvironmentForRoot(coreDb, manifest);

    const workspaceId = DEMO_WORKSPACE_ID;
    const threadId = DEMO_THREAD_ID;
    const store = await createDemoStore({ dataRoot: root, knowledge: [] });
    await shutdownControlStoreWorkerClient();
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
    const configuration = createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(root),
      dataRoot: root,
      agentManifests: manifests,
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Resident replacement fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
    const reopened = await reopenAdmittedTestNanoHost(coreDb);
    const barrier = reopened.value.v2?.publicationBarrier ?? reopened.value.publicationBarrier;
    if (barrier) authority.bindPublicationBarrier?.(barrier);
    const dispatch = createNanoHostSessionDispatch({
      coreDb,
      nativeStorage: reopened,
      sessionAuthority: authority,
    });
    const transport = stockTransport(dispatch);
    const { target, physical } = await readyStock(dispatch);
    const offers: string[] = [];
    let dropped = false;
    native = await createNativeTaskAdmissionFixture(coreDb, store, {
      shareDesiredLifecycle: true,
      readIdlePeer: () => {
        if (!h2client) throw new Error('Actual native H2 client is unavailable.');
        const connectionId = authority.connectionId!(physical);
        if (!connectionId) throw new Error('Actual native H2 connection is unbound.');
        return { dispatch, client: h2client, connectionId };
      },
      afterStorageReservation(createRequestId) {
        offers.push(createRequestId);
        if (mode === 'native' && !dropped) {
          dropped = true;
          throw new ControlStoreWorkerError('commit-unknown', 'unknown');
        }
      },
      readRuntimeConfig: () => configuration,
      stockCreateTransport: transport,
    });

    const publish = async (label: string, agentId: string) => {
      const text = `Ordinary ${label} Turn in the same Thread.`;
      const requestId = testEntityId('tu', `resident-${label}-request`).slice(3);
      const { turn } = await createNativeCommandTurn(
        store,
        { requestId, agentId },
        workspaceId,
        threadId,
        text,
        actor,
        undefined,
        { status: 'pending', executorKind: 'worker' }
      );
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        requestId,
        queueEntryId: `resident-${label}`,
        requestedAgentId: agentId,
        workspaceId,
        threadId,
        turnId: turn.id,
        text,
        triggerActor: actor,
      });
      return {
        entry,
        attemptId: testEntityId('attempt', `resident-${label}`),
        launchId: testEntityId('launch', `resident-${label}`),
      };
    };
    const first = await publish('original', manifests[0]!.id);

    const client = getControlStoreWorkerClient(),
      publishCoreClassified = client.coreJournalClassified.bind(client);
    const nativeRows = (id: string) => readSandboxRuntimeRecordsByCreateRequestId(coreDb, id);
    const sync = async () => {
      const { nextStockExchangeSeq } = await import('../test-support/stock-nanohost-peer.js');
      return dispatch.objectExchange!.exchange(
        physical,
        Buffer.from(
          JSON.stringify({
            schemaVersion: 1,
            session: {
              physicalEpoch: target.physicalEpoch,
              connectionGeneration: target.connectionGeneration,
              receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
            },
            seq: nextStockExchangeSeq(coreDb, { ...target, physicalEpoch: target.physicalEpoch! }),
            appliedRevision: 0,
            health: { status: 'healthy', ownerReviewLagMs: 0 },
            objects: [],
          })
        )
      );
    };
    const classifiedSpy = vi
      .spyOn(client, 'coreJournalClassified')
      .mockImplementation(async (...args) => {
        const input = args[1];
        if (
          mode === 'denied' &&
          input.kind === 'host-desired-objects' &&
          input.mutation.kind === 'admit-sandbox-allocation'
        )
          throw new Error('denied before Core commit');
        return publishCoreClassified(...args);
      });
    const result = await native
      .admitTurn(first.entry, { ...first, candidateLaunchId: first.launchId })
      .then(
        async (v) => {
          await v.complete();
          return 'completed';
        },
        (e) => e
      )
      .finally(() => {
        classifiedSpy.mockRestore();
      });
    if (mode === 'allow') {
      expect(result).toBe('completed');
      return;
    }
    if (mode === 'denied') {
      await sync();
      expect(
        coreDb.sqlite.prepare("SELECT want FROM host_desired_objects WHERE kind='sandbox'").all()
      ).toEqual([]);
      return;
    }
    expect(dropped).toBe(true);
    expect(offers).toHaveLength(1);
    const [createRequestId] = offers;
    expect(nativeRows(createRequestId!)).toHaveLength(1);
    expect(result).toBe('completed');
  } finally {
    h2client?.destroy();
    server.close();
    await native?.restore();
    await shutdownControlStoreWorkerClient();
    coreDb.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
});
