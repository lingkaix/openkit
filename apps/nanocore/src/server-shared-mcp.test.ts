import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, watch } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { serve } from '@hono/node-server';
import {
  redactAgentEnvironmentPackageSnapshot,
  resolveWorkspaceMcpServer,
  type WorkspaceMcpServerCatalog,
} from '@openkit/config-schema';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultWorkerControlGateway, prepareNanoHostOwner } from './app.js';
import { listServerAuditEvents, listWorkspaceAuditEvents } from './audit-events.js';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
  setDefaultServerAdminTokenId,
} from './auth/access-token-store.js';
import {
  composeWorkspaceMcpCatalog,
  createMcpConfig,
  loadResourceCatalog,
  removeMcpEntry,
  setSharedMcpDisabled,
  updateMcpBinding,
} from './catalog/resource-catalog.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
} from './config/runtime-config.js';
import { FsStore } from './lib/store.js';
import { ProviderRegistry } from './providers/registry.js';
import { recordAgentEnvironmentPackageSnapshot } from './runtime/aep-snapshot-ledger.js';
import { resolveAgentEnvironmentPackage } from './runtime/agent-environment.js';
import {
  acceptSchedulerExecutionObservation,
  markSchedulerExecutionAttemptClosing,
  schedulerExecutionCorrelation,
} from './runtime/execution-attempt-records.js';
import { listThreadPendingRequests, readPendingRequest } from './runtime/pending-requests.js';
import { createDefaultWorkerMcpGateway } from './runtime/worker-mcp-gateway.js';
import { createSchedulerAdmissionEntry } from './scheduler-records.js';
import { shutdownControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb, serverStoragePath } from './storage/db.js';
import { applyMigrations, applyScopedMigrations } from './storage/migrate.js';
import { users } from './storage/schema/index.js';
import { openAdmittedTestNanoHost } from './test-support/admitted-nanohost.js';
import { createTestAgentSetup, createTestGatewayConfig } from './test-support/agent-environment.js';
import { createApp } from './test-support/app.js';
import { controlWorkerReply } from './test-support/control-native-transport.js';
import { testEntityId } from './test-support/entity-ids.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from './test-support/local-user.js';
import { createMcpHttpStub } from './test-support/mcp-http-stub.js';
import { admitTestMcpApproval } from './test-support/mcp-tool-policy.js';
import { submitTestNanoHostWorkerLease } from './test-support/nanohost-worker-lease.js';
import { admitTestNativeEnvironmentForRoot } from './test-support/native-environment.js';
import { createNativeCommandTurn } from './test-support/native-task-admission.js';
import { schedulerFixtureInput } from './test-support/scheduler-admissions.js';
import { admitTestWorkerTurn } from './test-support/thread-session-report.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';
import { readOwnerMembershipRows } from './test-support/workspace-membership-location.js';
import { VaultBackendError } from './vault/vault-backend.js';
import { getVaultGrant, revokeVaultGrant } from './vault/vault-grants.js';
import { advanceActiveVaultReferenceVersion } from './vault/vault-references.js';
import { createVaultUnlockState } from './vault/vault-unlock-state.js';
import { listVaultUseRecords } from './vault/vault-use-records.js';

const serverId = 'shared-echo';
const canary = 'synthetic-server-mcp-"quoted\\slash-canary';
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await shutdownControlStoreWorkerClient();
  for (const close of cleanups.splice(0).reverse()) await close();
});

/** Holds a real upstream discovery response while canonical authority changes. */
async function controlledUpstream() {
  const upstream = await createMcpHttpStub({ protocolEra: '2026-07-28' });
  cleanups.push(() => upstream.close());
  let hold = false;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const methods: string[] = [];
  const relay = new Hono();
  relay.all('/mcp', async (context) => {
    const request = context.req.raw;
    const body = request.method === 'POST' ? await request.clone().text() : undefined;
    const method = body ? String(JSON.parse(body).method ?? '') : request.method;
    methods.push(method);
    const headers = new Headers(request.headers);
    headers.delete('host');
    const response = await fetch(upstream.url, {
      method: request.method,
      headers,
      body,
      signal: request.signal,
      redirect: 'error',
    });
    if (hold && (method === 'server/discover' || method === 'tools/list')) {
      entered.resolve();
      await release.promise;
    }
    return response;
  });
  const http = await new Promise<HttpServer>((resolve) => {
    const listener = serve({ fetch: relay.fetch, hostname: '127.0.0.1', port: 0 }, () =>
      resolve(listener as HttpServer)
    );
  });
  cleanups.push(async () => {
    release.resolve();
    await new Promise<void>((resolve, reject) =>
      http.close((error) => (error ? reject(error) : resolve()))
    );
  });
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('Local MCP relay did not bind.');
  return {
    upstream,
    methods,
    url: `http://127.0.0.1:${address.port}/mcp`,
    holdDiscovery: () => {
      hold = true;
      return entered.promise;
    },
    releaseDiscovery: () => {
      hold = false;
      release.resolve();
    },
  };
}

/** Real administrator, catalog consumers, Vault, token binding and Worker MCP route assembly. */
async function fixture() {
  const upstream = await controlledUpstream();
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-server-shared-mcp-'));
  cleanups.push(() => rmSync(dataRoot, { recursive: true, force: true }));
  const coreDb = openCoreDb(dataRoot);
  cleanups.push(() => coreDb.sqlite.close());
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  const store = new FsStore({ dataRoot });
  const workspaces = [
    await store.createWorkspace('First consumer'),
    await store.createWorkspace('Second consumer'),
  ];
  const workspaceDbs = workspaces.map((workspace) => {
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: FIXTURE_LOCAL_USER_ID,
      workspaceId: workspace.id,
    });
    const db = openWorkspaceDb(dataRoot, workspace.id);
    applyScopedMigrations(db);
    cleanups.push(() => db.sqlite.close());
    return db;
  });
  const admin = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId: FIXTURE_LOCAL_USER_ID,
    scope: 'server-admin',
    workspaceIds: [],
    expiresAt: '2999-01-01T00:00:00.000Z',
  });
  const vaultUnlockState = createVaultUnlockState({
    backendKind: 'encrypted-file',
    storeDir: join(dataRoot, 'server/vault'),
  });
  vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 7) });
  cleanups.push(() => {
    vaultUnlockState.lock();
  });
  const materialResolution = vi.spyOn(vaultUnlockState.backend(), 'resolve');
  const manager = createRuntimeConfigManager({
    dataRoot,
    initialSnapshot: createInMemoryRuntimeConfigSnapshot({
      dataRoot,
      openKitConfig: { mode: 'server' },
      agentManifests: [createTestAgentSetup({ mcpIds: [serverId] }).manifest],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Synthetic provider',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    }),
  });
  const nanoHostStorage = await openAdmittedTestNanoHost(coreDb);
  const workerControlGateway = createDefaultWorkerControlGateway(
    coreDb,
    undefined,
    nanoHostStorage
  );
  const workerMcpGateway = createDefaultWorkerMcpGateway(coreDb);
  cleanups.push(() => workerMcpGateway.close());
  let sessionUserId: string | null = null;
  const app = createApp({
    coreDb,
    dataRoot,
    store,
    mode: 'server',
    runtimeConfigManager: manager,
    vaultUnlockState,
    nanoHostStorage,
    workerControlGateway,
    workerMcpGateway,
    auth: {
      api: {
        getSession: async () => (sessionUserId ? { user: { id: sessionUserId } } : null),
      },
      handler: async () => new Response(null, { status: 404 }),
    },
  });
  const outputs: unknown[] = [];
  const send = (
    operation: string,
    input: Record<string, unknown> = {},
    secret: string | null = admin.secret
  ) => {
    const { requestId = randomUUID(), ...body } = input;
    return app.request(`/api/app/operations/${operation}`, {
      method: 'POST',
      headers: {
        ...(secret ? { authorization: `Bearer ${secret}` } : {}),
        'content-type': 'application/json',
        'x-openkit-request-id': String(requestId),
      },
      body: JSON.stringify(body),
    });
  };
  const sessionSend = (userId: string, operation: string, input: Record<string, unknown>) => {
    sessionUserId = userId;
    return send(operation, input, null);
  };
  const call = async (
    operation: string,
    input: Record<string, unknown> = {},
    secret = admin.secret
  ) => {
    const response = await send(operation, input, secret);
    expect([200, 201], await response.clone().text()).toContain(response.status);
    const body = await response.json();
    outputs.push(body);
    return body;
  };

  /** Resolves and registers one exact package using actual capability tokens and durable hashes. */
  const worker = async (workspaceId: string, catalog?: WorkspaceMcpServerCatalog) => {
    const admittedCatalog =
      catalog ??
      manager
        .current()
        .workspaceMcpServerCatalogs.find((entry) => entry.workspaceId === workspaceId)?.catalog;
    const thread = await store.createThread(workspaceId, 'Consume shared MCP');
    const setup = createTestAgentSetup({ mcpIds: [serverId] });
    const commandRequestId = randomUUID();
    const { turn } = await createNativeCommandTurn(
      store,
      { requestId: commandRequestId, agentId: setup.manifest.id },
      workspaceId,
      thread.id,
      'Call echo',
      { kind: 'user', id: FIXTURE_LOCAL_USER_ID },
      null,
      { agentId: setup.manifest.id, executorKind: 'worker', status: 'pending' }
    );
    await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
    const pkg = await resolveAgentEnvironmentPackage({
      coreDb,
      agentSetup: setup,
      launchId: testEntityId('launch', `shared-mcp-${turn.id}`),
      backend: { kind: 'openshell' },
      captureCoverage: { scope: 'server', value: 'off' },
      readNanoHostEnvironment: nanoHostStorage.value.owner.read,
      requestId: commandRequestId,
      turn,
      triggerActor: turn.triggerActor,
      workspaceCwd: '/workspace',
      workspaceRoots: [],
      ...(admittedCatalog ? { workspaceMcpServerCatalog: admittedCatalog } : {}),
    });
    const db = workspaceDbs.find((candidate) => candidate.workspaceId === workspaceId)!;
    await recordAgentEnvironmentPackageSnapshot(db, {
      environmentPackage: pkg,
      createdAt: new Date().toISOString(),
    });
    const admission = createSchedulerAdmissionEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: randomUUID(),
      requestId: pkg.scope.requestId,
      triggerActor: pkg.scope.triggerActor,
      workspaceId,
      threadId: thread.id,
      turnId: turn.id,
      inputRef: schedulerFixtureInput(workspaceId, turn.id, 'Call echo'),
      requestedAgentId: pkg.agent.agentId,
    });
    const bindingRef = `binding_${turn.id}`;
    const registration = workerControlGateway.registerSession(pkg, {
      sandboxBindingRef: bindingRef,
    });
    const attempt = await submitTestNanoHostWorkerLease(
      coreDb,
      admission,
      bindingRef,
      registration
    );
    admitTestWorkerTurn(store, turn, pkg.scope.launchId, {
      attemptId: attempt.attemptId,
      environmentPackageSnapshotId: pkg.snapshotId,
    });
    expect(
      acceptSchedulerExecutionObservation(coreDb, {
        ...schedulerExecutionCorrelation(attempt),
        disposition: 'accepted',
        execution: 'running',
        fenceRef: null,
        outcomeRef: null,
      })?.disposition
    ).toBe('accepted');
    outputs.push(pkg);
    const invokeMcp = async (
      method: 'tools/call' | 'tools/list',
      params: Record<string, unknown>
    ) => {
      const response = await app.request(`/api/worker-capabilities/mcp/${serverId}`, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          authorization: `Bearer ${registration.workerCapabilityToken}`,
        },
        body: JSON.stringify({
          id: randomUUID(),
          jsonrpc: '2.0',
          method,
          params,
        }),
      });
      const body = await response.json();
      outputs.push(body);
      return { status: response.status, body };
    };
    return {
      pkg,
      workspaceId,
      attemptId: attempt.attemptId,
      registration,
      call: (message: string) => invokeMcp('tools/call', { name: 'echo', arguments: { message } }),
      list: () => invokeMcp('tools/list', {}),
    };
  };
  const noLocalCatalog = () => {
    for (const workspace of workspaces)
      expect(existsSync(join(dataRoot, 'workspaces', workspace.id, 'catalog/catalog.json'))).toBe(
        false
      );
  };
  return {
    app,
    call,
    send,
    sessionSend,
    coreDb,
    store,
    dataRoot,
    manager,
    admin,
    vaultUnlockState,
    upstream,
    workspaces,
    workspaceDbs,
    worker,
    noLocalCatalog,
    outputs,
    materialResolution,
    workerMcpGateway,
  };
}

/** Creates shared material and an explicit tool allowlist through current-admin operations. */
async function sharedSetup(f: Awaited<ReturnType<typeof fixture>>) {
  const reference = await f.call('vault.server-mcp-secret-create', { material: canary });
  expect(reference).toMatchObject({
    ownerScope: 'server',
    workspaceId: null,
    secretKind: 'mcp-credential',
  });
  const grant = await f.call('vault.server-mcp-grant-create', {
    referenceId: reference.referenceId,
  });
  expect(grant).toMatchObject({
    ownerScope: 'server',
    workspaceId: null,
    lifetime: 'server',
    allowedInjectionPaths: ['gateway-only'],
  });
  await f.call('administration.server-mcp-create', {
    id: serverId,
    displayName: 'Shared echo',
    expectedRevision: 0,
    allowedTools: ['echo'],
    declaration: { kind: 'http', endpoint: f.upstream.url },
  });
  const catalog = loadResourceCatalog(f.dataRoot, { kind: 'server' });
  const binding = catalog.mcp.bindings.find((entry) => entry.entryId === serverId)!;
  await f.call('administration.server-mcp-update-binding', {
    mcpId: serverId,
    expectedRevision: catalog.revision,
    bindingRevision: binding.revision,
    enabled: true,
    allowedTools: ['echo'],
    schemaPolicy: 'tracking',
    credentialBindings: [
      {
        slot: 'auth',
        vaultGrantId: grant.grantId,
        presentation: 'bearer',
        sink: { kind: 'header', name: 'Authorization' },
      },
    ],
  });
  f.noLocalCatalog();
  return { reference, grant };
}

/** Builds actual Workspace-owned stdio supply through the existing Vault and catalog operations. */
async function workspaceStdioFixture(initializing = false) {
  const f = await fixture();
  const workspaceId = f.workspaces[0]!.id;
  const pidFile = join(f.dataRoot, 'resident.pid');
  const descendantFile = join(f.dataRoot, 'resident-descendant.json');
  const requestFile = join(f.dataRoot, 'resident-calls');
  const reference = await f.call('vault.secret-create', {
    workspaceId,
    secretKind: 'github-token',
    material: canary,
  });
  const grant = await f.call('vault.grant-create', {
    workspaceId,
    referenceId: reference.referenceId,
  });
  await f.call('catalog.mcp-create', {
    workspaceId,
    id: serverId,
    displayName: 'Resident Workspace MCP',
    expectedRevision: 0,
    allowedTools: ['echo'],
    declaration: {
      kind: 'stdio',
      command: process.execPath,
      args: [
        fileURLToPath(new URL('./test-support/mcp-stdio-stub.mjs', import.meta.url)),
        requestFile,
      ],
      environment: {
        OPENKIT_MCP_SERVER_PID_FILE: pidFile,
        OPENKIT_MCP_DESCENDANT_PID_FILE: descendantFile,
        ...(initializing ? { OPENKIT_MCP_INIT_HANG: '1' } : {}),
      },
      environmentSlots: { OPENKIT_MCP_DESCENDANT_SECRET: { credentialSlot: 'auth' } },
    },
  });
  const owner = { kind: 'workspace' as const, workspaceId };
  const catalog = loadResourceCatalog(f.dataRoot, owner);
  const binding = catalog.mcp.bindings.find((entry) => entry.entryId === serverId)!;
  await f.call('catalog.mcp-binding', {
    workspaceId,
    mcpId: serverId,
    expectedRevision: catalog.revision,
    bindingRevision: binding.revision,
    enabled: true,
    allowedTools: ['echo'],
    schemaPolicy: 'tracking',
    timeoutMs: 60_000,
    credentialBindings: [
      {
        slot: 'auth',
        vaultGrantId: grant.grantId,
        presentation: 'raw',
        sink: { kind: 'env', name: 'OPENKIT_MCP_DESCENDANT_SECRET' },
      },
    ],
  });
  const worker = await f.worker(workspaceId);
  return {
    ...f,
    worker,
    owner,
    workspaceId,
    reference,
    grant,
    pidFile,
    descendantFile,
    requestFile,
  };
}

/**
 * One failure bound shared by all of a case's marker waits, counted from the first wait, for
 * markers whose producing call is still pending: half of the 30 s test budget, leaving room for
 * the revocation and cleanup. The write event ends a passing wait.
 */
const MARKER_FAILURE_MS = 15_000;

/**
 * Waits for a fixture child's marker file event. The marker is the ordering signal; the call that
 * should produce it settling first is an immediate failure, never a reason to keep waiting, and a
 * still-pending call fails at the case's shared deadline so the test body reaches its cleanup.
 */
async function waitForMarker(
  path: string,
  ready: () => boolean,
  settled: Promise<unknown>,
  deadlineAt: number
) {
  let changed = Promise.withResolvers<'changed'>();
  const watcher = watch(dirname(path), (_event, name) => {
    if (name === basename(path)) changed.resolve('changed');
  });
  const ended = settled.then(
    () => 'settled' as const,
    () => 'settled' as const
  );
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<'expired'>((resolve) => {
    expiry = setTimeout(() => resolve('expired'), Math.max(0, deadlineAt - Date.now()));
  });
  try {
    while (!ready()) {
      const outcome = await Promise.race([changed.promise, ended, expired]);
      changed = Promise.withResolvers<'changed'>();
      if (ready()) break;
      if (outcome === 'settled')
        throw new Error(`${basename(path)} was not written before its call settled.`);
      if (outcome === 'expired')
        throw new Error(
          `${basename(path)} was not written within ${MARKER_FAILURE_MS} ms of the first marker wait while its call was pending.`
        );
    }
  } finally {
    clearTimeout(expiry);
    watcher.close();
  }
}

/** Checks the normalized refusal while excluding broken authentication or test routing. */
function expectRefusal(result: { status: number; body: unknown }) {
  expect(result.body).toMatchObject({
    error: {
      data: {
        code: expect.stringMatching(/^mcp-(denied|server-unavailable|call-failed)$/),
      },
    },
  });
  expect(result.status).not.toBe(401);
}

/** Seeds canonical Server metadata through its actual scoped owner, without an HTTP account. */
function catalogFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-shared-mcp-origin-'));
  cleanups.push(() => rmSync(dataRoot, { recursive: true, force: true }));
  const owner = { kind: 'server' as const };
  const created = createMcpConfig({
    owner,
    dataRoot,
    id: serverId,
    displayName: 'Shared origin',
    expectedRevision: 0,
    createdAt: '2026-10-16T00:00:00.000Z',
    selectCurrent: true,
    allowedTools: ['echo'],
    declaration: { kind: 'http', endpoint: 'https://mcp.example.test/mcp' },
  });
  const server = updateMcpBinding({
    owner,
    dataRoot,
    entryId: serverId,
    expectedRevision: created.catalog.revision,
    binding: { ...created.catalog.mcp.bindings[0]!, enabled: true },
  });
  return { dataRoot, server };
}

describe('shared catalog origin', () => {
  it('projects the Server origin into two unpublished Workspaces without creating copied catalogs or Server process data', () => {
    const f = catalogFixture();
    const first = composeWorkspaceMcpCatalog({ dataRoot: f.dataRoot, workspaceId: 'first' });
    const second = composeWorkspaceMcpCatalog({ dataRoot: f.dataRoot, workspaceId: 'second' });
    expect(first.servers).toHaveLength(1);
    expect(first.servers[0]).toMatchObject({ id: serverId, scope: 'server' });
    expect(second).toEqual(first);
    const local = structuredClone(first);
    delete local.servers[0]!.scope;
    expect(resolveWorkspaceMcpServer({ catalog: first, serverId }).catalogDigest).not.toBe(
      resolveWorkspaceMcpServer({ catalog: local, serverId }).catalogDigest
    );
    for (const id of ['first', 'second'])
      expect(existsSync(join(f.dataRoot, 'workspaces', id, 'catalog/catalog.json'))).toBe(false);
    expect(existsSync(join(f.dataRoot, 'server/catalog/mcp-data'))).toBe(false);
  });

  it('suppresses shared credentials behind an inactive local entry and its later tombstone', () => {
    const f = catalogFixture();
    const path = join(f.dataRoot, 'server/catalog/catalog.json');
    const before = readFileSync(path, 'utf8');
    const owner = { kind: 'workspace' as const, workspaceId: 'consumer' };
    const local = createMcpConfig({
      owner,
      dataRoot: f.dataRoot,
      id: serverId,
      displayName: 'Local collision',
      expectedRevision: 0,
      createdAt: '2026-10-16T00:00:00.000Z',
      selectCurrent: true,
      allowedTools: ['echo'],
      declaration: { kind: 'http', endpoint: 'https://local.example.test/mcp' },
    });
    const inactive = composeWorkspaceMcpCatalog({ dataRoot: f.dataRoot, workspaceId: 'consumer' });
    expect(inactive.servers).toHaveLength(1);
    expect(inactive.servers[0]).toMatchObject({ id: serverId, enabled: false });
    expect(inactive.servers[0]?.scope).toBeUndefined();
    removeMcpEntry({
      owner,
      dataRoot: f.dataRoot,
      mcpId: serverId,
      expectedRevision: local.catalog.revision,
    });
    expect(
      composeWorkspaceMcpCatalog({ dataRoot: f.dataRoot, workspaceId: 'consumer' }).servers
    ).toEqual([]);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  it('keeps exact disabled Server ids in the consuming Workspace owner', () => {
    const f = catalogFixture();
    setSharedMcpDisabled({
      dataRoot: f.dataRoot,
      workspaceId: 'first',
      mcpId: serverId,
      disabled: true,
      expectedRevision: 0,
    });
    expect(
      loadResourceCatalog(f.dataRoot, { kind: 'workspace', workspaceId: 'first' }).mcp
        .disabledServerIds
    ).toEqual([serverId]);
    expect(
      composeWorkspaceMcpCatalog({ dataRoot: f.dataRoot, workspaceId: 'first' }).servers
    ).toEqual([]);
    expect(
      composeWorkspaceMcpCatalog({ dataRoot: f.dataRoot, workspaceId: 'second' }).servers
    ).toHaveLength(1);
    expect(loadResourceCatalog(f.dataRoot, { kind: 'server' })).toEqual(f.server);
  });
});

it('reaches the existing Workspace Gateway with real registered capability tokens', async () => {
  const f = await fixture();
  const workspaceId = f.workspaces[0]!.id;
  const reference = await f.call('vault.secret-create', {
    workspaceId,
    secretKind: 'github-token',
    material: canary,
  });
  const grant = await f.call('vault.grant-create', {
    workspaceId,
    referenceId: reference.referenceId,
  });
  const owner = { kind: 'workspace' as const, workspaceId };
  const created = createMcpConfig({
    owner,
    dataRoot: f.dataRoot,
    id: serverId,
    displayName: 'Workspace baseline',
    expectedRevision: 0,
    createdAt: new Date().toISOString(),
    selectCurrent: true,
    allowedTools: ['echo'],
    declaration: { kind: 'http', endpoint: f.upstream.url },
  });
  updateMcpBinding({
    owner,
    dataRoot: f.dataRoot,
    entryId: serverId,
    expectedRevision: created.catalog.revision,
    binding: {
      ...created.catalog.mcp.bindings[0]!,
      enabled: true,
      credentialBindings: [
        {
          slot: 'auth',
          vaultGrantId: grant.grantId,
          presentation: 'bearer',
          sink: { kind: 'header', name: 'Authorization' },
        },
      ],
    },
  });
  expect((await f.manager.reload({ mode: 'safe', dryRun: false })).status).toBe('applied');
  const worker = await f.worker(
    workspaceId,
    composeWorkspaceMcpCatalog({ dataRoot: f.dataRoot, workspaceId })
  );
  const result = await worker.call('baseline');
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ result: { content: [{ type: 'text', text: 'baseline' }] } });
});

describe('Server-shared MCP through governed Worker routes', () => {
  it('authenticates the restored capability only while its exact lease is live', async () => {
    const f = await fixture();
    await sharedSetup(f);
    const worker = await f.worker(f.workspaces[0]!.id);
    await shutdownControlStoreWorkerClient();
    const storage = await prepareNanoHostOwner(f.coreDb, {
      enabled: () => true,
    });
    expect(storage.state).toBe('ready');
    if (storage.state !== 'ready') throw new Error('NanoHost owner did not reopen.');
    const gateway = createDefaultWorkerControlGateway(f.coreDb, undefined, storage);
    const authenticate = () =>
      gateway.authenticatePackageToken(`Bearer ${worker.registration.workerCapabilityToken}`, {
        tokenFamily: 'capability',
      });

    expect(await authenticate()).toEqual(redactAgentEnvironmentPackageSnapshot(worker.pkg));
    expect(gateway.getSessionSnapshot(worker.pkg.snapshotId)).not.toBeNull();
    await expect(
      gateway.authenticatePackageToken(`Bearer ${worker.registration.workerInferenceToken}`, {
        tokenFamily: 'capability',
      })
    ).rejects.toThrow(
      expect.objectContaining({ code: 'worker_control_unauthorized', status: 401 })
    );

    const { scope, snapshotId } = worker.pkg;
    const request = {
      authorization: `Bearer ${worker.registration.token}`,
      lineage: {
        workspaceId: scope.workspaceId,
        threadId: scope.threadId,
        turnId: scope.turnId,
        launchId: scope.launchId,
        packageSnapshotId: snapshotId,
        requestId: scope.requestId,
      },
      sequence: 0,
    };
    const held = expect.objectContaining({
      code: 'worker_observation_storage_unavailable',
      status: 503,
    });
    // Reject publication in the real writer after the route has passed its live read.
    const native = new Database(serverStoragePath(f.dataRoot, 'nanohost'), { fileMustExist: true });
    try {
      native.exec(
        "CREATE TRIGGER refuse_sequence BEFORE INSERT ON worker_control_sequence_fingerprints BEGIN SELECT RAISE(ABORT,'held'); END"
      );
      await expect(
        gateway.recordHeartbeat({
          ...request,
          body: { status: 'starting', processKeyHash: 'a'.repeat(43) },
          operation: 'heartbeat',
          schemaVersion: 2,
        })
      ).rejects.toThrow(held);
      await expect(
        gateway.recordArtifactNotice({
          ...request,
          artifact: { title: 'Held artifact', path: 'artifact.txt' },
        })
      ).rejects.toThrow(held);
      await expect(
        gateway.recordFinalStatus({ ...request, status: 'completed', stopReason: 'completed' })
      ).rejects.toThrow(held);
      expect(gateway.getSessionSnapshot(snapshotId)).toMatchObject({
        artifacts: [],
        events: [],
        heartbeat: null,
      });

      native.exec('DROP TRIGGER refuse_sequence');
      // A process-local token and the live Core grant cannot replace the admitted route tuple.
      const previous = native
        .prepare(
          'SELECT worker_route_binding_json FROM worker_backend_sessions WHERE attempt_id = ?'
        )
        .pluck()
        .get(worker.attemptId);
      const retain = native.prepare(
        'UPDATE worker_backend_sessions SET worker_route_binding_json = ? WHERE attempt_id = ?'
      );
      retain.run(null, worker.attemptId);
      await expect(authenticate()).rejects.toThrow(
        expect.objectContaining({ code: 'worker_control_unauthorized', status: 401 })
      );
      retain.run(previous, worker.attemptId);
    } finally {
      native.close();
    }

    markSchedulerExecutionAttemptClosing(f.coreDb, {
      attemptId: worker.attemptId,
      cause: 'turn-cancelled',
    });
    await expect(authenticate()).rejects.toThrow(
      expect.objectContaining({ code: 'worker_control_lease_not_live', status: 403 })
    );
    await shutdownControlStoreWorkerClient();
    await expect(authenticate()).rejects.toThrow(held);
    const unavailable = createDefaultWorkerControlGateway(f.coreDb, undefined, storage);
    expect(() => unavailable.registerSession(worker.pkg)).toThrow(held);
  });

  it('does not activate a saved Workspace MCP declaration when the admitted Workspace catalog is absent', async () => {
    const f = await fixture();
    const workspaceId = f.workspaces[0]!.id;
    const owner = { kind: 'workspace' as const, workspaceId };
    const created = createMcpConfig({
      dataRoot: f.dataRoot,
      owner,
      createdAt: new Date().toISOString(),
      declaration: { kind: 'http', endpoint: f.upstream.url },
      displayName: 'Saved local entry',
      expectedRevision: 0,
      id: serverId,
      allowedTools: ['echo'],
      selectCurrent: true,
    });
    updateMcpBinding({
      dataRoot: f.dataRoot,
      owner,
      entryId: serverId,
      expectedRevision: 1,
      binding: { ...created.catalog.mcp.bindings[0]!, enabled: true },
    });
    expect(loadResourceCatalog(f.dataRoot, owner).mcp.bindings[0]!.enabled).toBe(true);
    await expect(f.worker(workspaceId)).rejects.toThrow(
      'Workspace MCP server catalog is required by the selected Agent.'
    );
    expect(f.materialResolution).not.toHaveBeenCalled();
    expect(f.upstream.methods).toEqual([]);
  });

  it('serves two Workspaces without copied catalogs and keeps one Workspace disable local', async () => {
    const f = await fixture();
    const { grant } = await sharedSetup(f);
    const workers = await Promise.all(f.workspaces.map((workspace) => f.worker(workspace.id)));
    for (const [index, worker] of workers.entries()) {
      const result = await worker.call(`safe-${index}`);
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        result: { content: [{ type: 'text', text: `safe-${index}` }] },
      });
    }
    f.noLocalCatalog();
    expect(f.upstream.upstream.observedHeaders.length).toBeGreaterThan(0);
    expect(
      f.upstream.upstream.observedHeaders.every(
        (headers) => headers.get('authorization') === `Bearer ${canary}`
      )
    ).toBe(true);
    const uses = f.coreDb.sqlite
      .prepare(
        'SELECT owner_scope, workspace_id, grant_id, audit_event_id, launch_id, capability_call_id FROM vault_use_records WHERE outcome = ?'
      )
      .all('succeeded') as {
      owner_scope: string;
      workspace_id: string | null;
      grant_id: string;
      audit_event_id: string | null;
      launch_id: string;
      capability_call_id: string;
    }[];
    expect(uses.length).toBeGreaterThanOrEqual(2);
    expect(
      uses.every(
        (use) =>
          use.owner_scope === 'server' &&
          use.workspace_id === null &&
          use.grant_id === grant.grantId &&
          use.audit_event_id !== null
      )
    ).toBe(true);
    const audits = [f.coreDb, ...f.workspaceDbs].flatMap((db) =>
      db.sqlite.prepare('SELECT * FROM audit_events').all()
    ) as Record<string, unknown>[];
    for (const use of uses) {
      const worker = workers.find((entry) => entry.pkg.scope.launchId === use.launch_id)!;
      expect(worker).toBeDefined();
      const audit = audits.find((entry) => entry.audit_event_id === use.audit_event_id);
      expect(audit).toMatchObject({
        workspace_id: worker.workspaceId,
        capability_call_id: use.capability_call_id,
        vault_grant_id: grant.grantId,
      });
      expect(JSON.parse(String(audit!.actor_json))).toEqual({
        kind: 'user',
        id: FIXTURE_LOCAL_USER_ID,
      });
    }
    for (const db of f.workspaceDbs) {
      expect(db.sqlite.prepare('SELECT COUNT(*) AS count FROM vault_use_records').get()).toEqual({
        count: 0,
      });
      const calls = db.sqlite
        .prepare('SELECT COUNT(*) AS count FROM capability_calls WHERE status = ?')
        .get('succeeded') as { count: number };
      expect(calls.count).toBeGreaterThan(0);
    }
    await f.call('catalog.shared-mcp-set-disabled', {
      workspaceId: f.workspaces[0]!.id,
      mcpId: serverId,
      disabled: true,
      expectedRevision: 0,
    });
    const contacts = f.upstream.methods.length;
    const resolutions = f.materialResolution.mock.calls.length;
    expectRefusal(await workers[0]!.call('blocked'));
    expect(f.upstream.methods).toHaveLength(contacts);
    expect(f.materialResolution).toHaveBeenCalledTimes(resolutions);
    expect((await workers[1]!.call('still-available')).body).toMatchObject({
      result: { content: [{ text: 'still-available' }] },
    });
    expect(
      existsSync(join(f.dataRoot, 'workspaces', f.workspaces[1]!.id, 'catalog/catalog.json'))
    ).toBe(false);
    for (const workspace of f.workspaces) {
      f.outputs.push(await f.call('catalog.shared-mcp-list', { workspaceId: workspace.id }));
    }
    f.outputs.push(f.store.listAllItems(), f.store.listCommandRequests());
    for (const db of [f.coreDb]) {
      for (const table of [
        'audit_events',
        'vault_use_records',
        'vault_injection_plans',
        'vault_injection_receipts',
      ]) {
        f.outputs.push(db.sqlite.prepare(`SELECT * FROM ${table}`).all());
      }
    }
    for (const db of f.workspaceDbs) {
      for (const table of [
        'audit_events',
        'vault_use_records',
        'capability_calls',
        'mcp_tool_schema_snapshots',
        'usage_records',
      ]) {
        f.outputs.push(db.sqlite.prepare(`SELECT * FROM ${table}`).all());
      }
    }
    const publicBytes = JSON.stringify(f.outputs);
    expect(publicBytes).not.toContain(canary);
    expect(publicBytes).not.toContain(JSON.stringify(canary).slice(1, -1));
  });

  it('refuses a canonical Workspace copy of the endpoint, binding and Server grant before resolution or contact', async () => {
    const f = await fixture();
    const { grant } = await sharedSetup(f);
    const workspaceId = f.workspaces[0]!.id;
    const owner = { kind: 'workspace' as const, workspaceId };
    const created = createMcpConfig({
      owner,
      dataRoot: f.dataRoot,
      id: serverId,
      displayName: 'Local copy',
      expectedRevision: 0,
      createdAt: new Date().toISOString(),
      selectCurrent: true,
      allowedTools: ['echo'],
      declaration: { kind: 'http', endpoint: f.upstream.url },
    });
    updateMcpBinding({
      owner,
      dataRoot: f.dataRoot,
      entryId: serverId,
      expectedRevision: created.catalog.revision,
      binding: {
        ...created.catalog.mcp.bindings[0]!,
        enabled: true,
        credentialBindings: [
          {
            slot: 'auth',
            vaultGrantId: grant.grantId,
            presentation: 'bearer',
            sink: { kind: 'header', name: 'Authorization' },
          },
        ],
      },
    });
    expect((await f.manager.reload({ mode: 'safe', dryRun: false })).status).toBe('applied');
    for (const forgedOrigin of [false, true]) {
      const catalog = composeWorkspaceMcpCatalog({ dataRoot: f.dataRoot, workspaceId });
      if (forgedOrigin) catalog.servers[0]!.scope = 'server';
      const contacts = f.upstream.methods.length;
      const resolutions = f.materialResolution.mock.calls.length;
      if (forgedOrigin) {
        await expect(f.worker(workspaceId, catalog)).rejects.toThrow(
          'Workspace MCP server not found'
        );
      } else {
        const worker = await f.worker(workspaceId);
        expectRefusal(await worker.call('must-not-contact'));
      }
      expect(f.materialResolution).toHaveBeenCalledTimes(resolutions);
      expect(f.upstream.methods).toHaveLength(contacts);
    }
  });

  it('refuses contradictory Server backend classification before material resolution or upstream contact', async () => {
    const f = await fixture();
    await sharedSetup(f);
    const worker = await f.worker(f.workspaces[0]!.id);
    const backend = f.vaultUnlockState.backend();
    const inventory = backend.listReferences.bind(backend);
    vi.spyOn(backend, 'listReferences').mockImplementation((input) =>
      inventory(input).map((item) => ({
        ...item,
        providerSubscriptionAccount: {
          accountSlotId: 'synthetic-slot',
          subscriptionProviderId: 'openai-codex' as const,
        },
      }))
    );
    expectRefusal(await worker.call('must-not-resolve'));
    expect(f.materialResolution).not.toHaveBeenCalled();
    expect(f.upstream.methods).toEqual([]);
  });

  it.each([
    'current',
    'other-administrator',
    'administrator-session',
    'revoked-administrator-session',
    'ordinary-session',
    'grant-revoked',
    'server-disabled',
  ] as const)('executes captured shared approval only with %s authority', async (authority) => {
    const f = await fixture();
    const { grant } = await sharedSetup(f);
    const catalog = loadResourceCatalog(f.dataRoot, { kind: 'server' });
    const binding = catalog.mcp.bindings.find((item) => item.entryId === serverId)!;
    await f.call('administration.server-mcp-update-binding', {
      mcpId: serverId,
      expectedRevision: catalog.revision,
      bindingRevision: binding.revision,
      enabled: true,
      allowedTools: ['echo'],
      schemaPolicy: 'tracking',
    });
    const worker = await f.worker(f.workspaces[0]!.id);
    expect((await worker.list()).body).toMatchObject({ result: { tools: expect.any(Array) } });
    const policy = await admitTestMcpApproval({
      coreDb: f.coreDb,
      document: f.manager.current().openKitConfig.policy?.mediation,
      workspaceId: worker.workspaceId,
      serverId,
      toolName: 'echo',
      userId: FIXTURE_LOCAL_USER_ID,
      threadId: worker.pkg.scope.threadId,
      turnId: worker.pkg.scope.turnId,
    });
    // Preserve the fixture's in-memory Agent and Gateway supply while admitting this condition.
    f.manager.current().openKitConfig.policy = {
      ...f.manager.current().openKitConfig.policy,
      mediation: policy,
    };
    expect((await worker.call('approved-shared-message')).body).toMatchObject({
      result: { structuredContent: { status: 'pending-approval' } },
    });
    const db = f.workspaceDbs[0]!;
    const records = listThreadPendingRequests(
      db.sqlite,
      worker.workspaceId,
      worker.pkg.scope.threadId
    );
    expect(records).toHaveLength(1);
    const pending = records[0]!;
    expect(f.upstream.methods).not.toContain('tools/call');
    if (authority === 'grant-revoked') {
      await f.call('vault.server-mcp-grant-revoke', { grantId: grant.grantId });
    } else if (authority === 'server-disabled') {
      const current = loadResourceCatalog(f.dataRoot, { kind: 'server' });
      const currentBinding = current.mcp.bindings.find((item) => item.entryId === serverId)!;
      await f.call('administration.server-mcp-update-binding', {
        mcpId: serverId,
        expectedRevision: current.revision,
        bindingRevision: currentBinding.revision,
        enabled: false,
        allowedTools: ['echo'],
        schemaPolicy: 'tracking',
      });
    }
    let approvingUserId = FIXTURE_LOCAL_USER_ID;
    let approvingCredential = f.admin.secret;
    const session =
      authority === 'administrator-session' ||
      authority === 'revoked-administrator-session' ||
      authority === 'ordinary-session';
    if (authority === 'other-administrator' || session) {
      approvingUserId = testEntityId('usr', `shared-mcp-approver-${authority}`);
      f.coreDb.db
        .insert(users)
        .values({
          id: approvingUserId,
          displayName: 'Synthetic approving administrator',
          email: `${approvingUserId}@openkit.invalid`,
        })
        .run();
      if (authority !== 'ordinary-session') {
        const token = createOpenKitAccessTokenRecord(f.coreDb, {
          ownerUserId: approvingUserId,
          scope: 'server-admin',
          workspaceIds: [],
          expiresAt: '2999-01-01T00:00:00.000Z',
        });
        approvingCredential = token.secret;
        if (session)
          expect(setDefaultServerAdminTokenId(f.coreDb, approvingUserId, token.tokenId)).toBe(true);
        if (authority === 'revoked-administrator-session')
          revokeOpenKitAccessTokenRecord(f.coreDb, token.tokenId);
      }
    }
    const membership = () =>
      readOwnerMembershipRows(f.coreDb, worker.workspaceId).filter(
        (row) => row.user_id === approvingUserId
      );
    if (session) expect(membership()).toEqual([]);
    const resolutions = f.materialResolution.mock.calls.length;
    const contacts = f.upstream.methods.length;
    const approval = {
      workspaceId: worker.workspaceId,
      threadId: pending.threadId,
      turnId: pending.raisingTurnId,
      approvalRequestId: pending.requestId,
      decision: 'granted',
    };
    const response = session
      ? await f.sessionSend(approvingUserId, 'approval.respond', approval)
      : await f.send('approval.respond', approval, approvingCredential);
    const responseBody = await response.json();
    f.outputs.push(responseBody);
    const settled = readPendingRequest(db.sqlite, pending.requestId)!;
    if (authority === 'revoked-administrator-session' || authority === 'ordinary-session') {
      expect(response.status).toBe(403);
      expect(settled).toEqual(pending);
      expect(f.materialResolution).toHaveBeenCalledTimes(resolutions);
      expect(f.upstream.methods).toHaveLength(contacts);
    } else {
      expect(response.status, JSON.stringify(responseBody)).toBe(200);
    }
    if (
      authority === 'current' ||
      authority === 'other-administrator' ||
      authority === 'administrator-session'
    ) {
      expect(settled.disposition, settled.dispositionReason ?? 'No disposition reason.').toBe(
        'approved-executed'
      );
      expect(f.upstream.methods.filter((method) => method === 'tools/call')).toHaveLength(1);
      expect(settled.responsibleUserId).toBe(FIXTURE_LOCAL_USER_ID);
      if (session)
        expect(settled.decidingActorContext).toMatchObject({
          kind: 'session',
          userId: approvingUserId,
        });
      expect(listServerAuditEvents(f.coreDb)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            action: 'vault.resolve',
            capabilityCallId: settled.executionCallId,
            actor: { kind: 'user', id: approvingUserId },
            workspaceId: worker.workspaceId,
            launchId: worker.pkg.scope.launchId,
          }),
        ])
      );
    } else {
      expect(settled.disposition).not.toBe('approved-executed');
      expect(f.upstream.methods).not.toContain('tools/call');
    }
    if (session) expect(membership()).toEqual([]);
    expect(JSON.stringify(f.outputs)).not.toContain(canary);
  });

  it.each(['rotate', 'rotate-canonical-only', 'lock'] as const)(
    'rechecks %s material after asynchronous discovery and sends no tools/call',
    async (change) => {
      const f = await fixture();
      const { reference } = await sharedSetup(f);
      const worker = await f.worker(f.workspaces[0]!.id);
      const entered = f.upstream.holdDiscovery();
      const pending = worker.call('must-not-use-stale-material');
      try {
        await Promise.race([
          entered,
          pending.then(() => {
            throw new Error('Worker request settled before the discovery gate.');
          }),
        ]);
        let mutation: Promise<unknown> = Promise.resolve();
        if (change === 'lock') {
          f.vaultUnlockState.lock();
        } else if (change === 'rotate-canonical-only') {
          // Keep the connection alive to isolate the final material identity check from teardown.
          const rotated = f.vaultUnlockState.backend().rotate({
            referenceId: reference.referenceId,
            material: 'synthetic-rotated-shared-material',
          });
          await advanceActiveVaultReferenceVersion(f.coreDb, {
            expectedWriterGeneration: 0,
            referenceId: reference.referenceId,
            currentVersion: rotated.currentVersion,
          });
        } else {
          mutation = f.call('vault.server-mcp-secret-rotate', {
            referenceId: reference.referenceId,
            material: 'synthetic-rotated-shared-material',
          });
          await vi.waitFor(() => {
            expect(
              f.vaultUnlockState
                .backend()
                .listReferences()
                .find((item) => item.referenceId === reference.referenceId)?.currentVersion
            ).toBe(2);
          });
        }
        f.upstream.releaseDiscovery();
        await mutation;
        expectRefusal(await pending);
        expect(f.upstream.methods).not.toContain('tools/call');
      } finally {
        f.upstream.releaseDiscovery();
        await pending;
      }
    }
  );

  it.each(['grant-revoke', 'server-disable', 'server-disable-canonical-only'] as const)(
    'rechecks %s after asynchronous discovery and sends no tools/call',
    async (change) => {
      const f = await fixture();
      const { grant } = await sharedSetup(f);
      const workspaceId = f.workspaces[0]!.id;
      const worker = await f.worker(workspaceId);
      const entered = f.upstream.holdDiscovery();
      const pending = worker.call('must-not-dispatch');
      try {
        await Promise.race([
          entered,
          pending.then(() => {
            throw new Error('Worker request settled before the discovery gate.');
          }),
        ]);
        const mutation =
          change === 'grant-revoke'
            ? f.call('vault.server-mcp-grant-revoke', { grantId: grant.grantId })
            : (() => {
                const catalog = loadResourceCatalog(f.dataRoot, { kind: 'server' });
                const binding = catalog.mcp.bindings.find((entry) => entry.entryId === serverId)!;
                if (change === 'server-disable-canonical-only') {
                  // Keep the transport alive and loaded config unchanged to isolate the final canonical effect check.
                  return Promise.resolve(
                    updateMcpBinding({
                      dataRoot: f.dataRoot,
                      owner: { kind: 'server' },
                      entryId: serverId,
                      expectedRevision: catalog.revision,
                      binding: { ...binding, enabled: false },
                    })
                  );
                }
                return f.call('administration.server-mcp-update-binding', {
                  mcpId: serverId,
                  expectedRevision: catalog.revision,
                  bindingRevision: binding.revision,
                  enabled: false,
                  allowedTools: ['echo'],
                  schemaPolicy: 'tracking',
                });
              })();
        // The catalog/Vault mutation may also await connection cleanup; release after authority commits.
        await vi.waitFor(() => {
          if (change !== 'grant-revoke') {
            expect(
              loadResourceCatalog(f.dataRoot, { kind: 'server' }).mcp.bindings.find(
                (entry) => entry.entryId === serverId
              )?.enabled
            ).toBe(false);
          } else {
            expect(
              f.coreDb.sqlite
                .prepare('SELECT status FROM vault_grants WHERE grant_id = ?')
                .get(grant.grantId)
            ).toEqual({ status: 'revoked' });
          }
        });
        f.upstream.releaseDiscovery();
        await mutation;
        expectRefusal(await pending);
        expect(f.upstream.methods).not.toContain('tools/call');
      } finally {
        f.upstream.releaseDiscovery();
        await pending;
      }
    }
  );
});

describe.skipIf(process.platform === 'win32')(
  'Workspace Vault revocation of resident Gateway stdio',
  () => {
    it.each([
      ['grant', 'resident', 'removed-binding'],
      ['reference', 'resident', 'current-binding'],
      ['narrow', 'resident', 'current-binding'],
      ['grant', 'initializing', 'current-binding'],
      ['grant', 'in-flight', 'current-binding'],
      ['grant', 'resident', 'signal-refused'],
    ] as const)(
      'joins %s revocation to %s physical closure (%s)',
      async (target, phase, condition) => {
        const f = await workspaceStdioFixture(phase === 'initializing');
        let childPid = 0;
        let activity: Promise<unknown> | undefined;
        let gatewayOutcome: Promise<unknown> | undefined;
        let discovered: Promise<unknown> | undefined;
        let mutation: Promise<unknown> | undefined;
        let deadline: ReturnType<typeof setTimeout> | undefined;
        let refusedSignal: ReturnType<typeof vi.spyOn> | undefined;
        const kill = process.kill.bind(process);
        try {
          let pending: ReturnType<typeof f.worker.call> | undefined;
          if (phase !== 'initializing') {
            // Reuse exactly the input admitted by successful real Worker discovery. The Gateway
            // owns this retained session and tool call without an unrelated native Worker ledger.
            const discovery = vi.spyOn(f.workerMcpGateway, 'listTools');
            expect((await f.worker.list()).status).toBe(200);
            const admitted = discovery.mock.calls[0]![0];
            discovery.mockRestore();
            // Discovery closed its prior child. Both paths need fresh physical-session evidence.
            for (const marker of [f.pidFile, f.descendantFile, f.requestFile])
              rmSync(marker, { force: true });
            if (phase === 'in-flight') {
              gatewayOutcome = f.workerMcpGateway
                .callTool({
                  ...admitted,
                  signal: undefined,
                  toolName: 'echo',
                  arguments: { message: 'timeout' },
                })
                .then(
                  () => null,
                  (error: unknown) => error
                );
              activity = gatewayOutcome.then(() => undefined);
            } else {
              // Discovery returns after the fresh child is up: its marker must already exist.
              discovered = f.workerMcpGateway.listTools({ ...admitted, signal: undefined });
              await discovered;
            }
          } else {
            pending = f.worker.call('resident');
            activity = pending.then(
              () => undefined,
              () => undefined
            );
          }
          const markerDeadline = Date.now() + MARKER_FAILURE_MS;
          // The child writes its PID after process start and SDK import: wait for that write, not a fixed window.
          await waitForMarker(
            f.pidFile,
            () => existsSync(f.pidFile) && readFileSync(f.pidFile, 'utf8') !== '',
            (pending ?? gatewayOutcome ?? discovered)!,
            markerDeadline
          );
          childPid = Number(readFileSync(f.pidFile, 'utf8'));
          expect(Number.isInteger(childPid) && childPid > 1).toBe(true);
          expect(kill(childPid, 0)).toBe(true);
          if (phase === 'in-flight') {
            await waitForMarker(
              f.requestFile,
              () =>
                existsSync(f.requestFile) &&
                readFileSync(f.requestFile, 'utf8').includes('timeout'),
              gatewayOutcome,
              markerDeadline
            );
          }
          const descendant =
            phase === 'initializing'
              ? undefined
              : (JSON.parse(readFileSync(f.descendantFile, 'utf8')) as {
                  pid: number;
                  supervisorPid: number;
                });
          if (condition === 'removed-binding') {
            const current = loadResourceCatalog(f.dataRoot, f.owner);
            removeMcpEntry({
              dataRoot: f.dataRoot,
              owner: f.owner,
              mcpId: serverId,
              expectedRevision: current.revision,
            });
            expect(kill(childPid, 0)).toBe(true);
          }
          if (condition === 'signal-refused') {
            const groupId = descendant!.supervisorPid;
            refusedSignal = vi.spyOn(process, 'kill').mockImplementation(((
              pid: number,
              signal?: NodeJS.Signals | number
            ) => {
              if (pid === -groupId || pid === groupId) {
                throw Object.assign(new Error('Fixture-owned group signal refused.'), {
                  code: 'EPERM',
                });
              }
              return kill(pid, signal);
            }) as typeof process.kill);
          }
          const operation =
            target === 'reference'
              ? 'vault.secret-revoke'
              : target === 'narrow'
                ? 'vault.grant-narrow'
                : 'vault.grant-revoke';
          const input = {
            workspaceId: f.workspaceId,
            ...(target === 'reference'
              ? { referenceId: f.reference.referenceId }
              : { grantId: f.grant.grantId }),
            ...(target === 'narrow'
              ? { constraints: { targetCapabilityId: 'mcp.call-tool' } }
              : {}),
          };
          const revoking = f.send(operation, input);
          mutation = revoking.then(
            () => undefined,
            () => undefined
          );
          const response = await Promise.race([
            revoking,
            new Promise<never>((_, reject) => {
              deadline = setTimeout(
                () => reject(new Error('Revocation waited for the normal MCP request timeout.')),
                4_000
              );
            }),
          ]);
          expect(getVaultGrant(f.coreDb, f.grant.grantId)?.status).toBe('revoked');
          if (condition === 'signal-refused') {
            expect(response.status).toBe(409);
            await expect(response.json()).resolves.toMatchObject({ code: 'recovery_required' });
            expect(kill(childPid, 0)).toBe(true);
            expect(kill(descendant!.pid, 0)).toBe(true);
          } else {
            expect(response.status).toBe(200);
            expect(() => kill(childPid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
            if (descendant)
              expect(() => kill(descendant.pid, 0)).toThrow(
                expect.objectContaining({ code: 'ESRCH' })
              );
            if (pending) expectRefusal(await pending);
            if (gatewayOutcome)
              await expect(gatewayOutcome).resolves.toMatchObject({ code: 'mcp-call-failed' });
          }
        } finally {
          if (deadline) clearTimeout(deadline);
          refusedSignal?.mockRestore();
          // Release an unadmitted initializer before asking the real owner to reap the whole group.
          if (phase === 'initializing' && (childPid || existsSync(f.pidFile))) {
            const pid = childPid || Number(readFileSync(f.pidFile, 'utf8'));
            try {
              kill(pid, 'SIGTERM');
            } catch (error) {
              expect(error).toHaveProperty('code', 'ESRCH');
            }
          }
          await f.workerMcpGateway.closeWorkspace(f.workspaceId);
          await activity;
          await mutation;
        }
      }
    );

    it('links Workspace MCP resolution outcomes to the admitted actor without duplicate use records', async () => {
      for (const outcome of ['succeeded', 'failed'] as const) {
        // Each package starts without a cached schema, so discovery must resolve its credential.
        const f = await workspaceStdioFixture();
        const db = f.workspaceDbs[0]!;
        const observedUseIds = new Set(listVaultUseRecords(db).map((use) => use.useId));
        if (outcome === 'failed')
          f.materialResolution.mockImplementationOnce(() => {
            throw new VaultBackendError('reference-not-found', 'Synthetic resolution failure.');
          });
        const initialResolutions = f.materialResolution.mock.calls.length;
        const result = await f.worker.list();
        expect(f.materialResolution).toHaveBeenCalledTimes(initialResolutions + 1);
        if (outcome === 'succeeded')
          expect(result.body).toMatchObject({ result: { tools: expect.any(Array) } });
        else expectRefusal(result);
        const added = listVaultUseRecords(db).filter((use) => !observedUseIds.has(use.useId));
        // Vault's Plan-before-Use-before-Receipt rule requires one resolution record, not a second producer.
        expect(added).toHaveLength(1);
        const use = added[0]!;
        observedUseIds.add(use.useId);
        expect(use).toMatchObject({
          vaultReferenceId: f.reference.referenceId,
          grantId: f.grant.grantId,
          ownerScope: 'workspace',
          workspaceId: f.workspaceId,
          launchId: f.worker.pkg.scope.launchId,
          planId: expect.any(String),
          capabilityCallId: expect.any(String),
          auditEventId: expect.any(String),
          outcome,
          failureCode: outcome === 'failed' ? 'reference-not-found' : null,
        });
        const audit = listWorkspaceAuditEvents(db, f.workspaceId).find(
          (event) => event.id === use.auditEventId
        );
        // Core Vault requires reference, scope, actor context and injection-path auditability.
        expect(audit).toMatchObject({
          action: 'vault.resolve',
          actor: { kind: 'user', id: FIXTURE_LOCAL_USER_ID },
          workspaceId: f.workspaceId,
          launchId: use.launchId,
          capabilityCallId: use.capabilityCallId,
          vaultGrantId: use.grantId,
          resource: `vault:${use.vaultReferenceId}`,
          outcome,
        });
        expect(JSON.stringify({ use, audit })).not.toContain(JSON.stringify(canary).slice(1, -1));
        await revokeVaultGrant(f.coreDb, { grantId: f.grant.grantId });
        const resolutions = f.materialResolution.mock.calls.length;
        expectRefusal(await f.worker.call('must-not-resolve'));
        expect(f.materialResolution).toHaveBeenCalledTimes(resolutions);
        expect(
          listVaultUseRecords(db)
            .map((use) => use.useId)
            .sort()
        ).toEqual([...observedUseIds].sort());
      }
    });

    it('rechecks a grant revoked after material resolution before registering a new child', async () => {
      const f = await workspaceStdioFixture();
      expect(existsSync(f.pidFile)).toBe(false);
      expect(existsSync(f.descendantFile)).toBe(false);
      const resolutions = f.materialResolution.mock.calls.length;
      const emit = Worker.prototype.emit;
      const reached = Promise.withResolvers<void>();
      let deliver: (() => void) | undefined;
      let heldUseId: string | undefined;
      let enabled = true;
      let settled = false;
      const hold = vi.spyOn(Worker.prototype, 'emit').mockImplementation(function (
        this: Worker,
        event: string | symbol,
        ...args: unknown[]
      ) {
        const reply = controlWorkerReply(args[0]) as
          | {
              operation?: string;
              status?: string;
              result?: {
                kind?: string;
                value?: {
                  useId?: string;
                  ownerScope?: string;
                  workspaceId?: string;
                  vaultReferenceId?: string;
                  grantId?: string;
                  outcome?: string;
                };
              };
            }
          | undefined;
        const use = reply?.result?.value;
        if (
          enabled &&
          !heldUseId &&
          event === 'message' &&
          reply?.operation === 'vault' &&
          reply.status === 'ok' &&
          reply.result?.kind === 'use-create' &&
          use?.useId &&
          use.ownerScope === 'workspace' &&
          use.workspaceId === f.workspaceId &&
          use.vaultReferenceId === f.reference.referenceId &&
          use.grantId === f.grant.grantId &&
          use.outcome === 'succeeded'
        ) {
          heldUseId = use.useId;
          // Hold the genuine Workspace acknowledgement after material resolution and commit.
          deliver = () => emit.call(this, event, ...args);
          reached.resolve();
          return true;
        }
        return emit.call(this, event, ...args);
      });
      const release = () => {
        enabled = false;
        const pending = deliver;
        deliver = undefined;
        pending?.();
      };
      const outcome = f.worker.call('must-not-start').then(
        (value) => {
          settled = true;
          return { ok: true as const, value };
        },
        () => {
          settled = true;
          return { ok: false as const };
        }
      );
      try {
        await Promise.race([
          reached.promise,
          outcome.then(() => {
            throw new Error('Worker request settled before the real Workspace Use reply.');
          }),
        ]);
        expect(settled).toBe(false);
        expect(f.materialResolution).toHaveBeenCalledTimes(resolutions + 1);
        expect(listVaultUseRecords(f.workspaceDbs[0]!)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              useId: heldUseId,
              vaultReferenceId: f.reference.referenceId,
              grantId: f.grant.grantId,
              outcome: 'succeeded',
            }),
          ])
        );
        expect(existsSync(f.pidFile)).toBe(false);
        expect(existsSync(f.descendantFile)).toBe(false);
        // Core and Workspace writers are independent: await the actual Core fence while held.
        expect((await revokeVaultGrant(f.coreDb, { grantId: f.grant.grantId })).status).toBe(
          'revoked'
        );
        expect(getVaultGrant(f.coreDb, f.grant.grantId)?.status).toBe('revoked');
        expect(settled).toBe(false);
        release();
        const completed = await outcome;
        expect(completed.ok).toBe(true);
        if (!completed.ok) throw new Error('Worker request did not return a normalized refusal.');
        const result = completed.value;
        expect(getVaultGrant(f.coreDb, f.grant.grantId)?.status).toBe('revoked');
        expect(existsSync(f.pidFile)).toBe(false);
        expect(existsSync(f.descendantFile)).toBe(false);
        expectRefusal(result);
      } finally {
        release();
        await outcome;
        hold.mockRestore();
      }
    });
  }
);
