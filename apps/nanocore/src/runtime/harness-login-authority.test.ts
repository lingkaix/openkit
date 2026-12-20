import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { getRequestListener } from '@hono/node-server';
import { AuthoredAgentConfigSchema, WorkspaceConfigSchema } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { requireResolvedAgentSetup } from '../agents/setup-ledger-records.js';
import { resolveAgentSetup } from '../agents/setup-resolver.js';
import { createDefaultWorkerControlGateway } from '../app.js';
import type { AuthVariables } from '../auth/middleware.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { resolveHarnessLogicalModelCatalog } from '../llm/logical-models.js';
import { createOperationInvocation } from '../operation-composition.js';
import { TurnStartValidationError } from '../operation-error.js';
import { PolicyInterception } from '../policy/interception.js';
import { ProviderRegistry } from '../providers/registry.js';
import { createVaultProviderCredentialResolver } from '../providers/vault-credential-resolver.js';
import type { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import * as attemptActionOwners from '../scheduler-records.js';
import { openControlStoreProductReadHandle } from '../storage/control-store-product-records.js';
import { openWorkspaceReleaseReadDb } from '../storage/control-store-read-metadata.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { workspaceDbPath } from '../storage/fs-layout.js';
import { transitionAdmittedNanoHostRuntimeTarget } from '../storage/nanohost-transport-owner.js';
import { resolveAdmittedNanoHostWorkerBinding } from '../storage/nanohost-worker-binding.js';
import {
  readPublishedTurnRun,
  readThreadResumeProof,
} from '../storage/work-turn-admission-read.js';
import { launchesRoot, nativeProductScope } from '../storage/workspace-file-records.js';
import {
  currentAdmittedTestNanoHostOwner,
  currentAdmittedTestNanoHostStorage,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  readAdmittedResidentWorker,
  readTestEvidence,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import {
  prepareTestNanoHostHarnessOperation,
  recordTestExecutionAttempt,
} from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  dispatchNanoHostHarnessOperation,
  queueNanoHostHarnessOperation,
  testHarnessJoin,
} from '../test-support/nanohost-harness.js';
import { testNanoHostReadiness } from '../test-support/nanohost-readiness.js';
import {
  retainPreparedTestNanoHostSubmission,
  seedTestNanoHostCompletedWorkspaceHandoff,
} from '../test-support/nanohost-worker-lease.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { sandboxFixture } from '../test-support/sandbox-fixture.js';
import { createTestHarnessOnReadySandbox } from '../test-support/sandbox-volume-fixture.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  postStockNanoHost,
  TEST_CREATE_RECEIPT_STORE_ID,
} from '../test-support/stock-nanohost-peer.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestStore,
  createTestUserDb,
  createTestWorkspaceDb,
  disposeTestStore,
  setTestWorkspaceRevision,
} from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createEncryptedFileVaultBackend } from '../vault/vault-encrypted-file-backend.js';
import { createVaultGrant, getVaultGrant } from '../vault/vault-grants.js';
import { createVaultReference, getVaultReference } from '../vault/vault-references.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { listVaultUseRecords } from '../vault/vault-use-records.js';
import { listVaultInjectionPlans } from '../vault-injection-plans.js';
import { listVaultInjectionReceipts } from '../vault-injection-receipts.js';
import {
  recordAgentEnvironmentPackageSnapshot,
  requireAgentEnvironmentPackageSnapshot,
} from './aep-snapshot-ledger.js';
import { resolveAgentEnvironmentPackage } from './agent-environment.js';
import {
  closeSchedulerExecutionAttemptWithoutEffects,
  requireSchedulerExecutionAttempt,
} from './execution-attempts.js';
import {
  authenticateHarnessLoginRequest,
  type HarnessLoginContext,
  requireHarnessLoginBinding,
} from './harness-login-authority.js';
import { createHarnessLoginExchange } from './harness-login-exchange.js';
import { runIdempotentCommand } from './idempotent-command.js';
import {
  deriveNanoHostBindingCompatibilityKey,
  fenceNanoHostSandboxRuntime,
  type NanoHostHarnessCommand,
  openNanoHostHarnessHandle,
} from './nanohost-harness.js';
import {
  createNanoHostSessionDispatch,
  type NanoHostHarnessLoginPhysical,
  type NanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
} from './nanohost-session-dispatch.js';
import * as productOwners from './product-turn-start.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import {
  getWorkerBackendSession,
  recordWorkerBackendSessionMaterializing,
  workerBackendLineageFromRuntimeImage,
} from './worker-backend-sessions.js';
import { projectWorkerBinding } from './worker-control-gateway.js';
import {
  sessionCompatibilityKeyFromPackage,
  WorkerGovernanceTurnExecutor,
} from './worker-governance-turn-executor.js';

const timestamp = '2098-08-21T00:00:00.000Z';

/**
 * Composes actual preparation, immutable package, native pending command and token-hash owners.
 * The trusted adapter port checks real branded H2/session and durable target facts. Its target
 * readiness and image metadata are explicit module inputs, not physical Worker qualification.
 * Grants here are owner-produced auth-fixture inputs, not proof of reviewed consent or vault.use.
 * No native result, active binding, Login activation, material release or handler is fabricated.
 */
async function fixture(
  mode: 'harness' | 'gateway' = 'harness',
  placement: 'original' | 'shared-resident' = 'original'
) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-login-private-auth-'));
  const coreDb = createTestCoreDb(root);
  const authority = createNanoHostTransportSessionAuthority();
  let client: ReturnType<typeof connect> | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  let workspaceDb: ReturnType<typeof createTestWorkspaceDb> | undefined;
  onTestFinished(async () => {
    client?.destroy();
    await authority.closeAllPhysicalConnections();
    if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()));
    await disposeTestStore(root, coreDb, ...(workspaceDb ? [workspaceDb] : []));
  });

  const userId = ensureLocalUser(coreDb);
  const store = createTestStore({ dataRoot: root });
  const workspace = await store.createWorkspace('Private Login authentication');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId: userId });
  const thread = await store.createThread(workspace.id, 'Authenticate the original consumer');
  const residentOrigin =
    placement === 'shared-resident' ? `sandbox-binding:${randomUUID()}` : undefined;
  let predecessorAttemptId: string | undefined;
  if (residentOrigin !== undefined) {
    const previousTurn = await store.createTurn(workspace.id, thread.id, 'Prior prepared Turn', {
      kind: 'user',
      id: userId,
    });
    const previousEntry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue:${previousTurn.id}`,
      requestedAgentId: 'agent_codex_host',
      workspaceId: workspace.id,
      threadId: thread.id,
      turnId: previousTurn.id,
      text: 'Prior prepared Turn',
      triggerActor: previousTurn.triggerActor,
      requestId: randomUUID(),
      now: () => timestamp,
    });
    const previousSessionId = allocateEntityId('launch');
    const previous = recordTestExecutionAttempt(coreDb, {
      entry: previousEntry,
      attemptId: allocateEntityId('attempt'),
      launchId: previousSessionId,
      inputRef: `aepsnap_${previousTurn.id}_${previousSessionId}`,
      bindingRef: residentOrigin,
      sessionCompatibilityKey: 'b'.repeat(64),
      now: () => timestamp,
    });
    // The predecessor was never submitted. Close its real scheduler record without
    // inventing a native result, execution-release proof, or accepted backend effect.
    const closed = await closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
      attemptId: previous.attemptId,
      noOutstandingEffects: true,
      cause: 'fixture-predecessor-not-submitted',
      now: () => timestamp,
    });
    // Scheduler closure does not release the Workspace's active Turn slot.
    await store.completeTurn(previousTurn.id, {
      status: 'cancelled',
      completedAt: new Date().toISOString(),
    });
    predecessorAttemptId = closed.attemptId;
  }
  const turn = await store.createTurn(workspace.id, thread.id, 'Prepare private Login', {
    kind: 'user',
    id: userId,
  });
  await store.updateTurn(turn.id, { agentId: 'agent_codex_host' });
  const launchId = allocateEntityId('launch');
  const sandboxBindingRef = residentOrigin ?? `sandbox-binding:${randomUUID()}`;
  const attemptBindingRef =
    placement === 'shared-resident' ? `sandbox-binding:${randomUUID()}` : sandboxBindingRef;
  const entry = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue:${turn.id}`,
    requestedAgentId: 'agent_codex_host',
    workspaceId: workspace.id,
    threadId: thread.id,
    turnId: turn.id,
    text: 'Prepare private Login',
    triggerActor: turn.triggerActor,
    requestId: randomUUID(),
    now: () => timestamp,
  });
  const preparedAttempt = recordTestExecutionAttempt(coreDb, {
    entry,
    attemptId: allocateEntityId('attempt'),
    launchId,
    inputRef: `aepsnap_${turn.id}_${launchId}`,
    bindingRef: attemptBindingRef,
    sessionCompatibilityKey: 'b'.repeat(64),
    now: () => timestamp,
  });
  const backend = createEncryptedFileVaultBackend({
    masterKey: randomBytes(32),
    storeDir: join(root, 'auth-fixture-vault'),
    now: () => timestamp,
  });
  const referenceId = allocateEntityId('vault');
  backend.store({
    referenceId,
    material: randomBytes(48).toString('base64url'),
    metadata: { ownerScope: 'user', userId },
  });
  const reference = await createVaultReference(coreDb, {
    referenceId,
    ownerScope: 'user',
    userId,
    displayName: 'Synthetic auth module input',
    secretKind: 'codex-auth-json',
    backendKind: backend.kind,
    login: { provider: 'codex', accountId: randomUUID(), quarantined: false },
    now: () => timestamp,
  });
  const grant = await createVaultGrant(coreDb, {
    grantId: allocateEntityId('grant'),
    vaultReferenceId: referenceId,
    ownerScope: 'workspace',
    workspaceId: workspace.id,
    lifetime: 'workspace',
    allowedInjectionPaths: ['runtime-token'],
    now: () => timestamp,
  });
  const privateRoute = { providerProfileId: 'native-metadata', providerModel: 'gpt-5.1-codex' };
  const setup = createTestAgentSetup({
    ...(placement === 'shared-resident'
      ? { requiredCapabilities: ['trusted-worker-inference-relay'] }
      : {}),
    privateRoute,
    credentialDeclarations:
      mode === 'harness'
        ? [
            {
              id: 'login',
              requirementId: 'login',
              vaultGrantId: grant.grantId,
              visibility: 'runtime-token',
              consumer: 'codex-login',
            },
          ]
        : [],
  });
  if (mode === 'harness') {
    setup.logicalModels.allowed = resolveHarnessLogicalModelCatalog(
      createTestGatewayConfig({ privateRoute }),
      new ProviderRegistry([
        {
          id: privateRoute.providerProfileId,
          displayName: 'Synthetic native model metadata',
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
  }
  const { value: nativeStorage } = await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
  const environmentPackage = await resolveAgentEnvironmentPackage({
    coreDb,
    agentSetup: setup,
    launchId,
    backend: { kind: 'openshell' },
    captureCoverage: { scope: 'server', value: 'off' },
    turn,
    triggerActor: turn.triggerActor,
    workspaceRoots: [],
    vaultBackend: () => backend,
    requestId: entry.requestId,
    now: () => timestamp,
    createdAt: timestamp,
  });
  workspaceDb = createTestWorkspaceDb(root, workspace.id);
  recordAgentEnvironmentPackageSnapshot(workspaceDb, {
    environmentPackage,
    createdAt: environmentPackage.createdAt,
  });

  const physicalEpoch = 'hepoch_019af584-eeee-7abc-8123-456789abcdef';
  // The target belongs to this root's deployment (the helper default), so an exact generation change can
  // retire its Vault Epoch through Core; Core refuses a foreign deployment as a conflict.
  const target = await recordTestNativeRuntimeTarget(coreDb, 'login-auth-fixture', {
    identityId: 'login-auth-fixture',
    allocationAt: timestamp,
    readyAt: timestamp,
    physicalEpoch,
  });
  // This fixture begins after preparation and presents the original committed placement to the Harness.
  const runtime = createConfiguredWorkerLifecycleRuntime({
    coreDb,
    store,
    env: {},
    nanoHostRecovery: { owner: { state: 'ready', value: nativeStorage.owner } },
  });
  const executor = runtime.turnExecutor;
  const planner =
    executor instanceof WorkerGovernanceTurnExecutor ? executor.executionBackend : undefined;
  if (!planner || !('planSession' in planner) || typeof planner.planSession !== 'function')
    throw new Error('Auth fixture lacks its NanoHost session planner.');
  await recordWorkerBackendSessionMaterializing(coreDb, {
    identity: await planner.planSession(environmentPackage),
    backendVersion: null,
    backendLineage: workerBackendLineageFromRuntimeImage(environmentPackage.runtime.image),
    lineage: environmentPackage.scope,
    sandboxBindingRef: attemptBindingRef,
    now: () => timestamp,
  });
  await nativeStorage.owner.backendSession({
    kind: 'transition',
    attemptId: preparedAttempt.attemptId,
    fromState: 'materializing',
    toState: 'materialized',
    observedAt: timestamp,
  });
  await seedTestNanoHostCompletedWorkspaceHandoff(coreDb, preparedAttempt.attemptId);
  const { grant: attempt } = retainPreparedTestNanoHostSubmission(coreDb, {
    admission: entry,
    attemptId: preparedAttempt.attemptId,
    targetId: target.targetId,
    generation: String(target.connectionGeneration),
    observedAt: timestamp,
  });
  const harnessInstanceId = `harness:${randomUUID()}`;
  const bindingId = `session-binding:${randomUUID()}`;
  const integrationRef = `integration:${randomUUID()}`;
  const sandboxRuntimeId = allocateEntityId('sbxi');
  await createTestHarnessOnReadySandbox(coreDb, nativeStorage.owner, {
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
    sandboxRuntimeId,
    runtimeTargetId: target.targetId,
    timestamp,
  });
  await openNanoHostHarnessHandle(nativeStorage.owner, {
    bindingCompatibilityKey: 'b'.repeat(64),
    launchId,
    harnessHandleId: bindingId,
    effectiveSetupGeneration: 1,
    harnessInstanceId,
    workspaceId: workspace.id,
    threadId: thread.id,
    timestamp,
  });
  sandboxFixture(coreDb)(
    'join',
    testHarnessJoin({
      agentId: 'agent_codex_host',
      attemptId: preparedAttempt.attemptId,
      harnessHandleId: bindingId,
      harnessInstanceId,
      harnessSequence: 0,
      launchId,
      originalLaunchRef: `launch-${preparedAttempt.attemptId}`,
      sandboxRuntimeId,
      threadId: thread.id,
      timestamp,
      turnId: turn.id,
      workspaceId: workspace.id,
    })
  );
  const lineage = {
    launchId,
    harnessHandleId: bindingId,
    workspaceId: workspace.id,
    threadId: thread.id,
    turnId: turn.id,
    leaseId: attempt.attemptId,
    packageSnapshotId: environmentPackage.snapshotId,
    turnSequence: 0,
  };
  const body = {
    ...lineage,
    aepRef: 'sandbox://auth-fixture/aep',
    contextRef: 'sandbox://auth-fixture/context',
    contextPackageId: 'auth-fixture-context',
    deadline: attempt.deadline!,
  };
  const prepared = await prepareTestNanoHostHarnessOperation(coreDb, {
    body,
    harnessInstanceId,
    operation: 'turn.start',
    timestamp,
  });
  await queueNanoHostHarnessOperation(coreDb, {
    body,
    prepared,
    harnessInstanceId,
    operation: 'turn.start',
    timestamp,
  });
  const command = await dispatchNanoHostHarnessOperation(coreDb, {
    sandboxIntegrationBindingRef: integrationRef,
    now: () => timestamp,
  });
  if (!command) throw new Error('Auth fixture did not reach the actual pending command.');
  const token = (name: string) => {
    const value = prepared.wireBody[name];
    if (typeof value !== 'string') throw new Error('Auth fixture lacks an owner-produced token.');
    return value;
  };
  // The gateway reaches the admitted owner through this binding. A case that restarts the writer rebinds the
  // same root's owner after reopening it, and keeps the original gateway, registration and Login closure.
  let gatewayOwner = nativeStorage.owner;
  const rebindableOwner = new Proxy(nativeStorage.owner, {
    get: (_original, property) => {
      const value = Reflect.get(gatewayOwner, property, gatewayOwner);
      return typeof value === 'function' ? value.bind(gatewayOwner) : value;
    },
  });
  const gateway = createDefaultWorkerControlGateway(coreDb, undefined, {
    state: 'ready',
    value: { ...nativeStorage, owner: rebindableOwner },
  });
  await gateway.waitForRestore();
  const registration = gateway.registerSession(environmentPackage, {
    sandboxBindingRef: attemptBindingRef,
    workerControlToken: token('workerControlToken'),
    workerInferenceToken: token('inferenceToken'),
    workerCapabilityToken: token('capabilityToken'),
  });

  const connection = Promise.withResolvers<object>();
  server = createServer((request, response) => {
    try {
      const physicalConnection = readNanoHostPhysicalConnectionContext(request);
      if (!physicalConnection) throw new Error('Auth fixture has no branded H2 connection.');
      authority.admit({
        physicalConnection,
        identityId: target.identityId,
        connectionGeneration: target.connectionGeneration,
      });
      connection.resolve(physicalConnection);
      response.end();
    } catch {
      connection.reject(new Error('Auth fixture physical admission failed.'));
      response.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Auth fixture has no H2 listener.');
  client = connect(`http://127.0.0.1:${address.port}`);
  const stream = client.request({ ':method': 'GET', ':path': '/' });
  stream.resume();
  stream.end();
  await once(stream, 'end');
  const physicalConnection = await connection.promise;
  const physical: NanoHostHarnessLoginPhysical = {
    runtimeTargetId: target.targetId,
    physicalEpoch,
    connectionGeneration: target.connectionGeneration,
    async assertCurrent() {
      const result = await gatewayOwner.readSnapshot('nanohost.runtime-target', {
        targetId: target.targetId,
      });
      const current = result.state === 'ready' ? result.value : null;
      if (
        !authority.mayCarryWork(physicalConnection) ||
        !current ||
        current.identityId !== target.identityId ||
        current.deploymentId !== target.deploymentId ||
        current.connectionGeneration !== target.connectionGeneration ||
        current.physicalEpoch !== physicalEpoch ||
        !current.ready ||
        !current.predecessorFenced ||
        !current.freshEmpty
      )
        throw new Error('Auth fixture trusted physical port is no longer current.');
    },
  };
  const context: HarnessLoginContext = {
    ...lineage,
    runtimeTargetId: target.targetId,
    physicalEpoch,
    connectionGeneration: target.connectionGeneration,
  };
  let now = timestamp;
  return {
    coreDb,
    nativeStorage,
    rebindNativeOwner: (owner: typeof nativeStorage.owner) => {
      gatewayOwner = owner;
    },
    workspaceDb,
    gateway,
    physical,
    context,
    lineage,
    environmentPackage,
    registration,
    referenceId,
    grantId: grant.grantId,
    target,
    authority,
    sandboxBindingRef,
    integrationRef,
    attemptBindingRef,
    predecessorAttemptId,
    dispatchedExactStart:
      command.operation === 'turn.start' && command.body.leaseId === attempt.attemptId,
    now: () => now,
    expire: () => {
      now = '2100-01-01T00:00:00.000Z';
    },
    request(
      fields: Record<string, unknown>,
      authorization: string | null = `Bearer ${registration.token}`
    ) {
      return new Request('http://core.invalid/worker-control/harness/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(authorization === null ? {} : { authorization }),
        },
        body: JSON.stringify({ ...lineage, ...fields }),
      });
    },
    removeSnapshot() {
      // Deliberate missing-owner fault only after actual immutable snapshot publication.
      rmSync(
        join(
          launchesRoot(workspaceDb!),
          launchId,
          'aep-snapshots',
          `${environmentPackage.snapshotId}.json`
        )
      );
    },
    // Native creation replies and canonical reads order keys differently; retain every original fact.
    noMaterialEffects: () =>
      listVaultUseRecords(coreDb).length === 0 &&
      listVaultUseRecords(workspaceDb!).length === 0 &&
      listVaultInjectionReceipts(coreDb).length === 0 &&
      isDeepStrictEqual(getVaultReference(coreDb, referenceId), reference),
  };
}

// Owners: Vault / Harness Subscription Logins; Worker Control Protocol / exact route-token family;
// Codex Worker Adapter / Host-Managed Subscription Login; private canonical pending native binding.
// No case proves serving support, physical NanoHost readiness, reviewed consent or delivery.
describe('private Harness Login request authentication', () => {
  it('authenticates the current lease on a shared resident whose origin attempt closed', async () => {
    const f = await fixture('harness', 'shared-resident');
    if (!f.predecessorAttemptId) throw new Error('Auth fixture lacks the closed predecessor.');
    const previous = requireSchedulerExecutionAttempt(f.coreDb, f.predecessorAttemptId);
    const current = readTestEvidence(f.coreDb, (sqlite) =>
      resolveAdmittedNanoHostWorkerBinding(
        f.coreDb,
        sqlite,
        projectWorkerBinding({
          sandboxBindingRef: f.attemptBindingRef,
          lineage: { ...f.context, requestId: f.environmentPackage.scope.requestId ?? null },
          tokenFamily: 'worker-control',
          token: f.registration.token,
        }),
        f.now()
      )
    );
    const anchor = readTestEvidence(f.coreDb, (sqlite) =>
      getWorkerBackendSession({ sqlite }, f.context.leaseId)
    );
    expect(
      previous.phase === 'closed' &&
        previous.bindingRef === f.sandboxBindingRef &&
        f.attemptBindingRef !== f.sandboxBindingRef
    ).toBe(true);
    expect(f.dispatchedExactStart).toBe(true);
    expect(
      current.status === 'accepted' &&
        current.attempt.phase === 'open' &&
        current.attempt.attemptId === f.context.leaseId &&
        current.attempt.bindingRef === f.attemptBindingRef
    ).toBe(true);
    expect(
      anchor?.attemptId === f.context.leaseId &&
        anchor.sandboxBindingRef === f.attemptBindingRef &&
        anchor.workspaceId === f.context.workspaceId &&
        anchor.threadId === f.context.threadId &&
        anchor.turnId === f.context.turnId &&
        anchor.launchId === f.context.launchId &&
        anchor.packageSnapshotId === f.context.packageSnapshotId &&
        anchor.runtimeTargetId === f.physical.runtimeTargetId &&
        anchor.originPhysicalEpoch === f.physical.physicalEpoch
    ).toBe(true);
    await f.physical.assertCurrent();
    expect(
      (
        await f.gateway.authenticatePackageToken(`Bearer ${f.registration.token}`, {
          tokenFamily: 'worker-control',
        })
      ).snapshotId === f.environmentPackage.snapshotId
    ).toBe(true);
    const authenticate = (leaseId: string) =>
      authenticateHarnessLoginRequest({
        coreDb: f.coreDb,
        gateway: f.gateway,
        physical: f.physical,
        request: f.request({ kind: 'acquire', reason: 'activate', leaseId }),
        now: f.now,
      });
    const authenticated = await authenticate(f.context.leaseId);
    expect(isDeepStrictEqual(authenticated.context, f.context)).toBe(true);
    expect(authenticated.environmentPackage.snapshotId === f.environmentPackage.snapshotId).toBe(
      true
    );
    await expect(authenticated.recheck()).resolves.toBeUndefined();
    const refused = (leaseId: string) =>
      authenticate(leaseId).then(
        () => false,
        () => true
      );
    expect(await refused(previous.attemptId)).toBe(true);
    f.authority.fenceAuthoritative(f.target.identityId);
    await expect(authenticated.recheck()).rejects.toThrow();
    expect(await refused(f.context.leaseId)).toBe(true);
    expect(f.noMaterialEffects()).toBe(true);
  });

  it.each([
    { kind: 'acquire', reason: 'activate' },
    { kind: 'acquire', reason: 'refresh' },
    { kind: 'complete', receiptId: 'private-receipt', materialGeneration: 1 },
    {
      kind: 'observe',
      receiptId: 'private-receipt',
      materialGeneration: 1,
      observation: { source: 'native-read', state: 'unknown', windows: [] },
    },
  ])(
    'authenticates the exact pending $kind request without a native acknowledgement',
    async (fields) => {
      const f = await fixture();
      expect(f.environmentPackage.schemaVersion).toBe(1);
      expect(f.environmentPackage.llm.mode).toBe('harness');
      expect(f.environmentPackage.credentials.declarations).toContainEqual(
        expect.objectContaining({
          visibility: 'runtime-token',
          consumer: 'codex-login',
        })
      );
      expect(
        readTestEvidence(f.coreDb, (sqlite) =>
          requireHarnessLoginBinding(f.coreDb, f.context, f.now(), { sqlite })
        )
      ).toBe(f.integrationRef);
      expect(
        (
          await f.gateway.authenticatePackageToken(`Bearer ${f.registration.token}`, {
            tokenFamily: 'worker-control',
          })
        ).snapshotId
      ).toBe(f.environmentPackage.snapshotId);
      const authenticated = await authenticateHarnessLoginRequest({
        coreDb: f.coreDb,
        gateway: f.gateway,
        physical: f.physical,
        request: f.request(fields),
        now: f.now,
      });
      expect(authenticated.environmentPackage).toEqual(f.environmentPackage);
      expect(authenticated.context).toEqual(f.context);
      expect(authenticated.request).toEqual({ ...f.lineage, ...fields });
      await Promise.resolve();
      await expect(authenticated.recheck()).resolves.toBeUndefined();
      expect(listVaultUseRecords(f.coreDb)).toEqual([]);
      expect(listVaultUseRecords(f.workspaceDb)).toEqual([]);
      expect(listVaultInjectionReceipts(f.coreDb)).toEqual([]);
      expect(f.noMaterialEffects()).toBe(true);
    }
  );

  it.each(['missing', 'malformed', 'unknown', 'inference', 'capability'] as const)(
    'refuses the %s token before authenticating Login lineage',
    async (kind) => {
      const f = await fixture();
      const authorization =
        kind === 'missing'
          ? null
          : kind === 'malformed'
            ? 'Bearer malformed'
            : `Bearer ${
                kind === 'inference'
                  ? f.registration.workerInferenceToken
                  : kind === 'capability'
                    ? f.registration.workerCapabilityToken
                    : randomBytes(32).toString('base64url')
              }`;
      await expect(
        authenticateHarnessLoginRequest({
          coreDb: f.coreDb,
          gateway: f.gateway,
          physical: f.physical,
          request: f.request({ kind: 'acquire', reason: 'activate' }, authorization),
          now: f.now,
        })
      ).rejects.toThrow();
      expect(f.noMaterialEffects()).toBe(true);
    }
  );

  it.each([
    'workspaceId',
    'threadId',
    'turnId',
    'launchId',
    'packageSnapshotId',
    'harnessHandleId',
    'leaseId',
    'turnSequence',
  ] as const)(
    'refuses a request with foreign %s despite its valid worker-control token',
    async (field) => {
      const f = await fixture();
      const foreign = {
        workspaceId: allocateEntityId('ws'),
        threadId: allocateEntityId('th'),
        turnId: allocateEntityId('tu'),
        launchId: allocateEntityId('launch'),
        packageSnapshotId: `aepsnap_foreign_${randomUUID()}`,
        harnessHandleId: `foreign-binding:${randomUUID()}`,
        leaseId: allocateEntityId('attempt'),
        turnSequence: f.lineage.turnSequence + 1,
      };
      await expect(
        authenticateHarnessLoginRequest({
          coreDb: f.coreDb,
          gateway: f.gateway,
          physical: f.physical,
          request: f.request({ kind: 'acquire', reason: 'activate', [field]: foreign[field] }),
          now: f.now,
        })
      ).rejects.toThrow();
      expect(f.noMaterialEffects()).toBe(true);
    }
  );

  it.each(['runtimeTargetId', 'physicalEpoch', 'connectionGeneration'] as const)(
    'refuses a trusted physical %s that disagrees with the canonical native binding',
    async (field) => {
      const f = await fixture();
      await expect(
        authenticateHarnessLoginRequest({
          coreDb: f.coreDb,
          gateway: f.gateway,
          physical: {
            ...f.physical,
            [field]:
              field === 'connectionGeneration'
                ? f.physical.connectionGeneration + 1
                : field === 'physicalEpoch'
                  ? 'f'.repeat(64)
                  : 'foreign-target',
          },
          request: f.request({ kind: 'acquire', reason: 'activate' }),
          now: f.now,
        })
      ).rejects.toThrow();
      expect(f.noMaterialEffects()).toBe(true);
    }
  );

  it.each([
    'referenceId',
    'grantId',
    'vaultGrantId',
    'accountId',
    'now',
    'observedAt',
    'runtimeTargetId',
    'physicalEpoch',
    'connectionGeneration',
  ])('refuses worker-selected %s rather than treating it as authority', async (field) => {
    const f = await fixture();
    const selectors: Record<string, unknown> = {
      referenceId: f.referenceId,
      grantId: f.grantId,
      vaultGrantId: f.grantId,
      accountId: 'synthetic-account',
      now: timestamp,
      observedAt: timestamp,
      runtimeTargetId: f.target.targetId,
      physicalEpoch: f.physical.physicalEpoch,
      connectionGeneration: f.physical.connectionGeneration,
    };
    await expect(
      authenticateHarnessLoginRequest({
        coreDb: f.coreDb,
        gateway: f.gateway,
        physical: f.physical,
        request: f.request({ kind: 'acquire', reason: 'activate', [field]: selectors[field] }),
        now: f.now,
      })
    ).rejects.toThrow();
    expect(f.noMaterialEffects()).toBe(true);
  });

  it.each([
    { kind: 'acquire', reason: 'select' },
    { kind: 'complete', receiptId: '', materialGeneration: 1 },
    { kind: 'complete', receiptId: 'private-receipt', materialGeneration: 0 },
    {
      kind: 'complete',
      receiptId: 'private-receipt',
      materialGeneration: 1,
      referenceId: 'untrusted-selector',
    },
    {
      kind: 'observe',
      receiptId: 'private-receipt',
      materialGeneration: 1,
      observation: { source: 'notification', state: 'unknown', windows: [] },
    },
    {
      kind: 'observe',
      receiptId: 'private-receipt',
      materialGeneration: 1,
      accountId: 'untrusted-selector',
      observation: { source: 'native-read', state: 'unknown', windows: [] },
    },
    {
      kind: 'observe',
      receiptId: 'private-receipt',
      materialGeneration: 1,
      observation: { source: 'native-read', state: 'unknown', windows: [], observedAt: timestamp },
    },
  ])('refuses malformed closed $kind facts', async (fields) => {
    const f = await fixture();
    await expect(
      authenticateHarnessLoginRequest({
        coreDb: f.coreDb,
        gateway: f.gateway,
        physical: f.physical,
        request: f.request(fields),
        now: f.now,
      })
    ).rejects.toThrow();
    expect(f.noMaterialEffects()).toBe(true);
  });

  it('refuses an actual owner-produced gateway AEP without promoting it to Login eligibility', async () => {
    const f = await fixture('gateway');
    expect(f.environmentPackage.schemaVersion).toBe(1);
    expect(f.environmentPackage.llm.mode).toBe('gateway');
    expect(f.environmentPackage.credentials.declarations).toEqual([]);
    expect(
      readTestEvidence(f.coreDb, (sqlite) =>
        requireHarnessLoginBinding(f.coreDb, f.context, f.now(), { sqlite })
      )
    ).toBe(f.integrationRef);
    await expect(
      authenticateHarnessLoginRequest({
        coreDb: f.coreDb,
        gateway: f.gateway,
        physical: f.physical,
        request: f.request({ kind: 'acquire', reason: 'activate' }),
        now: f.now,
      })
    ).rejects.toThrow();
    expect(f.noMaterialEffects()).toBe(true);
  });

  it('requires the immutable retained package even when the gateway still authenticates its token', async () => {
    const f = await fixture();
    f.removeSnapshot();
    expect(
      (await f.gateway.authenticatePackageToken(`Bearer ${f.registration.token}`)).snapshotId
    ).toBe(f.environmentPackage.snapshotId);
    await expect(
      authenticateHarnessLoginRequest({
        coreDb: f.coreDb,
        gateway: f.gateway,
        physical: f.physical,
        request: f.request({ kind: 'acquire', reason: 'activate' }),
        now: f.now,
      })
    ).rejects.toThrow();
    expect(f.noMaterialEffects()).toBe(true);
  });

  // Worker Control Protocol / typed control-envelope ceiling is inclusive and counts UTF-8 bytes.
  it.each(['at-limit', 'over-limit'] as const)(
    'enforces the existing 64 KiB body bound %s',
    async (size) => {
      const f = await fixture();
      expect(
        readTestEvidence(f.coreDb, (sqlite) =>
          requireHarnessLoginBinding(f.coreDb, f.context, f.now(), { sqlite })
        )
      ).toBe(f.integrationRef);
      expect(
        (await f.gateway.authenticatePackageToken(`Bearer ${f.registration.token}`)).snapshotId
      ).toBe(f.environmentPackage.snapshotId);
      await f.physical.assertCurrent();
      const fields = { kind: 'complete', receiptId: '\u00e9'.repeat(256), materialGeneration: 1 };
      const encoded = Buffer.from(JSON.stringify({ ...f.lineage, ...fields }), 'utf8');
      const limit = 64 * 1024;
      const exact = Buffer.concat([encoded, Buffer.alloc(limit - encoded.byteLength, 0x20)]);
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(exact);
          if (size === 'over-limit') controller.enqueue(Buffer.from(' '));
          else controller.close();
        },
        cancel() {
          cancelled = true;
        },
      });
      const request = new Request(f.request(fields), { body, duplex: 'half' });
      const work = authenticateHarnessLoginRequest({
        coreDb: f.coreDb,
        gateway: f.gateway,
        physical: f.physical,
        request,
        now: f.now,
      });
      if (size === 'at-limit') {
        const authenticated = await work;
        expect(authenticated.context).toEqual(f.context);
        expect(authenticated.request).toEqual({ ...f.lineage, ...fields });
      } else {
        await expect(work).rejects.toThrow();
        expect(cancelled).toBe(true);
      }
      expect(f.noMaterialEffects()).toBe(true);
    }
  );

  it.each(['JSON', 'UTF-8'] as const)(
    'refuses malformed %s without changing lifecycle state',
    async (encoding) => {
      const f = await fixture();
      expect(
        readTestEvidence(f.coreDb, (sqlite) =>
          requireHarnessLoginBinding(f.coreDb, f.context, f.now(), { sqlite })
        )
      ).toBe(f.integrationRef);
      expect(
        (await f.gateway.authenticatePackageToken(`Bearer ${f.registration.token}`)).snapshotId
      ).toBe(f.environmentPackage.snapshotId);
      await f.physical.assertCurrent();
      const fields = { kind: 'complete', receiptId: 'decode-marker', materialGeneration: 1 };
      const valid = Buffer.from(JSON.stringify({ ...f.lineage, ...fields }), 'utf8');
      const marker = Buffer.from(fields.receiptId);
      const offset = valid.indexOf(marker);
      // Invalid UTF-8 inside an otherwise valid JSON string would be accepted by lossy decoding.
      const malformed =
        encoding === 'JSON'
          ? valid.subarray(0, valid.byteLength - 1)
          : Buffer.concat([
              valid.subarray(0, offset),
              Buffer.from([0xc3, 0x28]),
              valid.subarray(offset + marker.byteLength),
            ]);
      const request = new Request(f.request(fields), { body: new Uint8Array(malformed) });
      await expect(
        authenticateHarnessLoginRequest({
          coreDb: f.coreDb,
          gateway: f.gateway,
          physical: f.physical,
          request,
          now: f.now,
        })
      ).rejects.toThrow();
      expect(f.noMaterialEffects()).toBe(true);
    }
  );

  it('cancels an actually held body read when its request signal aborts', async () => {
    const f = await fixture();
    expect(
      readTestEvidence(f.coreDb, (sqlite) =>
        requireHarnessLoginBinding(f.coreDb, f.context, f.now(), { sqlite })
      )
    ).toBe(f.integrationRef);
    expect(
      (await f.gateway.authenticatePackageToken(`Bearer ${f.registration.token}`)).snapshotId
    ).toBe(f.environmentPackage.snapshotId);
    await f.physical.assertCurrent();
    const reading = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        start(value) {
          controller = value;
        },
        pull() {
          reading.resolve();
          return held.promise;
        },
        cancel() {
          cancelled = true;
          held.resolve();
        },
      },
      { highWaterMark: 0 }
    );
    const abort = new AbortController();
    const request = new Request(f.request({ kind: 'acquire', reason: 'activate' }), {
      body,
      duplex: 'half',
      signal: abort.signal,
    });
    const work = authenticateHarnessLoginRequest({
      coreDb: f.coreDb,
      gateway: f.gateway,
      physical: f.physical,
      request,
      now: f.now,
    });
    try {
      // Zero prefetch means this observation comes from the actual consumer's pending read.
      await reading.promise;
      abort.abort();
      await expect(work).rejects.toThrow();
      expect(cancelled).toBe(true);
      expect(f.noMaterialEffects()).toBe(true);
    } finally {
      controller.error(new Error('Auth fixture body released.'));
      held.resolve();
      await work.catch(() => undefined);
    }
  });

  // Physical files, AEP and Core lineage remain available; the canonical Workspace row is authority.
  it.each(['entry', 'recheck'] as const)(
    'refuses %s after canonical Workspace authority becomes invalid',
    async (stage) => {
      const f = await fixture();
      const workspaceId = f.context.workspaceId;
      const scope = nativeProductScope(f.coreDb.dataRoot, { kind: 'workspace', workspaceId });
      let reader = openControlStoreProductReadHandle(scope.path, scope.owner);
      try {
        const original = reader.get('workspace', workspaceId);
        if (!original) throw new Error('Workspace fault requires the original canonical row.');
        expect(original.record.id).toBe(workspaceId);
        const authenticated =
          stage === 'recheck'
            ? await authenticateHarnessLoginRequest({
                coreDb: f.coreDb,
                gateway: f.gateway,
                physical: f.physical,
                request: f.request({ kind: 'acquire', reason: 'activate' }),
                now: f.now,
              })
            : undefined;
        // Stop the actual writer before the shared physical-corruption fixture changes its row.
        reader.close();
        await shutdownControlStoreWorkerClient();
        // Rebind the existing admitted NanoHost owner of this root to the restarted writer, so the positive
        // controls and the Login check below reach the canonical Workspace row, not a closed owner.
        f.rebindNativeOwner((await reopenAdmittedTestNanoHost(f.coreDb)).value.owner);
        reader = openControlStoreProductReadHandle(scope.path, scope.owner);
        try {
          // Satisfy SQL's positive-revision constraint while violating the canonical safe integer.
          setTestWorkspaceRevision(f.coreDb.dataRoot, workspaceId, Number.MAX_SAFE_INTEGER + 1);
          expect(() => reader.get('workspace', workspaceId)).toThrow();
          expect(
            (await f.gateway.authenticatePackageToken(`Bearer ${f.registration.token}`)).snapshotId
          ).toBe(f.environmentPackage.snapshotId);
          expect(
            readTestEvidence(f.coreDb, (sqlite) =>
              requireHarnessLoginBinding(f.coreDb, f.context, f.now(), { sqlite })
            )
          ).toBe(f.integrationRef);
          await f.physical.assertCurrent();
          if (stage === 'entry') {
            const refused = await authenticateHarnessLoginRequest({
              coreDb: f.coreDb,
              gateway: f.gateway,
              physical: f.physical,
              request: f.request({ kind: 'acquire', reason: 'activate' }),
              now: f.now,
            }).then(
              () => false,
              () => true
            );
            expect(refused).toBe(true);
          } else {
            await expect(authenticated!.recheck()).rejects.toThrow();
          }
        } finally {
          setTestWorkspaceRevision(f.coreDb.dataRoot, workspaceId, original.revision);
        }
        expect(f.noMaterialEffects()).toBe(true);
      } finally {
        reader.close();
      }
    }
  );

  it.each(['token', 'physical', 'generation', 'binding', 'deadline', 'package'] as const)(
    'rechecks current %s authority after an await',
    async (changed) => {
      const f = await fixture();
      const authenticated = await authenticateHarnessLoginRequest({
        coreDb: f.coreDb,
        gateway: f.gateway,
        physical: f.physical,
        request: f.request({ kind: 'acquire', reason: 'activate' }),
        now: f.now,
      });
      await Promise.resolve();
      if (changed === 'token') f.gateway.unregisterSession(f.environmentPackage.snapshotId);
      else if (changed === 'physical') f.authority.fenceAuthoritative(f.target.identityId);
      else if (changed === 'generation') {
        const result = await transitionAdmittedNanoHostRuntimeTarget(f.nativeStorage, {
          kind: 'allocate',
          targetId: f.target.targetId,
          identityId: f.target.identityId,
          deploymentId: f.target.deploymentId,
          observedAt: timestamp,
        });
        if (result.state !== 'ready')
          throw new Error(`Fixture generation change: ${result.reason}`);
      } else if (changed === 'binding')
        await fenceNanoHostSandboxRuntime(f.nativeStorage.owner, {
          sandboxBindingRef: f.sandboxBindingRef,
          timestamp,
        });
      else if (changed === 'package') f.removeSnapshot();
      else f.expire();
      await expect(authenticated.recheck()).rejects.toThrow();
      expect(listVaultUseRecords(f.coreDb)).toEqual([]);
      expect(listVaultUseRecords(f.workspaceDb)).toEqual([]);
      expect(listVaultInjectionReceipts(f.coreDb)).toEqual([]);
      expect(f.noMaterialEffects()).toBe(true);
    }
  );
});

describe('inert initial private Login exchange through the concrete backend session', () => {
  it.each(['product-feature-propagation', 'product-login-alternate-composition'] as const)(
    'joins authenticated acquire and complete without completing startup (%s)',
    { timeout: 70_000 },
    async (ending) => {
      const dataRoot = mkdtempSync(join(tmpdir(), `openkit-login-exchange-${ending}-`));
      const coreDb = createTestCoreDb(dataRoot);
      const ownerUserId = ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: DEMO_WORKSPACE_ID });
      const interception = new PolicyInterception();
      const vault = createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(dataRoot, 'vault'),
      });
      vault.unlock({
        masterKey: Buffer.from(
          randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''),
          'hex'
        ),
      });
      const accountId = randomUUID();
      const refreshMaterials = [randomUUID(), randomUUID(), randomUUID()];
      const accessMaterials = refreshMaterials.map((_, generation) =>
        [
          Buffer.from('{}').toString('base64'),
          Buffer.from(
            JSON.stringify({
              generation,
              'https://api.openai.com/auth': { chatgpt_account_id: accountId },
            })
          ).toString('base64'),
          'synthetic-signature',
        ].join('.')
      );
      const startEntered = Promise.withResolvers<NanoHostHarnessCommand>();
      const stopStart = Promise.withResolvers<void>();
      const startDeliveryFailed = Promise.withResolvers<void>();
      let heldStart: NanoHostHarnessCommand | undefined;
      let startupSettled = false;
      let startup: Promise<void> | undefined;
      let native: Awaited<ReturnType<typeof createNativeTaskAdmissionFixture>> | undefined;
      let acceptStart: { mockRestore(): void } | undefined;
      let observeDeliveryFailure: { mockRestore(): void } | undefined;
      let client: ReturnType<typeof connect> | undefined;
      let stockPhysical: object | undefined;
      let refreshCalls = 0;
      const authority = createNanoHostTransportSessionAuthority();
      const connected = Promise.withResolvers<object>();
      let effectListener: ReturnType<typeof getRequestListener> | undefined;
      const server = createServer((request, response) => {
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
            postStockNanoHost(client, path, body),
        };
      };
      const readyStock = async (dispatch: NanoHostSessionDispatch) => {
        const owner = currentAdmittedTestNanoHostOwner(coreDb);
        const currentTarget = owner ? await owner.readRuntimeTarget('target_local') : undefined;
        const target =
          currentTarget?.state === 'ready' && currentTarget.value?.physicalEpoch
            ? currentTarget.value
            : await recordTestNativeRuntimeTarget(coreDb);
        if (!client) {
          server.listen(0, '127.0.0.1');
          await once(server, 'listening');
          const address = server.address();
          if (!address || typeof address === 'string')
            throw new Error('H2 fixture has no address.');
          client = connect(`http://127.0.0.1:${address.port}`);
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
        }
        const physical = await connected.promise;
        stockPhysical = physical;
        if (!dispatch.readiness) throw new Error('Actual dispatcher readiness is unavailable.');
        const nativeStorage = currentAdmittedTestNanoHostStorage(coreDb);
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
          {
            coreDb,
            targetId: target.targetId,
            deploymentId: target.deploymentId,
            identityId: target.identityId,
            ...(nativeStorage ? { nativeStorage } : {}),
          }
        );
        return { target, physical };
      };
      const handles: ReturnType<typeof createTestWorkspaceDb>[] = [];
      const userHandles: ReturnType<typeof createTestUserDb>[] = [];
      let alternateBootstrap:
        | { inputRefresh: string; outputRefresh: string; outputAccess: string }
        | undefined;
      const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        expect(request.url === 'https://auth.openai.com/oauth/token').toBe(true);
        expect(request.method).toBe('POST');
        const body = await request.text();
        const form = new URLSearchParams(body);
        expect(form.get('grant_type') === 'refresh_token').toBe(true);
        if (alternateBootstrap && form.get('refresh_token') === alternateBootstrap.inputRefresh) {
          const alternate = alternateBootstrap;
          alternateBootstrap = undefined;
          refreshCalls += 1;
          return Response.json({
            access_token: alternate.outputAccess,
            refresh_token: alternate.outputRefresh,
            expires_in: 3600,
          });
        }
        expect(form.get('refresh_token') === refreshMaterials[refreshCalls]).toBe(true);
        refreshCalls += 1;
        return Response.json({
          access_token: accessMaterials[refreshCalls],
          refresh_token: refreshMaterials[refreshCalls],
          expires_in: 3600,
        });
      });
      try {
        const repositoryWorkspaceDb = (workspaceId: string) => {
          const db = createTestWorkspaceDb(dataRoot, workspaceId);
          handles.push(db);
          return db;
        };
        const repositoryUserDb = (userId: string) => {
          const handle = createTestUserDb(dataRoot, userId);
          userHandles.push(handle);
          return handle.userDb;
        };
        const readThreadProof = (scope: { workspaceId: string; threadId: string }) => {
          const wsDb = openWorkspaceReleaseReadDb(dataRoot, scope.workspaceId);
          try {
            return readThreadResumeProof(wsDb, scope.workspaceId, scope.threadId);
          } finally {
            closeTestCoreDb(wsDb);
          }
        };
        const readOriginalLaunch = (scope: {
          workspaceId: string;
          threadId: string;
          turnId: string;
        }) => {
          const run = readPublishedTurnRun(workspaceDbPath(dataRoot, scope.workspaceId), scope);
          if (!run) throw new Error('Expected an original Worker T1.');
          return run.launch;
        };

        // Single RuntimeConfigManager for this Core opening (reloaded rather than replaced).
        const manager = createRuntimeConfigManager({ dataRoot });
        await manager.bindNativePolicyPublication(coreDb);
        const inflightCommands = new WeakMap();
        const operations = {
          coreDb,
          dataRoot,
          store,
          repositoryWorkspaceDb,
          repositoryUserDb,
          runtimeConfigManager: manager,
          policyInterception: interception,
          vaultUnlockState: vault,
          inflightCommands,
          pendingRequestServices: { coreDb, repositoryWorkspaceDb, inflightCommands },
        };
        const invoke = createOperationInvocation(operations);
        const entry = {
          kind: 'public' as const,
          actor: { kind: 'local' as const, userId: ownerUserId },
        };
        const login = await invoke(
          'vault.bootstrap-codex-auth',
          {
            authJsonBase64: Buffer.from(
              JSON.stringify({
                tokens: {
                  access_token: accessMaterials[0],
                  refresh_token: refreshMaterials[0],
                  account_id: accountId,
                },
              })
            ).toString('base64'),
          },
          entry
        );
        expect(refreshCalls).toBe(1);
        expect(getVaultReference(coreDb, login.referenceId)).toMatchObject({
          ownerScope: 'user',
          userId: ownerUserId,
          currentVersion: 1,
        });
        const consent = await store.createThread(DEMO_WORKSPACE_ID, 'Review private Login consent');
        const requested = await invoke(
          'vault.grant-request',
          {
            workspaceId: DEMO_WORKSPACE_ID,
            threadId: consent.id,
            requestId: randomUUID(),
            terms: {
              referenceId: login.referenceId,
              ownerScope: 'workspace',
              lifetime: 'workspace',
              injectionPath: 'runtime-token',
              expiresAt: '2099-01-01T00:00:00.000Z',
            },
          },
          entry
        );
        await invoke(
          'approval.respond',
          {
            workspaceId: DEMO_WORKSPACE_ID,
            threadId: requested.threadId,
            turnId: requested.raisingTurnId,
            approvalRequestId: requested.approvalRequestId,
            decision: 'granted',
            requestId: randomUUID(),
          },
          entry
        );
        const issued = await invoke(
          'vault.grant-issue',
          {
            workspaceId: DEMO_WORKSPACE_ID,
            threadId: requested.threadId,
            approvalRequestId: requested.approvalRequestId,
          },
          entry
        );
        expect(getVaultGrant(coreDb, issued.grantId)).toMatchObject({
          vaultReferenceId: login.referenceId,
          issuance: 'target',
          allowedInjectionPaths: ['runtime-token'],
          status: 'active',
        });
        const privateRoute = {
          providerProfileId: 'native-login-metadata',
          providerModel: 'gpt-5.1-codex',
        };
        const setup = createTestAgentSetup({
          requiredCapabilities: ['trusted-worker-inference-relay'],
          privateRoute,
          credentialDeclarations: [
            {
              id: 'reviewed-login',
              requirementId: 'reviewed-login',
              vaultGrantId: issued.grantId,
              visibility: 'runtime-token',
              consumer: 'codex-login',
            },
          ],
        });
        const providerRegistry = new ProviderRegistry([
          {
            id: privateRoute.providerProfileId,
            displayName: 'Module-only Codex model metadata',
            kind: 'oauth',
            vendor: 'openai-codex',
            models: [privateRoute.providerModel],
            modelMetadata: {
              [privateRoute.providerModel]: {
                limit: { context: 128_000, output: 16_000 },
                modalities: { input: ['text', 'image'], output: ['text'] },
                reasoning: true,
                tool_call: true,
              },
            },
          },
        ]);
        setup.logicalModels.allowed = resolveHarnessLogicalModelCatalog(
          createTestGatewayConfig({ privateRoute }),
          providerRegistry,
          setup.logicalModels.allowed.map((model) => model.id)
        );
        await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);

        const feature = 'worker.harness-login.v1';
        const authored = AuthoredAgentConfigSchema.parse({
          ...setup.manifest,
          requiredFeatures: [feature],
          sandbox: {
            ...setup.manifest.sandbox,
            credentialDeclarations: [
              {
                id: 'reviewed-login',
                requirementId: 'reviewed-login',
                purpose: 'Use the reviewed synthetic Codex Login.',
                required: true,
                visibility: 'runtime-token',
                consumer: 'codex-login',
              },
            ],
          },
        });
        const workspace = manager
          .current()
          .workspaceConfigs.find((record) => record.workspaceId === DEMO_WORKSPACE_ID);
        const provider = providerRegistry.get(privateRoute.providerProfileId);
        if (!workspace || !provider) throw new Error('Canonical cold-config inputs are absent.');
        const writeConfig = (path: string, value: unknown) => {
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, JSON.stringify(value));
        };
        writeConfig(join(dataRoot, 'config/agents/codex.agent.jsonc'), authored);
        writeConfig(join(dataRoot, 'config/providers/login.provider.jsonc'), {
          ...provider,
          schemaVersion: 1,
          extensions: {
            openkit: { subscriptionAccount: { accountSlotId: 'synthetic-unconfigured' } },
          },
        });
        writeConfig(
          join(dataRoot, 'config/gateway.jsonc'),
          createTestGatewayConfig({ privateRoute })
        );
        writeConfig(
          workspace.path,
          WorkspaceConfigSchema.parse({
            ...workspace.config,
            workspace: {
              ...workspace.config.workspace,
              agents: [
                {
                  agentId: authored.id,
                  credentialBindings: [
                    { requirementId: 'reviewed-login', vaultGrantId: issued.grantId },
                  ],
                },
              ],
            },
          })
        );
        const reloaded = await manager.reload({ mode: 'safe', dryRun: false });
        expect(reloaded.status).toBe('applied');
        const snapshot = manager.current();
        const manifest = snapshot.agentManifests.find((candidate) => candidate.id === authored.id);
        const workspaceConfig = snapshot.workspaceConfigs.find(
          (record) => record.workspaceId === DEMO_WORKSPACE_ID
        )?.config;
        if (!manifest || !workspaceConfig) throw new Error('Reloaded setup was not loaded.');
        expect(manifest.requiredFeatures).toEqual([feature]);

        await recordTestNativeRuntimeTarget(coreDb);
        const nativeStorage = currentAdmittedTestNanoHostStorage(coreDb);
        if (!nativeStorage) throw new Error('Missing admitted NanoHost storage.');
        const dispatch = createNanoHostSessionDispatch({
          coreDb,
          nativeStorage: { state: 'ready', value: nativeStorage },
          sessionAuthority: authority,
        });
        native = await createNativeTaskAdmissionFixture(coreDb, store, {
          readRuntimeConfig: () => manager.current(),
          vaultBackend: () => vault.backend(),
          policyInterception: () => interception,
          stockCreateTransport: stockTransport(dispatch),
          readIdlePeer: () => {
            if (!client || !stockPhysical) throw new Error('The stock physical peer is not ready.');
            const connectionId = authority.connectionId?.(stockPhysical);
            if (!connectionId) throw new Error('The stock physical peer lost its admission.');
            return { dispatch, client, connectionId };
          },
        });
        expect(native.sessionDispatch.bindHarnessLogin).toBe(dispatch.bindHarnessLogin);
        const runtime = native.runtime;
        const executor = native.executor;
        expect(executor).toBe(runtime.turnExecutor);
        expect(executor.executionBackend?.id).toBe('nanohost');
        const thread = await store.createThread(
          DEMO_WORKSPACE_ID,
          'Cold Login feature propagation'
        );
        const input = {
          workspaceId: DEMO_WORKSPACE_ID,
          threadId: thread.id,
          requestId: randomUUID(),
          input: 'Prepare the exact cold Login configuration',
          agentId: manifest.id,
        };
        const admissions: ReturnType<typeof createSchedulerAdmissionEntry>[] = [];
        const providerCredentialResolver = createVaultProviderCredentialResolver({
          coreDb,
          vaultBackend: () => vault.backend(),
        });
        const featureSupply = () => ({
          supportedRequiredFeatures: dispatch.supportsHarnessLogin?.() === true ? [feature] : [],
        });
        const start = () => {
          const supplied = {
            ...featureSupply(),
            coreDb,
            store,
            snapshot,
            turnExecutor: executor,
            providerCredentialResolver,
            workerPlacement: 'remote' as const,
            input,
            requestActor: entry.actor,
            triggerActor: { kind: 'user' as const, id: ownerUserId },
            onAdmissionCommitted: (record: ReturnType<typeof createSchedulerAdmissionEntry>) => {
              admissions.push(record);
            },
          };
          return runIdempotentCommand({
            store,
            inflightCommands,
            command: 'turn.start',
            requestId: input.requestId,
            scope: { workspaceId: input.workspaceId, threadId: input.threadId },
            input,
            responseKind: 'turn',
            execute: (commandReceipt) =>
              productOwners.startProductTurn({ ...supplied, commandReceipt }),
            replay: () => {
              throw new Error('The fresh Product Turn must not replay.');
            },
            responseId: (result) => result.turn.id,
          });
        };
        expect(dispatch.supportsHarnessLogin?.()).toBe(false);
        await expect(start()).rejects.toMatchObject({
          name: 'TurnStartValidationError',
          code: 'agent_not_ready',
          status: 409,
          message: expect.stringContaining(feature),
        });
        expect(admissions).toHaveLength(0);
        expect(store.listThreadTurns(input.workspaceId, input.threadId)).toHaveLength(0);
        expect(
          attemptActionOwners
            .listSchedulerAdmissionEntriesForWorkspace(coreDb, {
              workspaceId: input.workspaceId,
              statuses: ['queued', 'admitted', 'denied', 'cancelled', 'expired'],
            })
            .some((record) => record.requestId === input.requestId)
        ).toBe(false);
        expect(native.effects).toHaveLength(0);

        if (!dispatch.bindHarnessLogin) throw new Error('Actual private Login binder is absent.');
        dispatch.bindHarnessLogin(
          createHarnessLoginExchange({
            operations,
            gateway: native.workerControlGateway,
            runtime,
          })
        );
        expect(dispatch.supportsHarnessLogin?.()).toBe(true);
        const ready = resolveAgentSetup(manifest, {
          ...featureSupply(),
          gatewayConfig: snapshot.gatewayConfig,
          providerRegistry: snapshot.providerRegistry,
          workspaceId: input.workspaceId,
          workspaceConfig,
        });
        expect(ready.diagnostics).toEqual([]);
        expect(ready.setup?.manifest.sandbox?.credentialDeclarations).toEqual(
          setup.manifest.sandbox?.credentialDeclarations
        );

        let alternate:
          | {
              grantId: string;
              referenceId: string;
              authoredWorkspace: string;
              stockEntries: number;
              uses: ReturnType<typeof listVaultUseRecords>;
            }
          | undefined;
        if (ending === 'product-login-alternate-composition') {
          const alternateAccount = randomUUID();
          const alternateAccess = (generation: number) =>
            [
              Buffer.from('{}').toString('base64'),
              Buffer.from(
                JSON.stringify({
                  generation,
                  'https://api.openai.com/auth': { chatgpt_account_id: alternateAccount },
                })
              ).toString('base64'),
              'synthetic-signature',
            ].join('.');
          const alternateSeed = randomUUID();
          alternateBootstrap = {
            inputRefresh: alternateSeed,
            outputRefresh: randomUUID(),
            outputAccess: alternateAccess(1),
          };
          const secondLogin = await invoke(
            'vault.bootstrap-codex-auth',
            {
              authJsonBase64: Buffer.from(
                JSON.stringify({
                  tokens: {
                    access_token: alternateAccess(0),
                    refresh_token: alternateSeed,
                    account_id: alternateAccount,
                  },
                })
              ).toString('base64'),
            },
            entry
          );
          expect(refreshCalls).toBe(2);
          expect(secondLogin.referenceId === login.referenceId).toBe(false);
          expect(getVaultReference(coreDb, secondLogin.referenceId)).toMatchObject({
            ownerScope: 'user',
            userId: ownerUserId,
            currentVersion: 1,
            status: 'active',
          });
          const secondConsent = await store.createThread(
            DEMO_WORKSPACE_ID,
            'Review the alternate Login grant'
          );
          const secondRequest = await invoke(
            'vault.grant-request',
            {
              workspaceId: input.workspaceId,
              threadId: secondConsent.id,
              requestId: randomUUID(),
              terms: {
                referenceId: secondLogin.referenceId,
                ownerScope: 'workspace',
                lifetime: 'workspace',
                injectionPath: 'runtime-token',
                expiresAt: '2099-01-01T00:00:00.000Z',
              },
            },
            entry
          );
          await invoke(
            'approval.respond',
            {
              workspaceId: input.workspaceId,
              threadId: secondRequest.threadId,
              turnId: secondRequest.raisingTurnId,
              approvalRequestId: secondRequest.approvalRequestId,
              decision: 'granted',
              requestId: randomUUID(),
            },
            entry
          );
          const secondGrant = await invoke(
            'vault.grant-issue',
            {
              workspaceId: input.workspaceId,
              threadId: secondRequest.threadId,
              approvalRequestId: secondRequest.approvalRequestId,
            },
            entry
          );
          expect(getVaultGrant(coreDb, secondGrant.grantId)).toMatchObject({
            vaultReferenceId: secondLogin.referenceId,
            ownerScope: 'workspace',
            workspaceId: input.workspaceId,
            issuance: 'target',
            lifetime: 'workspace',
            targetAgentId: null,
            targetLaunchId: null,
            targetCapabilityId: null,
            allowedInjectionPaths: ['runtime-token'],
            approvalId: secondRequest.approvalRequestId,
            policyDecisionId: expect.any(String),
            status: 'active',
          });
          await invoke(
            'vault.grant-withdraw',
            { workspaceId: input.workspaceId, grantId: issued.grantId },
            entry
          );
          expect(getVaultGrant(coreDb, issued.grantId)?.status).toBe('revoked');
          expect(getVaultGrant(coreDb, secondGrant.grantId)?.status).toBe('active');
          expect(
            await readAdmittedResidentWorker(coreDb, {
              workspaceId: input.workspaceId,
              threadId: input.threadId,
            })
          ).toBeNull();
          expect(readThreadProof(input)).toBeNull();
          expect(listVaultInjectionReceipts(coreDb)).toEqual([]);
          alternate = {
            grantId: secondGrant.grantId,
            referenceId: secondLogin.referenceId,
            authoredWorkspace: readFileSync(workspace.path, 'utf8'),
            stockEntries: upstream.mock.calls.length,
            uses: listVaultUseRecords(repositoryWorkspaceDb(input.workspaceId)),
          };
        }

        const accept = runtime.acceptNanoHostHarnessCommand.bind(runtime);
        const failDelivery = runtime.failNanoHostHarnessDelivery.bind(runtime);
        observeDeliveryFailure = vi
          .spyOn(runtime, 'failNanoHostHarnessDelivery')
          .mockImplementation((...args) => {
            failDelivery(...args);
            if (
              heldStart?.harnessInstanceId === args[0].harnessInstanceId &&
              heldStart.operationId === args[0].operationId
            )
              startDeliveryFailed.resolve();
          });
        acceptStart = vi
          .spyOn(runtime, 'acceptNanoHostHarnessCommand')
          .mockImplementation(async (command) => {
            const wire = await accept(command);
            if (wire?.operation === 'turn.start' && wire.body.threadId === thread.id) {
              heldStart = wire;
              startEntered.resolve(wire);
              await stopStart.promise;
              throw new Error('Module peer did not complete the original pending startup.');
            }
            return wire;
          });
        await readyStock(dispatch);
        const product = start();
        startup = product
          .then(() => undefined)
          .finally(() => {
            startupSettled = true;
          });
        void startup.catch(() => undefined);
        const crossing = await Promise.race([
          startEntered.promise.then(() => ({ stage: 'pending-start' })),
          product.then(
            () => ({ stage: 'returned' }),
            (error: unknown) => ({
              stage: 'refused',
              code: error instanceof TurnStartValidationError ? error.code : null,
              requiredFeature: error instanceof Error && error.message.includes(feature),
              admissionPublished: admissions.length > 0,
              message: error instanceof Error ? error.message : String(error),
            })
          ),
        ]);
        expect(crossing).toEqual({ stage: 'pending-start' });
        const wire = heldStart;
        const admission = admissions[0];
        if (!wire || !admission) throw new Error('Actual Product admission or start is absent.');
        expect(admissions).toHaveLength(1);
        expect(admission).toMatchObject({
          backendId: 'nanohost',
          requestId: input.requestId,
          threadId: input.threadId,
          turnId: wire.body.turnId,
        });
        const attempt = requireSchedulerExecutionAttempt(coreDb, String(wire.body.leaseId));
        expect(attempt).toMatchObject({
          phase: 'open',
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          turnId: admission.turnId,
          launchId: wire.body.launchId,
          inputRef: wire.body.packageSnapshotId,
        });
        const db = repositoryWorkspaceDb(input.workspaceId);
        expect(
          requireResolvedAgentSetup(db, input.workspaceId, `ras_${admission.turnId}`)
        ).toMatchObject({
          turnId: admission.turnId,
          requestId: input.requestId,
          agentId: manifest.id,
          requiredFeatures: [feature],
        });
        const pkg = requireAgentEnvironmentPackageSnapshot(
          db,
          input.workspaceId,
          String(wire.body.packageSnapshotId)
        ).snapshot;
        const backendAnchor = await readAdmittedBackendSession(coreDb, attempt.attemptId);
        const incarnationId = backendAnchor?.originalPlacement?.incarnationId;
        if (!incarnationId) throw new Error('The held start lost its original Sandbox placement.');
        const harnessOperations = await readAdmittedNanoHostNamed(
          coreDb,
          'nanohost.absent-operations',
          [incarnationId]
        );
        expect(harnessOperations).toEqual([
          expect.objectContaining({ operationId: wire.operationId, operationState: 'dispatched' }),
        ]);
        if (alternate) {
          const declaration = {
            id: 'reviewed-login',
            requirementId: 'reviewed-login',
            visibility: 'runtime-token',
            consumer: 'codex-login',
            vaultGrantId: alternate.grantId,
          };
          expect(pkg).toMatchObject({
            schemaVersion: 1,
            scope: {
              workspaceId: input.workspaceId,
              threadId: input.threadId,
              turnId: admission.turnId,
              launchId: attempt.launchId,
            },
            llm: { mode: 'harness' },
          });
          expect(pkg.credentials.declarations).toEqual([declaration]);
          expect(pkg.vault.grants.map((grant) => [grant.id, grant.vaultRefId])).toEqual([
            [alternate.grantId, alternate.referenceId],
          ]);
          expect(pkg.vault.references.map((reference) => reference.id)).toEqual([
            alternate.referenceId,
          ]);
          expect(
            requireResolvedAgentSetup(db, input.workspaceId, `ras_${admission.turnId}`).setup
              .manifest.sandbox.credentialDeclarations
          ).toEqual([
            {
              requirementId: declaration.requirementId,
              visibility: declaration.visibility,
              consumer: declaration.consumer,
              vaultGrantId: declaration.vaultGrantId,
            },
          ]);
          expect(listVaultInjectionPlans(coreDb)).toEqual([
            expect.objectContaining({
              planId: `plan_${pkg.snapshotId}_${declaration.id}`,
              grantId: alternate.grantId,
              injectionVisibility: 'runtime-token',
            }),
          ]);
          expect(!startupSettled && runtime.isTurnExecutionActive(admission.turnId)).toBe(true);
          expect(readOriginalLaunch(pkg.scope)).toMatchObject({
            launchId: pkg.scope.launchId,
            packageSnapshotId: pkg.snapshotId,
          });
          const provenance = await readAdmittedNanoHostNamed(coreDb, 'nanohost.core-provenance', [
            attempt.attemptId,
            pkg.scope.launchId,
          ]);
          expect(provenance).toMatchObject({
            anchor: { attemptId: attempt.attemptId, launchId: pkg.scope.launchId },
            durableReservation: { attemptId: attempt.attemptId },
            attachment: {
              harnessInstanceId: wire.harnessInstanceId,
              workspaceId: input.workspaceId,
              threadId: input.threadId,
            },
          });
          const attachment = provenance.attachment;
          expect(attachment?.bindingCompatibilityKey).toBe(
            deriveNanoHostBindingCompatibilityKey({
              adapterId: pkg.agent.runtimeKind,
              adapterVersion: pkg.agent.runtimeVersion,
              harnessCompatibilityKey: attachment!.harnessCompatibilityKey,
              sessionCompatibilityKey: sessionCompatibilityKeyFromPackage(pkg),
              threadId: input.threadId,
            })
          );
          for (const referenceId of [login.referenceId, alternate.referenceId]) {
            expect(getVaultReference(coreDb, referenceId)?.currentVersion).toBe(1);
            expect(vault.backend().listReferences({ referenceId })[0]?.currentVersion).toBe(1);
          }
          expect(readFileSync(workspace.path, 'utf8') === alternate.authoredWorkspace).toBe(true);
          expect(upstream.mock.calls.length).toBe(alternate.stockEntries);
          expect(isDeepStrictEqual(listVaultUseRecords(db), alternate.uses)).toBe(true);
          expect(listVaultInjectionReceipts(coreDb)).toEqual([]);
          expect(
            (store.getThread(input.workspaceId, input.threadId) as Record<string, unknown>).login
          ).toBeUndefined();
          return;
        }
        expect(pkg).toMatchObject({
          schemaVersion: 1,
          scope: {
            workspaceId: input.workspaceId,
            threadId: input.threadId,
            turnId: admission.turnId,
            launchId: attempt.launchId,
          },
          llm: { mode: 'harness' },
          credentials: { declarations: setup.manifest.sandbox?.credentialDeclarations },
        });
        expect(!startupSettled && runtime.isTurnExecutionActive(admission.turnId)).toBe(true);
        expect(refreshCalls).toBe(1);
        expect(listVaultInjectionReceipts(coreDb)).toEqual([]);
      } finally {
        stopStart.resolve();
        if (heldStart && startup)
          await Promise.race([startDeliveryFailed.promise, startup.catch(() => undefined)]);
        await startup?.catch(() => undefined);
        await native?.restore().catch(() => undefined);
        acceptStart?.mockRestore();
        observeDeliveryFailure?.mockRestore();
        upstream.mockRestore();
        client?.destroy();
        await authority.closeAllPhysicalConnections();
        if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
        for (const db of handles) closeTestCoreDb(db);
        vault.lock();
        try {
          await disposeTestStore(dataRoot, coreDb);
        } finally {
          for (const handle of userHandles) handle.close();
        }
      }
    }
  );
});
