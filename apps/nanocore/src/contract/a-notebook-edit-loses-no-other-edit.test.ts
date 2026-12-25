// openkit-test-platform: posix
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Reply,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { openNotebook } from '../test-support/notebook.js';
import { page } from '../test-support/workspace-content.js';

/*
 * Two people, or a person and an agent, work on one notebook at the same time. Each edit names the
 * revision that its author saw. An edit of a page that nobody else touched since goes through, and
 * an edit of a page that moved on is refused, so no text is ever lost without a word. (A-KNW-4)
 */

let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;
const start = (dataRoot: string) => startCore({ dataRoot, mode: 'server' });

beforeAll(async () => {
  team = await seedTeam();
  core = await start(team.dataRoot);
});
beforeEach(async () => {
  core = await runningCore(core);
});
afterAll(disposeCores);

/** The notebook of the Workspace, and the Memory of the same person, in the same words. */
const notebooks = {
  'Workspace Knowledge': {
    operations: 'knowledge.notebook',
    history: 'knowledge.notebook.history',
    restore: 'knowledge.notebook.restore',
    target: () => ({ workspaceId: team.workspaceId }),
    owner: () => ({ kind: 'workspace', workspaceId: team.workspaceId }) as const,
    named: (id: string, content: string) => ({
      create: { path: `${id}.md`, content },
      update: { changes: [{ path: `${id}.md`, content }] },
    }),
  },
  Memory: {
    operations: 'memory',
    history: 'memory.notebook.history',
    restore: 'memory.notebook.restore',
    target: () => ({}),
    owner: () => ({ kind: 'user', userId: team.owner.userId }) as const,
    named: (pageId: string, content: string) => ({
      create: { pageId, content },
      update: { pageId, content },
    }),
  },
};

describe.each(Object.entries(notebooks))('an edit of %s', (_, notebook) => {
  const call = (operation: string, input: object): Promise<Reply> =>
    core.call(operation, { ...notebook.target(), ...input }, team.owner.session);
  const list = async () => ok(await call(`${notebook.operations}.list`, {}));
  const revision = async (): Promise<string> => (await list()).notebookRevision;
  const history = async () => ok(await call(notebook.history, {})).revisions;
  /** Writes one page as somebody who saw this revision of the notebook. */
  const write = (kind: 'create' | 'update', baseRevision: string, id: string, text: string) => {
    const content = page(`Page ${id}`, text, notebook.owner());
    const input = notebook.named(id, content)[kind];
    return call(`${notebook.operations}.${kind}`, { baseRevision, summary: text, ...input });
  };
  const bringBack = (baseRevision: string, fromRevision: string, ...pageIds: string[]) =>
    call(notebook.restore, { baseRevision, fromRevision, pageIds, summary: 'Bring back' });
  /** The first of these texts that the page has now, or null when there is no such page. */
  const textOf = async (id: string, ...texts: readonly string[]): Promise<string | null> => {
    const shown =
      notebook.operations === 'memory' ? await call('memory.read', { pageId: id }) : null;
    const { pages } = await list();
    const found = shown ? ok(shown).page : pages.find((entry: { id: string }) => entry.id === id);
    return found ? (texts.find((text) => found.content.includes(text)) ?? 'another text') : null;
  };

  it('goes through beside an edit of another page that starts from the same revision', async () => {
    ok(await write('create', await revision(), 'heron', 'Heron one'));
    ok(await write('create', await revision(), 'stork', 'Stork one'));
    const seen = await revision();
    const earlier = await history();
    const replies = await Promise.all([
      write('update', seen, 'heron', 'Heron two'),
      write('update', seen, 'stork', 'Stork two'),
      write('create', seen, 'crane', 'Crane one'),
    ]);
    expect(replies.map(({ status, raw }) => (status === 200 ? 200 : raw))).toEqual([200, 200, 200]);
    expect(await textOf('heron', 'Heron two')).toBe('Heron two');
    expect(await textOf('stork', 'Stork two')).toBe('Stork two');
    expect(await textOf('crane', 'Crane one')).toBe('Crane one');
    // Each of them is a revision of its own, on all that was there before.
    const later = await history();
    expect(later).toHaveLength(earlier.length + 3);
    expect(later.slice(3)).toEqual(earlier);
    const kept = later.slice(0, 3).map(({ summary }: { summary: string }) => summary);
    expect(kept.sort()).toEqual(['Crane one', 'Heron two', 'Stork two']);
  });

  it('is applied once and refused once when two edits of one page start from the same revision', async () => {
    // A-FLT-58: the edit that loses changes nothing, also when it is sent again after a crash.
    ok(await write('create', await revision(), 'egret', 'Egret one'));
    const seen = await revision();
    const texts = ['Egret of the first', 'Egret of the second'];
    const replies = await Promise.all(texts.map((text) => write('update', seen, 'egret', text)));
    expect(replies.map(({ status }) => status).sort()).toEqual([200, 409]);
    const [won, lost] = replies[0]!.status === 200 ? texts : texts.toReversed();
    expect(await textOf('egret', ...texts)).toBe(won);
    const current = await list();
    for (const crash of [false, true]) {
      if (crash) {
        await core.kill();
        core = await start(core.dataRoot);
      }
      expect(await write('update', seen, 'egret', lost!)).toMatchObject({ status: 409 });
      expect(await list()).toEqual(current);
    }
    ok(await write('update', current.notebookRevision, 'egret', 'Egret two'));
    expect(await textOf('egret', 'Egret two')).toBe('Egret two');
  });

  it('is refused when somebody else made a page of that name meanwhile', async () => {
    const seen = await revision();
    ok(await write('create', seen, 'ibis', 'Ibis of the first'));
    const current = await list();
    expect(await write('create', seen, 'ibis', 'Ibis of the second')).toMatchObject({
      status: 409,
    });
    expect(await list()).toEqual(current);
  });

  it('brings one page back beside a later edit of another page, and not over a later edit of its own', async () => {
    ok(await write('create', await revision(), 'teal', 'Teal one'));
    ok(await write('create', await revision(), 'wigeon', 'Wigeon one'));
    const first = await revision();
    ok(await write('update', first, 'teal', 'Teal two'));
    const seen = await revision();
    ok(await write('update', seen, 'wigeon', 'Wigeon two'));
    ok(await bringBack(seen, first, 'teal'));
    expect(await textOf('teal', 'Teal one', 'Teal two')).toBe('Teal one');
    expect(await textOf('wigeon', 'Wigeon one', 'Wigeon two')).toBe('Wigeon two');

    // Who saw "Teal two" does not know of "Teal three". The other page, which nobody touched, waits too.
    ok(await write('update', await revision(), 'teal', 'Teal three'));
    ok(await write('update', await revision(), 'wigeon', 'Wigeon three'));
    const last = await revision();
    ok(await write('update', last, 'teal', 'Teal four'));
    const current = await list();
    expect(await bringBack(seen, first, 'teal')).toMatchObject({ status: 409 });
    expect(await bringBack(last, first, 'wigeon', 'teal')).toMatchObject({ status: 409 });
    expect(await list()).toEqual(current);
  });
});

describe('an edit of Workspace Knowledge', () => {
  let notebook: ReturnType<typeof openNotebook>;
  beforeAll(() => {
    notebook = openNotebook(() => core, team.workspaceId, team.owner);
  });
  /** The notebook as a reader sees it, to prove that a refused request changed nothing. */
  const shown = async () => ok(await notebook.call('knowledge.notebook.list'));
  const pageNow = async (id: string) => (await notebook.list()).find((entry) => entry.id === id);
  const add = async (id: string, body = `${id} one`) =>
    ok(await notebook.create(id, notebook.text(id, body)));
  const update = (baseRevision: string, bodies: Record<string, string>) =>
    notebook.call('knowledge.notebook.update', {
      baseRevision,
      changes: Object.entries(bodies).map(([id, body]) => ({
        path: `${id}.md`,
        content: notebook.text(id, body),
      })),
      summary: `Change ${Object.keys(bodies)}`,
    });
  const remove = (baseRevision: string, id: string, expectedContentDigest: string) =>
    notebook.call('knowledge.notebook.delete', {
      baseRevision,
      path: `${id}.md`,
      expectedContentDigest,
      confirmRemoval: true,
      summary: `Remove ${id}`,
    });

  it('changes no page when one of its pages moved on', async () => {
    await add('gull');
    await add('tern');
    const seen = await notebook.revision();
    ok(await update(seen, { tern: 'tern two' }));
    const current = await shown();
    expect(await update(seen, { gull: 'gull two', tern: 'tern three' })).toMatchObject({
      status: 409,
    });
    expect(await shown()).toEqual(current);
  });

  it('removes a page beside an edit of another page', async () => {
    await add('knot');
    await add('dunlin');
    const seen = await notebook.revision();
    const { contentDigest } = (await pageNow('knot'))!;
    ok(await update(seen, { dunlin: 'dunlin two' }));
    ok(await remove(seen, 'knot', contentDigest));
    expect(await pageNow('knot')).toBeUndefined();
    expect((await pageNow('dunlin'))!.content).toContain('dunlin two');
  });

  it('never brings a removed page back, and never removes a page that was changed meanwhile', async () => {
    await add('plover');
    const seen = await notebook.revision();
    const first = (await pageNow('plover'))!.contentDigest;
    ok(await update(seen, { plover: 'plover two' }));
    let current = await shown();
    const second = (await pageNow('plover'))!.contentDigest;
    // The base alone says what the person saw, also when the request names the text of now.
    for (const digest of [first, second])
      expect(await remove(seen, 'plover', digest)).toMatchObject({ status: 409 });
    expect(await shown()).toEqual(current);

    ok(await remove(current.notebookRevision, 'plover', second));
    current = await shown();
    const { notebookRevision } = current;
    const restore = (baseRevision: string) =>
      notebook.call('knowledge.notebook.restore', {
        baseRevision,
        fromRevision: seen,
        pageIds: ['plover'],
        summary: 'Bring back plover',
      });
    expect(await update(seen, { plover: 'plover three' })).toMatchObject({ status: 409 });
    expect(await restore(seen)).toMatchObject({ status: 409 });
    expect(await shown()).toEqual(current);
    // Who saw that it is gone may bring it back.
    ok(await restore(notebookRevision));
    expect((await pageNow('plover'))!.content).toContain('plover one');
  });

  it('is checked with what the notebook holds now', async () => {
    // A-KNW-26: nobody touched "map", but the page that it wants to name is gone.
    await add('map');
    await add('dock');
    const seen = await notebook.revision();
    ok(await remove(seen, 'dock', (await pageNow('dock'))!.contentDigest));
    const current = await shown();
    const reply = await update(seen, { map: 'See [the dock](dock.md).' });
    expect(reply.status, reply.raw).toBe(400);
    expect(reply.raw).toContain('unresolved_page_link');
    expect(await shown()).toEqual(current);
  });

  it('starts only from a revision that was published', async () => {
    const source = await notebook.source(await notebook.thread('workspace'));
    await add('skua');
    const propose = async (body: string) =>
      notebook.readProposal(
        await notebook.propose('petrel', notebook.text('petrel', body), [source])
      );
    const open = await propose('Nobody decided this.');
    const refused = await propose('Somebody said no.');
    ok(await notebook.decide(refused, 'rejected'));
    const current = await shown();
    for (const { candidateRevision } of [open, refused]) {
      const reply = await update(candidateRevision, { skua: 'skua two' });
      expect([400, 409], reply.raw).toContain(reply.status);
    }
    expect(await shown()).toEqual(current);
  });

  it('is taken back beside a later edit of another page, and not over a later edit of its own', async () => {
    const source = await notebook.source(await notebook.thread('workspace'));
    await add('swift');
    /** Accepts a new text of "ruff", which exists only through the first of them. */
    const accept = async (body: string) => {
      const read = await notebook.readProposal(
        await notebook.propose('ruff', notebook.text('ruff', body), [source])
      );
      const { review } = ok(await notebook.accept(read));
      const seen = await notebook.revision();
      const { contentDigest } = (await pageNow('ruff'))!;
      return () =>
        notebook.call('knowledge.proposal.reverse', {
          proposalId: read.proposalId,
          reviewId: review.reviewId,
          baseRevision: seen,
          knowledgePageId: 'ruff',
          expectedContentDigest: contentDigest,
          confirmRemoval: true,
        });
    };
    await accept('ruff one');
    const takeBackTwo = await accept('ruff two');
    ok(await update(await notebook.revision(), { swift: 'swift two' }));
    ok(await takeBackTwo());
    expect((await pageNow('ruff'))!.content).toContain('ruff one');
    expect((await pageNow('swift'))!.content).toContain('swift two');

    const takeBackThree = await accept('ruff three');
    ok(await update(await notebook.revision(), { ruff: 'ruff four' }));
    const current = await shown();
    expect(await takeBackThree()).toMatchObject({ status: 409 });
    expect(await shown()).toEqual(current);
  });
});
