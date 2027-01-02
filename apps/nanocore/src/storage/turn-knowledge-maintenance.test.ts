import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { StoredKnowledgeMaintenance } from '../history/retained-work-metadata-v1.js';
import { decodeTurnRow, type StoredTurnColumns } from '../history/turn-record.js';
import { getTurn, getTurnKnowledgeMaintenance, workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, endTurn, recordTurn } from '../history/work-history-writes.js';
import {
  readConversationLearningBatch,
  readMaintenancePriorState,
} from '../knowledge/knowledge-learning-read.js';
import { startPrivateTurn } from '../test-support/running-turn.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { workspaceGenerationPath } from './fs-layout.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

const OWNER = {
  kind: 'user' as const,
  userId: 'usr_00000000-0000-7000-8000-000000000001',
  isDeploymentAdministrator: false,
  closed: EMPTY_CLOSED_THREADS,
};

let fixture: StorageFixture;
let firstTurnId: string;
let maintenanceTurnId: string;

const as = (caller: typeof OWNER | typeof CORE_CALLER) =>
  workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller);

beforeEach(async () => {
  fixture = createStorageFixture([OWNER.userId]);
  firstTurnId = (await startPrivateTurn(as(OWNER), OWNER.userId)).id;
  await endTurn(as(CORE_CALLER), firstTurnId, { outcome: 'completed' });
  maintenanceTurnId = (await startPrivateTurn(as(OWNER), OWNER.userId)).id;
});

afterEach(() => fixture.close());

it('persists Core-private knowledgeMaintenance across storage worker restarts without exposing it on Turn reads', async () => {
  const state: StoredKnowledgeMaintenance = {
    learnedThroughAdmissionOrder: 1,
    deferredRunningTurnIds: [allocateEntityId('tu')],
    skippedTurnIds: [allocateEntityId('tu')],
    toldSourceIds: [allocateEntityId('ks')],
    skippedSourceIds: [allocateEntityId('ks')],
    settledThroughRevision: 'a'.repeat(64),
    pendingTellSourceIds: [allocateEntityId('ks'), allocateEntityId('ks')],
  };

  await recordTurn(as(CORE_CALLER), maintenanceTurnId, { knowledgeMaintenance: state });
  await endTurn(as(CORE_CALLER), maintenanceTurnId, { outcome: 'completed' });

  // Simulate a Core restart by closing every handle and reopening the storage worker against disk.
  fixture.workspace.close();
  fixture.core.close();
  await shutdownCoreStorageClient(fixture.dataRoot);

  const reread = await getTurnKnowledgeMaintenance(as(CORE_CALLER), maintenanceTurnId);
  expect(reread).toEqual(state);

  // Public Turn read strips knowledgeMaintenance so turn.read and workspace.export never leak it.
  const publicTurn = await getTurn(as(OWNER), maintenanceTurnId);
  const serialized = JSON.stringify(publicTurn);
  expect(serialized).not.toContain('knowledgeMaintenance');
  expect(serialized).not.toContain('pendingTellSourceIds');
  expect(serialized).not.toContain('learnedThroughAdmissionOrder');
  expect(serialized).not.toContain(state.pendingTellSourceIds![0]!);

  // Raw SQLite row keeps knowledgeMaintenance and strips it inside decodeTurnRow.
  const sqlite = new Database(
    workspaceGenerationPath(
      join(fixture.dataRoot, 'workspaces', fixture.workspaceId),
      fixture.workspaceId,
      1
    ),
    { readonly: true }
  );
  try {
    const raw = sqlite
      .prepare(
        'SELECT id, thread_id, status, schema_version, revision, record_json, admission_order FROM control_turns WHERE id = ?'
      )
      .get(maintenanceTurnId) as StoredTurnColumns;
    const decoded = decodeTurnRow({ kind: 'workspace', workspaceId: fixture.workspaceId }, raw);
    expect(decoded.stored.knowledgeMaintenance).toEqual(state);
    expect('knowledgeMaintenance' in decoded.turn).toBe(false);
  } finally {
    sqlite.close();
  }
});

it('enforces frontier < admission_order and bounded unique deferred/pending lists', async () => {
  // learnedThroughAdmissionOrder must be strictly below this Turn's own admission_order (2).
  await expect(
    recordTurn(as(CORE_CALLER), maintenanceTurnId, {
      knowledgeMaintenance: { learnedThroughAdmissionOrder: 2 },
    })
  ).rejects.toMatchObject({ code: 'conflict' });

  // Over-bound deferredRunningTurnIds (65), skippedTurnIds (65), and 257-element Source lists are refused.
  await expect(
    recordTurn(as(CORE_CALLER), maintenanceTurnId, {
      knowledgeMaintenance: {
        deferredRunningTurnIds: Array.from({ length: 65 }, () => allocateEntityId('tu')),
      },
    })
  ).rejects.toMatchObject({ code: 'invalid_request' });

  await expect(
    recordTurn(as(CORE_CALLER), maintenanceTurnId, {
      knowledgeMaintenance: {
        pendingTellSourceIds: Array.from({ length: 257 }, () => allocateEntityId('ks')),
      },
    })
  ).rejects.toMatchObject({ code: 'invalid_request' });

  await expect(
    recordTurn(as(CORE_CALLER), maintenanceTurnId, {
      knowledgeMaintenance: {
        skippedTurnIds: Array.from({ length: 65 }, () => allocateEntityId('tu')),
      },
    })
  ).rejects.toMatchObject({ code: 'invalid_request' });

  await expect(
    recordTurn(as(CORE_CALLER), maintenanceTurnId, {
      knowledgeMaintenance: {
        toldSourceIds: Array.from({ length: 257 }, () => allocateEntityId('ks')),
      },
    })
  ).rejects.toMatchObject({ code: 'invalid_request' });

  await expect(
    recordTurn(as(CORE_CALLER), maintenanceTurnId, {
      knowledgeMaintenance: {
        skippedSourceIds: Array.from({ length: 257 }, () => allocateEntityId('ks')),
      },
    })
  ).rejects.toMatchObject({ code: 'invalid_request' });

  // Duplicate IDs are refused in every bounded Turn and Source list.
  const dupTurn = allocateEntityId('tu');
  for (const field of ['deferredRunningTurnIds', 'skippedTurnIds'] as const) {
    await expect(
      recordTurn(as(CORE_CALLER), maintenanceTurnId, {
        knowledgeMaintenance: { [field]: [dupTurn, dupTurn] },
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });
  }
  const dupSource = allocateEntityId('ks');
  for (const field of ['pendingTellSourceIds', 'toldSourceIds', 'skippedSourceIds'] as const) {
    await expect(
      recordTurn(as(CORE_CALLER), maintenanceTurnId, {
        knowledgeMaintenance: { [field]: [dupSource, dupSource] },
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });
  }

  // Corrupt stored frontier >= admission_order fails closed with recovery_required on read.
  fixture.workspace
    .prepare(
      "UPDATE control_turns SET record_json = json_set(record_json, '$.knowledgeMaintenance', json('{\"learnedThroughAdmissionOrder\":99}')) WHERE id = ?"
    )
    .run(maintenanceTurnId);
  fixture.workspace.close();
  fixture.core.close();
  await shutdownCoreStorageClient(fixture.dataRoot);
  await expect(
    getTurnKnowledgeMaintenance(as(CORE_CALLER), maintenanceTurnId)
  ).rejects.toMatchObject({ code: 'recovery_required' });
});

it('ignores knowledgeMaintenance written on Failed or Cancelled Turns when reading prior state', async () => {
  const now = '2026-12-26T00:00:00.000Z';
  const thread = await createThread(as(CORE_CALLER), {
    id: allocateEntityId('th'),
    owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
    entryPath: 'knowledge-manager',
    visibility: 'workspace',
    status: 'active',
    name: 'Knowledge maintenance',
    preview: 'Knowledge maintenance',
    createdAt: now,
    updatedAt: now,
  } as never);
  const mkTurn = async (id: string) =>
    createTurn(as(CORE_CALLER), {
      turn: {
        id,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        threadId: thread.id,
        triggerActor: { kind: 'user', id: OWNER.userId },
        error: null,
        configVersion: null,
        startedAt: now,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Maintain',
      start: true,
    });

  const completedTurn = allocateEntityId('tu');
  await mkTurn(completedTurn);
  await recordTurn(as(CORE_CALLER), completedTurn, {
    knowledgeMaintenance: { learnedThroughAdmissionOrder: 1 },
  });
  await endTurn(as(CORE_CALLER), completedTurn, { outcome: 'completed' });

  const failedTurn = allocateEntityId('tu');
  await mkTurn(failedTurn);
  await recordTurn(as(CORE_CALLER), failedTurn, {
    knowledgeMaintenance: { learnedThroughAdmissionOrder: 2 },
  });
  await endTurn(as(CORE_CALLER), failedTurn, {
    outcome: 'failed',
    error: { code: 'provider_call_failed', message: 'Outage' },
  });

  const cancelledTurn = allocateEntityId('tu');
  await mkTurn(cancelledTurn);
  await recordTurn(as(CORE_CALLER), cancelledTurn, {
    knowledgeMaintenance: { learnedThroughAdmissionOrder: 3 },
  });
  await endTurn(as(CORE_CALLER), cancelledTurn, { outcome: 'cancelled' });

  const currentTurn = allocateEntityId('tu');
  await mkTurn(currentTurn);

  const prior = await readMaintenancePriorState(as(CORE_CALLER), thread.id, currentTurn);
  expect(prior.lastCompleted?.turnId).toBe(completedTurn);
  expect(prior.lastCompleted?.knowledgeMaintenance).toEqual({ learnedThroughAdmissionOrder: 1 });
  expect(prior.recentFailures.map((f) => f.turnId)).toEqual([failedTurn]);
});

it('stops cleanly at 64 skipped poison-pill Turns per run and leaves the rest for the next run', async () => {
  const now = '2026-12-26T00:00:00.000Z';
  const thread = await createThread(as(CORE_CALLER), {
    id: allocateEntityId('th'),
    owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
    entryPath: 'conversation',
    visibility: 'workspace',
    status: 'active',
    name: 'Shared chat',
    preview: 'Shared chat',
    createdAt: now,
    updatedAt: now,
  } as never);
  const poisonIds: string[] = [];
  for (let i = 0; i < 66; i += 1) {
    const turnId = allocateEntityId('tu');
    poisonIds.push(turnId);
    await createTurn(as(CORE_CALLER), {
      turn: {
        id: turnId,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        threadId: thread.id,
        triggerActor: { kind: 'user', id: OWNER.userId },
        error: null,
        configVersion: null,
        startedAt: now,
        completedAt: null,
        durationMs: null,
      },
      preview: `Poison ${i}`,
      start: true,
    });
    await endTurn(as(CORE_CALLER), turnId, { outcome: 'completed' });
  }
  const beforeAdmissionOrder = 164;

  const first = await readConversationLearningBatch(as(OWNER), {
    mode: 'workspace',
    afterAdmissionOrder: 0,
    beforeAdmissionOrder,
    deferredRunningTurnIds: [],
    poisonPillTurnIds: poisonIds,
    singleRetryTurnIds: [],
  });
  expect(first.skippedTurns).toHaveLength(64);
  expect(first.skippedTurns.map((entry) => entry.turnId)).toEqual(poisonIds.slice(0, 64));

  const second = await readConversationLearningBatch(as(OWNER), {
    mode: 'workspace',
    afterAdmissionOrder: first.nextLearnedThroughAdmissionOrder,
    beforeAdmissionOrder,
    deferredRunningTurnIds: first.nextDeferredRunningTurnIds,
    poisonPillTurnIds: poisonIds,
    singleRetryTurnIds: [],
  });
  expect(second.skippedTurns).toHaveLength(2);
  expect(second.skippedTurns.map((entry) => entry.turnId)).toEqual(poisonIds.slice(64));
});

it('leaves older messages unlearned when a restricted conversation is opened after the frontier passed it, and learns new ones', async () => {
  const now = '2026-12-26T00:00:00.000Z';
  const ownerScope = { kind: 'workspace' as const, workspaceId: fixture.workspaceId };
  const thread = await createThread(as(CORE_CALLER), {
    id: allocateEntityId('th'),
    owner: ownerScope,
    entryPath: 'conversation',
    visibility: 'workspace',
    status: 'active',
    name: 'Previously restricted',
    preview: 'Previously restricted',
    createdAt: now,
    updatedAt: now,
  } as never);

  const addMessageTurn = async (text: string): Promise<string> => {
    const turnId = allocateEntityId('tu');
    await createTurn(as(CORE_CALLER), {
      turn: {
        id: turnId,
        owner: ownerScope,
        threadId: thread.id,
        triggerActor: { kind: 'user', id: OWNER.userId },
        error: null,
        configVersion: null,
        startedAt: now,
        completedAt: null,
        durationMs: null,
      },
      preview: text,
      start: true,
    });
    await recordTurn(as(CORE_CALLER), turnId, {
      items: [
        {
          id: allocateEntityId('it'),
          owner: ownerScope,
          threadId: thread.id,
          turnId,
          type: 'user-message',
          ingress: 'api',
          actor: { kind: 'user', id: OWNER.userId },
          text,
          status: 'completed',
          createdAt: now,
          completedAt: now,
        },
      ],
    });
    await endTurn(as(CORE_CALLER), turnId, { outcome: 'completed' });
    return turnId;
  };

  await addMessageTurn('Older message while restricted.');
  const restrictedCaller = {
    ...OWNER,
    closed: { threadIds: [], restrictedThreadIds: [thread.id], workspaceIds: [] },
  };
  const pass1 = await readConversationLearningBatch(
    workspaceHistory(fixture.dataRoot, fixture.workspaceId, restrictedCaller),
    {
      mode: 'workspace',
      afterAdmissionOrder: 0,
      beforeAdmissionOrder: 100,
      deferredRunningTurnIds: [],
      poisonPillTurnIds: [],
      singleRetryTurnIds: [],
    }
  );
  expect(pass1.turns).toEqual([]);
  expect(pass1.nextLearnedThroughAdmissionOrder).toBeGreaterThan(0);

  // Thread is now open to every member; a newer message arrives.
  const newerTurnId = await addMessageTurn('Newer message after opening.');
  const pass2 = await readConversationLearningBatch(as(OWNER), {
    mode: 'workspace',
    afterAdmissionOrder: pass1.nextLearnedThroughAdmissionOrder,
    beforeAdmissionOrder: 100,
    deferredRunningTurnIds: pass1.nextDeferredRunningTurnIds,
    poisonPillTurnIds: [],
    singleRetryTurnIds: [],
  });
  expect(pass2.turns.map((t) => t.turnId)).toEqual([newerTurnId]);
  expect(pass2.turns[0]!.messages[0]!.text).toBe('Newer message after opening.');
});
