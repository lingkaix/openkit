import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId, deriveEntityId, writeRetainedV1 } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { createAutomationOperationImplementations } from '../automation-operations.js';
import type { CoreServices } from '../composition/core-module.js';
import { createExecutionModule } from '../composition/execution.js';
import {
  AutomationMutationError,
  type AutomationPersonAuth,
  AutomationStore,
  scheduledHistoryPublicationIssue,
  type UserStorageCaller,
  verifyAutomationQueueEntryForDispatch,
} from '../lib/automation-store.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { OperationError } from '../operation-error.js';
import {
  storageIdempotencyKey as exportedIdempotencyKey,
  type IdempotentCommandStoreLike,
  runIdempotentCommand,
} from '../runtime/idempotent-command.js';
import { stageSchedulerStartInput } from '../runtime/scheduler-input-staging.js';
import { getTurnMetadata, workspaceHistory } from '../runtime/work-history.js';
import {
  cancelTurn,
  createAutomationTurn,
  createThread,
  createTurn,
} from '../runtime/work-history-writes.js';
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
import { CORE_CALLER } from './storage-caller.js';
import { workspaceTarget } from './workspace-target.js';

const roots: string[] = [];

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

interface AutomationFixture {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly secondMemberUserId: string;
  readonly nonMemberUserId: string;
  readonly adminNonMemberUserId: string;
  readonly threadId: string;
  readonly coreDb: CoreDb;
  readonly memberCaller: UserStorageCaller;
  readonly secondMemberCaller: UserStorageCaller;
  readonly nonMemberCaller: UserStorageCaller;
  readonly adminNonMemberCaller: UserStorageCaller;
  readonly memberAuth: AutomationPersonAuth;
  readonly secondMemberAuth: AutomationPersonAuth;
  readonly nonMemberAuth: AutomationPersonAuth;
  readonly adminNonMemberAuth: AutomationPersonAuth;
  readonly wsPath: string;
}

function createAutomationFixture(): AutomationFixture {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-auto-contract-'));
  roots.push(dataRoot);
  const workspaceId = allocateEntityId('ws');
  const userId = allocateEntityId('usr');
  const secondMemberUserId = allocateEntityId('usr');
  const nonMemberUserId = allocateEntityId('usr');
  const adminNonMemberUserId = allocateEntityId('usr');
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
  for (const uid of [userId, secondMemberUserId, nonMemberUserId, adminNonMemberUserId]) {
    core
      .prepare(`INSERT INTO users (id, display_name, email, status) VALUES (?, ?, ?, 'active')`)
      .run(uid, `User ${uid.slice(-6)}`, `${uid}@example.invalid`);
  }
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
    `INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES (?, 1, 1, '{"kind":"shared"}')`
  ).run(workspaceId);
  for (const memberId of [userId, secondMemberUserId]) {
    ws.prepare(
      `INSERT INTO workspace_members (workspace_id, user_id, status, joined_at, revision, created_at, updated_at)
       VALUES (?, ?, 'active', '2026-12-22T00:00:00.000Z', 1, '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z')`
    ).run(workspaceId, memberId);
  }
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
  const memberCaller: UserStorageCaller = {
    kind: 'user',
    userId,
    isDeploymentAdministrator: false,
  };
  const secondMemberCaller: UserStorageCaller = {
    kind: 'user',
    userId: secondMemberUserId,
    isDeploymentAdministrator: false,
  };
  const nonMemberCaller: UserStorageCaller = {
    kind: 'user',
    userId: nonMemberUserId,
    isDeploymentAdministrator: false,
  };
  const adminNonMemberCaller: UserStorageCaller = {
    kind: 'user',
    userId: adminNonMemberUserId,
    isDeploymentAdministrator: true,
  };
  return {
    dataRoot,
    workspaceId,
    userId,
    secondMemberUserId,
    nonMemberUserId,
    adminNonMemberUserId,
    threadId,
    coreDb,
    memberCaller,
    secondMemberCaller,
    nonMemberCaller,
    adminNonMemberCaller,
    memberAuth: { caller: memberCaller },
    secondMemberAuth: { caller: secondMemberCaller },
    nonMemberAuth: { caller: nonMemberCaller },
    adminNonMemberAuth: { caller: adminNonMemberCaller },
    wsPath,
  };
}

async function seedWorkspaceThread(fixture: AutomationFixture, threadId = fixture.threadId) {
  await createThread(workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER), {
    id: threadId,
    owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
    name: 'Automation Thread',
    preview: 'Seeded Thread',
    status: 'active',
    entryPath: 'conversation',
    threadSource: 'conversation',
    visibility: 'workspace',
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
  });
}

async function removeWorkspaceMember(fixture: AutomationFixture, memberId: string): Promise<void> {
  await shutdownAllCoreStorageClients();
  const ws = new Database(fixture.wsPath);
  try {
    ws.prepare(
      `UPDATE workspace_members
       SET status = 'removed', removed_at = '2026-12-22T01:05:00.000Z', updated_at = '2026-12-22T01:05:00.000Z'
       WHERE workspace_id = ? AND user_id = ?`
    ).run(fixture.workspaceId, memberId);
  } finally {
    ws.close();
  }
}

async function checkDispatchAdmissibleOffMain(
  store: AutomationStore,
  entry: Awaited<ReturnType<typeof enqueueSchedulerAdmissionOffMain>>
): Promise<boolean> {
  return (await verifyAutomationQueueEntryForDispatch(store, entry)) !== null;
}

describe('Execution Automation, Scheduler, and Idempotency shared off-Main storage contract', () => {
  it('runs schedule create, enable, scan, matched poll, Turn creation, event dedup, outcome settle, history, audit, and delete off-Main', async () => {
    let clock = '2026-12-22T01:00:00.000Z';
    const fixture = createAutomationFixture();
    const { dataRoot, workspaceId, userId, threadId, coreDb, memberCaller, memberAuth } = fixture;
    await seedWorkspaceThread(fixture);
    const store = new AutomationStore(coreDb, () => clock);

    // 1. Create starts paused, derives responsibleUserId from admitted caller, and records atomic audit event.
    const created = await store.createAutomation(memberAuth, {
      workspaceId,
      name: 'Morning brief',
      threadId,
      intervalSeconds: 300,
      prompt: 'Summarize recent activity.',
    });
    expect(created.status).toBe('paused');
    expect(created.revision).toBe(1);
    expect(created.responsibleUserId).toBe(userId);
    expect(created.authorization).toBeNull();

    const lineage = await store.getAutomationLineage(created.id);
    expect(lineage).toEqual({ workspaceId, ownerUserId: userId });

    // 2. Enabling without scheduledAt or with stale revision fails closed with AutomationMutationError.
    await expect(
      store.updateAutomation(memberAuth, workspaceId, created.id, {
        expectedRevision: 1,
        status: 'active',
      })
    ).rejects.toBeInstanceOf(AutomationMutationError);
    await expect(
      store.updateAutomation(memberAuth, workspaceId, created.id, {
        expectedRevision: 99,
        status: 'active',
        scheduledAt: '2026-12-22T01:00:00.000Z',
      })
    ).rejects.toBeInstanceOf(AutomationMutationError);

    // 3. Enable with exact scheduledAt binds authorization and nextScheduledAt.
    clock = '2026-12-22T01:01:00.000Z';
    const active = await store.updateAutomation(memberAuth, workspaceId, created.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: '2026-12-22T01:00:00.000Z',
    });
    expect(active.status).toBe('active');
    expect(active.revision).toBe(2);
    expect(active.authorization).toEqual({ userId, revision: 2 });

    const listed = await store.listAuthorizedAutomations([workspaceId], memberCaller);
    expect(listed.map((s) => s.id)).toEqual([created.id]);

    // 4. Scan at 01:20 collapses missed slots into an expired range and emits due live slots.
    const candidates = await store.collectScanCandidates('2026-12-22T01:20:00.000Z');
    expect(candidates.length).toBeGreaterThanOrEqual(2);
    const first = candidates[0]!;
    expect(first.source.kind).toBe('slot');
    expect(first.outcome).toBeNull();

    // 5. Settling accepted BEFORE the canonical Turn exists is refused fail-closed.
    await expect(
      store.settle(first, { kind: 'accepted', at: '2026-12-22T01:20:05.000Z' })
    ).rejects.toBeInstanceOf(AutomationMutationError);

    // 6. General history.turn.create refuses an automation trigger actor.
    const historyScope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
    await expect(
      createTurn(historyScope, {
        turn: {
          id: first.turnId,
          owner: { kind: 'workspace', workspaceId },
          threadId,
          triggerActor: first.snapshot.actor,
          error: null,
          agentId: 'agent-default',
          agentProfileId: null,
          configVersion: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        },
        preview: first.snapshot.prompt,
      })
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 });

    // 7. Real Core enqueue + Automation Turn creation through history.turn.create-for-automation + settle accepted.
    const pollQueueEntry = await enqueueSchedulerAdmissionOffMain(
      dataRoot,
      {
        queueEntryId: first.queueEntryId,
        backendId: 'nanohost',
        requestId: first.requestId,
        workspaceId,
        threadId,
        turnId: first.turnId,
        inputRef: {
          owner: { kind: 'workspace', workspaceId },
          inputId: deriveEntityId('it', ['task-user', first.turnId]),
          digest: first.inputDigest,
        },
        workerStorageChoice: { kind: 'fresh', goalId: null, taskId: null },
        requestedAgentId: 'agent-default',
        triggerActor: first.snapshot.actor,
        now: () => '2026-12-22T01:20:02.000Z',
      },
      CORE_CALLER
    );
    const createdTurn = await createAutomationTurn(historyScope, {
      captureCoverage: { scope: 'server', value: 'on' },
      queueEntryId: first.queueEntryId,
      generation: first.generation,
      turnId: first.turnId,
      threadId: first.snapshot.threadId,
      triggerActor: first.snapshot.actor,
      agentId: 'agent-default',
      agentProfileId: null,
      requestId: first.requestId,
    });
    expect(createdTurn.id).toBe(first.turnId);
    expect(createdTurn.triggerActor).toEqual(first.snapshot.actor);

    const settled = await store.settle(first, {
      kind: 'accepted',
      at: '2026-12-22T01:20:05.000Z',
    });
    expect(settled.outcome).toEqual({ kind: 'accepted', at: '2026-12-22T01:20:05.000Z' });
    // Exact replay succeeds; contradictory outcome replay refuses.
    expect(
      (await store.settle(first, { kind: 'accepted', at: '2026-12-22T01:20:05.000Z' })).outcome
    ).toEqual(settled.outcome);
    await expect(
      store.settle(first, {
        kind: 'refused',
        at: '2026-12-22T01:20:06.000Z',
        reason: 'authority_denied',
      })
    ).rejects.toBeInstanceOf(AutomationMutationError);
    expect(
      (await store.occurrence(workspaceId, { queueEntryId: first.queueEntryId }))?.outcome
    ).toEqual(settled.outcome);

    // 8. External event occurrence matches the real accepted poll slot, rejects mismatched poll Turn/queue key, and deduplicates idempotently.
    const eventThreadId = allocateEntityId('th');
    await expect(
      store.event(workspaceId, {
        scheduleId: created.id,
        eventKey: 'pr-bad-turn',
        sourceTurnId: allocateEntityId('tu'),
        queueEntryId: pollQueueEntry.queueEntryId,
        threadId: eventThreadId,
        prompt: 'Mismatched poll Turn.',
      })
    ).rejects.toBeInstanceOf(AutomationMutationError);
    await expect(
      store.event(workspaceId, {
        scheduleId: created.id,
        eventKey: 'pr-bad-queue',
        sourceTurnId: first.turnId,
        queueEntryId: 'sqe_nonexistent',
        threadId: eventThreadId,
        prompt: 'Mismatched queue key.',
      })
    ).rejects.toBeInstanceOf(AutomationMutationError);
    expect(
      await store.occurrence(workspaceId, { scheduleId: created.id, eventKey: 'pr-bad-turn' })
    ).toBeNull();
    expect(
      await store.occurrence(workspaceId, { scheduleId: created.id, eventKey: 'pr-bad-queue' })
    ).toBeNull();

    const ev1 = await store.event(workspaceId, {
      scheduleId: created.id,
      eventKey: 'pr-42',
      sourceTurnId: first.turnId,
      queueEntryId: pollQueueEntry.queueEntryId,
      threadId: eventThreadId,
      prompt: 'Handle PR #42',
    });
    const ev2 = await store.event(workspaceId, {
      scheduleId: created.id,
      eventKey: 'pr-42',
      sourceTurnId: first.turnId,
      queueEntryId: pollQueueEntry.queueEntryId,
      threadId: allocateEntityId('th'),
      prompt: 'Duplicate PR #42',
    });
    expect(ev2.id).toBe(ev1.id);
    expect(ev2.snapshot.threadId).toBe(eventThreadId);

    // 9. History returns expired range + occurrences with turnPublished flag.
    const history = await store.listHistory(created.id, 50, undefined, workspaceId, memberCaller);
    expect(history.items.some((e) => e.kind === 'expired-range')).toBe(true);
    expect(history.items.some((e) => e.kind === 'occurrence' && e.record.id === ev1.id)).toBe(true);
    const slotHistory = history.items.find(
      (e) => e.kind === 'occurrence' && e.record.id === first.id
    );
    expect(slotHistory?.kind === 'occurrence' && slotHistory.turnPublished).toBe(true);

    // 10. Delete tombstones schedule, clears active list, and appends audit event.
    clock = '2026-12-22T01:25:00.000Z';
    await store.deleteAutomation(memberAuth, workspaceId, created.id);
    expect(await store.listAuthorizedAutomations([workspaceId], memberCaller)).toEqual([]);

    const audits = await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER);
    expect(audits.map((a) => a.action)).toEqual([
      'automation.create',
      'automation.update',
      'automation.fire',
      'automation.fire',
      'automation.fire',
      'automation.delete',
    ]);
    const defAudits = audits.filter((a) => a.action !== 'automation.fire');
    const fireAudits = audits.filter((a) => a.action === 'automation.fire');
    expect(defAudits.every((a) => a.actor.kind === 'user' && a.actor.id === userId)).toBe(true);
    expect(
      fireAudits.every(
        (a) =>
          a.actor.kind === 'automation' &&
          a.actor.id === created.id &&
          a.actor.responsibleUserId === userId
      )
    ).toBe(true);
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
    const fixture = createAutomationFixture();
    const { dataRoot, workspaceId, userId, threadId, coreDb, memberAuth } = fixture;
    const store = new AutomationStore(coreDb, () => '2026-12-22T01:00:00.000Z');
    const created = await store.createAutomation(memberAuth, {
      workspaceId,
      name: 'Hourly check',
      threadId,
      intervalSeconds: 300,
      prompt: 'Check status.',
    });
    await store.updateAutomation(memberAuth, workspaceId, created.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: '2026-12-22T01:00:00.000Z',
    });
    const [occurrence] = await store.collectScanCandidates('2026-12-22T01:01:00.000Z');
    expect(occurrence).toBeDefined();

    // Enqueue scheduler admission off-Main with CORE_CALLER and verify idempotent replay + conflict refusal.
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
    const queued = await enqueueSchedulerAdmissionOffMain(dataRoot, enqueueInput, CORE_CALLER);
    expect(queued.status).toBe('queued');
    const replayed = await enqueueSchedulerAdmissionOffMain(dataRoot, enqueueInput, CORE_CALLER);
    expect(replayed.queueEntryId).toBe(queued.queueEntryId);
    await expect(
      enqueueSchedulerAdmissionOffMain(
        dataRoot,
        {
          ...enqueueInput,
          requestedAgentId: 'agent-different',
        },
        CORE_CALLER
      )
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

  it('CR-ACTING-PERSON-1222 steps 1-3: enforces caller-only acting person, responsible-user-only edit/activate, pure stops, Core-only loops, and unchanged state on refusal', async () => {
    const fixture = createAutomationFixture();
    const {
      dataRoot,
      workspaceId,
      userId: userA,
      secondMemberUserId: userB,
      threadId,
      coreDb,
      memberCaller: callerA,
      nonMemberCaller,
      adminNonMemberCaller,
      memberAuth: authA,
      secondMemberAuth: authB,
      nonMemberAuth,
      adminNonMemberAuth,
    } = fixture;
    await seedWorkspaceThread(fixture);
    const store = new AutomationStore(coreDb, () => '2026-12-22T01:00:00.000Z');
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    const client = getCoreStorageClient(dataRoot);

    const createPayload = {
      workspaceId,
      name: 'Probe schedule',
      threadId,
      intervalSeconds: 300,
      prompt: 'Original prompt from A.',
    };

    // Probe 1a: Core counterexample on define (with and without retired userId) is refused; zero rows, zero audits.
    await expect(
      client.write(target, automationStorageOps.define, {
        workspaceId,
        caller: CORE_CALLER,
        timestamp: '2026-12-22T01:00:00.000Z',
        mutation: { action: 'create', id: allocateEntityId('auto'), input: createPayload },
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );
    await expect(
      client.write(target, automationStorageOps.define, {
        workspaceId,
        caller: CORE_CALLER,
        timestamp: '2026-12-22T01:00:00.000Z',
        userId: userB,
        mutation: { action: 'create', id: allocateEntityId('auto'), input: createPayload },
      } as never)
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'invalid_request'
    );

    // Probe 1b: Non-member ordinary user AND non-member deployment administrator are both refused on define!
    await expect(store.createAutomation(nonMemberAuth, createPayload)).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );
    await expect(store.createAutomation(adminNonMemberAuth, createPayload)).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );

    // Probe 1c: Retired identity fields rejected by presence even with valid live member A (outer, create, update, delete).
    for (const extra of [
      { userId: userA },
      { userId: undefined },
      { actor: { kind: 'session', userId: userA, sessionId: 's1' } },
      { responsibleUserId: userA },
      { authorization: { userId: userA, revision: 1 } },
    ]) {
      await expect(
        client.write(target, automationStorageOps.define, {
          workspaceId,
          caller: callerA,
          timestamp: '2026-12-22T01:00:00.000Z',
          ...extra,
          mutation: { action: 'create', id: allocateEntityId('auto'), input: createPayload },
        } as never)
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof OperationError && err.code === 'invalid_request'
      );
    }
    await expect(
      client.write(target, automationStorageOps.define, {
        workspaceId,
        caller: callerA,
        timestamp: '2026-12-22T01:00:00.000Z',
        mutation: {
          action: 'create',
          id: allocateEntityId('auto'),
          userId: userB,
          input: createPayload,
        },
      } as never)
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'invalid_request'
    );

    // Verify ZERO schedules and ZERO audits were written by all refused calls above.
    expect(await store.listAuthorizedAutomations([workspaceId], callerA)).toEqual([]);
    expect(await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER)).toEqual([]);

    // Probe 2: Two live members A and B.
    const schedA = await store.createAutomation(authA, createPayload);
    expect(schedA.responsibleUserId).toBe(userA);
    expect(schedA.status).toBe('paused');

    // Retired identity field on delete mutation envelope is rejected before any effect.
    await expect(
      client.write(target, automationStorageOps.define, {
        workspaceId,
        caller: callerA,
        timestamp: '2026-12-22T01:00:01.000Z',
        mutation: { action: 'delete', id: schedA.id, userId: userA },
      } as never)
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'invalid_request'
    );

    // B cannot edit A's paused prompt or activate A's definition.
    await expect(
      store.updateAutomation(authB, workspaceId, schedA.id, {
        expectedRevision: 1,
        prompt: 'Prompt substituted by B while paused.',
      })
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    await expect(
      store.updateAutomation(authB, workspaceId, schedA.id, {
        expectedRevision: 1,
        status: 'active',
        scheduledAt: '2026-12-22T01:00:00.000Z',
      })
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    expect(await store.getAutomation(schedA.id, workspaceId, callerA)).toMatchObject({
      revision: 1,
      status: 'paused',
      prompt: 'Original prompt from A.',
      authorization: null,
    });
    expect((await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER)).length).toBe(1);

    // A activates S; B cannot edit A's active prompt without status, nor smuggle a prompt edit alongside status:'paused'.
    const activeA = await store.updateAutomation(authA, workspaceId, schedA.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: '2026-12-22T01:00:00.000Z',
    });
    expect(activeA.revision).toBe(2);
    expect(activeA.authorization).toEqual({ userId: userA, revision: 2 });

    await expect(
      store.updateAutomation(authB, workspaceId, schedA.id, {
        expectedRevision: 2,
        prompt: 'Prompt substituted by B while active.',
      })
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    await expect(
      store.updateAutomation(authB, workspaceId, schedA.id, {
        expectedRevision: 2,
        status: 'paused',
        prompt: 'Smuggled edit on pause.',
      })
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    expect(await store.getAutomation(schedA.id, workspaceId, callerA)).toMatchObject({
      revision: 2,
      status: 'active',
      prompt: 'Original prompt from A.',
      authorization: { userId: userA, revision: 2 },
    });
    expect((await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER)).length).toBe(2);

    // B CAN perform a pure pause: responsibleUserId stays A, authorization clears, Audit names B!
    const pausedByB = await store.updateAutomation(authB, workspaceId, schedA.id, {
      expectedRevision: 2,
      status: 'paused',
    });
    expect(pausedByB.status).toBe('paused');
    expect(pausedByB.revision).toBe(3);
    expect(pausedByB.responsibleUserId).toBe(userA);
    expect(pausedByB.actor.responsibleUserId).toBe(userA);
    expect(pausedByB.authorization).toBeNull();
    expect(pausedByB.nextScheduledAt).toBeNull();
    const auditsAfterStop = await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER);
    expect(auditsAfterStop[auditsAfterStop.length - 1]!.actor).toEqual({
      kind: 'user',
      id: userB,
    });

    // B can also delete a schedule created by A, and Audit records B without altering A's ownership.
    const schedA2 = await store.createAutomation(authA, {
      ...createPayload,
      name: 'Second schedule',
    });
    await store.deleteAutomation(authB, workspaceId, schedA2.id);
    const auditsAfterDel = await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER);
    expect(auditsAfterDel[auditsAfterDel.length - 1]!).toMatchObject({
      action: 'automation.delete',
      actor: { kind: 'user', id: userB },
    });

    // A reactivates schedA so we can test Core-only loop writes + user caller refusals (fresh AND replay!).
    const reactivated = await store.updateAutomation(authA, workspaceId, schedA.id, {
      expectedRevision: 3,
      status: 'active',
      scheduledAt: '2026-12-22T01:05:00.000Z',
    });
    expect(reactivated.nextScheduledAt).toBe('2026-12-22T01:05:00.000Z');

    // Probe 3a: User caller (live member A AND admin) refused on scan; cursor/rows unchanged!
    for (const userCaller of [callerA, adminNonMemberCaller, nonMemberCaller]) {
      await expect(
        client.write(target, automationStorageOps.scan, {
          workspaceId,
          caller: userCaller,
          generation: 1,
          timestamp: '2026-12-22T01:06:00.000Z',
        })
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
      );
    }
    expect(await store.getAutomation(schedA.id, workspaceId, callerA)).toMatchObject({
      nextScheduledAt: '2026-12-22T01:05:00.000Z',
      greatestAccountedScheduledAt: null,
    });

    // Real Core scan emits due slot cleanly and appends automation.fire Audit in the same transaction (B1).
    const auditsBeforeScan = await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER);
    const [slot] = await store.collectScanCandidates('2026-12-22T01:06:00.000Z');
    expect(slot).toBeDefined();
    expect(slot!.scheduleId).toBe(schedA.id);
    const auditsAfterScan = await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER);
    expect(auditsAfterScan.length).toBe(auditsBeforeScan.length + 1);
    expect(auditsAfterScan[auditsAfterScan.length - 1]!).toMatchObject({
      action: 'automation.fire',
      actor: slot!.snapshot.actor,
      turnId: slot!.turnId,
      requestId: slot!.requestId,
      resource: `automation-occurrence:${slot!.id}`,
      outcome: 'succeeded',
    });

    // User caller refused on outcome (before AND after settlement!).
    await expect(
      client.write(target, automationStorageOps.outcome, {
        workspaceId,
        caller: callerA,
        queueEntryId: slot!.queueEntryId,
        outcome: { kind: 'refused', at: '2026-12-22T01:06:01.000Z', reason: 'authority_denied' },
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );
    expect(
      (await store.occurrence(workspaceId, { queueEntryId: slot!.queueEntryId }))?.outcome
    ).toBeNull();

    // Real Core enqueue + Turn creation + settle accepted, then user caller STILL refused on settled outcome replay!
    await enqueueSchedulerAdmissionOffMain(
      dataRoot,
      {
        queueEntryId: slot!.queueEntryId,
        backendId: 'nanohost',
        requestId: slot!.requestId,
        workspaceId,
        threadId: slot!.snapshot.threadId,
        turnId: slot!.turnId,
        inputRef: {
          owner: { kind: 'workspace', workspaceId },
          inputId: deriveEntityId('it', ['task-user', slot!.turnId]),
          digest: slot!.inputDigest,
        },
        workerStorageChoice: { kind: 'fresh', goalId: null, taskId: null },
        requestedAgentId: 'agent-default',
        profileRef: null,
        modelId: null,
        triggerActor: slot!.snapshot.actor,
        now: () => '2026-12-22T01:06:01.000Z',
      },
      CORE_CALLER
    );
    await createAutomationTurn(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), {
      captureCoverage: { scope: 'server', value: 'on' },
      queueEntryId: slot!.queueEntryId,
      generation: slot!.generation,
      turnId: slot!.turnId,
      threadId: slot!.snapshot.threadId,
      triggerActor: slot!.snapshot.actor,
      agentId: 'agent-default',
      agentProfileId: null,
      requestId: slot!.requestId,
    });
    const settledSlot = await store.settle(slot!, {
      kind: 'accepted',
      at: '2026-12-22T01:06:02.000Z',
    });
    await expect(
      client.write(target, automationStorageOps.outcome, {
        workspaceId,
        caller: callerA,
        queueEntryId: slot!.queueEntryId,
        outcome: settledSlot.outcome!,
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );

    // User caller refused on event (fresh AND duplicate replay!).
    const evThread = allocateEntityId('th');
    await expect(
      client.write(target, automationStorageOps.event, {
        workspaceId,
        caller: callerA,
        generation: 1,
        scheduleId: schedA.id,
        eventKey: 'ev-user-attempt',
        sourceTurnId: slot!.turnId,
        queueEntryId: slot!.queueEntryId,
        threadId: evThread,
        prompt: 'User event attempt.',
        timestamp: '2026-12-22T01:06:03.000Z',
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );
    expect(
      await store.occurrence(workspaceId, { scheduleId: schedA.id, eventKey: 'ev-user-attempt' })
    ).toBeNull();

    // Core records valid event (and fire Audit), then user caller STILL refused on duplicate eventKey replay!
    const auditsBeforeEv = await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER);
    const validEvent = await store.event(workspaceId, {
      scheduleId: schedA.id,
      eventKey: 'ev-core-1',
      sourceTurnId: slot!.turnId,
      queueEntryId: slot!.queueEntryId,
      threadId: evThread,
      prompt: 'Core event.',
    });
    const auditsAfterEv = await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER);
    expect(auditsAfterEv.length).toBe(auditsBeforeEv.length + 1);
    expect(
      auditsAfterEv.find((a) => a.resource === `automation-occurrence:${validEvent.id}`)
    ).toMatchObject({
      action: 'automation.fire',
      resource: `automation-occurrence:${validEvent.id}`,
      outcome: 'succeeded',
    });
    await expect(
      client.write(target, automationStorageOps.event, {
        workspaceId,
        caller: callerA,
        generation: 1,
        scheduleId: schedA.id,
        eventKey: 'ev-core-1',
        sourceTurnId: slot!.turnId,
        queueEntryId: slot!.queueEntryId,
        threadId: evThread,
        prompt: 'Core event.',
        timestamp: '2026-12-22T01:06:04.000Z',
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );
    expect(validEvent.source.kind).toBe('event');

    // Probe 3b: Legacy split binding (stored authorization.userId = B != responsibleUserId = A) is NOT relabelled and starts NO runnable work!
    const splitId = allocateEntityId('auto');
    const splitSchedule = {
      id: splitId,
      workspaceId,
      name: 'Legacy split binding',
      threadId,
      intervalSeconds: 300,
      prompt: 'Must not run until A activates.',
      responsibleUserId: userA,
      actor: { kind: 'automation', id: splitId, responsibleUserId: userA },
      status: 'active',
      revision: 2,
      authorization: { userId: userB, revision: 2 },
      nextScheduledAt: '2026-12-22T01:00:00.000Z',
      greatestAccountedScheduledAt: null,
      createdAt: '2026-12-22T00:50:00.000Z',
      updatedAt: '2026-12-22T00:55:00.000Z',
      deletedAt: null,
    };
    await shutdownAllCoreStorageClients();
    const ws = new Database(fixture.wsPath);
    try {
      const env = writeRetainedV1(splitSchedule);
      ws.prepare(
        `INSERT INTO recurring_schedules (
           id, workspace_id, responsible_user_id, status, revision,
           next_scheduled_at, record_json, schema_version
         ) VALUES (?, ?, ?, 'active', 2, ?, ?, ?)`
      ).run(
        splitId,
        workspaceId,
        userA,
        Date.parse('2026-12-22T01:00:00.000Z'),
        JSON.stringify(splitSchedule),
        env.schemaVersion
      );
    } finally {
      ws.close();
    }
    const splitCandidates = await store.collectScanCandidates('2026-12-22T01:01:00.000Z');
    expect(splitCandidates.some((o) => o.scheduleId === splitId)).toBe(false);
    // Stored split binding is preserved un-relabelled, and refused slot is visible in history!
    const splitAfter = await store.getAutomation(splitId, workspaceId, callerA);
    expect(splitAfter.responsibleUserId).toBe(userA);
    expect(splitAfter.authorization).toEqual({ userId: userB, revision: 2 });
    const splitHistory = await store.listHistory(splitId, 10, undefined, workspaceId, callerA);
    expect(
      splitHistory.items.some(
        (item) =>
          item.kind === 'occurrence' &&
          item.record.outcome?.kind === 'refused' &&
          item.record.outcome.reason === 'authority_denied'
      )
    ).toBe(true);
  });

  it('CR-ACTING-PERSON-1222 step 4: binds enqueue caller, refuses fabricated automation queue rows at dispatch, blocks removed members before scan and before Turn creation, and recovers exact Turn across restart', async () => {
    const fixture = createAutomationFixture();
    const {
      dataRoot,
      workspaceId,
      userId: userA,
      threadId,
      coreDb,
      memberCaller: callerA,
      secondMemberCaller: callerB,
      memberAuth: authA,
    } = fixture;
    await seedWorkspaceThread(fixture);
    const store = new AutomationStore(coreDb, () => '2026-12-22T01:00:00.000Z');
    const historyScope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);

    const sched = await store.createAutomation(authA, {
      workspaceId,
      name: 'Step 4 schedule',
      threadId,
      intervalSeconds: 300,
      prompt: 'Run Step 4 verification.',
    });
    await store.updateAutomation(authA, workspaceId, sched.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: '2026-12-22T01:00:00.000Z',
    });

    // Step 4 probe A: Enqueue refuses wrong caller combinations BEFORE replay!
    const fakeAutoTurn = allocateEntityId('tu');
    const fakeAutoEntryInput = {
      queueEntryId: 'sqe_fake_auto_1',
      backendId: 'nanohost',
      requestId: 'req_fake_auto_1',
      workspaceId,
      threadId,
      turnId: fakeAutoTurn,
      inputRef: {
        owner: { kind: 'workspace' as const, workspaceId },
        inputId: deriveEntityId('it', ['task-user', fakeAutoTurn]),
        digest: sha256Hex('Fabricated automation input.'),
      },
      workerStorageChoice: { kind: 'fresh' as const, goalId: null, taskId: null },
      requestedAgentId: 'agent-default',
      triggerActor: { kind: 'automation' as const, id: sched.id, responsibleUserId: userA },
      now: () => '2026-12-22T01:00:01.000Z',
    };
    // User caller cannot enqueue an automation row!
    await expect(
      enqueueSchedulerAdmissionOffMain(dataRoot, fakeAutoEntryInput, callerA)
    ).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });
    // Core caller cannot enqueue a user row, and User B cannot enqueue a User A row!
    const userTurnId = allocateEntityId('tu');
    const userEntryInput = {
      ...fakeAutoEntryInput,
      queueEntryId: 'sqe_user_mismatch_1',
      turnId: userTurnId,
      triggerActor: { kind: 'user' as const, id: userA },
    };
    await expect(
      enqueueSchedulerAdmissionOffMain(dataRoot, userEntryInput, CORE_CALLER)
    ).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });
    await expect(
      enqueueSchedulerAdmissionOffMain(dataRoot, userEntryInput, callerB)
    ).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });

    // Primary Probe 1: Direct Core enqueue with a made-up automation actor -> NO Turn created, NO dispatch launch!
    const fakeQueued = await enqueueSchedulerAdmissionOffMain(
      dataRoot,
      fakeAutoEntryInput,
      CORE_CALLER
    );
    expect(fakeQueued.status).toBe('queued');
    await expect(
      createAutomationTurn(historyScope, {
        captureCoverage: { scope: 'server', value: 'on' },
        queueEntryId: fakeQueued.queueEntryId,
        generation: 1,
        turnId: fakeAutoTurn,
        threadId,
        triggerActor: fakeAutoEntryInput.triggerActor,
        agentId: 'agent-default',
        agentProfileId: null,
        requestId: fakeQueued.requestId,
      })
    ).rejects.toMatchObject({ code: 'not_found', status: 404 });
    expect(await checkDispatchAdmissibleOffMain(store, fakeQueued)).toBe(false);
    await cancelSchedulerAdmissionOffMain(dataRoot, {
      workspaceId,
      queueEntryId: fakeQueued.queueEntryId,
    });

    // Primary Probe 3 (positive control): Restart between Core enqueue and Turn creation with A still active creates exact original Turn!
    const [slot1] = await store.collectScanCandidates('2026-12-22T01:00:30.000Z');
    expect(slot1).toBeDefined();
    const queued1 = await enqueueSchedulerAdmissionOffMain(
      dataRoot,
      {
        queueEntryId: slot1!.queueEntryId,
        backendId: 'nanohost',
        requestId: slot1!.requestId,
        workspaceId,
        threadId,
        turnId: slot1!.turnId,
        inputRef: {
          owner: { kind: 'workspace', workspaceId },
          inputId: deriveEntityId('it', ['task-user', slot1!.turnId]),
          digest: slot1!.inputDigest,
        },
        workerStorageChoice: { kind: 'fresh', goalId: null, taskId: null },
        requestedAgentId: 'agent-default',
        triggerActor: slot1!.snapshot.actor,
        now: () => '2026-12-22T01:00:31.000Z',
      },
      CORE_CALLER
    );
    // Simulate process restart before Turn creation.
    await shutdownAllCoreStorageClients();
    const recoveredTurn = await createAutomationTurn(historyScope, {
      captureCoverage: { scope: 'server', value: 'on' },
      queueEntryId: slot1!.queueEntryId,
      generation: slot1!.generation,
      turnId: slot1!.turnId,
      threadId: slot1!.snapshot.threadId,
      triggerActor: slot1!.snapshot.actor,
      agentId: 'agent-default',
      agentProfileId: null,
      requestId: slot1!.requestId,
    });
    expect(recoveredTurn.id).toBe(slot1!.turnId);
    expect(recoveredTurn.triggerActor).toEqual(slot1!.snapshot.actor);
    // Idempotent repeat returns the exact same Turn.
    const repeatTurn = await createAutomationTurn(historyScope, {
      captureCoverage: { scope: 'server', value: 'on' },
      queueEntryId: slot1!.queueEntryId,
      generation: slot1!.generation,
      turnId: slot1!.turnId,
      threadId: slot1!.snapshot.threadId,
      triggerActor: slot1!.snapshot.actor,
      agentId: 'agent-default',
      agentProfileId: null,
      requestId: slot1!.requestId,
    });
    expect(repeatTurn.id).toBe(slot1!.turnId);
    // Before occurrence settles accepted, dispatch refuses to claim.
    expect(await checkDispatchAdmissibleOffMain(store, queued1)).toBe(false);
    await store.settle(slot1!, { kind: 'accepted', at: '2026-12-22T01:00:32.000Z' });
    expect(await checkDispatchAdmissibleOffMain(store, queued1)).toBe(true);
    // A queue entry whose modelId/profileRef does not match the occurrence is refused at dispatch.
    expect(
      await checkDispatchAdmissibleOffMain(store, { ...queued1, modelId: 'other-model' })
    ).toBe(false);

    // Primary Probe 2: Remove A between enqueue and Turn creation -> NO Turn created, queue reservation cancelled, occurrence settles refused!
    const secondSlotList = await store.collectScanCandidates('2026-12-22T01:05:30.000Z');
    const slot2 = secondSlotList.find((o) => o.id !== slot1!.id);
    expect(slot2).toBeDefined();
    const queued2 = await enqueueSchedulerAdmissionOffMain(
      dataRoot,
      {
        queueEntryId: slot2!.queueEntryId,
        backendId: 'nanohost',
        requestId: slot2!.requestId,
        workspaceId,
        threadId,
        turnId: slot2!.turnId,
        inputRef: {
          owner: { kind: 'workspace', workspaceId },
          inputId: deriveEntityId('it', ['task-user', slot2!.turnId]),
          digest: slot2!.inputDigest,
        },
        workerStorageChoice: { kind: 'fresh', goalId: null, taskId: null },
        requestedAgentId: 'agent-default',
        triggerActor: slot2!.snapshot.actor,
        now: () => '2026-12-22T01:05:31.000Z',
      },
      CORE_CALLER
    );
    await removeWorkspaceMember(fixture, userA);

    // Turn creation fails closed inside the deciding Workspace transaction when A is removed.
    await expect(
      createAutomationTurn(historyScope, {
        captureCoverage: { scope: 'server', value: 'on' },
        queueEntryId: slot2!.queueEntryId,
        generation: slot2!.generation,
        turnId: slot2!.turnId,
        threadId: slot2!.snapshot.threadId,
        triggerActor: slot2!.snapshot.actor,
        agentId: 'agent-default',
        agentProfileId: null,
        requestId: slot2!.requestId,
      })
    ).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });
    await expect(getTurnMetadata(historyScope, slot2!.turnId)).rejects.toThrow();

    // Queue reservation is cancelled (freeing queue slot) and proved refusal settles even after A is removed!
    const cancelled2 = await cancelSchedulerAdmissionOffMain(dataRoot, {
      workspaceId,
      queueEntryId: queued2.queueEntryId,
    });
    expect(cancelled2.status).toBe('cancelled');
    const refused2 = await store.settle(slot2!, {
      kind: 'refused',
      at: '2026-12-22T01:05:35.000Z',
      reason: 'authority_denied',
    });
    expect(refused2.outcome).toEqual({
      kind: 'refused',
      at: '2026-12-22T01:05:35.000Z',
      reason: 'authority_denied',
    });

    // Separate case: Remove A BEFORE scan -> due slot at 01:10 is NOT promoted to runnable work, and event refuses!
    const afterRemoveCandidates = await store.collectScanCandidates('2026-12-22T01:10:30.000Z');
    expect(afterRemoveCandidates).toEqual([]);
    await expect(
      store.event(workspaceId, {
        scheduleId: sched.id,
        eventKey: 'ev-after-remove',
        sourceTurnId: slot1!.turnId,
        queueEntryId: slot1!.queueEntryId,
        threadId: allocateEntityId('th'),
        prompt: 'Must refuse after A removed.',
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );
    // And A can no longer edit the schedule after removal.
    await expect(
      store.updateAutomation(authA, workspaceId, sched.id, {
        expectedRevision: 2,
        name: 'After revoke',
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );
  });

  it('enforces canonical active User (A1), Core queue reservation (A2), absent profile binding (A3), zero Main SQLite (Comp A1), and retry/cancel actor Audit (Comp A2)', async () => {
    const fixture = createAutomationFixture();
    const {
      dataRoot,
      workspaceId,
      userId: userA,
      secondMemberUserId: userB,
      threadId,
      coreDb,
      memberCaller: callerA,
      memberAuth: authA,
      secondMemberCaller: callerB,
    } = fixture;
    await seedWorkspaceThread(fixture);
    const store = new AutomationStore(coreDb, () => '2026-12-22T01:00:00.000Z');
    const historyScope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);

    // Composition A1: cold composed Automation requests make ZERO Main-thread better-sqlite3 prepares!
    const executionModule = createExecutionModule({
      dataRoot,
      mode: 'server',
      bootId: 'boot_comp_test',
      releaseIdentity: { version: '0.2.0', commit: '0'.repeat(40), dirty: false },
      runtimeConfig: {
        current: () => ({
          openKitConfig: {},
          workspaceConfigs: [
            {
              workspaceId,
              path: join(dataRoot, 'workspaces', workspaceId, 'workspace.json'),
              config: { workspace: {} },
            },
          ],
        }),
      } as unknown as CoreServices['runtimeConfig'],
      vault: {} as unknown as CoreServices['vault'],
      fileAdmission: {} as unknown as CoreServices['fileAdmission'],
      readiness: () => ({}) as unknown as ReturnType<CoreServices['readiness']>,
      shutdown: {} as unknown as CoreServices['shutdown'],
      invoke: async () => undefined,
    });
    const ops = executionModule.operations!;
    let mainPrepares = 0;
    const origPrepare = Database.prototype.prepare;
    Database.prototype.prepare = function (
      this: Database.Database,
      ...args: Parameters<typeof origPrepare>
    ) {
      mainPrepares += 1;
      return origPrepare.apply(this, args);
    } as typeof origPrepare;
    try {
      const publicCtxA = {
        kind: 'public' as const,
        actor: { kind: 'session' as const, userId: userA },
        actorRef: { kind: 'user' as const, id: userA },
        caller: callerA,
        authentication: { credentialKind: 'session' as const, credentialId: null },
        publicRequestId: 'req_auto_comp_create',
        scope: { kind: 'workspace' as const, workspaceId },
      };
      const createdCold = await ops['automation.create']!(
        {
          workspaceId,
          name: 'Cold composed schedule',
          threadId,
          intervalSeconds: 300,
          prompt: 'Cold check.',
        },
        publicCtxA as never
      );
      expect(createdCold.status).toBe('paused');
      const lineage = await executionModule.readers!.automation!(createdCold.id);
      expect(lineage).toEqual({ workspaceId, ownerUserId: userA });
      await ops['automation.list']!({}, {
        ...publicCtxA,
        scope: { kind: 'authorized-workspace-set' as const, workspaceIds: [workspaceId] },
      } as never);
      await ops['automation.update']!(
        {
          automationId: createdCold.id,
          expectedRevision: 1,
          status: 'active',
          scheduledAt: '2026-12-22T01:05:00.000Z',
        },
        { ...publicCtxA, resolvedLineage: { workspaceId, ownerUserId: userA } } as never
      );
      await ops['automation.history']!({ automationId: createdCold.id, limit: 10 }, {
        ...publicCtxA,
        resolvedLineage: { workspaceId, ownerUserId: userA },
      } as never);
      await ops['automation.delete']!({ automationId: createdCold.id }, {
        ...publicCtxA,
        resolvedLineage: { workspaceId, ownerUserId: userA },
      } as never);
      expect(mainPrepares).toBe(0);
    } finally {
      Database.prototype.prepare = origPrepare;
    }

    // Create and activate schedule with omitted profileId (profileId: undefined).
    const sched = await store.createAutomation(authA, {
      workspaceId,
      name: 'No-profile schedule',
      threadId,
      intervalSeconds: 300,
      prompt: 'Check status.',
    });
    await store.updateAutomation(authA, workspaceId, sched.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: '2026-12-22T01:05:00.000Z',
    });

    // A2: Skipping Core enqueue MUST refuse both createAutomationTurn AND AutomationStore.settle('accepted')!
    const [slotNoQueue] = await store.collectScanCandidates('2026-12-22T01:05:10.000Z');
    expect(slotNoQueue).toBeDefined();
    await expect(
      createAutomationTurn(historyScope, {
        captureCoverage: { scope: 'server', value: 'on' },
        queueEntryId: slotNoQueue!.queueEntryId,
        generation: slotNoQueue!.generation,
        turnId: slotNoQueue!.turnId,
        threadId: slotNoQueue!.snapshot.threadId,
        triggerActor: slotNoQueue!.snapshot.actor,
        agentId: 'agent-default',
        agentProfileId: null,
        requestId: slotNoQueue!.requestId,
      })
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });
    await expect(
      store.settle(slotNoQueue!, { kind: 'accepted', at: '2026-12-22T01:05:11.000Z' })
    ).rejects.toThrow(AutomationMutationError);
    expect(
      (await store.occurrence(workspaceId, { queueEntryId: slotNoQueue!.queueEntryId }))?.outcome
    ).toBeNull();

    // Enqueue with null profileRef, then test A3: injecting a non-null profileId MUST refuse!
    const queuedNoProfile = await enqueueSchedulerAdmissionOffMain(
      dataRoot,
      {
        queueEntryId: slotNoQueue!.queueEntryId,
        backendId: 'nanohost',
        requestId: slotNoQueue!.requestId,
        workspaceId,
        threadId,
        turnId: slotNoQueue!.turnId,
        inputRef: {
          owner: { kind: 'workspace', workspaceId },
          inputId: deriveEntityId('it', ['task-user', slotNoQueue!.turnId]),
          digest: slotNoQueue!.inputDigest,
        },
        workerStorageChoice: { kind: 'fresh', goalId: null, taskId: null },
        requestedAgentId: 'agent-default',
        profileRef: null,
        modelId: null,
        triggerActor: slotNoQueue!.snapshot.actor,
        now: () => '2026-12-22T01:05:12.000Z',
      },
      CORE_CALLER
    );
    await expect(
      createAutomationTurn(historyScope, {
        captureCoverage: { scope: 'server', value: 'on' },
        queueEntryId: slotNoQueue!.queueEntryId,
        generation: slotNoQueue!.generation,
        turnId: slotNoQueue!.turnId,
        threadId: slotNoQueue!.snapshot.threadId,
        triggerActor: slotNoQueue!.snapshot.actor,
        agentId: 'agent-default',
        agentProfileId: 'prof_injected',
        requestId: slotNoQueue!.requestId,
      })
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });
    // Exact null profile succeeds and passes publication issue check.
    const createdTurn = await createAutomationTurn(historyScope, {
      captureCoverage: { scope: 'server', value: 'on' },
      queueEntryId: slotNoQueue!.queueEntryId,
      generation: slotNoQueue!.generation,
      turnId: slotNoQueue!.turnId,
      threadId: slotNoQueue!.snapshot.threadId,
      triggerActor: slotNoQueue!.snapshot.actor,
      agentId: 'agent-default',
      agentProfileId: null,
      requestId: slotNoQueue!.requestId,
    });
    expect(createdTurn.agentProfileId).toBeNull();
    // Publication issue catches profile mismatch directly (A3).
    expect(
      await scheduledHistoryPublicationIssue(dataRoot, {
        ...queuedNoProfile,
        profileRef: 'prof_other',
      })
    ).toBe('turn_contradictory');

    // Enqueue a second due slot BEFORE disabling User A so we can prove Turn creation checks Core active User atomically via ctx.coreTx!
    const secondSlotBeforeDisable = (
      await store.collectScanCandidates('2026-12-22T01:10:05.000Z')
    ).find((o) => o.id !== slotNoQueue!.id);
    expect(secondSlotBeforeDisable).toBeDefined();
    await enqueueSchedulerAdmissionOffMain(
      dataRoot,
      {
        queueEntryId: secondSlotBeforeDisable!.queueEntryId,
        backendId: 'nanohost',
        requestId: secondSlotBeforeDisable!.requestId,
        workspaceId,
        threadId,
        turnId: secondSlotBeforeDisable!.turnId,
        inputRef: {
          owner: { kind: 'workspace', workspaceId },
          inputId: deriveEntityId('it', ['task-user', secondSlotBeforeDisable!.turnId]),
          digest: secondSlotBeforeDisable!.inputDigest,
        },
        workerStorageChoice: { kind: 'fresh', goalId: null, taskId: null },
        requestedAgentId: 'agent-default',
        profileRef: null,
        modelId: null,
        triggerActor: secondSlotBeforeDisable!.snapshot.actor,
        now: () => '2026-12-22T01:10:06.000Z',
      },
      CORE_CALLER
    );

    // A1: Disable canonical User A while keeping active workspace_members row!
    await shutdownAllCoreStorageClients();
    const coreDisable = new Database(coreDbPath(dataRoot));
    try {
      coreDisable.prepare(`UPDATE users SET status = 'disabled' WHERE id = ?`).run(userA);
    } finally {
      coreDisable.close();
    }

    // Turn creation for the already-queued second slot MUST refuse via ctx.coreTx now that User A is disabled!
    await expect(
      createAutomationTurn(historyScope, {
        captureCoverage: { scope: 'server', value: 'on' },
        queueEntryId: secondSlotBeforeDisable!.queueEntryId,
        generation: secondSlotBeforeDisable!.generation,
        turnId: secondSlotBeforeDisable!.turnId,
        threadId: secondSlotBeforeDisable!.snapshot.threadId,
        triggerActor: secondSlotBeforeDisable!.snapshot.actor,
        agentId: 'agent-default',
        agentProfileId: null,
        requestId: secondSlotBeforeDisable!.requestId,
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );

    // Settlement of the ALREADY created Turn + queue reservation still succeeds (do not lose decided settlement).
    const settledAfterDisable = await store.settle(slotNoQueue!, {
      kind: 'accepted',
      at: '2026-12-22T01:10:11.000Z',
    });
    expect(settledAfterDisable.outcome?.kind).toBe('accepted');

    // Dispatch verifier MUST refuse now that User A is disabled in Identity!
    expect(await verifyAutomationQueueEntryForDispatch(store, queuedNoProfile)).toBeNull();

    // Direct registered define write with retained admitted caller A MUST refuse inside the worker via ctx.coreTx!
    const wsTargetDirect = await workspaceTarget(dataRoot, workspaceId);
    await expect(
      getCoreStorageClient(dataRoot).write(wsTargetDirect, automationStorageOps.define, {
        workspaceId,
        caller: callerA,
        timestamp: '2026-12-22T01:10:12.000Z',
        mutation: {
          action: 'create',
          id: allocateEntityId('auto'),
          input: {
            workspaceId,
            name: 'Direct after disable',
            threadId,
            intervalSeconds: 300,
            prompt: 'Must refuse directly in worker.',
          },
        },
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );

    // Core scan refuses due slot at 01:15:00 for disabled User A (emits denied fire Audit and no runnable candidate).
    const auditsBeforeDisabledScan = await listWorkspaceAuditEvents(
      dataRoot,
      workspaceId,
      CORE_CALLER
    );
    const beforeDisabledIds = new Set(auditsBeforeDisabledScan.map((a) => a.id));
    const afterDisableCandidates = await store.collectScanCandidates('2026-12-22T01:15:10.000Z');
    expect(afterDisableCandidates.some((o) => o.scheduledAt === '2026-12-22T01:15:00.000Z')).toBe(
      false
    );
    const auditsAfterDisabledScan = await listWorkspaceAuditEvents(
      dataRoot,
      workspaceId,
      CORE_CALLER
    );
    const addedDisabledAudits = auditsAfterDisabledScan.filter((a) => !beforeDisabledIds.has(a.id));
    expect(addedDisabledAudits).toHaveLength(1);
    expect(addedDisabledAudits[0]!).toMatchObject({
      action: 'automation.fire',
      outcome: 'denied',
      errorCode: 'authority_denied',
    });

    // Core enqueue refuses disabled responsible User directly in Core DB!
    const fakeDisabledTurnId = allocateEntityId('tu');
    await expect(
      enqueueSchedulerAdmissionOffMain(
        dataRoot,
        {
          queueEntryId: 'sqe_disabled_user',
          backendId: 'nanohost',
          requestId: 'req_disabled_enqueue',
          workspaceId,
          threadId,
          turnId: fakeDisabledTurnId,
          inputRef: {
            owner: { kind: 'workspace', workspaceId },
            inputId: deriveEntityId('it', ['task-user', fakeDisabledTurnId]),
            digest: sha256Hex('Disabled user prompt'),
          },
          workerStorageChoice: { kind: 'fresh', goalId: null, taskId: null },
          requestedAgentId: 'agent-default',
          profileRef: null,
          modelId: null,
          triggerActor: { kind: 'automation', id: sched.id, responsibleUserId: userA },
          now: () => '2026-12-22T01:10:12.000Z',
        },
        CORE_CALLER
      )
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );

    // Composition A2: scheduler.retry and scheduler.cancel Audit records the acting member (NOT null, NOT original requestId)!
    const userTurnId = allocateEntityId('tu');
    const stagedRef = await stageSchedulerStartInput(
      dataRoot,
      { workspaceId, threadId, turnId: userTurnId },
      'req_orig_user_start',
      'User staged prompt.'
    );
    const userEntry = await enqueueSchedulerAdmissionOffMain(
      dataRoot,
      {
        queueEntryId: 'sqe_comp_retry_cancel',
        backendId: 'nanohost',
        requestId: 'req_orig_user_start',
        workspaceId,
        threadId,
        turnId: userTurnId,
        inputRef: stagedRef,
        workerStorageChoice: { kind: 'fresh', goalId: null, taskId: null },
        requestedAgentId: 'agent-default',
        profileRef: null,
        modelId: null,
        triggerActor: { kind: 'user', id: userB },
        now: () => '2026-12-22T01:11:00.000Z',
      },
      callerB
    );
    await denySchedulerAdmissionOffMain(dataRoot, {
      queueEntryId: userEntry.queueEntryId,
      denialReason: 'authority-denied',
    });

    const retryReqId = '00000000-0000-7000-8000-000000000101';
    const cancelReqId = '00000000-0000-7000-8000-000000000102';
    const retryCtxB = {
      kind: 'public' as const,
      actor: { kind: 'session' as const, userId: userB, sessionId: 'sess_b' },
      actorRef: { kind: 'user' as const, id: userB },
      caller: callerB,
      authentication: { credentialKind: 'session' as const, credentialId: null },
      publicRequestId: retryReqId,
      scope: { kind: 'workspace' as const, workspaceId },
    };
    const retryRes = await withWorkerWorkspaceMembership(
      coreDb,
      { mode: 'workspace', workspaceId, actor: retryCtxB.actor },
      () =>
        ops['scheduler.retry']!(
          { workspaceId, queueEntryId: userEntry.queueEntryId },
          retryCtxB as never
        )
    );
    expect(retryRes).toEqual({ retried: true });
    const cancelRes = await withWorkerWorkspaceMembership(
      coreDb,
      { mode: 'workspace', workspaceId, actor: retryCtxB.actor },
      () =>
        ops['scheduler.cancel']!({ workspaceId, queueEntryId: userEntry.queueEntryId }, {
          ...retryCtxB,
          publicRequestId: cancelReqId,
        } as never)
    );
    expect(cancelRes).toEqual({ cancelled: true });

    const schedulerAudits = (
      await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER)
    ).filter(
      (ev) =>
        ev.action === 'scheduler.admission.retry' || ev.action === 'scheduler.admission.cancel'
    );
    expect(schedulerAudits).toHaveLength(2);
    expect(schedulerAudits[0]!).toMatchObject({
      action: 'scheduler.admission.retry',
      actor: { kind: 'user', id: userB },
      authentication: { credentialKind: 'session', credentialId: null },
      requestId: retryReqId,
      outcome: 'succeeded',
    });
    expect(schedulerAudits[1]!).toMatchObject({
      action: 'scheduler.admission.cancel',
      actor: { kind: 'user', id: userB },
      authentication: { credentialKind: 'session', credentialId: null },
      requestId: cancelReqId,
      outcome: 'cancelled',
    });
  });

  it('review2-n2-4a4c85713 A1 & A2: History enforces full matchesOccurrence before Turn creation and settle refuses contradictions with published admissions', async () => {
    const fixture = createAutomationFixture();
    const { dataRoot, workspaceId, threadId, coreDb, memberAuth } = fixture;
    await seedWorkspaceThread(fixture);
    const store = new AutomationStore(coreDb, () => '2026-12-22T02:00:00.000Z');
    const historyScope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);

    const makeSlot = async (label: string, minuteOffset: number) => {
      const sched = await store.createAutomation(memberAuth, {
        workspaceId,
        name: label,
        threadId,
        intervalSeconds: 300,
        prompt: `Prompt for ${label}.`,
      });
      await store.updateAutomation(memberAuth, workspaceId, sched.id, {
        expectedRevision: 1,
        status: 'active',
        scheduledAt: `2026-12-22T02:${String(minuteOffset).padStart(2, '0')}:00.000Z`,
      });
      const candidates = await store.collectScanCandidates(
        `2026-12-22T02:${String(minuteOffset + 1).padStart(2, '0')}:00.000Z`
      );
      const occ = candidates.find((c) => c.scheduleId === sched.id);
      expect(occ).toBeDefined();
      return occ!;
    };

    const baseEnqueue = (occ: Awaited<ReturnType<typeof makeSlot>>) => ({
      queueEntryId: occ.queueEntryId,
      backendId: 'nanohost',
      requestId: occ.requestId,
      workspaceId,
      threadId,
      turnId: occ.turnId,
      inputRef: {
        owner: { kind: 'workspace' as const, workspaceId },
        inputId: deriveEntityId('it', ['task-user', occ.turnId]),
        digest: occ.inputDigest,
      },
      workerStorageChoice: { kind: 'fresh' as const, goalId: null, taskId: null },
      requestedAgentId: 'agent-default',
      profileRef: null,
      modelId: null,
      triggerActor: occ.snapshot.actor,
      now: () => '2026-12-22T02:05:00.000Z',
    });

    // A1a: Schedule omitted modelId, enqueue specifies a concrete model -> createAutomationTurn MUST refuse and leave no Turn!
    const occModel = await makeSlot('A1 model mismatch', 0);
    await enqueueSchedulerAdmissionOffMain(
      dataRoot,
      { ...baseEnqueue(occModel), modelId: 'gpt-injected' },
      CORE_CALLER
    );
    await expect(
      createAutomationTurn(historyScope, {
        captureCoverage: { scope: 'server', value: 'on' },
        queueEntryId: occModel.queueEntryId,
        generation: occModel.generation,
        turnId: occModel.turnId,
        threadId: occModel.snapshot.threadId,
        triggerActor: occModel.snapshot.actor,
        agentId: 'agent-default',
        agentProfileId: null,
        requestId: occModel.requestId,
      })
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });
    await expect(getTurnMetadata(historyScope, occModel.turnId)).rejects.toThrow(
      StoreRecordNotFoundError
    );

    // A1b: Enqueue uses a different requestId -> createAutomationTurn MUST refuse and leave no Turn!
    const occReqId = await makeSlot('A1 requestId mismatch', 10);
    await enqueueSchedulerAdmissionOffMain(
      dataRoot,
      { ...baseEnqueue(occReqId), requestId: '00000000-0000-7000-8000-000000009999' },
      CORE_CALLER
    );
    await expect(
      createAutomationTurn(historyScope, {
        captureCoverage: { scope: 'server', value: 'on' },
        queueEntryId: occReqId.queueEntryId,
        generation: occReqId.generation,
        turnId: occReqId.turnId,
        threadId: occReqId.snapshot.threadId,
        triggerActor: occReqId.snapshot.actor,
        agentId: 'agent-default',
        agentProfileId: null,
        requestId: occReqId.requestId,
      })
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });
    await expect(getTurnMetadata(historyScope, occReqId.turnId)).rejects.toThrow(
      StoreRecordNotFoundError
    );

    // A1c: Enqueue uses a different canonical inputId -> createAutomationTurn MUST refuse and leave no Turn!
    const occInputId = await makeSlot('A1 inputId mismatch', 20);
    const badInputEnqueue = baseEnqueue(occInputId);
    await enqueueSchedulerAdmissionOffMain(
      dataRoot,
      {
        ...badInputEnqueue,
        inputRef: { ...badInputEnqueue.inputRef, inputId: 'it_wrong_canonical_input' },
      },
      CORE_CALLER
    );
    await expect(
      createAutomationTurn(historyScope, {
        captureCoverage: { scope: 'server', value: 'on' },
        queueEntryId: occInputId.queueEntryId,
        generation: occInputId.generation,
        turnId: occInputId.turnId,
        threadId: occInputId.snapshot.threadId,
        triggerActor: occInputId.snapshot.actor,
        agentId: 'agent-default',
        agentProfileId: null,
        requestId: occInputId.requestId,
      })
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });
    await expect(getTurnMetadata(historyScope, occInputId.turnId)).rejects.toThrow(
      StoreRecordNotFoundError
    );

    // A2a: Exact reservation queued BEFORE Turn creation -> mistaken refusal MUST be refused while reservation is still queued!
    const occQueuedOnly = await makeSlot('A2 active reservation refusal', 30);
    await enqueueSchedulerAdmissionOffMain(dataRoot, baseEnqueue(occQueuedOnly), CORE_CALLER);
    await expect(
      store.settle(occQueuedOnly, {
        kind: 'refused',
        at: '2026-12-22T02:31:00.000Z',
        reason: 'thread_busy',
      })
    ).rejects.toThrow(AutomationMutationError);
    expect(
      (await store.occurrence(workspaceId, { queueEntryId: occQueuedOnly.queueEntryId }))?.outcome
    ).toBeNull();
    // After cancelling the pre-Turn reservation, settling refused SUCCEEDS (proving legitimate post-enqueue refusal).
    await cancelSchedulerAdmissionOffMain(dataRoot, {
      workspaceId,
      queueEntryId: occQueuedOnly.queueEntryId,
    });
    const refusedAfterCancel = await store.settle(occQueuedOnly, {
      kind: 'refused',
      at: '2026-12-22T02:31:05.000Z',
      reason: 'authority_denied',
    });
    expect(refusedAfterCancel.outcome).toEqual({
      kind: 'refused',
      at: '2026-12-22T02:31:05.000Z',
      reason: 'authority_denied',
    });

    // A2b: Real pre-enqueue refusal (no reservation, no Turn) still SUCCEEDS.
    const occPreEnqueue = await makeSlot('A2 pre-enqueue refusal', 35);
    const preEnqueueRefused = await store.settle(occPreEnqueue, {
      kind: 'refused',
      at: '2026-12-22T02:36:00.000Z',
      reason: 'thread_busy',
    });
    expect(preEnqueueRefused.outcome).toEqual({
      kind: 'refused',
      at: '2026-12-22T02:36:00.000Z',
      reason: 'thread_busy',
    });

    // A1 control + A2c: Exact reservation + pending Turn -> mistaken thread_busy refusal MUST refuse and leave outcome null; accepted succeeds and dispatch returns true!
    const occExact = await makeSlot('A1/A2 exact control', 40);
    const exactEntry = await enqueueSchedulerAdmissionOffMain(
      dataRoot,
      baseEnqueue(occExact),
      CORE_CALLER
    );
    const createdTurn = await createAutomationTurn(historyScope, {
      captureCoverage: { scope: 'server', value: 'on' },
      queueEntryId: occExact.queueEntryId,
      generation: occExact.generation,
      turnId: occExact.turnId,
      threadId: occExact.snapshot.threadId,
      triggerActor: occExact.snapshot.actor,
      agentId: 'agent-default',
      agentProfileId: null,
      requestId: occExact.requestId,
    });
    expect(createdTurn.status).toBe('pending');
    // Mistaken refusal against published Turn + queued reservation MUST refuse!
    await expect(
      store.settle(occExact, {
        kind: 'refused',
        at: '2026-12-22T02:41:00.000Z',
        reason: 'thread_busy',
      })
    ).rejects.toThrow(AutomationMutationError);
    expect(
      (await store.occurrence(workspaceId, { queueEntryId: occExact.queueEntryId }))?.outcome
    ).toBeNull();
    // Exact accepted settlement succeeds and passes dispatch verifier.
    const acceptedExact = await store.settle(occExact, {
      kind: 'accepted',
      at: '2026-12-22T02:41:05.000Z',
    });
    expect(acceptedExact.outcome?.kind).toBe('accepted');
    expect((await verifyAutomationQueueEntryForDispatch(store, exactEntry))?.occurrence.id).toBe(
      occExact.id
    );

    // Replay of already decided acceptance stays idempotent even after the Turn is cancelled!
    await cancelTurn(historyScope, occExact.turnId, { outcome: 'cancelled' });
    expect(
      (await store.settle(occExact, { kind: 'accepted', at: '2026-12-22T02:41:05.000Z' })).outcome
    ).toEqual({ kind: 'accepted', at: '2026-12-22T02:41:05.000Z' });

    // review2-n2-ad2ed44e6 A1: First settlement MUST refuse 'accepted' (and 'refused') when a queued
    // reservation points to an already cancelled Turn!
    const occCancelledBeforeSettle = await makeSlot('A1 cancelled before first settle', 45);
    const queuedForCancel = await enqueueSchedulerAdmissionOffMain(
      dataRoot,
      baseEnqueue(occCancelledBeforeSettle),
      CORE_CALLER
    );
    const pendingBeforeCancel = await createAutomationTurn(historyScope, {
      captureCoverage: { scope: 'server', value: 'on' },
      queueEntryId: occCancelledBeforeSettle.queueEntryId,
      generation: occCancelledBeforeSettle.generation,
      turnId: occCancelledBeforeSettle.turnId,
      threadId: occCancelledBeforeSettle.snapshot.threadId,
      triggerActor: occCancelledBeforeSettle.snapshot.actor,
      agentId: 'agent-default',
      agentProfileId: null,
      requestId: occCancelledBeforeSettle.requestId,
    });
    expect(pendingBeforeCancel.status).toBe('pending');
    await cancelTurn(historyScope, occCancelledBeforeSettle.turnId, { outcome: 'cancelled' });
    expect(await scheduledHistoryPublicationIssue(dataRoot, queuedForCancel)).toBe(
      'turn_contradictory'
    );
    await expect(
      store.settle(occCancelledBeforeSettle, {
        kind: 'accepted',
        at: '2026-12-22T02:46:05.000Z',
      })
    ).rejects.toThrow(AutomationMutationError);
    await expect(
      store.settle(occCancelledBeforeSettle, {
        kind: 'refused',
        at: '2026-12-22T02:46:06.000Z',
        reason: 'thread_busy',
      })
    ).rejects.toThrow(AutomationMutationError);
    expect(
      (await store.occurrence(workspaceId, { queueEntryId: occCancelledBeforeSettle.queueEntryId }))
        ?.outcome
    ).toBeNull();
    expect(await verifyAutomationQueueEntryForDispatch(store, queuedForCancel)).toBeNull();

    // Distinct 'admitted' reservation with a matched cancelled Turn still proves 'accepted' settlement.
    const occAdmitted = await makeSlot('A1 admitted reservation control', 50);
    await enqueueSchedulerAdmissionOffMain(dataRoot, baseEnqueue(occAdmitted), CORE_CALLER);
    await createAutomationTurn(historyScope, {
      captureCoverage: { scope: 'server', value: 'on' },
      queueEntryId: occAdmitted.queueEntryId,
      generation: occAdmitted.generation,
      turnId: occAdmitted.turnId,
      threadId: occAdmitted.snapshot.threadId,
      triggerActor: occAdmitted.snapshot.actor,
      agentId: 'agent-default',
      agentProfileId: null,
      requestId: occAdmitted.requestId,
    });
    await cancelTurn(historyScope, occAdmitted.turnId, { outcome: 'cancelled' });
    await shutdownAllCoreStorageClients();
    const coreAdmit = new Database(coreDbPath(dataRoot));
    try {
      coreAdmit
        .prepare(
          `UPDATE scheduler_admission_entries SET status = 'admitted' WHERE queue_entry_id = ?`
        )
        .run(occAdmitted.queueEntryId);
    } finally {
      coreAdmit.close();
    }
    const settledAdmitted = await store.settle(occAdmitted, {
      kind: 'accepted',
      at: '2026-12-22T02:51:05.000Z',
    });
    expect(settledAdmitted.outcome).toEqual({
      kind: 'accepted',
      at: '2026-12-22T02:51:05.000Z',
    });
  });
});
