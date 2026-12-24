// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Reply,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { raiseRestriction, restrictThread } from '../test-support/governed-change.js';
import { openNotebook } from '../test-support/notebook.js';

/*
 * Every member reads the notebook of a Workspace. So nothing in it comes from a conversation that is
 * closed to one of them, and nobody reads there what they may not read at its origin.
 */

let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;
let notebook: ReturnType<typeof openNotebook>;

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  notebook = openNotebook(() => core, team.workspaceId, team.owner);
});

afterAll(disposeCores);

const REFUSED = { status: 403, code: 'workspace_access_denied' };
const refusal = ({ status, body }: Reply) => ({ status, code: body?.error?.code ?? body?.code });

/** Closes a shared Thread to every member but the owner. */
const close = (target: string) =>
  restrictThread(core, team.workspaceId, team.owner, { target, readers: [team.owner] });

/** Writes a page that cites a shared Thread, and a page that cites this page. */
async function writeChain(name: string) {
  const threadId = await notebook.thread('workspace');
  const source = await notebook.source(threadId);
  ok(await notebook.create(name, notebook.text(name, `First ${name}.`, [source])));
  const cited = await notebook.citing(name);
  ok(await notebook.create(`${name}-about`, notebook.text(name, `About ${name}.`, [cited])));
  return { threadId, source, cited, about: await notebook.citing(`${name}-about`) };
}

describe('Proposal Review, Application, And Reversal: what enters the notebook of a shared Workspace', () => {
  it('never cites a private conversation of the person who writes it', async () => {
    const source = await notebook.source(await notebook.thread('private'));
    ok(await notebook.create('plain', notebook.text('plain', 'Nothing cited.')));
    const before = await notebook.revision();
    const secret = notebook.text('secret', 'From a private talk.', [source]);
    for (const reply of [
      await notebook.create('secret', secret),
      await notebook.update('plain', secret),
      await notebook.propose('secret', secret, [source]),
      await notebook.propose('secret', notebook.text('secret', 'Named beside it.'), [source]),
    ]) {
      expect(refusal(reply), reply.raw).toEqual(REFUSED);
      expect(reply.raw).not.toContain('unresolved');
    }
    expect(await notebook.revision()).toBe(before);
  });

  it('never cites work that is closed now, also through other pages', async () => {
    const { cited, about, source, threadId } = await writeChain('quay');
    const { desk, turnId } = await raiseRestriction(core, team.workspaceId, team.owner);
    const turn = `turn:${turnId}`;
    ok(await notebook.create('quay-turn', notebook.text('quay-turn', 'Asked.', [turn])));
    const aboutTurn = await notebook.citing('quay-turn');
    await close(threadId);
    await close(desk);
    const before = await notebook.revision();
    const given = `context-package:${turnId}@ctxpkg_sha256_${'a'.repeat(64)}`;
    for (const reference of [source, cited, about, turn, aboutTurn, given]) {
      const content = notebook.text('late', 'Told again.', [reference]);
      for (const reply of [
        await notebook.create('late', content),
        await notebook.propose('late', content, [reference]),
      ])
        expect(refusal(reply), `${reference} ${reply.raw}`).toEqual(REFUSED);
    }
    expect(await notebook.revision()).toBe(before);
  });

  it('is asked again when a Proposal is accepted or reversed, and when a page is restored', async () => {
    const accepted = async (id: string, content: string, cites: readonly string[]) => {
      const { proposal } = ok(await notebook.propose(id, content, cites));
      return ok(await notebook.call('knowledge.proposal.read', { proposalId: proposal.id }));
    };
    const { threadId, source } = await writeChain('buoy');
    const citing = await notebook.revision();
    const clean = notebook.text('buoy', 'Seen by everybody.');
    const open = await notebook.source(await notebook.thread('workspace'));
    const read = await accepted('buoy', clean, [open]);
    const { review } = ok(await notebook.accept(read));
    const pending = await accepted('beacon', notebook.text('beacon', 'Lit.', [source]), [source]);
    await close(threadId);
    const before = await notebook.revision();
    const page = (await notebook.list()).find(({ id }) => id === 'buoy')!;
    for (const reply of [
      await notebook.accept(pending),
      await notebook.call('knowledge.proposal.reverse', {
        proposalId: read.proposalId,
        reviewId: review.reviewId,
        baseRevision: before,
        knowledgePageId: 'buoy',
        expectedContentDigest: page.contentDigest,
      }),
      await notebook.restore('buoy', citing),
    ])
      expect(refusal(reply), reply.raw).toEqual(REFUSED);
    expect(await notebook.revision()).toBe(before);
  });
});

describe('Scope And Relationships: a page that is marked as confidential', () => {
  it('is cited by no other page, and by no Proposal', async () => {
    const marked = notebook.text('vault', 'For few.').replace('"normal"', '"confidential"');
    ok(await notebook.create('vault', marked));
    const cited = await notebook.citing('vault');
    const before = await notebook.revision();
    const about = notebook.text('vault-about', 'What it says.', [cited]);
    for (const reply of [
      await notebook.create('vault-about', about),
      await notebook.propose('vault-about', about, [cited]),
      await notebook.propose('vault-about', notebook.text('vault-about', 'Beside.'), [cited]),
    ]) {
      expect(refusal(reply), reply.raw).toEqual(REFUSED);
      expect(reply.raw).toContain('marked as restricted or confidential');
    }
    expect(await notebook.revision()).toBe(before);
  });
});

describe('Scope And Relationships: a page whose origin is closed to a member', () => {
  it('is absent for that member, and nothing tells of it', async () => {
    const { threadId } = await writeChain('lock');
    ok(await notebook.create('mole', notebook.text('mole', 'Open to all.')));
    const seen = await notebook.ids(team.member);
    expect(seen).toEqual(expect.arrayContaining(['lock', 'lock-about', 'mole']));
    await close(threadId);
    const left = seen.filter((id) => !id.startsWith('lock'));
    expect(await notebook.ids(team.member)).toEqual(left);
    expect(await notebook.ids()).toEqual(expect.arrayContaining(['lock', 'lock-about']));
    // Page by page, the member gets the same pages and the same end.
    const paged: string[] = [];
    for (let cursor: string | undefined, more = true; more; ) {
      const part = ok(
        await notebook.call(
          'knowledge.notebook.list',
          { limit: 1, ...(cursor ? { cursor } : {}) },
          team.member
        )
      );
      paged.push(...part.pages.map(({ id }: { id: string }) => id));
      cursor = part.nextCursor;
      more = cursor !== undefined;
    }
    expect(paged).toEqual(left);
  });

  it('keeps its older text closed, also when the page cites nothing now', async () => {
    const start = await notebook.revision();
    const { threadId } = await writeChain('dune');
    const citing = await notebook.revision();
    ok(await notebook.update('dune', notebook.text('dune', 'Rewritten from the beach.')));
    const clean = await notebook.revision();
    await close(threadId);

    // The text of today is open. The page about it was made from the text of before.
    const ids = await notebook.ids(team.member);
    expect(ids).toContain('dune');
    expect(ids).not.toContain('dune-about');
    const indexes = ok(await notebook.call('knowledge.indexes', {}, team.member));
    expect(JSON.stringify(indexes)).toContain('mole');
    expect(JSON.stringify(indexes)).not.toContain('dune-about');

    const history = async (person: typeof team.owner) =>
      ok(await notebook.call('knowledge.notebook.history', { limit: 100 }, person)).revisions;
    const rowOf = (rows: readonly { readonly revision: string }[], revision: string) =>
      rows.find((row) => row.revision === revision);
    const rows = await history(team.member);
    for (const revision of [citing, clean])
      expect(Object.keys(rowOf(rows, revision)!).sort()).toEqual([
        'availability',
        'parentRevision',
        'revision',
      ]);
    expect(JSON.stringify(rows)).not.toContain('dune');
    expect(rowOf(await history(team.owner), citing)).toMatchObject({ availability: 'available' });

    const diff = (baseRevision: string, fromRevision: string, person = team.member) =>
      notebook.call('knowledge.notebook.diff', { baseRevision, fromRevision }, person);
    for (const reply of [await diff(start, citing), await diff(clean, citing)])
      expect(refusal(reply), reply.raw).toEqual(REFUSED);
    ok(await diff(start, citing, team.owner));
  });

  it('is not shown by a Proposal either', async () => {
    const { threadId, source } = await writeChain('reef');
    const { proposal } = ok(
      await notebook.propose('coral', notebook.text('coral', 'Red.', [source]), [source])
    );
    const read = (person = team.member) =>
      notebook.call('knowledge.proposal.read', { proposalId: proposal.id }, person);
    ok(await read());
    await close(threadId);
    expect(refusal(await read())).toEqual(REFUSED);
    ok(await read(team.owner));
    const { items } = ok(await notebook.call('attention.list', {}, team.member));
    expect(JSON.stringify(items)).not.toContain('coral');
  });

  it('stays closed when only its accepted Proposal named that origin, also through other pages', async () => {
    const threadId = await notebook.thread('workspace');
    const source = await notebook.source(threadId);
    const accept = async (id: string, cites: readonly string[]) => {
      const { proposal } = ok(await notebook.propose(id, notebook.text(id, `Of ${id}.`), cites));
      const read = await notebook.call('knowledge.proposal.read', { proposalId: proposal.id });
      ok(await notebook.accept(ok(read)));
      return notebook.revision();
    };
    const before = await notebook.revision();
    await accept('atoll', [source]);
    const cited = await notebook.citing('atoll');
    ok(await notebook.create('atoll-about', notebook.text('atoll-about', 'About it.', [cited])));
    const accepted = await accept('atoll-near', [cited]);
    ok(await notebook.create('islet', notebook.text('islet', 'Of its own.')));
    const pages = ['atoll', 'atoll-about', 'atoll-near'];
    expect(await notebook.ids(team.member)).toEqual(expect.arrayContaining([...pages, 'islet']));

    await close(threadId);
    const diff = async (id: string, person = team.member) =>
      notebook.call(
        'knowledge.notebook.diff',
        { baseRevision: before, fromRevision: await notebook.revision(), pageIds: [id] },
        person
      );
    const seen = await notebook.ids(team.member);
    for (const id of pages) {
      expect(seen).not.toContain(id);
      expect(refusal(await diff(id)), id).toEqual(REFUSED);
      ok(await diff(id, team.owner));
    }
    expect(seen).toContain('islet');
    ok(await diff('islet'));

    // The same text does not come back without its origin, whoever brings it.
    const { contentDigest } = (await notebook.list()).find(({ id }) => id === 'atoll-near')!;
    ok(await notebook.remove('atoll-near', contentDigest));
    expect(refusal(await notebook.restore('atoll-near', accepted))).toEqual(REFUSED);
  });

  it('is changed and removed only by somebody who may read what goes away', async () => {
    const { threadId } = await writeChain('cove');
    await close(threadId);
    const { contentDigest } = (await notebook.list()).find(({ id }) => id === 'cove-about')!;
    const clean = notebook.text('cove', 'Open to all.');
    for (const reply of [
      await notebook.update('cove', clean, team.member),
      await notebook.remove('cove-about', contentDigest, team.member),
    ])
      expect(refusal(reply), reply.raw).toEqual(REFUSED);
    ok(await notebook.remove('cove-about', contentDigest));
    ok(await notebook.update('cove', clean));
    expect(await notebook.ids(team.member)).toContain('cove');
  });
});

describe('Scope And Relationships: the notebook of a personal Workspace', () => {
  it('may cite the private conversations of its only member', async () => {
    const { items } = ok(await core.call('workspace.list', {}, team.owner.session));
    const { id } = items
      .map(({ workspace }: { workspace: { id: string; kind: string } }) => workspace)
      .find(({ kind }: { kind: string }) => kind === 'personal');
    const own = openNotebook(() => core, id, team.owner);
    const source = await own.source(await own.thread('private'));
    ok(await own.create('diary', own.text('diary', 'My own words.', [source])));
    expect(await own.ids()).toContain('diary');
  });
});
