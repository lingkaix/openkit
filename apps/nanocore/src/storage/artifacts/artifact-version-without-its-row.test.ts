// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, expect, it } from 'vitest';
import { disposeCores, ok, seedTeam, startCore } from '../../test-support/core-process.js';
import { contentDigest } from '../../test-support/workspace-content.js';

afterAll(disposeCores);

const EDITED = 'The second words about the osprey';
const IMPORTED = 'The imported words about the merlin';

/** The files below a directory that hold some words, without the databases. */
async function filesWith(root: string, words: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile() || /\.db(?:-|$)|\.sqlite/.test(entry.name)) continue;
    if ((await readFile(path)).includes(words)) found.push(relative(root, path));
  }
  return found.sort();
}

/** The Workspace database, found by its table. */
async function workspaceDatabase(root: string): Promise<Database.Database> {
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile() || (await readFile(path)).subarray(0, 15).toString() !== 'SQLite format 3')
      continue;
    const database = new Database(path);
    const table = "SELECT 1 FROM sqlite_master WHERE name = 'artifact_version_heads'";
    if (database.prepare(table).get()) return database;
    database.close();
  }
  throw new Error('The Data Root has no Workspace database.');
}

it('Core keeps the only original of an accepted version when the row of that version is lost', async () => {
  const { dataRoot, workspaceId, owner, administrator } = await seedTeam();
  const start = () => startCore({ dataRoot, mode: 'server', identified: true });
  let core = await start();
  const call = (operation: string, input: object, caller = owner.session) =>
    core.call(operation, { workspaceId, ...input }, caller, randomUUID());
  const importText = async (title: string, text: string): Promise<string> =>
    ok(
      await call('artifact.import-inline', {
        title,
        mediaType: 'text/plain',
        byteLength: Buffer.byteLength(text),
        contentDigest: contentDigest(text),
        contentBase64: Buffer.from(text).toString('base64'),
      })
    ).artifactId;
  const edited = await importText('Osprey', 'The first words about the osprey');
  const thread = ok(await call('thread.create', { name: 'Edits' }));
  ok(
    await call('artifact.version-commit', {
      threadId: thread.id,
      artifactId: edited,
      expectedArtifactVersion: 1,
      title: 'Osprey',
      summary: null,
      content: { format: 'text', body: EDITED },
    })
  );
  const imported = await importText('Merlin', IMPORTED);
  await core.stop();

  /** Changes the rows of the stopped Core. Core cannot copy a database that somebody else has open. */
  const inDatabase = async <T>(work: (database: Database.Database) => T): Promise<T> => {
    const database = await workspaceDatabase(join(dataRoot, 'workspaces', workspaceId));
    try {
      return work(database);
    } finally {
      database.close();
    }
  };
  /** Takes the row of one version away, and returns what puts it back. */
  const loseRow = (artifactId: string, version: number) =>
    inDatabase((database) => {
      const which = 'FROM artifact_version_heads WHERE artifact_id = ? AND accepted_version_id = ?';
      const row = database.prepare(`SELECT * ${which}`).get(artifactId, version) as object;
      expect(database.prepare(`DELETE ${which}`).run(artifactId, version).changes).toBe(1);
      const columns = Object.keys(row);
      const insert = `INSERT INTO artifact_version_heads (${columns.join()}) VALUES (${columns.map(() => '?').join()})`;
      return () => inDatabase((again) => again.prepare(insert).run(...Object.values(row)));
    });
  const capture = () =>
    call(
      'workspace.backup-capture',
      { backupId: `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`, purpose: 'backup' },
      administrator.session
    );
  for (const [artifactId, version, words] of [
    [edited, 2, EDITED],
    [imported, 1, IMPORTED],
  ] as const) {
    const before = await filesWith(dataRoot, words);
    expect(before.length).toBeGreaterThan(0);
    const giveBack = await loseRow(artifactId, version);
    core = await start();
    expect(await filesWith(dataRoot, words)).toEqual(before);
    expect(await capture()).toMatchObject({ status: 409, body: { code: 'recovery_required' } });
    expect(await filesWith(dataRoot, words)).toEqual(before);
    await core.stop();
    await giveBack();
  }

  // With its rows back the Workspace is whole, so the refusals came from the lost rows alone.
  core = await start();
  expect(ok(await capture()).disposition).toBe('sealed');
}, 120_000);
