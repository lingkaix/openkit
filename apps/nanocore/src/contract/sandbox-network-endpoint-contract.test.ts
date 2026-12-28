// openkit-test-platform: posix
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256Hex } from '@openkit/protocol/digest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Caller, type Core, disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  type Author,
  type OutsideHost,
  openBeforeTheHost,
  openWorkers,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
} from '../test-support/outside-host.js';
import { openOperator } from '../test-support/stored-credentials.js';

const AGENT_FILE = 'agents/codex.agent.jsonc';

// biome-ignore lint/suspicious/noExplicitAny: Authored JSONC configuration under test.
type Json = any;

async function editJson(path: string, change: (doc: Json) => void): Promise<void> {
  const doc = JSON.parse(await readFile(path, 'utf8'));
  change(doc);
  await writeFile(path, `${JSON.stringify(doc, null, 2)}\n`);
}

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

async function assertNonPublicDraftRefused(
  core: Core,
  operator: Caller,
  id: string,
  kind: 'agent' | 'workspace',
  draft: Json,
  revision: string
) {
  const content = `${JSON.stringify(draft, null, 2)}\n`;
  const validated = ok(await core.call('runtime.validate', { files: [{ id, content }] }, operator));
  expect(validated.valid).toBe(false);
  expect(validated.diagnostics).toContainEqual(
    expect.objectContaining({
      code: `invalid_${kind}_config`,
      jsonPath: expect.stringMatching(/\.network\[\d+\]\.host$/),
      message: expect.stringContaining('cannot target private or non-public network hosts'),
    })
  );
  const refused = await core.call(
    'runtime.file-update',
    { id, kind, content, expectedRevision: revision },
    operator
  );
  expect(refused).toMatchObject({ status: 400, body: { code: 'config_file_invalid' } });
  expect(refused.raw).toContain('cannot target private or non-public network hosts');
}

async function createThread(core: Core) {
  const { workspaceId, owner } = seed.team;
  return ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'Work', visibility: 'workspace' },
      owner.session
    )
  ).id;
}

async function assertRefusedBeforeHostEffect(
  core: Core,
  host: OutsideHost,
  threadId: string,
  code: 'task_mode_not_delegated' | 'recovery_required'
) {
  const { workspaceId, owner } = seed.team;
  const refused = await core.call(
    'task.start',
    { workspaceId, threadId, agentId: WORKER_AGENT, input: 'Do the work.' },
    owner.session
  );
  expect(refused).toMatchObject({ status: 409, body: { code } });
  expect(host.turns).toEqual([]);
}

describe('Sandbox network endpoint contract (A-SBX-5, A-SBX-7, DA-1)', () => {
  it('excludes the stored Agent with a non-public host and refuses unrelated edits, new grants and Tasks', async () => {
    const retainedGrant = {
      id: 'legacy-cgnat-service',
      host: '100.64.0.1',
      port: 443,
      protocol: 'rest',
      binaries: ['/usr/local/bin/node'],
      access: 'read-only',
      purpose: 'Retained grant witness.',
      scope: 'session',
    };
    const author: Author = async (dataRoot) => {
      await editJson(join(dataRoot, 'config', AGENT_FILE), (agent) => {
        agent.sandbox.network.push(retainedGrant);
      });
    };

    const { core, host } = await openWorkers(seed, author);
    const operator: Caller = await openOperator(core, seed.team.administrator);

    const listed = ok(await core.call('agent.list', {}, seed.team.owner.session));
    expect(listed.items.some((a: Json) => a.id === WORKER_AGENT)).toBe(false);

    // Raw text is still available for repair, but the invalid manifest cannot be applied.
    const read1 = ok(await core.call('runtime.file-read', { id: AGENT_FILE }, operator));
    const editedDoc = JSON.parse(read1.content);
    expect(editedDoc.sandbox.network.at(-1)).toEqual(retainedGrant);
    editedDoc.displayName = 'Codex Updated Name';
    await assertNonPublicDraftRefused(
      core,
      operator,
      AGENT_FILE,
      'agent',
      editedDoc,
      read1.file.revision
    );

    // Isolate the new invalid grant so the retained one cannot cause this refusal.
    const withNewBadGrant = structuredClone(editedDoc);
    withNewBadGrant.sandbox.network.pop();
    withNewBadGrant.sandbox.network.push({
      id: 'new-gateway-alias',
      host: 'host.openshell.internal',
      port: 443,
      protocol: 'rest',
      binaries: ['/usr/local/bin/node'],
      access: 'read-only',
      purpose: 'Should be refused at write.',
      scope: 'session',
    });

    await assertNonPublicDraftRefused(
      core,
      operator,
      AGENT_FILE,
      'agent',
      withNewBadGrant,
      read1.file.revision
    );
    expect(ok(await core.call('runtime.file-read', { id: AGENT_FILE }, operator))).toMatchObject({
      content: read1.content,
      file: { revision: read1.file.revision },
    });
    await assertRefusedBeforeHostEffect(
      core,
      host,
      await createThread(core),
      'task_mode_not_delegated'
    );
  });

  it('refuses non-public Workspace grants on write and quarantines the stored Workspace before dispatch', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const workspaceFileId = `workspaces/${workspaceId}/workspace.jsonc`;
    const workspaceDiskPath = `workspaces/${workspaceId}/config/workspace.jsonc`;
    const retainedWorkspaceGrant = {
      id: 'legacy-gateway-alias',
      host: 'host.openshell.internal',
      port: 443,
      protocol: 'rest',
      binaries: ['/usr/local/bin/node'],
      access: 'read-only',
      purpose: 'Retained workspace grant witness.',
      scope: 'session',
    };

    // Exercise validation and publication while the Workspace is still admitted.
    const { core: healthy } = await openBeforeTheHost(seed);
    const threadId = await createThread(healthy);
    const admin = await openOperator(healthy, administrator);
    const original = ok(await healthy.call('runtime.file-read', { id: workspaceFileId }, admin));
    const editedDoc = JSON.parse(original.content);
    editedDoc.workspace.agents = [
      { agentId: WORKER_AGENT, sandbox: { filesystem: [], network: [retainedWorkspaceGrant] } },
    ];
    const retainedContent = `${JSON.stringify(editedDoc, null, 2)}\n`;
    editedDoc.workspace.assistant = {
      ...(editedDoc.workspace.assistant ?? {}),
      repositoryInspection: { enabled: true, excludedPaths: ['notes'] },
    };

    await assertNonPublicDraftRefused(
      healthy,
      admin,
      workspaceFileId,
      'workspace',
      editedDoc,
      original.file.revision
    );
    const withNewBadGrant = structuredClone(editedDoc);
    withNewBadGrant.workspace.agents[0].sandbox.network = [];
    withNewBadGrant.workspace.agents[0].sandbox.network.push({
      id: 'new-cgnat-workspace-grant',
      host: '100.64.0.2',
      port: 443,
      protocol: 'rest',
      binaries: ['/usr/local/bin/node'],
      access: 'read-only',
      purpose: 'Should be refused at write.',
      scope: 'session',
    });

    await assertNonPublicDraftRefused(
      healthy,
      admin,
      workspaceFileId,
      'workspace',
      withNewBadGrant,
      original.file.revision
    );
    expect(
      ok(await healthy.call('runtime.file-read', { id: workspaceFileId }, admin))
    ).toMatchObject({
      content: original.content,
      file: { revision: original.file.revision },
    });
    await healthy.stop();

    const { core, host } = await openWorkers(
      { ...seed, team: { ...seed.team, dataRoot: healthy.dataRoot } },
      async (root) => {
        await writeFile(join(root, workspaceDiskPath), retainedContent);
      }
    );
    const operator = await openOperator(core, administrator);
    const workspaces = ok(await core.call('workspace.list', {}, owner.session));
    expect(workspaces.items.some((w: Json) => w.workspace.id === workspaceId)).toBe(false);
    const read = await core.call('runtime.file-read', { id: workspaceFileId }, operator);
    expect(read).toMatchObject({ status: 400, body: { code: 'config_path_not_allowed' } });
    const edit = await core.call(
      'runtime.file-update',
      {
        id: workspaceFileId,
        kind: 'workspace',
        content: JSON.stringify(editedDoc, null, 2),
        expectedRevision: `sha256:${sha256Hex(retainedContent)}`,
      },
      operator
    );
    expect(edit).toMatchObject({ status: 400, body: { code: 'config_path_not_allowed' } });
    await assertRefusedBeforeHostEffect(core, host, threadId, 'recovery_required');
    expect(await readFile(join(core.dataRoot, workspaceDiskPath), 'utf8')).toBe(retainedContent);
  });
});
