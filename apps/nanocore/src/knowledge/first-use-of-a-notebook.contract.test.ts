// openkit-test-platform: posix
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { openUserDb } from '../storage/db.js';
import { applyScopedMigrations } from '../storage/migrate.js';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { page } from '../test-support/workspace-content.js';

/*
 * A-STO-7: the database says which revision of a notebook is published. A first use that stops before
 * the database knows of it has published nothing, so the next use begins again. A repository that was
 * in use is never replaced.
 */

let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;
/** A Workspace that the administrator is a member of. */
let administered: string;
const call = (operation: string, input: object, person: Person) =>
  core.call(operation, input as Readonly<Record<string, unknown>>, person.session);

beforeAll(async () => {
  team = await seedTeam();
  // The database of a person exists before their Memory does.
  const personal = openUserDb(team.dataRoot, team.owner.userId);
  applyScopedMigrations(personal);
  personal.sqlite.close();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  administered = ok(await call('workspace.list', {}, team.administrator)).items[0].workspace.id;
});
afterAll(disposeCores);

const notebooks = {
  Workspace: {
    database: () =>
      join('workspaces', team.workspaceId, 'db', `ws_${team.workspaceId}.gen_1.sqlite`),
    table: 'knowledge_notebook_heads',
    root: () => join('workspaces', team.workspaceId, 'knowledge'),
    use: () => call('knowledge.notebook.list', { workspaceId: team.workspaceId }, team.owner),
  },
  Memory: {
    database: () => join('users', team.owner.userId, 'db', 'user.sqlite'),
    table: 'user_memory_heads',
    root: () => join('users', team.owner.userId, 'memory'),
    use: () =>
      call(
        'memory.create',
        {
          baseRevision: null,
          pageId: 'tea',
          summary: 'Tea',
          content: page('Tea', 'Jasmine.', { kind: 'user', userId: team.owner.userId }),
        },
        team.owner
      ),
  },
  Server: {
    database: () => join('server', 'db', 'core.sqlite'),
    table: 'server_knowledge_heads',
    root: () => join('server', 'knowledge'),
    use: () =>
      call(
        'knowledge.retrieval',
        { workspaceId: administered, query: 'tea', sourceScope: 'server' },
        team.administrator
      ),
  },
};

it.each(Object.entries(notebooks))(
  '%s notebook: a first use that stopped before it was stored does not close the notebook',
  async (_name, { database, root, table, use }) => {
    const stored = new Database(join(team.dataRoot, database()), { fileMustExist: true });
    const repositories = () =>
      readdirSync(join(team.dataRoot, root())).filter((name) => name.startsWith('notebook'));
    try {
      stored.exec(
        `CREATE TRIGGER stopped BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'stopped'); END`
      );
      expect((await use()).status).toBeGreaterThanOrEqual(400);
      expect(repositories()).toEqual(['notebook.git']);
      expect(stored.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
      stored.exec('DROP TRIGGER stopped');
      ok(await use());
      expect(repositories()).toEqual(['notebook.git']);

      // Now it is in use. When the head is lost, nothing takes its place.
      const [head] = stored.prepare(`SELECT * FROM ${table}`).all() as object[];
      expect(head).toBeDefined();
      stored.exec(`DELETE FROM ${table}`);
      expect(await use()).toMatchObject({ body: { code: 'recovery_required' } });
      expect(stored.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
    } finally {
      stored.close();
    }
  }
);
