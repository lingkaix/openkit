// openkit-test-platform: posix
import { existsSync } from 'node:fs';
import { appendFile, readdir, readFile, unlink } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  openSession,
  partOfSetup,
  type Reply,
  runRestoreCommand,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  type ContentRead,
  writeKnowledge,
  writeWorkspaceContent,
} from '../test-support/workspace-content.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
let content: readonly ContentRead[];
let original: readonly unknown[];
let knowledge: () => {
  readonly reads: readonly ContentRead[];
  readonly bodies: readonly unknown[];
};
/** A complete backup next to its stopped deployment, which changed after the backup. */
let made: { readonly dataRoot: string; readonly backupRoot: string };

function start(dataRoot: string): Promise<Core> {
  return startCore({ dataRoot, mode: 'server' });
}

/** Calls one operation, and waits while a backup that Core takes by itself holds the storage. */
async function call(
  core: Core,
  operation: string,
  input: Readonly<Record<string, unknown>>
): Promise<Reply> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call(operation, input, team.administrator.session);
    if (reply.body?.code !== 'workspace_frozen' || Date.now() > deadline) return reply;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function readContent(core: Core, reads = content): Promise<unknown[]> {
  const bodies: unknown[] = [];
  for (const { operation, input, marker } of reads) {
    const reply = await call(core, operation, input);
    expect(ok(reply) && reply.raw).toContain(marker);
    bodies.push(reply.body);
  }
  return bodies;
}

/** Copies the backup to a place of its own and gives a new deployment path next to it. */
async function workCopy() {
  const backupRoot = await copyRoot(made.backupRoot);
  return { backupRoot, dataRoot: join(dirname(backupRoot), 'restored') };
}

const restore = ({ backupRoot, dataRoot }: { backupRoot: string; dataRoot: string }) =>
  runRestoreCommand('--backup-root', backupRoot, '--data-root', dataRoot);

/** Every file below a directory, which may not exist. */
async function filesIn(root: string): Promise<string[]> {
  if (!existsSync(root)) return [];
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map(({ parentPath, name }) => join(parentPath, name));
}

/** The largest database and the largest other file of a backup that hold accepted content. */
async function contentFiles(root: string): Promise<string[]> {
  const largest = new Map<boolean, { readonly path: string; readonly size: number }>();
  for (const path of await filesIn(root)) {
    const bytes = await readFile(path);
    const database = bytes.subarray(0, 15).toString() === 'SQLite format 3';
    if (!database && !content.some(({ marker }) => bytes.includes(marker))) continue;
    if (bytes.length > (largest.get(database)?.size ?? -1))
      largest.set(database, { path: relative(root, path), size: bytes.length });
  }
  return [...largest.values()].map(({ path }) => path);
}

beforeAll(async () => {
  team = await seedTeam();
  let core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  const { workspaceId, owner } = team;
  content = await writeWorkspaceContent(core, workspaceId, owner);
  knowledge = await partOfSetup(async () => {
    const reads = await writeKnowledge(core, workspaceId, owner);
    return { reads, bodies: await readContent(core, reads) };
  });
  await core.stop();
  core = await start(team.dataRoot);
  original = await readContent(core);
  const { backupId } = ok(await call(core, 'backup.create', {}));
  ok(await call(core, 'backup.verify', { backupId }));
  ok(await call(core, 'workspace.create', { name: 'Created after the backup' }));
  await core.stop();
  made = {
    dataRoot: core.dataRoot,
    backupRoot: join(`${core.dataRoot}.backups`, backupId),
  };
});

afterAll(disposeCores);

describe('a backup of the whole deployment', () => {
  it('gives back all accepted content and every account on an empty place, without later changes', async () => {
    // A-FLT-57, A-STO-31
    const target = await workCopy();
    const { code, output } = await restore(target);
    expect(code, output).toBe(0);
    let core = await start(target.dataRoot);
    for (const restarted of [false, true]) {
      if (restarted) {
        await core.kill();
        core = await start(target.dataRoot);
      }
      expect(await readContent(core)).toEqual(original);
      const { workspaceId, owner, member, outsider } = team;
      for (const [name, person] of Object.entries({ owner, member, outsider })) {
        const { userId, session } = await openSession(core, name);
        expect(userId).toBe(person.userId);
        const { status } = await core.call('workspace.read', { workspaceId }, session);
        expect(status, name).toBe(name === 'outsider' ? 403 : 200);
      }
      const listed = await call(core, 'workspace.list', {});
      expect(ok(listed) && listed.raw).not.toContain('Created after the backup');
    }
  });

  it('gives back the Knowledge', async () => {
    // A-FLT-57, A-STO-31
    const { reads, bodies } = knowledge();
    const target = await workCopy();
    const { code, output } = await restore(target);
    expect(code, output).toBe(0);
    expect(await readContent(await start(target.dataRoot), reads)).toEqual(bodies);
  });

  it.each(['changed', 'missing'])('is refused when one of its files is %s', async (how) => {
    // A-FLT-58, A-STO-31
    const paths = await contentFiles(made.backupRoot);
    expect(paths).not.toEqual([]);
    for (const path of paths) {
      const target = await workCopy();
      const file = join(target.backupRoot, path);
      await (how === 'changed' ? appendFile(file, 'x') : unlink(file));
      const { code, output } = await restore(target);
      expect(code, `${path}: ${output}`).not.toBe(0);
      expect(await filesIn(target.dataRoot)).toEqual([]);
      // The refusal does not stand in the way of an intact backup.
      const retry = await restore({ backupRoot: made.backupRoot, dataRoot: target.dataRoot });
      expect(retry.code, retry.output).toBe(0);
    }
  });

  it('does not touch a deployment that is running', async () => {
    // A-FLT-58, A-STO-33
    const { backupRoot } = await workCopy();
    const dataRoot = await copyRoot(made.dataRoot);
    const core = await start(dataRoot);
    const { code, output } = await restore({ backupRoot, dataRoot });
    expect(code, output).not.toBe(0);
    const listed = await call(core, 'workspace.list', {});
    expect(ok(listed) && listed.raw).toContain('Created after the backup');
    await core.stop();
  });

  it.each([20, 60, 120])(
    'that a crash interrupts after %i ms does not stop the next start, and is never restored as complete',
    async (delay) => {
      // A-FLT-57, A-FLT-59
      const dataRoot = await copyRoot(made.dataRoot);
      let core = await start(dataRoot);
      const answer = call(core, 'backup.create', {}).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, delay));
      await core.kill();
      const completed = (await answer)?.status === 200;
      core = await start(dataRoot);
      expect(await readContent(core)).toEqual(original);
      await core.stop();
      const backups = `${dataRoot}.backups`;
      for (const name of existsSync(backups) ? await readdir(backups) : []) {
        const target = join(dirname(dataRoot), `restored-${name}`);
        const { code } = await restore({ backupRoot: join(backups, name), dataRoot: target });
        // A backup that Core never reported as complete is either whole or refused.
        if (completed) expect(code).toBe(0);
        if (code !== 0) {
          expect(await filesIn(target)).toEqual([]);
          continue;
        }
        core = await start(target);
        expect(await readContent(core)).toEqual(original);
        await core.stop();
      }
    }
  );
});
