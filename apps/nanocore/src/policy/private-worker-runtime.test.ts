// openkit-test-platform: posix

import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NON_API_EXPOSURE_DEFINITIONS } from '@openkit/app-api-schemas';
import { allocateEntityId, type PolicyDocumentV1, PolicyDocumentV1Schema } from '@openkit/protocol';
import { WorkerCanonicalEventRecordEmissionSchema } from '@openkit/worker-protocol';
import { Hono } from 'hono';
import { describe, expect, it, onTestFinished } from 'vitest';
import { WorkerControlClient } from '../../../../packages/worker-shim/src/control-client.js';
import { createApp, createDefaultWorkerControlGateway } from '../app.js';
import {
  createOpenKitAccessTokenRecord,
  resolveSessionDeploymentAdminTokenId,
} from '../auth/access-token-store.js';
import { createBetterAuth } from '../auth/better-auth.js';
import { isCanonicalUserActive } from '../auth/canonical-user-records.js';
import type { Actor } from '../auth/identity.js';
import { type AuthVariables, createAuthMiddleware } from '../auth/middleware.js';
import {
  currentSchedulerAdmissionWorkspaceAuthority,
  currentWorkerLineageWorkspaceAuthority,
  evaluateProductAuthorization,
} from '../auth/operation-authorizer.js';
import { createAdministrationConfiguration } from '../config/administration-configuration.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { readAdmittedPolicyDocument } from '../policy/configuration.js';
import { recordAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import {
  acceptSchedulerExecutionObservation,
  schedulerExecutionCorrelation,
} from '../runtime/execution-attempt-records.js';
import { requireNanoHostExecutionAttempt } from '../runtime/nanohost-attempt-records.js';
import { hashWorkerRouteToken } from '../runtime/worker-control-gateway.js';
import { listWorkerControlAcceptedEvents } from '../runtime/worker-control-records.js';
import {
  createSchedulerAdmissionEntry,
  requireSchedulerAdmissionEntry,
} from '../scheduler-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { closeWorkspaceProductReadHandles } from '../storage/main-read-handles.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHostSettled,
  readTestEvidence,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { submitTestNanoHostWorkerLease } from '../test-support/nanohost-worker-lease.js';
import { operationRequest } from '../test-support/operation-request.js';
import { resolveAgentEnvironmentPackage } from '../test-support/prepared-agent-environment.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestStore,
  createTestWorkspaceDb,
  disposeTestStore,
} from '../test-support/store.js';
import { admitTestWorkerTurn } from '../test-support/thread-session-report.js';

const BASE = 'http://localhost:3000';
const GROUP = 'llm-gateway';
const EXPIRY = '2999-01-01T00:00:00.000Z';

/** The landed A control; H identifies the real author, never every evaluated caller. */
function control(human: string, state: 'active' | 'inactive' = 'active', group = GROUP) {
  return {
    id: 'runtime-gateway-control',
    kind: 'permission' as const,
    state,
    author: { kind: 'human' as const, id: human },
    authority: { kind: 'human' as const, userId: human },
    authoredAt: '2026-01-01T00:00:00.000Z',
    effect: 'prohibit' as const,
    grant: { kind: 'ordinary' as const },
    scope: {
      subjects: [{ kind: 'human' as const, id: human }],
      actions: ['workspace.configure'],
      resources: [
        {
          kind: 'container' as const,
          container: {
            owner: { kind: 'server' as const },
            kind: 'route-group-switch',
            id: group,
          },
        },
      ],
    },
    lifetime: {
      anchor: {
        owner: { kind: 'server' as const },
        kind: 'server',
        id: 'server',
      },
    },
  };
}
function document(...statements: unknown[]): PolicyDocumentV1 {
  return PolicyDocumentV1Schema.parse({ schemaVersion: 1, statements });
}

/** Real SDK/Token/auth/configuration/native owners. No Provider or invented Actor/Kernel. */
async function fixture(
  serverConfig: Record<string, unknown> = {},
  createOptions: (
    coreDb: ReturnType<typeof createTestCoreDb>,
    nanoHostStorage: Awaited<ReturnType<typeof openAdmittedTestNanoHost>>
  ) => Partial<Parameters<typeof createApp>[0]> = () => ({})
) {
  const pending: Promise<unknown>[] = [];
  const releases: Array<() => void> = [];
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-e13-runtime-'));
  let coreDb = createTestCoreDb(dataRoot);
  let workspaceReaders: ReturnType<typeof createTestWorkspaceDb>[] = [];
  onTestFinished(async () => {
    for (const release of releases) release();
    await Promise.allSettled(pending);
    await disposeTestStore(dataRoot, ...workspaceReaders, coreDb);
  });
  ensureLocalUser(coreDb); // initialization only; no local Actor is ever used
  // Boot admits the NanoHost owner before the Worker control gateway is built (`app.ts`).
  const nanoHostStorage = await openAdmittedTestNanoHost(coreDb);
  let auth = createBetterAuth(coreDb, {
    openKitConfig: { auth: { signup: { enabled: true } } },
    env: { BETTER_AUTH_URL: BASE },
  });
  async function human(label: string, administrator: boolean) {
    const response = await auth.handler(
      new Request(`${BASE}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: { origin: BASE, 'content-type': 'application/json' },
        body: JSON.stringify({
          name: label,
          email: `${label}@example.test`,
          password: 'synthetic-e13-runtime-password',
        }),
      })
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(typeof body.user?.id).toBe('string');
    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    expect(cookie.length).toBeGreaterThan(0);
    const bootstrap = administrator
      ? createOpenKitAccessTokenRecord(coreDb, {
          ownerUserId: body.user.id,
          scope: 'server-admin',
          workspaceIds: [],
          expiresAt: EXPIRY,
        })
      : null;
    return { userId: body.user.id as string, cookie, bootstrap };
  }
  const first = await human('runtime-first', true);
  const second = await human('runtime-second', true);
  const ordinary = await human('runtime-ordinary', false);
  expect(new Set([first.userId, second.userId, ordinary.userId]).size).toBe(3);
  mkdirSync(join(dataRoot, 'config'), { recursive: true });
  writeFileSync(
    join(dataRoot, 'config/server.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      ...serverConfig,
      policy: { mediation: document() },
    })
  );
  writeFileSync(
    join(dataRoot, 'config/gateway.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      enabled: true,
      logicalModels: [],
      requiredFeatures: [],
    })
  );

  async function graph() {
    const store = createTestStore({ dataRoot });
    const manager = createRuntimeConfigManager({ dataRoot });
    expect(manager.current().gatewayConfig.logicalModels).toEqual([]);
    const authentication = new Hono<{ Variables: AuthVariables }>();
    authentication.use(
      createAuthMiddleware('server', auth, {
        coreDb,
        canonicalUserActive: (id) => isCanonicalUserActive(coreDb, id),
        sessionDeploymentAdmin: (id) => resolveSessionDeploymentAdminTokenId(coreDb, id),
      })
    );
    authentication.get('/api/e13-fixture-identity', (c) => c.json(c.get('actor')));
    const accounts = [];
    for (const human of [first, second, ordinary]) {
      const response = await authentication.request(`${BASE}/api/e13-fixture-identity`, {
        headers: { cookie: human.cookie },
      });
      expect(response.status).toBe(200);
      const actor = (await response.json()) as Actor;
      expect(actor).toMatchObject({ kind: 'session', userId: human.userId });
      if (actor.kind !== 'session') throw new Error('Expected the actual SDK session Actor.');
      // H1's real Home is needed by the original personal-Tool control. Other
      // management scopes, and every Thread/Turn/service, open only when invoked.
      let home =
        human.userId === first.userId
          ? await store.ensureQuickChatWorkspace(human.userId)
          : undefined;
      let files: RuntimeConfigFileService | undefined;
      let opened: ReturnType<typeof openManagement> | undefined;
      async function openManagement() {
        home ??= await store.ensureQuickChatWorkspace(human.userId);
        const ownedHome = home;
        const thread = await store.createThread(
          ownedHome.id,
          'Native E13 review',
          allocateEntityId('th'),
          'administration',
          { visibility: 'private', privateOwnerUserId: human.userId }
        );
        const turn = await store.createTurn(
          ownedHome.id,
          thread.id,
          'Review this exact exposure change.',
          { kind: 'user', id: human.userId },
          null
        );
        const ownedFiles = new RuntimeConfigFileService({
          dataRoot,
          userId: human.userId,
          workspaceIds: [ownedHome.id],
          runtimeConfigManager: manager,
          readRuntimeConfigStatus: () => manager.status(),
        });
        files = ownedFiles;
        let workspaceDb: ReturnType<typeof createTestWorkspaceDb> | undefined;
        const service = createAdministrationConfiguration({
          actor,
          coreDb,
          store,
          files: ownedFiles,
          runtimeConfig: () => manager.current(),
          reload: async () => await manager.reload({ mode: 'safe', dryRun: false }),
          repositoryWorkspaceDb: (id) => {
            if (id !== ownedHome.id)
              throw new Error('No fixture authority for another private Home.');
            if (!workspaceDb) {
              workspaceDb = createTestWorkspaceDb(dataRoot, id);
              workspaceReaders.push(workspaceDb);
            }
            return workspaceDb;
          },
          inflightCommands: new WeakMap(),
        });
        const propose = (proposed: PolicyDocumentV1) =>
          service.propose(
            {
              targetFamily: 'policy',
              targetId: 'server',
              expectedRevision: ownedFiles.readFile('server.jsonc').file.revision!,
              changes: {
                proposed,
                rationale: 'Actual human review of this exact switch.',
              },
            },
            { threadId: thread.id, turnId: turn.id, requestId: randomUUID() }
          );
        const apply = (p: Awaited<ReturnType<typeof propose>>) =>
          service.apply({
            requestId: randomUUID(),
            candidate: p.candidate,
            confirmation: p.confirmation,
          });
        return { propose, apply };
      }
      const management = () => (opened ??= openManagement());
      const propose = async (proposed: PolicyDocumentV1) => (await management()).propose(proposed);
      const apply = async (p: Awaited<ReturnType<typeof propose>>) => (await management()).apply(p);
      accounts.push({
        human,
        actor,
        get home() {
          if (!home) throw new Error('This actual management Home has not been opened.');
          return home;
        },
        get files() {
          if (!files) throw new Error('This actual management file service has not been opened.');
          return files;
        },
        propose,
        apply,
      });
    }
    const admin = accounts[0]!;
    expect(admin.actor.adminTokenId).toBe(first.bootstrap!.tokenId);
    expect(
      evaluateProductAuthorization(
        coreDb,
        admin.actor,
        { kind: 'server' },
        'workspace.configure',
        true
      ).effect
    ).toBe('allow');
    expect(accounts[2]!.actor.adminTokenId).toBeUndefined();
    const app = createApp({
      mode: 'server',
      coreDb,
      dataRoot,
      store,
      auth,
      runtimeConfigManager: manager,
      ...createOptions(coreDb, nanoHostStorage),
    });
    return {
      coreDb,
      dataRoot,
      store,
      manager,
      accounts,
      app,
      auth,
    };
  }
  let current = await graph();
  const workspaceResponse = await current.app.request(
    ...operationRequest(
      'workspace.create',
      {},
      {
        headers: { cookie: first.cookie },
        body: JSON.stringify({
          name: 'Real scoped runtime caller',
          requestId: randomUUID(),
        }),
      }
    )
  );
  expect(workspaceResponse.status).toBe(201);
  const workspace = await workspaceResponse.json();
  expect(typeof workspace.id).toBe('string');
  async function change(proposed: PolicyDocumentV1, account = 0) {
    const owner = current.accounts[account]!;
    const result = await owner.apply(await owner.propose(proposed));
    expect(result).toMatchObject({ persisted: true, reload: 'applied' });
    return readAdmittedPolicyDocument(
      coreDb,
      current.manager.current().openKitConfig.policy?.mediation
    );
  }
  const loaded = () =>
    readAdmittedPolicyDocument(coreDb, current.manager.current().openKitConfig.policy?.mediation);
  async function restart() {
    await shutdownControlStoreWorkerClient();
    for (const reader of workspaceReaders) closeTestCoreDb(reader);
    workspaceReaders = [];
    closeWorkspaceProductReadHandles(dataRoot);
    closeTestCoreDb(coreDb);
    coreDb = createTestCoreDb(dataRoot);
    auth = createBetterAuth(coreDb, { env: { BETTER_AUTH_URL: BASE } });
    current = await graph();
  }
  return {
    first,
    second,
    ordinary,
    change,
    loaded,
    restart,
    pending,
    releases,
    ordinaryWorkspace: workspace,
    graph: () => current,
    post: (path: string, body: unknown, headers: HeadersInit) =>
      current.app.request(path, {
        method: 'POST',
        headers: {
          ...Object.fromEntries(new Headers(headers)),
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
  };
}

/** Read an exact existing source descriptor; do not invent names for new B1 groups. */
function sourceGroup(entry: string) {
  const descriptor = Reflect.get(NON_API_EXPOSURE_DEFINITIONS, entry);
  expect(descriptor).toBeDefined();
  const metadata = descriptor && Reflect.get(descriptor, 'exposure');
  expect(metadata).toMatchObject({
    kind: 'switchable',
    owner: expect.any(String),
    group: expect.any(String),
  });
  const group = Reflect.get(metadata, 'group') as string;
  expect(group.length).toBeGreaterThan(0);
  return group;
}

/** Existing S1 allocation owners seed a real package/session/attempt; no SQL grant or allow decision is inserted. */
async function workerFixture() {
  let gateway!: ReturnType<typeof createDefaultWorkerControlGateway>;
  const f = await fixture({}, (coreDb, nanoHostStorage) => {
    gateway = createDefaultWorkerControlGateway(coreDb, undefined, nanoHostStorage);
    return { workerControlGateway: gateway };
  });
  await gateway.waitForRestore();
  const g = f.graph();
  const workspaceId = f.ordinaryWorkspace.id; // Already created by actual workspace.create/H1 SDK IO and owner membership.
  const thread = await g.store.createThread(
    workspaceId,
    'Native private Worker',
    allocateEntityId('th')
  );
  const setup = createTestAgentSetup({ mcpIds: [] });
  const turn = await g.store.createTurn(
    workspaceId,
    thread.id,
    'Exercise the original allocated Worker package.',
    { kind: 'user', id: f.first.userId },
    null,
    { agentId: setup.manifest.id, executorKind: 'worker', status: 'pending' }
  );
  const coverage = await g.store.getTurnCaptureCoverage(turn.id);
  expect(coverage).toBeDefined();
  const environmentPackage = await resolveAgentEnvironmentPackage({
    coreDb: g.coreDb,
    captureCoverage: coverage!,
    agentSetup: setup,
    launchId: allocateEntityId('launch'),
    triggerActor: turn.triggerActor,
    backend: { kind: 'openshell' },
    createdAt: new Date().toISOString(),
    requestId: randomUUID(),
    turn,
    workspaceCwd: '/workspace',
    workspaceRoots: [],
    workspaceMcpServerCatalog: { schemaVersion: 1, servers: [] },
  });
  const db = createTestWorkspaceDb(g.dataRoot, workspaceId);
  f.releases.push(() => closeTestCoreDb(db));
  const lineage = {
    workspaceId,
    threadId: thread.id,
    turnId: turn.id,
    launchId: environmentPackage.scope.launchId,
    packageSnapshotId: environmentPackage.snapshotId,
    requestId: environmentPackage.scope.requestId,
  };
  const queueEntryId = randomUUID();
  const entry = createSchedulerAdmissionEntry(g.coreDb, {
    backendId: 'nanohost',
    triggerActor: turn.triggerActor,
    // Exact credential already projected by the actual SDK session, as in product-turn-start.
    serverAdminTokenId: g.accounts[0]!.actor.adminTokenId ?? null,
    profileRef: environmentPackage.agent.profileId,
    queueEntryId,
    requestId: lineage.requestId,
    requestedAgentId: environmentPackage.agent.agentId,
    threadId: thread.id,
    turnId: turn.id,
    inputRef: schedulerFixtureInput(
      workspaceId,
      turn.id,
      'Exercise original allocated Worker package.'
    ),
    workspaceId,
  });
  expect(entry.status).toBe('queued');
  expect(entry.backendId).toBe('nanohost');
  expect(entry.serverAdminTokenId).toBe(g.accounts[0]!.actor.adminTokenId);
  let launchKernel: ReturnType<typeof evaluateProductAuthorization> | undefined;
  const dispatchable = currentSchedulerAdmissionWorkspaceAuthority(
    g.coreDb,
    entry,
    'runtime.launch',
    true,
    {
      dependencyFailure: 'throw',
      onEvaluation: (event) => {
        launchKernel = event.decision;
      },
    }
  );
  expect(dispatchable).not.toBeNull();
  expect(launchKernel?.effect).toBe('allow');

  const attemptId = allocateEntityId('attempt');
  const binding = `lease-binding:${attemptId}`;
  const secrets = {
    control: randomBytes(32).toString('base64url'),
    capability: randomBytes(32).toString('base64url'),
    inference: randomBytes(32).toString('base64url'),
  };
  // The original Native submit carries the three route-token hashes (K8 owner).
  const attempt = await submitTestNanoHostWorkerLease(
    g.coreDb,
    requireSchedulerAdmissionEntry(g.coreDb, queueEntryId),
    binding,
    {
      launchId: lineage.launchId,
      packageSnapshotId: environmentPackage.snapshotId,
      workerControlTokenHash: hashWorkerRouteToken(secrets.control),
      workerCapabilityTokenHash: hashWorkerRouteToken(secrets.capability),
      workerInferenceTokenHash: hashWorkerRouteToken(secrets.inference),
    },
    { attemptId }
  );
  await recordAgentEnvironmentPackageSnapshot(db, {
    environmentPackage,
    createdAt: environmentPackage.createdAt,
  });
  admitTestWorkerTurn(g.store, turn, lineage.launchId, {
    attemptId,
    environmentPackageSnapshotId: environmentPackage.snapshotId,
  });
  expect(attempt).toMatchObject({
    queueEntryId: entry.queueEntryId,
    phase: 'open',
    launchId: lineage.launchId,
    inputRef: environmentPackage.snapshotId,
    bindingRef: binding,
  });
  // Existing allocated S1 fixture observation, not a fabricated Policy/Kernel verdict.
  acceptSchedulerExecutionObservation(g.coreDb, {
    ...schedulerExecutionCorrelation(attempt),
    disposition: 'accepted',
    execution: 'running',
    fenceRef: null,
    outcomeRef: null,
  });
  const registration = gateway.registerSession(environmentPackage, {
    sandboxBindingRef: binding,
    workerControlToken: secrets.control,
    workerCapabilityToken: secrets.capability,
    workerInferenceToken: secrets.inference,
  });
  expect(registration.token).toBe(secrets.control);
  const authenticated: Array<typeof lineage> = [];
  const recordHeartbeat = gateway.recordHeartbeat.bind(gateway);
  gateway.recordHeartbeat = (input) =>
    recordHeartbeat({
      ...input,
      onAuthenticated: (actual) => {
        authenticated.push({ ...actual });
        input.onAuthenticated?.(actual);
      },
    });
  let kernel: ReturnType<typeof evaluateProductAuthorization> | undefined;
  const authority = currentWorkerLineageWorkspaceAuthority(
    g.coreDb,
    { ...lineage, triggerActor: turn.triggerActor },
    'tool.use',
    true,
    {
      dependencyFailure: 'throw',
      onEvaluation: (event) => {
        kernel = event.decision;
      },
    }
  );
  expect(authority).not.toBeNull();
  expect(kernel?.effect).toBe('allow');
  const client = new WorkerControlClient({
    baseUrl: `${BASE}/api/worker-control`,
    token: secrets.control,
    lineage,
    fetch: async (input, init) => await g.app.request(input, init),
  });
  return {
    f,
    g,
    db,
    gateway,
    client,
    lineage,
    environmentPackage,
    attemptId,
    secrets,
    authenticated,
  };
}

describe('E13B2 original allocated private Worker authority', () => {
  it('denies Worker MCP discovery under its source group without replacing package authentication', async () => {
    const w = await workerFixture();
    const path = '/api/worker-capabilities/mcp/_list-servers';
    const send = () =>
      w.g.app.request(path, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${w.secrets.capability}`,
          'content-type': 'application/json',
        },
        body: '{}',
      });
    const open = await send();
    expect(open.status).toBe(200);
    await open.json();
    expect(
      (
        await w.gateway.authenticatePackageToken(`Bearer ${w.secrets.capability}`, {
          tokenFamily: 'capability',
        })
      ).snapshotId
    ).toBe(w.environmentPackage.snapshotId);
    const group = sourceGroup(`POST ${path}`);
    await w.f.change(document(control(w.f.first.userId, 'active', group)));
    expect((await send()).status).toBe(403);
    expect(
      (
        await w.gateway.authenticatePackageToken(`Bearer ${w.secrets.capability}`, {
          tokenFamily: 'capability',
        })
      ).snapshotId
    ).toBe(w.environmentPackage.snapshotId);
    expect(
      (await requireNanoHostExecutionAttempt(w.g.coreDb, w.attemptId)).recoveryState
    ).toBeNull();
    await w.f.change(document(), 1);
    expect((await send()).status).toBe(200);
  });

  it('denies a genuinely authenticated Worker-control heartbeat as resource unavailability, not an auth attack', async () => {
    const w = await workerFixture();
    const first = await w.client.recordHeartbeat({
      status: 'starting',
      message: 'Native boundary control',
    });
    expect(first).toMatchObject({ accepted: true });
    expect(w.authenticated).toEqual(expect.arrayContaining([w.lineage]));
    const before = await requireNanoHostExecutionAttempt(w.g.coreDb, w.attemptId);
    expect(before.lastAcceptedHeartbeatAt).not.toBeNull();
    const group = sourceGroup('POST /api/worker-control/heartbeat');
    await w.f.change(document(control(w.f.first.userId, 'active', group)));
    const authenticatedBefore = w.authenticated.length;
    await expect(
      w.client.recordHeartbeat({
        status: 'running',
        message: 'Closed resource, valid Worker',
      })
    ).rejects.toMatchObject({ status: 403 });
    expect(w.authenticated.length).toBeGreaterThan(authenticatedBefore);
    expect(w.authenticated.at(-1)).toEqual(w.lineage);
    const after = await requireNanoHostExecutionAttempt(w.g.coreDb, w.attemptId);
    expect(after.lastAcceptedHeartbeatAt).toBe(before.lastAcceptedHeartbeatAt);
    expect(after.phase).toBe('open');
    expect(after.recoveryState).toBeNull();
    expect(
      (await w.gateway.authenticatePackageToken(`Bearer ${w.secrets.control}`)).snapshotId
    ).toBe(w.environmentPackage.snapshotId);
    await w.f.change(document(), 1);
    expect(
      await w.client.recordHeartbeat({
        status: 'running',
        message: 'Actual human recovery',
      })
    ).toMatchObject({ accepted: true });
  });
  it('rechecks Worker event availability after the original native observation prepare ACK, before publishing its sequence', async () => {
    const w = await workerFixture();
    expect(
      await w.client.recordHeartbeat({ status: 'starting', message: 'Original event authority' })
    ).toMatchObject({ accepted: true });
    const event = (sequence: number) =>
      WorkerCanonicalEventRecordEmissionSchema.parse({
        schemaVersion: 1,
        kind: 'event',
        lineage: w.lineage,
        sequence,
        event: {
          type: 'observation.recorded',
          data: {
            observationId: `e13-native-observation-${sequence}`,
            sourceRef: `e13-native-worker-${sequence}`,
            sourceSequence: 0,
            observedAt: w.environmentPackage.createdAt,
            fact: {
              kind: 'assistant',
              runtimeOriginRef: null,
              phase: 'updated',
              messageRef: 'e13-native-event',
              representation: 'delta',
            },
            content: { state: 'off' },
          },
        },
      });
    const first = await w.client.appendEvent(event(0));
    expect(first).toMatchObject({ accepted: true, nextExpectedSequence: 1 });
    // The admitted Gateway owns observation preparation directly (`app.ts` `prepareObservation`).
    type Recorder = { prepareObservation: (record: ReturnType<typeof event>) => Promise<void> };
    const recorder = w.gateway as unknown as Recorder;
    expect(typeof recorder?.prepareObservation).toBe('function');
    const original = recorder.prepareObservation;
    let release!: () => void, reached!: () => void;
    const paused = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let armed = true;
    recorder.prepareObservation = async (record) => {
      // Original native observation owner/ACK completes unchanged. Hold ONLY its continuation.
      await original(record);
      if (
        armed &&
        record.sequence === 1 &&
        record.lineage.packageSnapshotId === w.environmentPackage.snapshotId
      ) {
        armed = false;
        reached();
        await released;
      }
    };
    w.f.releases.push(() => {
      release();
      recorder.prepareObservation = original;
    });
    const target = event(1);
    const pending = w.client.appendEvent(target);
    const outcome = pending.then(
      (value) => ({ value, error: undefined }),
      (error) => ({ value: undefined, error })
    );
    w.f.pending.push(outcome);
    await paused;
    const group = sourceGroup('POST /api/worker-control/events/append');
    await w.f.change(document(control(w.f.first.userId, 'active', group)));
    release();
    const refused = await outcome;
    expect(refused.error).toMatchObject({ status: 403 });
    expect(refused.value).toBeUndefined();
    expect(
      (await w.gateway.authenticatePackageToken(`Bearer ${w.secrets.control}`)).snapshotId
    ).toBe(w.environmentPackage.snapshotId);
    expect(await requireNanoHostExecutionAttempt(w.g.coreDb, w.attemptId)).toMatchObject({
      phase: 'open',
      recoveryState: null,
    });
    const sequences = async () => {
      await readAdmittedTestNanoHostSettled(w.g.coreDb, () => undefined);
      return readTestEvidence(w.g.coreDb, (sqlite) =>
        listWorkerControlAcceptedEvents({ sqlite }, w.lineage).map((record) => record.sequence)
      );
    };
    expect(await sequences()).toEqual([0]);
    await w.f.change(document(), 1);
    // Inspect the original durable owner: event gaps are allowed, not an authentication failure.
    expect(await w.client.appendEvent(target)).toMatchObject({
      accepted: true,
      nextExpectedSequence: 2,
    });
    expect(await w.client.appendEvent(target)).toMatchObject({
      accepted: true,
      nextExpectedSequence: 2,
    });
    expect(await w.client.appendEvent(event(2))).toMatchObject({
      accepted: true,
      nextExpectedSequence: 3,
    });
    expect(await sequences()).toEqual([0, 1, 2]);
  }, 30_000);
});
