// openkit-test-platform: posix
import { open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  type ContentRead,
  writeKnowledge,
  writeWorkspaceContent,
} from '../test-support/workspace-content.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
let otherId: string;
let content: readonly ContentRead[];

beforeAll(async () => {
  team = await seedTeam();
  const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  const { workspaceId, owner } = team;
  content = await writeWorkspaceContent(core, workspaceId, owner);
  otherId = ok(await core.call('workspace.create', { name: 'Other' }, owner.session)).id;
  ok(await core.call('thread.create', { workspaceId: otherId, name: 'Healthy' }, owner.session));
  await core.stop();
});

afterAll(disposeCores);

/** The databases of a stopped deployment under one part of its Data Root. */
async function databases(dataRoot: string, part: string): Promise<string[]> {
  const found = [];
  for (const entry of await readdir(join(dataRoot, part), {
    recursive: true,
    withFileTypes: true,
  })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile() && (await readFile(path)).subarray(0, 15).toString() === 'SQLite format 3')
      found.push(path);
  }
  expect(found, part).not.toEqual([]);
  return found;
}

/** Overwrites the first page of a database, as a failing disk does. */
async function damage(path: string): Promise<void> {
  const file = await open(path, 'r+');
  await file.write(Buffer.alloc(4096, 0xa5), 0, 4096, 0);
  await file.close();
}

const remove = (path: string) => rm(path);

const FAULTS = [
  ['damaged', damage],
  ['missing', remove],
] as const;

/** Nobody reads the affected Workspace, and no reply presents it as an empty one. */
async function expectClosed(core: Core, reads = content): Promise<void> {
  const { owner, administrator, workspaceId } = team;
  for (const { session } of [owner, administrator]) {
    for (const { name, operation, input } of reads) {
      const reply = await core.call(operation, input, session);
      expect(reply.status, `${name}: ${reply.raw}`).toBeGreaterThanOrEqual(400);
    }
    const written = await core.call('thread.create', { workspaceId, name: 'Late' }, session);
    expect(written.status, written.raw).toBeGreaterThanOrEqual(400);
  }
}

async function expectOtherWorks(core: Core, name: string): Promise<void> {
  const { session } = team.owner;
  ok(
    await core.call(
      'thread.create',
      { workspaceId: otherId, name, visibility: 'workspace' },
      session
    )
  );
  const { items } = ok(await core.call('thread.list', { workspaceId: otherId }, session));
  const names = items.map((item: { name: string }) => item.name);
  expect(names).toEqual(expect.arrayContaining(['Healthy', name]));
  const listed = await core.call('workspace.list', {}, session);
  expect(ok(listed).items.length).toBeGreaterThan(0);
  expect(listed.raw).toContain(otherId);
}

describe('storage that is lost or unreadable', () => {
  it.each(FAULTS)(
    'closes only its own Workspace when the Workspace database is %s, and keeps what remains',
    async (fault, harm) => {
      // A-FLT-62, A-FLT-64, A-STO-120
      const dataRoot = await copyRoot(team.dataRoot);
      const paths = await databases(dataRoot, join('workspaces', team.workspaceId));
      const originals = await Promise.all(paths.map((path) => readFile(path)));
      for (const path of paths) await harm(path);
      const harmed = await Promise.all(paths.map((path) => readFile(path).catch(() => undefined)));

      let core = await startCore({ dataRoot, mode: 'server' });
      for (const round of ['First', 'Second']) {
        await expectClosed(core);
        await expectOtherWorks(core, `${round} after the fault`);
        await core.stop();
        for (const [index, path] of paths.entries()) {
          const now = await readFile(path).catch(() => undefined);
          expect(now?.equals(harmed[index]!) ?? now, relative(dataRoot, path)).toBe(
            fault === 'damaged' ? true : undefined
          );
        }
        core = await startCore({ dataRoot, mode: 'server' });
      }

      // A person who puts the original bytes back has the original content.
      await core.stop();
      for (const [index, path] of paths.entries()) await writeFile(path, originals[index]!);
      core = await startCore({ dataRoot, mode: 'server' });
      for (const { name, operation, input, marker } of content)
        expect((await core.call(operation, input, team.owner.session)).raw, name).toContain(marker);
    }
  );

  it('closes the Knowledge of a Workspace with its damaged database, and gives it back with the original bytes', async () => {
    // A-FLT-62, A-FLT-64, A-STO-120
    const { workspaceId, owner } = team;
    let core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
    const { dataRoot } = core;
    const knowledge = await writeKnowledge(core, workspaceId, owner);
    await core.stop();
    const paths = await databases(dataRoot, join('workspaces', workspaceId));
    const originals = await Promise.all(paths.map((path) => readFile(path)));
    for (const path of paths) await damage(path);

    core = await startCore({ dataRoot, mode: 'server' });
    await expectClosed(core, knowledge);
    await core.stop();
    for (const [index, path] of paths.entries()) await writeFile(path, originals[index]!);
    core = await startCore({ dataRoot, mode: 'server' });
    for (const { name, operation, input, marker } of knowledge)
      expect((await core.call(operation, input, owner.session)).raw, name).toContain(marker);
  });

  it.each(FAULTS)(
    'stops the start of the whole deployment when the Control Kernel database is %s',
    async (_fault, harm) => {
      // A-FLT-66, A-FLT-64, A-IDN-16
      const dataRoot = await copyRoot(team.dataRoot);
      const paths = await databases(dataRoot, join('server', 'db'));
      for (const path of paths) await harm(path);
      await expect(startCore({ dataRoot, mode: 'server' })).rejects.toThrow(
        'Core did not become healthy'
      );
      const names = await readdir(join(dataRoot, 'workspaces'));
      expect(names).toEqual(expect.arrayContaining([team.workspaceId, otherId]));
    }
  );
});
