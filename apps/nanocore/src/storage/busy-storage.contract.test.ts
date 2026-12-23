// openkit-test-platform: posix
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, expect, it } from 'vitest';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { workspaceGenerationPath } from './fs-layout.js';

afterAll(disposeCores);

it('says that the storage is busy when a read or a write took too long, and answers the next one', async () => {
  // A-FLT-82: the owner did not do it, and the cause ends with no action.
  const team = await seedTeam();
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
    // A slow disk, as a table that takes long to read.
    database.exec(`
      ALTER TABLE workspace_materials RENAME TO slow_materials;
      CREATE VIEW workspace_materials AS SELECT * FROM slow_materials WHERE (
        WITH RECURSIVE steps(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM steps WHERE n < 10000000)
        SELECT count(*) FROM steps
      ) > 0`);
    expect(await list()).toMatchObject(busy);
    database.exec(
      'DROP VIEW workspace_materials; ALTER TABLE slow_materials RENAME TO workspace_materials'
    );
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
