// openkit-test-platform: posix
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
} from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  type SandboxIntegrationClient,
  WorkerHarness,
  type WorkerResidentAdapter,
} from '../../../../packages/worker-shim/src/index.js';
import type { CoreApp, CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { createWorkerHarnessBroker } from '../runtime/worker-harness-broker.js';
import { createWorkerLogin, planWorkerLogin } from '../runtime/worker-login.js';
import { closeRevokedCredentialBindings } from '../vault/vault-operation-implementations.js';
import * as vaultStorage from '../vault/vault-storage.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import * as executionStorage from './execution-turn-storage-ops.js';
import { createStorageFixture } from './test-support/storage-fixture.js';

const ACCESS = 'access-token-of-the-login-owner';
const REFRESH = 'refresh-token-that-never-leaves-core';
const ACCOUNT = 'account-of-the-login-owner';
const SANDBOX = 'sandbox-of-this-run';
const INTEGRATION = 'integration-of-this-sandbox';
const DIGEST = 'd'.repeat(64);

const cleanups: (() => Promise<void> | void)[] = [];
vi.mock('../vault/vault-storage.js', async (original) => ({
  ...(await original<typeof vaultStorage>()),
}));
vi.mock('./execution-turn-storage-ops.js', async (original) => ({
  ...(await original<typeof executionStorage>()),
}));

let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  vi.restoreAllMocks();
});

/** A running Worker whose package declares a login that its owner shared with the Workspace. */
async function runningWorker(material = { access: ACCESS, account: ACCOUNT }) {
  const ownerId = allocateEntityId('usr');
  const fixture = createStorageFixture([ownerId]);
  cleanups.push(() => fixture.close());
  const { dataRoot, workspaceId } = fixture;
  fixture.core
    .prepare(
      `INSERT INTO users (id, display_name, email, email_verified, kind, status)
       VALUES (?, 'Owner', ?, 1, 'human', 'active')`
    )
    .run(ownerId, `${ownerId}@example.test`);

  const vault = createVaultUnlockState({
    backendKind: 'encrypted-file',
    dataRoot,
  });
  await vault.unlock({ masterKey: randomBytes(32) });
  const referenceId = allocateEntityId('vault');
  const grantId = allocateEntityId('grant');
  await vault.backend().store(
    {
      referenceId,
      material: JSON.stringify({
        tokens: {
          access_token: material.access,
          refresh_token: REFRESH,
          account_id: material.account,
        },
      }),
      metadata: { ownerScope: 'user', userId: ownerId },
    },
    async () =>
      (
        await vaultStorage.createVaultReferenceOffMain(dataRoot, {
          referenceId,
          ownerScope: 'user',
          userId: ownerId,
          displayName: 'Codex harness Login',
          secretKind: 'codex-auth-json',
          backendKind: 'encrypted-file',
          backendLocator: `encrypted-file://user/${ownerId}/vault/${referenceId}`,
          login: { provider: 'codex', accountId: ACCOUNT, quarantined: false },
        })
      ).reference
  );
  await vaultStorage.createVaultGrantOffMain(dataRoot, {
    grantId,
    vaultReferenceId: referenceId,
    ownerScope: 'workspace',
    workspaceId,
    allowedInjectionPaths: ['runtime-token'],
    lifetime: 'workspace',
  });

  const root = mkdtempSync(join(tmpdir(), 'openkit-worker-login-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const environment = packageWithLogin(join(root, 'openkit'), {
    workspaceId,
    ownerId,
    referenceId,
    grantId,
  });
  const { threadId, turnId, launchId } = environment.scope;
  const attemptId = allocateEntityId('attempt');
  const harnessHandleId = `handle-${launchId}`;
  await planWorkerLogin(dataRoot, environment);

  let hasOpenAttempt = true;
  let deadline = deadlineFromTimeoutMs(60_000);
  const triggerActor = { kind: 'user', id: ownerId } as const;
  const readWorkerAdmission = async () =>
    hasOpenAttempt
      ? {
          workspaceId,
          threadId,
          turnId,
          triggerActor,
          serverAdminTokenId: null,
          credentialRef: null,
        }
      : null;
  const broker = createWorkerHarnessBroker({
    dataRoot,
    gateway: {} as GatewayModule,
    runtimeConfig: { current: () => ({}) } as unknown as RuntimeConfigManager,
    readWorkerAdmission,
    onRawOutputStop: async () => {},
  });
  broker.registerHarness({
    harnessInstanceId: 'harness-of-this-run',
    sandboxBindingRef: SANDBOX,
    sandboxIntegrationBindingRef: INTEGRATION,
    requiredAdapterKind: 'codex',
  });
  const { token } = broker.registerWorkerSession(environment, SANDBOX, { leaseId: attemptId });
  const secrets: string[] = [];
  const app = new Hono() as unknown as CoreApp;
  broker.mountRoutes(app);
  createWorkerLogin(
    { dataRoot, vault, admission: { dataRoot } as unknown as CoreServices['admission'] },
    {
      gateway: broker.gateway,
      readWorkerAdmission,
      isFromSandboxOf: broker.isFromSandboxOf,
      runOf: (id) =>
        id === turnId
          ? {
              attemptId,
              snapshotId: environment.snapshotId,
              launchId,
              harnessHandleId,
              turnSequence: 0,
              deadline,
              keepSecret: (secret) => void secrets.push(secret),
            }
          : null,
    }
  ).mountRoutes(app);

  const run = {
    workspaceId,
    threadId,
    turnId,
    launchId,
    packageSnapshotId: environment.snapshotId,
    harnessHandleId,
    leaseId: attemptId,
    turnSequence: 0,
  };
  const receiptId = `receipt_${environment.snapshotId}_login`;
  const requests = {
    acquire: { kind: 'acquire', reason: 'activate', ...run },
    complete: { kind: 'complete', receiptId, materialGeneration: 1, ...run },
    observe: {
      kind: 'observe',
      receiptId,
      materialGeneration: 1,
      observation: { state: 'available', windows: [], source: 'native-read' },
      ...run,
    },
  };
  /** Sends a request as the Host does: it adds the Sandbox that the request came from. */
  const send = async (body: unknown, from: { token?: string; integration?: string } = {}) => {
    const response = await app.request('/worker-control/harness/login', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${from.token ?? token}`,
        'content-type': 'application/json',
        'x-openkit-integration-binding': from.integration ?? INTEGRATION,
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return {
      status: response.status,
      cacheControl: response.headers.get('cache-control'),
      body: text ? (JSON.parse(text) as unknown) : null,
    };
  };
  const receipts = () => vaultStorage.listVaultInjectionReceiptsOffMain(dataRoot, { grantId });
  const uses = () =>
    vaultStorage.listVaultUseRecordsOffMain(
      dataRoot,
      { ownerScope: 'workspace', workspaceId },
      { grantId }
    );
  return {
    ...{ fixture, dataRoot, root, environment, token, app, send, requests, secrets, broker },
    ...{ ownerId, workspaceId, referenceId, grantId, attemptId, harnessHandleId, receipts, uses },
    endAttempt: () => {
      hasOpenAttempt = false;
    },
    /** Uses up the time of the Turn. Its attempt stays open, as it does while the Turn settles. */
    endTime: () => {
      deadline = deadlineFromTimeoutMs(0);
    },
  };
}
type RunningWorker = Awaited<ReturnType<typeof runningWorker>>;

const refused = {
  status: 403,
  cacheControl: 'no-store',
  body: { code: 'worker_login_unavailable', message: 'This Worker cannot use a login now.' },
};

/** Every file below `root` that holds one of the credentials, apart from the encrypted Vault. */
function filesWithCredentials(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => {
      const content = readFileSync(path);
      return content.includes(ACCESS) || content.includes(REFRESH);
    });
}

function expectNoCredentialLeft(worker: RunningWorker) {
  expect(filesWithCredentials(worker.dataRoot)).toEqual([]);
  expect(filesWithCredentials(worker.root)).toEqual([]);
  const logged = log.mock.calls
    .map((call: unknown[]) => call.map((part) => JSON.stringify(part)).join(' '))
    .join('\n');
  for (const secret of [ACCESS, REFRESH, ACCOUNT]) expect(logged).not.toContain(secret);
}

// A-VLT-9, A-VLT-10, A-VLT-11, A-SBX-19
it('gives the login to the Harness of the running Turn and records that it arrived', async () => {
  const worker = await runningWorker();
  const { environment, requests, send } = worker;
  let login: Parameters<WorkerResidentAdapter['openSession']>[0]['hostManagedLogin'];
  const received: unknown[] = [];
  const adapter: WorkerResidentAdapter = {
    createInputConsumptionObserver: () => async () => {},
    async openSession(input) {
      login = input.hostManagedLogin;
      return {
        exited: new Promise(() => {}),
        childState: () => 'running' as const,
        close: async () => {},
        nativeHandle: async () => ({ state: 'pending' as const }),
        async startTurn() {
          if (!login) throw new Error('The Harness offers no login.');
          const access = await login.acquire('activate');
          received.push(access, (await worker.receipts()).length);
          const { receiptId, materialGeneration } = access;
          await login.complete({ receiptId, materialGeneration });
          await login.observe({
            receiptId,
            materialGeneration,
            observation: { state: 'available', windows: [], source: 'native-read' },
          });
          return {
            settled: new Promise(() => {}),
            steer: async () => ({ disposition: 'refused' }) as never,
            interrupt: async () => {},
          };
        },
      };
    },
  };
  const harness = new WorkerHarness({
    adapters: { codex: adapter },
    environment: {},
    integration: integrationOf(worker),
    rootDirectory: join(worker.root, 'private'),
    sandboxRoot: join(worker.root, 'openkit'),
    threadRootDirectory: join(worker.root, 'threads'),
  });
  const { launchId, threadId, turnId, workspaceId } = environment.scope;
  const selector = { launchId, harnessHandleId: worker.harnessHandleId };
  const packagePath = join(worker.root, 'openkit', 'sessions', launchId, 'config', 'package.json');
  let sequence = 0;
  const command = (operation: 'session.open' | 'turn.start', body: Record<string, unknown>) =>
    harness.handle({
      body: { ...selector, threadId, workspaceId, ...body },
      harnessInstanceId: 'harness-of-this-run',
      operation,
      operationId: sha256Hex(`${launchId}:${sequence}`),
      schemaVersion: 2,
      sequence: sequence++,
    });
  const secret = () => randomBytes(32).toString('base64url');
  const opened = await command('session.open', {
    adapterId: 'codex',
    bindingCompatibilityKey: DIGEST,
    capabilityLoopbackCredential: secret(),
    inferenceLoopbackCredential: secret(),
    openAllowanceMs: 60_000,
    effectiveSetupGeneration: 1,
    resume: null,
  });
  expect(opened).toMatchObject({ disposition: 'succeeded' });
  const started = await command('turn.start', {
    aepRef: packagePath,
    capabilityToken: secret(),
    contextPackageId: `ctxpkg_${turnId}`,
    contextRef: join(worker.root, 'openkit', 'sessions', launchId, 'context'),
    deadline: '2099-01-01T00:00:00.000Z',
    inferenceToken: secret(),
    leaseId: worker.attemptId,
    packageSnapshotId: environment.snapshotId,
    turnId,
    turnSequence: 0,
    workerControlToken: worker.token,
  });
  expect(started).toMatchObject({ disposition: 'succeeded' });

  // The receipt follows the report of the Harness, not the answer of Core.
  expect(received).toEqual([
    {
      accessToken: ACCESS,
      accountId: ACCOUNT,
      planType: null,
      receiptId: requests.complete.receiptId,
      materialGeneration: 1,
    },
    0,
  ]);
  const receipts = await worker.receipts();
  expect(receipts).toMatchObject([
    { launchId, attemptId: worker.attemptId, revocationStatus: 'active' },
  ]);
  expect(await worker.uses()).toMatchObject([{ outcome: 'succeeded', launchId }]);
  const reference = await vaultStorage.findVaultReferenceOffMain(
    worker.dataRoot,
    worker.referenceId
  );
  expect(reference?.login?.observations).toMatchObject({ state: 'available' });
  // What the run leaves behind is checked for this value.
  expect(worker.secrets).toContain(ACCESS);

  expect(await send(requests.complete)).toMatchObject({ status: 204 });
  expect(await worker.receipts()).toEqual(receipts);
  expectNoCredentialLeft(worker);
});

const callers: Record<
  string,
  (
    worker: RunningWorker
  ) => Promise<Parameters<RunningWorker['send']>> | Parameters<RunningWorker['send']>
> = {
  'another Sandbox': ({ requests }) => [requests.acquire, { integration: 'another-sandbox' }],
  'an unknown token': ({ requests }) => [requests.acquire, { token: 'unknown' }],
  'an earlier attempt': ({ requests }) => [
    { ...requests.acquire, leaseId: allocateEntityId('attempt') },
  ],
  'another Turn': ({ requests }) => [{ ...requests.acquire, turnId: allocateEntityId('tu') }],
  'a Turn whose attempt ended': ({ requests, endAttempt }) => {
    endAttempt();
    return [requests.acquire];
  },
  'a Turn that has no time left': ({ requests, endTime }) => {
    endTime();
    return [requests.acquire];
  },
  'a Worker that Core closed': ({ requests, broker, environment }) => {
    broker.unregisterWorkerSession(environment.snapshotId);
    return [requests.acquire];
  },
  'a person who left the Workspace': ({ requests, fixture, ownerId }) => {
    fixture.workspace
      .prepare(`UPDATE workspace_members SET status = 'removed', removed_at = ? WHERE user_id = ?`)
      .run(new Date().toISOString(), ownerId);
    return [requests.acquire];
  },
  'a login that its owner no longer shares': async ({ requests, dataRoot, grantId }) => {
    await vaultStorage.revokeVaultGrantOffMain(dataRoot, { grantId });
    return [requests.acquire];
  },
  'a login that is quarantined': async ({ requests, dataRoot, ownerId, referenceId }) => {
    await vaultStorage.setVaultLoginStateOffMain(dataRoot, {
      userId: ownerId,
      referenceId,
      quarantined: true,
    });
    return [requests.acquire];
  },
  'a login that was renewed after the start': ({ requests, dataRoot, ownerId, referenceId }) => {
    renew(dataRoot, ownerId, referenceId);
    return [requests.acquire];
  },
  'a renewal by Core': ({ requests }) => [{ ...requests.acquire, reason: 'refresh' }],
  'a report without a delivery': ({ requests }) => [requests.complete],
  'an observation without a delivery': ({ requests }) => [requests.observe],
};

// A-VLT-13, A-VLT-15, A-VLT-19
it.each(Object.keys(callers))('refuses %s with the same answer and no login', async (name) => {
  const worker = await runningWorker();
  const caller = callers[name];
  if (!caller) throw new Error('Unknown case.');
  expect(await worker.send(...(await caller(worker)))).toEqual(refused);
  expect(await worker.receipts()).toEqual([]);
  expect((await worker.uses()).filter(({ outcome }) => outcome === 'succeeded')).toEqual([]);
  expect(worker.secrets).toEqual([]);
  expectNoCredentialLeft(worker);
});

// A-VLT-14
it.each([
  ['whose own time is over', { access: tokenUntil(1_000), account: ACCOUNT }],
  ['that belongs to another account', { access: ACCESS, account: 'another-account' }],
])('refuses a login %s', async (_name, material) => {
  const worker = await runningWorker(material);
  expect(await worker.send(worker.requests.acquire)).toEqual(refused);
  expect(await worker.receipts()).toEqual([]);
  expect(worker.secrets).toEqual([]);
});

// A-VLT-13
it('refuses a login that its owner withdraws while Core opens it', async () => {
  const worker = await runningWorker();
  const record = vaultStorage.createVaultUseRecordOffMain;
  vi.spyOn(vaultStorage, 'createVaultUseRecordOffMain').mockImplementationOnce(async (...input) => {
    const use = await record(...input);
    await vaultStorage.revokeVaultGrantOffMain(worker.dataRoot, { grantId: worker.grantId });
    return use;
  });
  expect(await worker.send(worker.requests.acquire)).toEqual(refused);
  expect(await worker.uses()).toMatchObject([{ outcome: 'succeeded' }]);
  expect(await worker.send(worker.requests.complete)).toEqual(refused);
  expect(await worker.receipts()).toEqual([]);
  expectNoCredentialLeft(worker);
});

// A-VLT-13, A-VLT-22
it.each(['its owner withdraws', 'its owner quarantines'])(
  'names the Worker that must stop when it can have a login that %s',
  async (name) => {
    const worker = await runningWorker();
    const { dataRoot, grantId, referenceId, ownerId, environment } = worker;
    const { workspaceId, launchId } = environment.scope;
    // The Harness got the answer of Core, and nobody confirmed that the login arrived.
    expect(await worker.send(worker.requests.acquire)).toMatchObject({ status: 200 });
    expect(await worker.receipts()).toEqual([]);
    const stopWorkersOf = vi.fn(async () => {});
    await closeRevokedCredentialBindings(
      { dataRoot, stopWorkersOf },
      name === 'its owner withdraws'
        ? { grantId, workspaceId }
        : { referenceId, owner: { ownerScope: 'user', userId: ownerId }, loginQuarantine: true }
    );
    expect(stopWorkersOf.mock.calls).toEqual([[[launchId]]]);
  }
);

// A-VLT-22
it('stops the Worker that a use names, and gives no proof, when the plan of the use cannot be read', async () => {
  const { dataRoot, grantId, environment, send, requests } = await runningWorker();
  const { workspaceId, launchId } = environment.scope;
  expect(await send(requests.acquire)).toMatchObject({ status: 200 });
  vi.spyOn(vaultStorage, 'getVaultInjectionPlanOffMain').mockRejectedValue(
    new Error('Unreadable.')
  );
  const stopWorkersOf = vi.fn(async () => {});
  await expect(
    closeRevokedCredentialBindings({ dataRoot, stopWorkersOf }, { grantId, workspaceId })
  ).rejects.toMatchObject({ code: 'credential_containment_unresolved' });
  expect(stopWorkersOf.mock.calls).toEqual([[[launchId]]]);
});

// A-VLT-22
it('stops the Workers that it knows, and gives no proof while another Workspace with a Worker cannot be read', async () => {
  const worker = await runningWorker();
  const { dataRoot, referenceId, ownerId, environment } = worker;
  expect(await worker.send(worker.requests.acquire)).toMatchObject({ status: 200 });
  const unreadable = allocateEntityId('ws');
  const homes = await vaultStorage.listVaultHomesOffMain(dataRoot);
  vi.spyOn(vaultStorage, 'listVaultHomesOffMain').mockResolvedValue({
    ...homes,
    workspaces: [
      { workspaceId: unreadable, generation: 1, lifecycleState: 'active' },
      ...homes.workspaces,
    ],
  });
  // The recorded use is enough to know the Worker, also without the list of the grants.
  const listGrants = vaultStorage.listVaultGrantsOffMain;
  vi.spyOn(vaultStorage, 'listVaultGrantsOffMain').mockImplementation(
    async (root, owner, filter) => {
      if (owner.ownerScope === 'workspace') throw new Error('The grants cannot be read.');
      return listGrants(root, owner, filter);
    }
  );
  const open = vi.spyOn(executionStorage, 'listOpenExecutionSandboxesOffMain');
  open.mockResolvedValue([{ workspaceId: unreadable, members: [] }] as never);
  const stopWorkersOf = vi.fn(async () => {});
  const withdrawal = () =>
    closeRevokedCredentialBindings(
      { dataRoot, stopWorkersOf },
      { referenceId, owner: { ownerScope: 'user', userId: ownerId }, loginQuarantine: true }
    );
  await expect(withdrawal()).rejects.toMatchObject({ code: 'credential_containment_unresolved' });
  expect(stopWorkersOf.mock.calls).toEqual([[[environment.scope.launchId]]]);
  // Its last Sandbox closes, so no Worker there can have the login any more.
  open.mockResolvedValue([]);
  await withdrawal();
});

// A-VLT-19
it('refuses a login when the time of the Turn ends while Core opens it', async () => {
  const worker = await runningWorker();
  const record = vaultStorage.createVaultUseRecordOffMain;
  vi.spyOn(vaultStorage, 'createVaultUseRecordOffMain').mockImplementationOnce(async (...input) => {
    const use = await record(...input);
    worker.endTime();
    return use;
  });
  expect(await worker.send(worker.requests.acquire)).toEqual(refused);
  expect(await worker.uses()).toMatchObject([{ outcome: 'succeeded' }]);
  expect(await worker.receipts()).toEqual([]);
  expectNoCredentialLeft(worker);
});

// A-FLT-60
it('asks for a new reading when it is unknown whether an observation was recorded', async () => {
  const worker = await runningWorker();
  await worker.send(worker.requests.acquire);
  await worker.send(worker.requests.complete);
  const record = vaultStorage.observeVaultLoginOffMain;
  vi.spyOn(vaultStorage, 'observeVaultLoginOffMain').mockImplementationOnce(async (...input) => {
    await record(...input);
    throw new ControlStoreWorkerError('commit-unknown', 'unknown');
  });
  // The same reading again would count as a newer one and could cover a later report.
  expect(await worker.send(worker.requests.observe)).toMatchObject({
    status: 503,
    body: {
      code: 'worker_login_outcome_unknown',
      message: expect.stringContaining('Do not send it again'),
    },
  });
});

// A-VLT-11
it('says that a record is unknown and settles it when the Worker asks again', async () => {
  const worker = await runningWorker();
  expect((await worker.send(worker.requests.acquire)).status).toBe(200);
  const lost = vi
    .spyOn(vaultStorage, 'createVaultInjectionReceiptOffMain')
    .mockRejectedValueOnce(new ControlStoreWorkerError('commit-unknown', 'unknown'));
  expect(await worker.send(worker.requests.complete)).toMatchObject({
    status: 503,
    body: { code: 'worker_login_outcome_unknown' },
  });
  lost.mockRestore();
  expect((await worker.send(worker.requests.complete)).status).toBe(204);
  expect(await worker.receipts()).toHaveLength(1);
});

/** A token that names the second at which its own time is over. */
function tokenUntil(exp: number): string {
  return `header.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.signature`;
}

/** Core has no operation that renews a login yet, so the new version goes into its record. */
function renew(dataRoot: string, ownerId: string, referenceId: string): void {
  const path = readdirSync(dataRoot, { recursive: true, encoding: 'utf8' }).find(
    (name) => name.includes(ownerId) && name.endsWith('.sqlite')
  );
  if (!path) throw new Error('The owner has no database.');
  const database = new Database(join(dataRoot, path));
  try {
    const { changes } = database
      .prepare('UPDATE vault_references SET current_version = 2 WHERE reference_id = ?')
      .run(referenceId);
    if (changes !== 1) throw new Error('The login has no record.');
  } finally {
    database.close();
  }
}

/** The login goes to Core. The other reports of the shim need a stored Turn, which this case has not. */
function integrationOf({ app }: RunningWorker): SandboxIntegrationClient {
  return {
    baseUrl: 'http://local',
    ready: Promise.resolve(),
    workerControlFetch: async (
      path: string,
      init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }
    ) => {
      if (path === '/worker-control/harness/login')
        return app.request(path, {
          ...init,
          headers: { ...init.headers, 'x-openkit-integration-binding': INTEGRATION },
        });
      return Response.json({ accepted: true, diagnostics: [], schemaVersion: 2 });
    },
    registerSessionLoopback: () => {},
    destroySessionLoopback: () => {},
    openCredentialAgentSocket: async () => '/tmp/unused-credential-agent.sock',
    bindTurnRouteTokens: async () => {},
    clearTurnRouteTokens: async () => {},
    drainTurn: async () => 0,
    close: async () => {},
  } as unknown as SandboxIntegrationClient;
}

function packageWithLogin(
  sandboxRoot: string,
  ids: { workspaceId: string; ownerId: string; referenceId: string; grantId: string }
): AgentEnvironmentPackage {
  const threadId = allocateEntityId('th');
  const turnId = allocateEntityId('tu');
  const launchId = allocateEntityId('launch');
  const transcriptRoot = `/openkit/threads/${threadId}/codex/capture/${turnId}`;
  const environment = AgentEnvironmentPackageSchema.parse({
    schemaVersion: 1,
    packageId: 'aepkg_worker_login',
    snapshotId: `package-${turnId}`,
    createdAt: '2026-12-23T00:00:00.000Z',
    scope: {
      workspaceId: ids.workspaceId,
      threadId,
      turnId,
      launchId,
      triggerActor: { kind: 'user', id: ids.ownerId },
      requestId: `request-${turnId}`,
    },
    agent: {
      agentId: 'agent_codex_host',
      profileId: null,
      displayName: 'Codex',
      runtimeKind: 'codex',
      runtimeVersion: '0.169.0',
      instructions: [],
      capabilityRequests: [],
    },
    runtime: {
      image: { kind: 'reference', ref: `fixture@sha256:${DIGEST}`, pullPolicy: 'never' },
      binaries: [
        { id: 'node', path: '/usr/local/bin/node' },
        { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
        { id: 'codex-native', path: '/usr/local/lib/codex/bin/codex' },
      ],
      command: {
        argv: ['openkit-worker-shim'],
        workingDirectory: sandboxRoot,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
      process: { user: 'openkit-worker', group: 'openkit-worker', umask: '0022' },
      session: { reuse: 'never', resumeHandleRef: null },
    },
    workspace: { root: sandboxRoot, inputs: [], generatedFiles: [], outputs: [] },
    supply: { skills: [], mcpServers: [], services: [] },
    control: {
      protocol: 'openkit-worker-control-v1',
      mode: 'sandbox-integration',
      bindings: {
        capabilities: {
          pathPrefix: '/capabilities/',
          tokenRef: 'runtime://openkit/capability-token',
        },
        inference: { pathPrefix: '/inference/', tokenRef: 'runtime://openkit/inference-token' },
        workerControl: {
          pathPrefix: '/worker-control/',
          tokenRef: 'runtime://openkit/worker-control-token',
        },
      },
      transcript: {
        root: transcriptRoot,
        eventsPath: `${transcriptRoot}/events.jsonl`,
        itemsPath: `${transcriptRoot}/items.jsonl`,
        flush: 'line',
        import: 'turn-end',
        required: true,
      },
      channels: { events: 'batch', artifacts: 'batch', heartbeats: true, logs: 'summary-only' },
      events: ['worker.ready', 'turn.started', 'turn.completed'],
      adapter: { kind: 'openkit-worker-shim', targetRuntime: 'codex' },
    },
    capabilities: { protocol: 'openkit-worker-capability-v1', mode: 'disabled', routes: [] },
    credentials: {
      declarations: [
        {
          id: 'login',
          requirementId: 'login',
          vaultGrantId: ids.grantId,
          visibility: 'runtime-token',
          consumer: 'codex-login',
        },
      ],
    },
    vault: {
      references: [{ id: ids.referenceId, kind: 'runtime-ref' }],
      grants: [{ id: ids.grantId, vaultRefId: ids.referenceId, scope: 'workspace' }],
    },
    policy: {
      snapshotId: 'policy-of-this-run',
      filesystem: { default: 'deny', rules: [] },
      network: { default: 'deny', rules: [] },
      process: { default: 'deny', rules: [] },
      inference: { allowedProviderInstanceIds: ['native'] },
      secrets: { visibility: 'placeholder-only' },
      artifacts: { outputsMustBeDeclared: true },
    },
    llm: {
      mode: 'harness',
      preferredLogicalModelId: 'smart',
      routes: [
        {
          id: 'smart',
          model: 'gpt-5.1-codex',
          providerInstanceId: 'native',
          credentialVisibility: 'runtime-token',
          endpoint: {
            kind: 'openai-compatible',
            workerBaseUrl: 'https://chatgpt.com/backend-api',
          },
          modelParameters: {
            contextWindow: 128_000,
            maxOutputTokens: 16_000,
            inputModalities: ['text'],
            reasoning: true,
          },
        },
      ],
    },
    resources: {},
    observability: {
      captureCoverage: { scope: 'server', value: 'off' },
      audit: { required: true, formats: { preferred: 'ocsf-json' } },
      evidence: { collectBackendLogs: false, collectSessionFiles: false },
    },
    backend: {
      preferred: 'openshell',
      allowedKinds: ['openshell'],
      requiredCapabilities: [],
      degrade: { allowHostMode: false, allowMissingAudit: false },
    },
    extensions: {
      openkit: {
        turnInput: 'Work with your own login.',
        sessionWorkspace: {
          layout: {
            slots: [
              { kind: 'worktree', access: 'read-write', path: join(sandboxRoot, 'worktree') },
            ],
          },
        },
      },
    },
  });
  mkdirSync(join(sandboxRoot, 'sessions', launchId, 'config'), { recursive: true });
  writeFileSync(
    join(sandboxRoot, 'sessions', launchId, 'config', 'package.json'),
    JSON.stringify(environment)
  );
  return environment;
}
