import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  type PrepareWorkerEnvironmentRequest,
  type WorkerEnvironmentAuthoredCandidateArtifact,
  workerEnvironmentActivationConfirmation,
} from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../auth/identity.js';
import {
  type AsyncRuntimeConfigFileService,
  RuntimeConfigFileService,
} from '../config/runtime-config-files.js';
import type { OperationAdmissionOwner } from '../operation-admission.js';
import { mutateNanoHostRuntimeTargetOffMain } from '../runtime/nanohost-runtime-target-records.js';
import { workspaceHistory } from '../runtime/work-history.js';
import { createThread } from '../runtime/work-history-writes.js';
import type { PreparedWorkerEnvironmentImage } from '../runtime/worker-environment-runtime-effects.js';
import {
  prepareWorkerStorageContributor,
  type WorkerStorageLayout,
} from '../runtime/worker-storage-binding-records.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { mutateExecutionSandboxLifecycleOffMain } from '../storage/execution-turn-storage-ops.js';
import { serverStoragePath } from '../storage/fs-layout.js';
import { applyServerOwnerJournal } from '../storage/migrate.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import {
  mutateWorkerStorageBindingOffMain,
  readWorkerStorageBindingOffMain,
} from '../storage/worker-storage-binding-storage-ops.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { createWorkerEnvironmentActivation } from './worker-environment-activation.js';
import { createWorkerEnvironmentOperations } from './worker-environment-operations.js';
import {
  createWorkerEnvironmentPreparation,
  materializeRuntimeImage,
  readWorkerEnvironmentTargetManifest,
} from './worker-environment-preparation.js';
import {
  checkWorkerEnvironmentPrepareOffMain,
  listPendingWorkerEnvironmentPreparationsOffMain,
  readWorkerEnvironmentPreparationOffMain,
  verifyPendingWorkerEnvironmentPrepareOffMain,
} from './worker-environment-storage-ops.js';

const fixtures: StorageFixture[] = [];

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    await fixture.close();
  }
});

const STORE_ID = 'b'.repeat(64);
const IMAGE_DIGEST = `sha256:${'d'.repeat(64)}`;
const DEFAULTS_CANONICAL = '{"NODE_ENV":"test"}';
const DEFAULTS_DIGEST = `sha256:${createHash('sha256').update(DEFAULTS_CANONICAL).digest('hex')}`;
const SAMPLE_LAYOUT: WorkerStorageLayout = {
  family: 'openkit-worker',
  version: '1',
  uid: 1000,
  gid: 1000,
  workingDirectory: '/workspace',
  platform: { architecture: 'amd64', os: 'linux' },
  targets: [{ target: '/workspace' }],
};

function setupNanoHostDb(dataRoot: string): void {
  const nhPath = serverStoragePath(dataRoot, 'nanohost');
  mkdirSync(dirname(nhPath), { recursive: true });
  const nh = new Database(nhPath);
  try {
    applyServerOwnerJournal(nh, 'nanohost', () => new Database(':memory:'));
    nh.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    nh.close();
  }
}

async function setupAdminFixture() {
  const adminUserId = allocateEntityId('usr');
  const sessionId = allocateEntityId('auth');
  const tokenId = allocateEntityId('tok');
  const fixture = createStorageFixture([adminUserId]);
  fixtures.push(fixture);
  setupNanoHostDb(fixture.dataRoot);

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const futureMs = nowMs + 86_400_000;
  const futureIso = new Date(futureMs).toISOString();
  fixture.core
    .prepare(
      `INSERT INTO users (
         id, display_name, email, email_verified, image,
         created_at, updated_at, kind, last_seen_at, status, disabled_at, personal_workspace_id
       ) VALUES (?, 'Admin', 'admin@example.invalid', 1, NULL, ?, ?, 'server', ?, 'active', NULL, ?)`
    )
    .run(adminUserId, nowMs, nowMs, nowIso, fixture.workspaceId);
  fixture.core
    .prepare(
      `INSERT INTO session (id, user_id, token, expires_at, created_at, updated_at)
       VALUES (?, ?, 'opaque-session-token', ?, ?, ?)`
    )
    .run(sessionId, adminUserId, futureMs, nowMs, nowMs);
  fixture.core
    .prepare(
      `INSERT INTO openkit_access_tokens (
         token_id, token_hash, owner_user_id, scope, workspace_ids_json,
         status, issued_at, expires_at, revoked_at, predecessor_token_id,
         rotated_grace_expires_at, last_used_at, last_used_channel, last_used_source,
         schema_version, issuer_ref_json, principal_ref_json, run_subject_json
       ) VALUES (?, ?, ?, 'server-admin', '[]', 'active', ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, 1, NULL, NULL, NULL)`
    )
    .run(tokenId, 'a'.repeat(64), adminUserId, nowIso, futureIso);

  const actor: Actor = {
    kind: 'session',
    userId: adminUserId,
    sessionId,
    adminTokenId: tokenId,
  };
  const caller: StorageCaller = {
    kind: 'user',
    userId: adminUserId,
    isDeploymentAdministrator: true,
  };
  const admission: OperationAdmissionOwner = {
    dataRoot: fixture.dataRoot,
    runtimeConfig: {
      current: () =>
        ({
          openKitConfig: {},
          workspaceConfigs: [],
        }) as unknown as ReturnType<OperationAdmissionOwner['runtimeConfig']['current']>,
    },
    readers: {},
  };

  const adminThreadId = allocateEntityId('th');
  const workThreadId = allocateEntityId('th');
  await createThread(workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller), {
    id: adminThreadId,
    owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
    name: 'Administration',
    preview: 'Administration',
    visibility: 'private',
    privateOwnerUserId: adminUserId,
    entryPath: 'administration',
    createdAt: nowIso,
    updatedAt: nowIso,
    status: 'active',
  } as never);
  await createThread(workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller), {
    id: workThreadId,
    owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
    name: 'Work',
    preview: 'Work',
    visibility: 'workspace',
    entryPath: 'conversation',
    createdAt: nowIso,
    updatedAt: nowIso,
    status: 'active',
  } as never);

  return {
    fixture,
    adminUserId,
    sessionId,
    tokenId,
    actor,
    caller,
    admission,
    adminThreadId,
    workThreadId,
  };
}

async function bringHostOnline(
  dataRoot: string,
  targetId: string,
  deploymentId: string,
  physicalEpoch: string,
  receiptStoreId: string
): Promise<void> {
  await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
    kind: 'allocate',
    targetId,
    identityId: targetId,
    deploymentId,
    observedAt: new Date().toISOString(),
  });
  await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
    kind: 'ready',
    targetId,
    identityId: targetId,
    deploymentId,
    connectionGeneration: 1,
    predecessorFenced: true,
    ready: true,
    freshEmpty: true,
    physicalEpoch,
    receiptStoreId,
    hostSequence: 1,
    observedAt: new Date().toISOString(),
    slotCount: 2,
  });
}

async function seedMaterializedIdleVolume(input: {
  readonly fixture: StorageFixture;
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly userId: string;
  readonly targetId: string;
  readonly deploymentId: string;
  readonly physicalEpoch: string;
  readonly receiptStoreId: string;
}): Promise<{ readonly storageRef: string; readonly revision: number }> {
  const storageRef = allocateEntityId('wst');
  const sandboxRuntimeId = allocateEntityId('sbxi');
  const sandboxBindingRef = `sbx_${randomUUID()}`;
  const sandboxIntegrationBindingRef = `sbxint_${randomUUID()}`;
  const launchId = allocateEntityId('launch');
  const createRequestId = randomUUID();
  const stopRequestId = randomUUID();
  const nowIso = new Date().toISOString();
  const futureDeadline = new Date(Date.now() + 60_000).toISOString();

  const c1 = prepareWorkerStorageContributor(
    { storageRef, workspaceId: input.workspaceId, contributors: [] },
    {
      workspaceId: input.workspaceId,
      threadId: input.threadId,
      responsibleUserId: input.userId,
      layout: SAMPLE_LAYOUT,
      purpose: 'work',
    },
    nowIso,
    1
  );

  const attached = await mutateWorkerStorageBindingOffMain(input.dataRoot, {
    kind: 'create-and-reserve',
    storageRef,
    expectedRevision: 1,
    deploymentId: input.deploymentId,
    runtimeTargetId: input.targetId,
    workspaceId: input.workspaceId,
    layout: SAMPLE_LAYOUT,
    responsibleUserId: input.userId,
    threadId: input.threadId,
    purpose: 'work',
    launchId,
    sandboxBindingRef,
    authorizedContributorRefs: [c1.contributorRef],
    hostStoreId: input.receiptStoreId,
    sandboxAllocation: {
      sandboxRuntimeId,
      sandboxBindingRef,
      sandboxIntegrationBindingRef,
      sandboxCompatibilityKey: 'compat-1',
      originPhysicalEpoch: input.physicalEpoch,
      imageDigest: IMAGE_DIGEST,
      createRequestId,
      allocDeadlineAt: futureDeadline,
      maxActiveTurns: 1,
    },
  });
  await mutateWorkerStorageBindingOffMain(input.dataRoot, {
    kind: 'activate',
    storageRef,
    expectedRevision: attached.revision,
    attachmentGeneration: attached.attachmentGeneration,
    sandboxBindingRef,
    createOriginPhysicalEpoch: input.physicalEpoch,
    targets: attached.targets.map((target) => ({ ...target, initialized: true })),
  });
  await mutateExecutionSandboxLifecycleOffMain(input.dataRoot, {
    kind: 'sandbox-ready',
    sandboxRuntimeId,
    physicalEpoch: input.physicalEpoch,
    receiptStoreId: input.receiptStoreId,
    createRequestId,
  });
  await mutateExecutionSandboxLifecycleOffMain(input.dataRoot, {
    kind: 'begin-stop',
    sandboxRuntimeId,
    stopRequestId,
    stopDeadlineAt: futureDeadline,
  });
  input.fixture.core
    .prepare(
      `INSERT INTO host_desired_objects (
         target_id, object_id, kind, want, spec_json, spec_digest,
         desired_revision, ever_contacted, origin_epoch_id,
         last_status_json, settlement_meta_json,
         created_at, updated_at, settled_at, schema_version
       ) VALUES (?, ?, 'sandbox', 'absent', ?, ?, 2, 1, ?, ?, ?, ?, ?, ?, 1)`
    )
    .run(
      input.targetId,
      sandboxRuntimeId,
      JSON.stringify({
        sandboxId: sandboxRuntimeId,
        incarnationId: sandboxRuntimeId,
        deleteRequestId: stopRequestId,
      }),
      `sha256:${'a'.repeat(64)}`,
      input.physicalEpoch,
      JSON.stringify({
        id: sandboxRuntimeId,
        kind: 'sandbox',
        phase: 'absent',
        proof: {
          kind: 'exact_stop',
          incarnationId: sandboxRuntimeId,
          sandboxId: sandboxRuntimeId,
          originPhysicalEpoch: input.physicalEpoch,
          observingPhysicalEpoch: input.physicalEpoch,
          writerObservation: {},
        },
      }),
      JSON.stringify({ stopRequestId }),
      nowIso,
      nowIso,
      nowIso
    );
  await mutateExecutionSandboxLifecycleOffMain(input.dataRoot, {
    kind: 'complete-stop',
    sandboxRuntimeId,
    physicalEpoch: input.physicalEpoch,
    receiptStoreId: input.receiptStoreId,
    workspaceCleanupVerified: true,
    stopProof: { kind: 'exact-stop', stopRequestId },
  });
  const idle = await readWorkerStorageBindingOffMain(input.dataRoot, storageRef);
  expect(idle?.state).toBe('idle');
  expect(idle?.hostStoreId).toBe(input.receiptStoreId);
  return { storageRef, revision: idle!.revision };
}

function sampleAgentManifestJson(imageRef = 'openkit/codex:latest'): string {
  return JSON.stringify({
    schemaVersion: 1,
    requiredFeatures: [],
    id: 'agent_codex_host',
    displayName: 'Codex Host',
    runtime: {
      kind: 'codex',
      adapter: 'codex',
      version: '0.169.0',
      image: { kind: 'reference', pullPolicy: 'if-not-present', ref: imageRef },
      binaries: [{ id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' }],
    },
    models: {
      preferredLogicalModelId: 'smart',
      allowedLogicalModelIds: 'all',
    },
    profiles: [{ id: 'default', instructionsRef: 'codex', skills: [] }],
    defaultProfileId: 'default',
    skills: [],
    mcp: [],
    workspace: { root: '.' },
    sandbox: {
      filesystem: [],
      network: [],
      credentialDeclarations: [],
      backend: {
        allowedKinds: ['openshell'],
        preferred: 'openshell',
        requiredCapabilities: ['trusted-worker-inference-relay'],
      },
    },
    extensions: {},
  });
}

describe('Unit 3C Worker environment review2-n2-6713d7a9d repairs', () => {
  it('A1: retries unconfirmed admission by locating the same desire (A-PRT-115), honors nonterminal receipt retention past expiry, and fails closed when receipt is missing', async () => {
    const env = await setupAdminFixture();
    const { fixture, actor, caller, adminThreadId } = env;
    const expectedRevision = `sha256:${'1'.repeat(64)}`;
    const readFileMock = vi.fn(async () => ({
      file: {
        id: 'agents/codex.agent.jsonc',
        kind: 'agent' as const,
        path: 'config/agents/codex.agent.jsonc',
        revision: expectedRevision,
      },
      content: sampleAgentManifestJson(),
    }));

    const storedDesires = new Map<
      string,
      {
        readonly targetId: string;
        readonly objectId: string;
        readonly kind: string;
        readonly spec: Record<string, unknown>;
        readonly settlementMeta: Record<string, unknown> | null;
        readonly lastStatus: {
          readonly phase: 'succeeded';
          readonly result: { readonly digest: string };
        };
        readonly settledAt: string;
      }
    >();
    let admitCalls = 0;
    let savedBinding: {
      readonly objectId: string;
      readonly spec: Record<string, unknown>;
      readonly settlementMeta: Record<string, unknown>;
    } | null = null;
    const imageObjects = {
      waitForReady: vi.fn(async () => {}),
      describe: vi.fn((_op: 'image.acquire' | 'image.build') => ({
        spec: { operation: 'acquire' as const, imageReference: 'openkit/codex:latest' },
      })),
      read: vi.fn(async (objectId: string) => storedDesires.get(objectId) ?? null),
      admit: vi.fn(
        async (binding: {
          readonly objectId: string;
          readonly spec: Record<string, unknown>;
          readonly settlementMeta: Record<string, unknown>;
        }) => {
          admitCalls += 1;
          savedBinding = binding;
          // Simulate lost/unconfirmed admission reply on first attempt: desire not visible yet.
          throw new Error('admission reply lost');
        }
      ),
      result: vi.fn(async () => ({ digest: IMAGE_DIGEST })),
    };

    const inspectImage = vi.fn(
      async (): Promise<PreparedWorkerEnvironmentImage> => ({
        imageDigest: IMAGE_DIGEST,
        layout: SAMPLE_LAYOUT,
        layoutDigest: `sha256:${'c'.repeat(64)}`,
        environmentDefaults: {
          defaultsDigest: DEFAULTS_DIGEST,
          values: { NODE_ENV: 'test' },
        },
      })
    );

    const preparation = createWorkerEnvironmentPreparation({
      dataRoot: fixture.dataRoot,
      imageObjects,
      requireCurrentAdministrator: async () => {},
      resumeActor: async (_ws, _uid, originalAuth) =>
        originalAuth.kind === 'session' && originalAuth.id === env.sessionId
          ? { actor, caller }
          : null,
      resolvePersonalWorkspaceId: async () => fixture.workspaceId,
      deriveAffectedStorage: async () => [],
      configFilesForUser: () => ({ readFile: readFileMock }),
      runtimeEffects: {
        prepareImage: vi.fn(),
        inspectImage,
        recoverImageEffect: vi.fn(),
        inspectStorage: vi.fn(),
        purgeStorage: vi.fn(),
      },
    });

    const requestId = randomUUID();
    const request: Extract<PrepareWorkerEnvironmentRequest, { mode: 'prepare' }> = {
      mode: 'prepare',
      administrationThreadId: adminThreadId,
      configuration: {
        fileId: 'agents/codex.agent.jsonc',
        expectedRevision,
      },
      declaration: {
        kind: 'reference',
        pullPolicy: 'if-not-present',
        ref: 'openkit/codex:latest',
      },
      replaceNow: null,
      requestId,
      target: { kind: 'agent', agentId: 'agent_codex_host' },
    };

    const accepted = await preparation.accept({ actor, caller }, request);
    // Let the first continuation hit ImageAdmissionPending and exit cleanly.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(admitCalls).toBe(1);
    expect(savedBinding).not.toBeNull();

    // Nonterminal retention exception: expire the receipt while the Turn is still Running.
    fixture.workspace
      .prepare(`UPDATE idempotency_requests SET expires_at = '2020-01-01T00:00:00.000Z'`)
      .run();

    const checked = await checkWorkerEnvironmentPrepareOffMain(fixture.dataRoot, {
      workspaceId: fixture.workspaceId,
      caller,
      threadId: adminThreadId,
      requestId,
      semanticInput: request,
    });
    expect(checked.status).toBe('replayed');
    expect(checked.status === 'replayed' ? checked.pending?.originalAuth : null).toEqual({
      kind: 'session',
      id: env.sessionId,
    });

    const listed = await listPendingWorkerEnvironmentPreparationsOffMain(
      fixture.dataRoot,
      fixture.workspaceId
    );
    expect(listed).toHaveLength(1);
    expect(listed[0]?.originalAuth).toEqual({ kind: 'session', id: env.sessionId });

    // Now the original desire IS present on the Host (proving it had been admitted before the lost reply).
    storedDesires.set(savedBinding!.objectId, {
      targetId: 'nh_1',
      objectId: savedBinding!.objectId,
      kind: 'image',
      spec: savedBinding!.spec,
      settlementMeta: savedBinding!.settlementMeta,
      lastStatus: { phase: 'succeeded', result: { digest: IMAGE_DIGEST } },
      settledAt: new Date().toISOString(),
    });

    // Retry with the same requestId: must locate the existing desire under A-PRT-115 WITHOUT calling admit() again.
    const retried = await preparation.accept({ actor, caller }, request);
    expect(retried).toEqual(accepted);
    for (let i = 0; i < 40; i += 1) {
      const view = await preparation.observe(
        { actor, caller },
        { ...accepted, threadId: adminThreadId }
      );
      if (view?.state === 'resolved') break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const finalView = await preparation.observe(
      { actor, caller },
      { ...accepted, threadId: adminThreadId }
    );
    expect(finalView?.state).toBe('resolved');
    expect(admitCalls).toBe(1);
    expect(inspectImage).toHaveBeenCalledTimes(1);

    // Missing original receipt on a Running Turn fails closed (no admission on boot or observe).
    const request2Id = randomUUID();
    const request2: Extract<PrepareWorkerEnvironmentRequest, { mode: 'prepare' }> = {
      ...request,
      requestId: request2Id,
    };
    const accepted2 = await preparation.accept({ actor, caller }, request2);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(admitCalls).toBe(2);

    // Delete the receipt row while Turn 2 is still Running.
    fixture.workspace
      .prepare(`DELETE FROM idempotency_requests WHERE request_id = ?`)
      .run(request2Id);

    const observedWithoutReceipt = await readWorkerEnvironmentPreparationOffMain(fixture.dataRoot, {
      workspaceId: fixture.workspaceId,
      caller,
      threadId: adminThreadId,
      turnId: accepted2.turnId,
    });
    expect(observedWithoutReceipt?.state).toBe('recovery-required');

    const pendingWithoutReceipt = await listPendingWorkerEnvironmentPreparationsOffMain(
      fixture.dataRoot,
      fixture.workspaceId
    );
    expect(pendingWithoutReceipt).toHaveLength(1);
    expect(pendingWithoutReceipt[0]?.originalAuth).toBeNull();

    const verifiedWithoutReceipt = await verifyPendingWorkerEnvironmentPrepareOffMain(
      fixture.dataRoot,
      {
        workspaceId: fixture.workspaceId,
        userId: env.adminUserId,
        threadId: adminThreadId,
        turnId: accepted2.turnId,
        requestId: request2Id,
        authoredCandidate: pendingWithoutReceipt[0]!.authoredCandidate,
        originalAuth: { kind: 'session', id: env.sessionId },
      }
    );
    expect(verifiedWithoutReceipt.valid).toBe(false);

    // Boot recovery closes the receipt-less Turn as recovery_required without calling imageObjects.admit.
    await preparation.resumePendingInWorkspaces([fixture.workspaceId]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(admitCalls).toBe(2);
    const afterBoot = await readWorkerEnvironmentPreparationOffMain(fixture.dataRoot, {
      workspaceId: fixture.workspaceId,
      caller,
      threadId: adminThreadId,
      turnId: accepted2.turnId,
    });
    expect(afterBoot?.state).toBe('recovery-required');
  });

  it('A2 & A3: completes V6 hostless purge without Host dispatch, completes V7 fresh and pending-inspection purge with pinned Epoch/store, preserves unknown across immediate and expired repeats, and rejects changed key after expiry', async () => {
    const env = await setupAdminFixture();
    const { fixture, actor, caller, admission, workThreadId } = env;
    const targetId = 'nh_purge_test';
    const deploymentId = allocateEntityId('dep');
    const physicalEpoch = allocateEntityId('hepoch');
    await bringHostOnline(fixture.dataRoot, targetId, deploymentId, physicalEpoch, STORE_ID);

    const purgeStorage = vi.fn();
    const inspectStorage = vi.fn();
    const operations = createWorkerEnvironmentOperations({
      dataRoot: fixture.dataRoot,
      admission,
      runtimeEffects: {
        prepareImage: vi.fn(),
        inspectImage: vi.fn(),
        recoverImageEffect: vi.fn(),
        inspectStorage,
        purgeStorage,
      },
    });
    const opCtx = { actor, caller, workspaceId: fixture.workspaceId };

    // --- A2a: Never-materialized storage completes V6 cleanly without Host dispatch ---
    const hostlessRef = allocateEntityId('wst');
    await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'create',
      storageRef: hostlessRef,
      deploymentId,
      runtimeTargetId: targetId,
      workspaceId: fixture.workspaceId,
      layout: SAMPLE_LAYOUT,
    });
    const hostlessReqId = randomUUID();
    const hostlessResult = await operations.purge(opCtx, {
      storageRef: hostlessRef,
      expectedRevision: 1,
      requestId: hostlessReqId,
    });
    expect(hostlessResult).toEqual({
      environment: null,
      outcome: 'purged',
      requestId: hostlessReqId,
      storageRef: hostlessRef,
    });
    expect(purgeStorage).not.toHaveBeenCalled();
    expect(inspectStorage).not.toHaveBeenCalled();
    expect((await readWorkerStorageBindingOffMain(fixture.dataRoot, hostlessRef))?.state).toBe(
      'purged'
    );

    // --- A2b: Materialized storage fresh purge carries pinned Epoch + store into V7 ---
    const mat1 = await seedMaterializedIdleVolume({
      fixture,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      userId: env.adminUserId,
      targetId,
      deploymentId,
      physicalEpoch,
      receiptStoreId: STORE_ID,
    });
    purgeStorage.mockImplementationOnce(async (effect) => {
      expect(await effect.authorize()).toBe(true);
      expect(effect.volumeTarget).toMatchObject({
        targetId,
        deploymentId,
        physicalEpoch,
        hostStoreId: STORE_ID,
      });
      return { state: 'purged', storageRef: mat1.storageRef };
    });
    const mat1ReqId = randomUUID();
    const mat1Result = await operations.purge(opCtx, {
      storageRef: mat1.storageRef,
      expectedRevision: mat1.revision,
      requestId: mat1ReqId,
    });
    expect(mat1Result).toEqual({
      environment: null,
      outcome: 'purged',
      requestId: mat1ReqId,
      storageRef: mat1.storageRef,
    });
    expect((await readWorkerStorageBindingOffMain(fixture.dataRoot, mat1.storageRef))?.state).toBe(
      'purged'
    );

    // --- A3 + A2c: Lost Host reply stays unknown across immediate repeat AND expiry; changed input conflicts after expiry; fresh pending inspection finishes V7 ---
    const mat2 = await seedMaterializedIdleVolume({
      fixture,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      userId: env.adminUserId,
      targetId,
      deploymentId,
      physicalEpoch,
      receiptStoreId: STORE_ID,
    });
    purgeStorage.mockRejectedValueOnce(new Error('Host reply timed out'));
    const lostReqId = randomUUID();
    const lostFirst = await operations.purge(opCtx, {
      storageRef: mat2.storageRef,
      expectedRevision: mat2.revision,
      requestId: lostReqId,
    });
    expect(lostFirst.outcome).toBe('unknown');
    expect(lostFirst.environment?.state).toBe('purge-pending');
    expect(purgeStorage).toHaveBeenCalledTimes(2);

    // Immediate identical repeat MUST stay 'unknown' (NEVER 'retained') and issue ZERO second deletion.
    const lostRepeat = await operations.purge(opCtx, {
      storageRef: mat2.storageRef,
      expectedRevision: mat2.revision,
      requestId: lostReqId,
    });
    expect(lostRepeat.outcome).toBe('unknown');
    expect(lostRepeat.environment?.state).toBe('purge-pending');
    expect(purgeStorage).toHaveBeenCalledTimes(2);

    // Expire the purge receipt in idempotency_requests: prior audit decision still governs!
    fixture.workspace
      .prepare(`UPDATE idempotency_requests SET expires_at = '2020-01-01T00:00:00.000Z'`)
      .run();

    // Exact repeat after expiry STILL returns 'unknown' without revision_conflict or second deletion.
    const lostExpiredRepeat = await operations.purge(opCtx, {
      storageRef: mat2.storageRef,
      expectedRevision: mat2.revision,
      requestId: lostReqId,
    });
    expect(lostExpiredRepeat.outcome).toBe('unknown');
    expect(lostExpiredRepeat.environment?.state).toBe('purge-pending');
    expect(purgeStorage).toHaveBeenCalledTimes(2);

    // Changed input with the same expired requestId MUST refuse idempotency_key_conflict!
    await expect(
      operations.purge(opCtx, {
        storageRef: mat2.storageRef,
        expectedRevision: mat2.revision + 1,
        requestId: lostReqId,
      })
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    // Fresh pending inspection at the pending revision proves erasure and settles V7 with pinned Epoch/store!
    const pendingRev = lostFirst.environment!.revision;
    inspectStorage.mockImplementationOnce(async (effect) => {
      expect(await effect.authorize()).toBe(true);
      expect(effect.volumeTarget).toMatchObject({
        targetId,
        deploymentId,
        physicalEpoch,
        hostStoreId: STORE_ID,
      });
      return {
        attachment: null,
        capacity: { availableBytes: 100, totalBytes: 100 },
        layoutDigest: null,
        scopeDigest: null,
        state: 'missing',
        storageRef: mat2.storageRef,
        targets: [],
      };
    });
    const inspectReqId = randomUUID();
    const inspectedPurge = await operations.purge(opCtx, {
      storageRef: mat2.storageRef,
      expectedRevision: pendingRev,
      requestId: inspectReqId,
    });
    expect(inspectedPurge).toEqual({
      environment: null,
      outcome: 'purged',
      requestId: inspectReqId,
      storageRef: mat2.storageRef,
    });
    expect(inspectStorage).toHaveBeenCalledTimes(1);
    expect((await readWorkerStorageBindingOffMain(fixture.dataRoot, mat2.storageRef))?.state).toBe(
      'purged'
    );
  });

  it('A5: preparation and activation perform all configuration reads and updates asynchronously off Main', async () => {
    const env = await setupAdminFixture();
    const { fixture, actor, caller, admission, adminThreadId } = env;
    const expectedRevision = `sha256:${'2'.repeat(64)}`;
    const updatedRevision = `sha256:${'3'.repeat(64)}`;

    // Verify RuntimeConfigFileService.asyncView exposes async readFile/updateFile.
    const asyncView = new RuntimeConfigFileService({
      dataRoot: fixture.dataRoot,
      userId: env.adminUserId,
      workspaceIds: [fixture.workspaceId],
      runtimeConfigManager: {} as never,
      readRuntimeConfigStatus: () => ({}) as never,
    }).asyncView();
    expect(typeof asyncView.readFile).toBe('function');
    expect(typeof asyncView.updateFile).toBe('function');

    // Strictly async-only config service: returning a Promise (sync caller would fail immediately).
    const readFile = vi.fn(async () => ({
      file: {
        id: 'agents/codex.agent.jsonc',
        kind: 'agent' as const,
        path: 'config/agents/codex.agent.jsonc',
        revision: expectedRevision,
      },
      content: sampleAgentManifestJson(),
    }));
    const updateFile = vi.fn(async () => ({
      file: {
        id: 'agents/codex.agent.jsonc',
        kind: 'agent' as const,
        path: 'config/agents/codex.agent.jsonc',
        revision: updatedRevision,
      },
      diagnostics: [],
    }));
    const asyncConfig: Pick<AsyncRuntimeConfigFileService, 'readFile' | 'updateFile'> = {
      readFile,
      updateFile,
    };

    const manifest = await readWorkerEnvironmentTargetManifest(asyncConfig, {
      configuration: { fileId: 'agents/codex.agent.jsonc', expectedRevision },
      target: { kind: 'agent', agentId: 'agent_codex_host' },
    });
    expect(manifest.id).toBe('agent_codex_host');
    expect(readFile).toHaveBeenCalledTimes(1);

    const authoredCandidate = {
      artifactId: allocateEntityId('ar'),
      artifactVersion: 1 as const,
      contentDigest: `sha256:${'4'.repeat(64)}`,
    };
    const resolvedCandidate = {
      artifactId: allocateEntityId('ar'),
      artifactVersion: 1 as const,
      contentDigest: `sha256:${'5'.repeat(64)}`,
    };
    const authored: WorkerEnvironmentAuthoredCandidateArtifact = {
      affectedStorage: [],
      configuration: { fileId: 'agents/codex.agent.jsonc', expectedRevision },
      declaration: { kind: 'reference', pullPolicy: 'if-not-present', ref: 'openkit/codex:latest' },
      kind: 'worker-environment-authored-candidate',
      replaceNow: null,
      schemaVersion: 1,
      target: { kind: 'agent', agentId: 'agent_codex_host' },
    };
    const image = {
      digest: IMAGE_DIGEST,
      environmentDefaults: {
        classification: 'unadmitted' as const,
        defaultsDigest: DEFAULTS_DIGEST,
        names: ['NODE_ENV'],
      },
      platform: SAMPLE_LAYOUT.platform,
      storageLayout: {
        family: SAMPLE_LAYOUT.family,
        gid: SAMPLE_LAYOUT.gid,
        targets: SAMPLE_LAYOUT.targets,
        uid: SAMPLE_LAYOUT.uid,
        version: SAMPLE_LAYOUT.version,
        workingDirectory: SAMPLE_LAYOUT.workingDirectory,
      },
    };
    const nh = new Database(serverStoragePath(fixture.dataRoot, 'nanohost'));
    try {
      nh.prepare(
        `INSERT INTO worker_image_settlements (
           request_id, operation, authored_artifact_id, authored_artifact_version,
           authored_content_digest, input_digest, outcome, image_digest, failure_code,
           native_environment_json, created_at, schema_version
         ) VALUES (?, 'image.acquire', ?, 1, ?, ?, 'success', ?, NULL, NULL, ?, 1)`
      ).run(
        'f'.repeat(64),
        authoredCandidate.artifactId,
        authoredCandidate.contentDigest,
        commandInputHash(materializeRuntimeImage(authored.declaration)),
        IMAGE_DIGEST,
        new Date().toISOString()
      );
      nh.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      nh.close();
    }
    const activation = createWorkerEnvironmentActivation({
      dataRoot: fixture.dataRoot,
      admission,
      runtimeEffects: {
        inspectImage: vi.fn(async () => ({
          imageDigest: IMAGE_DIGEST,
          layout: SAMPLE_LAYOUT,
          layoutDigest: `sha256:${'c'.repeat(64)}`,
          environmentDefaults: {
            defaultsDigest: DEFAULTS_DIGEST,
            values: { NODE_ENV: 'test' },
          },
        })),
      },
      configFilesForActor: () => asyncConfig,
      preparation: {
        readResolved: async () => ({
          authored,
          authoredCandidate,
          resolved: {
            affectedStorage: [],
            authoredCandidate,
            configuration: authored.configuration,
            image,
            kind: 'worker-environment-resolved-candidate',
            replaceNow: null,
            schemaVersion: 1,
            target: authored.target,
          },
          resolvedCandidate,
          threadId: adminThreadId,
          workspaceId: fixture.workspaceId,
        }),
      },
      requireCurrentAdministrator: async () => {},
      reloadRuntimeConfig: async () => ({ status: 'applied' }) as never,
    });

    const activationRequest = {
      affectedStorage: [],
      configuration: authored.configuration,
      confirmation: workerEnvironmentActivationConfirmation({
        affectedStorage: [],
        configuration: authored.configuration,
        image,
        replaceNow: null,
        resolvedCandidate,
        target: authored.target,
      }),
      replaceNow: null,
      requestId: randomUUID(),
      resolvedCandidate,
      target: authored.target,
    };
    const activated = await activation.activate({ actor, caller }, activationRequest);
    expect(activated.configuration).toEqual({
      fileId: 'agents/codex.agent.jsonc',
      revision: updatedRevision,
    });
    expect(readFile).toHaveBeenCalledTimes(3);
    expect(updateFile).toHaveBeenCalledTimes(1);
  });
});
