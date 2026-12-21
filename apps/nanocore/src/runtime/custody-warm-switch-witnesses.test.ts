// openkit-test-platform: posix
/**
 * Custody witnesses for mounted containment and participant switch under M7. An exposed Sandbox
 * is not reused, and the next credentialed run gets a fresh incarnation. A credential-free Sandbox
 * can stay warm, and a credential-free successor can take it by member handoff. A mismatched member
 * seal leaves that Sandbox warm. OpenShell native egress is create-time physical envelope, so a
 * change to it stops the resident Sandbox. A held member close drains that incarnation while the
 * acknowledgement is outstanding and Core refuses the late carriage. These witnesses drive real
 * native admission through the existing native task fixture; only placement effects are modeled.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceMcpServerCatalog } from '@openkit/config-schema';
import { deriveEntityId } from '@openkit/protocol';
import type { HostDesiredSet } from '@openkit/worker-protocol';
import { describe, expect, it, vi } from 'vitest';
import { currentSchedulerAdmissionWorkspaceAuthority } from '../auth/operation-authorizer.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
  type RuntimeConfigSnapshot,
} from '../config/runtime-config.js';
import { commandRequestExpiresAt, commandRequestKey, type FsStore } from '../lib/store.js';
import { TurnStartValidationError } from '../operation-error.js';
import { PolicyInterception } from '../policy/interception.js';
import { ProviderRegistry } from '../providers/registry.js';
import {
  type createSchedulerAdmissionEntry,
  requireSchedulerExecutionAttemptAdmissionContext,
} from '../scheduler-records.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { deadlineFromTimeoutMs, formatCloseOccurrenceKey } from '../storage/core-write-ports.js';
import { type CoreDb, openAdmittedWorkspaceReadDb } from '../storage/db.js';
import { ensureLayout } from '../storage/fs-layout.js';
import { requireNanoHostSnapshot } from '../storage/nanohost-observation.js';
import { readOriginalWorkerRetirementMemberClaim } from '../storage/nanohost-retirement-native.js';
import { getVaultGrant } from '../storage/vault-native-codecs.js';
import { readWorkspaceQueueInput } from '../storage/workspace-queue-inputs.js';
import {
  currentAdmittedTestNanoHostOwner,
  currentAdmittedTestNanoHostStorage,
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readTestEvidence,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  changeTestRetirementSelection,
  relinkTestCaptureSuccessor,
} from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { traceMainIo } from '../test-support/main-io-trace.js';
import {
  admitTestNativeEnvironment,
  transitionTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  buildStockInventory,
  completeStockInventoryObjects,
  nextStockExchangeSeq,
  postStockNanoHost,
  stockCreateReceipt,
  stockReleasedWriterInspection,
  withStockNanoHostStopPeer,
} from '../test-support/stock-nanohost-peer.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  disposeTestStore,
  recordTestExposedAttempt,
  recordTestWorkspaceMember,
} from '../test-support/store.js';
import {
  countHarnessHandles,
  readIdleRetirementObservation,
  readSandboxParticipantObservation,
  readSandboxRuntimeDrainState,
  withTestChargedParticipant,
  withTestSandboxRemovalRefusal,
} from '../test-support/u2-participant-observations.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createVaultGrant, revokeVaultGrant } from '../vault/vault-grants.js';
import { closeRevokedCredentialBindings } from '../vault/vault-operation-implementations.js';
import { createVaultReference } from '../vault/vault-references.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { createVaultInjectionPlan } from '../vault-injection-plans.js';
import {
  createVaultInjectionReceipt,
  getVaultInjectionReceipt,
  listVaultInjectionReceipts,
} from '../vault-injection-receipts.js';
import { getWorkspaceMember } from '../workspace-sharing.js';
import { createWorkspaceSharingOperationImplementations } from '../workspace-sharing-operations.js';
import {
  closeSchedulerExecutionAttemptWithoutEffects,
  listSchedulerExecutionAttemptsForTurn,
  requireSchedulerExecutionAttempt,
} from './execution-attempts.js';
import type { SchedulerRetirementSelection } from './execution-step-journal.js';
import { commandInputHash } from './idempotent-command.js';
import { readOriginalNanoHostEffectCensus } from './nanohost-create-journal.js';
import { nanoHostIncarnationIdFromBackendSessionId } from './nanohost-effect-identity.js';
import { NANO_HOST_HARNESS_RESULT_BUDGET_MS } from './nanohost-harness-records.js';
import type { HostStorageRunRequest } from './nanohost-object-exchange.js';
import type { NanoHostSessionEffectRequest } from './nanohost-session-dispatch.js';
import { WorkerControlGatewayError } from './worker-control-gateway.js';
import { WorkerGovernanceCapacityUnavailableError } from './worker-governance-backend.js';
import { markWorkerStorageAttachmentUnknown } from './worker-storage-bindings.js';
import { listWorkspaceReconciliationRecords } from './workspace-reconciliation-read.js';

/** Counts capture-gate runs on Main; the storage worker runs the gate for every NanoHost owner. */
const mainCaptureGate = vi.hoisted(() => vi.fn());
vi.mock('./workspace-reconciliation-records.js', async (load) => {
  const actual = await load<typeof import('./workspace-reconciliation-records.js')>();
  return {
    ...actual,
    verifyWorkspaceCaptureAtGateInDb: (
      ...args: Parameters<typeof actual.verifyWorkspaceCaptureAtGateInDb>
    ) => {
      mainCaptureGate();
      return actual.verifyWorkspaceCaptureAtGateInDb(...args);
    },
  };
});

vi.mock('better-sqlite3', async (load) => {
  const actual = await load<typeof import('better-sqlite3')>();
  const { traceMainDatabase } = await import('../test-support/main-io-trace.js');
  return { ...actual, default: traceMainDatabase(actual.default) };
});

const IMAGE = `sha256:${'a'.repeat(64)}`;
const A_MODEL = 'openai/gpt-5.2';
/** B's Core/Gateway permission: the Gateway serves B only this logical model. */
const B_MODEL = 'openai/gpt-5.4';
/** Mediated credential: a credential-helper declaration that the Core helper route serves. */
const HELPER = 'custody_helper';
/** OpenShell native egress is create-time physical envelope; only C changes it. */
const C_NATIVE_EGRESS = [
  {
    id: 'custody-c-packages',
    host: 'packages.example.com',
    port: 443,
    protocol: 'rest' as const,
    purpose: 'Read packages for participant C only.',
    scope: 'session' as const,
    binaries: ['/usr/local/bin/node'],
    rules: [{ method: 'GET' as const, path: '/simple' }],
  },
];
const B_MCP: WorkspaceMcpServerCatalog = {
  schemaVersion: 1,
  servers: [
    {
      id: 'custody-b-echo',
      enabled: true,
      allowedTools: ['echo'],
      credentialBindings: [],
      pinnedSchemaSnapshotId: null,
      componentVersionDigest: `sha256:${'6'.repeat(64)}`,
      bindingRevision: 1,
      lineage: { pluginMemberKey: null, pluginVersionDigest: null },
      schemaPolicy: 'tracking',
      timeoutMs: 2_000,
      transport: { kind: 'http', endpoint: 'http://127.0.0.1:9/mcp' },
    },
  ],
};

/**
 * Stores synthetic helper material and creates a Workspace grant that authorizes it for every
 * fixture AgentSession of the Agent.
 */
async function createSharedHelperGrant(
  coreDb: CoreDb,
  dataRoot: string,
  label: string,
  expiresAt?: string
) {
  const referenceId = testEntityId('vault', `custody-${label}-helper`);
  const grantId = testEntityId('grant', `custody-${label}-helper`);
  const vault = createVaultUnlockState({
    backendKind: 'encrypted-file',
    storeDir: join(dataRoot, 'vault'),
  });
  vault.unlock({ masterKey: randomBytes(32) });
  vault.backend().store({
    referenceId,
    material: JSON.stringify({ username: 'synthetic', password: randomBytes(24).toString('hex') }),
    metadata: { ownerScope: 'workspace', workspaceId: DEMO_WORKSPACE_ID },
  });
  await createVaultReference(coreDb, {
    referenceId,
    ownerScope: 'workspace',
    workspaceId: DEMO_WORKSPACE_ID,
    displayName: 'Custody shared helper credential',
    secretKind: 'opaque',
    backendKind: 'encrypted-file',
    backendLocator: `encrypted-file://workspace/vault/${referenceId}`,
  });
  await createVaultGrant(coreDb, {
    grantId,
    vaultReferenceId: referenceId,
    ownerScope: 'workspace',
    workspaceId: DEMO_WORKSPACE_ID,
    lifetime: 'workspace',
    targetAgentId: 'agent_codex_host',
    allowedInjectionPaths: ['runtime-token'],
    ...(expiresAt ? { expiresAt } : {}),
  });
  return { grantId, vault };
}

/** Publishes the pending Turn and receipt that native admission joins. */
async function publishAdmission(
  store: FsStore,
  entry: ReturnType<typeof createSchedulerAdmissionEntry>
) {
  const dataRoot = store.getDataRoot();
  if (!dataRoot) throw new Error('Custody fixture has no Workspace input owner.');
  const turnInput = readWorkspaceQueueInput(dataRoot, entry, entry.inputRef)?.text;
  if (turnInput === undefined) throw new Error('Custody fixture has no original Workspace input.');
  const createdAt = new Date().toISOString();
  const actorId =
    entry.triggerActor.kind === 'user'
      ? entry.triggerActor.id
      : entry.triggerActor.responsibleUserId!;
  const scope = { workspaceId: entry.workspaceId, threadId: entry.threadId, actorId };
  await store.createTurn(
    entry.workspaceId,
    entry.threadId,
    turnInput,
    entry.triggerActor,
    undefined,
    {
      turnId: entry.turnId,
      status: 'pending',
      agentId: entry.requestedAgentId,
      executorKind: 'worker',
      triggerSource: { kind: 'user-input', summary: 'Custody witness input.' },
      commandReceipt: {
        key: commandRequestKey('turn.start', entry.requestId, scope),
        command: 'turn.start',
        requestId: entry.requestId,
        scope,
        inputHash: commandInputHash({ queueEntryId: entry.queueEntryId, turnInput }),
        responseKind: 'turn',
        createdAt,
        expiresAt: commandRequestExpiresAt(createdAt),
      },
    }
  );
}

/** Gateway model, MCP configuration, helper credential and native egress of one participant. */
interface Resources {
  readonly model: string;
  readonly mcp?: true;
  readonly helper?: true;
  readonly mounted?: 'a' | 'b';
  readonly nativeEgress?: true;
  readonly imageRef?: string;
}
/** A has the base Gateway model and no MCP server or credential. */
const A: Resources = { model: A_MODEL };
/** A_HELPER is A that also holds the shared helper grant. */
const A_HELPER: Resources = { model: A_MODEL, helper: true };
/**
 * Credential-free successor. A different Gateway model opens a new Session. MCP is Core-mediated.
 * Neither adds a credential declaration, so the physical envelope can take A's Sandbox by member handoff.
 */
const A_NEXT: Resources = { model: B_MODEL, mcp: true };
/** B changes only mediated policy: Gateway model, MCP configuration and helper credential. */
const B: Resources = { model: B_MODEL, mcp: true, helper: true };
/** C keeps B's mediated policy and changes OpenShell native egress, which is physical envelope. */
const C: Resources = { ...B, nativeEgress: true };

/** Creates one Workspace Thread whose runtime configuration changes between participants. */
async function createWarmSwitchFixture(
  label: string,
  options: {
    readonly mountedFiles?: true;
    readonly narrowMountedFile?: 'session' | 'agent';
    readonly helperGrantExpiresAt?: string;
  } = {}
) {
  const dataRoot = mkdtempSync(join(tmpdir(), `openkit-custody-${label}-`));
  ensureLayout(dataRoot);
  const coreDb = createTestCoreDb(dataRoot);
  await openAdmittedTestNanoHost(coreDb);
  const ownerUserId = ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot });
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: DEMO_WORKSPACE_ID, ownerUserId });
  const threadId = testEntityId('th', `${label}-thread`);
  await store.createThread(DEMO_WORKSPACE_ID, 'Custody warm switch witness', threadId);
  const { grantId: initialHelperGrantId, vault } = await createSharedHelperGrant(
    coreDb,
    dataRoot,
    label,
    options.helperGrantExpiresAt
  );
  let helperGrantId = initialHelperGrantId;
  let helperGrantOrdinal = 0;
  const mounted = new Map<'a' | 'b', { grantId: string; digest: string }>();
  if (options.mountedFiles) {
    for (const holder of ['a', 'b'] as const) {
      const referenceId = testEntityId('vault', `${label}-${holder}-mounted`);
      const grantId = testEntityId('grant', `${label}-${holder}-mounted`);
      const material = randomBytes(24).toString('hex');
      vault.backend().store({
        referenceId,
        material,
        metadata: { ownerScope: 'workspace', workspaceId: DEMO_WORKSPACE_ID },
      });
      await createVaultReference(coreDb, {
        referenceId,
        ownerScope: 'workspace',
        workspaceId: DEMO_WORKSPACE_ID,
        displayName: `Synthetic mounted credential ${holder}`,
        secretKind: 'opaque',
        backendKind: 'encrypted-file',
        backendLocator: `encrypted-file://workspace/vault/${referenceId}`,
      });
      await createVaultGrant(coreDb, {
        grantId,
        vaultReferenceId: referenceId,
        ownerScope: 'workspace',
        workspaceId: DEMO_WORKSPACE_ID,
        ...(holder === 'a' && options.narrowMountedFile === 'session'
          ? {
              lifetime: 'launch' as const,
              targetLaunchId: testEntityId('launch', `custody-${label}-a`),
            }
          : { lifetime: 'workspace' as const }),
        ...(holder === 'a' && options.narrowMountedFile === 'agent'
          ? { targetAgentId: 'agent_codex_host' }
          : {}),
        allowedInjectionPaths: ['runtime-file'],
      });
      mounted.set(holder, {
        grantId,
        digest: `sha256:${createHash('sha256').update(material).digest('hex')}`,
      });
    }
  }
  const base = loadRuntimeConfig(dataRoot);
  const snapshot = async (resources: Resources): Promise<RuntimeConfigSnapshot> => {
    const route = { providerProfileId: 'agent-openrouter', providerModel: resources.model };
    const manifest = createTestAgentSetup({
      ...(options.narrowMountedFile === 'agent' && resources.mounted === 'b'
        ? { agentId: 'agent_codex_successor' }
        : {}),
      imageRef: resources.imageRef ?? IMAGE,
      logicalModelId: resources.model,
      privateRoute: route,
      requiredCapabilities: ['trusted-worker-inference-relay'],
      ...(resources.nativeEgress ? { network: C_NATIVE_EGRESS } : {}),
      ...(resources.mcp ? { mcpIds: ['custody-b-echo'] } : {}),
      credentialDeclarations: [
        ...(resources.helper
          ? [
              {
                id: HELPER,
                requirementId: HELPER,
                vaultGrantId: helperGrantId,
                visibility: 'runtime-token' as const,
                consumer: 'credential-helper' as const,
                helper: { protocol: 'git' as const, scheme: 'https', host: 'custody.invalid' },
              },
            ]
          : []),
        ...(resources.mounted
          ? [
              {
                id: 'mounted',
                requirementId: 'mounted',
                vaultGrantId: mounted.get(resources.mounted)!.grantId,
                visibility: 'runtime-file' as const,
                targetPath: '/sandbox/custody-credential',
              },
            ]
          : []),
      ],
    }).manifest;
    await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
      admitTestNativeEnvironment({ sqlite }, manifest)
    );
    return createInMemoryRuntimeConfigSnapshot({
      ...base,
      openKitConfig: {
        ...base.openKitConfig,
        nanohost: { ...base.openKitConfig.nanohost, maxActiveTurnsPerSandbox: 1 },
      },
      agentManifests: [manifest],
      gatewayConfig: createTestGatewayConfig({
        logicalModelId: resources.model,
        privateRoute: route,
      }),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Custody witness',
          kind: 'local',
          models: [A_MODEL, B_MODEL],
        },
      ]),
      workspaceMcpServerCatalogs: resources.mcp
        ? [{ catalog: B_MCP, path: join(dataRoot, 'catalog.json'), workspaceId: DEMO_WORKSPACE_ID }]
        : [],
    });
  };
  let configuration = await snapshot(A);
  const interception = new PolicyInterception();
  const nativeOptions = {
    readRuntimeConfig: () => configuration,
    policyInterception: () => interception,
    vaultBackend: () => vault.backend(),
  };
  let native = await createNativeTaskAdmissionFixture(coreDb, store, nativeOptions);
  let ordinal = 0;
  const joins: Array<() => Promise<void>> = [];
  /** Publishes one admission so a refusal can be inspected even when admission does not start. */
  async function prepareAdmission(
    name: string,
    resources: Resources,
    otherThread = false,
    reuseLaunchId?: string,
    requesterUserId = ownerUserId
  ) {
    const admittedThreadId = otherThread
      ? (await store.createThread(DEMO_WORKSPACE_ID, `Separate custody Thread ${name}`)).id
      : threadId;
    configuration = await snapshot(resources);
    const index = ordinal++;
    const requestId = testEntityId('tu', `custody-${label}-request-${index}`).slice(3);
    const triggerActor = { kind: 'user' as const, id: requesterUserId };
    const entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue:custody-${label}-${index}`,
      requestId,
      requestedAgentId: configuration.agentManifests[0]!.id,
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: admittedThreadId,
      turnId: deriveEntityId('tu', [
        JSON.stringify(triggerActor),
        DEMO_WORKSPACE_ID,
        admittedThreadId,
        requestId,
        null,
      ]),
      text: `Participant ${name} writes its Turn output.`,
      triggerActor,
    });
    await publishAdmission(store, entry);
    const launchId = reuseLaunchId ?? testEntityId('launch', `custody-${label}-${name}`);
    return {
      entry,
      async run() {
        // Admission owns the first error; keep the fixture's parallel execution join observed.
        void native.executionFor(entry.turnId).execution.catch(() => undefined);
        const admitted = await native.admitTurn(entry, {
          attemptId: testEntityId('attempt', `custody-${label}-${name}`),
          launchId,
          candidateLaunchId: launchId,
        });
        joins.push(admitted.cleanup);
        const token = native.executionFor(entry.turnId).workerControlToken;
        if (!token) throw new Error(`Custody fixture has no route token for ${name}.`);
        return { ...admitted, entry, launchId, authorization: `Bearer ${token}` };
      },
    };
  }
  return {
    coreDb,
    prepareAdmission,
    get helperGrantId() {
      return helperGrantId;
    },
    async replaceHelperGrant(expiresAt: string) {
      helperGrantOrdinal += 1;
      const nextGrantId = testEntityId('grant', `custody-${label}-helper-${helperGrantOrdinal}`);
      const referenceId = testEntityId('vault', `custody-${label}-helper`);
      await createVaultGrant(coreDb, {
        grantId: nextGrantId,
        vaultReferenceId: referenceId,
        ownerScope: 'workspace',
        workspaceId: DEMO_WORKSPACE_ID,
        lifetime: 'workspace',
        targetAgentId: 'agent_codex_host',
        allowedInjectionPaths: ['runtime-token'],
        expiresAt,
      });
      helperGrantId = nextGrantId;
      return nextGrantId;
    },
    mounted,
    native,
    store,
    /** Admits the next sequential participant on the same Thread with the named resources. */
    async admit(name: string, resources: Resources, otherThread = false, reuseLaunchId?: string) {
      return (await prepareAdmission(name, resources, otherThread, reuseLaunchId)).run();
    },
    async incarnationOf(attemptId: string) {
      const backend = await requireNanoHostSnapshot(coreDb, 'nanohost.backend-session', {
        attemptId,
      });
      if (!backend) throw new Error(`Custody fixture has no backend session for ${attemptId}.`);
      return nanoHostIncarnationIdFromBackendSessionId(backend.backendSessionId);
    },
    effects(kind: string) {
      return native.effects.filter((effect) => effect.kind === kind);
    },
    participant(launchId: string) {
      return readSandboxParticipantObservation(coreDb).rows.find(
        (row) => row.launch_id === launchId
      );
    },
    /** Joins every admitted participant before the stores close. */
    /** Stops the live native generation and reopens a fresh executor over the same stores. */
    async restartNative() {
      await native.restore();
      native = await createNativeTaskAdmissionFixture(coreDb, store, nativeOptions);
      return native;
    },
    get nativeGeneration() {
      return native;
    },
    async dispose() {
      for (const join of joins.reverse()) await join();
      await native.restore();
      vault.lock();
      await shutdownControlStoreWorkerClient();
      await disposeTestStore(dataRoot, coreDb);
    },
  };
}

/** Shortest recorded long-timer delay; it exceeds every wait this fixture completes in real time. */
const LONG_TIMER_MS = 10_000;

/**
 * After a timed-out credentialed close, the incarnation is draining and A stays claimed on it.
 * No successor participant is admitted. A's Turn stays completed.
 */
function expectDrainedWithoutTurnover(
  fixture: Awaited<ReturnType<typeof createWarmSwitchFixture>>,
  a: { readonly launchId: string; readonly entry: { readonly turnId: string } },
  incarnation: string
) {
  expect(readSandboxRuntimeDrainState(fixture.coreDb, incarnation)).toBe('draining');
  expect(fixture.participant(a.launchId)).toMatchObject({
    sandbox_incarnation: incarnation,
    state: 'claimed',
  });
  expect(
    readSandboxParticipantObservation(fixture.coreDb)
      .rows.filter((row) => row.sandbox_incarnation === incarnation)
      .map((row) => row.launch_id)
  ).toEqual([a.launchId]);
  expect(fixture.store.getTurnById(a.entry.turnId).status).toBe('completed');
}

/** Reads what the shared route-token gate serves, or the refusal it raises. */
async function serve(
  fixture: Awaited<ReturnType<typeof createWarmSwitchFixture>>,
  authorization: string
) {
  try {
    return {
      pkg: await fixture.native.workerControlGateway.authenticatePackageToken(authorization),
    };
  } catch (refusal) {
    return { refusal };
  }
}

describe('Astra custody mounted-file regressions', () => {
  it('contains the original mounted Sandbox without a replacement file on that Sandbox (M7)', async () => {
    const f = await createWarmSwitchFixture('wf7-warm-withdraw-no-replacement', {
      mountedFiles: true,
    });
    try {
      const a = await f.admit('a', { ...A, mounted: 'a' });
      const incarnation = await f.incarnationOf(a.attempt.attemptId);
      await a.complete();
      const receiptA = listVaultInjectionReceipts(f.coreDb).find(
        (receipt) =>
          receipt.launchId === a.launchId &&
          receipt.exposureClass === 'guest-direct-bytes' &&
          receipt.grantId === f.mounted.get('a')!.grantId
      );
      expect(receiptA?.exposureEndedAt).toBeNull();
      const b = await f.admit('b', { ...B, mounted: 'b' });
      expect(await f.incarnationOf(b.attempt.attemptId)).not.toBe(incarnation);
      expect(f.effects('sandbox.delete').map((effect) => effect.input.incarnationId)).toEqual([
        incarnation,
      ]);
      expect(
        f.native.effects.some(
          (item) =>
            item.kind === 'reference.import' &&
            item.input.slot === 'runtime-credential-replace' &&
            item.input.incarnationId === incarnation &&
            item.input.sha256 === f.mounted.get('b')!.digest
        )
      ).toBe(false);
      expect(getVaultInjectionReceipt(f.coreDb, receiptA!.receiptId)?.exposureEndedAt).toBeNull();
    } finally {
      await f.dispose();
    }
  }, 60_000);

  it.each([
    ['same Thread', 'session'],
    ['same Thread', 'agent'],
    ['cross-Thread', 'session'],
  ] as const)(
    'physically contains a member-scoped mounted grant before the successor opens (%s, %s)',
    async (scope, narrowing) => {
      const f = await createWarmSwitchFixture('d2-narrow-mount', {
        mountedFiles: true,
        narrowMountedFile: narrowing,
      });
      try {
        const a = await f.admit('a', { ...A, mounted: 'a' });
        const original = await f.incarnationOf(a.attempt.attemptId);
        await a.complete();
        expect(getVaultGrant(f.coreDb, f.mounted.get('a')!.grantId)).toMatchObject({
          status: 'active',
          ...(narrowing === 'session'
            ? { targetLaunchId: a.launchId }
            : { targetAgentId: a.entry.requestedAgentId, lifetime: 'workspace' }),
        });
        let deletesAtOpen: unknown[] | undefined;
        const accept = f.native.runtime.acceptNanoHostHarnessCommand.bind(f.native.runtime);
        const observation = vi
          .spyOn(f.native.runtime, 'acceptNanoHostHarnessCommand')
          .mockImplementation(async (command) => {
            const wire = await accept(command);
            if (wire && command.operation === 'session.open')
              deletesAtOpen = f
                .effects('sandbox.delete')
                .map((effect) => effect.input.incarnationId);
            return wire;
          });
        try {
          const b = await f.admit('b', { ...A, mounted: 'b' }, scope === 'cross-Thread');
          expect(b.entry.threadId === a.entry.threadId).toBe(scope === 'same Thread');
          expect(b.launchId).not.toBe(a.launchId);
          if (narrowing === 'agent')
            expect(b.entry.requestedAgentId).not.toBe(a.entry.requestedAgentId);
          expect(deletesAtOpen).toEqual([original]);
          expect(await f.incarnationOf(b.attempt.attemptId)).not.toBe(original);
          expect(f.effects('sandbox.delete').map((effect) => effect.input.incarnationId)).toEqual([
            original,
          ]);
        } finally {
          observation.mockRestore();
        }
      } finally {
        await f.dispose();
      }
    },
    60_000
  );
});

/** Advances the admitted target and serves the original writer's detached state. */
async function observeNextEpoch(
  f: Awaited<ReturnType<typeof createWarmSwitchFixture>>,
  creatorAttemptId: string,
  inspect: (
    request: Parameters<typeof stockReleasedWriterInspection>[0],
    binding: Parameters<typeof stockReleasedWriterInspection>[1],
    storageRequest: HostStorageRunRequest
  ) => unknown = stockReleasedWriterInspection
) {
  const session = await requireNanoHostSnapshot(f.coreDb, 'nanohost.backend-session', {
    attemptId: creatorAttemptId,
  });
  const attachment = session?.originalPlacement?.attachment;
  if (attachment?.kind !== 'attached') throw new Error('Original Create lacks its writer pin.');
  const binding = await requireNanoHostSnapshot(f.coreDb, 'nanohost.storage-binding-by-ref', {
    storageRef: attachment.storageRef,
  });
  if (!binding) throw new Error('Original Create lacks its retained writer.');
  const original = (await requireNanoHostSnapshot(f.coreDb, 'nanohost.runtime-target', {
    targetId: 'target_local',
  }))!;
  const storage = currentAdmittedTestNanoHostStorage(f.coreDb);
  if (!storage?.v2) throw new Error('Admitted NanoHost storage cannot submit target close.');
  const closeIdentity = {
    originalOccurrenceKey: formatCloseOccurrenceKey({
      form: 'session-close',
      targetId: original.targetId,
      generation: original.connectionGeneration,
      id: randomUUID(),
    }),
    closedGeneration: original.connectionGeneration,
    observedAuthorityGeneration: null,
    entry: 'session-close' as const,
  };
  const closed = await storage.v2.submitTargetClose({
    targetId: original.targetId,
    closeIdentity,
    expectedTenure: null,
    deadline: deadlineFromTimeoutMs(5_000),
    liveControl: {},
  });
  if (!closed.ok) {
    throw new Error(`NanoHost fixture close failed: ${JSON.stringify(closed.outcome, null, 2)}`);
  }
  const next = await transitionTestNativeRuntimeTarget(f.coreDb, {
    kind: 'allocate',
    targetId: original.targetId,
    identityId: original.identityId,
    deploymentId: original.deploymentId,
    observedAt: new Date().toISOString(),
  });
  const physicalEpoch = testEntityId('hepoch', 'astra-epoch-successor');
  const successor = await transitionTestNativeRuntimeTarget(f.coreDb, {
    kind: 'ready',
    targetId: next.targetId,
    identityId: next.identityId,
    deploymentId: next.deploymentId,
    connectionGeneration: next.connectionGeneration,
    observedAt: new Date().toISOString(),
    physicalEpoch,
    ready: true,
    freshEmpty: true,
    predecessorFenced: true,
  });
  const inspections: NanoHostSessionEffectRequest['input'][] = [];
  const runStorageObject = f.native.sessionDispatch.objectExchange.runStorageObject.bind(
    f.native.sessionDispatch.objectExchange
  );
  const observed = vi
    .spyOn(f.native.sessionDispatch.objectExchange, 'runStorageObject')
    .mockImplementation(async (request) => {
      if (request.operation !== 'storage.inspect') return runStorageObject(request);
      const input = {
        storageRef: request.spec.storageRef,
        attachmentGeneration: request.spec.attachmentGeneration,
      };
      inspections.push(input);
      return inspect(
        { kind: 'storage.inspect', requestId: request.objectId, input },
        binding,
        request
      );
    });
  return {
    observer: { ...successor, physicalEpoch },
    inspections,
    originalWriter: {
      storageRef: attachment.storageRef,
      attachmentGeneration: attachment.attachmentGeneration,
    },
    restore: () => observed.mockRestore(),
  };
}

describe('Astra custody original retirement regressions', () => {
  it('contains the original resident when A Login receipt survives removal of its binding', async () => {
    const f = await createWarmSwitchFixture('astra-login-revocation');
    try {
      const a = await f.admit('a', A);
      const incarnation = await f.incarnationOf(a.attempt.attemptId);
      const grantId = f.helperGrantId;
      const plan = await createVaultInjectionPlan(f.coreDb, {
        planId: 'astra-original-login-injection',
        grantId,
        packageSnapshotId: a.pkg.snapshotId,
        injectionVisibility: 'runtime-token',
        backendCapabilityRequirement: 'runtime-token:codex-login',
        expirationBehavior: 'Original deadline.',
        revocationBehavior: 'Contain the original guest exposure.',
        redactionRule: 'Do not retain material.',
      });
      // Model the retained direct Login receipt at the cut before the Core custody release ACK.
      const receipt = await createVaultInjectionReceipt(f.coreDb, {
        receiptId: 'astra-original-login-receipt',
        grantId,
        planId: plan.planId,
        launchId: a.launchId,
        backendSummary: 'Synthetic acknowledged Login delivery.',
        injectedAt: new Date().toISOString(),
        exposureClass: 'guest-direct-bytes',
        revocationStatus: 'active',
      });
      await a.complete();
      // The delivery is modeled; the retained receipt still names the real original attempt.
      recordTestExposedAttempt(f.coreDb, receipt.receiptId, a.attempt.attemptId);
      const b = await f.admit('b', { ...B, helper: undefined });
      expect(await f.incarnationOf(b.attempt.attemptId)).toBe(incarnation);
      await b.complete();
      expect(f.participant(a.launchId)?.state).toBe('disposed');
      expect(
        (
          await requireNanoHostSnapshot(f.coreDb, 'nanohost.thread-handle', [
            { workspaceId: a.entry.workspaceId, threadId: a.entry.threadId },
          ])
        )?.launchId
      ).toBe(b.launchId);
      await revokeVaultGrant(f.coreDb, { grantId });
      expect(getVaultInjectionReceipt(f.coreDb, receipt.receiptId)).toMatchObject({
        exposureEndedAt: null,
        revocationStatus: 'stale-session',
      });
      await closeRevokedCredentialBindings(
        {
          coreDb: f.coreDb,
          store: f.store,
          turnExecutor: f.native.executor,
        },
        { grantId }
      );
      expect(
        f.effects('sandbox.delete').map((request) => request.input.incarnationId),
        'revocation returned success with the original guest exposure unresolved'
      ).toEqual([incarnation]);
      expect(readSandboxRuntimeDrainState(f.coreDb, incarnation)).toBeUndefined();
    } finally {
      await f.dispose();
    }
  }, 60_000);

  it('disposes the charged original member with prior-Epoch writer handback', async () => {
    const f = await createWarmSwitchFixture('astra-original-handback');
    try {
      const a = await f.admit('a', A);
      await a.complete();
      const incarnation = await f.incarnationOf(a.attempt.attemptId);
      const resident = await requireNanoHostSnapshot(f.coreDb, 'nanohost.resident-worker', [
        { workspaceId: a.entry.workspaceId, threadId: a.entry.threadId },
      ]);
      expect(resident).toMatchObject({ id: a.launchId, turnId: a.entry.turnId });
      const storageRef = resident!.retainedStorage!.storageRef;
      const read = () =>
        readIdleRetirementObservation(f.coreDb, a.launchId, incarnation, storageRef);
      const before = read();
      expect(before).toMatchObject({
        member: { state: 'claimed' },
        storage: { state: 'attached' },
      });
      expect(before.runtime).toBeDefined();
      const observation = await observeNextEpoch(f, a.attempt.attemptId, (request, binding) => {
        // An inspection reply supplies evidence; it does not commit any of the Native changes.
        expect(read()).toEqual(beforeInspection);
        return stockReleasedWriterInspection(request, binding);
      });
      const beforeInspection = read();
      expect(beforeInspection).toMatchObject({
        member: { state: 'closing' },
        storage: { state: 'attached' },
      });
      expect(beforeInspection.runtime).toBeDefined();
      try {
        await f.admit('c', B, true);
        expect(observation.inspections).toEqual([observation.originalWriter]);
        expect(f.effects('sandbox.delete')).toEqual([]);
        const after = read();
        expect(after).toMatchObject({
          member: { state: 'disposed' },
          storage: { state: 'idle', currentSandboxBindingRef: null },
        });
        expect(after.runtime).toBeUndefined();
      } finally {
        observation.restore();
      }
    } finally {
      await f.dispose();
    }
  }, 60_000);

  it('R0-P12: a late Native retirement refusal rolls back member, writer and slot before retry', async () => {
    const f = await createWarmSwitchFixture('astra-atomic-retirement');
    try {
      const a = await f.admit('a', A);
      await a.complete();
      const incarnation = await f.incarnationOf(a.attempt.attemptId);
      const resident = await requireNanoHostSnapshot(f.coreDb, 'nanohost.resident-worker', [
        { workspaceId: a.entry.workspaceId, threadId: a.entry.threadId },
      ]);
      expect(resident).toMatchObject({ id: a.launchId, turnId: a.entry.turnId });
      const storageRef = resident!.retainedStorage!.storageRef;
      const read = () =>
        readIdleRetirementObservation(f.coreDb, a.launchId, incarnation, storageRef);
      const before = read();
      expect(before).toMatchObject({
        member: { state: 'claimed' },
        storage: { state: 'attached' },
      });
      expect(before.runtime).toBeDefined();
      const observation = await observeNextEpoch(f, a.attempt.attemptId);
      const beforeRetirement = read();
      expect(beforeRetirement).toMatchObject({
        member: { state: 'closing' },
        storage: { state: 'attached' },
      });
      expect(beforeRetirement.runtime).toBeDefined();
      try {
        const incoming = await f.prepareAdmission('next', B, true);
        const createsBefore = f.effects('sandbox.create').length;
        // Fail the slot removal, after the Native owner has tried to dispose the member and writer.
        await withTestSandboxRemovalRefusal(f.coreDb, incarnation, async () => {
          await expect(incoming.run()).rejects.toThrow();
          expect(observation.inspections).toEqual([observation.originalWriter]);
          expect(f.effects('sandbox.create')).toHaveLength(createsBefore);
          expect(read(), 'a final-write refusal must leave no partial Native retirement').toEqual(
            beforeRetirement
          );
        });
        // A Native write refusal terminates that Turn's preparation. Retry the original
        // retirement through a new Turn, without adopting or repeating the failed attempt.
        expect(f.store.getTurnById(incoming.entry.turnId).status).toBe('failed');
        const admitted = await f.admit('next-retry', B, true);
        expect(await f.incarnationOf(admitted.attempt.attemptId)).not.toBe(incarnation);
        expect(observation.inspections).toEqual([
          observation.originalWriter,
          observation.originalWriter,
        ]);
        expect(f.effects('sandbox.create')).toHaveLength(createsBefore + 1);
        expect(f.effects('sandbox.delete')).toEqual([]);
        const after = read();
        expect(after).toMatchObject({
          member: { state: 'disposed' },
          storage: { state: 'idle', currentSandboxBindingRef: null },
        });
        expect(after.runtime).toBeUndefined();
        await admitted.complete();
        expect(f.store.getTurnById(admitted.entry.turnId).status).toBe('completed');
      } finally {
        observation.restore();
      }
    } finally {
      await f.dispose();
    }
  }, 60_000);

  it.each(['matching retained targets', 'changed volumeRef', 'unknown extra target'] as const)(
    'R0-P7: inspects active and inactive retained targets after an image layout change (%s)',
    async (hostState) => {
      const f = await createWarmSwitchFixture('astra-inactive-targets');
      try {
        const a = await f.admit('a', A);
        await a.complete();
        const resident = await requireNanoHostSnapshot(f.coreDb, 'nanohost.resident-worker', [
          { workspaceId: a.entry.workspaceId, threadId: a.entry.threadId },
        ]);
        expect(resident).toMatchObject({ id: a.launchId, turnId: a.entry.turnId });
        const storageRef = resident!.retainedStorage!.storageRef;
        const readStorage = () =>
          requireNanoHostSnapshot(f.coreDb, 'nanohost.storage-binding-by-ref', { storageRef });
        const original = (await readStorage())!;
        const removedTarget = original.targets.find(({ target }) => target === '/sandbox')!;
        expect(removedTarget).toMatchObject({ active: true, initialized: true });
        const changedImage = `sha256:${'b'.repeat(64)}`;
        const runImageObject = f.native.sessionDispatch.objectExchange.runImageObject.bind(
          f.native.sessionDispatch.objectExchange
        );
        const startSandboxObject = f.native.sessionDispatch.objectExchange.startSandboxObject.bind(
          f.native.sessionDispatch.objectExchange
        );
        const image = vi
          .spyOn(f.native.sessionDispatch.objectExchange, 'runImageObject')
          .mockImplementation(async (request) => {
            const result = await runImageObject(request);
            if (
              request.operation !== 'image.inspect' ||
              request.spec.operation !== 'inspect' ||
              request.spec.imageDigest !== changedImage
            )
              return result;
            const facts = result as { storageLayout: { targets: Array<{ target: string }> } };
            return {
              ...facts,
              storageLayout: {
                ...facts.storageLayout,
                targets: [
                  ...facts.storageLayout.targets.filter(({ target }) => target !== '/sandbox'),
                  { target: '/data' },
                ],
              },
            };
          });
        const sandboxCreate = vi
          .spyOn(f.native.sessionDispatch.objectExchange, 'startSandboxObject')
          .mockImplementation(async (request) => {
            if (request.spec.imageDigest !== changedImage) return startSandboxObject(request);
            // Create mounts only the active targets, but the Host receipt covers all stored volumes.
            const storage = request.spec.storage;
            expect(storage.storageRef).toBe(storageRef);
            expect(storage.targets.some(({ target }) => target === removedTarget.target)).toBe(
              false
            );
            const result = await startSandboxObject({ ...request, consumeResult: undefined });
            const { receiptPhysicalEpoch } = result as { receiptPhysicalEpoch: string };
            const modified = stockCreateReceipt(
              {
                ...request.spec,
                storage: {
                  ...storage,
                  targets: [
                    ...storage.targets,
                    { target: removedTarget.target, volumeRef: removedTarget.volumeRef },
                  ],
                },
              },
              receiptPhysicalEpoch
            ).consumer;
            await request.consumeResult?.(modified);
            return modified;
          });
        const changed = await (async () => {
          try {
            const changed = await f.admit('changed', { ...A, imageRef: changedImage });
            await changed.complete();
            return changed;
          } finally {
            sandboxCreate.mockRestore();
            image.mockRestore();
          }
        })();
        const retained = (await readStorage())!;
        expect(retained.currentSandboxBindingRef).toBe(changed.attempt.bindingRef);
        expect(retained.attachmentGeneration).toBe(original.attachmentGeneration + 1);
        expect(retained.targets).toContainEqual({ ...removedTarget, active: false });
        expect(retained.targets).toContainEqual(
          expect.objectContaining({ target: '/data', active: true })
        );
        const incarnation = await f.incarnationOf(changed.attempt.attemptId);
        const observation = await observeNextEpoch(
          f,
          changed.attempt.attemptId,
          (request, binding) => {
            const reply = stockReleasedWriterInspection(request, binding);
            const targets = reply.targets.toReversed();
            if (hostState === 'changed volumeRef') {
              const inactive = targets.find(({ target }) => target === '/sandbox')!;
              inactive.volumeRef = `${inactive.volumeRef}-wrong`;
            } else if (hostState === 'unknown extra target') {
              targets.push({ target: '/foreign', volumeRef: 'foreign-volume', initialized: true });
            }
            return { ...reply, targets };
          }
        );
        try {
          const deletesBefore = f.effects('sandbox.delete').length;
          const createsBefore = f.effects('sandbox.create').length;
          const incoming = await f.prepareAdmission('next', A, true);
          const [result] = await Promise.allSettled([incoming.run()] as const);
          expect(observation.inspections).toEqual([observation.originalWriter]);
          expect(f.effects('sandbox.delete')).toHaveLength(deletesBefore);
          if (hostState === 'matching retained targets') {
            expect(result.status, 'the exact retained target set releases the writer').toBe(
              'fulfilled'
            );
            if (result.status === 'rejected') throw result.reason;
            const admitted = result.value;
            expect(await f.incarnationOf(admitted.attempt.attemptId)).not.toBe(incarnation);
            expect(f.effects('sandbox.create')).toHaveLength(createsBefore + 1);
            expect(await readStorage()).toMatchObject({ targets: retained.targets, state: 'idle' });
            await admitted.complete();
            expect(f.store.getTurnById(incoming.entry.turnId).status).toBe('completed');
          } else {
            expect(result.status).toBe('rejected');
            expect(f.store.getTurnById(incoming.entry.turnId).status).toBe('pending');
            expect(f.effects('sandbox.create')).toHaveLength(createsBefore);
            expect(await readStorage()).toEqual(retained);
          }
        } finally {
          observation.restore();
        }
      } finally {
        await f.dispose();
      }
    },
    60_000
  );

  // S5-EPOCH-G1 and S13: use authenticated HTTP/2, which commits the first write, not a dry poll.
  it.each(['current', 'stale writer', 'closed admission', 'revoked launch'] as const)(
    'R0-P13: dispatches the prior-Epoch writer read only while retirement authority is current (%s)',
    async (authority) => {
      const f = await createWarmSwitchFixture(`astra-writer-carriage-${authority}`);
      try {
        const original = await f.admit('a', A);
        await original.complete();
        const incarnation = await f.incarnationOf(original.attempt.attemptId);
        type Inspection = [
          Parameters<typeof stockReleasedWriterInspection>[0],
          Parameters<typeof stockReleasedWriterInspection>[1],
          HostStorageRunRequest,
        ];
        let sendInspection: (...args: Inspection) => Promise<unknown>;
        const observation = await observeNextEpoch(f, original.attempt.attemptId, (...args) =>
          sendInspection(...args)
        );
        try {
          const peerTarget = await transitionTestNativeRuntimeTarget(f.coreDb, {
            kind: 'allocate',
            targetId: observation.observer.targetId,
            identityId: observation.observer.identityId,
            deploymentId: observation.observer.deploymentId,
            observedAt: new Date().toISOString(),
          });
          const peerObserver = {
            ...peerTarget,
            physicalEpoch: observation.observer.physicalEpoch,
          };
          await withStockNanoHostStopPeer(f.coreDb, peerObserver, async (dispatch, host) => {
            const queued = Promise.withResolvers<Inspection>();
            const releaseAdmission = Promise.withResolvers<void>();
            const abort = new AbortController();
            sendInspection = async (request, binding, storageRequest) => {
              // Hold immediately before the object-exchange first write so the test can mutate
              // authority, then invoke the real objectExchange.runStorageObject admission check.
              queued.resolve([request, binding, storageRequest]);
              await releaseAdmission.promise;
              return dispatch.objectExchange.runStorageObject({
                ...storageRequest,
                signal: storageRequest.signal
                  ? AbortSignal.any([storageRequest.signal, abort.signal])
                  : abort.signal,
              });
            };
            const continuity = vi.spyOn(
              f.native.executor.executionBackend!,
              'prepareHarnessContinuity'
            );
            const creates = f.effects('sandbox.create').length;
            const requester =
              authority === 'revoked launch'
                ? testEntityId('usr', 'astra-writer-carriage-member')
                : undefined;
            if (requester) recordTestWorkspaceMember(f.coreDb, DEMO_WORKSPACE_ID, requester);
            const incoming = await f.prepareAdmission(
              'next',
              requester ? A : B,
              true,
              undefined,
              requester
            );
            const admission = incoming.run();
            void admission.catch(() => undefined);
            try {
              const [request, binding] = await Promise.race([
                queued.promise,
                admission.then(() => {
                  throw new Error('Turn started without the writer read.');
                }),
              ]);
              if (requester) {
                const attempts = listSchedulerExecutionAttemptsForTurn(f.coreDb, incoming.entry);
                expect(attempts).toMatchObject([
                  { phase: 'open', disposition: 'not_accepted', operationId: null },
                ]);
                const attemptId = attempts[0]!.attemptId;
                const saved = requireSchedulerExecutionAttemptAdmissionContext(f.coreDb, attemptId);
                expect(saved.workerStorageChoice).toBeNull();
                const launchAuthority = () =>
                  currentSchedulerAdmissionWorkspaceAuthority(
                    f.coreDb,
                    saved,
                    'runtime.launch',
                    true
                  );
                expect(launchAuthority()).toBe('member');
                const member = getWorkspaceMember(f.coreDb, saved.workspaceId, requester)!;
                const sharing = createWorkspaceSharingOperationImplementations({
                  coreDb: f.coreDb,
                  store: f.store,
                  inflightCommands: new WeakMap(),
                });
                const result = await sharing['workspace.leave'](
                  {
                    workspaceId: saved.workspaceId,
                    expectedRevision: member.revision,
                    requestId: randomUUID(),
                  },
                  {
                    kind: 'public',
                    actor: { kind: 'local', userId: requester },
                    actorRef: { kind: 'user', id: requester },
                    scope: { kind: 'workspace', workspaceId: saved.workspaceId },
                  }
                );
                expect(result.member.status).toBe('removed');
                expect(launchAuthority()).toBeNull();
                expect(requireSchedulerExecutionAttempt(f.coreDb, attemptId).phase).toBe('open');
                expect(readSandboxRuntimeDrainState(f.coreDb, incarnation)).toBeDefined();
              } else if (authority === 'closed admission') {
                // The admission had authority at enqueue, but cannot carry the read after closure.
                const attempts = listSchedulerExecutionAttemptsForTurn(f.coreDb, incoming.entry);
                expect(attempts).toMatchObject([
                  { phase: 'open', disposition: 'not_accepted', operationId: null },
                ]);
                const closed = await closeSchedulerExecutionAttemptWithoutEffects(f.coreDb, {
                  attemptId: attempts[0]!.attemptId,
                  noOutstandingEffects: true,
                  cause: 'fixture-closed-before-writer-delivery',
                });
                expect(closed.phase).toBe('closed');
                expect(readSandboxRuntimeDrainState(f.coreDb, incarnation)).toBeDefined();
              } else if (authority === 'stale writer') {
                // Invalidate the observed revision through the owner after enqueue, without
                // closing the authenticated Host connection or changing the physical Epoch.
                const owner = currentAdmittedTestNanoHostOwner(f.coreDb);
                if (!owner) throw new Error('Fixture has no Native storage owner.');
                const changed = await markWorkerStorageAttachmentUnknown(
                  f.coreDb,
                  {
                    storageRef: binding.storageRef,
                    attachmentGeneration: binding.attachmentGeneration,
                    expectedRevision: binding.revision,
                  },
                  owner.workerStorageBinding
                );
                expect(changed.state).toBe('unknown');
              }
              releaseAdmission.resolve();
              const exchangePath = '/api/nanohost/transport/objects/exchange';
              let seq =
                nextStockExchangeSeq(f.coreDb, {
                  targetId: peerObserver.targetId,
                  physicalEpoch: peerObserver.physicalEpoch,
                  connectionGeneration: peerObserver.connectionGeneration,
                }) - 1;
              const syncHost = async (
                appliedRevision: number,
                objects: Parameters<typeof buildStockInventory>[0]['objects']
              ) => {
                seq += 1;
                return postStockNanoHost(
                  host,
                  exchangePath,
                  buildStockInventory({
                    physicalEpoch: peerObserver.physicalEpoch,
                    connectionGeneration: peerObserver.connectionGeneration,
                    seq,
                    appliedRevision,
                    objects,
                  })
                );
              };
              if (authority === 'current') {
                let desired: HostDesiredSet | undefined;
                await vi.waitFor(async () => {
                  const reply = await syncHost(0, []);
                  expect(reply.status, reply.body).toBe(200);
                  const parsed = JSON.parse(reply.body) as HostDesiredSet;
                  expect(
                    parsed.objects.find(
                      (entry) => entry.id === request.requestId && entry.kind === 'storage'
                    )
                  ).toMatchObject({
                    id: request.requestId,
                    kind: 'storage',
                    want: 'run',
                    spec: {
                      operation: 'inspect',
                      ...observation.originalWriter,
                    },
                  });
                  desired = parsed;
                });
                const reported = await syncHost(
                  desired!.revision,
                  completeStockInventoryObjects(desired!, [
                    {
                      id: request.requestId!,
                      kind: 'storage',
                      phase: 'succeeded',
                      attempt: 1,
                      result: stockReleasedWriterInspection(request, binding),
                    },
                  ])
                );
                expect(reported.status, reported.body).toBe(200);
                const next = await admission;
                expect(await f.incarnationOf(next.attempt.attemptId)).not.toBe(incarnation);
                await next.complete();
                expect(f.store.getTurnById(incoming.entry.turnId).status).toBe('completed');
              } else {
                await expect(admission).rejects.toThrow();
                const sync1 = await syncHost(0, []);
                expect(sync1.status, sync1.body).toBe(200);
                const desired1 = JSON.parse(sync1.body) as HostDesiredSet;
                expect(
                  desired1.objects.find((entry) => entry.id === request.requestId),
                  `${authority} must not admit a writer command`
                ).toBeUndefined();
                const sync2 = await syncHost(
                  desired1.revision,
                  completeStockInventoryObjects(desired1, [])
                );
                expect(sync2.status, sync2.body).toBe(200);
                const desired2 = JSON.parse(sync2.body) as HostDesiredSet;
                expect(
                  desired2.objects.find((entry) => entry.id === request.requestId),
                  'the refused command cannot appear on a later exchange'
                ).toBeUndefined();
                const results = await Promise.allSettled(
                  continuity.mock.results.map(({ value }) => value)
                );
                expect(results).toContainEqual({
                  status: 'rejected',
                  reason: expect.any(WorkerGovernanceCapacityUnavailableError),
                });
                if (!requester) {
                  expect(f.store.getTurnById(incoming.entry.turnId).status).toBe(
                    authority === 'closed admission' ? 'failed' : 'pending'
                  );
                }
                expect(f.effects('sandbox.create')).toHaveLength(creates);
                expect(readSandboxRuntimeDrainState(f.coreDb, incarnation)).toBeDefined();
              }
              expect(observation.inspections).toEqual([observation.originalWriter]);
              expect(
                f.effects('sandbox.delete').map(({ input }) => input.incarnationId)
              ).not.toContain(incarnation);
            } finally {
              releaseAdmission.resolve();
              abort.abort();
              await admission.catch(() => undefined);
              continuity.mockRestore();
            }
          });
        } finally {
          observation.restore();
        }
      } finally {
        await f.dispose();
      }
    },
    60_000
  );

  it('reads B recovery effects under B and joins them to the exact retained A Create', async () => {
    const f = await createWarmSwitchFixture('astra-recovery-creator');
    try {
      const a = await f.admit('a', A);
      await a.complete();
      // B is credential-free and opens a new Session, so member handoff reuses A's Sandbox.
      const b = await f.admit('b', A_NEXT);
      expect(await f.incarnationOf(b.attempt.attemptId)).toBe(
        await f.incarnationOf(a.attempt.attemptId)
      );
      await b.complete();
      const attempt = requireSchedulerExecutionAttempt(f.coreDb, b.attempt.attemptId);
      const creator = requireSchedulerExecutionAttempt(f.coreDb, a.attempt.attemptId);
      const target = await requireNanoHostSnapshot(f.coreDb, 'nanohost.runtime-target', {
        targetId: 'target_local',
      });
      if (!target) throw new Error('Native warm switch has no admitted RuntimeTarget.');
      const current = requireSchedulerExecutionAttempt(f.coreDb, attempt.attemptId);
      const epoch = target.physicalEpoch;
      const proof =
        epoch === null
          ? null
          : await requireNanoHostSnapshot(f.coreDb, 'nanohost.core-workspace-create-proof', [
              current.workspaceId,
              current,
              target.targetId,
              epoch,
              'observe',
            ]);
      expect(proof?.subject.anchor.attemptId, 'B has no Create of its own').toBe(creator.attemptId);
      const member = await requireNanoHostSnapshot(f.coreDb, 'nanohost.backend-session', {
        attemptId: attempt.attemptId,
      });
      expect(
        member
          ? readTestEvidence(f.coreDb, (sqlite) =>
              readOriginalWorkerRetirementMemberClaim({ sqlite }, member)
            )?.participantId
          : undefined
      ).toBe(f.participant(b.launchId)?.participant_id);
      const db = openAdmittedWorkspaceReadDb(f.coreDb.dataRoot, b.entry.workspaceId);
      try {
        const census = readOriginalNanoHostEffectCensus(db, attempt, creator);
        expect(census?.create.requestId).toBe(f.effects('sandbox.create')[0]?.requestId);
        expect(
          census?.leaves.some((entry) => entry.original.carriage.operation === 'turn.start')
        ).toBe(true);
        expect(new Set(census?.leaves.map((entry) => entry.original.control.attemptId))).toEqual(
          new Set([attempt.attemptId])
        );
      } finally {
        closeTestCoreDb(db);
      }
    } finally {
      await f.dispose();
    }
  }, 60_000);

  it('uses A creator placement for prior-Epoch idle retirement after B warm reuse', async () => {
    const f = await createWarmSwitchFixture('astra-original-creator');
    try {
      const a = await f.admit('a', A);
      const incarnation = await f.incarnationOf(a.attempt.attemptId);
      await a.complete();
      // B is credential-free and opens a new Session, so member handoff reuses A's Sandbox.
      const b = await f.admit('b', A_NEXT);
      expect(await f.incarnationOf(b.attempt.attemptId)).toBe(incarnation);
      await b.complete();
      const observation = await observeNextEpoch(f, a.attempt.attemptId);
      try {
        const admitted = await f.admit('c', A_NEXT);
        expect(
          observation.inspections,
          'writer inspection uses the creator placement after warm reuse'
        ).toEqual([observation.originalWriter]);
        expect(f.effects('sandbox.delete')).toEqual([]);
        expect(await f.incarnationOf(admitted.attempt.attemptId)).not.toBe(incarnation);
      } finally {
        observation.restore();
      }
    } finally {
      await f.dispose();
    }
  }, 60_000);
});

describe('custody warm participant switch witnesses', () => {
  it.each(['same Thread', 'cross-Thread'] as const)(
    'refuses B when its grant is revoked during capture, stops A Sandbox, and keeps A Turn completed (%s)',
    async (scope) => {
      const fixture = await createWarmSwitchFixture(
        `l3-preseal-grant-lapse-${scope === 'same Thread' ? 'same' : 'cross'}`
      );
      let captureObligationObserved = false;
      let originalStateAtCapture: string | undefined;
      let grantRevoked = false;
      let captureObservation: ReturnType<typeof vi.spyOn> | undefined;
      try {
        const a = await fixture.admit('a', A);
        const incarnation = await fixture.incarnationOf(a.attempt.attemptId);
        await a.complete();
        const runTransferObject =
          fixture.native.sessionDispatch.objectExchange.runTransferObject.bind(
            fixture.native.sessionDispatch.objectExchange
          );
        captureObservation = vi
          .spyOn(fixture.native.sessionDispatch.objectExchange, 'runTransferObject')
          .mockImplementation(async (request) => {
            if (
              !grantRevoked &&
              request.operation === 'workspace.collect' &&
              request.spec.operation === 'collect' &&
              request.spec.mode === 'capture' &&
              request.spec.incarnationId === incarnation
            ) {
              const workspace = openAdmittedWorkspaceReadDb(
                fixture.coreDb.dataRoot,
                a.entry.workspaceId
              );
              try {
                captureObligationObserved = listWorkspaceReconciliationRecords(
                  workspace,
                  a.entry.workspaceId
                ).some(
                  (record) =>
                    record.id.startsWith('wrr_capture_') && record.stateAfter === 'requires-human'
                );
              } finally {
                closeTestCoreDb(workspace);
              }
              originalStateAtCapture = fixture.participant(a.launchId)?.state;
              await revokeVaultGrant(fixture.coreDb, { grantId: fixture.helperGrantId });
              grantRevoked = true;
            }
            return runTransferObject(request);
          });

        const successor = await fixture.admit('b', B, scope === 'cross-Thread').then(
          (value) => ({ value }),
          (error: unknown) => ({ error })
        );

        expect(captureObligationObserved).toBe(true);
        expect(grantRevoked).toBe(true);
        expect(
          originalStateAtCapture,
          'the Native member seal ran before the real Workspace capture obligation completed'
        ).toBe('claimed');
        if (!('error' in successor)) throw new Error('B joined after its grant was revoked.');
        expect(successor.error).toBeInstanceOf(TurnStartValidationError);
        expect(successor.error).toMatchObject({ message: 'Credential grant is inactive.' });
        expect(fixture.participant(a.launchId)).toMatchObject({
          sandbox_incarnation: incarnation,
          state: 'disposed',
        });
        expect(
          fixture.effects('sandbox.delete').map((effect) => effect.input.incarnationId)
        ).toEqual([incarnation]);
        expect(
          readSandboxParticipantObservation(fixture.coreDb).rows.map((row) => row.launch_id)
        ).toEqual([a.launchId]);
        expect(fixture.store.getTurnById(a.entry.turnId).status).toBe('completed');
      } finally {
        captureObservation?.mockRestore();
        await fixture.dispose();
      }
    },
    60_000
  );

  it('refuses whole-Sandbox seal when incompatible C loses its selected grant before drain and leaves A warm', async () => {
    const fixture = await createWarmSwitchFixture('l3-whole-seal-grant-lapse');
    const owner = currentAdmittedTestNanoHostOwner(fixture.coreDb)!;
    const writeDrain = owner.writeIdleHarnessDrain;
    let grantRevoked = false;
    const spy = vi
      .spyOn(owner, 'writeIdleHarnessDrain')
      .mockImplementation(async (input, authority) => {
        if (!grantRevoked && input.kind === 'sandbox.claim-idle-drain') {
          await revokeVaultGrant(fixture.coreDb, { grantId: fixture.helperGrantId });
          grantRevoked = true;
        }
        return writeDrain(input, authority);
      });
    try {
      const a = await fixture.admit('a', A);
      const incarnation = await fixture.incarnationOf(a.attempt.attemptId);
      await a.complete();

      const incompatible = await fixture.admit('c', { ...C, helper: true }).then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );

      expect(grantRevoked).toBe(true);
      expect(incompatible).toHaveProperty('error');
      expect(fixture.participant(a.launchId)).toMatchObject({
        sandbox_incarnation: incarnation,
        state: 'claimed',
      });
      expect(readSandboxRuntimeDrainState(fixture.coreDb, incarnation)).toBe('accepting');
      expect(fixture.effects('bridge.close')).toEqual([]);
      expect(fixture.effects('sandbox.delete')).toEqual([]);

      const continued = await fixture.admit('continued', A, false, a.launchId);
      expect(continued.launchId).toBe(a.launchId);
      expect(await fixture.incarnationOf(continued.attempt.attemptId)).toBe(incarnation);
      expect((await serve(fixture, continued.authorization)).pkg?.scope.launchId).toBe(a.launchId);
      await continued.complete();
    } finally {
      spy.mockRestore();
      await fixture.dispose();
    }
  }, 60_000);

  it('refuses destructive member seal before A successor capture exists and completes B on a fresh incarnation (M7)', async () => {
    const fixture = await createWarmSwitchFixture('l3-capture-gate-missing');
    const owner = currentAdmittedTestNanoHostOwner(fixture.coreDb)!;
    const lifecycle = owner.harnessTurnLifecycle;
    try {
      const a = await fixture.admit('a', A);
      const incarnation = await fixture.incarnationOf(a.attempt.attemptId);
      await a.complete();
      const binding = await requireNanoHostSnapshot(fixture.coreDb, 'nanohost.core-continuity', [
        {
          workspaceId: a.entry.workspaceId,
          threadId: a.entry.threadId,
          launchId: a.launchId,
        },
        false,
      ]);
      const session = await requireNanoHostSnapshot(fixture.coreDb, 'nanohost.backend-session', {
        attemptId: a.attempt.attemptId,
      });
      if (!binding || !session) throw new Error('Custody fixture has no harness continuity.');
      await expect(
        lifecycle.claimIdleCaptureDrain({
          memberHandoff: true,
          successorAttemptId: testEntityId('attempt', 'l3-unverified-successor'),
          harnessBindingRef: binding.harnessBindingRef,
          harnessInstanceId: binding.harnessInstanceId,
          launchId: a.launchId,
          harnessHandleId: binding.harnessHandleId,
          attemptId: a.attempt.attemptId,
          sandboxBindingRef: session.sandboxBindingRef!,
          originPhysicalEpoch: session.originPhysicalEpoch,
        })
      ).rejects.toThrow('Workspace capture receipt is required before destructive work.');
      expect(fixture.participant(a.launchId)).toMatchObject({
        sandbox_incarnation: incarnation,
        state: 'claimed',
      });
      expect(readSandboxRuntimeDrainState(fixture.coreDb, incarnation)).toBe('accepting');

      const b = await fixture.admit('b', B);
      expect(await fixture.incarnationOf(b.attempt.attemptId)).not.toBe(incarnation);
      await b.complete();
      expect(fixture.store.getTurnById(b.entry.turnId).status).toBe('completed');
    } finally {
      await fixture.dispose();
    }
  }, 60_000);

  it('refuses member seal when A successor capture names a different successor and leaves A warm', async () => {
    const fixture = await createWarmSwitchFixture('l3-member-seal-successor-link');
    const lifecycle = currentAdmittedTestNanoHostOwner(fixture.coreDb)!.harnessTurnLifecycle;
    const claimDrain = lifecycle.claimIdleCaptureDrain.bind(lifecycle);
    let relinked = 0;
    const spy = vi.spyOn(lifecycle, 'claimIdleCaptureDrain').mockImplementation(async (input) => {
      if (input.memberHandoff && relinked === 0) {
        relinked = relinkTestCaptureSuccessor(
          fixture.coreDb.dataRoot,
          DEMO_WORKSPACE_ID,
          testEntityId('attempt', 'l3-other-successor')
        );
      }
      return claimDrain(input);
    });
    try {
      const a = await fixture.admit('a', A);
      const incarnation = await fixture.incarnationOf(a.attempt.attemptId);
      await a.complete();
      // B is credential-free and opens a new Session, so the member seal runs on A's Sandbox.
      const successor = await fixture.admit('b', A_NEXT).then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );
      expect(relinked).toBe(1);
      expect(successor).toHaveProperty('error');
      expect(fixture.participant(a.launchId)).toMatchObject({
        sandbox_incarnation: incarnation,
        state: 'claimed',
      });
      expect(readSandboxRuntimeDrainState(fixture.coreDb, incarnation)).toBe('accepting');
      expect(fixture.effects('sandbox.delete')).toEqual([]);
      expect(
        readSandboxParticipantObservation(fixture.coreDb)
          .rows.filter((row) => row.sandbox_incarnation === incarnation)
          .map((row) => row.launch_id)
      ).toEqual([a.launchId]);
    } finally {
      spy.mockRestore();
      await fixture.dispose();
    }
  }, 60_000);

  it.each([
    [
      'work slot',
      (selection: SchedulerRetirementSelection) => ({ ...selection, workSlotRef: 'wsl_changed' }),
    ],
    [
      'unadmitted capability',
      (selection: SchedulerRetirementSelection) => ({
        ...selection,
        capabilityIds: [...(selection.capabilityIds ?? []), 'unadmitted-capability'],
      }),
    ],
  ] as const)(
    'refuses member seal when B selected %s differs from the resident Sandbox and leaves A warm',
    async (_name, change) => {
      const fixture = await createWarmSwitchFixture('l3-member-seal-selection');
      const lifecycle = currentAdmittedTestNanoHostOwner(fixture.coreDb)!.harnessTurnLifecycle;
      const claimDrain = lifecycle.claimIdleCaptureDrain.bind(lifecycle);
      let changed = false;
      const spy = vi.spyOn(lifecycle, 'claimIdleCaptureDrain').mockImplementation(async (input) => {
        if (input.memberHandoff && !changed) {
          changeTestRetirementSelection(fixture.coreDb, input.successorAttemptId!, change);
          changed = true;
        }
        return claimDrain(input);
      });
      try {
        const a = await fixture.admit('a', A);
        const incarnation = await fixture.incarnationOf(a.attempt.attemptId);
        await a.complete();
        // B is credential-free and opens a new Session, so the member seal runs on A's Sandbox.
        const successor = await fixture.admit('b', A_NEXT).then(
          (value) => ({ value }),
          (error: unknown) => ({ error })
        );
        expect(changed).toBe(true);
        expect(successor).toHaveProperty('error');
        expect(fixture.participant(a.launchId)).toMatchObject({
          sandbox_incarnation: incarnation,
          state: 'claimed',
        });
        expect(readSandboxRuntimeDrainState(fixture.coreDb, incarnation)).toBe('accepting');
        expect(fixture.effects('sandbox.delete')).toEqual([]);
        expect(
          readSandboxParticipantObservation(fixture.coreDb)
            .rows.filter((row) => row.sandbox_incarnation === incarnation)
            .map((row) => row.launch_id)
        ).toEqual([a.launchId]);
      } finally {
        spy.mockRestore();
        await fixture.dispose();
      }
    },
    60_000
  );

  it('admits only one live member on a reused Sandbox binding', async () => {
    const f = await createWarmSwitchFixture('custody-single-native-member');
    try {
      const a = await f.admit('a', A);
      await a.complete();
      expect(requireSchedulerExecutionAttempt(f.coreDb, a.attempt.attemptId).phase).toBe('closed');
      const owner = currentAdmittedTestNanoHostOwner(f.coreDb)!;
      const lifecycle = owner.harnessTurnLifecycle;
      const queue = lifecycle.queue.bind(lifecycle);
      let rejectedChargedPredecessor = false;
      const admit = vi.spyOn(lifecycle, 'queue').mockImplementation(async (input) => {
        if (input.operation === 'session.open') {
          const predecessor = f.participant(a.launchId);
          expect(predecessor?.state).toBe('disposed');
          expect(typeof predecessor?.participant_id).toBe('string');
          // A lost disposition must remain charged even after A's binding has been removed.
          // Inject it after the scheduler and restore it before B's real Native enqueue.
          await withTestChargedParticipant(
            f.coreDb,
            String(predecessor?.participant_id),
            async () => {
              const before = readSandboxParticipantObservation(f.coreDb);
              const bindings = countHarnessHandles(f.coreDb);
              expect(bindings).toBe(1); // B is prepared; only A is charged.
              await expect(queue(input)).rejects.toThrow();
              expect(readSandboxParticipantObservation(f.coreDb)).toEqual(before);
              expect(countHarnessHandles(f.coreDb)).toBe(bindings);
              rejectedChargedPredecessor = true;
            }
          );
        }
        return queue(input);
      });
      try {
        // B is credential-free and opens a new Session, so member handoff reuses A's Sandbox binding.
        const b = await f.admit('b', A_NEXT);
        expect(rejectedChargedPredecessor).toBe(true);
        expect(b.attempt.bindingRef).toBe(a.attempt.bindingRef);
        expect(await f.incarnationOf(b.attempt.attemptId)).toBe(
          await f.incarnationOf(a.attempt.attemptId)
        );
        expect(countHarnessHandles(f.coreDb)).toBe(1);
        expect(readSandboxParticipantObservation(f.coreDb).rows).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ attempt_id: a.attempt.attemptId, state: 'disposed' }),
            expect.objectContaining({ attempt_id: b.attempt.attemptId, state: 'claimed' }),
          ])
        );
        expect(readSandboxParticipantObservation(f.coreDb).rows).toHaveLength(2);
        expect(f.effects('sandbox.delete')).toEqual([]);
      } finally {
        admit.mockRestore();
      }
    } finally {
      await f.dispose();
    }
  }, 60_000);

  it.each([
    [
      'work slot',
      (selection: SchedulerRetirementSelection) => ({ ...selection, workSlotRef: 'wsl_changed' }),
    ],
    [
      'absent capability list',
      ({ capabilityIds: _capabilityIds, ...selection }: SchedulerRetirementSelection) => selection,
    ],
  ] as const)(
    'refuses whole-Sandbox seal when incompatible C selection has a changed %s and leaves A warm',
    async (_name, change) => {
      const fixture = await createWarmSwitchFixture('l3-whole-seal-selection');
      const owner = currentAdmittedTestNanoHostOwner(fixture.coreDb)!;
      const writeDrain = owner.writeIdleHarnessDrain;
      let changed = false;
      const spy = vi
        .spyOn(owner, 'writeIdleHarnessDrain')
        .mockImplementation(async (input, authority) => {
          if (!changed && input.kind === 'sandbox.claim-idle-drain') {
            changeTestRetirementSelection(fixture.coreDb, input.incoming.attemptId, change);
            changed = true;
          }
          return writeDrain(input, authority);
        });
      try {
        const a = await fixture.admit('a', A);
        const incarnation = await fixture.incarnationOf(a.attempt.attemptId);
        await a.complete();
        const incompatible = await fixture.admit('c', C).then(
          (value) => ({ value }),
          (error: unknown) => ({ error })
        );
        expect(changed).toBe(true);
        expect(incompatible).toHaveProperty('error');
        expect(fixture.participant(a.launchId)).toMatchObject({
          sandbox_incarnation: incarnation,
          state: 'claimed',
        });
        expect(readSandboxRuntimeDrainState(fixture.coreDb, incarnation)).toBe('accepting');
        expect(fixture.effects('bridge.close')).toEqual([]);
        expect(fixture.effects('sandbox.delete')).toEqual([]);
      } finally {
        spy.mockRestore();
        await fixture.dispose();
      }
    },
    60_000
  );

  it('W1 B takes a fresh incarnation with its own Gateway permission, MCP configuration and credential, and A work stays intact (M7)', async () => {
    const fixture = await createWarmSwitchFixture('w1');
    try {
      const a = await fixture.admit('a', A);
      const incarnation = await fixture.incarnationOf(a.attempt.attemptId);
      await a.complete();
      mainCaptureGate.mockClear();
      const { counts, value: b } = await traceMainIo(() => fixture.admit('b', B));
      process.stdout.write(`S5-V4-L2-F8-MAIN-IO ${JSON.stringify({ warm: counts })}\n`);
      // S5-L3A-F4: A's member close gate reads Workspace SQLite in the storage worker, not on Main.
      expect(mainCaptureGate).not.toHaveBeenCalled();

      const bIncarnation = await fixture.incarnationOf(b.attempt.attemptId);
      expect(bIncarnation).not.toBe(incarnation);
      expect(fixture.effects('sandbox.create')).toHaveLength(2);
      expect(fixture.effects('sandbox.delete').map((effect) => effect.input.incarnationId)).toEqual(
        [incarnation]
      );
      // Before B's first command, B's package and what B's route serves carry B's mediated policy.
      const served = (await serve(fixture, b.authorization)).pkg;
      for (const pkg of [b.pkg, served]) {
        expect(pkg?.llm.preferredLogicalModelId).toBe(B_MODEL);
        expect(pkg?.supply.mcpServers.map((server) => server.id)).toContain('custody-b-echo');
        expect(pkg?.credentials.declarations.map((declaration) => declaration.id)).toEqual([
          HELPER,
        ]);
        expect(pkg?.policy.network).toEqual(a.pkg.policy.network);
      }
      expect(a.pkg.llm.preferredLogicalModelId).toBe(A_MODEL);
      expect(a.pkg.credentials.declarations).toEqual([]);
      // A's Turn output stays published and A's work stays on the same writer attachment.
      expect(fixture.store.getTurnById(a.entry.turnId).status).toBe('completed');
      const aRow = fixture.participant(a.launchId);
      expect(aRow).toMatchObject({ sandbox_incarnation: incarnation, state: 'disposed' });
      expect(fixture.participant(b.launchId)).toMatchObject({
        sandbox_incarnation: bIncarnation,
        state: 'claimed',
        storage_ref: aRow?.storage_ref,
        attachment_generation: Number(aRow?.attachment_generation) + 1,
      });
    } finally {
      await fixture.dispose();
    }
  }, 60_000);

  it('W2 after turnover A route authority is refused with no package bytes and the grant A held stays live for B', async () => {
    const fixture = await createWarmSwitchFixture('w2');
    try {
      const a = await fixture.admit('a', A_HELPER);
      const incarnation = await fixture.incarnationOf(a.attempt.attemptId);
      await a.complete();
      const b = await fixture.admit('b', B);

      expect(await fixture.incarnationOf(b.attempt.attemptId)).not.toBe(incarnation);
      expect(fixture.effects('sandbox.create')).toHaveLength(2);
      expect(fixture.effects('sandbox.delete').map((effect) => effect.input.incarnationId)).toEqual(
        [incarnation]
      );
      expect(a.pkg.vault.grants.map((grant) => grant.id)).toContain(fixture.helperGrantId);
      // One token gate serves the inference Gateway, MCP routes and the credential helper.
      const stale = await serve(fixture, a.authorization);
      expect(stale.pkg).toBeUndefined();
      expect(stale.refusal).toBeInstanceOf(WorkerControlGatewayError);
      expect((stale.refusal as WorkerControlGatewayError).status).toBeGreaterThanOrEqual(400);
      const live = (await serve(fixture, b.authorization)).pkg;
      expect(live?.scope).toMatchObject({ launchId: b.launchId });
      expect(live?.vault.grants.map((grant) => grant.id)).toContain(fixture.helperGrantId);
      expect(getVaultGrant(fixture.coreDb, fixture.helperGrantId)?.status).toBe('active');
    } finally {
      await fixture.dispose();
    }
  }, 60_000);

  it('W3 a credentialed successor stops the original incarnation and a native egress change stops the resident incarnation (M7)', async () => {
    const fixture = await createWarmSwitchFixture('w3');
    try {
      const a = await fixture.admit('a', A);
      const incarnation = await fixture.incarnationOf(a.attempt.attemptId);
      const aRow = fixture.participant(a.launchId);
      await a.complete();
      mainCaptureGate.mockClear();
      const b = await fixture.admit('b', B);

      const bIncarnation = await fixture.incarnationOf(b.attempt.attemptId);
      expect(bIncarnation).not.toBe(incarnation);
      expect(fixture.effects('sandbox.delete').map((effect) => effect.input.incarnationId)).toEqual(
        [incarnation]
      );
      expect(fixture.participant(b.launchId)).toMatchObject({
        sandbox_incarnation: bIncarnation,
        state: 'claimed',
        storage_ref: aRow?.storage_ref,
        attachment_generation: Number(aRow?.attachment_generation) + 1,
      });
      expect(fixture.participant(a.launchId)).toMatchObject({
        sandbox_incarnation: incarnation,
        state: 'disposed',
      });
      await b.complete();

      // Native egress is create-time physical envelope, so C stops the resident Sandbox.
      const c = await fixture.admit('c', C);
      expect(fixture.effects('sandbox.delete').map((effect) => effect.input.incarnationId)).toEqual(
        [incarnation, bIncarnation]
      );
      expect(await fixture.incarnationOf(c.attempt.attemptId)).not.toBe(bIncarnation);
      // S5-L3A-F4: the member close and Sandbox cleanup gates run in the storage worker, not on Main.
      expect(mainCaptureGate).not.toHaveBeenCalled();
      expect(fixture.participant(c.launchId)).toMatchObject({
        storage_ref: aRow?.storage_ref,
        attachment_generation: Number(aRow?.attachment_generation) + 2,
      });
      expect(fixture.participant(a.launchId)).toMatchObject({
        sandbox_incarnation: incarnation,
        state: 'disposed',
      });
      // C's egress change stops B's Sandbox via atomic S12 + J2, disposing B's participant row.
      expect(fixture.participant(b.launchId)).toMatchObject({
        sandbox_incarnation: bIncarnation,
        state: 'disposed',
      });
    } finally {
      await fixture.dispose();
    }
  }, 90_000);

  it('W5a a refused member close admits no successor and leaves the credential-free Sandbox accepting (M7)', async () => {
    const fixture = await createWarmSwitchFixture('w5a');
    try {
      const a = await fixture.admit('a', A);
      const incarnation = await fixture.incarnationOf(a.attempt.attemptId);
      await a.complete();
      fixture.native.peerFaults.closeRefusal = 'conflict';

      // The conflict refuses B before a successor joins. A's credential-free Sandbox stays accepting.
      const refused = await fixture.admit('b', B).then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );
      if (!('error' in refused)) throw new Error('B joined after the refused member close.');
      expect(refused.error).toBeInstanceOf(TurnStartValidationError);
      expect(refused.error).toMatchObject({
        code: 'recovery_required',
        message: 'The AgentSession runtime binding changed after scheduler dispatch.',
      });
      expect(readSandboxRuntimeDrainState(fixture.coreDb, incarnation)).toBe('accepting');
      expect(fixture.participant(a.launchId)).toMatchObject({
        sandbox_incarnation: incarnation,
        state: 'claimed',
      });
      expect(
        readSandboxParticipantObservation(fixture.coreDb).rows.map((row) => row.launch_id)
      ).toEqual([a.launchId]);
      expect(fixture.effects('sandbox.delete')).toEqual([]);
      expect(fixture.store.getTurnById(a.entry.turnId).status).toBe('completed');
    } finally {
      fixture.native.peerFaults.closeRefusal = undefined;
      await fixture.dispose();
    }
  }, 60_000);

  it('W5b a timed-out member close drains the incarnation while A stays claimed, admits no successor, and refuses the late carriage (M7)', async () => {
    const fixture = await createWarmSwitchFixture('w5b');
    const closeHeld = Promise.withResolvers<void>();
    const releaseClose = Promise.withResolvers<void>();
    const lateCarriage = Promise.withResolvers<'carried' | 'refused'>();
    // Core arms its close result budget before the peer sees the close, and a global fake clock
    // stops this fixture's admission before that close. So every real timer is kept, and each long
    // timer armed after B's request is also recorded. Expiry fires those due within the budget, in
    // delay order, as elapsed time does; the wall clock does not move.
    const armed: Array<{ readonly delay: number; readonly expire: () => void }> = [];
    let recording = false;
    const realSetTimeout = globalThis.setTimeout;
    const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: (...values: unknown[]) => void,
      delay?: number,
      ...values: unknown[]
    ) => {
      const handle = realSetTimeout(callback, delay, ...values);
      if (
        recording &&
        delay !== undefined &&
        delay >= LONG_TIMER_MS &&
        delay <= NANO_HOST_HARNESS_RESULT_BUDGET_MS
      )
        armed.push({
          delay,
          expire: () => {
            clearTimeout(handle);
            callback(...values);
          },
        });
      return handle;
    }) as typeof setTimeout);
    // Only a close whose result budget the test expired is late. If the test stops before expiry,
    // the held close takes ordinary delivery, so teardown cannot replace the deciding failure.
    let expired = false;
    let peer: { mockRestore(): void } | undefined;
    try {
      const a = await fixture.admit('a', A);
      const incarnation = await fixture.incarnationOf(a.attempt.attemptId);
      await a.complete();
      const runtime = fixture.native.runtime;
      const accept = runtime.acceptNanoHostHarnessCommand.bind(runtime);
      peer = vi
        .spyOn(runtime, 'acceptNanoHostHarnessCommand')
        .mockImplementation(async (command, signal) => {
          if (command.operation === 'session.close' && command.body.launchId === a.launchId) {
            closeHeld.resolve();
            await releaseClose.promise;
            if (!expired) return accept(command, signal);
            // The close budget has expired, so this acknowledgement is late. Integration carries
            // a request only within its remaining budget, and Core rejects the late carriage.
            // The outcome is asserted in the test body, because the fixture peer catches a failure
            // thrown here. A rejected command was never carried, so the peer has no reply to give.
            try {
              const wire = await accept(command, signal);
              lateCarriage.resolve('carried');
              return wire;
            } catch {
              lateCarriage.resolve('refused');
              return null;
            }
          }
          return accept(command, signal);
        });

      recording = true;
      const b = fixture.admit('b', B);
      let bSettled = false;
      void b.then(
        () => {
          bSettled = true;
        },
        () => {
          bSettled = true;
        }
      );
      // The peer holds A's actual close command, so no acknowledgement reaches Core.
      await closeHeld.promise;
      recording = false;
      await new Promise((resolve) => realSetTimeout(resolve, 250));
      // The credentialed close drains the incarnation while the acknowledgement is still held.
      // A stays claimed until that close settles, and B waits. The late carriage is still refused.
      expect(readSandboxRuntimeDrainState(fixture.coreDb, incarnation)).toBe('draining');
      expect(fixture.participant(a.launchId)?.state).toBe('claimed');
      expect(bSettled).toBe(false);
      expect(
        armed.some((timer) => timer.delay > NANO_HOST_HARNESS_RESULT_BUDGET_MS - LONG_TIMER_MS)
      ).toBe(true);
      expired = true;
      for (const timer of armed.sort((left, right) => left.delay - right.delay)) timer.expire();

      await expect(b).rejects.toThrow();
      expectDrainedWithoutTurnover(fixture, a, incarnation);
      // The peer now offers the held close after expiry.
      releaseClose.resolve();
      expect(await lateCarriage.promise).toBe('refused');
    } finally {
      releaseClose.resolve();
      timers.mockRestore();
      peer?.mockRestore();
      await fixture.dispose();
    }
  }, 60_000);
});
