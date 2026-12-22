// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createGate, getGate } from './runtime/gate.js';
import { goalOperations } from './runtime/goal-commands.js';
import { getTurn, listTurnItems, workspaceHistory } from './runtime/work-history.js';
import {
  cancelTurn,
  createThread,
  createTurn,
  endTurn,
  recordTurn,
} from './runtime/work-history-writes.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './storage/core-write-entry.js';
import { openCoreDb } from './storage/db.js';
import { ensureLayout, workspaceGenerationPath } from './storage/fs-layout.js';
import { applyScopedMigrations } from './storage/migrate.js';
import { CORE_CALLER } from './storage/storage-caller.js';
import { workspaceTarget } from './storage/workspace-target.js';
import { archiveWorkspaceOffMain } from './workspace-lifecycle-service.js';
import { createWorkspaceOffMain } from './workspace-provisioning.js';
import {
  captureWorkspaceBackupOffMain,
  restoreWorkspaceBackupOffMain,
} from './workspace-snapshot-service.js';

let dataRoot: string;
let workspaceId: string;
const caller = {
  kind: 'user' as const,
  userId: 'usr_00000000-0000-7000-8000-000000000001',
  isDeploymentAdministrator: true,
};
const actor = { kind: 'session' as const, userId: caller.userId };
const history = () => workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
beforeEach(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), 'openkit-archive-'));
  ensureLayout(dataRoot);
  const db = openCoreDb(dataRoot);
  try {
    applyScopedMigrations({ scope: 'core', sqlite: db.sqlite, dataRoot });
    db.sqlite
      .prepare(
        `INSERT INTO users (id,display_name,email,email_verified,kind,status,created_at,updated_at) VALUES (?, 'Owner','owner@example.invalid',1,'human','active',1734825600000,1734825600000)`
      )
      .run(caller.userId);
  } finally {
    db.sqlite.close();
  }
  workspaceId = (
    await createWorkspaceOffMain(dataRoot, {
      name: 'Archive test',
      requestId: randomUUID(),
      caller,
    })
  ).id;
});
afterEach(async () => {
  await shutdownAllCoreStorageClients();
  if (dataRoot) rmSync(dataRoot, { recursive: true, force: true });
});
async function run() {
  const owner = { kind: 'workspace' as const, workspaceId };
  const threadId = allocateEntityId('th');
  const now = new Date().toISOString();
  const scope = history();
  await createThread(scope, {
    id: threadId,
    owner,
    preview: 'Work',
    name: 'Notes',
    visibility: 'workspace',
    entryPath: 'conversation',
    status: 'active',
    createdAt: now,
    updatedAt: now,
  });
  return createTurn(scope, {
    turn: {
      id: allocateEntityId('tu'),
      threadId,
      owner,
      triggerActor: { kind: 'user', id: caller.userId },
      agentId: 'writer',
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Work',
    start: true,
  });
}
async function capture() {
  const backupId = allocateEntityId('wsbak');
  await captureWorkspaceBackupOffMain(dataRoot, {
    caller,
    workspaceId,
    backupId,
    purpose: 'backup',
  });
  return backupId;
}
const restore = (backupId: string) =>
  restoreWorkspaceBackupOffMain(dataRoot, {
    workspaceId,
    caller,
    backupId,
    requestId: randomUUID(),
    acknowledgeLostSafety: true,
  });
const archive = () =>
  archiveWorkspaceOffMain(dataRoot, { workspaceId, caller, requestId: randomUUID() });
function states(generation: number) {
  const path = workspaceGenerationPath(
    join(dataRoot, 'workspaces', workspaceId),
    workspaceId,
    generation
  );
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    return db
      .prepare(
        `SELECT json_extract(j.value,'$.state') AS state,json_extract(j.value,'$.active_turn_id') AS slot FROM control_threads t,json_each(t.agent_scopes_json) j`
      )
      .all();
  } finally {
    db.close();
  }
}
const stopped = [{ state: 'Stopped', slot: null }];

it.each(['Running', 'idle'])(
  'W1 interrupts captured work and stops the %s Agent before selecting the restored generation',
  async (state) => {
    const turn = await run();
    if (state === 'idle') await endTurn(history(), turn.id, { outcome: 'completed' });
    const backup = await capture();
    if (state === 'Running') await endTurn(history(), turn.id, { outcome: 'completed' });
    await archive();
    await restore(backup);
    expect((await getTurn(history(), turn.id)).status).toBe(
      state === 'Running' ? 'failed' : 'completed'
    );
    expect(states(2)).toEqual(stopped);
  }
);

it('W5 cannot publish an idle Active Agent in an Archived Workspace', async () => {
  const turn = await run();
  await endTurn(history(), turn.id, { outcome: 'completed' });
  expect((await archive()).state).toBe('archived');
  expect(states(1)).toEqual(stopped);
});

it('W4 stops a running Agent through History before W5 closes its Workspace', async () => {
  const turn = await run();
  expect((await archive()).state).toBe('archived');
  expect((await getTurn(history(), turn.id)).status).toBe('cancelled');
  expect(states(1)).toEqual(stopped);
});

it('W4 drains a blocked Goal and its Coordinator without assuming that a missing state means terminal', async () => {
  const client = getCoreStorageClient(dataRoot);
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
  const {
    value: { goal },
  } = await client.write(target, goalOperations.ops['goal.create'], {
    workspaceId,
    requestId: randomUUID(),
    caller,
    actor,
    operation: 'goal.create',
    intent: 'Review expenses',
  });
  const backup = await capture();
  expect((await archive()).state).toBe('archived');
  const current = await client.read(
    await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
    goalOperations.ops.read,
    { workspaceId, threadId: goal!.threadId, caller }
  );
  expect(current.goal?.disposition?.kind).toBe('cancelled');
  expect(states(1)).toEqual(stopped);
  await restore(backup);
  const restored = await client.read(
    await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
    goalOperations.ops.read,
    { workspaceId, threadId: goal!.threadId, caller }
  );
  expect(restored.goal?.disposition).toMatchObject({
    kind: 'failed',
    reason: 'restored_from_snapshot',
    actorId: caller.userId,
  });
  expect(states(2)).toEqual(stopped);
});

it('W1/T13 preserves the earlier interruption and seals an unconfirmed call as unknown', async () => {
  const { id: turnId, threadId } = await run();
  const wsOwner = { kind: 'workspace' as const, workspaceId };
  await recordTurn(history(), turnId, {
    items: [
      {
        id: allocateEntityId('it'),
        owner: wsOwner,
        threadId,
        turnId,
        createdAt: new Date().toISOString(),
        completedAt: null,
        type: 'tool-call',
        status: 'in_progress',
        tool: 'publish',
        server: null,
        arguments: {},
        result: null,
        error: null,
        durationMs: null,
      },
    ],
  });
  await cancelTurn(history(), turnId, { outcome: 'interrupted' });
  const backup = await capture();
  await endTurn(history(), turnId, { outcome: 'completed' });
  await archive();
  await restore(backup);
  expect((await getTurn(history(), turnId)).status).toBe('interrupted');
  expect(await listTurnItems(history(), turnId)).toContainEqual(
    expect.objectContaining({ status: 'failed', error: expect.stringContaining('unknown') })
  );
  expect(states(2)).toEqual(stopped);
});

it('W4 and W1 both deny a pending approval and retain distinct reasons', async () => {
  const { id: turnId, threadId } = await run();
  const db = new Database(
    workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1),
    { readonly: true, fileMustExist: true }
  );
  const revision = Number(
    db.prepare('SELECT revision FROM control_turns WHERE id=?').pluck().get(turnId)
  );
  db.close();
  const requestId = allocateEntityId('ar');
  const policyVersionId = 'pol_v1';
  await createGate(dataRoot, await workspaceTarget(dataRoot, workspaceId, { access: 'write' }), {
    requestId,
    workspaceId,
    threadId,
    raisingTurnId: turnId,
    requestItemId: allocateEntityId('it'),
    kind: 'approval',
    requesterKind: 'worker',
    responsibleUserId: caller.userId,
    expectedGeneration: 1,
    expectedTurnRevision: revision,
    policyVersionId,
    approval: { kind: 'permission', title: 'Publish?', description: 'Publish the page.' },
  });
  const inspect = async () =>
    getGate(dataRoot, await workspaceTarget(dataRoot, workspaceId, { access: 'read' }), requestId, {
      actorId: caller.userId,
      actorAuthority: { policyVersionId, isDeploymentAdministrator: true, policyPermits: true },
    });
  const backup = await capture();
  await archive();
  expect(await inspect()).toMatchObject({
    resolution: 'denied',
    invalidatingEvent: 'workspace-archived',
  });
  await restore(backup);
  expect(await inspect()).toMatchObject({
    resolution: 'denied',
    invalidatingEvent: 'workspace-restored',
  });
  expect(await getTurn(history(), turnId)).toMatchObject({
    status: 'failed',
    error: { code: 'restored_from_snapshot' },
  });
});
