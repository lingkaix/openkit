import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { expect } from 'vitest';
import type { Actor } from '../../auth/identity.js';
import { workspaceHistory } from '../../history/work-history.js';
import { createThread } from '../../history/work-history-writes.js';
import { mutateNanoHostRuntimeTargetOffMain } from '../../hosts/nanohost-lifecycle.js';
import type { OperationAdmissionOwner } from '../../operation-admission.js';
import { mutateExecutionSandboxLifecycleOffMain } from '../../runtime/execution-turn-storage-ops.js';
import {
  prepareWorkerStorageContributor,
  type WorkerStorageLayout,
} from '../../runtime/worker-storage-binding-records.js';
import {
  mutateWorkerStorageBindingOffMain,
  readWorkerStorageBindingOffMain,
} from '../../runtime/worker-storage-binding-storage-ops.js';
import { serverStoragePath } from '../fs-layout.js';
import { applyServerOwnerJournal } from '../migrate.js';
import { EMPTY_CLOSED_THREADS, type StorageCaller } from '../storage-caller.js';
import {
  createStorageFixture,
  initializeFixturePolicy,
  type StorageFixture,
} from './storage-fixture.js';

const fixtures: StorageFixture[] = [];

/** Closes every fixture that the last case opened. */
export async function closeWorkerEnvironmentFixtures(): Promise<void> {
  for (const fixture of fixtures.splice(0)) await fixture.close();
}

export const STORE_ID = 'b'.repeat(64);
export const IMAGE_DIGEST = `sha256:${'d'.repeat(64)}`;
export const DEFAULTS_CANONICAL = '{"NODE_ENV":"test"}';
export const DEFAULTS_DIGEST = `sha256:${createHash('sha256').update(DEFAULTS_CANONICAL).digest('hex')}`;
export const SAMPLE_LAYOUT: WorkerStorageLayout = {
  family: 'openkit-worker',
  version: '1',
  uid: 1000,
  gid: 1000,
  workingDirectory: '/workspace',
  platform: { architecture: 'amd64', os: 'linux' },
  targets: [{ target: '/workspace' }],
};

export function setupNanoHostDb(dataRoot: string): void {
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

export async function setupAdminFixture(options?: {
  readonly userKind?: 'server' | 'human' | undefined;
  readonly initializePolicy?: true | undefined;
}) {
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
  const userKind = options?.userKind ?? 'server';
  fixture.core
    .prepare(
      `INSERT INTO users (
         id, display_name, email, email_verified, image,
         created_at, updated_at, kind, last_seen_at, status, disabled_at, personal_workspace_id
       ) VALUES (?, 'Admin', 'admin@example.invalid', 1, NULL, ?, ?, ?, ?, 'active', NULL, ?)`
    )
    .run(adminUserId, nowMs, nowMs, userKind, nowIso, fixture.workspaceId);
  fixture.core
    .prepare(
      `INSERT INTO session (id, user_id, token, expires_at, created_at, updated_at)
       VALUES (?, ?, 'opaque-session-token', ?, ?, ?)`
    )
    .run(sessionId, adminUserId, futureMs, nowMs, nowMs);
  fixture.core
    .prepare(
      `INSERT INTO openkit_access_tokens (
         token_id, token_hash, owner_user_id, scope,
         status, issued_at, expires_at, revoked_at, predecessor_token_id,
         rotated_grace_expires_at, last_used_at, last_used_entry, last_used_source,
         schema_version, issuer_ref_json, principal_ref_json, run_subject_json
       ) VALUES (?, ?, ?, 'server-admin', 'active', ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, 1, NULL, NULL, NULL)`
    )
    .run(tokenId, 'a'.repeat(64), adminUserId, nowIso, futureIso);

  if (options?.initializePolicy) initializeFixturePolicy(fixture);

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
    closed: EMPTY_CLOSED_THREADS,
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

export async function bringHostOnline(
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

export async function seedMaterializedIdleVolume(input: {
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

export function sampleAgentManifestJson(imageRef = 'openkit/codex:latest'): string {
  return JSON.stringify({
    schemaVersion: 1,
    requiredFeatures: [],
    id: 'agent_codex_host',
    displayName: 'Codex Host',
    runtime: {
      kind: 'codex',
      adapter: 'codex',
      version: '0.180.0',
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
