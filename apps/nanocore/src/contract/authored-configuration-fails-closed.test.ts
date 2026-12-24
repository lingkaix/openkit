// openkit-test-platform: posix
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  copyRoot,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';

// biome-ignore lint/suspicious/noExplicitAny: Each case changes the members that it names.
type Authored = any;

let team: Awaited<ReturnType<typeof seedTeam>>;
let otherId: string;
let restrictedId: string;

beforeAll(async () => {
  team = await seedTeam();
  const { workspaceId, owner } = team;
  const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  otherId = ok(await core.call('workspace.create', { name: 'Other' }, owner.session)).id;
  restrictedId = await restrictThread(core, workspaceId, owner);
  await core.stop();
});

afterAll(disposeCores);

/** Edits one authored file of a stopped deployment, as an operator does. */
async function edit(path: string, change: (authored: Authored) => void): Promise<string> {
  const original = await readFile(path, 'utf8');
  const authored = JSON.parse(original);
  change(authored);
  await writeFile(path, JSON.stringify(authored));
  return original;
}

// `config/config-tolerance.test.ts` proves which unknown keys and features each authored file may and may not hold.
describe('the authored configuration', () => {
  it.each([
    [
      'has an unknown answer to who may sign up',
      (server: Authored) => {
        server.auth = { signup: { enabled: 'colleagues' } };
      },
    ],
    [
      'has an unknown rule in its Policy',
      (server: Authored) => {
        server.policy = { mediation: { schemaVersion: 1, statements: [], otherwise: 'deny' } };
      },
    ],
  ])('of a deployment stops its start when it %s, until it is corrected', async (_what, change) => {
    // A-EVO-88, A-FLT-66
    const dataRoot = await copyRoot(team.dataRoot);
    const path = join(dataRoot, 'config', 'server.jsonc');
    const original = await edit(path, change);
    await expect(startCore({ dataRoot, mode: 'server' })).rejects.toThrow(
      'Core did not become healthy'
    );
    await writeFile(path, original);
    const core = await startCore({ dataRoot, mode: 'server' });
    ok(await core.call('thread.list', { workspaceId: team.workspaceId }, team.owner.session));
  });

  it.each([
    [
      'has an unknown limit on a restriction',
      ({ workspace }: Authored) => {
        workspace.policy.mediation.statements[0].onlyDuring = 'working hours';
      },
    ],
    [
      'has a restriction of an unknown kind',
      ({ workspace }: Authored) => {
        workspace.policy.mediation.statements[0].kind = 'working-hours-boundary';
      },
    ],
  ])('of a Workspace never opens a restricted Thread when it %s', async (_what, change) => {
    // A-EVO-88, A-FLT-62, A-POL-31
    const { workspaceId, owner, member } = team;
    const dataRoot = await copyRoot(team.dataRoot);
    const path = join(dataRoot, 'workspaces', workspaceId, 'config', 'workspace.jsonc');
    const original = await edit(path, change);
    let core = await startCore({ dataRoot, mode: 'server' });
    const read = async ({ session }: Person) =>
      (await core.call('thread.read', { workspaceId, threadId: restrictedId }, session)).status;
    expect(await read(member)).toBeGreaterThanOrEqual(400);
    const listed = await core.call('thread.list', { workspaceId }, member.session);
    expect(listed.raw).not.toContain(restrictedId);
    // The other Workspace of the owner does not depend on this file.
    const { session } = owner;
    ok(await core.call('thread.create', { workspaceId: otherId, name: 'Healthy' }, session));

    await core.stop();
    await writeFile(path, original);
    core = await startCore({ dataRoot, mode: 'server' });
    ok(await core.call('thread.list', { workspaceId }, member.session));
    expect(await read(member)).toBeGreaterThanOrEqual(400);
  });
});
