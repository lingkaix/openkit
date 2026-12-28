// openkit-test-platform: posix
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, expect, it } from 'vitest';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  type Core,
  disposeCores,
  fixtureRoot,
  ok,
  runRestoreCommand,
  runRestoreCommandWith,
  startCore,
} from '../test-support/core-process.js';
import { page } from '../test-support/workspace-content.js';

// Local Core c4514df7b5db2f1890c254e4d3f51408c3e3f354 wrote this sealed deployment backup
// after workspace.create, thread.create, memory.create and workspace.backup-capture. No credentials.
// The last captured journal indices are Core 8, Workspace 8, User 7 and NanoHost 5.
const capture = fileURLToPath(
  new URL('../test-support/older-data-roots/restore-rc8.tar.gz', import.meta.url)
);
const manifest = 'openkit-data-root-backup.json';
const capturedId = 'wsbak_01a29bf6-0000-7000-8000-000000000001';
const laterId = 'wsbak_01a29bf6-0000-7000-8000-000000000002';

/** The operator follows “Update From RC8” on the stopped working copy. */
async function updateFromRC8(root: string) {
  const config = join(root, 'config');
  const gateway = join(config, 'gateway.jsonc');
  const presets = join(config, 'model-presets.jsonc');
  const saved = await fixtureRoot();
  await cp(gateway, join(saved, 'gateway.jsonc'));
  const original = await readFile(gateway, 'utf8');
  expect(original).toContain('"routes": "shipped"');
  if ((await readdir(config)).includes('model-presets.jsonc')) {
    await cp(presets, join(saved, 'model-presets.jsonc'));
  } else {
    await cp(new URL('../../data-templates/config/model-presets.jsonc', import.meta.url), presets);
  }
  await writeFile(gateway, original.replaceAll('"routes": "shipped"', '"routes": "preset"'));
}

/** Both copies get the same transformed membership. Comparing the old and new IDs instead
 * would unnecessarily replace the membership and increase its public revision. */
async function laterReader() {
  const drizzleDir = join(await fixtureRoot(), 'drizzle');
  await cp(fileURLToPath(new URL('../../drizzle', import.meta.url)), drizzleDir, {
    recursive: true,
  });
  const dir = join(drizzleDir, 'workspace');
  const path = join(dir, 'meta', '_journal.json');
  const journal = JSON.parse(await readFile(path, 'utf8'));
  const idx = journal.entries.length;
  const tag = `${String(idx).padStart(4, '0')}_test_membership_identity`;
  journal.entries.push({
    idx,
    version: '6',
    when: journal.entries.at(-1).when + 60_000,
    tag,
    breakpoints: true,
  });
  await writeFile(path, JSON.stringify(journal));
  await writeFile(
    join(dir, `${tag}.sql`),
    `UPDATE workspace_members SET membership_id = CASE substr(membership_id,1,1) WHEN '0' THEN '1' ELSE '0' END || substr(membership_id,2);`
  );
  return drizzleDir;
}

async function digests(root: string) {
  const files = new Map<string, string>();
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    files.set(
      path.slice(root.length),
      entry.isDirectory()
        ? 'directory'
        : createHash('sha256')
            .update(await readFile(path))
            .digest('hex')
    );
  }
  return files;
}

/** A daily capture can hold the Workspace briefly after startup. */
async function call(core: Core, operation: string, input: Readonly<Record<string, unknown>>) {
  const until = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call(operation, input);
    if (
      !['workspace_frozen', 'capacity-exceeded'].includes(reply.body?.code) ||
      Date.now() >= until
    )
      return reply;
    await pause(100);
  }
}

afterAll(disposeCores);

it('compares current memberships before publishing an earlier deployment or Workspace (DA-1, A-STO-35, A-STO-57)', async () => {
  const parent = await fixtureRoot();
  const dataRoot = join(parent, 'present');
  const source = join(parent, 'captured');
  await mkdir(source);
  await promisify(execFile)('tar', ['-xzf', capture, '-C', source]);
  const { id: backupId } = JSON.parse(await readFile(join(source, manifest), 'utf8'));
  const earlier = join(`${dataRoot}.backups`, backupId);
  await cp(source, earlier, { recursive: true });
  const original = await digests(source);
  const install = (target: string) =>
    cp(source, target, { recursive: true, filter: (path) => path !== join(source, manifest) });
  await install(dataRoot);
  await updateFromRC8(dataRoot);
  const drizzleDir = await laterReader();
  const start = () => startCore({ dataRoot, identified: true, drizzleDir });
  let core = await start();
  const workspace = ok(await call(core, 'workspace.list', {})).items.find(
    (item: { workspace: { name: string } }) => item.workspace.name === 'Captured workspace'
  ).workspace;
  const workspaceId = workspace.id;
  const members = async () => ok(await call(core, 'workspace.member-list', { workspaceId })).items;
  const originalMembers = await members();
  expect(originalMembers).toMatchObject([{ isOwner: true, status: 'active' }]);
  const userId = originalMembers[0].userId;
  const whole = { backupId };
  const one = { workspaceId, backupId: capturedId };
  const workspaceCopy = (root: string, id: string) =>
    join(root, 'server', 'backups', 'workspaces', workspaceId, id);
  const originalWorkspace = await digests(workspaceCopy(source, capturedId));
  const check = async (laterMemory: boolean, laterThread: boolean) => {
    expect(await members()).toEqual(originalMembers);
    const threads = ok(await call(core, 'thread.list', { workspaceId })).items.map(
      (item: { name: string }) => item.name
    );
    expect(threads).toContain('Captured thread');
    expect(threads.includes('Later thread')).toBe(laterThread);
    const memory = ok(await call(core, 'memory.read', { pageId: 'captured' })).page;
    expect(memory.content).toContain('Captured page');
    const scope = /^x-openkit-scope: (.+)$/m.exec(memory.content);
    expect(JSON.parse(scope![1]!)).toEqual({ kind: 'user', userId });
    const later = ok(await call(core, 'memory.read', { pageId: 'later-page' })).page;
    if (laterMemory) expect(later.content).toContain('Later personal content');
    else expect(later).toBeNull();
  };
  const change = async () => {
    const { notebookRevision: baseRevision } = ok(await call(core, 'memory.list', {}));
    const content = page('Later', 'Later personal content', { kind: 'user', userId });
    ok(
      await call(core, 'memory.create', {
        pageId: 'later-page',
        baseRevision,
        summary: 'Remember',
        content,
      })
    );
    ok(
      await call(core, 'thread.create', {
        workspaceId,
        name: 'Later thread',
        visibility: 'workspace',
      })
    );
    await check(true, true);
  };
  await check(false, false);
  ok(await call(core, 'backup.verify', whole));
  ok(await call(core, 'workspace.backup-verify', one));
  await change();
  ok(await call(core, 'workspace.archive', { workspaceId }));
  const input = await reviewedRestore(core, workspaceId, capturedId, {});
  ok(await core.call('workspace.backup-restore', input));
  await core.stop();
  expect(await digests(workspaceCopy(dataRoot, capturedId))).toEqual(originalWorkspace);
  core = await start();
  await check(true, false);
  ok(
    await call(core, 'workspace.backup-capture', {
      workspaceId,
      backupId: laterId,
      purpose: 'backup',
    })
  );
  const newer = ok(await call(core, 'backup.create', {})).backupId;
  await core.stop();
  const newerRoot = join(`${dataRoot}.backups`, newer);
  const olderRoot = join(parent, 'older');
  await install(olderRoot);
  await updateFromRC8(olderRoot);
  await cp(newerRoot, join(`${olderRoot}.backups`, newer), { recursive: true });
  await cp(workspaceCopy(dataRoot, laterId), workspaceCopy(olderRoot, laterId), {
    recursive: true,
  });

  const args = ['--backup-root', earlier, '--data-root', dataRoot];
  const restored = await runRestoreCommandWith(args, { drizzleDir });
  expect(restored.code, restored.output).toBe(0);
  expect(await digests(earlier)).toEqual(original);
  await updateFromRC8(dataRoot);
  core = await start();
  await check(false, false);
  await core.stop();

  // A-STO-19: the same actual later backups are refused before replacement by an earlier reader.
  core = await startCore({ dataRoot: olderRoot, identified: true });
  await change();
  const future = { workspaceId, backupId: laterId };
  const futurePath = workspaceCopy(olderRoot, laterId);
  const futureBytes = await digests(futurePath);
  const reason = /newer version/i;
  for (const reply of [
    await call(core, 'workspace.backup-verify', future),
    await call(core, 'workspace.backup-restore-preview', future),
  ]) {
    expect(reply.status).toBeGreaterThanOrEqual(400);
    expect(reply.body.message).toMatch(reason);
  }
  const verification = await call(core, 'backup.verify', { backupId: newer });
  expect(verification.status).toBe(400);
  expect(verification.body.code).toBe('data_root_backup_verify_failed');
  expect(await digests(futurePath)).toEqual(futureBytes);
  await check(true, true);
  await core.stop();
  const before = await digests(olderRoot);
  const newerBytes = await digests(newerRoot);
  const refused = await runRestoreCommand('--backup-root', newerRoot, '--data-root', olderRoot);
  expect(refused.code).not.toBe(0);
  expect(refused.output).toMatch(reason);
  expect(await digests(olderRoot)).toEqual(before);
  expect(await digests(newerRoot)).toEqual(newerBytes);
  core = await startCore({ dataRoot: olderRoot, identified: true });
  await check(true, true);
  await core.stop();
  expect(await digests(source)).toEqual(original);
}, 180_000);
