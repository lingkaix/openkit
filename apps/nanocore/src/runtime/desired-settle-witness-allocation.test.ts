import { once } from 'node:events';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { currentAdmittedTestNanoHostStorage } from '../test-support/admitted-nanohost.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import {
  postStockNanoHost,
  TEST_CREATE_RECEIPT_STORE_ID,
} from '../test-support/stock-nanohost-peer.js';
import {
  createNanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
} from './nanohost-session-dispatch.js';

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
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { readAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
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

it.each([
  ['S10 a lost allocation reply is resumed or withdrawn from durable authority', 'stop'],
  ['S10 a refusal before the allocation write leaves no desired Sandbox', 'denied'],
  ['S10 an uninterrupted allocation admits the Sandbox', 'allow'],
] as const)('%s', async (_title, mode) => {
  const scenario = 'compatible';
  const root = mkdtempSync(join(tmpdir(), 'resident-replacement-'));
  const coreDb = openCoreDb(root);
  let h2client: ReturnType<typeof connectHttp2> | undefined;
  const _refreshCalls = 0;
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
          imageRef: `sha256:${(scenario === 'switch agent' && agentId === 'agent_successor' ? 'b' : 'a').repeat(64)}`,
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
    const dispatch = createNanoHostSessionDispatch({ coreDb, sessionAuthority: authority });
    native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => configuration,
      stockCreateTransport: stockTransport(dispatch),
    });
    const { target, physical } = await readyStock(dispatch);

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
      publishCore = client.coreJournal.bind(client);
    let observed:
      | { denied: true }
      | { onDisk: unknown; desired: unknown; id: string; create: string }
      | undefined;
    const spy = vi.spyOn(client, 'coreJournal').mockImplementation(async (...args) => {
      const input = args[1];
      if (
        input.kind === 'host-desired-objects' &&
        input.mutation.kind === 'admit-sandbox-allocation' &&
        !observed
      ) {
        const spec = input.mutation.spec;
        if (mode === 'denied') {
          observed = { denied: true };
          throw new Error('denied before Core commit');
        }
        const ack = await publishCore(...args);
        if (args[0] !== `core:${coreDb.sqlite.name}`) return publishCore(...args);
        const onDisk = readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              'select lifecycle_state from sandbox_runtime_records where sandbox_runtime_id=? and create_request_id=?'
            )
            .pluck()
            .get(spec.incarnationId, spec.createRequestId)
        );
        const desired = coreDb.sqlite
          .prepare('select want from host_desired_objects where object_id=?')
          .pluck()
          .get(spec.incarnationId);
        observed = {
          onDisk: onDisk ?? null,
          desired: desired ?? null,
          id: spec.incarnationId,
          create: spec.createRequestId,
        };
        if (mode === 'stop') throw new Error('review lost allocation ACK');
        return ack;
      }
      return publishCore(...args);
    });
    const result = await native
      .admitTurn(first.entry, { ...first, candidateLaunchId: first.launchId })
      .then(
        async (v) => {
          await v.complete();
          return 'completed';
        },
        (e) => e.message
      )
      .finally(() => spy.mockRestore());
    expect(observed).toBeDefined();
    let nativeReservations = 0;
    if (mode !== 'allow') {
      const { nextStockExchangeSeq } = await import('../test-support/stock-nanohost-peer.js');
      await dispatch.objectExchange!.exchange(
        physical,
        Buffer.from(
          JSON.stringify({
            schemaVersion: 1,
            session: {
              physicalEpoch: target.physicalEpoch,
              connectionGeneration: target.connectionGeneration,
              receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
            },
            seq: nextStockExchangeSeq(coreDb, target),
            appliedRevision: 0,
            health: { status: 'healthy', ownerReviewLagMs: 0 },
            objects: [],
          })
        )
      );
      const allocated = observed && 'id' in observed ? observed : undefined;
      nativeReservations = Number(
        allocated
          ? readAdmittedTestNanoHost(coreDb, (sqlite) =>
              sqlite
                .prepare(
                  'select count(*) from sandbox_runtime_records where sandbox_runtime_id=? and create_request_id=?'
                )
                .pluck()
                .get(allocated.id, allocated.create)
            )
          : 0
      );
    }
    const wants = coreDb.sqlite
      .prepare("SELECT want FROM host_desired_objects WHERE kind='sandbox'")
      .pluck()
      .all();
    if (mode === 'allow') expect(result).toBe('completed');
    else if (mode === 'denied') expect(wants).toEqual([]);
    else expect(nativeReservations > 0 || !wants.includes('run')).toBe(true);
  } finally {
    h2client?.destroy();
    server.close();
    await native?.restore();
    await shutdownControlStoreWorkerClient();
    coreDb.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
});
