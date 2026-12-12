import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { openWorkspaceReadDb } from './db.js';
import { isActiveWorkspaceGeneration, workspaceDbPath } from './fs-layout.js';
import { archiveWorkspace, unarchiveWorkspace } from './workspace-lifecycle.js';

it('projects W5 and W6 from Core without rewriting the Workspace product', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'workspace-status-'));
  const coreDb = createTestCoreDb(dataRoot);
  await openAdmittedTestNanoHost(coreDb);
  onTestFinished(() => disposeTestStore(dataRoot, coreDb));
  const store = createTestStore({ dataRoot });
  const userId = ensureLocalUser(coreDb);
  const { id: workspaceId } = await store.createWorkspace('Lifecycle');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
  const owner = { store, coreDb, workspaceId };
  const actor = { kind: 'local', userId } as const;
  const product = () => {
    const db = openWorkspaceReadDb(dataRoot, workspaceId);
    try {
      return JSON.parse(
        db.sqlite
          .prepare('SELECT record_json FROM control_workspaces WHERE id=?')
          .pluck()
          .get(workspaceId) as string
      );
    } finally {
      db.sqlite.close();
    }
  };
  const initial = product();
  const path = workspaceDbPath(dataRoot, workspaceId);
  const selected = () => isActiveWorkspaceGeneration(dataRoot, workspaceId, path);
  expect(isActiveWorkspaceGeneration(dataRoot, workspaceId, `${path}.other`)).toBe(false);
  expect(store.getWorkspace(workspaceId).status).toBe('active');
  expect(selected()).toBe(true);
  await archiveWorkspace(owner, actor, false);
  expect(store.getWorkspace(workspaceId).status).toBe('archived');
  expect(selected()).toBe(false);
  await unarchiveWorkspace(owner, actor);
  expect(store.getWorkspace(workspaceId).status).toBe('active');
  expect(selected()).toBe(true);
  expect(product()).toEqual(initial);
  expect(initial).not.toHaveProperty('status');
});
