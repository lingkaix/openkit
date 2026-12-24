// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { cp, readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, expect, it } from 'vitest';
import {
  copyRoot,
  disposeCores,
  ok,
  seedTeam,
  startCore,
  stopCaseCores,
} from '../../test-support/core-process.js';
import { contentDigest } from '../../test-support/workspace-content.js';

afterEach(stopCaseCores);

afterAll(disposeCores);

const FIRST = 'The first words about the osprey';
const EDITED = 'The second words about the osprey';
const IMPORTED = 'The imported words about the merlin';

/** The files of the Workspaces that hold some words, without the databases. */
async function filesWith(root: string, words: string): Promise<string[]> {
  const found: string[] = [];
  // Core also backs the server up while it runs, and moves those files.
  const workspaces = join(root, 'workspaces');
  for (const entry of await readdir(workspaces, { recursive: true, withFileTypes: true })) {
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

/** One deployment whose Workspace has an Artifact that people edit, with its first version. */
async function editors() {
  const { dataRoot, workspaceId, owner, administrator } = await seedTeam();
  const start = (root = dataRoot) =>
    startCore({ dataRoot: root, mode: 'server', identified: true });
  let core = await start();
  const call = (
    operation: string,
    input: object,
    caller = owner.session,
    requestId: string = randomUUID()
  ) => core.call(operation, { workspaceId, ...input }, caller, requestId);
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
  const edited = await importText('Osprey', FIRST);
  const thread = ok(await call('thread.create', { name: 'Edits' }));
  return {
    dataRoot,
    workspaceId,
    administrator,
    edited,
    call,
    importText,
    /** Commits the second version of the Artifact. */
    commitSecond: (body: string, requestId?: string) =>
      call(
        'artifact.version-commit',
        {
          threadId: thread.id,
          artifactId: edited,
          expectedArtifactVersion: 1,
          title: 'Osprey',
          summary: null,
          content: { format: 'text', body },
        },
        owner.session,
        requestId
      ),
    stop: () => core.stop(),
    start: async (root?: string) => {
      core = await start(root);
    },
  };
}

const REFUSED = { status: 409, body: { code: 'recovery_required' } };

it('Core keeps the only original of an accepted version when the row of that version is lost', async () => {
  const { dataRoot, workspaceId, administrator, edited, call, importText, ...deployment } =
    await editors();
  const { commitSecond } = deployment;
  const accepted = randomUUID();
  ok(await commitSecond(EDITED, accepted));
  const imported = await importText('Merlin', IMPORTED);
  await deployment.stop();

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
    [edited, 1, FIRST],
    [edited, 2, EDITED],
    [imported, 1, IMPORTED],
  ] as const) {
    const before = await filesWith(dataRoot, words);
    expect(before.length).toBeGreaterThan(0);
    const giveBack = await loseRow(artifactId, version);
    await deployment.start();
    expect(await filesWith(dataRoot, words)).toEqual(before);
    expect(await capture()).toMatchObject(REFUSED);
    if (version === 2) {
      // Without its row the second version looks free, and a new one must not take its place. A repeat
      // of the first request gets no other work as its result.
      expect(await commitSecond('Other words')).toMatchObject(REFUSED);
      expect((await commitSecond(EDITED, accepted)).status).toBeGreaterThanOrEqual(400);
    }
    expect(await capture()).toMatchObject(REFUSED);
    expect(await filesWith(dataRoot, words)).toEqual(before);
    await deployment.stop();
    await giveBack();
  }

  // With its rows back the Workspace is whole, so the refusals came from the lost rows alone.
  await deployment.start();
  expect(ok(await commitSecond(EDITED, accepted)).artifact.version).toBe(2);
  expect(ok(await capture()).disposition).toBe('sealed');
}, 120_000);

it('a version whose write failed gives its place to the next one', async () => {
  const { dataRoot, commitSecond, ...deployment } = await editors();
  await deployment.stop();
  // The write commits in a copy of the deployment. The other one gets only what Core moves to its
  // place before that.
  const other = await copyRoot(dataRoot);
  await deployment.start(other);
  ok(await commitSecond(EDITED));
  await deployment.stop();
  await deployment.start();
  const [second = ''] = await filesWith(other, EDITED);
  await cp(dirname(join(other, second)), dirname(join(dataRoot, second)), { recursive: true });
  expect(await filesWith(dataRoot, EDITED)).toEqual([second]);

  expect(ok(await commitSecond('Other words')).artifact.version).toBe(2);
  expect(await filesWith(dataRoot, EDITED)).toEqual([]);
  expect(await filesWith(dataRoot, 'Other words')).toEqual([second]);
}, 120_000);
