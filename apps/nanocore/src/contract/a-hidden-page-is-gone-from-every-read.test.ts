// openkit-test-platform: posix
import { buffer } from 'node:stream/consumers';
import { zstdDecompressSync } from 'node:zlib';
import { extract } from 'tar-stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  disposeCores,
  ok,
  type Reply,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { openNotebook } from '../test-support/notebook.js';
import { closeAgents, issueToken } from '../test-support/outside-agent.js';
import {
  openThreeNotebooks,
  THREE_NOTEBOOKS,
  workspaceOf,
} from '../test-support/three-notebooks.js';

/*
 * A person forgets a page of their Memory for ever. An administrator masks a page of Workspace or Server
 * Knowledge, and can take the mask back. Until then nobody reads the page, in no way.
 */

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let notebooks: ReturnType<typeof openThreeNotebooks>;

const start = (dataRoot: string) => startCore({ dataRoot, mode: 'server', identified: true });

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await start(team.dataRoot);
  await configureModelProvider(core, team.administrator.session, provider);
  notebooks = openThreeNotebooks({ core: () => core, provider, team });
  // Memory is used from a private conversation of its person.
  ok(
    await core.call(
      'thread.create',
      { workspaceId: team.workspaceId, name: 'Mine' },
      team.owner.session
    )
  );
});
beforeEach(async () => {
  core = await runningCore(core);
});
afterAll(async () => {
  await closeAgents();
  await disposeCores();
  await provider?.close();
});

const refusal = ({ status, body }: Reply) => ({ status, code: body?.error?.code ?? body?.code });

type Notebook = (typeof THREE_NOTEBOOKS)[number];

/** Core takes nothing back, and it says why. A Memory says of a forgotten page only that it is not there. */
function expectHidden(name: Notebook, reply: Reply, pageId: string): void {
  const memory = { status: 404, body: { code: 'memory_unavailable' } };
  const details = { reason: 'suppressed_page_conflict', pageIds: [pageId] };
  expect(reply, reply.raw).toMatchObject(
    name === 'Memory' ? memory : { status: 409, body: { code: 'conflict', details } }
  );
}

/**
 * The Knowledge in the export of a Workspace. The export has the conversations and the records of their
 * runs too, and those keep what they quoted (A-KNW-30).
 */
async function knowledgeIn(archive: Buffer): Promise<string> {
  const entries = extract();
  entries.end(zstdDecompressSync(archive));
  let text = '';
  for await (const entry of entries) {
    const { name } = entry.header;
    const content = await buffer(entry);
    if (/(^|\/)knowledge/.test(name)) text += `${name}\n${content}\n`;
  }
  return text;
}

/**
 * Every public read that can show a page of this notebook, as text, for a page that `before` held.
 * A read that is `gone` says only that there is nothing to read.
 */
async function readEverything(
  name: Notebook,
  revisions: { readonly before: string; readonly empty: string },
  query: string,
  gone: readonly string[] = []
): Promise<Map<string, string>> {
  const { workspaceId, owner, administrator } = team;
  const { person } = notebooks[name];
  const compared = { baseRevision: revisions.empty, fromRevision: revisions.before };
  const reads = {
    'Workspace Knowledge': {
      'knowledge.notebook.list': { workspaceId },
      'knowledge.notebook.history': { workspaceId },
      'knowledge.notebook.diff': { workspaceId, ...compared },
      'knowledge.retrieval': { workspaceId, query, sourceScope: 'workspace' },
      'knowledge.indexes': { workspaceId },
      'attention.list': { workspaceId },
    },
    Memory: {
      'memory.list': {},
      'memory.notebook.history': {},
      'memory.notebook.diff': compared,
      'memory.search': { workspaceId, query },
    },
    'Server Knowledge': {
      'knowledge.retrieval': {
        workspaceId: await workspaceOf(core, person),
        query,
        sourceScope: 'server',
      },
    },
  }[name];
  const texts = new Map<string, string>();
  for (const [operation, input] of Object.entries({ ...reads, 'app.search': { query } })) {
    const reply = await core.call(operation, { ...input }, person.session);
    expect(reply.status, `${operation}: ${reply.raw}`).toBe(gone.includes(operation) ? 404 : 200);
    texts.set(operation, reply.raw);
  }
  if (name !== 'Workspace Knowledge') return texts;

  const bundle = await core.send(
    `/api/app/operations/knowledge.package.export?workspaceId=${workspaceId}`,
    { method: 'POST' },
    owner.session
  );
  expect(bundle.status).toBe(200);
  texts.set('knowledge.package.export', Buffer.from(await bundle.arrayBuffer()).toString('latin1'));
  const { exportId } = ok(
    await core.call('workspace.export', { workspaceId }, administrator.session)
  );
  const archive = await core.send(
    `/api/app/workspaces/${workspaceId}/exports/${exportId}/archive`,
    { method: 'GET' },
    administrator.session
  );
  expect(archive.status).toBe(200);
  texts.set('workspace.export', await knowledgeIn(Buffer.from(await archive.arrayBuffer())));
  return texts;
}

/** The reads that have to show the page before it is hidden, so that their silence later means something. */
const SHOWN_BEFORE = {
  'Workspace Knowledge': [
    'knowledge.notebook.list',
    'knowledge.notebook.diff',
    'knowledge.retrieval',
    'knowledge.package.export',
    'workspace.export',
  ],
  Memory: ['memory.list', 'memory.notebook.diff', 'memory.search'],
  'Server Knowledge': ['knowledge.retrieval'],
};

/** What a person gets who opens a Proposal about a hidden page. */
const CLOSED = {
  'Workspace Knowledge': { status: 403, code: 'workspace_access_denied' },
  Memory: { status: 404, code: 'memory_unavailable' },
  'Server Knowledge': { status: 404, code: 'not_found' },
};

const showing = (texts: ReadonlyMap<string, string>, id: string, word: string): string[] =>
  [...texts]
    .filter(([, text]) =>
      [word, `"objectId":"${id}"`, `"pageId":"${id}"`, `"path":"${id}.md"`].some((sign) =>
        text.includes(sign)
      )
    )
    .map(([operation]) => operation);

it('is gone from every read, also after a crash, and an old revision does not bring it back', async () => {
  // A-KNW-12, A-STO-98
  const seen = new Map<Notebook, { before: string; empty: string }>();
  for (const name of THREE_NOTEBOOKS) {
    const notebook = notebooks[name];
    const empty = await notebook.publish({ stable: 'The common stable is open.' });
    const before = await notebook.publish(
      { pond: 'The common pond belongs to the siskin.' },
      'Add the pond of the plover'
    );
    seen.set(name, { before, empty });
    const reads = await readEverything(name, { before, empty }, 'common');
    expect(showing(reads, 'pond', 'siskin')).toEqual(expect.arrayContaining(SHOWN_BEFORE[name]));
    // The history shows what somebody said about the change.
    for (const [operation, text] of reads)
      if (operation.endsWith('.history')) expect(text).toContain('plover');
    await notebook.hide(before, 'pond');
  }

  await core.kill();
  core = await start(core.dataRoot);
  for (const [name, revisions] of seen) {
    const notebook = notebooks[name];
    const restored = await notebook.call(
      ...notebook.restoreOf(await notebook.revision(), revisions.before, 'pond')
    );
    expectHidden(name, restored, 'pond');
    const gone = name === 'Memory' ? ['memory.notebook.diff'] : [];
    const later = await readEverything(name, revisions, 'common', gone);
    expect(showing(later, 'pond', 'siskin'), name).toEqual([]);
    expect([...later.values()].filter((text) => text.includes('plover'))).toEqual([]);
    expect(await notebook.holding('common')).toEqual(['stable']);
  }
});

describe.each(THREE_NOTEBOOKS)('%s', (name) => {
  it('hides nothing before the person saw which pages name it, and that conversations keep their quotes', async () => {
    // A-KNW-30
    const notebook = notebooks[name];
    const base = await notebook.publish({
      quarry: 'The quarry gives slate.',
      track: 'The track ends at the [quarry](quarry.md).',
    });

    const asked = await notebook.call(...notebook.hidingOf(base, 'quarry'), notebook.hider.session);
    expect(refusal(asked)).toEqual({ status: 409, code: 'cascade_confirmation_required' });
    expect(asked.body.details.affected.citingPageIds).toEqual(['track']);
    expect(asked.body.details.notice).toMatch(/conversations.*keep/i);
    expect(asked.raw).not.toContain('slate');
    expect(await notebook.holding('slate')).toEqual(['quarry']);
  });

  it('is not hidden when it changed after the person looked', async () => {
    // A-KNW-2
    const notebook = notebooks[name];
    const seen = await notebook.publish({ bridge: 'The bridge is of oak.' });
    const [operation, input] = notebook.hidingOf(seen, 'bridge');
    const { session } = notebook.hider;
    const { confirmationDigest } = (await notebook.call(operation, input, session)).body.details;
    await notebook.publish({ bridge: 'The bridge is of granite.' });

    const late = await notebook.call(operation, { ...input, confirmationDigest }, session);
    expect(refusal(late), late.raw).toEqual({ status: 409, code: 'conflict' });
    expect(await notebook.holding('granite')).toEqual(['bridge']);
  });

  it('is shown for a new confirmation when another page names it since', async () => {
    // A-KNW-30
    const notebook = notebooks[name];
    const base = await notebook.publish({ orchard: 'The orchard has pears.' });
    const [operation, input] = notebook.hidingOf(base, 'orchard');
    const { session } = notebook.hider;
    const { confirmationDigest } = (await notebook.call(operation, input, session)).body.details;
    await notebook.publish({ gate: 'The gate leads to the [orchard](orchard.md).' });

    const late = await notebook.call(operation, { ...input, confirmationDigest }, session);
    expect(refusal(late), late.raw).toEqual({
      status: 409,
      code: 'cascade_confirmation_required',
    });
    expect(late.body.details.affected.citingPageIds).toEqual(['gate']);
    expect(await notebook.holding('pears')).toEqual(['orchard']);
  });

  it('is hidden also when only the history still holds it, and a repeated request changes nothing', async () => {
    // A-KNW-12, A-PRT-104
    const notebook = notebooks[name];
    const held = await notebook.publish({ kiln: 'The kiln burned sixty hours.' });
    const removed = await notebook.publish({ kiln: null });
    const { body, repeat } = await notebook.hide(removed, 'kiln');
    await notebook.publish({ barn: 'The barn came later.' });

    expect(ok(await repeat())).toEqual(body);
    expect(await notebook.holding('later')).toEqual(['barn']);
    const restored = await notebook.call(
      ...notebook.restoreOf(await notebook.revision(), held, 'kiln')
    );
    expectHidden(name, restored, 'kiln');
    expect(await notebook.holding('sixty')).toEqual([]);
    // A hidden page does not stop the removal of another one.
    await notebook.publish({ barn: null });
    expect(await notebook.holding('later')).toEqual([]);
  });

  it('leaves an open Proposal about it without its text, and only to be rejected', async () => {
    // A-KNW-12, A-KNW-6
    const notebook = notebooks[name];
    const base = await notebook.publish({ lantern: 'The lantern hangs low.' });
    const open = await notebook.propose(
      { lantern: 'The lantern hangs by the fieldfare.' },
      'Say where the fieldfare is'
    );
    const [operation, { decision: _, candidateRevision: __, ...named }] = notebook.decisionOn(
      open,
      'rejected'
    );
    const read = (page: { path?: string }) =>
      notebook.call(operation.replace(/decide$/, 'read'), { ...named, ...page });
    expect(ok(await read({})).paths).toEqual(['lantern.md']);
    expect(ok(await read({ path: 'lantern.md' })).after).toContain('fieldfare');

    await notebook.hide(base, 'lantern');
    for (const page of [{}, { path: 'lantern.md' }]) {
      const shown = await read(page);
      expect(refusal(shown), shown.raw).toEqual(CLOSED[name]);
      expect(shown.raw).not.toContain('fieldfare');
    }
    const waiting = await notebook.call('attention.list', {
      workspaceId: await workspaceOf(core, notebook.person),
    });
    expect(ok(waiting) && waiting.raw).not.toContain('fieldfare');

    expectHidden(name, await notebook.decide(open, 'accepted'), 'lantern');
    expect(await notebook.holding('fieldfare')).toEqual([]);
    ok(await notebook.decide(open, 'rejected'));
  });

  it('is not described by an open Proposal that changes the overview', async () => {
    // A-KNW-27
    const notebook = notebooks[name];
    const listed = '# Overview\n\n- [Weir](weir.md) - where the dipper nests';
    const base = await notebook.publish({ weir: 'The weir is closed.', index: listed });
    const open = await notebook.propose({ index: '# Overview\n\nNothing is listed.' });
    const [operation, { decision: _, candidateRevision: __, ...named }] = notebook.decisionOn(
      open,
      'rejected'
    );
    const read = () =>
      notebook.call(operation.replace(/decide$/, 'read'), { ...named, path: 'index.md' });
    expect(ok(await read()).before).toContain('dipper');

    await notebook.hide(base, 'weir');
    // The Proposal can still be read without the line, except in a Memory.
    const shown = await read();
    if (name === 'Memory') expect(refusal(shown), shown.raw).toEqual(CLOSED.Memory);
    else expect(ok(shown).after).toContain('Nothing is listed.');
    expect(shown.raw).not.toContain('dipper');

    // The next version is made without it too. A Memory has no next version of this Proposal.
    provider.requests.length = 0;
    const next = notebook.maintain(
      { index: '# Overview\n\nNothing is listed now.' },
      'Say it anew',
      open.proposalId
    );
    if (name === 'Memory') await expect(next).rejects.toThrow('memory_unavailable');
    else {
      const { outcome, proposalId } = await next;
      expect({ outcome, proposalId }).toEqual({
        outcome: 'review-required',
        proposalId: open.proposalId,
      });
      expect(provider.requests.length).toBeGreaterThan(0);
    }
    expect(JSON.stringify(provider.requests)).not.toContain('dipper');

    // That version also shows the overview that the first one started from.
    const last = await read();
    if (name === 'Memory') expect(refusal(last), last.raw).toEqual(CLOSED.Memory);
    else {
      const { versionNumber, after, previousBase } = ok(last);
      expect(versionNumber).toBe(open.versionNumber + 1);
      expect(after).toContain('Nothing is listed now.');
      expect(previousBase).toContain('# Overview');
    }
    expect(last.raw).not.toContain('dipper');
  });

  it('does not stop the work on a page that has a link to it', async () => {
    const notebook = notebooks[name];
    const base = await notebook.publish({
      cellar: 'The cellar is dry.',
      stairs: 'Twelve steps to the [cellar](cellar.md).',
    });
    await notebook.hide(base, 'cellar');

    await notebook.publish({ stairs: 'Thirteen steps to the [cellar](cellar.md).' });
    expect(await notebook.holding('thirteen')).toEqual(['stairs']);
  });
});

describe('a mask', () => {
  const MASKED = {
    'Workspace Knowledge': { operations: 'knowledge.notebook', where: () => inWorkspace() },
    'Server Knowledge': { operations: 'knowledge.server', where: () => ({}) },
  } as const;
  const inWorkspace = () => ({ workspaceId: team.workspaceId });

  it.each(['Workspace Knowledge', 'Server Knowledge'] as const)(
    'is taken back by an administrator, and the restored page of %s is what it was',
    async (name) => {
      // A-KNW-12
      const notebook = notebooks[name];
      const { operations, where } = MASKED[name];
      const { session } = team.administrator;
      const base = await notebook.publish({ loom: 'The loom weaves twill.' });
      await notebook.hide(base, 'loom');

      const listed = await core.call(`${operations}.masks`, where(), session);
      const mask = { pageId: 'loom', lastRevision: base, reason: 'It names a partner.' };
      expect(ok(listed).masks).toContainEqual(expect.objectContaining(mask));
      expect(listed.raw).not.toContain('twill');

      const taken = await core.call(
        `${operations}.unmask`,
        { ...where(), pageIds: ['loom'] },
        session
      );
      expect(ok(taken).lifted).toMatchObject([mask]);
      // It comes back only when somebody restores it.
      expect(await notebook.holding('twill')).toEqual([]);
      ok(await notebook.call(...notebook.restoreOf(await notebook.revision(), base, 'loom')));
      expect(await notebook.holding('twill')).toEqual(['loom']);
      expect(ok(await core.call(`${operations}.masks`, where(), session)).masks).not.toContainEqual(
        expect.objectContaining({ pageId: 'loom' })
      );
    }
  );

  it.each(['Workspace Knowledge', 'Server Knowledge'] as const)(
    'on %s is an act of an administrator in person',
    async (name) => {
      // A-KNW-6
      const notebook = notebooks[name];
      const { operations, where } = MASKED[name];
      const base = await notebook.publish({
        forge: 'The forge is cold.',
        anvil: 'The anvil is hidden.',
      });
      await notebook.hide(base, 'anvil');
      const { token } = await issueToken(core, team.administrator, team.administrator, {
        scope: 'server-admin',
        workspaceIds: [],
      });
      const [mask, input] = notebook.hidingOf(base, 'forge');
      for (const caller of [
        team.owner.session,
        team.member.session,
        { authorization: `Bearer ${token}` },
      ])
        for (const [operation, sent] of [
          [mask, input],
          [`${operations}.unmask`, { ...where(), pageIds: ['anvil'] }],
        ] as const) {
          const reply = await core.call(operation, { ...sent }, caller);
          expect(reply.status, `${operation}: ${reply.raw}`).toBe(403);
        }
      for (const { session } of [team.owner, team.member])
        expect((await core.call(`${operations}.masks`, where(), session)).status).toBe(403);
      expect(await notebook.holding('forge')).toEqual(['forge']);
      const { masks } = ok(
        await core.call(`${operations}.masks`, where(), team.administrator.session)
      );
      expect(masks).toContainEqual(expect.objectContaining({ pageId: 'anvil' }));
    }
  );

  it('lets a person change a page that has a link to the masked page', async () => {
    const notebook = openNotebook(() => core, team.workspaceId, team.owner);
    ok(await notebook.create('tower', notebook.text('tower', 'The tower leans.')));
    ok(await notebook.create('square', notebook.text('square', 'Under the [tower](tower.md).')));
    await notebooks['Workspace Knowledge'].hide(await notebook.revision(), 'tower');

    ok(await notebook.update('square', notebook.text('square', 'Below the [tower](tower.md).')));
    expect((await notebook.list()).find(({ id }) => id === 'square')!.content).toContain('Below');
  });

  it('lets an agent write from the Source of the masked page only through a Review', async () => {
    // A-KNW-12, A-KNW-6
    const notebook = openNotebook(() => core, team.workspaceId, team.owner);
    const source = await notebook.source(await notebook.thread('workspace'));
    ok(await notebook.create('well', notebook.text('well', 'The well is deep.', [source])));
    await notebooks['Workspace Knowledge'].hide(await notebook.revision(), 'well');

    const { token } = await issueToken(core, team.administrator, team.owner, { scope: 'user' });
    const agent = { ...team.owner, session: { authorization: `Bearer ${token}` } };
    const again = notebook.text('spring', 'The well has water.', [source]);
    const reply = await notebook.create('spring', again, agent);
    expect(refusal(reply), reply.raw).toEqual({ status: 409, code: 'review_required' });
    expect(await notebook.ids()).not.toContain('spring');
    // The person decides what is written from it.
    ok(await notebook.create('spring', again));
  });
});
