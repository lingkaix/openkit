import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:http2';
import { dirname, join } from 'node:path';
import {
  type PrepareWorkerEnvironmentRequest,
  type WorkerEnvironmentAuthoredCandidateArtifact,
  workerEnvironmentActivationConfirmation,
} from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../auth/identity.js';
import { readNanoHostPhysicalConnectionContext } from '../auth/nanohost-transport-session.js';
import { createExecutionModule } from '../composition/execution.js';
import type { GatewayModule } from '../composition/gateway.js';
import { createHostsModule, type HostsCoreModule } from '../composition/hosts.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import {
  type AsyncRuntimeConfigFileService,
  RuntimeConfigFileService,
} from '../config/runtime-config-files.js';
import type { OperationAdmissionOwner } from '../operation-admission.js';
import { ProviderRegistry } from '../providers/registry.js';
import {
  NanoHostEffectNotEnqueuedError,
  workerEnvironmentEffectRequestId,
} from '../runtime/nanohost-effect-identity.js';
import { createNanoHostObjectExchange } from '../runtime/nanohost-object-exchange.js';
import { mutateNanoHostRuntimeTargetOffMain } from '../runtime/nanohost-runtime-target-records.js';
import { getTurn, listThreadTurns, workspaceHistory } from '../runtime/work-history.js';
import { createThread, createTurn, endTurn } from '../runtime/work-history-writes.js';
import {
  createWorkerEnvironmentRuntimeEffects,
  type PreparedWorkerEnvironmentImage,
} from '../runtime/worker-environment-runtime-effects.js';
import {
  prepareWorkerStorageContributor,
  type WorkerStorageLayout,
} from '../runtime/worker-storage-binding-records.js';
import { createWorkerEnvironmentActivation } from '../worker-environments/worker-environment-activation.js';
import { createWorkerEnvironmentOperations } from '../worker-environments/worker-environment-operations.js';
import {
  createWorkerEnvironmentPreparation,
  materializeRuntimeImage,
  readWorkerEnvironmentTargetManifest,
} from '../worker-environments/worker-environment-preparation.js';
import {
  checkWorkerEnvironmentPrepareOffMain,
  listPendingWorkerEnvironmentPreparationsOffMain,
  readWorkerEnvironmentPreparationOffMain,
  verifyPendingWorkerEnvironmentPrepareOffMain,
} from '../worker-environments/worker-environment-storage-ops.js';
import { commandInputHash } from './control-store-input.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { mutateExecutionSandboxLifecycleOffMain } from './execution-turn-storage-ops.js';
import { serverStoragePath } from './fs-layout.js';
import { applyServerOwnerJournal } from './migrate.js';
import { readNanoHostDesiredObjectOffMain } from './nanohost-desired-objects-storage-ops.js';
import { CORE_CALLER, type StorageCaller } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import {
  mutateWorkerStorageBindingOffMain,
  readWorkerStorageBindingOffMain,
  settleExpiredWorkerStoragePurgesOffMain,
} from './worker-storage-binding-storage-ops.js';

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
}): Promise<{
  readonly storageRef: string;
  readonly revision: number;
  readonly attachmentGeneration: number;
}> {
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
         created_at, updated_at, settled_at, forgotten_at, schema_version
       ) VALUES (?, ?, 'sandbox', 'forget', ?, ?, 2, 2, ?, ?, ?, ?, ?, ?, ?, 1)`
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
      nowIso,
      nowIso
    );
  await mutateExecutionSandboxLifecycleOffMain(input.dataRoot, {
    kind: 'complete-stop',
    sandboxRuntimeId,
    physicalEpoch: input.physicalEpoch,
    receiptStoreId: input.receiptStoreId,
    stopProof: { kind: 'exact-stop', stopRequestId },
  });
  const idle = await readWorkerStorageBindingOffMain(input.dataRoot, storageRef);
  expect(idle?.state).toBe('idle');
  expect(idle?.hostStoreId).toBe(input.receiptStoreId);
  return {
    storageRef,
    revision: idle!.revision,
    attachmentGeneration: idle!.attachmentGeneration,
  };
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

    // A-PRT-116: the receipt itself says who asked, and keeps nothing else.
    const keptFacts = () =>
      fixture.workspace
        .prepare(`SELECT response_json AS kept FROM idempotency_requests WHERE request_id = ?`)
        .get(requestId) as { readonly kept: string | null };
    expect(JSON.parse(keptFacts().kept!)).toEqual({
      credentialRef: { kind: 'session', id: env.sessionId },
    });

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

    // Without that fact, or with a different one, nobody can say who asked. No image is admitted.
    const kept = keptFacts().kept;
    for (const damaged of [null, '{}', '{"credentialRef":{"kind":"session","id":"another"}}']) {
      fixture.workspace
        .prepare(`UPDATE idempotency_requests SET response_json = ? WHERE request_id = ?`)
        .run(damaged, requestId);
      await expect(preparation.accept({ actor, caller }, request)).rejects.toMatchObject({
        code: 'recovery_required',
      });
    }
    expect(admitCalls).toBe(1);
    fixture.workspace
      .prepare(`UPDATE idempotency_requests SET response_json = ? WHERE request_id = ?`)
      .run(kept, requestId);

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
      // A preparation has a result exactly when its Turn, as the same answer shows it, is over.
      expect(view?.turn.completedAt === null).toBe(view?.preparation.state === 'pending');
      if (view?.preparation.state === 'resolved') break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const finalView = await preparation.observe(
      { actor, caller },
      { ...accepted, threadId: adminThreadId }
    );
    expect(finalView).toMatchObject({
      preparation: { state: 'resolved' },
      turn: { id: accepted.turnId, status: 'completed' },
    });
    expect(finalView?.turn.items).toEqual(
      (
        await getTurn(
          workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller),
          accepted.turnId
        )
      ).items
    );
    expect(admitCalls).toBe(1);
    expect(inspectImage).toHaveBeenCalledTimes(1);

    // On a Running Turn, a receipt that is gone, or that lost its facts, fails closed: nothing is admitted
    // on boot or observe, and the Turn does not stay open.
    let admitted = 1;
    for (const damage of [
      `DELETE FROM idempotency_requests WHERE request_id = ?`,
      `UPDATE idempotency_requests SET response_json = NULL WHERE request_id = ?`,
      `UPDATE idempotency_requests SET schema_version = 2 WHERE request_id = ?`,
    ]) {
      admitted += 1;
      const request2Id = randomUUID();
      const request2: Extract<PrepareWorkerEnvironmentRequest, { mode: 'prepare' }> = {
        ...request,
        requestId: request2Id,
      };
      const accepted2 = await preparation.accept({ actor, caller }, request2);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(admitCalls).toBe(admitted);

      fixture.workspace.prepare(damage).run(request2Id);

      const observedWithoutReceipt = await readWorkerEnvironmentPreparationOffMain(
        fixture.dataRoot,
        {
          workspaceId: fixture.workspaceId,
          caller,
          threadId: adminThreadId,
          turnId: accepted2.turnId,
        }
      );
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
      expect(admitCalls).toBe(admitted);
      const afterBoot = await readWorkerEnvironmentPreparationOffMain(fixture.dataRoot, {
        workspaceId: fixture.workspaceId,
        caller,
        threadId: adminThreadId,
        turnId: accepted2.turnId,
      });
      expect(afterBoot?.state).toBe('recovery-required');
    }
  });

  it('A2 & A3: completes V6 hostless purge without Host dispatch, requires verified erasure proof for V7 (rejecting bare missing and mismatched proofs), preserves unknown across immediate and expired repeats, and rejects changed key after expiry', async () => {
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
    const purgedHostless = await readWorkerStorageBindingOffMain(fixture.dataRoot, hostlessRef);
    expect(purgedHostless?.state).toBe('purged');
    expect(purgedHostless?.deleteRequestId).toBe(hostlessReqId);

    // --- A2b: Materialized storage fresh purge requires authenticated erasureProof for V7 ---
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
    const mat1ReqId = randomUUID();
    purgeStorage.mockImplementationOnce(async (effect) => {
      expect(await effect.authorize()).toBe(true);
      expect(effect.volumeTarget).toMatchObject({
        targetId,
        deploymentId,
        physicalEpoch,
        hostStoreId: STORE_ID,
      });
      return {
        state: 'purged',
        storageRef: mat1.storageRef,
        erasureProof: {
          kind: 'storage_purge_ack',
          storageRef: mat1.storageRef,
          attachmentGeneration: mat1.attachmentGeneration,
          deleteRequestId: mat1ReqId,
          physicalEpoch,
          receiptStoreId: STORE_ID,
          observedAt: new Date().toISOString(),
        },
      };
    });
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

    // --- A2 negative on fresh purge: state='purged' without erasureProof MUST NOT commit V7 ---
    const matUnproved = await seedMaterializedIdleVolume({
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
    purgeStorage.mockResolvedValueOnce({
      state: 'purged',
      storageRef: matUnproved.storageRef,
    });
    const unprovedResult = await operations.purge(opCtx, {
      storageRef: matUnproved.storageRef,
      expectedRevision: matUnproved.revision,
      requestId: randomUUID(),
    });
    expect(unprovedResult.outcome).toBe('unknown');
    expect(unprovedResult.environment?.state).toBe('purge-pending');
    expect(
      (await readWorkerStorageBindingOffMain(fixture.dataRoot, matUnproved.storageRef))?.state
    ).toBe('purge-pending');

    // --- A3 + A2c: Lost Host reply stays unknown across immediate repeat AND expiry; mere `missing` stays purge-pending; verified tombstone finishes V7 ---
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
    expect(purgeStorage).toHaveBeenCalledTimes(3);

    // Immediate identical repeat MUST stay 'unknown' (NEVER 'retained') and issue ZERO second deletion.
    const lostRepeat = await operations.purge(opCtx, {
      storageRef: mat2.storageRef,
      expectedRevision: mat2.revision,
      requestId: lostReqId,
    });
    expect(lostRepeat.outcome).toBe('unknown');
    expect(lostRepeat.environment?.state).toBe('purge-pending');
    expect(purgeStorage).toHaveBeenCalledTimes(3);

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
    expect(purgeStorage).toHaveBeenCalledTimes(3);

    // Changed input with the same expired requestId MUST refuse idempotency_key_conflict!
    await expect(
      operations.purge(opCtx, {
        storageRef: mat2.storageRef,
        expectedRevision: mat2.revision + 1,
        requestId: lostReqId,
      })
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    // NEGATIVE V7 check 1: ordinary `missing` with null digests and empty targets proves only absence -> stays purge-pending (`unknown`)!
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
    const bareMissingReqId = randomUUID();
    const bareMissingResult = await operations.purge(opCtx, {
      storageRef: mat2.storageRef,
      expectedRevision: pendingRev,
      requestId: bareMissingReqId,
    });
    expect(bareMissingResult.outcome).toBe('unknown');
    expect(bareMissingResult.environment?.state).toBe('purge-pending');
    expect(bareMissingResult.environment?.revision).toBe(pendingRev);
    expect((await readWorkerStorageBindingOffMain(fixture.dataRoot, mat2.storageRef))?.state).toBe(
      'purge-pending'
    );

    // The whole Volume is still there: this request keeps it.
    const seen = await readWorkerStorageBindingOffMain(fixture.dataRoot, mat2.storageRef);
    inspectStorage.mockResolvedValueOnce({
      attachment: null,
      capacity: { availableBytes: 100, totalBytes: 100 },
      layoutDigest: seen!.layoutDigest,
      scopeDigest: seen!.scopeDigest,
      state: 'available',
      storageRef: mat2.storageRef,
      targets: seen!.targets,
    });
    const retainedReqId = randomUUID();
    const retainedResult = await operations.purge(opCtx, {
      storageRef: mat2.storageRef,
      expectedRevision: pendingRev,
      requestId: retainedReqId,
    });
    expect(retainedResult.outcome).toBe('retained');

    // NEGATIVE V7 check 2: tombstone with wrong generation or wrong deleteRequestId refuses V7 and preserves purge-pending!
    inspectStorage.mockResolvedValueOnce({
      attachment: null,
      capacity: { availableBytes: 100, totalBytes: 100 },
      layoutDigest: null,
      scopeDigest: null,
      state: 'missing',
      storageRef: mat2.storageRef,
      targets: [],
      erasureProof: {
        kind: 'erasure_tombstone',
        storageRef: mat2.storageRef,
        attachmentGeneration: mat2.attachmentGeneration + 1,
        deleteRequestId: lostReqId,
        physicalEpoch,
        receiptStoreId: STORE_ID,
        observedAt: new Date().toISOString(),
      },
    });
    const wrongGenResult = await operations.purge(opCtx, {
      storageRef: mat2.storageRef,
      expectedRevision: pendingRev,
      requestId: randomUUID(),
    });
    expect(wrongGenResult.outcome).toBe('unknown');
    expect(wrongGenResult.environment?.state).toBe('purge-pending');
    expect((await readWorkerStorageBindingOffMain(fixture.dataRoot, mat2.storageRef))?.state).toBe(
      'purge-pending'
    );

    // POSITIVE V7 check: verified erasure tombstone matching exact Volume, generation, delete intent, Epoch, and store commits Deleted!
    inspectStorage.mockResolvedValueOnce({
      attachment: null,
      capacity: { availableBytes: 100, totalBytes: 100 },
      layoutDigest: null,
      scopeDigest: null,
      state: 'missing',
      storageRef: mat2.storageRef,
      targets: [],
      erasureProof: {
        kind: 'erasure_tombstone',
        storageRef: mat2.storageRef,
        attachmentGeneration: mat2.attachmentGeneration,
        deleteRequestId: lostReqId,
        physicalEpoch,
        receiptStoreId: STORE_ID,
        observedAt: new Date().toISOString(),
      },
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
    expect(inspectStorage).toHaveBeenCalledTimes(4);
    expect((await readWorkerStorageBindingOffMain(fixture.dataRoot, mat2.storageRef))?.state).toBe(
      'purged'
    );

    // A-PRT-105: each earlier request keeps the answer that it got, with a live receipt and after it.
    const repeatEarlier = async () => {
      expect(
        await operations.purge(opCtx, {
          storageRef: mat2.storageRef,
          expectedRevision: mat2.revision,
          requestId: lostReqId,
        })
      ).toEqual(lostFirst);
      expect(
        await operations.purge(opCtx, {
          storageRef: mat2.storageRef,
          expectedRevision: pendingRev,
          requestId: bareMissingReqId,
        })
      ).toEqual(bareMissingResult);
      expect(
        await operations.purge(opCtx, {
          storageRef: mat2.storageRef,
          expectedRevision: pendingRev,
          requestId: retainedReqId,
        })
      ).toEqual(retainedResult);
    };
    await repeatEarlier();
    fixture.workspace
      .prepare(`UPDATE idempotency_requests SET expires_at = '2020-01-01T00:00:00.000Z'`)
      .run();
    await repeatEarlier();
    expect(purgeStorage).toHaveBeenCalledTimes(3);
    expect(inspectStorage).toHaveBeenCalledTimes(4);

    // The receipt and the recorded decision commit together, and only the receipt ends, after 7 days.
    // With one of them gone too early, changed, or in a newer format, nothing is decided.
    const repeatRetained = (expectedRevision = pendingRev) =>
      operations.purge(opCtx, {
        storageRef: mat2.storageRef,
        expectedRevision,
        requestId: retainedReqId,
      });
    const receipt = `UPDATE idempotency_requests SET`;
    const audit = `UPDATE audit_events SET`;
    const ofRequest = ` WHERE request_id = ?`;
    const run = (sql: string) => fixture.workspace.prepare(sql + ofRequest).run(retainedReqId);
    run(`${receipt} expires_at = '2999-01-01T00:00:00.000Z'`);
    const outcome = (column: string, value: string) =>
      `${column} = json_set(${column}, '$.purgeResult.outcome', '${value}')`;
    for (const [damage, repair] of [
      [
        `${receipt} ${outcome('response_json', 'purged')}`,
        `${receipt} ${outcome('response_json', 'retained')}`,
      ],
      [`${receipt} schema_version = 2`, `${receipt} schema_version = 1`],
      [`${audit} schema_version = 2`, `${audit} schema_version = 1`],
      [`${audit} action = 'lost'`, `${audit} action = 'worker_environment.purge.recorded'`],
      [
        `${receipt} request_key = 'x' || request_key`,
        `${receipt} request_key = substr(request_key, 2)`,
      ],
    ]) {
      run(damage!);
      for (const revision of [pendingRev, pendingRev + 1])
        await expect(repeatRetained(revision)).rejects.toMatchObject({ code: 'recovery_required' });
      run(repair!);
      expect(await repeatRetained()).toEqual(retainedResult);
    }
    // After 7 days the receipt may be pruned. The recorded decision still answers.
    run(`DELETE FROM idempotency_requests`);
    run(`${audit} created_at = '2020-01-01T00:00:00.000Z'`);
    expect(await repeatRetained()).toEqual(retainedResult);
    await expect(repeatRetained(pendingRev + 1)).rejects.toMatchObject({
      code: 'idempotency_key_conflict',
    });
    expect(purgeStorage).toHaveBeenCalledTimes(3);
    expect(inspectStorage).toHaveBeenCalledTimes(4);
  });

  it('A-PRT-106 (review2-n2-923cf46ee A3): crash between Volume mutation (V6, V5, or follow-up V7) and Workspace receipt returns recovery_required instead of not_found or replacement receipt', async () => {
    const env = await setupAdminFixture();
    const { fixture, actor, caller, admission, workThreadId } = env;
    const targetId = 'nh_cut_test';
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

    // 1. Simulate crash immediately after V6 (hostless Ready -> Deleted) before Workspace receipt write.
    const hostlessRef = allocateEntityId('wst');
    await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'create',
      storageRef: hostlessRef,
      deploymentId,
      runtimeTargetId: targetId,
      workspaceId: fixture.workspaceId,
      layout: SAMPLE_LAYOUT,
    });
    const reqV6 = randomUUID();
    const v6Committed = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: hostlessRef,
      expectedRevision: 1,
      deleteRequestId: reqV6,
    });
    expect(v6Committed.state).toBe('purged');
    expect(v6Committed.deleteRequestId).toBe(reqV6);

    // Exact retry MUST return recovery_required (NEVER not_found and NEVER mint a replacement receipt).
    await expect(
      operations.purge(opCtx, {
        storageRef: hostlessRef,
        expectedRevision: 1,
        requestId: reqV6,
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });
    // Second retry STILL returns recovery_required (no replacement receipt was created).
    await expect(
      operations.purge(opCtx, {
        storageRef: hostlessRef,
        expectedRevision: 1,
        requestId: reqV6,
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });
    // Unrelated fresh requestId on the already-purged Volume still returns ordinary not_found.
    await expect(
      operations.purge(opCtx, {
        storageRef: hostlessRef,
        expectedRevision: 1,
        requestId: randomUUID(),
      })
    ).rejects.toMatchObject({ code: 'not_found' });

    // 2. Simulate crash immediately after V5 (Ready -> Deleting) before Workspace receipt write.
    const matV5 = await seedMaterializedIdleVolume({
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
    const reqV5 = randomUUID();
    const v5Committed = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: matV5.storageRef,
      expectedRevision: matV5.revision,
      deleteRequestId: reqV5,
    });
    expect(v5Committed.state).toBe('purge-pending');
    await expect(
      operations.purge(opCtx, {
        storageRef: matV5.storageRef,
        expectedRevision: matV5.revision,
        requestId: reqV5,
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });
    expect(purgeStorage).not.toHaveBeenCalled();

    // 3. Simulate crash immediately after follow-up V7 (Deleting -> Deleted under distinct settlementRequestId) before Workspace receipt write.
    const reqV7 = randomUUID();
    const v7Committed = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-settle',
      storageRef: matV5.storageRef,
      expectedRevision: v5Committed.revision,
      outcome: 'purged',
      settlementRequestId: reqV7,
      erasureProof: {
        kind: 'storage_purge_ack',
        storageRef: matV5.storageRef,
        attachmentGeneration: v5Committed.attachmentGeneration,
        deleteRequestId: reqV5,
        physicalEpoch,
        receiptStoreId: STORE_ID,
        observedAt: new Date().toISOString(),
      },
    });
    expect(v7Committed.state).toBe('purged');
    await expect(
      operations.purge(opCtx, {
        storageRef: matV5.storageRef,
        expectedRevision: v5Committed.revision,
        requestId: reqV7,
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });
    expect(inspectStorage).not.toHaveBeenCalled();
  });

  it('A2 composed path (review2-n2-923cf46ee): createHostsModule wires verifyStorageAdmission and composed objectExchange distinguishes bare missing from verified storage.purge proof', async () => {
    const env = await setupAdminFixture();
    const { fixture, actor, caller, admission, workThreadId } = env;
    const targetId = 'nh_composed_v7';
    const deploymentId = allocateEntityId('dep');
    const physicalEpoch = allocateEntityId('hepoch');

    const hosts = createHostsModule({
      dataRoot: fixture.dataRoot,
      mode: 'server',
      runtimeConfig: {
        current: () => ({
          openKitConfig: {
            nanohost: {
              deploymentId,
              identityId: targetId,
            },
          },
        }),
        bindNanoHostTransportFence: () => () => false,
      },
      fileAdmission: {
        admitRead: async () => {
          throw new Error('unused');
        },
        admitWrite: async () => {
          throw new Error('unused');
        },
      },
    } as never);
    const app = new Hono();
    hosts.selfAuthenticatedRoutes!(app as never);

    let capturePhysical!: (
      incoming: import('node:http2').Http2ServerRequest,
      outgoing: import('node:http2').Http2ServerResponse,
      physical: import('node:http2').Http2Session
    ) => void;
    const captured = new Promise<{
      incoming: import('node:http2').Http2ServerRequest;
      outgoing: import('node:http2').Http2ServerResponse;
      physical: import('node:http2').Http2Session;
    }>((resolve) => {
      capturePhysical = (incoming, outgoing, physical) => resolve({ incoming, outgoing, physical });
    });
    let endProbeResponse: (() => void) | undefined;
    const server = createServer((req, res) => {
      const physical = readNanoHostPhysicalConnectionContext(
        req
      )! as import('node:http2').Http2Session;
      endProbeResponse = () => res.end();
      capturePhysical(req, res, physical);
    });
    let client: ReturnType<typeof connect> | undefined;
    const purgeAbort = new AbortController();
    const pendingPurges: Promise<unknown>[] = [];
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Missing test address');
      client = connect(`http://127.0.0.1:${addr.port}`);
      const probe = client.request({ ':path': '/' });
      probe.resume();
      probe.end();
      const { incoming, outgoing, physical } = await captured;

      // Allocate generation 1, admit the real HTTP/2 physical connection, and report Readiness through the composed route!
      await mutateNanoHostRuntimeTargetOffMain(fixture.dataRoot, {
        kind: 'allocate',
        targetId,
        identityId: targetId,
        deploymentId,
        observedAt: new Date().toISOString(),
      });
      const admitted = hosts.sessionAuthority.admit({
        identityId: targetId,
        connectionGeneration: 1,
        physicalConnection: physical,
      });
      expect(admitted.role).toBe('authoritative');
      const readyRes = await app.fetch(
        new Request('http://127.0.0.1/api/nanohost/transport/session/readiness', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            physicalEpoch,
            receiptStoreId: STORE_ID,
            freshEmpty: true,
            predecessorFenced: true,
            ready: true,
            hostSequence: 1,
            liveSandboxes: [],
            liveMounts: [],
            slotCount: 2,
          }),
        }),
        { incoming } as never
      );
      expect(readyRes.status, await readyRes.clone().text()).toBe(204);

      // Seed a materialized idle Volume on this exact Host + store.
      const vol = await seedMaterializedIdleVolume({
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

      // --- verifyStorageAdmission negative checks on composed hosts.objectExchange ---
      const forgedReqId = workerEnvironmentEffectRequestId(randomUUID(), 'storage.purge');
      // 1. Missing volumeTarget on storage.purge refuses before desired-object write.
      await expect(
        hosts.objectExchange.admitStorageObject({
          operation: 'storage.purge',
          objectId: forgedReqId,
          spec: {
            operation: 'purge',
            storageRef: vol.storageRef,
            attachmentGeneration: vol.attachmentGeneration,
          },
        })
      ).rejects.toBeInstanceOf(NanoHostEffectNotEnqueuedError);
      expect(
        await readNanoHostDesiredObjectOffMain(fixture.dataRoot, targetId, forgedReqId)
      ).toBeNull();

      // 2. Wrong hostStoreId pin refuses before desired-object write.
      await expect(
        hosts.objectExchange.admitStorageObject({
          operation: 'storage.purge',
          objectId: forgedReqId,
          spec: {
            operation: 'purge',
            storageRef: vol.storageRef,
            attachmentGeneration: vol.attachmentGeneration,
          },
          volumeTarget: {
            targetId,
            identityId: targetId,
            deploymentId,
            connectionGeneration: 1,
            physicalEpoch,
            hostStoreId: 'f'.repeat(64),
          },
        })
      ).rejects.toBeInstanceOf(NanoHostEffectNotEnqueuedError);
      expect(
        await readNanoHostDesiredObjectOffMain(fixture.dataRoot, targetId, forgedReqId)
      ).toBeNull();

      // 3. Volume not yet in purge-pending refuses storage.purge before desired-object write.
      await expect(
        hosts.objectExchange.admitStorageObject({
          operation: 'storage.purge',
          objectId: forgedReqId,
          spec: {
            operation: 'purge',
            storageRef: vol.storageRef,
            attachmentGeneration: vol.attachmentGeneration,
          },
          volumeTarget: {
            targetId,
            identityId: targetId,
            deploymentId,
            connectionGeneration: 1,
            physicalEpoch,
            hostStoreId: STORE_ID,
          },
        })
      ).rejects.toBeInstanceOf(NanoHostEffectNotEnqueuedError);
      expect(
        await readNanoHostDesiredObjectOffMain(fixture.dataRoot, targetId, forgedReqId)
      ).toBeNull();

      // --- Composed WorkerEnvironmentOperations + createWorkerEnvironmentRuntimeEffects({ objectExchange }) ---
      const runtimeEffects = createWorkerEnvironmentRuntimeEffects({
        objectExchange: hosts.objectExchange,
      });
      const operations = createWorkerEnvironmentOperations({
        dataRoot: fixture.dataRoot,
        admission,
        runtimeEffects,
      });
      const opCtx = {
        actor,
        caller,
        workspaceId: fixture.workspaceId,
        signal: purgeAbort.signal,
      };

      let syncSeq = 1;
      const syncHost = async (
        appliedRevision: number,
        objects: readonly Record<string, unknown>[]
      ) => {
        const res = await app.fetch(
          new Request('http://127.0.0.1/api/nanohost/transport/objects/exchange', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              schemaVersion: 1,
              session: {
                physicalEpoch,
                connectionGeneration: 1,
                receiptStoreId: STORE_ID,
              },
              seq: syncSeq++,
              appliedRevision,
              health: { status: 'healthy', ownerReviewLagMs: 0 },
              objects,
            }),
          }),
          { incoming, outgoing } as never
        );
        expect(res.status, await res.clone().text()).toBe(200);
        return (await res.json()) as {
          revision: number;
          objects: { id: string; kind: string; spec: Record<string, unknown> }[];
        };
      };

      // Case 1: Start purge on vol, deliver authenticated Host storage.purge succeeded over Sync -> V7 commits Deleted!
      const purgeReq1 = randomUUID();
      const purgeObjId1 = workerEnvironmentEffectRequestId(purgeReq1, 'storage.purge');
      const purgePromise1 = operations.purge(opCtx, {
        storageRef: vol.storageRef,
        expectedRevision: vol.revision,
        requestId: purgeReq1,
      });
      pendingPurges.push(purgePromise1);
      // Poll Sync until Core exposes the storage.purge desired object, then report Host erasure ack.
      let desired1 = await syncHost(0, []);
      for (
        let attempt = 0;
        attempt < 20 && !desired1.objects.some((o) => o.id === purgeObjId1);
        attempt++
      ) {
        await new Promise((r) => setTimeout(r, 10));
        desired1 = await syncHost(desired1.revision, []);
      }
      expect(desired1.objects.some((o) => o.id === purgeObjId1)).toBe(true);
      const afterPurge1 = await syncHost(desired1.revision, [
        {
          id: purgeObjId1,
          kind: 'storage',
          phase: 'succeeded',
          attempt: 1,
          result: { state: 'purged', storageRef: vol.storageRef },
        },
      ]);
      const purged1 = await purgePromise1;
      expect(purged1).toEqual({
        environment: null,
        outcome: 'purged',
        requestId: purgeReq1,
        storageRef: vol.storageRef,
      });
      expect((await readWorkerStorageBindingOffMain(fixture.dataRoot, vol.storageRef))?.state).toBe(
        'purged'
      );

      // Case 2: Lost reply -> composed storage.inspect returning bare `missing` preserves purge-pending,
      // then once original storage.purge settles over Sync, a fresh purge recovers the original proof and commits V7!
      const vol2 = await seedMaterializedIdleVolume({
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
      const lostPurgeReq = randomUUID();
      const lostPurgeObjId = workerEnvironmentEffectRequestId(lostPurgeReq, 'storage.purge');
      const lostCallAbort = new AbortController();
      const lostPromise = operations.purge(
        { ...opCtx, signal: lostCallAbort.signal },
        {
          storageRef: vol2.storageRef,
          expectedRevision: vol2.revision,
          requestId: lostPurgeReq,
        }
      );
      pendingPurges.push(lostPromise);
      let desired2 = await syncHost(afterPurge1.revision, []);
      for (
        let attempt = 0;
        attempt < 20 && !desired2.objects.some((o) => o.id === lostPurgeObjId);
        attempt++
      ) {
        await new Promise((r) => setTimeout(r, 10));
        desired2 = await syncHost(desired2.revision, []);
      }
      expect(desired2.objects.some((o) => o.id === lostPurgeObjId)).toBe(true);
      // Host is still attempting the purge when the caller's reply times out -> first purge settles unknown / purge-pending.
      const afterAttempting = await syncHost(desired2.revision, [
        {
          id: lostPurgeObjId,
          kind: 'storage',
          phase: 'attempting',
          attempt: 1,
          step: 'removing_volume',
          startedAtMs: Date.now(),
          deadlineMs: Date.now() + 60_000,
        },
      ]);
      lostCallAbort.abort(new Error('Host reply timed out'));
      const lostResult = await lostPromise;
      expect(lostResult.outcome).toBe('unknown');
      expect(lostResult.environment?.state).toBe('purge-pending');

      // Follow-up inspection where Host reports bare `missing` on storage.inspect MUST preserve purge-pending (no V7)!
      const bareInspectReq = randomUUID();
      const bareInspectObjId = workerEnvironmentEffectRequestId(bareInspectReq, 'storage.inspect');
      const bareInspectPromise = operations.purge(opCtx, {
        storageRef: vol2.storageRef,
        expectedRevision: lostResult.environment!.revision,
        requestId: bareInspectReq,
      });
      pendingPurges.push(bareInspectPromise);
      let desired3 = await syncHost(afterAttempting.revision, [
        {
          id: lostPurgeObjId,
          kind: 'storage',
          phase: 'attempting',
          attempt: 1,
          step: 'removing_volume',
          startedAtMs: Date.now(),
          deadlineMs: Date.now() + 60_000,
        },
      ]);
      for (
        let attempt = 0;
        attempt < 20 && !desired3.objects.some((o) => o.id === bareInspectObjId);
        attempt++
      ) {
        await new Promise((r) => setTimeout(r, 10));
        desired3 = await syncHost(desired3.revision, [
          {
            id: lostPurgeObjId,
            kind: 'storage',
            phase: 'attempting',
            attempt: 1,
            step: 'removing_volume',
            startedAtMs: Date.now(),
            deadlineMs: Date.now() + 60_000,
          },
        ]);
      }
      expect(desired3.objects.some((o) => o.id === bareInspectObjId)).toBe(true);
      const afterBareInspect = await syncHost(desired3.revision, [
        {
          id: lostPurgeObjId,
          kind: 'storage',
          phase: 'attempting',
          attempt: 1,
          step: 'removing_volume',
          startedAtMs: Date.now(),
          deadlineMs: Date.now() + 60_000,
        },
        {
          id: bareInspectObjId,
          kind: 'storage',
          phase: 'succeeded',
          attempt: 1,
          result: {
            attachment: null,
            capacity: { availableBytes: 100, totalBytes: 100 },
            layoutDigest: null,
            scopeDigest: null,
            state: 'missing',
            storageRef: vol2.storageRef,
            targets: [],
          },
        },
      ]);
      const bareInspectResult = await bareInspectPromise;
      expect(bareInspectResult.outcome).toBe('unknown');
      expect(bareInspectResult.environment?.state).toBe('purge-pending');
      expect(
        (await readWorkerStorageBindingOffMain(fixture.dataRoot, vol2.storageRef))?.state
      ).toBe('purge-pending');

      // Now Host delivers the original storage.purge `succeeded` ack on a subsequent Sync -> fresh follow-up purge
      // reads the original receipt via lookupPurgeReceipt and commits V7 without dispatching another purge!
      const afterRecovery = await syncHost(afterBareInspect.revision, [
        {
          id: lostPurgeObjId,
          kind: 'storage',
          phase: 'succeeded',
          attempt: 1,
          result: { state: 'purged', storageRef: vol2.storageRef },
        },
      ]);
      const recoveredReq = randomUUID();
      const recoveredResult = await operations.purge(opCtx, {
        storageRef: vol2.storageRef,
        expectedRevision: lostResult.environment!.revision,
        requestId: recoveredReq,
      });
      expect(recoveredResult).toEqual({
        environment: null,
        outcome: 'purged',
        requestId: recoveredReq,
        storageRef: vol2.storageRef,
      });
      expect(
        (await readWorkerStorageBindingOffMain(fixture.dataRoot, vol2.storageRef))?.state
      ).toBe('purged');

      // Case 3: The Host finds no Volume and has no proof that it removed it, so it answers `unknown`.
      // The person reads that, and the Volume stays in deletion until its deadline.
      const vol3 = await seedMaterializedIdleVolume({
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
      const absentReq = randomUUID();
      const absentObjId = workerEnvironmentEffectRequestId(absentReq, 'storage.purge');
      const absentPromise = operations.purge(opCtx, {
        storageRef: vol3.storageRef,
        expectedRevision: vol3.revision,
        requestId: absentReq,
      });
      pendingPurges.push(absentPromise);
      let desired4 = await syncHost(afterRecovery.revision, []);
      for (
        let attempt = 0;
        attempt < 20 && !desired4.objects.some((o) => o.id === absentObjId);
        attempt++
      ) {
        await new Promise((r) => setTimeout(r, 10));
        desired4 = await syncHost(desired4.revision, []);
      }
      expect(desired4.objects.some((o) => o.id === absentObjId)).toBe(true);
      await syncHost(desired4.revision, [
        {
          id: absentObjId,
          kind: 'storage',
          phase: 'succeeded',
          attempt: 1,
          result: { state: 'unknown', storageRef: vol3.storageRef },
        },
      ]);
      const absentResult = await absentPromise;
      expect(absentResult.outcome).toBe('unknown');
      expect(absentResult.environment?.state).toBe('purge-pending');
      expect(
        (await readWorkerStorageBindingOffMain(fixture.dataRoot, vol3.storageRef))?.state
      ).toBe('purge-pending');
    } finally {
      purgeAbort.abort();
      await Promise.allSettled(pendingPurges);
      endProbeResponse?.();
      client?.close();
      await hosts.stop?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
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

  it('A5 (review2-n2-923cf46ee): immediate replaceNow uses gateway.observeSupply off Main for configured subscription supply and never calls synchronous supply callbacks on Main', async () => {
    const env = await setupAdminFixture();
    const { fixture, actor, caller, admission, adminThreadId, workThreadId } = env;
    const targetId = 'nh_replace_supply';
    const deploymentId = allocateEntityId('dep');
    const physicalEpoch = allocateEntityId('hepoch');
    await bringHostOnline(fixture.dataRoot, targetId, deploymentId, physicalEpoch, STORE_ID);

    // Seed an attached resident Volume & open Sandbox with a joined participant on workThreadId.
    const storageRef = allocateEntityId('wst');
    const sandboxBindingRef = `sbx_${randomUUID()}`;
    const sandboxRuntimeId = allocateEntityId('sbxi');
    const launchId = allocateEntityId('launch');
    const createReqId = randomUUID();
    const contributor = prepareWorkerStorageContributor(
      { storageRef, workspaceId: fixture.workspaceId, contributors: [] },
      {
        workspaceId: fixture.workspaceId,
        threadId: workThreadId,
        responsibleUserId: env.adminUserId,
        layout: SAMPLE_LAYOUT,
        purpose: 'work',
      },
      new Date().toISOString(),
      1
    );
    const attached = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'create-and-reserve',
      storageRef,
      expectedRevision: 1,
      deploymentId,
      runtimeTargetId: targetId,
      workspaceId: fixture.workspaceId,
      layout: SAMPLE_LAYOUT,
      responsibleUserId: env.adminUserId,
      threadId: workThreadId,
      purpose: 'work',
      launchId,
      sandboxBindingRef,
      authorizedContributorRefs: [contributor.contributorRef],
      sandboxAllocation: {
        sandboxRuntimeId,
        sandboxBindingRef,
        sandboxIntegrationBindingRef: `sbxint_${randomUUID()}`,
        sandboxCompatibilityKey: 'compat-replace-supply',
        originPhysicalEpoch: physicalEpoch,
        imageDigest: `sha256:${'1'.repeat(64)}`,
        createRequestId: createReqId,
        allocDeadlineAt: new Date(Date.now() + 600_000).toISOString(),
        maxActiveTurns: 2,
      },
      hostStoreId: STORE_ID,
    });
    const activatedVol = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'activate',
      storageRef,
      expectedRevision: attached.revision,
      attachmentGeneration: attached.attachmentGeneration,
      sandboxBindingRef,
      targets: attached.targets.map((t) => ({ ...t, initialized: true })),
      createOriginPhysicalEpoch: physicalEpoch,
    });
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'sandbox-ready',
      sandboxRuntimeId,
      physicalEpoch,
      receiptStoreId: STORE_ID,
      createRequestId: createReqId,
    });
    const history = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
    const priorTurnId = allocateEntityId('tu');
    const priorTurn = await createTurn(history, {
      turn: {
        id: priorTurnId,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        threadId: workThreadId,
        triggerActor: { kind: 'user', id: env.adminUserId },
        agentId: 'agent_codex_host',
        configVersion: 1,
        startedAt: new Date().toISOString(),
        completedAt: null,
        durationMs: null,
        error: null,
      },
      preview: 'Prior resident work',
      start: true,
      requestId: randomUUID(),
    });
    await endTurn(history, priorTurn.id, {
      outcome: 'completed',
      completedAt: new Date().toISOString(),
    });
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId,
      sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      turnId: priorTurn.id,
      attemptId: `att_${randomUUID()}`,
      launchId,
      agentId: 'agent_codex_host',
      principalId: env.adminUserId,
      adapterId: 'codex',
      adapterVersion: '0.169.0',
      runtimeFamily: 'codex',
      imageDigest: `sha256:${'1'.repeat(64)}`,
      storageRef,
      attachmentGeneration: activatedVol.attachmentGeneration,
      workSlotRef: activatedVol.currentWorkSlotRef!,
      harnessInstanceId: `hinst_${randomUUID()}`,
      harnessHandleId: `hhandle_${randomUUID()}`,
      participantId: `sp_${randomUUID()}`,
    });

    // Write real authored agent config file so RuntimeConfigFileService.asyncView() runs off Main.
    const agentConfigPath = join(fixture.dataRoot, 'config', 'agents', 'codex.agent.jsonc');
    mkdirSync(dirname(agentConfigPath), { recursive: true });
    const initialManifestText = sampleAgentManifestJson();
    writeFileSync(agentConfigPath, initialManifestText, 'utf8');

    const parsedManifest = JSON.parse(initialManifestText);
    const subscriptionProviders = new ProviderRegistry([
      {
        id: 'codex-sub',
        displayName: 'Codex Subscription',
        kind: 'oauth',
        vendor: 'openai-codex',
        defaultModel: 'openai/gpt-5.1',
        models: ['openai/gpt-5.1'],
        extensions: {
          openkit: { subscriptionAccount: { accountSlotId: 'primary-slot' } },
        },
      },
    ]);
    const runtimeSnapshot = {
      version: 1,
      openKitConfig: { security: {} },
      gatewayConfig: {
        schemaVersion: 1,
        enabled: true,
        requiredFeatures: [],
        logicalModels: [
          {
            id: 'smart',
            displayName: 'Smart',
            contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
            routes: [
              {
                id: 'primary',
                providerProfileId: 'codex-sub',
                providerModel: 'openai/gpt-5.1',
              },
            ],
          },
        ],
        defaultLogicalModelId: 'smart',
      },
      providerRegistry: subscriptionProviders,
      agentManifests: [parsedManifest],
      workspaceConfigs: [],
      userConfigs: [],
    };
    const runtimeConfigMock = {
      current: () => runtimeSnapshot,
      status: () => ({
        version: 1,
        loadedAt: new Date().toISOString(),
        files: [],
        diagnostics: [],
        restartRequired: false,
      }),
      reload: async () => ({
        status: 'applied',
        version: 2,
        diagnostics: [],
        restartRequired: false,
      }),
    };
    const initialConfigRead = await new RuntimeConfigFileService({
      dataRoot: fixture.dataRoot,
      userId: env.adminUserId,
      workspaceIds: [fixture.workspaceId],
      runtimeConfigManager: runtimeConfigMock as never,
      readRuntimeConfigStatus: () => runtimeConfigMock.status() as never,
    })
      .asyncView()
      .readFile('agents/codex.agent.jsonc');
    const expectedRevision = initialConfigRead.file.revision;

    const syncCredentialSpy = vi.fn(() => {
      throw new Error('SYNC_CREDENTIAL_READ_ON_MAIN_FORBIDDEN');
    });
    const syncSubscriptionSpy = vi.fn(() => {
      throw new Error('SYNC_SUBSCRIPTION_READ_ON_MAIN_FORBIDDEN');
    });
    const observedSubscriptionSpy = vi.fn(() => null);
    const observeSupply = vi.fn(async () => ({
      providerCredentialConfigured: () => true,
      subscriptionAccounts: { gatewayUnavailableReason: observedSubscriptionSpy },
      modelsAvailable: true,
    }));

    const admissionWithPersonal = {
      ...admission,
      readers: {
        ...admission.readers,
        personalWorkspace: async () => fixture.workspaceId,
      },
    } as OperationAdmissionOwner;

    const storedImageObjects = new Map<string, Record<string, unknown>>();
    const shutdown = new AbortController();
    const execution = createExecutionModule(
      {
        admission: admissionWithPersonal,
        dataRoot: fixture.dataRoot,
        mode: 'server',
        releaseIdentity: { releaseTag: null, sourceCommit: 'a'.repeat(40) },
        runtimeConfig: runtimeConfigMock,
        shutdown: shutdown.signal,
        invoke: vi.fn(async () => ({})),
      } as never,
      {
        objectExchange: {
          waitForSessionReady: async () => {},
          readImageObjectStatus: async (objectId: string) =>
            storedImageObjects.get(objectId) ?? null,
          admitImageObject: async (req: {
            readonly objectId: string;
            readonly spec: Record<string, unknown>;
            readonly settlementMeta?: Record<string, unknown>;
          }) => {
            storedImageObjects.set(req.objectId, {
              targetId,
              objectId: req.objectId,
              kind: 'image',
              spec: req.spec,
              settlementMeta: req.settlementMeta ?? null,
              lastStatus: { phase: 'succeeded', attempt: 1, result: { digest: IMAGE_DIGEST } },
              settledAt: new Date().toISOString(),
            });
            return {
              targetId,
              objectId: req.objectId,
              revision: 1,
              status: { phase: 'succeeded', attempt: 1, result: { digest: IMAGE_DIGEST } },
            };
          },
          waitForImageObject: async () => ({ digest: IMAGE_DIGEST }),
          runImageObject: async () => ({
            digest: IMAGE_DIGEST,
            platform: SAMPLE_LAYOUT.platform,
            storageLayout: {
              family: SAMPLE_LAYOUT.family,
              version: SAMPLE_LAYOUT.version,
              uid: SAMPLE_LAYOUT.uid,
              gid: SAMPLE_LAYOUT.gid,
              workingDirectory: SAMPLE_LAYOUT.workingDirectory,
              targets: SAMPLE_LAYOUT.targets,
            },
            environmentDefaults: {
              defaultsDigest: DEFAULTS_DIGEST,
              values: { NODE_ENV: 'test' },
            },
          }),
        },
        readCurrentReadiness: () => null,
      } as never,
      {
        dispatcher: {} as never,
        providerCredentialConfigured: syncCredentialSpy,
        providerSubscriptionAccountManager: {
          gatewayUnavailableReason: syncSubscriptionSpy,
        },
        observeSupply,
        workerMcpGateway: {
          listServersForWorkspace: async () => [],
        },
      } as never
    );

    // Prepare a real candidate with replaceNow through the composed Execution module.
    const prepOp = execution.operations!['worker-environment.prepare']!;
    const actOp = execution.operations!['worker-environment.activate']!;
    const replaceNow = {
      workspaceId: fixture.workspaceId,
      threadId: workThreadId,
      prompt: 'Resume work on subscription model off Main.',
    };
    const prepAccepted = (await prepOp(
      {
        administrationThreadId: adminThreadId,
        configuration: { fileId: 'agents/codex.agent.jsonc', expectedRevision },
        declaration: {
          kind: 'reference',
          pullPolicy: 'if-not-present',
          ref: 'openkit/codex:latest',
        },
        replaceNow,
        requestId: randomUUID(),
        target: { kind: 'agent', agentId: 'agent_codex_host' },
      },
      { kind: 'public', actor, caller } as never
    )) as { workspaceId: string; turnId: string };

    // Wait for preparation to resolve using the mocked objectExchange.
    let resolvedPrep: Awaited<ReturnType<typeof readWorkerEnvironmentPreparationOffMain>> = null;
    for (let attempt = 0; attempt < 50; attempt++) {
      resolvedPrep = await readWorkerEnvironmentPreparationOffMain(fixture.dataRoot, {
        workspaceId: prepAccepted.workspaceId,
        caller,
        threadId: adminThreadId,
        turnId: prepAccepted.turnId,
      });
      if (resolvedPrep && resolvedPrep.state !== 'pending') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(resolvedPrep?.state).toBe('resolved');
    if (!resolvedPrep || resolvedPrep.state !== 'resolved') {
      throw new Error('Expected resolved worker environment preparation.');
    }
    const { resolvedBody, resolvedCandidate, authoredCandidate } = resolvedPrep.pair;
    const resolved = JSON.parse(resolvedBody);
    expect(resolved.affectedStorage).toEqual([
      { storageRef, expectedRevision: activatedVol.revision },
    ]);

    // Insert exact worker_image_settlements row matching the prepared authored candidate.
    const nh2 = new Database(serverStoragePath(fixture.dataRoot, 'nanohost'));
    try {
      nh2
        .prepare(
          `INSERT INTO worker_image_settlements (
             request_id, operation, authored_artifact_id, authored_artifact_version,
             authored_content_digest, input_digest, outcome, image_digest, failure_code,
             native_environment_json, created_at, schema_version
           ) VALUES (?, 'image.acquire', ?, 1, ?, ?, 'success', ?, NULL, NULL, ?, 1)`
        )
        .run(
          '9'.repeat(64),
          authoredCandidate.artifactId,
          authoredCandidate.contentDigest,
          commandInputHash(
            materializeRuntimeImage({
              kind: 'reference',
              pullPolicy: 'if-not-present',
              ref: 'openkit/codex:latest',
            })
          ),
          IMAGE_DIGEST,
          new Date().toISOString()
        );
      nh2.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      nh2.close();
    }

    // Activate with replaceNow: MUST resolve subscription supply exclusively via async gateway.observeSupply!
    const activated = (await actOp(
      {
        affectedStorage: resolved.affectedStorage,
        configuration: resolved.configuration,
        confirmation: workerEnvironmentActivationConfirmation({
          affectedStorage: resolved.affectedStorage,
          configuration: resolved.configuration,
          image: resolved.image,
          replaceNow: resolved.replaceNow,
          resolvedCandidate,
          target: resolved.target,
        }),
        replaceNow: resolved.replaceNow,
        requestId: randomUUID(),
        resolvedCandidate,
        target: resolved.target,
      },
      { kind: 'public', actor, caller } as never
    )) as { affected: readonly { storageRef: string; disposition: string }[] };
    shutdown.abort();
    await execution.stop?.();

    expect(activated.affected).toHaveLength(1);
    expect(observeSupply).toHaveBeenCalled();
    expect(observedSubscriptionSpy).toHaveBeenCalled();
    expect(syncSubscriptionSpy).not.toHaveBeenCalled();
    expect(syncCredentialSpy).not.toHaveBeenCalled();

    // Successor Turn was durably admitted on workThreadId with the replaceNow prompt!
    const turns = await listThreadTurns(
      workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller),
      workThreadId
    );
    expect(turns.some((turn) => turn.agentId === 'agent_codex_host')).toBe(true);
  });

  it('review2-n2-902a53aa8 A2a (no follow-up): composed Execution settles expired Deleting Volume automatically to Lost/unresolved_cleanup without human command', async () => {
    const env = await setupAdminFixture();
    const { fixture, admission, workThreadId } = env;
    const targetId = 'nh_v8_auto';
    const deploymentId = allocateEntityId('dep');
    const physicalEpoch = allocateEntityId('hepoch');
    await bringHostOnline(fixture.dataRoot, targetId, deploymentId, physicalEpoch, STORE_ID);

    const vol = await seedMaterializedIdleVolume({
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
    const deleteReqId = randomUUID();
    const nowMs = Date.now();
    const deleting = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: vol.storageRef,
      expectedRevision: vol.revision,
      deleteRequestId: deleteReqId,
      deleteDeadlineAt: new Date(nowMs + 150).toISOString(),
      now: new Date(nowMs).toISOString(),
    });
    expect(deleting.state).toBe('purge-pending');

    const shutdown = new AbortController();
    const execution = createExecutionModule(
      {
        dataRoot: fixture.dataRoot,
        mode: 'local',
        admission,
        runtimeConfig: {
          current: () => ({
            version: 1,
            openKitConfig: { security: {} },
            agentManifests: [],
            gatewayConfig: { schemaVersion: 1, enabled: false, logicalModels: [] },
            providerRegistry: new ProviderRegistry([]),
            workspaceConfigs: [],
            userConfigs: [],
          }),
          status: () => ({ state: 'ready', version: 1 }),
        } as unknown as RuntimeConfigManager,
        shutdown: shutdown.signal,
        invoke: async () => ({}),
      } as never,
      {
        nativeStorage: { status: 'present' },
        objectExchange: {
          waitForSessionReady: async () => {},
          readStoragePurgeProof: async () => null,
        },
        readCurrentReadiness: () => null,
        renewHostLease: () => {},
      } as unknown as HostsCoreModule,
      {
        dispatcher: {} as never,
        providerCredentialConfigured: () => false,
        observeSupply: async () => ({
          providerCredentialConfigured: () => false,
          subscriptionAccounts: undefined,
        }),
        workerMcpGateway: {
          listServersForWorkspace: async () => [],
        },
      } as unknown as GatewayModule
    );
    try {
      await execution.recover?.();
      // Still within 150ms deadline right after recover() -> timer armed, not prematurely expired.
      execution.start?.();

      // Wait for monotonic expiry timer to fire with ZERO follow-up human command!
      const deadlineWaitEnd = Date.now() + 3_000;
      let current = await readWorkerStorageBindingOffMain(fixture.dataRoot, vol.storageRef);
      while (current?.state === 'purge-pending' && Date.now() < deadlineWaitEnd) {
        await new Promise((r) => setTimeout(r, 25));
        current = await readWorkerStorageBindingOffMain(fixture.dataRoot, vol.storageRef);
      }
      expect(current?.state).toBe('unknown');
      expect(current?.deleteLossReason).toBe('unresolved_cleanup');
      // Verify Workspace hosting census (storage-operations/workspace.ts:579) no longer counts this Volume as purge-pending.
      const nhInspect = new Database(serverStoragePath(fixture.dataRoot, 'nanohost'), {
        readonly: true,
      });
      try {
        const pendingCount = nhInspect
          .prepare(
            `SELECT count(*) AS n FROM worker_storage_bindings WHERE workspace_id = ? AND state = 'purge-pending'`
          )
          .get(fixture.workspaceId) as { readonly n: number };
        expect(pendingCount.n).toBe(0);
      } finally {
        nhInspect.close();
      }
    } finally {
      shutdown.abort();
      await execution.stop?.();
    }
  });

  it('review2-n2-902a53aa8 A2b (late proof): late erasure proof after persisted deleteDeadlineAt settles V8 unknown/Lost instead of V7 purged', async () => {
    const env = await setupAdminFixture();
    const { fixture, actor, caller, admission, workThreadId } = env;
    const targetId = 'nh_v8_late';
    const deploymentId = allocateEntityId('dep');
    const physicalEpoch = allocateEntityId('hepoch');
    await bringHostOnline(fixture.dataRoot, targetId, deploymentId, physicalEpoch, STORE_ID);

    // Case 1: Reviewer's exact probe — V5 with 120ms deadline, wait past deadline, then fresh confirmation
    // supplies matching proof for the first time through lookupPurgeReceipt with late observedAt.
    const vol1 = await seedMaterializedIdleVolume({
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
    const deleteReq1 = randomUUID();
    const start1 = Date.now();
    const deleting1 = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: vol1.storageRef,
      expectedRevision: vol1.revision,
      deleteRequestId: deleteReq1,
      deleteDeadlineAt: new Date(start1 + 120).toISOString(),
      now: new Date(start1).toISOString(),
    });
    expect(deleting1.state).toBe('purge-pending');

    await new Promise((r) => setTimeout(r, 200));
    const lateObservedAt = new Date().toISOString();
    expect(Date.parse(lateObservedAt)).toBeGreaterThan(Date.parse(deleting1.deleteDeadlineAt!));

    const lookupPurgeReceipt = vi.fn(async () => ({
      state: 'purged' as const,
      storageRef: vol1.storageRef,
      erasureProof: {
        kind: 'storage_purge_ack' as const,
        storageRef: vol1.storageRef,
        attachmentGeneration: deleting1.attachmentGeneration,
        deleteRequestId: deleteReq1,
        physicalEpoch,
        receiptStoreId: STORE_ID,
        observedAt: lateObservedAt,
      },
    }));
    const inspectStorage = vi.fn();
    const operations = createWorkerEnvironmentOperations({
      dataRoot: fixture.dataRoot,
      admission,
      runtimeEffects: {
        prepareImage: vi.fn(),
        inspectImage: vi.fn(),
        recoverImageEffect: vi.fn(),
        lookupPurgeReceipt,
        inspectStorage,
        purgeStorage: vi.fn(),
      },
    });
    const opCtx = { actor, caller, workspaceId: fixture.workspaceId };
    const lateFollowUp = await operations.purge(opCtx, {
      storageRef: vol1.storageRef,
      expectedRevision: deleting1.revision,
      requestId: randomUUID(),
    });
    expect(lookupPurgeReceipt).toHaveBeenCalledTimes(1);
    expect(inspectStorage).not.toHaveBeenCalled();
    expect(lateFollowUp.outcome).toBe('unknown');
    expect(lateFollowUp.environment?.state).toBe('unknown');
    const stored1 = await readWorkerStorageBindingOffMain(fixture.dataRoot, vol1.storageRef);
    expect(stored1?.state).toBe('unknown');
    expect(stored1?.deleteLossReason).toBe('unresolved_cleanup');

    // Case 2: Owner sweep sees durable host_desired_objects succeeded row with LATE settled_at > delete_deadline_at -> V8 Lost!
    const vol2 = await seedMaterializedIdleVolume({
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
    const deleteReq2 = randomUUID();
    const deleting2 = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: vol2.storageRef,
      expectedRevision: vol2.revision,
      deleteRequestId: deleteReq2,
      deleteDeadlineAt: '2026-12-22T02:00:01.000Z',
      now: '2026-12-22T02:00:00.000Z',
    });
    const purgeObj2 = workerEnvironmentEffectRequestId(deleteReq2, 'storage.purge');
    fixture.core
      .prepare(
        `INSERT INTO host_desired_objects (
           target_id, object_id, kind, want, spec_json, spec_digest, desired_revision,
           ever_contacted, origin_epoch_id, created_at, updated_at, last_observed_epoch,
           last_observed_seq, last_observed_attempt, last_status_json, settled_at, schema_version
         ) VALUES (?, ?, 'storage', 'forget', ?, ?, 1, 2, ?, ?, ?, ?, 1, 1, ?, ?, 1)`
      )
      .run(
        targetId,
        purgeObj2,
        JSON.stringify({
          operation: 'purge',
          storageRef: vol2.storageRef,
          attachmentGeneration: deleting2.attachmentGeneration,
        }),
        `sha256:${'a'.repeat(64)}`,
        physicalEpoch,
        '2026-12-22T02:00:00.100Z',
        '2026-12-22T02:00:02.000Z',
        physicalEpoch,
        JSON.stringify({
          id: purgeObj2,
          kind: 'storage',
          phase: 'succeeded',
          attempt: 1,
          result: { storageRef: vol2.storageRef, state: 'purged' },
        }),
        '2026-12-22T02:00:02.000Z'
      );
    const swept2 = await settleExpiredWorkerStoragePurgesOffMain(fixture.dataRoot, {
      storageRef: vol2.storageRef,
      now: '2026-12-22T02:00:03.000Z',
    });
    expect(swept2.settled).toEqual([
      expect.objectContaining({
        storageRef: vol2.storageRef,
        state: 'unknown',
        deleteLossReason: 'unresolved_cleanup',
      }),
    ]);
    expect((await readWorkerStorageBindingOffMain(fixture.dataRoot, vol2.storageRef))?.state).toBe(
      'unknown'
    );
  });

  it('review2-n2-902a53aa8 A2c (timely proof): erasure proof observed BEFORE deleteDeadlineAt commits V7 purged even if settled after deadline', async () => {
    const env = await setupAdminFixture();
    const { fixture, actor, caller, admission, workThreadId } = env;
    const targetId = 'nh_v7_timely';
    const deploymentId = allocateEntityId('dep');
    const physicalEpoch = allocateEntityId('hepoch');
    await bringHostOnline(fixture.dataRoot, targetId, deploymentId, physicalEpoch, STORE_ID);

    // Case 1: Durable host_desired_objects received timely settled_at <= delete_deadline_at; sweep runs after deadline -> V7 purged!
    const vol1 = await seedMaterializedIdleVolume({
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
    const deleteReq1 = randomUUID();
    const deleting1 = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: vol1.storageRef,
      expectedRevision: vol1.revision,
      deleteRequestId: deleteReq1,
      deleteDeadlineAt: '2026-12-22T03:00:05.000Z',
      now: '2026-12-22T03:00:00.000Z',
    });
    const purgeObj1 = workerEnvironmentEffectRequestId(deleteReq1, 'storage.purge');
    fixture.core
      .prepare(
        `INSERT INTO host_desired_objects (
           target_id, object_id, kind, want, spec_json, spec_digest, desired_revision,
           ever_contacted, origin_epoch_id, created_at, updated_at, last_observed_epoch,
           last_observed_seq, last_observed_attempt, last_status_json, settled_at, schema_version
         ) VALUES (?, ?, 'storage', 'forget', ?, ?, 1, 2, ?, ?, ?, ?, 1, 1, ?, ?, 1)`
      )
      .run(
        targetId,
        purgeObj1,
        JSON.stringify({
          operation: 'purge',
          storageRef: vol1.storageRef,
          attachmentGeneration: deleting1.attachmentGeneration,
        }),
        `sha256:${'b'.repeat(64)}`,
        physicalEpoch,
        '2026-12-22T03:00:00.100Z',
        '2026-12-22T03:00:02.000Z',
        physicalEpoch,
        JSON.stringify({
          id: purgeObj1,
          kind: 'storage',
          phase: 'succeeded',
          attempt: 1,
          result: { storageRef: vol1.storageRef, state: 'purged' },
        }),
        '2026-12-22T03:00:02.000Z'
      );
    const swept1 = await settleExpiredWorkerStoragePurgesOffMain(fixture.dataRoot, {
      storageRef: vol1.storageRef,
      now: '2026-12-22T03:00:10.000Z',
    });
    expect(swept1.settled).toEqual([
      expect.objectContaining({
        storageRef: vol1.storageRef,
        state: 'purged',
        deleteLossReason: null,
      }),
    ]);
    expect((await readWorkerStorageBindingOffMain(fixture.dataRoot, vol1.storageRef))?.state).toBe(
      'purged'
    );

    // Case 2: operations.purge follow-up after deadline preserves timely lookupPurgeReceipt proof (observedAt <= deleteDeadlineAt).
    const vol2 = await seedMaterializedIdleVolume({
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
    const deleteReq2 = randomUUID();
    const t0 = Date.now() - 500;
    const deleting2 = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: vol2.storageRef,
      expectedRevision: vol2.revision,
      deleteRequestId: deleteReq2,
      deleteDeadlineAt: new Date(t0 + 200).toISOString(),
      now: new Date(t0).toISOString(),
    });
    const timelyObservedAt = new Date(t0 + 100).toISOString();
    const operations = createWorkerEnvironmentOperations({
      dataRoot: fixture.dataRoot,
      admission,
      runtimeEffects: {
        prepareImage: vi.fn(),
        inspectImage: vi.fn(),
        recoverImageEffect: vi.fn(),
        lookupPurgeReceipt: async () => ({
          state: 'purged',
          storageRef: vol2.storageRef,
          erasureProof: {
            kind: 'storage_purge_ack',
            storageRef: vol2.storageRef,
            attachmentGeneration: deleting2.attachmentGeneration,
            deleteRequestId: deleteReq2,
            physicalEpoch,
            receiptStoreId: STORE_ID,
            observedAt: timelyObservedAt,
          },
        }),
        inspectStorage: vi.fn(),
        purgeStorage: vi.fn(),
      },
    });
    const followUp = await operations.purge(
      { actor, caller, workspaceId: fixture.workspaceId },
      {
        storageRef: vol2.storageRef,
        expectedRevision: deleting2.revision,
        requestId: randomUUID(),
      }
    );
    expect(followUp.outcome).toBe('purged');
    expect(followUp.environment).toBeNull();
    expect((await readWorkerStorageBindingOffMain(fixture.dataRoot, vol2.storageRef))?.state).toBe(
      'purged'
    );
  });

  it('V8: the end of the deletion of one Volume names the time limit of another one that is still open', async () => {
    const env = await setupAdminFixture();
    const { fixture, workThreadId } = env;
    const targetId = 'nh_two_limits';
    const deploymentId = allocateEntityId('dep');
    const physicalEpoch = allocateEntityId('hepoch');
    await bringHostOnline(fixture.dataRoot, targetId, deploymentId, physicalEpoch, STORE_ID);
    const deleteUntil = async (deleteDeadlineAt: string): Promise<string> => {
      const { storageRef, revision } = await seedMaterializedIdleVolume({
        ...{ fixture, dataRoot: fixture.dataRoot, workspaceId: fixture.workspaceId },
        ...{ threadId: workThreadId, userId: env.adminUserId, receiptStoreId: STORE_ID },
        ...{ targetId, deploymentId, physicalEpoch },
      });
      await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
        ...{ kind: 'purge-pending', storageRef, expectedRevision: revision },
        ...{ deleteRequestId: randomUUID(), deleteDeadlineAt, now: '2026-12-22T03:00:00.000Z' },
      });
      return storageRef;
    };
    const first = await deleteUntil('2026-12-22T03:00:05.000Z');
    const second = await deleteUntil('2026-12-22T03:05:00.000Z');
    const settle = (storageRef: string, now: string) =>
      settleExpiredWorkerStoragePurgesOffMain(fixture.dataRoot, { storageRef, now });
    expect(await settle(first, '2026-12-22T03:00:10.000Z')).toMatchObject({
      settled: [{ storageRef: first, state: 'unknown' }],
      nextDeadlineAt: '2026-12-22T03:05:00.000Z',
    });
    expect(await settle(second, '2026-12-22T03:05:10.000Z')).toMatchObject({
      settled: [{ storageRef: second, state: 'unknown' }],
      nextDeadlineAt: null,
    });
  });

  it('review2-n2-902a53aa8 A2d & B1 (restart recovery + zero in-memory proof cache): recovers expired and timely Deleting Volumes across full Core restart and resolves durable proof after exchange replacement', async () => {
    const env = await setupAdminFixture();
    const { fixture, admission, workThreadId } = env;
    const targetId = 'nh_v8_restart';
    const deploymentId = allocateEntityId('dep');
    const physicalEpoch = allocateEntityId('hepoch');
    await bringHostOnline(fixture.dataRoot, targetId, deploymentId, physicalEpoch, STORE_ID);

    // Seed two Deleting Volumes before Core shuts down:
    // - volExpired: no erasure proof; deadline elapses while Core is stopped -> recover() commits V8 unknown/Lost.
    // - volTimely: durable host_desired_objects succeeded proof recorded BEFORE deadline -> recover() commits V7 purged,
    //   and a brand-new NanoHostObjectExchange with empty memory resolves its exact proof from durable storage (B1).
    const volExpired = await seedMaterializedIdleVolume({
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
    const volTimely = await seedMaterializedIdleVolume({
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
    const nowMs = Date.now();
    const expiredReqId = randomUUID();
    await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: volExpired.storageRef,
      expectedRevision: volExpired.revision,
      deleteRequestId: expiredReqId,
      deleteDeadlineAt: new Date(nowMs + 120).toISOString(),
      now: new Date(nowMs).toISOString(),
    });
    const timelyReqId = randomUUID();
    const timelyDeleting = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'purge-pending',
      storageRef: volTimely.storageRef,
      expectedRevision: volTimely.revision,
      deleteRequestId: timelyReqId,
      deleteDeadlineAt: new Date(nowMs + 120).toISOString(),
      now: new Date(nowMs).toISOString(),
    });
    const timelyPurgeObjId = workerEnvironmentEffectRequestId(timelyReqId, 'storage.purge');
    const timelyObservedAt = new Date(nowMs + 40).toISOString();
    const firstReadiness = {
      targetId,
      identityId: targetId,
      deploymentId,
      connectionGeneration: 1,
      connectionId: 'conn_restart_1',
      physicalEpoch,
      receiptStoreId: STORE_ID,
    };
    const firstExchange = createNanoHostObjectExchange({
      now: () => timelyObservedAt,
      requireExchangeReadiness: () => firstReadiness,
      readCurrentReadiness: () => firstReadiness,
      readFallbackTargetId: () => targetId,
      readNativeStorage: () => undefined,
      readCoreDb: () => ({ dataRoot: fixture.dataRoot }),
      onHealthySync: () => {},
      readSettledPreparedImage: async () => null,
      settlePreparedImage: async () => {},
      createNotEnqueuedError: (operation, objectId, message) =>
        new NanoHostEffectNotEnqueuedError(operation, objectId, message),
    });
    const fakeConn = {};
    await firstExchange.admitStorageObject({
      objectId: timelyPurgeObjId,
      targetId,
      operation: 'storage.purge',
      spec: {
        operation: 'purge',
        storageRef: volTimely.storageRef,
        attachmentGeneration: timelyDeleting.attachmentGeneration,
      },
      volumeTarget: {
        targetId,
        identityId: targetId,
        deploymentId,
        connectionGeneration: 1,
        physicalEpoch,
        hostStoreId: STORE_ID,
      },
    });
    const sync1 = await firstExchange.exchange(
      fakeConn,
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          session: {
            physicalEpoch,
            connectionGeneration: 1,
            receiptStoreId: STORE_ID,
          },
          appliedRevision: 0,
          seq: 1,
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects: [],
        }),
        'utf8'
      )
    );
    await firstExchange.exchange(
      fakeConn,
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          session: {
            physicalEpoch,
            connectionGeneration: 1,
            receiptStoreId: STORE_ID,
          },
          appliedRevision: sync1.revision,
          seq: 2,
          health: { status: 'healthy', ownerReviewLagMs: 0 },
          objects: [
            {
              id: timelyPurgeObjId,
              kind: 'storage',
              phase: 'succeeded',
              attempt: 1,
              result: { storageRef: volTimely.storageRef, state: 'purged' },
            },
          ],
        }),
        'utf8'
      )
    );

    // Simulate Core process shutdown while deadlines elapse.
    if (fixture.core.open) fixture.core.close();
    if (fixture.workspace.open) fixture.workspace.close();
    await shutdownAllCoreStorageClients();
    await new Promise((r) => setTimeout(r, 200));

    // Brand-new NanoHostObjectExchange after restart (zero in-memory proof cache) resolves original proof durably (B1)!
    const replacementExchange = createNanoHostObjectExchange({
      readCurrentReadiness: () => null,
      readFallbackTargetId: () => targetId,
      readNativeStorage: () => undefined,
      readCoreDb: () => ({ dataRoot: fixture.dataRoot }),
      onHealthySync: () => {},
      readSettledPreparedImage: async () => null,
      settlePreparedImage: async () => {},
    });
    const durableProof = await replacementExchange.readStoragePurgeProof(
      timelyPurgeObjId,
      targetId
    );
    expect(durableProof).toEqual({
      kind: 'storage_purge_ack',
      objectId: timelyPurgeObjId,
      attempt: 1,
      storageRef: volTimely.storageRef,
      attachmentGeneration: timelyDeleting.attachmentGeneration,
      physicalEpoch,
      receiptStoreId: STORE_ID,
      observedAt: timelyObservedAt,
    });

    // Fresh Execution module boot recovery settles BOTH Volumes automatically with zero human commands!
    const shutdown = new AbortController();
    const restartedExecution = createExecutionModule(
      {
        dataRoot: fixture.dataRoot,
        mode: 'local',
        admission,
        runtimeConfig: {
          current: () => ({
            version: 1,
            openKitConfig: { security: {} },
            agentManifests: [],
            gatewayConfig: { schemaVersion: 1, enabled: false, logicalModels: [] },
            providerRegistry: new ProviderRegistry([]),
            workspaceConfigs: [],
            userConfigs: [],
          }),
          status: () => ({ state: 'ready', version: 1 }),
        } as unknown as RuntimeConfigManager,
        shutdown: shutdown.signal,
        invoke: async () => ({}),
      } as never,
      {
        nativeStorage: { status: 'present' },
        objectExchange: replacementExchange,
        readCurrentReadiness: () => null,
        renewHostLease: () => {},
      } as unknown as HostsCoreModule,
      {
        dispatcher: {} as never,
        providerCredentialConfigured: () => false,
        observeSupply: async () => ({
          providerCredentialConfigured: () => false,
          subscriptionAccounts: undefined,
        }),
        workerMcpGateway: {
          listServersForWorkspace: async () => [],
        },
      } as unknown as GatewayModule
    );
    try {
      await restartedExecution.recover?.();
      const recoveredExpired = await readWorkerStorageBindingOffMain(
        fixture.dataRoot,
        volExpired.storageRef
      );
      const recoveredTimely = await readWorkerStorageBindingOffMain(
        fixture.dataRoot,
        volTimely.storageRef
      );
      expect(recoveredExpired?.state).toBe('unknown');
      expect(recoveredExpired?.deleteLossReason).toBe('unresolved_cleanup');
      expect(recoveredTimely?.state).toBe('purged');
    } finally {
      shutdown.abort();
      await restartedExecution.stop?.();
    }
  });
});
