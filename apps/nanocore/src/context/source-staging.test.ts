// openkit-test-platform: posix
import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { clearUnownedSourceStaging } from './media-process.js';

/** A process that has already exited. Retries if the id was reused before the caller could use it. */
async function exitedProcess(): Promise<number> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    const pid = child.pid;
    if (pid === undefined) throw new Error('The short process has no id.');
    const code = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (status) => resolve(status ?? 1));
    });
    if (code === 0 && processIsGone(pid)) return pid;
  }
  throw new Error('No exited process stayed gone.');
}

function processIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

async function privateRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'source-staging-test-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

it('removes source staging whose process is gone and leaves a live directory', async () => {
  const root = await privateRoot();
  const gone = await exitedProcess();
  const lost = join(root, `pdf-text-layer-${gone}-lost`);
  const live = join(root, `vision-view-${process.pid}-live`);
  const unrelated = join(root, 'other-temp');
  const parentLike = join(root, 'vision-view-parent');
  const group = join(root, 'pdf-text-layer-0-group');
  const linkTarget = join(root, 'link-target');
  const link = join(root, `pdf-text-layer-${gone}-link`);
  await mkdir(lost);
  await writeFile(join(lost, 'input.pdf'), 'left by a lost process');
  await mkdir(live);
  await writeFile(join(live, 'input.pdf'), 'still in this process');
  await mkdir(unrelated);
  await mkdir(parentLike);
  await mkdir(group);
  await mkdir(linkTarget);
  await writeFile(join(linkTarget, 'kept'), 'not staging');
  await symlink(linkTarget, link);

  await clearUnownedSourceStaging(root);

  await expect(stat(lost)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await stat(join(live, 'input.pdf'))).isFile()).toBe(true);
  expect((await stat(unrelated)).isDirectory()).toBe(true);
  expect((await stat(parentLike)).isDirectory()).toBe(true);
  expect((await stat(group)).isDirectory()).toBe(true);
  expect((await lstat(link)).isSymbolicLink()).toBe(true);
  expect((await stat(join(linkTarget, 'kept'))).isFile()).toBe(true);
});

it('does not treat an unreadable temporary place as cleared', async () => {
  const root = await privateRoot();
  const file = join(root, 'not-a-directory');
  await writeFile(file, 'not a staging root');
  await expect(clearUnownedSourceStaging(file)).rejects.toThrow();
  expect((await stat(file)).isFile()).toBe(true);
});
