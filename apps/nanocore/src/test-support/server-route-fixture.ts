// Server route tests share a prepared data root, Demo Workspace Store and route App.

import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect } from 'vitest';
import type { CreateAppOptions, createApp as createNanoCoreApp } from '../app.js';
import type { KnowledgeNotebook } from '../knowledge/notebook.js';
import { FsStore, type FsStoreOptions } from '../lib/store.js';
import { ProviderRegistry } from '../providers/registry.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import type { recordWorkspaceSyncReview } from '../storage/workspace-stage-review-records.js';
import { getWorkspaceRegistryLifecycleFact } from '../workspace-sharing.js';
import { createTestAgentSetup } from './agent-environment.js';
import { createAppWithWorkspaceAuthority, createApp as createDeterministicTestApp } from './app.js';
import { confirmContextDefaultsForApp } from './context-defaults.js';
import { createDemoWorkspaceForUser } from './demo-store.js';
import { knowledgeOperationRequest } from './knowledge-operation.js';
import { serializeKnowledgePageFixture } from './knowledge-page.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID } from './local-user.js';
import { notebookImportFixture } from './notebook-import.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestWorkspaceDb,
  initializeTestCore,
} from './store.js';
import { recordWorkspaceOwnerMembership } from './workspace-membership.js';
import { readTestWorkspaceNotebookSelection } from './workspace-notebook.js';

const fixtureDatabases: CoreDb[] = [];
/** Prepared Quick Chat and Demo Workspace bytes copied by ordinary server fixtures. */
let serverFixtureBaseRoot: string | undefined;
/** Prepared Core bytes without a published Workspace, copied when a test owns Demo publication. */
let serverFixtureCoreRoot: string | undefined;
const preparedFixtureRoots = new Set<string>();

/** Registers the prepared data-root bases and the per-test cleanup for the calling test file. */
export function useServerRouteFixtures(): void {
  afterEach(async () => {
    await shutdownControlStoreWorkerClient();
    for (const coreDb of fixtureDatabases.splice(0)) {
      closeTestCoreDb(coreDb);
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    }
  });

  beforeAll(async () => {
    const base = createTestCoreDb(mkdtempSync(join(tmpdir(), 'openkit-server-fixture-base-')));
    serverFixtureBaseRoot = base.dataRoot;
    try {
      ensureLocalUser(base);
      const store = new FsStore({ dataRoot: base.dataRoot });
      await store.ensureQuickChatWorkspace(LOCAL_USER_ID);
      await seedDemoWorkspace(store, LOCAL_USER_ID);
    } finally {
      closeTestCoreDb(base);
      await shutdownControlStoreWorkerClient();
    }

    const core = createTestCoreDb(mkdtempSync(join(tmpdir(), 'openkit-server-core-base-')));
    serverFixtureCoreRoot = core.dataRoot;
    try {
      ensureLocalUser(core);
    } finally {
      closeTestCoreDb(core);
      await shutdownControlStoreWorkerClient();
    }
  });

  afterAll(() => {
    if (serverFixtureBaseRoot) rmSync(serverFixtureBaseRoot, { recursive: true, force: true });
    if (serverFixtureCoreRoot) rmSync(serverFixtureCoreRoot, { recursive: true, force: true });
  });
}

/**
 * Computes the canonical S16 digest for exact UTF-8 Artifact content.
 *
 * @param content Exact Artifact body.
 * @returns Lowercase SHA-256 digest with the required prefix.
 */
export function artifactDigest(content: string): string {
  return `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}`;
}

/**
 * Opens a migrated Core database for turn-start repository tests.
 *
 * @param membership Whether to record membership, use the prepared Demo, or defer it until an import.
 * @returns Migrated Core database handles backed by a temporary data root.
 */
export function createCoreDb(membership: boolean | 'defer' = true): CoreDb {
  const baseRoot = membership === false ? serverFixtureBaseRoot : serverFixtureCoreRoot;
  if (!baseRoot) throw new Error('Server fixture base is not prepared.');
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-turn-repository-db-'));
  cpSync(baseRoot, dataRoot, { recursive: true });
  if (membership === false) preparedFixtureRoots.add(dataRoot);
  const coreDb = createTestCoreDb(dataRoot);
  fixtureDatabases.push(coreDb);

  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  if (membership === true)
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
  return coreDb;
}

/**
 * Opens a migrated workspace database for server route tests.
 *
 * @param coreDb Core database whose data root owns the workspace database.
 * @param workspaceId Workspace id to open.
 * @returns Migrated workspace database handle.
 */
export function openTestWorkspaceDb(coreDb: CoreDb, workspaceId: string): WorkspaceDb {
  const workspaceDb = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
  applyScopedMigrations(workspaceDb);
  return workspaceDb;
}

/**
 * Imports the Demo Workspace fixture into a test store when it is absent.
 *
 * @param store Store that should own the fixture.
 * @param userId User id namespace for fixture ids.
 */
async function seedDemoWorkspace(store: FsStore, userId = LOCAL_USER_ID): Promise<void> {
  const demo = createDemoWorkspaceForUser(userId);

  try {
    store.getWorkspace(demo.workspace.id);
    return;
  } catch {
    await store.importWorkspaceSnapshot({
      ...notebookImportFixture({ workspaceId: demo.workspace.id, knowledge: demo.knowledge }),
      workspace: demo.workspace,
      threads: [demo.thread],
      knowledge: demo.knowledge,
      turns: [],
      itemRevisions: [],
      artifacts: [],
      turnEvents: [],
    });
  }
}

/**
 * Creates a test store with the legacy Demo Workspace fixture.
 *
 * @param options Store options.
 * @returns Store with Quick Chat plus Demo Workspace.
 */

export async function createDemoStore(options: FsStoreOptions = {}): Promise<FsStore> {
  let dataRoot = options.dataRoot;
  let prepared = false;
  if (!dataRoot) {
    if (!serverFixtureBaseRoot) throw new Error('Server fixture base is not prepared.');
    dataRoot = mkdtempSync(join(tmpdir(), 'openkit-server-store-'));
    cpSync(serverFixtureBaseRoot, dataRoot, { recursive: true });
    preparedFixtureRoots.add(dataRoot);
    prepared = true;
  } else {
    prepared = preparedFixtureRoots.has(dataRoot);
  }
  // Native Store readers require the actual Core schema before Quick Chat fixture publication.
  initializeTestCore(dataRoot);
  const store = new FsStore({ ...options, dataRoot });

  if (!prepared) await store.ensureQuickChatWorkspace(LOCAL_USER_ID);
  await seedDemoWorkspace(store, LOCAL_USER_ID);
  return store;
}

/**
 * Returns the local provider registry that matches `createTestAgentSetup()`.
 *
 * @returns Registry containing the test OpenRouter profile.
 */
export function testProviderRegistry(): ProviderRegistry {
  return new ProviderRegistry([
    {
      displayName: 'Agent OpenRouter',
      id: 'agent-openrouter',
      kind: 'local',
      models: ['openai/gpt-5.2'],
    },
  ]);
}

/**
 * Creates a test app with the legacy Demo Workspace fixture.
 *
 * @param options App options.
 * @returns Test app.
 */
export async function createApp(
  options: CreateAppOptions = {},
  canonicalAuthority = false,
  humanContextConsent = false
): Promise<ReturnType<typeof createNanoCoreApp>> {
  if (options.coreDb) ensureLocalUser(options.coreDb);
  const store =
    options.store ??
    (await createDemoStore(options.coreDb ? { dataRoot: options.coreDb.dataRoot } : {}));

  await seedDemoWorkspace(store);
  if (options.coreDb) {
    for (const workspace of store.listWorkspaces()) {
      if (getWorkspaceRegistryLifecycleFact(options.coreDb, workspace.id)) {
        continue;
      }
      recordWorkspaceOwnerMembership({
        coreDb: options.coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: workspace.id,
      });
    }
  }
  const appOptions: CreateAppOptions = {
    agentManifests: [createTestAgentSetup().manifest],
    openKitConfig: { defaults: { defaultAgentId: 'agent_codex_host' } },
    providerRegistry: testProviderRegistry(),
    ...options,
    store,
  };
  return (canonicalAuthority ? createAppWithWorkspaceAuthority : createDeterministicTestApp)(
    humanContextConsent ? await confirmContextDefaultsForApp(appOptions) : appOptions
  );
}

/** Opens the actual published Git owner for one disk-backed server fixture. */
export function fixtureNotebook(store: FsStore): KnowledgeNotebook {
  const dataRoot = store.getDataRoot();
  if (!dataRoot) throw new Error('Notebook fixture requires a disk-backed store.');
  return readTestWorkspaceNotebookSelection(dataRoot, 'ws_00000000-0000-7000-8000-000000000001')
    .notebook;
}

/** Reads exact current page bytes from Git, with no materialized-file authority. */
export function fixtureKnowledgeBytes(store: FsStore, pageId: string): string | undefined {
  const notebook = fixtureNotebook(store);
  return notebook.readRevision(notebook.publishedRevision()).files[`${pageId}.md`];
}

/** Authors complete Workspace OKF bytes for explicit native page commands. */
export function fixturePage(title: string, content: string) {
  return serializeKnowledgePageFixture(
    {
      title,
      content,
      createdAt: '2026-10-19T00:00:00.000Z',
      updatedAt: '2026-10-19T00:00:00.000Z',
    },
    { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' }
  );
}

/** Creates authored fixture content through the native publisher and current fixed base. */
export async function createKnowledgeFixture(
  app: ReturnType<typeof createNanoCoreApp>,
  store: FsStore,
  input: { title: string; content: string }
) {
  const response = await app.request(
    ...knowledgeOperationRequest(
      'knowledge.notebook.create',
      { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      {
        body: JSON.stringify({
          path: 'mem_2.md',
          content: fixturePage(input.title, input.content),
          summary: 'Create native integration fixture',
          requestId: knowledgeProposalRequestId(input.title),
          baseRevision: fixtureNotebook(store).publishedRevision(),
        }),
      }
    )
  );
  expect(response.status, await response.clone().text()).toBe(200);
  expect((await response.json()).changedPageIds).toEqual(['mem_2']);
  return store
    .listKnowledge('ws_00000000-0000-7000-8000-000000000001')
    .find((page) => page.id === 'mem_2')!;
}

/**
 * Derives one deterministic protocol UUID for a Knowledge Proposal test command.
 *
 * @param label Stable fixture label.
 * @returns Deterministic UUID-shaped request identity.
 */
export function knowledgeProposalRequestId(label: string): string {
  const suffix = createHash('sha256').update(label, 'utf8').digest('hex').slice(0, 12);
  return `00000000-0000-4000-8000-${suffix}`;
}

/**
 * JSON request headers used by route tests.
 */
export function jsonHeaders(): HeadersInit {
  return { 'content-type': 'application/json' };
}

/**
 * Builds a workspace synchronization review item for route-level export/import tests.
 *
 * @returns Schema-valid workspace sync review item.
 */
export function workspaceSyncReviewRouteItem(): Parameters<
  typeof recordWorkspaceSyncReview
>[1]['item'] {
  const patchText = 'diff --git a/docs/sync.md b/docs/sync.md\n';
  const patchDigest = `sha256:${createHash('sha256').update(patchText).digest('hex')}`;

  return {
    artifactId: 'ar_00000000-0000-7e94-81d0-07c899686379',
    changeSet: {
      artifactIds: ['ar_00000000-0000-7e94-81d0-07c899686379'],
      base: { commit: 'abc123', contentDigest: null },
      bundle: null,
      changedPaths: [{ binary: false, path: 'docs/sync.md', status: 'modified' }],
      createdAt: '2026-07-06T00:00:00.000Z',
      evidenceRefs: [{ kind: 'worker', ref: 'tu_00000000-0000-7134-8501-76dbee7ab54a' }],
      head: { commit: 'def456', contentDigest: null },
      id: 'wcs_route_1',
      inputSnapshotId: 'wis_route_1',
      materializationRecordId: 'wmr_route_1',
      patch: {
        bytes: Buffer.byteLength(patchText, 'utf8'),
        digest: patchDigest,
        ref: 'artifact://route-patch',
      },
      redaction: { notes: [], status: 'redacted' },
      resourceId: 'repo_default',
      strategy: 'git',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    },
    patchPayload: {
      bytes: Buffer.byteLength(patchText, 'utf8'),
      digest: patchDigest,
      mediaType: 'text/x-diff',
      text: patchText,
    },
    review: {
      actionCenterRowId: 'workspace-review:swr_route_1',
      changeSetId: 'wcs_route_1',
      createdAt: '2026-07-06T00:00:00.000Z',
      diffSummary: { additions: 1, deletions: 0, filesChanged: 1 },
      id: 'swr_route_1',
      riskSummary: '1 changed path staged for route import coverage.',
      staging: {
        branch: null,
        ref: 'staging://workspace/wcs_route_1',
        strategy: 'git_worktree',
      },
      status: 'pending',
      updatedAt: '2026-07-06T00:00:00.000Z',
      validation: [],
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    },
  };
}
