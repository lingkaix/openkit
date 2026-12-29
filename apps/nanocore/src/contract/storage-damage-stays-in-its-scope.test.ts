// openkit-test-platform: posix
import { open, readdir, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  fixtureRoot,
  ok,
  openSession,
  type Person,
  type Reply,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  type ContentRead,
  page,
  writeKnowledge,
  writeWorkspaceContent,
} from '../test-support/workspace-content.js';

let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let otherId: string;
let content: readonly ContentRead[];

beforeAll(async () => {
  provider = await startModelProvider();
  team = await seedTeam();
  const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  const { workspaceId, owner } = team;
  content = await writeWorkspaceContent(core, workspaceId, owner);
  otherId = ok(await core.call('workspace.create', { name: 'Other' }, owner.session)).id;
  ok(await core.call('thread.create', { workspaceId: otherId, name: 'Healthy' }, owner.session));
  await core.stop();
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** The databases of a stopped deployment under one part of its Data Root. */
async function databases(dataRoot: string, part: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(join(dataRoot, part), {
    recursive: true,
    withFileTypes: true,
  })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile() && (await readFile(path)).subarray(0, 15).toString() === 'SQLite format 3')
      found.push(path);
  }
  expect(found, part).not.toEqual([]);
  return found;
}

/** Overwrites the first page of a database, as a failing disk does. */
async function damage(path: string): Promise<void> {
  const file = await open(path, 'r+');
  await file.write(Buffer.alloc(4096, 0xa5), 0, 4096, 0);
  await file.close();
}

const remove = (path: string) => rm(path);
const empty = (path: string) => truncate(path, 0);

const FAULTS = [
  ['damaged', damage],
  ['missing', remove],
] as const;

const SERVER_KNOWLEDGE_FAULTS = [
  ['damaged', damage],
  ['missing', remove],
  ['emptied', empty],
] as const;

/** Nobody reads the affected Workspace, and no reply presents it as an empty one. */
async function expectClosed(core: Core, reads = content): Promise<void> {
  const { owner, administrator, workspaceId } = team;
  for (const { session } of [owner, administrator]) {
    for (const { name, operation, input } of reads) {
      const reply = await core.call(operation, input, session);
      expect(reply.status, `${name}: ${reply.raw}`).toBeGreaterThanOrEqual(400);
    }
    const written = await core.call('thread.create', { workspaceId, name: 'Late' }, session);
    expect(written.status, written.raw).toBeGreaterThanOrEqual(400);
  }
}

async function expectOtherWorks(core: Core, name: string): Promise<void> {
  const { session } = team.owner;
  ok(
    await core.call(
      'thread.create',
      { workspaceId: otherId, name, visibility: 'workspace' },
      session
    )
  );
  const { items } = ok(await core.call('thread.list', { workspaceId: otherId }, session));
  const names = items.map((item: { name: string }) => item.name);
  expect(names).toEqual(expect.arrayContaining(['Healthy', name]));
  const listed = await core.call('workspace.list', {}, session);
  expect(ok(listed).items.length).toBeGreaterThan(0);
  expect(listed.raw).toContain(otherId);
}

/** Adds one page to the Memory of a person. */
function remember(core: Core, { userId, session }: Person, id: string, base: string | null) {
  const content = page(`Memory ${id}`, `Text of ${id}`, { kind: 'user', userId });
  const input = { baseRevision: base, pageId: id, summary: `Remember ${id}`, content };
  return core.call('memory.create', input, session);
}

/** Every read and write of the Memory of one person that has the page `first`. */
async function useMemory(core: Core, person: Person, round: string): Promise<Map<string, Reply>> {
  const replies = new Map<string, Reply>();
  for (const [operation, input] of [
    ['memory.list', {}],
    ['memory.read', { pageId: 'first' }],
    ['memory.notebook.history', {}],
  ] as const)
    replies.set(operation, await core.call(operation, input, person.session));
  const base = replies.get('memory.list')!.body?.notebookRevision ?? null;
  replies.set('memory.create', await remember(core, person, round, base));
  return replies;
}

describe('storage that is lost or unreadable', () => {
  it.each(FAULTS)(
    'closes only its own Workspace when the Workspace database is %s, and keeps what remains',
    async (fault, harm) => {
      // A-FLT-62, A-FLT-64, A-STO-120
      const dataRoot = await copyRoot(team.dataRoot);
      const paths = await databases(dataRoot, join('workspaces', team.workspaceId));
      const originals = await Promise.all(paths.map((path) => readFile(path)));
      for (const path of paths) await harm(path);
      const harmed = await Promise.all(paths.map((path) => readFile(path).catch(() => undefined)));

      let core = await startCore({ dataRoot, mode: 'server' });
      for (const round of ['First', 'Second']) {
        await expectClosed(core);
        await expectOtherWorks(core, `${round} after the fault`);
        await core.stop();
        for (const [index, path] of paths.entries()) {
          const now = await readFile(path).catch(() => undefined);
          expect(now?.equals(harmed[index]!) ?? now, relative(dataRoot, path)).toBe(
            fault === 'damaged' ? true : undefined
          );
        }
        core = await startCore({ dataRoot, mode: 'server' });
      }

      // A person who puts the original bytes back has the original content.
      await core.stop();
      for (const [index, path] of paths.entries()) await writeFile(path, originals[index]!);
      core = await startCore({ dataRoot, mode: 'server' });
      for (const { name, operation, input, marker } of content)
        expect((await core.call(operation, input, team.owner.session)).raw, name).toContain(marker);
    }
  );

  it.each(FAULTS)(
    'lets a person with a %s personal Workspace in, and Core start, for everything else',
    async (_fault, harm) => {
      type Listed = { readonly workspace: { readonly id: string; readonly kind: string } };
      const personalOf = async (core: Core, session?: Person['session']): Promise<string> =>
        ok(await core.call('workspace.list', {}, session)).items.find(
          ({ workspace }: Listed) => workspace.kind === 'personal'
        ).workspace.id;
      const use = async (core: Core, personalId: string, healthyId: string, person?: Person) => {
        const create = (workspaceId: string) =>
          core.call('thread.create', { workspaceId, name: 'After' }, person?.session);
        ok(await create(healthyId));
        expect(await create(personalId)).toMatchObject({
          status: 409,
          body: { code: 'recovery_required' },
        });
      };
      const harmPersonal = async (dataRoot: string, personalId: string) => {
        for (const path of await databases(dataRoot, join('workspaces', personalId)))
          await harm(path);
      };

      const dataRoot = await copyRoot(team.dataRoot);
      let core = await startCore({ dataRoot, mode: 'server' });
      const personalId = await personalOf(core, team.owner.session);
      await core.stop();
      await harmPersonal(dataRoot, personalId);
      core = await startCore({ dataRoot, mode: 'server' });
      await use(core, personalId, otherId, await openSession(core, 'owner'));
      await core.stop();

      // On the computer of one person, Core prepares the personal Workspace before it opens.
      const localRoot = join(await fixtureRoot(), 'data');
      core = await startCore({ dataRoot: localRoot });
      const { id } = ok(await core.call('workspace.create', { name: 'Other' }));
      const localId = await personalOf(core);
      await core.stop();
      await harmPersonal(localRoot, localId);
      await use(await startCore({ dataRoot: localRoot }), localId, id);
    }
  );

  it('closes the Knowledge of a Workspace with its damaged database, and gives it back with the original bytes', async () => {
    // A-FLT-62, A-FLT-64, A-STO-120
    const { workspaceId, owner } = team;
    let core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
    const { dataRoot } = core;
    const knowledge = await writeKnowledge(core, workspaceId, owner);
    await core.stop();
    const paths = await databases(dataRoot, join('workspaces', workspaceId));
    const originals = await Promise.all(paths.map((path) => readFile(path)));
    for (const path of paths) await damage(path);

    core = await startCore({ dataRoot, mode: 'server' });
    await expectClosed(core, knowledge);
    await core.stop();
    for (const [index, path] of paths.entries()) await writeFile(path, originals[index]!);
    core = await startCore({ dataRoot, mode: 'server' });
    for (const { name, operation, input, marker } of knowledge)
      expect((await core.call(operation, input, owner.session)).raw, name).toContain(marker);
  });

  it.each(FAULTS)(
    'closes only the Memory of its own User when the User database is %s, and keeps what remains',
    async (fault, harm) => {
      // A-STO-18, A-FLT-64
      const { owner, member } = team;
      let core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
      const { dataRoot } = core;
      for (const person of [owner, member]) ok(await remember(core, person, 'first', null));
      await core.stop();
      const paths = await databases(dataRoot, join('users', owner.userId));
      const originals = await Promise.all(paths.map((path) => readFile(path)));
      for (const path of paths) await harm(path);
      const harmed = await Promise.all(paths.map((path) => readFile(path).catch(() => undefined)));

      for (const round of ['second', 'third']) {
        core = await startCore({ dataRoot, mode: 'server' });
        for (const [name, { status, raw }] of await useMemory(core, owner, round))
          expect(status, `${name}: ${raw}`).toBeGreaterThanOrEqual(400);
        for (const [name, { status, raw }] of await useMemory(core, member, round))
          expect(status, `${name}: ${raw}`).toBe(200);
        await expectOtherWorks(core, `${round} after the fault`);
        await core.stop();
        for (const [index, path] of paths.entries()) {
          const now = await readFile(path).catch(() => undefined);
          expect(now?.equals(harmed[index]!) ?? now, relative(dataRoot, path)).toBe(
            fault === 'damaged' ? true : undefined
          );
        }
      }

      // A person who puts the original bytes back has the original Memory.
      for (const [index, path] of paths.entries()) await writeFile(path, originals[index]!);
      core = await startCore({ dataRoot, mode: 'server' });
      for (const [name, { status, raw }] of await useMemory(core, owner, 'fourth'))
        expect(status, `${name}: ${raw}`).toBe(200);
      const read = await core.call('memory.read', { pageId: 'first' }, owner.session);
      expect(read.raw).toContain('Text of first');
    }
  );

  it.each(FAULTS)(
    'stops the start of the whole deployment when the Control Kernel database is %s',
    async (_fault, harm) => {
      // A-FLT-66, A-FLT-64, A-IDN-16
      const dataRoot = await copyRoot(team.dataRoot);
      const paths = await databases(dataRoot, join('server', 'db'));
      for (const path of paths) await harm(path);
      await expect(startCore({ dataRoot, mode: 'server' })).rejects.toThrow(
        'Core did not become healthy'
      );
      const names = await readdir(join(dataRoot, 'workspaces'));
      expect(names).toEqual(expect.arrayContaining([team.workspaceId, otherId]));
    }
  );

  it.each(SERVER_KNOWLEDGE_FAULTS)(
    'closes only Server Knowledge and server Audit when server/knowledge/knowledge.sqlite is %s, and keeps sign-in, Workspaces, and Memory working',
    async (fault, harm) => {
      // A-STO-25: damaged Server Knowledge stays isolated to its service scope.
      const dataRoot = await copyRoot(team.dataRoot);
      await arrangeConversationPolicy(dataRoot, team.administrator.userId);
      let core = await startCore({ dataRoot, mode: 'server' });
      await configureModelProvider(core, team.administrator.session, provider);
      const adminWorkspaceId = ok(await core.call('workspace.list', {}, team.administrator.session))
        .items[0].workspace.id;
      const wsListBefore = ok(
        await core.call(
          'knowledge.notebook.list',
          { workspaceId: team.workspaceId },
          team.owner.session
        )
      );
      ok(
        await core.call(
          'knowledge.notebook.create',
          {
            workspaceId: team.workspaceId,
            baseRevision: wsListBefore.notebookRevision,
            path: 'lantern.md',
            summary: 'Add lantern page.',
            content: page('Lantern', 'The harbour lantern glows green at dusk.', {
              kind: 'workspace',
              workspaceId: team.workspaceId,
            }),
          },
          team.owner.session
        )
      );
      ok(await remember(core, team.owner, 'first', null));
      provider.answer = (request) => ({
        toolCalls: [
          lastToolResult(request) === undefined
            ? {
                name: 'knowledge_notebook_edit',
                arguments: {
                  changes: [
                    {
                      path: 'harbour.md',
                      content: page('Harbour', 'The harbour gate opens at dawn.', {
                        kind: 'server',
                      }),
                    },
                  ],
                },
              }
            : { name: 'knowledge_notebook_update', arguments: { summary: 'Add harbour.' } },
        ],
      });
      const maintained = ok(
        await core.call(
          'knowledge.server.maintain',
          { instruction: 'Add harbour.' },
          team.administrator.session
        )
      );
      const proposal = ok(
        await core.call(
          'knowledge.server.proposal.read',
          { proposalId: maintained.proposalId },
          team.administrator.session
        )
      );
      ok(
        await core.call(
          'knowledge.server.proposal.decide',
          {
            proposalId: maintained.proposalId,
            candidateRevision: proposal.candidateRevision,
            decision: 'accepted',
          },
          team.administrator.session
        )
      );
      await core.stop();

      const paths = await databases(dataRoot, join('server', 'knowledge'));
      const originals = await Promise.all(paths.map((path) => readFile(path)));
      for (const path of paths) await harm(path);
      const harmed = await Promise.all(paths.map((path) => readFile(path).catch(() => undefined)));

      for (const round of ['First', 'Second']) {
        core = await startCore({ dataRoot, mode: 'server' });
        for (const [operation, input] of [
          [
            'knowledge.retrieval',
            { workspaceId: adminWorkspaceId, query: 'harbour', sourceScope: 'server' },
          ],
          ['knowledge.server.maintain', { instruction: 'Check again.' }],
          ['knowledge.server.proposal.read', { proposalId: maintained.proposalId }],
          ['audit.server-list', { limit: 10 }],
        ] as const) {
          const reply = await core.call(operation, input, team.administrator.session);
          expect(reply.status, `${operation}: ${reply.raw}`).toBeGreaterThanOrEqual(400);
          expect(reply.body?.code, `${operation}: ${reply.raw}`).toBe('recovery_required');
        }
        // Sign-in, Workspaces, Workspace Knowledge search, and User Memory keep working.
        await openSession(core, 'owner');
        await expectOtherWorks(core, `${round} after server-knowledge ${fault}`);
        const wsSearch = ok(
          await core.call(
            'knowledge.retrieval',
            { workspaceId: team.workspaceId, query: 'lantern', sourceScope: 'workspace' },
            team.owner.session
          )
        );
        expect(
          wsSearch.selected.map(
            ({ reference }: { reference: { objectId: string } }) => reference.objectId
          )
        ).toEqual(['lantern']);
        for (const [name, { status, raw }] of await useMemory(
          core,
          team.owner,
          round === 'First' ? 'second' : 'third'
        ))
          expect(status, `${name}: ${raw}`).toBe(200);
        await core.stop();

        // The harmed file is never replaced with an empty database.
        for (const [index, path] of paths.entries()) {
          const now = await readFile(path).catch(() => undefined);
          if (fault === 'missing') {
            expect(now, relative(dataRoot, path)).toBeUndefined();
          } else {
            expect(now?.equals(harmed[index]!), relative(dataRoot, path)).toBe(true);
          }
        }
      }

      // Putting the original bytes back restores Server Knowledge and server Audit cleanly.
      for (const [index, path] of paths.entries()) await writeFile(path, originals[index]!);
      core = await startCore({ dataRoot, mode: 'server' });
      const retrieved = ok(
        await core.call(
          'knowledge.retrieval',
          { workspaceId: adminWorkspaceId, query: 'harbour', sourceScope: 'server' },
          team.administrator.session
        )
      );
      expect(
        retrieved.selected.map(
          ({ reference }: { reference: { objectId: string } }) => reference.objectId
        )
      ).toEqual(['harbour']);
      const serverAuditEvents: Array<{ readonly action: string }> = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page += 1) {
        const audit = ok(
          await core.call(
            'audit.server-list',
            cursor ? { limit: 50, cursor } : { limit: 50 },
            team.administrator.session
          )
        );
        serverAuditEvents.push(...audit.auditEvents);
        if (
          serverAuditEvents.some((event) => event.action === 'knowledge.proposal.decide') ||
          !audit.nextCursor
        ) {
          break;
        }
        cursor = audit.nextCursor;
      }
      expect(serverAuditEvents.some((event) => event.action === 'knowledge.proposal.decide')).toBe(
        true
      );
      await core.stop();
    }
  );
});
