// openkit-test-platform: posix
/**
 * Custody re-cut witnesses W1-W3 (rc2 card sections 1 and 4, Astra card check edits 1, 2 and 6).
 * A sequential successor B on the same Thread takes over the warm NanoHost Sandbox that A used, with
 * changed permissions and MCP configuration. These witnesses drive real native admission through
 * the existing native task fixture; only placement effects are modeled.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceMcpServerCatalog } from '@openkit/config-schema';
import { describe, expect, it } from 'vitest';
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
import { readSandboxParticipantObservation } from '../test-support/u2-participant-observations.js';
import { createVaultGrant } from '../vault/vault-grants.js';
import { createVaultReference } from '../vault/vault-references.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { commandInputHash } from './idempotent-command.js';
import { nanoHostIncarnationIdFromBackendSessionId } from './nanohost-effect-identity.js';
import { getWorkerBackendSession } from './worker-backend-session-records.js';
import { WorkerControlGatewayError } from './worker-control-gateway.js';

const IMAGE = `sha256:${'a'.repeat(64)}`;
const C_IMAGE = `sha256:${'c'.repeat(64)}`;
const B_NETWORK = [
  {
    id: 'custody-b-packages',
    host: 'packages.example.com',
    port: 443,
    protocol: 'rest' as const,
    purpose: 'Read packages for participant B only.',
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

/** Creates a Workspace grant that authorizes every AgentSession of the fixture Agent. */
async function createSharedAgentGrant(coreDb: CoreDb) {
  const referenceId = testEntityId('vault', 'custody-w2-shared');
  const grantId = testEntityId('grant', 'custody-w2-shared');
  await createVaultReference(coreDb, {
    referenceId,
    ownerScope: 'workspace',
    workspaceId: DEMO_WORKSPACE_ID,
    displayName: 'Custody shared Provider key',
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
    allowedInjectionPaths: ['gateway-only'],
  });
  return grantId;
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

/** Resources of one participant; `C` keeps B's resources on a changed Worker image. */
type Resources = 'A' | 'B' | 'C';

/**
 * Creates one Workspace Thread whose runtime configuration changes from A's resources to B's.
 * A and B share the Worker image, so only resources change; C changes the physical image.
 */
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
  const base = loadRuntimeConfig(dataRoot);
  const snapshot = (resources: Resources): RuntimeConfigSnapshot => {
    const manifest = createTestAgentSetup({
      imageRef: resources === 'C' ? C_IMAGE : IMAGE,
      requiredCapabilities: ['trusted-worker-inference-relay'],
      ...(resources === 'A' ? {} : { network: B_NETWORK, mcpIds: ['custody-b-echo'] }),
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
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Custody witness',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
      workspaceMcpServerCatalogs:
        resources === 'A'
          ? []
          : [
              {
                catalog: B_MCP,
                path: join(dataRoot, 'catalog.json'),
                workspaceId: DEMO_WORKSPACE_ID,
              },
            ],
    });
  };
  let configuration = snapshot('A');
  const native = await createNativeTaskAdmissionFixture(coreDb, store, {
    readRuntimeConfig: () => configuration,
  });
  let ordinal = 0;
  const joins: Array<() => Promise<void>> = [];
  return {
    coreDb,
    native,
    ownerUserId,
    store,
    /** Admits the next sequential participant on the same Thread with its own resources. */
    async admit(participant: Resources) {
      configuration = snapshot(participant);
      const index = ordinal++;
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:custody-${label}-${index}`,
        requestId: testEntityId('tu', `custody-${label}-request-${index}`).slice(3),
        requestedAgentId: configuration.agentManifests[0]!.id,
        workspaceId: DEMO_WORKSPACE_ID,
        threadId,
        turnId: testEntityId('tu', `custody-${label}-turn-${index}`),
        text: `Participant ${participant} writes its Turn output.`,
        triggerActor: { kind: 'user', id: ownerUserId },
      });
      await publishAdmission(store, entry);
      const agentSessionId = testEntityId('as', `custody-${label}-${participant}`);
      const admitted = await native.admitTurn(entry, {
        attemptId: testEntityId('attempt', `custody-${label}-${participant}`),
        agentSessionId,
        candidateAgentSessionId: agentSessionId,
      });
      joins.push(admitted.cleanup);
      const token = native.executionFor(entry.turnId).workerControlToken;
      if (!token) throw new Error(`Custody fixture has no route token for ${participant}.`);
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
      await shutdownControlStoreWorkerClient();
      await disposeTestStore(dataRoot, coreDb);
    },
  };
}

describe('custody warm participant switch witnesses', () => {
  it('W1 B takes over the warm incarnation with its own permissions and MCP configuration, and A work stays intact', async () => {
    const fixture = await createWarmSwitchFixture('w1');
    try {
      const a = await fixture.admit('A');
      const incarnation = fixture.incarnationOf(a.attempt.attemptId);
      await a.complete();
      const b = await fixture.admit('B');

      expect(fixture.incarnationOf(b.attempt.attemptId)).toBe(incarnation);
      expect(fixture.effects('sandbox.create')).toHaveLength(1);
      expect(fixture.effects('sandbox.delete')).toEqual([]);
      // B's resources are in B's launch package and in what B's route serves before B's first command.
      const served = JSON.stringify(
        fixture.native.workerControlGateway.authenticatePackageToken(b.authorization)
      );
      for (const pkg of [JSON.stringify(b.pkg), served]) {
        expect(pkg).toContain('packages.example.com');
        expect(pkg).toContain('custody-b-echo');
      }
      expect(JSON.stringify(a.pkg)).not.toContain('custody-b-echo');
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

  it('W2 after turnover A route authority is refused with no package bytes and B grant stays live', async () => {
    const fixture = await createWarmSwitchFixture('w2');
    try {
      const shared = await createSharedAgentGrant(fixture.coreDb);
      const a = await fixture.admit('A');
      const incarnation = fixture.incarnationOf(a.attempt.attemptId);
      await a.complete();
      const b = await fixture.admit('B');

      expect(fixture.incarnationOf(b.attempt.attemptId)).toBe(incarnation);
      // One token gate serves the inference Gateway, MCP routes and the credential helper.
      let served: unknown;
      let refusal: unknown;
      try {
        served = fixture.native.workerControlGateway.authenticatePackageToken(a.authorization);
      } catch (error) {
        refusal = error;
      }
      expect(served).toBeUndefined();
      expect(refusal).toBeInstanceOf(WorkerControlGatewayError);
      expect((refusal as WorkerControlGatewayError).status).toBeGreaterThanOrEqual(400);
      expect(
        fixture.native.workerControlGateway.authenticatePackageToken(b.authorization).scope
      ).toMatchObject({ agentSessionId: b.agentSessionId });
      expect(getVaultGrant(fixture.coreDb, shared)?.status).toBe('active');
    } finally {
      await fixture.dispose();
    }
  }, 60_000);

  it('W3 a resource-only change releases nothing and a physical Stop releases only the original incarnation and writer', async () => {
    const fixture = await createWarmSwitchFixture('w3');
    try {
      const a = await fixture.admit('A');
      const incarnation = fixture.incarnationOf(a.attempt.attemptId);
      const aRow = fixture.participant(a.agentSessionId);
      await a.complete();
      const b = await fixture.admit('B');

      expect(fixture.effects('sandbox.delete')).toEqual([]);
      expect(fixture.effects('bridge.close')).toEqual([]);
      expect(fixture.participant(b.agentSessionId)?.attachment_generation).toBe(
        aRow?.attachment_generation
      );
      await b.complete();

      // A changed Worker image changes the physical envelope and keeps the existing Stop path.
      const c = await fixture.admit('C');
      expect(fixture.effects('sandbox.delete').map((effect) => effect.input.incarnationId)).toEqual(
        [incarnation]
      );
      expect(fixture.incarnationOf(c.attempt.attemptId)).not.toBe(incarnation);
      expect(fixture.participant(c.agentSessionId)).toMatchObject({
        storage_ref: aRow?.storage_ref,
        attachment_generation: Number(aRow?.attachment_generation) + 1,
      });
    } finally {
      await fixture.dispose();
    }
  }, 90_000);
});
