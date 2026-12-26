// openkit-test-platform: posix
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId, type PolicyDocumentV1, PolicyDocumentV1Schema } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as auditEvents from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { recordProductPermissionDecision } from '../policy/permission-decisions.js';
import * as repositoryRef from '../workspace/repository-ref.js';
import { hasUnprovedWorkspaceSourcePolicy } from '../workspace/repository-source.js';
import { createWorkspaceRepositoryOperations } from '../workspace/repository-supply.js';
import { getCoreStorageClient } from './core-write-entry.js';
import * as fileWorkerClient from './file-worker-client.js';
import { workspaceGenerationPath } from './fs-layout.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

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

function seedSupplyConfig(
  fixture: StorageFixture,
  ownerId: string,
  options?: {
    readonly serverPolicy?: PolicyDocumentV1;
    readonly workspacePolicy?: PolicyDocumentV1;
  }
): void {
  const { dataRoot, workspaceId } = fixture;
  fixture.core
    .prepare(
      `INSERT INTO users (id, display_name, email, status) VALUES (?, 'Owner', 'owner@example.test', 'active')`
    )
    .run(ownerId);
  mkdirSync(join(dataRoot, 'config', 'agents'), { recursive: true });
  mkdirSync(join(dataRoot, 'workspaces', workspaceId, 'config'), { recursive: true });
  writeFileSync(
    join(dataRoot, 'config', 'server.jsonc'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        ...(options?.serverPolicy ? { policy: { mediation: options.serverPolicy } } : {}),
      },
      null,
      2
    )}\n`
  );
  writeFileSync(
    join(dataRoot, 'config', 'agents', 'default.agent.jsonc'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        id: 'default',
        displayName: 'Default Worker',
        requiredFeatures: [],
        runtime: {
          kind: 'codex',
          adapter: 'codex',
          version: '0.169.0',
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
      },
      null,
      2
    )}\n`
  );
  writeFileSync(
    join(dataRoot, 'workspaces', workspaceId, 'config', 'workspace.jsonc'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        workspace: {
          name: 'Supply Workspace',
          roots: [],
          ...(options?.workspacePolicy ? { policy: { mediation: options.workspacePolicy } } : {}),
        },
      },
      null,
      2
    )}\n`
  );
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
    seedSupplyConfig(fixture, ownerId);
    const runtimeConfig = createRuntimeConfigManager({ dataRoot: fixture.dataRoot });
    const supply = createWorkspaceRepositoryOperations({
      dataRoot: fixture.dataRoot,
      runtimeConfig,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const ctx = makeContext(ownerId);

    const syncReadSpy = vi.spyOn(RuntimeConfigFileService.prototype, 'readFile');
    const workerReadSpy = vi.spyOn(fileWorkerClient, 'fileWorkerReadConfigFile');
    const workerSaveSpy = vi.spyOn(fileWorkerClient, 'fileWorkerSaveConfigFile');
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

    // 1. Absent catalog reads as empty off Main (distinct from corrupt/unreadable).
    const emptyView = await runWithMembership(() => supply.read(fixture.workspaceId, ctx));
    expect(emptyView).toEqual({ state: 'empty', revision: null });
    expect(syncReadSpy).not.toHaveBeenCalled();
    expect(workerReadSpy).toHaveBeenCalled();

    // 2. First attachment -> creates catalog, records redacted Audit, activates snapshot.
    resolveSpy.mockResolvedValueOnce(COMMIT_1);
    const attached = await runWithMembership(() =>
      supply.operations['workspace.repository-supply'](
        { workspaceId: fixture.workspaceId, url: REPO_URL, expectedRevision: null },
        ctx
      )
    );
    expect(attached.state).toBe('configured');
    expect(attached.url).toBe(REPO_URL);
    expect(attached.active).toBe(true);
    expect(workerSaveSpy).toHaveBeenCalledTimes(1);

    const auditsAfterFirst = readWorkspaceAuditRows(fixture);
    expect(auditsAfterFirst).toHaveLength(1);
    expect(auditsAfterFirst[0]?.resource).toBe('data-source-catalog:workspace-repository');
    expect(JSON.parse(auditsAfterFirst[0]!.actor_json!)).toEqual({ kind: 'user', id: ownerId });
    expect(auditsAfterFirst[0]?.summary).toContain(COMMIT_1);
    expect(auditsAfterFirst[0]?.summary).not.toContain('token');

    // 3. Unchanged pin -> NO file save, NO revision change, NO new Audit row.
    resolveSpy.mockResolvedValueOnce(COMMIT_1);
    const unchanged = await runWithMembership(() =>
      supply.operations['workspace.repository-supply'](
        {
          workspaceId: fixture.workspaceId,
          url: REPO_URL,
          expectedRevision: attached.revision,
        },
        ctx
      )
    );
    expect(unchanged).toEqual(attached);
    expect(workerSaveSpy).toHaveBeenCalledTimes(1);
    expect(readWorkspaceAuditRows(fixture)).toHaveLength(1);

    // 4. Changed commit pin -> updates catalog, records second Audit with COMMIT_2, activates.
    resolveSpy.mockResolvedValueOnce(COMMIT_2);
    const updated = await runWithMembership(() =>
      supply.operations['workspace.repository-supply'](
        {
          workspaceId: fixture.workspaceId,
          url: REPO_URL,
          expectedRevision: attached.revision,
        },
        ctx
      )
    );
    expect(updated.active).toBe(true);
    expect(updated.revision).not.toBe(attached.revision);
    const auditsAfterUpdate = readWorkspaceAuditRows(fixture);
    expect(auditsAfterUpdate).toHaveLength(2);
    expect(auditsAfterUpdate[1]?.summary).toContain(COMMIT_2);

    // 5. Failed Audit after save -> reports 503 config_file_saved_audit_unknown, NO activation, NO retry!
    resolveSpy.mockResolvedValueOnce(COMMIT_3);
    const auditSpy = vi
      .spyOn(auditEvents, 'recordWorkspaceAuditEvent')
      .mockRejectedValueOnce(new Error('Simulated Workspace Audit failure'));
    await expect(
      runWithMembership(() =>
        supply.operations['workspace.repository-supply'](
          {
            workspaceId: fixture.workspaceId,
            url: REPO_URL,
            expectedRevision: updated.revision,
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'config_file_saved_audit_unknown', status: 503 });
    expect(auditSpy).toHaveBeenCalledTimes(1);
    auditSpy.mockRestore();

    // Active snapshot MUST still hold COMMIT_2 (not COMMIT_3), so read reports active: false.
    const afterFailedAudit = await runWithMembership(() => supply.read(fixture.workspaceId, ctx));
    expect(afterFailedAudit).toMatchObject({
      state: 'configured',
      url: REPO_URL,
      active: false,
    });
    expect(syncReadSpy).not.toHaveBeenCalled();

    // 6. Corrupt/unreadable catalog stays distinct from absent ('unavailable', never 'empty').
    const catalogPath = join(
      fixture.dataRoot,
      'workspaces',
      fixture.workspaceId,
      'config',
      'data-sources.jsonc'
    );
    writeFileSync(catalogPath, '{corrupt jsonc!!!', 'utf8');
    const corruptView = await runWithMembership(() => supply.read(fixture.workspaceId, ctx));
    expect(corruptView).toEqual({ state: 'unavailable' });
  });

  it('A3: refuses repository supply during a held Workspace freeze without changing catalog, and makes freeze wait for an admitted writer', async () => {
    const ownerId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId]);
    fixtures.push(fixture);
    seedSupplyConfig(fixture, ownerId);
    // Close direct workspace SQLite handle so real withWorkspaceFreeze can acquire clean hold.
    fixture.workspace.close();

    const runtimeConfig = createRuntimeConfigManager({ dataRoot: fixture.dataRoot });
    const supply = createWorkspaceRepositoryOperations({
      dataRoot: fixture.dataRoot,
      runtimeConfig,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    const client = getCoreStorageClient(fixture.dataRoot);
    const catalogPath = join(
      fixture.dataRoot,
      'workspaces',
      fixture.workspaceId,
      'config',
      'data-sources.jsonc'
    );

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

    // 1. Held freeze refuses writer with 409 workspace_frozen and leaves catalog untouched.
    // Populate membership context BEFORE holding the freeze (mirroring an admitted request).
    vi.spyOn(repositoryRef, 'resolveRepositoryCommit').mockResolvedValue(COMMIT_1);
    await runWithMembership(async () => {
      await client.withWorkspaceFreeze(fixture.workspaceId, async () => {
        await expect(
          supply.operations['workspace.repository-supply'](
            { workspaceId: fixture.workspaceId, url: REPO_URL, expectedRevision: null },
            makeContext(ownerId)
          )
        ).rejects.toMatchObject({ code: 'workspace_frozen', status: 409 });
      });
    });
    expect(existsSync(catalogPath)).toBe(false);

    // 2. Freeze started while writer is admitted inside enterWorkspace waits until publication finishes!
    let freezeEnteredEarly = false;
    let saveFinished = false;
    let freezePromise: Promise<void> | undefined;
    const origAudit = auditEvents.recordWorkspaceAuditEvent;
    const auditSpy = vi
      .spyOn(auditEvents, 'recordWorkspaceAuditEvent')
      .mockImplementation(async (root, input) => {
        // Trigger freeze AFTER file write and BEFORE Audit + activation complete.
        freezePromise = client.withWorkspaceFreeze(fixture.workspaceId, async () => {
          if (!saveFinished) freezeEnteredEarly = true;
        });
        await new Promise((res) => setTimeout(res, 40));
        return origAudit(root, input);
      });

    const saved = await runWithMembership(() =>
      supply.operations['workspace.repository-supply'](
        { workspaceId: fixture.workspaceId, url: REPO_URL, expectedRevision: null },
        makeContext(ownerId)
      )
    );
    saveFinished = true;
    auditSpy.mockRestore();
    expect(saved.active).toBe(true);
    expect(freezePromise).toBeDefined();
    await freezePromise;
    expect(freezeEnteredEarly).toBe(false);
    expect(readFileSync(catalogPath, 'utf8')).toContain(COMMIT_1);
  });

  it('B1: shares one pure source Policy decision between attachment and Worker admission for unrelated Workspaces and future Threads', async () => {
    const ownerId = allocateEntityId('usr');
    const unrelatedWsId = allocateEntityId('ws');
    const threadId = allocateEntityId('th');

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

    // 1. Unrelated Workspace Policy statement in server.jsonc does NOT block attachment or Worker admission.
    const fixtureAllowed = createStorageFixture([ownerId]);
    fixtures.push(fixtureAllowed);
    seedSupplyConfig(fixtureAllowed, ownerId, { serverPolicy: unrelatedWorkspacePolicy });
    const admittedRevision = policyDigest(unrelatedWorkspacePolicy);
    await recordProductPermissionDecision({
      coreDb: { dataRoot: fixtureAllowed.dataRoot },
      decisionId: allocateEntityId('pd'),
      ownerScope: 'server',
      policyEngineVersion: 'openkit-policy-kernel:v1',
      policySnapshotId: admittedRevision,
      subjectSummary: { kind: 'human', id: ownerId },
      action: 'workspace.configure',
      resourceSummary: { kind: 'policy-document', policyRevision: admittedRevision },
      contextSummary: { operation: 'policy.write' },
      result: 'allow',
      reasonCode: 'policy_write_admitted',
      enforcementPoint: 'administration.configuration.apply',
    });
    const configAllowed = createRuntimeConfigManager({ dataRoot: fixtureAllowed.dataRoot });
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
    const attached = await withWorkerWorkspaceMembership(
      { dataRoot: fixtureAllowed.dataRoot },
      {
        mode: 'workspace',
        workspaceId: fixtureAllowed.workspaceId,
        actor: { kind: 'local', userId: ownerId },
      },
      () =>
        supplyAllowed.operations['workspace.repository-supply'](
          { workspaceId: fixtureAllowed.workspaceId, url: REPO_URL, expectedRevision: null },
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
    seedSupplyConfig(fixtureBlocked, ownerId, { serverPolicy: sameWorkspaceAdmittedPolicy });
    const blockedRevision = policyDigest(sameWorkspaceAdmittedPolicy);
    await recordProductPermissionDecision({
      coreDb: { dataRoot: fixtureBlocked.dataRoot },
      decisionId: allocateEntityId('pd'),
      ownerScope: 'server',
      policyEngineVersion: 'openkit-policy-kernel:v1',
      policySnapshotId: blockedRevision,
      subjectSummary: { kind: 'human', id: ownerId },
      action: 'workspace.configure',
      resourceSummary: { kind: 'policy-document', policyRevision: blockedRevision },
      contextSummary: { operation: 'policy.write' },
      result: 'allow',
      reasonCode: 'policy_write_admitted',
      enforcementPoint: 'administration.configuration.apply',
    });
    const configBlocked = createRuntimeConfigManager({ dataRoot: fixtureBlocked.dataRoot });

    const supplyBlocked = createWorkspaceRepositoryOperations({
      dataRoot: fixtureBlocked.dataRoot,
      runtimeConfig: configBlocked,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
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
            { workspaceId: fixtureBlocked.workspaceId, url: REPO_URL, expectedRevision: null },
            makeContext(ownerId)
          )
      )
    ).rejects.toMatchObject({ code: 'workspace_repository_policy_blocked', status: 409 });
  });
});
