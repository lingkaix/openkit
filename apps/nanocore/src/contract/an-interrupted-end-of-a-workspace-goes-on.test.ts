// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { coreDbPath } from '../storage/fs-layout.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Reply,
  seedTeam,
  startCore,
  stopCores,
} from '../test-support/core-process.js';
import { writeWorkspaceContent } from '../test-support/workspace-content.js';

/*
 * A Workspace that a person archived or deleted reaches its end in the running Core, also when a fault
 * interrupted the work. Until then every answer says how far it is. The anchors are A-STO-99, A-STO-101
 * and A-FLT-57 in docs/core/storage.md and docs/core/fault-tolerance.md. A crash of Core at the same
 * places is proved in copies-and-deletions-need-readable-records.test.ts.
 */

/** Codes with which Core says that another storage operation holds the Workspace for a moment. */
const BUSY = ['workspace_frozen', 'capacity-exceeded'];
const PATIENCE = { timeout: 60_000, interval: 200 };

let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await writeWorkspaceContent(core, team.workspaceId, team.owner);
  await core.stop();
});

afterEach(stopCores);
afterAll(disposeCores);

const start = async () =>
  startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server', identified: true });

/** Calls one operation as the owner, and waits while a backup that Core takes by itself holds the Workspace. */
async function call(
  core: Core,
  operation: string,
  input: Readonly<Record<string, unknown>>,
  requestId: string = randomUUID()
): Promise<Reply> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call(operation, input, team.owner.session, requestId);
    if (!BUSY.includes(reply.body?.code) || Date.now() > deadline) return reply;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** What the owner reads about the Workspace, or nothing when it is gone. */
async function listed(core: Core) {
  const { items } = ok(await call(core, 'workspace.list', {}));
  return items.find(
    ({ workspace }: { workspace: { id: string } }) => workspace.id === team.workspaceId
  );
}

const placeOf = ({ dataRoot }: Core) => join(dataRoot, 'workspaces', team.workspaceId);
const isGone = (path: string) =>
  stat(path).then(
    () => false,
    () => true
  );

/** Keeps the server database from recording that the Workspace reached one state. Gives the end of the fault. */
function keepFrom(core: Core, state: 'archived' | 'deleted'): () => void {
  const change = (sql: string) => {
    const db = new Database(coreDbPath(core.dataRoot));
    db.pragma('busy_timeout = 5000');
    db.exec(sql);
    db.close();
  };
  change(
    `CREATE TRIGGER unwritable BEFORE UPDATE ON workspace_registry WHEN NEW.lifecycle_state = '${state}' BEGIN SELECT RAISE(ABORT, 'unwritable'); END`
  );
  return () => change('DROP TRIGGER unwritable');
}

/** Keeps Core from making the last backup, which the deletion needs. Gives the end of the fault. */
async function keepFromBackup(core: Core): Promise<() => Promise<void>> {
  const backups = join(core.dataRoot, 'server', 'backups', 'workspaces', team.workspaceId);
  await mkdir(backups, { recursive: true, mode: 0o700 });
  await chmod(backups, 0o500);
  const repair = () => chmod(backups, 0o700);
  onTestFinished(repair);
  return repair;
}

/** The one request of the owner to delete the archived Workspace. */
async function deletionOf(core: Core): Promise<() => Promise<Reply>> {
  const { workspaceId } = team;
  const { registryRevision: expectedRegistryRevision } = await listed(core);
  const confirmation = `permanently-delete-workspace:${workspaceId}:${expectedRegistryRevision}`;
  const input = { workspaceId, expectedRegistryRevision, confirmation };
  const requestId = randomUUID();
  return () => call(core, 'workspace.delete', input, requestId);
}

describe('the end of a Workspace that a fault interrupted', () => {
  it('is reached for an archive without another request', async () => {
    const core = await start();
    const { workspaceId } = team;
    const requestId = randomUUID();
    const archive = () => call(core, 'workspace.archive', { workspaceId }, requestId);
    const repair = keepFrom(core, 'archived');
    for (let count = 0; count < 2; count += 1) {
      const { status, body } = await archive();
      expect(status).toBe(409);
      expect(body.message).toMatch(/accepted and not finished yet.*goes on with it by itself/);
    }
    expect((await listed(core)).workspace.status).toBe('active');
    repair();
    await expect.poll(async () => (await listed(core)).workspace.status, PATIENCE).toBe('archived');
    expect(ok(await archive()).state).toBe('archived');
  }, 120_000);

  it.each([
    ['the last backup', keepFromBackup],
    ['the record of the deletion', (core: Core) => keepFrom(core, 'deleted')],
  ])(
    'is reached for an archive with a deletion that a fault kept from %s, without another request',
    async (_what, interrupt) => {
      const core = await start();
      const { workspaceId } = team;
      const requestId = randomUUID();
      const archive = () =>
        call(core, 'workspace.archive', { workspaceId, deleteAfter: true }, requestId);
      const repair = await interrupt(core);
      for (let count = 0; count < 2; count += 1)
        expect(ok(await archive())).toMatchObject({ state: 'archived', deletionPending: true });
      expect(await isGone(placeOf(core))).toBe(false);
      await repair();
      await expect.poll(() => isGone(placeOf(core)), PATIENCE).toBe(true);
      expect(ok(await archive()).state).toBe('deleted');
      expect(await listed(core)).toBeUndefined();
    },
    120_000
  );

  it('is not claimed for a deletion that Core could not record, and the same request then reaches it', async () => {
    const core = await start();
    ok(await call(core, 'workspace.archive', { workspaceId: team.workspaceId }));
    const remove = await deletionOf(core);
    const repair = keepFrom(core, 'deleted');
    for (let count = 0; count < 2; count += 1) {
      const { status, body } = await remove();
      expect(status).toBe(409);
      expect(body.message).toMatch(/does not know whether this Workspace is deleted.*same request/);
      expect((await listed(core)).workspace.status).toBe('archived');
    }
    repair();
    expect(ok(await remove()).deletion).toMatchObject({ status: 'deleted', phase: 'cleaned' });
    expect(await listed(core)).toBeUndefined();
  }, 120_000);

  it('is reached for the files of a deleted Workspace without another request', async () => {
    const core = await start();
    ok(await call(core, 'workspace.archive', { workspaceId: team.workspaceId }));
    const remove = await deletionOf(core);
    // Nothing can be taken out of the directory of all Workspaces.
    const place = placeOf(core);
    await chmod(dirname(place), 0o500);
    onTestFinished(() => chmod(dirname(place), 0o700));
    for (let count = 0; count < 2; count += 1)
      expect(ok(await remove()).deletion).toMatchObject({ status: 'deleted', phase: 'deleted' });
    expect(await isGone(place)).toBe(false);
    await chmod(dirname(place), 0o700);
    await expect.poll(() => isGone(place), PATIENCE).toBe(true);
    expect(ok(await remove()).deletion).toMatchObject({ status: 'deleted', phase: 'cleaned' });
  }, 120_000);
});
