// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, expect, it } from 'vitest';
import { disposeCores, ok, startCore } from '../test-support/core-process.js';
import {
  configureHost,
  enrollHost,
  eventually,
  OutsideHost,
  preparationOfTheImage,
} from '../test-support/outside-host.js';
import { copyTeam } from '../test-support/stopped-team.js';
import { coreDbPath, workspaceGenerationPath } from './fs-layout.js';

afterAll(disposeCores);

/** Makes one table slow to read, as a slow disk does. Gives the way back. */
function slow(database: Database.Database, table: string): () => void {
  database.exec(`
    ALTER TABLE ${table} RENAME TO slow_table;
    CREATE VIEW ${table} AS SELECT * FROM slow_table WHERE (
      WITH RECURSIVE steps(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM steps WHERE n < 10000000)
      SELECT count(*) FROM steps
    ) > 0`);
  return () => database.exec(`DROP VIEW ${table}; ALTER TABLE slow_table RENAME TO ${table}`);
}

it('says that the storage is busy when a read or a write took too long, and answers the next one', async () => {
  // A-FLT-82: the owner did not do it, and the cause ends with no action.
  const team = await copyTeam();
  const { workspaceId, owner, dataRoot } = team;
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const list = () => core.call('material.list', { workspaceId }, owner.session);
  const create = () =>
    core.call(
      'material.create',
      { workspaceId, title: 'Notes', kind: 'markdown', sensitivity: 'internal' },
      owner.session
    );
  ok(await create());
  const before = ok(await list());
  const database = new Database(
    workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1)
  );
  const busy = { status: 503, body: { code: 'operation_storage_unavailable' } };
  try {
    const recover = slow(database, 'workspace_materials');
    expect(await list()).toMatchObject(busy);
    recover();
    expect(ok(await list())).toEqual(before);

    // Another writer holds the database for longer than Core waits.
    database.exec('BEGIN IMMEDIATE');
    expect(await create()).toMatchObject(busy);
    database.exec('ROLLBACK');
    expect(ok(await list())).toEqual(before);
    ok(await create());
  } finally {
    database.close();
  }
}, 60_000);

it('says that the storage is busy when it cannot read who is asking', async () => {
  // A-FLT-82
  const { workspaceId, owner, dataRoot } = await copyTeam();
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const read = () => core.call('workspace.dashboard', { workspaceId }, owner.session);
  ok(await read());
  const database = new Database(coreDbPath(dataRoot));
  try {
    const recover = slow(database, 'session');
    expect(await read()).toMatchObject({
      status: 503,
      body: { code: 'operation_storage_unavailable' },
    });
    recover();
    ok(await read());
  } finally {
    database.close();
  }
}, 60_000);

it.each(['pending', 'resolved'] as const)(
  'says that the storage is busy, and not less about the work, when it cannot read a preparation that is %s',
  async (state) => {
    // A-FLT-82, A-PRT-114
    const { administrator, dataRoot } = await copyTeam();
    const { session } = administrator;
    const host = new OutsideHost(await configureHost(dataRoot));
    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    await enrollHost(core, administrator);
    await host.connect();
    host.answersImages = state === 'resolved';
    const input = await preparationOfTheImage(core, administrator);
    const { workspaceId, turnId } = ok(
      await core.call('worker-environment.prepare', input, session, randomUUID())
    );
    const turn = { workspaceId, threadId: input.administrationThreadId, turnId };
    const read = () => core.call('turn.read', turn, session);
    const before = await eventually(
      `a preparation that is ${state}`,
      async () => {
        const { preparation } = ok(await read());
        const isReached = preparation.state === state && (state === 'resolved' || host.openImages);
        return isReached ? preparation : undefined;
      },
      host
    );
    const database = new Database(
      workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1)
    );
    try {
      const recover = slow(database, 'artifact_version_heads');
      const answer = await read();
      recover();
      expect(answer).toMatchObject({
        status: 503,
        body: { code: 'operation_storage_unavailable' },
      });
    } finally {
      database.close();
    }
    expect(ok(await read()).preparation).toEqual(before);
  },
  120_000
);

it('says that a refusal of Channels has to be repeated when it may not be saved, and holds it until Core stops', async () => {
  // A-COM-40
  const { workspaceId, owner, dataRoot } = await copyTeam();
  let core = await startCore({ dataRoot, mode: 'server' });
  const refuse = () =>
    core.call('workspace.update', { workspaceId, channels: 'off' }, owner.session);
  const shown = async () =>
    ok(await core.call('workspace.read', { workspaceId }, owner.session)).channels;
  const database = new Database(
    workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1)
  );
  try {
    database.exec('BEGIN IMMEDIATE');
    const { status, body } = await refuse();
    expect([status, body.code]).toEqual([503, 'operation_storage_unavailable']);
    expect(body.message).toContain('Refuse Channels again.');
    database.exec('ROLLBACK');
  } finally {
    database.close();
  }
  expect(await shown()).toBe('off');
  await core.stop();
  core = await startCore({ dataRoot, mode: 'server' });
  expect(await shown()).toBeUndefined();
  ok(await refuse());
  expect(await shown()).toBe('off');
}, 60_000);
