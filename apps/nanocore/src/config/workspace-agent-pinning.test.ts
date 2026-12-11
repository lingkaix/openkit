import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { OperationId } from '@openkit/app-api-schemas';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from '../auth/access-token-store.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createApp } from '../test-support/app.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { operationRequest } from '../test-support/operation-request.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { readDefaultKnowledgeBaseId } from './knowledge-base.js';
import { createRuntimeConfigManager } from './runtime-config.js';

const cleanups: (() => void)[] = [];
const workspaceFileId = 'workspaces/ws_00000000-0000-7000-8000-000000000001/workspace.jsonc';
const unrelatedBinding = { agentId: 'agent_kept', profileId: 'default', skills: [] };

afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** Uses real file, reload, authorization and catalog owners; inference supply is fixture-owned. */
async function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-pin-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  cleanups.push(() => {
    coreDb.sqlite.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  const store = await createDemoStore({ dataRoot });
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  });
  const thread = await store.createThread(
    'ws_00000000-0000-7000-8000-000000000001',
    'Pin admission'
  );
  const write = (relativePath: string, content: string) => {
    const path = join(dataRoot, relativePath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    return path;
  };
  const candidate = createTestAgentSetup({ agentId: 'agent_candidate' }).manifest;
  candidate.profiles.push({ id: 'review', instructionsRef: 'review', skills: [], mcp: [] });
  const unavailable = createTestAgentSetup({
    agentId: 'agent_unavailable',
    logicalModelId: 'missing-model',
  }).manifest;
  for (const manifest of [
    candidate,
    unavailable,
    createTestAgentSetup({ agentId: 'agent_kept' }).manifest,
    createTestAgentSetup({ agentId: 'agent_default' }).manifest,
  ]) {
    write(`config/agents/${manifest.id}.agent.jsonc`, JSON.stringify(manifest));
  }
  write(
    'config/providers/fixture.provider.jsonc',
    JSON.stringify({
      schemaVersion: 1,
      id: 'agent-openrouter',
      displayName: 'Synthetic local inference supply',
      kind: 'local',
      vendor: 'openai',
      models: ['openai/gpt-5.2'],
    })
  );
  const gatewayBytes = JSON.stringify(createTestGatewayConfig());
  const gatewayPath = write('config/gateway.jsonc', gatewayBytes);
  const initialConfig = {
    schemaVersion: 1,
    workspace: {
      name: 'Pin conformance',
      defaultKnowledgeBaseId: readDefaultKnowledgeBaseId({
        dataRoot,
        scope: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      }),
      defaultAgentId: 'agent_default',
      agents: [unrelatedBinding, { agentId: 'agent_unavailable' }],
      roots: [],
    },
  };
  const workspacePath = write(
    'workspaces/ws_00000000-0000-7000-8000-000000000001/config/workspace.jsonc',
    JSON.stringify(initialConfig)
  );
  const manager = createRuntimeConfigManager({ dataRoot });
  const app = createApp({ dataRoot, coreDb, store, mode: 'server', runtimeConfigManager: manager });
  const admin = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    scope: 'server-admin',
    expiresAt: '2099-01-01T00:00:00.000Z',
    workspaceIds: [],
  });
  const member = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    scope: 'workspace',
    expiresAt: '2099-01-01T00:00:00.000Z',
    workspaceIds: ['ws_00000000-0000-7000-8000-000000000001'],
  });
  const noWorkspace = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    scope: 'workspace',
    expiresAt: '2099-01-01T00:00:00.000Z',
    workspaceIds: ['ws_00000000-0000-7000-8000-000000000002'],
  });
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Unexpected network effect.'));
  const createTurn = vi.spyOn(store, 'createTurn');
  const createSession = vi.spyOn(store, 'createAgentSession');
  const call = (id: OperationId, input: unknown = {}, secret = admin.secret) =>
    app.request(
      ...operationRequest(
        id,
        {},
        {
          headers: { authorization: `Bearer ${secret}` },
          body: JSON.stringify(input),
        }
      )
    );
  const read = async () => {
    const response = await call('runtime.file-read', { id: workspaceFileId });
    expect(response.status).toBe(200);
    return response.json() as Promise<{ file: { revision: string }; content: string }>;
  };
  const targets = async () => {
    const response = await call(
      'conversation.targets',
      { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      member.secret
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      targets: { targetRef: string; profileId: string | null; availability: string }[];
    };
    return body.targets.filter((target) => target.targetRef.startsWith('warm-worker:'));
  };
  const noWork = () => {
    expect(fetch).not.toHaveBeenCalled();
    expect(createTurn).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    expect(
      store.listThreadTurns(
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001'
      )
    ).toEqual([]);
    expect(store.listThreadTurns('ws_00000000-0000-7000-8000-000000000001', thread.id)).toEqual([]);
    expect(
      coreDb.sqlite.prepare('SELECT COUNT(*) AS count FROM scheduler_admission_entries').get()
    ).toEqual({ count: 0 });
  };
  return {
    admin,
    member,
    noWorkspace,
    coreDb,
    store,
    thread,
    manager,
    dataRoot,
    call,
    read,
    targets,
    noWork,
    workspacePath,
    gatewayPath,
    gatewayBytes,
  };
}

/** Changes only the selected binding in the exact file read from the registered owner. */
function pinContent(content: string, profileId: string | null) {
  const config = JSON.parse(content);
  config.workspace.agents = config.workspace.agents.filter(
    (binding: { agentId: string }) => binding.agentId !== 'agent_candidate'
  );
  if (profileId) config.workspace.agents.push({ agentId: 'agent_candidate', profileId });
  return JSON.stringify(config);
}

describe('Workspace Agent pins through existing runtime configuration', () => {
  it('keeps general inventory broad and applies exact-revision pin, profile change and unpin only after reload', async () => {
    const f = await fixture();
    const inventory = await f.call('agent.list', {}, f.member.secret);
    expect(inventory.status).toBe(200);
    expect((await inventory.json()).items).toContainEqual(
      expect.objectContaining({ id: 'agent_candidate' })
    );
    expect(await f.targets()).not.toContainEqual(
      expect.objectContaining({ targetRef: 'warm-worker:agent_candidate:default' })
    );
    expect(await f.targets()).toContainEqual(
      expect.objectContaining({
        targetRef: 'warm-worker:agent_default:default',
        availability: 'available',
      })
    );
    const files = await f.call('runtime.file-list');
    expect(files.status).toBe(200);
    expect((await files.json()).files).toContainEqual(
      expect.objectContaining({ id: workspaceFileId, kind: 'workspace' })
    );
    const original = await f.read();
    const content = pinContent(original.content, 'review');
    const validation = await f.call('runtime.validate', {
      files: [{ id: workspaceFileId, content }],
    });
    expect(validation.status).toBe(200);
    expect(await validation.json()).toMatchObject({ valid: true });
    expect(readFileSync(f.workspacePath, 'utf8')).toBe(original.content);
    const update = await f.call('runtime.file-update', {
      id: workspaceFileId,
      kind: 'workspace',
      expectedRevision: original.file.revision,
      content,
    });
    expect(update.status).toBe(200);
    expect((await f.read()).content).toBe(content);
    expect(await f.targets()).not.toContainEqual(
      expect.objectContaining({ targetRef: 'warm-worker:agent_candidate:review' })
    );
    const stale = await f.call('runtime.file-update', {
      id: workspaceFileId,
      kind: 'workspace',
      expectedRevision: original.file.revision,
      content: original.content,
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'config_revision_conflict' });
    expect(readFileSync(f.workspacePath, 'utf8')).toBe(content);
    const reload = await f.call('runtime.reload', { mode: 'safe' });
    expect(reload.status).toBe(200);
    expect(await reload.json()).toMatchObject({ status: 'applied' });
    expect(await f.targets()).toContainEqual(
      expect.objectContaining({
        targetRef: 'warm-worker:agent_candidate:review',
        profileId: 'review',
        availability: 'available',
      })
    );
    const restarted = createRuntimeConfigManager({ dataRoot: f.dataRoot });
    const restartedApp = createApp({
      dataRoot: f.dataRoot,
      coreDb: f.coreDb,
      store: f.store,
      mode: 'server',
      runtimeConfigManager: restarted,
    });
    const restartedTargets = await restartedApp.request(
      '/api/app/operations/conversation.targets',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${f.member.secret}`, 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: 'ws_00000000-0000-7000-8000-000000000001' }),
      }
    );
    expect(restartedTargets.status).toBe(200);
    expect((await restartedTargets.json()).targets).toContainEqual(
      expect.objectContaining({
        targetRef: 'warm-worker:agent_candidate:review',
        profileId: 'review',
        availability: 'available',
      })
    );
    for (const profileId of ['default', null]) {
      const current = await f.read();
      const next = pinContent(current.content, profileId);
      expect(
        (
          await f.call('runtime.file-update', {
            id: workspaceFileId,
            kind: 'workspace',
            expectedRevision: current.file.revision,
            content: next,
          })
        ).status
      ).toBe(200);
      expect(JSON.parse((await f.read()).content).workspace.agents).toContainEqual(
        unrelatedBinding
      );
      expect(await (await f.call('runtime.reload', { mode: 'safe' })).json()).toMatchObject({
        status: 'applied',
      });
      const selected = (await f.targets()).filter((target) =>
        target.targetRef.startsWith('warm-worker:agent_candidate:')
      );
      expect(selected).toEqual(
        profileId
          ? [
              expect.objectContaining({
                targetRef: 'warm-worker:agent_candidate:default',
                profileId: 'default',
                availability: 'available',
              }),
            ]
          : []
      );
    }
    const staleTarget = await f.call(
      'conversation.submit',
      {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: f.thread.id,
        requestId: '0190f4c8-0000-7000-8000-000000000135',
        input: 'Inspect the selected work.',
        targetRef: 'warm-worker:agent_candidate:default',
        artifactRefs: [],
      },
      f.member.secret
    );
    expect(staleTarget.status, await staleTarget.clone().text()).toBe(409);
    expect(await staleTarget.json()).toMatchObject({ code: 'target_missing' });
    f.noWork();
  });

  it('keeps persisted pin separate from last-known-good catalog after a failed reload', async () => {
    const f = await fixture();
    const original = await f.read();
    const before = await f.targets();
    const content = pinContent(original.content, 'review');
    expect(
      (
        await f.call('runtime.file-update', {
          id: workspaceFileId,
          kind: 'workspace',
          expectedRevision: original.file.revision,
          content,
        })
      ).status
    ).toBe(200);
    // A different configuration file can fail after the Workspace write has committed.
    writeFileSync(f.gatewayPath, '{');
    const version = f.manager.current().version;
    const reload = await f.call('runtime.reload', { mode: 'safe' });
    expect(reload.status).toBe(200);
    expect(await reload.json()).toMatchObject({ status: 'failed' });
    expect(f.manager.current().version).toBe(version);
    expect((await f.read()).content).toBe(content);
    expect(await f.targets()).toEqual(before);
    writeFileSync(f.gatewayPath, f.gatewayBytes);
    expect(await (await f.call('runtime.reload', { mode: 'safe' })).json()).toMatchObject({
      status: 'applied',
    });
    expect(await f.targets()).toContainEqual(
      expect.objectContaining({
        targetRef: 'warm-worker:agent_candidate:review',
        availability: 'available',
      })
    );
    f.noWork();
  });

  it('rechecks administrator authority and refuses unavailable or unauthorized supply before work', async () => {
    const f = await fixture();
    const original = await f.read();
    const update = {
      id: workspaceFileId,
      kind: 'workspace',
      expectedRevision: original.file.revision,
      content: pinContent(original.content, 'review'),
    };
    const member = await f.call('runtime.file-update', update, f.member.secret);
    expect(member.status).toBe(403);
    expect(readFileSync(f.workspacePath, 'utf8')).toBe(original.content);
    revokeOpenKitAccessTokenRecord(f.coreDb, f.admin.tokenId);
    const revoked = await f.call('runtime.file-update', update);
    expect(revoked.status).toBe(401);
    expect(readFileSync(f.workspacePath, 'utf8')).toBe(original.content);
    const unauthorized = await f.call(
      'conversation.targets',
      { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      f.noWorkspace.secret
    );
    expect(unauthorized.status).toBe(403);
    const inventory = await f.call('agent.list', {}, f.noWorkspace.secret);
    expect(inventory.status).toBe(200);
    expect((await inventory.json()).items).toEqual([]);
    const unauthorizedSubmit = await f.call(
      'conversation.submit',
      {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: f.thread.id,
        requestId: '0190f4c8-0000-7000-8000-000000000136',
        input: 'Inspect the selected work.',
        targetRef: 'warm-worker:agent_default:default',
        artifactRefs: [],
      },
      f.noWorkspace.secret
    );
    expect(unauthorizedSubmit.status).toBe(403);
    expect(await f.targets()).toContainEqual(
      expect.objectContaining({
        targetRef: 'warm-worker:agent_unavailable:default',
        availability: 'unavailable',
      })
    );
    const submit = await f.call(
      'conversation.submit',
      {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: f.thread.id,
        requestId: '0190f4c8-0000-7000-8000-000000000134',
        input: 'Inspect the selected work.',
        targetRef: 'warm-worker:agent_unavailable:default',
        artifactRefs: [],
      },
      f.member.secret
    );
    expect(submit.status, await submit.clone().text()).toBe(409);
    expect(await submit.json()).toMatchObject({ code: 'target_unavailable' });
    expect(readFileSync(f.workspacePath, 'utf8')).toBe(original.content);
    f.noWork();
  });
});

/** Changes one authored preference without creating a grant or claiming Login eligibility. */
function preferredGrantContent(content: string, vaultGrantId: string): string {
  const config = JSON.parse(content);
  const binding = config.workspace.agents.find(
    (agent: { agentId: string }) => agent.agentId === 'agent_kept'
  );
  if (!binding) throw new Error('The existing Agent binding is required.');
  binding.credentialBindings = [{ requirementId: 'codex-login', vaultGrantId }];
  return JSON.stringify(config);
}

/** Reads the actual Workspace Audit after the public file operation returns. */
function readPreferredGrantAudit(dataRoot: string) {
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
  try {
    return listWorkspaceAuditEvents(workspaceDb, workspaceId).filter(
      (event) => event.action === 'workspace.credential-binding.update'
    );
  } finally {
    workspaceDb.sqlite.close();
  }
}

// Amendment 2: an administrator's saved preference needs the existing publication Audit.
// This checks saved publication; it does not claim loaded selection or grant-use authority.
describe('Workspace credential preference publication Audit', () => {
  it('records the exact administrator, requirement, old/new grants and Kernel outcome after replacement', async () => {
    const f = await fixture();
    const previousGrantId = 'grant_00000000-0000-7000-8000-000000000091';
    const nextGrantId = 'grant_00000000-0000-7000-8000-000000000092';
    const original = await f.read();
    const firstContent = preferredGrantContent(original.content, previousGrantId);
    const first = await f.call('runtime.file-update', {
      id: workspaceFileId,
      kind: 'workspace',
      expectedRevision: original.file.revision,
      content: firstContent,
    });
    expect(first.status).toBe(200);
    const selected = await f.read();
    expect(selected.content).toBe(firstContent);
    const before = readPreferredGrantAudit(f.dataRoot);
    const originalIds = new Set(before.map((event) => event.id));
    const replacement = preferredGrantContent(selected.content, nextGrantId);
    const update = await f.call('runtime.file-update', {
      id: workspaceFileId,
      kind: 'workspace',
      expectedRevision: selected.file.revision,
      content: replacement,
    });

    // OLD must reach a real saved replacement before the missing Audit can decide this row.
    expect(update.status).toBe(200);
    expect(readFileSync(f.workspacePath, 'utf8')).toBe(replacement);
    expect((await f.read()).content).toBe(replacement);
    const added = readPreferredGrantAudit(f.dataRoot).filter((event) => !originalIds.has(event.id));
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      actor: { kind: 'user', id: f.admin.record.ownerUserId },
      authentication: { credentialKind: 'token', credentialId: f.admin.tokenId },
      agentId: 'agent_kept',
      vaultGrantId: nextGrantId,
      permissionDecisionId: null,
      resource: 'workspace-credential-binding:agent_kept:codex-login',
      outcome: 'succeeded',
    });
    expect(added[0]?.summary).toContain(previousGrantId);
    expect(added[0]?.summary).toContain(nextGrantId);
    expect(added[0]?.summary).toMatch(/\bkernel\b.*\ballowed\b/i);
    f.noWork();
  });

  it('does not report a binding change for identical/unrelated edits or refused/unwritten input', async () => {
    const f = await fixture();
    const previousGrantId = 'grant_00000000-0000-7000-8000-000000000091';
    const nextGrantId = 'grant_00000000-0000-7000-8000-000000000092';
    const original = await f.read();
    const first = await f.call('runtime.file-update', {
      id: workspaceFileId,
      kind: 'workspace',
      expectedRevision: original.file.revision,
      content: preferredGrantContent(original.content, previousGrantId),
    });
    expect(first.status).toBe(200);
    const selected = await f.read();
    const before = readPreferredGrantAudit(f.dataRoot);
    const unchanged = await f.call('runtime.file-update', {
      id: workspaceFileId,
      kind: 'workspace',
      expectedRevision: selected.file.revision,
      content: selected.content,
    });
    expect(unchanged.status).toBe(200);
    expect(readPreferredGrantAudit(f.dataRoot)).toEqual(before);

    const unrelated = JSON.parse(selected.content);
    unrelated.workspace.name = 'Renamed without changing credential preference';
    const unrelatedContent = JSON.stringify(unrelated);
    const rename = await f.call('runtime.file-update', {
      id: workspaceFileId,
      kind: 'workspace',
      expectedRevision: selected.file.revision,
      content: unrelatedContent,
    });
    expect(rename.status).toBe(200);
    const current = await f.read();
    expect(current.content).toBe(unrelatedContent);
    expect(current.file.revision).not.toBe(selected.file.revision);
    expect(readPreferredGrantAudit(f.dataRoot)).toEqual(before);

    const replacement = preferredGrantContent(current.content, nextGrantId);
    const denied = await f.call(
      'runtime.file-update',
      {
        id: workspaceFileId,
        kind: 'workspace',
        expectedRevision: current.file.revision,
        content: replacement,
      },
      f.member.secret
    );
    expect(denied.status).toBe(403);
    expect(readFileSync(f.workspacePath, 'utf8')).toBe(unrelatedContent);
    expect(readPreferredGrantAudit(f.dataRoot)).toEqual(before);

    const stale = await f.call('runtime.file-update', {
      id: workspaceFileId,
      kind: 'workspace',
      expectedRevision: selected.file.revision,
      content: replacement,
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'config_revision_conflict' });
    expect(readFileSync(f.workspacePath, 'utf8')).toBe(unrelatedContent);
    expect(readPreferredGrantAudit(f.dataRoot)).toEqual(before);

    const invalid = await f.call('runtime.file-update', {
      id: workspaceFileId,
      kind: 'workspace',
      expectedRevision: current.file.revision,
      content: '{',
    });
    expect(invalid.status).toBe(400);
    expect(readFileSync(f.workspacePath, 'utf8')).toBe(unrelatedContent);
    expect(readPreferredGrantAudit(f.dataRoot)).toEqual(before);
    f.noWork();
  });
});
