// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import fsSync, { existsSync, lstatSync } from 'node:fs';
import fsPromises, {
  chmod,
  cp,
  mkdir,
  readdir,
  readFile,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { compareCodeUnits } from '@openkit/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  copyRoot,
  disposeCores,
  ok,
  openSession,
  runRestoreCommand,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  findLatestKeptReplacedRoot,
  hasExistingDataRootContent,
  restoreDataRootBackup,
} from '../workspace/data-root-restore.js';
import { runDataRootRestoreCli } from '../workspace/data-root-restore-cli.js';

interface TreeDigestEntry {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

/** Measures every regular file under a directory without modifying anything. */
async function digestTree(root: string): Promise<{
  readonly files: readonly TreeDigestEntry[];
  readonly totalBytes: number;
}> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files: TreeDigestEntry[] = [];
  let totalBytes = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fullPath = join(entry.parentPath, entry.name);
    const bytes = await readFile(fullPath);
    totalBytes += bytes.length;
    files.push({
      path: relative(root, fullPath),
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, totalBytes };
}

/** Lists sibling entries beside a target Data Root matching `<basename>.replaced-*`. */
async function keptReplacedSiblings(dataRoot: string): Promise<string[]> {
  const prefix = `${basename(dataRoot)}.replaced-`;
  const entries = await readdir(dirname(dataRoot));
  return entries
    .filter((name) => name.startsWith(prefix))
    .sort()
    .map((name) => join(dirname(dataRoot), name));
}

describe('openkit-restore keeps the replaced Data Root (restore-keeps-replaced-root-1226)', () => {
  let team: Awaited<ReturnType<typeof seedTeam>>;
  let backupRoot: string;
  let afterBackupRoot: string;
  let afterBackupWorkspaceId: string;
  let afterBackupUserId: string;
  let afterBackupUserPersonalWorkspaceId: string;

  beforeAll(async () => {
    team = await seedTeam();
    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    const { backupId } = ok(await core.call('backup.create', {}, team.administrator.session));
    ok(await core.call('backup.verify', { backupId }, team.administrator.session));

    // Add both a Workspace and a User after the backup so restore has real work only in the replaced root.
    const createdWorkspace = ok(
      await core.call(
        'workspace.create',
        { name: 'Created after backup' },
        team.administrator.session
      )
    );
    afterBackupWorkspaceId = createdWorkspace.id;

    const latecomer = await openSession(core, 'latecomer', 'sign-up');
    afterBackupUserId = latecomer.userId;
    const latecomerWorkspaces = ok(await core.call('workspace.list', {}, latecomer.session));
    const personal = latecomerWorkspaces.items.find(
      (item: { workspace: { kind: string; id: string } }) => item.workspace.kind === 'personal'
    );
    afterBackupUserPersonalWorkspaceId = personal.workspace.id;

    await core.stop();
    backupRoot = join(`${core.dataRoot}.backups`, backupId);
    afterBackupRoot = core.dataRoot;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await disposeCores();
  });

  it('keeps the replaced Data Root whole, private, and distinct across repeated restores, and reports path, size, removal command, and only-in-replaced Workspaces and Users', async () => {
    const dataRoot = await copyRoot(afterBackupRoot);
    const localBackup = await copyRoot(backupRoot);
    const beforeSnapshot = await digestTree(dataRoot);

    const firstRun = await runRestoreCommand('--backup-root', localBackup, '--data-root', dataRoot);
    expect(firstRun.code, firstRun.output).toBe(0);
    const firstSummary = JSON.parse(firstRun.output) as {
      restored: boolean;
      replacedDataRoot: {
        path: string;
        sizeBytes: number | null;
        removeCommand: string;
        inventoryStatus: string;
        inventoryNote: string | null;
        workspacesOnlyInReplaced: Array<{
          id: string;
          name: string | null;
          lifecycleState: string;
        }>;
        usersOnlyInReplaced: Array<{ id: string; displayName: string; status: string }>;
      } | null;
    };

    expect(firstSummary.restored).toBe(true);
    expect(firstSummary.replacedDataRoot).not.toBeNull();
    const firstKept = firstSummary.replacedDataRoot!;
    expect(dirname(firstKept.path)).toBe(dirname(dataRoot));
    expect(basename(firstKept.path)).toMatch(
      new RegExp(`^${basename(dataRoot)}\\.replaced-\\d{8}T\\d{6}Z-[0-9a-f]{8}$`)
    );
    expect(firstKept.sizeBytes).toBe(beforeSnapshot.totalBytes);
    expect(firstKept.removeCommand).toContain('rm -rf --');
    expect(firstKept.removeCommand).toContain(firstKept.path);
    expect(firstKept.inventoryStatus).toBe('listed');
    expect(firstKept.inventoryNote).toBeNull();

    // Lists every Workspace and User that exists only in the replaced Data Root, never pre-backup ones.
    const onlyWorkspaceIds = firstKept.workspacesOnlyInReplaced.map((entry) => entry.id);
    expect(onlyWorkspaceIds).toContain(afterBackupWorkspaceId);
    expect(onlyWorkspaceIds).toContain(afterBackupUserPersonalWorkspaceId);
    expect(onlyWorkspaceIds).not.toContain(team.workspaceId);
    expect(
      firstKept.workspacesOnlyInReplaced.find((entry) => entry.id === afterBackupWorkspaceId)?.name
    ).toBe('Created after backup');

    const onlyUserIds = firstKept.usersOnlyInReplaced.map((entry) => entry.id);
    expect(onlyUserIds).toEqual([afterBackupUserId]);
    expect(firstKept.usersOnlyInReplaced[0]?.displayName).toBe('latecomer');

    // Kept replaced Data Root is whole, byte-for-byte unchanged, has no leftover lock, and is owner-only private.
    expect(await digestTree(firstKept.path)).toEqual(beforeSnapshot);
    expect(lstatSync(firstKept.path).mode & 0o077).toBe(0);

    // Second restore after new work keeps BOTH replaced roots under distinct names.
    const core = await startCore({ dataRoot, mode: 'server' });
    const restoredAdmin = await openSession(core, 'administrator', 'sign-in');
    const secondWorkspace = ok(
      await core.call(
        'workspace.create',
        { name: 'Created before second restore' },
        restoredAdmin.session
      )
    );
    // Core never reads, changes, or deletes the first kept root during normal operations and backup.
    const listedBeforeSecond = ok(await core.call('workspace.list', {}, restoredAdmin.session));
    expect(JSON.stringify(listedBeforeSecond)).not.toContain(afterBackupWorkspaceId);
    const { backupId: postRestoreBackupId } = ok(
      await core.call('backup.create', {}, restoredAdmin.session)
    );
    ok(await core.call('backup.verify', { backupId: postRestoreBackupId }, restoredAdmin.session));
    await core.stop();

    expect(await digestTree(firstKept.path)).toEqual(beforeSnapshot);
    expect(lstatSync(firstKept.path).mode & 0o077).toBe(0);

    const secondBeforeSnapshot = await digestTree(dataRoot);
    const secondRun = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      dataRoot
    );
    expect(secondRun.code, secondRun.output).toBe(0);
    const secondSummary = JSON.parse(secondRun.output) as typeof firstSummary;
    const secondKept = secondSummary.replacedDataRoot!;
    expect(secondKept.path).not.toBe(firstKept.path);
    expect(secondKept.workspacesOnlyInReplaced.map((entry) => entry.id)).toContain(
      secondWorkspace.id
    );
    expect(await keptReplacedSiblings(dataRoot)).toEqual([firstKept.path, secondKept.path].sort());
    expect(await digestTree(firstKept.path)).toEqual(beforeSnapshot);
    expect(await digestTree(secondKept.path)).toEqual(secondBeforeSnapshot);

    // Operator rollback procedure (guide): move restored root aside, rename kept root back, start Core.
    const abortedRestorePath = `${dataRoot}.aborted-restore`;
    fsSync.renameSync(dataRoot, abortedRestorePath);
    fsSync.renameSync(firstKept.path, dataRoot);
    const rolledBackCore = await startCore({ dataRoot, mode: 'server' });
    const rolledBackWorkspaces = ok(
      await rolledBackCore.call('workspace.list', {}, team.administrator.session)
    );
    expect(JSON.stringify(rolledBackWorkspaces)).toContain(afterBackupWorkspaceId);
    expect(JSON.stringify(rolledBackWorkspaces)).toContain('Created after backup');
    const latecomerBack = await openSession(rolledBackCore, 'latecomer', 'sign-in');
    expect(latecomerBack.userId).toBe(afterBackupUserId);
    await rolledBackCore.stop();
  });

  it('does not create a replaced root when restoring onto an empty target', async () => {
    const localBackup = await copyRoot(backupRoot);
    const emptyTarget = join(dirname(localBackup), 'fresh-target');

    const run = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      emptyTarget,
      '--replaces',
      'none'
    );
    expect(run.code, run.output).toBe(0);
    const summary = JSON.parse(run.output) as { replacedDataRoot: unknown };
    expect(summary.replacedDataRoot).toBeNull();
    expect(await keptReplacedSiblings(emptyTarget)).toEqual([]);
  });

  it('still completes and keeps the replaced root when the replaced Core database cannot be read and backup access is accepted', async () => {
    const dataRoot = await copyRoot(afterBackupRoot);
    const localBackup = await copyRoot(backupRoot);
    await writeFile(join(dataRoot, 'server', 'db', 'core.sqlite'), 'corrupted-bytes-not-sqlite');
    const beforeSnapshot = await digestTree(dataRoot);

    const refused = await runRestoreCommand('--backup-root', localBackup, '--data-root', dataRoot);
    expect(refused.code).not.toBe(0);
    const allowMatch = /--allow-backup-access-for\s+([^\s.]+)/.exec(refused.output);
    expect(allowMatch, refused.output).not.toBeNull();

    const run = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      dataRoot,
      '--allow-backup-access-for',
      allowMatch![1]!
    );
    expect(run.code, run.output).toBe(0);
    const summary = JSON.parse(run.output) as {
      replacedDataRoot: {
        path: string;
        sizeBytes: number | null;
        removeCommand: string;
        inventoryStatus: string;
        inventoryNote: string | null;
        workspacesOnlyInReplaced: unknown[];
        usersOnlyInReplaced: unknown[];
      } | null;
    };

    expect(summary.replacedDataRoot).not.toBeNull();
    const kept = summary.replacedDataRoot!;
    expect(kept.inventoryStatus).toBe('unreadable');
    expect(kept.inventoryNote).toMatch(/could not/i);
    expect(kept.workspacesOnlyInReplaced).toEqual([]);
    expect(kept.usersOnlyInReplaced).toEqual([]);
    expect(kept.sizeBytes).toBe(beforeSnapshot.totalBytes);
    expect(await digestTree(kept.path)).toEqual(beforeSnapshot);
  });

  it('refuses before copying or moving when free space is insufficient and names both byte counts', async () => {
    const dataRoot = await copyRoot(afterBackupRoot);
    const localBackup = await copyRoot(backupRoot);
    const beforeSnapshot = await digestTree(dataRoot);
    const realStatfs = fsPromises.statfs;
    vi.spyOn(fsPromises, 'statfs').mockImplementation(async (...args) => {
      const stats = await realStatfs(...args);
      return Object.assign(stats, { bsize: 4096n, bavail: 1n });
    });

    await expect(restoreDataRootBackup({ backupRoot: localBackup, dataRoot })).rejects.toThrow(
      /4096.*bytes|\b\d+ bytes required, 4096 bytes available/
    );

    // Nothing was moved or staged.
    expect(existsSync(`${dataRoot}.restore-staging`)).toBe(false);
    expect(await keptReplacedSiblings(dataRoot)).toEqual([]);
    expect(await digestTree(dataRoot)).toEqual(beforeSnapshot);
  });

  it('leaves the replaced deployment complete under one known name on swap failure and refuses retry on a stopped hold', async () => {
    // 1. Rollback succeeds when publishing the staged tree fails: target stays complete and retry works.
    const rollbackRoot = await copyRoot(afterBackupRoot);
    const localBackup = await copyRoot(backupRoot);
    const beforeRollback = await digestTree(rollbackRoot);
    const realRename = fsSync.renameSync;
    let renameCalls = 0;
    vi.spyOn(fsSync, 'renameSync').mockImplementation((from, to) => {
      renameCalls += 1;
      if (renameCalls === 2) throw new Error('simulated publish rename failure');
      return realRename(from, to);
    });

    await expect(
      restoreDataRootBackup({ backupRoot: localBackup, dataRoot: rollbackRoot })
    ).rejects.toThrow(/simulated publish rename failure/);
    vi.restoreAllMocks();
    expect(await digestTree(rollbackRoot)).toEqual(beforeRollback);
    expect(existsSync(`${rollbackRoot}.restore-staging`)).toBe(false);
    expect(existsSync(`${rollbackRoot}.restore-in-progress`)).toBe(false);

    // 2. Both publish and rollback fail: replaced deployment stays complete under one known .replaced-<ID> name,
    //    error names it, and the next openkit-restore refuses loudly with recovery instructions.
    const heldRoot = await copyRoot(afterBackupRoot);
    const beforeHeld = await digestTree(heldRoot);
    let heldRenameCalls = 0;
    vi.spyOn(fsSync, 'renameSync').mockImplementation((from, to) => {
      heldRenameCalls += 1;
      if (heldRenameCalls >= 2) throw new Error('simulated rename io error');
      return realRename(from, to);
    });

    let caughtMessage = '';
    try {
      await restoreDataRootBackup({ backupRoot: localBackup, dataRoot: heldRoot });
    } catch (error) {
      caughtMessage = error instanceof Error ? error.message : String(error);
    }
    vi.restoreAllMocks();

    const kept = await keptReplacedSiblings(heldRoot);
    expect(kept).toHaveLength(1);
    const heldKeptPath = kept[0]!;
    expect(caughtMessage).toContain(heldKeptPath);
    expect(caughtMessage).toContain('Recover A Stopped Restore Hold');
    expect(await digestTree(heldKeptPath)).toEqual(beforeHeld);
    expect(existsSync(`${heldRoot}.restore-staging`)).toBe(true);
    expect(existsSync(`${heldRoot}.restore-in-progress`)).toBe(true);

    const retry = await runRestoreCommand('--backup-root', localBackup, '--data-root', heldRoot);
    expect(retry.code).not.toBe(0);
    expect(retry.output).toContain(heldKeptPath);
    expect(retry.output).toContain('Recover A Stopped Restore Hold');
    expect(await digestTree(heldKeptPath)).toEqual(beforeHeld);

    // 3. Legacy .restore-previous marker still blocks restore loudly.
    const legacyRoot = await copyRoot(afterBackupRoot);
    const legacyPrev = `${legacyRoot}.restore-previous`;
    await mkdir(legacyPrev, { recursive: true });
    const legacyRun = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      legacyRoot
    );
    expect(legacyRun.code).not.toBe(0);
    expect(legacyRun.output).toContain(legacyPrev);
    expect(legacyRun.output).toContain('Recover A Stopped Restore Hold');
  });

  it('orders kept replaced roots strictly by replacement order even when the clock is set back, trees are copied, or a restore stopped between renames', async () => {
    const dataRoot = await copyRoot(afterBackupRoot);
    const localBackup = await copyRoot(backupRoot);

    // Simulate an earlier kept root created when the host clock was far in the future.
    const futureKeptName = `${basename(dataRoot)}.replaced-20990101T000000Z-ffffffff`;
    const futureKeptPath = join(dirname(dataRoot), futureKeptName);
    await mkdir(futureKeptPath, { recursive: true, mode: 0o700 });
    await writeFile(join(futureKeptPath, 'marker.txt'), 'older-future-clock');

    const result = await restoreDataRootBackup({ backupRoot: localBackup, dataRoot });
    expect(result.replacedDataRoot).not.toBeNull();
    const newerKeptPath = result.replacedDataRoot!.path;
    expect(basename(newerKeptPath)).toMatch(
      new RegExp(`^${basename(dataRoot)}\\.replaced-\\d{8}T\\d{6}Z-[0-9a-f]{8}$`)
    );
    expect(compareCodeUnits(basename(newerKeptPath), futureKeptName)).toBeGreaterThan(0);

    // Copy both trees to a new directory in reverse order and invert mtimes: name order still identifies the last replaced root.
    const copiedParent = join(dirname(dataRoot), 'copied-siblings');
    await mkdir(copiedParent, { recursive: true });
    const copiedNewer = join(copiedParent, basename(newerKeptPath));
    const copiedOlder = join(copiedParent, futureKeptName);
    await cp(newerKeptPath, copiedNewer, { recursive: true });
    await cp(futureKeptPath, copiedOlder, { recursive: true });
    await utimes(copiedNewer, new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
    await utimes(copiedOlder, new Date('2030-01-01T00:00:00Z'), new Date('2030-01-01T00:00:00Z'));

    const sortedAfterCopy = (await readdir(copiedParent))
      .filter((name) => name.startsWith(`${basename(dataRoot)}.replaced-`))
      .sort(compareCodeUnits);
    expect(sortedAfterCopy.at(-1)).toBe(basename(newerKeptPath));
    expect(findLatestKeptReplacedRoot(join(copiedParent, basename(dataRoot)))).toBe(copiedNewer);

    // A subsequent restore that stops between the two renames also produces a name strictly later than both earlier kept roots.
    const realRename = fsSync.renameSync;
    let calls = 0;
    vi.spyOn(fsSync, 'renameSync').mockImplementation((from, to) => {
      calls += 1;
      if (calls >= 2) throw new Error('simulated stop between renames');
      return realRename(from, to);
    });
    await expect(restoreDataRootBackup({ backupRoot: localBackup, dataRoot })).rejects.toThrow(
      /Recover A Stopped Restore Hold/
    );
    vi.restoreAllMocks();

    expect(existsSync(dataRoot)).toBe(false);
    const siblings = (await keptReplacedSiblings(dataRoot))
      .map((p) => basename(p))
      .sort(compareCodeUnits);
    expect(siblings).toHaveLength(3);
    expect(compareCodeUnits(siblings[2]!, basename(newerKeptPath))).toBeGreaterThan(0);
    expect(compareCodeUnits(siblings[1]!, futureKeptName)).toBeGreaterThan(0);
    expect(findLatestKeptReplacedRoot(dataRoot)).toBe(join(dirname(dataRoot), siblings[2]!));
  });

  it('completes and reports unreadable inventory without blaming the replaced root when temporary directory creation fails after publication', async () => {
    const dataRoot = await copyRoot(afterBackupRoot);
    const localBackup = await copyRoot(backupRoot);
    const beforeSnapshot = await digestTree(dataRoot);
    const previousTmpDir = process.env.TMPDIR;
    const missingTmpDir = join(dirname(dataRoot), 'missing-tmp-dir-for-restore-test');
    let output = '';

    const realRename = fsSync.renameSync;
    const renameSpy = vi.spyOn(fsSync, 'renameSync').mockImplementation((from, to) => {
      realRename(from, to);
      if (to === dataRoot) {
        // Inject missing TMPDIR strictly after publication so backup admission succeeds
        // and only post-publication replaced-root inventory inspection sees the failure.
        process.env.TMPDIR = missingTmpDir;
      }
    });
    try {
      const summary = await runDataRootRestoreCli(
        ['--backup-root', localBackup, '--data-root', dataRoot],
        (line) => {
          output += line;
        }
      );
      expect(summary.restored).toBe(true);
      expect(summary.replacedDataRoot).not.toBeNull();
      const kept = summary.replacedDataRoot!;
      expect(kept.inventoryStatus).toBe('unreadable');
      expect(kept.inventoryNote).toBe(
        'The Workspaces and Users that exist only in the replaced Data Root could not be listed; inspect the kept directory before you remove it.'
      );
      expect(kept.workspacesOnlyInReplaced).toEqual([]);
      expect(kept.usersOnlyInReplaced).toEqual([]);
      expect(await digestTree(kept.path)).toEqual(beforeSnapshot);
      expect(JSON.parse(output).replacedDataRoot.path).toBe(kept.path);
    } finally {
      renameSpy.mockRestore();
      if (previousTmpDir === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = previousTmpDir;
      }
    }
  });

  it('treats an empty lock shell left by a failed run as empty and an unreadable directory as non-empty', async () => {
    const localBackup = await copyRoot(backupRoot);
    const freshTarget = join(dirname(localBackup), 'fresh-after-failed-run');
    const missingReplaces = join(dirname(localBackup), 'does-not-exist-replaces');

    const failedRun = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      freshTarget,
      '--replaces',
      missingReplaces
    );
    expect(failedRun.code).not.toBe(0);
    expect(existsSync(join(freshTarget, 'server', 'runtime'))).toBe(true);

    const goodRun = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      freshTarget,
      '--replaces',
      'none'
    );
    expect(goodRun.code, goodRun.output).toBe(0);
    const summary = JSON.parse(goodRun.output) as { replacedDataRoot: unknown };
    expect(summary.replacedDataRoot).toBeNull();
    expect(await keptReplacedSiblings(freshTarget)).toEqual([]);

    const unreadableTarget = join(dirname(localBackup), 'unreadable-target');
    const blockedChild = join(unreadableTarget, 'server');
    await mkdir(blockedChild, { recursive: true });
    await chmod(blockedChild, 0o000);
    try {
      expect(hasExistingDataRootContent(unreadableTarget)).toBe(true);
    } finally {
      await chmod(blockedChild, 0o700);
    }
  });

  it('removes a leftover staging tree before measuring free disk space', async () => {
    const dataRoot = await copyRoot(afterBackupRoot);
    const localBackup = await copyRoot(backupRoot);
    const stagingRoot = `${dataRoot}.restore-staging`;
    await mkdir(stagingRoot, { recursive: true });
    await writeFile(join(stagingRoot, 'leftover.bin'), 'stale-staging-bytes');

    const realStatfs = fsPromises.statfs;
    let stagingPresentDuringStatfs: boolean | undefined;
    vi.spyOn(fsPromises, 'statfs').mockImplementation(async (...args) => {
      stagingPresentDuringStatfs = existsSync(stagingRoot);
      return realStatfs(...args);
    });

    const result = await restoreDataRootBackup({ backupRoot: localBackup, dataRoot });
    expect(result.replacedDataRoot).not.toBeNull();
    expect(stagingPresentDuringStatfs).toBe(false);
  });

  it('identifies stopped hold states (a) and (c) and succeeds after following the documented recovery steps', async () => {
    // State (a): target present, named replacedRoot absent (nothing was moved).
    const stateARoot = await copyRoot(afterBackupRoot);
    const localBackup = await copyRoot(backupRoot);
    const stateAStaging = `${stateARoot}.restore-staging`;
    const stateAMarker = `${stateARoot}.restore-in-progress`;
    const stateAReplaced = `${stateARoot}.replaced-20261226T000000Z-aaaa1111`;
    await mkdir(stateAStaging, { recursive: true });
    await writeFile(join(stateAStaging, 'partial.tmp'), 'partial');
    await writeFile(
      stateAMarker,
      JSON.stringify({
        dataRoot: stateARoot,
        replacedRoot: stateAReplaced,
        stagingRoot: stateAStaging,
        backupId: 'bk-state-a',
      }),
      { mode: 0o600 }
    );

    const refusedA = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      stateARoot
    );
    expect(refusedA.code).not.toBe(0);
    expect(refusedA.output).toContain(stateAMarker);
    expect(refusedA.output).toContain(stateAStaging);
    expect(refusedA.output).toMatch(/target present, replaced Data Root absent/i);

    // Recovery steps for (a): remove staging tree and marker, then repeat openkit-restore.
    fsSync.rmSync(stateAStaging, { recursive: true, force: true });
    fsSync.rmSync(stateAMarker, { force: true });
    const recoveredA = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      stateARoot
    );
    expect(recoveredA.code, recoveredA.output).toBe(0);

    // State (c): target present, named replacedRoot present (restore was published before clearing marker).
    const stateCRoot = await copyRoot(afterBackupRoot);
    const firstRestore = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      stateCRoot
    );
    expect(firstRestore.code, firstRestore.output).toBe(0);
    const firstSummary = JSON.parse(firstRestore.output) as {
      replacedDataRoot: { path: string };
    };
    const stateCReplaced = firstSummary.replacedDataRoot.path;
    const stateCMarker = `${stateCRoot}.restore-in-progress`;
    await writeFile(
      stateCMarker,
      JSON.stringify({
        dataRoot: stateCRoot,
        replacedRoot: stateCReplaced,
        stagingRoot: `${stateCRoot}.restore-staging`,
        backupId: 'bk-state-c',
      }),
      { mode: 0o600 }
    );

    const refusedC = await runRestoreCommand(
      '--backup-root',
      localBackup,
      '--data-root',
      stateCRoot
    );
    expect(refusedC.code).not.toBe(0);
    expect(refusedC.output).toContain(stateCMarker);
    expect(refusedC.output).toContain(stateCReplaced);
    expect(refusedC.output).toMatch(/target present, replaced Data Root present/i);

    // Recovery steps for (c): verify target layout, remove only the marker, keep replacedRoot, start Core.
    expect(existsSync(join(stateCRoot, 'server', 'layout.json'))).toBe(true);
    fsSync.rmSync(stateCMarker, { force: true });
    expect(existsSync(stateCReplaced)).toBe(true);
    const coreAfterC = await startCore({ dataRoot: stateCRoot, mode: 'server' });
    const adminAfterC = await openSession(coreAfterC, 'administrator', 'sign-in');
    const workspacesAfterC = ok(await coreAfterC.call('workspace.list', {}, adminAfterC.session));
    expect(JSON.stringify(workspacesAfterC)).toContain(team.workspaceId);
    await coreAfterC.stop();
  });

  it('refuses to call a hold published when target, replacedRoot, and stagingRoot are all present', async () => {
    // Simulate a stop between renames where stagingRoot is still present and a fresh empty
    // directory later appeared at target (for example, NanoCore started on the missing target).
    const dataRoot = await copyRoot(afterBackupRoot);
    const localBackup = await copyRoot(backupRoot);
    const replacedRoot = `${dataRoot}.replaced-20261226T000001Z-bbbb2222`;
    const stagingRoot = `${dataRoot}.restore-staging`;
    const markerPath = `${dataRoot}.restore-in-progress`;

    fsSync.renameSync(dataRoot, replacedRoot);
    await mkdir(stagingRoot, { recursive: true });
    await writeFile(join(stagingRoot, 'staged.tmp'), 'staged-bytes');
    // Fresh empty directory created at target after the stop.
    await mkdir(join(dataRoot, 'server'), { recursive: true });
    await writeFile(join(dataRoot, 'server', 'empty-new.tmp'), 'new-empty-deployment');
    await writeFile(
      markerPath,
      JSON.stringify({
        dataRoot,
        replacedRoot,
        stagingRoot,
        backupId: 'bk-unpublished-c',
      }),
      { mode: 0o600 }
    );

    const refused = await runRestoreCommand('--backup-root', localBackup, '--data-root', dataRoot);
    expect(refused.code).not.toBe(0);
    expect(refused.output).toMatch(/not published/i);
    expect(refused.output).toMatch(/not the restored deployment/i);
    expect(refused.output).not.toMatch(/restore was published/i);
    expect(existsSync(markerPath)).toBe(true);
    expect(existsSync(replacedRoot)).toBe(true);
    expect(existsSync(stagingRoot)).toBe(true);

    // Follow the guide: leave marker, move target aside, restore replacedRoot back to target,
    // remove staging tree and marker, then start Core on the recovered deployment.
    const movedAside = `${dataRoot}.unexpected-target`;
    fsSync.renameSync(dataRoot, movedAside);
    fsSync.renameSync(replacedRoot, dataRoot);
    fsSync.rmSync(stagingRoot, { recursive: true, force: true });
    fsSync.rmSync(markerPath, { force: true });

    const recoveredCore = await startCore({ dataRoot, mode: 'server' });
    const recoveredWorkspaces = ok(
      await recoveredCore.call('workspace.list', {}, team.administrator.session)
    );
    expect(JSON.stringify(recoveredWorkspaces)).toContain(team.workspaceId);
    await recoveredCore.stop();
  });
});
