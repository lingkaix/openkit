import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId, deriveEntityId } from '@openkit/protocol';
import { expect, it, onTestFinished } from 'vitest';
import { createInMemoryRuntimeConfigSnapshot } from '../config/runtime-config.js';
import { AutomationStore } from '../lib/automation-store.js';
import { projectOperationError } from '../operation-error.js';
import { ProviderRegistry } from '../providers/registry.js';
import { admitExternalTriggerEvent } from '../runtime/external-trigger-service.js';
import { publishOccurrence } from '../runtime/recurring-schedule-service.js';
import type { TurnExecutor } from '../runtime/types.js';
import {
  createSchedulerAdmissionEntry,
  findSchedulerAdmissionForStart,
} from '../scheduler-records.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { openWorkspaceDb } from './db.js';
import {
  exportRecurringPortableHistory,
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

import { getControlStoreWorkerClient } from './control-store-worker-client.js';

async function enabled() {
  const f = await fixture();
  const schedule = await f.schedules.updateAutomation(f.userId, f.schedule.id, {
    status: 'active',
    expectedRevision: 1,
    scheduledAt: f.now(),
  });
  return { ...f, schedule };
}

it('PROBE-1 resubmits the issued slot under its original queue key after pause and resume', async () => {
  const f = await enabled();
  const [r] = await f.schedules.collectScanCandidates(f.now()); // fire committed; Core never called
  expect(r?.outcome).toBeNull();
  expect(findSchedulerAdmissionForStart(f.coreDb, r!)).toBeNull();
  await f.schedules.updateAutomation(f.userId, f.schedule.id, {
    status: 'paused',
    expectedRevision: 2,
  });
  f.advance(120_000);
  await f.schedules.updateAutomation(f.userId, f.schedule.id, {
    status: 'active',
    expectedRevision: 3,
    scheduledAt: new Date(Date.parse(f.now()) + 60_000).toISOString(),
  });
  const pending = await f.schedules.collectScanCandidates(f.now());
  const old = pending.find((p) => p.id === r!.id);
  expect(old?.outcome).toBeNull();
  expect((await f.schedules.listHistory(f.schedule.id)).items).toContainEqual(
    expect.objectContaining({ kind: 'occurrence', turnPublished: false })
  );
  const published = await publishOccurrence(
    {
      ...f.dependencies,
      agentWorkPaused: () =>
        !f.db.sqlite.open ||
        !!f.db.sqlite.prepare("SELECT 1 FROM control_turns WHERE status='Queued'").get(),
    },
    old!,
    f.now
  );
  expect(published.outcome?.kind).toBe('accepted');
  expect(findSchedulerAdmissionForStart(f.coreDb, r!)?.queueEntryId).toBe(r!.queueEntryId);
  expect((await f.schedules.collectScanCandidates(f.now())).map((p) => p.id)).not.toContain(r!.id);
  expect(() =>
    readRecurringPortableHistory(exportRecurringPortableHistory(f.db.sqlite, f.workspaceId), {
      workspaceId: f.workspaceId,
      threadIds: new Set([f.threadId]),
      turns: new Map([[r!.turnId, f.threadId]]),
    })
  ).not.toThrow();
});

it('PROBE-1b a deleted definition cannot withdraw an issued slot', async () => {
  const f = await enabled();
  const [r] = await f.schedules.collectScanCandidates(f.now());
  await f.schedules.deleteAutomation(f.userId, f.schedule.id);
  await f.store.createTurn(
    f.workspaceId,
    f.threadId,
    'Other',
    { kind: 'user', id: f.userId },
    null,
    { status: 'pending', agentId: f.agentSetup.manifest.id, executorKind: 'worker' }
  );
  const result = await publishOccurrence(f.dependencies, r!, f.now);
  expect(result.outcome).toMatchObject({ kind: 'refused', reason: 'thread_busy' });
  expect(await f.schedules.collectScanCandidates(f.now())).toEqual([]);
});

it('PROBE-2 settles an event when the issuing poll has ended', async () => {
  const f = await enabled();
  const poll = (await f.schedules.collectScanCandidates(f.now()))[0]!;
  createSchedulerAdmissionEntry(f.coreDb, {
    workspaceId: f.workspaceId,
    threadId: f.threadId,
    requestId: poll.requestId,
    queueEntryId: poll.queueEntryId,
    turnId: poll.turnId,
    backendId: 'test-backend',
    requestedAgentId: f.agentSetup.manifest.id,
    triggerActor: f.schedule.actor,
    profileRef: null,
    modelId: null,
    inputRef: {
      owner: { kind: 'workspace', workspaceId: f.workspaceId },
      inputId: deriveEntityId('it', ['task-user', poll.turnId]),
      digest: poll.inputDigest,
    },
  });
  await f.schedules.settle(poll, { kind: 'accepted', at: f.now() });
  const event = await f.schedules.event(f.workspaceId, {
    scheduleId: f.schedule.id,
    eventKey: 'mail-1',
    sourceTurnId: poll.turnId,
    queueEntryId: poll.queueEntryId,
    threadId: allocateEntityId('th'),
    prompt: 'Handle once.',
  });
  expect(event.outcome).toBeNull(); // committed; process "crashes" before Core admission
  const [held] = (await f.schedules.collectScanCandidates(f.now())).filter(
    (p) => p.id === event.id
  );
  const refused = await publishOccurrence(f.dependencies, held!, f.now);
  expect(refused.outcome).toMatchObject({ kind: 'refused', reason: 'authority_denied' });
  expect(() => f.store.getThread(f.workspaceId, event.snapshot.threadId)).toThrow();
  // The source poll Turn is not running any more: redelivery of the same key is refused.
  await expect(
    admitExternalTriggerEvent({
      ...f.dependencies,
      source: {
        workspaceId: f.workspaceId,
        threadId: f.threadId,
        turnId: poll.turnId,
        agentSessionId: allocateEntityId('as'),
        packageSnapshotId: 'pkg',
        triggerActor: f.schedule.actor,
      } as never,
      eventKey: 'mail-1',
      input: 'Handle once.',
    })
  ).rejects.toMatchObject({ code: 'external_event_denied' });
  expect(findSchedulerAdmissionForStart(f.coreDb, event)).toBeNull();
  expect(
    (await f.schedules.occurrence(f.workspaceId, { queueEntryId: event.queueEntryId }))?.outcome
  ).toEqual(refused.outcome);
  expect(await f.schedules.collectScanCandidates(f.now())).toEqual([]);
  expect(() =>
    readRecurringPortableHistory(exportRecurringPortableHistory(f.db.sqlite, f.workspaceId), {
      workspaceId: f.workspaceId,
      threadIds: new Set([f.threadId]),
      turns: new Map([[poll.turnId, f.threadId]]),
    })
  ).not.toThrow();
});

it('PROBE-3 rotates past 64 unsettled rows and wraps without skipping the newer fire', async () => {
  const f = await enabled();
  for (let i = 0; i < 64; i++) {
    await f.schedules.collectScanCandidates(f.now());
    f.advance(60_000);
  }
  // Simulate repeated unavailability without settling the earlier page.
  await f.schedules.updateAutomation(f.userId, f.schedule.id, {
    status: 'paused',
    expectedRevision: 2,
  });
  await f.schedules.updateAutomation(f.userId, f.schedule.id, {
    status: 'active',
    expectedRevision: 3,
    scheduledAt: new Date(Date.parse(f.now()) + 60_000).toISOString(),
  });
  f.advance(60_000);
  const withNew = await f.schedules.collectScanCandidates(f.now());
  const fresh = withNew.find((p) => p.definitionRevision === 4)!;
  expect(fresh).toBeDefined(); // new fire committed; its first publish "fails transiently" (not called)
  f.advance(10_000); // next slot not yet due
  const next = await f.schedules.collectScanCandidates(f.now());
  expect(next.length).toBeLessThanOrEqual(64);
  expect(next.map((p) => p.id)).toContain(fresh.id);
  expect(await f.schedules.collectScanCandidates(f.now())).toHaveLength(64);
  expect(
    f.db.sqlite
      .prepare("SELECT count(*) FROM recurring_occurrences WHERE outcome IS NULL AND kind<>'range'")
      .pluck()
      .get()
  ).toBe(65);
});

it('PROBE-4 isolates an unrelated fence on warm and cold lookup', async () => {
  const f = await enabled();
  const other = await f.store.createWorkspace('Other');
  recordWorkspaceOwnerMembership({
    coreDb: f.coreDb,
    workspaceId: other.id,
    ownerUserId: f.userId,
  });
  // sanity: lookup works
  expect((await f.schedules.getAutomation(f.schedule.id)).id).toBe(f.schedule.id);
  const client = getControlStoreWorkerClient();
  await client.closeWorkspaceMutations(f.coreDb.dataRoot, other.id);
  try {
    const cold = new AutomationStore(f.coreDb, f.now);
    await expect(cold.getAutomation(f.schedule.id)).resolves.toMatchObject({ id: f.schedule.id });
    await expect(f.schedules.getAutomation(f.schedule.id)).resolves.toMatchObject({
      id: f.schedule.id,
    });
    await expect(
      f.schedules.updateAutomation(f.userId, f.schedule.id, {
        status: 'paused',
        expectedRevision: 2,
      })
    ).resolves.toMatchObject({ status: 'paused' });
    await expect(f.schedules.listHistory(f.schedule.id)).resolves.toMatchObject({
      items: [{ kind: 'expired-range', record: { scheduleId: f.schedule.id } }],
    });
    const unavailable = await cold
      .getAutomationLineage(allocateEntityId('auto'))
      .catch(projectOperationError);
    expect(unavailable).toMatchObject({ status: 503, code: 'operation_storage_unavailable' });
    await f.schedules.deleteAutomation(f.userId, f.schedule.id);
  } finally {
    client.reopenWorkspaceMutations(f.coreDb.dataRoot, other.id);
  }
});

it('closes the definition and occurrence vocabulary and rejects mismatched slot data', async () => {
  const f = await enabled();
  await f.schedules.collectScanCandidates(f.now());
  expect(() => f.db.sqlite.exec("UPDATE recurring_schedules SET status='running'")).toThrow(
    /CHECK/
  );
  expect(() => f.db.sqlite.exec("UPDATE recurring_occurrences SET kind='other'")).toThrow(/CHECK/);
  f.db.sqlite.exec("UPDATE recurring_occurrences SET kind='event'");
  await expect(f.schedules.collectScanCandidates(f.now())).rejects.toThrow();
});
