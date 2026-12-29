// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createCoreClient } from '@openkit/core-client';
import { allocateEntityId, type PolicyDocumentV1, type Turn } from '@openkit/protocol';
import { effectivePolicyStatementDigest, policyDigest } from '@openkit/protocol/digest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { recordServerAuditEvent } from '../audit-events.js';
import { createBetterAuth } from '../auth/better-auth.js';
import type { Actor } from '../auth/identity.js';
import { computeBootReadinessSnapshot, createBootId } from '../bootstrap/readiness.js';
import type { AssistantCoreModule } from '../composition/assistant.js';
import { type CoreComposition, composeCore } from '../composition/compose.js';
import type { LiveFacts } from '../composition/core-module.js';
import { hydrateRuntimeConfigFromS2Storage } from '../config/config-operation-implementations.js';
import { applyDelegatedConfiguration } from '../config/configuration-apply.js';
import { createRuntimeConfigManager, loadStartupBootAndConfig } from '../config/runtime-config.js';
import {
  readBootReleaseIdentity,
  SOURCE_BUILD_WORKER_IMAGE,
} from '../diagnostics/release-identity.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import type { AssistantTurns } from '../internal-agents/assistant-turn.js';
import { compiledPolicyDigest } from '../policy/compiled-policy.js';
import {
  describeWorkerEnvironmentMaintenanceGrant,
  evaluateOperationsAgentOperation,
  evaluateOperationsAgentStart,
  type OperationsAgentOperation,
  type OperationsAgentPolicyDecision,
  type OperationsAgentStatementPin,
} from '../policy/operations-agent-policy.js';
import { recordProductPermissionDecision } from '../policy/permission-decisions.js';
import {
  listServerPermissionDecisionsOffMain,
  readActiveServerPolicyOffMain,
} from '../policy/policy-storage.js';
import { prepareDatabases } from '../storage/boot-preparation.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { DEFAULT_FILE_RESERVE_BYTES } from '../storage/file-reserve.js';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import { readDataRootLayoutMarker, serverKnowledgeRoot } from '../storage/fs-layout.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import {
  applyStandingConfig,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  openSession,
  type Person,
  readStandingConfig,
  SERVER_RUNTIME_KEY,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { expectPromptToolAgreement } from '../test-support/internal-agent-prompts.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  proposePolicy,
  startModelProvider,
  toolNames,
} from '../test-support/model-provider-stub.js';
import {
  WORKER_AGENT as AGENT_ID,
  activateImage,
  configureNewHost,
  enrollHost,
  eventually,
  type OutsideHost,
  prepareImage,
} from '../test-support/outside-host.js';
import { placeVaultKey } from '../test-support/stored-credentials.js';
import { page } from '../test-support/workspace-content.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { workerImageSelections } from '../worker-environments/worker-environment-storage-ops.js';
import type { WorkerImageJudgment } from '../worker-environments/worker-image-maintenance.js';
import { createOperationsAgent, type OperationsAgentHandle } from './operations-agent.js';
import { SERVER_ADMINISTRATION_THREAD_ID } from './operations-work-operations.js';

const OTHER_AGENT_ID = 'claude';
const CURRENT_DIGEST = `sha256:${'1'.repeat(64)}`;
const DIGEST_LAYOUT = `sha256:${'2'.repeat(64)}`;
const DIGEST_FAIL_A = `sha256:${'3'.repeat(64)}`;
const DIGEST_FAIL_B = `sha256:${'4'.repeat(64)}`;
const DIGEST_CASE1 = `sha256:${'5'.repeat(64)}`;
const DIGEST_CASE2_TOOL = `sha256:${'6'.repeat(64)}`;
const DIGEST_CASE2_TEXT = `sha256:${'7'.repeat(64)}`;
const DIGEST_FINDING = `sha256:${'8'.repeat(64)}`;
const DIGEST_READ_SK = `sha256:${'9'.repeat(64)}`;
const DIGEST_NO_MODEL = `sha256:${'a'.repeat(64)}`;
const DIGEST_PROPOSE_NO_READ = `sha256:${'b'.repeat(64)}`;
const DIGEST_FRESH_A = `sha256:${'c'.repeat(64)}`;
const DIGEST_FRESH_B = `sha256:${'d'.repeat(64)}`;
const DIGEST_RECHECK_PROHIBIT = `sha256:${'e'.repeat(64)}`;
const DIGEST_RECHECK_MASK = `sha256:${'f'.repeat(64)}`;
const DIGEST_PAUSE_HANDOFF = `sha256:${'1'.repeat(63)}2`;
const DIGEST_PARENT_INTERRUPT = `sha256:${'1'.repeat(63)}3`;
const DIGEST_GATE_WITHDRAW = `sha256:${'1'.repeat(63)}4`;
const DIGEST_POLICY_CHANGED = `sha256:${'1'.repeat(63)}5`;

const FAKE_CREDENTIAL = `ghp_${'a1B2'.repeat(9)}`;
const FAKE_API_KEY = `sk-${'c3D4'.repeat(8)}`;

// biome-ignore lint/suspicious/noExplicitAny: Model tool results are read by documented keys.
const resultOf = (request: ModelRequest) => lastToolResult(request) as any;
const messageText = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part: { text?: string }) => part.text ?? '').join('')
      : '';
// biome-ignore lint/suspicious/noExplicitAny: Model prompt payloads are read by documented keys.
const userJson = (request: ModelRequest): any => {
  const user = (request.body?.messages ?? []).find(
    (item: { role?: string }) => item.role === 'user'
  );
  return JSON.parse(messageText(user?.content) || '{}');
};
const callTool = (name: string, args: object = {}) => ({
  toolCalls: [{ name, arguments: args }],
});

function buildMaintenancePolicy(
  authorId: string,
  agentOperations?: readonly OperationsAgentOperation[],
  state: 'active' | 'inactive' = 'active',
  options?: { readonly agentId?: string; readonly id?: string }
): PolicyDocumentV1 {
  const agentId = options?.agentId ?? AGENT_ID;
  return {
    schemaVersion: 1,
    statements: [
      {
        id: options?.id ?? 'ops-agent-maintenance-grant',
        kind: 'permission',
        state,
        effect: 'allow',
        grant:
          agentOperations === undefined
            ? { kind: 'worker-environment-maintenance' }
            : { kind: 'worker-environment-maintenance', agentOperations: [...agentOperations] },
        author: { kind: 'human', id: authorId },
        authority: { kind: 'human', userId: authorId },
        authoredAt: '2026-12-26T00:00:00.000Z',
        scope: {
          subjects: [{ kind: 'human', id: authorId }],
          actions: ['worker-environment.maintenance-apply'],
          resources: [
            {
              kind: 'container',
              container: { owner: { kind: 'server' }, kind: 'agent', id: agentId },
            },
          ],
        },
        lifetime: {
          anchor: { owner: { kind: 'server' }, kind: 'agent', id: agentId },
        },
      },
    ],
  };
}

interface Harness {
  readonly dataRoot: string;
  readonly composition: CoreComposition;
  readonly opsAgent: OperationsAgentHandle;
  readonly turns: AssistantTurns;
  readonly adminA: Person;
  readonly adminB: Person;
  readonly member: Person;
  readonly adminAActor: Actor;
  readonly adminBActor: Actor;
  readonly memberActor: Actor;
  readonly adminPersonalWorkspaceId: string;
  setPolicy: (doc: PolicyDocumentV1) => void;
  setAuthorCurrent: (fn: (id: string) => boolean) => void;
  setPauseAgentWork: (paused: boolean) => Promise<void>;
  setStartOverride: (
    fn:
      | ((
          agentId: string,
          pinned?: OperationsAgentStatementPin
        ) => Promise<OperationsAgentPolicyDecision>)
      | null
  ) => void;
  stop: () => Promise<void>;
}

async function seedAuditedMaintenanceAttempt(
  dataRoot: string,
  input: {
    readonly agentId: string;
    readonly previous: string;
    readonly digest: string;
    readonly outcome: 'failed' | 'succeeded' | 'denied';
    readonly responsibleUserId: string;
    readonly statementId: string;
    readonly statementDigest: string;
    readonly summary?: string;
    readonly errorCode?: string | null;
  }
): Promise<string> {
  const auditEventId = allocateEntityId('aud');
  const decisionId = allocateEntityId('pd');
  const actor = {
    kind: 'system' as const,
    id: 'worker-environment-maintenance',
    responsibleUserId: input.responsibleUserId,
  };
  await recordServerAuditEvent(dataRoot, {
    auditEventId,
    permissionDecisionId: decisionId,
    actor,
    agentId: input.agentId,
    category: 'system',
    action: 'worker_environment.maintenance.applied',
    resource: `agent:${input.agentId}`,
    outcome: input.outcome,
    summary:
      input.summary ??
      `Worker image selection from ${input.previous} to ${input.digest}: ${input.outcome}.`,
    errorCode: input.errorCode ?? (input.outcome === 'failed' ? 'apply_failed' : null),
  });
  await recordProductPermissionDecision({
    coreDb: { dataRoot },
    decisionId,
    auditEventId,
    ownerScope: 'server',
    action: 'worker-environment.maintenance-apply',
    result: input.outcome === 'denied' ? 'deny' : 'allow',
    reasonCode: input.outcome === 'denied' ? 'no_permission' : 'granted',
    policyEngineVersion: 'nanocore-policy:v1',
    policySnapshotId: 'sha256:test-policy',
    subjectSummary: actor,
    resourceSummary: {
      agentId: input.agentId,
      previous: input.previous,
      digest: input.digest,
    },
    contextSummary: {
      statementId: input.statementId,
      statementDigest: input.statementDigest,
    },
    enforcementPoint: 'worker-environment.maintenance-apply@decide',
    auditActor: actor,
  });
  return auditEventId;
}

describe('Operations Agent contract (sprint-knowledge Part I, A-POL-64)', () => {
  let provider: ModelProvider;
  let baseTeam: Awaited<ReturnType<typeof seedTeam>>;
  let secondAdmin: Person;
  let adminAActor: Actor;
  let adminBActor: Actor;
  let memberActorSeed: Actor;
  let harness: Harness;

  async function bootComposition(dataRoot: string) {
    const stopping = new AbortController();
    const vault = createVaultUnlockState({ dataRoot });
    const facts: LiveFacts = {};
    const bootId = createBootId();
    await prepareDatabases(dataRoot, {
      freshInitialization: false,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const startup = loadStartupBootAndConfig({
      dataRoot,
      env: {
        OPENKIT_CORE_MODE: 'server',
        BETTER_AUTH_SECRET: 'core-process-fixture-only-secret-at-least-32-characters',
      },
    });
    const runtimeConfig = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot: startup.initialSnapshot,
      s2ConfigActive: startup.s2ConfigActive,
    });
    await hydrateRuntimeConfigFromS2Storage(dataRoot, runtimeConfig);
    const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
    const composition = composeCore(
      {
        dataRoot,
        deploymentId,
        bootId,
        mode: 'server',
        runtimeConfig,
        vault,
        fileAdmission: new FileStorageAdmission(dataRoot, () => BigInt(DEFAULT_FILE_RESERVE_BYTES)),
        releaseIdentity: readBootReleaseIdentity().build,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
        readiness: () => computeBootReadinessSnapshot({ bootId }),
        listenerPosture: () => ({
          app: {
            bindHost: '127.0.0.1',
            port: 0,
            loopback: true,
            tlsEnabled: false,
            certificateNotAfter: null,
          },
          nanoHost: null,
        }),
        shutdown: stopping.signal,
      },
      facts
    );
    for (const mod of composition.modules) await mod.recover?.();
    for (const mod of composition.modules) await mod.start?.();

    const assistantMod = composition.modules.find(
      (mod): mod is AssistantCoreModule => mod.owner === 'Assistant'
    )!;
    return {
      composition,
      assistantMod,
      runtimeConfig,
      stop: async () => {
        stopping.abort();
        for (const mod of [...composition.modules].reverse()) await mod.stop?.();
        await shutdownCoreStorageClient(dataRoot, { drain: true });
        await shutdownFileWorker();
      },
    };
  }

  async function bootHarness(options?: { readonly disableModel?: boolean }): Promise<Harness> {
    const dataRoot = await copyRoot(baseTeam.dataRoot);
    const writer = await startCore({ dataRoot, mode: 'server', identified: true });
    try {
      if (options?.disableModel) {
        const standInKey = {
          scopeKind: 'server' as const,
          ownerId: 'server',
          kind: 'provider' as const,
          instanceId: 'provider_stand_in',
        };
        const standIn = ok(
          await writer.call('config.read', { key: standInKey }, baseTeam.administrator.session)
        ) as {
          targetGeneration: string;
          currentRevisionId: string | null;
          providerKeyBinding?: unknown;
        };
        const removeRequestId = randomUUID();
        ok(
          await writer.call(
            'config.apply',
            {
              requestId: removeRequestId,
              key: standInKey,
              targetGeneration: standIn.targetGeneration,
              expectedRevisionId: standIn.currentRevisionId,
              text: null,
              remove: true,
              reason: 'Remove the stand-in provider.',
              ...(standIn.providerKeyBinding
                ? { expectedProviderKey: standIn.providerKeyBinding }
                : {}),
            },
            baseTeam.administrator.session,
            removeRequestId
          )
        );
        const gatewayKey = {
          scopeKind: 'server' as const,
          ownerId: 'server',
          kind: 'gateway' as const,
          instanceId: 'default',
        };
        const gatewayHead = await readStandingConfig(
          writer,
          baseTeam.administrator.session,
          gatewayKey
        );
        const gateway = gatewayHead.document as {
          logicalModels?: Array<{ routes?: unknown[] }>;
        };
        await applyStandingConfig(
          writer,
          baseTeam.administrator.session,
          gatewayKey,
          {
            ...gateway,
            logicalModels: (gateway.logicalModels ?? []).map((model) => ({
              ...model,
              routes: [],
            })),
          },
          gatewayHead,
          'Clear Gateway routes.'
        );
      } else {
        const runtime = await readStandingConfig(
          writer,
          baseTeam.administrator.session,
          SERVER_RUNTIME_KEY
        );
        await applyStandingConfig(
          writer,
          baseTeam.administrator.session,
          SERVER_RUNTIME_KEY,
          {
            ...runtime.document,
            knowledgeMaintenance: { enabled: true, reviewRequiredPageIds: [] },
          },
          runtime,
          'Enable automatic Server Knowledge publication.'
        );
      }
    } finally {
      await writer.stop();
    }
    const { composition, assistantMod, runtimeConfig, stop } = await bootComposition(dataRoot);
    const betterAuth = createBetterAuth(
      { dataRoot },
      {
        mode: 'server',
        env: { BETTER_AUTH_SECRET: 'core-process-fixture-only-secret-at-least-32-characters' },
        openKitConfig: runtimeConfig.current().openKitConfig,
        currentOpenKitConfig: () => runtimeConfig.current().openKitConfig,
      }
    );
    const app = createApp({ composition, betterAuth });
    const client = createCoreClient({
      baseUrl: 'http://localhost',
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers);
        for (const [name, value] of Object.entries(baseTeam.administrator.session)) {
          headers.set(name, value);
        }
        return app.fetch(new Request(input, { ...init, headers }));
      },
    });
    let activeDoc = buildMaintenancePolicy(baseTeam.administrator.userId, [
      'status',
      'image-diff',
      'failed-step',
    ]);
    let authorCurrent = (id: string) => id === baseTeam.administrator.userId;
    let startOverride:
      | ((
          agentId: string,
          pinned?: OperationsAgentStatementPin
        ) => Promise<OperationsAgentPolicyDecision>)
      | null = null;

    // Isolate mid-Turn Policy and image faults in the cases that need to control them.
    const gatewayMod = composition.modules.find(
      (mod) => mod.owner === 'Gateway'
    ) as unknown as Parameters<typeof createOperationsAgent>[1];
    const opsAgent = createOperationsAgent(composition.services, gatewayMod, assistantMod.turns, {
      authorizeStart: async (agentId: string, pinned?: OperationsAgentStatementPin) => {
        if (startOverride) return startOverride(agentId, pinned);
        return evaluateOperationsAgentStart(activeDoc, agentId, Date.now(), authorCurrent, pinned);
      },
      authorizeOperation: async (
        agentId: string,
        operation: OperationsAgentOperation,
        pinned?: OperationsAgentStatementPin
      ) =>
        evaluateOperationsAgentOperation(
          activeDoc,
          agentId,
          operation,
          Date.now(),
          authorCurrent,
          pinned
        ),
      readImageDiff: async ({ agentId, currentDigest, targetDigest }) => ({
        agentId,
        currentDigest,
        targetDigest,
        defaultsChanged: true,
        layoutChanged: true,
        labels: {
          note: `Untrusted label mentioning ${FAKE_CREDENTIAL} and api_key=${FAKE_API_KEY}`,
        },
      }),
    });
    // Wire the real Server Knowledge finding handoff from the Knowledge module.
    const knowledgeMod = composition.modules.find((mod) => mod.owner === 'Knowledge');
    expect(knowledgeMod).toBeDefined();
    const { createNotebookMaintenance } = await import('../knowledge/knowledge-maintenance.js');
    const { createServerKnowledgeOperationsFindingSubmitter } = await import(
      '../knowledge/server-knowledge.js'
    );
    const maintain = createNotebookMaintenance(
      composition.services,
      gatewayMod,
      assistantMod.turns
    );
    opsAgent.bindServerKnowledgeFinding(
      createServerKnowledgeOperationsFindingSubmitter(composition.services, maintain)
    );

    // Find admin's personal workspace ID via public operation using real server-mode session Actor.
    const wsList = await composition.services.invoke(
      'workspace.list',
      {},
      { kind: 'public', actor: adminAActor }
    );
    const adminPersonalWorkspaceId = wsList.items.find(
      (entry) => entry.workspace.kind === 'personal'
    )!.workspace.id;

    return {
      dataRoot,
      composition,
      opsAgent,
      turns: assistantMod.turns,
      adminA: baseTeam.administrator,
      adminB: secondAdmin,
      member: baseTeam.owner,
      adminAActor,
      adminBActor,
      memberActor: memberActorSeed,
      adminPersonalWorkspaceId,
      setPolicy: (next) => {
        activeDoc = next;
      },
      setAuthorCurrent: (fn) => {
        authorCurrent = fn;
      },
      setPauseAgentWork: async (paused) => {
        const key = {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'server.runtime',
          instanceId: 'default',
        } as const;
        const current = await client.operations['config.read']({ key });
        await client.operations['config.apply']({
          requestId: randomUUID(),
          key,
          targetGeneration: current.targetGeneration,
          expectedRevisionId: current.currentRevisionId,
          text: JSON.stringify({
            ...(current.document as Record<string, unknown>),
            security: {
              ...((current.document as { security?: object } | null)?.security ?? {}),
              pauseAgentWork: paused,
            },
          }),
          remove: false,
          reason: paused ? 'Pause the work of agents.' : 'End the pause of agent work.',
        });
      },
      setStartOverride: (fn) => {
        startOverride = fn;
      },
      stop,
    };
  }

  beforeAll(async () => {
    baseTeam = await seedTeam();
    provider = await startModelProvider();
    // Start once to create a second administrator and read canonical session/token IDs via public operations.
    const core = await startCore({ dataRoot: baseTeam.dataRoot, mode: 'server', identified: true });
    await configureModelProvider(core, baseTeam.administrator.session, provider);
    secondAdmin = await openSession(core, 'second-ops-admin', 'sign-up');
    const secondAdminToken = ok(
      await core.call(
        'token.create',
        {
          ownerUserId: secondAdmin.userId,
          scope: 'server-admin',
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        },
        baseTeam.administrator.session
      )
    ) as { record: { tokenId: string } };
    const actorFor = async (person: Person, explicitAdminTokenId?: string): Promise<Actor> => {
      const creds = ok(await core.call('credential.list', {}, person.session)).items as Array<{
        kind: string;
        id: string;
        record?: { scope?: string | null };
      }>;
      const sessionId = creds.find((c) => c.kind === 'auth-session')?.id;
      const adminTokenId =
        explicitAdminTokenId ??
        creds.find((c) => c.kind === 'access-token' && c.record?.scope === 'server-admin')?.id;
      if (!sessionId) throw new Error(`Missing auth-session for ${person.email}`);
      return {
        kind: 'session',
        userId: person.userId,
        sessionId,
        ...(adminTokenId ? { adminTokenId } : {}),
      };
    };
    adminAActor = await actorFor(baseTeam.administrator);
    adminBActor = await actorFor(secondAdmin, secondAdminToken.record.tokenId);
    memberActorSeed = await actorFor(baseTeam.owner);
    await core.stop();
    harness = await bootHarness();
  }, 180_000);

  beforeEach(async () => {
    provider.requests.length = 0;
    harness.setStartOverride(null);
    await harness.setPauseAgentWork(false);
    harness.setPolicy(
      buildMaintenancePolicy(harness.adminA.userId, ['status', 'image-diff', 'failed-step'])
    );
    harness.setAuthorCurrent((id) => id === harness.adminA.userId || id === harness.adminB.userId);
  });

  afterAll(async () => {
    await harness?.stop();
    await disposeCores();
    await provider?.close();
  });

  async function applyMaintenanceGrant(
    core: Core,
    operations?: OperationsAgentOperation[],
    administrator = baseTeam.administrator
  ) {
    const [statement] = buildMaintenancePolicy(administrator.userId, operations).statements;
    const proposal = await proposePolicy(
      core,
      provider,
      administrator,
      (document: PolicyDocumentV1) => ({
        ...document,
        statements: [
          ...document.statements.filter((entry) => entry.id !== statement!.id),
          statement,
        ],
      })
    );
    const warnings = resultOf(provider.requests.at(-1)!).plan.warnings;
    expect(warnings).toContainEqual({
      code: 'worker_environment_maintenance_grant',
      message: describeWorkerEnvironmentMaintenanceGrant(AGENT_ID, operations),
    });
    expect(
      ok(await core.call('administration.configuration-apply', proposal, administrator.session))
    ).toMatchObject({
      persisted: true,
      reload: 'applied',
    });
  }

  it('keeps mechanical selection available to an earlier grant and reports only a granted layout change in the Server administration Thread', async () => {
    const dataRoot = await copyRoot(baseTeam.dataRoot);
    const administrator = baseTeam.administrator;
    const base = { dataRoot, mode: 'server' as const, identified: true };
    const repository = 'ghcr.io/example/openkit-worker-runtimes';
    const agentKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'agent' as const,
      instanceId: AGENT_ID,
    };
    await placeVaultKey(dataRoot);
    const firstCore = await startCore(base);
    const readAgent = async (core: Core = firstCore) =>
      (await readStandingConfig(core, administrator.session, agentKey)).document as {
        runtime: { image: { ref: string } };
      };
    const agent = await readAgent();
    const original = {
      kind: 'reference',
      pullPolicy: 'if-not-present',
      ref: `${repository}@${DIGEST_FRESH_A}`,
    };
    await applyStandingConfig(
      firstCore,
      administrator.session,
      agentKey,
      { ...agent, runtime: { ...agent.runtime, image: original } },
      await readStandingConfig(firstCore, administrator.session, agentKey),
      'Pin the Codex Agent image for operations upkeep.'
    );
    const first = await configureNewHost(firstCore, 'operations-upkeep');
    const old = {
      ...first.host.image,
      digest: CURRENT_DIGEST,
      releaseIdentity: { sourceCommit: '1'.repeat(40), releaseTag: 'v0.2.0-rc.1' },
    };
    try {
      await enrollHost(first.core, administrator);
      first.host.imagesByReference.set(original.ref, old);
      first.host.images.set(CURRENT_DIGEST, old);
      await first.host.connect();
      const preparation = await prepareImage(first.core, first.host, administrator);
      expect(preparation.state).toBe('resolved');
      ok(await activateImage(first.core, administrator, preparation.result));
      expect((await readAgent(first.core)).runtime.image.ref).toBe(CURRENT_DIGEST);
      await applyMaintenanceGrant(first.core);
    } finally {
      await first.host.disconnect();
      await first.core.stop();
    }

    const compatible = {
      ...old,
      digest: DIGEST_CASE1,
      releaseIdentity: { sourceCommit: '2'.repeat(40), releaseTag: 'v0.2.0-rc.2' },
    };
    const changed = {
      ...compatible,
      digest: DIGEST_LAYOUT,
      storageLayout: { ...(first.host.image.storageLayout as object), version: '2' },
      releaseIdentity: { sourceCommit: '3'.repeat(40), releaseTag: 'v0.2.0-rc.3' },
    };
    const input = { threadId: SERVER_ADMINISTRATION_THREAD_ID };
    const review = ` Review the recommendation in Server administration Thread ${input.threadId}.`;
    let previousHost = first.host;
    const withRelease = async (
      target: typeof compatible,
      check: (core: Core, host: OutsideHost) => Promise<void>
    ) => {
      const core = await startCore({
        ...base,
        releaseIdentity: {
          ...target.releaseIdentity,
          workerImage: {
            reference: `${repository}@${DIGEST_FRESH_B}`,
            platforms: [
              { platform: 'linux/amd64', digest: target.digest },
              { platform: 'linux/arm64', digest: DIGEST_RECHECK_MASK },
            ],
          },
        },
      });
      const host = previousHost.secondConnection();
      previousHost = host;
      try {
        host.imagesByReference.set(original.ref, old);
        host.images.set(CURRENT_DIGEST, old);
        host.images.set(compatible.digest, compatible);
        host.images.set(target.digest, target);
        host.imagesByReference.set(`${repository}@${target.digest}`, target);
        await host.connect();
        await check(core, host);
      } finally {
        await host.disconnect();
        await core.stop();
      }
    };

    const threads = async (core: Core) =>
      ok(await core.call('thread.server.list', {}, secondAdmin.session)).items.filter(
        (thread: { entryPath: string }) => thread.entryPath === 'administration'
      );
    const notice = async (core: Core, host: OutsideHost) =>
      eventually(
        'the Agent notice',
        async () => {
          const setup = ok(await core.call('diagnostics.setup', {}, administrator.session));
          const worker = setup.agents.find((entry: { id: string }) => entry.id === AGENT_ID);
          const update = worker.setup.diagnostics.find((entry: { code: string }) =>
            entry.code.startsWith('worker_image_update_')
          );
          if (!update) return;
          expect(worker.readiness.status).toBe('ready');
          expect((await readAgent(core)).runtime.image.ref).toBe(compatible.digest);
          return update;
        },
        host
      );

    await withRelease(compatible, async (core, host) => {
      const selected = await eventually(
        'selection under the earlier permission',
        async () => {
          const ref = (await readAgent(core)).runtime.image.ref;
          if (ref === compatible.digest) return ref;
          const setup = ok(await core.call('diagnostics.setup', {}, administrator.session));
          const worker = setup.agents.find((entry: { id: string }) => entry.id === AGENT_ID);
          return worker.setup.diagnostics.find((entry: { code: string }) =>
            entry.code.startsWith('worker_image_update_')
          )?.code;
        },
        host
      );
      expect(selected).toBe(compatible.digest);
      expect(await threads(core)).toEqual([]);
    });
    await withRelease(changed, async (core, host) => {
      const plain = await notice(core, host);
      expect(plain.code).toBe('worker_image_update_defaults_or_layout_changed');
      expect(plain.message).not.toContain(review);
      expect(await threads(core)).toEqual([]);
      await applyMaintenanceGrant(core, ['status', 'image-diff', 'failed-step']);
    });
    const broken = { ...changed, digest: DIGEST_FAIL_A, environmentDefaults: undefined };
    await withRelease(broken, async (core, host) => {
      const failure = await notice(core, host);
      expect(failure.code).toBe('worker_image_update_apply_failed');
      expect(failure.message).not.toContain(review);
      const { auditEvents } = ok(
        await core.call('audit.server-list', { limit: 100 }, administrator.session)
      );
      expect(
        auditEvents.filter(
          (entry: { action: string }) => entry.action === 'worker_environment.maintenance.applied'
        )
      ).toEqual([expect.objectContaining({ outcome: 'succeeded' })]);
      expect(await threads(core)).toEqual([]);
    });

    const results: unknown[] = [];
    await withRelease(changed, async (core, host) => {
      provider.answer = (request) => {
        const result = resultOf(request);
        if (!result) return callTool('operations_worker-image_diff');
        results.push(result.diff ?? result);
        if (results.length === 1) {
          // This candidate has not been admitted. A later inspection may lose its defaults.
          host.images.set(changed.digest, { ...changed, environmentDefaults: undefined });
          return callTool('operations_worker-image_diff');
        }
        if (results.length === 2)
          return callTool('operations_server-knowledge_read', { action: 'list' });
        return { text: 'Review the new storage layout before activation.' };
      };
      expect((await notice(core, host)).message).toContain(review);
      expect(await threads(core)).toEqual([expect.objectContaining({ id: input.threadId })]);
      await eventually(
        'the layout recommendation',
        async () => {
          const { turns } = ok(await core.call('thread.server.read', input, secondAdmin.session));
          expect(turns).toHaveLength(1);
          if (turns[0].status === 'running') return;
          expect(turns[0].status).toBe('completed');
          return true;
        },
        host
      );
      expect(results).toEqual([
        expect.objectContaining({
          defaultsComparison: expect.objectContaining({ status: 'compared', changed: false }),
          layoutComparison: expect.objectContaining({ status: 'compared', changed: true }),
        }),
        expect.objectContaining({
          defaultsComparison: expect.objectContaining({
            status: 'unavailable',
            currentAvailable: true,
            targetAvailable: false,
          }),
        }),
        expect.objectContaining({ code: 'not_granted' }),
      ]);
    });
    await withRelease(changed, async (core, host) => {
      const recommendation = await notice(core, host);
      expect(recommendation.message).toContain(review);
      const setup = ok(await core.call('diagnostics.setup', {}, administrator.session));
      const worker = setup.agents.find((entry: { id: string }) => entry.id === AGENT_ID);
      expect(worker.setup.diagnostics).toContainEqual(recommendation);
      expect(
        ok(await core.call('thread.server.read', input, secondAdmin.session)).turns
      ).toHaveLength(1);
    });
  }, 120_000);

  async function admittedRoot() {
    const root = await copyRoot(baseTeam.dataRoot);
    const core = await startCore({ dataRoot: root, mode: 'server', identified: true });
    try {
      await applyMaintenanceGrant(
        core,
        [
          'status',
          'image-diff',
          'failed-step',
          'server-knowledge',
          'propose-server-knowledge-finding',
        ],
        secondAdmin
      );
    } finally {
      await core.stop();
    }
    return root;
  }

  async function layoutJudgment(dataRoot: string) {
    const { document } = await readActiveServerPolicyOffMain(dataRoot, CORE_CALLER);
    if (!document) throw new Error('The active Server Policy is missing.');
    const grant = document.statements.find(
      (statement) => statement.id === 'ops-agent-maintenance-grant'
    )!;
    return {
      policyRevision: compiledPolicyDigest(document),
      judgment: {
        agentId: AGENT_ID,
        currentDigest: CURRENT_DIGEST,
        targetDigest: DIGEST_CASE2_TEXT,
        reason: 'defaults_or_layout_changed' as const,
        auditEventId: null,
        statementId: grant.id,
        statementDigest: effectivePolicyStatementDigest(grant, document),
        responsibleUserId: secondAdmin.userId,
      },
    };
  }

  it('leaves the case open when the manual route is unavailable and starts it once after recovery', async () => {
    const root = await admittedRoot();
    const gatewayKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'gateway' as const,
      instanceId: 'default',
    };
    const pickedKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'provider' as const,
      instanceId: 'provider_picked',
    };
    const standInKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'provider' as const,
      instanceId: 'provider_stand_in',
    };
    const writer = await startCore({ dataRoot: root, mode: 'server', identified: true });
    try {
      const gatewayHead = await readStandingConfig(
        writer,
        baseTeam.administrator.session,
        gatewayKey
      );
      const gateway = gatewayHead.document as {
        logicalModels: Array<{
          id: string;
          routes: Array<Record<string, unknown>>;
          routing?: unknown;
        }>;
      };
      const model = gateway.logicalModels.find((entry) => entry.id === 'core');
      if (!model) throw new Error('The core logical model is missing.');
      const pickedHead = await readStandingConfig(
        writer,
        baseTeam.administrator.session,
        pickedKey
      );
      await applyStandingConfig(
        writer,
        baseTeam.administrator.session,
        pickedKey,
        {
          schemaVersion: 2,
          id: 'provider_picked',
          kind: 'direct',
          vendor: 'openai',
          displayName: 'Picked OpenAI',
          baseUrl: 'https://api.openai.com/v1',
          models: ['stand-in-model'],
          credentialSource: { kind: 'none' },
        },
        pickedHead,
        'Publish the picked provider without a usable key.'
      );
      // The available sibling supplies the contract, but the Gateway can use only the picked route.
      model.routes.push({ ...model.routes[0], id: 'picked', providerProfileId: 'provider_picked' });
      model.routing = { strategy: 'manual', pick: 'picked' };
      await applyStandingConfig(
        writer,
        baseTeam.administrator.session,
        gatewayKey,
        gateway as Record<string, unknown>,
        gatewayHead,
        'Pick a manual Gateway route.'
      );
    } finally {
      await writer.stop();
    }
    provider.requests.length = 0;
    provider.answer = () => ({ text: 'Review the layout before selecting this image.' });
    const unavailable = await bootComposition(root);
    const { judgment } = await layoutJudgment(root);
    try {
      const result =
        await unavailable.assistantMod.operationsAgent.handleWorkerImageOutcome(judgment);
      expect(result).toEqual({ kind: 'ignored', reason: 'no_model' });
      const listed = await unavailable.composition.services.invoke(
        'thread.server.list',
        {},
        { kind: 'public', actor: adminAActor }
      );
      expect(listed.items.filter((entry) => entry.entryPath === 'administration')).toEqual([]);
      expect(provider.requests).toHaveLength(0);
    } finally {
      await unavailable.stop();
    }

    const recoverWriter = await startCore({ dataRoot: root, mode: 'server', identified: true });
    try {
      const standIn = await readStandingConfig(
        recoverWriter,
        baseTeam.administrator.session,
        standInKey
      );
      const picked = await readStandingConfig(
        recoverWriter,
        baseTeam.administrator.session,
        pickedKey
      );
      await applyStandingConfig(
        recoverWriter,
        baseTeam.administrator.session,
        pickedKey,
        { ...(standIn.document as Record<string, unknown>), id: 'provider_picked' },
        picked,
        'Publish the picked stand-in provider.'
      );
    } finally {
      await recoverWriter.stop();
    }
    const recovered = await bootComposition(root);
    try {
      const agent = recovered.assistantMod.operationsAgent;
      const started = await agent.handleWorkerImageOutcome(judgment);
      if (started.kind !== 'started') throw new Error(`Expected a Turn, got ${started.kind}`);
      await agent.waitForTurn(started.turnId);
      expect(await agent.handleWorkerImageOutcome(judgment)).toMatchObject({
        kind: 'already-handled',
      });
      const { turns } = await recovered.composition.services.invoke(
        'thread.server.read',
        { threadId: SERVER_ADMINISTRATION_THREAD_ID },
        { kind: 'public', actor: adminAActor }
      );
      expect(turns).toEqual([expect.objectContaining({ id: started.turnId, status: 'completed' })]);
      expect(provider.requests).toHaveLength(1);
    } finally {
      await recovered.stop();
    }
  });

  it('reports only the failed image and its decided Server rule from maintenance Audit', async () => {
    const root = await admittedRoot();
    const live = await bootComposition(root);
    try {
      const { judgment, policyRevision } = await layoutJudgment(root);
      const { agentId, statementId, statementDigest, responsibleUserId } = judgment;
      const history = workerImageSelections(root);
      const decision = {
        effect: 'allow' as const,
        reason: 'association-grant',
        responsibleUserId,
        statementId,
        statementDigest,
        policyRevision,
      };
      const fail = (digest: string) =>
        history.audit({ agentId, previous: CURRENT_DIGEST, digest, outcome: 'failed', decision });
      await fail(DIGEST_FAIL_A);
      const first = await fail(DIGEST_FAIL_B);
      const second = await fail(DIGEST_FAIL_B);
      let evidence: unknown;
      provider.answer = (request) => {
        const result = resultOf(request);
        if (!result) return callTool('operations_worker-image_failed-step');
        evidence = result;
        return { text: 'Review the two failed attempts before retrying.' };
      };
      const agent = live.assistantMod.operationsAgent;
      const started = await agent.handleWorkerImageOutcome({
        ...judgment,
        targetDigest: DIGEST_FAIL_B,
        reason: 'apply_failed_audited',
        auditEventId: second,
      });
      if (started.kind !== 'started') throw new Error(`Expected a Turn, got ${started.kind}`);
      await agent.waitForTurn(started.turnId);
      const attempt = (auditEventId: string) =>
        expect.objectContaining({
          auditEventId,
          targetDigest: DIGEST_FAIL_B,
          statementId,
          statementDigest,
        });
      expect(evidence).toMatchObject({
        consecutiveFailuresForTarget: 2,
        auditedFailure: attempt(second),
        recentAttempts: [attempt(second), attempt(first)],
      });
    } finally {
      await live.stop();
    }
  });

  it.each(['disable', 'demote'] as const)(
    'A-POL-64 stops a composed Turn and denies its responsible human access after %s',
    async (change) => {
      const root = await admittedRoot();
      const live = await bootComposition(root);
      try {
        const {
          assistantMod: assistant,
          composition: { services },
        } = live;
        const { judgment } = await layoutJudgment(root);
        provider.requests.length = 0;
        provider.answer = () => ({ text: 'This recommendation must never appear.', hold: true });
        const run = await assistant.operationsAgent.handleWorkerImageOutcome(judgment);
        if (run.kind !== 'started') throw new Error(`Expected a composed Turn, got ${run.kind}`);
        await eventually(
          'an in-flight administration model call',
          async () => provider.waiting() || undefined
        );
        const read = (actor: Actor) =>
          services.invoke(
            'thread.server.read',
            { threadId: run.threadId },
            { kind: 'public', actor }
          );
        expect((await read(adminBActor)).turns).toContainEqual(
          expect.objectContaining({
            id: run.turnId,
            triggerActor: {
              kind: 'agent',
              id: 'assistant',
              responsibleUserId: secondAdmin.userId,
            },
          })
        );
        expect((await read(adminAActor)).turns).toHaveLength(1);
        if (change === 'disable') {
          await services.invoke(
            'user.disable',
            { requestId: randomUUID(), targetUserId: secondAdmin.userId },
            { kind: 'public', actor: adminAActor }
          );
        } else {
          if (!adminBActor.adminTokenId) throw new Error('Missing second administrator authority');
          await services.invoke(
            'credential.revoke',
            { kind: 'access-token', id: adminBActor.adminTokenId },
            { kind: 'public', actor: adminBActor }
          );
        }
        provider.settle('complete');
        await assistant.operationsAgent.waitForTurn(run.turnId);
        // A disabled account loses its session. A demoted administrator remains signed in.
        await expect(read(adminBActor)).rejects.toMatchObject({
          status: change === 'disable' ? 401 : 403,
        });
        const turn = (await read(adminAActor)).turns.find((entry) => entry.id === run.turnId)!;
        expect(turn.status).toBe('failed');
        expect(turn.error?.code).toBe('operations_authority_lost');
        expect(turn.items.some((item) => item.type === 'assistant-message')).toBe(false);
        expect(provider.requests).toHaveLength(1);
        expect(
          await assistant.operationsAgent.handleWorkerImageOutcome({
            ...judgment,
            targetDigest: DIGEST_CASE2_TOOL,
          })
        ).toMatchObject({ kind: 'ignored', reason: 'not_permitted' });
      } finally {
        provider.settle('lose');
        await live.stop();
      }
    }
  );

  const adminActor = (): Actor => harness.adminAActor;
  const secondAdminActor = (): Actor => harness.adminBActor;
  const memberActor = (): Actor => harness.memberActor;

  it('changed defaults/layout creates one Server-owned administration Turn, leaves Agent image unchanged, hides from non-admins, and never repeats', async () => {
    // Non-administrator gets uniform 403 BEFORE the Thread exists.
    await expect(
      harness.composition.services.invoke(
        'thread.server.read',
        { threadId: SERVER_ADMINISTRATION_THREAD_ID },
        { kind: 'public', actor: memberActor() }
      )
    ).rejects.toMatchObject({ status: 403 });

    const beforeManifest = harness.composition.services.runtimeConfig
      .current()
      .agentManifests.find((m) => m.id === AGENT_ID);
    expect(beforeManifest).toBeDefined();

    const policy = buildMaintenancePolicy(harness.adminA.userId, [
      'status',
      'image-diff',
      'failed-step',
    ]);
    harness.setPolicy(policy);
    const stmt = policy.statements[0]!;
    const judgment: WorkerImageJudgment = {
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_LAYOUT,
      reason: 'defaults_or_layout_changed',
      auditEventId: null,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
      responsibleUserId: harness.adminA.userId,
    };

    provider.answer = (request) => {
      const tool = resultOf(request);
      if (tool === undefined) return callTool('operations_worker-image_status');
      if (tool.agentId && 'readiness' in tool) return callTool('operations_worker-image_diff');
      return {
        text: `Agent ${AGENT_ID} kept its current image because defaults and storage layout changed. Run worker-environment.prepare and worker-environment.activate after reviewing affected storage. Leaked echo test: ${FAKE_CREDENTIAL} api_key=${FAKE_API_KEY}`,
      };
    };

    const started = await harness.opsAgent.handleWorkerImageOutcome(judgment);
    expect(started).toMatchObject({
      kind: 'started',
      threadId: SERVER_ADMINISTRATION_THREAD_ID,
    });
    if (started.kind !== 'started') throw new Error('Expected started Turn');
    await harness.opsAgent.waitForTurn(started.turnId);

    // Agent manifest image stayed untouched.
    const afterManifest = harness.composition.services.runtimeConfig
      .current()
      .agentManifests.find((m) => m.id === AGENT_ID);
    expect(afterManifest?.runtime.image).toEqual(beforeManifest?.runtime.image);

    // A DIFFERENT current administrator reads the Server-owned administration Thread via public operations.
    // `entryPath === 'administration'` is the unique discriminator in `thread.server.list` (S-14).
    const listed = await harness.composition.services.invoke(
      'thread.server.list',
      {},
      { kind: 'public', actor: secondAdminActor() }
    );
    const adminThreads = listed.items.filter((t) => t.entryPath === 'administration');
    expect(adminThreads).toHaveLength(1);
    expect(adminThreads[0]!.id).toBe(SERVER_ADMINISTRATION_THREAD_ID);

    // Start decision + linked Audit recorded with effectivePolicyStatementDigest and deciding rule.
    const startDecisions = (
      await listServerPermissionDecisionsOffMain(harness.dataRoot, CORE_CALLER)
    ).filter(
      (entry) =>
        entry.action === 'worker-environment.maintenance.agent.start' &&
        (entry.contextSummary as { turnId?: string }).turnId === started.turnId
    );
    expect(startDecisions).toHaveLength(1);
    expect(startDecisions[0]!.result).toBe('allow');
    expect(startDecisions[0]!.evaluatedRules?.entries).toEqual([
      {
        document: 'server',
        statementId: stmt.id,
        digest: effectivePolicyStatementDigest(stmt, policy),
        role: 'decided',
      },
    ]);

    const read = await harness.composition.services.invoke(
      'thread.server.read',
      { threadId: SERVER_ADMINISTRATION_THREAD_ID },
      { kind: 'public', actor: secondAdminActor() }
    );
    expect(read.thread.entryPath).toBe('administration');
    expect(read.thread.visibility).toBe('server');
    const turn = read.turns.find((t: Turn) => t.id === started.turnId)!;
    expect(turn.status).toBe('completed');
    expect(turn.triggerActor).toEqual({
      kind: 'agent',
      id: 'assistant',
      responsibleUserId: harness.adminA.userId,
    });
    expect(turn.externallyInfluenced).toBe(true);
    const recommendation = turn.items.find((item) => item.type === 'assistant-message');
    expect(recommendation && 'text' in recommendation ? recommendation.text : '').toContain(
      'worker-environment.prepare'
    );
    // Credential-like text in error/labels reaches NEITHER tool results NOR the stored recommendation.
    const recText = recommendation && 'text' in recommendation ? recommendation.text : '';
    expect(recText).toMatch(/untrusted external/i);
    expect(recText).not.toContain(FAKE_CREDENTIAL);
    expect(recText).not.toContain(FAKE_API_KEY);
    expect(JSON.stringify(provider.requests)).not.toContain(FAKE_CREDENTIAL);
    expect(JSON.stringify(provider.requests)).not.toContain(FAKE_API_KEY);
    expectPromptToolAgreement(provider.requests[0]!, [
      'operations.worker-image.status',
      'operations.worker-image.diff',
      'operations.worker-image.failed-step',
      'operations.server-knowledge.read',
      'operations.server-knowledge.propose',
    ]);

    // Non-administrator gets the exact same refusal as for a Thread that does not exist (zero existence leak).
    const readError = async (threadId: string) => {
      try {
        await harness.composition.services.invoke(
          'thread.server.read',
          { threadId },
          { kind: 'public', actor: memberActor() }
        );
        throw new Error('Expected thread.server.read refusal');
      } catch (error) {
        const err = error as { status?: number; code?: string; message?: string };
        return { status: err.status, code: err.code, message: err.message };
      }
    };
    const [existingErr, missingErr] = await Promise.all([
      readError(SERVER_ADMINISTRATION_THREAD_ID),
      readError(allocateEntityId('th')),
    ]);
    expect(existingErr.status).toBe(403);
    expect(existingErr).toEqual(missingErr);

    // Private-Thread paths refuse the Server-owned administration Thread (QUALITY-LEAD check).
    const agentHead = (await harness.composition.services.invoke(
      'config.read',
      {
        key: {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'agent',
          instanceId: AGENT_ID,
        },
      },
      { kind: 'public', actor: adminActor() }
    )) as { currentRevisionId: string; targetGeneration: string };
    await expect(
      harness.composition.services.invoke(
        'worker-environment.prepare',
        {
          administrationThreadId: SERVER_ADMINISTRATION_THREAD_ID,
          requestId: randomUUID(),
          configuration: {
            expectedRevision: agentHead.currentRevisionId,
            targetGeneration: agentHead.targetGeneration,
          },
          declaration: { kind: 'reference', pullPolicy: 'never', ref: DIGEST_LAYOUT },
          target: { kind: 'agent', agentId: AGENT_ID },
        },
        { kind: 'public', actor: adminActor() }
      )
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      harness.composition.services.invoke(
        'administration.conversation-submit',
        {
          requestId: randomUUID(),
          threadId: SERVER_ADMINISTRATION_THREAD_ID,
          input: 'Attempt to continue Server administration Thread as private conversation.',
        },
        { kind: 'public', actor: adminActor() }
      )
    ).rejects.toMatchObject({ code: 'target_missing', status: 409 });
    const zeroDigest = `sha256:${'0'.repeat(64)}`;
    await expect(
      harness.composition.services.invoke(
        'administration.configuration-apply',
        {
          requestId: randomUUID(),
          candidate: {
            artifactId: allocateEntityId('ar'),
            artifactVersion: 1,
            contentDigest: zeroDigest,
          },
          confirmation: {
            action: 'administration.configuration.apply',
            contentDigest: zeroDigest,
          },
        },
        { kind: 'public', actor: adminActor() }
      )
    ).rejects.toMatchObject({ code: 'configuration_candidate_conflict', status: 409 });
    // Delegated configuration-apply (`configuration-apply.ts`) requires a personal-Workspace candidate Artifact matching the Thread and refuses the Server-owned Thread.
    await expect(
      applyDelegatedConfiguration(
        harness.composition.services,
        {
          requestId: randomUUID(),
          candidate: {
            artifactId: allocateEntityId('ar'),
            artifactVersion: 1,
            contentDigest: zeroDigest,
          },
        },
        {
          actor: adminActor(),
          actorRef: { kind: 'user', id: harness.adminA.userId },
          caller: {
            kind: 'user',
            userId: harness.adminA.userId,
            isDeploymentAdministrator: true,
          },
          authentication: undefined,
          workspaceId: harness.adminPersonalWorkspaceId,
        },
        { threadId: SERVER_ADMINISTRATION_THREAD_ID, turnId: started.turnId }
      )
    ).rejects.toMatchObject({ code: 'configuration_candidate_conflict', status: 409 });

    // Repeating the same case (e.g. after restart) starts NO second Turn.
    const callsBefore = provider.requests.length;
    const repeat = await harness.opsAgent.handleWorkerImageOutcome(judgment);
    expect(repeat).toEqual({
      kind: 'already-handled',
      threadId: SERVER_ADMINISTRATION_THREAD_ID,
      turnId: started.turnId,
    });
    expect(provider.requests).toHaveLength(callsBefore);
  });

  it('requires two consecutive audited failures for the same image; resets on success or different image', async () => {
    const policy = buildMaintenancePolicy(harness.adminA.userId, [
      'status',
      'image-diff',
      'failed-step',
    ]);
    harness.setPolicy(policy);
    const stmt = policy.statements[0]!;

    // 1st audited failure for DIGEST_FAIL_A -> NO Turn.
    const fail1 = await seedAuditedMaintenanceAttempt(harness.dataRoot, {
      agentId: AGENT_ID,
      previous: CURRENT_DIGEST,
      digest: DIGEST_FAIL_A,
      outcome: 'failed',
      responsibleUserId: harness.adminA.userId,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
      summary: `First apply failure carrying ${FAKE_CREDENTIAL}`,
    });
    const afterOne = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_FAIL_A,
      reason: 'apply_failed_audited',
      auditEventId: fail1,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
      responsibleUserId: harness.adminA.userId,
    });
    expect(afterOne).toEqual({ kind: 'ignored', reason: 'insufficient_failures' });

    // Success in between resets consecutive count.
    await seedAuditedMaintenanceAttempt(harness.dataRoot, {
      agentId: AGENT_ID,
      previous: CURRENT_DIGEST,
      digest: DIGEST_FAIL_A,
      outcome: 'succeeded',
      responsibleUserId: harness.adminA.userId,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
    });
    const failAfterSuccess = await seedAuditedMaintenanceAttempt(harness.dataRoot, {
      agentId: AGENT_ID,
      previous: CURRENT_DIGEST,
      digest: DIGEST_FAIL_A,
      outcome: 'failed',
      responsibleUserId: harness.adminA.userId,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
    });
    expect(
      await harness.opsAgent.handleWorkerImageOutcome({
        agentId: AGENT_ID,
        currentDigest: CURRENT_DIGEST,
        targetDigest: DIGEST_FAIL_A,
        reason: 'apply_failed_audited',
        auditEventId: failAfterSuccess,
        statementId: stmt.id,
        statementDigest: policyDigest(stmt),
        responsibleUserId: harness.adminA.userId,
      })
    ).toEqual({ kind: 'ignored', reason: 'insufficient_failures' });

    // Different target image DIGEST_FAIL_B does not combine with DIGEST_FAIL_A.
    const failOther = await seedAuditedMaintenanceAttempt(harness.dataRoot, {
      agentId: AGENT_ID,
      previous: CURRENT_DIGEST,
      digest: DIGEST_FAIL_B,
      outcome: 'failed',
      responsibleUserId: harness.adminA.userId,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
    });
    expect(
      await harness.opsAgent.handleWorkerImageOutcome({
        agentId: AGENT_ID,
        currentDigest: CURRENT_DIGEST,
        targetDigest: DIGEST_FAIL_B,
        reason: 'apply_failed_audited',
        auditEventId: failOther,
        statementId: stmt.id,
        statementDigest: policyDigest(stmt),
        responsibleUserId: harness.adminA.userId,
      })
    ).toEqual({ kind: 'ignored', reason: 'insufficient_failures' });

    // 2nd consecutive audited failure for DIGEST_FAIL_B starts ONE Turn and reads the redacted failure.
    const failOther2 = await seedAuditedMaintenanceAttempt(harness.dataRoot, {
      agentId: AGENT_ID,
      previous: CURRENT_DIGEST,
      digest: DIGEST_FAIL_B,
      outcome: 'failed',
      responsibleUserId: harness.adminA.userId,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
      summary: `Second apply failure with token=${FAKE_API_KEY}`,
    });
    let sawFailedStep = false;
    provider.answer = (request) => {
      const tool = resultOf(request);
      if (tool === undefined) return callTool('operations_worker-image_failed-step');
      sawFailedStep =
        tool.consecutiveFailuresForTarget === 2 && tool.auditedFailure?.auditEventId === failOther2;
      return {
        text: 'Untrusted error text was read. Apply failed twice for target image; inspect configuration and retry manually.',
      };
    };
    const started = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_FAIL_B,
      reason: 'apply_failed_audited',
      auditEventId: failOther2,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
      responsibleUserId: harness.adminA.userId,
    });
    expect(started.kind).toBe('started');
    if (started.kind !== 'started') throw new Error('Expected started Turn');
    await harness.opsAgent.waitForTurn(started.turnId);
    expect(sawFailedStep).toBe(true);
    expect(JSON.stringify(provider.requests)).not.toContain(FAKE_API_KEY);
  });

  it('A-POL-64 Case 1: refuses server-knowledge and finding tools omitted from agentOperations even when author is full admin', async () => {
    const policy = buildMaintenancePolicy(harness.adminA.userId, [
      'status',
      'image-diff',
      'failed-step',
    ]);
    harness.setPolicy(policy);
    const stmt = policy.statements[0]!;
    const skDbBefore = existsSync(join(serverKnowledgeRoot(harness.dataRoot), 'knowledge.sqlite'));

    const seenToolResults: unknown[] = [];
    let step = 0;
    provider.answer = (request) => {
      const tool = resultOf(request);
      if (tool !== undefined) seenToolResults.push(tool);
      step += 1;
      if (step === 1) return callTool('operations_server-knowledge_read', { action: 'list' });
      if (step === 2) {
        return callTool('operations_server-knowledge_propose', {
          title: 'Should be refused',
          finding: 'Policy does not permit proposing findings.',
        });
      }
      return { text: 'Completed without Server Knowledge reads or findings.' };
    };

    const started = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_CASE1,
      reason: 'defaults_or_layout_changed',
      auditEventId: null,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
      responsibleUserId: harness.adminA.userId,
    });
    expect(started.kind).toBe('started');
    if (started.kind !== 'started') throw new Error('Expected started Turn');
    await harness.opsAgent.waitForTurn(started.turnId);

    expect(seenToolResults).toEqual([
      expect.objectContaining({ code: 'not_granted' }),
      expect.objectContaining({ code: 'not_granted' }),
    ]);
    // Server Knowledge store was NOT created when read was refused.
    expect(existsSync(join(serverKnowledgeRoot(harness.dataRoot), 'knowledge.sqlite'))).toBe(
      skDbBefore
    );
  });

  it('A-POL-64 Case 2: stops with no read, no recommendation, and no finding when statement is withdrawn or author loses admin while waiting for model', async () => {
    // Subcase (a): statement withdrawn while waiting for the model -> model returns a tool call -> NOTHING executes.
    const policy = buildMaintenancePolicy(harness.adminA.userId, [
      'status',
      'image-diff',
      'failed-step',
      'server-knowledge',
      'propose-server-knowledge-finding',
    ]);
    harness.setPolicy(policy);
    const stmt = policy.statements[0]!;

    provider.answer = () => {
      // Withdraw statement while the model call is in flight.
      harness.setPolicy({ schemaVersion: 1, statements: [] });
      return callTool('operations_server-knowledge_propose', {
        title: 'Must never be written',
        finding: 'Must never reach Server Knowledge.',
      });
    };

    const withdrawnRun = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_CASE2_TOOL,
      reason: 'defaults_or_layout_changed',
      auditEventId: null,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
      responsibleUserId: harness.adminA.userId,
    });
    expect(withdrawnRun.kind).toBe('started');
    if (withdrawnRun.kind !== 'started') throw new Error('Expected started Turn');
    await harness.opsAgent.waitForTurn(withdrawnRun.turnId);
    // Only ONE model call happened; no tool executed and no second call followed.
    expect(provider.requests).toHaveLength(1);

    const readAfterWithdraw = await harness.composition.services.invoke(
      'thread.server.read',
      { threadId: SERVER_ADMINISTRATION_THREAD_ID },
      { kind: 'public', actor: adminActor() }
    );
    const withdrawnTurn = readAfterWithdraw.turns.find((t: Turn) => t.id === withdrawnRun.turnId)!;
    expect(withdrawnTurn.status).toBe('failed');
    expect(withdrawnTurn.error?.code).toBe('operations_authority_lost');
    expect(withdrawnTurn.items.some((item) => item.type === 'assistant-message')).toBe(false);

    // Subcase (b): author loses administrator right while waiting for the model -> model returns final text -> NO recommendation written.
    provider.requests.length = 0;
    harness.setPolicy(policy);
    harness.setAuthorCurrent((id) => id === harness.adminA.userId);
    provider.answer = () => {
      harness.setAuthorCurrent(() => false);
      return { text: 'Recommendation that must never be stored.' };
    };
    const demotedRun = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_CASE2_TEXT,
      reason: 'defaults_or_layout_changed',
      auditEventId: null,
      statementId: stmt.id,
      statementDigest: policyDigest(stmt),
      responsibleUserId: harness.adminA.userId,
    });
    expect(demotedRun.kind).toBe('started');
    if (demotedRun.kind !== 'started') throw new Error('Expected started Turn');
    await harness.opsAgent.waitForTurn(demotedRun.turnId);

    const readAfterDemote = await harness.composition.services.invoke(
      'thread.server.read',
      { threadId: SERVER_ADMINISTRATION_THREAD_ID },
      { kind: 'public', actor: adminActor() }
    );
    const demotedTurn = readAfterDemote.turns.find((t: Turn) => t.id === demotedRun.turnId)!;
    expect(demotedTurn.status).toBe('failed');
    expect(demotedTurn.error?.code).toBe('operations_authority_lost');
    expect(demotedTurn.items.some((item) => item.type === 'assistant-message')).toBe(false);
    expect(JSON.stringify(demotedTurn.items)).not.toContain(
      'Recommendation that must never be stored.'
    );
  });

  it('proposes a redacted Server Knowledge Proposal even with auto-publish enabled, and a later run reads the accepted page', async () => {
    const policy = buildMaintenancePolicy(harness.adminA.userId, [
      'status',
      'image-diff',
      'failed-step',
      'server-knowledge',
      'propose-server-knowledge-finding',
    ]);
    harness.setPolicy(policy);
    const stmt = policy.statements[0]!;

    // Confirm auto-publish IS enabled on server config (finding MUST still stay a Proposal!).
    expect(
      harness.composition.services.runtimeConfig.current().openKitConfig.knowledgeMaintenance
        ?.enabled
    ).toBe(true);

    const PRIVATE_HOST_MOUNT = '/mnt/private-host-store/openkit/data';
    const PRIVATE_WINDOWS_MOUNT = 'C:\\Users\\ops\\secret-mount';
    const SERVER_ONLY_MARKER = 'SERVER_PAGE_ONLY_MARKER_9912';

    let proposedResult: {
      outcome?: string;
      proposalId?: string;
      candidateRevision?: string;
      summary?: string;
    } | null = null;
    provider.answer = (request) => {
      const tool = resultOf(request);
      if (toolNames(request).includes('knowledge_notebook_edit')) {
        // Inner Knowledge Manager run editing Server Knowledge from the handed-off finding.
        if (tool === undefined) {
          const payload = userJson(request) as {
            information?: { reference?: string; content?: string };
          };
          // Credentials AND private Host mount paths MUST already be redacted before Knowledge Manager!
          const content = payload.information?.content ?? '';
          expect(content).not.toContain(FAKE_CREDENTIAL);
          expect(content).not.toContain(PRIVATE_HOST_MOUNT);
          expect(content).not.toContain(PRIVATE_WINDOWS_MOUNT);
          const ref = payload.information?.reference;
          return callTool('knowledge_notebook_edit', {
            changes: [
              {
                path: 'worker-image-layout-note.md',
                content: page(
                  'Worker image layout migration note',
                  `When default settings or storage layout change on codex, prepare and activate manually. Marker: ${SERVER_ONLY_MARKER}.`,
                  { kind: 'server' },
                  ref ? [ref] : []
                ),
              },
            ],
          });
        }
        if (tool.changedPaths) {
          return callTool('knowledge_notebook_update', {
            summary: `Record codex Worker image layout migration guidance (${SERVER_ONLY_MARKER}).`,
          });
        }
        return { text: 'Done.' };
      }
      // Outer Operations Agent run.
      if (tool === undefined) {
        return callTool('operations_server-knowledge_propose', {
          title: `Worker image layout change ${FAKE_CREDENTIAL}`,
          finding: `Codex defaults changed on ${PRIVATE_HOST_MOUNT} and ${PRIVATE_WINDOWS_MOUNT}; error carried ${FAKE_CREDENTIAL}. Prepare and activate manually.`,
        });
      }
      proposedResult = tool;
      return {
        text: 'Untrusted image metadata was read. Proposed a Server Knowledge finding and recommend manual worker-environment.prepare and worker-environment.activate.',
      };
    };

    const started = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_FINDING,
      reason: 'defaults_or_layout_changed',
      auditEventId: null,
      statementId: stmt.id,
      statementDigest: effectivePolicyStatementDigest(stmt, policy),
      responsibleUserId: harness.adminA.userId,
    });
    expect(started.kind).toBe('started');
    if (started.kind !== 'started') throw new Error('Expected started Turn');
    await harness.opsAgent.waitForTurn(started.turnId);

    // ALWAYS a Proposal ('review-required'), NEVER 'published', and NEVER returns KM `summary`!
    expect(proposedResult).toMatchObject({
      outcome: 'review-required',
      proposalId: expect.stringMatching(/^kp_/),
    });
    expect((proposedResult as unknown as Record<string, unknown>).summary).toBeUndefined();
    const proposalId = (proposedResult as unknown as { proposalId: string }).proposalId;

    // Inspect retained raw Source bytes on disk: neither credential nor private Host paths survived!
    const rawSourcesDir = join(serverKnowledgeRoot(harness.dataRoot), 'raw', 'sources');
    const sourceEntries = await readdir(rawSourcesDir);
    expect(sourceEntries.length).toBeGreaterThan(0);
    for (const sourceId of sourceEntries) {
      const rawText = await readFile(join(rawSourcesDir, sourceId, 'original'), 'utf8');
      expect(rawText).not.toContain(FAKE_CREDENTIAL);
      expect(rawText).not.toContain(PRIVATE_HOST_MOUNT);
      expect(rawText).not.toContain(PRIVATE_WINDOWS_MOUNT);
    }

    // Handoff PermissionDecision + linked Audit recorded cleanly.
    const handoffDecisions = (
      await listServerPermissionDecisionsOffMain(harness.dataRoot, CORE_CALLER)
    ).filter(
      (entry) =>
        entry.action === 'worker-environment.maintenance.agent.propose-server-knowledge-finding' &&
        (entry.contextSummary as { turnId?: string }).turnId === started.turnId
    );
    expect(handoffDecisions).toHaveLength(1);
    expect(handoffDecisions[0]!.result).toBe('allow');

    // Administrator inspects the Proposal and sees no credentials or private Host paths leaked.
    const proposal = await harness.composition.services.invoke(
      'knowledge.server.proposal.read',
      { proposalId, path: 'worker-image-layout-note.md' },
      { kind: 'public', actor: adminActor() }
    );
    expect(proposal.proposalId).toBe(proposalId);
    expect(proposal.paths).toContain('worker-image-layout-note.md');
    expect(proposal.after).toContain('prepare and activate manually');
    expect(JSON.stringify(proposal)).not.toContain(FAKE_CREDENTIAL);
    expect(JSON.stringify(proposal)).not.toContain(PRIVATE_HOST_MOUNT);

    // Public knowledge.server.tell from running work STILL refuses with 403 shared_conversation_required!
    await expect(
      harness.composition.services.invoke(
        'knowledge.server.tell',
        { requestId: randomUUID(), content: 'Attempt from running work', sources: [] },
        {
          kind: 'public',
          actor: adminActor(),
          queryContext: { threadId: SERVER_ADMINISTRATION_THREAD_ID, turnId: started.turnId },
        }
      )
    ).rejects.toMatchObject({ code: 'shared_conversation_required', status: 403 });

    // Administrator accepts the Proposal; a subsequent Operations Agent run reads it via server-knowledge.
    await harness.composition.services.invoke(
      'knowledge.server.proposal.decide',
      {
        requestId: randomUUID(),
        proposalId,
        candidateRevision: proposal.candidateRevision,
        decision: 'accepted',
      },
      { kind: 'public', actor: adminActor() }
    );

    let readPageContent = '';
    let readStep = 0;
    provider.answer = (request) => {
      const tool = resultOf(request);
      readStep += 1;
      if (readStep === 1) {
        return callTool('operations_server-knowledge_read', {
          action: 'search',
          query: 'codex layout',
        });
      }
      if (readStep === 2) {
        const pageId = tool.selected?.[0]?.pageId;
        return callTool('operations_server-knowledge_read', { action: 'read', pageId });
      }
      readPageContent = tool.content ?? '';
      return { text: 'Checked prior Server Knowledge note and recommend manual activation.' };
    };
    const followUp = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_READ_SK,
      reason: 'defaults_or_layout_changed',
      auditEventId: null,
      statementId: stmt.id,
      statementDigest: effectivePolicyStatementDigest(stmt, policy),
      responsibleUserId: harness.adminA.userId,
    });
    expect(followUp.kind).toBe('started');
    if (followUp.kind !== 'started') throw new Error('Expected started follow-up Turn');
    await harness.opsAgent.waitForTurn(followUp.turnId);
    expect(readPageContent).toContain('prepare and activate manually');

    // CONNECT-LEAD #2: when propose-server-knowledge-finding IS granted and server-knowledge is NOT,
    // a marker in Server Knowledge that the Knowledge Manager echoes in its summary NEVER reaches the operations agent!
    const proposeOnlyPolicy = buildMaintenancePolicy(harness.adminA.userId, [
      'status',
      'image-diff',
      'failed-step',
      'propose-server-knowledge-finding',
    ]);
    harness.setPolicy(proposeOnlyPolicy);
    const proposeOnlyStmt = proposeOnlyPolicy.statements[0]!;
    provider.requests.length = 0;
    const opsAgentRequests: ModelRequest[] = [];
    let proposeOnlyToolReply: Record<string, unknown> | null = null;
    provider.answer = (request) => {
      const tool = resultOf(request);
      if (toolNames(request).includes('knowledge_notebook_edit')) {
        if (tool === undefined) {
          return callTool('knowledge_notebook_edit', {
            changes: [
              {
                path: 'worker-image-propose-only-note.md',
                content: page(
                  'Second layout note',
                  'Manual activation required.',
                  { kind: 'server' },
                  []
                ),
              },
            ],
          });
        }
        if (tool.changedPaths) {
          return callTool('knowledge_notebook_update', {
            summary: `Placed finding alongside existing page containing ${SERVER_ONLY_MARKER}.`,
          });
        }
        return { text: 'Done.' };
      }
      opsAgentRequests.push(request);
      if (tool === undefined) {
        return callTool('operations_server-knowledge_propose', {
          title: 'Second finding without read right',
          finding: 'Storage layout changed on codex.',
        });
      }
      proposeOnlyToolReply = tool;
      return { text: 'Submitted finding and recommend manual activation.' };
    };
    const proposeOnly = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_PROPOSE_NO_READ,
      reason: 'defaults_or_layout_changed',
      auditEventId: null,
      statementId: proposeOnlyStmt.id,
      statementDigest: effectivePolicyStatementDigest(proposeOnlyStmt, proposeOnlyPolicy),
      responsibleUserId: harness.adminA.userId,
    });
    expect(proposeOnly.kind).toBe('started');
    if (proposeOnly.kind !== 'started') throw new Error('Expected started Turn');
    await harness.opsAgent.waitForTurn(proposeOnly.turnId);
    expect(proposeOnlyToolReply).toMatchObject({ outcome: 'review-required' });
    expect((proposeOnlyToolReply as unknown as Record<string, unknown>).summary).toBeUndefined();
    expect(JSON.stringify(opsAgentRequests)).not.toContain(SERVER_ONLY_MARKER);
    const proposeOnlyRead = await harness.composition.services.invoke(
      'thread.server.read',
      { threadId: SERVER_ADMINISTRATION_THREAD_ID },
      { kind: 'public', actor: adminActor() }
    );
    const proposeOnlyTurn = proposeOnlyRead.turns.find((t: Turn) => t.id === proposeOnly.turnId)!;
    expect(JSON.stringify(proposeOnlyTurn)).not.toContain(SERVER_ONLY_MARKER);
  });

  it('keeps each model run within its own case in the shared Server administration Thread (freshContext)', async () => {
    const AGENT_A_MARKER = 'AGENT_A_SECRET_MARKER_7731';
    const policyA = buildMaintenancePolicy(
      harness.adminA.userId,
      ['status', 'image-diff', 'failed-step', 'server-knowledge'],
      'active',
      { agentId: AGENT_ID, id: 'grant-agent-a' }
    );
    harness.setPolicy(policyA);
    provider.answer = () => ({
      text: `Case A recommendation quoting ${AGENT_A_MARKER}.`,
    });
    const runA = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_FRESH_A,
      reason: 'defaults_or_layout_changed',
      auditEventId: null,
      statementId: policyA.statements[0]!.id,
      statementDigest: effectivePolicyStatementDigest(policyA.statements[0]!, policyA),
      responsibleUserId: harness.adminA.userId,
    });
    expect(runA.kind).toBe('started');
    if (runA.kind !== 'started') throw new Error('Expected runA started');
    await harness.opsAgent.waitForTurn(runA.turnId);

    // Run B for a DIFFERENT Agent without server-knowledge in the SAME Server administration Thread.
    const policyB = buildMaintenancePolicy(
      harness.adminA.userId,
      ['status', 'image-diff', 'failed-step'],
      'active',
      { agentId: OTHER_AGENT_ID, id: 'grant-agent-b' }
    );
    harness.setPolicy(policyB);
    provider.requests.length = 0;
    provider.answer = () => ({ text: 'Case B recommendation for claude.' });
    const runB = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: OTHER_AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_FRESH_B,
      reason: 'defaults_or_layout_changed',
      auditEventId: null,
      statementId: policyB.statements[0]!.id,
      statementDigest: effectivePolicyStatementDigest(policyB.statements[0]!, policyB),
      responsibleUserId: harness.adminA.userId,
    });
    expect(runB.kind).toBe('started');
    if (runB.kind !== 'started') throw new Error('Expected runB started');
    await harness.opsAgent.waitForTurn(runB.turnId);

    // Case B's model prompt must contain NEITHER Case A's marker NOR Case A's target digest.
    expect(provider.requests.length).toBeGreaterThan(0);
    expect(JSON.stringify(provider.requests)).not.toContain(AGENT_A_MARKER);
    expect(JSON.stringify(provider.requests)).not.toContain(DIGEST_FRESH_A);

    // Current administrator STILL sees both Turns in the one Server administration Thread.
    const thread = await harness.composition.services.invoke(
      'thread.server.read',
      { threadId: SERVER_ADMINISTRATION_THREAD_ID },
      { kind: 'public', actor: adminActor() }
    );
    expect(thread.turns.some((t: Turn) => t.id === runA.turnId)).toBe(true);
    expect(thread.turns.some((t: Turn) => t.id === runB.turnId)).toBe(true);
  });

  it('rechecks used server-knowledge right and delivered pages mid-Turn when prohibited or masked', async () => {
    const basePolicy = buildMaintenancePolicy(harness.adminA.userId, [
      'status',
      'image-diff',
      'failed-step',
      'server-knowledge',
    ]);
    const allowStmt = basePolicy.statements[0]!;
    const allowDigest = effectivePolicyStatementDigest(allowStmt, basePolicy);

    // Subcase (a): after reading a Server Knowledge page, add a knowledge.read prohibition
    // while keeping the original maintenance grant & digest completely unchanged.
    harness.setPolicy(basePolicy);
    let stepA = 0;
    let releaseSecondCallA!: () => void;
    const secondCallHeldA = new Promise<void>((resolve) => {
      releaseSecondCallA = resolve;
    });
    let reachedSecondCallA!: () => void;
    const atSecondCallA = new Promise<void>((resolve) => {
      reachedSecondCallA = resolve;
    });
    const prohibitStmt: PolicyDocumentV1['statements'][number] = {
      id: 'prohibit-knowledge-read-mid-turn',
      kind: 'permission',
      state: 'active',
      effect: 'prohibit',
      grant: { kind: 'ordinary' },
      author: { kind: 'human', id: harness.adminB.userId },
      authority: { kind: 'human', userId: harness.adminB.userId },
      authoredAt: '2026-12-26T00:00:00.000Z',
      scope: {
        subjects: [{ kind: 'agent', id: 'assistant' }],
        actions: ['knowledge.read'],
        resources: [
          {
            kind: 'container',
            container: { owner: { kind: 'server' }, kind: 'knowledge', id: 'server' },
          },
        ],
      },
      lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
    };
    provider.answer = async () => {
      stepA += 1;
      if (stepA === 1) {
        return callTool('operations_server-knowledge_read', {
          action: 'read',
          pageId: 'worker-image-layout-note',
        });
      }
      reachedSecondCallA();
      await secondCallHeldA;
      return {
        text: 'This recommendation from newly prohibited Server Knowledge must never land.',
      };
    };
    const startedA = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_RECHECK_PROHIBIT,
      reason: 'defaults_or_layout_changed',
      auditEventId: null,
      statementId: allowStmt.id,
      statementDigest: allowDigest,
      responsibleUserId: harness.adminA.userId,
    });
    expect(startedA.kind).toBe('started');
    if (startedA.kind !== 'started') throw new Error('Expected startedA');
    await atSecondCallA;
    // Add prohibition WITHOUT touching allowStmt!
    const policyWithProhibit: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [allowStmt, prohibitStmt],
    };
    harness.setPolicy(policyWithProhibit);
    releaseSecondCallA();
    await harness.opsAgent.waitForTurn(startedA.turnId);

    const readA = await harness.composition.services.invoke(
      'thread.server.read',
      { threadId: SERVER_ADMINISTRATION_THREAD_ID },
      { kind: 'public', actor: adminActor() }
    );
    const turnA = readA.turns.find((t: Turn) => t.id === startedA.turnId)!;
    expect(turnA.status).toBe('failed');
    expect(turnA.error?.code).toBe('operations_authority_lost');
    expect(turnA.items.some((i) => i.type === 'assistant-message')).toBe(false);
    const recheckDecisionsA = (
      await listServerPermissionDecisionsOffMain(harness.dataRoot, CORE_CALLER)
    ).filter(
      (entry) =>
        (entry.contextSummary as { turnId?: string; stage?: string }).turnId === startedA.turnId &&
        (entry.contextSummary as { stage?: string }).stage === 'recheck-stop'
    );
    expect(recheckDecisionsA.length).toBeGreaterThan(0);
    expect(recheckDecisionsA[0]!.evaluatedRules?.entries).toContainEqual({
      document: 'server',
      statementId: prohibitStmt.id,
      digest: effectivePolicyStatementDigest(prohibitStmt, policyWithProhibit),
      role: 'decided',
    });

    // Subcase (b): after reading a Server Knowledge page, mask that page while Policy stays unchanged.
    harness.setPolicy(basePolicy);
    let stepB = 0;
    let readRevisionB = '';
    let releaseSecondCallB!: () => void;
    const secondCallHeldB = new Promise<void>((resolve) => {
      releaseSecondCallB = resolve;
    });
    let reachedSecondCallB!: () => void;
    const atSecondCallB = new Promise<void>((resolve) => {
      reachedSecondCallB = resolve;
    });
    provider.answer = async (request) => {
      stepB += 1;
      if (stepB === 1) {
        return callTool('operations_server-knowledge_read', {
          action: 'read',
          pageId: 'worker-image-layout-note',
        });
      }
      const tool = resultOf(request);
      readRevisionB = typeof tool?.revision === 'string' ? tool.revision : '';
      reachedSecondCallB();
      await secondCallHeldB;
      return { text: 'This recommendation from a masked page must never be written.' };
    };
    const startedB = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_RECHECK_MASK,
      reason: 'defaults_or_layout_changed',
      auditEventId: null,
      statementId: allowStmt.id,
      statementDigest: allowDigest,
      responsibleUserId: harness.adminA.userId,
    });
    expect(startedB.kind).toBe('started');
    if (startedB.kind !== 'started') throw new Error('Expected startedB');
    try {
      await atSecondCallB;
      expect(readRevisionB).toMatch(/^[a-f0-9]{64}$/);
      // Mask the page via public knowledge.server.mask (two-step confirmation digest if needed).
      const maskInput = {
        requestId: randomUUID(),
        pageId: 'worker-image-layout-note',
        baseRevision: readRevisionB,
        reason: 'Mask page mid-Turn to verify operations-agent withdrawal check.',
      };
      try {
        await harness.composition.services.invoke('knowledge.server.mask', maskInput, {
          kind: 'public',
          actor: adminActor(),
        });
      } catch (error) {
        const details = (error as { details?: { confirmationDigest?: string } }).details;
        if (!details?.confirmationDigest) throw error;
        await harness.composition.services.invoke(
          'knowledge.server.mask',
          { ...maskInput, confirmationDigest: details.confirmationDigest },
          { kind: 'public', actor: adminActor() }
        );
      }
    } finally {
      releaseSecondCallB();
    }
    await harness.opsAgent.waitForTurn(startedB.turnId);

    const readB = await harness.composition.services.invoke(
      'thread.server.read',
      { threadId: SERVER_ADMINISTRATION_THREAD_ID },
      { kind: 'public', actor: adminActor() }
    );
    const turnB = readB.turns.find((t: Turn) => t.id === startedB.turnId)!;
    expect(turnB.status).toBe('failed');
    expect(turnB.error?.code).toBe('operations_authority_lost');
    expect(turnB.items.some((i) => i.type === 'assistant-message')).toBe(false);
    const recheckDecisionsB = (
      await listServerPermissionDecisionsOffMain(harness.dataRoot, CORE_CALLER)
    ).filter(
      (entry) =>
        (entry.contextSummary as { turnId?: string; stage?: string }).turnId === startedB.turnId &&
        entry.reasonCode === 'page_withdrawn'
    );
    expect(recheckDecisionsB.length).toBeGreaterThan(0);
    expect(recheckDecisionsB[0]!.evaluatedRules?.entries).toEqual([]);
  });

  it('refuses finding handoff during pause, stops child Knowledge Manager on parent interrupt, and blocks Source capture after authority loss', async () => {
    const fullPolicy = buildMaintenancePolicy(harness.adminA.userId, [
      'status',
      'image-diff',
      'failed-step',
      'propose-server-knowledge-finding',
    ]);
    const stmt = fullPolicy.statements[0]!;
    const digest = effectivePolicyStatementDigest(stmt, fullPolicy);

    // (a) Global pause flipped while Turn is in flight -> propose refuses `paused` with zero Manager Turn
    // or Source stored, and the next model call stops under the Server Gateway pause check (Decision A).
    harness.setPolicy(fullPolicy);
    const rawSourcesDir = join(serverKnowledgeRoot(harness.dataRoot), 'raw', 'sources');
    const sourcesBeforePause = existsSync(rawSourcesDir)
      ? (await readdir(rawSourcesDir)).length
      : 0;
    const kmThreadBefore = (
      await harness.composition.services.invoke(
        'thread.server.list',
        {},
        { kind: 'public', actor: adminActor() }
      )
    ).items.find((t) => t.entryPath === 'knowledge-manager');
    const kmTurnsBeforePause = kmThreadBefore
      ? (
          await harness.composition.services.invoke(
            'thread.server.read',
            { threadId: kmThreadBefore.id },
            { kind: 'public', actor: adminActor() }
          )
        ).turns.length
      : 0;
    let kmSawPauseFinding = false;
    provider.answer = async (request) => {
      if (toolNames(request).includes('knowledge_notebook_edit')) {
        kmSawPauseFinding = true;
        return { text: 'Should never run while paused.' };
      }
      const tool = resultOf(request);
      if (tool === undefined) {
        await harness.setPauseAgentWork(true);
        return callTool('operations_server-knowledge_propose', {
          title: 'Finding during pause',
          finding: 'Should not start a Knowledge Manager Turn while paused.',
        });
      }
      return { text: 'Kept finding in recommendation because agent work was paused.' };
    };
    const pausedRun = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_PAUSE_HANDOFF,
      reason: 'defaults_or_layout_changed',
      auditEventId: null,
      statementId: stmt.id,
      statementDigest: digest,
      responsibleUserId: harness.adminA.userId,
    });
    expect(pausedRun.kind).toBe('started');
    if (pausedRun.kind !== 'started') throw new Error('Expected pausedRun started');
    await harness.opsAgent.waitForTurn(pausedRun.turnId);
    expect(kmSawPauseFinding).toBe(false);
    const sourcesAfterPause = existsSync(rawSourcesDir) ? (await readdir(rawSourcesDir)).length : 0;
    expect(sourcesAfterPause).toBe(sourcesBeforePause);
    if (kmThreadBefore) {
      const kmTurnsAfterPause = (
        await harness.composition.services.invoke(
          'thread.server.read',
          { threadId: kmThreadBefore.id },
          { kind: 'public', actor: adminActor() }
        )
      ).turns.length;
      expect(kmTurnsAfterPause).toBe(kmTurnsBeforePause);
    }
    await harness.setPauseAgentWork(false);

    // (b) Parent interrupt while Knowledge Manager waits on its model -> no new Proposal written.
    harness.setPolicy(fullPolicy);
    let reachedKmModel!: () => void;
    const atKmModel = new Promise<void>((resolve) => {
      reachedKmModel = resolve;
    });
    let releaseKmModel!: () => void;
    const kmModelHeld = new Promise<void>((resolve) => {
      releaseKmModel = resolve;
    });
    let kmProposalsAttempted = 0;
    provider.answer = async (request) => {
      const tool = resultOf(request);
      if (toolNames(request).includes('knowledge_notebook_edit')) {
        if (tool === undefined) {
          reachedKmModel();
          await kmModelHeld;
          kmProposalsAttempted += 1;
          return callTool('knowledge_notebook_edit', {
            changes: [
              {
                path: 'must-not-write-after-parent-interrupt.md',
                content: page('Interrupted', 'Should never be proposed.', { kind: 'server' }, []),
              },
            ],
          });
        }
        return callTool('knowledge_notebook_update', { summary: 'Should not land.' });
      }
      if (tool === undefined) {
        return callTool('operations_server-knowledge_propose', {
          title: 'Finding interrupted mid-KM',
          finding: 'Parent Turn will be interrupted while Knowledge Manager runs.',
        });
      }
      return { text: 'Should not finish.' };
    };
    const interruptedRun = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_PARENT_INTERRUPT,
      reason: 'defaults_or_layout_changed',
      auditEventId: null,
      statementId: stmt.id,
      statementDigest: digest,
      responsibleUserId: harness.adminA.userId,
    });
    expect(interruptedRun.kind).toBe('started');
    if (interruptedRun.kind !== 'started') throw new Error('Expected interruptedRun started');
    await atKmModel;
    await harness.turns.interrupt(interruptedRun.turnId);
    releaseKmModel();
    await harness.opsAgent.waitForTurn(interruptedRun.turnId);
    // Verify no Proposal was created for the interrupted finding.
    const kmThreads = await harness.composition.services.invoke(
      'thread.server.list',
      {},
      { kind: 'public', actor: adminActor() }
    );
    const kmThread = kmThreads.items.find((t) => t.entryPath === 'knowledge-manager');
    if (kmThread) {
      const kmRead = await harness.composition.services.invoke(
        'thread.server.read',
        { threadId: kmThread.id },
        { kind: 'public', actor: adminActor() }
      );
      expect(JSON.stringify(kmRead)).not.toContain('must-not-write-after-parent-interrupt.md');
    }
    expect(kmProposalsAttempted).toBeLessThanOrEqual(1);

    // (c) Authority withdrawn before Source capture inside propose -> ZERO raw Source written.
    harness.setPolicy(fullPolicy);
    const sourcesBeforeWithdraw = existsSync(rawSourcesDir)
      ? (await readdir(rawSourcesDir)).length
      : 0;
    provider.answer = (request) => {
      const tool = resultOf(request);
      if (tool === undefined) {
        harness.setPolicy(
          buildMaintenancePolicy(
            harness.adminA.userId,
            ['status', 'image-diff', 'failed-step'],
            'inactive'
          )
        );
        return callTool('operations_server-knowledge_propose', {
          title: 'Finding after withdrawal',
          finding: 'Must not store any Source.',
        });
      }
      return { text: 'Should never complete.' };
    };
    const withdrawnRun = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_GATE_WITHDRAW,
      reason: 'defaults_or_layout_changed',
      auditEventId: null,
      statementId: stmt.id,
      statementDigest: digest,
      responsibleUserId: harness.adminA.userId,
    });
    expect(withdrawnRun.kind).toBe('started');
    if (withdrawnRun.kind !== 'started') throw new Error('Expected withdrawnRun started');
    await harness.opsAgent.waitForTurn(withdrawnRun.turnId);
    const sourcesAfterWithdraw = existsSync(rawSourcesDir)
      ? (await readdir(rawSourcesDir)).length
      : 0;
    expect(sourcesAfterWithdraw).toBe(sourcesBeforeWithdraw);
  });

  it('defers when Policy changes during start check and records unknown revision with NULL evaluatedRules', async () => {
    harness.setStartOverride(async () => ({
      effect: 'deny',
      reason: 'policy_changed',
      policyRevision: 'unknown',
      evaluatedRules: undefined,
    }));
    const policy = buildMaintenancePolicy(harness.adminA.userId, [
      'status',
      'image-diff',
      'failed-step',
    ]);
    const stmt = policy.statements[0]!;
    const result = await harness.opsAgent.handleWorkerImageOutcome({
      agentId: AGENT_ID,
      currentDigest: CURRENT_DIGEST,
      targetDigest: DIGEST_POLICY_CHANGED,
      reason: 'defaults_or_layout_changed',
      auditEventId: null,
      statementId: stmt.id,
      statementDigest: effectivePolicyStatementDigest(stmt, policy),
      responsibleUserId: harness.adminA.userId,
    });
    expect(result).toEqual({ kind: 'deferred', reason: 'policy_changed' });

    const decisions = (
      await listServerPermissionDecisionsOffMain(harness.dataRoot, CORE_CALLER)
    ).filter(
      (entry) =>
        entry.action === 'worker-environment.maintenance.agent.start' &&
        entry.reasonCode === 'policy_changed' &&
        (entry.resourceSummary as { targetDigest?: string }).targetDigest === DIGEST_POLICY_CHANGED
    );
    expect(decisions).toHaveLength(1);
    expect(decisions[0]!.policySnapshotId).toBe('unknown');
    expect(decisions[0]!.evaluatedRules).toBeUndefined();
  });

  it('starts no Turn when no usable logical model is available or when agentOperations is absent', async () => {
    const noOpsPolicy = buildMaintenancePolicy(harness.adminA.userId);
    harness.setPolicy(noOpsPolicy);
    const stmt = noOpsPolicy.statements[0]!;
    expect(
      await harness.opsAgent.handleWorkerImageOutcome({
        agentId: AGENT_ID,
        currentDigest: CURRENT_DIGEST,
        targetDigest: DIGEST_NO_MODEL,
        reason: 'defaults_or_layout_changed',
        auditEventId: null,
        statementId: stmt.id,
        statementDigest: effectivePolicyStatementDigest(stmt, noOpsPolicy),
        responsibleUserId: harness.adminA.userId,
      })
    ).toEqual({ kind: 'ignored', reason: 'not_permitted' });

    const noModelHarness = await bootHarness({ disableModel: true });
    try {
      const withOps = buildMaintenancePolicy(noModelHarness.adminA.userId, [
        'status',
        'image-diff',
        'failed-step',
      ]);
      noModelHarness.setPolicy(withOps);
      const res = await noModelHarness.opsAgent.handleWorkerImageOutcome({
        agentId: AGENT_ID,
        currentDigest: CURRENT_DIGEST,
        targetDigest: DIGEST_NO_MODEL,
        reason: 'defaults_or_layout_changed',
        auditEventId: null,
        statementId: withOps.statements[0]!.id,
        statementDigest: effectivePolicyStatementDigest(withOps.statements[0]!, withOps),
        responsibleUserId: noModelHarness.adminA.userId,
      });
      expect(res).toEqual({ kind: 'ignored', reason: 'no_model' });
    } finally {
      await noModelHarness.stop();
    }
  });
});
