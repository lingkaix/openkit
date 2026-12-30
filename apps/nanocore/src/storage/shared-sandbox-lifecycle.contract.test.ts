// openkit-test-platform: posix
/**
 * Contract witnesses for shared-Sandbox storage, migration 0003,
 * per-Worker slot closeout (F1c), Draining monotonicity & derived cutoff (A-SBX-34..40),
 * durable token fencing (sbx-fence:), in-transaction readsCore sharing checks,
 * backup/restore during Draining, and Issue #1034 concurrent Thread admission.
 *
 * Anchors:
 * - docs/core/sandbox.md (A-SBX-15, A-SBX-18, A-SBX-21, A-SBX-34..40, A-SBX-50)
 * - docs/core/lifecycle-contract.json (S4, S5, S7, S12, J1, J2, participant_contract)
 * - docs/core/retained-format-register.json (0003_multi_harness_sandbox, sbx-drain:, sbx-fence:, sp-j1:, sp-j2:)
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { hashPassword } from 'better-auth/crypto';
import Database from 'better-sqlite3';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { readBetterAuthOffMain, writeBetterAuthOffMain } from '../auth/identity-storage.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import {
  recordUnavailableWorkerFiles,
  type WorkspaceCollectionIdentity,
} from '../files/workspace-snapshot-chain.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn } from '../history/work-history-writes.js';
import { mutateNanoHostRuntimeTargetOffMain } from '../hosts/nanohost-lifecycle.js';
import { OperationError } from '../operation-error-core.js';
import {
  claimWorkerTurnOffMain,
  deriveSandboxDrainCutoffAt,
  listOpenExecutionSandboxesOffMain,
  MAX_SANDBOX_DRAIN_MISSING_DEADLINE_FALLBACK_MS,
  mutateExecutionSandboxLifecycleOffMain,
  parseParticipantCloseIntent,
  parseParticipantDisposeIntent,
  parseSandboxDrainIntent,
  parseSandboxTokenFenceIntent,
  readSandboxTokenFenceOffMain,
  recordSandboxReleaseHandoffOffMain,
} from '../runtime/execution-turn-storage-ops.js';
import { mutateWorkerBackendSessionOffMain } from '../runtime/worker-backend-session-storage-ops.js';
import {
  prepareWorkerStorageContributor,
  type WorkerStorageLayout,
  workerStorageLayoutDigest,
} from '../runtime/worker-storage-binding-records.js';
import {
  mutateWorkerStorageBindingOffMain,
  readWorkerStorageBindingOffMain,
} from '../runtime/worker-storage-binding-storage-ops.js';
import { admitWorkerStorageContributor } from '../runtime/worker-storage-bindings.js';
import {
  flushPendingSandboxDrainAttempt,
  type PendingSandboxDrainState,
} from '../runtime/worker-turn-runner.js';
import {
  copyRoot,
  disposeCores,
  ok,
  runRestoreCommand,
  startCore,
  WEB_ORIGIN,
} from '../test-support/core-process.js';
import { startModelProvider } from '../test-support/model-provider-stub.js';
import { seedWorkers } from '../test-support/outside-host.js';
import { prepareDatabases } from './boot-preparation.js';
import { shutdownAllCoreStorageClients, shutdownCoreStorageClient } from './core-write-entry.js';
import type { StorageWriteTx } from './core-write-operation-table.js';
import { coreDbPath, serverStoragePath } from './fs-layout.js';
import { applyServerOwnerJournal } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';
import { StorageOperationRefusalError } from './storage-operation-refusal.js';
import {
  createStorageFixture,
  type StorageFixture,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';
import { recordNanoHostDatabase } from './user-database.js';

const IMAGE_DIGEST = `sha256:${'a'.repeat(64)}`;
const SCOPE_DIGEST = `sha256:${'b'.repeat(64)}`;
const EXPOSURE_DIGEST_SHARED = `sha256:${'1'.repeat(64)}`;
const EXPOSURE_DIGEST_OTHER = `sha256:${'2'.repeat(64)}`;
const LAUNCH_SPEC_DIGEST = `sha256:${'3'.repeat(64)}`;
const SHARING_GROUP_TOKEN = `sharing-v1:token:${'4'.repeat(64)}`;
const SHARING_GROUP_OTHER = `sharing-v1:token:${'5'.repeat(64)}`;
const RECEIPT_STORE_ID = 'c'.repeat(64);
const PHYSICAL_EPOCH = 'hepoch_00000000-0000-7000-8000-000000000001';
const BASE_TIME = '2026-12-25T10:00:00.000Z';

const BASE_LAYOUT: WorkerStorageLayout = {
  family: null,
  version: null,
  platform: { os: 'linux', architecture: 'x86_64' },
  uid: 1000,
  gid: 1000,
  workingDirectory: '/workspace',
  targets: [{ target: '/workspace' }],
};

const cleanupFns: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupFns.length > 0) {
    await cleanupFns.pop()?.();
  }
  await shutdownAllCoreStorageClients();
});

afterAll(async () => {
  await disposeCores();
});

function attachNanoHost(fixture: StorageFixture): string {
  const nhPath = serverStoragePath(fixture.dataRoot, 'nanohost');
  mkdirSync(dirname(nhPath), { recursive: true });
  const nh = new Database(nhPath);
  try {
    applyServerOwnerJournal(nh, 'nanohost', () => new Database(':memory:'));
    nh.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    nh.close();
  }
  recordNanoHostDatabase(fixture.core);
  return nhPath;
}

function seedActiveUser(
  core: Database.Database,
  userId: string,
  status: 'active' | 'disabled' = 'active'
): void {
  core
    .prepare(
      `INSERT OR REPLACE INTO users (id, display_name, email, status, disabled_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(
      userId,
      `User ${userId}`,
      `${userId}@example.test`,
      status,
      status === 'disabled' ? BASE_TIME : null
    );
}

function seedAccessToken(
  core: Database.Database,
  input: {
    readonly tokenId: string;
    readonly ownerUserId: string;
    readonly scope?: 'workspace' | 'server-admin';
    readonly workspaceIds?: readonly string[];
    readonly status?: 'active' | 'revoked' | 'expired';
    readonly expiresAt?: string;
    readonly revokedAt?: string | null;
  }
): void {
  core
    .prepare(
      `INSERT OR REPLACE INTO openkit_access_tokens (
         token_id, token_hash, owner_user_id, scope,
         status, issued_at, expires_at, revoked_at, schema_version
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`
    )
    .run(
      input.tokenId,
      sha256Hex(`token-secret-${input.tokenId}`),
      input.ownerUserId,
      input.scope ?? 'workspace',
      input.status ?? 'active',
      BASE_TIME,
      input.expiresAt ?? '2099-01-01T00:00:00.000Z',
      input.revokedAt ?? null
    );
  core.prepare('DELETE FROM token_workspaces WHERE token_id = ?').run(input.tokenId);
  const insertBinding = core.prepare(
    'INSERT INTO token_workspaces (token_id, workspace_id) VALUES (?, ?)'
  );
  for (const workspaceId of new Set(input.workspaceIds ?? [])) {
    insertBinding.run(input.tokenId, workspaceId);
  }
}

function seedSession(
  core: Database.Database,
  input: { readonly sessionId: string; readonly userId: string; readonly expiresAtMs?: number }
): void {
  const nowMs = Date.now();
  core
    .prepare(
      `INSERT OR REPLACE INTO session (id, expires_at, token, created_at, updated_at, user_id)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.sessionId,
      input.expiresAtMs ?? nowMs + 86_400_000,
      `sess-tok-${input.sessionId}`,
      nowMs,
      nowMs,
      input.userId
    );
}

async function seedAdmittedAttempt(
  fixture: StorageFixture,
  input: {
    readonly userId: string;
    readonly agentId: string;
    readonly credentialRef?: { readonly kind: 'token' | 'session'; readonly id: string } | null;
    readonly serverAdminTokenId?: string | null;
    readonly deadline?: string;
  }
) {
  const threadId = allocateEntityId('th');
  const turnId = allocateEntityId('tu');
  const attemptId = allocateEntityId('attempt');
  const launchId = allocateEntityId('launch');
  const queueEntryId = `qe_${turnId}`;
  const packageSnapshotId = `aep_${turnId}`;
  const history = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
  await createThread(history, {
    id: threadId,
    owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
    name: `Thread ${threadId}`,
    preview: `Thread ${threadId}`,
    visibility: 'workspace',
    entryPath: 'conversation',
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    status: 'active',
  } as never);
  await createTurn(history, {
    turn: {
      id: turnId,
      owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
      threadId,
      triggerActor: { kind: 'user', id: input.userId },
      error: null,
      agentId: input.agentId,
      agentProfileId: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: `Turn ${turnId}`,
    start: true,
    captureCoverage: { scope: 'server', value: 'off' },
  });
  fixture.core
    .prepare(
      `INSERT INTO scheduler_admission_entries (
         backend_id, input_hash, queue_entry_id, request_id, trigger_actor_json,
         server_admin_token_id, credential_ref_json, workspace_cwd, workspace_roots_json,
         workspace_id, thread_id, turn_id, input_id, input_digest, requested_agent_id,
         enqueued_at, status, schema_version
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'dispatched', 1)`
    )
    .run(
      'nanohost',
      sha256Hex(`input-${turnId}`),
      queueEntryId,
      `req_${turnId}`,
      JSON.stringify({ kind: 'user', id: input.userId }),
      input.serverAdminTokenId ?? null,
      input.credentialRef ? JSON.stringify(input.credentialRef) : null,
      '/workspace',
      JSON.stringify([{ id: 'root', path: '/workspace', access: 'read-write' }]),
      fixture.workspaceId,
      threadId,
      turnId,
      `in_${turnId}`,
      sha256Hex(`digest-${turnId}`),
      input.agentId,
      BASE_TIME
    );
  fixture.core
    .prepare(
      `INSERT INTO scheduler_execution_attempts (
         attempt_id, queue_entry_id, workspace_id, thread_id, turn_id,
         launch_id, input_ref, phase, disposition, deadline, created_at, schema_version
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', 'accepted', ?, ?, 1)`
    )
    .run(
      attemptId,
      queueEntryId,
      fixture.workspaceId,
      threadId,
      turnId,
      launchId,
      packageSnapshotId,
      input.deadline ?? '2099-01-01T00:00:00.000Z',
      BASE_TIME
    );
  return { threadId, turnId, attemptId, launchId, queueEntryId, packageSnapshotId };
}

function writeMinimalWorkspaceReceipt(
  wsDb: Database.Database,
  identity: WorkspaceCollectionIdentity
): void {
  const tx: StorageWriteTx = {
    get: <T>(sql: string, ...params: unknown[]) =>
      wsDb.prepare(sql).get(...params) as T | undefined,
    all: <T>(sql: string, ...params: unknown[]) => wsDb.prepare(sql).all(...params) as T[],
    run: (sql: string, ...params: unknown[]) => {
      const info = wsDb.prepare(sql).run(...params);
      return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
    },
  };
  recordUnavailableWorkerFiles(tx, identity, 'host_could_not_read', BASE_TIME);
}

async function setupOnlineHostAndReadySandbox(
  fixture: StorageFixture,
  input: {
    readonly userId: string;
    readonly creator: Awaited<ReturnType<typeof seedAdmittedAttempt>>;
    readonly maxActiveTurns?: number;
    readonly sandboxCompatibilityKey?: string;
  }
) {
  const targetId = `nh_${allocateEntityId('ws')}`;
  const storageRef = allocateEntityId('wst');
  const sandboxRuntimeId = allocateEntityId('sbxi');
  const sandboxBindingRef = `sbind_${sandboxRuntimeId}`;
  const sandboxIntegrationBindingRef = `sibind_${sandboxRuntimeId}`;
  const createRequestId = `creq_${sandboxRuntimeId}`;
  const compatKey = input.sandboxCompatibilityKey ?? `compat-v2:${'d'.repeat(64)}`;

  await mutateNanoHostRuntimeTargetOffMain(fixture.dataRoot, {
    kind: 'allocate',
    targetId,
    identityId: targetId,
    deploymentId: 'dep_s8',
    observedAt: BASE_TIME,
  });
  await mutateNanoHostRuntimeTargetOffMain(fixture.dataRoot, {
    kind: 'ready',
    targetId,
    identityId: targetId,
    deploymentId: 'dep_s8',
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

  const c1 = prepareWorkerStorageContributor(
    { storageRef, workspaceId: fixture.workspaceId, contributors: [] },
    {
      workspaceId: fixture.workspaceId,
      threadId: input.creator.threadId,
      responsibleUserId: input.userId,
      layout: BASE_LAYOUT,
      purpose: 'work',
    },
    BASE_TIME,
    1
  );
  const reserved = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
    kind: 'create-and-reserve',
    storageRef,
    expectedRevision: 1,
    deploymentId: 'dep_s8',
    runtimeTargetId: targetId,
    workspaceId: fixture.workspaceId,
    layout: BASE_LAYOUT,
    responsibleUserId: input.userId,
    threadId: input.creator.threadId,
    purpose: 'work',
    launchId: input.creator.launchId,
    sandboxBindingRef,
    authorizedContributorRefs: [c1.contributorRef],
    hostStoreId: RECEIPT_STORE_ID,
    sandboxAllocation: {
      sandboxRuntimeId,
      originPhysicalEpoch: PHYSICAL_EPOCH,
      sandboxBindingRef,
      sandboxIntegrationBindingRef,
      sandboxCompatibilityKey: compatKey,
      imageDigest: IMAGE_DIGEST,
      environmentClass: 'default',
      maxOpenSessions: 8,
      maxHarnesses: 4,
      maxActiveTurns: input.maxActiveTurns ?? 2,
      createRequestId,
      allocDeadlineAt: '2099-01-01T00:05:00.000Z',
    },
  });

  await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
    kind: 'activate',
    storageRef,
    expectedRevision: reserved.revision,
    attachmentGeneration: reserved.attachmentGeneration,
    sandboxBindingRef,
    targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
    createOriginPhysicalEpoch: PHYSICAL_EPOCH,
  });

  await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
    kind: 'sandbox-ready',
    sandboxRuntimeId,
    physicalEpoch: PHYSICAL_EPOCH,
    receiptStoreId: RECEIPT_STORE_ID,
    createRequestId,
  });

  const activeStorage = (await readWorkerStorageBindingOffMain(fixture.dataRoot, storageRef))!;
  const creatorSlot = activeStorage.contributors[0]!.workSlotRef;

  return {
    targetId,
    storageRef,
    scopeDigest: activeStorage.scopeDigest,
    sandboxRuntimeId,
    sandboxBindingRef,
    sandboxIntegrationBindingRef,
    createRequestId,
    compatKey,
    attachmentGeneration: activeStorage.attachmentGeneration,
    storageRevision: activeStorage.revision,
    creatorSlot,
  };
}

async function createOwnerAdmittedAttempt(
  fixture: StorageFixture,
  input: {
    readonly userId: string;
    readonly agentId: string;
  }
) {
  const threadId = allocateEntityId('th');
  const turnId = allocateEntityId('tu');
  const attemptId = allocateEntityId('attempt');
  const launchId = allocateEntityId('launch');
  const history = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);
  await createThread(history, {
    id: threadId,
    owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
    name: `Thread ${threadId}`,
    preview: `Thread ${threadId}`,
    visibility: 'workspace',
    entryPath: 'conversation',
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    status: 'active',
  } as never);
  await createTurn(history, {
    turn: {
      id: turnId,
      owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
      threadId,
      triggerActor: { kind: 'user', id: input.userId },
      error: null,
      agentId: input.agentId,
      agentProfileId: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: `Turn ${turnId}`,
    start: true,
    captureCoverage: { scope: 'server', value: 'off' },
  });
  const claimed = await claimWorkerTurnOffMain(fixture.dataRoot, {
    backendId: 'nanohost',
    requestId: `req_${turnId}`,
    workspaceId: fixture.workspaceId,
    threadId,
    turnId,
    inputId: `in_${turnId}`,
    inputDigest: sha256Hex(`digest-${turnId}`),
    triggerActor: { kind: 'user', id: input.userId },
    requestedAgentId: input.agentId,
    workspaceRoots: [],
    credentialRef: null,
    attemptId,
    launchId,
    othersWaiting: 0,
  });
  if (claimed.status !== 'claimed' && claimed.status !== 'already-owned') {
    throw new Error(`Expected admitted Worker Turn claim, got ${claimed.status}`);
  }
  return {
    threadId,
    turnId,
    attemptId,
    launchId,
    queueEntryId: claimed.queueEntryId,
    packageSnapshotId: claimed.packageSnapshotId,
  };
}

describe('shared-Sandbox storage and lifecycle contracts', () => {
  it('upgrades an existing Data Root whose nanohost database stands at 0002 to 0003 while preserving every row (F1a, format seat 2)', async () => {
    const userId = allocateEntityId('usr');
    const workspaceId = allocateEntityId('ws');
    const upgradeRoot = mkdtempSync(join(tmpdir(), 'openkit-s8-upgrade-0002-'));
    cleanupFns.push(() => rmSync(upgradeRoot, { recursive: true, force: true }));

    // Initialize a real v0.2.0 Data Root (Core at current baseline), then replace its nanohost
    // database with a real 0002 database populated before 0003_multi_harness_sandbox existed.
    await prepareDatabases(upgradeRoot, {
      freshInitialization: true,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const nhPath = serverStoragePath(upgradeRoot, 'nanohost');
    rmSync(nhPath, { force: true });
    rmSync(`${nhPath}-wal`, { force: true });
    rmSync(`${nhPath}-shm`, { force: true });
    mkdirSync(dirname(nhPath), { recursive: true });
    const nhDir = fileURLToPath(new URL('../../drizzle/extensions/nanohost/', import.meta.url));
    const journal = JSON.parse(readFileSync(join(nhDir, 'meta', '_journal.json'), 'utf8')) as {
      readonly entries: ReadonlyArray<{
        readonly idx: number;
        readonly when: number;
        readonly tag: string;
      }>;
    };
    const entriesThrough0002 = journal.entries.filter((e) => e.idx <= 2);
    expect(entriesThrough0002.map((e) => e.tag)).toEqual([
      '0000_baseline',
      '0001_drop_participant_launches',
      '0002_storage_on_host',
    ]);

    const nh = new Database(nhPath);
    nh.pragma('journal_mode = WAL');
    nh.pragma('foreign_keys = ON');
    nh.exec(
      `CREATE TABLE "__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)`
    );
    for (const entry of entriesThrough0002) {
      const sql = readFileSync(join(nhDir, `${entry.tag}.sql`), 'utf8');
      nh.exec(sql);
      nh.prepare(`INSERT INTO "__drizzle_migrations" (hash, created_at) VALUES (?, ?)`).run(
        sha256Hex(sql),
        entry.when
      );
    }

    // Populate real rows at 0002 across Sandbox, Harness, handle, participant, and storage tables.
    const targetId = 'nh_upgrade_0002';
    const sandboxId = 'sbx_upgrade_0002';
    const harnessId = 'hinst_upgrade_0002';
    const handleId = 'hnd_upgrade_0002';
    const participantId = 'sp_upgrade_0002';
    const storageRef = 'wstor_upgrade_0002';
    const threadId = allocateEntityId('th');
    const turnId = allocateEntityId('tu');
    const attemptId = allocateEntityId('attempt');
    const launchId = allocateEntityId('launch');
    nh.prepare(
      `INSERT INTO nanohost_runtime_targets (
         target_id, identity_id, deployment_id, connection_generation,
         predecessor_fenced, ready, fresh_empty, physical_epoch,
         receipt_store_id, observed_at, slot_count, lifecycle_state
       ) VALUES (?, ?, 'dep_upg', 1, 1, 1, 1, ?, ?, ?, 2, 'Online')`
    ).run(targetId, targetId, PHYSICAL_EPOCH, RECEIPT_STORE_ID, BASE_TIME);
    nh.prepare(
      `INSERT INTO sandbox_runtime_records (
         sandbox_runtime_id, runtime_target_id, origin_physical_epoch,
         sandbox_binding_ref, sandbox_integration_binding_ref, sandbox_compatibility_key,
         image_digest, environment_class, max_open_sessions, max_harnesses, max_active_turns,
         lifecycle_state, health_state, drain_state, cleanup_state,
         created_at, updated_at, membership_revision
       ) VALUES (?, ?, ?, 'sbind_upg', 'sibind_upg', 'legacy_compat', ?, 'default', 4, 2, 1,
                 'open', 'ready', 'accepting', 'clean', ?, ?, 1)`
    ).run(sandboxId, targetId, PHYSICAL_EPOCH, IMAGE_DIGEST, BASE_TIME, BASE_TIME);
    nh.prepare(
      `INSERT INTO harness_instance_records (
         schema_version, harness_instance_id, sandbox_runtime_id, harness_binding_ref,
         harness_compatibility_key, runtime_family, adapter_id, adapter_version,
         protocol_version, capabilities_json, max_open_sessions, max_active_turns,
         open_session_count, active_turn_count, lifecycle_state, drain_state,
         next_sequence, operation_state, created_at, updated_at
       ) VALUES (1, ?, ?, 'hbind_upg', 'compat_same', 'codex', 'codex', '0.180.0',
                 1, '{}', 2, 1, 1, 1, 'ready', 'accepting', 1, 'idle', ?, ?)`
    ).run(harnessId, sandboxId, BASE_TIME, BASE_TIME);
    nh.prepare(
      `INSERT INTO harness_handles (
         schema_version, harness_handle_id, harness_instance_id, launch_id,
         workspace_id, thread_id, binding_compatibility_key, effective_setup_generation,
         native_handle_state, next_turn_sequence, cleanup_state, created_at, updated_at, image_digest
       ) VALUES (1, ?, ?, ?, ?, ?, 'compat_same', 1, 'pending', 1, 'clean', ?, ?, ?)`
    ).run(handleId, harnessId, launchId, workspaceId, threadId, BASE_TIME, BASE_TIME, IMAGE_DIGEST);
    nh.prepare(
      `INSERT INTO worker_storage_bindings (
         storage_ref, deployment_id, scope_digest, runtime_target_id, workspace_id, layout_digest,
         targets_json, platform_os, platform_architecture, owner_uid, owner_gid,
         working_directory, state, attachment_generation, current_work_slot_ref,
         current_sandbox_binding_ref, revision, created_at, updated_at, schema_version
       ) VALUES (?, 'dep_upg', ?, ?, ?, ?, ?, 'linux', 'x86_64', 1000, 1000, '/workspace',
                 'attached', 1, 'slot_upg', 'sbind_upg', 1, ?, ?, 1)`
    ).run(
      storageRef,
      SCOPE_DIGEST,
      targetId,
      workspaceId,
      workerStorageLayoutDigest(BASE_LAYOUT),
      JSON.stringify(BASE_LAYOUT.targets),
      BASE_TIME,
      BASE_TIME
    );
    nh.prepare(
      `INSERT INTO sandbox_participants (
         workspace_id, db_generation, sandbox_id, sandbox_incarnation, participant_id,
         agent_id, thread_id, turn_id, run_occurrence_id, turn_occupied,
         principal_id, role, sharing_group, exposure_digest, exposure_version,
         physical_group_id, original_launch_ref, launch_spec_digest, original_placement_ref,
         attempt_id, volume_id, volume_generation, storage_ref, attachment_generation,
         work_slot_ref, harness_handle_id, harness_instance_id, state, harness_sequence,
         schema_version
       ) VALUES (?, 1, ?, ?, ?, 'codex', ?, ?, ?, 1, ?, 'worker', 'grp', 'exp', '1',
                 ?, ?, 'spec', 'place', ?, ?, 1, ?, 1, 'slot_upg', ?, ?, 'claimed', 1, 1)`
    ).run(
      workspaceId,
      sandboxId,
      sandboxId,
      participantId,
      threadId,
      turnId,
      attemptId,
      userId,
      storageRef,
      launchId,
      attemptId,
      storageRef,
      storageRef,
      handleId,
      harnessId
    );
    nh.pragma('wal_checkpoint(TRUNCATE)');
    nh.close();
    const coreUpgradeDb = new Database(coreDbPath(upgradeRoot));
    try {
      recordNanoHostDatabase(coreUpgradeDb);
    } finally {
      coreUpgradeDb.close();
    }

    // Boot storage preparation applies 0003 cleanly on the existing 0002 Host database.
    await prepareDatabases(upgradeRoot, {
      freshInitialization: false,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });

    const upgraded = new Database(nhPath, { readonly: true });
    try {
      const indexes = upgraded
        .prepare(
          `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'harness_instance_records'`
        )
        .all() as Array<{ name: string; sql: string | null }>;
      expect(indexes.some((idx) => idx.name === 'harness_instance_records_compatibility_idx')).toBe(
        false
      );
      const newIdx = indexes.find((idx) => idx.name === 'harness_instance_records_sandbox_idx');
      expect(newIdx).toBeDefined();
      expect(newIdx?.sql).not.toMatch(/UNIQUE/iu);
      expect(newIdx?.sql).toContain('sandbox_runtime_id');

      // Every pre-existing 0002 row is preserved intact.
      expect(upgraded.prepare(`SELECT COUNT(*) AS n FROM sandbox_runtime_records`).get()).toEqual({
        n: 1,
      });
      expect(upgraded.prepare(`SELECT COUNT(*) AS n FROM harness_instance_records`).get()).toEqual({
        n: 1,
      });
      expect(upgraded.prepare(`SELECT COUNT(*) AS n FROM harness_handles`).get()).toEqual({ n: 1 });
      expect(upgraded.prepare(`SELECT COUNT(*) AS n FROM sandbox_participants`).get()).toEqual({
        n: 1,
      });
      expect(upgraded.prepare(`SELECT COUNT(*) AS n FROM worker_storage_bindings`).get()).toEqual({
        n: 1,
      });
    } finally {
      upgraded.close();
    }
  });

  it('allows two Harnesses of the same compatibility kind in one Sandbox, refuses conflicting duplicate Harness IDs, and collects a later Worker from its own slot after the creator ends first (F1a, F1c, A-SBX-15, A-SBX-21)', async () => {
    const userId = allocateEntityId('usr');
    const fixture = createStorageFixture([userId]);
    cleanupFns.push(() => fixture.close());
    const nhPath = attachNanoHost(fixture);
    seedActiveUser(fixture.core, userId);
    const tokenId = allocateEntityId('tok');
    seedAccessToken(fixture.core, {
      tokenId,
      ownerUserId: userId,
      workspaceIds: [fixture.workspaceId],
    });

    const workerA = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex-a',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const workerB = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex-b',
      credentialRef: { kind: 'token', id: tokenId },
    });

    const sbx = await setupOnlineHostAndReadySandbox(fixture, {
      userId,
      creator: workerA,
      maxActiveTurns: 2,
    });

    // Creator A joins first (S4: Ready -> InUse).
    await mutateWorkerBackendSessionOffMain(fixture.dataRoot, {
      kind: 'materializing',
      attemptId: workerA.attemptId,
      identity: {
        launchId: workerA.launchId,
        backendKind: 'openshell',
        backendSessionId: sbx.sandboxRuntimeId,
        deploymentId: 'dep_s8',
        packageSnapshotId: workerA.packageSnapshotId,
        runtimeTargetId: sbx.targetId,
        stagingDirectoryRef: `server/runtime/worker-backend-sessions/${workerA.packageSnapshotId}`,
        transientProviderInstanceId: null,
      },
      backendVersion: '1.0.0',
      backendLineage: { kind: 'reference', imageRef: `fixture@${IMAGE_DIGEST}` },
      lineage: {
        workspaceId: fixture.workspaceId,
        threadId: workerA.threadId,
        turnId: workerA.turnId,
      },
      sandboxBindingRef: sbx.sandboxBindingRef,
      observedAt: BASE_TIME,
    });
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerA.threadId,
      turnId: workerA.turnId,
      attemptId: workerA.attemptId,
      launchId: workerA.launchId,
      agentId: 'codex-a',
      principalId: userId,
      adapterId: 'codex',
      adapterVersion: '0.180.0',
      runtimeFamily: 'codex',
      imageDigest: IMAGE_DIGEST,
      storageRef: sbx.storageRef,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlotRef: sbx.creatorSlot,
      harnessInstanceId: 'hinst_codex_1',
      harnessHandleId: 'hnd_codex_1',
      participantId: 'sp_a',
      sharing: {
        expectedMembershipRevision: 1,
        expectedCompatibilityKey: sbx.compatKey,
        sharingGroup: SHARING_GROUP_TOKEN,
        exposureDigest: EXPOSURE_DIGEST_SHARED,
        exposureVersion: '2',
        launchSpecDigest: LAUNCH_SPEC_DIGEST,
      },
    });

    // Worker B joins as contributor on the same Volume (reservation_launch_id IS NULL) with its OWN slot!
    const storageBeforeB = (await readWorkerStorageBindingOffMain(
      fixture.dataRoot,
      sbx.storageRef
    ))!;
    const contributorInput = {
      workspaceId: fixture.workspaceId,
      layout: BASE_LAYOUT,
      responsibleUserId: userId,
      threadId: workerB.threadId,
      purpose: 'work' as const,
    };
    const preparedB = prepareWorkerStorageContributor(
      storageBeforeB,
      contributorInput,
      BASE_TIME,
      storageBeforeB.attachmentGeneration
    );
    const updatedStorage = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'admit-contributor',
      storageRef: sbx.storageRef,
      expectedRevision: storageBeforeB.revision,
      ...contributorInput,
      authorizedContributorRefs: [
        ...storageBeforeB.contributors.map((c) => c.contributorRef),
        preparedB.contributorRef,
      ],
    });
    const slotB = updatedStorage.contributors.find(
      (c) => c.threadId === workerB.threadId
    )!.workSlotRef;
    expect(slotB).not.toBe(sbx.creatorSlot);

    await mutateWorkerBackendSessionOffMain(fixture.dataRoot, {
      kind: 'materializing',
      attemptId: workerB.attemptId,
      identity: {
        launchId: workerB.launchId,
        backendKind: 'openshell',
        backendSessionId: sbx.sandboxRuntimeId,
        deploymentId: 'dep_s8',
        packageSnapshotId: workerB.packageSnapshotId,
        runtimeTargetId: sbx.targetId,
        stagingDirectoryRef: `server/runtime/worker-backend-sessions/${workerB.packageSnapshotId}`,
        transientProviderInstanceId: null,
      },
      backendVersion: '1.0.0',
      backendLineage: { kind: 'reference', imageRef: `fixture@${IMAGE_DIGEST}` },
      lineage: {
        workspaceId: fixture.workspaceId,
        threadId: workerB.threadId,
        turnId: workerB.turnId,
      },
      sandboxBindingRef: sbx.sandboxBindingRef,
      observedAt: BASE_TIME,
    });

    const [afterJoinA] = await listOpenExecutionSandboxesOffMain(fixture.dataRoot);
    const revAfterA = afterJoinA!.membershipRevision;

    // Conflicting duplicate harness_instance_id (same id, different adapter) fails closed instead of INSERT OR IGNORE!
    await expect(
      mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'join-participant',
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        sandboxBindingRef: sbx.sandboxBindingRef,
        workspaceId: fixture.workspaceId,
        threadId: workerB.threadId,
        turnId: workerB.turnId,
        attemptId: workerB.attemptId,
        launchId: workerB.launchId,
        agentId: 'codex-b',
        principalId: userId,
        adapterId: 'pi',
        adapterVersion: '1.11.0',
        runtimeFamily: 'pi',
        imageDigest: IMAGE_DIGEST,
        storageRef: sbx.storageRef,
        attachmentGeneration: sbx.attachmentGeneration,
        workSlotRef: slotB,
        harnessInstanceId: 'hinst_codex_1',
        harnessHandleId: 'hnd_codex_2',
        participantId: 'sp_b',
        sharing: {
          expectedMembershipRevision: revAfterA,
          expectedCompatibilityKey: sbx.compatKey,
          sharingGroup: SHARING_GROUP_TOKEN,
          exposureDigest: EXPOSURE_DIGEST_SHARED,
          exposureVersion: '2',
          launchSpecDigest: LAUNCH_SPEC_DIGEST,
        },
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });

    // Worker B joins with a second Harness instance of the EXACT SAME compatibility kind ('codex' 0.180.0)!
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerB.threadId,
      turnId: workerB.turnId,
      attemptId: workerB.attemptId,
      launchId: workerB.launchId,
      agentId: 'codex-b',
      principalId: userId,
      adapterId: 'codex',
      adapterVersion: '0.180.0',
      runtimeFamily: 'codex',
      imageDigest: IMAGE_DIGEST,
      storageRef: sbx.storageRef,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlotRef: slotB,
      harnessInstanceId: 'hinst_codex_2',
      harnessHandleId: 'hnd_codex_2',
      participantId: 'sp_b',
      sharing: {
        expectedMembershipRevision: revAfterA,
        expectedCompatibilityKey: sbx.compatKey,
        sharingGroup: SHARING_GROUP_TOKEN,
        exposureDigest: EXPOSURE_DIGEST_SHARED,
        exposureVersion: '2' as const,
        launchSpecDigest: LAUNCH_SPEC_DIGEST,
      },
    });

    // Verify both Harness rows and both handles exist in nanohost.sqlite.
    const nhRead = new Database(nhPath, { readonly: true });
    expect(
      nhRead
        .prepare(`SELECT COUNT(*) AS n FROM harness_instance_records WHERE sandbox_runtime_id = ?`)
        .get(sbx.sandboxRuntimeId)
    ).toEqual({ n: 2 });
    expect(nhRead.prepare(`SELECT COUNT(*) AS n FROM harness_handles`).get()).toEqual({ n: 2 });
    nhRead.close();

    // Creator A ends FIRST: J1 -> collection & handoff for creatorSlot -> J2 (member-stopped).
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'close-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      participantId: 'sp_a',
      closeRef: 'close_a',
      closeDeadlineAt: '2099-01-01T00:10:00.000Z',
    });
    const colA = allocateEntityId('col');
    writeMinimalWorkspaceReceipt(fixture.workspace, {
      workspaceId: fixture.workspaceId,
      storageRef: sbx.storageRef,
      scopeDigest: sbx.scopeDigest,
      attachmentGeneration: sbx.attachmentGeneration,
      sandboxId: sbx.sandboxRuntimeId,
      workSlot: sbx.creatorSlot,
      collectionId: colA,
      threadId: workerA.threadId,
      turnId: workerA.turnId,
      launchId: workerA.launchId,
      packageSnapshotId: workerA.packageSnapshotId,
    });
    await recordSandboxReleaseHandoffOffMain(fixture.dataRoot, {
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerA.threadId,
      turnId: workerA.turnId,
      attemptId: workerA.attemptId,
      launchId: workerA.launchId,
      packageSnapshotId: workerA.packageSnapshotId,
      storageRef: sbx.storageRef,
      scopeDigest: sbx.scopeDigest,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlot: sbx.creatorSlot,
      collectionId: colA,
    });
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'dispose-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      participantId: 'sp_a',
      closeRef: 'close_a',
      proof: {
        kind: 'member-stopped',
        physicalEpoch: PHYSICAL_EPOCH,
        receiptStoreId: RECEIPT_STORE_ID,
      },
    });

    // Sandbox stays open (InUse) with B still Claimed, Volume still attached, historicalLaunchIds includes A,
    // and listOpenExecutionSandboxesOffMain reads sp-j1: closeDeadlineAt via parseParticipantCloseIntent!
    const [afterA] = await listOpenExecutionSandboxesOffMain(fixture.dataRoot);
    expect(afterA?.lifecycleState).toBe('open');
    expect(afterA?.recoveryRequired).toBe(false);
    expect(afterA?.activeParticipantCount).toBe(1);
    expect(afterA?.participants.find((p) => p.participantId === 'sp_a')?.closeDeadlineAt).toBe(
      '2099-01-01T00:10:00.000Z'
    );
    expect(afterA?.historicalLaunchIds).toEqual(
      expect.arrayContaining([workerA.launchId, workerB.launchId])
    );
    expect((await readWorkerStorageBindingOffMain(fixture.dataRoot, sbx.storageRef))?.state).toBe(
      'attached'
    );

    // Later Worker B closes: handoff against creator's slot MUST BE REFUSED (F1c); handoff against slotB succeeds!
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'close-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      participantId: 'sp_b',
      closeRef: 'close_b',
      closeDeadlineAt: '2099-01-01T00:15:00.000Z',
    });
    const wrongColB = allocateEntityId('col');
    writeMinimalWorkspaceReceipt(fixture.workspace, {
      workspaceId: fixture.workspaceId,
      storageRef: sbx.storageRef,
      scopeDigest: sbx.scopeDigest,
      attachmentGeneration: sbx.attachmentGeneration,
      sandboxId: sbx.sandboxRuntimeId,
      workSlot: sbx.creatorSlot,
      collectionId: wrongColB,
      threadId: workerB.threadId,
      turnId: workerB.turnId,
      launchId: workerB.launchId,
      packageSnapshotId: workerB.packageSnapshotId,
    });
    await recordSandboxReleaseHandoffOffMain(fixture.dataRoot, {
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerB.threadId,
      turnId: workerB.turnId,
      attemptId: workerB.attemptId,
      launchId: workerB.launchId,
      packageSnapshotId: workerB.packageSnapshotId,
      storageRef: sbx.storageRef,
      scopeDigest: sbx.scopeDigest,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlot: sbx.creatorSlot,
      collectionId: wrongColB,
    });
    await expect(
      mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'dispose-participant',
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        participantId: 'sp_b',
        closeRef: 'close_b',
        proof: {
          kind: 'member-stopped',
          physicalEpoch: PHYSICAL_EPOCH,
          receiptStoreId: RECEIPT_STORE_ID,
        },
        lastMemberStop: {
          stopRequestId: 'stop_after_b',
          stopDeadlineAt: '2099-01-01T00:20:00.000Z',
        },
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });

    // Replace wrong handoff with B's true slot handoff -> J2 + S7 commits cleanly!
    fixture.core
      .prepare(`DELETE FROM server_settings WHERE key LIKE ?`)
      .run(`%${workerB.attemptId}%`);
    const trueColB = allocateEntityId('col');
    writeMinimalWorkspaceReceipt(fixture.workspace, {
      workspaceId: fixture.workspaceId,
      storageRef: sbx.storageRef,
      scopeDigest: sbx.scopeDigest,
      attachmentGeneration: sbx.attachmentGeneration,
      sandboxId: sbx.sandboxRuntimeId,
      workSlot: slotB,
      collectionId: trueColB,
      threadId: workerB.threadId,
      turnId: workerB.turnId,
      launchId: workerB.launchId,
      packageSnapshotId: workerB.packageSnapshotId,
    });
    await recordSandboxReleaseHandoffOffMain(fixture.dataRoot, {
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerB.threadId,
      turnId: workerB.turnId,
      attemptId: workerB.attemptId,
      launchId: workerB.launchId,
      packageSnapshotId: workerB.packageSnapshotId,
      storageRef: sbx.storageRef,
      scopeDigest: sbx.scopeDigest,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlot: slotB,
      collectionId: trueColB,
    });
    const afterB = await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'dispose-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      participantId: 'sp_b',
      closeRef: 'close_b',
      proof: {
        kind: 'member-stopped',
        physicalEpoch: PHYSICAL_EPOCH,
        receiptStoreId: RECEIPT_STORE_ID,
      },
      lastMemberStop: {
        stopRequestId: 'stop_after_b',
        stopDeadlineAt: '2099-01-01T00:20:00.000Z',
      },
    });
    expect(afterB.lifecycleState).toBe('closing');

    // Exact stop proof completes S12 + V2 (Volume returns to idle).
    fixture.core
      .prepare(
        `INSERT INTO host_desired_objects (
           target_id, object_id, kind, want, spec_json, spec_digest,
           desired_revision, ever_contacted, origin_epoch_id, last_status_json,
           created_at, updated_at, schema_version
         ) VALUES (?, ?, 'sandbox', 'absent', ?, ?, 2, 1, ?, ?, ?, ?, 1)`
      )
      .run(
        sbx.targetId,
        sbx.sandboxRuntimeId,
        JSON.stringify({
          incarnationId: sbx.sandboxRuntimeId,
          sandboxId: sbx.sandboxRuntimeId,
          createRequestId: sbx.createRequestId,
          deleteRequestId: 'stop_after_b',
        }),
        `sha256:${'e'.repeat(64)}`,
        PHYSICAL_EPOCH,
        JSON.stringify({
          id: sbx.sandboxRuntimeId,
          kind: 'sandbox',
          phase: 'absent',
          proof: {
            kind: 'exact_stop',
            incarnationId: sbx.sandboxRuntimeId,
            sandboxId: sbx.sandboxRuntimeId,
            originPhysicalEpoch: PHYSICAL_EPOCH,
            observingPhysicalEpoch: PHYSICAL_EPOCH,
            writerObservation: {},
          },
        }),
        BASE_TIME,
        BASE_TIME
      );
    const stopped = await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'complete-stop',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      physicalEpoch: PHYSICAL_EPOCH,
      receiptStoreId: RECEIPT_STORE_ID,
      stopProof: { kind: 'exact-stop', stopRequestId: 'stop_after_b' },
    });
    // [C-S12]
    expect(stopped.lifecycleState).toBe('stopped');
    expect((await readWorkerStorageBindingOffMain(fixture.dataRoot, sbx.storageRef))?.state).toBe(
      'idle'
    );

    // Every sp-j1: and sp-j2: commit uses closed schemaVersion 1.
    const nhIntents = new Database(nhPath, { readonly: true });
    try {
      const spRows = nhIntents
        .prepare(
          `SELECT original_key AS key, intent_json AS json
           FROM lifecycle_original_commits
           WHERE original_key LIKE 'sp-j1:%' OR original_key LIKE 'sp-j2:%'`
        )
        .all() as Array<{ key: string; json: string }>;
      expect(spRows.length).toBeGreaterThanOrEqual(4);
      for (const row of spRows) {
        if (row.key.startsWith('sp-j1:')) {
          const decoded = parseParticipantCloseIntent(row.json);
          expect(decoded.kind).toBe('v1');
        } else {
          const decoded = parseParticipantDisposeIntent(row.json);
          expect(decoded.kind).toBe('v1');
        }
      }
    } finally {
      nhIntents.close();
    }
  });

  it('never assigns a neighbour slot to a creator or Worker without a participant row across all readers', async () => {
    const userId = allocateEntityId('usr');
    const fixture = createStorageFixture([userId]);
    cleanupFns.push(() => fixture.close());
    attachNanoHost(fixture);
    seedActiveUser(fixture.core, userId);
    const tokenId = allocateEntityId('tok');
    seedAccessToken(fixture.core, {
      tokenId,
      ownerUserId: userId,
      workspaceIds: [fixture.workspaceId],
    });

    const creator = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex-creator',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const neighbour = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'pi-neighbour',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const orphan = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'pi-orphan',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const sbx = await setupOnlineHostAndReadySandbox(fixture, {
      userId,
      creator,
      maxActiveTurns: 3,
    });

    // Creator has a backend session (`materializing`) and NO participant row yet.
    await mutateWorkerBackendSessionOffMain(fixture.dataRoot, {
      kind: 'materializing',
      attemptId: creator.attemptId,
      identity: {
        launchId: creator.launchId,
        backendKind: 'openshell',
        backendSessionId: sbx.sandboxRuntimeId,
        deploymentId: 'dep_s8',
        packageSnapshotId: creator.packageSnapshotId,
        runtimeTargetId: sbx.targetId,
        stagingDirectoryRef: `server/runtime/worker-backend-sessions/${creator.packageSnapshotId}`,
        transientProviderInstanceId: null,
      },
      backendVersion: '1.0.0',
      backendLineage: { kind: 'reference', imageRef: `fixture@${IMAGE_DIGEST}` },
      lineage: {
        workspaceId: fixture.workspaceId,
        threadId: creator.threadId,
        turnId: creator.turnId,
      },
      sandboxBindingRef: sbx.sandboxBindingRef,
      observedAt: BASE_TIME,
    });

    // Neighbour admits its own distinct contributor slot and joins as a participant.
    const storageBeforeN = (await readWorkerStorageBindingOffMain(
      fixture.dataRoot,
      sbx.storageRef
    ))!;
    const preparedN = prepareWorkerStorageContributor(
      storageBeforeN,
      {
        workspaceId: fixture.workspaceId,
        layout: BASE_LAYOUT,
        responsibleUserId: userId,
        threadId: neighbour.threadId,
        purpose: 'work',
      },
      BASE_TIME,
      storageBeforeN.attachmentGeneration
    );
    const updatedStorage = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'admit-contributor',
      storageRef: sbx.storageRef,
      expectedRevision: storageBeforeN.revision,
      workspaceId: fixture.workspaceId,
      layout: BASE_LAYOUT,
      responsibleUserId: userId,
      threadId: neighbour.threadId,
      purpose: 'work',
      authorizedContributorRefs: [
        ...storageBeforeN.contributors.map((c) => c.contributorRef),
        preparedN.contributorRef,
      ],
    });
    const neighbourSlot = updatedStorage.contributors.find(
      (c) => c.threadId === neighbour.threadId
    )!.workSlotRef;
    expect(neighbourSlot).not.toBe(sbx.creatorSlot);

    await mutateWorkerBackendSessionOffMain(fixture.dataRoot, {
      kind: 'materializing',
      attemptId: neighbour.attemptId,
      identity: {
        launchId: neighbour.launchId,
        backendKind: 'openshell',
        backendSessionId: sbx.sandboxRuntimeId,
        deploymentId: 'dep_s8',
        packageSnapshotId: neighbour.packageSnapshotId,
        runtimeTargetId: sbx.targetId,
        stagingDirectoryRef: `server/runtime/worker-backend-sessions/${neighbour.packageSnapshotId}`,
        transientProviderInstanceId: null,
      },
      backendVersion: '1.0.0',
      backendLineage: { kind: 'reference', imageRef: `fixture@${IMAGE_DIGEST}` },
      lineage: {
        workspaceId: fixture.workspaceId,
        threadId: neighbour.threadId,
        turnId: neighbour.turnId,
      },
      sandboxBindingRef: sbx.sandboxBindingRef,
      observedAt: BASE_TIME,
    });
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: neighbour.threadId,
      turnId: neighbour.turnId,
      attemptId: neighbour.attemptId,
      launchId: neighbour.launchId,
      agentId: 'pi-neighbour',
      principalId: userId,
      adapterId: 'pi',
      adapterVersion: '1.11.0',
      runtimeFamily: 'pi',
      imageDigest: IMAGE_DIGEST,
      storageRef: sbx.storageRef,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlotRef: neighbourSlot,
      harnessInstanceId: 'h_neighbour',
      harnessHandleId: 'hnd_neighbour',
      participantId: 'sp_neighbour',
      sharing: {
        expectedMembershipRevision: 1,
        expectedCompatibilityKey: sbx.compatKey,
        sharingGroup: SHARING_GROUP_TOKEN,
        exposureDigest: EXPOSURE_DIGEST_SHARED,
        exposureVersion: '2',
        launchSpecDigest: LAUNCH_SPEC_DIGEST,
      },
    });

    // Orphan backend session has NEITHER a participant row NOR a contributor row.
    await mutateWorkerBackendSessionOffMain(fixture.dataRoot, {
      kind: 'materializing',
      attemptId: orphan.attemptId,
      identity: {
        launchId: orphan.launchId,
        backendKind: 'openshell',
        backendSessionId: sbx.sandboxRuntimeId,
        deploymentId: 'dep_s8',
        packageSnapshotId: orphan.packageSnapshotId,
        runtimeTargetId: sbx.targetId,
        stagingDirectoryRef: `server/runtime/worker-backend-sessions/${orphan.packageSnapshotId}`,
        transientProviderInstanceId: null,
      },
      backendVersion: '1.0.0',
      backendLineage: { kind: 'reference', imageRef: `fixture@${IMAGE_DIGEST}` },
      lineage: {
        workspaceId: fixture.workspaceId,
        threadId: orphan.threadId,
        turnId: orphan.turnId,
      },
      sandboxBindingRef: sbx.sandboxBindingRef,
      observedAt: BASE_TIME,
    });

    const [listed] = await listOpenExecutionSandboxesOffMain(fixture.dataRoot);
    expect(listed?.workSlotRef).toBe(sbx.creatorSlot);
    const creatorMember = listed?.members.find((m) => m.attemptId === creator.attemptId);
    const neighbourMember = listed?.members.find((m) => m.attemptId === neighbour.attemptId);
    const orphanMember = listed?.members.find((m) => m.attemptId === orphan.attemptId);
    expect(creatorMember?.workSlotRef).toBe(sbx.creatorSlot);
    expect(neighbourMember?.workSlotRef).toBe(neighbourSlot);
    expect(orphanMember?.workSlotRef).toBeNull();

    // Whole-stop verification must NEVER substitute the creator's slot for an accepted member
    // whose own slot is missing (A-SBX-15, A-SBX-32).
    const stopReqId = 'stop_orphan_missing_slot';
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'begin-stop',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      stopRequestId: stopReqId,
      stopDeadlineAt: '2099-01-01T00:30:00.000Z',
    });
    for (const [member, slotRef] of [
      [creator, sbx.creatorSlot],
      [neighbour, neighbourSlot],
      [orphan, sbx.creatorSlot],
    ] as const) {
      const colId = allocateEntityId('col');
      writeMinimalWorkspaceReceipt(fixture.workspace, {
        workspaceId: fixture.workspaceId,
        storageRef: sbx.storageRef,
        scopeDigest: sbx.scopeDigest,
        attachmentGeneration: sbx.attachmentGeneration,
        sandboxId: sbx.sandboxRuntimeId,
        workSlot: slotRef,
        collectionId: colId,
        threadId: member.threadId,
        turnId: member.turnId,
        launchId: member.launchId,
        packageSnapshotId: member.packageSnapshotId,
      });
      await recordSandboxReleaseHandoffOffMain(fixture.dataRoot, {
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        sandboxBindingRef: sbx.sandboxBindingRef,
        workspaceId: fixture.workspaceId,
        threadId: member.threadId,
        turnId: member.turnId,
        attemptId: member.attemptId,
        launchId: member.launchId,
        packageSnapshotId: member.packageSnapshotId,
        storageRef: sbx.storageRef,
        scopeDigest: sbx.scopeDigest,
        attachmentGeneration: sbx.attachmentGeneration,
        workSlot: slotRef,
        collectionId: colId,
      });
    }
    fixture.core
      .prepare(
        `INSERT INTO host_desired_objects (
           target_id, object_id, kind, want, spec_json, spec_digest,
           desired_revision, ever_contacted, origin_epoch_id, last_status_json,
           created_at, updated_at, schema_version
         ) VALUES (?, ?, 'sandbox', 'absent', ?, ?, 2, 1, ?, ?, ?, ?, 1)`
      )
      .run(
        sbx.targetId,
        sbx.sandboxRuntimeId,
        JSON.stringify({
          incarnationId: sbx.sandboxRuntimeId,
          sandboxId: sbx.sandboxRuntimeId,
          createRequestId: sbx.createRequestId,
          deleteRequestId: stopReqId,
        }),
        `sha256:${'e'.repeat(64)}`,
        PHYSICAL_EPOCH,
        JSON.stringify({
          id: sbx.sandboxRuntimeId,
          kind: 'sandbox',
          phase: 'absent',
          proof: {
            kind: 'exact_stop',
            incarnationId: sbx.sandboxRuntimeId,
            sandboxId: sbx.sandboxRuntimeId,
            originPhysicalEpoch: PHYSICAL_EPOCH,
            observingPhysicalEpoch: PHYSICAL_EPOCH,
            writerObservation: {},
          },
        }),
        BASE_TIME,
        BASE_TIME
      );
    await expect(
      mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'complete-stop',
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        physicalEpoch: PHYSICAL_EPOCH,
        receiptStoreId: RECEIPT_STORE_ID,
        stopProof: { kind: 'exact-stop', stopRequestId: stopReqId },
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });
    const [stillHeld] = await listOpenExecutionSandboxesOffMain(fixture.dataRoot);
    expect(stillHeld?.sandboxRuntimeId).toBe(sbx.sandboxRuntimeId);
    expect(stillHeld?.lifecycleState).toBe('closing');

    // Positive control: a sole creator on an older Sandbox without a participant row still finishes
    // complete-stop cleanly using its own contributor reservation slot.
    const soleCreator = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex-sole',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const soleSbx = await setupOnlineHostAndReadySandbox(fixture, {
      userId,
      creator: soleCreator,
      maxActiveTurns: 1,
    });
    await mutateWorkerBackendSessionOffMain(fixture.dataRoot, {
      kind: 'materializing',
      attemptId: soleCreator.attemptId,
      identity: {
        launchId: soleCreator.launchId,
        backendKind: 'openshell',
        backendSessionId: soleSbx.sandboxRuntimeId,
        deploymentId: 'dep_s8',
        packageSnapshotId: soleCreator.packageSnapshotId,
        runtimeTargetId: soleSbx.targetId,
        stagingDirectoryRef: `server/runtime/worker-backend-sessions/${soleCreator.packageSnapshotId}`,
        transientProviderInstanceId: null,
      },
      backendVersion: '1.0.0',
      backendLineage: { kind: 'reference', imageRef: `fixture@${IMAGE_DIGEST}` },
      lineage: {
        workspaceId: fixture.workspaceId,
        threadId: soleCreator.threadId,
        turnId: soleCreator.turnId,
      },
      sandboxBindingRef: soleSbx.sandboxBindingRef,
      observedAt: BASE_TIME,
    });
    const soleStopReqId = 'stop_sole_creator_without_participant';
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'begin-stop',
      sandboxRuntimeId: soleSbx.sandboxRuntimeId,
      stopRequestId: soleStopReqId,
      stopDeadlineAt: '2099-01-01T00:35:00.000Z',
    });
    const soleColId = allocateEntityId('col');
    writeMinimalWorkspaceReceipt(fixture.workspace, {
      workspaceId: fixture.workspaceId,
      storageRef: soleSbx.storageRef,
      scopeDigest: soleSbx.scopeDigest,
      attachmentGeneration: soleSbx.attachmentGeneration,
      sandboxId: soleSbx.sandboxRuntimeId,
      workSlot: soleSbx.creatorSlot,
      collectionId: soleColId,
      threadId: soleCreator.threadId,
      turnId: soleCreator.turnId,
      launchId: soleCreator.launchId,
      packageSnapshotId: soleCreator.packageSnapshotId,
    });
    await recordSandboxReleaseHandoffOffMain(fixture.dataRoot, {
      sandboxRuntimeId: soleSbx.sandboxRuntimeId,
      sandboxBindingRef: soleSbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: soleCreator.threadId,
      turnId: soleCreator.turnId,
      attemptId: soleCreator.attemptId,
      launchId: soleCreator.launchId,
      packageSnapshotId: soleCreator.packageSnapshotId,
      storageRef: soleSbx.storageRef,
      scopeDigest: soleSbx.scopeDigest,
      attachmentGeneration: soleSbx.attachmentGeneration,
      workSlot: soleSbx.creatorSlot,
      collectionId: soleColId,
    });
    fixture.core
      .prepare(
        `INSERT INTO host_desired_objects (
           target_id, object_id, kind, want, spec_json, spec_digest,
           desired_revision, ever_contacted, origin_epoch_id, last_status_json,
           created_at, updated_at, schema_version
         ) VALUES (?, ?, 'sandbox', 'absent', ?, ?, 2, 1, ?, ?, ?, ?, 1)`
      )
      .run(
        soleSbx.targetId,
        soleSbx.sandboxRuntimeId,
        JSON.stringify({
          incarnationId: soleSbx.sandboxRuntimeId,
          sandboxId: soleSbx.sandboxRuntimeId,
          createRequestId: soleSbx.createRequestId,
          deleteRequestId: soleStopReqId,
        }),
        `sha256:${'e'.repeat(64)}`,
        PHYSICAL_EPOCH,
        JSON.stringify({
          id: soleSbx.sandboxRuntimeId,
          kind: 'sandbox',
          phase: 'absent',
          proof: {
            kind: 'exact_stop',
            incarnationId: soleSbx.sandboxRuntimeId,
            sandboxId: soleSbx.sandboxRuntimeId,
            originPhysicalEpoch: PHYSICAL_EPOCH,
            observingPhysicalEpoch: PHYSICAL_EPOCH,
            writerObservation: {},
          },
        }),
        BASE_TIME,
        BASE_TIME
      );
    const soleStopped = await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'complete-stop',
      sandboxRuntimeId: soleSbx.sandboxRuntimeId,
      physicalEpoch: PHYSICAL_EPOCH,
      receiptStoreId: RECEIPT_STORE_ID,
      stopProof: { kind: 'exact-stop', stopRequestId: soleStopReqId },
    });
    expect(soleStopped.lifecycleState).toBe('stopped');
    expect(
      (await readWorkerStorageBindingOffMain(fixture.dataRoot, soleSbx.storageRef))?.state
    ).toBe('idle');
  });

  it('requires individual participant disposal to match the recorded close reference while keeping whole-stop disposal separate', async () => {
    const userId = allocateEntityId('usr');
    const fixture = createStorageFixture([userId]);
    cleanupFns.push(() => fixture.close());
    const nhPath = attachNanoHost(fixture);
    seedActiveUser(fixture.core, userId);
    const tokenId = allocateEntityId('tok');
    seedAccessToken(fixture.core, {
      tokenId,
      ownerUserId: userId,
      workspaceIds: [fixture.workspaceId],
    });

    const workerA = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex-a',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const workerB = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'pi-b',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const workerC = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex-c',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const workerD = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'pi-d',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const sbx = await setupOnlineHostAndReadySandbox(fixture, {
      userId,
      creator: workerA,
      maxActiveTurns: 4,
    });

    const admitSlot = async (threadId: string): Promise<string> => {
      const storage = (await readWorkerStorageBindingOffMain(fixture.dataRoot, sbx.storageRef))!;
      const prepared = prepareWorkerStorageContributor(
        storage,
        {
          workspaceId: fixture.workspaceId,
          layout: BASE_LAYOUT,
          responsibleUserId: userId,
          threadId,
          purpose: 'work',
        },
        BASE_TIME,
        storage.attachmentGeneration
      );
      const updated = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
        kind: 'admit-contributor',
        storageRef: sbx.storageRef,
        expectedRevision: storage.revision,
        workspaceId: fixture.workspaceId,
        layout: BASE_LAYOUT,
        responsibleUserId: userId,
        threadId,
        purpose: 'work',
        authorizedContributorRefs: [
          ...storage.contributors.map((c) => c.contributorRef),
          prepared.contributorRef,
        ],
      });
      return updated.contributors.find((c) => c.threadId === threadId)!.workSlotRef;
    };

    const slotB = await admitSlot(workerB.threadId);
    const slotC = await admitSlot(workerC.threadId);
    const slotD = await admitSlot(workerD.threadId);

    for (const [worker, agentId, adapter, participantId, hinst, hnd, slotRef, expectedRev] of [
      [workerA, 'codex-a', 'codex', 'sp_a', 'hinst_a', 'hnd_a', sbx.creatorSlot, 1],
      [workerB, 'pi-b', 'pi', 'sp_b', 'hinst_b', 'hnd_b', slotB, 2],
      [workerC, 'codex-c', 'codex', 'sp_c', 'hinst_c', 'hnd_c', slotC, 3],
      [workerD, 'pi-d', 'pi', 'sp_d', 'hinst_d', 'hnd_d', slotD, 4],
    ] as const) {
      await mutateWorkerBackendSessionOffMain(fixture.dataRoot, {
        kind: 'materializing',
        attemptId: worker.attemptId,
        identity: {
          launchId: worker.launchId,
          backendKind: 'openshell',
          backendSessionId: sbx.sandboxRuntimeId,
          deploymentId: 'dep_s8',
          packageSnapshotId: worker.packageSnapshotId,
          runtimeTargetId: sbx.targetId,
          stagingDirectoryRef: `server/runtime/worker-backend-sessions/${worker.packageSnapshotId}`,
          transientProviderInstanceId: null,
        },
        backendVersion: '1.0.0',
        backendLineage: { kind: 'reference', imageRef: `fixture@${IMAGE_DIGEST}` },
        lineage: {
          workspaceId: fixture.workspaceId,
          threadId: worker.threadId,
          turnId: worker.turnId,
        },
        sandboxBindingRef: sbx.sandboxBindingRef,
        observedAt: BASE_TIME,
      });
      await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'join-participant',
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        sandboxBindingRef: sbx.sandboxBindingRef,
        workspaceId: fixture.workspaceId,
        threadId: worker.threadId,
        turnId: worker.turnId,
        attemptId: worker.attemptId,
        launchId: worker.launchId,
        agentId,
        principalId: userId,
        adapterId: adapter,
        adapterVersion: '1.0.0',
        runtimeFamily: adapter,
        imageDigest: IMAGE_DIGEST,
        storageRef: sbx.storageRef,
        attachmentGeneration: sbx.attachmentGeneration,
        workSlotRef: slotRef,
        harnessInstanceId: hinst,
        harnessHandleId: hnd,
        participantId,
        sharing: {
          expectedMembershipRevision: expectedRev,
          expectedCompatibilityKey: sbx.compatKey,
          sharingGroup: SHARING_GROUP_TOKEN,
          exposureDigest: EXPOSURE_DIGEST_SHARED,
          exposureVersion: '2',
          launchSpecDigest: LAUNCH_SPEC_DIGEST,
        },
      });
    }

    const recordHandoff = async (worker: typeof workerA, workSlot: string): Promise<void> => {
      const colId = allocateEntityId('col');
      writeMinimalWorkspaceReceipt(fixture.workspace, {
        workspaceId: fixture.workspaceId,
        storageRef: sbx.storageRef,
        scopeDigest: sbx.scopeDigest,
        attachmentGeneration: sbx.attachmentGeneration,
        sandboxId: sbx.sandboxRuntimeId,
        workSlot,
        collectionId: colId,
        threadId: worker.threadId,
        turnId: worker.turnId,
        launchId: worker.launchId,
        packageSnapshotId: worker.packageSnapshotId,
      });
      await recordSandboxReleaseHandoffOffMain(fixture.dataRoot, {
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        sandboxBindingRef: sbx.sandboxBindingRef,
        workspaceId: fixture.workspaceId,
        threadId: worker.threadId,
        turnId: worker.turnId,
        attemptId: worker.attemptId,
        launchId: worker.launchId,
        packageSnapshotId: worker.packageSnapshotId,
        storageRef: sbx.storageRef,
        scopeDigest: sbx.scopeDigest,
        attachmentGeneration: sbx.attachmentGeneration,
        workSlot,
        collectionId: colId,
      });
    };

    // Close Worker A with close reference X and record its Files handoff.
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'close-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      participantId: 'sp_a',
      closeRef: 'close_ref_X',
      closeDeadlineAt: '2099-01-01T00:10:00.000Z',
    });
    await recordHandoff(workerA, sbx.creatorSlot);

    // Individual J2 with a conflicting close reference Y MUST fail and leave A in closing state.
    await expect(
      mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'dispose-participant',
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        participantId: 'sp_a',
        closeRef: 'close_ref_Y',
        proof: {
          kind: 'member-stopped',
          physicalEpoch: PHYSICAL_EPOCH,
          receiptStoreId: RECEIPT_STORE_ID,
        },
      })
    ).rejects.toMatchObject({ code: 'worker_storage_fenced' });

    const [afterMismatch] = await listOpenExecutionSandboxesOffMain(fixture.dataRoot);
    // [C-J1]
    expect(afterMismatch?.participants.find((p) => p.participantId === 'sp_a')?.state).toBe(
      'closing'
    );
    expect(afterMismatch?.activeParticipantCount).toBe(4);

    // Individual J2 with the exact recorded close reference X disposes A cleanly while B, C, D remain.
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'dispose-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      participantId: 'sp_a',
      closeRef: 'close_ref_X',
      proof: {
        kind: 'member-stopped',
        physicalEpoch: PHYSICAL_EPOCH,
        receiptStoreId: RECEIPT_STORE_ID,
      },
    });
    const [afterMatch] = await listOpenExecutionSandboxesOffMain(fixture.dataRoot);
    // [C-J2]
    expect(afterMatch?.participants.find((p) => p.participantId === 'sp_a')?.state).toBe(
      'disposed'
    );
    expect(afterMatch?.participants.find((p) => p.participantId === 'sp_b')?.state).toBe('claimed');
    expect(afterMatch?.activeParticipantCount).toBe(3);

    // Worker C begins its own individual close under a distinct reference; Worker D has a legacy J1
    // row without closeRef; Worker B stays claimed until whole-Sandbox begin-stop.
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'close-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      participantId: 'sp_c',
      closeRef: 'close_ref_C_individual',
      closeDeadlineAt: '2099-01-01T00:10:00.000Z',
    });
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'close-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      participantId: 'sp_d',
      closeRef: 'close_ref_D_legacy',
      closeDeadlineAt: '2099-01-01T00:10:00.000Z',
    });
    const nhDb = new Database(nhPath);
    try {
      nhDb
        .prepare(
          `UPDATE lifecycle_original_commits
           SET intent_json = '{}'
           WHERE owner_module = 'Execution'
             AND object_name = 'SandboxParticipant'
             AND edge_id = 'J1'
             AND original_key LIKE ?`
        )
        .run(`sp-j1:${sbx.sandboxRuntimeId}:sp_d:%`);
    } finally {
      nhDb.close();
    }

    await recordHandoff(workerB, slotB);
    await recordHandoff(workerC, slotC);
    await recordHandoff(workerD, slotD);

    // Online exact whole-Sandbox stop MUST cover remaining claimed (B), individually closing (C),
    // and legacy J1 (D) participants without refusing on individual closeRef matching.
    const wholeStopReqId = 'stop_whole_1';
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'begin-stop',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      stopRequestId: wholeStopReqId,
      stopDeadlineAt: '2099-01-01T00:35:00.000Z',
    });
    fixture.core
      .prepare(
        `INSERT INTO host_desired_objects (
           target_id, object_id, kind, want, spec_json, spec_digest,
           desired_revision, ever_contacted, origin_epoch_id, last_status_json,
           created_at, updated_at, schema_version
         ) VALUES (?, ?, 'sandbox', 'absent', ?, ?, 2, 1, ?, ?, ?, ?, 1)`
      )
      .run(
        sbx.targetId,
        sbx.sandboxRuntimeId,
        JSON.stringify({
          incarnationId: sbx.sandboxRuntimeId,
          sandboxId: sbx.sandboxRuntimeId,
          createRequestId: sbx.createRequestId,
          deleteRequestId: wholeStopReqId,
        }),
        `sha256:${'f'.repeat(64)}`,
        PHYSICAL_EPOCH,
        JSON.stringify({
          id: sbx.sandboxRuntimeId,
          kind: 'sandbox',
          phase: 'absent',
          proof: {
            kind: 'exact_stop',
            incarnationId: sbx.sandboxRuntimeId,
            sandboxId: sbx.sandboxRuntimeId,
            originPhysicalEpoch: PHYSICAL_EPOCH,
            observingPhysicalEpoch: PHYSICAL_EPOCH,
            writerObservation: {},
          },
        }),
        BASE_TIME,
        BASE_TIME
      );

    const wholeStopped = await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'complete-stop',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      physicalEpoch: PHYSICAL_EPOCH,
      receiptStoreId: RECEIPT_STORE_ID,
      stopProof: { kind: 'exact-stop', stopRequestId: wholeStopReqId },
    });
    expect(wholeStopped.lifecycleState).toBe('stopped');
    expect((await readWorkerStorageBindingOffMain(fixture.dataRoot, sbx.storageRef))?.state).toBe(
      'idle'
    );
    expect(await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).toHaveLength(0);
  });

  it('refuses a fresh join when the incoming attempt is no longer open or mismatches launch identity while keeping closing residents in comparison', async () => {
    const userId = allocateEntityId('usr');
    const fixture = createStorageFixture([userId]);
    cleanupFns.push(() => fixture.close());
    const nhPath = attachNanoHost(fixture);
    seedActiveUser(fixture.core, userId);
    const tokenId = allocateEntityId('tok');
    seedAccessToken(fixture.core, {
      tokenId,
      ownerUserId: userId,
      workspaceIds: [fixture.workspaceId],
    });

    const workerA = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex-a',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const workerB = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'pi-b',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const workerC = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'pi-c',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const sbx = await setupOnlineHostAndReadySandbox(fixture, {
      userId,
      creator: workerA,
      maxActiveTurns: 3,
    });

    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerA.threadId,
      turnId: workerA.turnId,
      attemptId: workerA.attemptId,
      launchId: workerA.launchId,
      agentId: 'codex-a',
      principalId: userId,
      adapterId: 'codex',
      adapterVersion: '1.0.0',
      runtimeFamily: 'codex',
      imageDigest: IMAGE_DIGEST,
      storageRef: sbx.storageRef,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlotRef: sbx.creatorSlot,
      harnessInstanceId: 'hinst_open_a',
      harnessHandleId: 'hnd_open_a',
      participantId: 'sp_open_a',
      sharing: {
        expectedMembershipRevision: 1,
        expectedCompatibilityKey: sbx.compatKey,
        sharingGroup: SHARING_GROUP_TOKEN,
        exposureDigest: EXPOSURE_DIGEST_SHARED,
        exposureVersion: '2',
        launchSpecDigest: LAUNCH_SPEC_DIGEST,
      },
    });

    const [beforeClosedJoin] = await listOpenExecutionSandboxesOffMain(fixture.dataRoot);
    const revBefore = beforeClosedJoin!.membershipRevision;

    // Cancel/close Worker B's attempt between sharing evaluation and join commit.
    fixture.core
      .prepare(`UPDATE scheduler_execution_attempts SET phase = 'closed' WHERE attempt_id = ?`)
      .run(workerB.attemptId);

    await expect(
      mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'join-participant',
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        sandboxBindingRef: sbx.sandboxBindingRef,
        workspaceId: fixture.workspaceId,
        threadId: workerB.threadId,
        turnId: workerB.turnId,
        attemptId: workerB.attemptId,
        launchId: workerB.launchId,
        agentId: 'pi-b',
        principalId: userId,
        adapterId: 'pi',
        adapterVersion: '1.0.0',
        runtimeFamily: 'pi',
        imageDigest: IMAGE_DIGEST,
        storageRef: sbx.storageRef,
        attachmentGeneration: sbx.attachmentGeneration,
        workSlotRef: 'slot_b',
        harnessInstanceId: 'hinst_closed_b',
        harnessHandleId: 'hnd_closed_b',
        participantId: 'sp_closed_b',
        sharing: {
          expectedMembershipRevision: revBefore,
          expectedCompatibilityKey: sbx.compatKey,
          sharingGroup: SHARING_GROUP_TOKEN,
          exposureDigest: EXPOSURE_DIGEST_SHARED,
          exposureVersion: '2',
          launchSpecDigest: LAUNCH_SPEC_DIGEST,
        },
      })
    ).rejects.toMatchObject({ code: 'worker_storage_fenced' });

    // Membership revision is unchanged and no participant, Harness, or handle row was written for B.
    const [afterClosedJoin] = await listOpenExecutionSandboxesOffMain(fixture.dataRoot);
    expect(afterClosedJoin?.membershipRevision).toBe(revBefore);
    expect(afterClosedJoin?.participants.map((p) => p.participantId)).toEqual(['sp_open_a']);
    const nhCheck = new Database(nhPath, { readonly: true });
    try {
      expect(
        nhCheck
          .prepare(
            `SELECT COUNT(*) AS n FROM harness_instance_records WHERE harness_instance_id = ?`
          )
          .get('hinst_closed_b')
      ).toEqual({ n: 0 });
      expect(
        nhCheck
          .prepare(`SELECT COUNT(*) AS n FROM harness_handles WHERE harness_handle_id = ?`)
          .get('hnd_closed_b')
      ).toEqual({ n: 0 });
    } finally {
      nhCheck.close();
    }

    // Mismatched launch identity against an open attempt is also refused.
    await expect(
      mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'join-participant',
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        sandboxBindingRef: sbx.sandboxBindingRef,
        workspaceId: fixture.workspaceId,
        threadId: workerC.threadId,
        turnId: workerC.turnId,
        attemptId: workerC.attemptId,
        launchId: allocateEntityId('launch'),
        agentId: 'pi-c',
        principalId: userId,
        adapterId: 'pi',
        adapterVersion: '1.0.0',
        runtimeFamily: 'pi',
        imageDigest: IMAGE_DIGEST,
        storageRef: sbx.storageRef,
        attachmentGeneration: sbx.attachmentGeneration,
        workSlotRef: 'slot_c',
        harnessInstanceId: 'hinst_wrong_launch_c',
        harnessHandleId: 'hnd_wrong_launch_c',
        participantId: 'sp_wrong_launch_c',
        sharing: {
          expectedMembershipRevision: revBefore,
          expectedCompatibilityKey: sbx.compatKey,
          sharingGroup: SHARING_GROUP_TOKEN,
          exposureDigest: EXPOSURE_DIGEST_SHARED,
          exposureVersion: '2',
          launchSpecDigest: LAUNCH_SPEC_DIGEST,
        },
      })
    ).rejects.toMatchObject({ code: 'worker_storage_fenced' });

    // A closing resident (phase = closing, participant = closing) remains in comparison while an open
    // incoming attempt C with matching launch identity joins cleanly.
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'close-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      participantId: 'sp_open_a',
      closeRef: 'close_a_while_c_joins',
      closeDeadlineAt: '2099-01-01T00:15:00.000Z',
    });
    fixture.core
      .prepare(`UPDATE scheduler_execution_attempts SET phase = 'closing' WHERE attempt_id = ?`)
      .run(workerA.attemptId);

    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerC.threadId,
      turnId: workerC.turnId,
      attemptId: workerC.attemptId,
      launchId: workerC.launchId,
      agentId: 'pi-c',
      principalId: userId,
      adapterId: 'pi',
      adapterVersion: '1.0.0',
      runtimeFamily: 'pi',
      imageDigest: IMAGE_DIGEST,
      storageRef: sbx.storageRef,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlotRef: 'slot_c',
      harnessInstanceId: 'hinst_open_c',
      harnessHandleId: 'hnd_open_c',
      participantId: 'sp_open_c',
      sharing: {
        expectedMembershipRevision: revBefore,
        expectedCompatibilityKey: sbx.compatKey,
        sharingGroup: SHARING_GROUP_TOKEN,
        exposureDigest: EXPOSURE_DIGEST_SHARED,
        exposureVersion: '2',
        launchSpecDigest: LAUNCH_SPEC_DIGEST,
      },
    });
    const [afterC] = await listOpenExecutionSandboxesOffMain(fixture.dataRoot);
    expect(afterC?.participants.map((p) => p.participantId)).toEqual(['sp_open_a', 'sp_open_c']);
  });

  it('replays an identical committed join without writes even at full capacity and refuses conflicting launch or Harness instance reuse even with matching adapter', async () => {
    const userId = allocateEntityId('usr');
    const fixture = createStorageFixture([userId]);
    cleanupFns.push(() => fixture.close());
    const nhPath = attachNanoHost(fixture);
    seedActiveUser(fixture.core, userId);
    const tokenId = allocateEntityId('tok');
    seedAccessToken(fixture.core, {
      tokenId,
      ownerUserId: userId,
      workspaceIds: [fixture.workspaceId],
    });

    const workerA = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex-a',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const workerB = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex-b',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const sbx = await setupOnlineHostAndReadySandbox(fixture, {
      userId,
      creator: workerA,
      maxActiveTurns: 2,
    });

    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerA.threadId,
      turnId: workerA.turnId,
      attemptId: workerA.attemptId,
      launchId: workerA.launchId,
      agentId: 'codex-a',
      principalId: userId,
      adapterId: 'codex',
      adapterVersion: '0.180.0',
      runtimeFamily: 'codex',
      imageDigest: IMAGE_DIGEST,
      storageRef: sbx.storageRef,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlotRef: sbx.creatorSlot,
      harnessInstanceId: 'hinst_replay_a',
      harnessHandleId: 'hnd_replay_a',
      participantId: 'sp_replay_a',
      sharing: {
        expectedMembershipRevision: 1,
        expectedCompatibilityKey: sbx.compatKey,
        sharingGroup: SHARING_GROUP_TOKEN,
        exposureDigest: EXPOSURE_DIGEST_SHARED,
        exposureVersion: '2',
        launchSpecDigest: LAUNCH_SPEC_DIGEST,
      },
    });

    const [afterA] = await listOpenExecutionSandboxesOffMain(fixture.dataRoot);
    const revAfterA = afterA!.membershipRevision;
    const joinBInput = {
      kind: 'join-participant' as const,
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerB.threadId,
      turnId: workerB.turnId,
      attemptId: workerB.attemptId,
      launchId: workerB.launchId,
      agentId: 'codex-b',
      principalId: userId,
      adapterId: 'codex',
      adapterVersion: '0.180.0',
      runtimeFamily: 'codex',
      imageDigest: IMAGE_DIGEST,
      storageRef: sbx.storageRef,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlotRef: 'slot_replay_b',
      harnessInstanceId: 'hinst_replay_b',
      harnessHandleId: 'hnd_replay_b',
      participantId: 'sp_replay_b',
      sharing: {
        expectedMembershipRevision: revAfterA,
        expectedCompatibilityKey: sbx.compatKey,
        sharingGroup: SHARING_GROUP_TOKEN,
        exposureDigest: EXPOSURE_DIGEST_SHARED,
        exposureVersion: '2' as const,
        launchSpecDigest: LAUNCH_SPEC_DIGEST,
      },
    };
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, joinBInput);

    // Sandbox is now at full capacity (2/2). Replaying the identical join request for B must
    // succeed idempotently without writing or advancing membershipRevision.
    const [afterB] = await listOpenExecutionSandboxesOffMain(fixture.dataRoot);
    const revAfterB = afterB!.membershipRevision;
    const commitsBeforeReplay = (() => {
      const db = new Database(nhPath, { readonly: true });
      try {
        return (
          db.prepare(`SELECT COUNT(*) AS n FROM lifecycle_original_commits`).get() as {
            readonly n: number;
          }
        ).n;
      } finally {
        db.close();
      }
    })();

    const replayedB = await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, joinBInput);
    expect(replayedB.sandboxRuntimeId).toBe(sbx.sandboxRuntimeId);

    const [afterReplay] = await listOpenExecutionSandboxesOffMain(fixture.dataRoot);
    expect(afterReplay?.membershipRevision).toBe(revAfterB);
    expect(afterReplay?.activeParticipantCount).toBe(2);
    expect(afterReplay?.participants.map((p) => p.participantId)).toEqual([
      'sp_replay_a',
      'sp_replay_b',
    ]);
    const commitsAfterReplay = (() => {
      const db = new Database(nhPath, { readonly: true });
      try {
        return (
          db.prepare(`SELECT COUNT(*) AS n FROM lifecycle_original_commits`).get() as {
            readonly n: number;
          }
        ).n;
      } finally {
        db.close();
      }
    })();
    expect(commitsAfterReplay).toBe(commitsBeforeReplay);

    // Replaying B's launch with any changed immutable specification MUST fail closed.
    await expect(
      mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        ...joinBInput,
        sharing: {
          ...joinBInput.sharing,
          launchSpecDigest: `sha256:${'9'.repeat(64)}`,
        },
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });
    await expect(
      mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        ...joinBInput,
        workSlotRef: 'slot_replay_b_changed',
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });

    // A fresh launch reusing an already-owned Harness instance ID MUST be refused even when
    // adapterId, adapterVersion, and runtimeFamily are identical; distinct IDs of the same kind succeed.
    const workerC = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex-c',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const workerD = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex-d',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const sbx2 = await setupOnlineHostAndReadySandbox(fixture, {
      userId,
      creator: workerC,
      maxActiveTurns: 3,
    });
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: sbx2.sandboxRuntimeId,
      sandboxBindingRef: sbx2.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerC.threadId,
      turnId: workerC.turnId,
      attemptId: workerC.attemptId,
      launchId: workerC.launchId,
      agentId: 'codex-c',
      principalId: userId,
      adapterId: 'codex',
      adapterVersion: '0.180.0',
      runtimeFamily: 'codex',
      imageDigest: IMAGE_DIGEST,
      storageRef: sbx2.storageRef,
      attachmentGeneration: sbx2.attachmentGeneration,
      workSlotRef: sbx2.creatorSlot,
      harnessInstanceId: 'hinst_owned_codex',
      harnessHandleId: 'hnd_owned_codex_c',
      participantId: 'sp_owned_c',
      sharing: {
        expectedMembershipRevision: 1,
        expectedCompatibilityKey: sbx2.compatKey,
        sharingGroup: SHARING_GROUP_TOKEN,
        exposureDigest: EXPOSURE_DIGEST_SHARED,
        exposureVersion: '2',
        launchSpecDigest: LAUNCH_SPEC_DIGEST,
      },
    });
    const openSbx2 = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).find(
      (s) => s.sandboxRuntimeId === sbx2.sandboxRuntimeId
    )!;
    await expect(
      mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'join-participant',
        sandboxRuntimeId: sbx2.sandboxRuntimeId,
        sandboxBindingRef: sbx2.sandboxBindingRef,
        workspaceId: fixture.workspaceId,
        threadId: workerD.threadId,
        turnId: workerD.turnId,
        attemptId: workerD.attemptId,
        launchId: workerD.launchId,
        agentId: 'codex-d',
        principalId: userId,
        adapterId: 'codex',
        adapterVersion: '0.180.0',
        runtimeFamily: 'codex',
        imageDigest: IMAGE_DIGEST,
        storageRef: sbx2.storageRef,
        attachmentGeneration: sbx2.attachmentGeneration,
        workSlotRef: 'slot_owned_d',
        harnessInstanceId: 'hinst_owned_codex',
        harnessHandleId: 'hnd_owned_codex_d',
        participantId: 'sp_owned_d',
        sharing: {
          expectedMembershipRevision: openSbx2.membershipRevision,
          expectedCompatibilityKey: sbx2.compatKey,
          sharingGroup: SHARING_GROUP_TOKEN,
          exposureDigest: EXPOSURE_DIGEST_SHARED,
          exposureVersion: '2',
          launchSpecDigest: LAUNCH_SPEC_DIGEST,
        },
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });

    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: sbx2.sandboxRuntimeId,
      sandboxBindingRef: sbx2.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerD.threadId,
      turnId: workerD.turnId,
      attemptId: workerD.attemptId,
      launchId: workerD.launchId,
      agentId: 'codex-d',
      principalId: userId,
      adapterId: 'codex',
      adapterVersion: '0.180.0',
      runtimeFamily: 'codex',
      imageDigest: IMAGE_DIGEST,
      storageRef: sbx2.storageRef,
      attachmentGeneration: sbx2.attachmentGeneration,
      workSlotRef: 'slot_owned_d',
      harnessInstanceId: 'hinst_distinct_codex_d',
      harnessHandleId: 'hnd_owned_codex_d',
      participantId: 'sp_owned_d',
      sharing: {
        expectedMembershipRevision: openSbx2.membershipRevision,
        expectedCompatibilityKey: sbx2.compatKey,
        sharingGroup: SHARING_GROUP_TOKEN,
        exposureDigest: EXPOSURE_DIGEST_SHARED,
        exposureVersion: '2',
        launchSpecDigest: LAUNCH_SPEC_DIGEST,
      },
    });
    const afterSbx2 = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).find(
      (s) => s.sandboxRuntimeId === sbx2.sandboxRuntimeId
    )!;
    expect(afterSbx2.participants.map((p) => p.participantId)).toEqual([
      'sp_owned_c',
      'sp_owned_d',
    ]);
  });

  it('refuses a fresh join on a live work slot held by a claimed or closing participant while allowing distinct slots, exact replay, and reuse after disposal (A-SBX-15, A-SBX-64)', async () => {
    const userId = allocateEntityId('usr');
    const fixture = createStorageFixture([userId]);
    cleanupFns.push(() => fixture.close());
    const nhPath = attachNanoHost(fixture);
    seedActiveUser(fixture.core, userId);
    const tokenId = allocateEntityId('tok');
    seedAccessToken(fixture.core, {
      tokenId,
      ownerUserId: userId,
      workspaceIds: [fixture.workspaceId],
    });

    const workerA = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex-slot-a',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const workerB = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'pi-slot-b',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const workerC = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex-slot-c',
      credentialRef: { kind: 'token', id: tokenId },
    });

    const sbx = await setupOnlineHostAndReadySandbox(fixture, {
      userId,
      creator: workerA,
      maxActiveTurns: 3,
    });

    const open0 = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).find(
      (s) => s.sandboxRuntimeId === sbx.sandboxRuntimeId
    )!;
    const creatorParticipantId = 'sp_slot_a';
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerA.threadId,
      turnId: workerA.turnId,
      attemptId: workerA.attemptId,
      launchId: workerA.launchId,
      agentId: 'codex-slot-a',
      principalId: userId,
      adapterId: 'codex',
      adapterVersion: '0.180.0',
      runtimeFamily: 'codex',
      imageDigest: IMAGE_DIGEST,
      storageRef: sbx.storageRef,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlotRef: 'slot_live_a',
      harnessInstanceId: 'hinst_slot_a',
      harnessHandleId: 'hnd_slot_a',
      participantId: creatorParticipantId,
      sharing: {
        expectedMembershipRevision: open0.membershipRevision,
        expectedCompatibilityKey: sbx.compatKey,
        sharingGroup: SHARING_GROUP_TOKEN,
        exposureDigest: EXPOSURE_DIGEST_SHARED,
        exposureVersion: '2' as const,
        launchSpecDigest: LAUNCH_SPEC_DIGEST,
      },
    });

    const readCounts = () => {
      const db = new Database(nhPath, { readonly: true });
      try {
        const participants = (
          db
            .prepare(
              'SELECT COUNT(*) AS count FROM sandbox_participants WHERE sandbox_incarnation = ?'
            )
            .get(sbx.sandboxRuntimeId) as { count: number }
        ).count;
        const harnesses = (
          db
            .prepare(
              'SELECT COUNT(*) AS count FROM harness_instance_records WHERE sandbox_runtime_id = ?'
            )
            .get(sbx.sandboxRuntimeId) as { count: number }
        ).count;
        const handles = (
          db.prepare('SELECT COUNT(*) AS count FROM harness_handles').get() as { count: number }
        ).count;
        return { participants, harnesses, handles };
      } finally {
        db.close();
      }
    };

    const open1 = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).find(
      (s) => s.sandboxRuntimeId === sbx.sandboxRuntimeId
    )!;
    // Control 1: distinct Thread B with distinct slotB commits 2 active rows and 2 distinct slots.
    const joinBInput = {
      kind: 'join-participant' as const,
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerB.threadId,
      turnId: workerB.turnId,
      attemptId: workerB.attemptId,
      launchId: workerB.launchId,
      agentId: 'pi-slot-b',
      principalId: userId,
      adapterId: 'pi',
      adapterVersion: '1.11.0',
      runtimeFamily: 'pi',
      imageDigest: IMAGE_DIGEST,
      storageRef: sbx.storageRef,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlotRef: 'slot_live_b',
      harnessInstanceId: 'hinst_slot_b',
      harnessHandleId: 'hnd_slot_b',
      participantId: 'sp_slot_b',
      sharing: {
        expectedMembershipRevision: open1.membershipRevision,
        expectedCompatibilityKey: sbx.compatKey,
        sharingGroup: SHARING_GROUP_TOKEN,
        exposureDigest: EXPOSURE_DIGEST_SHARED,
        exposureVersion: '2' as const,
        launchSpecDigest: LAUNCH_SPEC_DIGEST,
      },
    };
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, joinBInput);

    const open2 = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).find(
      (s) => s.sandboxRuntimeId === sbx.sandboxRuntimeId
    )!;
    expect(open2.participants).toHaveLength(2);
    expect(new Set(open2.participants.map((p) => p.workSlotRef))).toEqual(
      new Set(['slot_live_a', 'slot_live_b'])
    );
    const countsAfterB = readCounts();

    // Control 2: duplicate Thread A with distinct slot is refused with duplicate-thread.
    await expect(
      mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'join-participant',
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        sandboxBindingRef: sbx.sandboxBindingRef,
        workspaceId: fixture.workspaceId,
        threadId: workerA.threadId,
        turnId: workerC.turnId,
        attemptId: workerC.attemptId,
        launchId: workerC.launchId,
        agentId: 'codex-slot-a2',
        principalId: userId,
        adapterId: 'codex',
        adapterVersion: '0.180.0',
        runtimeFamily: 'codex',
        imageDigest: IMAGE_DIGEST,
        storageRef: sbx.storageRef,
        attachmentGeneration: sbx.attachmentGeneration,
        workSlotRef: 'slot_live_b_unused',
        harnessInstanceId: 'hinst_slot_a2',
        harnessHandleId: 'hnd_slot_a2',
        participantId: 'sp_slot_a2',
        sharing: {
          expectedMembershipRevision: open2.membershipRevision,
          expectedCompatibilityKey: sbx.compatKey,
          sharingGroup: SHARING_GROUP_TOKEN,
          exposureDigest: EXPOSURE_DIGEST_SHARED,
          exposureVersion: '2' as const,
          launchSpecDigest: LAUNCH_SPEC_DIGEST,
        },
      })
    ).rejects.toMatchObject({ code: 'worker_storage_fenced' });

    // Control 3: distinct Thread C attempting to claim A's live slot_live_a while A is claimed
    // MUST be refused and write zero participant, Harness, or handle rows.
    await expect(
      mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'join-participant',
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        sandboxBindingRef: sbx.sandboxBindingRef,
        workspaceId: fixture.workspaceId,
        threadId: workerC.threadId,
        turnId: workerC.turnId,
        attemptId: workerC.attemptId,
        launchId: workerC.launchId,
        agentId: 'codex-slot-c',
        principalId: userId,
        adapterId: 'codex',
        adapterVersion: '0.180.0',
        runtimeFamily: 'codex',
        imageDigest: IMAGE_DIGEST,
        storageRef: sbx.storageRef,
        attachmentGeneration: sbx.attachmentGeneration,
        workSlotRef: 'slot_live_a',
        harnessInstanceId: 'hinst_slot_c',
        harnessHandleId: 'hnd_slot_c',
        participantId: 'sp_slot_c',
        sharing: {
          expectedMembershipRevision: open2.membershipRevision,
          expectedCompatibilityKey: sbx.compatKey,
          sharingGroup: SHARING_GROUP_TOKEN,
          exposureDigest: EXPOSURE_DIGEST_SHARED,
          exposureVersion: '2' as const,
          launchSpecDigest: LAUNCH_SPEC_DIGEST,
        },
      })
    ).rejects.toMatchObject({ code: 'worker_storage_fenced' });
    expect(readCounts()).toEqual(countsAfterB);
    const openAfterClaimedRefusal = (
      await listOpenExecutionSandboxesOffMain(fixture.dataRoot)
    ).find((s) => s.sandboxRuntimeId === sbx.sandboxRuntimeId)!;
    expect(openAfterClaimedRefusal.membershipRevision).toBe(open2.membershipRevision);

    // Control 4: exact replay of B on slot_live_b STILL succeeds with zero writes.
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, joinBInput);
    expect(readCounts()).toEqual(countsAfterB);

    // Control 5: while A is closing (J1 recorded, not yet disposed), Thread C on slot_live_a MUST
    // still be refused with zero writes.
    const closeRefA = 'close_slot_a_1';
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'close-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      participantId: creatorParticipantId,
      closeRef: closeRefA,
      closeDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
    });
    const openClosing = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).find(
      (s) => s.sandboxRuntimeId === sbx.sandboxRuntimeId
    )!;
    await expect(
      mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'join-participant',
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        sandboxBindingRef: sbx.sandboxBindingRef,
        workspaceId: fixture.workspaceId,
        threadId: workerC.threadId,
        turnId: workerC.turnId,
        attemptId: workerC.attemptId,
        launchId: workerC.launchId,
        agentId: 'codex-slot-c',
        principalId: userId,
        adapterId: 'codex',
        adapterVersion: '0.180.0',
        runtimeFamily: 'codex',
        imageDigest: IMAGE_DIGEST,
        storageRef: sbx.storageRef,
        attachmentGeneration: sbx.attachmentGeneration,
        workSlotRef: 'slot_live_a',
        harnessInstanceId: 'hinst_slot_c',
        harnessHandleId: 'hnd_slot_c',
        participantId: 'sp_slot_c',
        sharing: {
          expectedMembershipRevision: openClosing.membershipRevision,
          expectedCompatibilityKey: sbx.compatKey,
          sharingGroup: SHARING_GROUP_TOKEN,
          exposureDigest: EXPOSURE_DIGEST_SHARED,
          exposureVersion: '2' as const,
          launchSpecDigest: LAUNCH_SPEC_DIGEST,
        },
      })
    ).rejects.toMatchObject({ code: 'worker_storage_fenced' });
    expect(readCounts()).toEqual(countsAfterB);

    // Control 6: after A records its Files handoff and is disposed (J2), Thread C MAY reuse slot_live_a cleanly.
    await mutateWorkerBackendSessionOffMain(fixture.dataRoot, {
      kind: 'materializing',
      attemptId: workerA.attemptId,
      identity: {
        launchId: workerA.launchId,
        backendKind: 'openshell',
        backendSessionId: sbx.sandboxRuntimeId,
        deploymentId: 'dep_s8',
        packageSnapshotId: workerA.packageSnapshotId,
        runtimeTargetId: sbx.targetId,
        stagingDirectoryRef: `server/runtime/worker-backend-sessions/${workerA.packageSnapshotId}`,
        transientProviderInstanceId: null,
      },
      backendVersion: '1.0.0',
      backendLineage: { kind: 'reference', imageRef: `fixture@${IMAGE_DIGEST}` },
      lineage: {
        workspaceId: fixture.workspaceId,
        threadId: workerA.threadId,
        turnId: workerA.turnId,
      },
      sandboxBindingRef: sbx.sandboxBindingRef,
      observedAt: BASE_TIME,
    });
    const colA = allocateEntityId('col');
    writeMinimalWorkspaceReceipt(fixture.workspace, {
      workspaceId: fixture.workspaceId,
      storageRef: sbx.storageRef,
      scopeDigest: sbx.scopeDigest,
      attachmentGeneration: sbx.attachmentGeneration,
      sandboxId: sbx.sandboxRuntimeId,
      workSlot: 'slot_live_a',
      collectionId: colA,
      threadId: workerA.threadId,
      turnId: workerA.turnId,
      launchId: workerA.launchId,
      packageSnapshotId: workerA.packageSnapshotId,
    });
    await recordSandboxReleaseHandoffOffMain(fixture.dataRoot, {
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerA.threadId,
      turnId: workerA.turnId,
      attemptId: workerA.attemptId,
      launchId: workerA.launchId,
      packageSnapshotId: workerA.packageSnapshotId,
      storageRef: sbx.storageRef,
      scopeDigest: sbx.scopeDigest,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlot: 'slot_live_a',
      collectionId: colA,
    });
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'dispose-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      participantId: creatorParticipantId,
      closeRef: closeRefA,
      proof: {
        kind: 'member-stopped',
        physicalEpoch: PHYSICAL_EPOCH,
        receiptStoreId: RECEIPT_STORE_ID,
      },
    });
    const openAfterDispose = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).find(
      (s) => s.sandboxRuntimeId === sbx.sandboxRuntimeId
    )!;
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerC.threadId,
      turnId: workerC.turnId,
      attemptId: workerC.attemptId,
      launchId: workerC.launchId,
      agentId: 'codex-slot-c',
      principalId: userId,
      adapterId: 'codex',
      adapterVersion: '0.180.0',
      runtimeFamily: 'codex',
      imageDigest: IMAGE_DIGEST,
      storageRef: sbx.storageRef,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlotRef: 'slot_live_a',
      harnessInstanceId: 'hinst_slot_c',
      harnessHandleId: 'hnd_slot_c',
      participantId: 'sp_slot_c',
      sharing: {
        expectedMembershipRevision: openAfterDispose.membershipRevision,
        expectedCompatibilityKey: sbx.compatKey,
        sharingGroup: SHARING_GROUP_TOKEN,
        exposureDigest: EXPOSURE_DIGEST_SHARED,
        exposureVersion: '2' as const,
        launchSpecDigest: LAUNCH_SPEC_DIGEST,
      },
    });
    const openFinal = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).find(
      (s) => s.sandboxRuntimeId === sbx.sandboxRuntimeId
    )!;
    const liveFinal = openFinal.participants.filter((p) => p.state !== 'disposed');
    expect(liveFinal.map((p) => [p.participantId, p.workSlotRef])).toEqual([
      ['sp_slot_b', 'slot_live_b'],
      ['sp_slot_c', 'slot_live_a'],
    ]);
  });

  it('refuses a fresh join and contributor admission when an explicit selected storage revision is stale and admits exact matching revision (A-STO-74)', async () => {
    const userId = allocateEntityId('usr');
    const fixture = createStorageFixture([userId]);
    cleanupFns.push(() => fixture.close());
    const nhPath = attachNanoHost(fixture);
    seedActiveUser(fixture.core, userId);
    const tokenId = allocateEntityId('tok');
    seedAccessToken(fixture.core, {
      tokenId,
      ownerUserId: userId,
      workspaceIds: [fixture.workspaceId],
    });

    const workerA = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex-rev-a',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const workerB = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'pi-rev-b',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const workerC = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'pi-rev-c',
      credentialRef: { kind: 'token', id: tokenId },
    });

    const sbx = await setupOnlineHostAndReadySandbox(fixture, {
      userId,
      creator: workerA,
      maxActiveTurns: 3,
    });
    const staleRevision = sbx.storageRevision;

    // Join A on slot A and admit a distinct contributor B to advance the attached Volume revision.
    const open0 = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).find(
      (s) => s.sandboxRuntimeId === sbx.sandboxRuntimeId
    )!;
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerA.threadId,
      turnId: workerA.turnId,
      attemptId: workerA.attemptId,
      launchId: workerA.launchId,
      agentId: 'codex-rev-a',
      principalId: userId,
      adapterId: 'codex',
      adapterVersion: '0.180.0',
      runtimeFamily: 'codex',
      imageDigest: IMAGE_DIGEST,
      storageRef: sbx.storageRef,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlotRef: 'slot_rev_a',
      harnessInstanceId: 'hinst_rev_a',
      harnessHandleId: 'hnd_rev_a',
      participantId: 'sp_rev_a',
      sharing: {
        expectedMembershipRevision: open0.membershipRevision,
        expectedCompatibilityKey: sbx.compatKey,
        sharingGroup: SHARING_GROUP_TOKEN,
        exposureDigest: EXPOSURE_DIGEST_SHARED,
        exposureVersion: '2' as const,
        launchSpecDigest: LAUNCH_SPEC_DIGEST,
      },
    });

    const advancedBinding = await admitWorkerStorageContributor(
      { dataRoot: fixture.dataRoot },
      {
        storageRef: sbx.storageRef,
        workspaceId: fixture.workspaceId,
        layout: BASE_LAYOUT,
        responsibleUserId: userId,
        threadId: workerB.threadId,
        purpose: 'work',
        expectedRevision: staleRevision,
        authorizeContributors: async (contributors) => ({
          authorizedContributorRefs: contributors.map((one) => one.contributorRef),
          proof: null,
        }),
      }
    );
    const currentRevision = advancedBinding.revision;
    expect(currentRevision).toBeGreaterThan(staleRevision);

    const readCounts = () => {
      const db = new Database(nhPath, { readonly: true });
      try {
        return {
          participants: (
            db
              .prepare(
                'SELECT COUNT(*) AS count FROM sandbox_participants WHERE sandbox_incarnation = ?'
              )
              .get(sbx.sandboxRuntimeId) as { count: number }
          ).count,
          harnesses: (
            db
              .prepare(
                'SELECT COUNT(*) AS count FROM harness_instance_records WHERE sandbox_runtime_id = ?'
              )
              .get(sbx.sandboxRuntimeId) as { count: number }
          ).count,
        };
      } finally {
        db.close();
      }
    };

    const open1 = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).find(
      (s) => s.sandboxRuntimeId === sbx.sandboxRuntimeId
    )!;
    const beforeStale = readCounts();

    // Concurrent revision advance before claim: stale expectedStorageRevision MUST fail before
    // writing any participant or Harness row.
    await expect(
      mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'join-participant',
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        sandboxBindingRef: sbx.sandboxBindingRef,
        workspaceId: fixture.workspaceId,
        threadId: workerC.threadId,
        turnId: workerC.turnId,
        attemptId: workerC.attemptId,
        launchId: workerC.launchId,
        agentId: 'pi-rev-c',
        principalId: userId,
        adapterId: 'pi',
        adapterVersion: '1.11.0',
        runtimeFamily: 'pi',
        imageDigest: IMAGE_DIGEST,
        storageRef: sbx.storageRef,
        attachmentGeneration: sbx.attachmentGeneration,
        expectedStorageRevision: staleRevision,
        workSlotRef: 'slot_rev_c',
        harnessInstanceId: 'hinst_rev_c',
        harnessHandleId: 'hnd_rev_c',
        participantId: 'sp_rev_c',
        sharing: {
          expectedMembershipRevision: open1.membershipRevision,
          expectedCompatibilityKey: sbx.compatKey,
          sharingGroup: SHARING_GROUP_TOKEN,
          exposureDigest: EXPOSURE_DIGEST_SHARED,
          exposureVersion: '2' as const,
          launchSpecDigest: LAUNCH_SPEC_DIGEST,
        },
      })
    ).rejects.toMatchObject({ code: 'worker_storage_conflict' });
    expect(readCounts()).toEqual(beforeStale);

    // Storage owner admitWorkerStorageContributor MUST ALSO reject stale expectedRevision rather
    // than substituting the current live revision.
    await expect(
      admitWorkerStorageContributor(
        { dataRoot: fixture.dataRoot },
        {
          storageRef: sbx.storageRef,
          workspaceId: fixture.workspaceId,
          layout: BASE_LAYOUT,
          responsibleUserId: userId,
          threadId: workerC.threadId,
          purpose: 'work',
          expectedRevision: staleRevision,
          authorizeContributors: async (contributors) => ({
            authorizedContributorRefs: contributors.map((one) => one.contributorRef),
            proof: null,
          }),
        }
      )
    ).rejects.toMatchObject({ code: 'revision_conflict' });

    // Exact currentRevision MUST succeed on both join-participant and admitWorkerStorageContributor.
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerC.threadId,
      turnId: workerC.turnId,
      attemptId: workerC.attemptId,
      launchId: workerC.launchId,
      agentId: 'pi-rev-c',
      principalId: userId,
      adapterId: 'pi',
      adapterVersion: '1.11.0',
      runtimeFamily: 'pi',
      imageDigest: IMAGE_DIGEST,
      storageRef: sbx.storageRef,
      attachmentGeneration: sbx.attachmentGeneration,
      expectedStorageRevision: currentRevision,
      workSlotRef: 'slot_rev_c',
      harnessInstanceId: 'hinst_rev_c',
      harnessHandleId: 'hnd_rev_c',
      participantId: 'sp_rev_c',
      sharing: {
        expectedMembershipRevision: open1.membershipRevision,
        expectedCompatibilityKey: sbx.compatKey,
        sharingGroup: SHARING_GROUP_TOKEN,
        exposureDigest: EXPOSURE_DIGEST_SHARED,
        exposureVersion: '2' as const,
        launchSpecDigest: LAUNCH_SPEC_DIGEST,
      },
    });
    const admittedC = await admitWorkerStorageContributor(
      { dataRoot: fixture.dataRoot },
      {
        storageRef: sbx.storageRef,
        workspaceId: fixture.workspaceId,
        layout: BASE_LAYOUT,
        responsibleUserId: userId,
        threadId: workerC.threadId,
        purpose: 'work',
        expectedRevision: currentRevision,
        authorizeContributors: async (contributors) => ({
          authorizedContributorRefs: contributors.map((one) => one.contributorRef),
          proof: null,
        }),
      }
    );
    expect(admittedC.revision).toBeGreaterThan(currentRevision);
  });

  it('retries pending durable Draining across one-time list read failure, write failure, and lost acknowledgement using the first sibling deadlines and stored cutoff (A-SBX-34)', async () => {
    const runDrainScenario = async (mode: 'list-fails-once' | 'write-fails-once' | 'lost-ack') => {
      const userId = allocateEntityId('usr');
      const fixture = createStorageFixture([userId]);
      try {
        const nhPath = attachNanoHost(fixture);
        seedActiveUser(fixture.core, userId);
        const tokenId = allocateEntityId('tok');
        seedAccessToken(fixture.core, {
          tokenId,
          ownerUserId: userId,
          workspaceIds: [fixture.workspaceId],
        });

        const workerA = await seedAdmittedAttempt(fixture, {
          userId,
          agentId: 'codex-drain-a',
          credentialRef: { kind: 'token', id: tokenId },
        });
        const workerB = await seedAdmittedAttempt(fixture, {
          userId,
          agentId: 'pi-drain-b',
          credentialRef: { kind: 'token', id: tokenId },
        });
        const sbx = await setupOnlineHostAndReadySandbox(fixture, {
          userId,
          creator: workerA,
          maxActiveTurns: 2,
        });

        const open0 = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).find(
          (s) => s.sandboxRuntimeId === sbx.sandboxRuntimeId
        )!;
        await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
          kind: 'join-participant',
          sandboxRuntimeId: sbx.sandboxRuntimeId,
          sandboxBindingRef: sbx.sandboxBindingRef,
          workspaceId: fixture.workspaceId,
          threadId: workerA.threadId,
          turnId: workerA.turnId,
          attemptId: workerA.attemptId,
          launchId: workerA.launchId,
          agentId: 'codex-drain-a',
          principalId: userId,
          adapterId: 'codex',
          adapterVersion: '0.180.0',
          runtimeFamily: 'codex',
          imageDigest: IMAGE_DIGEST,
          storageRef: sbx.storageRef,
          attachmentGeneration: sbx.attachmentGeneration,
          workSlotRef: 'slot_drain_a',
          harnessInstanceId: 'hinst_drain_a',
          harnessHandleId: 'hnd_drain_a',
          participantId: 'sp_drain_a',
          sharing: {
            expectedMembershipRevision: open0.membershipRevision,
            expectedCompatibilityKey: sbx.compatKey,
            sharingGroup: SHARING_GROUP_TOKEN,
            exposureDigest: EXPOSURE_DIGEST_SHARED,
            exposureVersion: '2' as const,
            launchSpecDigest: LAUNCH_SPEC_DIGEST,
          },
        });
        const open1 = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).find(
          (s) => s.sandboxRuntimeId === sbx.sandboxRuntimeId
        )!;
        await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
          kind: 'join-participant',
          sandboxRuntimeId: sbx.sandboxRuntimeId,
          sandboxBindingRef: sbx.sandboxBindingRef,
          workspaceId: fixture.workspaceId,
          threadId: workerB.threadId,
          turnId: workerB.turnId,
          attemptId: workerB.attemptId,
          launchId: workerB.launchId,
          agentId: 'pi-drain-b',
          principalId: userId,
          adapterId: 'pi',
          adapterVersion: '1.11.0',
          runtimeFamily: 'pi',
          imageDigest: IMAGE_DIGEST,
          storageRef: sbx.storageRef,
          attachmentGeneration: sbx.attachmentGeneration,
          workSlotRef: 'slot_drain_b',
          harnessInstanceId: 'hinst_drain_b',
          harnessHandleId: 'hnd_drain_b',
          participantId: 'sp_drain_b',
          sharing: {
            expectedMembershipRevision: open1.membershipRevision,
            expectedCompatibilityKey: sbx.compatKey,
            sharingGroup: SHARING_GROUP_TOKEN,
            exposureDigest: EXPOSURE_DIGEST_SHARED,
            exposureVersion: '2' as const,
            launchSpecDigest: LAUNCH_SPEC_DIGEST,
          },
        });
        await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
          kind: 'close-participant',
          sandboxRuntimeId: sbx.sandboxRuntimeId,
          participantId: 'sp_drain_a',
          closeRef: 'drain-close:sp_drain_a',
          closeDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
        });

        const originalBDeadline = '2099-01-01T00:15:00.000Z';
        let liveDeadlineForB = originalBDeadline;
        const pending: PendingSandboxDrainState = {
          reason: 'member-stop-unproved',
          triggerParticipantId: 'sp_drain_a',
          firstRequestedAtMs: 1_000,
          capturedDeadlines: { sp_drain_b: originalBDeadline },
        };
        let listCalls = 0;
        let writeCalls = 0;
        let retriesScheduled = 0;
        const scheduledCutoffs: string[] = [];
        let budgetExhausted = 0;

        const callAttempt = (clockMs: number) =>
          flushPendingSandboxDrainAttempt({
            sandboxRuntimeId: sbx.sandboxRuntimeId,
            workspaceId: fixture.workspaceId,
            pending,
            isWholeStopping: () => false,
            readDeadlineForParticipant: () => liveDeadlineForB,
            listOpenSandboxes: async () => {
              listCalls += 1;
              if (mode === 'list-fails-once' && listCalls === 1) {
                throw new Error('simulated_list_read_failure');
              }
              return listOpenExecutionSandboxesOffMain(fixture.dataRoot);
            },
            commitBeginDrain: async (drainInput) => {
              writeCalls += 1;
              if (mode === 'write-fails-once' && writeCalls === 1) {
                throw new Error('simulated_write_failure');
              }
              const res = await mutateExecutionSandboxLifecycleOffMain(
                fixture.dataRoot,
                drainInput
              );
              if (mode === 'lost-ack' && writeCalls === 1) {
                throw new Error('simulated_lost_ack');
              }
              return res;
            },
            scheduleCutoff: (_id, cutoffIso) => {
              scheduledCutoffs.push(cutoffIso);
            },
            scheduleRetry: () => {
              retriesScheduled += 1;
            },
            onBudgetExhausted: () => {
              budgetExhausted += 1;
            },
            onProblem: () => {},
            nowMs: () => clockMs,
          });

        // Attempt 1 fails transiently: MUST NOT settle, MUST NOT schedule a local unstored cutoff,
        // and MUST schedule retry.
        const first = await callAttempt(1_000);
        expect(first).toEqual({ settled: false, cutoffIso: null });
        expect(retriesScheduled).toBe(1);
        expect(scheduledCutoffs).toEqual([]);
        expect(budgetExhausted).toBe(0);

        // Even if B's in-memory deadline were later observed differently, retry MUST reuse the first
        // captured deadline and never extend the cutoff.
        liveDeadlineForB = '2099-01-01T00:59:00.000Z';
        const second = await callAttempt(1_200);
        expect(second).toEqual({ settled: true, cutoffIso: originalBDeadline });
        expect(scheduledCutoffs).toEqual([originalBDeadline]);
        expect(writeCalls).toBe(mode === 'list-fails-once' || mode === 'lost-ack' ? 1 : 2);

        // Verify exactly one durable `sbx-drain:` intent in SQLite containing B with its original deadline.
        const db = new Database(nhPath, { readonly: true });
        try {
          const rows = db
            .prepare(`SELECT intent_json FROM lifecycle_original_commits WHERE original_key = ?`)
            .all(`sbx-drain:${sbx.sandboxRuntimeId}`) as { intent_json: string }[];
          expect(rows).toHaveLength(1);
          const intent = JSON.parse(rows[0]!.intent_json) as {
            admittedParticipants: Array<{ participantId: string; deadlineAt: string | null }>;
          };
          expect(intent.admittedParticipants).toEqual([
            {
              participantId: 'sp_drain_b',
              attemptId: workerB.attemptId,
              turnId: workerB.turnId,
              deadlineAt: originalBDeadline,
            },
          ]);
        } finally {
          db.close();
        }
      } finally {
        await fixture.close();
      }
    };

    await runDrainScenario('list-fails-once');
    await runDrainScenario('write-fails-once');
    await runDrainScenario('lost-ack');

    // Bounded retry exhaustion control: once the retry budget elapses without proving storage,
    // `onBudgetExhausted` triggers whole-Sandbox stop rather than running unrecorded forever.
    let exhaustedCalled = 0;
    const exhaustedPending: PendingSandboxDrainState = {
      reason: 'member-stop-unproved',
      firstRequestedAtMs: 1_000,
      capturedDeadlines: {},
    };
    const exhaustedResult = await flushPendingSandboxDrainAttempt({
      sandboxRuntimeId: 'sbxi_exhausted',
      workspaceId: 'ws_exhausted',
      pending: exhaustedPending,
      isWholeStopping: () => false,
      readDeadlineForParticipant: () => null,
      listOpenSandboxes: async () => {
        throw new Error('persistent_storage_outage');
      },
      commitBeginDrain: async () => {},
      scheduleCutoff: () => {},
      scheduleRetry: () => {},
      onBudgetExhausted: () => {
        exhaustedCalled += 1;
      },
      onProblem: () => {},
      nowMs: () => 20_000,
      retryBudgetMs: 15_000,
    });
    expect(exhaustedResult).toEqual({ settled: false, cutoffIso: null });
    expect(exhaustedCalled).toBe(1);
  });

  it('enforces Draining monotonicity, derived cutoff without duplicate storage, restart survival, missing-deadline fallback, legacy sp-j1 decode, durable token fence, and corrupt intent fail-closed (A-SBX-34..40)', async () => {
    const userId = allocateEntityId('usr');
    const fixture = createStorageFixture([userId]);
    cleanupFns.push(() => fixture.close());
    const nhPath = attachNanoHost(fixture);
    seedActiveUser(fixture.core, userId);
    const tokenId = allocateEntityId('tok');
    seedAccessToken(fixture.core, {
      tokenId,
      ownerUserId: userId,
      workspaceIds: [fixture.workspaceId],
    });

    const workerA = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const workerB = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'pi',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const workerC = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const sbx = await setupOnlineHostAndReadySandbox(fixture, {
      userId,
      creator: workerA,
      maxActiveTurns: 3,
    });

    await mutateWorkerBackendSessionOffMain(fixture.dataRoot, {
      kind: 'materializing',
      attemptId: workerA.attemptId,
      identity: {
        launchId: workerA.launchId,
        backendKind: 'openshell',
        backendSessionId: sbx.sandboxRuntimeId,
        deploymentId: 'dep_s8',
        packageSnapshotId: workerA.packageSnapshotId,
        runtimeTargetId: sbx.targetId,
        stagingDirectoryRef: `server/runtime/worker-backend-sessions/${workerA.packageSnapshotId}`,
        transientProviderInstanceId: null,
      },
      backendVersion: '1.0.0',
      backendLineage: { kind: 'reference', imageRef: `fixture@${IMAGE_DIGEST}` },
      lineage: {
        workspaceId: fixture.workspaceId,
        threadId: workerA.threadId,
        turnId: workerA.turnId,
      },
      sandboxBindingRef: sbx.sandboxBindingRef,
      observedAt: BASE_TIME,
    });

    let currentRev = 1;
    for (const [worker, pid, hid, hnd, slot] of [
      [workerA, 'sp_a', 'h_a', 'hnd_a', sbx.creatorSlot],
      [workerB, 'sp_b', 'h_b', 'hnd_b', 'slot_b'],
    ] as const) {
      await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'join-participant',
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        sandboxBindingRef: sbx.sandboxBindingRef,
        workspaceId: fixture.workspaceId,
        threadId: worker.threadId,
        turnId: worker.turnId,
        attemptId: worker.attemptId,
        launchId: worker.launchId,
        agentId: pid === 'sp_a' ? 'codex' : 'pi',
        principalId: userId,
        adapterId: pid === 'sp_a' ? 'codex' : 'pi',
        adapterVersion: pid === 'sp_a' ? '0.180.0' : '1.11.0',
        runtimeFamily: pid === 'sp_a' ? 'codex' : 'pi',
        imageDigest: IMAGE_DIGEST,
        storageRef: sbx.storageRef,
        attachmentGeneration: sbx.attachmentGeneration,
        workSlotRef: slot,
        harnessInstanceId: hid,
        harnessHandleId: hnd,
        participantId: pid,
        sharing: {
          expectedMembershipRevision: currentRev,
          expectedCompatibilityKey: sbx.compatKey,
          sharingGroup: SHARING_GROUP_TOKEN,
          exposureDigest: EXPOSURE_DIGEST_SHARED,
          exposureVersion: '2',
          launchSpecDigest: LAUNCH_SPEC_DIGEST,
        },
      });
      const [refreshed] = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).filter(
        (row) => row.sandboxRuntimeId === sbx.sandboxRuntimeId
      );
      currentRev = refreshed!.membershipRevision;
    }

    // Worker A closes, stop unproved -> begin-drain validates workspaceId
    // and enforces MAX_SANDBOX_DRAIN_MISSING_DEADLINE_FALLBACK_MS.
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'close-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      participantId: 'sp_a',
      closeRef: 'close_a',
      closeDeadlineAt: '2026-12-25T10:05:00.000Z',
    });
    const wrongWorkspaceId = allocateEntityId('ws');
    await expect(
      mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'begin-drain',
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        workspaceId: wrongWorkspaceId,
        reason: 'member-stop-unproved',
        triggerParticipantId: 'sp_a',
        admittedDeadlines: { sp_b: '2026-12-25T10:30:00.000Z' },
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });

    // Unbounded missing-deadline fallback (> drainedAt + MAX_SANDBOX_DRAIN_MISSING_DEADLINE_FALLBACK_MS) is refused on write!
    await expect(
      mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'begin-drain',
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        workspaceId: fixture.workspaceId,
        reason: 'member-stop-unproved',
        triggerParticipantId: 'sp_a',
        admittedDeadlines: { sp_b: null },
        missingDeadlineFallbackAt: new Date(
          Date.now() + MAX_SANDBOX_DRAIN_MISSING_DEADLINE_FALLBACK_MS + 60_000
        ).toISOString(),
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });

    const deadlineB = '2026-12-25T10:30:00.000Z';
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'begin-drain',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      workspaceId: fixture.workspaceId,
      reason: 'member-stop-unproved',
      triggerParticipantId: 'sp_a',
      admittedDeadlines: { sp_b: deadlineB },
    });

    // Verify stored sbx-drain: JSON has NO duplicate cutoffAt field (computed on read!).
    const nhCheck = new Database(nhPath, { readonly: true });
    const rawDrain = nhCheck
      .prepare(`SELECT intent_json FROM lifecycle_original_commits WHERE original_key = ?`)
      .get(`sbx-drain:${sbx.sandboxRuntimeId}`) as { intent_json: string };
    nhCheck.close();
    expect(JSON.parse(rawDrain.intent_json)).not.toHaveProperty('cutoffAt');

    // Racing JOIN by Worker C is REFUSED while Draining (A-SBX-35).
    await expect(
      mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'join-participant',
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        sandboxBindingRef: sbx.sandboxBindingRef,
        workspaceId: fixture.workspaceId,
        threadId: workerC.threadId,
        turnId: workerC.turnId,
        attemptId: workerC.attemptId,
        launchId: workerC.launchId,
        agentId: 'codex',
        principalId: userId,
        adapterId: 'codex',
        adapterVersion: '0.180.0',
        runtimeFamily: 'codex',
        imageDigest: IMAGE_DIGEST,
        storageRef: sbx.storageRef,
        attachmentGeneration: sbx.attachmentGeneration,
        workSlotRef: 'slot_c',
        harnessInstanceId: 'h_c',
        harnessHandleId: 'hnd_c',
        participantId: 'sp_c',
        sharing: {
          expectedMembershipRevision: currentRev + 1,
          expectedCompatibilityKey: sbx.compatKey,
          sharingGroup: SHARING_GROUP_TOKEN,
          exposureDigest: EXPOSURE_DIGEST_SHARED,
          exposureVersion: '2',
          launchSpecDigest: LAUNCH_SPEC_DIGEST,
        },
      })
    ).rejects.toMatchObject({ code: 'worker_storage_fenced' });

    // Monotonicity: second begin-drain with later deadline does NOT extend cutoff or alter admitted set.
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'begin-drain',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      workspaceId: fixture.workspaceId,
      reason: 'member-stop-unproved',
      triggerParticipantId: 'sp_a',
      admittedDeadlines: { sp_b: '2099-12-31T23:59:59.000Z' },
    });

    // Record workerA's Workspace collection receipt + release handoff before simulating restart so
    // late member-stopped disposal of sp_a can complete cleanly while sp_b remains alone.
    const colA = allocateEntityId('col');
    writeMinimalWorkspaceReceipt(fixture.workspace, {
      workspaceId: fixture.workspaceId,
      storageRef: sbx.storageRef,
      scopeDigest: sbx.scopeDigest,
      attachmentGeneration: sbx.attachmentGeneration,
      sandboxId: sbx.sandboxRuntimeId,
      workSlot: sbx.creatorSlot,
      collectionId: colA,
      threadId: workerA.threadId,
      turnId: workerA.turnId,
      launchId: workerA.launchId,
      packageSnapshotId: workerA.packageSnapshotId,
    });
    await recordSandboxReleaseHandoffOffMain(fixture.dataRoot, {
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerA.threadId,
      turnId: workerA.turnId,
      attemptId: workerA.attemptId,
      launchId: workerA.launchId,
      packageSnapshotId: workerA.packageSnapshotId,
      storageRef: sbx.storageRef,
      scopeDigest: sbx.scopeDigest,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlot: sbx.creatorSlot,
      collectionId: colA,
    });

    // Simulate Core restart (close direct fixture handles + all storage clients) -> drain state & derived cutoff survive!
    fixture.workspace.close();
    fixture.core.close();
    await shutdownAllCoreStorageClients();
    const [afterRestart] = await listOpenExecutionSandboxesOffMain(fixture.dataRoot);
    expect(afterRestart?.drainState).toBe('draining');
    expect(afterRestart?.wholeRetirementPinned).toBe(true);
    expect(afterRestart?.drainCutoffAt).toBe(deadlineB);
    expect(afterRestart?.tokenFenced).toBe(false);

    // Escalate to sharing-parity-broken -> writes durable sbx-fence: without mutating sbx-drain:!
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'begin-drain',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      workspaceId: fixture.workspaceId,
      reason: 'sharing-parity-broken',
      triggerParticipantId: 'sp_b',
      admittedDeadlines: { sp_b: '2099-12-31T23:59:59.000Z' },
    });

    // Even after Worker A is disposed with late stop proof (leaving only B) AND Core restarts, tokenFenced stays TRUE!
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'dispose-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      participantId: 'sp_a',
      closeRef: 'close_a',
      proof: {
        kind: 'member-stopped',
        physicalEpoch: PHYSICAL_EPOCH,
        receiptStoreId: RECEIPT_STORE_ID,
      },
    });
    await shutdownAllCoreStorageClients();
    const fenceRead = await readSandboxTokenFenceOffMain(fixture.dataRoot, sbx.sandboxRuntimeId);
    expect(fenceRead.fenced).toBe(true);
    expect(fenceRead.tokenFence?.reason).toBe('sharing-parity-broken');
    const [afterFenceRestart] = await listOpenExecutionSandboxesOffMain(fixture.dataRoot);
    expect(afterFenceRestart?.activeParticipantCount).toBe(1);
    expect(afterFenceRestart?.tokenFenced).toBe(true);
    expect(afterFenceRestart?.drainCutoffAt).toBe(deadlineB);

    // Cutoff reached after restart -> S7 begin-stop closes Sandbox cleanly and writes v1 sp-j1: for sp_b!
    const stopping = await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'begin-stop',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      stopRequestId: 'stop_after_cutoff',
      stopDeadlineAt: '2026-12-25T10:35:00.000Z',
    });
    // [C-S7]
    expect(stopping.lifecycleState).toBe('closing');
    const nhAfterBeginStop = new Database(nhPath, { readonly: true });
    try {
      const spBClose = nhAfterBeginStop
        .prepare(`SELECT intent_json FROM lifecycle_original_commits WHERE original_key = ?`)
        .get(`sp-j1:${sbx.sandboxRuntimeId}:sp_b:stop_after_cutoff`) as
        | { intent_json: string }
        | undefined;
      expect(spBClose).toBeDefined();
      const parsedSpB = parseParticipantCloseIntent(spBClose!.intent_json);
      expect(parsedSpB).toMatchObject({
        kind: 'v1',
        intent: {
          schemaVersion: 1,
          participantId: 'sp_b',
          closeDeadlineAt: '2026-12-25T10:35:00.000Z',
        },
      });
    } finally {
      nhAfterBeginStop.close();
    }

    // Verify strict intent_json parsers: bounded missing-deadline fallback and fail-closed refusal of invalid or unknown payloads.
    const missingDeadlineIntent = parseSandboxDrainIntent(
      JSON.stringify({
        schemaVersion: 1,
        workspaceId: fixture.workspaceId,
        dbGeneration: 1,
        sandboxIncarnation: sbx.sandboxRuntimeId,
        reason: 'member-stop-unproved',
        drainedAt: BASE_TIME,
        triggerParticipantId: 'sp_a',
        admittedParticipants: [
          {
            participantId: 'sp_b',
            attemptId: workerB.attemptId,
            turnId: workerB.turnId,
            deadlineAt: null,
          },
        ],
        missingDeadlineDecision: {
          fallbackAt: '2026-12-25T10:15:00.000Z',
          reason: 'participant-deadline-unrecorded',
        },
      })
    );
    expect(deriveSandboxDrainCutoffAt(missingDeadlineIntent)).toBe('2026-12-25T10:15:00.000Z');
    // Fallback later than drainedAt + MAX_SANDBOX_DRAIN_MISSING_DEADLINE_FALLBACK_MS fails closed with recovery_required!
    expect(() =>
      parseSandboxDrainIntent(
        JSON.stringify({
          schemaVersion: 1,
          workspaceId: fixture.workspaceId,
          dbGeneration: 1,
          sandboxIncarnation: sbx.sandboxRuntimeId,
          reason: 'member-stop-unproved',
          drainedAt: BASE_TIME,
          triggerParticipantId: 'sp_a',
          admittedParticipants: [
            {
              participantId: 'sp_b',
              attemptId: workerB.attemptId,
              turnId: workerB.turnId,
              deadlineAt: null,
            },
          ],
          missingDeadlineDecision: {
            fallbackAt: new Date(
              Date.parse(BASE_TIME) + MAX_SANDBOX_DRAIN_MISSING_DEADLINE_FALLBACK_MS + 1
            ).toISOString(),
            reason: 'participant-deadline-unrecorded',
          },
        })
      )
    ).toThrow(/Recovery is required/u);
    // Missing deadline WITHOUT missingDeadlineDecision fails closed with recovery_required!
    expect(() =>
      parseSandboxDrainIntent(
        JSON.stringify({
          schemaVersion: 1,
          workspaceId: fixture.workspaceId,
          dbGeneration: 1,
          sandboxIncarnation: sbx.sandboxRuntimeId,
          reason: 'member-stop-unproved',
          drainedAt: BASE_TIME,
          triggerParticipantId: 'sp_a',
          admittedParticipants: [
            {
              participantId: 'sp_b',
              attemptId: workerB.attemptId,
              turnId: workerB.turnId,
              deadlineAt: null,
            },
          ],
        })
      )
    ).toThrow(/Recovery is required/u);

    expect(() => parseParticipantCloseIntent(JSON.stringify({ kind: 'legacy' }))).toThrow();
    expect(() => parseParticipantDisposeIntent(JSON.stringify({ kind: 'legacy' }))).toThrow();
    // Unknown schemaVersion or corrupt JSON fails closed with recovery_required for all four readers.
    expect(() => parseSandboxDrainIntent('{bad')).toThrow();
    expect(() => parseSandboxDrainIntent(JSON.stringify({ schemaVersion: 2 }))).toThrow();
    expect(() => parseSandboxTokenFenceIntent(JSON.stringify({ schemaVersion: 2 }))).toThrow();
    expect(() => parseParticipantCloseIntent(JSON.stringify({ schemaVersion: 2 }))).toThrow();
    expect(() => parseParticipantDisposeIntent(JSON.stringify({ schemaVersion: 2 }))).toThrow();
  });

  it('refuses an unversioned participant Closing intent with recovery_required through Sandbox owner reads and transitions', async () => {
    // Contract: docs/core/retained-format-register.json (sp-j1: requires closed v1; unversioned J1 Closing shape fails closed with recovery_required).
    const userId = allocateEntityId('usr');
    const fixture = createStorageFixture([userId]);
    cleanupFns.push(() => fixture.close());
    seedFixtureUsers(fixture);
    const nhPath = attachNanoHost(fixture);

    const creator = await createOwnerAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex',
    });
    const sbx = await setupOnlineHostAndReadySandbox(fixture, {
      userId,
      creator,
      maxActiveTurns: 2,
    });

    const participantId = 'sp_j1_unversioned';
    const closeRef = 'close_j1_unversioned';
    const closeKey = `sp-j1:${sbx.sandboxRuntimeId}:${participantId}:${closeRef}`;
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: creator.threadId,
      turnId: creator.turnId,
      attemptId: creator.attemptId,
      launchId: creator.launchId,
      agentId: 'codex',
      principalId: userId,
      adapterId: 'codex',
      adapterVersion: '0.180.0',
      runtimeFamily: 'codex',
      imageDigest: IMAGE_DIGEST,
      storageRef: sbx.storageRef,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlotRef: sbx.creatorSlot,
      harnessInstanceId: 'h_j1_unversioned',
      harnessHandleId: 'hnd_j1_unversioned',
      participantId,
      sharing: {
        expectedMembershipRevision: 1,
        expectedCompatibilityKey: sbx.compatKey,
        sharingGroup: SHARING_GROUP_TOKEN,
        exposureDigest: EXPOSURE_DIGEST_SHARED,
        exposureVersion: '2',
        launchSpecDigest: LAUNCH_SPEC_DIGEST,
      },
    });
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'close-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      participantId,
      closeRef,
      closeDeadlineAt: '2099-01-01T00:10:00.000Z',
    });

    // Healthy v1 baseline before injecting the retired unversioned J1 Closing shape.
    const [before] = await listOpenExecutionSandboxesOffMain(fixture.dataRoot);
    expect(before?.recoveryRequired).toBe(false);
    expect(before?.participants.find((p) => p.participantId === participantId)).toMatchObject({
      state: 'closing',
      closeDeadlineAt: '2099-01-01T00:10:00.000Z',
    });

    const unversionedCloseIntent = JSON.stringify({
      object: 'SandboxParticipant',
      subjectId: participantId,
      edgeId: 'J1',
      nextState: 'Closing',
    });
    fixture.workspace.close();
    fixture.core.close();
    await shutdownAllCoreStorageClients();
    const nhDamaged = new Database(nhPath);
    try {
      nhDamaged
        .prepare('UPDATE lifecycle_original_commits SET intent_json = ? WHERE original_key = ?')
        .run(unversionedCloseIntent, closeKey); // write-time-exception: retired unversioned J1 Closing intent row cannot be written through current v1 owner transitions
      const stored = nhDamaged
        .prepare(
          'SELECT intent_json AS intentJson FROM lifecycle_original_commits WHERE original_key = ?'
        )
        .get(closeKey) as { readonly intentJson: string } | undefined;
      expect(stored?.intentJson).toBe(unversionedCloseIntent);
      nhDamaged.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      nhDamaged.close();
    }

    // Owner read isolates the Sandbox as recoveryRequired instead of accepting the unversioned J1 row.
    const [after] = await listOpenExecutionSandboxesOffMain(fixture.dataRoot);
    expect(after?.sandboxRuntimeId).toBe(sbx.sandboxRuntimeId);
    expect(after?.recoveryRequired).toBe(true);
    expect(after?.recoveryReason).toMatch(/Recovery is required/u);
    expect(after?.participants.find((p) => p.participantId === participantId)).toMatchObject({
      state: 'closing',
      closeDeadlineAt: null,
    });

    // Owner J2 transition with matching closeRef refuses with typed recovery_required (not close-ref mismatch).
    let disposeError: unknown;
    try {
      await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'dispose-participant',
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        participantId,
        closeRef,
        proof: { kind: 'never-sent-pre-t1' },
        lastMemberStop: {
          stopRequestId: 'stop_j1_unversioned',
          stopDeadlineAt: '2099-01-01T00:20:00.000Z',
        },
      });
    } catch (error) {
      disposeError = error;
    }
    expect(disposeError).toBeInstanceOf(OperationError);
    expect(disposeError).toMatchObject({
      code: 'recovery_required',
      status: 409,
      storageCheck: 'participant-close-intent-schema',
    });

    // Direct decoder refuses the same exact unversioned J1 Closing payload with typed recovery_required.
    let parseError: unknown;
    try {
      parseParticipantCloseIntent(unversionedCloseIntent);
    } catch (error) {
      parseError = error;
    }
    expect(parseError).toBeInstanceOf(StorageOperationRefusalError);
    expect(parseError).toMatchObject({
      code: 'recovery_required',
      diagnostic: {
        owner: 'Execution',
        check: 'participant-close-intent-schema',
        stage: 'load',
      },
    });
  });

  it('refuses an unversioned participant Disposed intent with recovery_required through Sandbox owner reads while keeping valid Closing evidence intact', async () => {
    // Contract: docs/core/retained-format-register.json (sp-j2: requires closed v1; unversioned J2 Disposed shape fails closed with recovery_required independently of J1).
    const userId = allocateEntityId('usr');
    const fixture = createStorageFixture([userId]);
    cleanupFns.push(() => fixture.close());
    seedFixtureUsers(fixture);
    const nhPath = attachNanoHost(fixture);

    const creator = await createOwnerAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex',
    });
    const sbx = await setupOnlineHostAndReadySandbox(fixture, {
      userId,
      creator,
      maxActiveTurns: 2,
    });

    const participantId = 'sp_j2_unversioned';
    const closeRef = 'close_j2_unversioned';
    const disposeKey = `sp-j2:${sbx.sandboxRuntimeId}:${participantId}:${closeRef}`;
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: creator.threadId,
      turnId: creator.turnId,
      attemptId: creator.attemptId,
      launchId: creator.launchId,
      agentId: 'codex',
      principalId: userId,
      adapterId: 'codex',
      adapterVersion: '0.180.0',
      runtimeFamily: 'codex',
      imageDigest: IMAGE_DIGEST,
      storageRef: sbx.storageRef,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlotRef: sbx.creatorSlot,
      harnessInstanceId: 'h_j2_unversioned',
      harnessHandleId: 'hnd_j2_unversioned',
      participantId,
      sharing: {
        expectedMembershipRevision: 1,
        expectedCompatibilityKey: sbx.compatKey,
        sharingGroup: SHARING_GROUP_TOKEN,
        exposureDigest: EXPOSURE_DIGEST_SHARED,
        exposureVersion: '2',
        launchSpecDigest: LAUNCH_SPEC_DIGEST,
      },
    });
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'close-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      participantId,
      closeRef,
      closeDeadlineAt: '2099-01-01T00:10:00.000Z',
    });
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'dispose-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      participantId,
      closeRef,
      proof: { kind: 'never-sent-pre-t1' },
      lastMemberStop: {
        stopRequestId: 'stop_j2_unversioned',
        stopDeadlineAt: '2099-01-01T00:20:00.000Z',
      },
    });

    // Healthy v1 baseline before injecting the retired unversioned J2 Disposed shape (J1 remains valid v1).
    const [before] = await listOpenExecutionSandboxesOffMain(fixture.dataRoot);
    expect(before?.recoveryRequired).toBe(false);
    expect(before?.participants.find((p) => p.participantId === participantId)).toMatchObject({
      state: 'disposed',
      closeDeadlineAt: '2099-01-01T00:10:00.000Z',
      unusedReservation: true,
    });
    const fenceBefore = await readSandboxTokenFenceOffMain(fixture.dataRoot, sbx.sandboxRuntimeId);
    expect(fenceBefore.recoveryRequired).toBe(false);
    expect(fenceBefore.disposedParticipants).toEqual([]);

    const unversionedDisposeIntent = JSON.stringify({
      object: 'SandboxParticipant',
      subjectId: participantId,
      edgeId: 'J2',
      nextState: 'Disposed',
    });
    fixture.workspace.close();
    fixture.core.close();
    await shutdownAllCoreStorageClients();
    const nhDamaged = new Database(nhPath);
    try {
      nhDamaged
        .prepare('UPDATE lifecycle_original_commits SET intent_json = ? WHERE original_key = ?')
        .run(unversionedDisposeIntent, disposeKey); // write-time-exception: retired unversioned J2 Disposed intent row cannot be written through current v1 owner transitions
      const stored = nhDamaged
        .prepare(
          'SELECT intent_json AS intentJson FROM lifecycle_original_commits WHERE original_key = ?'
        )
        .get(disposeKey) as { readonly intentJson: string } | undefined;
      expect(stored?.intentJson).toBe(unversionedDisposeIntent);
      nhDamaged.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      nhDamaged.close();
    }

    // Owner read decodes the intact v1 J1 closeDeadlineAt and independently flags recoveryRequired from the unversioned J2 row.
    const [after] = await listOpenExecutionSandboxesOffMain(fixture.dataRoot);
    expect(after?.sandboxRuntimeId).toBe(sbx.sandboxRuntimeId);
    expect(after?.recoveryRequired).toBe(true);
    expect(after?.recoveryReason).toMatch(/Recovery is required/u);
    expect(after?.participants.find((p) => p.participantId === participantId)).toMatchObject({
      state: 'disposed',
      closeDeadlineAt: '2099-01-01T00:10:00.000Z',
    });

    // Owner token-fence read refuses the unversioned J2 row with typed recovery_required.
    let fenceError: unknown;
    try {
      await readSandboxTokenFenceOffMain(fixture.dataRoot, sbx.sandboxRuntimeId);
    } catch (error) {
      fenceError = error;
    }
    expect(fenceError).toBeInstanceOf(OperationError);
    expect(fenceError).toMatchObject({
      code: 'recovery_required',
      status: 409,
      storageCheck: 'participant-dispose-intent-schema',
    });

    // Direct decoder refuses the same exact unversioned J2 Disposed payload with typed recovery_required.
    let parseError: unknown;
    try {
      parseParticipantDisposeIntent(unversionedDisposeIntent);
    } catch (error) {
      parseError = error;
    }
    expect(parseError).toBeInstanceOf(StorageOperationRefusalError);
    expect(parseError).toMatchObject({
      code: 'recovery_required',
      diagnostic: {
        owner: 'Execution',
        check: 'participant-dispose-intent-schema',
        stage: 'load',
      },
    });
  });

  it('isolates a damaged Draining record to that Sandbox only so healthy Sandboxes continue and the damaged Sandbox can still be stopped as a whole', async () => {
    const userId = allocateEntityId('usr');
    const fixture = createStorageFixture([userId]);
    cleanupFns.push(() => fixture.close());
    const nhPath = attachNanoHost(fixture);
    seedActiveUser(fixture.core, userId);
    const tokenId = allocateEntityId('tok');
    seedAccessToken(fixture.core, {
      tokenId,
      ownerUserId: userId,
      workspaceIds: [fixture.workspaceId],
    });

    const damagedCreator = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex-dmg',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const healthyCreator = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex-ok',
      credentialRef: { kind: 'token', id: tokenId },
    });
    const healthyJoiner = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'pi-ok',
      credentialRef: { kind: 'token', id: tokenId },
    });

    const sbxDamaged = await setupOnlineHostAndReadySandbox(fixture, {
      userId,
      creator: damagedCreator,
      maxActiveTurns: 2,
    });
    const sbxHealthy = await setupOnlineHostAndReadySandbox(fixture, {
      userId,
      creator: healthyCreator,
      maxActiveTurns: 2,
    });

    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: sbxHealthy.sandboxRuntimeId,
      sandboxBindingRef: sbxHealthy.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: healthyCreator.threadId,
      turnId: healthyCreator.turnId,
      attemptId: healthyCreator.attemptId,
      launchId: healthyCreator.launchId,
      agentId: 'codex-ok',
      principalId: userId,
      adapterId: 'codex',
      adapterVersion: '0.180.0',
      runtimeFamily: 'codex',
      imageDigest: IMAGE_DIGEST,
      storageRef: sbxHealthy.storageRef,
      attachmentGeneration: sbxHealthy.attachmentGeneration,
      workSlotRef: sbxHealthy.creatorSlot,
      harnessInstanceId: 'h_ok_1',
      harnessHandleId: 'hnd_ok_1',
      participantId: 'sp_ok_1',
      sharing: {
        expectedMembershipRevision: 1,
        expectedCompatibilityKey: sbxHealthy.compatKey,
        sharingGroup: SHARING_GROUP_TOKEN,
        exposureDigest: EXPOSURE_DIGEST_SHARED,
        exposureVersion: '2',
        launchSpecDigest: LAUNCH_SPEC_DIGEST,
      },
    });

    // Put sbxDamaged into Draining, then corrupt ONLY sbxDamaged's sbx-drain: row.
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'begin-drain',
      sandboxRuntimeId: sbxDamaged.sandboxRuntimeId,
      workspaceId: fixture.workspaceId,
      reason: 'member-stop-unproved',
      admittedDeadlines: {},
    });
    fixture.workspace.close();
    fixture.core.close();
    await shutdownAllCoreStorageClients();
    const nhCorrupt = new Database(nhPath);
    nhCorrupt
      .prepare(
        `UPDATE lifecycle_original_commits SET intent_json = '{"schemaVersion":99}' WHERE original_key = ?`
      )
      .run(`sbx-drain:${sbxDamaged.sandboxRuntimeId}`);
    nhCorrupt.close();

    // Listing open Sandboxes succeeds: healthy Sandbox is untouched while damaged Sandbox is isolated!
    const listed = await listOpenExecutionSandboxesOffMain(fixture.dataRoot);
    const dmgSummary = listed.find((s) => s.sandboxRuntimeId === sbxDamaged.sandboxRuntimeId);
    const okSummary = listed.find((s) => s.sandboxRuntimeId === sbxHealthy.sandboxRuntimeId);
    expect(dmgSummary).toMatchObject({
      recoveryRequired: true,
      tokenFenced: true,
      wholeRetirementPinned: true,
      drainState: 'draining',
    });
    expect(dmgSummary?.recoveryReason).toBeTruthy();
    expect(okSummary).toMatchObject({
      recoveryRequired: false,
      tokenFenced: false,
      drainState: 'accepting',
    });

    // Fence read on damaged Sandbox also fails closed without throwing.
    const fenceDmg = await readSandboxTokenFenceOffMain(
      fixture.dataRoot,
      sbxDamaged.sandboxRuntimeId
    );
    expect(fenceDmg).toMatchObject({ fenced: true, recoveryRequired: true });

    // Healthy Sandbox can still be used and admit a joining Worker!
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: sbxHealthy.sandboxRuntimeId,
      sandboxBindingRef: sbxHealthy.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: healthyJoiner.threadId,
      turnId: healthyJoiner.turnId,
      attemptId: healthyJoiner.attemptId,
      launchId: healthyJoiner.launchId,
      agentId: 'pi-ok',
      principalId: userId,
      adapterId: 'pi',
      adapterVersion: '1.11.0',
      runtimeFamily: 'pi',
      imageDigest: IMAGE_DIGEST,
      storageRef: sbxHealthy.storageRef,
      attachmentGeneration: sbxHealthy.attachmentGeneration,
      workSlotRef: 'slot_ok_2',
      harnessInstanceId: 'h_ok_2',
      harnessHandleId: 'hnd_ok_2',
      participantId: 'sp_ok_2',
      sharing: {
        expectedMembershipRevision: okSummary!.membershipRevision,
        expectedCompatibilityKey: sbxHealthy.compatKey,
        sharingGroup: SHARING_GROUP_TOKEN,
        exposureDigest: EXPOSURE_DIGEST_SHARED,
        exposureVersion: '2',
        launchSpecDigest: LAUNCH_SPEC_DIGEST,
      },
    });

    // Damaged Sandbox can STILL be stopped as a whole (begin-stop -> complete-stop with never-admitted proof)!
    const closingDmg = await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'begin-stop',
      sandboxRuntimeId: sbxDamaged.sandboxRuntimeId,
      stopRequestId: 'stop_damaged',
      stopDeadlineAt: '2099-01-01T00:30:00.000Z',
    });
    expect(closingDmg.lifecycleState).toBe('closing');
    const stoppedDmg = await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'complete-stop',
      sandboxRuntimeId: sbxDamaged.sandboxRuntimeId,
      physicalEpoch: PHYSICAL_EPOCH,
      receiptStoreId: RECEIPT_STORE_ID,
      stopProof: { kind: 'never-admitted' },
    });
    expect(stoppedDmg.lifecycleState).toBe('stopped');

    // mark-lost writes schemaVersion 1 on sp-j1-lost: and decodes cleanly without recoveryRequired.
    const lostRes = await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'mark-lost',
      sandboxRuntimeId: sbxHealthy.sandboxRuntimeId,
      reason: 'host-loss',
    });
    expect(lostRes.lifecycleState).toBe('lost');
    const [lostListed] = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).filter(
      (row) => row.sandboxRuntimeId === sbxHealthy.sandboxRuntimeId
    );
    expect(lostListed).toMatchObject({
      lifecycleState: 'lost',
      recoveryRequired: false,
    });
    expect(lostListed?.participants.every((p) => p.closeDeadlineAt !== null)).toBe(true);
    await shutdownAllCoreStorageClients();
    const nhCheckLost = new Database(nhPath, { readonly: true });
    try {
      const lostIntentRows = nhCheckLost
        .prepare(
          `SELECT original_key AS originalKey, intent_json AS intentJson
           FROM lifecycle_original_commits
           WHERE original_key LIKE ?
           ORDER BY original_key ASC`
        )
        .all(`sp-j1-lost:${sbxHealthy.sandboxRuntimeId}:%`) as Array<{
        originalKey: string;
        intentJson: string;
      }>;
      expect(lostIntentRows).toHaveLength(2);
      for (const row of lostIntentRows) {
        const parsed = parseParticipantCloseIntent(row.intentJson);
        expect(parsed.kind).toBe('v1');
      }
    } finally {
      nhCheckLost.close();
    }

    // Non-recovery_required storage errors (not a damaged record) propagate instead of reporting recoveryRequired.
    const nhBreakRead = new Database(nhPath);
    try {
      nhBreakRead.exec(`DROP TABLE lifecycle_original_commits`);
    } finally {
      nhBreakRead.close();
    }
    await expect(listOpenExecutionSandboxesOffMain(fixture.dataRoot)).rejects.toThrow();
    await expect(
      readSandboxTokenFenceOffMain(fixture.dataRoot, sbxHealthy.sandboxRuntimeId)
    ).rejects.toThrow();
  });

  it('refuses a neighbour on a legacy Sandbox (exposure_version = 1) and enforces in-tx readsCore credential parity on join-participant', async () => {
    const userId = allocateEntityId('usr');
    const fixture = createStorageFixture([userId]);
    cleanupFns.push(() => fixture.close());
    attachNanoHost(fixture);
    seedActiveUser(fixture.core, userId);

    const tok1 = allocateEntityId('tok');
    const tok2 = allocateEntityId('tok');
    const sess1 = allocateEntityId('auth');
    seedAccessToken(fixture.core, {
      tokenId: tok1,
      ownerUserId: userId,
      workspaceIds: [fixture.workspaceId],
    });
    seedAccessToken(fixture.core, {
      tokenId: tok2,
      ownerUserId: userId,
      workspaceIds: [fixture.workspaceId],
    });
    seedSession(fixture.core, { sessionId: sess1, userId });

    // 1. Unshared first Worker (omits atomic `sharing` -> writes exposure_version='1') NEVER admits a neighbour.
    const legacyA = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex',
      credentialRef: { kind: 'token', id: tok1 },
    });
    const legacyB = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'pi',
      credentialRef: { kind: 'token', id: tok1 },
    });
    const legacySbx = await setupOnlineHostAndReadySandbox(fixture, {
      userId,
      creator: legacyA,
      maxActiveTurns: 2,
    });
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: legacySbx.sandboxRuntimeId,
      sandboxBindingRef: legacySbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: legacyA.threadId,
      turnId: legacyA.turnId,
      attemptId: legacyA.attemptId,
      launchId: legacyA.launchId,
      agentId: 'codex',
      principalId: userId,
      adapterId: 'codex',
      adapterVersion: '0.180.0',
      runtimeFamily: 'codex',
      imageDigest: IMAGE_DIGEST,
      storageRef: legacySbx.storageRef,
      attachmentGeneration: legacySbx.attachmentGeneration,
      workSlotRef: legacySbx.creatorSlot,
      harnessInstanceId: 'h_leg_a',
      harnessHandleId: 'hnd_leg_a',
      participantId: 'sp_leg_a',
    });
    const [legacySummary] = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).filter(
      (row) => row.sandboxRuntimeId === legacySbx.sandboxRuntimeId
    );
    expect(legacySummary?.participants[0]?.exposureVersion).toBe('1');
    await expect(
      mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'join-participant',
        sandboxRuntimeId: legacySbx.sandboxRuntimeId,
        sandboxBindingRef: legacySbx.sandboxBindingRef,
        workspaceId: fixture.workspaceId,
        threadId: legacyB.threadId,
        turnId: legacyB.turnId,
        attemptId: legacyB.attemptId,
        launchId: legacyB.launchId,
        agentId: 'pi',
        principalId: userId,
        adapterId: 'pi',
        adapterVersion: '1.11.0',
        runtimeFamily: 'pi',
        imageDigest: IMAGE_DIGEST,
        storageRef: legacySbx.storageRef,
        attachmentGeneration: legacySbx.attachmentGeneration,
        workSlotRef: 'slot_leg_b',
        harnessInstanceId: 'h_leg_b',
        harnessHandleId: 'hnd_leg_b',
        participantId: 'sp_leg_b',
        sharing: {
          expectedMembershipRevision: legacySummary!.membershipRevision,
          expectedCompatibilityKey: legacySbx.compatKey,
          sharingGroup: SHARING_GROUP_TOKEN,
          exposureDigest: EXPOSURE_DIGEST_SHARED,
          exposureVersion: '2',
          launchSpecDigest: LAUNCH_SPEC_DIGEST,
        },
      })
    ).rejects.toMatchObject({ code: 'worker_storage_fenced' });

    // 2. Atomic sharing group + in-tx readsCore credential parity on shared Sandbox!
    const s8A = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex',
      credentialRef: { kind: 'token', id: tok1 },
    });
    const s8DiffTok = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'pi',
      credentialRef: { kind: 'token', id: tok2 },
    });
    const s8Session = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'pi',
      credentialRef: { kind: 'session', id: sess1 },
    });
    const s8SameTok = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'pi',
      credentialRef: { kind: 'token', id: tok1 },
    });
    const s8Sbx = await setupOnlineHostAndReadySandbox(fixture, {
      userId,
      creator: s8A,
      maxActiveTurns: 3,
    });
    const joinOnS8 = (
      worker: Awaited<ReturnType<typeof seedAdmittedAttempt>>,
      pid: string,
      hid: string,
      sharing?: {
        readonly expectedMembershipRevision: number;
        readonly expectedCompatibilityKey: string;
        readonly sharingGroup: string;
        readonly exposureDigest: string;
        readonly exposureVersion: '2';
        readonly launchSpecDigest: string;
      }
    ) =>
      mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'join-participant',
        sandboxRuntimeId: s8Sbx.sandboxRuntimeId,
        sandboxBindingRef: s8Sbx.sandboxBindingRef,
        workspaceId: fixture.workspaceId,
        threadId: worker.threadId,
        turnId: worker.turnId,
        attemptId: worker.attemptId,
        launchId: worker.launchId,
        agentId: 'pi',
        principalId: userId,
        adapterId: 'pi',
        adapterVersion: '1.11.0',
        runtimeFamily: 'pi',
        imageDigest: IMAGE_DIGEST,
        storageRef: s8Sbx.storageRef,
        attachmentGeneration: s8Sbx.attachmentGeneration,
        workSlotRef: `slot_${pid}`,
        harnessInstanceId: hid,
        harnessHandleId: `hnd_${pid}`,
        participantId: pid,
        ...(sharing ? { sharing } : {}),
      });

    const validSharing = (expectedMembershipRevision: number) => ({
      expectedMembershipRevision,
      expectedCompatibilityKey: s8Sbx.compatKey,
      sharingGroup: SHARING_GROUP_TOKEN,
      exposureDigest: EXPOSURE_DIGEST_SHARED,
      exposureVersion: '2' as const,
      launchSpecDigest: LAUNCH_SPEC_DIGEST,
    });

    await joinOnS8(s8A, 'sp_s8_a', 'h_s8_a', validSharing(1));
    const [afterS8A] = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).filter(
      (row) => row.sandboxRuntimeId === s8Sbx.sandboxRuntimeId
    );
    const revAfterS8A = afterS8A!.membershipRevision;

    // Omitting atomic `sharing` when a participant is already present -> refused!
    await expect(joinOnS8(s8SameTok, 'sp_no_sharing', 'h_no_sh')).rejects.toMatchObject({
      code: 'worker_storage_fenced',
    });
    // Stale expectedMembershipRevision -> refused!
    await expect(
      joinOnS8(s8SameTok, 'sp_stale_rev', 'h_stale', validSharing(revAfterS8A - 1))
    ).rejects.toMatchObject({ code: 'revision_conflict' });
    // Mismatched sharingGroup -> refused!
    await expect(
      joinOnS8(s8SameTok, 'sp_bad_grp', 'h_bad_grp', {
        ...validSharing(revAfterS8A),
        sharingGroup: SHARING_GROUP_OTHER,
      })
    ).rejects.toMatchObject({ code: 'worker_storage_fenced' });
    // Mismatched exposureDigest -> refused!
    await expect(
      joinOnS8(s8SameTok, 'sp_bad_exp', 'h_bad_exp', {
        ...validSharing(revAfterS8A),
        exposureDigest: EXPOSURE_DIGEST_OTHER,
      })
    ).rejects.toMatchObject({ code: 'worker_storage_fenced' });

    // Different Token of same user -> refused inside join-participant!
    await expect(
      joinOnS8(s8DiffTok, 'sp_diff_tok', 'h_diff', validSharing(revAfterS8A))
    ).rejects.toMatchObject({
      code: 'worker_storage_fenced',
    });
    // Interactive Session vs Token -> refused inside join-participant!
    await expect(
      joinOnS8(s8Session, 'sp_sess', 'h_sess', validSharing(revAfterS8A))
    ).rejects.toMatchObject({
      code: 'worker_storage_fenced',
    });
    // Revoke tok1 in core.sqlite right before join-participant -> refused inside join-participant!
    fixture.core
      .prepare(
        `UPDATE openkit_access_tokens SET status = 'revoked', revoked_at = ? WHERE token_id = ?`
      )
      .run(BASE_TIME, tok1);
    await expect(
      joinOnS8(s8SameTok, 'sp_revoked', 'h_rev', validSharing(revAfterS8A))
    ).rejects.toMatchObject({
      code: 'worker_storage_fenced',
    });
    // Restore tok1 -> exact same active Token & matching atomic sharing metadata succeeds!
    fixture.core
      .prepare(
        `UPDATE openkit_access_tokens SET status = 'active', revoked_at = NULL WHERE token_id = ?`
      )
      .run(tok1);
    await joinOnS8(s8SameTok, 'sp_same_tok', 'h_same', validSharing(revAfterS8A));
    const [listed] = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).filter(
      (row) => row.sandboxRuntimeId === s8Sbx.sandboxRuntimeId
    );
    expect(listed?.activeParticipantCount).toBe(2);
  });

  it('preserves durable Draining state, admitted participant, and past cutoff across deployment backup and restore while allowing concurrent Threads and Workspace archive fencing (Issue #1034)', async () => {
    const provider = await startModelProvider();
    cleanupFns.push(() => provider.close());
    const seeded = await seedWorkers(provider);
    seeded.needHost();
    const { team } = seeded;
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
    const { workspaceId, owner, administrator } = team;

    // Issue #1034: two distinct Threads of one Workspace admit Turns and write concurrently without blocking each other.
    const th1 = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Concurrent 1', visibility: 'workspace' },
        owner.session
      )
    ).id;
    const th2 = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Concurrent 2', visibility: 'workspace' },
        owner.session
      )
    ).id;
    const [reply1, reply2] = await Promise.all([
      core.call(
        'task.start',
        { workspaceId, threadId: th1, input: 'Work on thread 1.' },
        owner.session
      ),
      core.call(
        'task.start',
        { workspaceId, threadId: th2, input: 'Work on thread 2.' },
        owner.session
      ),
    ]);
    expect(reply1.status, JSON.stringify(reply1.body)).toBe(202);
    expect(reply2.status, JSON.stringify(reply2.body)).toBe(202);
    const turn1Id = ok(reply1).turn.id as string;
    const turn2Id = ok(reply2).turn.id as string;
    expect(turn1Id).toBeTruthy();
    expect(turn2Id).toBeTruthy();
    await core.stop();

    // Seed a Draining Sandbox in nanohost/state.sqlite (at 0003) before taking a deployment backup!
    const nhPath = serverStoragePath(team.dataRoot, 'nanohost');
    if (!requireExists(nhPath)) {
      mkdirSync(dirname(nhPath), { recursive: true });
      const nhInit = new Database(nhPath);
      applyServerOwnerJournal(nhInit, 'nanohost', () => new Database(':memory:'));
      nhInit.pragma('wal_checkpoint(TRUNCATE)');
      nhInit.close();
      const coreDb = new Database(coreDbPath(team.dataRoot));
      recordNanoHostDatabase(coreDb);
      coreDb.close();
    }
    const drainedSbxId = allocateEntityId('sbxi');
    const pastDrainedAt = '2026-01-01T10:00:00.000Z';
    const pastCutoffAt = '2026-01-01T10:05:00.000Z';
    const bkpHarnessId = 'hinst_bkp_1';
    const bkpHandleId = 'hnd_bkp_1';
    const bkpParticipantId = 'sp_bkp_1';
    const bkpAttemptId = allocateEntityId('attempt');
    const bkpLaunchId = allocateEntityId('launch');
    const nh = new Database(nhPath);
    nh.prepare(
      `INSERT INTO nanohost_runtime_targets (
         target_id, identity_id, deployment_id, connection_generation,
         predecessor_fenced, ready, fresh_empty, physical_epoch,
         receipt_store_id, observed_at, slot_count, lifecycle_state
       ) VALUES ('nh_bkp', 'nh_bkp', 'dep_bkp', 1, 1, 0, 1, ?, ?, ?, 2, 'Unreachable')`
    ).run(PHYSICAL_EPOCH, RECEIPT_STORE_ID, pastDrainedAt);
    nh.prepare(
      `INSERT INTO sandbox_runtime_records (
         sandbox_runtime_id, runtime_target_id, origin_physical_epoch,
         sandbox_binding_ref, sandbox_integration_binding_ref, sandbox_compatibility_key,
         image_digest, environment_class, max_open_sessions, max_harnesses, max_active_turns,
         lifecycle_state, health_state, drain_state, cleanup_state,
         whole_retirement_pinned, created_at, updated_at, membership_revision
       ) VALUES (?, 'nh_bkp', ?, 'sbind_bkp', 'sibind_bkp', ?, ?, 'default', 4, 2, 2,
                 'open', 'ready', 'draining', 'clean', 1, ?, ?, 2)`
    ).run(
      drainedSbxId,
      PHYSICAL_EPOCH,
      `compat-v2:${'f'.repeat(64)}`,
      IMAGE_DIGEST,
      pastDrainedAt,
      pastDrainedAt
    );
    nh.prepare(
      `INSERT INTO harness_instance_records (
         schema_version, harness_instance_id, sandbox_runtime_id, harness_binding_ref,
         harness_compatibility_key, runtime_family, adapter_id, adapter_version,
         protocol_version, capabilities_json, max_open_sessions, max_active_turns,
         open_session_count, active_turn_count, lifecycle_state, drain_state,
         next_sequence, operation_state, created_at, updated_at
       ) VALUES (1, ?, ?, 'hbind_bkp', 'compat_bkp', 'codex', 'codex', '0.180.0',
                 1, '{}', 2, 1, 1, 1, 'ready', 'accepting', 1, 'idle', ?, ?)`
    ).run(bkpHarnessId, drainedSbxId, pastDrainedAt, pastDrainedAt);
    nh.prepare(
      `INSERT INTO harness_handles (
         schema_version, harness_handle_id, harness_instance_id, launch_id,
         workspace_id, thread_id, binding_compatibility_key, effective_setup_generation,
         native_handle_state, next_turn_sequence, cleanup_state, created_at, updated_at, image_digest
       ) VALUES (1, ?, ?, ?, ?, ?, 'compat_bkp', 1, 'pending', 1, 'clean', ?, ?, ?)`
    ).run(
      bkpHandleId,
      bkpHarnessId,
      bkpLaunchId,
      workspaceId,
      th1,
      pastDrainedAt,
      pastDrainedAt,
      IMAGE_DIGEST
    );
    nh.prepare(
      `INSERT INTO sandbox_participants (
         workspace_id, db_generation, sandbox_id, sandbox_incarnation, participant_id,
         agent_id, thread_id, turn_id, run_occurrence_id, turn_occupied,
         principal_id, role, sharing_group, exposure_digest, exposure_version,
         physical_group_id, original_launch_ref, launch_spec_digest, original_placement_ref,
         attempt_id, volume_id, volume_generation, storage_ref, attachment_generation,
         work_slot_ref, harness_handle_id, harness_instance_id, state, harness_sequence,
         schema_version
       ) VALUES (?, 1, ?, ?, ?, 'codex', ?, ?, ?, 1, ?, 'worker', ?, ?, '2',
                 'pg_bkp', ?, ?, 'place_bkp', ?, NULL, NULL, NULL, NULL,
                 NULL, ?, ?, 'claimed', 1, 1)`
    ).run(
      workspaceId,
      drainedSbxId,
      drainedSbxId,
      bkpParticipantId,
      th1,
      turn1Id,
      bkpAttemptId,
      owner.userId,
      SHARING_GROUP_TOKEN,
      EXPOSURE_DIGEST_SHARED,
      bkpLaunchId,
      LAUNCH_SPEC_DIGEST,
      bkpAttemptId,
      bkpHandleId,
      bkpHarnessId
    );
    const drainIntentJson = JSON.stringify({
      schemaVersion: 1,
      workspaceId,
      dbGeneration: 1,
      sandboxIncarnation: drainedSbxId,
      reason: 'member-stop-unproved',
      drainedAt: pastDrainedAt,
      triggerParticipantId: null,
      admittedParticipants: [
        {
          participantId: bkpParticipantId,
          attemptId: bkpAttemptId,
          turnId: turn1Id,
          deadlineAt: pastCutoffAt,
        },
      ],
    });
    nh.prepare(
      `INSERT INTO lifecycle_original_commits (
         original_key, owner_module, object_name, edge_id, request_id,
         committed_state, intent_json, receipt_digest, committed_at
       ) VALUES (?, 'Execution', 'Sandbox', 'fact', NULL, 'InUse', ?, ?, ?)`
    ).run(`sbx-drain:${drainedSbxId}`, drainIntentJson, sha256Hex(drainIntentJson), pastDrainedAt);
    nh.pragma('wal_checkpoint(TRUNCATE)');
    nh.close();

    // Start Core, create and verify a deployment backup during Draining, then restore to a fresh Data Root!
    const coreBeforeBackup = await startCore({
      dataRoot: team.dataRoot,
      mode: 'server',
      identified: true,
    });
    const { backupId } = ok(
      await coreBeforeBackup.call('backup.create', {}, administrator.session)
    );
    ok(await coreBeforeBackup.call('backup.verify', { backupId }, administrator.session));
    await coreBeforeBackup.stop();

    const backupCopy = await copyRoot(join(`${team.dataRoot}.backups`, backupId));
    const restoredRoot = join(dirname(backupCopy), 'restored-draining');
    cleanupFns.push(() => rmSync(dirname(backupCopy), { recursive: true, force: true }));
    const restoreRes = await runRestoreCommand(
      '--backup-root',
      backupCopy,
      '--data-root',
      restoredRoot,
      '--replaces',
      'none'
    );
    expect(restoreRes.code, restoreRes.output).toBe(0);

    // With no replaced deployment, issue a fresh sign-in for the original owner before boot.
    const password = randomUUID();
    try {
      expect(
        await readBetterAuthOffMain(restoredRoot, { action: 'count', model: 'account' })
      ).toEqual({
        kind: 'count',
        count: 0,
      });
      const now = new Date();
      const issued = await writeBetterAuthOffMain(restoredRoot, {
        kind: 'credential-account-create',
        record: {
          id: allocateEntityId('acct'),
          accountId: owner.userId,
          userId: owner.userId,
          providerId: 'credential',
          password: await hashPassword(password),
          createdAt: now,
          updatedAt: now,
        },
      });
      expect(issued.ok).toBe(true);
    } finally {
      await shutdownCoreStorageClient(restoredRoot);
    }

    // Restored Core starts cleanly where the old Sandbox no longer exists, keeps Draining Sandbox un-reusable,
    // serves both Threads, and Workspace archive still fences subsequent writes cleanly!
    const restoredCore = await startCore({
      dataRoot: restoredRoot,
      mode: 'server',
      identified: true,
    });
    const signIn = await restoredCore.send('/api/auth/sign-in/email', {
      headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
      body: JSON.stringify({ email: owner.email, password }),
    });
    expect(signIn.ok).toBe(true);
    const { user } = (await signIn.json()) as { user: { id: string } };
    expect(user.id).toBe(owner.userId);
    const cookie = signIn.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    const restoredOwner = { session: { cookie } };
    const freshThread = ok(
      await restoredCore.call(
        'thread.create',
        { workspaceId, name: 'After Restore', visibility: 'workspace' },
        restoredOwner.session
      )
    );
    expect(freshThread.id).toBeTruthy();

    // Workspace archive refuses with 409 while the restored Draining Sandbox still holds its claimed participant!
    const blockedByDrainingArchive = await restoredCore.call(
      'workspace.archive',
      { workspaceId },
      restoredOwner.session
    );
    expect(blockedByDrainingArchive.status).toBe(409);

    // On a clean second Workspace without an unresolved Sandbox, Workspace archive refuses while
    // active Turns exist (409) and archives cleanly once they stop, blocking subsequent Thread creation (Issue #1034).
    const cleanWsId = ok(
      await restoredCore.call(
        'workspace.create',
        { name: 'Archive Clean Workspace' },
        restoredOwner.session
      )
    ).id as string;
    const cleanThreadId = ok(
      await restoredCore.call(
        'thread.create',
        { workspaceId: cleanWsId, name: 'Clean Active Thread', visibility: 'workspace' },
        restoredOwner.session
      )
    ).id as string;
    const cleanTurnReply = await restoredCore.call(
      'task.start',
      { workspaceId: cleanWsId, threadId: cleanThreadId, input: 'Active Turn before archive.' },
      restoredOwner.session
    );
    expect(cleanTurnReply.status, JSON.stringify(cleanTurnReply.body)).toBe(202);
    const cleanTurnId = ok(cleanTurnReply).turn.id as string;
    const blockedCleanArchive = await restoredCore.call(
      'workspace.archive',
      { workspaceId: cleanWsId },
      restoredOwner.session
    );
    expect(blockedCleanArchive.status).toBe(409);
    ok(
      await restoredCore.call(
        'turn.interrupt',
        { workspaceId: cleanWsId, threadId: cleanThreadId, turnId: cleanTurnId },
        restoredOwner.session
      )
    );
    ok(
      await restoredCore.call(
        'workspace.archive',
        { workspaceId: cleanWsId },
        restoredOwner.session
      )
    );
    const afterArchive = await restoredCore.call(
      'thread.create',
      { workspaceId: cleanWsId, name: 'Blocked after archive', visibility: 'workspace' },
      restoredOwner.session
    );
    expect(afterArchive.status).toBeGreaterThanOrEqual(400);
    await restoredCore.stop();

    // Unconditionally assert the restored Draining state, admitted participant, and past derived cutoff
    // (automatic post-cutoff ending on restart/restore is covered in the runtime contract suite).
    const openAfterRestore = await listOpenExecutionSandboxesOffMain(restoredRoot);
    const restoredDraining = openAfterRestore.find((s) => s.sandboxRuntimeId === drainedSbxId);
    expect(restoredDraining).toBeDefined();
    expect(restoredDraining!.drainState).toBe('draining');
    expect(restoredDraining!.wholeRetirementPinned).toBe(true);
    expect(restoredDraining!.recoveryRequired).toBe(false);
    expect(restoredDraining!.drainCutoffAt).toBe(pastCutoffAt);
    expect(restoredDraining!.activeParticipantCount).toBe(1);
    expect(restoredDraining!.participants.map((p) => p.participantId)).toEqual([bkpParticipantId]);
    await shutdownAllCoreStorageClients();
  }, 120_000);

  it('keeps disposed-participant sharingGroup and exposureDigest binding on join-participant and readSandboxTokenFence until Sandbox end while permitting compatible slot reuse (A-RUN-7, A-SBX-18, A-SBX-29)', async () => {
    const userId = allocateEntityId('usr');
    const fixture = createStorageFixture([userId]);
    cleanupFns.push(() => fixture.close());
    attachNanoHost(fixture);
    seedActiveUser(fixture.core, userId);

    const tok1 = allocateEntityId('tok');
    const tok2 = allocateEntityId('tok');
    seedAccessToken(fixture.core, {
      tokenId: tok1,
      ownerUserId: userId,
      workspaceIds: [fixture.workspaceId],
    });
    seedAccessToken(fixture.core, {
      tokenId: tok2,
      ownerUserId: userId,
      workspaceIds: [fixture.workspaceId],
    });

    const workerA = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex',
      credentialRef: { kind: 'token', id: tok1 },
    });
    const workerB = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'pi',
      credentialRef: { kind: 'token', id: tok1 },
    });
    const workerWrongGroup = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'pi',
      credentialRef: { kind: 'token', id: tok2 },
    });
    const workerWrongExposure = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'pi',
      credentialRef: { kind: 'token', id: tok1 },
    });
    const workerWarmReuse = await seedAdmittedAttempt(fixture, {
      userId,
      agentId: 'codex',
      credentialRef: { kind: 'token', id: tok1 },
    });

    const sbx = await setupOnlineHostAndReadySandbox(fixture, {
      userId,
      creator: workerA,
      maxActiveTurns: 2,
    });
    const compatKey = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).find(
      (s) => s.sandboxRuntimeId === sbx.sandboxRuntimeId
    )!.sandboxCompatibilityKey;

    const groupA = `sharing-v1:token:${'a'.repeat(64)}`;
    const groupB = `sharing-v1:token:${'b'.repeat(64)}`;
    const exposureA = `sha256:${'1'.repeat(64)}`;
    const exposureB = `sha256:${'2'.repeat(64)}`;

    // 1. Creator A and neighbour B both join with v2 sharing facts.
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerA.threadId,
      turnId: workerA.turnId,
      attemptId: workerA.attemptId,
      launchId: workerA.launchId,
      agentId: 'codex',
      principalId: userId,
      adapterId: 'codex',
      adapterVersion: '0.169.0',
      runtimeFamily: 'codex',
      imageDigest: IMAGE_DIGEST,
      storageRef: sbx.storageRef,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlotRef: sbx.creatorSlot,
      participantId: 'sp_disp_a',
      harnessInstanceId: 'h_disp_a',
      harnessHandleId: 'hnd_disp_a',
      sharing: {
        expectedMembershipRevision: 1,
        expectedCompatibilityKey: compatKey,
        sharingGroup: groupA,
        exposureDigest: exposureA,
        exposureVersion: '2',
        launchSpecDigest: LAUNCH_SPEC_DIGEST,
      },
    });
    const storageBeforeB = (await readWorkerStorageBindingOffMain(
      fixture.dataRoot,
      sbx.storageRef
    ))!;
    const contributorInputB = {
      workspaceId: fixture.workspaceId,
      layout: BASE_LAYOUT,
      responsibleUserId: userId,
      threadId: workerB.threadId,
      purpose: 'work' as const,
    };
    const preparedB = prepareWorkerStorageContributor(
      storageBeforeB,
      contributorInputB,
      BASE_TIME,
      storageBeforeB.attachmentGeneration
    );
    const updatedStorageB = await mutateWorkerStorageBindingOffMain(fixture.dataRoot, {
      kind: 'admit-contributor',
      storageRef: sbx.storageRef,
      expectedRevision: storageBeforeB.revision,
      ...contributorInputB,
      authorizedContributorRefs: [
        ...storageBeforeB.contributors.map((c) => c.contributorRef),
        preparedB.contributorRef,
      ],
    });
    const slotB = updatedStorageB.contributors.find(
      (c) => c.threadId === workerB.threadId
    )!.workSlotRef;
    const revAfterA = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).find(
      (s) => s.sandboxRuntimeId === sbx.sandboxRuntimeId
    )!.membershipRevision;
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerB.threadId,
      turnId: workerB.turnId,
      attemptId: workerB.attemptId,
      launchId: workerB.launchId,
      agentId: 'pi',
      principalId: userId,
      adapterId: 'pi',
      adapterVersion: '1.5.2',
      runtimeFamily: 'pi',
      imageDigest: IMAGE_DIGEST,
      storageRef: sbx.storageRef,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlotRef: slotB,
      participantId: 'sp_surv_b',
      harnessInstanceId: 'h_surv_b',
      harnessHandleId: 'hnd_surv_b',
      sharing: {
        expectedMembershipRevision: revAfterA,
        expectedCompatibilityKey: compatKey,
        sharingGroup: groupA,
        exposureDigest: exposureA,
        exposureVersion: '2',
        launchSpecDigest: LAUNCH_SPEC_DIGEST,
      },
    });

    // 2. Participant A completes cleanly and is disposed while survivor B keeps the Sandbox open.
    const closeRefA = 'close_disp_a_1';
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'close-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      participantId: 'sp_disp_a',
      closeRef: closeRefA,
      closeDeadlineAt: '2026-12-28T10:15:00.000Z',
    });
    await mutateWorkerBackendSessionOffMain(fixture.dataRoot, {
      kind: 'materializing',
      attemptId: workerA.attemptId,
      identity: {
        launchId: workerA.launchId,
        backendKind: 'openshell',
        backendSessionId: sbx.sandboxRuntimeId,
        deploymentId: 'dep_s8',
        packageSnapshotId: workerA.packageSnapshotId,
        runtimeTargetId: sbx.targetId,
        stagingDirectoryRef: `server/runtime/worker-backend-sessions/${workerA.packageSnapshotId}`,
        transientProviderInstanceId: null,
      },
      backendVersion: '1.0.0',
      backendLineage: { kind: 'reference', imageRef: `fixture@${IMAGE_DIGEST}` },
      lineage: {
        workspaceId: fixture.workspaceId,
        threadId: workerA.threadId,
        turnId: workerA.turnId,
      },
      sandboxBindingRef: sbx.sandboxBindingRef,
      observedAt: BASE_TIME,
    });
    const colA = allocateEntityId('col');
    writeMinimalWorkspaceReceipt(fixture.workspace, {
      workspaceId: fixture.workspaceId,
      storageRef: sbx.storageRef,
      scopeDigest: sbx.scopeDigest,
      attachmentGeneration: sbx.attachmentGeneration,
      sandboxId: sbx.sandboxRuntimeId,
      workSlot: sbx.creatorSlot,
      collectionId: colA,
      threadId: workerA.threadId,
      turnId: workerA.turnId,
      launchId: workerA.launchId,
      packageSnapshotId: workerA.packageSnapshotId,
    });
    await recordSandboxReleaseHandoffOffMain(fixture.dataRoot, {
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerA.threadId,
      turnId: workerA.turnId,
      attemptId: workerA.attemptId,
      launchId: workerA.launchId,
      packageSnapshotId: workerA.packageSnapshotId,
      storageRef: sbx.storageRef,
      scopeDigest: sbx.scopeDigest,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlot: sbx.creatorSlot,
      collectionId: colA,
    });
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'dispose-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      participantId: 'sp_disp_a',
      closeRef: closeRefA,
      proof: {
        kind: 'member-stopped',
        physicalEpoch: PHYSICAL_EPOCH,
        receiptStoreId: RECEIPT_STORE_ID,
      },
    });

    // 3. readSandboxTokenFenceOffMain MUST expose the disposed participant's parity facts alongside lone survivor B.
    const fenceView = await readSandboxTokenFenceOffMain(fixture.dataRoot, sbx.sandboxRuntimeId);
    expect(fenceView.fenced).toBe(false);
    expect(fenceView.openParticipants.map((p) => p.participantId)).toEqual(['sp_surv_b']);
    expect(fenceView.disposedParticipants).toEqual([
      {
        participantId: 'sp_disp_a',
        workspaceId: fixture.workspaceId,
        threadId: workerA.threadId,
        sharingGroup: groupA,
        exposureDigest: exposureA,
        exposureVersion: '2',
      },
    ]);

    const revAfterDispose = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).find(
      (s) => s.sandboxRuntimeId === sbx.sandboxRuntimeId
    )!.membershipRevision;

    // 4. Mismatched sharingGroup or exposureDigest refuses on join-participant.
    await expect(
      mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'join-participant',
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        sandboxBindingRef: sbx.sandboxBindingRef,
        workspaceId: fixture.workspaceId,
        threadId: workerWrongGroup.threadId,
        turnId: workerWrongGroup.turnId,
        attemptId: workerWrongGroup.attemptId,
        launchId: workerWrongGroup.launchId,
        agentId: 'pi',
        principalId: userId,
        adapterId: 'pi',
        adapterVersion: '1.5.2',
        runtimeFamily: 'pi',
        imageDigest: IMAGE_DIGEST,
        storageRef: sbx.storageRef,
        attachmentGeneration: sbx.attachmentGeneration,
        workSlotRef: sbx.creatorSlot,
        participantId: 'sp_wrong_group',
        harnessInstanceId: 'h_wrong_group',
        harnessHandleId: 'hnd_wrong_group',
        sharing: {
          expectedMembershipRevision: revAfterDispose,
          expectedCompatibilityKey: compatKey,
          sharingGroup: groupB,
          exposureDigest: exposureA,
          exposureVersion: '2',
          launchSpecDigest: LAUNCH_SPEC_DIGEST,
        },
      })
    ).rejects.toMatchObject({ code: 'worker_storage_fenced' });

    await expect(
      mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
        kind: 'join-participant',
        sandboxRuntimeId: sbx.sandboxRuntimeId,
        sandboxBindingRef: sbx.sandboxBindingRef,
        workspaceId: fixture.workspaceId,
        threadId: workerWrongExposure.threadId,
        turnId: workerWrongExposure.turnId,
        attemptId: workerWrongExposure.attemptId,
        launchId: workerWrongExposure.launchId,
        agentId: 'pi',
        principalId: userId,
        adapterId: 'pi',
        adapterVersion: '1.5.2',
        runtimeFamily: 'pi',
        imageDigest: IMAGE_DIGEST,
        storageRef: sbx.storageRef,
        attachmentGeneration: sbx.attachmentGeneration,
        workSlotRef: sbx.creatorSlot,
        participantId: 'sp_wrong_exposure',
        harnessInstanceId: 'h_wrong_exposure',
        harnessHandleId: 'hnd_wrong_exposure',
        sharing: {
          expectedMembershipRevision: revAfterDispose,
          expectedCompatibilityKey: compatKey,
          sharingGroup: groupA,
          exposureDigest: exposureB,
          exposureVersion: '2',
          launchSpecDigest: LAUNCH_SPEC_DIGEST,
        },
      })
    ).rejects.toMatchObject({ code: 'worker_storage_fenced' });

    // 5. Compatible joiner reuses Participant A's freed slot cleanly while disposed Participant A remains tracked!
    fixture.core
      .prepare(
        "UPDATE scheduler_execution_attempts SET disposition = 'not_accepted' WHERE attempt_id = ?"
      )
      .run(workerWarmReuse.attemptId);
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'join-participant',
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      sandboxBindingRef: sbx.sandboxBindingRef,
      workspaceId: fixture.workspaceId,
      threadId: workerWarmReuse.threadId,
      turnId: workerWarmReuse.turnId,
      attemptId: workerWarmReuse.attemptId,
      launchId: workerWarmReuse.launchId,
      agentId: 'codex',
      principalId: userId,
      adapterId: 'codex',
      adapterVersion: '0.169.0',
      runtimeFamily: 'codex',
      imageDigest: IMAGE_DIGEST,
      storageRef: sbx.storageRef,
      attachmentGeneration: sbx.attachmentGeneration,
      workSlotRef: sbx.creatorSlot,
      participantId: 'sp_warm_reuse',
      harnessInstanceId: 'h_warm_reuse',
      harnessHandleId: 'hnd_warm_reuse',
      sharing: {
        expectedMembershipRevision: revAfterDispose,
        expectedCompatibilityKey: compatKey,
        sharingGroup: groupA,
        exposureDigest: exposureA,
        exposureVersion: '2',
        launchSpecDigest: LAUNCH_SPEC_DIGEST,
      },
    });
    const afterWarm = await readSandboxTokenFenceOffMain(fixture.dataRoot, sbx.sandboxRuntimeId);
    expect(afterWarm.openParticipants.map((p) => p.participantId)).toEqual([
      'sp_surv_b',
      'sp_warm_reuse',
    ]);
    expect(afterWarm.disposedParticipants).toEqual([
      {
        participantId: 'sp_disp_a',
        workspaceId: fixture.workspaceId,
        threadId: workerA.threadId,
        sharingGroup: groupA,
        exposureDigest: exposureA,
        exposureVersion: '2',
      },
    ]);

    // The Turn ends before contributor admission or delivery. J2 retains the reservation,
    // but only A's actual exposure can constrain B or a later joiner.
    const unused = {
      sandboxRuntimeId: sbx.sandboxRuntimeId,
      participantId: 'sp_warm_reuse',
      closeRef: `pre-t1:sp_warm_reuse:${workerWarmReuse.attemptId}`,
    };
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'close-participant',
      ...unused,
      closeDeadlineAt: '2099-01-01T00:10:00.000Z',
    });
    await mutateExecutionSandboxLifecycleOffMain(fixture.dataRoot, {
      kind: 'dispose-participant',
      ...unused,
      proof: { kind: 'never-sent-pre-t1' },
    });
    const afterRefusal = await readSandboxTokenFenceOffMain(fixture.dataRoot, sbx.sandboxRuntimeId);
    expect(afterRefusal.disposedParticipants).toEqual(afterWarm.disposedParticipants);
    const current = (await listOpenExecutionSandboxesOffMain(fixture.dataRoot)).find(
      (s) => s.sandboxRuntimeId === sbx.sandboxRuntimeId
    )!;
    expect(current.participants).toContainEqual(
      expect.objectContaining({
        participantId: unused.participantId,
        state: 'disposed',
        unusedReservation: true,
      })
    );
  });
});

function requireExists(path: string): boolean {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
}
