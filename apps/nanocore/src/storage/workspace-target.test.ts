import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import {
  auditStorageOperations,
  listServerAuditEvents,
  listWorkspaceAuditEvents,
  prepareAuditEvent,
  recordServerAuditEvent,
  recordWorkspaceAuditEvent,
} from '../audit-events.js';
import { projectOperationError } from '../operation-error.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { coreDbPath, workspaceGenerationPath } from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';
import { workspaceGenerationTarget, workspaceTarget } from './workspace-target.js';

const roots: string[] = [];

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** The database of one generation of a Workspace, as a creation leaves it. */
function createWorkspaceGeneration(dataRoot: string, wsId: string, generation: number): void {
  const path = workspaceGenerationPath(join(dataRoot, 'workspaces', wsId), wsId, generation);
  mkdirSync(dirname(path), { recursive: true });
  const workspace = new Database(path);
  workspace.pragma('journal_mode = WAL');
  workspace.exec(
    readFileSync(
      fileURLToPath(new URL('../../drizzle/workspace/0000_baseline.sql', import.meta.url)),
      'utf8'
    )
  );
  workspace.close();
}

function createCore() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-ws-target-'));
  roots.push(dataRoot);
  const path = coreDbPath(dataRoot);
  mkdirSync(dirname(path), { recursive: true });
  const core = new Database(path);
  applyNativeScopeMigrations(core, 'core');
  core.pragma('foreign_keys = OFF');
  const add = (id: string, state: string, generation: number | null) =>
    core
      .prepare(
        `INSERT INTO workspace_registry
           (workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, revision, created_at, updated_at)
         VALUES (?, 'us_owner', 'active', ?, ?, 1, '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z')`
      )
      .run(id, state, generation);
  return { dataRoot, core, add };
}

it('resolves the current generation and follows a generation switch', async () => {
  const { dataRoot, core, add } = createCore();
  add('ws_a', 'active', 1);
  expect(await workspaceTarget(dataRoot, 'ws_a')).toMatchObject({
    dbKey: 'workspace:ws_a',
    scope: 'workspace',
    generation: 1,
  });
  core.prepare('UPDATE workspace_registry SET active_db_generation = 2').run();
  const next = await workspaceTarget(dataRoot, 'ws_a');
  expect(next.generation).toBe(2);
  expect(next.dbPath).toContain('gen_2');
  core.close();
});

it('refuses unknown and deleted Workspaces alike, and an inactive one as frozen', async () => {
  const { dataRoot, core, add } = createCore();
  add('ws_deleted', 'deleted', null);
  add('ws_archived', 'archived', null);
  core.close();
  for (const id of ['ws_unknown', 'ws_deleted']) {
    await expect(workspaceTarget(dataRoot, id)).rejects.toMatchObject({
      code: 'workspace_access_denied',
      status: 403,
    });
  }
  await expect(workspaceTarget(dataRoot, 'ws_archived')).rejects.toMatchObject({
    code: 'workspace_frozen',
    status: 409,
  });
});

it('keeps an archived Workspace readable and refuses writes on it', async () => {
  const { dataRoot, core, add } = createCore();
  const wsId = allocateEntityId('ws');
  add(wsId, 'active', 1);
  createWorkspaceGeneration(dataRoot, wsId, 1);
  const event = { action: 'probe', outcome: 'succeeded', summary: 'Probe.' } as const;
  const recorded = await recordWorkspaceAuditEvent(dataRoot, { ...event, workspaceId: wsId });
  const activeTarget = await workspaceTarget(dataRoot, wsId);

  core.prepare("UPDATE workspace_registry SET lifecycle_state = 'archived'").run();
  const events = await listWorkspaceAuditEvents(dataRoot, wsId, CORE_CALLER);
  expect(events.map(({ id }) => id)).toEqual([recorded.id]);
  // Even a target resolved before the archive cannot write afterwards.
  const refusal = () =>
    getCoreStorageClient(dataRoot)
      .write(activeTarget, auditStorageOperations.ops.record, {
        dbKey: activeTarget.dbKey,
        event: prepareAuditEvent({ ...event, workspaceId: wsId }),
      })
      .then(
        () => null,
        (error: unknown) => error
      );
  const archived = await refusal();
  expect(archived).toMatchObject({ code: 'precondition', commit: 'not-committed' });
  expect(projectOperationError(archived)).toMatchObject({ code: 'workspace_frozen', status: 409 });
  await expect(
    listWorkspaceAuditEvents(dataRoot, wsId, {
      kind: 'user',
      userId: 'us_stranger',
      isDeploymentAdministrator: false,
    })
  ).rejects.toMatchObject({ code: 'workspace_access_denied' });

  // Core lost its record of the Workspace. That is damage, and no answer calls it an archive.
  core.prepare('DELETE FROM workspace_registry').run();
  core.close();
  const lost = await refusal();
  expect(lost).toMatchObject({ code: 'precondition', commit: 'not-committed' });
  expect(projectOperationError(lost)).toBeUndefined();
});

it('opens no database of a Workspace that is not published yet', async () => {
  // A-STO-56: a creation has no selected generation; a restore still names the one before it.
  const { dataRoot, core, add } = createCore();
  const event = { action: 'probe', outcome: 'succeeded', summary: 'Probe.' } as const;
  for (const selected of [null, 1]) {
    const wsId = allocateEntityId('ws');
    add(wsId, 'restoring', selected);
    createWorkspaceGeneration(dataRoot, wsId, 1);
    for (const access of ['read', 'write'] as const)
      await expect(workspaceTarget(dataRoot, wsId, { access })).rejects.toMatchObject({
        code: 'workspace_frozen',
        status: 409,
      });
    // The place where databases open refuses also a caller who knows the generation.
    const target = workspaceGenerationTarget(dataRoot, wsId, 1);
    const { dbKey } = target;
    const storage = getCoreStorageClient(dataRoot);
    const { list, record } = auditStorageOperations.ops;
    await expect(
      storage.read(target, list, { dbKey, workspaceId: wsId, caller: CORE_CALLER })
    ).rejects.toMatchObject({ code: 'precondition' });
    await expect(
      storage.write(target, record, {
        dbKey,
        event: prepareAuditEvent({ ...event, workspaceId: wsId }),
      })
    ).rejects.toMatchObject({ code: 'precondition', commit: 'not-committed' });
  }
  core.close();
});

it('shows server audit events only to Core and administrators', async () => {
  const { dataRoot, core } = createCore();
  core.close();
  const event = { action: 'probe', outcome: 'succeeded', summary: 'Probe.' } as const;
  const { id } = await recordServerAuditEvent(dataRoot, event);
  expect((await listServerAuditEvents(dataRoot, CORE_CALLER)).map((row) => row.id)).toEqual([id]);
  const user = { kind: 'user', userId: 'us_a' } as const;
  expect(
    (await listServerAuditEvents(dataRoot, { ...user, isDeploymentAdministrator: true })).map(
      (row) => row.id
    )
  ).toEqual([id]);
  await expect(
    listServerAuditEvents(dataRoot, { ...user, isDeploymentAdministrator: false })
  ).rejects.toMatchObject({ code: 'forbidden' });
});
