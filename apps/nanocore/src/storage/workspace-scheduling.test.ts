import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId, deriveEntityId } from '@openkit/protocol';
import { expect, it, onTestFinished } from 'vitest';
import { createInMemoryRuntimeConfigSnapshot } from '../config/runtime-config.js';
import { AutomationStore } from '../lib/automation-store.js';
import { ProviderRegistry } from '../providers/registry.js';
import { recordAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import { admitExternalTriggerEvent } from '../runtime/external-trigger-service.js';
import { scheduledWorkerPrincipal } from '../runtime/goal-task-policy-context.js';
import { publishOccurrence } from '../runtime/recurring-schedule-service.js';
import type { TurnExecutor } from '../runtime/types.js';
import { prepareWorkerTurnJournalIntents } from '../runtime/worker-governance-turn-executor.js';
import {
  createSchedulerAdmissionEntry,
  findSchedulerAdmissionForStart,
} from '../scheduler-records.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { resolveAgentEnvironmentPackage } from '../test-support/prepared-agent-environment.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { openWorkspaceDb } from './db.js';
import {
  exportRecurringPortableHistory,
  pauseRestoredSchedules,
  readRecurringPortableHistory,
} from './recurring-portable-history.js';

async function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'scheduling-'));
  const coreDb = createTestCoreDb(dataRoot);
  const store = createTestStore({ dataRoot });
  const userId = ensureLocalUser(coreDb);
  const { id: workspaceId } = await store.createWorkspace('Schedules');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
  const { id: threadId } = await store.createThread(workspaceId, 'Poll');
  const db = openWorkspaceDb(dataRoot, workspaceId);
  onTestFinished(() => disposeTestStore(dataRoot, db, coreDb));
  let time = Date.parse('2026-03-01T12:00:00Z');
  const now = () => new Date(time).toISOString();
  const schedules = new AutomationStore(coreDb, now);
  const agentSetup = createTestAgentSetup();
  const { manifest } = agentSetup;
  const snapshot = createInMemoryRuntimeConfigSnapshot({
    agentManifests: [manifest],
    dataRoot: null,
    gatewayConfig: createTestGatewayConfig(),
    providerRegistry: new ProviderRegistry([
      {
        id: 'agent-openrouter',
        displayName: 'Fixture',
        kind: 'local',
        defaultModel: 'openai/gpt-5.2',
        models: ['openai/gpt-5.2'],
        modelMetadata: { 'openai/gpt-5.2': { temperature: false } },
      },
    ]),
  });
  const dependencies = {
    schedules,
    store,
    snapshot,
    workerPlacement: 'local' as const,
    providerCredentialResolver: () => null,
    turnExecutor: { executionBackend: { id: 'test-backend' } } as TurnExecutor,
  };
  const schedule = await schedules.createAutomation(userId, {
    workspaceId,
    threadId,
    name: 'Poll',
    agentId: manifest.id,
    intervalSeconds: 60,
    prompt: 'Report.',
  });
  return {
    agentSetup,
    dependencies,
    coreDb,
    store,
    schedules,
    schedule,
    userId,
    workspaceId,
    threadId,
    db,
    now,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

it('keeps definitions and occurrence history only in the selected Workspace', async () => {
  const { coreDb, db, schedule } = await fixture();
  expect(
    (coreDb.sqlite.pragma('table_list') as { name: string }[]).filter((r) =>
      r.name.startsWith('recurring_')
    )
  ).toEqual([]);
  expect(db.sqlite.prepare('SELECT id FROM recurring_schedules').pluck().all()).toEqual([
    schedule.id,
  ]);
  expect(db.sqlite.pragma('table_info(recurring_occurrences)')).toContainEqual(
    expect.objectContaining({ name: 'occurrence_key' })
  );
});

async function enabled() {
  const f = await fixture();
  const schedule = await f.schedules.updateAutomation(f.userId, f.schedule.id, {
    status: 'active',
    expectedRevision: 1,
    scheduledAt: f.now(),
  });
  return { ...f, schedule };
}

it('stages one exact input, recovers the same key and stops activation at W1', async () => {
  const { schedules, schedule, db, now, userId, workspaceId } = await enabled();
  const [r] = await schedules.collectScanCandidates(now());
  expect(r).toMatchObject({ definitionRevision: 2, initiatedBy: userId, outcome: null });
  expect(await new AutomationStore(schedules.coreDb, now).collectScanCandidates(now())).toEqual([
    r,
  ]);
  expect((await schedules.getAutomation(schedule.id)).nextScheduledAt).toBe(
    '2026-03-01T12:01:00.000Z'
  );
  expect(db.sqlite.prepare('SELECT turn_id FROM workspace_work_inputs').pluck().all()).toEqual([
    r!.turnId,
  ]);
  await schedules.settle(r!, { kind: 'refused', reason: 'thread_busy', at: now() });
  expect(await schedules.collectScanCandidates(now())).toEqual([]);
  const original = exportRecurringPortableHistory(db.sqlite, workspaceId);
  db.sqlite.transaction(() => pauseRestoredSchedules(db))();
  expect(await schedules.getAutomation(schedule.id)).toMatchObject({
    status: 'paused',
    authorization: null,
    nextScheduledAt: null,
  });
  expect(exportRecurringPortableHistory(db.sqlite, workspaceId).occurrences).toEqual(
    original.occurrences
  );
});

it('retains one exact skipped prefix and refuses overlapping history', async () => {
  const { db, workspaceId, advance, schedules, now } = await enabled();
  advance(3600000);
  await schedules.collectScanCandidates(now());
  const history = exportRecurringPortableHistory(db.sqlite, workspaceId);
  expect(() =>
    readRecurringPortableHistory({
      ...history,
      expiredRanges: [
        ...history.expiredRanges,
        { ...history.expiredRanges[0], id: allocateEntityId('range') },
      ],
    })
  ).toThrow(/overlap/i);
  expect(history.expiredRanges).toHaveLength(1);
  expect(history.expiredRanges[0]).toMatchObject({
    count: 51,
    definitionRevision: 2,
    intervalSeconds: 60,
    firstScheduledAt: '2026-03-01T12:00:00.000Z',
    lastScheduledAt: '2026-03-01T12:50:00.000Z',
    terminalAt: now(),
  });
});

it('publishes one ordinary Turn and recovers an unacknowledged outcome by the original Core key', async () => {
  const f = await enabled();
  const [r] = await f.schedules.collectScanCandidates(f.now());
  // Exercise real admission and publication, then stop before any backend effect.
  const result = await publishOccurrence(
    {
      ...f.dependencies,
      agentWorkPaused: () =>
        !f.db.sqlite.open ||
        !!f.db.sqlite.prepare("SELECT 1 FROM control_turns WHERE status='Queued'").get(),
    },
    r!,
    f.now
  );
  expect(result.outcome?.kind).toBe('accepted');
  const original = findSchedulerAdmissionForStart(f.coreDb, r!);
  expect(original?.turnId).toBe(r!.turnId);
  f.db.sqlite
    .prepare("UPDATE recurring_occurrences SET record_json=json_set(record_json,'$.outcome',NULL)")
    .run();
  const [lost] = await f.schedules.collectScanCandidates(f.now());
  expect((await publishOccurrence(f.dependencies, lost!, f.now)).outcome?.kind).toBe('accepted');
  expect(findSchedulerAdmissionForStart(f.coreDb, r!)).toEqual(original);
  expect(f.store.listThreadTurns(f.workspaceId, f.threadId)).toHaveLength(1);
});

it('rolls back the slot, staged bytes and cursor on a late Audit failure', async () => {
  const f = await enabled();
  f.db.sqlite.exec(
    "CREATE TRIGGER stopFire BEFORE INSERT ON audit_events WHEN NEW.action='recurring.occurrence.record' BEGIN SELECT RAISE(ABORT,'stop'); END"
  );
  await expect(f.schedules.collectScanCandidates(f.now())).rejects.toThrow();
  expect(f.db.sqlite.prepare('SELECT count(*) FROM workspace_work_inputs').pluck().get()).toBe(0);
  expect((await f.schedules.listHistory(f.schedule.id)).items).toEqual([]);
  expect((await f.schedules.getAutomation(f.schedule.id)).nextScheduledAt).toBe(f.now());
});

it('refuses busy before admission once and does not retry the slot', async () => {
  const f = await enabled();
  await f.store.createTurn(
    f.workspaceId,
    f.threadId,
    'Prior',
    { kind: 'user', id: f.userId },
    null,
    { status: 'pending', agentId: f.agentSetup.manifest.id, executorKind: 'worker' }
  );
  const [r] = await f.schedules.collectScanCandidates(f.now());
  expect((await publishOccurrence(f.dependencies, r!, f.now)).outcome).toMatchObject({
    kind: 'refused',
    reason: 'thread_busy',
  });
  expect(findSchedulerAdmissionForStart(f.coreDb, r!)).toBeNull();
  expect(await f.schedules.collectScanCandidates(f.now())).toEqual([]);
});

async function acceptedPoll() {
  const f = await enabled();
  const { coreDb: db, agentSetup, schedule, store, workspaceId, threadId } = f;
  const instant = f.now();
  const { manifest } = agentSetup;
  const workspace = { id: workspaceId };
  const thread = { id: threadId };
  const root = db.dataRoot;
  const { snapshot } = f.dependencies;
  const { occurrence, entry } = await queuedSlot(f);
  await f.schedules.settle(occurrence, { kind: 'accepted', at: instant });
  const agentSessionId = allocateEntityId('as');
  await store.createAgentSession({
    id: agentSessionId,
    agentId: manifest.id,
    workspaceId: workspace.id,
    threadId: thread.id,
    status: 'busy',
    message: null,
    createdAt: instant,
    updatedAt: instant,
  });
  const turn = await store.createTurn(
    workspace.id,
    thread.id,
    schedule.prompt,
    schedule.actor,
    snapshot.version,
    {
      turnId: entry.turnId,
      status: 'running',
      triggerSource: { kind: 'automation', summary: 'Recurring schedule admission.' },
      agentId: manifest.id,
      agentSessionId,
      executorKind: 'worker',
    }
  );
  const environmentPackage = await resolveAgentEnvironmentPackage({
    coreDb: db,
    agentSetup,
    agentSessionId,
    triggerActor: schedule.actor,
    backend: { kind: 'openshell' },
    createdAt: instant,
    requestId: 'req_external_poll',
    turn,
    workspaceCwd: '/workspace/output',
    workspaceRoots: [],
  });
  const packageSnapshotId = environmentPackage.snapshotId;
  const attempt = recordTestExecutionAttempt(db, {
    entry,
    attemptId: testEntityId('attempt', entry.turnId),
    agentSessionId,
    inputRef: packageSnapshotId,
    bindingRef: `binding:${entry.turnId}`,
    sessionCompatibilityKey: 'sha256:fixture',
    now: () => instant,
  });
  const ws = openWorkspaceDb(root, workspace.id);
  try {
    await recordAgentEnvironmentPackageSnapshot(ws, { environmentPackage, createdAt: instant });
    await store.updateAgentSession(agentSessionId, {
      environmentPackageSnapshotId: packageSnapshotId,
    });
    // Admit original obligations before this source can request an outside effect.
    const journalIntents = prepareWorkerTurnJournalIntents(ws, environmentPackage, attempt, null);
    await store.updateTurn(entry.turnId, { agentSessionId }, { journalIntents });
  } finally {
    ws.sqlite.close();
  }

  return {
    ...f,
    entry,
    source: {
      workspaceId,
      threadId,
      turnId: entry.turnId,
      agentSessionId,
      packageSnapshotId,
      triggerActor: schedule.actor,
    },
  };
}
it('deduplicates live poll events by the retained event key with the original input and Agent principal', async () => {
  const f = await acceptedPoll();
  const request = {
    ...f.dependencies,
    agentWorkPaused: () =>
      !f.db.sqlite.open ||
      !!f.db.sqlite.prepare("SELECT 1 FROM control_turns WHERE status='Queued'").get(),
    source: f.source,
    eventKey: 'mail-1',
    input: 'Handle once.',
  };
  const [event, concurrent] = await Promise.all([
    admitExternalTriggerEvent(request),
    admitExternalTriggerEvent(request),
  ]);
  expect(event.admission).toEqual(concurrent.admission);
  expect([event.duplicate, concurrent.duplicate].sort((a, b) => Number(a) - Number(b))).toEqual([
    false,
    true,
  ]);
  expect(
    f.store.listThreads(f.workspaceId).filter((t) => t.parentThreadId === f.threadId)
  ).toHaveLength(1);
  const again = await admitExternalTriggerEvent({ ...request, input: 'Replacement' });
  expect(again.duplicate).toBe(true);
  expect(again.admission).toEqual(event.admission);
  expect(again.entry.inputRef).toEqual(event.entry.inputRef);
  expect(scheduledWorkerPrincipal(f.db, event.entry, f.agentSetup.manifest.id)).toEqual({
    principal: { kind: 'agent', id: f.agentSetup.manifest.id },
    onBehalfOf: f.userId,
    responsibleHumanId: f.userId,
  });
  const graph = exportRecurringPortableHistory(f.db.sqlite, f.workspaceId);
  expect(graph.occurrences).toHaveLength(2);
  const cadence = await f.schedules.listHistory(f.schedule.id, 1);
  expect(cadence).toMatchObject({
    items: [{ kind: 'occurrence', record: { turnId: f.source.turnId } }],
    nextBefore: null,
  });
  expect(graph.occurrences.find((r) => r.source.kind === 'event')?.snapshot.prompt).toBe(
    request.input
  );
  expect(
    f.coreDb.sqlite
      .prepare(
        "SELECT count(*) FROM idempotency_requests WHERE command_name='scheduler.external-trigger.admit'"
      )
      .pluck()
      .get()
  ).toBe(0);
});

async function queuedSlot(f: Awaited<ReturnType<typeof enabled>>) {
  const { coreDb: db, workspaceId, threadId, schedule } = f;
  const instant = f.now();
  const { manifest } = f.agentSetup;
  const occurrence = (await f.schedules.collectScanCandidates(instant))[0]!;
  const entry = createSchedulerAdmissionEntry(db, {
    workspaceId,
    threadId,
    requestId: occurrence.requestId,
    queueEntryId: occurrence.queueEntryId,
    turnId: occurrence.turnId,
    backendId: 'test-backend',
    requestedAgentId: manifest.id,
    triggerActor: schedule.actor,
    profileRef: null,
    modelId: null,
    inputRef: {
      owner: { kind: 'workspace', workspaceId },
      inputId: deriveEntityId('it', ['task-user', occurrence.turnId]),
      digest: occurrence.inputDigest,
    },
  });

  return { occurrence, entry };
}

it('completes an accepted slot after pause without a second admission or a fresh selection', async () => {
  const f = await enabled();
  const { occurrence, entry } = await queuedSlot(f);
  await f.schedules.updateAutomation(f.userId, f.schedule.id, {
    status: 'paused',
    expectedRevision: 2,
  });
  const [pending] = await new AutomationStore(f.coreDb, f.now).collectScanCandidates(f.now());
  expect(pending).toEqual(occurrence);
  const recovered = await publishOccurrence(f.dependencies, pending!, f.now);
  expect(recovered.outcome?.kind).toBe('accepted');
  expect(f.store.getTurn(f.workspaceId, f.threadId, entry.turnId).agentId).toBe(
    entry.requestedAgentId
  );
  expect(
    f.coreDb.sqlite.prepare('SELECT queue_entry_id FROM scheduler_admission_entries').pluck().all()
  ).toEqual([entry.queueEntryId]);
  expect(await f.schedules.collectScanCandidates(f.now())).toEqual([]);
});

it('holds a mismatched original key and never sends replacement work', async () => {
  const f = await enabled();
  const { occurrence } = await queuedSlot(f);
  await expect(
    publishOccurrence(
      f.dependencies,
      { ...occurrence, generation: occurrence.generation + 1 },
      f.now
    )
  ).rejects.toMatchObject({ code: 'recovery_required' });
  await expect(
    publishOccurrence(f.dependencies, { ...occurrence, inputDigest: 'f'.repeat(64) }, f.now)
  ).rejects.toMatchObject({ code: 'recovery_required' });
  expect(await f.schedules.collectScanCandidates(f.now())).toEqual([occurrence]);
  expect(f.store.listThreadTurns(f.workspaceId, f.threadId)).toEqual([]);
});

it('records the actual enabler separately from the responsible human and requires the original Agent', async () => {
  const f = await fixture();
  const enabler = allocateEntityId('usr');
  await f.schedules.updateAutomation(enabler, f.schedule.id, {
    status: 'active',
    expectedRevision: 1,
    scheduledAt: f.now(),
  });
  const { occurrence, entry } = await queuedSlot(f);
  await f.schedules.settle(occurrence, { kind: 'accepted', at: f.now() });
  expect(scheduledWorkerPrincipal(f.db, entry, entry.requestedAgentId)).toEqual({
    principal: { kind: 'agent', id: entry.requestedAgentId },
    onBehalfOf: enabler,
    responsibleHumanId: f.userId,
  });
  expect(() => scheduledWorkerPrincipal(f.db, entry, 'other')).toThrow();
});

it('refuses the removed permanent receipt class and unsupported occurrence meaning', async () => {
  const f = await enabled();
  expect(() =>
    f.coreDb.sqlite
      .prepare(
        "INSERT INTO idempotency_requests (request_key,command_name,request_id,scope_json,input_hash,response_kind,response_id,created_at,expires_at) VALUES ('old','scheduler.external-trigger.admit','e','{}','h','scheduler_entry','q',?,NULL)"
      )
      .run(f.now())
  ).toThrow(/CHECK/);
  await f.schedules.collectScanCandidates(f.now());
  const graph = exportRecurringPortableHistory(f.db.sqlite, f.workspaceId);
  expect(() =>
    readRecurringPortableHistory({
      ...graph,
      occurrences: [{ ...graph.occurrences[0], requiredFeatures: ['unknown'] }],
    })
  ).toThrow();
});
