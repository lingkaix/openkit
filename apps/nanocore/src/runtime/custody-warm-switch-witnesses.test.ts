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
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceMcpServerCatalog } from '@openkit/config-schema';
import { describe, expect, it, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
  type RuntimeConfigSnapshot,
} from '../config/runtime-config.js';
import { commandRequestExpiresAt, commandRequestKey, type FsStore } from '../lib/store.js';
import { ProviderRegistry } from '../providers/registry.js';
import type { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import { ensureLayout } from '../storage/fs-layout.js';
import { getVaultGrant } from '../storage/vault-native-codecs.js';
import { readWorkspaceQueueInput } from '../storage/workspace-queue-inputs.js';
import {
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
import { ensureLocalUser } from '../test-support/local-user.js';
import { admitTestNativeEnvironment } from '../test-support/native-environment.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { createTestCoreDb, disposeTestStore } from '../test-support/store.js';
import {
  readSandboxParticipantObservation,
  readSandboxRuntimeDrainState,
} from '../test-support/u2-participant-observations.js';
import { createVaultGrant } from '../vault/vault-grants.js';
import { createVaultReference } from '../vault/vault-references.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { commandInputHash } from './idempotent-command.js';
import { nanoHostIncarnationIdFromBackendSessionId } from './nanohost-effect-identity.js';
import { NANO_HOST_HARNESS_RESULT_BUDGET_MS } from './nanohost-harness-records.js';
import { getWorkerBackendSession } from './worker-backend-session-records.js';
import { WorkerControlGatewayError } from './worker-control-gateway.js';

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
async function createSharedHelperGrant(coreDb: CoreDb, dataRoot: string, label: string) {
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
async function createWarmSwitchFixture(label: string) {
  const dataRoot = mkdtempSync(join(tmpdir(), `openkit-custody-${label}-`));
  ensureLayout(dataRoot);
  const coreDb = createTestCoreDb(dataRoot);
  await openAdmittedTestNanoHost(coreDb);
  const ownerUserId = ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot });
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: DEMO_WORKSPACE_ID, ownerUserId });
  const threadId = testEntityId('th', `${label}-thread`);
  await store.createThread(DEMO_WORKSPACE_ID, 'Custody warm switch witness', threadId);
  const { grantId: helperGrantId, vault } = await createSharedHelperGrant(coreDb, dataRoot, label);
  const base = loadRuntimeConfig(dataRoot);
  const snapshot = (resources: Resources): RuntimeConfigSnapshot => {
    const route = { providerProfileId: 'agent-openrouter', providerModel: resources.model };
    const manifest = createTestAgentSetup({
      imageRef: IMAGE,
      logicalModelId: resources.model,
      privateRoute: route,
      requiredCapabilities: ['trusted-worker-inference-relay'],
      ...(resources.nativeEgress ? { network: C_NATIVE_EGRESS } : {}),
      ...(resources.mcp ? { mcpIds: ['custody-b-echo'] } : {}),
      credentialDeclarations: resources.helper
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
        : [],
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
  const native = await createNativeTaskAdmissionFixture(coreDb, store, {
    readRuntimeConfig: () => configuration,
    vaultBackend: () => vault.backend(),
  });
  let ordinal = 0;
  const joins: Array<() => Promise<void>> = [];
  return {
    coreDb,
    helperGrantId,
    native,
    store,
    /** Admits the next sequential participant on the same Thread with the named resources. */
    async admit(name: string, resources: Resources) {
      configuration = snapshot(resources);
      const index = ordinal++;
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:custody-${label}-${index}`,
        requestId: testEntityId('tu', `custody-${label}-request-${index}`).slice(3),
        requestedAgentId: configuration.agentManifests[0]!.id,
        workspaceId: DEMO_WORKSPACE_ID,
        threadId,
        turnId: testEntityId('tu', `custody-${label}-turn-${index}`),
        text: `Participant ${name} writes its Turn output.`,
        triggerActor: { kind: 'user', id: ownerUserId },
      });
      await publishAdmission(store, entry);
      const agentSessionId = testEntityId('as', `custody-${label}-${name}`);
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

describe('custody warm participant switch witnesses', () => {
  it('W1 B takes over the warm incarnation with its own Gateway permission, MCP configuration and credential, and A work stays intact', async () => {
    const fixture = await createWarmSwitchFixture('w1');
    try {
      const a = await fixture.admit('a', A);
      const incarnation = fixture.incarnationOf(a.attempt.attemptId);
      await a.complete();
      const b = await fixture.admit('b', B);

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
