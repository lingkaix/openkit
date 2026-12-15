import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { expect, it } from 'vitest';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { openCoreDb, readWorkspaceLifecycle } from './db.js';
import { applyMigrations } from './migrate.js';
import type { ControlWorkspaceDeletionInput } from './workspace-deletion-codecs.js';
import { nativeProductScope } from './workspace-file-records.js';

it.each(['begin', 'complete'] as const)(
  'the native deletion %s operation refuses an Active Workspace',
  async (stage) => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'workspace-deletion-archived-only-'));
    const coreDb = openCoreDb(dataRoot);
    try {
      applyMigrations(coreDb);
      const userId = ensureLocalUser(coreDb);
      const workspaceId = allocateEntityId('ws');
      recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });

      const selected = readWorkspaceLifecycle(coreDb.sqlite, workspaceId)!;
      expect(selected).toMatchObject({ state: 'active', generation: 1 });
      const request = {
        confirmation: `permanently-delete-workspace:${workspaceId}:${selected.revision}`,
        expectedRegistryRevision: selected.revision,
        requestId: randomUUID(),
      };
      // Model an original begin that was committed while the Workspace was still Active.
      if (stage === 'complete') {
        coreDb.sqlite
          .prepare(
            "UPDATE workspace_registry SET status = 'deleting', revision = revision + 1 WHERE workspace_id = ?"
          )
          .run(workspaceId);
      }
      const fixture = {
        workspaceId,
        originalOwnerUserId: userId,
        actor: { kind: 'local' as const, userId },
      };
      const input: ControlWorkspaceDeletionInput =
        stage === 'begin'
          ? { ...fixture, stage, expectedRegistryRevision: selected.revision }
          : {
              ...fixture,
              stage,
              expectedRegistryRevision: selected.revision + 1,
              initiatingUserId: userId,
              request,
            };
      const read = () =>
        coreDb.sqlite
          .prepare(
            'SELECT status, lifecycle_state, revision FROM workspace_registry WHERE workspace_id = ?'
          )
          .get(workspaceId);
      const before = read();
      expect(before).toEqual({
        status: stage === 'begin' ? 'active' : 'deleting',
        lifecycle_state: 'active',
        revision: input.expectedRegistryRevision,
      });

      const client = getControlStoreWorkerClient();
      const core = nativeProductScope(dataRoot, { kind: 'server' });
      const database = `core:${core.path}`;
      await client.open({
        database,
        path: core.path,
        dataRoot,
        create: false,
        initialize: 'core',
        productOwner: core.owner,
        contentMount: core.contentMount,
      });
      const freeze = await client.tryFreezeWorkspace(dataRoot, workspaceId, () => []);
      if (freeze.status !== 'frozen') throw new Error('Expected a Workspace freeze.');
      try {
        await expect(client.workspaceDeletion(database, input, freeze)).rejects.toMatchObject({
          commit: 'not-committed',
        });
        expect(read()).toEqual(before);
      } finally {
        freeze.release();
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  }
);
