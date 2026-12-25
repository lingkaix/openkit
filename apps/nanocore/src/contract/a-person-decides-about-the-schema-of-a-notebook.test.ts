// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  disposeCores,
  ok,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { openNotebook } from '../test-support/notebook.js';
import { closeAgents, issueToken } from '../test-support/outside-agent.js';

/*
 * The schema of a notebook says which kinds of pages it takes. A person decides about it, and nothing that
 * is about pages changes it on the way. (A-KNW-29)
 */

let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
});
beforeEach(async () => {
  core = await runningCore(core);
});
afterAll(async () => {
  await closeAgents();
  await disposeCores();
});

/** The notebook of a new Workspace. */
async function newNotebook() {
  const { owner } = team;
  const { id } = ok(await core.call('workspace.create', { name: 'Kitchen' }, owner.session));
  const notebook = openNotebook(() => core, id, owner);
  const recipe = (pageId: string, body: string) =>
    notebook.text(pageId, body).replace('"KnowledgePage"', '"Recipe"');
  const packageOf = (way: 'export' | 'import') =>
    `/api/app/operations/knowledge.package.${way}?workspaceId=${id}`;
  return {
    ...notebook,
    recipe,
    takesRecipes: async () =>
      (await notebook.create(randomUUID(), recipe('Soup', 'Boil it.'))).status === 200,
    async exported(): Promise<ArrayBuffer> {
      const reply = await core.send(packageOf('export'), { method: 'POST' }, owner.session);
      expect(reply.status).toBe(200);
      return await reply.arrayBuffer();
    },
    imported: (body: ArrayBuffer, caller: Caller = owner.session) =>
      core.request(
        packageOf('import'),
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-tar', 'x-openkit-request-id': randomUUID() },
          body,
        },
        caller
      ),
    /** The owner of the Workspace reviews a schema that takes recipes too, and applies it. */
    async takeRecipes() {
      const tar = Buffer.from(await this.exported()).toString('utf8');
      const [, now] = /\0(schema_version: [^\0]*)/.exec(tar)!;
      const schemaText = now!.replace('"KnowledgePage"', '"KnowledgePage","Recipe"');
      const baseRevision = await notebook.revision();
      const requestId = randomUUID();
      const input = { requestId, baseRevision, schemaText };
      const reviewedReport = ok(await notebook.call('knowledge.schema.preview', input));
      const apply = { ...input, reviewedReport };
      const { session } = owner;
      const target = { workspaceId: id, ...apply };
      ok(await core.call('knowledge.schema.apply', target, session, requestId));
    },
  };
}

it('stays as it is when pages of an earlier schema come back', async () => {
  const notebook = await newNotebook();
  ok(await notebook.create('knives', notebook.text('knives', 'Two knives.')));
  const earlier = await notebook.revision();
  expect(await notebook.takesRecipes()).toBe(false);
  await notebook.takeRecipes();
  expect(await notebook.takesRecipes()).toBe(true);

  ok(await notebook.update('knives', notebook.text('knives', 'Three knives.')));
  ok(await notebook.restore('knives', earlier));
  expect((await notebook.list()).find(({ id }) => id === 'knives')!.content).toContain('Two');
  expect(await notebook.takesRecipes()).toBe(true);
  // A page has no way to the schema, whatever it is called.
  const path = 'schema/scope-schema.yaml';
  const baseRevision = await notebook.revision();
  const edit = await notebook.call('knowledge.notebook.update', {
    baseRevision,
    summary: 'Another schema',
    changes: [{ path, content: notebook.text('schema', 'allowed_types: []') }],
  });
  expect(edit.status, edit.raw).toBe(400);
  expect(await notebook.revision()).toBe(baseRevision);
});

it('comes with its pages into a notebook that nobody used, and no agent brings it', async () => {
  const kitchen = await newNotebook();
  ok(await kitchen.create('knives', kitchen.text('knives', 'Two knives.')));
  await kitchen.takeRecipes();
  ok(await kitchen.create('soup', kitchen.recipe('Soup', 'Boil the leeks.')));
  const recipes = await kitchen.exported();

  const second = await newNotebook();
  const { token } = await issueToken(core, team.administrator, team.owner, { scope: 'user' });
  const agent = { authorization: `Bearer ${token}` };
  const refused = await second.imported(recipes, agent);
  expect(refused.status, refused.raw).toBe(403);
  expect(await second.ids()).toEqual([]);
  expect(await second.takesRecipes()).toBe(false);
  ok(await second.imported(recipes));
  expect((await second.list()).find(({ id }) => id === 'soup')!.content).toContain('leeks');
  expect(await second.takesRecipes()).toBe(true);

  // A package with the schema that every notebook starts with holds no decision about a schema.
  const plain = await newNotebook();
  ok(await plain.create('knives', plain.text('knives', 'Two knives.')));
  const third = await newNotebook();
  ok(await third.imported(await plain.exported(), agent));
  expect(await third.ids()).toEqual(['knives']);
});
