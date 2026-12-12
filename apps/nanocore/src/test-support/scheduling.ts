import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveEntityId } from '@openkit/protocol';
import { onTestFinished } from 'vitest';
import { createInMemoryRuntimeConfigSnapshot } from '../config/runtime-config.js';
import { AutomationStore } from '../lib/automation-store.js';
import { ProviderRegistry } from '../providers/registry.js';
import { publishOccurrence } from '../runtime/recurring-schedule-service.js';
import type { TurnExecutor } from '../runtime/types.js';
import {
  createSchedulerAdmissionEntry,
  findSchedulerAdmissionForStart,
} from '../scheduler-records.js';
import { openWorkspaceDb } from '../storage/db.js';
import { createTestAgentSetup, createTestGatewayConfig } from './agent-environment.js';
import { ensureLocalUser } from './local-user.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from './store.js';
import { recordWorkspaceOwnerMembership } from './workspace-membership.js';

type Publication = Parameters<typeof publishOccurrence>[0];

export function scheduleDependencies(
  schedules: Publication['schedules'],
  store: Publication['store'],
  agentId = 'agent_codex_host'
) {
  const { manifest } = createTestAgentSetup({ agentId });
  return {
    schedules,
    store,
    workerPlacement: 'local' as const,
    providerCredentialResolver: () => null,
    turnExecutor: { executionBackend: { id: 'private-backend' } } as TurnExecutor,
    snapshot: createInMemoryRuntimeConfigSnapshot({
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
    }),
  };
}

/** Use ordinary Turn admission and stop before dispatch to the backend. */
export async function queueTestOccurrence(
  schedules: Publication['schedules'],
  store: Publication['store'],
  occurrence: Parameters<typeof publishOccurrence>[1]
) {
  const db = schedules.coreDb;
  const result = await publishOccurrence(
    {
      ...scheduleDependencies(schedules, store, occurrence.snapshot.agentId ?? undefined),
      agentWorkPaused: () => !db.sqlite.open || !!findSchedulerAdmissionForStart(db, occurrence),
    },
    occurrence,
    () => occurrence.createdAt
  );
  if (result.outcome?.kind !== 'accepted')
    throw new Error(`Scheduled Turn was not accepted: ${result.outcome?.reason}`);
  const entry = findSchedulerAdmissionForStart(db, occurrence);
  if (!entry || entry.turnId !== occurrence.turnId || entry.status !== 'queued')
    throw new Error('Missing original queued admission');
  return entry;
}

/** One actual Workspace generation, a member, a target Thread and a deterministic scanner clock. */
export async function createScheduleFixture() {
  const root = mkdtempSync(join(tmpdir(), 'workspace-schedule-'));
  const coreDb = createTestCoreDb(root);
  const store = createTestStore({ dataRoot: root });
  const userId = ensureLocalUser(coreDb);
  const { id: workspaceId } = await store.createWorkspace('Schedule');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
  const { id: threadId } = await store.createThread(workspaceId, 'Scheduled target');
  const db = openWorkspaceDb(root, workspaceId);
  onTestFinished(() => disposeTestStore(root, db, coreDb));
  let instant = '2026-10-16T00:00:00.000Z';
  const now = () => instant;
  const schedules = new AutomationStore(coreDb, now);
  const definition = {
    workspaceId,
    threadId,
    name: 'Scheduled task',
    prompt: 'Inspect status',
    agentId: 'agent_codex_host',
    intervalSeconds: 60,
  };
  const enable = async (overrides: Partial<typeof definition> = {}) => {
    const record = await schedules.createAutomation(userId, { ...definition, ...overrides });
    return schedules.updateAutomation(userId, record.id, {
      expectedRevision: 1,
      status: 'active',
      scheduledAt: now(),
    });
  };
  return {
    root,
    coreDb,
    store,
    db,
    userId,
    workspaceId,
    threadId,
    now,
    schedules,
    definition,
    enable,
    setTime: (value: string) => {
      instant = value;
    },
  };
}

/** Exercise dispatch or replay from a historical event without claiming a live poll Worker. */
export async function queueHistoricalEvent(
  schedules: AutomationStore,
  store: Publication['store'],
  slot: Parameters<typeof publishOccurrence>[1],
  eventKey: string,
  prompt: string,
  backendId: string
) {
  const { workspaceId, scheduleId } = slot;
  const source = await queueTestOccurrence(schedules, store, slot);
  const thread = await store.createThread(
    workspaceId,
    'Isolated event case',
    undefined,
    'conversation',
    {
      visibility: 'workspace',
      threadSource: 'worker',
      parentThreadId: source.threadId,
    }
  );
  const input = {
    scheduleId,
    sourceTurnId: source.turnId,
    queueEntryId: source.queueEntryId,
    threadId: thread.id,
    eventKey,
    prompt,
  };
  const r = await schedules.event(workspaceId, input);
  const entry = createSchedulerAdmissionEntry(schedules.coreDb, {
    backendId,
    workspaceId,
    threadId: thread.id,
    turnId: r.turnId,
    requestId: r.requestId,
    queueEntryId: r.queueEntryId,
    requestedAgentId: source.requestedAgentId,
    triggerActor: r.snapshot.actor,
    profileRef: r.snapshot.profileId ?? null,
    modelId: r.snapshot.modelId ?? null,
    workerStorageChoice: { kind: 'fresh', goalId: null, taskId: null },
    inputRef: {
      owner: { kind: 'workspace', workspaceId },
      inputId: deriveEntityId('it', ['task-user', r.turnId]),
      digest: r.inputDigest,
    },
  });
  const record = await publishOccurrence(
    scheduleDependencies(schedules, store),
    r,
    () => r.createdAt
  );
  if (record.outcome?.kind !== 'accepted')
    throw new Error('Expected recovery of the original event queue.');
  const turn = store.getTurnById(entry.turnId);
  return { source, thread, entry, turn, record, input };
}
