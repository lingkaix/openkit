import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { createApp } from '../test-support/app.js';
import { FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { operationRequest } from '../test-support/operation-request.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from '../test-support/store.js';

const { resolveRepositoryCommit } = vi.hoisted(() => ({
  resolveRepositoryCommit: vi.fn(),
}));
vi.mock('./repository-ref.js', () => ({ resolveRepositoryCommit }));

const REPOSITORY_URL = 'https://github.com/example/project.git';
const PIN = 'a'.repeat(40);
const NEXT_PIN = 'b'.repeat(40);
const fixtures: Awaited<ReturnType<typeof fixture>>[] = [];

afterEach(async () => {
  resolveRepositoryCommit.mockReset();
  for (const f of fixtures.splice(0)) await disposeTestStore(f.dataRoot, f.coreDb);
});

/** Exercises the mounted JSON operation with real Workspace, catalog, publication and Audit owners. */
async function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-repository-'));
  const coreDb = createTestCoreDb(dataRoot);
  const store = createTestStore({ dataRoot });
  const manager = createRuntimeConfigManager({ dataRoot });
  const app = createApp({ coreDb, dataRoot, runtimeConfigManager: manager, store });
  const request = (operation: string, input: Record<string, unknown>) =>
    app.request(`/api/app/operations/${operation}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
  const created = await app.request(
    ...operationRequest(
      'workspace.create',
      {
        name: 'Repository test',
      },
      { headers: { 'x-openkit-request-id': randomUUID() } }
    )
  );
  expect(created.status, await created.clone().text()).toBe(201);
  const { id: workspaceId } = await created.json();
  expect(workspaceId).toEqual(expect.any(String));
  const call = (operation: string, fields: Record<string, unknown> = {}) =>
    request(operation, { workspaceId, ...fields });
  const filePath = join(dataRoot, 'workspaces', workspaceId, 'config', 'data-sources.jsonc');
  const f = { call, coreDb, dataRoot, filePath, manager, workspaceId };
  fixtures.push(f);
  return f;
}

it('PM1 and L0 save and activate one exact pin using the Workspace catalog and its redacted audit', async () => {
  const f = await fixture();
  const firstRead = await f.call('workspace.read');
  expect(await firstRead.json()).toMatchObject({
    repositorySupply: { state: 'empty', revision: null },
  });

  resolveRepositoryCommit.mockResolvedValueOnce(PIN).mockResolvedValueOnce(NEXT_PIN);
  const first = await f.call('workspace.repository-supply', {
    url: REPOSITORY_URL,
    branch: 'main',
    expectedRevision: null,
  });
  expect(first.status).toBe(200);
  const saved = await first.json();
  expect(saved).toEqual({
    state: 'configured',
    url: REPOSITORY_URL,
    revision: expect.any(String),
    active: true,
  });
  expect(resolveRepositoryCommit).toHaveBeenCalledWith(REPOSITORY_URL, 'main');
  expect(
    f.manager
      .current()
      .workspaceDataSourceCatalogs.find((entry) => entry.workspaceId === f.workspaceId)?.catalog
      .sources
  ).toMatchObject([{ kind: 'git', locator: { commit: PIN, url: REPOSITORY_URL } }]);

  const second = await f.call('workspace.repository-supply', {
    url: REPOSITORY_URL,
    branch: 'main',
    expectedRevision: saved.revision,
  });
  expect(second.status).toBe(200);
  const advanced = await second.json();
  expect(advanced.revision).not.toBe(saved.revision);
  expect(await (await f.call('workspace.read')).json()).toMatchObject({
    repositorySupply: advanced,
  });
  expect(JSON.parse(readFileSync(f.filePath, 'utf8')).sources[0].locator).toEqual({
    commit: NEXT_PIN,
    url: REPOSITORY_URL,
  });
  const auditResponse = await f.call('audit.workspace-list');
  expect(auditResponse.status).toBe(200);
  const audit = (await auditResponse.json()).auditEvents.filter(
    (event: { action: string }) => event.action === 'data_source_catalog.authority.update'
  );
  expect(audit).toHaveLength(2);
  expect(JSON.stringify(audit)).toContain('locator');
  expect(JSON.stringify(audit)).not.toContain(REPOSITORY_URL);
  expect(JSON.stringify(audit)).toContain(`Public commit: ${NEXT_PIN}.`);

  const stale = await f.call('workspace.repository-supply', {
    url: REPOSITORY_URL,
    branch: 'main',
    expectedRevision: saved.revision,
  });
  expect(stale.status).toBe(409);
  expect(resolveRepositoryCommit).toHaveBeenCalledTimes(2);
});

it('PM1 refuses unsafe URL and ref syntax before fetching or publishing configuration', async () => {
  const f = await fixture();
  for (const fields of [
    { url: 'https://example.test/project.git' },
    { url: 'https://token@github.com/example/project.git' },
    { branch: 'refs/tags/v1' },
    { branch: 'main*' },
    { branch: '-x' },
  ]) {
    const response = await f.call('workspace.repository-supply', {
      url: REPOSITORY_URL,
      expectedRevision: null,
      ...fields,
    });
    expect(response.status).toBe(400);
  }
  expect(resolveRepositoryCommit).not.toHaveBeenCalled();
  expect(existsSync(f.filePath)).toBe(false);
});

it('keeps unrelated saved configuration out of the Workspace activation', async () => {
  const f = await fixture();
  writeFileSync(join(f.dataRoot, 'config', 'server.jsonc'), 'corrupt draft');
  resolveRepositoryCommit.mockResolvedValueOnce(PIN);
  const response = await f.call('workspace.repository-supply', {
    url: REPOSITORY_URL,
    expectedRevision: null,
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ state: 'configured', active: true });
  expect(readFileSync(join(f.dataRoot, 'config', 'server.jsonc'), 'utf8')).toBe('corrupt draft');
});

it('L0 refuses a closed or foreign Workspace before resolving the branch', async () => {
  const f = await fixture();
  const input = { url: REPOSITORY_URL, expectedRevision: null };
  const foreign = await f.call('workspace.repository-supply', {
    ...input,
    workspaceId: 'ws_00000000-0000-7000-8000-000000000099',
  });
  expect(foreign.status).toBe(403);

  const gate = getControlStoreWorkerClient();
  await gate.closeWorkspaceMutations(f.dataRoot, f.workspaceId);
  try {
    const refused = await f.call('workspace.repository-supply', input);
    expect(refused.status, await refused.clone().text()).toBe(409);
  } finally {
    gate.reopenWorkspaceMutations(f.dataRoot, f.workspaceId);
  }
  expect(resolveRepositoryCommit).not.toHaveBeenCalled();
  expect(existsSync(f.filePath)).toBe(false);
});

it('uses the exact catalog revision when two Workspace requests resolve at the same time', async () => {
  const f = await fixture();
  const bothResolving = Promise.withResolvers<void>();
  const completeGit = Promise.withResolvers<string>();
  resolveRepositoryCommit.mockImplementation(() => {
    if (resolveRepositoryCommit.mock.calls.length === 2) bothResolving.resolve();
    return completeGit.promise;
  });

  const input = { url: REPOSITORY_URL, expectedRevision: null };
  const responses = [
    f.call('workspace.repository-supply', input),
    f.call('workspace.repository-supply', input),
  ];
  try {
    const reached = await Promise.race([
      bothResolving.promise.then(() => true),
      ...responses.map((response) => response.then(() => false)),
    ]);
    expect(reached).toBe(true);
  } finally {
    completeGit.resolve(PIN);
  }
  expect((await Promise.all(responses)).map(({ status }) => status).sort()).toEqual([200, 409]);
  expect(JSON.parse(readFileSync(f.filePath, 'utf8')).sources).toHaveLength(1);
});

/** Installs a Policy condition whose source intersection is unproved through the real reload owner. */
async function installSourcePolicy(f: Awaited<ReturnType<typeof fixture>>) {
  const owner = { kind: 'workspace', workspaceId: f.workspaceId };
  const container = { owner, kind: 'workspace', id: f.workspaceId };
  writeFileSync(
    join(f.dataRoot, 'config', 'server.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      policy: {
        mediation: {
          schemaVersion: 1,
          statements: [
            {
              id: 'source-tool-condition',
              author: { kind: 'human', id: FIXTURE_LOCAL_USER_ID },
              authority: { kind: 'human', userId: FIXTURE_LOCAL_USER_ID },
              authoredAt: '2026-11-17T00:00:00.000Z',
              state: 'active',
              lifetime: { anchor: container },
              kind: 'permission',
              effect: 'prohibit',
              grant: { kind: 'ordinary' },
              scope: {
                subjects: [{ kind: 'human', id: FIXTURE_LOCAL_USER_ID }],
                actions: ['tool.use'],
                resources: [
                  {
                    kind: 'mcp-tool',
                    workspaceId: f.workspaceId,
                    serverId: 'issues',
                    toolName: 'read',
                  },
                ],
              },
            },
          ],
        },
      },
    })
  );
  expect(await f.manager.reload({ dryRun: false, mode: 'safe' })).toMatchObject({
    status: 'applied',
  });
}

it.each(['before lookup', 'while resolving'] as const)(
  'PM1 blocks the first attachment when source Policy is unproved %s',
  async (when) => {
    const f = await fixture();
    if (when === 'before lookup') await installSourcePolicy(f);
    resolveRepositoryCommit.mockImplementation(async () => {
      await installSourcePolicy(f);
      return PIN;
    });
    const response = await f.call('workspace.repository-supply', {
      url: REPOSITORY_URL,
      expectedRevision: null,
    });
    expect(response.status, await response.clone().text()).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'workspace_repository_policy_blocked',
      message: expect.stringContaining('Ask an operator'),
    });
    expect(resolveRepositoryCommit).toHaveBeenCalledTimes(when === 'before lookup' ? 0 : 1);
    expect(existsSync(f.filePath)).toBe(false);
    expect(f.manager.current().workspaceDataSourceCatalogs).toEqual([]);
  }
);
