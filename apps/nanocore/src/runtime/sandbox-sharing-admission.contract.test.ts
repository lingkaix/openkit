/**
 * Contract witnesses and ablation tests for live shared-Sandbox admission and call-time parity
 * (`apps/nanocore/src/runtime/sandbox-sharing-admission.ts`).
 *
 * Covers every rule of `design-s8-sharing-admission-1225.md` Rev 2 plus all additions from
 * `416e6323` and `6fea68ab`, and logs the measured 2-Worker call-time parity latency.
 *
 * Anchors:
 * - docs/core/sandbox.md (A-SBX-15, A-SBX-16, A-SBX-18, A-SBX-25, A-SBX-26, A-SBX-46, A-SBX-47, A-SBX-50)
 * - docs/core/lifecycle-contract.json (participant_contract.admission)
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
import type { SchedulerAdmissionAuthorityRecord } from '../policy/worker-lineage-authorizer.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import {
  mutateExecutionSandboxLifecycleOffMain,
  type OpenExecutionSandboxSummary,
} from '../storage/execution-turn-storage-ops.js';
import { coreDbPath, serverStoragePath } from '../storage/fs-layout.js';
import { applyServerOwnerJournal } from '../storage/migrate.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { createStorageFixture } from '../storage/test-support/storage-fixture.js';
import { recordNanoHostDatabase } from '../storage/user-database.js';
import { mutateWorkerStorageBindingOffMain } from '../storage/worker-storage-binding-storage-ops.js';
import { createVaultGrantOffMain, createVaultReferenceOffMain } from '../vault/vault-storage.js';
import { mutateNanoHostRuntimeTargetOffMain } from './nanohost-lifecycle.js';
import {
  computeSandboxCompatibilityKeyV2,
  evaluateSandboxSharingAdmission,
  evaluateSharedSandboxCallParity,
  type SandboxStaticManifest,
  SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
  SHARED_SANDBOX_EXPOSURE_VERSION,
  type SharingWorkerContext,
} from './sandbox-sharing-admission.js';
import { workspaceHistory } from './work-history.js';
import { createThread } from './work-history-writes.js';
import {
  prepareWorkerStorageContributor,
  type WorkerStorageLayout,
} from './worker-storage-binding-records.js';

const BASE_TIME = '2026-12-25T10:00:00.000Z';
const IMAGE_DIGEST = `sha256:${'a'.repeat(64)}`;
const LAYOUT_DIGEST = `sha256:${'b'.repeat(64)}`;
const SCOPE_DIGEST = `sha256:${'c'.repeat(64)}`;
const RECEIPT_STORE_ID = 'd'.repeat(64);
const PHYSICAL_EPOCH = 'hepoch_00000000-0000-7000-8000-000000000002';

const BASE_LAYOUT: WorkerStorageLayout = {
  family: null,
  version: null,
  platform: { os: 'linux', architecture: 'x86_64' },
  uid: 1000,
  gid: 1000,
  workingDirectory: '/workspace',
  targets: [{ target: '/workspace', volumeRef: 'vol_ws' }],
};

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
    targets: BASE_LAYOUT.targets,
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
  policy?: PolicyDocumentV1
): Pick<RuntimeConfigManager, 'current'> {
  return {
    current: () =>
      ({
        openKitConfig: { schemaVersion: 1 },
        workspaceConfigs: [
          {
            workspaceId,
            workspaceRoot: `/tmp/${workspaceId}`,
            config: {
              schemaVersion: 1,
              workspace: {
                id: workspaceId,
                name: 'Shared S8 Workspace',
                ...(policy ? { policy: { mediation: policy } } : {}),
              },
            },
          },
        ],
      }) as ReturnType<RuntimeConfigManager['current']>,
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
  readonly model?: string;
  readonly providerInstanceId?: string;
  readonly reuse?: 'never' | 'same-thread' | 'same-launch';
  readonly llmMode?: 'gateway' | 'harness';
  readonly declarations?: AgentEnvironmentPackage['credentials']['declarations'];
  readonly mcpServers?: AgentEnvironmentPackage['supply']['mcpServers'];
}): AgentEnvironmentPackage {
  const snapshotId = `aep_${input.turnId}`;
  const modelId = input.model ?? 'logical-default';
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
      session: { reuse: input.reuse ?? 'same-thread', resumeHandleRef: null },
    },
    workspace: { root: '/workspace', inputs: [], generatedFiles: [], outputs: [] },
    supply: { skills: [], mcpServers: input.mcpServers ?? [], services: [] },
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
      preferredLogicalModelId: modelId,
      routes: [
        {
          id: modelId,
          providerInstanceId: input.providerInstanceId ?? 'prov_default',
          model: modelId,
          endpoint: {
            kind: 'openai-compatible',
            upstream: { kind: 'nanocore-gateway' },
          },
          credentialVisibility: 'placeholder',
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
  });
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
  for (const sid of [sessionA, sessionB]) {
    fixture.core
      .prepare(
        `INSERT INTO session (id, expires_at, token, created_at, updated_at, user_id) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(sid, nowMs + 86_400_000, `st-${sid}`, nowMs, nowMs, userId);
  }

  const history = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
  const threadA = allocateEntityId('th');
  const threadB = allocateEntityId('th');
  for (const [id, name] of [
    [threadA, 'Thread A'],
    [threadB, 'Thread B'],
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

  const makeWorker = (opts: {
    readonly threadId: string;
    readonly agentId: string;
    readonly runtimeKind: 'codex' | 'pi';
    readonly credentialRef?: { readonly kind: 'token' | 'session'; readonly id: string } | null;
    readonly serverAdminTokenId?: string | null;
    readonly user?: string;
    readonly model?: string;
    readonly providerInstanceId?: string;
    readonly reuse?: 'never' | 'same-thread' | 'same-launch';
    readonly llmMode?: 'gateway' | 'harness';
    readonly declarations?: AgentEnvironmentPackage['credentials']['declarations'];
    readonly mcpServers?: AgentEnvironmentPackage['supply']['mcpServers'];
  }): SharingWorkerContext => {
    const turnId = allocateEntityId('tu');
    const attemptId = allocateEntityId('attempt');
    const launchId = allocateEntityId('launch');
    const who = opts.user ?? userId;
    const admission: SchedulerAdmissionAuthorityRecord = {
      workspaceId: fixture.workspaceId,
      threadId: opts.threadId,
      turnId,
      triggerActor: { kind: 'user', id: who },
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
      agentId: opts.agentId,
      runtimeKind: opts.runtimeKind,
      model: opts.model,
      providerInstanceId: opts.providerInstanceId,
      reuse: opts.reuse,
      llmMode: opts.llmMode,
      declarations: opts.declarations,
      mcpServers: opts.mcpServers,
    });
    return {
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
    resident: SharingWorkerContext,
    overrides?: Partial<OpenExecutionSandboxSummary>
  ): Pick<
    OpenExecutionSandboxSummary,
    | 'sandboxRuntimeId'
    | 'lifecycleState'
    | 'drainState'
    | 'wholeRetirementPinned'
    | 'tokenFenced'
    | 'maxActiveTurns'
    | 'sandboxCompatibilityKey'
    | 'participants'
  > => ({
    sandboxRuntimeId: 'sbx_shared_1',
    lifecycleState: 'open',
    drainState: 'accepting',
    wholeRetirementPinned: false,
    tokenFenced: false,
    maxActiveTurns: 4,
    sandboxCompatibilityKey: compatKey,
    participants: [
      {
        participantId: 'sp_res_1',
        state: 'claimed',
        workspaceId: fixture.workspaceId,
        dbGeneration: 1,
        threadId: resident.threadId,
        turnId: resident.turnId,
        attemptId: resident.attemptId,
        launchId: resident.launchId,
        agentId: resident.agentId,
        principalId: userId,
        sharingGroup: 's8-v1:grp',
        exposureDigest: 'exp_1',
        exposureVersion: SHARED_SANDBOX_EXPOSURE_VERSION,
        workSlotRef: 'slot_1',
        harnessInstanceId: 'h_1',
        harnessHandleId: 'hnd_1',
      },
    ],
    ...overrides,
  });

  return {
    fixture,
    userId,
    otherUserId,
    tokenA,
    tokenB,
    adminToken,
    sessionA,
    sessionB,
    threadA,
    threadB,
    manifest,
    compatKey,
    makeWorker,
    makeOpenSandbox,
  };
}

describe('Sprint S8 sharing admission and call-time parity contracts', () => {
  it('admits two different Agents of one person with different Harnesses and models when no secret or Policy divides them (416e6323 positive main case)', async () => {
    const f = await setupSharingFixture();
    const owner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId),
    };
    const residentA = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-codex',
      runtimeKind: 'codex',
      model: 'gpt-5',
      providerInstanceId: 'prov_openai',
    });
    const candidateB = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-pi',
      runtimeKind: 'pi',
      model: 'claude-sonnet',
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
      expect(decision.exposureVersion).toBe('s8-v1');
      expect(decision.subject.responsibleHumanId).toBe(f.userId);
    }

    // Two interactive sessions of the same User with the same admin Token (none) also share!
    const sessResA = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-codex',
      runtimeKind: 'codex',
      credentialRef: { kind: 'session', id: f.sessionA },
    });
    const sessCandB = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-pi',
      runtimeKind: 'pi',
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
  });

  it('refuses sharing across Session vs Token, two different Tokens, or mismatched admin Tokens while giving the joiner its own Sandbox (416e6323 point 1, 6fea (a))', async () => {
    const f = await setupSharingFixture();
    const owner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId),
    };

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

    const diffTok = await evaluateSandboxSharingAdmission({
      owner,
      candidate: otherTokenCandidate,
      candidateManifest: f.manifest,
      sandbox: f.makeOpenSandbox(tokenResident),
      sandboxManifest: f.manifest,
      openResidents: [tokenResident],
    });
    expect(diffTok).toMatchObject({
      decision: 'separate-sandbox',
      reason: 'person-or-credential-mismatch',
    });

    const sessVsTok = await evaluateSandboxSharingAdmission({
      owner,
      candidate: sessionCandidate,
      candidateManifest: f.manifest,
      sandbox: f.makeOpenSandbox(tokenResident),
      sandboxManifest: f.manifest,
      openResidents: [tokenResident],
    });
    expect(sessVsTok).toMatchObject({
      decision: 'separate-sandbox',
      reason: 'person-or-credential-mismatch',
    });

    // Admin-elevated session vs ordinary session of the same User -> separate Sandbox.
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
    const adminMismatch = await evaluateSandboxSharingAdmission({
      owner,
      candidate: plainSess,
      candidateManifest: f.manifest,
      sandbox: f.makeOpenSandbox(adminSess),
      sandboxManifest: f.manifest,
      openResidents: [adminSess],
    });
    expect(adminMismatch).toMatchObject({
      decision: 'separate-sandbox',
      reason: 'person-or-credential-mismatch',
    });
  });

  it('refuses sharing in both directions when a Vault grant belongs to Agent A only, and catches silent clock expiry with no DB write (416e6323 point 2 & Q2)', async () => {
    const f = await setupSharingFixture();
    const owner = {
      dataRoot: f.fixture.dataRoot,
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId),
    };

    const refId = allocateEntityId('vault');
    const createdRef = await createVaultReferenceOffMain(f.fixture.dataRoot, {
      ownerScope: 'workspace',
      workspaceId: f.fixture.workspaceId,
      referenceId: refId,
      secretKind: 'api-key',
      displayName: 'Agent A Secret',
      backendKind: 'encrypted-file',
      backendLocator: `encrypted-file://workspace/${f.fixture.workspaceId}/vault/${refId}`,
    });
    const ref = createdRef.reference;
    const grantId = allocateEntityId('grant');
    const grantExpiry = '2099-01-01T10:30:00.000Z';
    await createVaultGrantOffMain(f.fixture.dataRoot, {
      ownerScope: 'workspace',
      workspaceId: f.fixture.workspaceId,
      grantId,
      vaultReferenceId: ref.referenceId,
      allowedInjectionPaths: ['runtime-env'],
      targetAgentId: 'agent-a',
      lifetime: 'workspace',
      subjectSummary: 'Agent A grant',
      expiresAt: grantExpiry,
    });

    const workerA = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-a',
      runtimeKind: 'codex',
      declarations: [
        {
          id: 'secret_a',
          requirementId: 'secret_a',
          vaultGrantId: grantId,
          visibility: 'runtime-env',
          targetEnvVarName: 'SECRET_A',
        },
      ],
    });
    const workerB = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-b',
      runtimeKind: 'pi',
    });

    // Direction 1: A resident, B joining -> separate Sandbox.
    const ab = await evaluateSandboxSharingAdmission({
      owner,
      candidate: workerB,
      candidateManifest: f.manifest,
      sandbox: f.makeOpenSandbox(workerA),
      sandboxManifest: f.manifest,
      openResidents: [workerA],
      nowMs: Date.parse('2099-01-01T10:05:00.000Z'),
    });
    expect(ab).toMatchObject({ decision: 'separate-sandbox', reason: 'live-reach-mismatch' });

    // Direction 2: B resident, A joining -> separate Sandbox.
    const ba = await evaluateSandboxSharingAdmission({
      owner,
      candidate: workerA,
      candidateManifest: f.manifest,
      sandbox: f.makeOpenSandbox(workerB),
      sandboxManifest: f.manifest,
      openResidents: [workerB],
      nowMs: Date.parse('2099-01-01T10:05:00.000Z'),
    });
    expect(ba).toMatchObject({ decision: 'separate-sandbox', reason: 'live-reach-mismatch' });

    // Silent clock expiry on a shared Sandbox (shared grant expires with ZERO DB writes!):
    const sharedGrantId = allocateEntityId('grant');
    await createVaultGrantOffMain(f.fixture.dataRoot, {
      ownerScope: 'workspace',
      workspaceId: f.fixture.workspaceId,
      grantId: sharedGrantId,
      vaultReferenceId: ref.referenceId,
      allowedInjectionPaths: ['runtime-env'],
      targetAgentId: null,
      lifetime: 'workspace',
      subjectSummary: 'Shared grant',
      expiresAt: grantExpiry,
    });
    const sharedA = f.makeWorker({
      threadId: f.threadA,
      agentId: 'agent-shared-1',
      runtimeKind: 'codex',
      declarations: [
        {
          id: 'shared_secret',
          requirementId: 'shared_secret',
          vaultGrantId: sharedGrantId,
          visibility: 'runtime-env',
          targetEnvVarName: 'SHARED_SECRET',
        },
      ],
    });
    const sharedB = f.makeWorker({
      threadId: f.threadB,
      agentId: 'agent-shared-2',
      runtimeKind: 'pi',
      declarations: [
        {
          id: 'shared_secret',
          requirementId: 'shared_secret',
          vaultGrantId: sharedGrantId,
          visibility: 'runtime-env',
          targetEnvVarName: 'SHARED_SECRET',
        },
      ],
    });

    // Before expiry: call-time parity allows!
    const beforeExpiry = await evaluateSharedSandboxCallParity({
      owner,
      sandboxRuntimeId: 'sbx_shared_1',
      tokenFenced: false,
      openWorkers: [sharedA, sharedB],
      nowMs: Date.parse('2099-01-01T10:20:00.000Z'),
    });
    expect(beforeExpiry).toEqual({ allowed: true, fastPath: false });

    // After clock passes grantExpiry with ZERO writes: call-time parity refuses and orders whole stop!
    const afterExpiry = await evaluateSharedSandboxCallParity({
      owner,
      sandboxRuntimeId: 'sbx_shared_1',
      tokenFenced: false,
      openWorkers: [sharedA, sharedB],
      nowMs: Date.parse('2099-01-01T10:31:00.000Z'),
    });
    expect(afterExpiry).toEqual({
      allowed: false,
      fastPath: false,
      action: 'refuse-and-stop',
      reason: 'resident-authority-invalid',
      neighbourMessage: SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
    });
  });

  it('catches Agent-specific Policy narrowing on a shared Sandbox, enforces durable token-fence even after A closes and Core restarts, and measures 2-Worker parity cost (416e6323, 6fea)', async () => {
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

    // Single-Worker unfenced Sandbox takes the zero-cost fast path.
    const solo = await evaluateSharedSandboxCallParity({
      owner: openOwner,
      sandboxRuntimeId: 'sbx_solo',
      tokenFenced: false,
      openWorkers: [workerA],
    });
    expect(solo).toEqual({ allowed: true, fastPath: true });

    // Policy closes Thread B for Agent A only AFTER A and B already share!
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
      runtimeConfig: makeRuntimeConfig(f.fixture.workspaceId, narrowedPolicy),
    };

    // Next call with B's token sees that A's effective Policy diverged -> refuses & stops whole Sandbox!
    const narrowedResult = await evaluateSharedSandboxCallParity({
      owner: narrowedOwner,
      sandboxRuntimeId: 'sbx_shared_narrowed',
      tokenFenced: false,
      openWorkers: [workerA, workerB],
    });
    expect(narrowedResult).toEqual({
      allowed: false,
      fastPath: false,
      action: 'refuse-and-stop',
      reason: 'live-reach-mismatch',
      neighbourMessage: SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
    });
    // Plain-English neighbour message never leaks the other Agent or Thread ID (6fea (c)).
    if (!narrowedResult.allowed) {
      expect(narrowedResult.neighbourMessage).not.toContain('agent-a');
      expect(narrowedResult.neighbourMessage).not.toContain(f.threadA);
    }

    // Persist durable token fence on a real nanohost Sandbox, close A leaving B alone, restart Core ->
    // B is STILL refused from stored state (416e6323 condition: fast path NEVER returns after parity failure)!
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
      scopeDigest: SCOPE_DIGEST,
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

    // Now B is ALONE (openWorkers.length === 1) after a Core restart: MUST still be refused from stored state!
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

    // Fail-closed on missing fact or legacy Sandbox -> separate-sandbox; on candidate's own authority loss -> candidate-unauthorized (6fea (a)).
    const legacyRes = await evaluateSandboxSharingAdmission({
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
    });
    expect(legacyRes).toMatchObject({
      decision: 'separate-sandbox',
      reason: 'sandbox-legacy-incompatible',
    });

    const missingResidentRes = await evaluateSandboxSharingAdmission({
      owner: openOwner,
      candidate: workerB,
      candidateManifest: f.manifest,
      sandbox: f.makeOpenSandbox(workerA),
      sandboxManifest: f.manifest,
      openResidents: [{ ...workerA, environmentPackage: null }],
    });
    expect(missingResidentRes).toMatchObject({
      decision: 'separate-sandbox',
      reason: 'missing-required-fact',
    });

    // Revoke candidate's own Token -> candidate-unauthorized (Turn fails rather than spawning a fresh Sandbox).
    const coreRevoke = new Database(coreDbPath(f.fixture.dataRoot));
    coreRevoke
      .prepare(
        `UPDATE openkit_access_tokens SET status = 'revoked', revoked_at = ? WHERE token_id = ?`
      )
      .run(BASE_TIME, f.tokenA);
    coreRevoke.close();
    const revokedCand = await evaluateSandboxSharingAdmission({
      owner: openOwner,
      candidate: workerB,
      candidateManifest: f.manifest,
      sandbox: f.makeOpenSandbox(workerA),
      sandboxManifest: f.manifest,
      openResidents: [workerA],
    });
    expect(revokedCand).toEqual({
      decision: 'candidate-unauthorized',
      reason: 'candidate-authority-invalid',
    });
    const coreRestore = new Database(coreDbPath(f.fixture.dataRoot));
    coreRestore
      .prepare(
        `UPDATE openkit_access_tokens SET status = 'active', revoked_at = NULL WHERE token_id = ?`
      )
      .run(f.tokenA);
    coreRestore.close();

    // Measure 2-Worker call-time parity cost (30 warm runs) for 416e6323 and 6fea68ab evidence.
    const samplesMs: number[] = [];
    for (let i = 0; i < 30; i += 1) {
      const start = performance.now();
      const okRes = await evaluateSharedSandboxCallParity({
        owner: openOwner,
        sandboxRuntimeId: 'sbx_bench',
        tokenFenced: false,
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
});
