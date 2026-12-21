// Contract: docs/core/runtime-model.md and docs/core/storage.md: worker closeout closes every
// runtime-opened readonly Workspace reader once after cleanup persistence failures, holds the
// accepted final with zero completed release steps, and emits a single failed terminal outcome
// if Workspace reader close fails.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createInMemoryRuntimeConfigSnapshot } from '../config/runtime-config.js';
import { listBackendWorkspaceHandles } from '../runtime/workspace-sync-records.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../test-support/local-user.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import {
  createAdmittedModeledWorkerExecutor,
  createAssignedTurn,
  DEFAULT_WORKER_THREAD_ID,
  DEFAULT_WORKER_WORKSPACE_ID,
  FakeWorkerGovernanceBackend,
  observeAcceptedCloseoutFault,
  openTestWorkspaceDb,
  remoteGitInputFixture,
  startWithExecutorAttempt,
} from '../test-support/worker-governance-executor.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import * as readMetadata from './control-store-read-metadata.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import type { WorkspaceDb } from './db.js';
import * as dbModule from './db.js';

describe('worker closeout Workspace reader lifecycle', () => {
  it('closes Workspace readers and resumes the accepted final after cleanup persistence fails', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-cleanup-status-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { recursive: true, force: true });
    });

    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
    });
    const setupDb = openTestWorkspaceDb(coreDb);
    const sqlitePrototype = Object.getPrototypeOf(setupDb.sqlite) as {
      close: typeof setupDb.sqlite.close;
      prepare: typeof setupDb.sqlite.prepare;
    };
    const prepareSpy = vi
      .spyOn(getControlStoreWorkerClient(), 'projectCleanup')
      .mockRejectedValue(new Error('cleanup status persistence failed'));
    // Observe only this runtime owner's handles, excluding independent ledger inspectors.
    const runtimeReaders = new Set<WorkspaceDb['sqlite']>();
    const close = sqlitePrototype.close;
    const closeSpy =
      vi.fn<
        (
          reader: WorkspaceDb['sqlite'],
          outcome: { readonly: boolean; queryOnly: unknown; wasOpen: boolean; openAfter: boolean }
        ) => void
      >();
    const closeObserver = vi.spyOn(sqlitePrototype, 'close').mockImplementation(function (
      this: WorkspaceDb['sqlite']
    ) {
      if (!runtimeReaders.has(this)) return close.call(this);
      const readonly = this.readonly;
      const wasOpen = this.open;
      let queryOnly: unknown = null;
      if (wasOpen) {
        try {
          queryOnly = this.pragma('query_only', { simple: true });
        } catch (error) {
          queryOnly = { observationError: error instanceof Error ? error.name : 'unknown' };
        }
      }
      try {
        return close.call(this);
      } finally {
        closeSpy(this, { readonly, queryOnly, wasOpen, openAfter: this.open });
      }
    });
    setupDb.sqlite.close();
    closeSpy.mockClear();

    const turn = await createAssignedTurn(
      store,
      DEFAULT_WORKER_WORKSPACE_ID,
      DEFAULT_WORKER_THREAD_ID,
      'Fail cleanup status persistence'
    );
    const gitInput = remoteGitInputFixture();
    const backend = new FakeWorkerGovernanceBackend();
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        now: () => new Date().toISOString(),
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => testEntityId('launch', 'as_cleanup_status_1'),
        environmentBackend: { kind: 'openshell' },
        readRuntimeConfig: () =>
          createInMemoryRuntimeConfigSnapshot({
            dataRoot: null,
            agentManifests: [createTestAgentSetup().manifest],
            workspaceDataSourceCatalogs: [
              {
                workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
                path: 'data-sources.jsonc',
                catalog: gitInput.workspaceDataSourceCatalog,
              },
            ],
          }),
      },
      true,
      'owner'
    );
    const closeout = observeAcceptedCloseoutFault(coreDb, store, turn.id, backend, executor);

    let storeReadDepth = 0;
    const openReleaseRead = readMetadata.openWorkspaceReleaseReadDb;
    const releaseReadObserver = vi
      .spyOn(readMetadata, 'openWorkspaceReleaseReadDb')
      .mockImplementation((root, workspaceId) => {
        storeReadDepth += 1;
        try {
          return openReleaseRead(root, workspaceId);
        } finally {
          storeReadDepth -= 1;
        }
      });
    const openAdmitted = dbModule.openAdmittedWorkspaceReadDb;
    const openedReader = vi
      .spyOn(dbModule, 'openAdmittedWorkspaceReadDb')
      .mockImplementation((root, workspaceId) => {
        const db = openAdmitted(root, workspaceId);
        if (root === dataRoot && storeReadDepth === 0) {
          expect(db.sqlite.readonly).toBe(true);
          expect(db.sqlite.pragma('query_only', { simple: true })).toBe(1);
          runtimeReaders.add(db.sqlite);
        }
        return db;
      });

    try {
      await expect(
        startWithExecutorAttempt(
          coreDb,
          executor,
          store,
          turn,
          testEntityId('launch', 'as_cleanup_status_1'),
          new Date().toISOString(),
          'Fail cleanup status persistence',
          {
            agentSetup: createTestAgentSetup(),
            requestId: '00000000-0000-4000-8000-000000000207',
            triggerActor: turn.triggerActor,
            ...remoteGitInputFixture(),
          }
        )
      ).rejects.toThrow('cleanup status persistence failed');

      expect(backend.calls.filter((call) => call === 'cleanupSession')).toHaveLength(1);
      expect(store.getTurnById(turn.id)).toMatchObject({ status: 'running' });
      // Every actual runtime-owned physical reader must close once, regardless of stage count.
      expect(runtimeReaders.size).toBeGreaterThan(0);
      expect(closeSpy.mock.calls).toHaveLength(runtimeReaders.size);
      expect(closeSpy.mock.calls.every(([reader]) => runtimeReaders.has(reader))).toBe(true);
      for (const reader of runtimeReaders) {
        const attempts = closeSpy.mock.calls.filter(([actual]) => actual === reader);
        expect(attempts).toHaveLength(1);
        expect(attempts[0]![1]).toEqual({
          readonly: true,
          queryOnly: 1,
          wasOpen: true,
          openAfter: false,
        });
        expect(reader.open).toBe(false);
      }
      const workspaceDb = openTestWorkspaceDb(coreDb);
      try {
        expect(listBackendWorkspaceHandles(workspaceDb, DEFAULT_WORKER_WORKSPACE_ID)).toEqual([
          expect.objectContaining({
            cleanupStatus: 'pending',
            workerSessionId: testEntityId('sbxi', testEntityId('launch', 'as_cleanup_status_1')),
          }),
        ]);
      } finally {
        workspaceDb.sqlite.close();
      }
      await closeout.expectHeld();
    } finally {
      openedReader.mockRestore();
      releaseReadObserver.mockRestore();
      closeObserver.mockRestore();
      prepareSpy.mockRestore();
    }

    await closeout.retryAndReplay();
  });

  it('does not emit completed before failed when workspace storage close fails', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-close-fail-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { recursive: true, force: true });
    });

    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
    });
    const setupDb = openTestWorkspaceDb(coreDb);
    const sqlitePrototype = Object.getPrototypeOf(setupDb.sqlite) as {
      close: typeof setupDb.sqlite.close;
    };
    setupDb.sqlite.close();
    const turn = await createAssignedTurn(
      store,
      DEFAULT_WORKER_WORKSPACE_ID,
      DEFAULT_WORKER_THREAD_ID,
      'Fail workspace storage close'
    );
    const close = sqlitePrototype.close;
    const runtimeReaders = new Set<WorkspaceDb['sqlite']>();
    let injected = false;
    const closeSpy = vi.spyOn(sqlitePrototype, 'close').mockImplementation(function (
      this: WorkspaceDb['sqlite']
    ) {
      if (!injected && runtimeReaders.has(this)) {
        injected = true;
        throw new Error('workspace storage close failed');
      }
      return close.call(this);
    });
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        now: () => new Date().toISOString(),
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        backend: new FakeWorkerGovernanceBackend(),
        coreDb,
        createLaunchId: () => testEntityId('launch', 'as_workspace_close_fail_1'),
        environmentBackend: { kind: 'openshell' },
      },
      true
    );

    let storeReadDepth = 0;
    const openReleaseRead = readMetadata.openWorkspaceReleaseReadDb;
    const releaseReadObserver = vi
      .spyOn(readMetadata, 'openWorkspaceReleaseReadDb')
      .mockImplementation((root, workspaceId) => {
        storeReadDepth += 1;
        try {
          return openReleaseRead(root, workspaceId);
        } finally {
          storeReadDepth -= 1;
        }
      });
    const openAdmitted = dbModule.openAdmittedWorkspaceReadDb;
    const openedReader = vi
      .spyOn(dbModule, 'openAdmittedWorkspaceReadDb')
      .mockImplementation((root, workspaceId) => {
        const db = openAdmitted(root, workspaceId);
        if (root === dataRoot && storeReadDepth === 0) {
          expect(db.sqlite.readonly).toBe(true);
          expect(db.sqlite.pragma('query_only', { simple: true })).toBe(1);
          runtimeReaders.add(db.sqlite);
        }
        return db;
      });

    try {
      await expect(
        startWithExecutorAttempt(
          coreDb,
          executor,
          store,
          turn,
          testEntityId('launch', 'as_workspace_close_fail_1'),
          new Date().toISOString(),
          'Fail workspace storage close',
          {
            agentSetup: createTestAgentSetup(),
            requestId: '00000000-0000-4000-8000-000000000210',
            triggerActor: turn.triggerActor,
            workspaceRoots: [],
          }
        )
      ).rejects.toThrow('workspace storage close failed');

      expect(store.getTurnById(turn.id)).toMatchObject({ status: 'failed' });
      expect(
        store.getTurnEvents(turn.id).filter((event) => event.event === 'turn.completed')
      ).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({ stopReason: 'error' }),
        }),
      ]);
    } finally {
      openedReader.mockRestore();
      releaseReadObserver.mockRestore();
      closeSpy.mockRestore();
      for (const reader of runtimeReaders) if (reader.open) reader.close();
    }
  });
});
