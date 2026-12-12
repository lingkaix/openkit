// openkit-test-platform: posix
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Worker as NativeWorker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { resolveHarnessLogicalModelCatalog } from '../llm/logical-models.js';
import { createOperationInvocation } from '../operation-composition.js';
import { PolicyInterception } from '../policy/interception.js';
import { EMPTY_POLICY_DOCUMENT } from '../policy/statements.js';
import { ProviderRegistry } from '../providers/registry.js';
import { recordAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import { resolveAgentEnvironmentPackage } from '../runtime/agent-environment.js';
import { requireHarnessLoginBinding } from '../runtime/harness-login-authority.js';
import {
  createNanoHostHarnessRuntime,
  openNanoHostAgentSessionBinding,
  prepareNanoHostHarnessOperation,
  queueNanoHostHarnessOperation,
} from '../runtime/nanohost-harness.js';
import type { TurnExecutor } from '../runtime/types.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { currentAdmittedTestNanoHostOwner } from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { prepareTestNanoHostHarnessSubmission } from '../test-support/nanohost-worker-lease.js';
import {
  admitTestNativeEnvironmentForRoot,
  transitionTestNativeRuntimeTargetFields,
} from '../test-support/native-environment.js';
import { fixtureSandboxIdentity as nanoHostBackendSessionId } from '../test-support/sandbox-identity.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { createTestCoreDb, createTestStore, createTestWorkspaceDb } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { refreshWorkerCodexLogin } from '../vault/codex-login-refresh.js';
import { vaultSecretMaterialToString } from '../vault/vault-backend.js';
import { createEncryptedFileVaultBackend } from '../vault/vault-encrypted-file-backend.js';
import { createVaultGrant } from '../vault/vault-grants.js';
import { createVaultReference } from '../vault/vault-references.js';
import { createVaultUseAuditedBackend } from '../vault/vault-use-audited-backend.js';
import { getVaultInjectionPlan } from '../vault-injection-plans.js';
import { closeWorkspaceProductReadHandles, readProduct } from './control-store-product-records.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import type { CoreDb, WorkspaceDb } from './db.js';
import { coreDbPath } from './fs-layout.js';
import type { RuntimePolicyPublicationResult } from './runtime-policy-publication.js';
import type { ControlVaultMainInputMap } from './vault-native-codecs.js';

// Frozen private ABI from policy-bridge-private-abi-draft.md; all grants come from real Core frames.
type Binding = {
  coreDatabase: string;
  coreIdentity: string;
  openingId: string;
  publisherId: string;
  transitionId: string;
  borrower: {
    host: number;
    database: string;
    openingRequestId: number;
    requestId: number;
    workspaceId: string;
  };
};
type Grant = {
  binding: Binding;
  policy: { serverRevision: string; workspaceRevision: string | null };
};
type Wire = {
  version?: number;
  id?: number;
  operation?: string;
  status?: string;
  database?: string;
  decision?: string;
  grant?: Grant;
  binding?: Binding;
  outcome?: string;
  code?: string;
  commit?: string;
};
type Capture = { worker: NativeWorker; frame: Wire; forward(): void; discard(): void };
const transport = vi.hoisted(() => ({
  workers: [] as NativeWorker[],
  owners: new Map<string, NativeWorker>(),
  idle: new Map<NativeWorker, () => void>(),
  exitHolds: new Map<NativeWorker, ReturnType<typeof Promise.withResolvers<void>>>(),
  exitSignals: new Map<NativeWorker, () => void>(),
  exitRequested: new Set<NativeWorker>(),
  exited: new Set<NativeWorker>(),
  faults: new Map<NativeWorker, Int32Array>(),
  trace: [] as Array<{ worker: NativeWorker; direction: 'to' | 'from'; frame: Wire }>,
  holds: [] as Array<{
    worker: NativeWorker;
    direction: 'to' | 'from';
    match(value: Wire): boolean;
    resolve(value: Capture): void;
  }>,
  releases: [] as Array<() => void>,
}));

// Test-local transport holds retain ORIGINAL messages and receivers. The owner, SQL and replies
// are real. The SQLite fault runs COMMIT before throwing; it never claims rollback.
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  const observe = (
    worker: NativeWorker,
    direction: 'to' | 'from',
    frame: Wire,
    forward: () => void
  ) => {
    transport.trace.push({ worker, direction, frame: structuredClone(frame) });
    const index = transport.holds.findIndex(
      (hold) => hold.worker === worker && hold.direction === direction && hold.match(frame)
    );
    if (index < 0) return false;
    const selected = transport.holds.splice(index, 1)[0]!;
    let finished = false;
    const resume = () => {
      if (!finished) {
        finished = true;
        forward();
      }
    };
    transport.releases.push(resume);
    selected.resolve({
      worker,
      frame: structuredClone(frame),
      forward: resume,
      discard() {
        finished = true;
      },
    });
    return true;
  };
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        const gate = new Int32Array(new SharedArrayBuffer(16));
        const prelude = `
          const {parentPort, workerData} = require('node:worker_threads');
          const Database = require(workerData.databaseModule);
          const nativeImmediate = global.setImmediate;
          const jobs = new Set();
          let commitTarget;
          for (const [set, clear] of [['setTimeout','clearTimeout'],['setImmediate','clearImmediate']]) {
            const schedule = global[set], cancel = global[clear];
            global[set] = (fn, ...args) => {
              let handle;
              handle = schedule((...values) => { jobs.delete(handle); fn(...values); }, ...args);
              jobs.add(handle); return handle;
            };
            global[clear] = handle => { jobs.delete(handle); return cancel(handle); };
          }
          function idle() {
            nativeImmediate(() => {
              if (jobs.size) return idle();
              nativeImmediate(() => {
                if (jobs.size) return idle();
                parentPort.postMessage({policyBridgeFixtureIdle: true});
              });
            });
          }
          const on = parentPort.on.bind(parentPort);
          parentPort.on = function(event, listener) {
            return on(event, event !== 'message' ? listener : function(value, ...args) {
              if (value?.policyBridgeFixtureIdle) { idle(); return; }
              if (value?.policyBridgeFixtureCommit) { commitTarget = value.policyBridgeFixtureCommit; return; }
              return listener.call(this, value, ...args);
            });
          };
          function hold(sqlite, point) {
            if (commitTarget?.path !== sqlite.name || commitTarget.point !== point) return;
            if (Atomics.compareExchange(workerData.gate, 2, 0, 1) === 0) Atomics.wait(workerData.gate, 3, 0);
          }
          const exec = Database.prototype.exec;
          Database.prototype.exec = function(sql) {
            const commit = /^COMMIT$/i.test(sql);
            if (commit) hold(this, 1);
            const result = exec.call(this, sql);
            if (commit) {
              hold(this, 2);
              if (Atomics.compareExchange(workerData.gate, 0, 1, 0) === 1)
                throw new Database.SqliteError('Injected lost commit completion', 'SQLITE_IOERR');
            }
            return result;
          };
        `;
        const originalEntry = options?.eval
          ? String(filename)
          : `import(${JSON.stringify(String(filename))});`;
        super(prelude + originalEntry, {
          ...options,
          eval: true,
          workerData: {
            ...options?.workerData,
            databaseModule: createRequire(import.meta.url).resolve('better-sqlite3'),
            gate,
          },
        });
        transport.workers.push(this);
        transport.faults.set(this, gate);
        this.on('exit', () => transport.exited.add(this));
      }
      override postMessage(...args: Parameters<NativeWorker['postMessage']>): void {
        const value = args[0] as Wire;
        if (value?.operation === 'open' && value.database)
          transport.owners.set(value.database, this);
        if (observe(this, 'to', value, () => super.postMessage(...args))) return;
        super.postMessage(...args);
      }
      override emit(event: string | symbol, ...args: unknown[]): boolean {
        if (
          event === 'message' &&
          (args[0] as { policyBridgeFixtureIdle?: boolean })?.policyBridgeFixtureIdle
        ) {
          transport.idle.get(this)?.();
          return true;
        }
        if (
          event === 'message' &&
          observe(this, 'from', args[0] as Wire, () => {
            super.emit(event, ...args);
          })
        )
          return true;
        return super.emit(event, ...args);
      }
      override async terminate(): Promise<number> {
        transport.exitRequested.add(this);
        transport.exitSignals.get(this)?.();
        const hold = transport.exitHolds.get(this);
        if (hold) await hold.promise;
        return super.terminate();
      }
    },
  };
});
const resources: Array<{ root: string; core: CoreDb; workspace?: WorkspaceDb }> = [];
async function publish(
  client: ReturnType<typeof getControlStoreWorkerClient>,
  core: CoreDb,
  workspaceId: string
) {
  const initial = await client.runtimePolicyPublication(core, { kind: 'inspect' });
  const target = {
    openingId: initial.openingId,
    publisherId: initial.publisherId ?? randomUUID(),
    transitionId: randomUUID(),
  };
  await client.runtimePolicyPublication(core, {
    kind: 'close',
    ...target,
    expectedTransitionId: initial.transitionId,
  });
  return client.runtimePolicyPublication(core, {
    kind: 'activate',
    ...target,
    identity: {
      serverRevision: policyDigest(EMPTY_POLICY_DOCUMENT),
      workspaceRevisions: [{ workspaceId, revision: policyDigest(EMPTY_POLICY_DOCUMENT) }],
    },
  });
}
/** Owner-produced synthetic metadata, not a claim about remote Login delivery or reviewed sharing. */
interface PolicyBridgeFixture {
  root: string;
  client: ReturnType<typeof getControlStoreWorkerClient>;
  core: CoreDb;
  store: ReturnType<typeof createTestStore>;
  nanoHost: NonNullable<ReturnType<typeof currentAdmittedTestNanoHostOwner>>;
  harnessInstanceId: string;
  integrationRef: string;
  userId: string;
  workspace: WorkspaceDb;
  workspaceId: string;
  record: ControlVaultMainInputMap['thread-login-activate'];
  publication: RuntimePolicyPublicationResult;
  coreKey: string;
  workspaceKey: string;
  coreHost: NativeWorker;
  borrowerHost: NativeWorker;
  login: () => unknown;
}

interface LoginReplacementSubject {
  userId: string;
  workspace: WorkspaceDb;
  workspaceId: string;
  threadId: string;
  planId: string;
  materialVersion: number;
  acquired: { called: boolean };
  invoke: ReturnType<typeof createOperationInvocation>;
}

function fixture(options: {
  readonly loginReplacementRefusal: true;
}): Promise<LoginReplacementSubject>;
function fixture(): Promise<PolicyBridgeFixture>;
async function fixture(options?: { readonly loginReplacementRefusal?: boolean }) {
  const root = mkdtempSync(join(tmpdir(), 'policy-bridge-entry-'));
  const core = createTestCoreDb(root);
  const resource: (typeof resources)[number] = { root, core };
  resources.push(resource);
  const client = getControlStoreWorkerClient();
  // Establish the canonical Core first; it owns host0, not the later Workspace's host.
  await client.runtimePolicyPublication(core, { kind: 'inspect' });
  const userId = ensureLocalUser(core);
  const store = createTestStore({ dataRoot: root });
  const workspaceRecord = await store.createWorkspace('Policy bridge');
  const workspaceId = workspaceRecord.id;
  recordWorkspaceOwnerMembership({ coreDb: core, workspaceId, ownerUserId: userId });
  const thread = await store.createThread(workspaceId, 'Original native activation');
  const turn = await store.createTurn(workspaceId, thread.id, 'Prepare binding', {
    kind: 'user',
    id: userId,
  });
  await store.updateTurn(turn.id, { agentId: 'agent_codex_host' });
  const workspace = createTestWorkspaceDb(root, workspaceId);
  resource.workspace = workspace;
  const timestamp = new Date().toISOString();
  const now = () => timestamp;
  const agentSessionId = allocateEntityId('as');
  const admission = createSchedulerAdmissionEntry(core, {
    backendId: 'nanohost',
    queueEntryId: `queue:${turn.id}`,
    requestId: randomUUID(),
    requestedAgentId: 'agent_codex_host',
    workspaceId,
    threadId: thread.id,
    turnId: turn.id,
    inputRef: schedulerFixtureInput(workspaceId, turn.id, 'Prepare binding'),
    triggerActor: turn.triggerActor,
    now,
  });
  const sandboxBindingRef = `sandbox-binding:${randomUUID()}`;
  const incarnationId = allocateEntityId('sbxi');
  const packageSnapshotId = `aepsnap_${turn.id}_${agentSessionId}`;
  const attempt = recordTestExecutionAttempt(core, {
    entry: admission,
    attemptId: allocateEntityId('attempt'),
    agentSessionId,
    inputRef: packageSnapshotId,
    bindingRef: sandboxBindingRef,
    sessionCompatibilityKey: 'b'.repeat(64),
    now,
  });
  const backend = createEncryptedFileVaultBackend({
    masterKey: randomBytes(32),
    storeDir: join(root, 'fixture-material'),
    now,
  });
  const referenceId = allocateEntityId('vault');
  const accountId = randomUUID();
  const access = (generation: number) =>
    [
      Buffer.from('{}').toString('base64url'),
      Buffer.from(
        JSON.stringify({
          generation,
          'https://api.openai.com/auth': { chatgpt_account_id: accountId },
        })
      ).toString('base64url'),
      'synthetic-signature',
    ].join('.');
  backend.store({
    referenceId,
    material: JSON.stringify({
      tokens: { access_token: access(0), refresh_token: randomUUID(), account_id: accountId },
    }),
    metadata: { ownerScope: 'user', userId },
  });
  let reference = await createVaultReference(core, {
    referenceId,
    ownerScope: 'user',
    userId,
    displayName: 'Synthetic bridge metadata',
    secretKind: 'codex-auth-json',
    backendKind: backend.kind,
    login: { provider: 'codex', accountId, quarantined: false },
    now,
  });
  const grant = await createVaultGrant(core, {
    grantId: allocateEntityId('grant'),
    vaultReferenceId: referenceId,
    ownerScope: 'workspace',
    workspaceId,
    lifetime: 'workspace',
    allowedInjectionPaths: ['runtime-token'],
    now,
  });
  const privateRoute = { providerProfileId: 'native-metadata', providerModel: 'gpt-5.1-codex' };
  const setup = createTestAgentSetup({
    privateRoute,
    credentialDeclarations: [
      {
        id: 'login',
        requirementId: 'login',
        vaultGrantId: grant.grantId,
        visibility: 'runtime-token',
        consumer: 'codex-login',
      },
    ],
  });
  setup.logicalModels.allowed = resolveHarnessLogicalModelCatalog(
    createTestGatewayConfig({ privateRoute }),
    new ProviderRegistry([
      {
        id: privateRoute.providerProfileId,
        displayName: 'Synthetic metadata',
        kind: 'oauth',
        vendor: 'openai-codex',
        models: [privateRoute.providerModel],
        modelMetadata: {
          [privateRoute.providerModel]: {
            limit: { context: 128_000, output: 16_000 },
            modalities: { input: ['text', 'image'], output: ['text'] },
            reasoning: true,
          },
        },
      },
    ]),
    setup.logicalModels.allowed.map((model) => model.id)
  );
  await admitTestNativeEnvironmentForRoot(core, setup.manifest);
  const pkg = await resolveAgentEnvironmentPackage({
    coreDb: core,
    agentSetup: setup,
    agentSessionId,
    backend: { kind: 'openshell' },
    captureCoverage: { scope: 'server', value: 'off' },
    turn,
    triggerActor: turn.triggerActor,
    workspaceRoots: [],
    vaultBackend: () => backend,
    requestId: admission.requestId,
    now,
    createdAt: timestamp,
  });
  await recordAgentEnvironmentPackageSnapshot(workspace, {
    environmentPackage: pkg,
    createdAt: timestamp,
  });
  expect(pkg.llm.mode).toBe('harness');
  if (options?.loginReplacementRefusal) {
    const plan = getVaultInjectionPlan(core, `plan_${pkg.snapshotId}_login`);
    if (!plan) throw new Error('Package producer did not publish its original Login plan.');
    const manager = createRuntimeConfigManager({ dataRoot: root });
    await manager.bindNativePolicyPublication(core);
    const acquired = { called: false };
    const placement: Pick<TurnExecutor, 'credentialBindingOperation'> = {
      async credentialBindingOperation() {
        acquired.called = true;
        throw new Error('Login replacement reached acquisition.');
      },
    };
    const invoke = createOperationInvocation({
      coreDb: core,
      dataRoot: root,
      store,
      repositoryWorkspaceDb: (id) => createTestWorkspaceDb(root, id),
      runtimeConfigManager: manager,
      policyInterception: new PolicyInterception(),
      inflightCommands: new WeakMap(),
      turnExecutor: placement as TurnExecutor,
    });
    return {
      userId,
      workspace,
      workspaceId,
      threadId: thread.id,
      planId: plan.planId,
      materialVersion: reference.currentVersion,
      acquired,
      invoke,
    } as never;
  }
  const target = await transitionTestNativeRuntimeTargetFields('allocate', core, {
    deploymentId: 'policy-bridge',
    identityId: 'policy-bridge',
    targetId: 'policy-bridge',
    observedAt: timestamp,
  });
  const physicalEpoch = 'hepoch_019af584-0002-7abc-8123-456789abcdef';
  const ready = await transitionTestNativeRuntimeTargetFields('ready', core, {
    ...target,
    ready: true,
    freshEmpty: true,
    predecessorFenced: true,
    physicalEpoch,
    observedAt: timestamp,
  });
  const harnessInstanceId = `harness:${randomUUID()}`;
  const bindingId = `binding:${randomUUID()}`;
  const integrationRef = `integration:${randomUUID()}`;
  // Harness records live in the admitted NanoHost file; the fixture writes through its owner, as production does.
  const nanoHost = currentAdmittedTestNanoHostOwner(core);
  if (!nanoHost) throw new Error('The policy bridge fixture has no admitted NanoHost owner.');
  await createNanoHostHarnessRuntime(nanoHost, {
    maxActiveTurns: 1,
    adapterId: 'codex',
    adapterVersion: 'test',
    harnessBindingRef: `harness-binding:${randomUUID()}`,
    harnessInstanceId,
    harnessCompatibilityKey: 'd'.repeat(64),
    imageDigest: `sha256:${'a'.repeat(64)}`,
    originPhysicalEpoch: physicalEpoch,
    sandboxBindingRef,
    sandboxCompatibilityKey: 'a'.repeat(64),
    sandboxIntegrationBindingRef: integrationRef,
    sandboxRuntimeId: incarnationId,
    runtimeTargetId: target.targetId,
    timestamp,
  });
  await openNanoHostAgentSessionBinding(nanoHost, {
    agentSessionCompatibilityKey: 'b'.repeat(64),
    agentSessionId,
    agentSessionRuntimeBindingId: bindingId,
    effectiveSetupGeneration: 1,
    harnessInstanceId,
    workspaceId,
    threadId: thread.id,
    timestamp,
  });
  const submitted = await prepareTestNanoHostHarnessSubmission(core, {
    admission,
    attemptId: attempt.attemptId,
    target: ready,
    imageDigest: `sha256:${'a'.repeat(64)}`,
    now,
    backendSessionId: nanoHostBackendSessionId(incarnationId, packageSnapshotId),
  });
  const lineage = {
    agentSessionId,
    agentSessionRuntimeBindingId: bindingId,
    workspaceId,
    threadId: thread.id,
    turnId: turn.id,
    leaseId: attempt.attemptId,
    packageSnapshotId: pkg.snapshotId,
    turnSequence: 0,
  };
  const body = {
    ...lineage,
    aepRef: 'sandbox://bridge/aep',
    contextRef: 'sandbox://bridge/context',
    contextPackageId: 'bridge-context',
    deadline: submitted.deadline!,
  };
  const prepared = prepareNanoHostHarnessOperation(core, {
    body,
    harnessInstanceId,
    operation: 'turn.start',
    timestamp,
  });
  await queueNanoHostHarnessOperation(
    core,
    {
      body,
      prepared,
      harnessInstanceId,
      operation: 'turn.start',
      timestamp,
    },
    nanoHost.harnessTurnLifecycle
  );
  const dispatched = await nanoHost.harnessTurnLifecycle.dispatch({
    sandboxIntegrationBindingRef: integrationRef,
    now,
  });
  expect(dispatched?.operation).toBe('turn.start');
  const context = {
    ...lineage,
    runtimeTargetId: target.targetId,
    physicalEpoch,
    connectionGeneration: target.connectionGeneration,
  };
  expect(requireHarnessLoginBinding(core, context, new Date().toISOString())).toBe(integrationRef);
  const plan = getVaultInjectionPlan(core, `plan_${pkg.snapshotId}_login`);
  if (!plan) throw new Error('Package producer did not publish its original Login plan.');
  const receiptId = `receipt_${pkg.snapshotId}_login`;
  const manager = createRuntimeConfigManager({ dataRoot: root });
  await manager.bindNativePolicyPublication(core);
  // The non-subject placement is modeled; actual operation mediation, canonical authority,
  // audited material resolution and native receipt publication are NOT mocked or seeded.
  const placement: Pick<TurnExecutor, 'credentialBindingOperation'> = {
    async credentialBindingOperation(_store, input, recheck) {
      expect(input.action).toBe('deliver');
      if (!input.policyProof) throw new Error('Governed producer supplied no Policy proof.');
      await recheck();
      const audited = createVaultUseAuditedBackend({
        backend,
        db: workspace,
        ownerScope: 'workspace',
        workspaceId,
        actor: pkg.scope.triggerActor,
        agentSessionId,
        grantId: grant.grantId,
        planId: plan.planId,
        receiptId,
        resolvingPath: 'grant',
      });
      const binding = () => ({
        binding: {
          consumer: {
            snapshotId: pkg.snapshotId,
            scope: pkg.scope,
            agent: { agentId: pkg.agent.agentId },
          },
          declaration: pkg.credentials.declarations[0]!,
          materialVersion: reference.currentVersion,
        },
        requester: input.coreAuthority,
        attemptId: attempt.attemptId,
        planId: plan.planId,
        receiptId,
        reference,
        policyProof: input.policyProof,
      });
      const material = vaultSecretMaterialToString(
        await audited.resolve({ referenceId, version: reference.currentVersion })
      );
      await recheck();
      const provider = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (url) => {
        expect(String(url)).toBe('https://auth.openai.com/oauth/token');
        return Response.json({
          access_token: access(1),
          refresh_token: randomUUID(),
          expires_in: 3600,
        });
      });
      let refreshed: Awaited<ReturnType<typeof refreshWorkerCodexLogin>>;
      try {
        refreshed = await refreshWorkerCodexLogin(core, {
          binding: binding(),
          material,
          signal: new AbortController().signal,
          now: () => new Date().toISOString(),
          recheck,
        });
      } finally {
        provider.mockRestore();
      }
      const rotated = backend.rotate({ referenceId, material: refreshed.material });
      reference = await client.vault(
        core,
        'reference-advance',
        {
          expectedWriterGeneration: 0,
          referenceId,
          currentVersion: rotated.currentVersion,
          loginBinding: binding(),
        },
        recheck
      );
      await recheck(reference);
      await audited.resolve({ referenceId, version: reference.currentVersion });
      await recheck();
      return client.vault(
        core,
        'receipt-create',
        {
          receiptId,
          planId: plan.planId,
          grantId: grant.grantId,
          agentSessionId,
          backendSummary: 'Modeled placement completed; real governed receipt.',
          injectedAt: new Date().toISOString(),
          expiresAt: grant.expiresAt,
          revocationStatus: 'active',
          loginBinding: binding(),
        },
        recheck
      );
    },
  };
  const invoke = createOperationInvocation({
    coreDb: core,
    dataRoot: root,
    store,
    repositoryWorkspaceDb: (id) => createTestWorkspaceDb(root, id),
    runtimeConfigManager: manager,
    policyInterception: new PolicyInterception(),
    inflightCommands: new WeakMap(),
    turnExecutor: placement as TurnExecutor,
  });
  const receipt = await invoke(
    'vault.binding-deliver',
    {
      workspaceId,
      bindingThreadId: thread.id,
      planId: plan.planId,
      receiptId,
      materialVersion: reference.currentVersion,
      requestId: randomUUID(),
    },
    { kind: 'public', actor: { kind: 'local', userId } }
  );
  const record: ControlVaultMainInputMap['thread-login-activate'] = {
    context,
    referenceId,
    grantId: grant.grantId,
    planId: plan.planId,
    receiptId: receipt.receiptId,
    materialGeneration: reference.currentVersion,
    accountId: reference.login!.accountId,
    expectedReferenceId: null,
    now: () => new Date().toISOString(),
  };
  const publication = await publish(client, core, workspaceId);
  const coreKey = `core:${coreDbPath(root)}`;
  const workspaceKey = `workspace:${workspace.sqlite.name}`;
  const coreHost = transport.owners.get(coreKey)!;
  const borrowerHost = transport.owners.get(workspaceKey)!;
  expect(coreHost).toBe(transport.workers[0]);
  expect(borrowerHost).toBeDefined();
  expect(borrowerHost).not.toBe(coreHost);
  const login = () =>
    readProduct(workspace.sqlite, { kind: 'workspace', workspaceId }, 'thread', thread.id)?.record
      .login;
  expect(login()).toBeUndefined();
  return {
    root,
    client,
    core,
    store,
    nanoHost,
    harnessInstanceId,
    integrationRef,
    userId,
    workspace,
    workspaceId,
    record,
    publication,
    coreKey,
    workspaceKey,
    coreHost,
    borrowerHost,
    login,
  } as never;
}

afterEach(async () => {
  for (const release of transport.releases.splice(0)) release();
  for (const gate of transport.faults.values()) {
    Atomics.store(gate, 3, 1);
    Atomics.notify(gate, 3);
  }
  for (const hold of transport.exitHolds.values()) hold.resolve();
  transport.exitHolds.clear();
  await Promise.allSettled(transport.workers.map((worker) => worker.terminate()));
  await shutdownControlStoreWorkerClient();
  for (const { root, core, workspace } of resources.splice(0)) {
    if (workspace?.sqlite.open) workspace.sqlite.close();
    if (core.sqlite.open) core.sqlite.close();
    closeWorkspaceProductReadHandles(root);
    rmSync(root, { recursive: true, force: true });
  }
  transport.workers.length = 0;
  transport.owners.clear();
  transport.idle.clear();
  transport.exitRequested.clear();
  transport.exitSignals.clear();
  transport.exited.clear();
  transport.faults.clear();
  transport.trace.length = 0;
  transport.holds.length = 0;
});

describe('Policy reservation through the real two-host activation entry', () => {
  it('refuses a Login replacement before material resolution or acquisition (B-5)', async () => {
    const f = await fixture({ loginReplacementRefusal: true });
    const owner = { kind: 'workspace' as const, workspaceId: f.workspaceId };
    const before = readProduct(f.workspace.sqlite, owner, 'thread', f.threadId);
    const usesBefore = f.workspace.sqlite
      .prepare('SELECT count(*) FROM vault_use_records')
      .pluck()
      .get() as number;
    const provider = vi.spyOn(globalThis, 'fetch');
    try {
      await expect(
        f.invoke(
          'vault.binding-replace',
          {
            workspaceId: f.workspaceId,
            bindingThreadId: f.threadId,
            planId: f.planId,
            expectedReceiptId: 'receipt_login_replacement_unproven',
            materialVersion: f.materialVersion,
            requestId: randomUUID(),
          },
          { kind: 'public', actor: { kind: 'local', userId: f.userId } }
        )
      ).rejects.toMatchObject({
        code: 'credential_binding_unavailable',
        message:
          'Vault Login binding requires current Policy authority at its native effect (B-5).',
        status: 503,
      });
      expect(f.acquired.called).toBe(false);
      expect(
        f.workspace.sqlite.prepare('SELECT count(*) FROM vault_use_records').pluck().get()
      ).toBe(usesBefore);
      expect(provider).not.toHaveBeenCalled();
      expect(readProduct(f.workspace.sqlite, owner, 'thread', f.threadId)).toEqual(before);
    } finally {
      provider.mockRestore();
    }
  });
});
