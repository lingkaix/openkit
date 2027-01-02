// openkit-test-platform: posix
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { OPERATION_REGISTRY } from '@openkit/app-api-schemas';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  disposeCores,
  joinWorkspace,
  ok,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { PUBLISHED_OPERATIONS, publishedInput } from '../test-support/operation-inputs.js';

const CATALOG = OPERATION_REGISTRY as unknown as Readonly<
  Record<string, { readonly mutating: boolean }>
>;

let core: Core;

beforeEach(async () => {
  core = await runningCore(core);
});
let team: Awaited<ReturnType<typeof seedTeam>>;
/** A second Workspace of the same member; the Tokens in this file do not name it. */
let otherId: string;
/** The secret part of every Token that a case received. */
const secrets: string[] = [];

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', movableClock: true });
  const { owner, member } = team;
  otherId = ok(await core.call('workspace.create', { name: 'Unnamed' }, owner.session)).id;
  await joinWorkspace(core, otherId, owner, member);
});

afterAll(disposeCores);

async function crash(): Promise<void> {
  await core.kill();
  core = await startCore({ dataRoot: core.dataRoot, mode: 'server', movableClock: true });
}

const bearer = (token: string): Caller => {
  secrets.push(token);
  return { authorization: `Bearer ${token}` };
};

async function issue() {
  const { workspaceId, member, administrator } = team;
  const { token, record } = ok(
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
  );
  return { tokenId: record.tokenId as string, caller: bearer(token) };
}

async function rotate(tokenId: string, graceSeconds: number) {
  const { token, record } = ok(
    await core.call('token.rotate', { tokenId, graceSeconds }, team.administrator.session)
  );
  return { tokenId: record.tokenId as string, caller: bearer(token) };
}

const status = async (caller: Caller, workspaceId = team.workspaceId) =>
  (await core.call('workspace.read', { workspaceId }, caller)).status;

/** The Token acts for its owner in the Workspace that it names, and nowhere else. */
async function expectLimited(caller: Caller): Promise<void> {
  const { workspaceId, member } = team;
  const created = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'By Token', visibility: 'workspace' },
      caller
    )
  );
  expect(created.owner.workspaceId).toBe(workspaceId);
  expect(await status(caller, otherId)).toBe(403);
  const refused = await core.call('thread.create', { workspaceId: otherId, name: 'No' }, caller);
  expect(refused.status).toBe(403);
  const listed = ok(await core.call('workspace.list', {}, caller));
  expect(listed.items.map((item: { workspace: { id: string } }) => item.workspace.id)).toEqual([
    workspaceId,
  ]);
  // Its owner has both.
  expect(await status(member.session, otherId)).toBe(200);
}

describe('an access Token', () => {
  it('acts only in the Workspaces that it names, also after a crash', async () => {
    // A-IDN-4, A-IDN-5, A-IDN-28
    const { caller } = await issue();
    await expectLimited(caller);
    await crash();
    await expectLimited(caller);
  });

  it('is replaced by a rotation with the same limits, and ends at once without a grace period', async () => {
    // A-IDN-5, A-IDN-7
    const first = await issue();
    const next = await rotate(first.tokenId, 0);
    for (const restarted of [false, true]) {
      if (restarted) await crash();
      expect(await status(first.caller)).toBe(401);
      await expectLimited(next.caller);
    }
  });

  it('ends after the grace period of its rotation', async () => {
    // A-IDN-7, A-IDN-28
    const first = await issue();
    const next = await rotate(first.tokenId, 60);
    expect(await status(first.caller)).toBe(200);
    await core.passTime(60_000);
    expect(await status(first.caller)).toBe(401);
    expect(await status(next.caller)).toBe(200);
  });

  it('is shown once, and never in a later reply, in the process output or in a stored file', async () => {
    // A-IDN-8, A-IDN-29
    const { workspaceId, member, administrator } = team;
    const { tokenId } = await issue();
    const shows = (text: string) => secrets.some((secret) => text.includes(secret));
    const listed = await core.call('credential.list', {}, member.session);
    expect(listed.raw).toContain(tokenId);
    for (const operation of PUBLISHED_OPERATIONS)
      if (!operation.query.length && CATALOG[operation.id]?.mutating === false)
        for (const { session } of [member, administrator]) {
          const input = publishedInput(operation, { workspaceId, tokenId, limit: 50 });
          const reply = await core.call(operation.id, input, session);
          expect(shows(reply.raw), operation.id).toBe(false);
        }
    expect(shows(core.output()), 'process output').toBe(false);
    await core.stop();
    for (const entry of await readdir(core.dataRoot, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      expect(shows(await readFile(path, 'latin1')), path).toBe(false);
    }
    core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
  });
});
