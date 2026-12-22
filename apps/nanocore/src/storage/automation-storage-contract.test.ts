import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId, deriveEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import { createAutomationOperationImplementations } from '../automation-operations.js';
import { AutomationMutationError, AutomationStore } from '../lib/automation-store.js';
import { OperationError } from '../operation-error.js';
import {
  storageIdempotencyKey as exportedIdempotencyKey,
  type IdempotentCommandStoreLike,
  runIdempotentCommand,
} from '../runtime/idempotent-command.js';
import * as schedulerRecords from '../scheduler-records.js';
import { automationStorageOps } from './automation-storage-ops.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { storageIdempotencyKey } from './core-write-operation-table.js';
import type { CoreDb } from './db.js';
import { coreDbPath, userDbPath, workspaceGenerationPath } from './fs-layout.js';
import {
  cancelSchedulerAdmissionOffMain,
  denySchedulerAdmissionOffMain,
  enqueueSchedulerAdmissionOffMain,
  findSchedulerAdmissionForStartOffMain,
  findSchedulerAdmissionForTurnOffMain,
  listQueuedSchedulerAdmissionsOffMain,
  listWorkspaceSchedulerAdmissionsOffMain,
  retryDeniedSchedulerAdmissionOffMain,
} from './scheduler-storage-ops.js';
import { CORE_CALLER, type StorageCaller } from './storage-caller.js';
import { workspaceTarget } from './workspace-target.js';

const roots: string[] = [];

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createAutomationFixture(): {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly nonMemberUserId: string;
  readonly threadId: string;
  readonly coreDb: CoreDb;
  readonly memberCaller: StorageCaller;
  readonly nonMemberCaller: StorageCaller;
} {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-auto-contract-'));
  roots.push(dataRoot);
  const workspaceId = allocateEntityId('ws');
  const userId = allocateEntityId('usr');
  const nonMemberUserId = allocateEntityId('usr');
  const threadId = allocateEntityId('th');

  const corePath = coreDbPath(dataRoot);
  mkdirSync(dirname(corePath), { recursive: true });
  const core = new Database(corePath);
  core.pragma('journal_mode = WAL');
  core.exec(
    readFileSync(
      fileURLToPath(new URL('../../drizzle/core/0000_baseline.sql', import.meta.url)),
      'utf8'
    )
  );
  core.pragma('foreign_keys = OFF');
  core
    .prepare(
      `INSERT INTO workspace_registry
         (workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, revision, created_at, updated_at)
       VALUES (?, ?, 'active', 'active', 1, 1, '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z')`
    )
    .run(workspaceId, userId);
  core.close();

  const wsPath = workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1);
  mkdirSync(dirname(wsPath), { recursive: true });
  const ws = new Database(wsPath);
  ws.pragma('journal_mode = WAL');
  ws.exec(
    readFileSync(
      fileURLToPath(new URL('../../drizzle/workspace/0000_baseline.sql', import.meta.url)),
      'utf8'
    )
  );
  ws.prepare(
    `INSERT INTO workspace_members (workspace_id, user_id, status, joined_at, revision, created_at, updated_at)
     VALUES (?, ?, 'active', '2026-12-22T00:00:00.000Z', 1, '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z')`
  ).run(workspaceId, userId);
  ws.close();

  const uPath = userDbPath(dataRoot, userId);
  mkdirSync(dirname(uPath), { recursive: true });
  const udb = new Database(uPath);
  udb.pragma('journal_mode = WAL');
  udb.exec(
    readFileSync(
      fileURLToPath(new URL('../../drizzle/user/0000_baseline.sql', import.meta.url)),
      'utf8'
    )
  );
  udb.close();

  // Pass a minimal CoreDb-compatible object with dataRoot only — proves no Main-thread SQLite access.
  const coreDb = { dataRoot } as CoreDb;
  const memberCaller: StorageCaller = {
    kind: 'user',
    userId,
    isDeploymentAdministrator: false,
  };
  const nonMemberCaller: StorageCaller = {
    kind: 'user',
    userId: nonMemberUserId,
    isDeploymentAdministrator: false,
  };
  return {
    dataRoot,
    workspaceId,
    userId,
    nonMemberUserId,
    threadId,
    coreDb,
    memberCaller,
    nonMemberCaller,
  };
}

describe('Execution Automation, Scheduler, and Idempotency shared off-Main storage contract', () => {
  it('runs schedule create, enable, scan, event dedup, outcome settle, history, audit, and delete off-Main', async () => {
    let clock = '2026-12-22T01:00:00.000Z';
    const { dataRoot, workspaceId, userId, threadId, coreDb, memberCaller } =
      createAutomationFixture();
    const store = new AutomationStore(coreDb, () => clock);

    // 1. Create starts paused, validates live Workspace membership for userId, and records atomic audit event.
    const created = await store.createAutomation(userId, {
      workspaceId,
      name: 'Morning brief',
      threadId,
      intervalSeconds: 300,
      prompt: 'Summarize recent activity.',
    });
    expect(created.status).toBe('paused');
    expect(created.revision).toBe(1);
    expect(created.authorization).toBeNull();

    const lineage = await store.getAutomationLineage(created.id);
    expect(lineage).toEqual({ workspaceId, ownerUserId: userId });

    // 2. Enabling without scheduledAt fails closed with AutomationMutationError; stale revision also fails closed.
    await expect(
      store.updateAutomation(userId, created.id, { expectedRevision: 1, status: 'active' })
    ).rejects.toBeInstanceOf(AutomationMutationError);
    await expect(
      store.updateAutomation(userId, created.id, {
        expectedRevision: 99,
        status: 'active',
        scheduledAt: '2026-12-22T01:00:00.000Z',
      })
    ).rejects.toBeInstanceOf(AutomationMutationError);

    // 3. Enable with exact scheduledAt binds authorization and nextScheduledAt.
    clock = '2026-12-22T01:01:00.000Z';
    const active = await store.updateAutomation(userId, created.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: '2026-12-22T01:00:00.000Z',
    });
    expect(active.status).toBe('active');
    expect(active.revision).toBe(2);
    expect(active.authorization).toEqual({ userId, revision: 2 });

    const listed = await store.listAuthorizedAutomations([workspaceId], memberCaller);
    expect(listed.map((s) => s.id)).toEqual([created.id]);

    // 4. Scan at 01:20 collapses missed slots prior to deadline (01:00, 01:05) into an expired range and emits due live slots.
    const candidates = await store.collectScanCandidates('2026-12-22T01:20:00.000Z');
    expect(candidates.length).toBeGreaterThanOrEqual(2);
    const first = candidates[0]!;
    expect(first.source.kind).toBe('slot');
    expect(first.outcome).toBeNull();

    // 5. Settle occurrence outcome idempotently.
    const settled = await store.settle(first, {
      kind: 'accepted',
      at: '2026-12-22T01:20:05.000Z',
    });
    expect(settled.outcome).toEqual({ kind: 'accepted', at: '2026-12-22T01:20:05.000Z' });
    const reRead = await store.occurrence(workspaceId, { queueEntryId: first.queueEntryId });
    expect(reRead?.outcome?.kind).toBe('accepted');

    // 6. External event occurrence deduplicates idempotently on (scheduleId, eventKey).
    const eventThreadId = allocateEntityId('th');
    const sourceTurnId = allocateEntityId('tu');
    const ev1 = await store.event(workspaceId, {
      scheduleId: created.id,
      eventKey: 'pr-42',
      sourceTurnId,
      queueEntryId: first.queueEntryId,
      threadId: eventThreadId,
      prompt: 'Handle PR #42',
    });
    const ev2 = await store.event(workspaceId, {
      scheduleId: created.id,
      eventKey: 'pr-42',
      sourceTurnId,
      queueEntryId: first.queueEntryId,
      threadId: allocateEntityId('th'),
      prompt: 'Duplicate PR #42',
    });
    expect(ev2.id).toBe(ev1.id);
    expect(ev2.snapshot.threadId).toBe(eventThreadId);

    // 7. History returns expired range + occurrences with turnPublished flag.
    const history = await store.listHistory(created.id, 50, undefined, workspaceId, memberCaller);
    expect(history.items.some((e) => e.kind === 'expired-range')).toBe(true);
    expect(history.items.some((e) => e.kind === 'occurrence' && e.record.id === ev1.id)).toBe(true);

    // 8. Delete tombstones schedule, clears active list, and appends audit event.
    clock = '2026-12-22T01:25:00.000Z';
    await store.deleteAutomation(userId, created.id);
    expect(await store.listAuthorizedAutomations([workspaceId], memberCaller)).toEqual([]);

    const audits = await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER);
    expect(audits.map((a) => a.action)).toEqual([
      'automation.create',
      'automation.update',
      'automation.delete',
    ]);
  });

  it('uses one shared receipt identity and refuses the retired Main-thread idempotency wrapper fail-closed', async () => {
    expect(exportedIdempotencyKey).toBe(storageIdempotencyKey);
    const key = exportedIdempotencyKey('test.cmd', 'req_1', { workspaceId: 'ws_1' });
    expect(key).toBe(storageIdempotencyKey('test.cmd', 'req_1', { workspaceId: 'ws_1' }));

    let executed = false;
    let replayed = false;
    const dummyStore = {} as IdempotentCommandStoreLike;
    await expect(
      runIdempotentCommand({
        store: dummyStore,
        inflightCommands: new WeakMap(),
        command: 'test.cmd',
        requestId: 'req_1',
        scope: { workspaceId: 'ws_1' },
        input: { value: 1 },
        responseKind: 'item',
        replay: () => {
          replayed = true;
          return 'replayed';
        },
        responseId: () => 'it_1',
        execute: () => {
          executed = true;
          return 'executed';
        },
      })
    ).rejects.toMatchObject({
      code: 'idempotent_command_retired',
      status: 503,
    });
    expect(executed).toBe(false);
    expect(replayed).toBe(false);
  });

  it('runs scheduler admissions and automation.history completely off-Main without Main SQLite handles', async () => {
    expect('createSchedulerAdmissionEntry' in schedulerRecords).toBe(false);
    const { dataRoot, workspaceId, userId, threadId, coreDb } = createAutomationFixture();
    const store = new AutomationStore(coreDb, () => '2026-12-22T01:00:00.000Z');
    const created = await store.createAutomation(userId, {
      workspaceId,
      name: 'Hourly check',
      threadId,
      intervalSeconds: 300,
      prompt: 'Check status.',
    });
    await store.updateAutomation(userId, created.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: '2026-12-22T01:00:00.000Z',
    });
    const [occurrence] = await store.collectScanCandidates('2026-12-22T01:01:00.000Z');
    expect(occurrence).toBeDefined();

    // Enqueue scheduler admission off-Main and verify idempotent replay + conflict refusal.
    const enqueueInput = {
      queueEntryId: occurrence!.queueEntryId,
      backendId: 'nanohost',
      requestId: occurrence!.requestId,
      workspaceId,
      threadId,
      turnId: occurrence!.turnId,
      inputRef: {
        owner: { kind: 'workspace' as const, workspaceId },
        inputId: deriveEntityId('it', ['task-user', occurrence!.turnId]),
        digest: sha256Hex('Check status.'),
      },
      workerStorageChoice: { kind: 'fresh' as const, goalId: null, taskId: null },
      requestedAgentId: 'agent-default',
      triggerActor: occurrence!.snapshot.actor,
      now: () => '2026-12-22T01:01:05.000Z',
    };
    const queued = await enqueueSchedulerAdmissionOffMain(dataRoot, enqueueInput);
    expect(queued.status).toBe('queued');
    const replayed = await enqueueSchedulerAdmissionOffMain(dataRoot, enqueueInput);
    expect(replayed.queueEntryId).toBe(queued.queueEntryId);
    await expect(
      enqueueSchedulerAdmissionOffMain(dataRoot, {
        ...enqueueInput,
        requestedAgentId: 'agent-different',
      })
    ).rejects.toMatchObject({ code: 'scheduler_admission_conflict', status: 409 });

    // Reads route off-Main.
    expect((await findSchedulerAdmissionForStartOffMain(dataRoot, occurrence!))?.queueEntryId).toBe(
      queued.queueEntryId
    );
    expect(
      (
        await findSchedulerAdmissionForTurnOffMain(dataRoot, {
          workspaceId,
          threadId,
          turnId: occurrence!.turnId,
        })
      )?.queueEntryId
    ).toBe(queued.queueEntryId);
    expect(
      (await listQueuedSchedulerAdmissionsOffMain(dataRoot)).map((e) => e.queueEntryId)
    ).toEqual([queued.queueEntryId]);
    expect(
      (
        await listWorkspaceSchedulerAdmissionsOffMain(dataRoot, {
          workspaceId,
          statuses: ['queued'],
        })
      ).map((e) => e.queueEntryId)
    ).toEqual([queued.queueEntryId]);

    // automation.history runs end-to-end with the root-only CoreDb stub (zero Main SQLite!).
    const operations = createAutomationOperationImplementations({
      automationStore: store,
      coreDb,
      store: undefined,
    });
    const historyResp = await operations['automation.history'](
      { automationId: created.id, limit: 20 },
      {
        kind: 'internal',
        resolvedLineage: { workspaceId, ownerUserId: userId },
      } as unknown as Parameters<(typeof operations)['automation.history']>[1]
    );
    const occItem = historyResp.items.find(
      (item) => item.kind === 'occurrence' && item.record.id === occurrence!.id
    );
    expect(occItem?.kind).toBe('occurrence');
    if (occItem?.kind === 'occurrence') {
      expect(occItem.record.schedulerStatus).toBe('queued');
      expect(occItem.record.publicationIssue).toBe('turn_missing');
    }

    // Deny, retry, and cancel route off-Main.
    const denied = await denySchedulerAdmissionOffMain(dataRoot, {
      queueEntryId: queued.queueEntryId,
      denialReason: 'authority-denied',
    });
    expect(denied.status).toBe('denied');
    expect(denied.denialReason).toBe('authority-denied');

    const retried = await retryDeniedSchedulerAdmissionOffMain(dataRoot, {
      queueEntryId: queued.queueEntryId,
      workspaceId,
    });
    expect(retried.status).toBe('queued');
    expect(retried.denialReason).toBeNull();

    const cancelled = await cancelSchedulerAdmissionOffMain(dataRoot, {
      queueEntryId: queued.queueEntryId,
      workspaceId,
    });
    expect(cancelled.status).toBe('cancelled');
  });

  it('enforces live Workspace membership inside deciding transactions for person-owned Automation reads and writes', async () => {
    const {
      dataRoot,
      workspaceId,
      userId,
      nonMemberUserId,
      threadId,
      coreDb,
      memberCaller,
      nonMemberCaller,
    } = createAutomationFixture();
    const store = new AutomationStore(coreDb, () => '2026-12-22T01:00:00.000Z');

    // Non-member cannot create or list schedules inside the Workspace database.
    await expect(
      store.createAutomation(nonMemberUserId, {
        workspaceId,
        name: 'Unauthorized',
        threadId,
        intervalSeconds: 300,
        prompt: 'Should fail.',
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );
    await expect(store.listAuthorizedAutomations([workspaceId], nonMemberCaller)).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );

    // Mismatched (userId, auth.actor, auth.caller) is refused fail-closed before touching schedules or audits.
    await expect(
      store.createAutomation(
        nonMemberUserId,
        {
          workspaceId,
          name: 'Mismatched caller',
          threadId,
          intervalSeconds: 300,
          prompt: 'Must refuse.',
        },
        {
          actor: { kind: 'session', userId: nonMemberUserId, sessionId: 'sess_1' },
          authentication: { method: 'session', sessionId: 'sess_1' },
          caller: memberCaller,
        }
      )
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    await expect(
      getCoreStorageClient(dataRoot).write(target, automationStorageOps.define, {
        workspaceId,
        caller: memberCaller,
        timestamp: '2026-12-22T01:00:00.000Z',
        userId: nonMemberUserId,
        actor: { kind: 'session', userId: nonMemberUserId, sessionId: 'sess_1' },
        mutation: {
          action: 'create',
          id: allocateEntityId('auto'),
          input: {
            workspaceId,
            name: 'Direct mismatched caller',
            threadId,
            intervalSeconds: 300,
            prompt: 'Must refuse.',
          },
        },
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );
    await expect(
      getCoreStorageClient(dataRoot).write(target, automationStorageOps.define, {
        workspaceId,
        caller: memberCaller,
        timestamp: '2026-12-22T01:00:00.000Z',
        userId,
        actor: { kind: 'session', userId: nonMemberUserId, sessionId: 'sess_1' },
        mutation: {
          action: 'create',
          id: allocateEntityId('auto'),
          input: {
            workspaceId,
            name: 'Direct mismatched actor',
            threadId,
            intervalSeconds: 300,
            prompt: 'Must refuse.',
          },
        },
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );
    expect(await store.listAuthorizedAutomations([workspaceId], memberCaller)).toEqual([]);
    expect(await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER)).toEqual([]);

    // Active member succeeds.
    const created = await store.createAutomation(userId, {
      workspaceId,
      name: 'Member schedule',
      threadId,
      intervalSeconds: 300,
      prompt: 'Allowed.',
    });
    expect((await store.listAuthorizedAutomations([workspaceId], memberCaller)).length).toBe(1);

    // Non-member cannot read history, update, or delete the schedule.
    await expect(
      store.listHistory(created.id, 10, undefined, workspaceId, nonMemberCaller)
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );
    await expect(
      store.updateAutomation(nonMemberUserId, created.id, {
        expectedRevision: 1,
        name: 'Hijack',
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );
    await expect(store.deleteAutomation(nonMemberUserId, created.id)).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );

    // Revoking member status blocks subsequent person writes inside the deciding transaction immediately.
    await shutdownAllCoreStorageClients();
    const wsPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', workspaceId),
      workspaceId,
      1
    );
    const ws = new Database(wsPath);
    ws.prepare(
      `UPDATE workspace_members
       SET status = 'removed', removed_at = '2026-12-22T01:05:00.000Z', updated_at = '2026-12-22T01:05:00.000Z'
       WHERE workspace_id = ? AND user_id = ?`
    ).run(workspaceId, userId);
    ws.close();

    await expect(
      store.updateAutomation(userId, created.id, { expectedRevision: 1, name: 'After revoke' })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );
  });
});
