import { join } from 'node:path';
import { AutomationHistoryResponseSchema } from '@openkit/app-api-schemas';
import { allocateEntityId, deriveEntityId, writeRetainedV1 } from '@openkit/protocol';
import { policyDigest, sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import { insertOpenKitAccessTokenRecordInTx } from '../auth/identity-tx.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreServices } from '../composition/core-module.js';
import { createExecutionModule } from '../composition/execution.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import type { ThreadAccessOwner } from '../history/thread-access.js';
import { getThread, getTurnMetadata, workspaceHistory } from '../history/work-history.js';
import {
  cancelTurn,
  createAutomationTurn,
  createThread,
  createTurn,
  endTurn,
  recordTurn,
} from '../history/work-history-writes.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { OperationError } from '../operation-error.js';
import { compileServerPolicy } from '../policy/admitted-document.js';
import {
  computePolicyRevisionDiffInTx,
  derivePolicyPublicationRevisionId,
  ensureInitialPolicyRevisionInTx,
  policyRevisionKind,
  readActiveCompiledPolicyInTx,
} from '../policy/policy-revision-kind.js';
import {
  parsePolicyDocumentForScope,
  writePublishedPolicyRevisionInTx,
} from '../policy/policy-revision-sql.js';
import {
  mayPersonRunOccurrence,
  publishAutomationOccurrence,
  runAutomationScanOnce,
  submitExternalPollEvent,
} from '../runtime/automation-admission.js';
import { createAutomationOperationImplementations } from '../runtime/automation-operations.js';
import { automationStorageOps } from '../runtime/automation-storage-ops.js';
import {
  AutomationMutationError,
  type AutomationPersonAuth,
  AutomationStore,
  scheduledHistoryPublicationIssue,
  type UserStorageCaller,
  verifyAutomationQueueEntryForDispatch,
} from '../runtime/automation-store.js';
import { createExternalTriggerOperationImplementations } from '../runtime/external-trigger-operations.js';
import {
  exportRecurringPortableHistory,
  readRecurringPortableHistory,
} from '../runtime/recurring-portable-history.js';
import {
  decideOccurrenceAdmission,
  type RecurringOccurrence,
} from '../runtime/recurring-records.js';
import * as schedulerRecords from '../runtime/scheduler-records.js';
import {
  cancelSchedulerAdmissionOffMain,
  denySchedulerAdmissionOffMain,
  enqueueSchedulerAdmissionOffMain,
  findSchedulerAdmissionForOccurrenceOffMain,
  findSchedulerAdmissionForStartOffMain,
  findSchedulerAdmissionForTurnOffMain,
  listQueuedSchedulerAdmissionsOffMain,
  listWorkspaceSchedulerAdmissionsOffMain,
} from '../runtime/scheduler-storage-ops.js';
import { controlStoreFor } from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import type { CoreDb } from './db.js';
import { coreDbPath, workspaceGenerationPath } from './fs-layout.js';
import { readRevisionGenerationContextInTx } from './installation-audit.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import {
  addUserDatabase,
  createStorageFixture,
  type StorageFixture,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

const fixtures: StorageFixture[] = [];

/** No Turn waits in Execution. */
const alone = <T>(store: (othersWaiting: number) => Promise<T>) => store(0);

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  while (fixtures.length > 0) {
    await fixtures.pop()?.close();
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

function administratorAuth(
  dataRoot: string,
  caller: UserStorageCaller,
  expiresAt = '2099-01-01T00:00:00.000Z'
) {
  const tokenId = allocateEntityId('tok');
  const core = new Database(coreDbPath(dataRoot), { fileMustExist: true });
  try {
    controlStoreFor(core).write((tx) => {
      insertOpenKitAccessTokenRecordInTx(tx, {
        tokenId,
        ownerUserId: caller.userId,
        tokenHash: sha256Hex(tokenId),
        scope: 'server-admin',
        workspaceIds: [],
        issuerRef: null,
        issuedAt: '2000-01-01T00:00:00.000Z',
        expiresAt,
      });
    });
  } finally {
    core.close();
  }
  return {
    caller: { ...caller, isDeploymentAdministrator: true },
    actor: { kind: 'token', userId: caller.userId, tokenId, tokenScope: 'server-admin' } as const,
  };
}

function createAutomationFixture(): AutomationFixture {
  const userId = allocateEntityId('usr');
  const secondMemberUserId = allocateEntityId('usr');
  const nonMemberUserId = allocateEntityId('usr');
  const adminNonMemberUserId = allocateEntityId('usr');
  const threadId = allocateEntityId('th');

  const storageFixture = createStorageFixture([userId, secondMemberUserId]);
  fixtures.push(storageFixture);
  seedFixtureUsers(storageFixture, [
    userId,
    secondMemberUserId,
    nonMemberUserId,
    adminNonMemberUserId,
  ]);
  addUserDatabase(storageFixture, userId);
  const { dataRoot, workspaceId } = storageFixture;
  const wsPath = workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1);
  // Release arrangement handles immediately so the storage worker owns the database files cleanly.
  storageFixture.workspace.close();
  storageFixture.core.close();

  // Pass a minimal CoreDb-compatible object with dataRoot only — proves no Main-thread SQLite access.
  const coreDb = { dataRoot } as CoreDb;
  const memberCaller: UserStorageCaller = {
    kind: 'user',
    userId,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  };
  const secondMemberCaller: UserStorageCaller = {
    kind: 'user',
    userId: secondMemberUserId,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  };
  const nonMemberCaller: UserStorageCaller = {
    kind: 'user',
    userId: nonMemberUserId,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  };
  const adminNonMemberCaller: UserStorageCaller = {
    kind: 'user',
    userId: adminNonMemberUserId,
    isDeploymentAdministrator: true,
    closed: EMPTY_CLOSED_THREADS,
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
    adminNonMemberAuth: administratorAuth(dataRoot, adminNonMemberCaller),
    wsPath,
  };
}

function initializeAutomationPolicy({ dataRoot, wsPath, workspaceId }: AutomationFixture) {
  const core = new Database(coreDbPath(dataRoot), { fileMustExist: true });
  const ws = new Database(wsPath, { fileMustExist: true });
  try {
    const generation = controlStoreFor(core).write((tx) => {
      ensureInitialPolicyRevisionInTx(tx, { kind: 'server' });
      return readRevisionGenerationContextInTx(tx, [workspaceId]);
    });
    controlStoreFor(ws).write((tx) =>
      ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId })
    );
    return generation.generationDigest;
  } finally {
    ws.close();
    core.close();
  }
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
    if (active.detailsHidden) throw new Error('expected visible schedule');
    expect(active.authorization).toEqual({ userId, revision: 2 });

    const listed = await store.listAuthorizedAutomations([workspaceId], memberCaller);
    expect(listed.map((s) => s.id)).toEqual([created.id]);

    // 4. Scan at 01:20 collapses missed slots into an expired range and emits due live slots.
    const candidates = await store.collectScanCandidates('2026-12-22T01:20:00.000Z');
    expect(candidates.length).toBeGreaterThanOrEqual(2);
    const first = candidates[0]!;
    expect(first.source.kind).toBe('slot');
    expect(first.outcome).toBeNull();

    // 5. General history.turn.create refuses an automation trigger actor.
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
    // Acceptance commits atomically inside history.turn.create-for-automation via Execution's guard.
    const acceptedFirst = await store.occurrence(workspaceId, { queueEntryId: first.queueEntryId });
    expect(acceptedFirst?.outcome?.kind).toBe('accepted');
    // Refusing an already accepted occurrence is rejected fail-closed and preserves the acceptance.
    await expect(store.recordRefusal(first)).rejects.toBeInstanceOf(AutomationMutationError);
    expect(
      (await store.occurrence(workspaceId, { queueEntryId: first.queueEntryId }))?.outcome
    ).toEqual(acceptedFirst?.outcome);

    // 8. External event occurrence requires an admitted running poll slot, rejects mismatched poll Turn/queue key, and deduplicates idempotently.
    const eventThreadId = allocateEntityId('th');
    await expect(
      store.event(workspaceId, {
        scheduleId: created.id,
        eventKey: 'pr-before-running',
        sourceTurnId: first.turnId,
        queueEntryId: pollQueueEntry.queueEntryId,
        threadId: eventThreadId,
        prompt: 'Too early before poll Turn is running and admitted.',
      })
    ).rejects.toBeInstanceOf(AutomationMutationError);
    await recordTurn(historyScope, first.turnId, { start: true });
    await shutdownAllCoreStorageClients();
    const coreAdmitFirst = new Database(coreDbPath(dataRoot));
    try {
      coreAdmitFirst
        .prepare(
          `UPDATE scheduler_admission_entries SET status = 'admitted' WHERE queue_entry_id = ?`
        )
        .run(pollQueueEntry.queueEntryId);
    } finally {
      coreAdmitFirst.close();
    }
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
      'automation.admission.accepted',
    ]);
    const defAudits = audits.filter(
      (a) => a.action !== 'automation.fire' && a.action !== 'automation.admission.accepted'
    );
    const autoAudits = audits.filter(
      (a) => a.action === 'automation.fire' || a.action === 'automation.admission.accepted'
    );
    expect(
      defAudits.every((a) => a.actor !== null && a.actor.kind === 'user' && a.actor.id === userId)
    ).toBe(true);
    expect(
      autoAudits.every(
        (a) =>
          a.actor !== null &&
          a.actor.kind === 'automation' &&
          a.actor.id === created.id &&
          a.actor.responsibleUserId === userId
      )
    ).toBe(true);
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
    });
    const historyResp = await operations['automation.history'](
      { automationId: created.id, limit: 20 },
      {
        kind: 'internal',
        caller: memberAuth.caller,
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

    // Deny and cancel route off-Main.
    const denied = await denySchedulerAdmissionOffMain(dataRoot, {
      queueEntryId: queued.queueEntryId,
      denialReason: 'authority-denied',
    });
    expect(denied.status).toBe('denied');
    expect(denied.denialReason).toBe('authority-denied');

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
      nonMemberUserId,
      adminNonMemberUserId,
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
    if (activeA.detailsHidden) throw new Error('expected visible schedule');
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
    expect(pausedByB.detailsHidden).not.toBe(true);
    if (pausedByB.detailsHidden) throw new Error('expected visible schedule');
    expect(pausedByB.actor.responsibleUserId).toBe(userA);
    expect(pausedByB.authorization).toBeNull();
    expect(pausedByB.nextScheduledAt).toBeNull();
    const auditsAfterStop = await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER);
    expect(auditsAfterStop[auditsAfterStop.length - 1]!.actor).toEqual({
      kind: 'user',
      id: userB,
    });

    // Plain member B cannot delete A's schedule (ENG-ADMIN-TOKEN-MANAGE-1226); a deployment administrator can.
    const schedA2 = await store.createAutomation(authA, {
      ...createPayload,
      name: 'Second schedule',
    });
    await expect(store.deleteAutomation(authB, workspaceId, schedA2.id)).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'forbidden'
    );
    await store.deleteAutomation(adminNonMemberAuth, workspaceId, schedA2.id);
    const auditsAfterDel = await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER);
    expect(auditsAfterDel[auditsAfterDel.length - 1]!).toMatchObject({
      action: 'automation.delete',
      actor: { kind: 'user', id: adminNonMemberUserId },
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

    // User caller refused on recordRefusal before and after acceptance.
    await expect(
      client.write(target, automationStorageOps.recordRefusal, {
        workspaceId,
        caller: callerA,
        queueEntryId: slot!.queueEntryId,
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );
    expect(
      (await store.occurrence(workspaceId, { queueEntryId: slot!.queueEntryId }))?.outcome
    ).toBeNull();

    // Real Core enqueue + Turn creation (atomically commits acceptance via Execution's guard).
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
    expect(
      (await store.occurrence(workspaceId, { queueEntryId: slot!.queueEntryId }))?.outcome?.kind
    ).toBe('accepted');

    // User caller refused on event (fresh AND duplicate replay).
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

    await recordTurn(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), slot!.turnId, {
      start: true,
    });
    await shutdownAllCoreStorageClients();
    const coreAdmitSlot = new Database(coreDbPath(dataRoot));
    try {
      coreAdmitSlot
        .prepare(
          `UPDATE scheduler_admission_entries SET status = 'admitted' WHERE queue_entry_id = ?`
        )
        .run(slot!.queueEntryId);
    } finally {
      coreAdmitSlot.close();
    }

    const validEvent = await store.event(workspaceId, {
      scheduleId: schedA.id,
      eventKey: 'ev-core-1',
      sourceTurnId: slot!.turnId,
      queueEntryId: slot!.queueEntryId,
      threadId: evThread,
      prompt: 'Core event.',
    });
    expect(validEvent.source.kind).toBe('event');
    await expect(
      getCoreStorageClient(dataRoot).write(target, automationStorageOps.event, {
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

    // Probe 3b: Author stays bound to responsibleUserId/actor while authorization.userId names the active starter (ENG-ADMIN-TOKEN-MANAGE-1226).
    // An active member starter B runs for B without relabelling A; a non-member starter starts NO runnable work and records authority_denied.
    const splitId = allocateEntityId('auto');
    const nonMemberStarterId = allocateEntityId('auto');
    const makeStarterSchedule = (id: string, starterUserId: string) => ({
      id,
      workspaceId,
      name: 'Separate starter binding',
      threadId,
      intervalSeconds: 300,
      prompt: 'Run under active starter.',
      responsibleUserId: userA,
      actor: { kind: 'automation', id, responsibleUserId: userA },
      status: 'active',
      revision: 2,
      authorization: { userId: starterUserId, revision: 2 },
      nextScheduledAt: '2026-12-22T01:00:00.000Z',
      greatestAccountedScheduledAt: null,
      createdAt: '2026-12-22T00:50:00.000Z',
      updatedAt: '2026-12-22T00:55:00.000Z',
      deletedAt: null,
    });
    const splitSchedule = makeStarterSchedule(splitId, userB);
    const nonMemberStarterSchedule = makeStarterSchedule(nonMemberStarterId, nonMemberUserId);
    await shutdownAllCoreStorageClients();
    const ws = new Database(fixture.wsPath);
    try {
      for (const rec of [splitSchedule, nonMemberStarterSchedule]) {
        const env = writeRetainedV1(rec);
        ws.prepare(
          `INSERT INTO recurring_schedules (
             id, workspace_id, responsible_user_id, status, revision,
             next_scheduled_at, record_json, schema_version
           ) VALUES (?, ?, ?, 'active', 2, ?, ?, ?)`
        ).run(
          rec.id,
          workspaceId,
          userA,
          Date.parse('2026-12-22T01:00:00.000Z'),
          JSON.stringify(rec),
          env.schemaVersion
        );
      }
    } finally {
      ws.close();
    }
    const splitCandidates = await store.collectScanCandidates('2026-12-22T01:01:00.000Z');
    const startedForB = splitCandidates.find((o) => o.scheduleId === splitId);
    expect(startedForB?.snapshot.actor.responsibleUserId).toBe(userB);
    expect(startedForB?.initiatedBy).toBe(userB);
    expect(splitCandidates.some((o) => o.scheduleId === nonMemberStarterId)).toBe(false);
    // Author stays A on both definitions, and the non-member starter is recorded as authority_denied.
    const splitAfter = await store.getAutomation(splitId, workspaceId, callerA);
    expect(splitAfter.responsibleUserId).toBe(userA);
    expect(splitAfter.runsForUserId).toBe(userB);
    if (splitAfter.detailsHidden) throw new Error('expected visible schedule');
    expect(splitAfter.authorization).toEqual({ userId: userB, revision: 2 });
    const refusedHistory = await store.listHistory(
      nonMemberStarterId,
      10,
      undefined,
      workspaceId,
      callerA
    );
    expect(
      refusedHistory.items.some(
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
    // Acceptance committed atomically with Turn creation, so dispatch is admissible immediately.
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

    // Queue reservation is cancelled (freeing queue slot), and worker closes refusal from exact cancelled reservation.
    const cancelled2 = await cancelSchedulerAdmissionOffMain(dataRoot, {
      workspaceId,
      queueEntryId: queued2.queueEntryId,
    });
    expect(cancelled2.status).toBe('cancelled');
    const refused2 = await store.recordRefusal(slot2!, { check: 'reservation_closed' });
    expect(refused2.outcome?.kind).toBe('refused');
    expect(refused2.outcome?.kind === 'refused' ? refused2.outcome.reason : null).toBe(
      'admission_failed'
    );

    // Separate case: Remove A BEFORE scan -> due slot at 01:10 is NOT promoted to runnable work, and event from running poll refuses!
    const afterRemoveCandidates = await store.collectScanCandidates('2026-12-22T01:10:30.000Z');
    expect(afterRemoveCandidates).toEqual([]);
    await recordTurn(historyScope, slot1!.turnId, { start: true });
    await shutdownAllCoreStorageClients();
    const coreAdmitSlot1 = new Database(coreDbPath(dataRoot));
    try {
      coreAdmitSlot1
        .prepare(
          `UPDATE scheduler_admission_entries SET status = 'admitted' WHERE queue_entry_id = ?`
        )
        .run(slot1!.queueEntryId);
    } finally {
      coreAdmitSlot1.close();
    }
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

  it('enforces canonical active User (A1), Core queue reservation (A2), absent profile binding (A3), zero Main SQLite (Comp A1), and cancel actor Audit (Comp A2)', async () => {
    const fixture = createAutomationFixture();
    initializeAutomationPolicy(fixture);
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
    const runtimeConfig = {
      current: () => ({
        compiledServerPolicy: compileServerPolicy(undefined),
        openKitConfig: {},
        workspaceConfigs: [
          {
            workspaceId,
            path: join(dataRoot, 'workspaces', workspaceId, 'workspace.json'),
            config: { workspace: { id: workspaceId } },
          },
        ],
      }),
    } as unknown as CoreServices['runtimeConfig'];
    const executionModule = createExecutionModule(
      {
        dataRoot,
        mode: 'server',
        bootId: 'boot_comp_test',
        releaseIdentity: { version: '0.2.0', commit: '0'.repeat(40), dirty: false },
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
        runtimeConfig,
        admission: { dataRoot, runtimeConfig },
        vault: {} as unknown as CoreServices['vault'],
        fileAdmission: {} as unknown as CoreServices['fileAdmission'],
        readiness: () => ({}) as unknown as ReturnType<CoreServices['readiness']>,
        shutdown: {} as unknown as CoreServices['shutdown'],
        invoke: async () => undefined,
      } as unknown as CoreServices,
      { objectExchange: {} as never, readCurrentReadiness: () => null } as never,
      {
        dispatcher: {} as never,
        providerCredentialConfigured: () => false,
        providerSubscriptionAccountManager: {} as never,
      } as never
    );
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

    // A2: Skipping Core enqueue MUST refuse createAutomationTurn!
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

    // Composition A2: the Audit of scheduler.cancel records the acting member (NOT null, NOT original requestId)!
    const userTurnId = allocateEntityId('tu');
    const stagedRef = {
      owner: { kind: 'workspace' as const, workspaceId },
      inputId: deriveEntityId('it', ['task-user', userTurnId]),
      digest: sha256Hex('User staged prompt.'),
    };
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

    const cancelReqId = '00000000-0000-7000-8000-000000000102';
    const cancelCtxB = {
      kind: 'public' as const,
      actor: { kind: 'session' as const, userId: userB, sessionId: 'sess_b' },
      actorRef: { kind: 'user' as const, id: userB },
      caller: callerB,
      authentication: { credentialKind: 'session' as const, credentialId: null },
      publicRequestId: cancelReqId,
      scope: { kind: 'workspace' as const, workspaceId },
    };
    const cancelRes = await withWorkerWorkspaceMembership(
      coreDb,
      { mode: 'workspace', workspaceId, actor: cancelCtxB.actor },
      () =>
        ops['scheduler.cancel']!(
          { workspaceId, queueEntryId: userEntry.queueEntryId },
          cancelCtxB as never
        )
    );
    expect(cancelRes).toEqual({ cancelled: true });

    const schedulerAudits = (
      await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER)
    ).filter((ev) => ev.action === 'scheduler.admission.cancel');
    expect(schedulerAudits).toHaveLength(1);
    expect(schedulerAudits[0]!).toMatchObject({
      action: 'scheduler.admission.cancel',
      actor: { kind: 'user', id: userB },
      authentication: { credentialKind: 'session', credentialId: null },
      requestId: cancelReqId,
      outcome: 'cancelled',
    });
  });

  it('design-auto-settle-1222 falsifying probe: foreign cancelled reservation on Monday queue key holds Monday as recovery_required across restart and repeated scans', async () => {
    const fixture = createAutomationFixture();
    const { dataRoot, workspaceId, userId, threadId, coreDb, memberCaller, memberAuth } = fixture;
    await seedWorkspaceThread(fixture);
    let clock = '2026-12-22T03:00:00.000Z';
    const store = new AutomationStore(coreDb, () => clock);
    const historyScope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);

    const schedule = await store.createAutomation(memberAuth, {
      workspaceId,
      name: 'Monday morning report',
      threadId,
      intervalSeconds: 300,
      prompt: 'Run Monday summary.',
    });
    await store.updateAutomation(memberAuth, workspaceId, schedule.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: '2026-12-22T03:00:00.000Z',
    });

    // Issue Monday's slot.
    clock = '2026-12-22T03:00:30.000Z';
    const [monday] = await store.collectScanCandidates(clock);
    expect(monday).toBeDefined();
    expect(monday!.outcome).toBeNull();

    // Occupy Monday's queue key with a foreign request (different requestId, valid own inputHash), then cancel it.
    const foreignRequestId = '00000000-0000-7000-8000-000000007777';
    const foreignQueued = await enqueueSchedulerAdmissionOffMain(
      dataRoot,
      {
        queueEntryId: monday!.queueEntryId,
        backendId: 'nanohost',
        requestId: foreignRequestId,
        workspaceId,
        threadId,
        turnId: monday!.turnId,
        inputRef: {
          owner: { kind: 'workspace', workspaceId },
          inputId: deriveEntityId('it', ['task-user', monday!.turnId]),
          digest: monday!.inputDigest,
        },
        workerStorageChoice: { kind: 'fresh', goalId: null, taskId: null },
        requestedAgentId: 'agent-default',
        profileRef: null,
        modelId: null,
        triggerActor: monday!.snapshot.actor,
        now: () => '2026-12-22T03:00:31.000Z',
      },
      CORE_CALLER
    );
    expect(foreignQueued.requestId).toBe(foreignRequestId);
    await cancelSchedulerAdmissionOffMain(dataRoot, {
      workspaceId,
      queueEntryId: monday!.queueEntryId,
    });

    // Reopen normally and run the scanner TWICE.
    await shutdownAllCoreStorageClients();
    const reopenedStore = new AutomationStore(coreDb, () => clock);
    const scanDeps = {
      schedules: reopenedStore,
      now: () => '2026-12-22T03:01:00.000Z',
      whileAdmitting: alone,
      resolveSelection: () => ({
        kind: 'ready' as const,
        agentId: 'agent-default',
        profileRef: null,
        modelId: null,
        captureCoverage: { scope: 'server' as const, value: 'on' as const },
      }),
    };
    const scan1 = await runAutomationScanOnce(scanDeps);
    const scan2 = await runAutomationScanOnce(scanDeps);
    expect(scan1).toHaveLength(1);
    expect(scan1[0]!.status).toBe('held');
    expect(scan2).toHaveLength(1);
    expect(scan2[0]!.status).toBe('held');

    // Foreign row is unchanged.
    const foreignAfter = await findSchedulerAdmissionForOccurrenceOffMain(dataRoot, {
      queueEntryId: monday!.queueEntryId,
      turnId: monday!.turnId,
    });
    expect(foreignAfter.kind).toBe('one');
    if (foreignAfter.kind === 'one') {
      expect(foreignAfter.entry.requestId).toBe(foreignRequestId);
      expect(foreignAfter.entry.status).toBe('cancelled');
    }

    // Monday remains outstanding (outcome === null), still visible in due scan, and NO Turn was created.
    const mondayAfter = await reopenedStore.occurrence(workspaceId, {
      queueEntryId: monday!.queueEntryId,
    });
    expect(mondayAfter?.outcome).toBeNull();
    const dueAgain = await reopenedStore.collectScanCandidates('2026-12-22T03:01:30.000Z');
    expect(dueAgain.some((occ) => occ.id === monday!.id)).toBe(true);
    await expect(getTurnMetadata(historyScope, monday!.turnId)).rejects.toThrow(
      StoreRecordNotFoundError
    );

    // Direct refusal and direct Turn creation both refuse.
    await expect(reopenedStore.recordRefusal(monday!)).rejects.toBeInstanceOf(
      AutomationMutationError
    );
    await expect(
      createAutomationTurn(historyScope, {
        captureCoverage: { scope: 'server', value: 'on' },
        queueEntryId: monday!.queueEntryId,
        generation: monday!.generation,
        turnId: monday!.turnId,
        threadId: monday!.snapshot.threadId,
        triggerActor: monday!.snapshot.actor,
        agentId: 'agent-default',
        agentProfileId: null,
        requestId: monday!.requestId,
      })
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });

    // Visible in automation.history as recovery_required and barred from dispatch.
    const autoOps = createAutomationOperationImplementations({
      automationStore: reopenedStore,
      dataRoot,
    });
    const historyResp = await autoOps['automation.history'](
      { automationId: schedule.id, limit: 20 },
      {
        kind: 'public',
        caller: memberCaller,
        resolvedLineage: { workspaceId, ownerUserId: userId },
      } as unknown as Parameters<(typeof autoOps)['automation.history']>[1]
    );
    const mondayHistory = historyResp.items.find(
      (item) => item.kind === 'occurrence' && item.record.id === monday!.id
    );
    expect(mondayHistory?.kind).toBe('occurrence');
    if (mondayHistory?.kind === 'occurrence') {
      expect(mondayHistory.record.state).toBe('recovery_required');
      expect(mondayHistory.record.publicationIssue).toBe('turn_contradictory');
      expect(mondayHistory.record.turnId).toBeNull();
    }
    expect(await verifyAutomationQueueEntryForDispatch(reopenedStore, foreignQueued)).toBeNull();
  });

  it('deciding checks: lost reply at creation, refusal without proof vs worker-proved refusal, cancelled before and after creation, and unknown-field guard preservation', async () => {
    const fixture = createAutomationFixture();
    const { dataRoot, workspaceId, userId, threadId, coreDb, memberCaller, memberAuth } = fixture;
    await seedWorkspaceThread(fixture);
    const store = new AutomationStore(coreDb, () => '2026-12-22T04:00:00.000Z');
    const historyScope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
    const autoOps = createAutomationOperationImplementations({
      automationStore: store,
      dataRoot,
    });
    const historyCtx = {
      kind: 'public',
      caller: memberCaller,
      resolvedLineage: { workspaceId, ownerUserId: userId },
    } as unknown as Parameters<(typeof autoOps)['automation.history']>[1];

    const readySelection = () => ({
      kind: 'ready' as const,
      agentId: 'agent-default',
      profileRef: null,
      modelId: null,
      captureCoverage: { scope: 'server' as const, value: 'on' as const },
    });

    const makeSlot = async (label: string, minuteOffset: number, targetThreadId = threadId) => {
      const sched = await store.createAutomation(memberAuth, {
        workspaceId,
        name: label,
        threadId: targetThreadId,
        intervalSeconds: 300,
        prompt: `Prompt for ${label}.`,
      });
      await store.updateAutomation(memberAuth, workspaceId, sched.id, {
        expectedRevision: 1,
        status: 'active',
        scheduledAt: `2026-12-22T04:${String(minuteOffset).padStart(2, '0')}:00.000Z`,
      });
      const candidates = await store.collectScanCandidates(
        `2026-12-22T04:${String(minuteOffset + 1).padStart(2, '0')}:00.000Z`
      );
      const occ = candidates.find((c) => c.scheduleId === sched.id);
      expect(occ).toBeDefined();
      return { sched, occ: occ! };
    };

    // 1. Lost reply at creation: commit succeeds durably in worker, caller loses reply -> answered by reading!
    const lostThreadId = allocateEntityId('th');
    await seedWorkspaceThread(fixture, lostThreadId);
    const { occ: occLost } = await makeSlot('Lost reply slot', 0, lostThreadId);
    let createCalls = 0;
    const lostResult = await publishAutomationOccurrence(
      {
        schedules: store,
        resolveSelection: readySelection,
        whileAdmitting: alone,
        now: () => '2026-12-22T04:01:05.000Z',
        createTurn: async (scope, input) => {
          createCalls += 1;
          await createAutomationTurn(scope, input);
          throw new ControlStoreWorkerError('commit-unknown', 'unknown');
        },
      },
      occLost
    );
    expect(createCalls).toBe(1);
    expect(lostResult.status).toBe('accepted');
    if (lostResult.status === 'accepted') {
      expect(lostResult.turn.id).toBe(occLost.turnId);
      expect(lostResult.occurrence.outcome?.kind).toBe('accepted');
    }
    // Reopen after restart: scanner sees occurrence is already settled and creates no duplicate Turn.
    await shutdownAllCoreStorageClients();
    const afterLostRestart = await store.occurrence(workspaceId, {
      queueEntryId: occLost.queueEntryId,
    });
    expect(afterLostRestart?.outcome?.kind).toBe('accepted');
    const lostReservation = await findSchedulerAdmissionForOccurrenceOffMain(dataRoot, {
      queueEntryId: occLost.queueEntryId,
      turnId: occLost.turnId,
    });
    expect(lostReservation.kind).toBe('one');
    if (lostReservation.kind === 'one') {
      expect(
        (await verifyAutomationQueueEntryForDispatch(store, lostReservation.entry))?.occurrence.id
      ).toBe(occLost.id);
    }

    // 2. Refusal without proof refuses fail-closed; worker-proved busy Thread refusal commits with worker clock + Audit!
    const idleThreadId = allocateEntityId('th');
    await seedWorkspaceThread(fixture, idleThreadId);
    const { occ: occUnproved } = await makeSlot('Unproved refusal slot', 5, idleThreadId);
    await expect(store.recordRefusal(occUnproved)).rejects.toBeInstanceOf(AutomationMutationError);
    expect(
      (await store.occurrence(workspaceId, { queueEntryId: occUnproved.queueEntryId }))?.outcome
    ).toBeNull();

    // Seed an active Turn on idleThreadId -> worker itself now proves thread_busy!
    await createTurn(historyScope, {
      turn: {
        id: allocateEntityId('tu'),
        owner: { kind: 'workspace', workspaceId },
        threadId: idleThreadId,
        triggerActor: { kind: 'user', id: userId },
        error: null,
        agentId: 'agent-default',
        agentProfileId: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Blocking Turn',
      start: true,
    });
    const busyRefused = await store.recordRefusal(occUnproved, { check: 'pre_enqueue' });
    expect(busyRefused.outcome?.kind).toBe('refused');
    expect(busyRefused.outcome?.kind === 'refused' ? busyRefused.outcome.reason : null).toBe(
      'thread_busy'
    );
    // Exact replay of already refused occurrence preserves original timestamp without a second write.
    const busyReplay = await store.recordRefusal(occUnproved, { check: 'pre_enqueue' });
    expect(busyReplay.outcome).toEqual(busyRefused.outcome);

    // 3. Cancelled BEFORE creation: createAutomationTurn refuses and scanner closes refused with cancelled state.
    const cancelBeforeThreadId = allocateEntityId('th');
    await seedWorkspaceThread(fixture, cancelBeforeThreadId);
    const { sched: schedCancelBefore, occ: occCancelBefore } = await makeSlot(
      'Cancelled before creation',
      10,
      cancelBeforeThreadId
    );
    await enqueueSchedulerAdmissionOffMain(
      dataRoot,
      {
        queueEntryId: occCancelBefore.queueEntryId,
        backendId: 'nanohost',
        requestId: occCancelBefore.requestId,
        workspaceId,
        threadId: cancelBeforeThreadId,
        turnId: occCancelBefore.turnId,
        inputRef: {
          owner: { kind: 'workspace', workspaceId },
          inputId: deriveEntityId('it', ['task-user', occCancelBefore.turnId]),
          digest: occCancelBefore.inputDigest,
        },
        workerStorageChoice: { kind: 'fresh', goalId: null, taskId: null },
        requestedAgentId: 'agent-default',
        profileRef: null,
        modelId: null,
        triggerActor: occCancelBefore.snapshot.actor,
        now: () => '2026-12-22T04:11:01.000Z',
      },
      CORE_CALLER
    );
    await cancelSchedulerAdmissionOffMain(dataRoot, {
      workspaceId,
      queueEntryId: occCancelBefore.queueEntryId,
    });
    await expect(
      createAutomationTurn(historyScope, {
        captureCoverage: { scope: 'server', value: 'on' },
        queueEntryId: occCancelBefore.queueEntryId,
        generation: occCancelBefore.generation,
        turnId: occCancelBefore.turnId,
        threadId: cancelBeforeThreadId,
        triggerActor: occCancelBefore.snapshot.actor,
        agentId: 'agent-default',
        agentProfileId: null,
        requestId: occCancelBefore.requestId,
      })
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });
    await expect(getTurnMetadata(historyScope, occCancelBefore.turnId)).rejects.toThrow(
      StoreRecordNotFoundError
    );
    const cancelBeforePub = await publishAutomationOccurrence(
      { schedules: store, resolveSelection: readySelection, whileAdmitting: alone },
      occCancelBefore
    );
    expect(cancelBeforePub.status).toBe('refused');
    const cancelBeforeHist = await autoOps['automation.history'](
      { automationId: schedCancelBefore.id, limit: 10 },
      historyCtx
    );
    const cancelBeforeItem = cancelBeforeHist.items.find(
      (item) => item.kind === 'occurrence' && item.record.id === occCancelBefore.id
    );
    expect(cancelBeforeItem?.kind).toBe('occurrence');
    if (cancelBeforeItem?.kind === 'occurrence') {
      expect(cancelBeforeItem.record.state).toBe('cancelled');
      expect(cancelBeforeItem.record.schedulerStatus).toBe('cancelled');
      expect(cancelBeforeItem.record.turnId).toBeNull();
    }

    // 4. Cancelled AFTER creation: Turn cancelled while queue still says queued -> shows cancelled + discrepancy, bars dispatch!
    const cancelAfterThreadId = allocateEntityId('th');
    await seedWorkspaceThread(fixture, cancelAfterThreadId);
    const { sched: schedCancelAfter, occ: occCancelAfter } = await makeSlot(
      'Cancelled after creation',
      15,
      cancelAfterThreadId
    );
    const cancelAfterPub = await publishAutomationOccurrence(
      { schedules: store, resolveSelection: readySelection, whileAdmitting: alone },
      occCancelAfter
    );
    expect(cancelAfterPub.status).toBe('accepted');
    const queuedAfterEntry = await findSchedulerAdmissionForOccurrenceOffMain(dataRoot, {
      queueEntryId: occCancelAfter.queueEntryId,
      turnId: occCancelAfter.turnId,
    });
    expect(queuedAfterEntry.kind).toBe('one');
    await cancelTurn(historyScope, occCancelAfter.turnId, { outcome: 'cancelled' });
    if (queuedAfterEntry.kind === 'one') {
      expect(await verifyAutomationQueueEntryForDispatch(store, queuedAfterEntry.entry)).toBeNull();
    }
    const cancelAfterHist = await autoOps['automation.history'](
      { automationId: schedCancelAfter.id, limit: 10 },
      historyCtx
    );
    const cancelAfterItem = cancelAfterHist.items.find(
      (item) => item.kind === 'occurrence' && item.record.id === occCancelAfter.id
    );
    expect(cancelAfterItem?.kind).toBe('occurrence');
    if (cancelAfterItem?.kind === 'occurrence') {
      expect(cancelAfterItem.record.state).toBe('cancelled');
      expect(cancelAfterItem.record.publicationIssue).toBe('turn_contradictory');
      expect(cancelAfterItem.record.turnId).toBe(occCancelAfter.turnId);
    }

    // Cancelling the queue entry too resolves the T3 pre-start closure cleanly while preserving prior acceptance.
    await cancelSchedulerAdmissionOffMain(dataRoot, {
      workspaceId,
      queueEntryId: occCancelAfter.queueEntryId,
    });
    const cancelBothHist = await autoOps['automation.history'](
      { automationId: schedCancelAfter.id, limit: 10 },
      historyCtx
    );
    const cancelBothItem = cancelBothHist.items.find(
      (item) => item.kind === 'occurrence' && item.record.id === occCancelAfter.id
    );
    expect(cancelBothItem?.kind).toBe('occurrence');
    if (cancelBothItem?.kind === 'occurrence') {
      expect(cancelBothItem.record.state).toBe('cancelled');
      expect(cancelBothItem.record.publicationIssue).toBeNull();
      expect(cancelBothItem.record.turnId).toBe(occCancelAfter.turnId);
    }

    // 5. Unknown additive JSON fields on recurring_occurrences are preserved by the guarded write-once update.
    const additiveThreadId = allocateEntityId('th');
    await seedWorkspaceThread(fixture, additiveThreadId);
    const { occ: occAdditive } = await makeSlot(
      'Additive field preservation',
      20,
      additiveThreadId
    );
    await shutdownAllCoreStorageClients();
    const wsAdditive = new Database(fixture.wsPath);
    try {
      const row = wsAdditive
        .prepare('SELECT record_json FROM recurring_occurrences WHERE id = ?')
        .get(occAdditive.id) as { record_json: string };
      const parsed = JSON.parse(row.record_json) as Record<string, unknown>;
      parsed.futureAdditiveTag = 'keep-me-v2';
      wsAdditive
        .prepare('UPDATE recurring_occurrences SET record_json = ? WHERE id = ?')
        .run(JSON.stringify(parsed), occAdditive.id);
    } finally {
      wsAdditive.close();
    }
    const additivePub = await publishAutomationOccurrence(
      { schedules: store, resolveSelection: readySelection, whileAdmitting: alone },
      occAdditive
    );
    expect(additivePub.status).toBe('accepted');
    await shutdownAllCoreStorageClients();
    const wsVerifyAdditive = new Database(fixture.wsPath);
    try {
      const row = wsVerifyAdditive
        .prepare('SELECT record_json FROM recurring_occurrences WHERE id = ?')
        .get(occAdditive.id) as { record_json: string };
      const parsed = JSON.parse(row.record_json) as Record<string, unknown>;
      expect(parsed.futureAdditiveTag).toBe('keep-me-v2');
      expect((parsed.outcome as { kind: string }).kind).toBe('accepted');
    } finally {
      wsVerifyAdditive.close();
    }

    // 6. Existing matched row with missing decision (queued reservation + cancelled Turn, outcome: null) stays held!
    const decisionHeld = decideOccurrenceAdmission({
      occurrence: { ...occCancelAfter, outcome: null },
      reservation: queuedAfterEntry.kind === 'one' ? queuedAfterEntry.entry : null,
      turn: await getTurnMetadata(historyScope, occCancelAfter.turnId),
    });
    expect(decisionHeld).toMatchObject({
      kind: 'undecided',
      state: 'recovery_required',
      publicationIssue: 'turn_contradictory',
    });
  });

  it('deciding check: duplicate external poll after a restart returns the original verified child work without launching a replacement', async () => {
    const fixture = createAutomationFixture();
    const { dataRoot, workspaceId, threadId, coreDb, memberAuth } = fixture;
    await seedWorkspaceThread(fixture);
    let now = '2026-12-22T05:00:00.000Z';
    const store = new AutomationStore(coreDb, () => now);
    const historyScope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);

    const schedule = await store.createAutomation(memberAuth, {
      workspaceId,
      name: 'PR watcher poll',
      threadId,
      intervalSeconds: 300,
      prompt: 'Poll upstream PRs.',
    });
    await store.updateAutomation(memberAuth, workspaceId, schedule.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: '2026-12-22T05:00:00.000Z',
    });
    const [pollSlot] = await store.collectScanCandidates('2026-12-22T05:00:10.000Z');
    expect(pollSlot).toBeDefined();

    const deps = {
      schedules: store,
      now: () => '2026-12-22T05:00:15.000Z',
      whileAdmitting: alone,
      resolveSelection: () => ({
        kind: 'ready' as const,
        agentId: 'agent-default',
        profileRef: null,
        modelId: null,
        captureCoverage: { scope: 'server' as const, value: 'on' as const },
      }),
      verifyPollWorker: (entry: { readonly turnId: string }, source: { readonly turnId: string }) =>
        entry.turnId === source.turnId,
    };

    const pollPub = await publishAutomationOccurrence(deps, pollSlot!);
    expect(pollPub.status).toBe('accepted');

    const pollSource = {
      workspaceId,
      threadId,
      turnId: pollSlot!.turnId,
      launchId: allocateEntityId('launch'),
      packageSnapshotId: 'pkg_poll_snap_1',
      triggerActor: pollSlot!.snapshot.actor,
    };

    // Before the poll Turn is running, external poll submission is denied.
    await expect(
      submitExternalPollEvent(deps, {
        source: pollSource,
        eventKey: 'github:pr-101',
        prompt: 'Review PR #101',
      })
    ).rejects.toMatchObject({ code: 'external_event_denied', status: 403 });

    // Move poll Turn to running (T1) while reservation is still queued -> denied (requires admitted entry).
    await recordTurn(historyScope, pollSlot!.turnId, { start: true });
    await expect(
      submitExternalPollEvent(deps, {
        source: pollSource,
        eventKey: 'github:pr-101',
        prompt: 'Review PR #101',
      })
    ).rejects.toMatchObject({ code: 'external_event_denied', status: 403 });

    // Admit the poll's scheduler reservation (matching scheduler claim before dispatch).
    await shutdownAllCoreStorageClients();
    const coreAdmitPoll = new Database(coreDbPath(dataRoot));
    try {
      coreAdmitPoll
        .prepare(
          `UPDATE scheduler_admission_entries SET status = 'admitted' WHERE queue_entry_id = ?`
        )
        .run(pollSlot!.queueEntryId);
    } finally {
      coreAdmitPoll.close();
    }

    // The event must be newer than its slot for history to show it first.
    now = deps.now();
    // First external poll creates isolated child worker Thread, reserves in scheduler, creates child Turn, and commits acceptance atomically.
    const firstPoll = await submitExternalPollEvent(deps, {
      source: pollSource,
      eventKey: 'github:pr-101',
      prompt: 'Review PR #101',
    });
    expect(firstPoll.duplicate).toBe(false);
    expect(firstPoll.status).toBe('accepted');
    if (firstPoll.status !== 'accepted') throw new Error('Expected accepted child event.');
    expect(firstPoll.occurrence.source.kind).toBe('event');
    expect(firstPoll.occurrence.outcome?.kind).toBe('accepted');
    const childThread = await getThread(historyScope, firstPoll.occurrence.snapshot.threadId);
    expect(childThread.parentThreadId).toBe(threadId);
    expect(childThread.threadSource).toBe('worker');
    expect(childThread.visibility).toBe('workspace');

    const history = createAutomationOperationImplementations({ automationStore: store })[
      'automation.history'
    ];
    const page = await history({ automationId: schedule.id }, {
      caller: fixture.memberCaller,
      resolvedLineage: { workspaceId, ownerUserId: fixture.userId },
    } as Parameters<typeof history>[1]);
    expect(page.items).toMatchObject([
      { record: { source: 'event' } },
      { record: { source: 'slot' } },
    ]);
    expect(JSON.stringify(page)).not.toContain('github:pr-101');
    expect(JSON.stringify(page)).not.toContain('sourceTurnId');

    // Full storage worker restart!
    await shutdownAllCoreStorageClients();
    const reopenedStore = new AutomationStore(coreDb, () => '2026-12-22T05:01:00.000Z');
    const reopenedDeps = { ...deps, schedules: reopenedStore };

    // Duplicate poll after restart returns the exact original verified child Turn and launches no replacement.
    const dupPoll = await submitExternalPollEvent(reopenedDeps, {
      source: pollSource,
      eventKey: 'github:pr-101',
      prompt: 'Review PR #101',
    });
    expect(dupPoll.duplicate).toBe(true);
    expect(dupPoll.status).toBe('accepted');
    if (dupPoll.status === 'accepted') {
      expect(dupPoll.occurrence.id).toBe(firstPoll.occurrence.id);
      expect(dupPoll.occurrence.snapshot.threadId).toBe(firstPoll.occurrence.snapshot.threadId);
      expect(dupPoll.turn.id).toBe(firstPoll.turn.id);
    }

    // Changed prompt on the same eventKey refuses 409 automation_conflict.
    await expect(
      submitExternalPollEvent(reopenedDeps, {
        source: pollSource,
        eventKey: 'github:pr-101',
        prompt: 'Changed prompt for PR #101',
      })
    ).rejects.toMatchObject({ code: 'automation_conflict', status: 409 });

    // review2-n2-5f4758cdc A1: cross-poll duplicate through automation.event-admit MUST return
    // the original first poll's sourceTurnId, not the second poll's turnId.
    await endTurn(historyScope, pollSlot!.turnId, {
      outcome: 'completed',
      completedAt: '2026-12-22T05:01:30.000Z',
    });
    const reopenedStore2 = new AutomationStore(coreDb, () => '2026-12-22T05:05:10.000Z');
    const [pollSlot2] = await reopenedStore2.collectScanCandidates('2026-12-22T05:05:10.000Z');
    expect(pollSlot2).toBeDefined();
    expect(pollSlot2!.turnId).not.toBe(pollSlot!.turnId);
    const pollPub2 = await publishAutomationOccurrence(
      { ...deps, schedules: reopenedStore2 },
      pollSlot2!
    );
    expect(pollPub2.status).toBe('accepted');
    await recordTurn(historyScope, pollSlot2!.turnId, { start: true });
    await shutdownAllCoreStorageClients();
    const coreAdmitPoll2 = new Database(coreDbPath(dataRoot));
    try {
      coreAdmitPoll2
        .prepare(
          `UPDATE scheduler_admission_entries SET status = 'admitted' WHERE queue_entry_id = ?`
        )
        .run(pollSlot2!.queueEntryId);
    } finally {
      coreAdmitPoll2.close();
    }
    const poll2Source = {
      workspaceId,
      threadId,
      turnId: pollSlot2!.turnId,
      launchId: allocateEntityId('launch'),
      packageSnapshotId: 'pkg_poll_snap_2',
      triggerActor: pollSlot2!.snapshot.actor,
    };
    const crossPollLaunches: Array<{
      readonly workspaceId: string;
      readonly threadId: string;
      readonly turnId: string;
      readonly queueEntryId: string;
    }> = [];
    const triggerOps = createExternalTriggerOperationImplementations({
      dataRoot,
      automationStore: reopenedStore2,
      resolveSelection: deps.resolveSelection,
      whileAdmitting: alone,
      beginAutomationTurn: async (turn) => {
        crossPollLaunches.push(turn);
      },
      verifyPollWorker: deps.verifyPollWorker,
    });
    const crossPollDup = await triggerOps['automation.event-admit'](
      {
        workspaceId,
        threadId,
        turnId: poll2Source.turnId,
        eventKey: 'github:pr-101',
        input: 'Review PR #101',
      },
      {
        kind: 'worker',
        actor: poll2Source.triggerActor,
        lineage: {
          workspaceId,
          threadId,
          turnId: poll2Source.turnId,
          launchId: poll2Source.launchId,
          packageSnapshotId: poll2Source.packageSnapshotId,
        },
      } as never
    );
    expect(crossPollDup.duplicate).toBe(true);
    expect(crossPollDup.turnId).toBe(firstPoll.turn.id);
    expect(crossPollDup.sourceTurnId).toBe(pollSlot!.turnId);
    expect(crossPollLaunches).toEqual([
      {
        workspaceId,
        threadId: firstPoll.occurrence.snapshot.threadId,
        turnId: firstPoll.turn.id,
        queueEntryId: firstPoll.occurrence.queueEntryId,
      },
    ]);

    // review2-n2-5f4758cdc B1: if the poll Turn stops during the publication wait,
    // automation.event-admit refuses 403 external_event_denied while preserving any accepted child work.
    const stoppingLaunches: unknown[] = [];
    const stoppingTriggerOps = createExternalTriggerOperationImplementations({
      dataRoot,
      automationStore: reopenedStore2,
      whileAdmitting: alone,
      resolveSelection: async () => {
        await endTurn(historyScope, poll2Source.turnId, {
          outcome: 'completed',
          completedAt: '2026-12-22T05:05:30.000Z',
        });
        return deps.resolveSelection();
      },
      beginAutomationTurn: async (turn) => {
        stoppingLaunches.push(turn);
      },
      verifyPollWorker: deps.verifyPollWorker,
    });
    await expect(
      stoppingTriggerOps['automation.event-admit'](
        {
          workspaceId,
          threadId,
          turnId: poll2Source.turnId,
          eventKey: 'github:pr-102',
          input: 'Review PR #102',
        },
        {
          kind: 'worker',
          actor: poll2Source.triggerActor,
          lineage: {
            workspaceId,
            threadId,
            turnId: poll2Source.turnId,
            launchId: poll2Source.launchId,
            packageSnapshotId: poll2Source.packageSnapshotId,
          },
        } as never
      )
    ).rejects.toMatchObject({ code: 'external_event_denied', status: 403 });
    expect(stoppingLaunches).toEqual([]);
  });

  it('review2-n3-0cf0f2dc2 A1: unproved selection refusal holds an idle slot open across restart without committing refusal', async () => {
    const fixture = createAutomationFixture();
    const { dataRoot, workspaceId, threadId, coreDb, memberAuth } = fixture;
    await seedWorkspaceThread(fixture);
    const store = new AutomationStore(coreDb, () => '2026-12-22T06:00:00.000Z');

    const schedule = await store.createAutomation(memberAuth, {
      workspaceId,
      name: 'Idle selection hold check',
      threadId,
      intervalSeconds: 300,
      prompt: 'Check idle slot selection hold.',
    });
    await store.updateAutomation(memberAuth, workspaceId, schedule.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: '2026-12-22T06:00:00.000Z',
    });
    const [idleSlot] = await store.collectScanCandidates('2026-12-22T06:00:10.000Z');
    expect(idleSlot).toBeDefined();

    // Direct recordRefusal rejects an unsupported caller-only check option and refuses unproved pre-enqueue.
    await expect(
      store.recordRefusal(idleSlot!, { check: 'selection_unavailable' as never })
    ).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
    await expect(store.recordRefusal(idleSlot!, { check: 'pre_enqueue' })).rejects.toBeInstanceOf(
      AutomationMutationError
    );
    expect(
      (await store.occurrence(workspaceId, { queueEntryId: idleSlot!.queueEntryId }))?.outcome
    ).toBeNull();

    // Publisher receiving selection_unavailable returns held, leaves outcome null, and stays scannable across restart.
    const pub = await publishAutomationOccurrence(
      {
        schedules: store,
        whileAdmitting: alone,
        resolveSelection: () => ({ kind: 'refused', reason: 'selection_unavailable' }),
      },
      idleSlot!
    );
    expect(pub.status).toBe('held');
    expect(
      (await store.occurrence(workspaceId, { queueEntryId: idleSlot!.queueEntryId }))?.outcome
    ).toBeNull();

    await shutdownAllCoreStorageClients();
    const reopenedStore = new AutomationStore(coreDb, () => '2026-12-22T06:01:00.000Z');
    const afterRestart = await reopenedStore.collectScanCandidates('2026-12-22T06:01:00.000Z');
    expect(afterRestart.map((o) => o.id)).toContain(idleSlot!.id);
    expect(
      await findSchedulerAdmissionForOccurrenceOffMain(dataRoot, {
        queueEntryId: idleSlot!.queueEntryId,
        turnId: idleSlot!.turnId,
      })
    ).toEqual({ kind: 'none' });
  });

  it('review2-n3-0cf0f2dc2 A2 & B1: ended poll refuses unqueued events across restart and later polls, preserves queued work, and reports one concurrent winner', async () => {
    const fixture = createAutomationFixture();
    const { dataRoot, workspaceId, threadId, coreDb, memberAuth } = fixture;
    await seedWorkspaceThread(fixture);
    const store = new AutomationStore(coreDb, () => '2026-12-22T07:00:00.000Z');
    const historyScope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);

    const schedule = await store.createAutomation(memberAuth, {
      workspaceId,
      name: 'External poll lifecycle check',
      threadId,
      intervalSeconds: 300,
      prompt: 'Poll upstream items.',
    });
    await store.updateAutomation(memberAuth, workspaceId, schedule.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: '2026-12-22T07:00:00.000Z',
    });
    const [poll1] = await store.collectScanCandidates('2026-12-22T07:00:10.000Z');
    expect(poll1).toBeDefined();

    const readySelection = () => ({
      kind: 'ready' as const,
      agentId: 'agent-default',
      profileRef: null,
      modelId: null,
      captureCoverage: { scope: 'server' as const, value: 'on' as const },
    });
    const deps = {
      schedules: store,
      now: () => '2026-12-22T07:00:15.000Z',
      resolveSelection: readySelection,
      whileAdmitting: alone,
      verifyPollWorker: (entry: { readonly turnId: string }, source: { readonly turnId: string }) =>
        entry.turnId === source.turnId,
    };

    const admitPollSlot = async (slot: NonNullable<typeof poll1>) => {
      const pub = await publishAutomationOccurrence(deps, slot);
      expect(pub.status).toBe('accepted');
      await recordTurn(historyScope, slot.turnId, { start: true });
      await shutdownAllCoreStorageClients();
      const db = new Database(coreDbPath(dataRoot));
      try {
        db.prepare(
          `UPDATE scheduler_admission_entries SET status = 'admitted' WHERE queue_entry_id = ?`
        ).run(slot.queueEntryId);
      } finally {
        db.close();
      }
      return {
        workspaceId,
        threadId,
        turnId: slot.turnId,
        launchId: allocateEntityId('launch'),
        packageSnapshotId: `pkg_${slot.turnId}`,
        triggerActor: slot.snapshot.actor,
      };
    };

    const poll1Source = await admitPollSlot(poll1!);

    // B1: Two simultaneous submissions with the same live source, key, and prompt share one child Turn,
    // with exactly one duplicate=false (original) and one duplicate=true (concurrent duplicate).
    const [concA, concB] = await Promise.all([
      submitExternalPollEvent(deps, {
        source: poll1Source,
        eventKey: 'github:pr-concurrent',
        prompt: 'Concurrent PR work',
      }),
      submitExternalPollEvent(deps, {
        source: poll1Source,
        eventKey: 'github:pr-concurrent',
        prompt: 'Concurrent PR work',
      }),
    ]);
    expect(concA.status).toBe('accepted');
    expect(concB.status).toBe('accepted');
    if (concA.status !== 'accepted' || concB.status !== 'accepted') {
      throw new Error('Expected both concurrent event calls to settle accepted.');
    }
    expect(concA.occurrence.id).toBe(concB.occurrence.id);
    expect(concA.occurrence.snapshot.threadId).toBe(concB.occurrence.snapshot.threadId);
    expect(concA.turn.id).toBe(concB.turn.id);
    expect([concA.duplicate, concB.duplicate].sort()).toEqual([false, true]);

    // A2a: Save an event while Poll 1 is running, stop before child Thread or reservation.
    const unqueuedForScan = await store.event(workspaceId, {
      scheduleId: schedule.id,
      eventKey: 'github:pr-unqueued-scan',
      sourceTurnId: poll1!.turnId,
      queueEntryId: poll1!.queueEntryId,
      threadId: allocateEntityId('th'),
      prompt: 'Unqueued event for restart scan',
    });
    // A2b: Save a second event while Poll 1 is running for recovery through a later Poll 2.
    const unqueuedForLaterPoll = await store.event(workspaceId, {
      scheduleId: schedule.id,
      eventKey: 'github:pr-unqueued-later-poll',
      sourceTurnId: poll1!.turnId,
      queueEntryId: poll1!.queueEntryId,
      threadId: allocateEntityId('th'),
      prompt: 'Unqueued event recovered by poll 2',
    });
    // A2c: Save a third event AND enqueue its scheduler reservation while Poll 1 is running (already queued!).
    const queuedChildThreadId = allocateEntityId('th');
    const alreadyQueuedEvent = await store.event(workspaceId, {
      scheduleId: schedule.id,
      eventKey: 'github:pr-already-queued',
      sourceTurnId: poll1!.turnId,
      queueEntryId: poll1!.queueEntryId,
      threadId: queuedChildThreadId,
      prompt: 'Already queued child work',
    });
    await createThread(historyScope, {
      id: queuedChildThreadId,
      owner: { kind: 'workspace', workspaceId },
      parentThreadId: threadId,
      name: null,
      preview: 'Already queued child work',
      status: 'active',
      entryPath: 'conversation',
      threadSource: 'worker',
      visibility: 'workspace',
      createdAt: '2026-12-22T07:00:20.000Z',
      updatedAt: '2026-12-22T07:00:20.000Z',
    });
    await enqueueSchedulerAdmissionOffMain(
      dataRoot,
      {
        queueEntryId: alreadyQueuedEvent.queueEntryId,
        backendId: 'nanohost',
        requestId: alreadyQueuedEvent.requestId,
        workspaceId,
        threadId: queuedChildThreadId,
        turnId: alreadyQueuedEvent.turnId,
        inputRef: {
          owner: { kind: 'workspace', workspaceId },
          inputId: deriveEntityId('it', ['task-user', alreadyQueuedEvent.turnId]),
          digest: alreadyQueuedEvent.inputDigest,
        },
        workerStorageChoice: { kind: 'fresh', goalId: null, taskId: null },
        requestedAgentId: 'agent-default',
        profileRef: null,
        modelId: null,
        triggerActor: alreadyQueuedEvent.snapshot.actor,
        now: () => '2026-12-22T07:00:21.000Z',
      },
      CORE_CALLER
    );

    // End Poll 1 as completed, then restart the storage worker.
    await endTurn(historyScope, poll1!.turnId, { outcome: 'completed' });
    await shutdownAllCoreStorageClients();
    const reopenedStore = new AutomationStore(coreDb, () => '2026-12-22T07:01:00.000Z');
    const reopenedDeps = { ...deps, schedules: reopenedStore };

    // A2 insertion guard: recording a new event against completed Poll 1 refuses automation_conflict.
    await expect(
      reopenedStore.event(workspaceId, {
        scheduleId: schedule.id,
        eventKey: 'github:pr-after-complete',
        sourceTurnId: poll1!.turnId,
        queueEntryId: poll1!.queueEntryId,
        threadId: allocateEntityId('th'),
        prompt: 'Too late after poll 1 completed',
      })
    ).rejects.toBeInstanceOf(AutomationMutationError);

    // Start Poll 2 (live admitted running) BEFORE scanning so we can test later-poll recovery on unqueuedForLaterPoll first!
    const poll2Candidates = await reopenedStore.collectScanCandidates('2026-12-22T07:05:10.000Z');
    const poll2 = poll2Candidates.find(
      (c) => c.source.kind === 'slot' && c.scheduleId === schedule.id
    );
    expect(poll2).toBeDefined();
    const poll2Source = await admitPollSlot(poll2!);

    // A2 recovery through later Poll 2: submitting the same eventKey recorded by ended Poll 1 refuses
    // without creating a child Thread, reservation, or Turn.
    const laterPollRecovery = await submitExternalPollEvent(reopenedDeps, {
      source: poll2Source,
      eventKey: 'github:pr-unqueued-later-poll',
      prompt: 'Unqueued event recovered by poll 2',
    });
    expect(laterPollRecovery.duplicate).toBe(true);
    expect(laterPollRecovery.status).toBe('refused');
    expect(laterPollRecovery.occurrence.outcome?.kind).toBe('refused');
    if (laterPollRecovery.occurrence.outcome?.kind === 'refused') {
      expect(laterPollRecovery.occurrence.outcome.reason).toBe('admission_failed');
    }
    await expect(getThread(historyScope, unqueuedForLaterPoll.snapshot.threadId)).rejects.toThrow(
      StoreRecordNotFoundError
    );
    await expect(getTurnMetadata(historyScope, unqueuedForLaterPoll.turnId)).rejects.toThrow(
      StoreRecordNotFoundError
    );

    // A2 scan recovery after restart: unqueuedForScan settles refused without child Thread/Turn,
    // while alreadyQueuedEvent (reserved while Poll 1 was live) finishes publishing as accepted!
    const scanResults = await runAutomationScanOnce({
      schedules: reopenedStore,
      now: () => '2026-12-22T07:05:20.000Z',
      resolveSelection: readySelection,
      whileAdmitting: alone,
    });
    const scanRefused = scanResults.find((r) => r.occurrence.id === unqueuedForScan.id);
    expect(scanRefused?.status).toBe('refused');
    expect(scanRefused?.occurrence.outcome?.kind).toBe('refused');
    if (scanRefused?.occurrence.outcome?.kind === 'refused') {
      expect(scanRefused.occurrence.outcome.reason).toBe('admission_failed');
    }
    await expect(getThread(historyScope, unqueuedForScan.snapshot.threadId)).rejects.toThrow(
      StoreRecordNotFoundError
    );
    await expect(getTurnMetadata(historyScope, unqueuedForScan.turnId)).rejects.toThrow(
      StoreRecordNotFoundError
    );
    expect(
      await findSchedulerAdmissionForOccurrenceOffMain(dataRoot, {
        queueEntryId: unqueuedForScan.queueEntryId,
        turnId: unqueuedForScan.turnId,
      })
    ).toEqual({ kind: 'none' });

    const scanPreserved = scanResults.find((r) => r.occurrence.id === alreadyQueuedEvent.id);
    expect(scanPreserved?.status).toBe('accepted');
    expect(scanPreserved?.occurrence.outcome?.kind).toBe('accepted');
    const preservedTurn = await getTurnMetadata(historyScope, alreadyQueuedEvent.turnId);
    expect(preservedTurn.id).toBe(alreadyQueuedEvent.turnId);

    // Next scan omits both settled events and leaves already-accepted concurrent child untouched.
    const nextScan = await reopenedStore.collectScanCandidates('2026-12-22T07:05:30.000Z');
    expect(nextScan.map((o) => o.id)).not.toContain(unqueuedForScan.id);
    expect(nextScan.map((o) => o.id)).not.toContain(unqueuedForLaterPoll.id);
    expect(nextScan.map((o) => o.id)).not.toContain(alreadyQueuedEvent.id);
    expect((await getTurnMetadata(historyScope, concA.turn.id)).id).toBe(concA.turn.id);

    // B3: Omitting verifyPollWorker refuses 403, and a poll caller that loses occupancy mid-call
    // is refused 403 after waits on BOTH the publish path and the duplicate-read path.
    await expect(
      submitExternalPollEvent(
        {
          schedules: reopenedStore,
          now: () => '2026-12-22T07:05:35.000Z',
          resolveSelection: readySelection,
          whileAdmitting: alone,
        } as never,
        {
          source: poll2Source,
          eventKey: 'github:pr-no-verifier',
          prompt: 'Must refuse without occupancy verifier',
        }
      )
    ).rejects.toMatchObject({ code: 'external_event_denied', status: 403 });

    let publishVerifyCount = 0;
    await expect(
      submitExternalPollEvent(
        {
          ...reopenedDeps,
          verifyPollWorker: () => {
            publishVerifyCount += 1;
            return publishVerifyCount === 1;
          },
        },
        {
          source: poll2Source,
          eventKey: 'github:pr-caller-stops-on-publish',
          prompt: 'Caller stops during publication',
        }
      )
    ).rejects.toMatchObject({ code: 'external_event_denied', status: 403 });
    expect(publishVerifyCount).toBe(2);

    let duplicateVerifyCount = 0;
    await expect(
      submitExternalPollEvent(
        {
          ...reopenedDeps,
          verifyPollWorker: () => {
            duplicateVerifyCount += 1;
            return duplicateVerifyCount === 1;
          },
        },
        {
          source: poll2Source,
          eventKey: 'github:pr-concurrent',
          prompt: 'Concurrent PR work',
        }
      )
    ).rejects.toMatchObject({ code: 'external_event_denied', status: 403 });
    expect(duplicateVerifyCount).toBe(2);
  });

  it('review2-n3-0cf0f2dc2 B2: History createAutomationTurn refuses mismatched model, requestId, and canonical inputId without leaving a Turn', async () => {
    const fixture = createAutomationFixture();
    const { dataRoot, workspaceId, threadId, coreDb, memberAuth } = fixture;
    await seedWorkspaceThread(fixture);
    const store = new AutomationStore(coreDb, () => '2026-12-22T08:00:00.000Z');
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
        scheduledAt: `2026-12-22T08:${String(minuteOffset).padStart(2, '0')}:00.000Z`,
      });
      const candidates = await store.collectScanCandidates(
        `2026-12-22T08:${String(minuteOffset + 1).padStart(2, '0')}:00.000Z`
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
      now: () => '2026-12-22T08:05:00.000Z',
    });

    // 1. Schedule omitted modelId, enqueue specifies a concrete model -> conflict and no Turn.
    const occModel = await makeSlot('B2 model mismatch', 0);
    await enqueueSchedulerAdmissionOffMain(
      dataRoot,
      { ...baseEnqueue(occModel), modelId: 'gpt-override' },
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

    // 2. Enqueue uses a different requestId -> conflict and no Turn.
    const occReqId = await makeSlot('B2 requestId mismatch', 10);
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

    // 3. Enqueue uses a different canonical inputId -> conflict and no Turn.
    const occInputId = await makeSlot('B2 inputId mismatch', 20);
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
  });

  it('shows a schedule and its runs by the Thread that each belongs to, on every page of the history', async () => {
    // A-POL-54
    const fixture = createAutomationFixture();
    const { workspaceId, threadId, coreDb, wsPath } = fixture;
    const { memberCaller: author, secondMemberCaller: other, memberAuth } = fixture;
    const administrator = { ...other, isDeploymentAdministrator: true };
    await seedWorkspaceThread(fixture);
    const store = new AutomationStore(coreDb, () => '2026-12-22T01:00:00.000Z');
    const terms = { workspaceId, name: 'Knot', intervalSeconds: 300, prompt: 'Look.' };
    const gone = allocateEntityId('th');
    const shared = await store.createAutomation(memberAuth, { ...terms, threadId: gone });
    const lost = await store.createAutomation(memberAuth, { ...terms, threadId: gone });
    const runFrom = async (expectedRevision: number, hour: string, change: object = {}) => {
      await store.updateAutomation(memberAuth, workspaceId, shared.id, {
        ...change,
        expectedRevision,
        status: 'active',
        scheduledAt: `2026-12-22T${hour}:00:00.000Z`,
      });
      for (const minute of ['00', '05', '10', '59'])
        await store.collectScanCandidates(`2026-12-22T${hour}:${minute}:00.000Z`);
    };
    await runFrom(1, '01');
    const old = await store.listHistory(shared.id, 128, undefined, workspaceId, author);
    await runFrom(2, '03', { threadId });

    const ids = async (caller: UserStorageCaller) =>
      (await store.listAuthorizedAutomations([workspaceId], caller)).map(({ id }) => id);
    const both = [shared.id, lost.id].sort();
    const everybody = [author, administrator, other];
    expect(await Promise.all(everybody.map(ids))).toEqual([both, both, [shared.id]]);

    /** All entries that one person reaches, page by page. */
    const reached = async (caller: UserStorageCaller, limit: number) => {
      const found: string[] = [];
      let before: string | undefined;
      do {
        const page = await store.listHistory(shared.id, limit, before, workspaceId, caller);
        expect(page.items.length).toBeGreaterThan(0);
        found.push(...page.items.map(({ record }) => record.id));
        before = page.nextBefore ?? undefined;
      } while (before);
      return found;
    };
    const all = await reached(author, 128);
    const open = all.slice(0, -old.items.length);
    expect(all.slice(-old.items.length)).toEqual(old.items.map(({ record }) => record.id));
    expect(old.items.map(({ kind }) => kind)).toContain('expired-range');
    expect(open.length).toBeGreaterThan(3);

    // Two runs of one instant stay on one page, which is then longer than the limit.
    await shutdownAllCoreStorageClients();
    const ws = new Database(wsPath);
    ws.prepare(
      `UPDATE recurring_occurrences SET scheduled_at =
         (SELECT scheduled_at FROM recurring_occurrences WHERE id = ?) WHERE id = ?`
    ).run(open[0], open[1]);
    ws.prepare(`UPDATE recurring_schedules SET record_json = '{' WHERE id = ?`).run(lost.id);
    ws.close();
    const operations = createAutomationOperationImplementations({ automationStore: store, coreDb });
    const page = await operations['automation.history']({ automationId: shared.id, limit: 1 }, {
      caller: other,
      resolvedLineage: { workspaceId, ownerUserId: author.userId },
    } as unknown as Parameters<(typeof operations)['automation.history']>[1]);
    expect(AutomationHistoryResponseSchema.parse(page).items).toHaveLength(2);
    for (const limit of [1, 2, 128]) {
      expect((await reached(author, limit)).sort()).toEqual([...all].sort());
      expect((await reached(other, limit)).sort()).toEqual([...open].sort());
    }
    // A damaged record that a person may not read changes nothing for that person.
    expect(await ids(other)).toEqual([shared.id]);
    await expect(ids(author)).rejects.toThrow();
    await expect(store.getAutomation(lost.id, workspaceId, other)).rejects.toMatchObject({
      code: 'workspace_access_denied',
    });
  });

  it('leaves the end of a schedule without its Thread to its author and to an administrator', async () => {
    // A-POL-54
    const fixture = createAutomationFixture();
    const { workspaceId, threadId, coreDb, memberAuth, secondMemberCaller, secondMemberAuth } =
      fixture;
    const store = new AutomationStore(coreDb, () => '2026-12-22T01:00:00.000Z');
    const administrator = administratorAuth(fixture.dataRoot, secondMemberCaller);
    const terms = { workspaceId, threadId, name: 'Knot', intervalSeconds: 300, prompt: 'Look.' };
    const pause = { expectedRevision: 1, status: 'paused' as const };
    const denied = { code: 'workspace_access_denied' };
    for (const person of [memberAuth, administrator]) {
      const { id } = await store.createAutomation(memberAuth, terms);
      await expect(
        store.updateAutomation(secondMemberAuth, workspaceId, id, pause)
      ).rejects.toMatchObject(denied);
      await expect(store.deleteAutomation(secondMemberAuth, workspaceId, id)).rejects.toMatchObject(
        denied
      );
      await expect(
        store.listHistory(id, 1, undefined, workspaceId, secondMemberCaller)
      ).rejects.toMatchObject(denied);
      expect(await store.listHistory(id, 1, undefined, workspaceId, person.caller)).toEqual({
        items: [],
        nextBefore: null,
      });
      expect((await store.updateAutomation(person, workspaceId, id, pause)).status).toBe('paused');
      await store.deleteAutomation(person, workspaceId, id);
    }
  });

  /** A Workspace whose Policy a case can change, and a shared Thread with a schedule in it. */
  async function policyFixture() {
    const fixture = createAutomationFixture();
    const { dataRoot, workspaceId, userId, secondMemberUserId, threadId, coreDb } = fixture;
    const targetGenerationDigest = initializeAutomationPolicy(fixture);
    await seedWorkspaceThread(fixture);
    const config = { workspace: { id: workspaceId } };
    const runtimeConfig = {
      current: () => ({
        compiledServerPolicy: compileServerPolicy(undefined),
        openKitConfig: {},
        workspaceConfigs: [{ workspaceId, config }],
      }),
    } as unknown as ThreadAccessOwner['runtimeConfig'];
    const owner = { dataRoot, runtimeConfig };
    const workspace = { kind: 'workspace' as const, workspaceId };
    /** Leaves the Thread open to the named people alone. */
    const restrict = (readers: readonly string[]) => {
      const statement = {
        author: { kind: 'human', id: userId },
        authority: { kind: 'human', userId },
        authoredAt: '2026-12-22T00:00:00.000Z',
        state: 'active',
        lifetime: { anchor: { owner: workspace, kind: 'workspace', id: workspaceId } },
      };
      const resources = [
        { kind: 'container', container: { owner: workspace, kind: 'thread', id: threadId } },
      ];
      const boundary = {
        ...statement,
        id: 'boundary',
        kind: 'managed-boundary',
        scope: { subjects: [], actions: [], resources },
      };
      const allowed = readers.map((id) => ({
        ...statement,
        id: `reader-${id}`,
        kind: 'permission',
        scope: {
          subjects: [{ kind: 'human', id }],
          actions: ['thread.read', 'turn.run'],
          resources,
        },
        effect: 'allow',
        grant: { kind: 'ordinary' },
      }));
      const document = parsePolicyDocumentForScope(workspace, {
        schemaVersion: 1,
        statements: [boundary, ...allowed],
      });
      const contentDigest = policyDigest(document);
      // Arrange committed Workspace revisions. The scheduler must read the new head for each run.
      const db = new Database(fixture.wsPath, { fileMustExist: true });
      try {
        const store = controlStoreFor(db);
        store.write((tx) => {
          const { headRevisionId: predecessorRevisionId, revision: base } =
            readActiveCompiledPolicyInTx(tx, workspace);
          const nowMs = Date.now();
          const ctx = {
            tx,
            readTx: tx,
            dbKey: `workspace:${workspaceId}`,
            scope: 'workspace' as const,
            generation: 1,
            now: new Date(nowMs).toISOString(),
          };
          const originalInputHash = policyDigest([predecessorRevisionId, document]);
          const requestKey = `policy.write:${originalInputHash}`;
          const { decisionId, auditEventId, proposer, decidingActor, rationale } =
            policyRevisionKind.kind.authority.recordPublicationEvidenceInTx(
              ctx,
              workspace,
              {
                actor: { kind: 'session', userId },
                proposer: { kind: 'human', id: userId },
                decidingActor: { kind: 'user', id: userId },
                rationale: 'Change the readers of the scheduled Thread.',
                authorizationRevision: predecessorRevisionId,
                expiresAtMs: null,
                kernelEffect: 'allow',
                kernelReason: 'granted',
                evaluatedRules: undefined,
                approvalId: null,
                diff: computePolicyRevisionDiffInTx(ctx, workspace, base, document),
              },
              {
                predecessorRevisionId,
                contentDigest,
                targetGenerationDigest,
                originalInputHash,
                requestKey,
                proposed: document,
                rollbackSourceRevisionId: null,
                candidate: null,
                approvalRequestId: null,
              },
              nowMs
            );
          const revisionId = derivePolicyPublicationRevisionId({
            scope: workspace,
            targetGenerationDigest,
            predecessorRevisionId,
            decisionId,
            contentDigest,
          });
          writePublishedPolicyRevisionInTx(tx, workspace, predecessorRevisionId, {
            scope: workspace,
            revisionId,
            predecessorRevisionId,
            origin: 'publication',
            contentDigest,
            documentSchemaVersion: 1,
            requiredFormatVersion: 1,
            document,
            initial: null,
            publication: {
              proposer,
              decidingActor,
              decisionId,
              rationale,
              requestKey,
              originalInputHash,
              targetGenerationDigest,
              candidate: null,
              approvalRequestId: null,
              rollbackSourceRevisionId: null,
            },
            auditEventId,
            publishedAt: ctx.now,
            extensions: null,
          });
        });
        expect(
          store.read((tx) => readActiveCompiledPolicyInTx(tx, workspace).revision.document)
        ).toEqual(document);
      } finally {
        db.close();
      }
    };
    const store = new AutomationStore(coreDb, () => '2026-12-22T09:00:00.000Z');
    const due = async (minute: string) => {
      const { id } = await store.createAutomation(fixture.secondMemberAuth, {
        workspaceId,
        threadId,
        name: 'Knot',
        intervalSeconds: 3600,
        prompt: 'Look.',
      });
      await store.updateAutomation(fixture.secondMemberAuth, workspaceId, id, {
        expectedRevision: 1,
        status: 'active',
        scheduledAt: `2026-12-22T09:${minute}:00.000Z`,
      });
      const found = await store.collectScanCandidates(`2026-12-22T09:${minute}:01.000Z`);
      return found.find(({ scheduleId }) => scheduleId === id)!;
    };
    const deps = (minute: string) => ({
      schedules: store,
      whileAdmitting: alone,
      now: () => `2026-12-22T09:${minute}:02.000Z`,
      resolveSelection: async (occurrence: RecurringOccurrence) =>
        (await mayPersonRunOccurrence(owner, occurrence))
          ? {
              kind: 'ready' as const,
              agentId: 'agent-default',
              profileRef: null,
              modelId: null,
              captureCoverage: { scope: 'server' as const, value: 'on' as const },
            }
          : { kind: 'refused' as const, reason: 'authority_denied' as const, policyDenied: true },
    });
    return { ...fixture, author: secondMemberUserId, store, owner, restrict, due, deps };
  }

  it('starts no run in a Thread that a Policy closed to the author, also between its place in the queue and its Turn', async () => {
    // A-POL-54, A-POL-80, A-POL-104
    const { dataRoot, workspaceId, userId, author, store, restrict, due, deps, ...rest } =
      await policyFixture();
    const readTurn = (turnId: string) =>
      getTurnMetadata(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), turnId);

    // The queue holds the run, and Core stops before it wrote the Turn.
    const queued = await due('00');
    const lost = {
      ...deps('00'),
      createTurn: async () => {
        throw new ControlStoreWorkerError('unavailable', 'not-committed');
      },
    };
    await publishAutomationOccurrence(lost, queued).catch(() => {});
    const reservation = await findSchedulerAdmissionForOccurrenceOffMain(dataRoot, queued);
    expect(reservation).toMatchObject({ kind: 'one', entry: { status: 'queued' } });

    restrict([userId]);
    expect(await publishAutomationOccurrence(deps('00'), queued)).toMatchObject({
      status: 'refused',
    });
    expect(await findSchedulerAdmissionForOccurrenceOffMain(dataRoot, queued)).toMatchObject({
      kind: 'one',
      entry: { status: 'cancelled' },
    });
    await expect(readTurn(queued.turnId)).rejects.toBeInstanceOf(StoreRecordNotFoundError);

    const refused = await due('02');
    expect(await publishAutomationOccurrence(deps('02'), refused)).toMatchObject({
      status: 'refused',
      occurrence: { outcome: { kind: 'refused', reason: 'authority_denied' } },
    });
    // A schedule inherits no administrator credential of its author.
    const core = new Database(coreDbPath(rest.coreDb.dataRoot));
    core
      .prepare(
        `INSERT INTO openkit_access_tokens
           (token_id, token_hash, owner_user_id, scope, status, issued_at, expires_at)
         VALUES (?, 'hash', ?, 'server-admin', 'active', ?, '2099-01-01T00:00:00.000Z')`
      )
      .run(allocateEntityId('tok'), author, '2026-12-22T00:00:00.000Z');
    core.close();
    expect(await mayPersonRunOccurrence(rest.owner, refused)).toBe(false);

    restrict([userId, author]);
    const allowed = await due('04');
    expect((await publishAutomationOccurrence(deps('04'), allowed)).status).toBe('accepted');
    expect((await readTurn(allowed.turnId)).threadId).toBe(rest.threadId);
    expect(await store.occurrence(workspaceId, allowed)).toMatchObject({
      outcome: { kind: 'accepted' },
    });
  });

  it('decides the run of an event that has no Thread yet by the Thread of its poll', async () => {
    // A-POL-54
    const { userId, author, owner, restrict, due, deps } = await policyFixture();
    const poll = await due('00');
    expect((await publishAutomationOccurrence(deps('00'), poll)).status).toBe('accepted');
    const event: RecurringOccurrence = {
      ...poll,
      source: { kind: 'event', eventKey: 'change-1', sourceTurnId: poll.turnId },
      snapshot: { ...poll.snapshot, threadId: allocateEntityId('th') },
    };
    expect(await mayPersonRunOccurrence(owner, event)).toBe(true);
    restrict([userId]);
    expect(await mayPersonRunOccurrence(owner, event)).toBe(false);
    restrict([userId, author]);
    expect(await mayPersonRunOccurrence(owner, event)).toBe(true);
  });

  it('uses the time of authorization rather than the earlier request time for administrator expiry', async () => {
    // A-POL-79, A-POL-80. The record clock is before expiry, but the storage transaction is after it.
    const fixture = createAutomationFixture();
    const { dataRoot, coreDb, workspaceId, threadId, memberAuth, secondMemberCaller } = fixture;
    const expired = administratorAuth(dataRoot, secondMemberCaller, '2002-01-01T00:00:00.000Z');
    await seedWorkspaceThread(fixture);
    const store = new AutomationStore(coreDb, () => '2001-01-01T00:00:00.000Z');
    const { id } = await store.createAutomation(memberAuth, {
      workspaceId,
      threadId,
      name: 'Check',
      prompt: 'Read.',
      intervalSeconds: 60,
    });
    const before = await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER);
    const update = createAutomationOperationImplementations({ automationStore: store })[
      'automation.update'
    ];
    await expect(
      update({ automationId: id, expectedRevision: 1, intervalSeconds: 90 }, {
        kind: 'public',
        ...expired,
        resolvedLineage: { workspaceId, ownerUserId: fixture.userId },
      } as Parameters<typeof update>[1])
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      store.deleteAutomation({ caller: expired.caller }, workspaceId, id)
    ).rejects.toMatchObject({ status: 403 });
    expect(await store.getAutomation(id, workspaceId, fixture.memberCaller)).toMatchObject({
      revision: 1,
      status: 'paused',
      intervalSeconds: 60,
    });
    expect(await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER)).toEqual(before);
  });

  it('refuses a schedule write in-transaction when an administrator loses their admin credential between admission and the write (Case 6)', async () => {
    // A-POL-74, A-POL-75, ENG-ADMIN-TOKEN-MANAGE-1226
    const fixture = createAutomationFixture();
    const { dataRoot, workspaceId, threadId, coreDb, memberAuth, secondMemberUserId } = fixture;
    const corePath = coreDbPath(dataRoot);
    await seedWorkspaceThread(fixture);
    const store = new AutomationStore(coreDb, () => '2026-12-22T01:00:00.000Z');
    const created = await store.createAutomation(memberAuth, {
      workspaceId,
      threadId,
      name: 'Protected schedule',
      intervalSeconds: 300,
      prompt: 'Original words.',
    });
    const tokenId = allocateEntityId('tok');
    await shutdownAllCoreStorageClients();
    const core = new Database(corePath);
    core
      .prepare(
        `INSERT INTO openkit_access_tokens
           (token_id, token_hash, owner_user_id, scope, status, issued_at, expires_at)
         VALUES (?, 'hash-admin', ?, 'server-admin', 'active', '2026-12-22T00:00:00.000Z', '2099-01-01T00:00:00.000Z')`
      )
      .run(tokenId, secondMemberUserId);
    core.close();

    const adminActor = {
      userId: secondMemberUserId,
      kind: 'token' as const,
      tokenId,
      tokenScope: 'server-admin' as const,
    };
    const staleAdminAuth = {
      caller: {
        kind: 'user' as const,
        userId: secondMemberUserId,
        isDeploymentAdministrator: true,
        closed: EMPTY_CLOSED_THREADS,
      },
      actor: adminActor,
      revalidate: async () => {
        // Simulate losing the administrator Token right after admission and before the write tx commits.
        await shutdownAllCoreStorageClients();
        const db = new Database(corePath);
        db.prepare(`UPDATE openkit_access_tokens SET status = 'revoked' WHERE token_id = ?`).run(
          tokenId
        );
        db.close();
      },
    };
    await expect(
      store.updateAutomation(staleAdminAuth, workspaceId, created.id, {
        expectedRevision: created.revision,
        prompt: 'Must not write.',
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );
    await expect(store.deleteAutomation(staleAdminAuth, workspaceId, created.id)).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'workspace_access_denied'
    );
    const unchanged = await store.getAutomation(created.id, workspaceId, fixture.memberCaller);
    expect(unchanged.revision).toBe(created.revision);
    expect(unchanged.status).toBe('paused');
    if (unchanged.detailsHidden) throw new Error('expected visible schedule');
    expect(unchanged.prompt).toBe('Original words.');
  });

  it('validates per-revision starter lineage across A -> admin B -> A with accepted runs and expired ranges, and refuses two starters within one revision (Case 9)', async () => {
    // A-WRK-19, A-WRK-20, A-STO-22
    const fixture = createAutomationFixture();
    const {
      workspaceId,
      threadId,
      coreDb,
      memberAuth,
      secondMemberCaller,
      userId: userA,
      secondMemberUserId: userB,
      wsPath,
    } = fixture;
    await seedWorkspaceThread(fixture);
    const adminBAuth = administratorAuth(fixture.dataRoot, secondMemberCaller);
    const store = new AutomationStore(coreDb, () => '2026-12-22T01:00:00.000Z');
    const created = await store.createAutomation(memberAuth, {
      workspaceId,
      threadId,
      name: 'Multi-starter portable history',
      intervalSeconds: 300,
      prompt: 'Check status.',
    });

    const historyScope = workspaceHistory(fixture.dataRoot, workspaceId, CORE_CALLER);
    const readySelection = () => ({
      kind: 'ready' as const,
      agentId: 'agent-default',
      profileRef: null,
      modelId: null,
      captureCoverage: { scope: 'server' as const, value: 'on' as const },
    });

    // Rev 2: A starts at 00:00 -> scan at 01:00 collapses an expired range and emits an occurrence for A.
    const rev2 = await store.updateAutomation(memberAuth, workspaceId, created.id, {
      expectedRevision: created.revision,
      status: 'active',
      scheduledAt: '2026-12-22T00:00:00.000Z',
    });
    const occsA1 = await store.collectScanCandidates('2026-12-22T01:00:00.000Z');
    expect(occsA1.length).toBeGreaterThan(0);
    expect(occsA1[0]!.snapshot.actor.responsibleUserId).toBe(userA);
    const pubA1 = await publishAutomationOccurrence(
      { schedules: store, resolveSelection: readySelection, whileAdmitting: alone },
      occsA1[0]!
    );
    expect(pubA1.status).toBe('accepted');
    if (pubA1.status !== 'accepted') throw new Error('Expected accepted occurrence for A1.');
    await recordTurn(historyScope, pubA1.turn.id, { start: true });
    await endTurn(historyScope, pubA1.turn.id, { outcome: 'completed' });

    // Rev 3 -> Rev 4: admin B pauses and starts at 02:00 -> scan at 03:00 emits expired range + occurrence for B.
    const rev3 = await store.updateAutomation(adminBAuth, workspaceId, created.id, {
      expectedRevision: rev2.revision,
      status: 'paused',
    });
    const rev4 = await store.updateAutomation(adminBAuth, workspaceId, created.id, {
      expectedRevision: rev3.revision,
      status: 'active',
      scheduledAt: '2026-12-22T02:00:00.000Z',
    });
    const occsB = await store.collectScanCandidates('2026-12-22T03:00:00.000Z');
    const bSlot = occsB.find((o) => o.definitionRevision === rev4.revision);
    expect(bSlot?.snapshot.actor.responsibleUserId).toBe(userB);
    const pubB = await publishAutomationOccurrence(
      { schedules: store, resolveSelection: readySelection, whileAdmitting: alone },
      bSlot!
    );
    expect(pubB.status).toBe('accepted');
    if (pubB.status !== 'accepted') throw new Error('Expected accepted occurrence for B.');
    await recordTurn(historyScope, pubB.turn.id, { start: true });
    await endTurn(historyScope, pubB.turn.id, { outcome: 'completed' });

    // Rev 5 -> Rev 6: A pauses and starts at 04:00 -> scan at 05:00 emits expired range + occurrence for A.
    const rev5 = await store.updateAutomation(memberAuth, workspaceId, created.id, {
      expectedRevision: rev4.revision,
      status: 'paused',
    });
    const rev6 = await store.updateAutomation(memberAuth, workspaceId, created.id, {
      expectedRevision: rev5.revision,
      status: 'active',
      scheduledAt: '2026-12-22T04:00:00.000Z',
    });
    const occsA2 = await store.collectScanCandidates('2026-12-22T05:00:00.000Z');
    const a2Slot = occsA2.find((o) => o.definitionRevision === rev6.revision);
    expect(a2Slot?.snapshot.actor.responsibleUserId).toBe(userA);
    const pubA2 = await publishAutomationOccurrence(
      { schedules: store, resolveSelection: readySelection, whileAdmitting: alone },
      a2Slot!
    );
    expect(pubA2.status).toBe('accepted');

    // Export and validate portable history: A -> B -> A with accepted occurrences and expired ranges passes!
    await shutdownAllCoreStorageClients();
    const ws = new Database(wsPath);
    try {
      const tx = {
        get: <T>(sql: string, ...params: unknown[]) => ws.prepare(sql).get(...params) as T,
        all: <T>(sql: string, ...params: unknown[]) => ws.prepare(sql).all(...params) as T[],
      };
      const exported = exportRecurringPortableHistory(tx, workspaceId);
      const acceptedOccurrences = exported.occurrences.filter(
        (o) => o.outcome?.kind === 'accepted'
      );
      expect(acceptedOccurrences.map((o) => o.snapshot.actor.responsibleUserId)).toEqual(
        expect.arrayContaining([userA, userB])
      );
      expect(acceptedOccurrences.length).toBeGreaterThanOrEqual(3);
      expect(exported.expiredRanges.length).toBeGreaterThanOrEqual(3);
      expect(exported.expiredRanges.map((r) => r.snapshot.actor.responsibleUserId)).toContain(
        userA
      );
      expect(exported.expiredRanges.map((r) => r.snapshot.actor.responsibleUserId)).toContain(
        userB
      );
      expect(exported.occurrences.map((o) => o.snapshot.actor.responsibleUserId)).toContain(userA);
      expect(exported.occurrences.map((o) => o.snapshot.actor.responsibleUserId)).toContain(userB);

      // Positive validation against real exported Thread and accepted Turn references!
      const threadRows = ws.prepare('SELECT id FROM control_threads').all() as Array<{
        readonly id: string;
      }>;
      const turnRows = ws.prepare('SELECT id, thread_id FROM control_turns').all() as Array<{
        readonly id: string;
        readonly thread_id: string;
      }>;
      const acceptedExport = {
        ...exported,
        occurrences: acceptedOccurrences,
      };
      const validated = readRecurringPortableHistory(acceptedExport, {
        workspaceId,
        threadIds: new Set(threadRows.map((r) => r.id)),
        turns: new Map(turnRows.map((r) => [r.id, r.thread_id])),
      });
      expect(validated.occurrences).toHaveLength(acceptedOccurrences.length);
      expect(validated.expiredRanges).toHaveLength(exported.expiredRanges.length);

      // Negative check: two different starters within the SAME definitionRevision must be refused!
      const badRange = exported.expiredRanges.find((r) => r.definitionRevision === rev4.revision)!;
      const forged = {
        ...exported,
        expiredRanges: exported.expiredRanges.map((r) =>
          r.id === badRange.id
            ? {
                ...r,
                snapshot: {
                  ...r.snapshot,
                  actor: { ...r.snapshot.actor, responsibleUserId: userA },
                },
              }
            : r
        ),
      };
      expect(() => readRecurringPortableHistory(forged)).toThrow(
        'Contradictory occurrence lineage.'
      );
    } finally {
      ws.close();
    }
  });
});
