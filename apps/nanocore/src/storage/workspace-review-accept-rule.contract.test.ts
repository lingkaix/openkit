// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { filesSyncStorageOperations } from '../files/files-storage-operations.js';
import type { WorkspaceSnapshotPair } from '../files/workspace-collect-wire.js';
import {
  recordUnavailableWorkerFiles,
  type WorkspaceCollectionIdentity,
} from '../files/workspace-snapshot-chain.js';
import { executionCaptureKey } from '../runtime/execution-turn-storage-ops.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { storageBesideCore } from '../test-support/storage-beside-core.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { serverStoragePath } from './fs-layout.js';
import { CORE_CALLER } from './storage-caller.js';
import {
  openCoreDbBesideCore,
  openWorkspaceDbBesideCore,
} from './test-support/databases-beside-core.js';
import { fenceHost } from './test-support/fenced-host.js';
import { workspaceTarget } from './workspace-target.js';

/*
 * Accepting a review never loses files that can still arrive (`A-STO-122`):
 * An accept on a place P waits exactly while some Worker of P in a non-Stopped Sandbox still owes
 * its files record and can still produce it (or, on a Fenced Host, while Core still holds the
 * Host's answer for it). Every read is scoped to P and refuses with actionable words.
 */

const SAMPLE_DIFF = Buffer.from(
  [
    'diff --git a/notes/report.md b/notes/report.md',
    'new file mode 100644',
    'index 0000000..1111111',
    '--- /dev/null',
    '+++ b/notes/report.md',
    '@@ -0,0 +1,2 @@',
    '+Line one',
    '+Line two',
    '',
  ].join('\n')
);

const SECOND_DIFF = Buffer.from(
  [
    'diff --git a/notes/report.md b/notes/report.md',
    'index 1111111..2222222 100644',
    '--- a/notes/report.md',
    '+++ b/notes/report.md',
    '@@ -1,2 +1,3 @@',
    ' Line one',
    ' Line two',
    '+Line three',
    '',
  ].join('\n')
);

type Session = Awaited<ReturnType<typeof seedTeam>>['owner']['session'];
const NOW = '2026-12-25T00:00:00.000Z';
const SCOPE_DIGEST = `sha256:${'a'.repeat(64)}`;

function snapshot(hexChar: string): WorkspaceSnapshotPair {
  return {
    tree: hexChar.repeat(40),
    manifest: hexChar.repeat(40),
  };
}

function seedHost(
  dataRoot: string,
  input: { readonly targetId: string; readonly lifecycleState: string }
): void {
  const db = new Database(serverStoragePath(dataRoot, 'nanohost'));
  try {
    db.prepare(
      `INSERT INTO nanohost_runtime_targets (
         target_id, identity_id, deployment_id, connection_generation,
         predecessor_fenced, ready, fresh_empty, physical_epoch, receipt_store_id,
         observed_at, slot_count, last_fresh_ready_at, vault_epoch_fence_json,
         lifecycle_state, reattach_pending
       ) VALUES (?, ?, 'dep_accept', 1, 0, ?, 0, 'epoch_1', ?, ?, 1, NULL, NULL, ?, 0)
       ON CONFLICT(target_id) DO UPDATE SET
         lifecycle_state = excluded.lifecycle_state,
         ready = excluded.ready`
    ).run(
      input.targetId,
      `id_${input.targetId}`,
      input.lifecycleState === 'Online' ? 1 : 0,
      'b'.repeat(64),
      NOW,
      input.lifecycleState
    );
  } finally {
    db.close();
  }
}

function seedVolume(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly storageRef: string;
    readonly targetId: string;
    readonly workSlot: string;
    readonly state: 'attached' | 'idle' | 'purged' | 'unknown';
    readonly sandboxBindingRef: string | null;
  }
): void {
  const db = new Database(serverStoragePath(dataRoot, 'nanohost'));
  try {
    db.prepare(
      `INSERT OR REPLACE INTO worker_storage_bindings (
         storage_ref, runtime_target_id, deployment_id, workspace_id, scope_digest,
         layout_digest, layout_family, layout_version, platform_os, platform_architecture,
         owner_uid, owner_gid, working_directory, targets_json, revision,
         attachment_generation, state, current_work_slot_ref, current_sandbox_binding_ref,
         created_at, updated_at, purged_at, schema_version, writer_hold
       ) VALUES (?, ?, 'dep_accept', ?, ?, ?, NULL, NULL, 'linux', 'x64', 1000, 1000, '/work', '[]', 1, 1, ?, ?, ?, ?, ?, ?, 1, 0)`
    ).run(
      input.storageRef,
      input.targetId,
      input.workspaceId,
      SCOPE_DIGEST,
      SCOPE_DIGEST,
      input.state,
      input.sandboxBindingRef ? input.workSlot : null,
      input.sandboxBindingRef,
      NOW,
      NOW,
      input.state === 'purged' ? NOW : null
    );
  } finally {
    db.close();
  }
}

function seedSandbox(
  dataRoot: string,
  input: {
    readonly sandboxRuntimeId: string;
    readonly sandboxBindingRef: string;
    readonly targetId: string;
    readonly lifecycleState: 'allocating' | 'open' | 'closing' | 'stopped' | 'lost';
  }
): void {
  const db = new Database(serverStoragePath(dataRoot, 'nanohost'));
  try {
    const isLost = input.lifecycleState === 'lost';
    db.prepare(
      `INSERT OR REPLACE INTO sandbox_runtime_records (
         sandbox_runtime_id, runtime_target_id, origin_physical_epoch,
         sandbox_binding_ref, sandbox_integration_binding_ref, sandbox_compatibility_key,
         image_digest, environment_class, max_open_sessions, max_harnesses, max_active_turns,
         lifecycle_state, health_state, drain_state, cleanup_state,
         created_at, updated_at, membership_revision, whole_retirement_pinned
       ) VALUES (?, ?, 'epoch_1', ?, ?, 'compat_accept', 'sha256:img', 'default', 2, 2, 1, ?, ?, ?, ?, ?, ?, 1, 0)`
    ).run(
      input.sandboxRuntimeId,
      input.targetId,
      input.sandboxBindingRef,
      `int_${input.sandboxRuntimeId}`,
      input.lifecycleState,
      isLost ? 'unknown' : 'ready',
      isLost || input.lifecycleState === 'closing' ? 'draining' : 'accepting',
      isLost ? 'unknown' : 'clean',
      NOW,
      NOW
    );
  } finally {
    db.close();
  }
}

function seedAttemptAndMember(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly attemptId: string;
    readonly launchId: string;
    readonly packageSnapshotId: string;
    readonly storageRef: string;
    readonly workSlot: string;
    readonly targetId: string;
    readonly sandboxRuntimeId: string;
    readonly sandboxBindingRef: string;
    readonly includeParticipant: boolean;
    readonly includeBackend?: boolean;
    readonly disposition?: 'accepted' | 'not_accepted' | 'unknown';
  }
): void {
  const coreDb = openCoreDbBesideCore(dataRoot);
  try {
    const queueEntryId = `qe_${input.attemptId}`;
    coreDb.sqlite
      .prepare(
        `INSERT OR REPLACE INTO scheduler_admission_entries (
           schema_version, backend_id, input_hash, queue_entry_id, request_id,
           trigger_actor_json, server_admin_token_id, credential_ref_json,
           workspace_cwd, workspace_roots_json, workspace_id, thread_id, turn_id,
           input_id, input_digest, worker_storage_choice_json, requested_agent_id,
           profile_ref, model_id, reasoning_effort, enqueued_at, status, denial_reason
         ) VALUES (1, 'nanohost', ?, ?, NULL, ?, NULL, NULL, NULL, '[]', ?, ?, ?, 'in_1', ?, NULL, 'worker', NULL, NULL, NULL, ?, 'admitted', NULL)`
      )
      .run(
        `hash_${input.attemptId}`,
        queueEntryId,
        JSON.stringify({ kind: 'user', id: input.userId }),
        input.workspaceId,
        input.threadId,
        input.turnId,
        '0'.repeat(64),
        NOW
      );
    coreDb.sqlite
      .prepare(
        `INSERT OR REPLACE INTO scheduler_execution_attempts (
           schema_version, attempt_id, queue_entry_id, workspace_id, thread_id, turn_id,
           launch_id, input_ref, binding_ref, phase, disposition, operation_id,
           deadline, terminal_cause, created_at, input_obligations_json, loopback_digests_json
         ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, NULL, 'open', ?, NULL, NULL, NULL, ?, NULL, NULL)`
      )
      .run(
        input.attemptId,
        queueEntryId,
        input.workspaceId,
        input.threadId,
        input.turnId,
        input.launchId,
        input.packageSnapshotId,
        input.disposition ?? 'accepted',
        NOW
      );
  } finally {
    coreDb.sqlite.close();
  }

  const nhDb = new Database(serverStoragePath(dataRoot, 'nanohost'));
  try {
    if (input.includeParticipant) {
      nhDb
        .prepare(
          `INSERT OR REPLACE INTO sandbox_participants (
             workspace_id, db_generation, sandbox_id, sandbox_incarnation, participant_id,
             agent_id, thread_id, turn_id, run_occurrence_id, turn_occupied,
             principal_id, role, sharing_group, exposure_digest, exposure_version,
             physical_group_id, original_launch_ref, launch_spec_digest, original_placement_ref,
             attempt_id, harness_handle_id, harness_instance_id, harness_sequence,
             volume_id, volume_generation, storage_ref, attachment_generation, work_slot_ref,
             state, schema_version
           ) VALUES (?, 1, ?, ?, ?, 'worker', ?, ?, ?, 1, ?, 'worker', 'grp_1', ?, '1', 'grp_1', ?, ?, ?, ?, ?, 'hinst_1', 1, ?, 1, ?, 1, ?, 'claimed', 1)`
        )
        .run(
          input.workspaceId,
          `sbx_${input.sandboxRuntimeId}`,
          input.sandboxRuntimeId,
          `part_${input.attemptId}`,
          input.threadId,
          input.turnId,
          input.attemptId,
          input.userId,
          'f'.repeat(64),
          input.launchId,
          'e'.repeat(64),
          `worker_backend_sessions:${input.attemptId}`,
          input.attemptId,
          `hnd_${input.attemptId}`,
          `vol_${input.storageRef}`,
          input.storageRef,
          input.workSlot
        );
    }
    if (input.includeBackend !== false) {
      nhDb
        .prepare(
          `INSERT OR REPLACE INTO worker_backend_sessions (
             schema_version, attempt_id, workspace_id, thread_id, turn_id, launch_id,
             package_snapshot_id, backend_kind, deployment_id, runtime_target_id,
             origin_physical_epoch, backend_lineage_json, sandbox_binding_ref,
             backend_session_id, staging_directory_ref, workspace_handoff_state,
             state, created_at, updated_at
           ) VALUES (1, ?, ?, ?, ?, ?, ?, 'nanohost', 'dep_accept', ?, 'epoch_1', '{}', ?, ?, '/tmp/stage', 'pending', 'running', ?, ?)`
        )
        .run(
          input.attemptId,
          input.workspaceId,
          input.threadId,
          input.turnId,
          input.launchId,
          input.packageSnapshotId,
          input.targetId,
          input.sandboxBindingRef,
          input.sandboxRuntimeId,
          NOW,
          NOW
        );
    }
  } finally {
    nhDb.close();
  }
}

/**
 * The Worker told Core that it is done. While its files are owed, Core then keeps its Sandbox open until the
 * Host can give them. Core closes any other open Sandbox that no running job owns, also at its start.
 */
function seedWorkerIsDone(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly launchId: string;
    readonly packageSnapshotId: string;
  }
): void {
  const db = new Database(serverStoragePath(dataRoot, 'nanohost'));
  try {
    db.prepare(
      `INSERT INTO worker_control_records (
         workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
         operation, record_key, record_json, accepted_at, schema_version
       ) VALUES (?, ?, ?, ?, ?, 'final_status', 'final_status', '{"status":"completed"}', ?, 1)`
    ).run(
      input.workspaceId,
      input.threadId,
      input.turnId,
      input.launchId,
      input.packageSnapshotId,
      NOW
    );
  } finally {
    db.close();
  }
}

function seedHeldCaptureAnswer(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly targetId: string;
    readonly sandboxRuntimeId: string;
    readonly attemptId: string;
    readonly launchId: string;
    readonly packageSnapshotId: string;
    readonly storageRef: string;
    readonly workSlot: string;
  }
): void {
  const { collectionId, transferId } = executionCaptureKey(
    {
      workspaceId: input.workspaceId,
      sandboxRuntimeId: input.sandboxRuntimeId,
      attemptId: input.attemptId,
      launchId: input.launchId,
      packageSnapshotId: input.packageSnapshotId,
      storageRef: input.storageRef,
      attachmentGeneration: 1,
      workSlot: input.workSlot,
    },
    1
  );
  const spec = {
    operation: 'collect',
    incarnationId: input.sandboxRuntimeId,
    sandboxId: input.sandboxRuntimeId,
    mode: 'capture',
    storageRef: input.storageRef,
    scopeDigest: SCOPE_DIGEST,
    attachmentGeneration: 1,
    workSlot: input.workSlot,
    collectionId,
    acceptedBase: snapshot('3'),
    lastCaptured: snapshot('4'),
    hasCredentialChecks: false,
    attemptNonce: 'nonce_held_1',
  };
  const lastStatus = {
    id: transferId,
    kind: 'transfer',
    phase: 'succeeded',
    attempt: 1,
    result: { outcome: 'candidate' },
  };
  const epochId = allocateEntityId('hepoch');
  const coreDb = openCoreDbBesideCore(dataRoot);
  try {
    coreDb.sqlite
      .prepare(
        `INSERT OR REPLACE INTO host_desired_objects (
           target_id, object_id, kind, want, spec_json, spec_digest, desired_revision,
           ever_contacted, origin_epoch_id, settlement_meta_json, created_at, updated_at,
           last_observed_epoch, last_observed_seq, last_observed_attempt, last_status_json,
           settled_at, forgotten_at, schema_version
         ) VALUES (?, ?, 'transfer', 'run', ?, ?, 1, 2, NULL, ?, ?, ?, ?, 1, 0, ?, ?, NULL, 1)`
      )
      .run(
        input.targetId,
        transferId,
        JSON.stringify(spec),
        sha256CanonicalJson(spec),
        JSON.stringify({
          stagedExport: null,
          stagedCollect: null,
          runSentRevision: 1,
          absentSentRevision: null,
          forgetSentRevision: null,
          refusedEvidence: [],
        }),
        NOW,
        NOW,
        epochId,
        JSON.stringify(lastStatus),
        NOW
      );
  } finally {
    coreDb.sqlite.close();
  }
}

describe('accepting a review never loses files that can still arrive (A-STO-122)', () => {
  let provider: ModelProvider;
  let team: Awaited<ReturnType<typeof seedTeam>>;

  beforeAll(async () => {
    provider = await startModelProvider();
    team = await seedTeam();
    const setup = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
    await configureModelProvider(setup, team.administrator.session, provider);
    await setup.stop();
  });

  afterAll(async () => {
    await shutdownAllCoreStorageClients();
    await disposeCores();
    await provider?.close();
  });

  async function bootFreshCore(): Promise<{
    core: Core;
    workspaceId: string;
    owner: Awaited<ReturnType<typeof seedTeam>>['owner'];
    member: Awaited<ReturnType<typeof seedTeam>>['member'];
  }> {
    const dataRoot = await copyRoot(team.dataRoot);
    // Ensure nanohost.sqlite schema exists on this dataRoot.
    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    return { core, workspaceId: team.workspaceId, owner: team.owner, member: team.member };
  }

  async function createThreadAndTurns(
    core: Core,
    workspaceId: string,
    actor: Awaited<ReturnType<typeof seedTeam>>['owner'],
    visibility: 'workspace' | 'private',
    count: number
  ): Promise<{ threadId: string; turnIds: string[] }> {
    const threadId = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: `Slot ${randomUUID().slice(0, 6)}`, visibility },
        actor.session
      )
    ).id as string;
    const turnIds: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const reqId = randomUUID();
      const res = ok(
        await core.call(
          'thread.message-append',
          { workspaceId, threadId, text: `Turn ${i + 1}`, requestId: reqId },
          actor.session,
          reqId
        )
      );
      turnIds.push(res.turnId as string);
    }
    return { threadId, turnIds };
  }

  async function publishReviewForTurn(
    core: Core,
    input: {
      readonly workspaceId: string;
      readonly threadId: string;
      readonly turnId: string;
      readonly storageRef: string;
      readonly workSlot: string;
      readonly sandboxRuntimeId: string;
      readonly attemptId: string;
      readonly launchId: string;
      readonly packageSnapshotId: string;
      readonly base: WorkspaceSnapshotPair;
      readonly previousHead?: WorkspaceSnapshotPair;
      readonly head: WorkspaceSnapshotPair;
      readonly diff?: Buffer;
      readonly skipBaseline?: boolean;
    },
    ownerSession: Session
  ): Promise<{ reviewId: string; identity: WorkspaceCollectionIdentity }> {
    const { collectionId } = executionCaptureKey(
      {
        workspaceId: input.workspaceId,
        sandboxRuntimeId: input.sandboxRuntimeId,
        attemptId: input.attemptId,
        launchId: input.launchId,
        packageSnapshotId: input.packageSnapshotId,
        storageRef: input.storageRef,
        attachmentGeneration: 1,
        workSlot: input.workSlot,
      },
      1
    );
    const identity: WorkspaceCollectionIdentity = {
      workspaceId: input.workspaceId,
      storageRef: input.storageRef,
      scopeDigest: SCOPE_DIGEST,
      workSlot: input.workSlot,
      attachmentGeneration: 1,
      sandboxId: input.sandboxRuntimeId,
      collectionId,
      launchId: input.launchId,
      threadId: input.threadId,
      turnId: input.turnId,
      packageSnapshotId: input.packageSnapshotId,
    };
    const target = await workspaceTarget(core.dataRoot, input.workspaceId, { access: 'write' });
    const client = storageBesideCore(core.dataRoot);
    if (!input.skipBaseline) {
      await client.write(target, filesSyncStorageOperations.ops.baselinePublish, {
        workspaceId: input.workspaceId,
        caller: CORE_CALLER,
        baseline: { action: 'initialize', identity },
      });
      await client.write(target, filesSyncStorageOperations.ops.baselinePublish, {
        workspaceId: input.workspaceId,
        caller: CORE_CALLER,
        baseline: {
          action: 'accept',
          identity,
          head: input.base,
          expectedTree: input.base.tree,
          acceptedCommit: null,
        },
      });
    }
    const diff = input.diff ?? SAMPLE_DIFF;
    await client.write(target, filesSyncStorageOperations.ops.capturePublish, {
      workspaceId: input.workspaceId,
      caller: CORE_CALLER,
      capture: {
        action: 'accept',
        identity,
        source: null,
        result: {
          outcome: 'candidate',
          previousHead: input.previousHead ?? input.base,
          head: input.head,
          acceptedBase: input.base,
          unstable: false,
          sha256: `sha256:${createHash('sha256').update(diff).digest('hex')}`,
          byteLength: diff.byteLength,
        },
        idleAnchor: null,
      },
      candidateBytes: diff,
    });
    const turnChanges = ok(
      await core.call(
        'sync.turn-changes',
        { workspaceId: input.workspaceId, threadId: input.threadId, turnId: input.turnId },
        ownerSession
      )
    );
    return { reviewId: turnChanges.review.reviewId as string, identity };
  }

  async function decideAccept(core: Core, workspaceId: string, reviewId: string, session: Session) {
    const reqId = randomUUID();
    return core.call(
      'sync.review-decide',
      { workspaceId, reviewId, decision: 'accepted', requestId: reqId },
      session,
      reqId
    );
  }

  it('accepts while the Turn Sandbox is still open when no member owes files, waits while a second member in the open Sandbox owes files, and hides private blocking Turn IDs', async () => {
    const { core, workspaceId, owner, member } = await bootFreshCore();
    const { threadId, turnIds } = await createThreadAndTurns(
      core,
      workspaceId,
      owner,
      'workspace',
      2
    );
    const [turn1, turn2] = turnIds as [string, string];
    const priv = await createThreadAndTurns(core, workspaceId, owner, 'private', 1);
    const [privTurn] = priv.turnIds as [string];

    const storageRef = allocateEntityId('wst');
    const workSlot = 'slot_clean_open_1';
    const targetId = 'tgt_clean_open_1';
    const sandboxRuntimeId = allocateEntityId('sbxi');
    const sandboxBindingRef = 'sbx_bind_open_1';
    const launch1 = allocateEntityId('launch');
    const launch2 = allocateEntityId('launch');
    const privLaunch = allocateEntityId('launch');

    seedHost(core.dataRoot, { targetId, lifecycleState: 'Online' });
    seedVolume(core.dataRoot, {
      workspaceId,
      storageRef,
      targetId,
      workSlot,
      state: 'attached',
      sandboxBindingRef,
    });
    seedAttemptAndMember(core.dataRoot, {
      workspaceId,
      userId: owner.userId,
      threadId,
      turnId: turn1,
      attemptId: 'att_open_1',
      launchId: launch1,
      packageSnapshotId: 'pkg_open_1',
      storageRef,
      workSlot,
      targetId,
      sandboxRuntimeId,
      sandboxBindingRef,
      includeParticipant: true,
    });
    // A private member of the same open Sandbox owes its files on P -> blocks accept!
    seedAttemptAndMember(core.dataRoot, {
      workspaceId,
      userId: owner.userId,
      threadId: priv.threadId,
      turnId: privTurn,
      attemptId: 'att_open_priv',
      launchId: privLaunch,
      packageSnapshotId: 'pkg_open_priv',
      storageRef,
      workSlot,
      targetId,
      sandboxRuntimeId,
      sandboxBindingRef,
      includeParticipant: true,
    });
    seedWorkerIsDone(core.dataRoot, {
      workspaceId,
      threadId: priv.threadId,
      turnId: privTurn,
      launchId: privLaunch,
      packageSnapshotId: 'pkg_open_priv',
    });
    // The Sandbox comes last, so Core never sees it without the member that keeps it open.
    // Core asks the last member only. The members have the same time, so `att_open_priv` must sort last by name.
    seedSandbox(core.dataRoot, {
      sandboxRuntimeId,
      sandboxBindingRef,
      targetId,
      lifecycleState: 'open',
    });

    const { reviewId } = await publishReviewForTurn(
      core,
      {
        workspaceId,
        threadId,
        turnId: turn1,
        storageRef,
        workSlot,
        sandboxRuntimeId,
        attemptId: 'att_open_1',
        launchId: launch1,
        packageSnapshotId: 'pkg_open_1',
        base: snapshot('1'),
        head: snapshot('2'),
      },
      owner.session
    );

    // Member cannot read private Thread -> gets general actionable copy without privTurn; owner sees privTurn.
    const memberBlocked = await decideAccept(core, workspaceId, reviewId, member.session);
    expect(memberBlocked.status).toBe(409);
    expect(memberBlocked.body.code).toBe('slot_collection_active');
    expect(memberBlocked.body.message).toBe(
      'Another run may still change or deliver files here. Accept after its files are collected; its changes will be in a newer review.'
    );
    expect(JSON.stringify(memberBlocked.body)).not.toContain(privTurn);

    const ownerBlocked = await decideAccept(core, workspaceId, reviewId, owner.session);
    expect(ownerBlocked.status).toBe(409);
    expect(ownerBlocked.body.code).toBe('slot_collection_active');
    expect(ownerBlocked.body.message).toBe(
      `Turn ${privTurn} may still change or deliver files here. Accept after its files are collected; its changes will be in a newer review.`
    );

    // Once the private member records its unavailable files outcome, add a visible member turn2, verify it blocks, then settle turn2 too.
    const wsDb = openWorkspaceDbBesideCore(core.dataRoot, workspaceId);
    try {
      const tx = {
        get: <T>(sql: string, ...params: unknown[]) =>
          wsDb.sqlite.prepare(sql).get(...params) as T | undefined,
        all: <T>(sql: string, ...params: unknown[]) =>
          wsDb.sqlite.prepare(sql).all(...params) as T[],
        run: (sql: string, ...params: unknown[]) => wsDb.sqlite.prepare(sql).run(...params),
      };
      const { collectionId: privColId } = executionCaptureKey(
        {
          workspaceId,
          sandboxRuntimeId,
          attemptId: 'att_open_priv',
          launchId: privLaunch,
          packageSnapshotId: 'pkg_open_priv',
          storageRef,
          attachmentGeneration: 1,
          workSlot,
        },
        1
      );
      recordUnavailableWorkerFiles(
        tx,
        {
          workspaceId,
          storageRef,
          scopeDigest: SCOPE_DIGEST,
          workSlot,
          attachmentGeneration: 1,
          sandboxId: sandboxRuntimeId,
          collectionId: privColId,
          launchId: privLaunch,
          threadId: priv.threadId,
          turnId: privTurn,
          packageSnapshotId: 'pkg_open_priv',
        },
        'host_could_not_read',
        NOW
      );
    } finally {
      wsDb.sqlite.close();
    }

    // Add turn2 with disposition 'not_accepted' (never worked) -> must NOT block!
    seedAttemptAndMember(core.dataRoot, {
      workspaceId,
      userId: owner.userId,
      threadId,
      turnId: turn2,
      attemptId: 'att_open_2_never',
      launchId: launch2,
      packageSnapshotId: 'pkg_open_2_never',
      storageRef,
      workSlot,
      targetId,
      sandboxRuntimeId,
      sandboxBindingRef,
      includeParticipant: true,
      disposition: 'not_accepted',
    });

    // The Sandbox did not end and is still attached to P, Turn 1 has its record, private member has its record,
    // Turn 2 was not_accepted -> Standard 1: accept MUST succeed (200)!
    const accepted = ok(await decideAccept(core, workspaceId, reviewId, owner.session));
    expect(accepted.review.status).toBe('accepted');
  }, 60_000);

  it('Lost/Stopping Sandbox waits, Fenced Host waits ONLY while Core holds the Host answer, and succeeds once stored or when no answer is held', async () => {
    const { core, workspaceId, owner } = await bootFreshCore();
    const { threadId, turnIds } = await createThreadAndTurns(
      core,
      workspaceId,
      owner,
      'workspace',
      2
    );
    const [turn1, turn2] = turnIds as [string, string];

    const storageRef = allocateEntityId('wst');
    const workSlot = 'slot_clean_fenced_1';
    const targetId = 'tgt_clean_fenced_1';
    const sandboxRuntimeId = allocateEntityId('sbxi');
    const sandboxBindingRef = 'sbx_bind_fenced_1';
    const launch1 = allocateEntityId('launch');
    const launch2 = allocateEntityId('launch');

    seedHost(core.dataRoot, { targetId, lifecycleState: 'Unreachable' });
    seedVolume(core.dataRoot, {
      workspaceId,
      storageRef,
      targetId,
      workSlot,
      state: 'attached',
      sandboxBindingRef,
    });
    seedSandbox(core.dataRoot, {
      sandboxRuntimeId,
      sandboxBindingRef,
      targetId,
      lifecycleState: 'lost',
    });
    seedAttemptAndMember(core.dataRoot, {
      workspaceId,
      userId: owner.userId,
      threadId,
      turnId: turn1,
      attemptId: 'att_fenced_1',
      launchId: launch1,
      packageSnapshotId: 'pkg_fenced_1',
      storageRef,
      workSlot,
      targetId,
      sandboxRuntimeId,
      sandboxBindingRef,
      includeParticipant: true,
    });

    const { reviewId } = await publishReviewForTurn(
      core,
      {
        workspaceId,
        threadId,
        turnId: turn1,
        storageRef,
        workSlot,
        sandboxRuntimeId,
        attemptId: 'att_fenced_1',
        launchId: launch1,
        packageSnapshotId: 'pkg_fenced_1',
        base: snapshot('3'),
        head: snapshot('4'),
      },
      owner.session
    );

    // Turn 2 is an uncollected member of the Lost Sandbox while Host is Unreachable -> waits!
    seedAttemptAndMember(core.dataRoot, {
      workspaceId,
      userId: owner.userId,
      threadId,
      turnId: turn2,
      attemptId: 'att_fenced_2',
      launchId: launch2,
      packageSnapshotId: 'pkg_fenced_2',
      storageRef,
      workSlot,
      targetId,
      sandboxRuntimeId,
      sandboxBindingRef,
      includeParticipant: true,
    });

    const blockedLost = await decideAccept(core, workspaceId, reviewId, owner.session);
    expect(blockedLost.status).toBe(409);
    expect(blockedLost.body.code).toBe('slot_collection_active');
    expect(blockedLost.body.message).toBe(
      `The Host that holds these files cannot be reached right now, so files from Turn ${turn2} may still arrive. Accept after the Host is back, or ask an administrator.`
    );
    expect(blockedLost.body.message).not.toMatch(/fence/i);

    // AR1: When the Host is Online and the Sandbox is only stopping (`closing`),
    // Core must NOT falsely claim the Host is unreachable or suggest fencing.
    seedHost(core.dataRoot, { targetId, lifecycleState: 'Online' });
    seedSandbox(core.dataRoot, {
      sandboxRuntimeId,
      sandboxBindingRef,
      targetId,
      lifecycleState: 'closing',
    });
    const blockedStoppingOnline = await decideAccept(core, workspaceId, reviewId, owner.session);
    expect(blockedStoppingOnline.status).toBe(409);
    expect(blockedStoppingOnline.body.code).toBe('slot_collection_active');
    expect(blockedStoppingOnline.body.message).toBe(
      `Core is still finishing cleanup and file collection for Turn ${turn2}. Accept after it finishes; any remaining changes will be in a newer review.`
    );
    expect(blockedStoppingOnline.body.message).not.toMatch(/cannot be reached|fence/i);

    // AR1: When the Host is Online and the Sandbox is `lost` (reconciling after reconnect),
    // Core must NOT falsely claim the Host cannot be reached or suggest fencing.
    seedSandbox(core.dataRoot, {
      sandboxRuntimeId,
      sandboxBindingRef,
      targetId,
      lifecycleState: 'lost',
    });
    const blockedLostOnline = await decideAccept(core, workspaceId, reviewId, owner.session);
    expect(blockedLostOnline.status).toBe(409);
    expect(blockedLostOnline.body.code).toBe('slot_collection_active');
    expect(blockedLostOnline.body.message).toBe(
      `Core is still confirming that the Sandbox of Turn ${turn2} has ended, so its files may still arrive. Try again later, or ask an administrator.`
    );
    expect(blockedLostOnline.body.message).not.toMatch(/cannot be reached|fence/i);

    // Host becomes Fenced, BUT Core ALREADY holds a succeeded Host capture answer for Turn 2 ->
    // Standard 2: Fenced Host MUST NOT lift the guard while Core still holds the unstored answer!
    seedHost(core.dataRoot, { targetId, lifecycleState: 'Fenced' });
    seedHeldCaptureAnswer(core.dataRoot, {
      workspaceId,
      targetId,
      sandboxRuntimeId,
      attemptId: 'att_fenced_2',
      launchId: launch2,
      packageSnapshotId: 'pkg_fenced_2',
      storageRef,
      workSlot,
    });

    const blockedFencedWithAnswer = await decideAccept(core, workspaceId, reviewId, owner.session);
    expect(blockedFencedWithAnswer.status).toBe(409);
    expect(blockedFencedWithAnswer.body.code).toBe('slot_collection_active');
    expect(blockedFencedWithAnswer.body.message).toBe(
      `Core is still storing files that it received from Turn ${turn2}. Try again in a moment.`
    );

    // Once Core stores that answer (or when a Fenced Host has no held answer), accept succeeds!
    const { collectionId: col2 } = executionCaptureKey(
      {
        workspaceId,
        sandboxRuntimeId,
        attemptId: 'att_fenced_2',
        launchId: launch2,
        packageSnapshotId: 'pkg_fenced_2',
        storageRef,
        attachmentGeneration: 1,
        workSlot,
      },
      1
    );
    const target = await workspaceTarget(core.dataRoot, workspaceId, { access: 'write' });
    await storageBesideCore(core.dataRoot).write(
      target,
      filesSyncStorageOperations.ops.capturePublish,
      {
        workspaceId,
        caller: CORE_CALLER,
        capture: {
          action: 'accept',
          identity: {
            workspaceId,
            storageRef,
            scopeDigest: SCOPE_DIGEST,
            workSlot,
            attachmentGeneration: 1,
            sandboxId: sandboxRuntimeId,
            collectionId: col2,
            launchId: launch2,
            threadId,
            turnId: turn2,
            packageSnapshotId: 'pkg_fenced_2',
          },
          source: null,
          result: { outcome: 'no_new_head', unstable: false },
          idleAnchor: null,
        },
        candidateBytes: null,
      }
    );

    const acceptedAfterStore = ok(await decideAccept(core, workspaceId, reviewId, owner.session));
    expect(acceptedAfterStore.review.status).toBe('accepted');

    // A second Host is lost, and Core holds no answer of it. The accept waits until an administrator
    // decides that this Host never comes back.
    const slotB = await createThreadAndTurns(core, workspaceId, owner, 'workspace', 2);
    const [bTurn1, bTurn2] = slotB.turnIds as [string, string];
    const targetB = 'tgt_clean_fenced_b';
    const storageB = allocateEntityId('wst');
    const workSlotB = 'slot_clean_fenced_b';
    const sbxB = allocateEntityId('sbxi');
    const bindB = 'sbx_bind_fenced_b';
    const bLaunch1 = allocateEntityId('launch');
    const bLaunch2 = allocateEntityId('launch');

    seedHost(core.dataRoot, { targetId: targetB, lifecycleState: 'Unreachable' });
    seedVolume(core.dataRoot, {
      workspaceId,
      storageRef: storageB,
      targetId: targetB,
      workSlot: workSlotB,
      state: 'attached',
      sandboxBindingRef: bindB,
    });
    seedSandbox(core.dataRoot, {
      sandboxRuntimeId: sbxB,
      sandboxBindingRef: bindB,
      targetId: targetB,
      lifecycleState: 'lost',
    });
    const { reviewId: reviewB } = await publishReviewForTurn(
      core,
      {
        workspaceId,
        threadId: slotB.threadId,
        turnId: bTurn1,
        storageRef: storageB,
        workSlot: workSlotB,
        sandboxRuntimeId: sbxB,
        attemptId: 'att_fenced_b1',
        launchId: bLaunch1,
        packageSnapshotId: 'pkg_fenced_b1',
        base: snapshot('5'),
        head: snapshot('6'),
      },
      owner.session
    );
    seedAttemptAndMember(core.dataRoot, {
      workspaceId,
      userId: owner.userId,
      threadId: slotB.threadId,
      turnId: bTurn2,
      attemptId: 'att_fenced_b2',
      launchId: bLaunch2,
      packageSnapshotId: 'pkg_fenced_b2',
      storageRef: storageB,
      workSlot: workSlotB,
      targetId: targetB,
      sandboxRuntimeId: sbxB,
      sandboxBindingRef: bindB,
      includeParticipant: true,
    });
    const blockedB = await decideAccept(core, workspaceId, reviewB, owner.session);
    expect(blockedB.body.code).toBe('slot_collection_active');
    await fenceHost(core.dataRoot, targetB, owner.userId);
    const acceptedFencedNoAnswer = ok(
      await decideAccept(core, workspaceId, reviewB, owner.session)
    );
    expect(acceptedFencedNoAnswer.review.status).toBe('accepted');
  }, 60_000);

  it('earlier Worker ended under an older release without a files record (stopped Sandbox, with and without participant row) and deleted/lost storage do NOT block accept', async () => {
    const { core, workspaceId, owner } = await bootFreshCore();
    const targetId = 'tgt_clean_legacy';
    seedHost(core.dataRoot, { targetId, lifecycleState: 'Online' });

    // Case A: Stopped Sandbox WITH participant row (e.g. rc.4 without unavailable row), Online Host, idle storage.
    const slotA = await createThreadAndTurns(core, workspaceId, owner, 'workspace', 2);
    const [aTurn1, aTurn2] = slotA.turnIds as [string, string];
    const storageA = allocateEntityId('wst');
    const workSlotA = 'slot_clean_legacy_a';
    const sbxStoppedA = allocateEntityId('sbxi');
    seedVolume(core.dataRoot, {
      workspaceId,
      storageRef: storageA,
      targetId,
      workSlot: workSlotA,
      state: 'idle',
      sandboxBindingRef: null,
    });
    seedSandbox(core.dataRoot, {
      sandboxRuntimeId: sbxStoppedA,
      sandboxBindingRef: 'bind_stopped_a',
      targetId,
      lifecycleState: 'stopped',
    });
    seedAttemptAndMember(core.dataRoot, {
      workspaceId,
      userId: owner.userId,
      threadId: slotA.threadId,
      turnId: aTurn1,
      attemptId: 'att_leg_a1',
      launchId: allocateEntityId('launch'),
      packageSnapshotId: 'pkg_leg_a1',
      storageRef: storageA,
      workSlot: workSlotA,
      targetId,
      sandboxRuntimeId: sbxStoppedA,
      sandboxBindingRef: 'bind_stopped_a',
      includeParticipant: true,
    });
    // Earlier Turn 2 ended with NO files record in a Stopped Sandbox.
    seedAttemptAndMember(core.dataRoot, {
      workspaceId,
      userId: owner.userId,
      threadId: slotA.threadId,
      turnId: aTurn2,
      attemptId: 'att_leg_a2',
      launchId: allocateEntityId('launch'),
      packageSnapshotId: 'pkg_leg_a2',
      storageRef: storageA,
      workSlot: workSlotA,
      targetId,
      sandboxRuntimeId: sbxStoppedA,
      sandboxBindingRef: 'bind_stopped_a',
      includeParticipant: true,
    });
    const { reviewId: reviewA } = await publishReviewForTurn(
      core,
      {
        workspaceId,
        threadId: slotA.threadId,
        turnId: aTurn1,
        storageRef: storageA,
        workSlot: workSlotA,
        sandboxRuntimeId: sbxStoppedA,
        attemptId: 'att_leg_a1',
        launchId: allocateEntityId('launch'),
        packageSnapshotId: 'pkg_leg_a1',
        base: snapshot('7'),
        head: snapshot('8'),
      },
      owner.session
    );
    expect(ok(await decideAccept(core, workspaceId, reviewA, owner.session)).review.status).toBe(
      'accepted'
    );

    // Case B: Earlier Worker without ANY participant row (v0.1.1) and NO files record, Online Host.
    const slotB = await createThreadAndTurns(core, workspaceId, owner, 'workspace', 2);
    const [bTurn1, bTurn2] = slotB.turnIds as [string, string];
    const storageB = allocateEntityId('wst');
    const workSlotB = 'slot_clean_legacy_b';
    const sbxStoppedB = allocateEntityId('sbxi');
    const bLaunch2 = allocateEntityId('launch');
    seedVolume(core.dataRoot, {
      workspaceId,
      storageRef: storageB,
      targetId,
      workSlot: workSlotB,
      state: 'attached',
      sandboxBindingRef: 'bind_stopped_b',
    });
    seedSandbox(core.dataRoot, {
      sandboxRuntimeId: sbxStoppedB,
      sandboxBindingRef: 'bind_stopped_b',
      targetId,
      lifecycleState: 'stopped',
    });
    const nhDbB = new Database(serverStoragePath(core.dataRoot, 'nanohost'));
    try {
      nhDbB
        .prepare(
          `INSERT OR REPLACE INTO worker_storage_contributors (
             contributor_ref, storage_ref, attachment_generation, workspace_id,
             responsible_user_id, thread_id, reservation_launch_id, purpose, work_slot_ref, created_at
           ) VALUES ('contrib_leg_b2', ?, 1, ?, ?, ?, ?, 'work', ?, ?)`
        )
        .run(storageB, workspaceId, owner.userId, slotB.threadId, bLaunch2, workSlotB, NOW); // write-time-exception: simulates legacy v0.1.1 contributor row without sandbox_participants; current owner cannot produce a participantless stopped-sandbox member
    } finally {
      nhDbB.close();
    }
    seedAttemptAndMember(core.dataRoot, {
      workspaceId,
      userId: owner.userId,
      threadId: slotB.threadId,
      turnId: bTurn2,
      attemptId: 'att_leg_b2',
      launchId: bLaunch2,
      packageSnapshotId: 'pkg_leg_b2',
      storageRef: storageB,
      workSlot: workSlotB,
      targetId,
      sandboxRuntimeId: sbxStoppedB,
      sandboxBindingRef: 'bind_stopped_b',
      includeParticipant: false,
      includeBackend: true,
    });
    const { reviewId: reviewB } = await publishReviewForTurn(
      core,
      {
        workspaceId,
        threadId: slotB.threadId,
        turnId: bTurn1,
        storageRef: storageB,
        workSlot: workSlotB,
        sandboxRuntimeId: sbxStoppedB,
        attemptId: 'att_leg_b1',
        launchId: allocateEntityId('launch'),
        packageSnapshotId: 'pkg_leg_b1',
        base: snapshot('9'),
        head: snapshot('a'),
      },
      owner.session
    );
    expect(ok(await decideAccept(core, workspaceId, reviewB, owner.session)).review.status).toBe(
      'accepted'
    );

    // Case C: Storage purged or lost (no non-Stopped Sandbox holds it) -> accepts cleanly.
    for (const volumeState of ['purged', 'unknown'] as const) {
      const slotC = await createThreadAndTurns(core, workspaceId, owner, 'workspace', 1);
      const [cTurn1] = slotC.turnIds as [string];
      const storageC = allocateEntityId('wst');
      const workSlotC = `slot_clean_${volumeState}`;
      seedVolume(core.dataRoot, {
        workspaceId,
        storageRef: storageC,
        targetId,
        workSlot: workSlotC,
        state: volumeState,
        sandboxBindingRef: null,
      });
      const { reviewId: reviewC } = await publishReviewForTurn(
        core,
        {
          workspaceId,
          threadId: slotC.threadId,
          turnId: cTurn1,
          storageRef: storageC,
          workSlot: workSlotC,
          sandboxRuntimeId: allocateEntityId('sbxi'),
          attemptId: `att_${volumeState}`,
          launchId: allocateEntityId('launch'),
          packageSnapshotId: `pkg_${volumeState}`,
          base: snapshot(volumeState === 'purged' ? 'b' : 'd'),
          head: snapshot(volumeState === 'purged' ? 'c' : 'e'),
        },
        owner.session
      );
      expect(ok(await decideAccept(core, workspaceId, reviewC, owner.session)).review.status).toBe(
        'accepted'
      );
    }
  }, 60_000);

  it('damaged rows elsewhere in the Workspace do NOT block P, unreadable state ON P refuses with recovery_required, and superseded / base_changed give actionable copy', async () => {
    const { core, workspaceId, owner } = await bootFreshCore();
    const { threadId, turnIds } = await createThreadAndTurns(
      core,
      workspaceId,
      owner,
      'workspace',
      2
    );
    const [turn1, turn2] = turnIds as [string, string];

    const storageRef = allocateEntityId('wst');
    const workSlot = 'slot_clean_scope_1';
    const targetId = 'tgt_clean_scope_1';
    seedHost(core.dataRoot, { targetId, lifecycleState: 'Online' });
    seedVolume(core.dataRoot, {
      workspaceId,
      storageRef,
      targetId,
      workSlot,
      state: 'idle',
      sandboxBindingRef: null,
    });

    const { reviewId: review1 } = await publishReviewForTurn(
      core,
      {
        workspaceId,
        threadId,
        turnId: turn1,
        storageRef,
        workSlot,
        sandboxRuntimeId: allocateEntityId('sbxi'),
        attemptId: 'att_scope_1',
        launchId: allocateEntityId('launch'),
        packageSnapshotId: 'pkg_scope_1',
        base: snapshot('1'),
        head: snapshot('2'),
      },
      owner.session
    );

    // Plant damaged scheduler_admission_entries JSON AND a corrupted transfer on ANOTHER storageRef.
    const coreDb = openCoreDbBesideCore(core.dataRoot);
    try {
      coreDb.sqlite
        .prepare(
          `INSERT INTO scheduler_admission_entries (
             schema_version, backend_id, input_hash, queue_entry_id, request_id,
             trigger_actor_json, server_admin_token_id, credential_ref_json,
             workspace_cwd, workspace_roots_json, workspace_id, thread_id, turn_id,
             input_id, input_digest, worker_storage_choice_json, requested_agent_id,
             profile_ref, model_id, reasoning_effort, enqueued_at, status, denial_reason
           ) VALUES (1, 'nanohost', 'hash_corrupt_elsewhere', 'qe_corrupt_elsewhere', NULL, ?, NULL, NULL, NULL, '[]', ?, ?, ?, 'in_1', ?, '{corrupt-json', 'worker', NULL, NULL, NULL, ?, 'admitted', NULL)`
        )
        .run(
          JSON.stringify({ kind: 'user', id: owner.userId }),
          workspaceId,
          threadId,
          turn2,
          '0'.repeat(64),
          NOW
        );
      coreDb.sqlite
        .prepare(
          `INSERT INTO host_desired_objects (
             target_id, object_id, kind, want, spec_json, spec_digest, desired_revision,
             ever_contacted, origin_epoch_id, settlement_meta_json, created_at, updated_at,
             last_observed_epoch, last_observed_seq, last_observed_attempt, last_status_json,
             settled_at, forgotten_at, schema_version
           ) VALUES ('tgt_other', 'xfer_corrupt_other', 'transfer', 'run', '{}', ?, 1, 1, NULL, NULL, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, 1)`
        )
        .run(`sha256:${'d'.repeat(64)}`, NOW, NOW);
    } finally {
      coreDb.sqlite.close();
    }

    // Neither damaged row touches P -> accept on P succeeds (200)!
    expect(ok(await decideAccept(core, workspaceId, review1, owner.session)).review.status).toBe(
      'accepted'
    );

    // Now test unreadable state ON P itself (corrupted held capture status JSON on P's Fenced Host)
    // -> MUST refuse with 409 recovery_required and repair copy!
    const slotBad = await createThreadAndTurns(core, workspaceId, owner, 'workspace', 2);
    const [badT1, badT2] = slotBad.turnIds as [string, string];
    const badStorage = allocateEntityId('wst');
    const badSlot = 'slot_clean_bad_p';
    const badTarget = 'tgt_clean_bad_p';
    const badSbx = allocateEntityId('sbxi');
    const badLaunch2 = allocateEntityId('launch');
    seedHost(core.dataRoot, { targetId: badTarget, lifecycleState: 'Fenced' });
    seedVolume(core.dataRoot, {
      workspaceId,
      storageRef: badStorage,
      targetId: badTarget,
      workSlot: badSlot,
      state: 'attached',
      sandboxBindingRef: 'bind_bad_p',
    });
    seedSandbox(core.dataRoot, {
      sandboxRuntimeId: badSbx,
      sandboxBindingRef: 'bind_bad_p',
      targetId: badTarget,
      lifecycleState: 'lost',
    });
    const { reviewId: badReview } = await publishReviewForTurn(
      core,
      {
        workspaceId,
        threadId: slotBad.threadId,
        turnId: badT1,
        storageRef: badStorage,
        workSlot: badSlot,
        sandboxRuntimeId: badSbx,
        attemptId: 'att_bad_p1',
        launchId: allocateEntityId('launch'),
        packageSnapshotId: 'pkg_bad_p1',
        base: snapshot('3'),
        head: snapshot('4'),
      },
      owner.session
    );
    seedAttemptAndMember(core.dataRoot, {
      workspaceId,
      userId: owner.userId,
      threadId: slotBad.threadId,
      turnId: badT2,
      attemptId: 'att_bad_p2',
      launchId: badLaunch2,
      packageSnapshotId: 'pkg_bad_p2',
      storageRef: badStorage,
      workSlot: badSlot,
      targetId: badTarget,
      sandboxRuntimeId: badSbx,
      sandboxBindingRef: 'bind_bad_p',
      includeParticipant: true,
    });
    const { transferId: badTransferId } = executionCaptureKey(
      {
        workspaceId,
        sandboxRuntimeId: badSbx,
        attemptId: 'att_bad_p2',
        launchId: badLaunch2,
        packageSnapshotId: 'pkg_bad_p2',
        storageRef: badStorage,
        attachmentGeneration: 1,
        workSlot: badSlot,
      },
      1
    );
    const coreDbBad = openCoreDbBesideCore(core.dataRoot);
    try {
      coreDbBad.sqlite
        .prepare(
          `INSERT INTO host_desired_objects (
             target_id, object_id, kind, want, spec_json, spec_digest, desired_revision,
             ever_contacted, origin_epoch_id, settlement_meta_json, created_at, updated_at,
             last_observed_epoch, last_observed_seq, last_observed_attempt, last_status_json,
             settled_at, forgotten_at, schema_version
           ) VALUES (?, ?, 'transfer', 'run', '{}', ?, 1, 2, NULL, NULL, ?, ?, NULL, NULL, NULL, '{}', ?, NULL, 1)`
        )
        .run(badTarget, badTransferId, `sha256:${'e'.repeat(64)}`, NOW, NOW, NOW);
    } finally {
      coreDbBad.sqlite.close();
    }
    const unreadable = await decideAccept(core, workspaceId, badReview, owner.session);
    expect(unreadable.status).toBe(409);
    expect(unreadable.body.code).toBe('recovery_required');
    expect(unreadable.body.message).toBe(
      'Core cannot read the state of the Sandbox that holds these files. An operator must repair it.'
    );
    // AR3: Operator log records the closed check name for unreadable state, without private IDs.
    expect(core.output()).toContain('Workspace review accept needs recovery.');
    expect(core.output()).toContain('place-sandbox-state-unreadable');
    expect(core.output()).not.toContain(badT2);
    expect(core.output()).not.toContain(badReview);

    // Superseded review actionable copy.
    const slotSup = await createThreadAndTurns(core, workspaceId, owner, 'workspace', 2);
    const [supT1, supT2] = slotSup.turnIds as [string, string];
    const supStorage = allocateEntityId('wst');
    const supSlot = 'slot_clean_sup';
    const supSbx = allocateEntityId('sbxi');
    const { reviewId: supR1 } = await publishReviewForTurn(
      core,
      {
        workspaceId,
        threadId: slotSup.threadId,
        turnId: supT1,
        storageRef: supStorage,
        workSlot: supSlot,
        sandboxRuntimeId: supSbx,
        attemptId: 'att_sup_1',
        launchId: allocateEntityId('launch'),
        packageSnapshotId: 'pkg_sup_1',
        base: snapshot('5'),
        head: snapshot('6'),
      },
      owner.session
    );
    await publishReviewForTurn(
      core,
      {
        workspaceId,
        threadId: slotSup.threadId,
        turnId: supT2,
        storageRef: supStorage,
        workSlot: supSlot,
        sandboxRuntimeId: supSbx,
        attemptId: 'att_sup_2',
        launchId: allocateEntityId('launch'),
        packageSnapshotId: 'pkg_sup_2',
        base: snapshot('5'),
        previousHead: snapshot('6'),
        head: snapshot('7'),
        diff: SECOND_DIFF,
        skipBaseline: true,
      },
      owner.session
    );
    const superseded = await decideAccept(core, workspaceId, supR1, owner.session);
    expect(superseded.status).toBe(409);
    expect(superseded.body.code).toBe('review_superseded');
    expect(superseded.body.message).toBe(
      'Newer files arrived on this place. Open the newer review; it includes these changes.'
    );

    // Base changed actionable copy (move cursor accepted_base directly behind the latest review).
    const slotBase = await createThreadAndTurns(core, workspaceId, owner, 'workspace', 1);
    const [baseT1] = slotBase.turnIds as [string];
    const baseStorage = allocateEntityId('wst');
    const baseSlot = 'slot_clean_base';
    const { reviewId: baseReview } = await publishReviewForTurn(
      core,
      {
        workspaceId,
        threadId: slotBase.threadId,
        turnId: baseT1,
        storageRef: baseStorage,
        workSlot: baseSlot,
        sandboxRuntimeId: allocateEntityId('sbxi'),
        attemptId: 'att_base_1',
        launchId: allocateEntityId('launch'),
        packageSnapshotId: 'pkg_base_1',
        base: snapshot('8'),
        head: snapshot('9'),
      },
      owner.session
    );
    const wsDbBase = openWorkspaceDbBesideCore(core.dataRoot, workspaceId);
    try {
      wsDbBase.sqlite
        .prepare(
          `UPDATE workspace_snapshot_cursors
           SET accepted_base_json = ?
           WHERE workspace_id = ? AND storage_ref = ? AND work_slot = ?`
        )
        .run(JSON.stringify(snapshot('f')), workspaceId, baseStorage, baseSlot);
    } finally {
      wsDbBase.sqlite.close();
    }
    const baseChanged = await decideAccept(core, workspaceId, baseReview, owner.session);
    expect(baseChanged.status).toBe(409);
    expect(baseChanged.body.code).toBe('base_changed');
    expect(baseChanged.body.message).toBe(
      "This place's accepted files changed after you opened this review. Open the current review."
    );
  }, 60_000);

  it('a later not-collected (unavailable) record on P does NOT supersede the earlier review or block accept', async () => {
    const { core, workspaceId, owner } = await bootFreshCore();
    const { threadId, turnIds } = await createThreadAndTurns(
      core,
      workspaceId,
      owner,
      'workspace',
      2
    );
    const [turn1, turn2] = turnIds as [string, string];

    const storageRef = allocateEntityId('wst');
    const workSlot = 'slot_clean_unavailable_precision';
    const targetId = 'tgt_clean_unavail';
    const sandboxRuntimeId = allocateEntityId('sbxi');
    const sandboxBindingRef = `bind_${sandboxRuntimeId}`;
    const launch1 = allocateEntityId('launch');
    const launch2 = allocateEntityId('launch');

    seedHost(core.dataRoot, { targetId, lifecycleState: 'Online' });
    seedVolume(core.dataRoot, {
      workspaceId,
      storageRef,
      targetId,
      workSlot,
      state: 'attached',
      sandboxBindingRef,
    });
    seedSandbox(core.dataRoot, {
      sandboxRuntimeId,
      sandboxBindingRef,
      targetId,
      lifecycleState: 'open',
    });
    seedAttemptAndMember(core.dataRoot, {
      workspaceId,
      userId: owner.userId,
      threadId,
      turnId: turn1,
      attemptId: 'att_unavail_1',
      launchId: launch1,
      packageSnapshotId: 'pkg_unavail_1',
      storageRef,
      workSlot,
      targetId,
      sandboxRuntimeId,
      sandboxBindingRef,
      includeParticipant: true,
    });

    const { reviewId } = await publishReviewForTurn(
      core,
      {
        workspaceId,
        threadId,
        turnId: turn1,
        storageRef,
        workSlot,
        sandboxRuntimeId,
        attemptId: 'att_unavail_1',
        launchId: launch1,
        packageSnapshotId: 'pkg_unavail_1',
        base: snapshot('a'),
        head: snapshot('b'),
      },
      owner.session
    );

    // Later Turn 2 runs on the same slot and records a "not collected" (`unavailable`) outcome.
    seedAttemptAndMember(core.dataRoot, {
      workspaceId,
      userId: owner.userId,
      threadId,
      turnId: turn2,
      attemptId: 'att_unavail_2',
      launchId: launch2,
      packageSnapshotId: 'pkg_unavail_2',
      storageRef,
      workSlot,
      targetId,
      sandboxRuntimeId,
      sandboxBindingRef,
      includeParticipant: true,
    });
    const { collectionId: col2 } = executionCaptureKey({
      workspaceId,
      sandboxRuntimeId,
      attemptId: 'att_unavail_2',
      launchId: launch2,
      packageSnapshotId: 'pkg_unavail_2',
      storageRef,
      attachmentGeneration: 1,
      workSlot,
    });
    const wsDb = openWorkspaceDbBesideCore(core.dataRoot, workspaceId);
    try {
      const tx = {
        get: <T>(sql: string, ...params: unknown[]) =>
          wsDb.sqlite.prepare(sql).get(...params) as T | undefined,
        all: <T>(sql: string, ...params: unknown[]) =>
          wsDb.sqlite.prepare(sql).all(...params) as T[],
        run: (sql: string, ...params: unknown[]) => wsDb.sqlite.prepare(sql).run(...params),
      };
      recordUnavailableWorkerFiles(
        tx,
        {
          workspaceId,
          storageRef,
          scopeDigest: SCOPE_DIGEST,
          workSlot,
          attachmentGeneration: 1,
          sandboxId: sandboxRuntimeId,
          collectionId: col2,
          launchId: launch2,
          threadId,
          turnId: turn2,
          packageSnapshotId: 'pkg_unavail_2',
        },
        'host_could_not_read',
        NOW
      );
    } finally {
      wsDb.sqlite.close();
    }

    // Turn 1's review MUST NOT be marked superseded by Turn 2's not-collected record.
    const turn1Changes = ok(
      await core.call('sync.turn-changes', { workspaceId, threadId, turnId: turn1 }, owner.session)
    );
    expect(turn1Changes.review).toMatchObject({
      reviewId,
      status: 'pending',
      superseded: false,
    });

    // Accepting Turn 1's review MUST succeed (200) rather than sending the person to a non-existent review.
    const accepted = ok(await decideAccept(core, workspaceId, reviewId, owner.session));
    expect(accepted.review.status).toBe('accepted');
  }, 60_000);

  it('an uncollected Worker on slot B of the same storage does NOT block accepting a review on slot A', async () => {
    const { core, workspaceId, owner } = await bootFreshCore();
    const { threadId, turnIds } = await createThreadAndTurns(
      core,
      workspaceId,
      owner,
      'workspace',
      2
    );
    const [turnA, turnB] = turnIds as [string, string];

    const sharedStorageRef = allocateEntityId('wst');
    const slotA = 'slot_ar2_a';
    const slotB = 'slot_ar2_b';
    const targetId = 'tgt_ar2_slots';
    const sandboxRuntimeId = allocateEntityId('sbxi');
    const sandboxBindingRef = `bind_${sandboxRuntimeId}`;
    const launchA = allocateEntityId('launch');
    const launchB = allocateEntityId('launch');

    seedHost(core.dataRoot, { targetId, lifecycleState: 'Online' });
    seedVolume(core.dataRoot, {
      workspaceId,
      storageRef: sharedStorageRef,
      targetId,
      workSlot: slotB,
      state: 'attached',
      sandboxBindingRef,
    });
    seedSandbox(core.dataRoot, {
      sandboxRuntimeId,
      sandboxBindingRef,
      targetId,
      lifecycleState: 'open',
    });

    // Turn A produced a pending review on (sharedStorageRef, slotA).
    const { reviewId: reviewA } = await publishReviewForTurn(
      core,
      {
        workspaceId,
        threadId,
        turnId: turnA,
        storageRef: sharedStorageRef,
        workSlot: slotA,
        sandboxRuntimeId,
        attemptId: 'att_ar2_a',
        launchId: launchA,
        packageSnapshotId: 'pkg_ar2_a',
        base: snapshot('c'),
        head: snapshot('d'),
      },
      owner.session
    );

    // Turn B is an uncollected Worker in the open Sandbox on the SAME storageRef, but on slotB!
    seedAttemptAndMember(core.dataRoot, {
      workspaceId,
      userId: owner.userId,
      threadId,
      turnId: turnB,
      attemptId: 'att_ar2_b',
      launchId: launchB,
      packageSnapshotId: 'pkg_ar2_b',
      storageRef: sharedStorageRef,
      workSlot: slotB,
      targetId,
      sandboxRuntimeId,
      sandboxBindingRef,
      includeParticipant: true,
    });

    // Accepting slotA MUST succeed (200) because Turn B owes files only on slotB.
    const acceptedA = ok(await decideAccept(core, workspaceId, reviewA, owner.session));
    expect(acceptedA.review.status).toBe('accepted');
  }, 60_000);
});
