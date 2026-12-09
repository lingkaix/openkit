// openkit-test-platform: posix
/**
 * Custody re-cut witnesses W1-W3 and W5 (rc2 card sections 1 and 4, Astra card check edits 1, 2, 4
 * and 6, supervisor ruling on native egress). A sequential successor B on the same Thread takes
 * over the warm NanoHost Sandbox that A used, with changed Core/Gateway permission, MCP
 * configuration and mediated credential. OpenShell native egress is create-time physical envelope:
 * it never changes on a warm switch, and a change to it recycles the Sandbox. W5 (card INV-06,
 * build step 2) refuses (W5a) or times out (W5b) A's member close acknowledgement and requires
 * immediate Draining with no turnover. W5b also requires Core to refuse the late carriage of the
 * expired close. These witnesses drive real native admission through the existing native task
 * fixture; only placement effects are modeled.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceMcpServerCatalog } from '@openkit/config-schema';
import { deriveEntityId } from '@openkit/protocol';
import { describe, expect, it, vi } from 'vitest';
import { bindBootNanoHostAttemptRecovery } from '../bootstrap/nanohost-recovery.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
  type RuntimeConfigSnapshot,
} from '../config/runtime-config.js';
import { commandRequestExpiresAt, commandRequestKey, type FsStore } from '../lib/store.js';
import { PolicyInterception } from '../policy/interception.js';
import { ProviderRegistry } from '../providers/registry.js';
import type { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { readOriginalWorkerRetirementMemberClaim } from '../storage/core-journal-native.js';
import { type CoreDb, openAdmittedWorkspaceReadDb } from '../storage/db.js';
import { ensureLayout } from '../storage/fs-layout.js';
import { readNanoHostRecoveryLease } from '../storage/nanohost-recovery-native.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import { getVaultGrant } from '../storage/vault-native-codecs.js';
import { readWorkspaceQueueInput } from '../storage/workspace-queue-inputs.js';
import {
  currentAdmittedTestNanoHostOwner,
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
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
  closeTestCoreDb,
  createTestCoreDb,
  disposeTestStore,
  recordTestExposedAttempt,
} from '../test-support/store.js';
import {
  countAgentSessionRuntimeBindings,
  readSandboxParticipantObservation,
  readSandboxRuntimeDrainState,
  withTestChargedParticipant,
} from '../test-support/u2-participant-observations.js';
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
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import {
  markSchedulerExecutionAttemptClosing,
  requireSchedulerExecutionAttempt,
} from './execution-attempts.js';
import type { SchedulerRetirementSelection } from './execution-step-journal.js';
import { commandInputHash } from './idempotent-command.js';
import {
  readOriginalNanoHostEffectCensus,
  readOriginalNanoHostRetirementProof,
} from './nanohost-create-journal.js';
import { readCreateReceiptSubject } from './nanohost-create-settlement.js';
import { nanoHostIncarnationIdFromBackendSessionId } from './nanohost-effect-identity.js';
import {
  inspectNanoHostAgentSessionContinuity,
  NANO_HOST_HARNESS_RESULT_BUDGET_MS,
  readNanoHostThreadAgentSessionBinding,
} from './nanohost-harness-records.js';
import { getNanoHostRuntimeTarget } from './nanohost-runtime-target.js';
import type { NanoHostSessionEffectRequest } from './nanohost-session-dispatch.js';
import { getWorkerBackendSession } from './worker-backend-session-records.js';
import { WorkerControlGatewayError } from './worker-control-gateway.js';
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
}
/** A has the base Gateway model and no MCP server or credential. */
const A: Resources = { model: A_MODEL };
/** A_HELPER is A that also holds the shared helper grant. */
const A_HELPER: Resources = { model: A_MODEL, helper: true };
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
    readonly beforeIdleStorageRelease?: () => void;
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
              lifetime: 'agent-session' as const,
              targetAgentSessionId: testEntityId('as', `custody-${label}-a`),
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
  const snapshot = (resources: Resources): RuntimeConfigSnapshot => {
    const route = { providerProfileId: 'agent-openrouter', providerModel: resources.model };
    const manifest = createTestAgentSetup({
      ...(options.narrowMountedFile === 'agent' && resources.mounted === 'b'
        ? { agentId: 'agent_codex_successor' }
        : {}),
      imageRef: IMAGE,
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
    mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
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
  let configuration = snapshot(A);
  const interception = new PolicyInterception();
  const native = await createNativeTaskAdmissionFixture(coreDb, store, {
    beforeIdleStorageRelease: options.beforeIdleStorageRelease,
    readRuntimeConfig: () => configuration,
    policyInterception: () => interception,
    vaultBackend: () => vault.backend(),
  });
  let ordinal = 0;
  const joins: Array<() => Promise<void>> = [];
  return {
    coreDb,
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
    async admit(
      name: string,
      resources: Resources,
      otherThread = false,
      reuseAgentSessionId?: string
    ) {
      const admittedThreadId = otherThread
        ? (await store.createThread(DEMO_WORKSPACE_ID, `Separate custody Thread ${name}`)).id
        : threadId;
      configuration = snapshot(resources);
      const index = ordinal++;
      const requestId = testEntityId('tu', `custody-${label}-request-${index}`).slice(3);
      const triggerActor = { kind: 'user' as const, id: ownerUserId };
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
      const agentSessionId = reuseAgentSessionId ?? testEntityId('as', `custody-${label}-${name}`);
      // Admission owns the first error; keep the fixture's parallel execution join observed.
      void native.executionFor(entry.turnId).execution.catch(() => undefined);
      const admitted = await native.admitTurn(entry, {
        attemptId: testEntityId('attempt', `custody-${label}-${name}`),
        agentSessionId,
        candidateAgentSessionId: agentSessionId,
      });
      joins.push(admitted.cleanup);
      const token = native.executionFor(entry.turnId).workerControlToken;
      if (!token) throw new Error(`Custody fixture has no route token for ${name}.`);
      return { ...admitted, entry, agentSessionId, authorization: `Bearer ${token}` };
    },
    incarnationOf(attemptId: string) {
      const backend = readAdmittedTestNanoHost(coreDb, (sqlite) =>
        getWorkerBackendSession({ sqlite }, attemptId)
      );
      if (!backend) throw new Error(`Custody fixture has no backend session for ${attemptId}.`);
      return nanoHostIncarnationIdFromBackendSessionId(backend.backendSessionId);
    },
    effects(kind: string) {
      return native.effects.filter((effect) => effect.kind === kind);
    },
    participant(agentSessionId: string) {
      return readSandboxParticipantObservation(coreDb).rows.find(
        (row) => row.agent_session_id === agentSessionId
      );
    },
    /** Joins every admitted participant before the stores close. */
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
 * INV-06: after A's failed member close the warm incarnation drains at once, and A's claim stays
 * charged on it with no writer handback or successor participant. Physical Stop then follows the
 * existing drain path; its timing is not the subject.
 */
function expectDrainedWithoutTurnover(
  fixture: Awaited<ReturnType<typeof createWarmSwitchFixture>>,
  a: { readonly agentSessionId: string; readonly entry: { readonly turnId: string } },
  incarnation: string
) {
  expect(readSandboxRuntimeDrainState(fixture.coreDb, incarnation)).toBe('draining');
  expect(fixture.participant(a.agentSessionId)).toMatchObject({
    sandbox_incarnation: incarnation,
    state: 'closing',
  });
  expect(
    readSandboxParticipantObservation(fixture.coreDb)
      .rows.filter((row) => row.sandbox_incarnation === incarnation)
      .map((row) => row.agent_session_id)
  ).toEqual([a.agentSessionId]);
  expect(fixture.store.getTurnById(a.entry.turnId).status).toBe('completed');
}

/** Reads what the shared route-token gate serves, or the refusal it raises. */
function serve(
  fixture: Awaited<ReturnType<typeof createWarmSwitchFixture>>,
  authorization: string
) {
  try {
    return { pkg: fixture.native.workerControlGateway.authenticatePackageToken(authorization) };
  } catch (refusal) {
    return { refusal };
  }
}

describe('Astra custody mounted-file regressions', () => {
  it.each(['same Thread', 'cross-Thread'] as const)(
    'installs B material after the wipe and before the warm child opens (%s)',
    async (scope) => {
      const crossThread = scope === 'cross-Thread';
      const f = await createWarmSwitchFixture('astra-file-order', { mountedFiles: true });
      try {
        const a = await f.admit('a', { ...A, mounted: 'a' });
        const incarnation = f.incarnationOf(a.attempt.attemptId);
        await a.complete();
        const beforeTurnover = f.native.effects.length;
        const replacements: unknown[] = [];
        const effect = f.native.sessionDispatch.effect.bind(f.native.sessionDispatch);
        const importObservation = vi
          .spyOn(f.native.sessionDispatch, 'effect')
          .mockImplementation(async (first: object, carried?: NanoHostSessionEffectRequest) => {
            const request = carried ?? (first as NanoHostSessionEffectRequest);
            const result = await (carried ? effect(first, carried) : effect(request));
            if (
              request.kind === 'reference.import' &&
              request.input.slot === 'runtime-credential-replace'
            ) {
              replacements.push(request.input.sha256);
            }
            return result;
          });
        const accept = f.native.runtime.acceptNanoHostHarnessCommand.bind(f.native.runtime);
        let visibleAtOpen: unknown[] | undefined;
        const openObservation = vi
          .spyOn(f.native.runtime, 'acceptNanoHostHarnessCommand')
          .mockImplementation(async (command) => {
            const wire = await accept(command);
            if (wire && command.operation === 'session.open') visibleAtOpen = [...replacements];
            return wire;
          });
        try {
          const b = await f.admit('b', { ...A, mounted: 'b' }, crossThread);
          expect(b.entry.threadId === a.entry.threadId).toBe(!crossThread);
          expect(f.incarnationOf(b.attempt.attemptId)).toBe(incarnation);
          expect(f.effects('sandbox.delete')).toEqual([]);
          expect(f.store.getTurnById(a.entry.turnId).status).toBe('completed');
          expect(f.participant(a.agentSessionId)?.state).toBe('disposed');
          expect(serve(f, a.authorization).pkg).toBeUndefined();
          if (crossThread) {
            const after = f.native.effects.slice(beforeTurnover);
            const collectedA = after.findIndex(
              (effect) =>
                effect.kind === 'workspace.collect' && effect.input.leaseId === a.attempt.attemptId
            );
            const wiped = after.findIndex(
              (effect) =>
                effect.kind === 'reference.import' &&
                effect.input.slot === 'runtime-credential-replace'
            );
            expect(collectedA).toBeGreaterThanOrEqual(0);
            expect(wiped).toBeGreaterThan(collectedA);
            const slotB = f.store.getAgentSession(b.agentSessionId).retainedStorage?.workSlotRef;
            expect(slotB).toBeDefined();
            expect(slotB).not.toBe(
              f.store.getAgentSession(a.agentSessionId).retainedStorage?.workSlotRef
            );
            expect(f.participant(b.agentSessionId)?.work_slot_ref).toBe(slotB);
          }
          expect(
            visibleAtOpen,
            'B starts with the wipe byte or before the final mounted import'
          ).toEqual([
            `sha256:${createHash('sha256')
              .update(Buffer.from([0]))
              .digest('hex')}`,
            f.mounted.get('b')!.digest,
          ]);
          if (crossThread) {
            await b.complete();
            const c = await f.admit('c', { ...A, mounted: 'a' });
            expect(c.entry.threadId).toBe(a.entry.threadId);
            expect(f.incarnationOf(c.attempt.attemptId)).toBe(incarnation);
            expect(f.effects('sandbox.delete')).toEqual([]);
            expect(f.participant(b.agentSessionId)?.state).toBe('disposed');
            expect(f.store.getAgentSession(c.agentSessionId).retainedStorage?.workSlotRef).toBe(
              f.store.getAgentSession(a.agentSessionId).retainedStorage?.workSlotRef
            );
          }
        } finally {
          openObservation.mockRestore();
          importObservation.mockRestore();
        }
      } finally {
        await f.dispose();
      }
    },
    60_000
  );

  it('W-F7 ends A mounted-file exposure on warm withdrawal without any replacement file delivery', async () => {
    const f = await createWarmSwitchFixture('wf7-warm-withdraw-no-replacement', {
      mountedFiles: true,
    });
    try {
      const a = await f.admit('a', { ...A, mounted: 'a' });
      const incarnation = f.incarnationOf(a.attempt.attemptId);
      await a.complete();
      const receiptA = listVaultInjectionReceipts(f.coreDb).find(
        (receipt) =>
          receipt.agentSessionId === a.agentSessionId &&
          receipt.exposureClass === 'guest-direct-bytes' &&
          receipt.grantId === f.mounted.get('a')!.grantId
      );
      expect(receiptA?.exposureEndedAt).toBeNull();
      const effect = f.native.sessionDispatch.effect.bind(f.native.sessionDispatch);
      let endedBeforeReplacement: string | null | undefined;
      const intercept = vi
        .spyOn(f.native.sessionDispatch, 'effect')
        .mockImplementation(async (first: object, carried?: NanoHostSessionEffectRequest) => {
          const request = carried ?? (first as NanoHostSessionEffectRequest);
          if (
            request.kind === 'reference.import' &&
            request.input.slot === 'runtime-credential-replace' &&
            request.input.sha256 === f.mounted.get('b')!.digest
          ) {
            // Observe A's exposureEndedAt after positive withdrawal and BEFORE any replacement file.
            endedBeforeReplacement = getVaultInjectionReceipt(
              f.coreDb,
              receiptA!.receiptId
            )?.exposureEndedAt;
            throw new Error('Injected refusal before replacement file delivery.');
          }
          return carried ? effect(first, carried) : effect(request);
        });
      try {
        await expect(f.admit('b', { ...B, mounted: 'b' })).rejects.toThrow();
      } finally {
        intercept.mockRestore();
      }
      expect(endedBeforeReplacement).toEqual(expect.any(String));
      expect(getVaultInjectionReceipt(f.coreDb, receiptA!.receiptId)?.exposureEndedAt).toBe(
        endedBeforeReplacement
      );
      expect(
        f.native.effects.some(
          (item) =>
            item.kind === 'reference.import' &&
            item.input.slot === 'runtime-credential-replace' &&
            item.input.incarnationId === incarnation &&
            item.input.sha256 ===
              `sha256:${createHash('sha256')
                .update(Buffer.from([0]))
                .digest('hex')}`
        )
      ).toBe(true);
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
        const original = f.incarnationOf(a.attempt.attemptId);
        await a.complete();
        expect(getVaultGrant(f.coreDb, f.mounted.get('a')!.grantId)).toMatchObject({
          status: 'active',
          ...(narrowing === 'session'
            ? { targetAgentSessionId: a.agentSessionId }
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
          expect(b.agentSessionId).not.toBe(a.agentSessionId);
          if (narrowing === 'agent')
            expect(b.entry.requestedAgentId).not.toBe(a.entry.requestedAgentId);
          expect(deletesAtOpen).toEqual([original]);
          expect(f.incarnationOf(b.attempt.attemptId)).not.toBe(original);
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

  it('joins the exact original Delete on the next admission after a failed mounted wipe', async () => {
    const f = await createWarmSwitchFixture('astra-wipe-exit', { mountedFiles: true });
    try {
      const a = await f.admit('a', { ...A, mounted: 'a' });
      const incarnation = f.incarnationOf(a.attempt.attemptId);
      await a.complete();
      let wipeFailed = false;
      const effect = f.native.sessionDispatch.effect.bind(f.native.sessionDispatch);
      const failure = vi
        .spyOn(f.native.sessionDispatch, 'effect')
        .mockImplementation(async (first: object, carried?: NanoHostSessionEffectRequest) => {
          const request = carried ?? (first as NanoHostSessionEffectRequest);
          if (
            request.kind === 'reference.import' &&
            request.input.slot === 'runtime-credential-replace'
          ) {
            wipeFailed = true;
            throw new Error('Controlled loss of the original mounted wipe result.');
          }
          return carried ? effect(first, carried) : effect(request);
        });
      try {
        await expect(f.admit('b', { ...A, mounted: 'b' })).rejects.toThrow();
      } finally {
        failure.mockRestore();
      }
      expect(wipeFailed, 'B must reach the wipe after A close').toBe(true);
      expect(f.participant(a.agentSessionId)?.state).toBe('disposed');
      expect(readSandboxRuntimeDrainState(f.coreDb, incarnation)).toBe('draining');
      expect(f.effects('sandbox.delete')).toEqual([]);
      const c = await f.admit('c', { ...A, mounted: 'b' });
      expect(f.effects('sandbox.delete').map((request) => request.input.incarnationId)).toEqual([
        incarnation,
      ]);
      expect(f.incarnationOf(c.attempt.attemptId)).not.toBe(incarnation);
    } finally {
      await f.dispose();
    }
  }, 60_000);
});

/** Advances the admitted target and models only the Host's original writer-detachment result. */
async function observeNextEpoch(f: Awaited<ReturnType<typeof createWarmSwitchFixture>>) {
  const original = readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
    getNanoHostRuntimeTarget({ sqlite }, 'target_local')
  )!;
  await transitionTestNativeRuntimeTarget(f.coreDb, {
    kind: 'close',
    targetId: original.targetId,
    closedGeneration: original.connectionGeneration,
    authoritativeGeneration: null,
    observedAt: new Date().toISOString(),
  });
  const next = await transitionTestNativeRuntimeTarget(f.coreDb, {
    kind: 'allocate',
    targetId: original.targetId,
    identityId: original.identityId,
    deploymentId: original.deploymentId,
    observedAt: new Date().toISOString(),
  });
  await transitionTestNativeRuntimeTarget(f.coreDb, {
    kind: 'ready',
    targetId: next.targetId,
    identityId: next.identityId,
    deploymentId: next.deploymentId,
    connectionGeneration: next.connectionGeneration,
    observedAt: new Date().toISOString(),
    physicalEpoch: testEntityId('hepoch', 'astra-epoch-successor'),
    ready: true,
    freshEmpty: true,
    predecessorFenced: true,
  });
  const attempts: unknown[] = [];
  const dispatch = f.native.sessionDispatch.effect.bind(f.native.sessionDispatch);
  const observed = vi
    .spyOn(f.native.sessionDispatch, 'effect')
    .mockImplementation(async (first: object, carried?: NanoHostSessionEffectRequest) => {
      const request = carried ?? (first as NanoHostSessionEffectRequest);
      const stop = request.stopObservation;
      if (!stop) return carried ? dispatch(first, carried) : dispatch(request);
      attempts.push(request.input.leaseId);
      const writer = stop.originalStorage;
      if (!writer) throw new Error('Historical Stop request lacks its original writer selector.');
      const assertCarriage = await request.beforeDelivery?.();
      if (typeof assertCarriage === 'function') assertCarriage();
      return {
        state: 'deleted',
        proofKind: 'epoch-fenced',
        incarnationId: request.input.incarnationId,
        sandboxId: request.input.sandboxId,
        originPhysicalEpoch: stop.original.physicalEpoch,
        observingPhysicalEpoch: stop.observer.physicalEpoch,
        writerObservation: { ...writer, state: 'detached' },
      };
    });
  return { attempts, restore: () => observed.mockRestore() };
}

describe('Carbon custody active-turn recovery and withdrawal', () => {
  it('retains the active warm member B Stop against A Create on prior-Epoch recovery', async () => {
    const f = await createWarmSwitchFixture('carbon-active-recovery');
    try {
      const a = await f.admit('a', A);
      await a.complete();
      const b = await f.admit('b', B);
      expect(f.incarnationOf(b.attempt.attemptId)).toBe(f.incarnationOf(a.attempt.attemptId));
      expect(f.store.getTurnById(b.entry.turnId).status).toBe('running');
      await markSchedulerExecutionAttemptClosing(f.coreDb, {
        attemptId: b.attempt.attemptId,
        cause: 'original-unknown-stop',
      });
      const epoch = await observeNextEpoch(f);
      try {
        const owner = currentAdmittedTestNanoHostOwner(f.coreDb)!;
        const lease = readRetainedNanoHostSubmission(f.coreDb, b.attempt.attemptId)!.lease;
        const { session, proof, target } = readAdmittedTestNanoHost(f.coreDb, (sqlite) => ({
          ...readNanoHostRecoveryLease(sqlite, lease),
          target: getNanoHostRuntimeTarget({ sqlite }, 'target_local')!,
        }));
        expect(session.originalPlacement).toBeUndefined();
        const boot = bindBootNanoHostAttemptRecovery(
          owner,
          { coreDb: f.coreDb, reconcileAcceptedFinalStatus: vi.fn() },
          {
            // B stays parked without producing a final. Boot owns the submitted closeout.
            isTurnExecutionActive: () => false,
            cleanupClaimedBackendSession: f.native.runtime.cleanupClaimedBackendSession,
            restoreClaimedCleanupResult: vi.fn(),
            inspectIdleCleanup: vi.fn(),
            commitPhysicalTransition: vi.fn(),
            commitOrphanAudit: vi.fn(),
            commitOrphanRetirement: vi.fn(),
          }
        );
        await boot.settleClaimAbsence({
          lease,
          session,
          proof,
          target,
          identity: {
            agentSessionId: session.agentSessionId,
            backendKind: 'openshell',
            backendSessionId: session.backendSessionId,
            deploymentId: session.deploymentId,
            packageSnapshotId: session.packageSnapshotId,
            runtimeTargetId: session.runtimeTargetId,
            stagingDirectoryRef: session.stagingDirectoryRef,
            transientProviderInstanceId: session.transientProviderInstanceId,
          },
          now: () => new Date().toISOString(),
        });
        const db = openAdmittedWorkspaceReadDb(f.coreDb.dataRoot, b.entry.workspaceId);
        try {
          expect(readOriginalNanoHostRetirementProof(db, lease.attempt)?.proof).toMatchObject({
            attemptId: b.attempt.attemptId,
            createRequestId: f.effects('sandbox.create')[0]?.requestId,
            stop: {
              proofKind: 'epoch-fenced',
              incarnationId: f.incarnationOf(a.attempt.attemptId),
            },
          });
        } finally {
          closeTestCoreDb(db);
        }
        expect(epoch.attempts).toEqual([b.attempt.attemptId]);
        expect(f.effects('sandbox.delete')).toEqual([]);
      } finally {
        epoch.restore();
      }
    } finally {
      await f.dispose();
    }
  }, 60_000);

  it('joins B consumed physical Stop when B holds the revoked warm mounted credential', async () => {
    const f = await createWarmSwitchFixture('carbon-live-holder', { mountedFiles: true });
    try {
      const a = await f.admit('a', { ...A, mounted: 'a' });
      const incarnation = f.incarnationOf(a.attempt.attemptId);
      await a.complete();
      const b = await f.admit('b', { ...A, mounted: 'b' });
      expect(f.incarnationOf(b.attempt.attemptId)).toBe(incarnation);
      expect(f.store.getTurnById(b.entry.turnId).status).toBe('running');
      const grantId = f.mounted.get('b')!.grantId;
      await revokeVaultGrant(f.coreDb, { grantId });
      await closeRevokedCredentialBindings(
        { coreDb: f.coreDb, store: f.store, turnExecutor: f.native.executor },
        { grantId }
      );
      expect(
        f.effects('sandbox.delete').map((request) => ({
          incarnationId: request.input.incarnationId,
          leaseId: request.input.leaseId,
        }))
      ).toEqual([{ incarnationId: incarnation, leaseId: b.attempt.attemptId }]);
      expect(readSandboxRuntimeDrainState(f.coreDb, incarnation)).toBeUndefined();
    } finally {
      await f.dispose();
    }
  }, 60_000);
});

describe('Astra custody original retirement regressions', () => {
  it('contains the original resident when A Login receipt survives removal of its binding', async () => {
    const f = await createWarmSwitchFixture('astra-login-revocation');
    try {
      const a = await f.admit('a', A);
      const incarnation = f.incarnationOf(a.attempt.attemptId);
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
        agentSessionId: a.agentSessionId,
        backendSummary: 'Synthetic acknowledged Login delivery.',
        injectedAt: new Date().toISOString(),
        exposureClass: 'guest-direct-bytes',
        revocationStatus: 'active',
      });
      await a.complete();
      // The delivery is modeled; the retained receipt still names the real original attempt.
      recordTestExposedAttempt(f.coreDb, receipt.receiptId, a.attempt.attemptId);
      const b = await f.admit('b', { ...B, helper: undefined });
      expect(f.incarnationOf(b.attempt.attemptId)).toBe(incarnation);
      await b.complete();
      expect(f.participant(a.agentSessionId)?.state).toBe('disposed');
      expect(
        readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
          readNanoHostThreadAgentSessionBinding({ sqlite }, a.entry)
        )?.agentSessionId
      ).toBe(b.agentSessionId);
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

  it('reads B recovery effects under B and joins them to the exact retained A Create', async () => {
    const f = await createWarmSwitchFixture('astra-recovery-creator');
    try {
      const a = await f.admit('a', A);
      await a.complete();
      const b = await f.admit('b', B);
      await b.complete();
      const attempt = requireSchedulerExecutionAttempt(f.coreDb, b.attempt.attemptId);
      const creator = requireSchedulerExecutionAttempt(f.coreDb, a.attempt.attemptId);
      const target = readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
        getNanoHostRuntimeTarget({ sqlite }, 'target_local')
      )!;
      const subject = readCreateReceiptSubject(
        f.coreDb,
        attempt,
        (read) => readAdmittedTestNanoHost(f.coreDb, read),
        target,
        true
      );
      expect(subject?.anchor.attemptId, 'B has no Create of its own').toBe(creator.attemptId);
      expect(
        readAdmittedTestNanoHost(f.coreDb, (sqlite) => {
          const native = { sqlite };
          const member = getWorkerBackendSession(native, attempt.attemptId)!;
          return readOriginalWorkerRetirementMemberClaim(native, member);
        })?.participantId
      ).toBe(f.participant(b.agentSessionId)?.participant_id);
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
      const incarnation = f.incarnationOf(a.attempt.attemptId);
      await a.complete();
      const b = await f.admit('b', B);
      expect(f.incarnationOf(b.attempt.attemptId)).toBe(incarnation);
      await b.complete();
      const observation = await observeNextEpoch(f);
      try {
        const admitted = await f.admit('c', B).then(
          (c) => ({ c }),
          (error: unknown) => ({ error })
        );
        if ('error' in admitted && observation.attempts.length === 0) throw admitted.error;
        expect(
          observation.attempts,
          'the original historical Stop must use the creator, not the last member'
        ).toEqual([a.attempt.attemptId]);
        if ('error' in admitted) throw admitted.error;
        expect(f.incarnationOf(admitted.c.attempt.attemptId)).not.toBe(incarnation);
      } finally {
        observation.restore();
      }
    } finally {
      await f.dispose();
    }
  }, 60_000);

  it('disposes the charged original member before prior-Epoch writer handback', async () => {
    let stateAtHandback: string | undefined;
    let readOriginal: () => string | undefined;
    const f = await createWarmSwitchFixture('astra-original-handback', {
      beforeIdleStorageRelease: () => {
        stateAtHandback = readOriginal();
      },
    });
    try {
      const a = await f.admit('a', A);
      await a.complete();
      readOriginal = () => f.participant(a.agentSessionId)?.state;
      expect(readOriginal()).toBe('claimed');
      const observation = await observeNextEpoch(f);
      try {
        await f.admit('c', B);
        expect(observation.attempts).toEqual([a.attempt.attemptId]);
        expect(stateAtHandback, 'the writer handback sees a charged original member').toBe(
          'disposed'
        );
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
    'keeps A useful when B loses its selected grant after the capture obligation and before the member seal (%s)',
    async (scope) => {
      const fixture = await createWarmSwitchFixture(
        `l3-preseal-grant-lapse-${scope === 'same Thread' ? 'same' : 'cross'}`
      );
      const commands = vi.spyOn(fixture.native.runtime, 'acceptNanoHostHarnessCommand');
      let captureObligationObserved = false;
      let originalStateAtCapture: string | undefined;
      let grantRevoked = false;
      let captureObservation: ReturnType<typeof vi.spyOn> | undefined;
      try {
        const a = await fixture.admit('a', A);
        const incarnation = fixture.incarnationOf(a.attempt.attemptId);
        await a.complete();
        const effect = fixture.native.sessionDispatch.effect.bind(fixture.native.sessionDispatch);
        captureObservation = vi
          .spyOn(fixture.native.sessionDispatch, 'effect')
          .mockImplementation(async (first: object, carried?: NanoHostSessionEffectRequest) => {
            const request = carried ?? (first as NanoHostSessionEffectRequest);
            if (
              !grantRevoked &&
              request.kind === 'workspace.collect' &&
              request.input.mode === 'capture' &&
              request.input.leaseId === a.attempt.attemptId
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
              originalStateAtCapture = fixture.participant(a.agentSessionId)?.state;
              await revokeVaultGrant(fixture.coreDb, { grantId: fixture.helperGrantId });
              grantRevoked = true;
            }
            return carried ? effect(first, carried) : effect(request);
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
        expect(successor).toHaveProperty('error');
        expect(fixture.participant(a.agentSessionId)).toMatchObject({
          sandbox_incarnation: incarnation,
          state: 'claimed',
        });
        expect(readSandboxRuntimeDrainState(fixture.coreDb, incarnation)).toBe('accepting');
        expect(
          commands.mock.calls.filter(([command]) => command.operation === 'session.close')
        ).toEqual([]);
        expect(fixture.effects('bridge.close')).toEqual([]);
        expect(fixture.effects('sandbox.delete')).toEqual([]);

        const continued = await fixture.admit('continued', A, false, a.agentSessionId);
        expect(continued.agentSessionId).toBe(a.agentSessionId);
        expect(fixture.incarnationOf(continued.attempt.attemptId)).toBe(incarnation);
        expect(serve(fixture, continued.authorization).pkg?.scope.agentSessionId).toBe(
          a.agentSessionId
        );
        await continued.complete();
      } finally {
        captureObservation?.mockRestore();
        commands.mockRestore();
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
      const incarnation = fixture.incarnationOf(a.attempt.attemptId);
      await a.complete();

      const incompatible = await fixture.admit('c', { ...C, helper: true }).then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );

      expect(grantRevoked).toBe(true);
      expect(incompatible).toHaveProperty('error');
      expect(fixture.participant(a.agentSessionId)).toMatchObject({
        sandbox_incarnation: incarnation,
        state: 'claimed',
      });
      expect(readSandboxRuntimeDrainState(fixture.coreDb, incarnation)).toBe('accepting');
      expect(fixture.effects('bridge.close')).toEqual([]);
      expect(fixture.effects('sandbox.delete')).toEqual([]);

      const continued = await fixture.admit('continued', A, false, a.agentSessionId);
      expect(continued.agentSessionId).toBe(a.agentSessionId);
      expect(fixture.incarnationOf(continued.attempt.attemptId)).toBe(incarnation);
      expect(serve(fixture, continued.authorization).pkg?.scope.agentSessionId).toBe(
        a.agentSessionId
      );
      await continued.complete();
    } finally {
      spy.mockRestore();
      await fixture.dispose();
    }
  }, 60_000);

  it('drains and preserves capture when B loses its grant after the Native member seal and before session.close first carriage', async () => {
    const fixture = await createWarmSwitchFixture('l3-postseal-grant-lapse');
    const owner = currentAdmittedTestNanoHostOwner(fixture.coreDb)!;
    const lifecycle = owner.harnessTurnLifecycle;
    const claimDrain = lifecycle.claimIdleCaptureDrain.bind(lifecycle);
    let postSealRevoked = false;
    const spy = vi.spyOn(lifecycle, 'claimIdleCaptureDrain').mockImplementation(async (input) => {
      const result = await claimDrain(input);
      if (input.memberHandoff && !postSealRevoked) {
        await revokeVaultGrant(fixture.coreDb, { grantId: fixture.helperGrantId });
        postSealRevoked = true;
      }
      return result;
    });
    try {
      const a = await fixture.admit('a', A);
      const incarnation = fixture.incarnationOf(a.attempt.attemptId);
      await a.complete();

      await expect(fixture.admit('b', B)).rejects.toThrow();
      expect(postSealRevoked).toBe(true);
      expectDrainedWithoutTurnover(fixture, a, incarnation);
    } finally {
      spy.mockRestore();
      await fixture.dispose();
    }
  }, 60_000);

  it('refuses member seal when B grant expires before mutation clock and leaves A warm', async () => {
    const fixture = await createWarmSwitchFixture('l3-member-seal-expiry');
    const owner = currentAdmittedTestNanoHostOwner(fixture.coreDb)!;
    const lifecycle = owner.harnessTurnLifecycle;
    const claimDrain = lifecycle.claimIdleCaptureDrain.bind(lifecycle);
    let expiresAt = '';
    let waitedForExpiry = false;
    const spy = vi.spyOn(lifecycle, 'claimIdleCaptureDrain').mockImplementation(async (input) => {
      if (input.memberHandoff && !waitedForExpiry) {
        const remaining = Date.parse(expiresAt) - Date.now() + 50;
        if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
        waitedForExpiry = true;
      }
      return claimDrain(input);
    });
    try {
      const a = await fixture.admit('a', A);
      const incarnation = fixture.incarnationOf(a.attempt.attemptId);
      await a.complete();
      expiresAt = new Date(Date.now() + 3_000).toISOString();
      await fixture.replaceHelperGrant(expiresAt);

      const successor = await fixture.admit('b', B).then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );

      expect(waitedForExpiry).toBe(true);
      expect(successor).toHaveProperty('error');
      expect(fixture.participant(a.agentSessionId)).toMatchObject({
        sandbox_incarnation: incarnation,
        state: 'claimed',
      });
      expect(readSandboxRuntimeDrainState(fixture.coreDb, incarnation)).toBe('accepting');
      expect(fixture.effects('sandbox.delete')).toEqual([]);

      const continued = await fixture.admit('continued', A, false, a.agentSessionId);
      expect(continued.agentSessionId).toBe(a.agentSessionId);
      expect(fixture.incarnationOf(continued.attempt.attemptId)).toBe(incarnation);
      expect(serve(fixture, continued.authorization).pkg?.scope.agentSessionId).toBe(
        a.agentSessionId
      );
      await continued.complete();
    } finally {
      spy.mockRestore();
      await fixture.dispose();
    }
  }, 60_000);

  it('refuses member seal before A successor capture exists and leaves A warm for B completion', async () => {
    const fixture = await createWarmSwitchFixture('l3-capture-gate-missing');
    const owner = currentAdmittedTestNanoHostOwner(fixture.coreDb)!;
    const lifecycle = owner.harnessTurnLifecycle;
    try {
      const a = await fixture.admit('a', A);
      const incarnation = fixture.incarnationOf(a.attempt.attemptId);
      await a.complete();
      const { binding, session } = readAdmittedTestNanoHost(fixture.coreDb, (sqlite) => ({
        binding: inspectNanoHostAgentSessionContinuity(
          fixture.coreDb,
          {
            workspaceId: a.entry.workspaceId,
            threadId: a.entry.threadId,
            agentSessionId: a.agentSessionId,
          },
          { sqlite }
        )!,
        session: getWorkerBackendSession({ sqlite }, a.attempt.attemptId)!,
      }));
      await expect(
        lifecycle.claimIdleCaptureDrain({
          memberHandoff: true,
          successorAttemptId: testEntityId('attempt', 'l3-unverified-successor'),
          harnessBindingRef: binding.harnessBindingRef,
          harnessInstanceId: binding.harnessInstanceId,
          agentSessionId: a.agentSessionId,
          agentSessionRuntimeBindingId: binding.agentSessionRuntimeBindingId,
          attemptId: a.attempt.attemptId,
          sandboxBindingRef: session.sandboxBindingRef!,
          originPhysicalEpoch: session.originPhysicalEpoch,
        })
      ).rejects.toThrow('Workspace capture receipt is required before destructive work.');
      expect(fixture.participant(a.agentSessionId)).toMatchObject({
        sandbox_incarnation: incarnation,
        state: 'claimed',
      });
      expect(readSandboxRuntimeDrainState(fixture.coreDb, incarnation)).toBe('accepting');

      const b = await fixture.admit('b', B);
      expect(fixture.incarnationOf(b.attempt.attemptId)).toBe(incarnation);
      await b.complete();
      expect(fixture.store.getTurnById(b.entry.turnId).status).toBe('completed');
    } finally {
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
        const incarnation = fixture.incarnationOf(a.attempt.attemptId);
        await a.complete();
        const successor = await fixture.admit('b', B).then(
          (value) => ({ value }),
          (error: unknown) => ({ error })
        );
        expect(changed).toBe(true);
        expect(successor).toHaveProperty('error');
        expect(fixture.participant(a.agentSessionId)).toMatchObject({
          sandbox_incarnation: incarnation,
          state: 'claimed',
        });
        expect(readSandboxRuntimeDrainState(fixture.coreDb, incarnation)).toBe('accepting');
        expect(fixture.effects('sandbox.delete')).toEqual([]);
      } finally {
        spy.mockRestore();
        await fixture.dispose();
      }
    },
    60_000
  );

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
        const incarnation = fixture.incarnationOf(a.attempt.attemptId);
        await a.complete();
        const incompatible = await fixture.admit('c', C).then(
          (value) => ({ value }),
          (error: unknown) => ({ error })
        );
        expect(changed).toBe(true);
        expect(incompatible).toHaveProperty('error');
        expect(fixture.participant(a.agentSessionId)).toMatchObject({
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
      const incarnation = fixture.incarnationOf(a.attempt.attemptId);
      await a.complete();
      const successor = await fixture.admit('b', B).then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );
      expect(relinked).toBe(1);
      expect(successor).toHaveProperty('error');
      expect(fixture.participant(a.agentSessionId)).toMatchObject({
        sandbox_incarnation: incarnation,
        state: 'claimed',
      });
      expect(readSandboxRuntimeDrainState(fixture.coreDb, incarnation)).toBe('accepting');
      expect(fixture.effects('sandbox.delete')).toEqual([]);
    } finally {
      spy.mockRestore();
      await fixture.dispose();
    }
  }, 60_000);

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
          const predecessor = f.participant(a.agentSessionId);
          expect(predecessor?.state).toBe('disposed');
          expect(typeof predecessor?.participant_id).toBe('string');
          // A lost disposition must remain charged even after A's binding has been removed.
          // Inject it after the scheduler and restore it before B's real Native enqueue.
          await withTestChargedParticipant(
            f.coreDb,
            String(predecessor?.participant_id),
            async () => {
              const before = readSandboxParticipantObservation(f.coreDb);
              const bindings = countAgentSessionRuntimeBindings(f.coreDb);
              expect(bindings).toBe(1); // B is prepared; only A is charged.
              await expect(queue(input)).rejects.toThrow();
              expect(readSandboxParticipantObservation(f.coreDb)).toEqual(before);
              expect(countAgentSessionRuntimeBindings(f.coreDb)).toBe(bindings);
              rejectedChargedPredecessor = true;
            }
          );
        }
        return queue(input);
      });
      try {
        const b = await f.admit('b', B);
        expect(rejectedChargedPredecessor).toBe(true);
        expect(b.attempt.bindingRef).toBe(a.attempt.bindingRef);
        expect(f.incarnationOf(b.attempt.attemptId)).toBe(f.incarnationOf(a.attempt.attemptId));
        expect(countAgentSessionRuntimeBindings(f.coreDb)).toBe(1);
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

  it('W1 B takes over the warm incarnation with its own Gateway permission, MCP configuration and credential, and A work stays intact', async () => {
    const fixture = await createWarmSwitchFixture('w1');
    try {
      const a = await fixture.admit('a', A);
      const incarnation = fixture.incarnationOf(a.attempt.attemptId);
      await a.complete();
      mainCaptureGate.mockClear();
      const { counts, value: b } = await traceMainIo(() => fixture.admit('b', B));
      process.stdout.write(`S5-V4-L2-F8-MAIN-IO ${JSON.stringify({ warm: counts })}\n`);
      // S5-L3A-F4: A's member close gate reads Workspace SQLite in the storage worker, not on Main.
      expect(mainCaptureGate).not.toHaveBeenCalled();

      expect(fixture.incarnationOf(b.attempt.attemptId)).toBe(incarnation);
      expect(fixture.effects('sandbox.create')).toHaveLength(1);
      expect(fixture.effects('sandbox.delete')).toEqual([]);
      // Before B's first command, B's package and what B's route serves carry B's mediated policy.
      const served = serve(fixture, b.authorization).pkg;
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
      const aRow = fixture.participant(a.agentSessionId);
      expect(aRow).toMatchObject({ sandbox_incarnation: incarnation, state: 'disposed' });
      expect(fixture.participant(b.agentSessionId)).toMatchObject({
        sandbox_incarnation: incarnation,
        state: 'claimed',
        storage_ref: aRow?.storage_ref,
        attachment_generation: aRow?.attachment_generation,
      });
    } finally {
      await fixture.dispose();
    }
  }, 60_000);

  it('W2 after turnover A route authority is refused with no package bytes and the grant A held stays live for B', async () => {
    const fixture = await createWarmSwitchFixture('w2');
    try {
      const a = await fixture.admit('a', A_HELPER);
      const incarnation = fixture.incarnationOf(a.attempt.attemptId);
      await a.complete();
      const b = await fixture.admit('b', B);

      expect(fixture.incarnationOf(b.attempt.attemptId)).toBe(incarnation);
      expect(a.pkg.vault.grants.map((grant) => grant.id)).toContain(fixture.helperGrantId);
      // One token gate serves the inference Gateway, MCP routes and the credential helper.
      const stale = serve(fixture, a.authorization);
      expect(stale.pkg).toBeUndefined();
      expect(stale.refusal).toBeInstanceOf(WorkerControlGatewayError);
      expect((stale.refusal as WorkerControlGatewayError).status).toBeGreaterThanOrEqual(400);
      const live = serve(fixture, b.authorization).pkg;
      expect(live?.scope).toMatchObject({ agentSessionId: b.agentSessionId });
      expect(live?.vault.grants.map((grant) => grant.id)).toContain(fixture.helperGrantId);
      expect(getVaultGrant(fixture.coreDb, fixture.helperGrantId)?.status).toBe('active');
    } finally {
      await fixture.dispose();
    }
  }, 60_000);

  it('W3 a mediated-only change releases nothing and a native egress change stops only the original incarnation and writer', async () => {
    const fixture = await createWarmSwitchFixture('w3');
    try {
      const a = await fixture.admit('a', A);
      const incarnation = fixture.incarnationOf(a.attempt.attemptId);
      const aRow = fixture.participant(a.agentSessionId);
      await a.complete();
      mainCaptureGate.mockClear();
      const b = await fixture.admit('b', B);

      expect(fixture.effects('sandbox.delete')).toEqual([]);
      expect(fixture.participant(b.agentSessionId)?.attachment_generation).toBe(
        aRow?.attachment_generation
      );
      await b.complete();

      // Native egress is create-time physical envelope, so C recycles through the existing Stop path.
      const c = await fixture.admit('c', C);
      expect(fixture.effects('sandbox.delete').map((effect) => effect.input.incarnationId)).toEqual(
        [incarnation]
      );
      expect(fixture.incarnationOf(c.attempt.attemptId)).not.toBe(incarnation);
      // S5-L3A-F4: the member close and Sandbox cleanup gates run in the storage worker, not on Main.
      expect(mainCaptureGate).not.toHaveBeenCalled();
      expect(fixture.participant(c.agentSessionId)).toMatchObject({
        storage_ref: aRow?.storage_ref,
        attachment_generation: Number(aRow?.attachment_generation) + 1,
      });
      // The physical Stop that released the writer also ends every claim on the original incarnation:
      // B's live claim and A's earlier disposal stay out of the Native charge.
      for (const member of [a, b])
        expect(fixture.participant(member.agentSessionId)).toMatchObject({
          sandbox_incarnation: incarnation,
          state: 'disposed',
        });
    } finally {
      await fixture.dispose();
    }
  }, 90_000);

  it('W5a a refused member close drains the warm incarnation at once and admits no successor on it', async () => {
    const fixture = await createWarmSwitchFixture('w5a');
    try {
      const a = await fixture.admit('a', A);
      const incarnation = fixture.incarnationOf(a.attempt.attemptId);
      await a.complete();
      fixture.native.peerFaults.closeRefusal = 'conflict';

      // B's request is a truthful refused request; it never joins the incarnation A's close left open.
      await expect(fixture.admit('b', B)).rejects.toThrow();
      expectDrainedWithoutTurnover(fixture, a, incarnation);
    } finally {
      fixture.native.peerFaults.closeRefusal = undefined;
      await fixture.dispose();
    }
  }, 60_000);

  it('W5b a timed-out member close drains the warm incarnation at once, admits no successor on it and refuses its late carriage', async () => {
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
      const incarnation = fixture.incarnationOf(a.attempt.attemptId);
      await a.complete();
      const runtime = fixture.native.runtime;
      const accept = runtime.acceptNanoHostHarnessCommand.bind(runtime);
      peer = vi
        .spyOn(runtime, 'acceptNanoHostHarnessCommand')
        .mockImplementation(async (command, signal) => {
          if (
            command.operation === 'session.close' &&
            command.body.agentSessionId === a.agentSessionId
          ) {
            closeHeld.resolve();
            await releaseClose.promise;
            if (!expired) return accept(command, signal);
            // Expiry made this close acknowledgement unknown (runtime model: an unknown
            // acknowledgement starts Draining), and Integration carries a request only within its
            // remaining budget (NanoHost transport, private Harness reset recovery). So Core must
            // reject this late carriage. The outcome is asserted in the test body, because the
            // fixture peer catches a failure thrown here. A rejected command was never carried,
            // so the peer has no reply to give.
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
      // Before the budget elapses the incarnation still accepts, A is sealed for its close and B
      // waits. So only the missed acknowledgement can drain it.
      expect(readSandboxRuntimeDrainState(fixture.coreDb, incarnation)).toBe('accepting');
      expect(fixture.participant(a.agentSessionId)?.state).toBe('closing');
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
