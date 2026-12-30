// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  AgentConfigV2Schema,
  WorkspaceDataSourcesConfigV2Schema,
  WorkspaceSettingsConfigV2Schema,
} from '@openkit/config-schema';
import { ExistingConfigReadSetSchema } from '@openkit/config-schema/config-identity';
import { allocateEntityId, type PolicyDocumentV1, PolicyDocumentV1Schema } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import {
  agentKindDescriptor,
  workspaceDataSourcesKindDescriptor,
  workspaceSettingsKindDescriptor,
} from '../config/config-kind-descriptors.js';
import { initializeConfigRevisionInTx } from '../config/config-spine-sql.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { configStorageOperations } from '../storage-operations/config.js';
import {
  setControlWorkspaceNameForConversionInTx,
  workspaceStorageOperations,
} from '../storage-operations/workspace.js';
import { publishServerPolicy } from '../test-support/conversation-policy.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import * as repositoryRef from '../workspace/repository-ref.js';
import {
  hasUnprovedWorkspaceSourcePolicy,
  workspaceRepositorySource,
} from '../workspace/repository-source.js';
import { createWorkspaceRepositoryOperations } from '../workspace/repository-supply.js';
import { controlStoreFor } from './control-store.js';
import { getCoreStorageClient } from './core-write-entry.js';
import * as fileWorkerClient from './file-worker-client.js';
import { workspaceGenerationPath } from './fs-layout.js';
import {
  addWorkspace,
  createStorageFixture,
  initializeFixturePolicy,
  type StorageFixture,
} from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

const REPO_URL = 'https://github.com/openkit-example/demo-repo.git';
const COMMIT_1 = '1'.repeat(40);
const COMMIT_2 = '2'.repeat(40);
const COMMIT_3 = '3'.repeat(40);

function makeActor(userId: string): Actor {
  return { kind: 'local', userId };
}

function makeContext(
  userId: string,
  options?: { readonly recheckAdmission?: () => Promise<void> }
): AdmittedOperationContext {
  const actor = makeActor(userId);
  return {
    kind: 'public',
    modelRole: null,
    actor,
    actorRef: { kind: 'user', id: userId },
    caller: { kind: 'user', userId, isDeploymentAdministrator: false },
    scope: { kind: 'server' },
    delivery: 'human',
    signal: new AbortController().signal,
    ...(options?.recheckAdmission ? { recheckAdmission: options.recheckAdmission } : {}),
  };
}

async function seedSupplyConfig(
  fixture: StorageFixture,
  ownerId: string,
  options?: { readonly serverPolicy?: PolicyDocumentV1 }
): Promise<RuntimeConfigManager> {
  const { dataRoot, workspaceId } = fixture;
  fixture.core
    .prepare(
      `INSERT INTO users (id, display_name, email, status) VALUES (?, 'Owner', 'owner@example.test', 'active')`
    )
    .run(ownerId);
  initializeFixturePolicy(fixture);
  if (options?.serverPolicy) {
    // Publishing needs a current administrator credential; a second administrator keeps the Policy changeable
    // when a statement restricts the owner.
    const backupId = allocateEntityId('usr');
    fixture.core
      .prepare(
        `INSERT INTO users (id, display_name, email, status, kind, personal_workspace_id)
         VALUES (?, 'Backup', 'backup@example.test', 'active', 'human', ?)`
      )
      .run(backupId, addWorkspace(fixture, [backupId]));
    for (const userId of [ownerId, backupId]) {
      fixture.core
        .prepare(
          `INSERT INTO openkit_access_tokens (token_id, token_hash, owner_user_id, scope, schema_version, status, issued_at, expires_at)
           VALUES (?, ?, ?, 'server-admin', 1, 'active', ?, ?)`
        )
        .run(
          allocateEntityId('tok'),
          randomUUID().replaceAll('-', '').padEnd(64, '0'),
          userId,
          new Date().toISOString(),
          new Date(Date.now() + 86_400_000).toISOString()
        );
    }
    await publishServerPolicy(dataRoot, ownerId, options.serverPolicy);
  }
  const coreDb = new Database(fixture.core.name, { fileMustExist: true });
  try {
    controlStoreFor(coreDb).write((tx) => {
      const sql = {
        get: <T = Record<string, unknown>>(q: string, ...p: unknown[]) => tx.get<T>(q, ...p),
        all: <T = Record<string, unknown>>(q: string, ...p: unknown[]) => tx.all<T>(q, ...p),
        run: (q: string, ...p: unknown[]) => ({ changes: tx.run(q, ...p).changes }),
      };
      const agentKey = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'agent' as const,
        instanceId: 'default',
      };
      initializeConfigRevisionInTx(sql, agentKindDescriptor, {
        key: agentKey,
        origin: 'shipped-defaults',
        document: agentKindDescriptor.parseDocument(
          AgentConfigV2Schema.parse({
            schemaVersion: 2,
            id: 'default',
            displayName: 'Default Worker',
            requiredFeatures: [],
            runtime: {
              kind: 'codex',
              adapter: 'codex',
              version: '0.180.0',
              image: {
                kind: 'reference',
                ref: 'openkit/worker-runtimes:dev',
                pullPolicy: 'if-not-present',
              },
              binaries: [
                { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
                { id: 'git', path: '/usr/bin/git' },
              ],
            },
            models: {
              preferredLogicalModelId: 'smart',
              allowedLogicalModelIds: 'all',
            },
            profiles: [{ id: 'default' }],
            defaultProfileId: 'default',
            skills: [],
            mcp: [],
            workspace: { root: '.' },
            sandbox: {
              filesystem: [],
              network: [
                {
                  id: 'github-git-read',
                  host: 'github.com',
                  port: 443,
                  protocol: 'rest',
                  rules: [
                    { method: 'GET', path: '/**/info/refs*' },
                    { method: 'POST', path: '/**/git-upload-pack' },
                  ],
                  purpose: 'Clone and fetch GitHub repositories without push authority.',
                  binaries: ['/usr/bin/git'],
                },
              ],
            },
          }),
          agentKey
        ).document,
        auditEventId: allocateEntityId('aud'),
        publishedAt: '2026-12-22T00:00:00.000Z',
        targetGeneration: 'gen_1',
      });
    });
  } finally {
    coreDb.close();
  }
  const allWorkspaceIds = (
    fixture.core.prepare('SELECT workspace_id FROM workspace_registry').all() as Array<{
      readonly workspace_id: string;
    }>
  ).map((row) => row.workspace_id);
  for (const wsId of allWorkspaceIds) {
    const wsDbPath = workspaceGenerationPath(join(dataRoot, 'workspaces', wsId), wsId, 1);
    const wsDb = new Database(wsDbPath, { fileMustExist: true });
    try {
      controlStoreFor(wsDb).write((tx) => {
        const sql = {
          get: <T = Record<string, unknown>>(q: string, ...p: unknown[]) => tx.get<T>(q, ...p),
          all: <T = Record<string, unknown>>(q: string, ...p: unknown[]) => tx.all<T>(q, ...p),
          run: (q: string, ...p: unknown[]) => ({ changes: tx.run(q, ...p).changes }),
        };
        setControlWorkspaceNameForConversionInTx(
          sql,
          wsId,
          wsId === workspaceId ? 'Demo' : `Workspace ${wsId.slice(-6)}`
        );
        const seedAuditId = allocateEntityId('aud');
        const wsSettingsKey = {
          scopeKind: 'workspace' as const,
          ownerId: wsId,
          kind: 'workspace.settings' as const,
          instanceId: 'default',
        };
        const wsDataSourcesKey = {
          scopeKind: 'workspace' as const,
          ownerId: wsId,
          kind: 'workspace.data-sources' as const,
          instanceId: 'default',
        };
        initializeConfigRevisionInTx(sql, workspaceSettingsKindDescriptor, {
          key: wsSettingsKey,
          origin: 'shipped-defaults',
          document: workspaceSettingsKindDescriptor.parseDocument(
            WorkspaceSettingsConfigV2Schema.parse({
              schemaVersion: 2,
              agents: [],
              internalRoles: [],
              roots: [],
            }),
            wsSettingsKey
          ).document,
          auditEventId: seedAuditId,
          publishedAt: '2026-12-22T00:00:00.000Z',
          targetGeneration: 'gen_1',
        });
        initializeConfigRevisionInTx(sql, workspaceDataSourcesKindDescriptor, {
          key: wsDataSourcesKey,
          origin: 'shipped-defaults',
          document: workspaceDataSourcesKindDescriptor.parseDocument(
            WorkspaceDataSourcesConfigV2Schema.parse({
              schemaVersion: 2,
              sources: [],
            }),
            wsDataSourcesKey
          ).document,
          auditEventId: seedAuditId,
          publishedAt: '2026-12-22T00:00:00.000Z',
          targetGeneration: 'gen_1',
        });
      });
    } finally {
      wsDb.close();
    }
  }
  return openRuntimeConfig({ dataRoot, mode: 'local' });
}

async function readRepositorySet({ dataRoot, workspaceId }: StorageFixture) {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
  const head = await getCoreStorageClient(dataRoot).read(
    target,
    configStorageOperations.ops.readHeadOrRevisionWithGenerationWorkspace,
    {
      key: {
        scopeKind: 'workspace',
        ownerId: workspaceId,
        kind: 'workspace.data-sources',
        instanceId: 'default',
      },
    }
  );
  return ExistingConfigReadSetSchema.parse(head.readSet);
}

function readWorkspaceAuditRows(fixture: StorageFixture) {
  const dbPath = workspaceGenerationPath(
    join(fixture.dataRoot, 'workspaces', fixture.workspaceId),
    fixture.workspaceId,
    1
  );
  const db = new Database(dbPath, { readonly: true });
  try {
    return db
      .prepare(
        `SELECT action, resource, actor_json, outcome, summary
         FROM audit_events
         WHERE workspace_id = ? AND action = 'data_source_catalog.authority.update'
         ORDER BY rowid ASC`
      )
      .all(fixture.workspaceId) as Array<{
      readonly action: string;
      readonly resource: string | null;
      readonly actor_json: string | null;
      readonly outcome: string;
      readonly summary: string;
    }>;
  } finally {
    db.close();
  }
}

describe('workspace repository supply repair (review2-n1-c4ff08127 A1-A3, B1)', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await fileWorkerClient.shutdownFileWorker();
    for (const fixture of fixtures) {
      fixture.workspace.close();
      fixture.core.close();
    }
    while (fixtures.length > 0) {
      await fixtures.pop()!.close();
    }
  });

  it('A1 + A2: records redacted durable Audit on first attach and changed pin, skips unchanged pin, refuses failed Audit without activation or retry, and runs off Main', async () => {
    const ownerId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId]);
    fixtures.push(fixture);
    const runtimeConfig = await seedSupplyConfig(fixture, ownerId);
    const supply = createWorkspaceRepositoryOperations({
      dataRoot: fixture.dataRoot,
      runtimeConfig,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const ctx = makeContext(ownerId);
    const client = getCoreStorageClient(fixture.dataRoot);

    const seedSet = await readRepositorySet(fixture);
    const storageReadSpy = vi.spyOn(client, 'read');
    const storageWriteSpy = vi.spyOn(client, 'write');
    const resolveSpy = vi.spyOn(repositoryRef, 'resolveRepositoryCommit');

    const runWithMembership = <T>(fn: () => Promise<T>) =>
      withWorkerWorkspaceMembership(
        { dataRoot: fixture.dataRoot },
        {
          mode: 'workspace',
          workspaceId: fixture.workspaceId,
          actor: { kind: 'local', userId: ownerId },
        },
        fn
      );

    // 1. Untouched seeded empty catalog reads as empty off Main (distinct from corrupt/unreadable).
    const emptyView = await runWithMembership(() => supply.read(fixture.workspaceId, ctx));
    expect(emptyView).toEqual({
      state: 'empty',
      revision: seedSet.expectedRevision,
      readSet: seedSet,
    });
    if (emptyView?.state !== 'empty') throw new Error('Missing Workspace repository seed');
    expect(storageReadSpy).toHaveBeenCalled();

    // 2. First attachment -> commits SQLite workspace.data-sources/default + redacted Audit, activates snapshot + committedConfigRefs.
    resolveSpy.mockResolvedValueOnce(COMMIT_1);
    const attached = await runWithMembership(() =>
      supply.operations['workspace.repository-supply'](
        { workspaceId: fixture.workspaceId, url: REPO_URL, expectedReadSet: emptyView.readSet },
        ctx
      )
    );
    expect(attached.state).toBe('configured');
    expect(attached.url).toBe(REPO_URL);
    expect(attached.active).toBe(true);
    expect(storageWriteSpy).toHaveBeenCalledTimes(1);
    expect(
      runtimeConfig
        .current()
        .committedConfigRefs.get(`workspace:${fixture.workspaceId}:workspace.data-sources:default`)
        ?.revisionId
    ).toBe(attached.revision);

    const auditsAfterFirst = readWorkspaceAuditRows(fixture);
    expect(auditsAfterFirst).toHaveLength(1);
    expect(auditsAfterFirst[0]?.resource).toBe('data-source-catalog:workspace-repository');
    expect(JSON.parse(auditsAfterFirst[0]!.actor_json!)).toEqual({ kind: 'user', id: ownerId });
    expect(auditsAfterFirst[0]?.summary).toContain(COMMIT_1);
    expect(auditsAfterFirst[0]?.summary).not.toContain('token');

    // 3. Unchanged pin -> NO SQLite write, NO revision change, NO new Audit row.
    resolveSpy.mockResolvedValueOnce(COMMIT_1);
    const unchanged = await runWithMembership(() =>
      supply.operations['workspace.repository-supply'](
        {
          expectedReadSet: attached.readSet,
          workspaceId: fixture.workspaceId,
          url: REPO_URL,
        },
        ctx
      )
    );
    expect(unchanged).toEqual(attached);
    expect(storageWriteSpy).toHaveBeenCalledTimes(1);
    expect(readWorkspaceAuditRows(fixture)).toHaveLength(1);

    // 4. Changed commit pin -> advances SQLite revision, records second Audit with COMMIT_2, activates.
    resolveSpy.mockResolvedValueOnce(COMMIT_2);
    const updated = await runWithMembership(() =>
      supply.operations['workspace.repository-supply'](
        {
          expectedReadSet: unchanged.readSet,
          workspaceId: fixture.workspaceId,
          url: REPO_URL,
        },
        ctx
      )
    );
    expect(updated.active).toBe(true);
    expect(updated.revision).not.toBe(attached.revision);
    expect(
      runtimeConfig
        .current()
        .committedConfigRefs.get(`workspace:${fixture.workspaceId}:workspace.data-sources:default`)
        ?.revisionId
    ).toBe(updated.revision);
    const auditsAfterUpdate = readWorkspaceAuditRows(fixture);
    expect(auditsAfterUpdate).toHaveLength(2);
    expect(auditsAfterUpdate[1]?.summary).toContain(COMMIT_2);

    // 5. A stale pin must conflict before the success Audit. A current pin must still surface the Audit fault (A-SUP-19).
    // write-time-exception: deliberate SQLite Audit INSERT fault before config publication (A-SUP-19).
    fixture.workspace.exec(
      `CREATE TRIGGER fail_repo_supply_audit BEFORE INSERT ON audit_events
       WHEN NEW.action = 'data_source_catalog.authority.update'
       BEGIN SELECT RAISE(ABORT, 'repo_supply_audit_blocked'); END;`
    );
    try {
      resolveSpy.mockResolvedValueOnce(COMMIT_3);
      await expect(
        runWithMembership(() =>
          supply.operations['workspace.repository-supply'](
            { expectedReadSet: attached.readSet, workspaceId: fixture.workspaceId, url: REPO_URL },
            ctx
          )
        )
      ).rejects.toMatchObject({ code: 'config_revision_conflict', status: 409 });
      resolveSpy.mockClear();
      resolveSpy.mockResolvedValueOnce(COMMIT_3);
      storageWriteSpy.mockClear();
      await expect(
        runWithMembership(() =>
          supply.operations['workspace.repository-supply'](
            {
              expectedReadSet: updated.readSet,
              workspaceId: fixture.workspaceId,
              url: REPO_URL,
            },
            ctx
          )
        )
      ).rejects.toThrow();
    } finally {
      fixture.workspace.exec('DROP TRIGGER IF EXISTS fail_repo_supply_audit;');
    }
    expect(storageWriteSpy).toHaveBeenCalledTimes(1);
    expect(resolveSpy).toHaveBeenCalledTimes(1);

    const afterFailedWrite = await runWithMembership(() => supply.read(fixture.workspaceId, ctx));
    expect(afterFailedWrite).toEqual({
      state: 'configured',
      url: REPO_URL,
      revision: updated.revision,
      readSet: updated.readSet,
      active: true,
    });
    expect(
      runtimeConfig
        .current()
        .committedConfigRefs.get(`workspace:${fixture.workspaceId}:workspace.data-sources:default`)
        ?.revisionId
    ).toBe(updated.revision);
    const activeAfterFailedWrite = workspaceRepositorySource(
      runtimeConfig
        .current()
        .workspaceDataSourceCatalogs.find((entry) => entry.workspaceId === fixture.workspaceId)
        ?.catalog
    );
    expect(activeAfterFailedWrite?.locator).toEqual({
      url: REPO_URL,
      commit: COMMIT_2,
    });
    expect(readWorkspaceAuditRows(fixture)).toHaveLength(2);

    // 6. Corrupt/unreadable SQLite head stays distinct from absent ('unavailable', never 'empty').
    fixture.workspace
      .prepare('UPDATE config_workspace_data_sources SET locator_json = ? WHERE revision_id = ?')
      .run('{corrupt-json', updated.revision); // write-time-exception: deliberate damage to prove corrupt SQLite data-sources head reads as unavailable rather than empty
    const corruptView = await runWithMembership(() => supply.read(fixture.workspaceId, ctx));
    expect(corruptView).toEqual({ state: 'unavailable' });
  });

  it('A3: refuses repository supply during a held Workspace freeze without changing catalog, and makes freeze wait for an admitted writer', async () => {
    const ownerId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId]);
    fixtures.push(fixture);
    const runtimeConfig = await seedSupplyConfig(fixture, ownerId);
    // Close direct workspace SQLite handle so real withWorkspaceFreeze can acquire clean hold.
    fixture.workspace.close();

    const supply = createWorkspaceRepositoryOperations({
      dataRoot: fixture.dataRoot,
      runtimeConfig,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const client = getCoreStorageClient(fixture.dataRoot);

    const runWithMembership = <T>(fn: () => Promise<T>) =>
      withWorkerWorkspaceMembership(
        { dataRoot: fixture.dataRoot },
        {
          mode: 'workspace',
          workspaceId: fixture.workspaceId,
          actor: { kind: 'local', userId: ownerId },
        },
        fn
      );

    const seedSet = await readRepositorySet(fixture);
    // 1. Held freeze refuses writer with 409 workspace_frozen and leaves SQLite catalog empty.
    vi.spyOn(repositoryRef, 'resolveRepositoryCommit').mockResolvedValue(COMMIT_1);
    await runWithMembership(async () => {
      await client.withWorkspaceFreeze(fixture.workspaceId, async () => {
        await expect(
          supply.operations['workspace.repository-supply'](
            { workspaceId: fixture.workspaceId, url: REPO_URL, expectedReadSet: seedSet },
            makeContext(ownerId)
          )
        ).rejects.toMatchObject({ code: 'workspace_frozen', status: 409 });
      });
    });
    const wsTarget = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, {
      access: 'read',
    });
    const headAfterFrozen = await client.read(
      wsTarget,
      configStorageOperations.ops.readHeadOrRevision,
      {
        key: {
          scopeKind: 'workspace',
          ownerId: fixture.workspaceId,
          kind: 'workspace.data-sources',
          instanceId: 'default',
        },
      }
    );
    expect(
      (headAfterFrozen.selected?.document as { readonly sources?: readonly unknown[] } | null)
        ?.sources ?? []
    ).toHaveLength(0);

    // 2. Freeze started while writer is admitted inside enterWorkspace waits until publication finishes!
    let freezeEnteredEarly = false;
    let saveFinished = false;
    let freezePromise: Promise<void> | undefined;
    const origWrite = client.write.bind(client);
    const writeSpy = vi.spyOn(client, 'write').mockImplementation((async (
      target,
      op,
      payload,
      opts
    ) => {
      if (op.op === workspaceStorageOperations.ops.publishRepositorySupply.op) {
        freezePromise = client.withWorkspaceFreeze(fixture.workspaceId, async () => {
          if (!saveFinished) freezeEnteredEarly = true;
        });
        await new Promise((res) => setTimeout(res, 40));
      }
      return origWrite(target, op, payload, opts);
    }) as typeof client.write);

    const saved = await runWithMembership(() =>
      supply.operations['workspace.repository-supply'](
        { workspaceId: fixture.workspaceId, url: REPO_URL, expectedReadSet: seedSet },
        makeContext(ownerId)
      )
    );
    saveFinished = true;
    writeSpy.mockRestore();
    expect(saved.active).toBe(true);
    expect(freezePromise).toBeDefined();
    await freezePromise;
    expect(freezeEnteredEarly).toBe(false);
    const headAfterSave = await client.read(
      wsTarget,
      configStorageOperations.ops.readHeadOrRevision,
      {
        key: {
          scopeKind: 'workspace',
          ownerId: fixture.workspaceId,
          kind: 'workspace.data-sources',
          instanceId: 'default',
        },
      }
    );
    expect(JSON.stringify(headAfterSave.selected?.document)).toContain(COMMIT_1);
  });

  it('B1: shares one pure source Policy decision between attachment and Worker admission for unrelated Workspaces and future Threads', async () => {
    const ownerId = allocateEntityId('usr');
    const threadId = allocateEntityId('th');
    // 1. An active Server Policy statement about an unrelated Workspace does NOT block attachment or Worker admission.
    const fixtureAllowed = createStorageFixture([ownerId]);
    fixtures.push(fixtureAllowed);
    // The owner admits a Policy only about Workspaces that the registry knows.
    const unrelatedWsId = addWorkspace(fixtureAllowed, [ownerId]);

    const unrelatedWorkspacePolicy = PolicyDocumentV1Schema.parse({
      schemaVersion: 1,
      statements: [
        {
          id: 'stmt-other-ws',
          kind: 'permission',
          state: 'active',
          effect: 'prohibit',
          grant: { kind: 'ordinary' },
          author: { kind: 'human', id: ownerId },
          authority: { kind: 'human', userId: ownerId },
          authoredAt: '2026-12-22T00:00:00.000Z',
          scope: {
            subjects: [{ kind: 'human', id: ownerId }],
            actions: ['turn.run'],
            resources: [
              {
                kind: 'container',
                container: {
                  owner: { kind: 'workspace', workspaceId: unrelatedWsId },
                  kind: 'workspace',
                  id: unrelatedWsId,
                },
              },
            ],
          },
          lifetime: {
            anchor: {
              owner: { kind: 'server' },
              kind: 'server',
              id: 'server',
            },
          },
        },
      ],
    });

    const configAllowed = await seedSupplyConfig(fixtureAllowed, ownerId, {
      serverPolicy: unrelatedWorkspacePolicy,
    });
    expect(
      hasUnprovedWorkspaceSourcePolicy(unrelatedWorkspacePolicy, fixtureAllowed.workspaceId)
    ).toBe(false);
    expect(
      hasUnprovedWorkspaceSourcePolicy(unrelatedWorkspacePolicy, fixtureAllowed.workspaceId, {
        threadId,
        resolveThreadScopes: () => [threadId],
      })
    ).toBe(false);

    vi.spyOn(repositoryRef, 'resolveRepositoryCommit').mockResolvedValueOnce(COMMIT_1);
    const supplyAllowed = createWorkspaceRepositoryOperations({
      dataRoot: fixtureAllowed.dataRoot,
      runtimeConfig: configAllowed,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const allowedSet = await readRepositorySet(fixtureAllowed);
    const attached = await withWorkerWorkspaceMembership(
      { dataRoot: fixtureAllowed.dataRoot },
      {
        mode: 'workspace',
        workspaceId: fixtureAllowed.workspaceId,
        actor: { kind: 'local', userId: ownerId },
      },
      () =>
        supplyAllowed.operations['workspace.repository-supply'](
          { workspaceId: fixtureAllowed.workspaceId, url: REPO_URL, expectedReadSet: allowedSet },
          makeContext(ownerId)
        )
    );
    expect(attached.active).toBe(true);

    // 2. Active Thread-scoped statement inside THIS Workspace blocks BOTH attachment and Worker admission without target Thread.
    const fixtureBlocked = createStorageFixture([ownerId]);
    fixtures.push(fixtureBlocked);
    const sameWorkspaceThreadPolicy = PolicyDocumentV1Schema.parse({
      schemaVersion: 1,
      statements: [
        {
          id: 'stmt-this-ws-thread',
          kind: 'permission',
          state: 'active',
          effect: 'prohibit',
          grant: { kind: 'ordinary' },
          author: { kind: 'human', id: ownerId },
          authority: { kind: 'human', userId: ownerId },
          authoredAt: '2026-12-22T00:00:00.000Z',
          scope: {
            subjects: [{ kind: 'human', id: ownerId }],
            actions: ['turn.start'],
            resources: [
              {
                kind: 'container',
                container: {
                  owner: { kind: 'workspace', workspaceId: fixtureBlocked.workspaceId },
                  kind: 'thread',
                  id: threadId,
                },
              },
            ],
          },
          lifetime: {
            anchor: {
              owner: { kind: 'workspace', workspaceId: fixtureBlocked.workspaceId },
              kind: 'workspace',
              id: fixtureBlocked.workspaceId,
            },
          },
        },
      ],
    });
    expect(
      hasUnprovedWorkspaceSourcePolicy(sameWorkspaceThreadPolicy, fixtureBlocked.workspaceId)
    ).toBe(true);
    // Matching Thread context is also blocked, whereas a proven unrelated Thread is allowed.
    expect(
      hasUnprovedWorkspaceSourcePolicy(sameWorkspaceThreadPolicy, fixtureBlocked.workspaceId, {
        threadId,
        resolveThreadScopes: () => [threadId],
      })
    ).toBe(true);
    const otherThreadId = allocateEntityId('th');
    expect(
      hasUnprovedWorkspaceSourcePolicy(sameWorkspaceThreadPolicy, fixtureBlocked.workspaceId, {
        threadId: otherThreadId,
        resolveThreadScopes: () => [otherThreadId],
      })
    ).toBe(false);

    // An admitted Server Policy statement targeting this Workspace blocks repository attachment with 409.
    const sameWorkspaceAdmittedPolicy = PolicyDocumentV1Schema.parse({
      schemaVersion: 1,
      statements: [
        {
          id: 'stmt-this-ws',
          kind: 'permission',
          state: 'active',
          effect: 'prohibit',
          grant: { kind: 'ordinary' },
          author: { kind: 'human', id: ownerId },
          authority: { kind: 'human', userId: ownerId },
          authoredAt: '2026-12-22T00:00:00.000Z',
          scope: {
            subjects: [{ kind: 'human', id: ownerId }],
            actions: ['turn.run'],
            resources: [
              {
                kind: 'container',
                container: {
                  owner: { kind: 'workspace', workspaceId: fixtureBlocked.workspaceId },
                  kind: 'workspace',
                  id: fixtureBlocked.workspaceId,
                },
              },
            ],
          },
          lifetime: {
            anchor: {
              owner: { kind: 'server' },
              kind: 'server',
              id: 'server',
            },
          },
        },
      ],
    });
    const configBlocked = await seedSupplyConfig(fixtureBlocked, ownerId, {
      serverPolicy: sameWorkspaceAdmittedPolicy,
    });

    const supplyBlocked = createWorkspaceRepositoryOperations({
      dataRoot: fixtureBlocked.dataRoot,
      runtimeConfig: configBlocked,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const blockedSet = await readRepositorySet(fixtureBlocked);
    await expect(
      withWorkerWorkspaceMembership(
        { dataRoot: fixtureBlocked.dataRoot },
        {
          mode: 'workspace',
          workspaceId: fixtureBlocked.workspaceId,
          actor: { kind: 'local', userId: ownerId },
        },
        () =>
          supplyBlocked.operations['workspace.repository-supply'](
            { workspaceId: fixtureBlocked.workspaceId, url: REPO_URL, expectedReadSet: blockedSet },
            makeContext(ownerId)
          )
      )
    ).rejects.toMatchObject({ code: 'workspace_repository_policy_blocked', status: 409 });
  });

  it.each([
    ['missing a .git suffix', 'https://github.com/openkit-example/demo-repo'],
    [
      'using mixed-case owner or repository names',
      'https://github.com/OpenKit-Example/Demo-Repo.git',
    ],
    ['pointing to a non-GitHub host', 'https://gitlab.com/openkit-example/demo-repo.git'],
  ])(
    'refuses a non-canonical repository publish URL %s without recording supply or Audit',
    async (_, nonCanonicalUrl) => {
      const ownerId = allocateEntityId('usr');
      const fixture = createStorageFixture([ownerId]);
      fixtures.push(fixture);
      const runtimeConfig = await seedSupplyConfig(fixture, ownerId);
      const supply = createWorkspaceRepositoryOperations({
        dataRoot: fixture.dataRoot,
        runtimeConfig,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      });
      const ctx = makeContext(ownerId);
      const seedSet = await readRepositorySet(fixture);
      const wsTarget = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, {
        access: 'write',
      });

      await expect(
        getCoreStorageClient(fixture.dataRoot).write(
          wsTarget,
          workspaceStorageOperations.ops.publishRepositorySupply,
          {
            caller: { kind: 'user', userId: ownerId, isDeploymentAdministrator: false },
            workspaceId: fixture.workspaceId,
            expectedReadSet: seedSet,
            url: nonCanonicalUrl,
            commit: COMMIT_1,
            dataRoot: fixture.dataRoot,
          }
        )
      ).rejects.toMatchObject({
        name: 'StorageOperationRefusalError',
        code: 'invalid_request',
        status: 400,
        diagnostic: expect.objectContaining({
          owner: 'Workspace',
          check: 'workspace-repository-supply-input',
          stage: 'validate',
        }),
      });

      const view = await withWorkerWorkspaceMembership(
        { dataRoot: fixture.dataRoot },
        {
          mode: 'workspace',
          workspaceId: fixture.workspaceId,
          actor: { kind: 'local', userId: ownerId },
        },
        () => supply.read(fixture.workspaceId, ctx)
      );
      expect(view).toEqual({
        state: 'empty',
        revision: seedSet.expectedRevision,
        readSet: seedSet,
      });
      expect(readWorkspaceAuditRows(fixture)).toEqual([]);
    }
  );
});
