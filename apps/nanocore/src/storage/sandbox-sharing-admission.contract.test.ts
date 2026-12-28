/**
 * Contract witnesses and ablation tests for live shared-Sandbox admission and call-time parity
 * (`apps/nanocore/src/runtime/sandbox-sharing-admission.ts`).
 *
 * Covers shared-Sandbox admission, live call-time parity, value-bearing secret isolation,
 * and single-variable sharing boundaries (A-SBX-18, A-SBX-25, A-SBX-26, A-SBX-29, A-VLT-21),
 * and logs the measured 2-Worker
 * call-time parity latency.
 *
 * Anchors:
 * - docs/core/sandbox.md (A-SBX-15, A-SBX-16, A-SBX-18, A-SBX-25, A-SBX-26, A-SBX-46, A-SBX-47, A-SBX-50)
 * - docs/core/lifecycle-contract.json (participant_contract.admission)
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
} from '@openkit/config-schema';
import {
  allocateEntityId,
  compareCodeUnits,
  deriveEntityId,
  type PolicyDocumentV1,
  type Turn,
} from '@openkit/protocol';
import { policyDigest, sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthoredAgentConfigSchema } from '../agents/manifest.js';
import { type ResolvedAgentSetup, resolveAgentSandboxNetwork } from '../agents/setup-resolver.js';
import { readSupplyPolicy } from '../catalog/connector-review.js';
import {
  createMcpOffMain,
  createServerMcpOffMain,
  updateMcpBindingOffMain,
  updateServerMcpBindingOffMain,
} from '../catalog/supply-storage.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { workerInputId } from '../history/turn-command-operations.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, recordTurn } from '../history/work-history-writes.js';
import { mutateNanoHostRuntimeTargetOffMain } from '../hosts/nanohost-lifecycle.js';
import { compileServerPolicy } from '../policy/admitted-document.js';
import type { SchedulerAdmissionAuthorityRecord } from '../policy/worker-lineage-authorizer.js';
import {
  mutateExecutionSandboxLifecycleOffMain,
  type OpenExecutionSandboxSummary,
} from '../runtime/execution-turn-storage-ops.js';
import {
  computeSandboxCompatibilityKeyV2,
  evaluateCreatorSharingEnvelope,
  evaluateSandboxSharingAdmission,
  evaluateSharedSandboxCallParity,
  isRestrictedPlacement,
  type OpenSharingWorkerContext,
  type SandboxStaticManifest,
  SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
  SHARED_SANDBOX_EXPOSURE_VERSION,
  SHARED_SANDBOX_PARITY_UNAVAILABLE_MESSAGE,
  type SharingWorkerContext,
  type StoredOpenParticipantRef,
} from '../runtime/sandbox-sharing-admission.js';
import { buildWorkerEnvironmentPackage } from '../runtime/worker-package.js';
import {
  prepareWorkerStorageContributor,
  type WorkerStorageLayout,
} from '../runtime/worker-storage-binding-records.js';
import { mutateWorkerStorageBindingOffMain } from '../runtime/worker-storage-binding-storage-ops.js';
import { readWorkerSupply } from '../runtime/worker-supply.js';
import { fixtureMaterial } from '../test-support/vault-values.js';
import {
  createVaultGrantOffMain,
  createVaultReferenceOffMain,
  createVaultShareOffMain,
  revokeVaultShareOffMain,
} from '../vault/vault-storage.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { coreDbPath, serverStoragePath } from './fs-layout.js';
import { applyServerOwnerJournal } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';
import { createStorageFixture } from './test-support/storage-fixture.js';
import { recordNanoHostDatabase } from './user-database.js';

const BASE_TIME = '2026-12-25T10:00:00.000Z';
const IMAGE_DIGEST = `sha256:${'a'.repeat(64)}`;
const LAYOUT_DIGEST = `sha256:${'b'.repeat(64)}`;
const EXPOSURE_DIGEST = `sha256:${'1'.repeat(64)}`;
const SHARING_GROUP_TOKEN = `sharing-v1:token:${'3'.repeat(64)}`;
const RECEIPT_STORE_ID = 'd'.repeat(64);
const PHYSICAL_EPOCH = 'hepoch_00000000-0000-7000-8000-000000000002';

const BASE_LAYOUT: WorkerStorageLayout = {
  family: null,
  version: null,
  platform: { os: 'linux', architecture: 'x86_64' },
  uid: 1000,
  gid: 1000,
  workingDirectory: '/workspace',
  targets: [{ target: '/workspace' }],
};

interface AgentManifestStub {
  readonly id: string;
  readonly allowedLogicalModelIds?: 'all' | readonly string[];
  readonly preferredLogicalModelId?: string;
  readonly connectors?: readonly string[];
  readonly mcp?: readonly { readonly id: string }[];
}

const DEFAULT_AGENT_MANIFESTS: readonly AgentManifestStub[] = [
  { id: 'agent-codex', preferredLogicalModelId: 'gpt-5', allowedLogicalModelIds: 'all' },
  { id: 'agent-pi', preferredLogicalModelId: 'claude-sonnet', allowedLogicalModelIds: 'all' },
  { id: 'agent-a', preferredLogicalModelId: 'gpt-5', allowedLogicalModelIds: 'all' },
  { id: 'agent-b', preferredLogicalModelId: 'claude-sonnet', allowedLogicalModelIds: 'all' },
  { id: 'agent-shared-1', preferredLogicalModelId: 'gpt-5', allowedLogicalModelIds: 'all' },
  { id: 'agent-shared-2', preferredLogicalModelId: 'claude-sonnet', allowedLogicalModelIds: 'all' },
];

const cleanupFns: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanupFns.length > 0) {
    await cleanupFns.pop()?.();
  }
  await shutdownAllCoreStorageClients();
});

function makeManifest(workspaceId: string): SandboxStaticManifest {
  return {
    workspaceId,
    dbGeneration: 1,
    imageDigest: IMAGE_DIGEST,
    environmentClass: 'default',
    layoutDigest: LAYOUT_DIGEST,
    targets: [{ target: '/workspace', volumeRef: 'vol_ws', active: true, initialized: true }],
    ownerUid: 1000,
    ownerGid: 1000,
    workingDirectory: '/workspace',
    platformOs: 'linux',
    platformArchitecture: 'x86_64',
    policyIntent: { network: 'deny', filesystem: 'workspace-only' },
    createCredentialBindings: [],
  };
}

function makeRuntimeConfig(
  workspaceId: string,
  options?: {
    readonly workspacePolicy?: PolicyDocumentV1 | Record<string, unknown>;
    readonly serverPolicy?: PolicyDocumentV1;
    readonly agentManifests?: readonly AgentManifestStub[];
    readonly workspaceAgents?: ReadonlyArray<{
      readonly agentId: string;
      readonly allowedLogicalModelIds?: 'all' | readonly string[];
      readonly mcp?: readonly { readonly id: string }[];
    }>;
  }
): Pick<RuntimeConfigManager, 'current'> {
  const manifests = (options?.agentManifests ?? DEFAULT_AGENT_MANIFESTS).map((stub) => ({
    id: stub.id,
    defaultProfileId: null,
    models: {
      preferredLogicalModelId: stub.preferredLogicalModelId ?? 'gpt-5',
      allowedLogicalModelIds: stub.allowedLogicalModelIds ?? 'all',
    },
    connectors: stub.connectors,
    mcp: stub.mcp ?? [],
    profiles: [],
  }));
  const compiledServerPolicy = compileServerPolicy(options?.serverPolicy);
  const serverMediation =
    options?.serverPolicy !== undefined
      ? compiledServerPolicy.invalidError
        ? options.serverPolicy
        : compiledServerPolicy.document
      : undefined;
  return {
    current: () =>
      ({
        openKitConfig: {
          schemaVersion: 1,
          ...(serverMediation !== undefined ? { policy: { mediation: serverMediation } } : {}),
        },
        compiledServerPolicy,
        agentManifests: manifests,
        workspaceConfigs: [
          {
            workspaceId,
            workspaceRoot: `/tmp/${workspaceId}`,
            config: {
              schemaVersion: 1,
              workspace: {
                id: workspaceId,
                name: 'Shared S8 Workspace',
                ...(options?.workspaceAgents ? { agents: options.workspaceAgents } : {}),
                ...(options?.workspacePolicy
                  ? { policy: { mediation: options.workspacePolicy } }
                  : {}),
              },
            },
          },
        ],
      }) as unknown as ReturnType<RuntimeConfigManager['current']>,
  };
}

function admitServerPolicyInCore(
  coreDb: Database.Database,
  document: PolicyDocumentV1,
  actorUserId: string
): void {
  const revision = policyDigest(document);
  coreDb
    .prepare(
      `INSERT INTO permission_decisions (
         decision_id, owner_scope, workspace_id, policy_engine_version, policy_snapshot_id,
         subject_summary_json, action, resource_summary_json, context_summary_json,
         result, reason_code, enforcement_point, required_approval_kind, approval_id,
         audit_event_id, created_at, schema_version, mediation_json
       ) VALUES (?, 'server', NULL, '1', ?, ?, 'workspace.configure', ?, ?, 'allow', 'allowed', 'policy', NULL, NULL, NULL, ?, 1, NULL)`
    )
    .run(
      allocateEntityId('pd'),
      revision,
      JSON.stringify({ kind: 'user', id: actorUserId }),
      JSON.stringify({ policyRevision: revision }),
      JSON.stringify({ operation: 'policy.write' }),
      BASE_TIME
    );
}

function makeAep(input: {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly launchId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly runtimeKind: 'codex' | 'pi';
  readonly preferredModel?: string | undefined;
  readonly routeModels?: readonly string[] | undefined;
  readonly providerInstanceId?: string | undefined;
  readonly reuse?: 'never' | 'same-thread' | 'same-launch' | undefined;
  readonly llmMode?: 'gateway' | 'harness' | undefined;
  readonly declarations?: AgentEnvironmentPackage['credentials']['declarations'] | undefined;
  readonly mcpServers?: AgentEnvironmentPackage['supply']['mcpServers'] | undefined;
  readonly connectors?: AgentEnvironmentPackage['supply']['connectors'];
  readonly triggerActor?: AgentEnvironmentPackage['scope']['triggerActor'] | undefined;
}): AgentEnvironmentPackage {
  const snapshotId = `aep_${input.turnId}`;
  const preferredModel = input.preferredModel ?? 'gpt-5';
  const routeModels = input.routeModels ?? ['gpt-5', 'claude-sonnet'];
  return AgentEnvironmentPackageSchema.parse({
    schemaVersion: 1,
    packageId: `aepkg_${input.agentId}`,
    snapshotId,
    createdAt: BASE_TIME,
    scope: {
      workspaceId: input.workspaceId,
      threadId: input.threadId,
      turnId: input.turnId,
      launchId: input.launchId,
      triggerActor: input.triggerActor ?? { kind: 'user', id: input.userId },
      requestId: `req_${input.turnId}`,
    },
    agent: {
      agentId: input.agentId,
      profileId: null,
      displayName: `Agent ${input.agentId}`,
      runtimeKind: input.runtimeKind,
      runtimeVersion: input.runtimeKind === 'codex' ? '0.180.0' : '1.11.0',
      instructions: [],
      capabilityRequests: [],
    },
    runtime: {
      image: { kind: 'reference', ref: `fixture@${IMAGE_DIGEST}`, pullPolicy: 'never' },
      binaries: [{ id: 'node', path: '/usr/local/bin/node' }],
      command: {
        argv: ['openkit-worker-shim'],
        workingDirectory: '/workspace',
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
      process: { user: 'openkit-worker', group: 'openkit-worker', umask: '0022' },
      session: { reuse: input.reuse ?? 'never', resumeHandleRef: null },
    },
    workspace: { root: '/workspace', inputs: [], generatedFiles: [], outputs: [] },
    supply: {
      skills: [],
      mcpServers: input.mcpServers ?? [],
      ...(input.connectors ? { connectors: input.connectors } : {}),
      services: [],
    },
    control: {
      protocol: 'openkit-worker-control-v1',
      mode: 'sandbox-integration',
      bindings: {
        capabilities: {
          pathPrefix: '/capabilities/',
          tokenRef: 'runtime://openkit/capability-token',
        },
        inference: {
          pathPrefix: '/inference/',
          tokenRef: 'runtime://openkit/inference-token',
        },
        workerControl: {
          pathPrefix: '/worker-control/',
          tokenRef: 'runtime://openkit/worker-control-token',
        },
      },
      transcript: {
        root: '/openkit/threads',
        eventsPath: '/openkit/threads/events.jsonl',
        itemsPath: '/openkit/threads/items.jsonl',
        flush: 'line',
        import: 'turn-end',
        required: true,
      },
      channels: { events: 'batch', artifacts: 'batch', heartbeats: true, logs: 'summary-only' },
      events: ['worker.ready', 'turn.started', 'turn.completed'],
      adapter: { kind: 'openkit-worker-shim', targetRuntime: input.runtimeKind },
    },
    capabilities: { protocol: 'openkit-worker-capability-v1', mode: 'disabled', routes: [] },
    credentials: { declarations: input.declarations ?? [] },
    vault: { references: [], grants: [] },
    policy: {
      snapshotId: 'pol_1',
      filesystem: { default: 'deny', rules: [] },
      network: { default: 'deny', rules: [] },
      process: { default: 'deny', rules: [] },
      inference: { allowedProviderInstanceIds: [input.providerInstanceId ?? 'prov_default'] },
      secrets: { visibility: 'placeholder-only' },
      artifacts: { outputsMustBeDeclared: true },
    },
    llm: {
      mode: input.llmMode ?? 'gateway',
      preferredLogicalModelId: preferredModel,
      routes: routeModels.map((modelId) => ({
        id: modelId,
        providerInstanceId: input.providerInstanceId ?? 'prov_default',
        model: modelId,
        endpoint: {
          kind: 'openai-compatible',
          upstream: { kind: 'nanocore-gateway' },
        },
        credentialVisibility: 'placeholder',
      })),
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
  });
}

function storedRefOf(worker: OpenSharingWorkerContext): StoredOpenParticipantRef {
  return {
    participantId: worker.participantId,
    workspaceId: worker.workspaceId,
    threadId: worker.threadId,
    turnId: worker.turnId,
  };
}

async function setupSharingFixture() {
  const userId = allocateEntityId('usr');
  const otherUserId = allocateEntityId('usr');
  const fixture = createStorageFixture([userId, otherUserId]);
  cleanupFns.push(() => fixture.close());

  for (const id of [userId, otherUserId]) {
    fixture.core
      .prepare(
        `INSERT OR REPLACE INTO users (id, display_name, email, status) VALUES (?, ?, ?, 'active')`
      )
      .run(id, `User ${id}`, `${id}@example.test`);
  }

  const nhPath = serverStoragePath(fixture.dataRoot, 'nanohost');
  mkdirSync(dirname(nhPath), { recursive: true });
  const nh = new Database(nhPath);
  applyServerOwnerJournal(nh, 'nanohost', () => new Database(':memory:'));
  nh.pragma('wal_checkpoint(TRUNCATE)');
  nh.close();
  recordNanoHostDatabase(fixture.core);

  const tokenA = allocateEntityId('tok');
  const tokenB = allocateEntityId('tok');
  const adminToken = allocateEntityId('tok');
  const sessionA = allocateEntityId('auth');
  const sessionB = allocateEntityId('auth');
  const otherUserSession = allocateEntityId('auth');
  const nowMs = Date.now();
  for (const [tokenId, scope, ownerUserId] of [
    [tokenA, 'workspace', userId],
    [tokenB, 'workspace', userId],
    [adminToken, 'server-admin', userId],
  ] as const) {
    fixture.core
      .prepare(
        `INSERT INTO openkit_access_tokens (
           token_id, token_hash, owner_user_id, scope, workspace_ids_json,
           status, issued_at, expires_at, schema_version
         ) VALUES (?, ?, ?, ?, ?, 'active', ?, '2099-12-31T00:00:00.000Z', 1)`
      )
      .run(
        tokenId,
        sha256Hex(`tok-${tokenId}`),
        ownerUserId,
        scope,
        JSON.stringify(scope === 'workspace' ? [fixture.workspaceId] : []),
        BASE_TIME
      );
  }
  for (const [sid, sidUserId] of [
    [sessionA, userId],
    [sessionB, userId],
    [otherUserSession, otherUserId],
  ] as const) {
    fixture.core
      .prepare(
        `INSERT INTO session (id, expires_at, token, created_at, updated_at, user_id) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(sid, nowMs + 86_400_000, `st-${sid}`, nowMs, nowMs, sidUserId);
  }

  const history = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
  const threadA = allocateEntityId('th');
  const threadB = allocateEntityId('th');
  const threadC = allocateEntityId('th');
  for (const [id, name] of [
    [threadA, 'Thread A'],
    [threadB, 'Thread B'],
    [threadC, 'Thread C'],
  ] as const) {
    await createThread(history, {
      id,
      owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
      name,
      preview: name,
      visibility: 'workspace',
      entryPath: 'conversation',
      createdAt: BASE_TIME,
      updatedAt: BASE_TIME,
      status: 'active',
    } as never);
  }

  const manifest = makeManifest(fixture.workspaceId);
  const compatKey = computeSandboxCompatibilityKeyV2(manifest);

  let participantSeq = 0;
  const makeWorker = (opts: {
    readonly participantId?: string;
    readonly threadId: string;
    readonly agentId: string;
    readonly runtimeKind: 'codex' | 'pi';
    readonly credentialRef?: { readonly kind: 'token' | 'session'; readonly id: string } | null;
    readonly serverAdminTokenId?: string | null;
    readonly user?: string;
    readonly triggerActor?: SchedulerAdmissionAuthorityRecord['triggerActor'];
    readonly preferredModel?: string;
    readonly routeModels?: readonly string[];
    readonly providerInstanceId?: string;
    readonly reuse?: 'never' | 'same-thread' | 'same-launch';
    readonly llmMode?: 'gateway' | 'harness';
    readonly declarations?: AgentEnvironmentPackage['credentials']['declarations'];
    readonly mcpServers?: AgentEnvironmentPackage['supply']['mcpServers'];
    readonly connectors?: AgentEnvironmentPackage['supply']['connectors'];
  }): OpenSharingWorkerContext => {
    participantSeq += 1;
    const participantId = opts.participantId ?? `sp_res_${participantSeq}`;
    const turnId = allocateEntityId('tu');
    const attemptId = allocateEntityId('attempt');
    const launchId = allocateEntityId('launch');
    const who = opts.user ?? userId;
    const triggerActor = opts.triggerActor ?? { kind: 'user' as const, id: who };
    const admission: SchedulerAdmissionAuthorityRecord = {
      workspaceId: fixture.workspaceId,
      threadId: opts.threadId,
      turnId,
      triggerActor,
      serverAdminTokenId: opts.serverAdminTokenId ?? null,
      credentialRef:
        opts.credentialRef === undefined ? { kind: 'token', id: tokenA } : opts.credentialRef,
    };
    const environmentPackage = makeAep({
      workspaceId: fixture.workspaceId,
      threadId: opts.threadId,
      turnId,
      launchId,
      userId: who,
      triggerActor,
      agentId: opts.agentId,
      runtimeKind: opts.runtimeKind,
      preferredModel: opts.preferredModel,
      routeModels: opts.routeModels,
      providerInstanceId: opts.providerInstanceId,
      reuse: opts.reuse,
      llmMode: opts.llmMode,
      declarations: opts.declarations,
      connectors: opts.connectors,
      ...(opts.mcpServers !== undefined ? { mcpServers: opts.mcpServers } : {}),
    });
    return {
      participantId,
      workspaceId: fixture.workspaceId,
      threadId: opts.threadId,
      turnId,
      attemptId,
      launchId,
      agentId: opts.agentId,
      packageSnapshotId: environmentPackage.snapshotId,
      admission,
      environmentPackage,
    };
  };

  const makeOpenSandbox = (
    residents: OpenSharingWorkerContext | readonly OpenSharingWorkerContext[],
    overrides?: Partial<OpenExecutionSandboxSummary>
  ): Pick<
    OpenExecutionSandboxSummary,
    | 'sandboxRuntimeId'
    | 'lifecycleState'
    | 'drainState'
    | 'wholeRetirementPinned'
    | 'tokenFenced'
    | 'recoveryRequired'
    | 'maxActiveTurns'
    | 'sandboxCompatibilityKey'
    | 'participants'
  > => {
    const list = Array.isArray(residents) ? residents : [residents];
    return {
      sandboxRuntimeId: 'sbx_shared_1',
      lifecycleState: 'open',
      drainState: 'accepting',
      wholeRetirementPinned: false,
      tokenFenced: false,
      recoveryRequired: false,
      maxActiveTurns: 4,
      sandboxCompatibilityKey: compatKey,
      participants: list.map((resident, idx) => ({
        participantId: resident.participantId,
        state: 'claimed' as const,
        workspaceId: fixture.workspaceId,
        dbGeneration: 1,
        threadId: resident.threadId,
        turnId: resident.turnId,
        attemptId: resident.attemptId,
        launchId: resident.launchId,
        agentId: resident.agentId,
        principalId: userId,
        sharingGroup: SHARING_GROUP_TOKEN,
        exposureDigest: EXPOSURE_DIGEST,
        exposureVersion: SHARED_SANDBOX_EXPOSURE_VERSION,
        workSlotRef: `slot_${idx + 1}`,
        harnessInstanceId: `h_${idx + 1}`,
        harnessHandleId: `hnd_${idx + 1}`,
        closeDeadlineAt: null,
      })),
      ...overrides,
    };
  };

  return {
    fixture,
    history,
    userId,
    otherUserId,
    tokenA,
    tokenB,
    adminToken,
    sessionA,
    sessionB,
    otherUserSession,
    threadA,
    threadB,
    threadC,
    manifest,
    compatKey,
    makeWorker,
    makeOpenSandbox,
  };
}

describe('shared-Sandbox admission and call-time parity contracts', () => {
  it('admits two different Agents of one person with different Harnesses and different default models when no secret or Policy divides them', async () => {
    const f = await setupSharingFixture();
    const owner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId),
    };
    const residentA = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-codex',
      runtimeKind: 'codex',
      preferredModel: 'gpt-5',
      routeModels: ['gpt-5', 'claude-sonnet'],
      providerInstanceId: 'prov_openai',
    });
    const candidateB = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-pi',
      runtimeKind: 'pi',
      preferredModel: 'claude-sonnet',
      routeModels: ['gpt-5', 'claude-sonnet'],
      providerInstanceId: 'prov_anthropic',
    });

    const decision = await evaluateSandboxSharingAdmission({
      owner,
      candidate: candidateB,
      candidateManifest: f.manifest,
      sandbox: f.makeOpenSandbox(residentA),
      sandboxManifest: f.manifest,
      openResidents: [residentA],
    });
    expect(decision.decision).toBe('admit');
    if (decision.decision === 'admit') {
      expect(decision.exposureVersion).toBe('2');
      expect(decision.sharingGroup.startsWith('sharing-v1:token:')).toBe(true);
      expect(decision.subject.responsibleHumanId).toBe(f.userId);
    }

    // Two interactive sessions of the same User with the same admin Token (none) also share!
    const sessResA = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-codex',
      runtimeKind: 'codex',
      preferredModel: 'gpt-5',
      credentialRef: { kind: 'session', id: f.sessionA },
    });
    const sessCandB = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-pi',
      runtimeKind: 'pi',
      preferredModel: 'claude-sonnet',
      credentialRef: { kind: 'session', id: f.sessionB },
    });
    const sessDecision = await evaluateSandboxSharingAdmission({
      owner,
      candidate: sessCandB,
      candidateManifest: f.manifest,
      sandbox: f.makeOpenSandbox(sessResA),
      sandboxManifest: f.manifest,
      openResidents: [sessResA],
    });
    expect(sessDecision.decision).toBe('admit');
    if (sessDecision.decision === 'admit') {
      expect(sessDecision.sharingGroup.startsWith('sharing-v1:session:')).toBe(true);
    }
  });

  it('refuses sharing across different people, different Workspaces, Session vs Token, two different Tokens, or mismatched admin Tokens while giving the joiner its own Sandbox', async () => {
    const f = await setupSharingFixture();
    const owner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId),
    };

    // Single-variable negative case: different person in the same Workspace with equal Session kind.
    const residentPersonA = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-a',
      runtimeKind: 'codex',
      credentialRef: { kind: 'session', id: f.sessionA },
    });
    const candidatePersonB = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-b',
      runtimeKind: 'pi',
      user: f.otherUserId,
      credentialRef: { kind: 'session', id: f.otherUserSession },
    });
    expect(
      await evaluateSandboxSharingAdmission({
        owner,
        candidate: candidatePersonB,
        candidateManifest: f.manifest,
        sandbox: f.makeOpenSandbox(residentPersonA),
        sandboxManifest: f.manifest,
        openResidents: [residentPersonA],
      })
    ).toMatchObject({ decision: 'separate-sandbox', reason: 'person-or-credential-mismatch' });

    // Single-variable negative case: different Workspace for the same person and credential.
    const otherWorkspaceId = allocateEntityId('ws');
    const otherWorkspaceManifest = makeManifest(otherWorkspaceId);
    const otherWorkspaceCandidate = {
      ...f.makeWorker({
        threadId: f.threadB,
        agentId: 'agent-b',
        runtimeKind: 'pi',
        credentialRef: { kind: 'session', id: f.sessionB },
      }),
      workspaceId: otherWorkspaceId,
    };
    expect(
      await evaluateSandboxSharingAdmission({
        owner,
        candidate: otherWorkspaceCandidate,
        candidateManifest: otherWorkspaceManifest,
        sandbox: f.makeOpenSandbox(residentPersonA),
        sandboxManifest: f.manifest,
        openResidents: [residentPersonA],
      })
    ).toMatchObject({ decision: 'separate-sandbox', reason: 'sandbox-static-manifest-mismatch' });

    const tokenResident = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-a',
      runtimeKind: 'codex',
      credentialRef: { kind: 'token', id: f.tokenA },
    });
    const otherTokenCandidate = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-b',
      runtimeKind: 'pi',
      credentialRef: { kind: 'token', id: f.tokenB },
    });
    const sessionCandidate = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-b',
      runtimeKind: 'pi',
      credentialRef: { kind: 'session', id: f.sessionA },
    });

    expect(
      await evaluateSandboxSharingAdmission({
        owner,
        candidate: otherTokenCandidate,
        candidateManifest: f.manifest,
        sandbox: f.makeOpenSandbox(tokenResident),
        sandboxManifest: f.manifest,
        openResidents: [tokenResident],
      })
    ).toMatchObject({ decision: 'separate-sandbox', reason: 'person-or-credential-mismatch' });

    expect(
      await evaluateSandboxSharingAdmission({
        owner,
        candidate: sessionCandidate,
        candidateManifest: f.manifest,
        sandbox: f.makeOpenSandbox(tokenResident),
        sandboxManifest: f.manifest,
        openResidents: [tokenResident],
      })
    ).toMatchObject({ decision: 'separate-sandbox', reason: 'person-or-credential-mismatch' });

    const adminSess = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-a',
      runtimeKind: 'codex',
      credentialRef: { kind: 'session', id: f.sessionA },
      serverAdminTokenId: f.adminToken,
    });
    const plainSess = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-b',
      runtimeKind: 'pi',
      credentialRef: { kind: 'session', id: f.sessionB },
      serverAdminTokenId: null,
    });
    expect(
      await evaluateSandboxSharingAdmission({
        owner,
        candidate: plainSess,
        candidateManifest: f.manifest,
        sandbox: f.makeOpenSandbox(adminSess),
        sandboxManifest: f.manifest,
        openResidents: [adminSess],
      })
    ).toMatchObject({ decision: 'separate-sandbox', reason: 'person-or-credential-mismatch' });
  });

  it('compares connector pins and current selection at join and call time regardless of order (A-SBX-18, A-SBX-27)', async () => {
    const f = await setupSharingFixture();
    const { workspaceId, dataRoot } = f.fixture;
    const tickets = {
      scope: 'server' as const,
      entryId: 'tickets',
      version: `sha256:${'a'.repeat(64)}`,
      bindingRevision: 1,
    };
    const reports = { ...tickets, entryId: 'reports' };
    const a = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-a',
      runtimeKind: 'codex',
      connectors: [tickets, reports],
    });
    const sandbox = f.makeOpenSandbox(a);
    const inspect = async (
      connectors: AgentEnvironmentPackage['supply']['connectors'],
      selected = connectors?.map((pin) => pin.entryId) ?? []
    ) => {
      const owner = {
        dataRoot,
        runtimeConfig: makeRuntimeConfig(workspaceId, {
          agentManifests: [
            { id: 'agent-a', connectors: ['tickets', 'reports'] },
            { id: 'agent-b', connectors: selected },
          ],
        }),
      };
      const b = f.makeWorker({
        threadId: f.threadB,
        agentId: 'agent-b',
        runtimeKind: 'pi',
        connectors,
      });
      const join = await evaluateSandboxSharingAdmission({
        owner,
        candidate: b,
        candidateManifest: f.manifest,
        sandbox,
        sandboxManifest: f.manifest,
        openResidents: [a],
      });
      const call = await evaluateSharedSandboxCallParity({
        owner,
        sandboxRuntimeId: sandbox.sandboxRuntimeId,
        storedState: { fenced: false, openParticipants: [storedRefOf(a), storedRefOf(b)] },
        openWorkers: [a, b],
      });
      return { join, call };
    };
    const equal = await inspect([reports, tickets]);
    expect(equal.join.decision).toBe('admit');
    expect(equal.call.allowed).toBe(true);
    for (const result of [
      await inspect(undefined),
      await inspect([{ ...tickets, entryId: 'issues' }, reports]),
      await inspect([{ ...tickets, version: `sha256:${'b'.repeat(64)}` }, reports]),
      await inspect([{ ...tickets, bindingRevision: 2 }, reports]),
      await inspect([tickets, reports], ['reports']),
    ]) {
      expect(result.join).toMatchObject({
        decision: 'separate-sandbox',
        reason: 'live-reach-mismatch',
      });
      expect(result.call).toMatchObject({
        allowed: false,
        action: 'refuse-and-stop',
        reason: 'live-reach-mismatch',
      });
    }
  });

  it('checks stable MCP restrictions on the supplied catalog and literal Tool at join and call time (A-POL-104)', async () => {
    const f = await setupSharingFixture();
    const { workspaceId, dataRoot, core } = f.fixture;
    const mcpServers: AgentEnvironmentPackage['supply']['mcpServers'] = [
      {
        id: 'tickets',
        catalogDigest: `sha256:${'a'.repeat(64)}`,
        componentVersionDigest: `sha256:${'b'.repeat(64)}`,
        bindingRevision: 1,
        bindingScope: 'workspace',
        lineage: { pluginMemberKey: null, pluginVersionDigest: null },
        allowedTools: ['issues.search'],
        schemaPolicy: 'tracking',
        pinnedSchemaSnapshotId: null,
      },
    ];
    const a = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-a',
      runtimeKind: 'codex',
      mcpServers,
    });
    const b = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-b',
      runtimeKind: 'pi',
      mcpServers,
    });
    const sandbox = f.makeOpenSandbox(a);
    const inspect = async (sourceScope: 'server' | 'workspace', memberName: string | null) => {
      const serverPolicy: PolicyDocumentV1 = {
        schemaVersion: 1,
        statements: [
          {
            id: 'stable-tool',
            kind: 'permission',
            state: 'active',
            grant: { kind: 'ordinary' },
            effect: 'prohibit',
            author: { kind: 'human', id: f.userId },
            authority: { kind: 'human', userId: f.userId },
            authoredAt: BASE_TIME,
            lifetime: {
              anchor: {
                owner: { kind: 'workspace', workspaceId },
                kind: 'workspace',
                id: workspaceId,
              },
            },
            scope: {
              subjects: [{ kind: 'agent', id: 'agent-a' }],
              actions: ['action.read', 'action.execute'],
              resources: [
                {
                  kind: 'action',
                  workspaceId,
                  sourceKind: 'mcp',
                  sourceId: 'tickets',
                  sourceScope,
                  memberName,
                },
              ],
            },
          },
        ],
      };
      admitServerPolicyInCore(core, serverPolicy, f.userId);
      const owner = { dataRoot, runtimeConfig: makeRuntimeConfig(workspaceId, { serverPolicy }) };
      const join = await evaluateSandboxSharingAdmission({
        owner,
        candidate: b,
        candidateManifest: f.manifest,
        sandbox,
        sandboxManifest: f.manifest,
        openResidents: [a],
      });
      const call = await evaluateSharedSandboxCallParity({
        owner,
        sandboxRuntimeId: 'sbx_stable_mcp',
        storedState: { fenced: false, openParticipants: [storedRefOf(a), storedRefOf(b)] },
        openWorkers: [a, b],
      });
      return { join, call };
    };
    for (const result of [
      await inspect('server', 'issues.search'),
      await inspect('workspace', 'issues.*'),
    ]) {
      expect(result.join.decision).toBe('admit');
      expect(result.call.allowed).toBe(true);
    }
    for (const result of [
      await inspect('workspace', 'issues.search'),
      await inspect('workspace', null),
    ]) {
      expect(result.join).toMatchObject({
        decision: 'separate-sandbox',
        reason: 'live-reach-mismatch',
      });
      expect(result.call).toMatchObject({
        allowed: false,
        fastPath: false,
        action: 'refuse-and-stop',
        reason: 'live-reach-mismatch',
      });
    }
  });

  it('enforces Server Policy tool prohibitions and required gates naming one Agent at both join and call time', async () => {
    const f = await setupSharingFixture();
    const workerA = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-a',
      runtimeKind: 'codex',
    });
    const workerB = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-b',
      runtimeKind: 'pi',
    });

    // Server Policy prohibits an MCP tool for agent-a only (`selectHumanToolConditions`).
    const serverProhibitPolicy: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        {
          id: 'srv_prohibit_agent_a_tool',
          kind: 'permission',
          state: 'active',
          author: { kind: 'human', id: f.userId },
          authority: { kind: 'human', userId: f.userId },
          authoredAt: BASE_TIME,
          lifetime: {
            anchor: {
              kind: 'workspace',
              id: f.fixture.workspaceId,
              owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
            },
          },
          scope: {
            subjects: [{ kind: 'agent', id: 'agent-a' }],
            resources: [
              {
                kind: 'mcp-tool',
                workspaceId: f.fixture.workspaceId,
                serverId: 'openkit-work',
                toolName: 'work.artifact.submit',
              },
            ],
            actions: ['tool.use'],
          },
          effect: 'prohibit',
          grant: { kind: 'ordinary' },
        },
      ],
    };
    admitServerPolicyInCore(f.fixture.core, serverProhibitPolicy, f.userId);
    const serverPolicyOwner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId, {
        serverPolicy: serverProhibitPolicy,
      }),
    };

    // At join: agent-a and agent-b get separate Sandboxes.
    const joinDecision = await evaluateSandboxSharingAdmission({
      owner: serverPolicyOwner,
      candidate: workerB,
      candidateManifest: f.manifest,
      sandbox: f.makeOpenSandbox(workerA),
      sandboxManifest: f.manifest,
      openResidents: [workerA],
    });
    expect(joinDecision).toMatchObject({
      decision: 'separate-sandbox',
      reason: 'live-reach-mismatch',
    });

    // Added live while both run together: next Worker-token call is refused and orders Sandbox stop!
    const callDecision = await evaluateSharedSandboxCallParity({
      owner: serverPolicyOwner,
      sandboxRuntimeId: 'sbx_srv_pol',
      storedState: {
        fenced: false,
        openParticipants: [storedRefOf(workerA), storedRefOf(workerB)],
      },
      openWorkers: [workerA, workerB],
    });
    expect(callDecision).toEqual({
      allowed: false,
      fastPath: false,
      action: 'refuse-and-stop',
      reason: 'live-reach-mismatch',
      neighbourMessage: SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
    });

    // Server Policy required gate binding (`selectPolicyBindings`) anchored to workerA's Turn -> separate Sandboxes.
    const gateScope = {
      subjects: [{ kind: 'human' as const, id: f.userId }],
      resources: [
        {
          kind: 'mcp-tool' as const,
          workspaceId: f.fixture.workspaceId,
          serverId: 'openkit-work',
          toolName: 'work.artifact.submit',
        },
      ],
      actions: ['tool.use'],
    };
    const serverGatePolicy: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        {
          id: 'srv_gate_worker_a_only',
          kind: 'binding',
          state: 'active',
          author: { kind: 'human', id: f.userId },
          authority: { kind: 'human', userId: f.userId },
          authoredAt: BASE_TIME,
          lifetime: {
            anchor: {
              kind: 'turn',
              id: workerA.turnId,
              owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
            },
          },
          scope: gateScope,
          operation: 'mcp.call-tool',
          stage: 'decide',
          mode: 'gate',
          participant: {
            kind: 'deterministic',
            id: 'gate_worker_a_only',
            version: `sha256:${'9'.repeat(64)}`,
          },
          inputDisclosure: gateScope,
          order: 0,
          timeoutMs: 5_000,
          failure: 'escalate-to-human',
          circuit: { failures: 3, recoveryAfterMs: 60_000 },
        },
      ],
    };
    admitServerPolicyInCore(f.fixture.core, serverGatePolicy, f.userId);
    const gateOwner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId, { serverPolicy: serverGatePolicy }),
    };
    const gateDecision = await evaluateSandboxSharingAdmission({
      owner: gateOwner,
      candidate: workerB,
      candidateManifest: f.manifest,
      sandbox: f.makeOpenSandbox(workerA),
      sandboxManifest: f.manifest,
      openResidents: [workerA],
    });
    expect(gateDecision).toMatchObject({
      decision: 'separate-sandbox',
      reason: 'live-reach-mismatch',
    });
  });

  it('refuses sharing when live allowedLogicalModelIds differ between two Agents', async () => {
    const f = await setupSharingFixture();
    const workerA = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-a',
      runtimeKind: 'codex',
      preferredModel: 'gpt-5',
      routeModels: ['gpt-5', 'claude-sonnet'],
    });
    const workerB = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-b',
      runtimeKind: 'pi',
      preferredModel: 'claude-sonnet',
      routeModels: ['gpt-5', 'claude-sonnet'],
    });

    // Live Agent manifest restricts agent-a to ['gpt-5'] while agent-b has 'all'.
    const restrictedOwner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId, {
        agentManifests: [
          { id: 'agent-a', preferredLogicalModelId: 'gpt-5', allowedLogicalModelIds: ['gpt-5'] },
          {
            id: 'agent-b',
            preferredLogicalModelId: 'claude-sonnet',
            allowedLogicalModelIds: 'all',
          },
        ],
      }),
    };
    expect(
      await evaluateSandboxSharingAdmission({
        owner: restrictedOwner,
        candidate: workerB,
        candidateManifest: f.manifest,
        sandbox: f.makeOpenSandbox(workerA),
        sandboxManifest: f.manifest,
        openResidents: [workerA],
      })
    ).toMatchObject({ decision: 'separate-sandbox', reason: 'live-reach-mismatch' });

    // Workspace Agent binding narrows agent-a while running -> call-time parity refuses & stops.
    const narrowedBindingOwner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId, {
        workspaceAgents: [{ agentId: 'agent-a', allowedLogicalModelIds: ['gpt-5'] }],
      }),
    };
    expect(
      await evaluateSharedSandboxCallParity({
        owner: narrowedBindingOwner,
        sandboxRuntimeId: 'sbx_model_narrowed',
        storedState: {
          fenced: false,
          openParticipants: [storedRefOf(workerA), storedRefOf(workerB)],
        },
        openWorkers: [workerA, workerB],
      })
    ).toEqual({
      allowed: false,
      fastPath: false,
      action: 'refuse-and-stop',
      reason: 'live-reach-mismatch',
      neighbourMessage: SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
    });
  });

  it('keeps a Goal Task out of a shared Sandbox beside an ordinary Task of the same person and Agent', async () => {
    const f = await setupSharingFixture();
    const owner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId),
    };
    const goalWorker = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-a',
      runtimeKind: 'codex',
    });
    const ordinaryWorker = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-a',
      runtimeKind: 'codex',
    });

    // Seed a real Goal, goal_card_tasks link, Turn, handoff marker item, and structured delegation request
    // so goalTaskOperations.ops.scope returns a genuine non-null GoalTaskScope for goalWorker.
    const goalId = `goal_${randomUUID()}`;
    const goalThreadId = allocateEntityId('th');
    const cardId = `card_${randomUUID()}`;
    const planVersionId = `plan_${randomUUID()}`;
    await createThread(f.history, {
      id: goalThreadId,
      owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
      name: 'Goal Thread',
      preview: 'Goal Thread',
      visibility: 'workspace',
      entryPath: 'conversation',
      createdAt: BASE_TIME,
      updatedAt: BASE_TIME,
      status: 'active',
    } as never);
    await createTurn(f.history, {
      turn: {
        id: goalWorker.turnId,
        owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
        threadId: f.threadA,
        triggerActor: { kind: 'user', id: f.userId },
        error: null,
        agentId: 'agent-a',
        agentProfileId: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Goal Task Turn',
      start: true,
      captureCoverage: { scope: 'server', value: 'off' },
    });
    const goalPayload = {
      goalId,
      workspaceId: f.fixture.workspaceId,
      threadId: goalThreadId,
      responsibleUserId: f.userId,
      intent: 'Ship one bounded card',
      intentRevision: 1,
      responsibleActorContext: { userId: f.userId, kind: 'session' },
      intentHistory: [
        { revision: 1, intent: 'Ship one bounded card', actorId: f.userId, at: BASE_TIME },
      ],
      proposedPlanVersionId: null,
      activePlanVersionId: null,
      disposition: null,
      changeRevision: 1,
      consideredRevision: 1,
      createdAt: BASE_TIME,
      updatedAt: BASE_TIME,
    };
    const taskLinkPayload = {
      goalId,
      cardId,
      threadId: f.threadA,
      planVersionId,
      cardRevision: 1,
      intentRevision: 1,
    };
    const delegationRequest = {
      schemaVersion: 1,
      objective: 'Run bounded goal task',
      acceptanceCriteria: ['Complete card'],
      contextRefs: [{ kind: 'workspace', id: f.fixture.workspaceId }],
      resources: [],
      expectedArtifacts: [],
      constraints: { maxContextTokens: 8_000, maxWorkerIterations: 1 },
      verification: [{ kind: 'manual', description: 'Check output' }],
      reviewPolicy: {
        required: false,
        reviewers: ['human'],
        instructions: 'Review bounded card output.',
      },
      escalationConditions: [],
      reviewContext: null,
    };
    const handoffId = deriveEntityId('it', ['goal-task-handoff', goalWorker.turnId]);
    const inputItemId = workerInputId(goalWorker.turnId);
    const coordinatorTurnId = allocateEntityId('tu');
    await createTurn(f.history, {
      turn: {
        id: coordinatorTurnId,
        owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
        threadId: goalThreadId,
        triggerActor: { kind: 'user', id: f.userId },
        error: null,
        agentId: 'goal-coordinator',
        agentProfileId: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Goal Coordinator Turn',
      start: true,
      captureCoverage: { scope: 'server', value: 'off' },
    });
    await recordTurn(f.history, coordinatorTurnId, {
      items: [
        {
          id: handoffId,
          owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
          threadId: goalThreadId,
          turnId: coordinatorTurnId,
          type: 'agent-handoff',
          status: 'completed',
          fromAgentId: 'goal-coordinator',
          toAgentId: 'agent-a',
          reason: 'Goal Task handoff',
          createdAt: BASE_TIME,
          completedAt: BASE_TIME,
        },
      ],
    });
    await recordTurn(f.history, goalWorker.turnId, {
      items: [
        {
          id: inputItemId,
          owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
          threadId: f.threadA,
          turnId: goalWorker.turnId,
          type: 'user-message',
          actor: { kind: 'user', id: f.userId },
          status: 'completed',
          text: JSON.stringify(delegationRequest),
          createdAt: BASE_TIME,
          completedAt: BASE_TIME,
        },
      ],
    });
    f.fixture.workspace
      .prepare(
        `INSERT INTO goals (goal_id, thread_id, payload_json, schema_version) VALUES (?, ?, ?, 1)`
      )
      .run(goalId, goalThreadId, JSON.stringify(goalPayload));
    f.fixture.workspace
      .prepare(
        `INSERT INTO goal_cards (card_id, goal_id, payload_json, schema_version)
         VALUES (?, ?, ?, 1)`
      )
      .run(
        cardId,
        goalId,
        JSON.stringify({
          schemaVersion: 1,
          goalId,
          cardId,
          description: 'Ship one bounded card',
          priority: 1,
          revision: 1,
          cancelled: false,
          cancellationReason: null,
          stopping: null,
          createdAt: BASE_TIME,
          updatedAt: BASE_TIME,
        })
      );
    f.fixture.workspace
      .prepare(
        `INSERT INTO goal_card_tasks (thread_id, goal_id, card_id, payload_json, schema_version)
         VALUES (?, ?, ?, ?, 1)`
      )
      .run(f.threadA, goalId, cardId, JSON.stringify(taskLinkPayload));
    f.fixture.workspace
      .prepare(`UPDATE control_threads SET task_instances_json = ? WHERE id = ?`)
      .run(
        JSON.stringify({
          [f.threadA]: {
            taskId: f.threadA,
            workspaceId: f.fixture.workspaceId,
            dbGeneration: 1,
            threadId: f.threadA,
            agentScopeKey: `ws:${f.fixture.workspaceId}:1:task:${f.threadA}`,
            originalKey: `task-create:${f.threadA}`,
            state: 'Active',
            revision: 1,
            parent: { kind: 'goal', goalId, cardId },
            target_terminal: null,
            terminalReason: null,
            cleanup_unresolved: false,
            unresolvedIds: [],
            terminalReceiptKey: null,
          },
        }),
        f.threadA
      );

    // Goal Task resident + ordinary Task candidate of same person & Agent -> separate Sandbox!
    const decision = await evaluateSandboxSharingAdmission({
      owner,
      candidate: ordinaryWorker,
      candidateManifest: f.manifest,
      sandbox: f.makeOpenSandbox(goalWorker),
      sandboxManifest: f.manifest,
      openResidents: [goalWorker],
    });
    expect(decision).toMatchObject({
      decision: 'separate-sandbox',
      reason: 'goal-task-not-shared',
    });
  });

  it('compares grants on shared User items while their consent is active', async () => {
    // A-SBX-26, A-VLT-34
    const f = await setupSharingFixture();
    const { dataRoot, workspaceId } = f.fixture;
    const { userId } = f;
    const actor = { kind: 'user' as const, id: userId };
    const resident = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-a',
      runtimeKind: 'codex',
    });
    const candidate = f.makeWorker({ threadId: f.threadB, agentId: 'agent-b', runtimeKind: 'pi' });
    const admission = () =>
      evaluateSandboxSharingAdmission({
        owner: { dataRoot, runtimeConfig: makeRuntimeConfig(workspaceId) },
        candidate,
        candidateManifest: f.manifest,
        sandbox: f.makeOpenSandbox(resident),
        sandboxManifest: f.manifest,
        openResidents: [resident],
      });
    expect((await admission()).decision).toBe('admit');
    const owner = { ownerScope: 'user' as const, userId };
    const referenceId = allocateEntityId('vault');
    await createVaultReferenceOffMain(dataRoot, {
      ...owner,
      actor,
      referenceId,
      secretKind: 'api-key',
      displayName: 'Reports',
      sealed: fixtureMaterial(owner, referenceId, 1),
    });
    const { shareId } = await createVaultShareOffMain(dataRoot, {
      requestId: randomUUID(),
      caller: { kind: 'user', userId, isDeploymentAdministrator: false },
      actor: { kind: 'user', id: userId },
      userId,
      workspaceId,
      referenceId,
      shareId: randomUUID(),
      audience: 'own-work',
      workersMayHold: false,
    });
    await createVaultGrantOffMain(dataRoot, {
      ownerScope: 'workspace',
      workspaceId,
      grantId: allocateEntityId('grant'),
      shareId,
      vaultReferenceId: referenceId,
      allowedInjectionPaths: ['gateway-only'],
      targetAgentId: 'agent-a',
      lifetime: 'workspace',
      destination: 'https://tool.example.test',
    });
    expect(await admission()).toMatchObject({
      decision: 'separate-sandbox',
      reason: 'live-reach-mismatch',
    });
    await revokeVaultShareOffMain(dataRoot, { userId, actor, shareId });
    expect((await admission()).decision).toBe('admit');
  });

  it('compares live Team Tool servers and per-operation Workspace & Server Vault grants via team-tool-credentials.ts', async () => {
    const f = await setupSharingFixture();
    const adminCaller = {
      kind: 'user' as const,
      userId: f.userId,
      isDeploymentAdministrator: true,
    };
    const sender = { actor: { kind: 'user' as const, id: f.userId } };

    // 1. Workspace-scoped team MCP server with a Vault grant naming agent-a and operation 'mcp.call-tool' ONLY.
    const wsRefId = allocateEntityId('vault');
    await createVaultReferenceOffMain(f.fixture.dataRoot, {
      sealed: fixtureMaterial(
        { ownerScope: 'workspace', workspaceId: f.fixture.workspaceId },
        wsRefId,
        1
      ),
      actor: { kind: 'system', id: 'core', responsibleUserId: null },
      ownerScope: 'workspace',
      workspaceId: f.fixture.workspaceId,
      referenceId: wsRefId,
      secretKind: 'api-key',
      displayName: 'Team Tool WS Secret',
    });
    const wsGrantId = allocateEntityId('grant');
    await createVaultGrantOffMain(f.fixture.dataRoot, {
      ownerScope: 'workspace',
      workspaceId: f.fixture.workspaceId,
      grantId: wsGrantId,
      vaultReferenceId: wsRefId,
      allowedInjectionPaths: ['tool-header'],
      targetAgentId: 'agent-a',
      targetCapabilityId: 'mcp.call-tool',
      lifetime: 'workspace',
      subjectSummary: 'Agent A mcp.call-tool grant',
    });
    const wsMcp = await createMcpOffMain(f.fixture.dataRoot, {
      caller: adminCaller,
      sender,
      command: {
        requestId: randomUUID(),
        workspaceId: f.fixture.workspaceId,
        expectedRevision: 0,
        displayName: 'Team Workspace Tool',
        allowedTools: ['search'],
        declaration: { kind: 'http', endpoint: 'https://team-ws.example.test/mcp' },
      },
    });
    await updateMcpBindingOffMain(f.fixture.dataRoot, {
      reviewPolicy: readSupplyPolicy,
      caller: adminCaller,
      sender,
      command: {
        requestId: randomUUID(),
        workspaceId: f.fixture.workspaceId,
        mcpId: wsMcp.value.entry.id,
        expectedRevision: wsMcp.value.revision,
        bindingRevision: wsMcp.value.entry.bindingRevision,
        allowedTools: ['search'],
        enabled: true,
        schemaPolicy: 'tracking',
        timeoutMs: 10_000,
        credentialBindings: [
          {
            slot: 'token',
            vaultGrantId: wsGrantId,
            sink: { kind: 'header', name: 'Authorization' },
            presentation: 'bearer',
          },
        ],
      },
    });
    const wsOwner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId, {
        agentManifests: [
          {
            id: 'agent-a',
            preferredLogicalModelId: 'gpt-5',
            allowedLogicalModelIds: 'all',
            mcp: [{ id: wsMcp.value.entry.id }],
          },
          {
            id: 'agent-b',
            preferredLogicalModelId: 'claude-sonnet',
            allowedLogicalModelIds: 'all',
            mcp: [{ id: wsMcp.value.entry.id }],
          },
        ],
      }),
    };
    const workerA = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-a',
      runtimeKind: 'codex',
    });
    const workerB = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-b',
      runtimeKind: 'pi',
    });
    expect(
      await evaluateSandboxSharingAdmission({
        owner: wsOwner,
        candidate: workerB,
        candidateManifest: f.manifest,
        sandbox: f.makeOpenSandbox(workerA),
        sandboxManifest: f.manifest,
        openResidents: [workerA],
      })
    ).toMatchObject({ decision: 'separate-sandbox', reason: 'live-reach-mismatch' });

    // 2. Server-scoped team MCP server with a Server Vault grant allowing agent-a ONLY.
    const srvRefId = allocateEntityId('vault');
    await createVaultReferenceOffMain(f.fixture.dataRoot, {
      sealed: fixtureMaterial({ ownerScope: 'server' }, srvRefId, 1),
      actor: { kind: 'system', id: 'core', responsibleUserId: null },
      ownerScope: 'server',
      workspaceId: null,
      referenceId: srvRefId,
      secretKind: 'api-key',
      displayName: 'Server MCP Secret',
    });
    const srvGrantId = allocateEntityId('grant');
    await createVaultGrantOffMain(f.fixture.dataRoot, {
      ownerScope: 'server',
      workspaceId: null,
      grantId: srvGrantId,
      vaultReferenceId: srvRefId,
      allowedInjectionPaths: ['tool-header'],
      targetAgentId: 'agent-a',
      lifetime: 'workspace',
      subjectSummary: 'Server MCP grant for agent-a only',
    });
    const srvMcp = await createServerMcpOffMain(f.fixture.dataRoot, {
      caller: adminCaller,
      sender,
      command: {
        requestId: randomUUID(),
        expectedRevision: 0,
        displayName: 'Shared Server Tool',
        allowedTools: ['lookup'],
        declaration: { kind: 'http', endpoint: 'https://team-srv.example.test/mcp' },
      },
    });
    await updateServerMcpBindingOffMain(f.fixture.dataRoot, {
      reviewPolicy: readSupplyPolicy,
      caller: adminCaller,
      sender,
      command: {
        requestId: randomUUID(),
        mcpId: srvMcp.value.entry.id,
        expectedRevision: srvMcp.value.revision,
        bindingRevision: srvMcp.value.entry.bindingRevision,
        allowedTools: ['lookup'],
        enabled: true,
        schemaPolicy: 'tracking',
        timeoutMs: 10_000,
        credentialBindings: [
          {
            slot: 'token',
            vaultGrantId: srvGrantId,
            sink: { kind: 'header', name: 'Authorization' },
            presentation: 'bearer',
          },
        ],
      },
    });
    const srvOwner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId, {
        agentManifests: [
          {
            id: 'agent-a',
            preferredLogicalModelId: 'gpt-5',
            allowedLogicalModelIds: 'all',
            mcp: [{ id: srvMcp.value.entry.id }],
          },
          {
            id: 'agent-b',
            preferredLogicalModelId: 'claude-sonnet',
            allowedLogicalModelIds: 'all',
            mcp: [{ id: srvMcp.value.entry.id }],
          },
        ],
      }),
    };
    expect(
      await evaluateSandboxSharingAdmission({
        owner: srvOwner,
        candidate: workerB,
        candidateManifest: f.manifest,
        sandbox: f.makeOpenSandbox(workerA),
        sandboxManifest: f.manifest,
        openResidents: [workerA],
      })
    ).toMatchObject({ decision: 'separate-sandbox', reason: 'live-reach-mismatch' });
  });

  it('isolates value-bearing secret declarations (file, env, credential program, unknown) in both directions, allows SSH agent sharing with equal access, and catches silent clock expiry', async () => {
    const f = await setupSharingFixture();
    const owner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId),
    };

    const refId = allocateEntityId('vault');
    const createdRef = await createVaultReferenceOffMain(f.fixture.dataRoot, {
      sealed: fixtureMaterial(
        { ownerScope: 'workspace', workspaceId: f.fixture.workspaceId },
        refId,
        1
      ),
      actor: { kind: 'system', id: 'core', responsibleUserId: null },
      ownerScope: 'workspace',
      workspaceId: f.fixture.workspaceId,
      referenceId: refId,
      secretKind: 'api-key',
      displayName: 'Workspace Secret',
    });
    const ref = createdRef.reference;
    const plainWorker = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-b',
      runtimeKind: 'pi',
    });

    // 1. All three value-bearing kinds (runtime-file, runtime-env, runtime-token) get their own
    //    Sandbox in BOTH directions AND return null from evaluateCreatorSharingEnvelope (A-VLT-21).
    const valueDeclarations: readonly {
      readonly label: string;
      readonly injectionPath: 'runtime-file' | 'runtime-env' | 'runtime-token';
      readonly declaration: AgentEnvironmentPackage['credentials']['declarations'][number];
    }[] = [
      {
        label: 'runtime-file',
        injectionPath: 'runtime-file',
        declaration: {
          id: 'secret_file',
          requirementId: 'secret_file',
          vaultGrantId: allocateEntityId('grant'),
          visibility: 'runtime-file',
          targetPath: '/sandbox/secret.txt',
        },
      },
      {
        label: 'runtime-env',
        injectionPath: 'runtime-env',
        declaration: {
          id: 'secret_env',
          requirementId: 'secret_env',
          vaultGrantId: allocateEntityId('grant'),
          visibility: 'runtime-env',
          targetEnvVarName: 'SECRET_ENV',
        },
      },
      {
        label: 'runtime-token',
        injectionPath: 'runtime-token',
        declaration: {
          id: 'secret_helper',
          requirementId: 'secret_helper',
          vaultGrantId: allocateEntityId('grant'),
          visibility: 'runtime-token',
          consumer: 'credential-helper',
          helper: { protocol: 'git', scheme: 'https', host: 'git.example.test' },
        },
      },
    ];

    for (const entry of valueDeclarations) {
      await createVaultGrantOffMain(f.fixture.dataRoot, {
        ownerScope: 'workspace',
        workspaceId: f.fixture.workspaceId,
        grantId: entry.declaration.vaultGrantId,
        vaultReferenceId: ref.referenceId,
        allowedInjectionPaths: [entry.injectionPath],
        targetAgentId: null,
        lifetime: 'workspace',
        subjectSummary: `Value secret (${entry.label})`,
        expiresAt: '2099-01-01T10:30:00.000Z',
      });
      const secretWorker = f.makeWorker({
        threadId: f.threadA,
        agentId: 'agent-a',
        runtimeKind: 'codex',
        declarations: [entry.declaration],
      });
      expect(isRestrictedPlacement(secretWorker.environmentPackage!)).toBe(true);
      expect(
        await evaluateCreatorSharingEnvelope({
          owner,
          creator: secretWorker,
          nowMs: Date.parse('2099-01-01T10:05:00.000Z'),
        })
      ).toBeNull();
      // Direction 1: secretWorker resident, plainWorker joining -> separate Sandbox.
      expect(
        await evaluateSandboxSharingAdmission({
          owner,
          candidate: plainWorker,
          candidateManifest: f.manifest,
          sandbox: f.makeOpenSandbox(secretWorker),
          sandboxManifest: f.manifest,
          openResidents: [secretWorker],
          nowMs: Date.parse('2099-01-01T10:05:00.000Z'),
        })
      ).toMatchObject({ decision: 'separate-sandbox', reason: 'restricted-placement' });
      // Direction 2: plainWorker resident, secretWorker joining -> separate Sandbox.
      expect(
        await evaluateSandboxSharingAdmission({
          owner,
          candidate: secretWorker,
          candidateManifest: f.manifest,
          sandbox: f.makeOpenSandbox(plainWorker),
          sandboxManifest: f.manifest,
          openResidents: [plainWorker],
          nowMs: Date.parse('2099-01-01T10:05:00.000Z'),
        })
      ).toMatchObject({ decision: 'separate-sandbox', reason: 'restricted-placement' });
    }

    // Closed rule: any unknown future injection visibility fails closed as restricted-placement.
    const unknownVisibilityPackage = {
      ...plainWorker.environmentPackage!,
      credentials: {
        declarations: [
          {
            id: 'future_secret',
            requirementId: 'future_secret',
            vaultGrantId: allocateEntityId('grant'),
            visibility: 'future-direct-path',
          } as unknown as AgentEnvironmentPackage['credentials']['declarations'][number],
        ],
      },
    };
    expect(isRestrictedPlacement(unknownVisibilityPackage)).toBe(true);

    // 2. SSH agent (`external-handle`) MAY share when neighbours have equal grant access, and
    //    still refuses sharing when an SSH grant is targeted to Agent A only.
    const sharedSshGrantId = allocateEntityId('grant');
    await createVaultGrantOffMain(f.fixture.dataRoot, {
      ownerScope: 'workspace',
      workspaceId: f.fixture.workspaceId,
      grantId: sharedSshGrantId,
      vaultReferenceId: ref.referenceId,
      allowedInjectionPaths: ['external-handle'],
      targetAgentId: null,
      lifetime: 'workspace',
      subjectSummary: 'Shared SSH agent key',
      expiresAt: '2099-01-01T10:30:00.000Z',
    });
    const sshA = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-shared-1',
      runtimeKind: 'codex',
      declarations: [
        {
          id: 'ssh_key',
          requirementId: 'ssh_key',
          vaultGrantId: sharedSshGrantId,
          visibility: 'external-handle',
          consumer: 'ssh-agent',
        },
      ],
    });
    const sshB = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-shared-2',
      runtimeKind: 'pi',
      declarations: [
        {
          id: 'ssh_key',
          requirementId: 'ssh_key',
          vaultGrantId: sharedSshGrantId,
          visibility: 'external-handle',
          consumer: 'ssh-agent',
        },
      ],
    });
    expect(isRestrictedPlacement(sshA.environmentPackage!)).toBe(false);
    expect(
      await evaluateSandboxSharingAdmission({
        owner,
        candidate: sshB,
        candidateManifest: f.manifest,
        sandbox: f.makeOpenSandbox(sshA),
        sandboxManifest: f.manifest,
        openResidents: [sshA],
        nowMs: Date.parse('2099-01-01T10:05:00.000Z'),
      })
    ).toMatchObject({ decision: 'admit', exposureVersion: '2' });

    const agentOnlySshGrantId = allocateEntityId('grant');
    await createVaultGrantOffMain(f.fixture.dataRoot, {
      ownerScope: 'workspace',
      workspaceId: f.fixture.workspaceId,
      grantId: agentOnlySshGrantId,
      vaultReferenceId: ref.referenceId,
      allowedInjectionPaths: ['external-handle'],
      targetAgentId: 'agent-a',
      lifetime: 'workspace',
      subjectSummary: 'Agent A only SSH key',
      expiresAt: '2099-01-01T10:30:00.000Z',
    });
    const restrictedSshA = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-a',
      runtimeKind: 'codex',
      declarations: [
        {
          id: 'ssh_a',
          requirementId: 'ssh_a',
          vaultGrantId: agentOnlySshGrantId,
          visibility: 'external-handle',
          consumer: 'ssh-agent',
        },
      ],
    });
    expect(
      await evaluateSandboxSharingAdmission({
        owner,
        candidate: plainWorker,
        candidateManifest: f.manifest,
        sandbox: f.makeOpenSandbox(restrictedSshA),
        sandboxManifest: f.manifest,
        openResidents: [restrictedSshA],
        nowMs: Date.parse('2099-01-01T10:05:00.000Z'),
      })
    ).toMatchObject({ decision: 'separate-sandbox', reason: 'live-reach-mismatch' });

    // 3. Silent clock expiry on a shared Token (with ZERO DB writes) is caught via turnDecisionSubject!
    const storedPair = {
      fenced: false,
      openParticipants: [storedRefOf(sshA), storedRefOf(sshB)],
    };
    expect(
      await evaluateSharedSandboxCallParity({
        owner,
        sandboxRuntimeId: 'sbx_shared_1',
        storedState: storedPair,
        openWorkers: [sshA, sshB],
        nowMs: Date.parse('2099-01-01T10:20:00.000Z'),
      })
    ).toEqual({ allowed: true, fastPath: false });
    expect(
      await evaluateSharedSandboxCallParity({
        owner,
        sandboxRuntimeId: 'sbx_shared_1',
        storedState: storedPair,
        openWorkers: [sshA, sshB],
        nowMs: Date.parse('2100-01-01T00:00:00.000Z'),
      })
    ).toEqual({
      allowed: false,
      fastPath: false,
      action: 'refuse-and-stop',
      reason: 'candidate-authority-invalid',
      neighbourMessage: SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
    });
    expect(SHARED_SANDBOX_PARITY_UNAVAILABLE_MESSAGE).toBe(
      'OpenKit could not check the access of the Workers in this shared Sandbox right now. This call did nothing. Try it again.'
    );
  });

  it('gives automation Turns an own Sandbox, enforces authoritative stored participants, and fails closed on unreadable Workspace Policy', async () => {
    const f = await setupSharingFixture();
    const owner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId),
    };
    const residentA = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-a',
      runtimeKind: 'codex',
    });
    const residentB = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-b',
      runtimeKind: 'pi',
    });
    const candidateC = f.makeWorker({
      threadId: f.threadC,
      agentId: 'agent-codex',
      runtimeKind: 'codex',
    });

    // #5: Automation Turn (non-user triggerActor, no Token) gets `separate-sandbox`, NEVER unauthorized!
    const automationTurn = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-b',
      runtimeKind: 'pi',
      triggerActor: { kind: 'system', id: 'automation:nightly', responsibleUserId: f.userId },
      credentialRef: null,
    });
    const autoDecision = await evaluateSandboxSharingAdmission({
      owner,
      candidate: automationTurn,
      candidateManifest: f.manifest,
      sandbox: f.makeOpenSandbox(residentA),
      sandboxManifest: f.manifest,
      openResidents: [residentA],
    });
    expect(autoDecision).toEqual({
      decision: 'separate-sandbox',
      reason: 'candidate-authority-invalid',
      subject: null,
    });

    // #6: Stored participants are authoritative — 2 stored open Workers, caller hands over only 1!
    const twoStoredSandbox = f.makeOpenSandbox([residentA, residentB]);
    expect(
      await evaluateSandboxSharingAdmission({
        owner,
        candidate: candidateC,
        candidateManifest: f.manifest,
        sandbox: twoStoredSandbox,
        sandboxManifest: f.manifest,
        openResidents: [residentA],
      })
    ).toMatchObject({ decision: 'separate-sandbox', reason: 'stored-participants-mismatch' });

    // Call-time parity with 2 stored open Workers in nanohost.sqlite and only 1 handed over MUST
    // REFUSE THIS CALL (never fast path) WITHOUT stopping healthy siblings!
    const parityMismatch = await evaluateSharedSandboxCallParity({
      owner,
      sandboxRuntimeId: 'sbx_stored_mismatch',
      storedState: {
        fenced: false,
        openParticipants: [storedRefOf(residentA), storedRefOf(residentB)],
      },
      openWorkers: [residentA],
    });
    expect(parityMismatch).toEqual({
      allowed: false,
      fastPath: false,
      action: 'refuse-call-only',
      reason: 'stored-participants-mismatch',
    });

    // Disposed participant's Thread audience (`disposedAudiences`) still applies: when the ended
    // Worker's Thread is visible to the joiner it admits; when that Thread is unreadable it refuses.
    const { sharingGroup, exposureDigest, exposureVersion } = (await evaluateCreatorSharingEnvelope(
      {
        owner,
        creator: residentA,
      }
    ))!;
    const envelope = { sharingGroup, exposureDigest, exposureVersion };
    const openA = { ...f.makeOpenSandbox(residentA).participants[0]!, ...envelope };
    const withDisposed = f.makeOpenSandbox(residentA, {
      participants: [
        openA,
        {
          participantId: 'sp_disposed_1',
          state: 'disposed',
          workspaceId: f.fixture.workspaceId,
          dbGeneration: 1,
          threadId: f.threadC,
          turnId: allocateEntityId('tu'),
          attemptId: allocateEntityId('attempt'),
          launchId: allocateEntityId('launch'),
          agentId: 'agent-a',
          principalId: f.userId,
          ...envelope,
          workSlotRef: 'slot_disposed',
          harnessInstanceId: 'h_disposed',
          harnessHandleId: 'hnd_disposed',
          closeDeadlineAt: BASE_TIME,
        },
      ],
    });
    expect(
      await evaluateSandboxSharingAdmission({
        owner,
        candidate: residentB,
        candidateManifest: f.manifest,
        sandbox: withDisposed,
        sandboxManifest: f.manifest,
        openResidents: [residentA],
      })
    ).toMatchObject({ decision: 'admit' });

    const withMissingDisposedThread = f.makeOpenSandbox(residentA, {
      participants: [
        openA,
        {
          participantId: 'sp_disposed_missing_thread',
          state: 'disposed',
          workspaceId: f.fixture.workspaceId,
          dbGeneration: 1,
          threadId: allocateEntityId('th'),
          turnId: allocateEntityId('tu'),
          attemptId: allocateEntityId('attempt'),
          launchId: allocateEntityId('launch'),
          agentId: 'agent-a',
          principalId: f.userId,
          ...envelope,
          workSlotRef: 'slot_disposed_missing',
          harnessInstanceId: 'h_disposed_missing',
          harnessHandleId: 'hnd_disposed_missing',
          closeDeadlineAt: BASE_TIME,
        },
      ],
    });
    expect(
      await evaluateSandboxSharingAdmission({
        owner,
        candidate: residentB,
        candidateManifest: f.manifest,
        sandbox: withMissingDisposedThread,
        sandboxManifest: f.manifest,
        openResidents: [residentA],
      })
    ).toMatchObject({ decision: 'separate-sandbox', reason: 'missing-required-fact' });

    // #8: Unreadable Workspace Policy (both structurally malformed and valid-author unreadable
    // statements causing closedThreadsOf to report workspaceIds: [workspaceId]) fails closed!
    for (const brokenWorkspacePolicy of [
      { schemaVersion: 99, statements: [{ malformed: true }] },
      {
        schemaVersion: 1,
        statements: [
          {
            id: 'pol_unreadable',
            kind: 'invalid-statement-kind',
            state: 'active',
            author: { kind: 'human', id: f.userId },
            scope: { subjects: [], resources: [], actions: [] },
          },
        ],
      },
    ]) {
      const brokenPolicyOwner = {
        dataRoot: f.fixture.dataRoot,
        runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId, {
          workspacePolicy: brokenWorkspacePolicy,
        }),
      };
      expect(
        await evaluateSandboxSharingAdmission({
          owner: brokenPolicyOwner,
          candidate: residentB,
          candidateManifest: f.manifest,
          sandbox: f.makeOpenSandbox(residentA),
          sandboxManifest: f.manifest,
          openResidents: [residentA],
        })
      ).toMatchObject({ decision: 'separate-sandbox', reason: 'missing-required-fact' });
      expect(
        await evaluateSharedSandboxCallParity({
          owner: brokenPolicyOwner,
          sandboxRuntimeId: 'sbx_broken_ws_pol',
          storedState: {
            fenced: false,
            openParticipants: [storedRefOf(residentA), storedRefOf(residentB)],
          },
          openWorkers: [residentA, residentB],
        })
      ).toEqual({
        allowed: false,
        fastPath: false,
        action: 'refuse-call-only',
        reason: 'missing-required-fact',
      });
    }
  });

  it('catches Agent-specific Workspace Policy narrowing, enforces durable token-fence across restart even when 1 Worker remains, and measures 2-Worker parity cost', async () => {
    const f = await setupSharingFixture();
    const openOwner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId),
    };
    const workerA = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-a',
      runtimeKind: 'codex',
    });
    const workerB = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-b',
      runtimeKind: 'pi',
    });

    // Single-Worker unfenced Sandbox takes the zero-cost fast path when stored rows match.
    const solo = await evaluateSharedSandboxCallParity({
      owner: openOwner,
      sandboxRuntimeId: 'sbx_solo',
      storedState: { fenced: false, openParticipants: [storedRefOf(workerA)] },
      openWorkers: [workerA],
    });
    expect(solo).toEqual({ allowed: true, fastPath: true });

    // Workspace Policy closes Thread B for Agent A only AFTER A and B already share!
    const narrowedPolicy: PolicyDocumentV1 = {
      schemaVersion: 1,
      statements: [
        {
          id: 'pol_boundary_thread_b',
          kind: 'managed-boundary',
          state: 'active',
          author: { kind: 'human', id: f.userId },
          authority: { kind: 'human', userId: f.userId },
          authoredAt: BASE_TIME,
          lifetime: {
            anchor: {
              kind: 'workspace',
              id: f.fixture.workspaceId,
              owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
            },
          },
          scope: {
            subjects: [],
            resources: [
              {
                kind: 'container',
                container: {
                  kind: 'thread',
                  id: f.threadB,
                  owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
                },
              },
            ],
            actions: [],
          },
        },
        {
          id: 'pol_close_thread_b_agent_a',
          kind: 'permission',
          state: 'active',
          author: { kind: 'human', id: f.userId },
          authority: { kind: 'human', userId: f.userId },
          authoredAt: BASE_TIME,
          lifetime: {
            anchor: {
              kind: 'workspace',
              id: f.fixture.workspaceId,
              owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
            },
          },
          scope: {
            subjects: [{ kind: 'human', id: f.userId }],
            resources: [
              {
                kind: 'container',
                container: {
                  kind: 'thread',
                  id: f.threadB,
                  owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
                },
              },
            ],
            actions: ['thread.read'],
          },
          effect: 'prohibit',
          grant: {
            kind: 'agent-process',
            agentId: 'agent-a',
          },
        },
        {
          id: 'pol_allow_thread_b_agent_b',
          kind: 'permission',
          state: 'active',
          author: { kind: 'human', id: f.userId },
          authority: { kind: 'human', userId: f.userId },
          authoredAt: BASE_TIME,
          lifetime: {
            anchor: {
              kind: 'workspace',
              id: f.fixture.workspaceId,
              owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
            },
          },
          scope: {
            subjects: [{ kind: 'human', id: f.userId }],
            resources: [
              {
                kind: 'container',
                container: {
                  kind: 'thread',
                  id: f.threadB,
                  owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
                },
              },
            ],
            actions: ['thread.read', 'workspace.write'],
          },
          effect: 'allow',
          grant: {
            kind: 'agent-process',
            agentId: 'agent-b',
          },
        },
      ],
    };
    const narrowedOwner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId, { workspacePolicy: narrowedPolicy }),
    };

    const narrowedResult = await evaluateSharedSandboxCallParity({
      owner: narrowedOwner,
      sandboxRuntimeId: 'sbx_shared_narrowed',
      storedState: {
        fenced: false,
        openParticipants: [storedRefOf(workerA), storedRefOf(workerB)],
      },
      openWorkers: [workerA, workerB],
    });
    expect(narrowedResult).toEqual({
      allowed: false,
      fastPath: false,
      action: 'refuse-and-stop',
      reason: 'live-reach-mismatch',
      neighbourMessage: SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
    });
    if (!narrowedResult.allowed && narrowedResult.action === 'refuse-and-stop') {
      expect(narrowedResult.neighbourMessage).not.toContain('agent-a');
      expect(narrowedResult.neighbourMessage).not.toContain(f.threadA);
    }

    // Persist durable token fence on a real nanohost Sandbox, restart Core -> B ALONE is still refused!
    const targetId = `nh_${allocateEntityId('ws')}`;
    const storageRef = `wstor_${allocateEntityId('ws')}`;
    const sandboxRuntimeId = `sbx_${allocateEntityId('ws')}`;
    const sandboxBindingRef = `sbind_${sandboxRuntimeId}`;
    const createRequestId = `creq_${sandboxRuntimeId}`;
    await mutateNanoHostRuntimeTargetOffMain(f.fixture.dataRoot, {
      kind: 'allocate',
      targetId,
      identityId: targetId,
      deploymentId: 'dep_fence',
      observedAt: BASE_TIME,
    });
    await mutateNanoHostRuntimeTargetOffMain(f.fixture.dataRoot, {
      kind: 'ready',
      targetId,
      identityId: targetId,
      deploymentId: 'dep_fence',
      connectionGeneration: 1,
      predecessorFenced: true,
      ready: true,
      freshEmpty: true,
      physicalEpoch: PHYSICAL_EPOCH,
      receiptStoreId: RECEIPT_STORE_ID,
      hostSequence: 1,
      slotCount: 1,
      observedAt: BASE_TIME,
    });
    const fenceContributor = prepareWorkerStorageContributor(
      { storageRef, workspaceId: f.fixture.workspaceId, contributors: [] },
      {
        workspaceId: f.fixture.workspaceId,
        threadId: f.threadA,
        responsibleUserId: f.userId,
        layout: BASE_LAYOUT,
        purpose: 'work',
      },
      BASE_TIME,
      1
    );
    await mutateWorkerStorageBindingOffMain(f.fixture.dataRoot, {
      kind: 'create-and-reserve',
      storageRef,
      expectedRevision: 1,
      deploymentId: 'dep_fence',
      runtimeTargetId: targetId,
      workspaceId: f.fixture.workspaceId,
      layout: BASE_LAYOUT,
      responsibleUserId: f.userId,
      threadId: f.threadA,
      purpose: 'work',
      launchId: workerA.launchId,
      sandboxBindingRef,
      authorizedContributorRefs: [fenceContributor.contributorRef],
      hostStoreId: RECEIPT_STORE_ID,
      sandboxAllocation: {
        sandboxRuntimeId,
        originPhysicalEpoch: PHYSICAL_EPOCH,
        sandboxBindingRef,
        sandboxIntegrationBindingRef: `sibind_${sandboxRuntimeId}`,
        sandboxCompatibilityKey: f.compatKey,
        imageDigest: IMAGE_DIGEST,
        environmentClass: 'default',
        maxOpenSessions: 4,
        maxHarnesses: 2,
        maxActiveTurns: 2,
        createRequestId,
        allocDeadlineAt: '2099-01-01T00:05:00.000Z',
      },
    });
    await mutateExecutionSandboxLifecycleOffMain(f.fixture.dataRoot, {
      kind: 'sandbox-ready',
      sandboxRuntimeId,
      physicalEpoch: PHYSICAL_EPOCH,
      receiptStoreId: RECEIPT_STORE_ID,
      createRequestId,
    });
    await mutateExecutionSandboxLifecycleOffMain(f.fixture.dataRoot, {
      kind: 'begin-drain',
      sandboxRuntimeId,
      workspaceId: f.fixture.workspaceId,
      reason: 'sharing-parity-broken',
      admittedDeadlines: {},
    });
    f.fixture.workspace.close();
    f.fixture.core.close();
    await shutdownAllCoreStorageClients();

    const afterRestartAlone = await evaluateSharedSandboxCallParity({
      owner: openOwner,
      sandboxRuntimeId,
      openWorkers: [workerB],
    });
    expect(afterRestartAlone).toEqual({
      allowed: false,
      fastPath: false,
      action: 'refuse-and-stop',
      reason: 'sandbox-token-fenced',
      neighbourMessage: SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
    });

    // Legacy Sandbox, missing fact, and revoked candidate Token ALL return `separate-sandbox`.
    expect(
      await evaluateSandboxSharingAdmission({
        owner: openOwner,
        candidate: workerB,
        candidateManifest: f.manifest,
        sandbox: f.makeOpenSandbox(workerA, {
          participants: [
            {
              ...f.makeOpenSandbox(workerA).participants[0]!,
              exposureVersion: '1',
            },
          ],
        }),
        sandboxManifest: f.manifest,
        openResidents: [workerA],
      })
    ).toMatchObject({ decision: 'separate-sandbox', reason: 'sandbox-legacy-incompatible' });

    const missingResident: OpenSharingWorkerContext = { ...workerA, environmentPackage: null };
    expect(
      await evaluateSandboxSharingAdmission({
        owner: openOwner,
        candidate: workerB,
        candidateManifest: f.manifest,
        sandbox: f.makeOpenSandbox(workerA),
        sandboxManifest: f.manifest,
        openResidents: [missingResident],
      })
    ).toMatchObject({ decision: 'separate-sandbox', reason: 'missing-required-fact' });

    const coreRevoke = new Database(coreDbPath(f.fixture.dataRoot));
    coreRevoke
      .prepare(
        `UPDATE openkit_access_tokens SET status = 'revoked', revoked_at = ? WHERE token_id = ?`
      )
      .run(BASE_TIME, f.tokenA);
    coreRevoke.close();
    expect(
      await evaluateSandboxSharingAdmission({
        owner: openOwner,
        candidate: workerB,
        candidateManifest: f.manifest,
        sandbox: f.makeOpenSandbox(workerA),
        sandboxManifest: f.manifest,
        openResidents: [workerA],
      })
    ).toEqual({
      decision: 'separate-sandbox',
      reason: 'candidate-authority-invalid',
      subject: null,
    });
    const coreRestore = new Database(coreDbPath(f.fixture.dataRoot));
    coreRestore
      .prepare(
        `UPDATE openkit_access_tokens SET status = 'active', revoked_at = NULL WHERE token_id = ?`
      )
      .run(f.tokenA);
    coreRestore.close();

    // Measure 2-Worker call-time parity cost (30 warm runs) for main-loop budget verification.
    const samplesMs: number[] = [];
    const benchStored = {
      fenced: false,
      openParticipants: [storedRefOf(workerA), storedRefOf(workerB)],
    };
    for (let i = 0; i < 30; i += 1) {
      const start = performance.now();
      const okRes = await evaluateSharedSandboxCallParity({
        owner: openOwner,
        sandboxRuntimeId: 'sbx_bench',
        storedState: benchStored,
        openWorkers: [workerA, workerB],
      });
      const elapsed = performance.now() - start;
      expect(okRes).toEqual({ allowed: true, fastPath: false });
      samplesMs.push(elapsed);
    }
    samplesMs.sort((a, b) => a - b);
    const medianMs = samplesMs[Math.floor(samplesMs.length / 2)]!;
    const p95Ms = samplesMs[Math.floor(samplesMs.length * 0.95)]!;
    console.info(
      `S8_CALL_PARITY_BENCHMARK_2_WORKERS: n=${samplesMs.length} median=${medianMs.toFixed(2)}ms p95=${p95Ms.toFixed(2)}ms max=${samplesMs.at(-1)!.toFixed(2)}ms`
    );
    expect(medianMs).toBeLessThan(250);
  });

  it('updates Sandbox sharing parity immediately on a member-only Policy group edit (sprint-access 4.2)', async () => {
    const f = await setupSharingFixture();
    const workerA = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-a',
      runtimeKind: 'codex',
    });
    const workerB = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-b',
      runtimeKind: 'pi',
    });
    const groupStatement: PolicyDocumentV1['statements'][number] = {
      id: 'srv_prohibit_contractors_tool',
      kind: 'permission',
      state: 'active',
      author: { kind: 'human', id: f.userId },
      authority: { kind: 'human', userId: f.userId },
      authoredAt: BASE_TIME,
      lifetime: {
        anchor: {
          kind: 'workspace',
          id: f.fixture.workspaceId,
          owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
        },
      },
      scope: {
        subjects: [{ kind: 'group', id: 'contractors' }],
        resources: [
          {
            kind: 'mcp-tool',
            workspaceId: f.fixture.workspaceId,
            serverId: 'openkit-work',
            toolName: 'work.artifact.submit',
          },
        ],
        actions: ['tool.use'],
      },
      effect: 'prohibit',
      grant: { kind: 'ordinary' },
    };

    // 1. User not in group: two Workers share one Sandbox cleanly.
    const withoutMember: PolicyDocumentV1 = {
      schemaVersion: 1,
      groups: [{ id: 'contractors', members: [] }],
      statements: [groupStatement],
    };
    admitServerPolicyInCore(f.fixture.core, withoutMember, f.userId);
    const ownerWithout = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId, { serverPolicy: withoutMember }),
    };
    const admitted = await evaluateSandboxSharingAdmission({
      owner: ownerWithout,
      candidate: workerB,
      candidateManifest: f.manifest,
      sandbox: f.makeOpenSandbox(workerA),
      sandboxManifest: f.manifest,
      openResidents: [workerA],
    });
    expect(admitted.decision).toBe('admit');
    if (admitted.decision !== 'admit') throw new Error('Expected admit');

    // 2. Workspace-anchored Server Policy group prohibition: member-only edit adds `f.userId` to
    //    `contractors` (statement bytes unchanged) -> live exposureDigest changes immediately,
    //    and moving `f.userId` back out restores the original exposureDigest.
    const withMember: PolicyDocumentV1 = {
      schemaVersion: 1,
      groups: [{ id: 'contractors', members: [f.userId] }],
      statements: [groupStatement],
    };
    admitServerPolicyInCore(f.fixture.core, withMember, f.userId);
    const ownerWith = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId, { serverPolicy: withMember }),
    };
    const freshAdmitWithMember = await evaluateSandboxSharingAdmission({
      owner: ownerWith,
      candidate: workerB,
      candidateManifest: f.manifest,
      sandbox: f.makeOpenSandbox(workerA),
      sandboxManifest: f.manifest,
      openResidents: [workerA],
    });
    expect(freshAdmitWithMember.decision).toBe('admit');
    if (freshAdmitWithMember.decision !== 'admit') throw new Error('Expected admit');
    expect(freshAdmitWithMember.exposureDigest).not.toBe(admitted.exposureDigest);

    const backOut = await evaluateSandboxSharingAdmission({
      owner: ownerWithout,
      candidate: workerB,
      candidateManifest: f.manifest,
      sandbox: f.makeOpenSandbox(workerA),
      sandboxManifest: f.manifest,
      openResidents: [workerA],
    });
    expect(backOut.decision).toBe('admit');
    if (backOut.decision !== 'admit') throw new Error('Expected admit');
    expect(backOut.exposureDigest).toBe(admitted.exposureDigest);

    // 3. Workspace Policy Thread prohibition naming a group:
    //    Before adding `f.userId`, two Workers of `agent-a` in threadA and threadB share cleanly at join and call time.
    //    After a member-only edit adds `f.userId` to `thread-a-blocked` (statement bytes unchanged),
    //    join refuses sharing and live call parity immediately returns `refuse-and-stop`.
    const workerAOnB = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-a',
      runtimeKind: 'codex',
    });
    const threadABoundary: PolicyDocumentV1['statements'][number] = {
      id: 'ws_boundary_thread_a_group',
      kind: 'managed-boundary',
      state: 'active',
      author: { kind: 'human', id: f.userId },
      authority: { kind: 'human', userId: f.userId },
      authoredAt: BASE_TIME,
      lifetime: {
        anchor: {
          kind: 'workspace',
          id: f.fixture.workspaceId,
          owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
        },
      },
      scope: {
        subjects: [],
        resources: [
          {
            kind: 'container',
            container: {
              kind: 'thread',
              id: f.threadA,
              owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
            },
          },
        ],
        actions: [],
      },
    };
    const threadAAllowAgent: PolicyDocumentV1['statements'][number] = {
      id: 'ws_allow_agent_a_thread_a',
      kind: 'permission',
      state: 'active',
      author: { kind: 'human', id: f.userId },
      authority: { kind: 'human', userId: f.userId },
      authoredAt: BASE_TIME,
      lifetime: {
        anchor: {
          kind: 'workspace',
          id: f.fixture.workspaceId,
          owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
        },
      },
      scope: {
        subjects: [{ kind: 'human', id: f.userId }],
        resources: [
          {
            kind: 'container',
            container: {
              kind: 'thread',
              id: f.threadA,
              owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
            },
          },
        ],
        actions: ['thread.read', 'workspace.write', 'network.egress', 'vault.use'],
      },
      effect: 'allow',
      grant: { kind: 'agent-process', agentId: 'agent-a' },
    };
    const threadGroupStatement: PolicyDocumentV1['statements'][number] = {
      id: 'ws_prohibit_group_thread_a',
      kind: 'permission',
      state: 'active',
      author: { kind: 'human', id: f.userId },
      authority: { kind: 'human', userId: f.userId },
      authoredAt: BASE_TIME,
      lifetime: {
        anchor: {
          kind: 'workspace',
          id: f.fixture.workspaceId,
          owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
        },
      },
      scope: {
        subjects: [{ kind: 'group', id: 'thread-a-blocked' }],
        resources: [
          {
            kind: 'container',
            container: {
              kind: 'thread',
              id: f.threadA,
              owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
            },
          },
        ],
        actions: ['thread.read'],
      },
      effect: 'prohibit',
      grant: { kind: 'ordinary' },
    };
    const wsStatements = [threadABoundary, threadAAllowAgent, threadGroupStatement];
    const wsOwnerWithout = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId, {
        serverPolicy: withoutMember,
        workspacePolicy: {
          schemaVersion: 1,
          groups: [{ id: 'thread-a-blocked', members: [] }],
          statements: wsStatements,
        },
      }),
    };
    const wsAdmitBefore = await evaluateSandboxSharingAdmission({
      owner: wsOwnerWithout,
      candidate: workerAOnB,
      candidateManifest: f.manifest,
      sandbox: f.makeOpenSandbox(workerA),
      sandboxManifest: f.manifest,
      openResidents: [workerA],
    });
    expect(wsAdmitBefore, JSON.stringify(wsAdmitBefore)).toMatchObject({ decision: 'admit' });
    expect(
      await evaluateSharedSandboxCallParity({
        owner: wsOwnerWithout,
        sandboxRuntimeId: 'sbx_ws_group_edit',
        storedState: {
          fenced: false,
          openParticipants: [storedRefOf(workerA), storedRefOf(workerAOnB)],
        },
        openWorkers: [workerA, workerAOnB],
      })
    ).toMatchObject({ allowed: true });

    const wsOwnerWith = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId, {
        serverPolicy: withoutMember,
        workspacePolicy: {
          schemaVersion: 1,
          groups: [{ id: 'thread-a-blocked', members: [f.userId] }],
          statements: wsStatements,
        },
      }),
    };
    expect(
      await evaluateSandboxSharingAdmission({
        owner: wsOwnerWith,
        candidate: workerAOnB,
        candidateManifest: f.manifest,
        sandbox: f.makeOpenSandbox(workerA),
        sandboxManifest: f.manifest,
        openResidents: [workerA],
      })
    ).toMatchObject({ decision: 'separate-sandbox', reason: 'resident-authority-invalid' });
    expect(
      await evaluateSharedSandboxCallParity({
        owner: wsOwnerWith,
        sandboxRuntimeId: 'sbx_ws_group_edit',
        storedState: {
          fenced: false,
          openParticipants: [storedRefOf(workerA), storedRefOf(workerAOnB)],
        },
        openWorkers: [workerA, workerAOnB],
      })
    ).toEqual({
      allowed: false,
      fastPath: false,
      action: 'refuse-and-stop',
      reason: 'candidate-authority-invalid',
      neighbourMessage: SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
    });

    // R3 control: an unchanged group-free Policy produces the exact pre-groups v2 exposureDigest
    // (bare 64-hex statement segment, no duplicate `sha256:` prefix).
    const groupFreeWsStatements = [threadABoundary, threadAAllowAgent];
    const groupFreeOwner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId, {
        workspacePolicy: {
          schemaVersion: 1,
          statements: groupFreeWsStatements,
        },
      }),
    };
    const groupFreeAdmit = await evaluateSandboxSharingAdmission({
      owner: groupFreeOwner,
      candidate: workerAOnB,
      candidateManifest: f.manifest,
      sandbox: f.makeOpenSandbox(workerA),
      sandboxManifest: f.manifest,
      openResidents: [workerA],
    });
    expect(groupFreeAdmit.decision).toBe('admit');
    if (groupFreeAdmit.decision !== 'admit') throw new Error('expected admit');
    const preGroupsStatementProjection = (withExtraShaPrefix: boolean) =>
      groupFreeWsStatements
        .map(
          (statement) =>
            `${statement.kind}:${statement.id}:${withExtraShaPrefix ? 'sha256:' : ''}${sha256CanonicalJson(statement)}`
        )
        .sort(compareCodeUnits);
    const baseExpectedPayload = {
      version: SHARED_SANDBOX_EXPOSURE_VERSION,
      workspaceRole: groupFreeAdmit.subject.workspaceRole,
      isAdministrator: groupFreeAdmit.subject.isAdministrator,
      mayNetwork: true,
      mayUseVault: true,
      closedThreadIds: [],
      effectiveWorkspacePolicyStatements: preGroupsStatementProjection(false),
      effectiveServerPolicyStatements: [],
      liveServerPolicyToolDecisions: [],
      liveAllowedLogicalModelIds: 'all',
      packageAllowedLogicalModels: ['claude-sonnet', 'gpt-5'],
      llmMode: 'gateway',
      suppliedMcpServers: [],
      liveTeamToolAccess: [],
      sandboxPolicy: {
        filesystem: { default: 'deny', rules: [] },
        network: { default: 'deny', rules: [] },
        process: { default: 'deny', rules: [] },
        secrets: { visibility: 'placeholder-only' },
        artifacts: { outputsMustBeDeclared: true },
      },
      liveNetworkGrants: resolveAgentSandboxNetwork(undefined, undefined),
      reachableWorkspaceVaultGrants: [],
      reachableServerMcpGrants: [],
      declaredSecrets: [],
    };
    expect(groupFreeAdmit.exposureDigest).toBe(
      `sha256:${sha256CanonicalJson(baseExpectedPayload)}`
    );
    expect(groupFreeAdmit.exposureDigest).not.toBe(
      `sha256:${sha256CanonicalJson({
        ...baseExpectedPayload,
        effectiveWorkspacePolicyStatements: preGroupsStatementProjection(true),
      })}`
    );
  });

  it('refuses only the single call (never stops siblings) on missing-required-fact or stored-participants-mismatch and recovers on the next call', async () => {
    const f = await setupSharingFixture();
    const owner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId),
    };
    const workerA = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-a',
      runtimeKind: 'codex',
    });
    const workerB = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-b',
      runtimeKind: 'pi',
    });

    // Case 1: missing-required-fact (for example a transient read error / unreadable fact) refuses
    // this single call without stopping healthy siblings, and the next call succeeds once readable.
    const transientMissing = await evaluateSharedSandboxCallParity({
      owner,
      sandboxRuntimeId: 'sbx_transient_missing',
      storedState: {
        fenced: false,
        openParticipants: [storedRefOf(workerA), storedRefOf(workerB)],
      },
      openWorkers: [workerA, { ...workerB, environmentPackage: null }],
    });
    expect(transientMissing).toEqual({
      allowed: false,
      fastPath: false,
      action: 'refuse-call-only',
      reason: 'missing-required-fact',
    });

    // Transient storage read throw (e.g. non-open / busy NanoHost store) also yields refuse-call-only!
    const storageUnavailable = await evaluateSharedSandboxCallParity({
      owner: { dataRoot: '/nonexistent-s8-transient-root', runtimeConfig: owner.runtimeConfig },
      sandboxRuntimeId: 'sbx_transient_db',
      openWorkers: [workerA, workerB],
    });
    expect(storageUnavailable).toEqual({
      allowed: false,
      fastPath: false,
      action: 'refuse-call-only',
      reason: 'missing-required-fact',
    });

    // Case 2: stored-participants-mismatch (a Worker joined or ended between two reads) refuses
    // this single call without stopping healthy siblings, and once the caller refreshes it allows!
    const joinRace = await evaluateSharedSandboxCallParity({
      owner,
      sandboxRuntimeId: 'sbx_join_race',
      storedState: {
        fenced: false,
        openParticipants: [storedRefOf(workerA), storedRefOf(workerB)],
      },
      openWorkers: [workerA],
    });
    expect(joinRace).toEqual({
      allowed: false,
      fastPath: false,
      action: 'refuse-call-only',
      reason: 'stored-participants-mismatch',
    });

    // Next call with current participants succeeds cleanly (nothing was fenced or stopped).
    expect(
      await evaluateSharedSandboxCallParity({
        owner,
        sandboxRuntimeId: 'sbx_join_race',
        storedState: {
          fenced: false,
          openParticipants: [storedRefOf(workerA), storedRefOf(workerB)],
        },
        openWorkers: [workerA, workerB],
      })
    ).toEqual({ allowed: true, fastPath: false });
  });

  it('shares one Sandbox across default installation Agents built through real readWorkerSupply and buildWorkerEnvironmentPackage, and isolates runtime-file secrets', async () => {
    const f = await setupSharingFixture();
    const agentsDir = resolve(process.cwd(), 'data-templates/config/agents');
    const loadDefaultManifest = (fileName: string) =>
      AuthoredAgentConfigSchema.parse(
        JSON.parse(readFileSync(resolve(agentsDir, fileName), 'utf8'))
      );

    const codexManifest = loadDefaultManifest('codex.agent.jsonc');
    const piManifest = loadDefaultManifest('pi.agent.jsonc');
    const opencodeManifest = loadDefaultManifest('opencode-server.agent.jsonc');
    const allManifests = [codexManifest, piManifest, opencodeManifest];
    const emptyCompiledPolicy = compileServerPolicy(undefined);

    const runtimeConfig = {
      current: () => ({
        openKitConfig: {
          policy: { mediation: { schemaVersion: 1, statements: [] } },
          gateway: { enabled: true },
        },
        compiledServerPolicy: emptyCompiledPolicy,
        providerRegistry: { providers: [] },
        workspaceConfigs: [
          {
            workspaceId: f.fixture.workspaceId,
            config: {
              workspace: {
                name: 'Default Agents Workspace',
                policy: { mediation: { schemaVersion: 1, statements: [] } },
              },
            },
          },
        ],
        agentManifests: allManifests,
      }),
    } as unknown as Pick<RuntimeConfigManager, 'current'>;
    const owner = { dataRoot: f.fixture.dataRoot, runtimeConfig };

    const imageEnv = {
      imageDigest: IMAGE_DIGEST,
      defaultsDigest: `sha256:${sha256Hex('defaults')}`,
      values: {},
    };
    const logicalModels = {
      preferredLogicalModelId: 'smart',
      allowed: [
        {
          id: 'smart',
          displayName: 'Smart',
          routes: [],
        },
        {
          id: 'fast',
          displayName: 'Fast',
          routes: [],
        },
      ],
    };

    const buildRealWorker = async (
      manifest: ReturnType<typeof loadDefaultManifest>,
      threadId: string,
      preferredLogicalModelId: string,
      participantId: string
    ) => {
      const turnId = allocateEntityId('tu');
      const launchId = allocateEntityId('launch');
      const attemptId = allocateEntityId('attempt');
      const packageSnapshotId = `aep_${turnId}`;
      const requestId = `req_${turnId}`;
      const triggerActor = {
        kind: 'user' as const,
        id: f.userId,
      };
      const turn: Turn = {
        id: turnId,
        threadId,
        owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
        agentId: manifest.id,
        agentProfileId: 'default',
        configVersion: null,
        error: null,
        status: 'pending',
        triggerActor,
        startedAt: null,
        completedAt: null,
        durationMs: null,
        items: [],
      };
      await createTurn(workspaceHistory(f.fixture.dataRoot, f.fixture.workspaceId, CORE_CALLER), {
        turn: {
          id: turnId,
          owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
          threadId,
          triggerActor,
          error: null,
          agentId: manifest.id,
          agentProfileId: 'default',
          configVersion: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        },
        preview: 'Implement feature.',
        start: false,
        captureCoverage: { scope: 'server', value: 'on' },
      });
      const admission: SchedulerAdmissionAuthorityRecord = {
        workspaceId: f.fixture.workspaceId,
        threadId,
        turnId,
        triggerActor,
        serverAdminTokenId: null,
        credentialRef: { kind: 'token', id: f.tokenA },
      };
      const resolvedManifest = {
        ...manifest,
        sandbox: {
          ...(manifest.sandbox?.backend ? { backend: manifest.sandbox.backend } : {}),
          credentialDeclarations: [],
          filesystem: manifest.sandbox?.filesystem ?? [],
          network: manifest.sandbox?.network ?? [],
        },
      };
      const setup: ResolvedAgentSetup = {
        manifest: resolvedManifest,
        profileId: 'default',
        logicalModels: {
          preferredLogicalModelId,
          allowed:
            logicalModels.allowed as unknown as ResolvedAgentSetup['logicalModels']['allowed'],
        },
      };
      const supply = await readWorkerSupply(
        owner,
        {
          workspaceId: f.fixture.workspaceId,
          turn,
          launchId,
          packageSnapshotId,
          requestId,
          authority: admission,
        },
        setup,
        imageEnv,
        new AbortController().signal
      );
      const aep = buildWorkerEnvironmentPackage({
        snapshotId: packageSnapshotId,
        launchId,
        requestId,
        turn,
        inputText: 'Implement feature.',
        setup,
        supply,
        imageDigest: IMAGE_DIGEST,
        workSlotRef: `slot_${participantId}`,
        source: null,
        context: {
          id: `context_${turnId}`,
          kind: 'generated',
          access: 'read-only',
          source: { kind: 'generated', pathRef: `contexts/${turnId}` },
          target: `/openkit/sessions/${launchId}/context`,
          materialization: {
            strategy: 'filesystem',
            slotId: 'context',
            contentDigest: `sha256:${'c'.repeat(64)}`,
          },
        },
        now: BASE_TIME,
      });
      const worker: OpenSharingWorkerContext = {
        participantId,
        workspaceId: f.fixture.workspaceId,
        threadId,
        turnId,
        attemptId,
        launchId,
        packageSnapshotId,
        agentId: manifest.id,
        admission,
        environmentPackage: aep,
      };
      const staticManifest: SandboxStaticManifest = {
        ...f.manifest,
        policyIntent: supply.policy.intent,
        createCredentialBindings: supply.secretFiles,
      };
      return { worker, staticManifest, aep };
    };

    const codex = await buildRealWorker(codexManifest, f.threadA, 'smart', 'sp_default_codex');
    const pi = await buildRealWorker(piManifest, f.threadB, 'fast', 'sp_default_pi');
    const opencode = await buildRealWorker(
      opencodeManifest,
      f.threadC,
      'smart',
      'sp_default_opencode'
    );

    // Every real package carries runtime.session.reuse === 'never' (no post-end warm reuse), yet
    // all three shipped default Agents (codex, pi, opencode) share one Sandbox concurrently!
    expect(codex.aep.runtime.session?.reuse).toBe('never');
    expect(pi.aep.runtime.session?.reuse).toBe('never');
    expect(computeSandboxCompatibilityKeyV2(codex.staticManifest)).toBe(
      computeSandboxCompatibilityKeyV2(pi.staticManifest)
    );
    expect(computeSandboxCompatibilityKeyV2(codex.staticManifest)).toBe(
      computeSandboxCompatibilityKeyV2(opencode.staticManifest)
    );

    const makeRealSandbox = (resident: typeof codex) =>
      f.makeOpenSandbox(resident.worker, {
        sandboxCompatibilityKey: computeSandboxCompatibilityKeyV2(resident.staticManifest),
      });

    const codexAndPi = await evaluateSandboxSharingAdmission({
      owner,
      candidate: pi.worker,
      candidateManifest: pi.staticManifest,
      sandbox: makeRealSandbox(codex),
      sandboxManifest: codex.staticManifest,
      openResidents: [codex.worker],
    });
    expect(codexAndPi).toMatchObject({ decision: 'admit', exposureVersion: '2' });

    const codexAndOpencode = await evaluateSandboxSharingAdmission({
      owner,
      candidate: opencode.worker,
      candidateManifest: opencode.staticManifest,
      sandbox: makeRealSandbox(codex),
      sandboxManifest: codex.staticManifest,
      openResidents: [codex.worker],
    });
    expect(codexAndOpencode).toMatchObject({ decision: 'admit', exposureVersion: '2' });

    const piAndOpencode = await evaluateSandboxSharingAdmission({
      owner,
      candidate: opencode.worker,
      candidateManifest: opencode.staticManifest,
      sandbox: makeRealSandbox(pi),
      sandboxManifest: pi.staticManifest,
      openResidents: [pi.worker],
    });
    expect(piAndOpencode).toMatchObject({ decision: 'admit', exposureVersion: '2' });

    // A runtime-file secret stays isolated in its own Sandbox (restricted-placement).
    const fileSecretRefId = allocateEntityId('vault');
    const fileSecretGrantId = allocateEntityId('grant');
    const fileSecretRef = await createVaultReferenceOffMain(f.fixture.dataRoot, {
      sealed: fixtureMaterial(
        { ownerScope: 'workspace', workspaceId: f.fixture.workspaceId },
        fileSecretRefId,
        1
      ),
      actor: { kind: 'system', id: 'core', responsibleUserId: null },
      ownerScope: 'workspace',
      workspaceId: f.fixture.workspaceId,
      referenceId: fileSecretRefId,
      secretKind: 'api-key',
      displayName: 'File Secret',
    });
    await createVaultGrantOffMain(f.fixture.dataRoot, {
      ownerScope: 'workspace',
      workspaceId: f.fixture.workspaceId,
      grantId: fileSecretGrantId,
      vaultReferenceId: fileSecretRef.reference.referenceId,
      allowedInjectionPaths: ['runtime-file'],
      targetAgentId: null,
      lifetime: 'workspace',
      subjectSummary: 'File secret grant',
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const fileSecretWorker: OpenSharingWorkerContext = {
      ...pi.worker,
      environmentPackage: {
        ...pi.aep,
        credentials: {
          declarations: [
            {
              id: 'file_secret_1',
              requirementId: 'file_secret_1',
              vaultGrantId: fileSecretGrantId,
              visibility: 'runtime-file',
              targetPath: '/run/secrets/app.key',
            },
          ],
        },
      },
    };
    const fileSecretDecision = await evaluateSandboxSharingAdmission({
      owner,
      candidate: fileSecretWorker,
      candidateManifest: pi.staticManifest,
      sandbox: makeRealSandbox(codex),
      sandboxManifest: codex.staticManifest,
      openResidents: [codex.worker],
    });
    expect(fileSecretDecision).toMatchObject({
      decision: 'separate-sandbox',
      reason: 'restricted-placement',
    });
  });

  it('keeps main-thread-only event-loop block time within budget with a 300-statement Server Policy', async () => {
    const f = await setupSharingFixture();
    const statements: PolicyDocumentV1['statements'] = [];
    for (let i = 0; i < 150; i += 1) {
      statements.push({
        id: `pol_bench_cond_${i}`,
        kind: 'permission',
        state: 'active',
        author: { kind: 'human', id: f.userId },
        authority: { kind: 'human', userId: f.userId },
        authoredAt: BASE_TIME,
        lifetime: {
          anchor: {
            kind: 'workspace',
            id: f.fixture.workspaceId,
            owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
          },
        },
        scope: {
          subjects: [{ kind: 'human', id: f.userId }],
          resources: [
            {
              kind: 'mcp-tool',
              workspaceId: f.fixture.workspaceId,
              serverId: `team_srv_${i % 10}`,
              toolName: `tool_${i}`,
            },
          ],
          actions: ['tool.use'],
        },
        effect: i % 2 === 0 ? 'require_approval' : 'prohibit',
        grant: { kind: 'ordinary' },
      });
    }
    for (let i = 0; i < 150; i += 1) {
      const bindScope = {
        subjects: [{ kind: 'human' as const, id: f.userId }],
        resources: [
          {
            kind: 'mcp-tool' as const,
            workspaceId: f.fixture.workspaceId,
            serverId: `team_srv_${i % 10}`,
            toolName: `tool_${i}`,
          },
        ],
        actions: ['tool.use'],
      };
      statements.push({
        id: `pol_bench_bind_${i}`,
        kind: 'binding',
        state: 'active',
        order: i,
        mode: 'gate',
        stage: 'decide',
        operation: 'mcp.call-tool',
        author: { kind: 'human', id: f.userId },
        authority: { kind: 'human', userId: f.userId },
        authoredAt: BASE_TIME,
        lifetime: {
          anchor: {
            kind: 'workspace',
            id: f.fixture.workspaceId,
            owner: { kind: 'workspace', workspaceId: f.fixture.workspaceId },
          },
        },
        scope: bindScope,
        participant: {
          kind: 'deterministic',
          id: `gate_bench_${i}`,
          version: `sha256:${'9'.repeat(64)}`,
        },
        inputDisclosure: bindScope,
        timeoutMs: 5_000,
        failure: 'escalate-to-human',
        circuit: { failures: 3, recoveryAfterMs: 60_000 },
      });
    }
    const largeServerPolicy: PolicyDocumentV1 = { schemaVersion: 1, statements };
    admitServerPolicyInCore(f.fixture.core, largeServerPolicy, f.userId);
    const largeOwner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId, { serverPolicy: largeServerPolicy }),
    };
    const workerA = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-a',
      runtimeKind: 'codex',
    });
    const workerB = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-b',
      runtimeKind: 'pi',
    });
    const benchStored = {
      fenced: false,
      openParticipants: [storedRefOf(workerA), storedRefOf(workerB)],
    };

    // Warm caches once before sampling.
    expect(
      await evaluateSharedSandboxCallParity({
        owner: largeOwner,
        sandboxRuntimeId: 'sbx_bench_300',
        storedState: benchStored,
        openWorkers: [workerA, workerB],
      })
    ).toEqual({ allowed: true, fastPath: false });

    const elDelay = monitorEventLoopDelay({ resolution: 1 });
    elDelay.enable();
    const cpuSamplesMs: number[] = [];
    const wallSamplesMs: number[] = [];
    for (let i = 0; i < 40; i += 1) {
      const cpuBefore = process.cpuUsage();
      const wallBefore = performance.now();
      const res = await evaluateSharedSandboxCallParity({
        owner: largeOwner,
        sandboxRuntimeId: 'sbx_bench_300',
        storedState: benchStored,
        openWorkers: [workerA, workerB],
      });
      const wallMs = performance.now() - wallBefore;
      const cpuDelta = process.cpuUsage(cpuBefore);
      const totalCpuMs = (cpuDelta.user + cpuDelta.system) / 1000;
      expect(res).toEqual({ allowed: true, fastPath: false });
      wallSamplesMs.push(wallMs);
      cpuSamplesMs.push(totalCpuMs);
    }
    elDelay.disable();
    cpuSamplesMs.sort((a, b) => a - b);
    wallSamplesMs.sort((a, b) => a - b);
    const p50Cpu = cpuSamplesMs[Math.floor(cpuSamplesMs.length * 0.5)]!;
    const p95Cpu = cpuSamplesMs[Math.floor(cpuSamplesMs.length * 0.95)]!;
    const p99Cpu =
      cpuSamplesMs[Math.min(cpuSamplesMs.length - 1, Math.floor(cpuSamplesMs.length * 0.99))]!;
    const elP50Ms = elDelay.percentile(50) / 1e6;
    const elP99Ms = elDelay.percentile(99) / 1e6;
    const elMaxMs = elDelay.max / 1e6;
    console.info(
      `S8_CALL_PARITY_MAIN_LOOP_300_STATEMENTS: n=${cpuSamplesMs.length} elDelayP50=${elP50Ms.toFixed(2)}ms elDelayP99=${elP99Ms.toFixed(2)}ms elDelayMax=${elMaxMs.toFixed(2)}ms procCpuP50=${p50Cpu.toFixed(2)}ms procCpuP95=${p95Cpu.toFixed(2)}ms procCpuP99=${p99Cpu.toFixed(2)}ms wallP50=${wallSamplesMs[Math.floor(wallSamplesMs.length * 0.5)]!.toFixed(2)}ms`
    );
    expect(elP99Ms).toBeLessThan(15);
  });
});

// Keep SharingWorkerContext type checked as an exported input contract.
const _assertContextAssignability = (w: OpenSharingWorkerContext): SharingWorkerContext => w;
void _assertContextAssignability;
