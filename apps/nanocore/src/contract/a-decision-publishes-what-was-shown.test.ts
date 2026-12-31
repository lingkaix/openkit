// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import {
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { openNotebook } from '../test-support/notebook.js';
import { openThreeNotebooks, THREE_NOTEBOOKS } from '../test-support/three-notebooks.js';
import { contentDigest } from '../test-support/workspace-content.js';

/*
 * A person decides about a change that the Knowledge Manager proposes. Other changes go on meanwhile.
 * The decision holds as long as the pages of the change are as the person saw them, and what is then
 * published is that change and nothing else. (A-KNW-26)
 */

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let notebooks: ReturnType<typeof openThreeNotebooks>;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  await configureModelProvider(core, team.administrator.session, provider);
  notebooks = openThreeNotebooks({ core: () => core, provider, team });
  // Memory is used from a private conversation of its person.
  const mine = { workspaceId: team.workspaceId, name: 'Mine' };
  ok(await core.call('thread.create', mine, team.owner.session));
});
beforeEach(async () => {
  core = await runningCore(core);
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

describe.each(THREE_NOTEBOOKS)('a Proposal for %s', (name) => {
  /** Puts these pages into the notebook, each with one word that no other text has. */
  const publish = async (changes: Readonly<Record<string, string | null>>) => {
    const notebook = notebooks[name];
    return ok(await notebook.decide(await notebook.propose(changes), 'accepted'));
  };

  /** The text of these pages in a Proposal, as they are now or as it changes them. */
  const textsOf = (
    seen: Parameters<(typeof notebooks)[typeof name]['decisionOn']>[0],
    side: 'before' | 'after',
    ids: readonly string[]
  ) => {
    const notebook = notebooks[name];
    const [operation, { decision: _, candidateRevision: __, ...named }] = notebook.decisionOn(
      seen,
      'rejected'
    );
    const read = operation.replace(/decide$/, 'read');
    return Promise.all(
      ids.map(async (id) => {
        const path = `${id}.md`;
        const preview = ok(await notebook.call(read, { ...named, path }));
        // It is this page, and no part of the text is left out.
        expect(preview).toMatchObject({ path, [side]: expect.any(String), nextOffset: null });
        return preview[side] as string;
      })
    );
  };

  it('is published as it was shown after other pages changed, with one decision', async () => {
    const notebook = notebooks[name];
    await publish({ ferry: 'Leaves at breakfast.' });
    const ferry = await notebook.propose({ ferry: 'Leaves at noon.', pier: 'Painted turquoise.' });
    const shown = await textsOf(ferry, 'after', ['ferry', 'pier']);
    expect(shown[0]).toContain('Leaves at noon.');
    expect(shown[1]).toContain('Painted turquoise.');
    // Another page is new, and one that the person did not see is changed.
    await publish({ tram: 'Painted yellow.' });
    await publish({ tram: 'Painted purple.', bus: 'Painted orange.' });

    ok(await notebook.decide(ferry, 'accepted'));
    const now = async () => {
      const words = ['noon', 'turquoise', 'purple', 'orange', 'breakfast', 'yellow'];
      return await Promise.all(words.map((word) => notebook.holding(word)));
    };
    const expected = [['ferry'], ['pier'], ['tram'], ['bus'], [], []];
    expect(await now()).toEqual(expected);
    await core.kill();
    core = await runningCore(core);
    expect(await now()).toEqual(expected);
    // The next Proposal shows what the pages hold now: every byte that the person had seen.
    const next = await notebook.propose({ ferry: 'Leaves at dusk.', pier: 'Painted black.' });
    expect(await textsOf(next, 'before', ['ferry', 'pier'])).toEqual(shown);
  });

  it('is published once when the same decision comes again, also after a crash', async () => {
    const notebook = notebooks[name];
    const seen = await notebook.propose({ bell: 'Cast in bronze.' });
    const requestId = randomUUID();
    const decide = (request?: string) => notebook.decide(seen, 'accepted', undefined, request);
    const first = ok(await decide(requestId));
    // Core ends before it can do anything after its answer.
    await core.kill();
    core = await runningCore(core);
    const published = await notebook.revision();
    expect(ok(await decide(requestId))).toEqual(first);
    // A person who decides again in another window changes nothing either.
    expect(await decide()).toMatchObject({ status: 409, body: { code: 'conflict' } });
    expect(await notebook.revision()).toBe(published);
    expect(await notebook.holding('bronze')).toEqual(['bell']);
  });

  it('is refused when one of its pages moved on, and changes nothing', async () => {
    const notebook = notebooks[name];
    await publish({ gate: 'Opens in spring.', wall: 'Built of granite.' });
    const seen = await notebook.propose({ gate: 'Opens in autumn.', wall: 'Built of marble.' });
    await publish({ gate: 'Opens in winter.' });
    expect(await notebook.decide(seen, 'accepted')).toMatchObject({
      status: 409,
      body: {
        code: 'conflict',
        details: { reason: 'changed_page_conflict', pageIds: ['gate'] },
      },
    });
    const words = ['winter', 'granite', 'autumn', 'marble'];
    const held = await Promise.all(words.map((word) => notebook.holding(word)));
    expect(held).toEqual([['gate'], ['wall'], [], []]);
    // It is not decided: the person can still say no to it.
    expect(await notebook.read(seen.proposalId)).toEqual(seen);
    ok(await notebook.decide(seen, 'rejected'));
  });

  it('is refused when a page that it links to is gone meanwhile', async () => {
    const notebook = notebooks[name];
    await publish({ dock: 'Smells of seaweed.' });
    const map = await notebook.propose({ map: 'Lantern beside [the dock](dock.md).' });
    await publish({ dock: null });
    expect(await notebook.decide(map, 'accepted')).toMatchObject({
      status: 409,
      body: {
        code: 'conflict',
        message: expect.stringContaining('notebook.unresolved_page_link'),
        details: { reason: 'head_check_failed' },
      },
    });
    expect(await notebook.holding('lantern')).toEqual([]);
    expect(await notebook.read(map.proposalId)).toEqual(map);
  });

  it('is published and answered also when it changes the overview of the notebook', async () => {
    // A-KNW-11
    const notebook = notebooks[name];
    const alone = await notebook.propose({ index: '# Overview\n\nThe harbour in short.' });
    const requestId = randomUUID();
    const first = await notebook.decide(alone, 'accepted', undefined, requestId);
    const isPublished = (await notebook.revision()) === alone.candidateRevision;
    expect({ status: first.status, isPublished }, first.raw).toEqual({
      status: 200,
      isPublished: true,
    });
    expect(ok(await notebook.decide(alone, 'accepted', undefined, requestId))).toEqual(first.body);

    const withPage = await notebook.propose({
      index: '# Overview\n\n- [Crane](crane.md) - lifts the boats',
      crane: 'Lifts nine tons.',
    });
    ok(await notebook.decide(withPage, 'accepted'));
    expect(await notebook.revision()).toBe(withPage.candidateRevision);
    expect(await notebook.holding('nine')).toEqual(['crane']);
  });

  it('can be put off, and is decided later as it was shown', async () => {
    const notebook = notebooks[name];
    const seen = await notebook.propose({ mast: 'Made of cedar.' });
    ok(await notebook.decide(seen, 'deferred'));
    expect(await notebook.holding('cedar')).toEqual([]);
    expect(await notebook.read(seen.proposalId)).toEqual(seen);

    // The list of open decisions is where a person finds a Proposal of the Workspace again.
    const inList = async () => {
      const { workspaceId, owner } = team;
      const { items } = ok(await core.call('attention.list', { workspaceId }, owner.session));
      return items
        .map(({ source }: { source: object }) => source)
        .find(
          (source: { knowledgeProposalId?: string }) =>
            source.knowledgeProposalId === seen.proposalId
        );
    };
    const isListed = name === 'Workspace Knowledge';
    if (isListed) expect(await inList()).toMatchObject({ status: 'deferred' });
    ok(await notebook.decide(seen, 'accepted'));
    expect(await notebook.holding('cedar')).toEqual(['mast']);
    if (isListed) expect(await inList()).toBeUndefined();
  });
});

it('is refused for everybody when the conversation that a Proposal cites is no longer open to the Workspace', async () => {
  // A-KNW-26: the member saw the Proposal while the conversation was still open.
  const { workspaceId, owner, member } = team;
  const notebook = openNotebook(() => core, workspaceId, owner);
  const target = await notebook.thread('workspace');
  const source = await notebook.source(target);
  const page = notebook.text('sluice', 'The sluice opens at dawn.', [source]);
  const drafted = await notebook.propose('sluice', page, [source]);
  const seen = await notebook.readProposal(drafted, member);
  await restrictThread(core, workspaceId, owner, { target, readers: [owner] });

  // The member cannot see it any more. The owner can, and cannot publish it.
  expect(await notebook.accept(seen, member)).toMatchObject({
    status: 404,
    body: { code: 'not_found' },
  });
  expect(await notebook.accept(seen, owner)).toMatchObject({
    status: 403,
    body: { code: 'workspace_access_denied' },
  });
  expect(await notebook.ids()).not.toContain('sluice');
});

it('shows of its earlier version no text from a conversation that is closed to the reader', async () => {
  const { workspaceId, owner, member } = team;
  const notebook = openNotebook(() => core, workspaceId, owner);
  const target = await notebook.thread('workspace');
  const closing = await notebook.source(target);
  const open = await notebook.source(await notebook.thread('workspace'));
  const text = (body: string, source: string) => notebook.text('lock', body, [source]);
  const draft = async (body: string, proposalId?: string) => {
    const content = text(body, open);
    return await notebook.call('knowledge.proposal.draft', {
      ...{ proposalId, baseRevision: await notebook.revision(), knowledgePageId: 'lock' },
      ...{ canonicalPageBytes: content, contentDigest: contentDigest(content) },
      ...{ sourceReferences: [open], rationale: 'Say when it opens', confidence: 0.9 },
    });
  };
  ok(await notebook.create('lock', text('The lock opens at dawn.', closing)));
  const { proposalId } = await notebook.readProposal(await draft('The lock opens at ten.'));
  ok(await notebook.update('lock', text('The lock opens at eleven.', open)));
  ok(await draft('The lock opens at twelve.', proposalId));
  const read = (person: Person) =>
    notebook.call('knowledge.proposal.read', { proposalId, path: 'lock.md' }, person);
  expect(ok(await read(member)).previousBase).toContain('dawn');

  await restrictThread(core, workspaceId, owner, { target, readers: [owner] });
  const later = await read(member);
  expect(later.raw).not.toContain('dawn');
  expect(ok(later).after).toContain('twelve');
});
