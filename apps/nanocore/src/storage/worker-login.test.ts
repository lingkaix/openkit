// openkit-test-platform: posix
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
} from '@openkit/config-schema';
import { allocateEntityId, deriveEntityId, PolicyDelegationV1Schema } from '@openkit/protocol';
import { policyDigest, sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  type SandboxIntegrationClient,
  WorkerHarness,
  type WorkerResidentAdapter,
} from '../../../../packages/worker-shim/src/index.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreApp, CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { workspaceContainerResource } from '../goals/goal-task-plan.js';
import { workerInputId } from '../history/turn-command-operations.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread } from '../history/work-history-writes.js';
import {
  createStructuredWorkerDelegationRequest,
  serializeStructuredWorkerDelegationRequest,
} from '../internal-agents/delegation.js';
import { PolicyInterception } from '../policy/interception.js';
import * as executionStorage from '../runtime/execution-turn-storage-ops.js';
import {
  createWorkerHarnessBroker,
  type WorkerHarnessBroker,
} from '../runtime/worker-harness-broker.js';
import { createWorkerLogin, planWorkerLogin } from '../runtime/worker-login.js';
import { createWorkerTurnRunner } from '../runtime/worker-turn-runner.js';
import {
  closeRevokedCredentialBindings,
  createVaultOperationImplementations,
} from '../vault/vault-operation-implementations.js';
import * as vaultStorage from '../vault/vault-storage.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { inlineContentBody } from './content-body.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import { userDbPath, workspaceGenerationPath } from './fs-layout.js';
import { CORE_CALLER } from './storage-caller.js';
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
vi.mock('../runtime/execution-turn-storage-ops.js', async (original) => ({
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
async function runningWorker(
  material = { access: ACCESS, account: ACCOUNT },
  options: {
    readonly skipPlan?: boolean;
    readonly runtimeConfig?: Pick<RuntimeConfigManager, 'current'>;
  } = {}
) {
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
    async (_version, sealed) =>
      (
        await vaultStorage.createVaultReferenceOffMain(dataRoot, {
          sealed,
          actor: { kind: 'system', id: 'core', responsibleUserId: null },
          referenceId,
          ownerScope: 'user',
          userId: ownerId,
          displayName: 'Codex harness Login',
          secretKind: 'codex-auth-json',
          login: { provider: 'codex', accountId: ACCOUNT, quarantined: false },
        })
      ).reference
  );
  const { shareId } = await vaultStorage.createVaultShareOffMain(dataRoot, {
    requestId: randomUUID(),
    caller: { kind: 'user', userId: ownerId, isDeploymentAdministrator: false },
    actor: { kind: 'user', id: ownerId },
    userId: ownerId,
    workspaceId,
    referenceId,
    shareId: randomUUID(),
    audience: 'own-work',
    workersMayHold: false,
  });
  await vaultStorage.createVaultGrantOffMain(dataRoot, {
    shareId,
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
  const createdAt = new Date().toISOString();
  await createThread(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), {
    id: threadId,
    owner: { kind: 'workspace', workspaceId },
    name: 'Worker login test thread',
    preview: 'Worker login test thread',
    status: 'active',
    entryPath: 'conversation',
    visibility: 'workspace',
    createdAt,
    updatedAt: createdAt,
  } as never);
  const runtimeConfigManager = {
    current: () => ({
      openKitConfig: { policy: { mediation: { schemaVersion: 1, statements: [] } } },
      workspaceConfigs: [{ workspaceId, config: { workspace: {} } }],
      agentManifests: [],
    }),
  } as unknown as RuntimeConfigManager;
  const attemptId = allocateEntityId('attempt');
  const harnessHandleId = `handle-${launchId}`;
  if (!options.skipPlan) await planWorkerLogin(dataRoot, environment);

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
    {
      dataRoot,
      vault,
      admission: { dataRoot } as unknown as CoreServices['admission'],
      ...(options.runtimeConfig ? { runtimeConfig: options.runtimeConfig } : {}),
    },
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
  let lastUseId: string = allocateEntityId('vu');
  const requests = {
    acquire: { kind: 'acquire', reason: 'activate', ...run },
    get complete() {
      return { kind: 'complete', receiptId: lastUseId, materialGeneration: 1, ...run };
    },
    get observe() {
      return {
        kind: 'observe',
        receiptId: lastUseId,
        materialGeneration: 1,
        observation: { state: 'available', windows: [], source: 'native-read' },
        ...run,
      };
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
    const parsed = text ? (JSON.parse(text) as unknown) : null;
    if (
      response.status === 200 &&
      parsed &&
      typeof parsed === 'object' &&
      'receiptId' in parsed &&
      typeof (parsed as { receiptId?: unknown }).receiptId === 'string'
    ) {
      lastUseId = (parsed as { receiptId: string }).receiptId;
    }
    return {
      status: response.status,
      cacheControl: response.headers.get('cache-control'),
      body: parsed,
    };
  };
  const uses = () =>
    vaultStorage.listVaultUseRecordsOffMain(
      dataRoot,
      { ownerScope: 'user', userId: ownerId },
      { grantId }
    );
  const receipts = async () => (await uses()).filter((use) => use.deliveredAt !== null);
  return {
    ...{
      fixture,
      dataRoot,
      root,
      environment,
      token,
      app,
      send,
      requests,
      secrets,
      broker,
      vault,
      runtimeConfigManager,
    },
    ...{
      ownerId,
      workspaceId,
      referenceId,
      grantId,
      shareId,
      attemptId,
      harnessHandleId,
      receipts,
      uses,
    },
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

  // Delivery proof follows the report of the Harness, not the answer of Core.
  expect(received).toEqual([
    {
      accessToken: ACCESS,
      accountId: ACCOUNT,
      planType: null,
      receiptId: expect.stringMatching(/^vu_/),
      materialGeneration: 1,
    },
    0,
  ]);
  const acquiredUseId = (received[0] as { readonly receiptId: string }).receiptId;
  const delivered = await worker.receipts();
  expect(delivered).toMatchObject([
    {
      useId: acquiredUseId,
      launchId,
      holderKind: 'worker',
      holderId: worker.attemptId,
      deliveredAt: expect.any(String),
    },
  ]);
  expect(await worker.uses()).toMatchObject([{ outcome: 'succeeded', launchId }]);
  const reference = await vaultStorage.findVaultReferenceOffMain(
    worker.dataRoot,
    worker.referenceId
  );
  expect(reference?.login?.observations).toMatchObject({ state: 'available' });
  // What the run leaves behind is checked for this value.
  expect(worker.secrets).toContain(ACCESS);

  expect(await send({ ...requests.complete, receiptId: acquiredUseId })).toMatchObject({
    status: 204,
  });
  expect(await worker.receipts()).toEqual(delivered);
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
    await vaultStorage.revokeVaultGrantOffMain(dataRoot, {
      actor: { kind: 'system', id: 'core', responsibleUserId: null },
      grantId,
    });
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
  const claim = vaultStorage.claimVaultMaterialOffMain;
  vi.spyOn(vaultStorage, 'claimVaultMaterialOffMain').mockImplementationOnce(async (...input) => {
    const claimed = await claim(...input);
    await vaultStorage.revokeVaultGrantOffMain(worker.dataRoot, {
      actor: { kind: 'system', id: 'core', responsibleUserId: null },
      grantId: worker.grantId,
    });
    return claimed;
  });
  expect(await worker.send(worker.requests.acquire)).toEqual(refused);
  expect(await worker.uses()).toMatchObject([{ outcome: 'succeeded' }]);
  expect(await worker.send(worker.requests.complete)).toEqual(refused);
  expect(await worker.receipts()).toEqual([]);
  expectNoCredentialLeft(worker);
});

const personalContextOf = (ownerId: string) => ({
  kind: 'public' as const,
  modelRole: null,
  actor: { kind: 'local' as const, userId: ownerId },
  actorRef: { kind: 'user' as const, id: ownerId },
  caller: { kind: 'user' as const, userId: ownerId, isDeploymentAdministrator: false },
  scope: { kind: 'user' as const, userId: ownerId },
  recheckAdmission: async () => {},
});

const asOwner = <T>(dataRoot: string, ownerId: string, run: () => Promise<T>): Promise<T> =>
  withWorkerWorkspaceMembership(
    { dataRoot },
    { mode: 'all', actor: { kind: 'local', userId: ownerId } },
    run
  );

// A-VLT-13, A-VLT-22
it('keeps the Worker running on ordinary withdrawal and stops it on quarantine', async () => {
  const worker = await runningWorker();
  const { dataRoot, grantId, referenceId, ownerId, environment, vault } = worker;
  const { workspaceId, launchId, threadId, turnId } = environment.scope;
  // The Harness got the answer of Core, and nobody confirmed that the login arrived.
  expect(await worker.send(worker.requests.acquire)).toMatchObject({ status: 200 });
  expect(await worker.receipts()).toEqual([]);
  const open = vi.spyOn(executionStorage, 'listOpenExecutionSandboxesOffMain');
  open.mockResolvedValue([
    {
      workspaceId,
      members: [{ workspaceId, launchId, threadId, turnId }],
      historicalLaunchIds: [],
    },
  ] as never);

  // Ordinary withdrawal stops no Worker and names the open holder.
  const ordinary = await closeRevokedCredentialBindings({ dataRoot }, { grantId, workspaceId });
  expect(ordinary).toEqual({
    turns: [{ threadId, turnId }],
    hiddenCount: 0,
    complete: true,
  });

  // Quarantine is emergency: it stops the Worker and reports stoppedTurns/stillMayHave.
  const stopWorkersOf = vi.fn(async (ids: readonly string[]) => {
    open.mockResolvedValue([]);
    return new Map(ids.map((id) => [id, 'proved' as const]));
  });
  const ops = createVaultOperationImplementations({
    coreDb: { dataRoot },
    vaultUnlockState: vault,
    runtimeConfigManager: worker.runtimeConfigManager,
    policyInterception: new PolicyInterception(),
    readRuntimePolicy: () => ({ schemaVersion: 1, statements: [] }),
    stopWorkersOf,
  });
  const quarantined = await asOwner(dataRoot, ownerId, async () =>
    ops['vault.login-quarantine']({ referenceId }, personalContextOf(ownerId))
  );
  expect(stopWorkersOf.mock.calls).toEqual([[[launchId]]]);
  expect(quarantined).toMatchObject({
    referenceId,
    quarantined: true,
    stoppedTurns: { turns: [{ threadId, turnId }], hiddenCount: 0, complete: true },
    stillMayHave: { turns: [], hiddenCount: 0, complete: true },
  });
});

// A-VLT-22
it('stops the Worker that a use names, and reports the holder list incomplete, when a Workspace use table cannot be read', async () => {
  const {
    dataRoot,
    referenceId,
    grantId,
    ownerId,
    environment,
    send,
    requests,
    vault,
    runtimeConfigManager,
  } = await runningWorker();
  const { workspaceId, launchId, threadId, turnId } = environment.scope;
  expect(await send(requests.acquire)).toMatchObject({ status: 200 });
  vi.spyOn(executionStorage, 'listOpenExecutionSandboxesOffMain').mockResolvedValue([
    {
      workspaceId,
      launchId,
      members: [{ workspaceId, launchId, threadId, turnId }],
      historicalLaunchIds: [],
    },
  ] as never);
  const listUses = vaultStorage.listVaultUseRecordsOffMain;
  vi.spyOn(vaultStorage, 'listVaultUseRecordsOffMain').mockImplementation(
    async (root, owner, filter) => {
      if (owner.ownerScope === 'workspace') throw new Error('Unreadable.');
      return listUses(root, owner, filter);
    }
  );
  // Ordinary inspection reports incomplete instead of failing.
  const ordinary = await closeRevokedCredentialBindings({ dataRoot }, { grantId, workspaceId });
  expect(ordinary.complete).toBe(false);

  // Emergency quarantine stops the known launch and reports stillMayHave.complete === false.
  const stopWorkersOf = vi.fn(
    async (ids: readonly string[]) => new Map(ids.map((id) => [id, 'proved' as const]))
  );
  const ops = createVaultOperationImplementations({
    coreDb: { dataRoot },
    vaultUnlockState: vault,
    runtimeConfigManager,
    policyInterception: new PolicyInterception(),
    readRuntimePolicy: () => ({ schemaVersion: 1, statements: [] }),
    stopWorkersOf,
  });
  const quarantined = await asOwner(dataRoot, ownerId, async () =>
    ops['vault.login-quarantine']({ referenceId }, personalContextOf(ownerId))
  );
  expect(stopWorkersOf.mock.calls).toEqual([[[launchId]]]);
  expect(quarantined.stillMayHave.complete).toBe(false);
});

// A-VLT-22
it('stops the Workers that it knows, and reports the holder list incomplete while another Workspace with a Worker cannot be read', async () => {
  const worker = await runningWorker();
  const { dataRoot, referenceId, ownerId, environment, vault } = worker;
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
  open.mockResolvedValue([
    { workspaceId: unreadable, members: [], historicalLaunchIds: [] },
  ] as never);
  const stopWorkersOf = vi.fn(
    async (ids: readonly string[]) => new Map(ids.map((id) => [id, 'proved' as const]))
  );
  const ops = createVaultOperationImplementations({
    coreDb: { dataRoot },
    vaultUnlockState: vault,
    runtimeConfigManager: worker.runtimeConfigManager,
    policyInterception: new PolicyInterception(),
    readRuntimePolicy: () => ({ schemaVersion: 1, statements: [] }),
    stopWorkersOf,
  });
  const first = await asOwner(dataRoot, ownerId, async () =>
    ops['vault.login-quarantine']({ referenceId }, personalContextOf(ownerId))
  );
  expect(first.stillMayHave.complete).toBe(false);
  expect(stopWorkersOf.mock.calls).toEqual([
    [
      [environment.scope.launchId],
      {
        pendingMarks: [
          expect.objectContaining({
            ownerScope: 'workspace',
            workspaceId: unreadable,
            referenceId,
          }),
        ],
      },
    ],
  ]);
  // Its last Sandbox closes, so no Worker there can have the login any more.
  open.mockResolvedValue([]);
  const second = await asOwner(dataRoot, ownerId, async () =>
    ops['vault.login-quarantine']({ referenceId }, personalContextOf(ownerId))
  );
  expect(second.stillMayHave).toEqual({ turns: [], hiddenCount: 0, complete: true });
});

// A-VLT-13, A-VLT-22: 28e5fe96 #1/#3 — unreadable homes or failed stop-wish write marks stillMayHave incomplete.
it('reports stillMayHave incomplete on vault.login-quarantine when stop-wish marking fails on an open Workspace or when homes cannot be read', async () => {
  const worker = await runningWorker();
  const { dataRoot, referenceId, ownerId, environment, vault } = worker;
  const { workspaceId, launchId, threadId, turnId } = environment.scope;
  expect(await worker.send(worker.requests.acquire)).toMatchObject({ status: 200 });
  const open = vi.spyOn(executionStorage, 'listOpenExecutionSandboxesOffMain');
  open.mockResolvedValue([
    {
      workspaceId,
      members: [{ workspaceId, launchId, threadId, turnId }],
      historicalLaunchIds: [],
    },
  ] as never);
  const stopWorkersOf = vi.fn(
    async (ids: readonly string[]) => new Map(ids.map((id) => [id, 'unproved' as const]))
  );
  const ops = createVaultOperationImplementations({
    coreDb: { dataRoot },
    vaultUnlockState: vault,
    runtimeConfigManager: worker.runtimeConfigManager,
    policyInterception: new PolicyInterception(),
    readRuntimePolicy: () => ({ schemaVersion: 1, statements: [] }),
    stopWorkersOf,
  });

  // Case 1: User vault_use_records is readable (so holder lookup succeeds) but unwritable (mark fails).
  const ownerDbPath = userDbPath(dataRoot, ownerId);
  const ownerDb = new Database(ownerDbPath);
  try {
    ownerDb.exec(
      "CREATE TRIGGER block_stop_wish_mark BEFORE UPDATE ON vault_use_records BEGIN SELECT RAISE(ABORT, 'stop_wish_unwritable'); END"
    );
  } finally {
    ownerDb.close();
  }
  try {
    const unwritable = await asOwner(dataRoot, ownerId, async () =>
      ops['vault.login-quarantine']({ referenceId }, personalContextOf(ownerId))
    );
    expect(unwritable.quarantined).toBe(true);
    expect(unwritable.stillMayHave).toEqual({
      turns: [{ threadId, turnId }],
      hiddenCount: 0,
      complete: false,
    });
  } finally {
    const cleanup = new Database(ownerDbPath);
    try {
      cleanup.exec('DROP TRIGGER IF EXISTS block_stop_wish_mark');
    } finally {
      cleanup.close();
    }
  }

  // Case 2a: a single transient failure of listVaultHomesOffMain is retried once and succeeds.
  const homesSpy = vi
    .spyOn(vaultStorage, 'listVaultHomesOffMain')
    .mockRejectedValueOnce(new Error('Transient homes read error.'));
  const homesRetried = await asOwner(dataRoot, ownerId, async () =>
    ops['vault.login-quarantine']({ referenceId }, personalContextOf(ownerId))
  );
  expect(homesRetried.stillMayHave.complete).toBe(true);
  homesSpy.mockRestore();

  // Case 2b: two consecutive failures of listVaultHomesOffMain during store() mark stillMayHave
  // incomplete and hand an all-workspaces pending stop-wish mark to stopWorkersOf.
  stopWorkersOf.mockClear();
  vi.spyOn(vaultStorage, 'listVaultHomesOffMain')
    .mockRejectedValueOnce(new Error('Homes unreadable during stop-wish marking (attempt 1).'))
    .mockRejectedValueOnce(new Error('Homes unreadable during stop-wish marking (attempt 2).'));
  const homesFailed = await asOwner(dataRoot, ownerId, async () =>
    ops['vault.login-quarantine']({ referenceId }, personalContextOf(ownerId))
  );
  expect(homesFailed.stillMayHave.complete).toBe(false);
  expect(stopWorkersOf).toHaveBeenCalledWith([launchId], {
    pendingMarks: [
      expect.objectContaining({
        ownerScope: 'all-workspaces',
        referenceId,
      }),
    ],
  });
});

// A-VLT-13: 28e5fe96 #2 — Sandbox-level launchId without a matching member row is still captured.
it('captures a Sandbox launchId even when members does not list it during vault.login-quarantine', async () => {
  const worker = await runningWorker();
  const { dataRoot, referenceId, ownerId, environment, vault } = worker;
  const { workspaceId, launchId, threadId, turnId } = environment.scope;
  expect(await worker.send(worker.requests.acquire)).toMatchObject({ status: 200 });
  vi.spyOn(executionStorage, 'listOpenExecutionSandboxesOffMain').mockResolvedValue([
    { workspaceId, launchId, threadId, turnId, members: [], historicalLaunchIds: [] },
  ] as never);
  const stopWorkersOf = vi.fn(
    async (ids: readonly string[]) => new Map(ids.map((id) => [id, 'unproved' as const]))
  );
  const ops = createVaultOperationImplementations({
    coreDb: { dataRoot },
    vaultUnlockState: vault,
    runtimeConfigManager: worker.runtimeConfigManager,
    policyInterception: new PolicyInterception(),
    readRuntimePolicy: () => ({ schemaVersion: 1, statements: [] }),
    stopWorkersOf,
  });
  const quarantined = await asOwner(dataRoot, ownerId, async () =>
    ops['vault.login-quarantine']({ referenceId }, personalContextOf(ownerId))
  );
  expect(quarantined.stillMayHave.turns).toEqual([{ threadId, turnId }]);
  const ownerDb = new Database(userDbPath(dataRoot, ownerId), { readonly: true });
  try {
    const wishes = ownerDb
      .prepare(
        'SELECT launch_id, stop_requested_at FROM vault_use_records WHERE stop_requested_at IS NOT NULL'
      )
      .all() as { readonly launch_id: string; readonly stop_requested_at: string }[];
    expect(wishes.some((row) => row.launch_id === launchId)).toBe(true);
  } finally {
    ownerDb.close();
  }
});

// A-VLT-13: a33b1823 #5 — when the post-wait holder reading fails while a stop is unproved,
// the unproved Worker is NOT counted as stopped and stays named in stillMayHave.
it('keeps unproved holders in stillMayHave and counts zero stopped when the second holder read fails', async () => {
  const worker = await runningWorker();
  const { dataRoot, referenceId, ownerId, environment, vault } = worker;
  const { workspaceId, launchId, threadId, turnId } = environment.scope;
  expect(await worker.send(worker.requests.acquire)).toMatchObject({ status: 200 });
  const open = vi.spyOn(executionStorage, 'listOpenExecutionSandboxesOffMain');
  const openSandbox = [
    {
      workspaceId,
      launchId,
      members: [{ workspaceId, launchId, threadId, turnId }],
      historicalLaunchIds: [],
    },
  ];
  // Call 1: store() open sandbox lookup; Call 2: before findCredentialHolders; Call 3: after findCredentialHolders (FAILS!).
  open
    .mockResolvedValueOnce(openSandbox as never)
    .mockResolvedValueOnce(openSandbox as never)
    .mockRejectedValueOnce(new Error('Open Sandboxes unreadable on post-wait read.'));
  const stopWorkersOf = vi.fn(
    async (ids: readonly string[]) => new Map(ids.map((id) => [id, 'unproved' as const]))
  );
  const ops = createVaultOperationImplementations({
    coreDb: { dataRoot },
    vaultUnlockState: vault,
    runtimeConfigManager: worker.runtimeConfigManager,
    policyInterception: new PolicyInterception(),
    readRuntimePolicy: () => ({ schemaVersion: 1, statements: [] }),
    stopWorkersOf,
  });
  const quarantined = await asOwner(dataRoot, ownerId, async () =>
    ops['vault.login-quarantine']({ referenceId }, personalContextOf(ownerId))
  );
  expect(quarantined.stoppedTurns).toEqual({ turns: [], hiddenCount: 0, complete: false });
  expect(quarantined.stillMayHave).toEqual({
    turns: [{ threadId, turnId }],
    hiddenCount: 0,
    complete: false,
  });
});

// A-VLT-13, KH #3 & KH #4: vault.secret-emergency-revoke writes an Audit event on failed write
// and on unknown outcome (under one Audit ID), and marks stillMayHave incomplete when the stop
// wish cannot be stored while a Sandbox is open in that Workspace.
it('records Audit on failed and unknown emergency secret withdrawal and marks stillMayHave incomplete when stop-wish marking fails', async () => {
  const worker = await runningWorker();
  const { dataRoot, ownerId, workspaceId, vault, runtimeConfigManager, environment } = worker;
  const { launchId, threadId, turnId } = environment.scope;
  const secretRefId = allocateEntityId('vault');
  await vault.backend().store(
    {
      referenceId: secretRefId,
      material: 'workspace-emergency-audit-secret',
      metadata: { ownerScope: 'workspace', workspaceId },
    },
    async (_version, sealed) =>
      (
        await vaultStorage.createVaultReferenceOffMain(dataRoot, {
          sealed,
          actor: { kind: 'system', id: 'core', responsibleUserId: null },
          referenceId: secretRefId,
          ownerScope: 'workspace',
          workspaceId,
          displayName: 'Audit Secret',
          secretKind: 'github-token',
        })
      ).reference
  );
  const wsContext = {
    kind: 'public' as const,
    delivery: 'human' as const,
    modelRole: null,
    actor: { kind: 'session' as const, userId: ownerId },
    actorRef: { kind: 'user' as const, id: ownerId },
    caller: { kind: 'user' as const, userId: ownerId, isDeploymentAdministrator: true },
    scope: { kind: 'workspace' as const, workspaceId },
    recheckAdmission: async () => {},
  };
  const open = vi.spyOn(executionStorage, 'listOpenExecutionSandboxesOffMain');
  open.mockResolvedValue([
    {
      workspaceId,
      launchId,
      members: [{ workspaceId, launchId, threadId, turnId }],
      historicalLaunchIds: [],
    },
  ] as never);
  const stopWorkersOf = vi.fn(
    async (ids: readonly string[]) => new Map(ids.map((id) => [id, 'unproved' as const]))
  );
  const ops = createVaultOperationImplementations({
    coreDb: { dataRoot },
    vaultUnlockState: vault,
    runtimeConfigManager,
    policyInterception: new PolicyInterception(),
    readRuntimePolicy: () => ({ schemaVersion: 1, statements: [] }),
    stopWorkersOf,
  });

  const wsDbPath = workspaceGenerationPath(
    join(dataRoot, 'workspaces', workspaceId),
    workspaceId,
    1
  );
  const readEmergencyAudits = () => {
    const db = new Database(wsDbPath, { readonly: true });
    try {
      return db
        .prepare(
          "SELECT action, outcome, error_code, summary FROM audit_events WHERE action = 'vault.secret-emergency-revoke' ORDER BY rowid ASC"
        )
        .all() as {
        readonly action: string;
        readonly outcome: string;
        readonly error_code: string | null;
        readonly summary: string;
      }[];
    } finally {
      db.close();
    }
  };

  // 1. Failed write (non-unknown error before commit) writes one 'failed' Audit event.
  const revokeSpy = vi
    .spyOn(vaultStorage, 'revokeVaultReferenceOffMain')
    .mockRejectedValueOnce(new Error('Disk temporarily unavailable before commit.'))
    .mockRejectedValueOnce(new ControlStoreWorkerError('commit-unknown', 'unknown'));
  await expect(
    asOwner(dataRoot, ownerId, () =>
      ops['vault.secret-emergency-revoke']({ workspaceId, referenceId: secretRefId }, wsContext)
    )
  ).rejects.toThrow();
  expect(readEmergencyAudits()).toMatchObject([
    { action: 'vault.secret-emergency-revoke', outcome: 'failed' },
  ]);

  // 2. Lost / unknown commit answer writes one 'unknown' Audit event.
  await expect(
    asOwner(dataRoot, ownerId, () =>
      ops['vault.secret-emergency-revoke']({ workspaceId, referenceId: secretRefId }, wsContext)
    )
  ).rejects.toThrow();
  expect(readEmergencyAudits()).toMatchObject([
    { action: 'vault.secret-emergency-revoke', outcome: 'failed' },
    { action: 'vault.secret-emergency-revoke', outcome: 'unknown' },
  ]);
  revokeSpy.mockRestore();

  // 3. Unwritable vault_use_records while a Sandbox is open: secret is still revoked,
  //    succeeded Audit event is written once (no duplicate), and stillMayHave.complete is false!
  const wsGrantId = allocateEntityId('grant');
  await vaultStorage.createVaultGrantOffMain(dataRoot, {
    grantId: wsGrantId,
    vaultReferenceId: secretRefId,
    ownerScope: 'workspace',
    workspaceId,
    allowedInjectionPaths: ['runtime-file'],
    lifetime: 'workspace',
  });
  await vaultStorage.createVaultUseRecordOffMain(dataRoot, {
    useId: allocateEntityId('vu'),
    ownerScope: 'workspace',
    workspaceId,
    vaultReferenceId: secretRefId,
    materialVersion: 1,
    resolvingPath: 'grant',
    grantId: wsGrantId,
    injectionPath: 'runtime-file',
    holderKind: 'worker',
    holderId: launchId,
    launchId,
    outcome: 'succeeded',
    usedAt: new Date().toISOString(),
  });
  const blockDb = new Database(wsDbPath);
  try {
    blockDb.exec(
      "CREATE TRIGGER block_secret_stop_wish BEFORE UPDATE ON vault_use_records BEGIN SELECT RAISE(ABORT, 'stop_wish_unwritable'); END"
    );
  } finally {
    blockDb.close();
  }
  try {
    const res = await asOwner(dataRoot, ownerId, () =>
      ops['vault.secret-emergency-revoke']({ workspaceId, referenceId: secretRefId }, wsContext)
    );
    expect(res.status).toBe('revoked');
    expect(res.stillMayHave.complete).toBe(false);
    expect(readEmergencyAudits()).toMatchObject([
      { action: 'vault.secret-emergency-revoke', outcome: 'failed' },
      { action: 'vault.secret-emergency-revoke', outcome: 'unknown' },
      { action: 'vault.secret-emergency-revoke', outcome: 'succeeded' },
    ]);
    expect(stopWorkersOf).toHaveBeenCalledWith([launchId], {
      pendingMarks: [
        expect.objectContaining({
          ownerScope: 'workspace',
          workspaceId,
          referenceId: secretRefId,
        }),
      ],
    });
  } finally {
    const cleanDb = new Database(wsDbPath);
    try {
      cleanDb.exec('DROP TRIGGER IF EXISTS block_secret_stop_wish');
    } finally {
      cleanDb.close();
    }
  }
});

// A-VLT-13: a single uncommitted SQL failure on the combined emergency revoke +
// stop-wish write retries the exact combined write once, persists stop_requested_at on the normal
// durable path (complete: true, no fallback pendingMark), and stops the Worker when the Host returns.
it('retries the combined emergency withdrawal write once on a transient uncommitted failure and stores stop_requested_at', async () => {
  const worker = await runningWorker();
  const { dataRoot, ownerId, workspaceId, vault, runtimeConfigManager, environment } = worker;
  const { launchId, threadId, turnId } = environment.scope;
  const secretRefId = allocateEntityId('vault');
  await vault.backend().store(
    {
      referenceId: secretRefId,
      material: 'workspace-emergency-retry-once-secret',
      metadata: { ownerScope: 'workspace', workspaceId },
    },
    async (_version, sealed) =>
      (
        await vaultStorage.createVaultReferenceOffMain(dataRoot, {
          sealed,
          actor: { kind: 'system', id: 'core', responsibleUserId: null },
          referenceId: secretRefId,
          ownerScope: 'workspace',
          workspaceId,
          displayName: 'Retry Once Secret',
          secretKind: 'github-token',
        })
      ).reference
  );
  const wsGrantId = allocateEntityId('grant');
  await vaultStorage.createVaultGrantOffMain(dataRoot, {
    grantId: wsGrantId,
    vaultReferenceId: secretRefId,
    ownerScope: 'workspace',
    workspaceId,
    allowedInjectionPaths: ['runtime-file'],
    lifetime: 'workspace',
  });
  await vaultStorage.createVaultUseRecordOffMain(dataRoot, {
    useId: allocateEntityId('vu'),
    ownerScope: 'workspace',
    workspaceId,
    vaultReferenceId: secretRefId,
    materialVersion: 1,
    resolvingPath: 'grant',
    grantId: wsGrantId,
    injectionPath: 'runtime-file',
    holderKind: 'worker',
    holderId: launchId,
    launchId,
    outcome: 'succeeded',
    usedAt: new Date().toISOString(),
  });

  const wsContext = {
    kind: 'public' as const,
    delivery: 'human' as const,
    modelRole: null,
    actor: { kind: 'session' as const, userId: ownerId },
    actorRef: { kind: 'user' as const, id: ownerId },
    caller: { kind: 'user' as const, userId: ownerId, isDeploymentAdministrator: true },
    scope: { kind: 'workspace' as const, workspaceId },
    recheckAdmission: async () => {},
  };
  let sandboxOpen = true;
  const open = vi.spyOn(executionStorage, 'listOpenExecutionSandboxesOffMain');
  open.mockImplementation(async () =>
    sandboxOpen
      ? ([
          {
            sandboxRuntimeId: allocateEntityId('sbxi'),
            runtimeTargetId: 'target-retry-once',
            workspaceId,
            launchId,
            members: [{ workspaceId, launchId, threadId, turnId }],
            historicalLaunchIds: [],
          },
        ] as never)
      : ([] as never)
  );
  vi.spyOn(executionStorage, 'listOpenWorkerAttemptsOffMain').mockResolvedValue([]);
  vi.spyOn(executionStorage, 'listUnfinishedWorkerTurnsOffMain').mockResolvedValue({
    turns: [],
    damaged: [],
  });
  vi.spyOn(executionStorage, 'readWorkerHolderEndProofsOffMain').mockImplementation(
    async (_root, queries) =>
      sandboxOpen
        ? new Map()
        : new Map(
            queries.map((q) => [
              q.key,
              { proof: 'release' as const, endedAt: '2026-12-26T00:10:00.000Z' },
            ])
          )
  );

  // Inject one uncommitted sql-failed error on the first combined referenceRevoke write only.
  const storageClient = getCoreStorageClient(dataRoot);
  const originalWrite = storageClient.write.bind(storageClient);
  let revokeWriteAttempts = 0;
  vi.spyOn(storageClient, 'write').mockImplementation((async (
    target: Parameters<typeof originalWrite>[0],
    operation: Parameters<typeof originalWrite>[1],
    payload: Parameters<typeof originalWrite>[2]
  ) => {
    if (
      typeof payload === 'object' &&
      payload !== null &&
      'referenceId' in payload &&
      payload.referenceId === secretRefId &&
      'markStopRequestedAt' in payload
    ) {
      revokeWriteAttempts += 1;
      if (revokeWriteAttempts === 1) {
        throw new ControlStoreWorkerError('sql-failed', 'not-committed');
      }
    }
    return originalWrite(target, operation, payload);
  }) as typeof originalWrite);

  let hostOnline = false;
  const hostReady = { resolve: null as (() => void) | null };
  const shutdown = new AbortController();
  const runner = createWorkerTurnRunner({
    dataRoot,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    hosts: {
      readCurrentReadiness: () => (hostOnline ? { targetId: 'target-retry-once' } : null),
      watchEpochEnd: () => () => {},
      objectExchange: {
        waitForSessionReady: () =>
          hostOnline
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                hostReady.resolve = resolve;
              }),
        startSandboxObject: vi.fn(),
        stopSandboxObject: vi.fn(),
      },
    } as unknown as HostsCoreModule,
    gateway: {} as GatewayModule,
    runtimeConfig: runtimeConfigManager,
    runtimeEffects: { inspectImage: vi.fn(), inspectStorage: vi.fn() },
    broker: {
      unregisterWorkerSession: vi.fn(),
      unregisterHarness: vi.fn(),
    } as unknown as WorkerHarnessBroker,
    vault: {} as never,
    shutdown: shutdown.signal,
  });
  const stopWorkersSpy = vi.spyOn(runner, 'stopWorkersOf');
  const ops = createVaultOperationImplementations({
    coreDb: { dataRoot },
    vaultUnlockState: vault,
    runtimeConfigManager,
    policyInterception: new PolicyInterception(),
    readRuntimePolicy: () => ({ schemaVersion: 1, statements: [] }),
    stopWorkersOf: (...args) => runner.stopWorkersOf(...args),
  });

  try {
    const res = await asOwner(dataRoot, ownerId, () =>
      ops['vault.secret-emergency-revoke']({ workspaceId, referenceId: secretRefId }, wsContext)
    );
    expect(revokeWriteAttempts).toBe(2);
    expect(res.status).toBe('revoked');
    expect(res.stillMayHave).toEqual({
      turns: [{ threadId, turnId }],
      hiddenCount: 0,
      complete: true,
    });
    // Because the combined retry succeeded, no fallback pendingMark was passed to stopWorkersOf.
    expect(stopWorkersSpy.mock.calls).toEqual([[[launchId]]]);

    // stop_requested_at is durably persisted in SQLite for the open launch while Host is away.
    const openWishesBefore = await vaultStorage.listOpenStopRequestedUsesOffMain(dataRoot);
    expect(openWishesBefore.uses.some((row) => row.launchId === launchId)).toBe(true);

    // Host returns and Sandbox stops: the runner settles and clears the stored stop wish without a second request.
    sandboxOpen = false;
    hostOnline = true;
    hostReady.resolve?.();
    await expect
      .poll(
        async () =>
          (await vaultStorage.listOpenStopRequestedUsesOffMain(dataRoot)).uses.some(
            (row) => row.launchId === launchId
          ),
        { timeout: 10_000, interval: 50 }
      )
      .toBe(false);
  } finally {
    shutdown.abort();
  }
});

// A-VLT-19
it('refuses a login when the time of the Turn ends while Core opens it', async () => {
  const worker = await runningWorker();
  const claim = vaultStorage.claimVaultMaterialOffMain;
  vi.spyOn(vaultStorage, 'claimVaultMaterialOffMain').mockImplementationOnce(async (...input) => {
    const claimed = await claim(...input);
    worker.endTime();
    return claimed;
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

// A-VLT-10
it('says that a record is unknown and settles it when the Worker asks again', async () => {
  const worker = await runningWorker();
  expect((await worker.send(worker.requests.acquire)).status).toBe(200);
  const lost = vi
    .spyOn(vaultStorage, 'markVaultUseDeliveredOffMain')
    .mockRejectedValueOnce(new ControlStoreWorkerError('commit-unknown', 'unknown'));
  expect(await worker.send(worker.requests.complete)).toMatchObject({
    status: 503,
    body: { code: 'worker_login_outcome_unknown' },
  });
  lost.mockRestore();
  expect((await worker.send(worker.requests.complete)).status).toBe(204);
  expect(await worker.receipts()).toHaveLength(1);
});

// gh-698: Goal Task Codex Login delivery stays inside the approved Plan envelope.
it('binds Goal Task Codex Login planning and live acquisition to vault.use inside the approved Plan', async () => {
  const runtimeConfig = {
    current: () => ({
      agentManifests: [{ id: 'agent_codex_host' }],
      workspaceConfigs: [],
    }),
  } as unknown as Pick<RuntimeConfigManager, 'current'>;
  const worker = await runningWorker(undefined, { skipPlan: true, runtimeConfig });
  const { fixture, dataRoot, environment, ownerId, workspaceId } = worker;
  const { threadId, turnId } = environment.scope;
  const now = new Date().toISOString();
  const goalId = `g_${randomUUID()}`;
  const goalThreadId = allocateEntityId('th');
  const cardId = `gc_${randomUUID()}`;
  const planVersionId = `gp_${randomUUID()}`;
  const approvalRequestId = `ap_${randomUUID()}`;
  const wsResource = workspaceContainerResource(workspaceId);
  const goalAnchor = {
    kind: 'goal' as const,
    id: goalId,
    owner: { kind: 'workspace' as const, workspaceId },
  };
  const commitmentBytes = JSON.stringify({
    intentBasis: { revision: 0, intent: 'Use Codex login inside Goal' },
    cards: [{ cardId, revision: 0, description: 'Work', priority: 1 }],
    permittedAdjustments: 'Order',
    completionEvidence: ['Done'],
    boundaries: 'Workspace only',
  });
  const planDigest = `sha256:${sha256Hex(commitmentBytes)}`;

  const writePlan = (
    actions: readonly string[],
    resources: readonly object[],
    notAfter?: string
  ) => {
    const statement = PolicyDelegationV1Schema.parse({
      id: 'goal-login-domain',
      kind: 'delegation',
      state: 'inactive',
      purpose: 'goal-domain',
      delegate: { kind: 'agent', id: 'goal-coordinator' },
      author: { kind: 'human', id: ownerId },
      authority: { kind: 'human', userId: ownerId },
      authoredAt: now,
      source: { workspaceId, goalId, planVersionId, planDigest, approvalRequestId },
      scope: {
        subjects: [{ kind: 'agent', id: 'agent_codex_host' }],
        actions,
        resources,
      },
      lifetime: { anchor: goalAnchor, ...(notAfter ? { notAfter } : {}) },
    });
    const governedIntent = JSON.stringify({
      operation: 'goal.plan.approve',
      goalId,
      planVersionId,
      digest: planDigest,
      bytes: commitmentBytes,
      goalDomain: { statement, digest: policyDigest(statement) },
    });
    fixture.workspace
      .prepare(
        `INSERT OR REPLACE INTO pending_requests (
           request_id, workspace_id, thread_id, raising_turn_id, request_item_id, kind, state,
           resolution, requester_kind, responsible_user_id, governed_intent_json,
           claim, delivery, created_at, updated_at, schema_version
         ) VALUES (?, ?, ?, ?, ?, 'approval', 'resolved', 'granted', 'coordinator', ?, ?, 'finished', 'delivered', ?, ?, 1)`
      )
      .run(
        approvalRequestId,
        workspaceId,
        goalThreadId,
        turnId,
        allocateEntityId('it'),
        ownerId,
        governedIntent,
        now,
        now
      );
  };

  const writeGoalRow = (intentRevision: number) => {
    const goalPayload = JSON.stringify({
      schemaVersion: 1,
      goalId,
      workspaceId,
      threadId: goalThreadId,
      responsibleUserId: ownerId,
      responsibleActorContext: { userId: ownerId, kind: 'session' },
      intent: 'Use Codex login inside Goal',
      intentRevision,
      intentHistory: [
        { revision: 0, intent: 'Use Codex login inside Goal', actorId: ownerId, at: now },
      ],
      activePlanVersionId: planVersionId,
      proposedPlanVersionId: null,
      changeRevision: 1,
      consideredRevision: 1,
      stopping: null,
      disposition: null,
      createdAt: now,
      updatedAt: now,
    });
    fixture.workspace
      .prepare(
        `INSERT OR REPLACE INTO goals (goal_id, thread_id, payload_json, schema_version)
         VALUES (?, ?, ?, 1)`
      )
      .run(goalId, goalThreadId, goalPayload);
  };

  const writeCardRow = (cancelled: boolean) => {
    const cardPayload = JSON.stringify({
      schemaVersion: 1,
      goalId,
      cardId,
      description: 'Work',
      priority: 1,
      revision: 0,
      cancelled,
      cancellationReason: cancelled ? 'Stopped' : null,
      stopping: null,
      createdAt: now,
      updatedAt: now,
    });
    fixture.workspace
      .prepare(
        `INSERT OR REPLACE INTO goal_cards (card_id, goal_id, payload_json, schema_version)
         VALUES (?, ?, ?, 1)`
      )
      .run(cardId, goalId, cardPayload);
  };

  writeGoalRow(0);
  writeCardRow(false);
  fixture.workspace
    .prepare(
      `INSERT INTO goal_plan_versions (plan_version_id, goal_id, payload_json, schema_version)
       VALUES (?, ?, ?, 1)`
    )
    .run(
      planVersionId,
      goalId,
      JSON.stringify({
        schemaVersion: 1,
        planVersionId,
        goalId,
        sequence: 1,
        bytes: commitmentBytes,
        digest: planDigest,
        commitment: JSON.parse(commitmentBytes),
        pendingRequestId: approvalRequestId,
        createdAt: now,
      })
    );
  fixture.workspace
    .prepare(
      `INSERT INTO goal_card_tasks (thread_id, goal_id, card_id, payload_json, schema_version)
       VALUES (?, ?, ?, ?, 1)`
    )
    .run(
      threadId,
      goalId,
      cardId,
      JSON.stringify({
        schemaVersion: 1,
        goalId,
        cardId,
        threadId,
        planVersionId,
        cardRevision: 0,
        intentRevision: 0,
      })
    );
  fixture.workspace
    .prepare(
      `INSERT OR REPLACE INTO control_threads (
         id, workspace_id, status, schema_version, revision, record_json, agent_scopes_json, task_instances_json
       ) VALUES (?, ?, 'active', 1, 1, ?, '{}', ?)`
    )
    .run(
      threadId,
      workspaceId,
      JSON.stringify({
        id: threadId,
        owner: { kind: 'workspace', workspaceId },
        entryPath: 'conversation',
        name: 'Codex Login Task',
        preview: 'Codex Login Task',
        status: 'active',
        visibility: 'workspace',
        threadSource: 'worker',
        parentThreadId: goalThreadId,
        createdAt: now,
        updatedAt: now,
      }),
      JSON.stringify({
        [threadId]: {
          taskId: threadId,
          workspaceId,
          dbGeneration: 1,
          threadId,
          agentScopeKey: `ws:${workspaceId}:1:task:${threadId}`,
          originalKey: `task-create:${threadId}`,
          state: 'Active',
          revision: 1,
          parent: { kind: 'goal', goalId, cardId },
          target_terminal: null,
          terminalReason: null,
          cleanup_unresolved: false,
          unresolvedIds: [],
          terminalReceiptKey: null,
        },
      })
    );
  fixture.workspace
    .prepare(
      `INSERT INTO control_turns (
         id, thread_id, status, schema_version, revision, record_json, admission_order, thread_read_order
       ) VALUES (?, ?, 'Running', 1, 1, ?, 1, 1)`
    )
    .run(
      turnId,
      threadId,
      JSON.stringify({
        id: turnId,
        threadId,
        owner: { kind: 'workspace', workspaceId },
        agentId: 'agent_codex_host',
        triggerActor: { kind: 'user', id: ownerId },
        error: null,
        configVersion: null,
        startedAt: now,
        completedAt: null,
        durationMs: null,
      })
    );
  const handoffItemId = deriveEntityId('it', ['goal-task-handoff', turnId]);
  const taskRequestText = serializeStructuredWorkerDelegationRequest(
    createStructuredWorkerDelegationRequest({
      objective: 'Work with Codex login',
      acceptanceCriteria: ['Done'],
      contextRefs: [{ kind: 'thread', id: goalThreadId }],
      resources: [{ kind: 'policy', resource: wsResource, reason: 'Codex login uses Vault.' }],
      expectedArtifacts: [],
      verification: [{ kind: 'manual', description: 'Check' }],
      reviewPolicy: { required: false, reviewers: ['human'], instructions: 'Check' },
      escalationConditions: [],
      constraints: { maxContextTokens: 4000, maxWorkerIterations: 1 },
      reviewContext: null,
    })
  );
  const inputItemId = workerInputId(turnId);
  const owner = { kind: 'workspace' as const, workspaceId };
  const handoffItem = {
    schemaVersion: 1,
    id: handoffItemId,
    owner,
    threadId: goalThreadId,
    turnId,
    type: 'agent-handoff',
    status: 'completed',
    fromAgentId: 'goal-coordinator',
    toAgentId: 'agent_codex_host',
    reason: `Work directed to Thread ${threadId}.`,
    createdAt: now,
    completedAt: now,
  };
  const inputItem = {
    schemaVersion: 1,
    id: inputItemId,
    owner,
    threadId,
    turnId,
    type: 'user-message',
    status: 'completed',
    actor: { kind: 'user', id: ownerId },
    text: taskRequestText,
    createdAt: now,
    completedAt: now,
  };
  fixture.workspace
    .prepare(
      `INSERT INTO control_product_entries (
         kind, turn_id, sequence, id, revision, schema_version, content_json, identity_json,
         is_current, turn_admission_order, item_order
       ) VALUES ('item', ?, 1, ?, 1, 1, ?, ?, 1, 1, 1)`
    )
    .run(
      turnId,
      handoffItemId,
      JSON.stringify({
        status: 'completed',
        ...inlineContentBody(owner, JSON.stringify(handoffItem)),
      }),
      JSON.stringify({ id: handoffItemId, turnId })
    );
  fixture.workspace
    .prepare(
      `INSERT INTO control_product_entries (
         kind, turn_id, sequence, id, revision, schema_version, content_json, identity_json,
         is_current, turn_admission_order, item_order
       ) VALUES ('item', ?, 2, ?, 1, 1, ?, ?, 1, 1, 2)`
    )
    .run(
      turnId,
      inputItemId,
      JSON.stringify({
        status: 'completed',
        ...inlineContentBody(owner, JSON.stringify(inputItem)),
      }),
      JSON.stringify({ id: inputItemId, turnId })
    );

  const authority = {
    admission: { dataRoot },
    runtimeConfig,
    record: {
      workspaceId,
      threadId,
      turnId,
      triggerActor: { kind: 'user' as const, id: ownerId },
      serverAdminTokenId: null,
      credentialRef: null,
    },
  };

  // 1. Plan WITHOUT vault.use refuses login planning.
  writePlan(['tool.use'], [{ kind: 'container', container: goalAnchor }]);
  await expect(planWorkerLogin(dataRoot, environment, authority)).rejects.toMatchObject({
    code: 'worker_login_unavailable',
  });

  // 2. Plan WITH vault.use on Workspace container succeeds at planning and live acquisition.
  writePlan(['tool.use', 'vault.use'], [{ kind: 'container', container: goalAnchor }, wsResource]);
  await planWorkerLogin(dataRoot, environment, authority);
  expect(await worker.send(worker.requests.acquire)).toMatchObject({
    status: 200,
    body: { accessToken: ACCESS, accountId: ACCOUNT },
  });

  // 3. Revising Goal intent keeps live login acquisition allowed.
  writeGoalRow(1);
  expect(await worker.send(worker.requests.acquire)).toMatchObject({
    status: 200,
    body: { accessToken: ACCESS, accountId: ACCOUNT },
  });

  // 4. Narrowing the Plan to drop vault.use immediately refuses live acquisition.
  writePlan(['tool.use'], [{ kind: 'container', container: goalAnchor }]);
  expect(await worker.send(worker.requests.acquire)).toMatchObject(refused);

  // 5. Expiring the Plan (notAfter in the past) refuses live acquisition.
  writePlan(
    ['tool.use', 'vault.use'],
    [{ kind: 'container', container: goalAnchor }, wsResource],
    new Date(Date.now() - 60_000).toISOString()
  );
  expect(await worker.send(worker.requests.acquire)).toMatchObject(refused);

  // 6. Cancelling the Card refuses live acquisition even while Plan domain is active.
  writePlan(['tool.use', 'vault.use'], [{ kind: 'container', container: goalAnchor }, wsResource]);
  writeCardRow(true);
  expect(await worker.send(worker.requests.acquire)).toMatchObject(refused);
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

it('refuses a planned Login after the owner takes back its share', async () => {
  // A-VLT-34
  const worker = await runningWorker();
  await vaultStorage.revokeVaultShareOffMain(worker.dataRoot, {
    userId: worker.ownerId,
    actor: { kind: 'user', id: worker.ownerId },
    shareId: worker.shareId,
  });
  expect(await worker.send(worker.requests.acquire)).toEqual(refused);
  expect(await worker.receipts()).toEqual([]);
  expectNoCredentialLeft(worker);
});

it.each([false, true])(
  'an item with a destination list is used only where the destination is checked (Login list set: %s)',
  async (limited) => {
    // A-VLT-33
    const worker = await runningWorker();
    const { dataRoot, ownerId, referenceId, grantId, shareId, vault, runtimeConfigManager } =
      worker;
    if (limited) {
      const ops = createVaultOperationImplementations({
        coreDb: { dataRoot },
        vaultUnlockState: vault,
        runtimeConfigManager,
        policyInterception: new PolicyInterception(),
        readRuntimePolicy: () => ({ schemaVersion: 1, statements: [] }),
      });
      await asOwner(dataRoot, ownerId, () =>
        ops['vault.user-secret-edit'](
          { referenceId, destinations: ['https://reports.example.test'] },
          personalContextOf(ownerId)
        )
      );
    }
    const answer = await worker.send(worker.requests.acquire);
    expect(answer.status).toBe(limited ? 403 : 200);
    if (limited) {
      expect(answer).toEqual(refused);
      expect(worker.secrets.length).toBe(0);
      expect(await worker.receipts()).toEqual([]);
      expectNoCredentialLeft(worker);
    }
    expect(await worker.uses()).toMatchObject([
      {
        grantId,
        shareId,
        injectionPath: 'runtime-token',
        outcome: limited ? 'denied' : 'succeeded',
        failureCode: limited ? 'destination-unsupported-path' : null,
        holderKind: limited ? null : 'worker',
        auditEventId: expect.any(String),
      },
    ]);
    const item = await vaultStorage.getVaultReferenceOffMain(
      dataRoot,
      { ownerScope: 'user', userId: ownerId },
      referenceId
    );
    expect(item).toMatchObject({
      status: 'active',
      login: { provider: 'codex', quarantined: false },
    });
  }
);
