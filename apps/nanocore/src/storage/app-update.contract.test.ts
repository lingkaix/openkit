// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import type { AppUpdateStatusResponse } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createAppUpdateOperationImplementations } from '../app-update/app-update-operations.js';
import { observeAppUpdatePreflight } from '../app-update/app-update-storage.js';
import type { AppUpdateHostCommand } from '../app-update/host-request.js';
import type { AppUpdateHostResult, AppUpdateHostTransport } from '../app-update/host-transport.js';
import { listServerAuditEvents } from '../audit-events.js';
import { createAppUpdateModule } from '../composition/app-update.js';
import { createInFlightMutatingCommandCounter } from '../composition/compose.js';
import type { CoreServices } from '../composition/core-module.js';
import { OperationError } from '../operation-error.js';
import { createOperationEngine } from '../operation-invocation.js';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { CORE_CALLER } from './storage-caller.js';
import {
  createStorageFixture,
  initializeFixturePolicy,
  type StorageFixture,
} from './test-support/storage-fixture.js';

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

describe('App update contract (legacy:docs/specs/20260910-app_update_delivery.md, DA-4)', () => {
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
    fixture.core
      .prepare(
        `INSERT INTO users (id, display_name, email, status) VALUES (?, 'Admin', ?, 'active')`
      )
      .run(adminId, `${adminId}@example.test`);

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

  it('rejects helper receipts that contradict the prepare, start, or status command without auditing succeeded handoff (B1)', async () => {
    const adminId = allocateEntityId('usr');
    const fixture = createStorageFixture([adminId]);
    fixtures.push(fixture);
    fixture.core
      .prepare(
        `INSERT INTO users (id, display_name, email, status) VALUES (?, 'Admin', ?, 'active')`
      )
      .run(adminId, `${adminId}@example.test`);

    const otherRequestId = randomUUID();
    const targetRequestId = randomUUID();
    const wrongLaunching = runningReceipt(otherRequestId);
    const transport: AppUpdateHostTransport = {
      configured: true,
      invoke: async () => ({ ok: true, status: wrongLaunching }),
    };
    const ops = createAppUpdateOperationImplementations({
      dataRoot: fixture.dataRoot,
      transport,
    });

    // Prepare must reject a launching receipt (or mismatched source / expectedCurrentImageId).
    await expect(
      ops['app-update.prepare'](
        {
          expectedCurrentImageId: CURRENT_DIGEST,
          source: { appDigest: TARGET_DIGEST, sourceCommit: COMMIT, tag: 'v0.2.1' },
        },
        adminContext(adminId) as never
      )
    ).rejects.toMatchObject({ code: 'app_update_recovery_required', status: 409 });

    // Start must reject a receipt carrying another UUID and audit a failed handoff (never succeeded).
    await expect(
      ops['app-update.start'](
        { maintenanceConsent: true, requestId: targetRequestId },
        adminContext(adminId) as never
      )
    ).rejects.toMatchObject({ code: 'app_update_recovery_required', status: 409 });

    const audits = await listServerAuditEvents(fixture.dataRoot, CORE_CALLER);
    const handoff = audits.find(
      (e) => e.action === 'app.update.start.handoff' && e.requestId === targetRequestId
    );
    expect(handoff).toMatchObject({
      outcome: 'failed',
      errorCode: 'app_update_recovery_required',
    });

    // Status must also reject a receipt carrying another UUID.
    await expect(
      ops['app-update.status']({ requestId: targetRequestId }, adminContext(adminId) as never)
    ).rejects.toMatchObject({ code: 'app_update_recovery_required', status: 409 });

    // Prepare with mismatched source tag also refuses recovery_required.
    const mismatchedSourceOps = createAppUpdateOperationImplementations({
      dataRoot: fixture.dataRoot,
      transport: {
        configured: true,
        invoke: async () => ({ ok: true, status: preparedReceipt(targetRequestId) }),
      },
    });
    await expect(
      mismatchedSourceOps['app-update.prepare'](
        {
          expectedCurrentImageId: CURRENT_DIGEST,
          source: { appDigest: TARGET_DIGEST, sourceCommit: COMMIT, tag: 'v9.9.9' },
        },
        adminContext(adminId) as never
      )
    ).rejects.toMatchObject({ code: 'app_update_recovery_required', status: 409 });
  });

  it('requires a live Entry in-flight command count and reports busy while an unrelated admitted command is held open (A1)', async () => {
    const adminId = allocateEntityId('usr');
    const fixture = createStorageFixture([adminId]);
    fixtures.push(fixture);
    fixture.core
      .prepare(
        `INSERT INTO users (id, display_name, email, status) VALUES (?, 'Admin', ?, 'active')`
      )
      .run(adminId, `${adminId}@example.test`);
    initializeFixturePolicy(fixture);

    // Missing in-flight counter fails closed (never defaults to 0).
    await expect(observeAppUpdatePreflight({ dataRoot: fixture.dataRoot })).rejects.toMatchObject({
      code: 'app_update_unavailable',
      status: 503,
    });

    // Wire the real createInFlightMutatingCommandCounter + createOperationEngine + createAppUpdateModule
    // together and exercise both helper preflight callbacks during app-update.prepare / app-update.start
    // (idle without unrelated work, busy when an unrelated workspace.export is held open).
    const counter = createInFlightMutatingCommandCounter();
    const runtimeConfig = await openRuntimeConfig({
      dataRoot: fixture.dataRoot,
      mode: 'local',
      hydrate: false,
    });
    const appUpdate = createAppUpdateModule({
      dataRoot: fixture.dataRoot,
      runtimeConfig,
      readInFlightCommandCount: counter.readCount,
    } as unknown as CoreServices);

    const requestId = randomUUID();
    const callbackPreflights: Array<{
      readonly op: 'prepare' | 'start';
      readonly state: 'idle' | 'busy';
      readonly inFlightCommands: number;
    }> = [];
    let engine!: ReturnType<typeof createOperationEngine>;
    const adminEntry = {
      kind: 'public' as const,
      actor: { kind: 'local' as const, userId: adminId },
      delivery: 'human' as const,
    };
    const transportWithPreflightCallback: AppUpdateHostTransport = {
      configured: true,
      invoke: async (command) => {
        if (command.op === 'prepare' || command.op === 'start') {
          const observed = await engine('app-update.preflight', {}, adminEntry);
          callbackPreflights.push({
            op: command.op,
            state: observed.state,
            inFlightCommands: observed.counts.inFlightCommands,
          });
          if (observed.state !== 'idle') {
            return {
              ok: false,
              code: 'app_update_work_active',
              message: 'Active work is running.',
            };
          }
          return {
            ok: true,
            status:
              command.op === 'prepare' ? preparedReceipt(requestId) : runningReceipt(requestId),
          };
        }
        return { ok: true, status: runningReceipt(command.requestId) };
      },
    };
    const callbackAppUpdateOps = createAppUpdateOperationImplementations({
      dataRoot: fixture.dataRoot,
      transport: transportWithPreflightCallback,
      observePreflight: appUpdate.observePreflight,
    });

    let enteredExport!: () => void;
    const exportEntered = new Promise<void>((resolve) => {
      enteredExport = resolve;
    });
    let releaseExport!: () => void;
    const exportGate = new Promise<void>((resolve) => {
      releaseExport = resolve;
    });

    engine = createOperationEngine(
      {
        ...appUpdate.operations,
        ...callbackAppUpdateOps,
        'workspace.export': async () => {
          enteredExport();
          await exportGate;
          return {
            exportId: 'exp_1',
            workspaceId: fixture.workspaceId,
            archiveDigest: `sha256:${'a'.repeat(64)}`,
            byteLength: 0,
            createdAt: TIME,
          } as never;
        },
      },
      {
        dataRoot: fixture.dataRoot,
        runtimeConfig,
        readers: {},
      },
      { trackMutating: counter.trackMutating }
    );

    // 1. On an idle deployment, prepare and start must NOT count themselves when the helper polls preflight.
    const preparedIdle = await engine(
      'app-update.prepare',
      {
        expectedCurrentImageId: CURRENT_DIGEST,
        source: { appDigest: TARGET_DIGEST, sourceCommit: COMMIT, tag: 'v0.2.1' },
      },
      adminEntry
    );
    expect(preparedIdle.stage).toBe('prepared');
    const startedIdle = await engine(
      'app-update.start',
      { maintenanceConsent: true, requestId },
      adminEntry
    );
    expect(startedIdle.stage).toBe('launching');
    expect(callbackPreflights).toEqual([
      { op: 'prepare', state: 'idle', inFlightCommands: 0 },
      { op: 'start', state: 'idle', inFlightCommands: 0 },
    ]);

    // 2. While an unrelated admitted mutating command (`workspace.export`) is held open, preflight
    //    both directly and inside prepare/start MUST observe busy (`inFlightCommands: 1`) and stop prepare/start.
    const heldExport = engine('workspace.export', { workspaceId: fixture.workspaceId }, adminEntry);
    await Promise.race([
      exportEntered,
      heldExport.then(
        () => {
          throw new Error('heldExport finished before entering handler');
        },
        (error) => {
          throw error;
        }
      ),
    ]);

    const busy = await engine('app-update.preflight', {}, adminEntry);
    expect(busy.state).toBe('busy');
    expect(busy.counts).toEqual({
      runningTurns: 0,
      pendingTurns: 0,
      queuedAdmissions: 0,
      openAttempts: 0,
      closingAttempts: 0,
      inFlightCommands: 1,
    });
    await expect(
      engine(
        'app-update.prepare',
        {
          expectedCurrentImageId: CURRENT_DIGEST,
          source: { appDigest: TARGET_DIGEST, sourceCommit: COMMIT, tag: 'v0.2.1' },
        },
        adminEntry
      )
    ).rejects.toMatchObject({ code: 'app_update_work_active', status: 409 });
    await expect(
      engine('app-update.start', { maintenanceConsent: true, requestId }, adminEntry)
    ).rejects.toMatchObject({ code: 'app_update_work_active', status: 409 });
    expect(callbackPreflights.slice(2)).toEqual([
      { op: 'prepare', state: 'busy', inFlightCommands: 1 },
      { op: 'start', state: 'busy', inFlightCommands: 1 },
    ]);

    releaseExport();
    await heldExport.catch(() => undefined);

    const idle = await engine('app-update.preflight', {}, adminEntry);
    expect(idle.state).toBe('idle');
    expect(idle.counts.inFlightCommands).toBe(0);
  });

  it('counts every open Turn, queued admission and unfinished attempt, and refuses while a Workspace is restored (A2)', async () => {
    const adminId = allocateEntityId('usr');
    const fixture = createStorageFixture([adminId]);
    fixtures.push(fixture);
    fixture.core
      .prepare(
        `INSERT INTO users (id, display_name, email, status) VALUES (?, 'Admin', ?, 'active')`
      )
      .run(adminId, `${adminId}@example.test`);

    const closingThreadId = allocateEntityId('th');
    const runningThreadId = allocateEntityId('th');
    const pendingThreadId = allocateEntityId('th');
    const closingTurnId = allocateEntityId('tu');
    const runningTurnId = allocateEntityId('tu');
    const pendingTurnId = allocateEntityId('tu');
    const closingAttemptId = allocateEntityId('attempt');
    const openAttemptId = allocateEntityId('attempt');
    const closingQueueId = `q_${randomUUID()}`;
    const openQueueId = `q_${randomUUID()}`;
    const queuedEntryId = `q_${randomUUID()}`;

    fixture.workspace
      .prepare(
        `INSERT INTO control_turns (id, thread_id, status, schema_version, revision, record_json, admission_order, thread_read_order)
           VALUES (?, ?, ?, 1, 1, '{}', ?, ?)`
      )
      .run(closingTurnId, closingThreadId, 'Running', 1, 1);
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
      closingQueueId,
      fixture.workspaceId,
      closingThreadId,
      closingTurnId,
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
      closingAttemptId,
      closingQueueId,
      fixture.workspaceId,
      closingThreadId,
      closingTurnId,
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

    const busy = await observeAppUpdatePreflight({
      dataRoot: fixture.dataRoot,
      inFlightCommands: () => 0,
    });
    expect(busy.state).toBe('busy');
    expect(busy.workspaceCount).toBe(1);
    expect(busy.counts).toEqual({
      runningTurns: 2,
      pendingTurns: 1,
      queuedAdmissions: 1,
      openAttempts: 1,
      closingAttempts: 1,
      inFlightCommands: 0,
    });

    fixture.core
      .prepare(
        `UPDATE workspace_registry SET lifecycle_state = 'restoring', active_db_generation = NULL WHERE workspace_id = ?`
      )
      .run(fixture.workspaceId);
    await expect(
      observeAppUpdatePreflight({ dataRoot: fixture.dataRoot, inFlightCommands: () => 0 })
    ).rejects.toMatchObject({ code: 'app_update_unavailable', status: 503 });
  });
});
