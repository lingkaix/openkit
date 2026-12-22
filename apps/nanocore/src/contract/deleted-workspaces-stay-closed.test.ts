// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Reply,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import {
  openOperator,
  placeVaultKey,
  presentCredential,
  type RegisteredTool,
  registerTool,
} from '../test-support/stored-credentials.js';
import {
  type ContentRead,
  writeKnowledge,
  writeWorkspaceContent,
} from '../test-support/workspace-content.js';

/** Codes with which Core says that another storage operation holds the Workspace for a moment. */
const BUSY = ['workspace_frozen', 'capacity-exceeded'];

let team: Awaited<ReturnType<typeof seedTeam>>;
let upstream: McpHttpStub;
let operator: Caller;
let tool: RegisteredTool;
let grantId: string;
/** The deployment with an archived Workspace that has content, a Token and a stored secret. */
let archived: { readonly dataRoot: string; readonly revision: number };
let content: readonly ContentRead[];
let bearer: Caller;

function start(dataRoot: string): Promise<Core> {
  // A deletion records the build that made its last backup.
  return startCore({ dataRoot, mode: 'server', identified: true });
}

/** Calls one operation, and waits while a backup that Core takes by itself holds the Workspace. */
async function call(
  core: Core,
  operation: string,
  input: Readonly<Record<string, unknown>>,
  caller?: Caller,
  requestId?: string
): Promise<Reply> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call(operation, input, caller, requestId);
    if (!BUSY.includes(reply.body?.code) || Date.now() > deadline) return reply;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function remove(core: Core, caller: Caller, requestId: string = randomUUID(), change = {}) {
  const { workspaceId } = team;
  const { revision } = archived;
  return call(
    core,
    'workspace.delete',
    {
      workspaceId,
      expectedRegistryRevision: revision,
      confirmation: `permanently-delete-workspace:${workspaceId}:${revision}`,
      ...change,
    },
    caller,
    requestId
  );
}

const callers = (): readonly (readonly [string, Caller])[] => [
  ['the owner', team.owner.session],
  ['a member', team.member.session],
  ['a Token of a member', bearer],
  ['an administrator', team.administrator.session],
];

/** Whether each caller reads the content; a Workspace is open to all of them or closed to all of them. */
async function access(core: Core): Promise<'open' | 'closed'> {
  const seen = new Set<string>();
  for (const [name, caller] of callers()) {
    for (const { name: what, operation, input, marker } of content) {
      const reply = await call(core, operation, input, caller);
      if (reply.status !== 200) expect(reply.raw, `${what} for ${name}`).not.toContain(marker);
      seen.add(reply.status === 200 ? 'open' : 'closed');
    }
    const listed = await call(core, 'workspace.list', {}, caller);
    seen.add(listed.raw.includes(team.workspaceId) ? 'open' : 'closed');
  }
  expect([...seen]).toHaveLength(1);
  return seen.has('open') ? 'open' : 'closed';
}

beforeAll(async () => {
  team = await seedTeam();
  await placeVaultKey(team.dataRoot);
  upstream = await createMcpHttpStub();
  let core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  const { workspaceId, owner, member, administrator } = team;
  const written = [
    ...(await writeKnowledge(core, workspaceId, owner)),
    ...(await writeWorkspaceContent(core, workspaceId, owner)),
  ];
  // A Knowledge source of an archived Workspace has no reader today, so this file cannot use it as a witness.
  content = written.filter(({ operation }) => operation !== 'knowledge.source.read');
  bearer = {
    authorization: `Bearer ${
      ok(
        await core.call(
          'token.create',
          {
            scope: 'workspace',
            workspaceIds: [workspaceId],
            ownerUserId: member.userId,
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
          administrator.session
        )
      ).token
    }`,
  };
  operator = await openOperator(core, administrator);
  tool = await registerTool(core, operator, { kind: 'workspace', workspaceId }, upstream.url);
  const { referenceId } = ok(
    await core.call(
      'vault.secret-create',
      { workspaceId, secretKind: 'mcp-credential', material: 'fixture-workspace-secret' },
      operator
    )
  );
  grantId = ok(
    await core.call(
      'vault.grant-create',
      { workspaceId, referenceId, injectionPath: 'gateway-only' },
      operator
    )
  ).grantId;
  const { reply, presented } = await presentCredential(core, operator, upstream, tool, grantId);
  ok(reply);
  expect(presented).toContain('Bearer fixture-workspace-secret');
  await core.stop();

  core = await start(team.dataRoot);
  ok(await call(core, 'workspace.archive', { workspaceId }, owner.session));
  const { items } = ok(await call(core, 'workspace.list', {}, owner.session));
  const { registryRevision } = items.find(
    ({ workspace }: { workspace: { id: string } }) => workspace.id === workspaceId
  );
  expect(await access(core)).toBe('open');
  await core.stop();
  archived = { dataRoot: core.dataRoot, revision: registryRevision };
});

afterAll(async () => {
  await disposeCores();
  await upstream?.close();
});

describe('a deleted Workspace', () => {
  it('gives nobody its content, its place in a list or its stored secret, also after a crash', async () => {
    // A-STO-101, A-VLT-13, A-POL-121
    let core = await start(await copyRoot(archived.dataRoot));
    const requestId = randomUUID();
    const deletion = ok(await remove(core, team.owner.session, requestId));
    expect(deletion.deletion).toMatchObject({ workspaceId: team.workspaceId, status: 'deleted' });
    for (const restarted of [false, true]) {
      if (restarted) {
        await core.kill();
        core = await start(core.dataRoot);
      }
      expect(await access(core)).toBe('closed');
      const { reply, presented } = await presentCredential(core, operator, upstream, tool, grantId);
      expect(reply.status, reply.raw).toBeGreaterThanOrEqual(400);
      expect(presented).toEqual([]);
      for (const [name, caller] of callers()) {
        const { workspaceId } = team;
        const revived = await call(core, 'workspace.unarchive', { workspaceId }, caller);
        expect(revived.status, `${name}: ${revived.raw}`).toBeGreaterThanOrEqual(400);
      }
    }
    // The same request is answered with the same deletion.
    expect(ok(await remove(core, team.owner.session, requestId)).deletion).toMatchObject({
      workspaceId: team.workspaceId,
      status: 'deleted',
    });
  });

  it('is deleted by its owner or a current administrator, never by an ordinary member', async () => {
    // A-POL-23, A-POL-76; SUP-WS-DELETE-RIGHTS-1222
    const core = await start(await copyRoot(archived.dataRoot));
    for (const caller of [team.member.session, bearer]) {
      const refused = await remove(core, caller);
      expect(refused.status, refused.raw).toBe(403);
    }
    expect(await access(core)).toBe('open');
    ok(await remove(core, team.administrator.session));
    expect(await access(core)).toBe('closed');
  });

  it('needs a current authority, the exact confirmation and the current revision', async () => {
    // A-POL-23, A-FLT-58
    const core = await start(await copyRoot(archived.dataRoot));
    const { workspaceId, owner, outsider } = team;
    const older = archived.revision - 1;
    for (const [name, reply] of [
      ['no credential', await remove(core, {})],
      ['a person outside the Workspace', await remove(core, outsider.session)],
      ['no confirmation', await remove(core, owner.session, undefined, { confirmation: 'yes' })],
      [
        'an older revision',
        await remove(core, owner.session, undefined, {
          expectedRegistryRevision: older,
          confirmation: `permanently-delete-workspace:${workspaceId}:${older}`,
        }),
      ],
    ] as const)
      expect(reply.status, `${name}: ${reply.raw}`).toBeGreaterThanOrEqual(400);
    expect(await access(core)).toBe('open');
  });

  it.each([100, 300, 600, 1000, 1600])(
    'is closed or complete, never something between, after a crash %i ms into its deletion',
    async (delay) => {
      // A-STO-101, A-FLT-57
      let core = await start(await copyRoot(archived.dataRoot));
      const requestId = randomUUID();
      const reply = remove(core, team.owner.session, requestId).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, delay));
      await core.kill();
      const answered = await reply;
      core = await start(core.dataRoot);
      const state = await access(core);
      if (answered?.status === 200) expect(state).toBe('closed');
      // Without an answer the outcome is unknown; the same request settles it.
      ok(await remove(core, team.owner.session, requestId));
      expect(await access(core)).toBe('closed');
    }
  );
});
