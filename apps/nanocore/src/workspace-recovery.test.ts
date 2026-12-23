// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Reply,
  seedTeam,
  startCore,
} from './test-support/core-process.js';

const BUSY = ['workspace_frozen', 'capacity-exceeded'];
const BACKUP = 'wsbak_01a29bf6-0000-7000-8000-000000000001';
const LATER = 'Written after the backup';

let team: Awaited<ReturnType<typeof seedTeam>>;
/** A stopped deployment with an archived Workspace and a backup of it. */
let archived: string;
/** Directories that a case made unreadable. */
const closedPaths: string[] = [];

async function call(
  core: Core,
  operation: string,
  input: Readonly<Record<string, unknown>>,
  caller: Caller = team.administrator.session,
  requestId = input.requestId as string | undefined
): Promise<Reply> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call(operation, input, caller, requestId);
    if (!BUSY.includes(reply.body?.code) || Date.now() > deadline) return reply;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const start = (dataRoot: string) => startCore({ dataRoot, mode: 'server', identified: true });

const slots = (dataRoot: string) => join(dataRoot, 'workspaces', '.restore', team.workspaceId);

const restoreInput = () => ({
  workspaceId: team.workspaceId,
  backupId: BACKUP,
  acknowledgeLostSafety: true,
});

function recover(
  core: Core,
  step: 'inspect' | 'finish' | 'abandon',
  requestId: string,
  caller?: Caller
): Promise<Reply> {
  const selection = { kind: 'admission', requestId };
  return call(
    core,
    `workspace.recovery-${step}`,
    { workspaceId: team.workspaceId, selection },
    caller
  );
}

async function threadNames(core: Core): Promise<string[]> {
  const { workspaceId, owner } = team;
  const { items } = ok(await call(core, 'thread.list', { workspaceId }, owner.session));
  return items.map((item: { name: string }) => item.name);
}

async function auditOf(core: Core, action: string) {
  const { auditEvents } = ok(await call(core, 'audit.server-list', { limit: 100 }));
  return auditEvents.filter((item: { action: string }) => item.action === action);
}

/** The moments of a restore: its copy is being built, or it has just taken the live place. */
type Moment = 'candidate' | 'predecessor';

/** Ends Core at one moment of a restore, so that the Workspace stays in the restore. */
async function interruptRestore(moment: Moment) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const core = await start(await copyRoot(archived));
    const requestId = randomUUID();
    let answered = false;
    const reply = core
      .call(
        'workspace.backup-restore',
        { ...restoreInput(), requestId },
        team.administrator.session,
        requestId
      )
      .catch(() => undefined)
      .finally(() => {
        answered = true;
      });
    const find = async () => {
      const [revision] = await readdir(slots(core.dataRoot)).catch(() => [] as string[]);
      const slot = revision && join(slots(core.dataRoot), revision);
      return slot && (await stat(join(slot, moment)).catch(() => undefined)) ? slot : undefined;
    };
    while (!answered && !(await find()));
    await core.kill();
    await reply;
    const slot = await find();
    if (slot) return { dataRoot: core.dataRoot, requestId, slot };
  }
  throw new Error('No attempt ended Core during a restore.');
}

/** The start of Core cannot read what the interrupted restore left, so it cannot undo it. */
async function stopRestore(moment: Moment = 'candidate') {
  const { dataRoot, requestId, slot } = await interruptRestore(moment);
  closedPaths.push(slot);
  await chmod(slot, 0o000);
  const core = await start(dataRoot);
  return { core, requestId, repair: () => chmod(slot, 0o700) };
}

beforeAll(async () => {
  team = await seedTeam();
  const { workspaceId, owner } = team;
  const core = await start(team.dataRoot);
  const thread = (name: string) =>
    call(core, 'thread.create', { workspaceId, name, visibility: 'workspace' }, owner.session);
  ok(await thread('First'));
  ok(
    await call(core, 'workspace.backup-capture', {
      workspaceId,
      backupId: BACKUP,
      purpose: 'backup',
    })
  );
  ok(await thread(LATER));
  ok(await call(core, 'workspace.archive', { workspaceId }, owner.session));
  await core.stop();
  archived = core.dataRoot;
});

afterEach(async () => {
  for (const path of closedPaths.splice(0)) await chmod(path, 0o700).catch(() => undefined);
});

afterAll(disposeCores);

describe('a restore that stopped', () => {
  it('is shown with its reason, and gives the backup when a person finishes it', async () => {
    // A-FLT-57, A-FLT-64
    const stopped = await stopRestore('predecessor');
    const { requestId, repair } = stopped;
    let { core } = stopped;
    expect(ok(await recover(core, 'inspect', requestId))).toMatchObject({
      command: 'inspect',
      disposition: 'quarantined',
      nextAction: 'inspect',
      reason: expect.stringContaining('Everything is kept'),
    });
    expect((await recover(core, 'finish', requestId)).status).toBe(409);
    expect((await recover(core, 'abandon', requestId)).status).toBe(409);

    await repair();
    expect(ok(await recover(core, 'inspect', requestId))).toMatchObject({
      disposition: 'pending',
      nextAction: 'finish',
      reason: expect.stringContaining('abandon it'),
    });
    const done = { disposition: 'restored', nextAction: 'none' };
    expect(ok(await recover(core, 'finish', requestId))).toMatchObject({
      ...done,
      command: 'finish',
      capture: { backupId: BACKUP },
    });
    expect(await threadNames(core)).toContain('First');
    expect(await threadNames(core)).not.toContain(LATER);
    expect(await auditOf(core, 'workspace.recovery-finish')).toHaveLength(1);

    // Every later question gets the same truth, also after a crash and from the first requester.
    for (let round = 0; round < 2; round += 1) {
      expect(ok(await recover(core, 'inspect', requestId))).toMatchObject(done);
      expect(ok(await recover(core, 'finish', requestId))).toMatchObject(done);
      expect((await recover(core, 'abandon', requestId)).status).toBe(409);
      const repeated = await call(core, 'workspace.backup-restore', {
        ...restoreInput(),
        requestId,
      });
      expect(ok(repeated).disposition).toBe('restored');
      if (round === 0) {
        await core.kill();
        core = await start(core.dataRoot);
      }
    }
    expect(await threadNames(core)).not.toContain(LATER);
    expect(await auditOf(core, 'workspace.recovery-finish')).toHaveLength(1);
  });

  it('leaves the Workspace as it was when a person abandons it', async () => {
    // A-FLT-57
    const { core, requestId, repair } = await stopRestore('predecessor');
    await repair();
    const done = { disposition: 'abandoned', nextAction: 'none' };
    for (let round = 0; round < 2; round += 1)
      expect(ok(await recover(core, 'abandon', requestId))).toMatchObject(done);
    expect(ok(await recover(core, 'inspect', requestId))).toMatchObject(done);
    expect((await recover(core, 'finish', requestId)).status).toBe(409);
    expect(await auditOf(core, 'workspace.recovery-abandon')).toHaveLength(1);
    expect(await readdir(slots(core.dataRoot)).catch(() => [])).toEqual([]);

    const { workspaceId, owner } = team;
    ok(await call(core, 'workspace.unarchive', { workspaceId }, owner.session));
    expect(await threadNames(core)).toContain(LATER);
    ok(await call(core, 'workspace.archive', { workspaceId }, owner.session));
    const again = await call(core, 'workspace.backup-restore', {
      ...restoreInput(),
      requestId: randomUUID(),
    });
    expect(ok(again).disposition).toBe('restored');
  });

  it('stays the restore of its requester when another administrator finishes it', async () => {
    // A-PRT-103, A-FLT-57
    const { core, requestId, repair } = await stopRestore();
    await repair();
    const { userId } = team.member;
    const { token } = ok(
      await call(core, 'token.create', {
        scope: 'server-admin',
        workspaceIds: [],
        ownerUserId: userId,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
    );
    const second = { authorization: `Bearer ${token}` };
    expect(ok(await recover(core, 'finish', requestId, second)).disposition).toBe('restored');
    const [finished] = await auditOf(core, 'workspace.recovery-finish');
    expect(finished.actor).toMatchObject({ kind: 'user', id: userId });
    const again = await call(core, 'workspace.backup-restore', { ...restoreInput(), requestId });
    expect(ok(again).disposition).toBe('restored');
  });

  it('can be finished or undone after a crash interrupts the finish as well', async () => {
    // A-FLT-57, A-FLT-58
    const { core: first, requestId, repair } = await stopRestore();
    await repair();
    const reply = recover(first, 'finish', requestId).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await first.kill();
    await reply;
    const core = await start(first.dataRoot);
    const { disposition } = ok(await recover(core, 'inspect', requestId));
    expect(['abandoned', 'restored']).toContain(disposition);
    const { workspaceId, owner } = team;
    if (disposition === 'abandoned')
      ok(await call(core, 'workspace.unarchive', { workspaceId }, owner.session));
    const names = await threadNames(core);
    expect(names).toContain('First');
    expect(names.includes(LATER)).toBe(disposition === 'abandoned');
  });

  it('keeps the Workspace closed after the restore while files stay that Core cannot explain', async () => {
    // A-FLT-64
    let core = await start(await copyRoot(archived));
    const requestId = randomUUID();
    const { currentRevision } = ok(
      await call(core, 'workspace.backup-restore', { ...restoreInput(), requestId })
    );
    await core.stop();
    const unexplained = join(slots(core.dataRoot), String(currentRevision - 1), 'candidate');
    await mkdir(unexplained, { recursive: true, mode: 0o700 });
    core = await start(core.dataRoot);
    const { workspaceId, owner } = team;
    const read = () => call(core, 'thread.list', { workspaceId }, owner.session);
    expect((await read()).status).toBe(409);
    expect(ok(await recover(core, 'inspect', requestId))).toMatchObject({
      disposition: 'pending',
      nextAction: 'finish',
      reason: expect.any(String),
    });
    expect((await recover(core, 'finish', requestId)).status).toBe(409);
    expect((await stat(unexplained)).isDirectory()).toBe(true);
    expect((await read()).status).toBe(409);

    await rm(join(unexplained, '..'), { recursive: true });
    await rm(slots(core.dataRoot), { recursive: true });
    expect(ok(await recover(core, 'finish', requestId)).disposition).toBe('restored');
    expect((await read()).status).toBe(200);
  });

  it('names the request of the stopped restore, and answers only an administrator', async () => {
    // A-POL-76
    const { core, requestId } = await stopRestore();
    for (const step of ['inspect', 'finish', 'abandon'] as const) {
      const other = await recover(core, step, randomUUID());
      expect(other.status, step).toBe(404);
      expect(other.body.message).toContain(requestId);
      for (const { session } of [team.owner, team.member])
        expect((await recover(core, step, requestId, session)).status, step).toBe(403);
    }
    const byBackup = {
      workspaceId: team.workspaceId,
      selection: { kind: 'capture', backupId: BACKUP },
    };
    expect(ok(await call(core, 'workspace.recovery-inspect', byBackup)).currentRevision).toBe(
      ok(await recover(core, 'inspect', requestId)).currentRevision
    );
  });
});

describe('a Workspace that Core cannot trust', () => {
  it('is set aside for good by an administrator, with every byte kept', async () => {
    // A-STO-100, A-FLT-64
    const { workspaceId, owner, administrator } = team;
    let core = await start(await copyRoot(archived));
    ok(await call(core, 'workspace.unarchive', { workspaceId }, owner.session));
    const { id: healthy } = ok(
      await call(core, 'workspace.create', { name: 'Healthy' }, owner.session)
    );
    await core.stop();
    const root = join(core.dataRoot, 'workspaces', workspaceId);
    const files = (await readdir(root, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
    for (const path of files)
      if ((await readFile(path)).subarray(0, 15).toString() === 'SQLite format 3') {
        const file = await open(path, 'r+');
        await file.write(Buffer.alloc(4096, 0xa5), 0, 4096, 0);
        await file.close();
      }
    const bytes = () => Promise.all(files.map((path) => readFile(path, 'base64')));
    const before = await bytes();

    core = await start(core.dataRoot);
    const held = async () => {
      const { items } = ok(await call(core, 'administration.cleanup-read', {}));
      return items.find(
        ({ target }: { target: { kind: string; workspaceId: string } }) =>
          target.kind === 'workspace-registry' && target.workspaceId === workspaceId
      )?.state;
    };
    const { registryRevision, quarantineCheck } = await held();
    expect(quarantineCheck).toBe('database');
    const request = (id: string, revision: number) => ({
      workspaceId: id,
      requestId: randomUUID(),
      expectedRegistryRevision: revision,
      confirmation: `retire-quarantined-workspace:${id}:${revision}`,
    });
    const retire = (input: object, caller?: Caller) =>
      call(core, 'workspace.retire-quarantined', { ...input }, caller);
    const input = request(workspaceId, registryRevision);

    expect((await retire(input, owner.session)).status).toBe(403);
    expect((await retire({ ...input, confirmation: 'yes' })).status).toBe(400);
    const late = await retire(request(workspaceId, registryRevision + 1));
    expect(late.status).toBe(409);
    const { items } = ok(await call(core, 'workspace.list', {}, owner.session));
    const { registryRevision: current } = items.find(
      ({ workspace }: { workspace: { id: string } }) => workspace.id === healthy
    );
    const refused = await retire(request(healthy, current));
    expect([refused.status, refused.body.code]).toEqual([409, 'workspace_not_quarantined']);

    const retired = ok(await retire(input));
    expect(retired).toEqual({
      retirement: {
        workspaceId,
        ownerUserId: owner.userId,
        registryRevision: registryRevision + 1,
        status: 'retired',
        dataRetained: true,
        storageReclaimed: false,
      },
    });
    for (let round = 0; round < 2; round += 1) {
      expect(ok(await retire(input))).toEqual(retired);
      expect((await retire({ ...input, requestId: randomUUID() })).status).toBe(409);
      expect((await held()).registryStatus).toBe('retired');
      for (const { session } of [owner, administrator])
        for (const operation of ['thread.list', 'workspace.archive', 'workspace.unarchive']) {
          const reply = await call(core, operation, { workspaceId }, session);
          expect([403, 404, 409], `${operation}: ${reply.raw}`).toContain(reply.status);
        }
      expect(ok(await call(core, 'workspace.list', {}, owner.session)).items).toHaveLength(
        items.length
      );
      expect(await auditOf(core, 'workspace.retire-quarantined')).toHaveLength(1);
      expect(await bytes()).toEqual(before);
      if (round === 0) {
        await core.kill();
        core = await start(core.dataRoot);
      }
    }
  });
});

describe('a deleted Workspace', () => {
  it('stays deleted, and Core says that it cannot bring it back', async () => {
    const core = await start(await copyRoot(archived));
    const { workspaceId, owner, member, outsider } = team;
    const { items } = ok(await call(core, 'workspace.list', {}, owner.session));
    const { registryRevision } = items.find(
      ({ workspace }: { workspace: { id: string } }) => workspace.id === workspaceId
    );
    ok(
      await call(core, 'workspace.delete', {
        workspaceId,
        expectedRegistryRevision: registryRevision,
        confirmation: `permanently-delete-workspace:${workspaceId}:${registryRevision}`,
      })
    );
    const recover = (caller?: Caller) =>
      call(
        core,
        'workspace.deleted-recover',
        { workspaceId, requestId: randomUUID(), deletionRequestId: randomUUID() },
        caller
      );
    for (const caller of [owner.session, undefined]) {
      const reply = await recover(caller);
      expect([reply.status, reply.body.code]).toEqual([409, 'deleted_workspace_final']);
    }
    for (const caller of [member.session, outsider.session])
      expect((await recover(caller)).status).toBe(403);
    expect(core.output()).not.toMatch(/have no owner.*workspace\./);
  });
});
