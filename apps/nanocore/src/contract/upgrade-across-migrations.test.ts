// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  fixtureRoot,
  ok,
  openSession,
  type Reply,
  runRestoreCommandWith,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { type ContentRead, writeWorkspaceContent } from '../test-support/workspace-content.js';

const SHIPPED_DRIZZLE_DIR = fileURLToPath(new URL('../../drizzle', import.meta.url));

interface DrizzleJournalFile {
  version: string;
  dialect: string;
  entries: Array<{
    idx: number;
    version: string;
    when: number;
    tag: string;
    breakpoints: boolean;
  }>;
}

/** Finds every shipped Core and split Server-owner journal folder relative to a drizzle root. */
async function discoverServerJournalScopes(drizzleRoot: string): Promise<string[]> {
  const scopes: string[] = ['core'];
  for (const group of ['services', 'extensions']) {
    const groupDir = join(drizzleRoot, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of await readdir(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const scope = `${group}/${entry.name}`;
      if (existsSync(join(drizzleRoot, scope, 'meta', '_journal.json'))) scopes.push(scope);
    }
  }
  return scopes.sort();
}

/**
 * Copies the shipped `drizzle/` tree into a private temp directory and appends additive test-only
 * migrations to Core and every shipped split Server-owner journal (NanoHost, and automatically
 * Server Knowledge once shipped). Keeps working across baseline resets and future migrations
 * without adding any real migration to the repository.
 */
async function buildUpgradedDrizzleDir(
  steps: readonly { readonly tagSuffix: string; readonly sql: string }[]
): Promise<string> {
  const copy = join(await fixtureRoot(), 'drizzle');
  await cp(SHIPPED_DRIZZLE_DIR, copy, { recursive: true });
  const scopes = await discoverServerJournalScopes(copy);
  for (const scope of scopes) {
    const scopeDir = join(copy, scope);
    const journalPath = join(scopeDir, 'meta', '_journal.json');
    const journal = JSON.parse(await readFile(journalPath, 'utf8')) as DrizzleJournalFile;
    let nextIdx = journal.entries.length;
    let nextWhen = (journal.entries.at(-1)?.when ?? 1_798_000_000_000) + 60_000;
    for (const step of steps) {
      const prefix = String(nextIdx).padStart(4, '0');
      const tag = `${prefix}_${step.tagSuffix}`;
      journal.entries.push({
        idx: nextIdx,
        version: '6',
        when: nextWhen,
        tag,
        breakpoints: true,
      });
      await writeFile(join(scopeDir, `${tag}.sql`), step.sql, 'utf8');
      nextIdx += 1;
      nextWhen += 60_000;
    }
    await writeFile(journalPath, `${JSON.stringify(journal, null, 2)}\n`, 'utf8');
  }
  return copy;
}

async function sha256File(path: string): Promise<string> {
  return createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
}

async function filesIn(root: string): Promise<string[]> {
  if (!existsSync(root)) return [];
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map(({ parentPath, name }) => join(parentPath, name));
}

let team: Awaited<ReturnType<typeof seedTeam>>;
let content: readonly ContentRead[];
let original: readonly unknown[];
let versionN: { readonly dataRoot: string; readonly backupRoot: string };
let upgradedV1: string;
let upgradedV1Broken: string;
let upgradedV2: string;

async function call(
  core: Core,
  operation: string,
  input: Readonly<Record<string, unknown>>,
  caller = team.administrator.session
): Promise<Reply> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call(operation, input, caller);
    if (reply.body?.code !== 'workspace_frozen' || Date.now() > deadline) return reply;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function readContent(core: Core, caller = team.administrator.session): Promise<unknown[]> {
  const bodies: unknown[] = [];
  for (const { operation, input, marker } of content) {
    const reply = await call(core, operation, input, caller);
    expect(ok(reply) && reply.raw).toContain(marker);
    bodies.push(reply.body);
  }
  return bodies;
}

async function assertTeamAndContent(
  core: Core,
  expectPostBackupWorkspace: boolean,
  caller = team.administrator.session
): Promise<void> {
  expect(await readContent(core, caller)).toEqual(original);
  const { workspaceId, owner, member, outsider } = team;
  for (const [name, person] of Object.entries({ owner, member, outsider })) {
    const { userId, session } = await openSession(core, name);
    expect(userId).toBe(person.userId);
    const { status } = await core.call('workspace.read', { workspaceId }, session);
    expect(status, name).toBe(name === 'outsider' ? 403 : 200);
  }
  const listed = await call(core, 'workspace.list', {}, caller);
  expect(ok(listed)).toBeDefined();
  if (expectPostBackupWorkspace) {
    expect(listed.raw).toContain('Created after the backup');
  } else {
    expect(listed.raw).not.toContain('Created after the backup');
  }
}

beforeAll(async () => {
  team = await seedTeam();
  let core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  content = await writeWorkspaceContent(core, team.workspaceId, team.owner);
  await core.stop();

  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  original = await readContent(core);
  const { backupId } = ok(await call(core, 'backup.create', {}));
  ok(await call(core, 'backup.verify', { backupId }));
  ok(await call(core, 'workspace.create', { name: 'Created after the backup' }));
  await core.stop();

  versionN = {
    dataRoot: core.dataRoot,
    backupRoot: join(`${core.dataRoot}.backups`, backupId),
  };

  upgradedV1 = await buildUpgradedDrizzleDir([
    {
      tagSuffix: 'upgrade_proof_step1',
      sql: 'CREATE TABLE `_upgrade_proof_step1` (`id` text PRIMARY KEY NOT NULL);\n',
    },
  ]);
  upgradedV1Broken = await buildUpgradedDrizzleDir([
    {
      tagSuffix: 'upgrade_proof_step1',
      sql: [
        'CREATE TABLE `_upgrade_proof_step1` (`id` text PRIMARY KEY NOT NULL);',
        '--> statement-breakpoint',
        'CREATE TABLE `_upgrade_proof_step1` (`id` text PRIMARY KEY NOT NULL);',
        '',
      ].join('\n'),
    },
  ]);
  upgradedV2 = await buildUpgradedDrizzleDir([
    {
      tagSuffix: 'upgrade_proof_step1',
      sql: 'CREATE TABLE `_upgrade_proof_step1` (`id` text PRIMARY KEY NOT NULL);\n',
    },
    {
      tagSuffix: 'upgrade_proof_step2',
      sql: 'CREATE TABLE `_upgrade_proof_step2` (`id` text PRIMARY KEY NOT NULL);\n',
    },
  ]);
});

afterAll(async () => {
  await disposeCores();
});

describe('upgrading across additive Core and Server-owner migrations (DA-1, A-STO-31)', () => {
  it('starts Core on an existing deployment one migration behind, migrates it up to date, and preserves all stored data', async () => {
    // DA-1, A-STO-19
    const dataRoot = await copyRoot(versionN.dataRoot);

    let core = await startCore({
      dataRoot,
      mode: 'server',
      drizzleDir: upgradedV1,
    });
    await assertTeamAndContent(core, true);

    // The upgraded deployment can create and verify fresh backups and restart cleanly.
    const { backupId } = ok(await call(core, 'backup.create', {}));
    ok(await call(core, 'backup.verify', { backupId }));
    await core.stop();

    core = await startCore({
      dataRoot,
      mode: 'server',
      drizzleDir: upgradedV1,
    });
    await assertTeamAndContent(core, true);
    await core.stop();
  });

  it('verifies and restores a deployment backup from one migration earlier, and the next start migrates Core and Server owners up to date', async () => {
    // DA-1, A-FLT-57, A-STO-31
    const backupCopy = await copyRoot(versionN.backupRoot);
    const restoredRoot = join(dirname(backupCopy), 'restored');

    // Real openkit-restore under the newer release admits the earlier backup.
    const restored = await runRestoreCommandWith(
      ['--backup-root', backupCopy, '--data-root', restoredRoot, '--replaces', versionN.dataRoot],
      { drizzleDir: upgradedV1 }
    );
    expect(restored.code, restored.output).toBe(0);

    // Real Core start under the newer release brings Core and Host up to date with all pre-backup data intact.
    const core = await startCore({
      dataRoot: restoredRoot,
      mode: 'server',
      drizzleDir: upgradedV1,
    });
    const restoredAdmin = await openSession(core, 'administrator', 'sign-in');
    await assertTeamAndContent(core, false, restoredAdmin.session);

    // A running newer release can also verify a backup made before the update.
    const backupId = basename(versionN.backupRoot);
    await cp(versionN.backupRoot, join(`${restoredRoot}.backups`, backupId), {
      recursive: true,
      preserveTimestamps: true,
    });
    ok(await call(core, 'backup.verify', { backupId }, restoredAdmin.session));
    await core.stop();
  });

  it('refuses a deployment and a backup from a later version before writing anything, with a truthful message', async () => {
    // DA-1, A-STO-19, A-FLT-58
    const dataRoot = await copyRoot(versionN.dataRoot);
    const upgraded = await startCore({
      dataRoot,
      mode: 'server',
      drizzleDir: upgradedV1,
    });
    const { backupId } = ok(await call(upgraded, 'backup.create', {}));
    await upgraded.stop();

    const corePath = join(dataRoot, 'server', 'db', 'core.sqlite');
    const nhPath = join(dataRoot, 'server', 'extensions', 'nanohost', 'state.sqlite');
    const coreBefore = await sha256File(corePath);
    const nhBefore = await sha256File(nhPath);

    // Older Core (shipped journals, version N) must refuse the version N+1 Data Root without writing a byte.
    await expect(startCore({ dataRoot, mode: 'server' })).rejects.toThrow(
      /newer version|beyond this release/i
    );
    const startError = await startCore({ dataRoot, mode: 'server' }).catch(
      (error: unknown) => error
    );
    const startMessage = startError instanceof Error ? startError.message : String(startError);
    expect(startMessage).not.toContain('A fresh v0.2.0 installation is required.');
    expect(startMessage).not.toContain('Storage Reinstall');
    expect(await sha256File(corePath)).toBe(coreBefore);
    expect(await sha256File(nhPath)).toBe(nhBefore);

    // Older openkit-restore must refuse the version N+1 backup and leave target empty.
    const newerBackup = join(`${dataRoot}.backups`, backupId);
    const targetRoot = join(await fixtureRoot(), 'downgrade-target');
    const restoreAttempt = await runRestoreCommandWith([
      '--backup-root',
      newerBackup,
      '--data-root',
      targetRoot,
      '--replaces',
      'none',
    ]);
    expect(restoreAttempt.code, restoreAttempt.output).not.toBe(0);
    expect(restoreAttempt.output).toMatch(/newer version|beyond this release/i);
    expect(restoreAttempt.output).not.toContain('A fresh v0.2.0 installation is required.');
    expect(await filesIn(targetRoot)).toEqual([]);
  });

  it('repeats cleanly after an interrupted migration start and advances across multiple pending migrations', async () => {
    // DA-1, A-STO-19
    const dataRoot = await copyRoot(versionN.dataRoot);

    // First start fails mid-migration after statement 1 already executed in the transaction.
    await expect(
      startCore({
        dataRoot,
        mode: 'server',
        drizzleDir: upgradedV1Broken,
      })
    ).rejects.toThrow(/Failed to apply core native Drizzle migrations|migration_failed/i);

    // Repeating start with the valid upgraded journals succeeds and preserves everything.
    const coreV1 = await startCore({
      dataRoot,
      mode: 'server',
      drizzleDir: upgradedV1,
    });
    await assertTeamAndContent(coreV1, true);
    await coreV1.stop();

    // Advancing a second release step (V1 -> V2) also succeeds cleanly.
    const coreV2 = await startCore({
      dataRoot,
      mode: 'server',
      drizzleDir: upgradedV2,
    });
    await assertTeamAndContent(coreV2, true);
    await coreV2.stop();
  });
});
