/**
 * Contract proofs for M5 shared-Sandbox participant exposure parity after Turn close
 * through actual Sandbox end, legitimate independent cleanup and warm reuse preservation,
 * and symmetric both-order placement isolation for incompatible rights.
 *
 * Anchors:
 * - docs/core/runtime-model.md (A-RUN-7)
 * - docs/core/sandbox.md (A-SBX-15, A-SBX-16, A-SBX-18, A-SBX-21, A-SBX-26, A-SBX-29, A-SBX-44)
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
} from '@openkit/config-schema';
import { allocateEntityId, type PolicyDocumentV1 } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread } from '../history/work-history-writes.js';
import { compileServerPolicy } from '../policy/admitted-document.js';
import {
  ensureInitialPolicyRevisionInTx,
  readActiveCompiledPolicyInTx,
} from '../policy/policy-revision-kind.js';
import type { SchedulerAdmissionAuthorityRecord } from '../policy/worker-lineage-authorizer.js';
import type {
  OpenExecutionSandboxSummary,
  SandboxParticipantSummary,
} from '../runtime/execution-turn-storage-ops.js';
import {
  computeSandboxCompatibilityKeyV2,
  evaluateCreatorSharingEnvelope,
  evaluateSandboxSharingAdmission,
  evaluateSharedSandboxCallParity,
  type OpenSharingWorkerContext,
  type SandboxStaticManifest,
  SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
  SHARED_SANDBOX_EXPOSURE_VERSION,
  type StoredOpenParticipantRef,
} from '../runtime/sandbox-sharing-admission.js';
import { controlStoreFor } from './control-store.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { serverStoragePath } from './fs-layout.js';
import { applyServerOwnerJournal } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';
import { createStorageFixture } from './test-support/storage-fixture.js';
import { publishFixtureWorkspacePolicy } from './test-support/workspace-restore-policy.js';
import { recordNanoHostDatabase } from './user-database.js';

const BASE_TIME = '2026-12-28T03:00:00.000Z';
const IMAGE_DIGEST = `sha256:${'a'.repeat(64)}`;
const LAYOUT_DIGEST = `sha256:${'b'.repeat(64)}`;

interface AgentManifestStub {
  readonly id: string;
  readonly allowedLogicalModelIds?: 'all' | readonly string[];
  readonly preferredLogicalModelId?: string;
}

const DEFAULT_AGENTS: readonly AgentManifestStub[] = [
  { id: 'agent-a', preferredLogicalModelId: 'gpt-5', allowedLogicalModelIds: 'all' },
  { id: 'agent-b', preferredLogicalModelId: 'claude-sonnet', allowedLogicalModelIds: 'all' },
  { id: 'agent-c', preferredLogicalModelId: 'gpt-5', allowedLogicalModelIds: 'all' },
];

const cleanupFns: Array<() => Promise<void> | void> = [];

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
    readonly serverPolicy?: PolicyDocumentV1;
    readonly agentManifests?: readonly AgentManifestStub[];
    readonly workspaceAgents?: ReadonlyArray<{
      readonly agentId: string;
      readonly allowedLogicalModelIds?: 'all' | readonly string[];
    }>;
  }
): Pick<RuntimeConfigManager, 'current'> {
  const manifests = (options?.agentManifests ?? DEFAULT_AGENTS).map((stub) => ({
    id: stub.id,
    defaultProfileId: null,
    models: {
      preferredLogicalModelId: stub.preferredLogicalModelId ?? 'gpt-5',
      allowedLogicalModelIds: stub.allowedLogicalModelIds ?? 'all',
    },
    mcp: [],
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
                name: 'M5 Continuity Workspace',
                ...(options?.workspaceAgents ? { agents: options.workspaceAgents } : {}),
              },
            },
          },
        ],
      }) as unknown as ReturnType<RuntimeConfigManager['current']>,
  };
}

function makeAep(input: {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly launchId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly runtimeKind: 'codex' | 'pi';
  readonly declarations?: AgentEnvironmentPackage['credentials']['declarations'] | undefined;
}): AgentEnvironmentPackage {
  return AgentEnvironmentPackageSchema.parse({
    schemaVersion: 1,
    packageId: `aepkg_${input.agentId}`,
    snapshotId: `aep_${input.turnId}`,
    createdAt: BASE_TIME,
    scope: {
      workspaceId: input.workspaceId,
      threadId: input.threadId,
      turnId: input.turnId,
      launchId: input.launchId,
      triggerActor: { kind: 'user', id: input.userId },
      requestId: `req_${input.turnId}`,
    },
    agent: {
      agentId: input.agentId,
      profileId: null,
      displayName: `Agent ${input.agentId}`,
      runtimeKind: input.runtimeKind,
      runtimeVersion: input.runtimeKind === 'codex' ? '0.169.0' : '1.5.2',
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
      session: { reuse: 'never', resumeHandleRef: null },
    },
    workspace: { root: '/workspace', inputs: [], generatedFiles: [], outputs: [] },
    supply: { skills: [], mcpServers: [], services: [] },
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
      inference: { allowedProviderInstanceIds: ['prov_default'] },
      secrets: { visibility: 'placeholder-only' },
      artifacts: { outputsMustBeDeclared: true },
    },
    llm: {
      mode: 'gateway',
      preferredLogicalModelId: 'gpt-5',
      routes: ['gpt-5', 'claude-sonnet'].map((modelId) => ({
        id: modelId,
        providerInstanceId: 'prov_default',
        model: modelId,
        endpoint: { kind: 'openai-compatible', upstream: { kind: 'nanocore-gateway' } },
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

async function setupFixture() {
  const userA = allocateEntityId('usr');
  const userB = allocateEntityId('usr');
  const fixture = createStorageFixture([userA, userB]);
  cleanupFns.push(() => fixture.close());

  for (const id of [userA, userB]) {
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
  const sessionA = allocateEntityId('auth');
  const sessionB = allocateEntityId('auth');
  const nowMs = Date.now();
  for (const [tokenId, ownerUserId] of [
    [tokenA, userA],
    [tokenB, userA],
  ] as const) {
    fixture.core
      .prepare(
        `INSERT INTO openkit_access_tokens (
           token_id, token_hash, owner_user_id, scope,
           status, issued_at, expires_at, schema_version
         ) VALUES (?, ?, ?, 'workspace', 'active', ?, '2099-12-31T00:00:00.000Z', 1)`
      )
      .run(tokenId, sha256Hex(`tok-${tokenId}`), ownerUserId, BASE_TIME);
    fixture.core
      .prepare('INSERT INTO token_workspaces (token_id, workspace_id) VALUES (?, ?)')
      .run(tokenId, fixture.workspaceId);
  }
  for (const [sid, sidUserId] of [
    [sessionA, userA],
    [sessionB, userB],
  ] as const) {
    fixture.core
      .prepare(
        `INSERT INTO session (id, expires_at, token, created_at, updated_at, user_id) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(sid, nowMs + 86_400_000, `st-${sid}`, nowMs, nowMs, sidUserId);
  }

  const scope = { kind: 'workspace', workspaceId: fixture.workspaceId } as const;
  const workspace = controlStoreFor(fixture.workspace);
  const initial = workspace.write((tx) => ensureInitialPolicyRevisionInTx(tx, scope));
  const initializeServer = () =>
    controlStoreFor(fixture.core).write((tx) =>
      ensureInitialPolicyRevisionInTx(tx, { kind: 'server' })
    );
  const publishPolicy = (document: PolicyDocumentV1) => {
    publishFixtureWorkspacePolicy(fixture.workspace, fixture.workspaceId, userA, document);
    const active = workspace.read((tx) => readActiveCompiledPolicyInTx(tx, scope));
    expect(active.revision.document).toEqual(document);
  };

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

  let seq = 0;
  const makeWorker = (opts: {
    readonly threadId: string;
    readonly agentId: string;
    readonly runtimeKind: 'codex' | 'pi';
    readonly user?: string;
    readonly credentialRef?: { readonly kind: 'token' | 'session'; readonly id: string };
    readonly declarations?: AgentEnvironmentPackage['credentials']['declarations'];
  }): OpenSharingWorkerContext => {
    seq += 1;
    const turnId = allocateEntityId('tu');
    const attemptId = allocateEntityId('attempt');
    const launchId = allocateEntityId('launch');
    const who = opts.user ?? userA;
    const admission: SchedulerAdmissionAuthorityRecord = {
      workspaceId: fixture.workspaceId,
      threadId: opts.threadId,
      turnId,
      triggerActor: { kind: 'user', id: who },
      serverAdminTokenId: null,
      credentialRef: opts.credentialRef ?? { kind: 'token', id: tokenA },
    };
    const environmentPackage = makeAep({
      workspaceId: fixture.workspaceId,
      threadId: opts.threadId,
      turnId,
      launchId,
      userId: who,
      agentId: opts.agentId,
      runtimeKind: opts.runtimeKind,
      declarations: opts.declarations,
    });
    return {
      participantId: `sp_m5_${seq}`,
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

  const participantRow = (
    worker: OpenSharingWorkerContext,
    state: 'claimed' | 'disposed',
    envelope: { readonly sharingGroup: string; readonly exposureDigest: string },
    exposureVersion: string = SHARED_SANDBOX_EXPOSURE_VERSION
  ): SandboxParticipantSummary => ({
    participantId: worker.participantId,
    state,
    workspaceId: fixture.workspaceId,
    dbGeneration: 1,
    threadId: worker.threadId,
    turnId: worker.turnId,
    attemptId: worker.attemptId,
    launchId: worker.launchId,
    agentId: worker.agentId,
    principalId: worker.admission!.triggerActor.id,
    sharingGroup: envelope.sharingGroup,
    exposureDigest: envelope.exposureDigest,
    exposureVersion,
    workSlotRef: `slot_${worker.participantId}`,
    harnessInstanceId: `h_${worker.participantId}`,
    harnessHandleId: `hnd_${worker.participantId}`,
    closeDeadlineAt: state === 'disposed' ? BASE_TIME : null,
  });

  const makeSandbox = (
    participants: readonly SandboxParticipantSummary[]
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
  > => ({
    sandboxRuntimeId: 'sbx_m5_1',
    lifecycleState: 'open',
    drainState: 'accepting',
    wholeRetirementPinned: false,
    tokenFenced: false,
    recoveryRequired: false,
    maxActiveTurns: 4,
    sandboxCompatibilityKey: compatKey,
    participants,
  });

  return {
    fixture,
    initializeServer,
    publishPolicy,
    initialPolicy: initial.document,
    userA,
    userB,
    tokenA,
    tokenB,
    sessionA,
    sessionB,
    threadA,
    threadB,
    threadC,
    manifest,
    makeWorker,
    participantRow,
    makeSandbox,
  };
}

function makeProhibitThreadReadPolicy(
  workspaceId: string,
  userId: string,
  threadId: string,
  prohibitedAgentIds: readonly string[]
): PolicyDocumentV1 {
  const anchor = {
    kind: 'workspace' as const,
    id: workspaceId,
    owner: { kind: 'workspace' as const, workspaceId },
  };
  const threadResource = {
    kind: 'container' as const,
    container: {
      kind: 'thread' as const,
      id: threadId,
      owner: { kind: 'workspace' as const, workspaceId },
    },
  };
  return {
    schemaVersion: 1,
    statements: [
      {
        id: `pol_boundary_${threadId}`,
        kind: 'managed-boundary',
        state: 'active',
        author: { kind: 'human', id: userId },
        authority: { kind: 'human', userId },
        authoredAt: BASE_TIME,
        lifetime: { anchor },
        scope: {
          subjects: [],
          resources: [threadResource],
          actions: [],
        },
      },
      {
        id: `pol_allow_${threadId}_agent_a`,
        kind: 'permission',
        state: 'active',
        author: { kind: 'human', id: userId },
        authority: { kind: 'human', userId },
        authoredAt: BASE_TIME,
        lifetime: { anchor },
        scope: {
          subjects: [{ kind: 'human', id: userId }],
          resources: [threadResource],
          actions: ['thread.read', 'workspace.write'],
        },
        effect: 'allow',
        grant: {
          kind: 'agent-process',
          agentId: 'agent-a',
        },
      },
      ...prohibitedAgentIds.map((agentId) => ({
        id: `pol_prohibit_${threadId}_${agentId}`,
        kind: 'permission' as const,
        state: 'active' as const,
        author: { kind: 'human' as const, id: userId },
        authority: { kind: 'human' as const, userId },
        authoredAt: BASE_TIME,
        lifetime: { anchor },
        scope: {
          subjects: [{ kind: 'human' as const, id: userId }],
          resources: [threadResource],
          actions: ['thread.read'],
        },
        effect: 'prohibit' as const,
        grant: {
          kind: 'agent-process' as const,
          agentId,
        },
      })),
    ],
  };
}

describe('M5 shared-Sandbox participant exposure parity and symmetric placement', () => {
  it('enforces disposed-participant sharingGroup, exposureDigest, and Thread audience on warm join until Sandbox end while preserving compatible warm reuse (A-RUN-7, A-SBX-18, A-SBX-29)', async () => {
    const f = await setupFixture();
    const baseOwner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId),
    };

    const workerA = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-a',
      runtimeKind: 'codex',
      user: f.userA,
      credentialRef: { kind: 'token', id: f.tokenA },
    });
    // A Workspace revision alone cannot establish the creator's access.
    expect(await evaluateCreatorSharingEnvelope({ owner: baseOwner, creator: workerA })).toBeNull();
    f.initializeServer();
    const envA = await evaluateCreatorSharingEnvelope({ owner: baseOwner, creator: workerA });
    expect(envA).not.toBeNull();

    // Participant A exited cleanly (`state = 'disposed'`) leaving zero open residents on the open Sandbox.
    const warmSandbox = f.makeSandbox([f.participantRow(workerA, 'disposed', envA!)]);

    // 1. Legitimate warm reuse: same person, same credential, same live reach, readable Thread A -> ADMIT.
    const compatibleJoiner = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-b',
      runtimeKind: 'pi',
      user: f.userA,
      credentialRef: { kind: 'token', id: f.tokenA },
    });
    expect(
      await evaluateSandboxSharingAdmission({
        owner: baseOwner,
        candidate: compatibleJoiner,
        candidateManifest: f.manifest,
        sandbox: warmSandbox,
        sandboxManifest: f.manifest,
        openResidents: [],
      })
    ).toMatchObject({
      decision: 'admit',
      sharingGroup: envA!.sharingGroup,
      exposureDigest: envA!.exposureDigest,
    });

    // 2. Different person after Participant A exited (even though User B can read Workspace Thread A) -> REFUSE.
    const otherPersonJoiner = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-b',
      runtimeKind: 'pi',
      user: f.userB,
      credentialRef: { kind: 'session', id: f.sessionB },
    });
    expect(
      await evaluateSandboxSharingAdmission({
        owner: baseOwner,
        candidate: otherPersonJoiner,
        candidateManifest: f.manifest,
        sandbox: warmSandbox,
        sandboxManifest: f.manifest,
        openResidents: [],
      })
    ).toMatchObject({
      decision: 'separate-sandbox',
      reason: 'person-or-credential-mismatch',
    });

    // 3. Same person with a different Token after Participant A exited -> REFUSE.
    const otherTokenJoiner = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-b',
      runtimeKind: 'pi',
      user: f.userA,
      credentialRef: { kind: 'token', id: f.tokenB },
    });
    expect(
      await evaluateSandboxSharingAdmission({
        owner: baseOwner,
        candidate: otherTokenJoiner,
        candidateManifest: f.manifest,
        sandbox: warmSandbox,
        sandboxManifest: f.manifest,
        openResidents: [],
      })
    ).toMatchObject({
      decision: 'separate-sandbox',
      reason: 'person-or-credential-mismatch',
    });

    // 4. Same person and Token, but narrowed live model reach after Participant A exited -> REFUSE.
    const narrowedOwner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId, {
        workspaceAgents: [{ agentId: 'agent-b', allowedLogicalModelIds: ['gpt-5'] }],
      }),
    };
    expect(
      await evaluateSandboxSharingAdmission({
        owner: narrowedOwner,
        candidate: compatibleJoiner,
        candidateManifest: f.manifest,
        sandbox: warmSandbox,
        sandboxManifest: f.manifest,
        openResidents: [],
      })
    ).toMatchObject({
      decision: 'separate-sandbox',
      reason: 'live-reach-mismatch',
    });

    // 5. Same person and Token, but Workspace Policy restricts disposed Thread A from agent-b -> REFUSE.
    const restrictedThreadPolicy = makeProhibitThreadReadPolicy(
      f.fixture.workspaceId,
      f.userA,
      f.threadA,
      ['agent-b']
    );
    f.publishPolicy(restrictedThreadPolicy);
    expect(
      await evaluateSandboxSharingAdmission({
        owner: baseOwner,
        candidate: compatibleJoiner,
        candidateManifest: f.manifest,
        sandbox: warmSandbox,
        sandboxManifest: f.manifest,
        openResidents: [],
      })
    ).toMatchObject({
      decision: 'separate-sandbox',
      reason: 'own-thread-access-mismatch',
    });
  });

  it('enforces call-time parity against disposed participants through Sandbox end for both lone and multi-open survivors while preserving legitimate independent cleanup (A-SBX-21, A-SBX-29, A-SBX-44)', async () => {
    const f = await setupFixture();
    f.initializeServer();
    const baseOwner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId),
    };

    const workerA = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-a',
      runtimeKind: 'codex',
      user: f.userA,
      credentialRef: { kind: 'token', id: f.tokenA },
    });
    const workerB = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-b',
      runtimeKind: 'pi',
      user: f.userA,
      credentialRef: { kind: 'token', id: f.tokenA },
    });
    const workerC = f.makeWorker({
      threadId: f.threadC,
      agentId: 'agent-c',
      runtimeKind: 'codex',
      user: f.userA,
      credentialRef: { kind: 'token', id: f.tokenA },
    });
    const envA = (await evaluateCreatorSharingEnvelope({ owner: baseOwner, creator: workerA }))!;
    expect(envA).not.toBeNull();
    const disposedA = {
      participantId: workerA.participantId,
      workspaceId: f.fixture.workspaceId,
      threadId: workerA.threadId,
      sharingGroup: envA.sharingGroup,
      exposureDigest: envA.exposureDigest,
      exposureVersion: SHARED_SANDBOX_EXPOSURE_VERSION,
    };

    // 1. Legitimate independent cleanup: Worker A disposed cleanly, surviving Worker B still reads Thread A -> ALLOWED.
    expect(
      await evaluateSharedSandboxCallParity({
        owner: baseOwner,
        sandboxRuntimeId: 'sbx_m5_call_1',
        storedState: {
          fenced: false,
          openParticipants: [storedRefOf(workerB)],
          disposedParticipants: [disposedA],
        },
        openWorkers: [workerB],
      })
    ).toEqual({ allowed: true, fastPath: false });

    // B and C still agree and can read A's Thread, but neither retains A's model reach.
    const narrowed = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId, {
        workspaceAgents: ['agent-b', 'agent-c'].map((agentId) => ({
          agentId,
          allowedLogicalModelIds: ['gpt-5'],
        })),
      }),
    };
    expect(
      await evaluateSharedSandboxCallParity({
        owner: narrowed,
        sandboxRuntimeId: 'sbx_m5_call_1',
        initialExposure: envA.initialExposure,
        storedState: {
          fenced: false,
          openParticipants: [storedRefOf(workerB)],
          disposedParticipants: [disposedA],
        },
        openWorkers: [workerB],
      })
    ).toMatchObject({ allowed: false, action: 'refuse-and-stop', reason: 'live-reach-mismatch' });
    expect(
      await evaluateSandboxSharingAdmission({
        owner: narrowed,
        candidate: workerC,
        candidateManifest: f.manifest,
        sandbox: f.makeSandbox([
          f.participantRow(workerA, 'disposed', envA),
          f.participantRow(workerB, 'claimed', envA),
        ]),
        sandboxManifest: f.manifest,
        openResidents: [workerB],
      })
    ).toMatchObject({ decision: 'separate-sandbox', reason: 'live-reach-mismatch' });

    // 2. Narrowed disposed Thread A after A exited: LONE surviving Worker B (openParticipants.length === 1) MUST refuse-and-stop.
    // A managed boundary allowing only agent-a keeps agent-b and agent-c with identical live reach
    // with each other — proving the stop is driven strictly by disposed Participant A.
    const restrictDisposedA = makeProhibitThreadReadPolicy(
      f.fixture.workspaceId,
      f.userA,
      f.threadA,
      []
    );
    f.publishPolicy(restrictDisposedA);
    expect(
      await evaluateSharedSandboxCallParity({
        owner: baseOwner,
        sandboxRuntimeId: 'sbx_m5_call_1',
        storedState: {
          fenced: false,
          openParticipants: [storedRefOf(workerB)],
          disposedParticipants: [disposedA],
        },
        openWorkers: [workerB],
      })
    ).toEqual({
      allowed: false,
      fastPath: false,
      action: 'refuse-and-stop',
      reason: 'own-thread-access-mismatch',
      neighbourMessage: SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
    });

    // 3. Narrowed disposed Thread A with TWO open survivors (B and C) MUST ALSO refuse-and-stop.
    expect(
      await evaluateSharedSandboxCallParity({
        owner: baseOwner,
        sandboxRuntimeId: 'sbx_m5_call_1',
        storedState: {
          fenced: false,
          openParticipants: [storedRefOf(workerB), storedRefOf(workerC)],
          disposedParticipants: [disposedA],
        },
        openWorkers: [workerB, workerC],
      })
    ).toEqual({
      allowed: false,
      fastPath: false,
      action: 'refuse-and-stop',
      reason: 'own-thread-access-mismatch',
      neighbourMessage: SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
    });

    // 4. Surviving Worker with mismatched sharingGroup against disposed participant -> refuse-and-stop.
    f.publishPolicy(f.initialPolicy);
    const wrongCredWorkerB = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-b',
      runtimeKind: 'pi',
      user: f.userA,
      credentialRef: { kind: 'token', id: f.tokenB },
    });
    expect(
      await evaluateSharedSandboxCallParity({
        owner: baseOwner,
        sandboxRuntimeId: 'sbx_m5_call_1',
        storedState: {
          fenced: false,
          openParticipants: [storedRefOf(wrongCredWorkerB)],
          disposedParticipants: [disposedA],
        },
        openWorkers: [wrongCredWorkerB],
      })
    ).toEqual({
      allowed: false,
      fastPath: false,
      action: 'refuse-and-stop',
      reason: 'person-or-credential-mismatch',
      neighbourMessage: SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
    });
  });

  it('rejects incompatible rights in BOTH placement orders (A-then-B and B-then-A) across identity, credential, model, Policy, and value-secret boundaries (A-SBX-16, A-SBX-26)', async () => {
    const f = await setupFixture();
    f.initializeServer();
    const baseOwner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId),
    };

    async function assertRefusedBothOrders(
      owner: {
        readonly dataRoot: string;
        readonly runtimeConfig: Pick<RuntimeConfigManager, 'current'>;
      },
      left: OpenSharingWorkerContext,
      right: OpenSharingWorkerContext,
      expectedReason: string
    ) {
      const envLeft = await evaluateCreatorSharingEnvelope({ owner, creator: left });
      const envRight = await evaluateCreatorSharingEnvelope({ owner, creator: right });

      expect(envRight).not.toBeNull();
      if (expectedReason === 'restricted-placement') {
        expect(envLeft).toBeNull();
      } else {
        expect(envLeft).not.toBeNull();
      }
      const sandboxLeft = f.makeSandbox([
        f.participantRow(
          left,
          'claimed',
          envLeft ?? { sharingGroup: 'legacy', exposureDigest: 'legacy' },
          envLeft ? SHARED_SANDBOX_EXPOSURE_VERSION : '1'
        ),
      ]);
      const sandboxRight = f.makeSandbox([
        f.participantRow(
          right,
          'claimed',
          envRight ?? { sharingGroup: 'legacy', exposureDigest: 'legacy' },
          envRight ? SHARED_SANDBOX_EXPOSURE_VERSION : '1'
        ),
      ]);

      const rightJoinsLeft = await evaluateSandboxSharingAdmission({
        owner,
        candidate: right,
        candidateManifest: f.manifest,
        sandbox: sandboxLeft,
        sandboxManifest: f.manifest,
        openResidents: [left],
      });
      const leftJoinsRight = await evaluateSandboxSharingAdmission({
        owner,
        candidate: left,
        candidateManifest: f.manifest,
        sandbox: sandboxRight,
        sandboxManifest: f.manifest,
        openResidents: [right],
      });

      expect(rightJoinsLeft.decision).toBe('separate-sandbox');
      expect(leftJoinsRight.decision).toBe('separate-sandbox');
      // A value-bearing creator has no shareable envelope. Its resident row uses version 1.
      expect(rightJoinsLeft).toMatchObject({
        reason:
          expectedReason === 'restricted-placement'
            ? 'sandbox-legacy-incompatible'
            : expectedReason,
      });
      expect(leftJoinsRight).toMatchObject({ reason: expectedReason });
    }

    // 1. Different people (User A vs User B) in both orders.
    await assertRefusedBothOrders(
      baseOwner,
      f.makeWorker({
        threadId: f.threadA,
        agentId: 'agent-a',
        runtimeKind: 'codex',
        user: f.userA,
        credentialRef: { kind: 'session', id: f.sessionA },
      }),
      f.makeWorker({
        threadId: f.threadB,
        agentId: 'agent-b',
        runtimeKind: 'pi',
        user: f.userB,
        credentialRef: { kind: 'session', id: f.sessionB },
      }),
      'person-or-credential-mismatch'
    );

    // 2. Session vs Access Token of the same person in both orders.
    await assertRefusedBothOrders(
      baseOwner,
      f.makeWorker({
        threadId: f.threadA,
        agentId: 'agent-a',
        runtimeKind: 'codex',
        user: f.userA,
        credentialRef: { kind: 'session', id: f.sessionA },
      }),
      f.makeWorker({
        threadId: f.threadB,
        agentId: 'agent-b',
        runtimeKind: 'pi',
        user: f.userA,
        credentialRef: { kind: 'token', id: f.tokenA },
      }),
      'person-or-credential-mismatch'
    );

    // 3. Narrowed allowedLogicalModelIds on one Agent in both orders.
    const modelSplitOwner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId, {
        workspaceAgents: [{ agentId: 'agent-b', allowedLogicalModelIds: ['gpt-5'] }],
      }),
    };
    await assertRefusedBothOrders(
      modelSplitOwner,
      f.makeWorker({ threadId: f.threadA, agentId: 'agent-a', runtimeKind: 'codex' }),
      f.makeWorker({ threadId: f.threadB, agentId: 'agent-b', runtimeKind: 'pi' }),
      'live-reach-mismatch'
    );

    // 4. Asymmetric Thread restriction (agent-b cannot read threadA) in both orders.
    f.publishPolicy(
      makeProhibitThreadReadPolicy(f.fixture.workspaceId, f.userA, f.threadA, ['agent-b'])
    );
    await assertRefusedBothOrders(
      baseOwner,
      f.makeWorker({ threadId: f.threadA, agentId: 'agent-a', runtimeKind: 'codex' }),
      f.makeWorker({ threadId: f.threadB, agentId: 'agent-b', runtimeKind: 'pi' }),
      'live-reach-mismatch'
    );

    f.publishPolicy(f.initialPolicy);

    // 5. Value-bearing runtime-file secret vs plain Worker in both orders.
    await assertRefusedBothOrders(
      baseOwner,
      f.makeWorker({
        threadId: f.threadA,
        agentId: 'agent-a',
        runtimeKind: 'codex',
        declarations: [
          {
            id: 'secret-file',
            requirementId: 'secret-file',
            vaultGrantId: allocateEntityId('grant'),
            visibility: 'runtime-file',
            targetPath: '/sandbox/api_key.secret',
          },
        ],
      }),
      f.makeWorker({ threadId: f.threadB, agentId: 'agent-b', runtimeKind: 'pi' }),
      'restricted-placement'
    );
  });
});
