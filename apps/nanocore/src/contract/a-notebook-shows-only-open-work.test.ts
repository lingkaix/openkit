// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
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
import { contentDigest } from '../test-support/workspace-content.js';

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

/** What the schema in force would do to everything that this person may see. */
async function previewSchema(person: typeof team.owner) {
  const exported = await core.send(
    `/api/app/operations/knowledge.package.export?workspaceId=${team.workspaceId}`,
    { method: 'POST' },
    team.owner.session
  );
  expect(exported.status).toBe(200);
  const tar = Buffer.from(await exported.arrayBuffer()).toString('utf8');
  const [, schemaText] = /\0(schema_version: [^\0]*)/.exec(tar)!;
  const baseRevision = await notebook.revision();
  const asked = { requestId: randomUUID(), baseRevision, schemaText: schemaText! };
  return ok(await notebook.call('knowledge.schema.preview', asked, person));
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

  it('is changed by every Proposal: one that leaves its page as it is says so and is not kept', async () => {
    const source = await notebook.source(await notebook.thread('workspace'));
    const text = notebook.text('cay', 'Coral and sand.');
    ok(await notebook.create('cay', text));
    const waiting = async (): Promise<string[]> =>
      ok(await notebook.call('attention.list', {})).items.map(({ id }: { id: string }) => id);
    const before = await waiting();
    const reply = await notebook.propose('cay', text, [source]);
    expect(reply, reply.raw).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
    expect(await waiting()).toEqual(before);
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
    // Close the pending closed-origin Proposal so it does not remain acceptable under A-KNW-26 in later tests.
    ok(await notebook.decide(pending, 'rejected'));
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
    ok(await notebook.create('cliff', notebook.text('cliff', 'Open to all.')));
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
    expect(JSON.stringify(indexes)).toContain('cliff');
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
    // Close the pending closed-origin Proposal so it does not remain acceptable under A-KNW-26 in later tests.
    ok(await notebook.decide(ok(await read(team.owner)), 'rejected'));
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

  it('is not told by a Proposal that names it only beside its text', async () => {
    const threadId = await notebook.thread('workspace');
    const source = await notebook.source(threadId);
    const open = await notebook.source(await notebook.thread('workspace'));
    ok(await notebook.create('shoal', notebook.text('shoal', 'Sand and shells.')));
    const text = notebook.text('shoal', 'Sand, shells and weed.');
    const read = await notebook.readProposal(await notebook.propose('shoal', text, [source]));
    const other = await notebook.readProposal(await notebook.propose('shoal', text, [open]));
    const seenBy = async (person: typeof team.owner) => {
      const attention = ok(await notebook.call('attention.list', {}, person)).items;
      const schema = await previewSchema(person);
      const listed = schema.dependencyInventory.find(
        ({ family }: { family: string }) => family === 'proposals'
      );
      return {
        attention: [read, other].map(({ proposalId }) =>
          JSON.stringify(attention).includes(proposalId)
        ),
        schema: listed.records.map(({ id }: { id: string }) => id),
        isComplete: schema.inventoryComplete,
      };
    };
    const both = expect.arrayContaining([read.proposalId, other.proposalId]);
    expect(await seenBy(team.member)).toMatchObject({ attention: [true, true], schema: both });

    await close(threadId);
    const show = ({ proposalId }: { proposalId: string }, person = team.member) =>
      notebook.call('knowledge.proposal.read', { proposalId }, person);
    expect(refusal(await show(read))).toEqual(REFUSED);
    ok(await show(other));
    expect(await seenBy(team.member)).toEqual({
      attention: [false, true],
      schema: expect.not.arrayContaining([read.proposalId]),
      isComplete: false,
    });
    expect(await seenBy(team.owner)).toMatchObject({ attention: [true, true], schema: both });

    // Not every member may read what it names, so it cannot be accepted. The owner can reject it.
    expect(refusal(await notebook.accept(read))).toEqual(REFUSED);
    ok(await notebook.decide(read, 'rejected'));
    ok(await notebook.accept(other));
    expect(await notebook.ids(team.member)).toContain('shoal');
  });

  it('is not told by the history of a Proposal that names it only beside its text', async () => {
    const threadId = await notebook.thread('workspace');
    const source = await notebook.source(threadId);
    ok(await notebook.create('spit', notebook.text('spit', 'A long bank.')));
    const text = notebook.text('spit', 'A long and low bank.');
    const drafted = await notebook.propose('spit', text, [source]);
    ok(await notebook.accept(await notebook.readProposal(drafted)));
    const last = async (person: typeof team.owner) =>
      ok(await notebook.call('knowledge.notebook.history', { limit: 1 }, person)).revisions[0];
    expect(await last(team.member)).toMatchObject({ availability: 'available' });
    await close(threadId);
    expect(await last(team.member)).toMatchObject({ availability: 'unavailable' });
    expect(await last(team.owner)).toMatchObject({ availability: 'available' });
    // The text of today was made from the conversation.
    expect(await notebook.ids(team.member)).not.toContain('spit');
  });

  it('answers each decision on such a Proposal as if there was none', async () => {
    const threadId = await notebook.thread('workspace');
    const source = await notebook.source(threadId);
    const read = await notebook.readProposal(
      await notebook.propose('lagoon', notebook.text('lagoon', 'Still.', [source]), [source])
    );
    const unknown = { ...read, proposalId: `kp_${'a'.repeat(64)}` };
    await close(threadId);
    const answers = async (proposal: typeof read) => {
      const shown = await notebook.call(
        'knowledge.proposal.read',
        { proposalId: proposal.proposalId },
        team.member
      );
      const decided: Reply[] = [];
      for (const decision of ['accepted', 'rejected', 'deferred'] as const)
        decided.push(await notebook.decide(proposal, decision, team.member));
      return [shown, ...decided].map((reply) => ({
        ...refusal(reply),
        message: reply.body?.error?.message ?? reply.body?.message,
      }));
    };
    const none = await answers(unknown);
    expect(none.map(({ status }) => status)).toEqual([403, 404, 404, 404]);
    expect(await answers(read), 'open').toEqual(none);
    ok(await notebook.create('sandbar', notebook.text('sandbar', 'Moves the notebook on.')));
    expect(await answers(read), 'with an old base').toEqual(none);
    ok(await notebook.decide(read, 'rejected'));
    expect(await answers(read), 'decided').toEqual(none);
  });

  it('is not told by the repeat of an earlier request either', async () => {
    const threadId = await notebook.thread('workspace');
    const source = await notebook.source(threadId);
    const baseRevision = await notebook.revision();
    /** A request that can be sent again exactly as it was. */
    const request = async (operation: string, input: object) => {
      const requestId = randomUUID();
      const send = () =>
        core.call(
          `knowledge.proposal.${operation}`,
          { workspaceId: team.workspaceId, ...input },
          team.member.session,
          requestId
        );
      const first = ok(await send());
      expect(ok(await send()), operation).toMatchObject(
        operation === 'draft' ? { proposal: first.proposal } : first
      );
      return { send, first };
    };
    const content = notebook.text('fjord', 'Deep.', [source]);
    const draft = await request('draft', {
      ...{ baseRevision, knowledgePageId: 'fjord', canonicalPageBytes: content },
      ...{ contentDigest: contentDigest(content), sourceReferences: [source] },
      ...{ rationale: 'Why fjord', confidence: 0.9 },
    });
    const { proposalId, candidateRevision } = ok(
      await notebook.call('knowledge.proposal.read', { proposalId: draft.first.proposal.id })
    );
    const read = { proposalId, candidateRevision };
    const deferred = await request('decide', { ...read, decision: 'deferred' });
    const accepted = await request('decide', { ...read, decision: 'accepted' });
    const reversed = await request('reverse', {
      ...{ proposalId, reviewId: accepted.first.review.reviewId, knowledgePageId: 'fjord' },
      ...{ baseRevision: await notebook.revision(), confirmRemoval: true },
      expectedContentDigest: accepted.first.application.contentDigest,
    });
    await close(threadId);
    expect(refusal(await draft.send())).toEqual(REFUSED);
    for (const { send } of [deferred, accepted, reversed])
      expect(refusal(await send())).toMatchObject({ status: 404, code: 'not_found' });
  });

  it('stays closed when somebody edits a page that only its Proposal tied to that origin', async () => {
    const threadId = await notebook.thread('workspace');
    const source = await notebook.source(threadId);
    const drafted = await notebook.propose('tarn', notebook.text('tarn', 'Cold water.'), [source]);
    ok(await notebook.accept(await notebook.readProposal(drafted)));
    ok(await notebook.update('tarn', notebook.text('tarn', 'Cold clear water.')));
    expect(await notebook.ids(team.member)).toContain('tarn');
    await close(threadId);
    expect(await notebook.ids(team.member)).not.toContain('tarn');
    const again = await notebook.update('tarn', notebook.text('tarn', 'Cold and clear water.'));
    expect(refusal(again), again.raw).toEqual(REFUSED);

    // A page that is removed and written anew has only what it names itself.
    const { contentDigest } = (await notebook.list()).find(({ id }) => id === 'tarn')!;
    ok(await notebook.remove('tarn', contentDigest));
    ok(await notebook.create('tarn', notebook.text('tarn', 'A lake in the hills.')));
    expect(await notebook.ids(team.member)).toContain('tarn');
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
