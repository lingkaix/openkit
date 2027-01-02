// openkit-test-platform: posix

import { mkdir, readdir, rm, truncate, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  type Caller,
  type Core,
  copyRoot,
  daysPastMidnight,
  disposeCores,
  ok,
  openSession,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';

const DAY_MS = 86_400_000;
const PAST_MIDNIGHT = daysPastMidnight();

let team: Awaited<ReturnType<typeof seedTeam>>;
/** A Token of the administrator that outlives the days of these cases. */
let administrator: Caller;

interface Day {
  readonly core: Core;
  readonly owner: Person;
  /** The UTC date that this process sees. */
  readonly date: string;
}

/** Starts the deployment so many days later. The owner signs in again, because sessions end. */
async function startDay(dataRoot: string, daysLater: number): Promise<Day> {
  const core = await startCore({
    dataRoot,
    mode: 'server',
    identified: true,
    daysLater: PAST_MIDNIGHT + daysLater,
  });
  return {
    core,
    owner: await openSession(core, 'owner'),
    date: new Date(core.now()).toISOString().slice(0, 10),
  };
}

interface Recorded {
  readonly action: string;
  readonly outcome: string;
  readonly resource: string | null;
  readonly createdAt: string;
  readonly actor: { readonly kind: string };
}

/** What Core did on its own with the backups of one Workspace, the newest first. */
async function ownActs(day: Day, action: string, workspaceId: string): Promise<Recorded[]> {
  const found: Recorded[] = [];
  let cursor: string | undefined;
  do {
    const { auditEvents, nextCursor } = ok(
      await day.core.call(
        'audit.server-list',
        { limit: 100, ...(cursor ? { cursor } : {}) },
        administrator
      )
    );
    found.push(
      ...auditEvents.filter(
        (event: Recorded & { workspaceId: string | null }) =>
          event.action === action &&
          event.workspaceId === workspaceId &&
          event.actor.kind === 'system'
      )
    );
    cursor = nextCursor ?? undefined;
  } while (cursor);
  return found;
}

const backupOf = ({ resource }: Recorded) => resource!.replace('workspace-backup:', '');

/** Waits for the backup that Core makes on this day without a request, and gives its id. */
async function backupOfDay(day: Day, workspaceId = team.workspaceId): Promise<string> {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const [newest] = await ownActs(day, 'workspace.backup-capture', workspaceId);
    if (newest?.outcome === 'succeeded' && newest.createdAt.startsWith(day.date))
      return backupOf(newest);
    if (Date.now() > deadline) throw new Error(`Core made no backup on ${day.date}.`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

function verify(day: Day, backupId: string) {
  const { workspaceId } = team;
  return day.core.call('workspace.backup-verify', { workspaceId, backupId }, administrator);
}

async function write(day: Day, name: string): Promise<void> {
  const { workspaceId } = team;
  ok(
    await day.core.call(
      'thread.create',
      { workspaceId, name, visibility: 'workspace' },
      day.owner.session
    )
  );
}

async function threadNames(day: Day): Promise<string[]> {
  const { items } = ok(
    await day.core.call('thread.list', { workspaceId: team.workspaceId }, day.owner.session)
  );
  return items.map((item: { name: string }) => item.name);
}

beforeAll(async () => {
  team = await seedTeam();
  const core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  const { token } = ok(
    await core.call(
      'token.create',
      {
        scope: 'server-admin',
        ownerUserId: team.administrator.userId,
        expiresAt: new Date(Date.now() + 30 * DAY_MS).toISOString(),
      },
      team.administrator.session
    )
  );
  administrator = { authorization: `Bearer ${token}` };
  await core.stop();
});

afterAll(disposeCores);

describe('a Workspace that nobody backs up', () => {
  it('can go back to an earlier day', async () => {
    // A-STO-57
    const { workspaceId } = team;
    let day = await startDay(await copyRoot(team.dataRoot), 1);
    await write(day, 'Of the first day');
    await day.core.stop();

    day = await startDay(day.core.dataRoot, 2);
    const backupId = await backupOfDay(day);
    await write(day, 'Of the second day');
    const { owner, core } = day;
    ok(await core.call('workspace.archive', { workspaceId }, owner.session));
    ok(
      await core.call(
        'workspace.backup-restore',
        await reviewedRestore(core, workspaceId, backupId, administrator),
        administrator
      )
    );
    const names = await threadNames(day);
    expect(names).toContain('Of the first day');
    expect(names).not.toContain('Of the second day');
  });

  it('gets one on each day, also without a change; Core keeps the newest seven and every backup that a person made', async () => {
    const { workspaceId } = team;
    let day = await startDay(await copyRoot(team.dataRoot), 0);
    await backupOfDay(day);
    // Close to midnight the day of the setup has its own backup too.
    const made = (await ownActs(day, 'workspace.backup-capture', workspaceId))
      .map(backupOf)
      .reverse();
    const ofPerson = allocateEntityId('wsbak');
    ok(
      await day.core.call(
        'workspace.backup-capture',
        { workspaceId, backupId: ofPerson, purpose: 'backup' },
        administrator
      )
    );
    for (let later = 1; later <= 8; later += 1) {
      if (later <= 4) await write(day, `Before day ${later}`);
      await day.core.stop();
      if (later === 7) {
        // The backup of an unchanged day gets lost on the disk. The next day still has its own.
        const shelf = join(day.core.dataRoot, 'server', 'backups', 'workspaces', workspaceId);
        await truncate(join(shelf, made.at(-1)!, 'db', 'workspace.sqlite'), 4096);
      }
      day = await startDay(day.core.dataRoot, later);
      made.push(await backupOfDay(day));
    }
    expect((await ownActs(day, 'workspace.backup-capture', workspaceId)).map(backupOf)).toEqual(
      [...made].reverse()
    );

    const removed = made.slice(0, -7);
    const kept = made.slice(-7);
    await expect
      .poll(async () => (await ownActs(day, 'workspace.backup-remove', workspaceId)).map(backupOf))
      .toEqual([...removed].reverse());
    for (const backupId of removed) expect((await verify(day, backupId)).status).toBe(404);
    const [damaged] = kept.splice(4, 1);
    const damagedReply = await verify(day, damaged!);
    expect(damagedReply.status, damagedReply.raw).toBe(400);
    expect(damagedReply.body.code).toBe('invalid_request');
    expect(damagedReply.body.message).toMatch(/integrity/i);
    for (const backupId of [ofPerson, ...kept])
      expect(ok(await verify(day, backupId)).disposition).toBe('verified');
  });

  it('gets no backup when Core cannot store one, which is recorded, and the others get theirs', async () => {
    const { workspaceId } = team;
    const dataRoot = await copyRoot(team.dataRoot);
    const shelf = join(dataRoot, 'server', 'backups', 'workspaces', workspaceId);
    await rm(shelf, { recursive: true, force: true });
    await mkdir(dirname(shelf), { recursive: true });
    await writeFile(shelf, 'Not a directory');

    const day = await startDay(dataRoot, 1);
    const other = ok(
      await day.core.call('workspace.create', { name: 'Sound' }, day.owner.session)
    ).id;
    await expect
      .poll(async () => (await ownActs(day, 'workspace.backup-capture', workspaceId))[0], {
        timeout: 60_000,
      })
      .toMatchObject({ outcome: 'failed' });
    await day.core.stop();
    await backupOfDay(await startDay(dataRoot, 1), other);
  });

  it('is refused a backup by name when its database is damaged', async () => {
    // A-STO-30, A-FLT-13
    const { workspaceId } = team;
    const dataRoot = await copyRoot(team.dataRoot);
    const [name] = await readdir(join(dataRoot, 'workspaces', workspaceId, 'db'));
    await truncate(join(dataRoot, 'workspaces', workspaceId, 'db', name!), 4096);
    const { core } = await startDay(dataRoot, 0);
    const { status, body, raw } = await core.call(
      'workspace.backup-capture',
      { workspaceId, backupId: allocateEntityId('wsbak'), purpose: 'backup' },
      administrator
    );
    expect(status, raw).toBe(409);
    expect(body.code).toBe('recovery_required');
  });
});
