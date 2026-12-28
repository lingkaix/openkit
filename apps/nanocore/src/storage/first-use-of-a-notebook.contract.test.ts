// openkit-test-platform: posix
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { page } from '../test-support/workspace-content.js';
import { openUserDb } from './db.js';
import { coreDbPath } from './fs-layout.js';
import { applyScopedMigrations } from './migrate.js';
import { createServerKnowledgeDatabase } from './user-database.js';

/*
 * A-STO-7: the database says which revision of a notebook is published. A first use that stops before
 * the database knows of it has published nothing, so the next use begins again. A repository that was
 * in use is never replaced.
 */

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
/** A Workspace that the administrator is a member of. */
let administered: string;
const call = (operation: string, input: object, person: Person) =>
  core.call(operation, input as Readonly<Record<string, unknown>>, person.session);

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  provider.answer = () => ({
    toolCalls: [{ name: 'knowledge_notebook_update', arguments: { summary: 'Nothing.' } }],
  });
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  // The database of a person and the Server Knowledge store exist before their notebooks do.
  const personal = openUserDb(team.dataRoot, team.owner.userId);
  applyScopedMigrations(personal);
  personal.sqlite.close();
  const coreSqlite = new Database(coreDbPath(team.dataRoot), { fileMustExist: true });
  try {
    createServerKnowledgeDatabase(coreSqlite, team.dataRoot);
  } finally {
    coreSqlite.close();
  }
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await configureModelProvider(core, team.administrator.session, provider);
  administered = ok(await call('workspace.list', {}, team.administrator)).items[0].workspace.id;
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const notebooks = {
  Workspace: {
    database: () =>
      join('workspaces', team.workspaceId, 'db', `ws_${team.workspaceId}.gen_1.sqlite`),
    table: 'notebook_heads',
    root: () => join('workspaces', team.workspaceId, 'knowledge'),
    use: () => call('knowledge.notebook.list', { workspaceId: team.workspaceId }, team.owner),
  },
  Memory: {
    database: () => join('users', team.owner.userId, 'db', 'user.sqlite'),
    table: 'notebook_heads',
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
    database: () => join('server', 'knowledge', 'knowledge.sqlite'),
    table: 'notebook_heads',
    root: () => join('server', 'knowledge'),
    // Open the split Server Knowledge store cleanly before attaching the test-only abort trigger.
    warm: () =>
      call(
        'knowledge.retrieval',
        { workspaceId: administered, query: 'tea', sourceScope: 'server' },
        team.administrator
      ),
    use: () => call('knowledge.server.maintain', { instruction: 'Check.' }, team.administrator),
  },
};

it.each(Object.entries(notebooks))(
  '%s notebook: a first use that stopped before it was stored does not close the notebook',
  async (_name, entry) => {
    const { database, root, table, use } = entry;
    if ('warm' in entry) ok(await entry.warm());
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
