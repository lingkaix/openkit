// openkit-test-platform: posix

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { restorePreview, reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  partOfSetup,
  type Reply,
  seedTeam,
  startCore,
  walkLiveTree,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { dailyBackupIsMade } from '../test-support/outside-host.js';
import {
  type ContentRead,
  page,
  writeKnowledge,
  writeLightApp,
  writeWorkspaceContent,
} from '../test-support/workspace-content.js';

/** Codes with which Core says that another storage operation holds the Workspace for a moment. */
const BUSY = ['workspace_frozen', 'capacity-exceeded'];

let team: Awaited<ReturnType<typeof seedTeam>>;
let captured: { readonly dataRoot: string; readonly backupId: string; readonly later: string };
let content: readonly ContentRead[];
let original: ReadonlyMap<string, string>;
let knowledge: () => {
  readonly reads: readonly ContentRead[];
  readonly texts: ReadonlyMap<string, string>;
};
let automationId: string;
/** Threads that the member cannot read: one that is private, and one that a governed change restricts. */
let closed: Readonly<Record<'private' | 'restricted', () => string>>;

/** Calls one operation, and waits while a backup of its own or of Core holds the Workspace. */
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

async function readContent(core: Core, reads = content): Promise<Map<string, string>> {
  const texts = new Map<string, string>();
  for (const { name, operation, input } of reads)
    texts.set(name, JSON.stringify(ok(await call(core, operation, input, team.owner.session))));
  return texts;
}

function start(dataRoot: string): Promise<Core> {
  return startCore({ dataRoot, mode: 'server', identified: true });
}

/** A later start of the captured deployment, with the Workspace archived when the case restores it. */
async function resume(archived = true): Promise<Core> {
  const core = await start(await copyRoot(captured.dataRoot));
  if (archived) await archive(core);
  return core;
}

async function archive(core: Core): Promise<void> {
  const { workspaceId, owner } = team;
  const reply = await call(core, 'workspace.archive', { workspaceId }, owner.session);
  expect(ok(reply).state).toBe('archived');
}

async function restore(core: Core): Promise<Reply> {
  const caller = team.administrator.session;
  const input = await reviewedRestore(core, team.workspaceId, captured.backupId, caller);
  return call(core, 'workspace.backup-restore', input, caller);
}

/** The input of one backup of the Workspace; the first one is the backup that the cases restore. */
function backup(last: number) {
  const { workspaceId } = team;
  const backupId = captured.backupId.replace(/.$/, last.toString(16));
  return { workspaceId, backupId, purpose: 'backup' };
}

async function threadNames(core: Core): Promise<string[]> {
  const { workspaceId, owner } = team;
  const { items } = ok(await call(core, 'thread.list', { workspaceId }, owner.session));
  return items.map((item: { name: string }) => item.name);
}

beforeAll(async () => {
  team = await seedTeam();
  // The content is written by a build that takes no backup of its own.
  let core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  const { workspaceId, owner, administrator } = team;
  content = await writeWorkspaceContent(core, workspaceId, owner, false);
  knowledge = await partOfSetup(async () => {
    const reads = await writeKnowledge(core, workspaceId, owner);
    return { reads, texts: await readContent(core, reads) };
  });
  const { threadId } = content[0]!.input as { threadId: string };
  const automation = ok(
    await core.call(
      'automation.create',
      { workspaceId, threadId, name: 'Hourly', intervalSeconds: 3600, prompt: 'Report.' },
      owner.session
    )
  );
  automationId = automation.id;
  const enabled = ok(
    await core.call(
      'automation.update',
      {
        automationId,
        expectedRevision: automation.revision,
        status: 'active',
        scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      owner.session
    )
  );
  expect(enabled.status).toBe('active');
  const own = ok(await core.call('thread.create', { workspaceId, name: 'Own' }, owner.session));
  closed = {
    private: () => own.id,
    restricted: await partOfSetup(() =>
      restrictThread(core, workspaceId, owner, { readers: [owner] })
    ),
  };
  original = await readContent(core);
  await core.stop();

  const day = new Date().toISOString().slice(0, 10);
  core = await start(team.dataRoot);
  const backupId = 'wsbak_01a29bf6-0000-7000-8000-000000000001';
  const backup = { workspaceId, backupId };
  expect(
    ok(
      await call(
        core,
        'workspace.backup-capture',
        { ...backup, purpose: 'backup' },
        administrator.session
      )
    ).disposition
  ).toBe('sealed');
  // Core also makes a backup of each day by itself. It is there before a case compares the backups.
  await dailyBackupIsMade(core, team, day);
  const later = 'Written after the backup';
  ok(
    await call(
      core,
      'thread.create',
      { workspaceId, name: later, visibility: 'workspace' },
      owner.session
    )
  );
  await core.stop();
  captured = { dataRoot: core.dataRoot, backupId, later };
});

afterAll(disposeCores);

describe('a Workspace backup', () => {
  it('gives back the captured content after a restore and a crash, without later changes', async () => {
    // A-STO-57, A-FLT-57
    let core = await resume();
    expect(ok(await restore(core)).disposition).toBe('restored');
    await core.kill();
    core = await start(core.dataRoot);
    expect(await readContent(core)).toEqual(original);
    expect(await threadNames(core)).not.toContain(captured.later);
  });

  it('gives back the captured Knowledge, without a later edit', async () => {
    // A-STO-57, A-FLT-57
    const { reads, texts } = knowledge();
    const { workspaceId, owner } = team;
    let core = await resume(false);
    const listed = await call(core, 'knowledge.notebook.list', { workspaceId }, owner.session);
    const edit = {
      workspaceId,
      baseRevision: ok(listed).notebookRevision,
      path: 'later.md',
      summary: 'Add a later page',
      content: page('Later', 'Page swift', { kind: 'workspace', workspaceId }),
    };
    ok(await call(core, 'knowledge.notebook.create', edit, owner.session));
    await archive(core);
    ok(await restore(core));
    await core.kill();
    core = await start(core.dataRoot);
    expect(await readContent(core, reads)).toEqual(texts);
  });

  it('gives back the records of a Light App', async () => {
    // A-STO-57
    const { administrator, owner } = team;
    const core = await start(await copyRoot(captured.dataRoot));
    const { id: workspaceId } = ok(
      await core.call('workspace.create', { name: 'With a Light App' }, owner.session)
    );
    const settled: Core = { ...core, call: (name, body = {}, as) => call(core, name, body, as) };
    const { operation, input } = await writeLightApp(settled, workspaceId, owner);
    const before = ok(await call(core, operation, input, owner.session));
    const backup = { workspaceId, backupId: captured.backupId.replace(/1$/, '2') };
    ok(
      await call(
        core,
        'workspace.backup-capture',
        { ...backup, purpose: 'backup' },
        administrator.session
      )
    );
    ok(await call(core, 'workspace.archive', { workspaceId }, owner.session));
    ok(
      await call(
        core,
        'workspace.backup-restore',
        await reviewedRestore(core, workspaceId, backup.backupId, administrator.session),
        administrator.session
      )
    );
    expect(ok(await call(core, operation, input, owner.session))).toEqual(before);
  });

  it('restores access for a captured member removed later whose Server account is still active', async () => {
    // A-POL-35: membership returns to capture while Server activation is checked today.
    const { workspaceId, owner, member } = team;
    const core = await resume(false);
    const [thread] = content;
    const { items } = ok(await call(core, 'workspace.member-list', { workspaceId }, owner.session));
    const { revision } = items.find((item: { userId: string }) => item.userId === member.userId);
    ok(
      await call(
        core,
        'workspace.member-remove',
        { workspaceId, targetUserId: member.userId, expectedRevision: revision },
        owner.session
      )
    );
    const readAsMember = () => call(core, thread!.operation, thread!.input, member.session);
    expect((await readAsMember()).status).toBe(403);
    await archive(core);
    ok(await restore(core));
    const restored = ok(await call(core, thread!.operation, thread!.input, owner.session));
    expect(restored.id).toBe(thread!.input.threadId);
    expect(ok(await readAsMember()).id).toBe(restored.id);
  });

  it.each(['private', 'restricted'] as const)(
    'gives a %s Thread back to its owner, and keeps it closed for the other members',
    async (kind) => {
      // A-POL-35, A-POL-52
      const threadId = closed[kind]();
      const { workspaceId, owner, member } = team;
      const core = await resume();
      ok(await restore(core));
      const own = await call(core, 'thread.read', { workspaceId, threadId }, owner.session);
      expect(ok(own) && own.raw).toContain(threadId);
      const [thread] = content;
      expect((await call(core, thread!.operation, thread!.input, member.session)).status).toBe(200);
      const reply = await call(core, 'thread.read', { workspaceId, threadId }, member.session);
      expect([403, 404], reply.raw).toContain(reply.status);
      const listed = await call(core, 'thread.list', { workspaceId }, member.session);
      expect(ok(listed) && listed.raw).not.toContain(threadId);
    }
  );

  it('starts no scheduled work after a restore before a person enables it again', async () => {
    // A-STO-22, A-POL-35
    const { owner } = team;
    const core = await resume();
    ok(await restore(core));
    const { items } = ok(await call(core, 'automation.list', {}, owner.session));
    expect(items).toMatchObject([{ id: automationId, status: 'paused', nextScheduledAt: null }]);
  });

  it('is taken, read and restored only by an administrator', async () => {
    // A-POL-25, A-POL-60, A-POL-76
    const { workspaceId, owner, member, administrator } = team;
    const { backupId, later } = captured;
    const core = await resume(false);
    for (const { session } of [owner, member]) {
      for (const [operation, input] of [
        ['workspace.backup-capture', { purpose: 'backup' }],
        ['workspace.backup-verify', {}],
        ['workspace.backup-download', {}],
        ['workspace.backup-restore-preview', {}],
      ] as const)
        expect(
          (await call(core, operation, { workspaceId, backupId, ...input }, session)).status,
          operation
        ).toBe(403);
    }
    expect(await threadNames(core)).toContain(later);
    const download = await call(
      core,
      'workspace.backup-download',
      { workspaceId, backupId },
      administrator.session
    );
    expect(download.status).toBe(200);
    expect(download.raw.length).toBeGreaterThan(1000);
    await archive(core);
    const input = await reviewedRestore(core, workspaceId, backupId, administrator.session);
    for (const { session } of [owner, member]) {
      expect((await call(core, 'workspace.backup-restore', input, session)).status).toBe(403);
    }
    ok(await call(core, 'workspace.unarchive', { workspaceId }, owner.session));
    expect(await threadNames(core)).toContain(later);
  });

  it('does not replace a Workspace that people still use', async () => {
    // A-FLT-57
    const { workspaceId, administrator, owner } = team;
    const core = await resume();
    const input = await reviewedRestore(
      core,
      workspaceId,
      captured.backupId,
      administrator.session
    );
    ok(await call(core, 'workspace.unarchive', { workspaceId }, owner.session));
    const selected = await restorePreview(
      core,
      { workspaceId, backupId: captured.backupId },
      administrator.session
    );
    expect(selected.canRestore).toBe(false);
    expect(selected.blockers).toContainEqual(
      expect.objectContaining({ code: 'workspace_not_archived' })
    );
    expect(
      (await call(core, 'workspace.backup-restore', input, administrator.session)).status
    ).toBe(409);
    expect(await threadNames(core)).toContain(captured.later);
  });

  it('keeps Core able to start, and the Workspace intact, wherever a crash interrupts it', async () => {
    // A-FLT-57, A-FLT-58, A-PRT-106
    const { workspaceId, administrator } = team;
    const capture = (core: Core, last: number, requestId?: string) =>
      call(core, 'workspace.backup-capture', backup(last), administrator.session, requestId);
    const verdict = async (core: Core, last: number) => {
      const { backupId } = backup(last);
      const input = { workspaceId, backupId };
      const reply = await call(core, 'workspace.backup-verify', input, administrator.session);
      return reply.body.disposition;
    };
    let core = await resume(false);
    // An interrupted backup leaves different files behind at different moments.
    let last = 1;
    let interrupted = 0;
    for (const delay of [10, 20, 35, 50, 70, 100, 400, 1600]) {
      last += 1;
      const requestId = randomUUID();
      const reply = capture(core, last, requestId).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, delay));
      await core.kill();
      const first = await reply;
      core = await start(core.dataRoot);
      // The same request again gives a complete backup, never the rest of the interrupted one.
      expect(ok(await capture(core, last, requestId)).disposition).toBe('sealed');
      expect(await verdict(core, last)).toBe('verified');
      if (first?.status !== 200) interrupted += 1;
    }
    expect(interrupted).toBeGreaterThan(0);
    expect(await readContent(core)).toEqual(original);
    expect(ok(await capture(core, last + 1)).disposition).toBe('sealed');
    expect(await verdict(core, last + 1)).toBe('verified');
  });

  it('is never passed off as the backup of a later request', async () => {
    // A-PRT-104: the later request asks for the state of now, which the earlier backup does not hold.
    const { administrator } = team;
    const core = await resume(false);
    const later = await call(core, 'workspace.backup-capture', backup(1), administrator.session);
    expect([400, 409], later.raw).toContain(later.status);
  });

  it.each([
    ['damaged', changeOneByte],
    ['incomplete', rm],
  ] as const)(
    'is refused when it is %s, and leaves the Workspace as it is',
    async (_what, fault) => {
      // A-STO-120, A-FLT-57
      const { workspaceId, administrator, owner } = team;
      const { backupId, later } = captured;
      const core = await resume();
      const input = await reviewedRestore(core, workspaceId, backupId, administrator.session);
      await fault(await largestFile(core.dataRoot, backupId));
      const verified = await call(
        core,
        'workspace.backup-verify',
        { workspaceId, backupId },
        administrator.session
      );
      expect(verified).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
      const refused = await call(core, 'workspace.backup-restore', input, administrator.session);
      expect(refused).toMatchObject({
        status: verified.status,
        body: { code: verified.body.code, message: verified.body.message },
      });
      ok(await call(core, 'workspace.unarchive', { workspaceId }, owner.session));
      expect(await threadNames(core)).toContain(later);
      expect(await readContent(core)).toEqual(original);
    }
  );

  it('refuses a backup made by an earlier version with a plain message before any change, keeping the backup intact', async () => {
    const { workspaceId, administrator, owner } = team;
    const { backupId, later } = captured;
    const core = await resume();
    const input = await reviewedRestore(core, workspaceId, backupId, administrator.session);
    ok(await call(core, 'workspace.unarchive', { workspaceId }, owner.session));
    const backupsDir = join(core.dataRoot, 'server', 'backups', 'workspaces', workspaceId);
    const bundleDir = join(backupsDir, backupId);
    const dbPath = join(bundleDir, 'db', 'workspace.sqlite');
    const manifestPath = join(bundleDir, 'manifest.json');
    const sealPath = join(bundleDir, 'seal.json');
    const expectedMessage =
      'This backup was made by a different version of OpenKit and this version cannot restore it.';

    const resealPortableDb = async (nextBytes: Buffer) => {
      // A portable backup created via VACUUM INTO uses rollback journal mode (SQLite header bytes
      // 18-19 = 1) rather than WAL (2), so readonly verification never creates a -shm sidecar.
      const portableDbBytes = Buffer.from(nextBytes);
      portableDbBytes[18] = 1;
      portableDbBytes[19] = 1;
      await writeFile(dbPath, portableDbBytes);
      const dbSha = `sha256:${createHash('sha256').update(portableDbBytes).digest('hex')}`;
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
        inventory: Array<{ path: string; bytes: number; sha256: string }>;
      };
      const dbEntry = manifest.inventory.find((entry) => entry.path === 'db/workspace.sqlite');
      expect(dbEntry).toBeDefined();
      dbEntry!.bytes = portableDbBytes.byteLength;
      dbEntry!.sha256 = dbSha;
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      const seal = JSON.parse(await readFile(sealPath, 'utf8')) as { manifestDigest: string };
      seal.manifestDigest = `sha256:${sha256CanonicalJson(manifest)}`;
      await writeFile(sealPath, `${JSON.stringify(seal, null, 2)}\n`, 'utf8');
    };

    // Earlier version backup (rc.4 SQLite ledger).
    const archive = fileURLToPath(
      new URL('../test-support/older-data-roots/v0.2.0-rc.4.tar.gz', import.meta.url)
    );
    const { stdout: dbBytes } = await promisify(execFile)(
      'tar',
      [
        '-xOzf',
        archive,
        './workspaces/ws_01a29d52-7d12-7481-8082-ddd55d5d2e5b/db/ws_ws_01a29d52-7d12-7481-8082-ddd55d5d2e5b.gen_1.sqlite',
      ],
      { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 }
    );
    await resealPortableDb(dbBytes);

    const manifestBefore = await readFile(manifestPath);
    const dbBefore = await readFile(dbPath);

    const verified = await call(
      core,
      'workspace.backup-verify',
      { workspaceId, backupId },
      administrator.session
    );
    expect(verified.status).toBe(409);
    expect(verified.body.code).toBe('recovery_required');
    expect(verified.body.message).toBe(expectedMessage);
    expect(verified.body.message).not.toContain('The Knowledge of this Workspace cannot be read');

    // Refused on an active Workspace BEFORE freezing or making a preservation backup,
    // keeping pages, schema, and live work untouched.
    const activeBackupsBefore = await readdir(backupsDir);
    const activeRefused = await call(
      core,
      'workspace.backup-restore',
      input,
      administrator.session
    );
    expect(activeRefused.status, activeRefused.raw).toBe(409);
    expect(activeRefused.body.code).toBe('recovery_required');
    expect(activeRefused.body.message).toBe(expectedMessage);
    expect(await readdir(backupsDir)).toEqual(activeBackupsBefore);
    expect(await readContent(core, knowledge().reads)).toEqual(knowledge().texts);
    const listBefore = ok(
      await call(core, 'knowledge.notebook.list', { workspaceId }, owner.session)
    );

    ok(await call(core, 'workspace.archive', { workspaceId }, owner.session));
    const backupsBefore = await readdir(backupsDir);
    const refused = await call(core, 'workspace.backup-restore', input, administrator.session);
    expect(refused.status, refused.raw).toBe(409);
    expect(refused.body.code).toBe('recovery_required');
    expect(refused.body.message).toBe(expectedMessage);
    // Refusal happened before preservation capture or any change; backup files stay intact.
    expect(await readdir(backupsDir)).toEqual(backupsBefore);
    expect((await readFile(manifestPath)).equals(manifestBefore)).toBe(true);
    expect((await readFile(dbPath)).equals(dbBefore)).toBe(true);

    ok(await call(core, 'workspace.unarchive', { workspaceId }, owner.session));
    expect(await threadNames(core)).toContain(later);
    expect(await readContent(core)).toEqual(original);
    expect(await readContent(core, knowledge().reads)).toEqual(knowledge().texts);
    expect(
      ok(await call(core, 'knowledge.notebook.list', { workspaceId }, owner.session))
        .notebookRevision
    ).toBe(listBefore.notebookRevision);
  });
});

/** The largest file that this backup keeps on disk. */
async function largestFile(dataRoot: string, backupId: string): Promise<string> {
  const files: { readonly path: string; readonly size: number }[] = [];
  for (const entry of await walkLiveTree(dataRoot)) {
    if (entry.kind === 'file' && entry.path.includes(backupId))
      files.push({ path: entry.path, size: (await stat(entry.path)).size });
  }
  const largest = files.sort((left, right) => right.size - left.size)[0];
  if (!largest) throw new Error('The Data Root names no file of this backup.');
  return largest.path;
}

/** Changes one byte in the middle of a file, as a failing disk does. */
async function changeOneByte(path: string): Promise<void> {
  const file = await open(path, 'r+');
  try {
    const byte = Buffer.alloc(1);
    const middle = Math.floor((await file.stat()).size / 2);
    await file.read(byte, 0, 1, middle);
    byte[0] = byte[0]! ^ 0xff;
    await file.write(byte, 0, 1, middle);
  } finally {
    await file.close();
  }
}
