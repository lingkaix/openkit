// openkit-test-platform: posix
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Caller, type Core, disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  type Author,
  endOfTask,
  type OutsideHost,
  openWorkers,
  seedWorkers,
  startTask,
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

async function assertTurnRefusedBeforeHostEffect(
  core: Core,
  host: OutsideHost,
  expectedGrantId: string,
  expectedHost: string
): Promise<void> {
  const { workspaceId, owner } = seed.team;
  const task = await startTask(core, workspaceId, owner);
  const { status, error } = await endOfTask(core, host, task, owner);
  expect(status).toBe('failed');
  expect(host.turns.filter(({ lineage }) => lineage.turnId === task.turnId)).toEqual([]);
  expect(error.message).toContain(expectedGrantId);
  expect(error.message).toContain(expectedHost);
  expect(error.message).toContain('which is not public');
  expect(error.message).toMatch(/public addresses only/i);
  expect(error.message).toContain('Remove the grant from the Agent or name a public host.');
}

describe('Sandbox network endpoint contract (A-SBX-5, A-SBX-7, DA-1)', () => {
  it('keeps a stored Agent file with a non-public host readable and editable on unrelated fields while refusing Turns and new non-public writes', async () => {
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

    // Stored Agent stays loaded and listed (never dropped with agent.invalid_manifest).
    const listed = ok(await core.call('agent.list', {}, seed.team.owner.session));
    expect(listed.items.some((a: Json) => a.id === WORKER_AGENT)).toBe(true);

    // Editing an unrelated field on the retained Agent file succeeds.
    const read1 = ok(await core.call('runtime.file-read', { id: AGENT_FILE }, operator));
    const editedDoc = JSON.parse(read1.content);
    editedDoc.displayName = 'Codex Updated Name';
    const editedContent = `${JSON.stringify(editedDoc, null, 2)}\n`;
    const updated = ok(
      await core.call(
        'runtime.file-update',
        {
          id: AGENT_FILE,
          kind: 'agent',
          content: editedContent,
          expectedRevision: read1.file.revision,
        },
        operator
      )
    );
    expect(updated.file.revision).not.toBe(read1.file.revision);

    // Adding a NEW non-public grant is refused at validate and write time.
    const withNewBadGrant = JSON.parse(editedContent);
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
    const badContent = `${JSON.stringify(withNewBadGrant, null, 2)}\n`;
    const validated = ok(
      await core.call(
        'runtime.validate',
        { files: [{ id: AGENT_FILE, content: badContent }] },
        operator
      )
    );
    expect(validated.valid).toBe(false);
    expect(
      validated.diagnostics.some(
        (d: Json) =>
          d.code === 'invalid_sandbox_network_host' &&
          d.message.includes('new-gateway-alias') &&
          d.message.includes('host.openshell.internal') &&
          d.message.includes('Remove the grant or name a public host.')
      )
    ).toBe(true);

    const writeRefused = await core.call(
      'runtime.file-update',
      {
        id: AGENT_FILE,
        kind: 'agent',
        content: badContent,
        expectedRevision: updated.file.revision,
      },
      operator
    );
    expect(writeRefused.status).toBe(400);
    expect(writeRefused.raw).toContain('new-gateway-alias');
    expect(writeRefused.raw).toContain('host.openshell.internal');

    // Starting a Turn that would use the retained non-public grant is refused before any Host effect.
    await assertTurnRefusedBeforeHostEffect(core, host, 'legacy-cgnat-service', '100.64.0.1');
  });

  it('keeps a stored workspace.jsonc with a non-public grant unquarantined and editable on unrelated fields while refusing Turns using that grant', async () => {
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
    const author: Author = async (dataRoot) => {
      await editJson(join(dataRoot, workspaceDiskPath), (file) => {
        file.workspace.agents = [
          {
            agentId: WORKER_AGENT,
            sandbox: {
              filesystem: [],
              network: [retainedWorkspaceGrant],
            },
          },
        ];
      });
    };

    const { core, host } = await openWorkers(seed, author);
    const operator: Caller = await openOperator(core, administrator);

    // Stored Workspace stays readable, unquarantined, and listed.
    const workspaces = ok(await core.call('workspace.list', {}, owner.session));
    expect(workspaces.items.some((w: Json) => w.workspace.id === workspaceId)).toBe(true);

    // Editing an unrelated field on workspace.jsonc succeeds without being blocked by the retained grant.
    const read1 = ok(await core.call('runtime.file-read', { id: workspaceFileId }, operator));
    const editedDoc = JSON.parse(read1.content);
    editedDoc.workspace.assistant = {
      ...(editedDoc.workspace.assistant ?? {}),
      repositoryInspection: { enabled: true, excludedPaths: ['notes'] },
    };
    const editedContent = `${JSON.stringify(editedDoc, null, 2)}\n`;
    const updated = ok(
      await core.call(
        'runtime.file-update',
        {
          id: workspaceFileId,
          kind: 'workspace',
          content: editedContent,
          expectedRevision: read1.file.revision,
        },
        operator
      )
    );
    expect(updated.file.revision).not.toBe(read1.file.revision);

    // Adding a NEW non-public grant to workspace.jsonc is refused at write time.
    const withNewBadGrant = JSON.parse(editedContent);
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
    const writeRefused = await core.call(
      'runtime.file-update',
      {
        id: workspaceFileId,
        kind: 'workspace',
        content: `${JSON.stringify(withNewBadGrant, null, 2)}\n`,
        expectedRevision: updated.file.revision,
      },
      operator
    );
    expect(writeRefused.status).toBe(400);
    expect(writeRefused.raw).toContain('new-cgnat-workspace-grant');
    expect(writeRefused.raw).toContain('100.64.0.2');

    // Starting a Turn using that Workspace binding is refused before any Host effect.
    await assertTurnRefusedBeforeHostEffect(
      core,
      host,
      'legacy-gateway-alias',
      'host.openshell.internal'
    );
  });
});
