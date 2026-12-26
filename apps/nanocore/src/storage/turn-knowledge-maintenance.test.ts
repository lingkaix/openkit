import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { getTurn, getTurnKnowledgeMaintenance, workspaceHistory } from '../runtime/work-history.js';
import { endTurn, recordTurn } from '../runtime/work-history-writes.js';
import { startPrivateTurn } from '../test-support/running-turn.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { workspaceGenerationPath } from './fs-layout.js';
import {
  MAX_DEFERRED_RUNNING_TURNS,
  MAX_PENDING_TELL_SOURCES,
  MAX_SKIPPED_SOURCES_PER_RUN,
  MAX_SKIPPED_TURNS_PER_RUN,
  MAX_TOLD_SOURCES_PER_RUN,
  type StoredKnowledgeMaintenance,
} from './retained-work-metadata-v1.js';
import { CORE_CALLER } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { decodeTurnRow, type StoredTurnColumns } from './turn-record.js';

const OWNER = {
  kind: 'user' as const,
  userId: 'usr_00000000-0000-7000-8000-000000000001',
  isDeploymentAdministrator: false,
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

  // Over-bound deferredRunningTurnIds (65) and pendingTellSourceIds (257) are refused.
  await expect(
    recordTurn(as(CORE_CALLER), maintenanceTurnId, {
      knowledgeMaintenance: {
        deferredRunningTurnIds: Array.from({ length: MAX_DEFERRED_RUNNING_TURNS + 1 }, () =>
          allocateEntityId('tu')
        ),
      },
    })
  ).rejects.toMatchObject({ code: 'invalid_request' });

  await expect(
    recordTurn(as(CORE_CALLER), maintenanceTurnId, {
      knowledgeMaintenance: {
        pendingTellSourceIds: Array.from({ length: MAX_PENDING_TELL_SOURCES + 1 }, () =>
          allocateEntityId('ks')
        ),
      },
    })
  ).rejects.toMatchObject({ code: 'invalid_request' });

  await expect(
    recordTurn(as(CORE_CALLER), maintenanceTurnId, {
      knowledgeMaintenance: {
        skippedTurnIds: Array.from({ length: MAX_SKIPPED_TURNS_PER_RUN + 1 }, () =>
          allocateEntityId('tu')
        ),
      },
    })
  ).rejects.toMatchObject({ code: 'invalid_request' });

  await expect(
    recordTurn(as(CORE_CALLER), maintenanceTurnId, {
      knowledgeMaintenance: {
        toldSourceIds: Array.from({ length: MAX_TOLD_SOURCES_PER_RUN + 1 }, () =>
          allocateEntityId('ks')
        ),
      },
    })
  ).rejects.toMatchObject({ code: 'invalid_request' });

  await expect(
    recordTurn(as(CORE_CALLER), maintenanceTurnId, {
      knowledgeMaintenance: {
        skippedSourceIds: Array.from({ length: MAX_SKIPPED_SOURCES_PER_RUN + 1 }, () =>
          allocateEntityId('ks')
        ),
      },
    })
  ).rejects.toMatchObject({ code: 'invalid_request' });

  // Duplicate IDs are refused.
  const dupSource = allocateEntityId('ks');
  await expect(
    recordTurn(as(CORE_CALLER), maintenanceTurnId, {
      knowledgeMaintenance: { pendingTellSourceIds: [dupSource, dupSource] },
    })
  ).rejects.toMatchObject({ code: 'invalid_request' });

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
