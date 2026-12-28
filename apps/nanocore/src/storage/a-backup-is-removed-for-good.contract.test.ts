// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  fixtureRoot,
  ok,
  type Reply,
  seedTeam,
  startCore,
  walkLiveTree,
} from '../test-support/core-process.js';
import { workspaceGenerationPath } from './fs-layout.js';

/** Codes with which Core says that another storage operation holds the Workspace for a moment. */
const BUSY = ['workspace_frozen', 'capacity-exceeded'];
const BACKUP = 'wsbak_01a29bf6-0000-7000-8000-000000000001';
const OTHER = 'wsbak_01a29bf6-0000-7000-8000-000000000002';
/** The longest path that the system accepts. */
const LONGEST_PATH = 4095;

let team: Awaited<ReturnType<typeof seedTeam>>;
/** A stopped deployment with an archived Workspace that has two backups. */
let archived: string;

const start = (dataRoot: string) => startCore({ dataRoot, mode: 'server', identified: true });
const resume = async () => start(await copyRoot(archived));

/** Calls one operation, and waits while a backup that Core takes by itself holds the Workspace. */
async function call(
  core: Core,
  operation: string,
  input: Readonly<Record<string, unknown>> = {},
  caller: Caller = team.administrator.session,
  requestId?: string
): Promise<Reply> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call(
      operation,
      { workspaceId: team.workspaceId, ...input },
      caller,
      requestId
    );
    if (!BUSY.includes(reply.body?.code) || Date.now() > deadline) return reply;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function remove(core: Core, backupId: string, requestId?: string, caller?: Caller, change = {}) {
  const confirmation = `permanently-remove-workspace-backup:${backupId}`;
  const input = { backupId, confirmation, ...change };
  return call(core, 'workspace.backup-remove', input, caller, requestId);
}

const removed = (backupId: string) => ({
  workspaceId: team.workspaceId,
  backupId,
  disposition: 'removed',
});

const verify = async (core: Core, backupId: string) =>
  (await call(core, 'workspace.backup-verify', { backupId })).status;

/** Every file and directory of the deployment that belongs to the backup. */
const filesOf = async (dataRoot: string, backupId: string) =>
  (await walkLiveTree(dataRoot))
    .map((entry) => entry.path.slice(dataRoot.length + 1))
    .filter((path) => path.includes(backupId));

/** The outcomes that the audit has for the removal of a backup, each with the person, oldest first. */
async function recorded(core: Core, backupId: string) {
  const reply = await core.call('audit.server-list', { limit: 100 }, team.administrator.session);
  return ok(reply)
    .auditEvents.filter(
      ({ action, resource }: { action: string; resource: string }) =>
        action === 'workspace.backup-remove' && resource === `workspace-backup:${backupId}`
    )
    .map(({ outcome, actor }: { outcome: string; actor: { id: string } }) => [outcome, actor.id])
    .reverse();
}

beforeAll(async () => {
  team = await seedTeam();
  const core = await start(team.dataRoot);
  for (const backupId of [BACKUP, OTHER])
    ok(await call(core, 'workspace.backup-capture', { backupId, purpose: 'backup' }));
  ok(await call(core, 'workspace.archive', {}, team.owner.session));
  await core.stop();
  archived = core.dataRoot;
});

afterAll(disposeCores);

describe('a backup that an administrator removes', () => {
  it('is gone with all of its files, and the audit names the administrator', async () => {
    let core = await resume();
    const requestId = randomUUID();
    expect(await filesOf(core.dataRoot, BACKUP)).not.toEqual([]);
    expect(ok(await remove(core, BACKUP, requestId))).toEqual(removed(BACKUP));
    expect(await filesOf(core.dataRoot, BACKUP)).toEqual([]);
    expect(await verify(core, BACKUP)).toBe(404);
    expect(await verify(core, OTHER)).toBe(200);
    const acts = await recorded(core, BACKUP);
    expect(acts.at(-1)).toEqual(['succeeded', team.administrator.userId]);

    // The same request gets the same answer, also after a crash. Another request finds no backup.
    await core.kill();
    core = await start(core.dataRoot);
    expect(ok(await remove(core, BACKUP, requestId))).toEqual(removed(BACKUP));
    expect((await remove(core, BACKUP)).status).toBe(404);
    expect(await recorded(core, BACKUP)).toEqual(acts);

    // A repeat of the request does not touch a later backup that got the same ID.
    ok(await call(core, 'workspace.backup-capture', { backupId: BACKUP, purpose: 'backup' }));
    expect(ok(await remove(core, BACKUP, requestId))).toEqual(removed(BACKUP));
    expect(await verify(core, BACKUP)).toBe(200);
  });

  it('can be the last one of a deleted Workspace, and the deletion names what remains', async () => {
    let core = await resume();
    const { items } = ok(await core.call('workspace.list', {}, team.owner.session));
    const { registryRevision: revision } = items.find(
      ({ workspace }: { workspace: { id: string } }) => workspace.id === team.workspaceId
    );
    const deletion = randomUUID();
    // A damaged backup is still one that is left. A directory that somebody else put there is none.
    const shelf = join(core.dataRoot, 'server', 'backups', 'workspaces', team.workspaceId);
    await rm(join(shelf, OTHER, 'manifest.json'));
    await mkdir(join(shelf, 'copy by hand'));
    const erase = async () =>
      ok(
        await call(
          core,
          'workspace.delete',
          {
            expectedRegistryRevision: revision,
            confirmation: `permanently-delete-workspace:${team.workspaceId}:${revision}`,
          },
          team.owner.session,
          deletion
        )
      ).deletion;
    const { recoveryBackupId, remainingBackupIds } = await erase();
    expect(remainingBackupIds).toEqual(expect.arrayContaining([recoveryBackupId, BACKUP, OTHER]));
    expect(remainingBackupIds).not.toContain('copy by hand');
    expect((await erase()).remainingBackupIds).toEqual(remainingBackupIds);
    for (const backupId of remainingBackupIds) {
      expect(ok(await remove(core, backupId))).toEqual(removed(backupId));
      expect(await filesOf(core.dataRoot, backupId)).toEqual([]);
    }
    expect((await erase()).remainingBackupIds).toEqual([]);
    expect(await readdir(shelf)).toEqual(['copy by hand']);

    await core.stop();
    core = await start(core.dataRoot);
    expect(await verify(core, recoveryBackupId)).toBe(404);
    expect((await call(core, 'workspace.read', {}, team.owner.session)).status).toBe(403);
  });
});

describe('a backup stays', () => {
  it('when somebody else asks, or the administrator does not confirm it', async () => {
    const core = await resume();
    for (const { session } of [team.owner, team.member, team.outsider])
      expect((await remove(core, BACKUP, undefined, session)).status).toBe(403);
    const other = { confirmation: `permanently-remove-workspace-backup:${OTHER}` };
    expect((await remove(core, BACKUP, undefined, undefined, other)).status).toBe(400);
    expect(await verify(core, BACKUP)).toBe(200);
  });

  it('while a restore from it is not finished', async () => {
    // A-FLT-57
    const { core, slot, requestId } = await stopRestore();
    const refused = await remove(core, BACKUP);
    expect([refused.status, refused.body.code]).toEqual([409, 'workspace_lifecycle_conflict']);

    // So the restore can still be finished, and then the backup can go.
    await chmod(slot, 0o700);
    const { attempt } = ok(
      await call(core, 'workspace.recovery-inspect', {
        selection: { kind: 'admission', requestId },
      })
    );
    expect(attempt.requestId).toBe(requestId);
    const selection = {
      kind: 'attempt',
      restoreOriginalKey: attempt.restoreOriginalKey,
      w7Revision: attempt.w7Revision,
    };
    const finished = ok(await call(core, 'workspace.recovery-finish', { selection }));
    expect(finished.disposition).toBe('restored');
    expect(ok(await remove(core, BACKUP))).toEqual(removed(BACKUP));
  });

  it('while a legal hold protects the Workspace', async () => {
    const dataRoot = await copyRoot(archived);
    const place = join(dataRoot, 'workspaces', team.workspaceId);
    const hold = `evb_${randomUUID()}`;
    // No public operation sets a legal hold.
    const database = new Database(workspaceGenerationPath(place, team.workspaceId, 1));
    try {
      database
        .prepare(
          `INSERT INTO evidence_bundles (evidence_bundle_id,workspace_id,source_kind,summary,raw_evidence_refs_json,redacted_evidence_refs_json,content_digests_json,retention_class,sensitivity_class,import_status,required_features_json,created_at)
           VALUES (?,?,'operator','Active hold','[]','[]','{}','legal-hold','internal','native','[]',?)`
        )
        .run(hold, team.workspaceId, new Date().toISOString());
    } finally {
      database.close();
    }
    const core = await start(dataRoot);
    const refused = await remove(core, BACKUP);
    expect([refused.status, refused.body.code]).toEqual([409, 'workspace_deletion_blocked']);
    expect(refused.raw).toContain(hold);
    expect(await verify(core, BACKUP)).toBe(200);
  });
});

describe('a removal that Core cannot prove', () => {
  it('is never told as removed, and the same request finishes it later', async () => {
    let core = await resume();
    const requestId = randomUUID();
    await removeWithoutProof(core, requestId);
    expect(await verify(core, BACKUP)).toBe(404);
    const { userId } = team.administrator;
    for (const act of await recorded(core, BACKUP)) expect(act).toEqual(['unknown', userId]);

    await core.kill();
    core = await start(core.dataRoot);
    expect(ok(await remove(core, BACKUP, requestId))).toEqual(removed(BACKUP));
    expect(await filesOf(core.dataRoot, BACKUP)).toEqual([]);
    expect((await recorded(core, BACKUP)).at(-1)).toEqual(['succeeded', userId]);
  });

  it('never takes a later backup that got the same ID', async () => {
    let core = await resume();
    const first = randomUUID();
    const captureAgain = async () => {
      await core.kill();
      core = await start(core.dataRoot);
      ok(await call(core, 'workspace.backup-capture', { backupId: BACKUP, purpose: 'backup' }));
    };
    await removeWithoutProof(core, first);
    await captureAgain();
    const repeated = await remove(core, BACKUP, first);
    expect([repeated.status, repeated.body.code]).toEqual([409, 'conflict']);
    expect(await verify(core, BACKUP)).toBe(200);

    // A new request removes the later one. That proves the first one gone too, whatever comes after.
    expect(ok(await remove(core, BACKUP))).toEqual(removed(BACKUP));
    await captureAgain();
    await removeWithoutProof(core, randomUUID());
    await captureAgain();
    expect(ok(await remove(core, BACKUP, first))).toEqual(removed(BACKUP));
    expect(await verify(core, BACKUP)).toBe(200);
  });
});

/** Asks for a removal that takes the backup off its shelf and then cannot remove all of its files. */
async function removeWithoutProof(core: Core, requestId: string): Promise<void> {
  const backups = join(core.dataRoot, 'server', 'backups');
  const staging = join(backups, '.staging', 'workspaces', team.workspaceId);
  await fillPath(join(backups, 'workspaces', team.workspaceId, BACKUP, 'deep'));
  const { disposition } = ok(await remove(core, BACKUP, requestId));
  // The rest of the case, and the clean-up of this file, need the short path again.
  const left = (await readdir(staging)).filter((name) => name.includes(BACKUP));
  for (const name of left)
    await rename(join(staging, name, 'deep'), join(await fixtureRoot(), 'deep'));
  expect([disposition, left.length]).toEqual(['unknown', 1]);
}

/** Makes directories in each other until the path is so long that it has no room at a longer place. */
async function fillPath(top: string): Promise<void> {
  let path = top;
  await mkdir(path);
  for (let room = LONGEST_PATH - path.length; room > 10; room = LONGEST_PATH - path.length) {
    path = join(path, 'd'.repeat(Math.min(room - 1, 200)));
    await mkdir(path);
  }
}

/** Ends Core during a restore from the backup. The next start cannot undo it, so it stays stopped. */
async function stopRestore() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const core = await resume();
    const slots = join(core.dataRoot, 'workspaces', '.restore', team.workspaceId);
    const requestId = randomUUID();
    let answered = false;
    const input = await reviewedRestore(core, team.workspaceId, BACKUP, team.administrator.session);
    const reply = call(core, 'workspace.backup-restore', input, undefined, requestId)
      .catch(() => undefined)
      .finally(() => {
        answered = true;
      });
    const find = async () => {
      const [revision] = await readdir(slots).catch(() => [] as string[]);
      const slot = revision && join(slots, revision);
      return slot && (await stat(join(slot, 'predecessor')).catch(() => undefined))
        ? slot
        : undefined;
    };
    while (!answered && !(await find()));
    await core.kill();
    await reply;
    const slot = await find();
    if (!slot) continue;
    await chmod(slot, 0o000);
    return { core: await start(core.dataRoot), slot, requestId };
  }
  throw new Error('No attempt ended Core during a restore.');
}
