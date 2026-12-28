// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'jsonc-parser';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrangePolicy } from '../test-support/conversation-policy.js';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  fixtureRoot,
  neverInReplies,
  ok,
  openSession,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { issueToken } from '../test-support/outside-agent.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';
import { supplyCommands } from '../test-support/supply-commands.js';

let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
}, 120_000);
afterAll(disposeCores);

// A-POL-60, A-POL-80. The administrator is signed in through the public Web entry.
it('lets a signed-in administrator manage supply', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  await placeVaultKey(dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  const source = ok(
    await core.call(
      'runtime.file-read',
      { id: 'providers/openai-default.provider.jsonc' },
      team.administrator.session
    )
  );
  const response = await core.call(
    'vault.provider-api-key-set',
    {
      providerId: 'openai',
      expectedSecretRef: parse(source.content).secretRef,
      apiKey: `fixture-${randomUUID()}`,
    },
    team.administrator.session
  );
  expect(response.status).toBe(200);
  expect(ok(response)).toMatchObject({ configured: true, providerId: 'openai' });
  await core.stop();
}, 120_000);

// A-VLT-6, A-POL-60. Only the administrator receives the binding conflict.
it('refuses a stale provider reference without disclosing the current one', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  await placeVaultKey(dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  const administrator = team.administrator.session;
  const source = ok(
    await core.call(
      'runtime.file-read',
      { id: 'providers/openai-default.provider.jsonc' },
      administrator
    )
  );
  const { secretRef } = parse(source.content);
  expect(secretRef).toMatch(/^vault:\/\//);
  const apiKey = randomUUID();
  neverInReplies(apiKey, 'submitted provider key');
  const request = { providerId: 'openai', apiKey, expectedSecretRef: null };
  const operation = 'vault.provider-api-key-set';
  const denied = await core.call(operation, request, team.member.session);
  expect(denied.status).toBe(403);
  expect(JSON.stringify(denied.body)).not.toContain(secretRef);
  expect(denied.body.code).not.toBe('provider_api_key_reference_changed');
  const conflict = await core.call(operation, request, administrator);
  expect(conflict.status).toBe(409);
  expect(conflict.body).toMatchObject({
    code: 'provider_api_key_reference_changed',
    message:
      'The secret reference for provider "openai" changed. Reload the provider before saving the API key.',
  });
  expect(JSON.stringify(conflict.body)).not.toContain(secretRef);
  await core.stop();
}, 120_000);

async function refused(core: Core, actor: Caller, catalogOnly = false, statuses = [403]) {
  const calls = supplyCommands(team.workspaceId);
  for (const { id, input } of calls) {
    if (catalogOnly && !id.startsWith('catalog.')) continue;
    const reply = await core.call(id, input, actor);
    expect.soft(statuses, `${id} ${reply.body?.code}`).toContain(reply.status);
  }
}

// A-POL-60, A-POL-74, A-POL-80. Use the same authenticated session across a change in authority.
it('requires current administrator authority for every supply command', async () => {
  const { administrator, owner, member, workspaceId } = team;
  const dataRoot = await copyRoot(team.dataRoot);
  await placeVaultKey(dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  const before = await supplyState(core);
  for (const person of [owner, member]) await refused(core, person.session);
  for (const scope of ['user', 'workspace', 'workspace-readonly'] as const) {
    const issued = await issueToken(core, administrator, owner, {
      scope,
      workspaceIds: scope === 'user' ? [] : [workspaceId],
    });
    await refused(core, { authorization: `Bearer ${issued.token}` });
  }
  await refused(core, { authorization: `Bearer ${team.setup.token}` });
  expect(await supplyState(core)).toEqual(before);
  await core.stop();
}, 180_000);

it.each(['revoked', 'expired'])(
  'ends supply authority when the administrator Token is %s',
  async (ending) => {
    const { administrator, owner } = team;
    const dataRoot = await copyRoot(team.dataRoot);
    await placeVaultKey(dataRoot);
    let core = await startCore({ dataRoot, mode: 'server' });
    const elevated = await issueToken(core, administrator, owner, {
      scope: 'server-admin',
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    const elevatedSession = (await openSession(core, 'owner')).session;
    ok(await core.call('runtime.file-list', {}, elevatedSession));
    const requestId = randomUUID();
    const { workspaceId } = team;
    const { revision } = ok(
      await core.call('catalog.light-app-list', { workspaceId }, elevatedSession)
    );
    const proposal = {
      workspaceId,
      expectedRevision: revision,
      entryId: 'notes',
      selectDefault: true,
      displayName: 'Notes',
      definition: {
        format: 'openkit.light-app',
        schemaVersion: 1,
        title: 'Notes',
        purpose: 'Track notes.',
        collections: [
          {
            name: 'entries',
            type: 'base',
            description: 'Entries.',
            fields: [{ name: 'note', type: 'text', required: true, description: 'Note.' }],
            indexes: [],
          },
        ],
      },
    };
    const publish = () =>
      core.call('catalog.light-app-import', proposal, elevatedSession, requestId);
    const saved = ok(await publish());
    expect(saved.revision).toBe(revision + 1);
    expect(ok(await publish())).toEqual(saved);
    if (ending === 'revoked') {
      ok(
        await core.call(
          'credential.revoke',
          { kind: 'access-token', id: elevated.tokenId },
          administrator.session
        )
      );
    } else {
      await core.stop();
      core = await startCore({ dataRoot, mode: 'server', daysLater: 1 / 48 });
    }
    const before = await supplyState(core);
    const repeated = await publish();
    expect(repeated.status).toBe(403);
    expect(repeated.body.code).toBe('workspace_access_denied');
    expect(repeated.raw).not.toContain(saved.version.digest);
    await refused(core, elevatedSession);
    expect(await supplyState(core)).toEqual(before);
    await core.stop();
  },
  180_000
);

it('keeps the Workspace lifecycle check for a signed-in administrator', async () => {
  const { workspaceId, administrator, owner } = team;
  const core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
  expect(ok(await core.call('workspace.archive', { workspaceId }, owner.session)).state).toBe(
    'archived'
  );
  await refused(core, administrator.session, true, [403, 409]);
  await core.stop();
}, 120_000);

/** Compare both catalogs and configuration revisions without copying secret material. */
async function supplyState(core: Core) {
  const { administrator, workspaceId } = team;
  const read = async (id: string, input = {}) =>
    ok(await core.call(id, input, administrator.session));
  return {
    workspace: await read('catalog.read', { workspaceId }),
    server: await read('administration.server-mcp-list'),
    files: await read('runtime.file-list'),
    models: (await read('diagnostics.app')).gateway.models,
  };
}

it('keeps a Server Policy prohibition on Workspace configuration for an administrator', async () => {
  const { administrator, workspaceId } = team;
  const dataRoot = await copyRoot(team.dataRoot);
  const place = {
    owner: { kind: 'workspace' as const, workspaceId },
    kind: 'workspace' as const,
    id: workspaceId,
  };
  await arrangePolicy(dataRoot, administrator.userId, [
    {
      id: 'restricted-configuration',
      effect: 'prohibit',
      scope: {
        subjects: [{ kind: 'human', id: administrator.userId }],
        actions: ['workspace.configure'],
        resources: [{ kind: 'container', container: place }],
      },
      lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
    },
  ]);
  const core = await startCore({ dataRoot, mode: 'server' });
  const before = await supplyState(core);
  await refused(core, administrator.session, true);
  expect(await supplyState(core)).toEqual(before);
  await core.stop();
}, 120_000);

// A-POL-60, A-POL-61, A-POL-74. A stale catalog revision or a missing target exercises
// domain validation past admission without requiring a running external service.
async function admitted(core: Core, workspaceId: string, caller: Caller) {
  for (const { id, input } of supplyCommands(workspaceId)) {
    const reply = await core.call(id, input, caller);
    const outcome = reply.status === 200 ? 'ok' : reply.body?.code;
    expect.soft([200, 400, 404, 409, 422], `${id} ${outcome}`).toContain(reply.status);
    expect.soft(outcome, id).not.toBe('invalid_request');
  }
  const inspect = await core.call(
    'administration.connector-inspect',
    { catalogScope: { kind: 'server' }, entryId: 'sample' },
    caller
  );
  expect(inspect.status).toBe(404);
}

it('admits a signed-in administrator and a delegated administrator Token for every supply command', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  await placeVaultKey(dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  const operator = await openOperator(core, team.administrator);
  await admitted(core, team.workspaceId, team.administrator.session);
  await admitted(core, team.workspaceId, operator);
  await core.stop();
}, 180_000);

it('admits the local user for every supply command', async () => {
  const dataRoot = join(await fixtureRoot(), 'data');
  await mkdir(join(dataRoot, 'config'), { recursive: true, mode: 0o700 });
  await writeFile(join(dataRoot, 'config', 'server.jsonc'), JSON.stringify({ schemaVersion: 1 }));
  await placeVaultKey(dataRoot);
  const core = await startCore({ dataRoot, mode: 'local' });
  const workspace = ok(await core.call('workspace.create', { name: 'Shared' }));
  await admitted(core, workspace.id, {});
  await core.stop();
}, 120_000);
