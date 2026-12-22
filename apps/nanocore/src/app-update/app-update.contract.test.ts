// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AppUpdateStatusResponse } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { listServerAuditEvents } from '../audit-events.js';
import { OperationError } from '../operation-error.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import { serverStoragePath } from '../storage/fs-layout.js';
import { applyServerOwnerJournal } from '../storage/migrate.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { createAppUpdateOperationImplementations } from './app-update-operations.js';
import { observeAppUpdatePreflight } from './app-update-storage.js';
import type { AppUpdateHostCommand } from './host-request.js';
import type { AppUpdateHostResult, AppUpdateHostTransport } from './host-transport.js';

const COMMIT = 'a'.repeat(40);
const TARGET_DIGEST = `sha256:${'b'.repeat(64)}`;
const CURRENT_DIGEST = `sha256:${'c'.repeat(64)}`;
const HELPER_SHA = 'd'.repeat(64);
const TIME = '2026-12-22T00:00:00.000Z';

function preparedReceipt(requestId: string): AppUpdateStatusResponse {
  return {
    approvalSummary: {
      targetRelease: { appDigest: TARGET_DIGEST, sourceCommit: COMMIT, tag: 'v0.2.1' },
      expectedCurrentImageId: CURRENT_DIGEST,
      observedCurrentImageId: CURRENT_DIGEST,
      interruptionScope: 'Restart NanoCore and Web during maintenance.',
      safetyEvidence: {
        deploymentBindings: true,
        preflight: {
          observedAt: TIME,
          workspaceCount: 1,
          counts: {
            runningTurns: 0,
            pendingTurns: 0,
            queuedAdmissions: 0,
            openAttempts: 0,
            closingAttempts: 0,
            inFlightCommands: 0,
          },
          state: 'idle',
        },
      },
      recoveryLimitations: ['Inspect host receipt before retrying after interruption.'],
    },
    candidateBoot: null,
    candidateImageId: TARGET_DIGEST,
    completedAt: null,
    error: null,
    expectedCurrentImageId: CURRENT_DIGEST,
    helperSha256: HELPER_SHA,
    jobId: null,
    outcome: 'prepared',
    predicates: null,
    preparedAt: TIME,
    preparedHelperSha256: HELPER_SHA,
    previousAppRestored: false,
    previousBoot: null,
    previousImageId: CURRENT_DIGEST,
    requestId,
    source: { appDigest: TARGET_DIGEST, sourceCommit: COMMIT, tag: 'v0.2.1' },
    stage: 'prepared',
    startedAt: null,
  };
}

function runningReceipt(requestId: string): AppUpdateStatusResponse {
  return {
    ...preparedReceipt(requestId),
    jobId: 'job_app-update.service',
    outcome: 'running',
    stage: 'launching',
    startedAt: '2026-12-22T00:01:00.000Z',
  };
}

function adminContext(
  userId: string,
  options: {
    readonly delivery?: 'human' | 'model';
    readonly recheckAdmission?: () => Promise<void>;
  } = {}
) {
  return {
    kind: 'public' as const,
    actor: {
      kind: 'session' as const,
      userId,
      sessionId: allocateEntityId('auth'),
    },
    actorRef: { kind: 'user' as const, id: userId },
    caller: { kind: 'user' as const, userId, isDeploymentAdministrator: true },
    delivery: options.delivery ?? 'human',
    scope: { kind: 'server' as const },
    ...(options.recheckAdmission ? { recheckAdmission: options.recheckAdmission } : {}),
  };
}

describe('App update public contract (CLEAN-BASE-1222)', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
    while (fixtures.length > 0) {
      await fixtures.pop()?.close();
    }
  });

  afterAll(async () => {
    await disposeCores();
  });

  it('serves composed app-update.* over HTTP for administrators, denies non-admins, and reports unconfigured transport cleanly', async () => {
    const team = await seedTeam();
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    try {
      const { administrator, member } = team;

      const adminPreflight = ok(await core.call('app-update.preflight', {}, administrator.session));
      expect(adminPreflight.state).toBe('idle');
      expect(adminPreflight.workspaceCount).toBeGreaterThanOrEqual(1);
      expect(adminPreflight.counts).toEqual({
        runningTurns: 0,
        pendingTurns: 0,
        queuedAdmissions: 0,
        openAttempts: 0,
        closingAttempts: 0,
        inFlightCommands: 0,
      });

      // Non-administrator is refused before reading preflight or invoking host commands.
      const memberPreflight = await core.call('app-update.preflight', {}, member.session);
      expect(memberPreflight.status, memberPreflight.raw).toBe(403);
      expect(memberPreflight.body?.code).toBe('deployment_admin_required');

      // When openKitConfig.appUpdate is absent, prepare/start/status report app_update_unconfigured (not 503 operation_unavailable).
      const unconfiguredPrepare = await core.call(
        'app-update.prepare',
        {
          expectedCurrentImageId: CURRENT_DIGEST,
          source: { appDigest: TARGET_DIGEST, sourceCommit: COMMIT, tag: 'v0.2.1' },
        },
        administrator.session
      );
      expect(unconfiguredPrepare.status, unconfiguredPrepare.raw).toBe(503);
      expect(unconfiguredPrepare.body?.code).toBe('app_update_unconfigured');

      const requestId = randomUUID();
      const unconfiguredStatus = await core.call(
        'app-update.status',
        { requestId },
        administrator.session
      );
      expect(unconfiguredStatus.status, unconfiguredStatus.raw).toBe(503);
      expect(unconfiguredStatus.body?.code).toBe('app_update_unconfigured');

      const memberStart = await core.call(
        'app-update.start',
        { maintenanceConsent: true, requestId },
        member.session
      );
      expect(memberStart.status, memberStart.raw).toBe(403);
    } finally {
      await core.stop();
    }
  });

  it('audits start and handoff off-Main, enforces human delivery and admission recheck, and detects missing receipts across worker restarts', async () => {
    const adminId = allocateEntityId('usr');
    const fixture = createStorageFixture([adminId]);
    fixtures.push(fixture);

    const requestId = randomUUID();
    const unseenRequestId = randomUUID();
    const calls: AppUpdateHostCommand[] = [];
    let hostResponse: (cmd: AppUpdateHostCommand) => AppUpdateHostResult = (cmd) => {
      if (cmd.op === 'prepare') return { ok: true, status: preparedReceipt(requestId) };
      if (cmd.op === 'start') return { ok: true, status: runningReceipt(cmd.requestId) };
      return { ok: false, code: 'app_update_not_found', message: 'Not found on host.' };
    };
    const transport: AppUpdateHostTransport = {
      configured: true,
      invoke: async (cmd) => {
        calls.push(cmd);
        return hostResponse(cmd);
      },
    };
    const ops = createAppUpdateOperationImplementations({
      dataRoot: fixture.dataRoot,
      transport,
    });

    // Model delivery is refused for prepare, start, and status.
    await expect(
      ops['app-update.prepare'](
        {
          expectedCurrentImageId: CURRENT_DIGEST,
          source: { appDigest: TARGET_DIGEST, sourceCommit: COMMIT, tag: 'v0.2.1' },
        },
        adminContext(adminId, { delivery: 'model' }) as never
      )
    ).rejects.toMatchObject({ code: 'unsupported_operation', status: 403 });

    // Prepare returns complete approval summary.
    const prepared = await ops['app-update.prepare'](
      {
        expectedCurrentImageId: CURRENT_DIGEST,
        source: { appDigest: TARGET_DIGEST, sourceCommit: COMMIT, tag: 'v0.2.1' },
      },
      adminContext(adminId) as never
    );
    expect(prepared.requestId).toBe(requestId);
    expect(prepared.stage).toBe('prepared');

    // Incomplete helper summary refuses with 409 app_update_recovery_required.
    hostResponse = () => ({
      ok: true,
      status: {
        ...preparedReceipt(requestId),
        approvalSummary: undefined,
      } as unknown as AppUpdateStatusResponse,
    });
    await expect(
      ops['app-update.prepare'](
        {
          expectedCurrentImageId: CURRENT_DIGEST,
          source: { appDigest: TARGET_DIGEST, sourceCommit: COMMIT, tag: 'v0.2.1' },
        },
        adminContext(adminId) as never
      )
    ).rejects.toMatchObject({ code: 'app_update_recovery_required', status: 409 });

    // Failed admission recheck stops start BEFORE host invocation and writes no handoff audit.
    const blockedId = randomUUID();
    const callsBeforeBlocked = calls.length;
    await expect(
      ops['app-update.start'](
        { maintenanceConsent: true, requestId: blockedId },
        adminContext(adminId, {
          recheckAdmission: async () => {
            throw new OperationError('deployment_admin_required', 'Revoked.', 403);
          },
        }) as never
      )
    ).rejects.toMatchObject({ code: 'deployment_admin_required', status: 403 });
    expect(calls.length).toBe(callsBeforeBlocked);

    // Successful start records start + succeeded handoff audits off-Main.
    hostResponse = (cmd) =>
      cmd.op === 'start'
        ? { ok: true, status: runningReceipt(cmd.requestId) }
        : { ok: false, code: 'app_update_not_found', message: 'Removed.' };
    const started = await ops['app-update.start'](
      { maintenanceConsent: true, requestId },
      adminContext(adminId) as never
    );
    expect(started.stage).toBe('launching');

    const audits = await listServerAuditEvents(fixture.dataRoot, CORE_CALLER);
    expect(audits.some((e) => e.action === 'app.update.start' && e.requestId === requestId)).toBe(
      true
    );
    expect(
      audits.some(
        (e) =>
          e.action === 'app.update.start.handoff' &&
          e.requestId === requestId &&
          e.outcome === 'succeeded'
      )
    ).toBe(true);

    // Status after storage worker restart: unseen request -> 404 app_update_not_found;
    // previously handed-off request missing on host -> 409 app_update_recovery_required.
    // Close test-side handles before stopping the worker so WAL checkpointing does not see busy.
    fixture.workspace.close();
    fixture.core.close();
    await shutdownAllCoreStorageClients();
    await expect(
      ops['app-update.status']({ requestId: unseenRequestId }, adminContext(adminId) as never)
    ).rejects.toMatchObject({ code: 'app_update_not_found', status: 404 });

    await expect(
      ops['app-update.status']({ requestId }, adminContext(adminId) as never)
    ).rejects.toMatchObject({ code: 'app_update_recovery_required', status: 409 });
  });

  it('counts open turns, queued admissions, and attempts off-Main, excludes held needs-evidence NanoHost attempts, and fails closed on restoring Workspaces', async () => {
    const adminId = allocateEntityId('usr');
    const fixture = createStorageFixture([adminId]);
    fixtures.push(fixture);

    // Seed NanoHost store with one closing needs-evidence attempt.
    const nhPath = serverStoragePath(fixture.dataRoot, 'nanohost');
    mkdirSync(dirname(nhPath), { recursive: true });
    const nhDb = new Database(nhPath);
    nhDb.pragma('journal_mode = WAL');
    applyServerOwnerJournal(nhDb, 'nanohost', () => new Database(':memory:'));
    nhDb.pragma('foreign_keys = OFF');

    const heldThreadId = allocateEntityId('th');
    const runningThreadId = allocateEntityId('th');
    const pendingThreadId = allocateEntityId('th');
    const heldTurnId = allocateEntityId('tu');
    const runningTurnId = allocateEntityId('tu');
    const pendingTurnId = allocateEntityId('tu');
    const heldAttemptId = `att_${randomUUID()}`;
    const openAttemptId = `att_${randomUUID()}`;
    const heldQueueId = `q_${randomUUID()}`;
    const openQueueId = `q_${randomUUID()}`;
    const queuedEntryId = `q_${randomUUID()}`;

    try {
      fixture.workspace
        .prepare(
          `INSERT INTO control_turns (id, thread_id, status, schema_version, revision, record_json, admission_order, thread_read_order)
           VALUES (?, ?, ?, 1, 1, '{}', ?, ?)`
        )
        .run(heldTurnId, heldThreadId, 'Running', 1, 1);
      fixture.workspace
        .prepare(
          `INSERT INTO control_turns (id, thread_id, status, schema_version, revision, record_json, admission_order, thread_read_order)
           VALUES (?, ?, ?, 1, 1, '{}', ?, ?)`
        )
        .run(runningTurnId, runningThreadId, 'Waiting', 2, 1);
      fixture.workspace
        .prepare(
          `INSERT INTO control_turns (id, thread_id, status, schema_version, revision, record_json, admission_order, thread_read_order)
           VALUES (?, ?, ?, 1, 1, '{}', ?, ?)`
        )
        .run(pendingTurnId, pendingThreadId, 'Queued', 3, 1);

      const insertAdmission = fixture.core.prepare(
        `INSERT INTO scheduler_admission_entries
           (schema_version, backend_id, input_hash, queue_entry_id, trigger_actor_json, workspace_roots_json, workspace_id, thread_id, turn_id, input_id, input_digest, requested_agent_id, enqueued_at, status)
         VALUES (1, ?, '${'a'.repeat(64)}', ?, '{}', '[]', ?, ?, ?, 'in1', '${'b'.repeat(64)}', 'agent_1', ?, ?)`
      );
      insertAdmission.run(
        'nanohost',
        heldQueueId,
        fixture.workspaceId,
        heldThreadId,
        heldTurnId,
        TIME,
        'admitted'
      );
      insertAdmission.run(
        'nanohost',
        openQueueId,
        fixture.workspaceId,
        runningThreadId,
        runningTurnId,
        TIME,
        'admitted'
      );
      insertAdmission.run(
        'nanohost',
        queuedEntryId,
        fixture.workspaceId,
        pendingThreadId,
        pendingTurnId,
        TIME,
        'queued'
      );

      const insertAttempt = fixture.core.prepare(
        `INSERT INTO scheduler_execution_attempts
           (schema_version, attempt_id, queue_entry_id, workspace_id, thread_id, turn_id, phase, disposition, created_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, 'accepted', ?)`
      );
      insertAttempt.run(
        heldAttemptId,
        heldQueueId,
        fixture.workspaceId,
        heldThreadId,
        heldTurnId,
        'closing',
        TIME
      );
      insertAttempt.run(
        openAttemptId,
        openQueueId,
        fixture.workspaceId,
        runningThreadId,
        runningTurnId,
        'open',
        TIME
      );

      nhDb
        .prepare(
          `INSERT INTO worker_backend_sessions
             (schema_version, attempt_id, workspace_id, thread_id, turn_id, launch_id, package_snapshot_id, backend_kind, deployment_id, runtime_target_id, origin_physical_epoch, backend_lineage_json, sandbox_binding_ref, backend_session_id, staging_directory_ref, workspace_handoff_state, state, worker_recovery_json, created_at, updated_at)
           VALUES (1, ?, ?, ?, ?, 'l1', 'p1', 'nanohost', 'dep1', 'tgt1', 'epoch1', '{}', 'bind1', 'sbx1', 'stage1', 'pending', 'cleanup-pending', ?, ?, ?)`
        )
        .run(
          heldAttemptId,
          fixture.workspaceId,
          heldThreadId,
          heldTurnId,
          JSON.stringify({ version: 1, recoveryState: 'needs-evidence' }),
          TIME,
          TIME
        );
    } finally {
      nhDb.close();
    }

    const busy = await observeAppUpdatePreflight({ dataRoot: fixture.dataRoot });
    expect(busy.state).toBe('busy');
    expect(busy.workspaceCount).toBe(1);
    // heldTurnId + heldAttemptId are excluded; runningTurnId, pendingTurnId, queuedEntryId, openAttemptId remain counted.
    expect(busy.counts).toEqual({
      runningTurns: 1,
      pendingTurns: 1,
      queuedAdmissions: 1,
      openAttempts: 1,
      closingAttempts: 0,
      inFlightCommands: 0,
    });

    // If a restoring Workspace cannot be inspected, fail closed (503 app_update_unavailable) instead of reporting idle.
    fixture.core
      .prepare(
        `UPDATE workspace_registry SET lifecycle_state = 'restoring', active_db_generation = NULL WHERE workspace_id = ?`
      )
      .run(fixture.workspaceId);
    await expect(observeAppUpdatePreflight({ dataRoot: fixture.dataRoot })).rejects.toMatchObject({
      code: 'app_update_unavailable',
      status: 503,
    });
  });
});
