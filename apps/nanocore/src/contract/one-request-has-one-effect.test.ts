// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  openSession,
  partOfSetup,
  type Reply,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  admitConversations,
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { openNotebook } from '../test-support/notebook.js';
import { contentDigest, importFile } from '../test-support/workspace-content.js';

/** One accepted change: how it is requested, and how many times its content exists afterwards. */
interface Change {
  readonly name: string;
  /** Opens what the change needs, once. */
  readonly prepare?: () => Promise<void>;
  /** Sends the change; `text` is the content that the caller asks for. */
  readonly send: (requestId: string, text: string) => Promise<Reply>;
  readonly count: (text: string) => Promise<number>;
  /** The same text again with something else that the change depends on. */
  readonly sendOther?: (requestId: string, text: string) => Promise<Reply>;
}

let core: Core;

beforeEach(async () => {
  core = await runningCore(core);
});
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let conversationId: string;
let threadId: string;
let appId: string;
let notebook: ReturnType<typeof openNotebook>;
/** The Source that every Proposal of this file cites, and the revision that each request names. */
let cited: string;
const bases = new Map<string, string>();

/** Brings the edited page back to what it was in this revision. */
const restoreFrom = async (requestId: string, text: string, fromRevision: string) =>
  call(
    'knowledge.notebook.restore',
    { baseRevision: await baseOf(requestId), fromRevision, pageIds: [edited], summary: text },
    requestId
  );
const call = (operation: string, input: object, requestId?: string) =>
  core.call(operation, { workspaceId: team.workspaceId, ...input }, team.owner.session, requestId);
/** The same request names the same revision again, also when the notebook has another one by then. */
const baseOf = async (requestId: string): Promise<string> => {
  if (!bases.has(requestId)) bases.set(requestId, await notebook.revision());
  return bases.get(requestId)!;
};
/** The page that the edits and restores of this file change, and the revision each restore goes back to. */
const edited = 'page-edited-again';
const earlier = new Map<string, Promise<string>>();
const keepPage = async () => {
  if (!(await notebook.ids()).includes(edited))
    ok(await notebook.create(edited, notebook.text(edited, 'As written first')));
};
/** Changes the page once before a restore, so that the same restore always has the same way back. */
const revisionBefore = (requestId: string): Promise<string> => {
  const known = earlier.get(requestId);
  if (known) return known;
  const made = (async () => {
    const before = await notebook.revision();
    ok(await notebook.update(edited, notebook.text(edited, `Written before ${requestId}`)));
    await baseOf(requestId);
    return before;
  })();
  earlier.set(requestId, made);
  return made;
};
/** The page that a text of a case belongs to. */
const pageOf = (text: string) => `page-${contentDigest(text).slice(-12)}`;
/**
 * Asks for a Review of a page that holds this text. The answer also has a number of its own, which
 * names no record: what a repeated request must give again is the Proposal.
 */
const proposePage = async (
  requestId: string,
  text: string,
  { session } = team.owner
): Promise<Reply> => {
  const pageId = pageOf(text);
  const canonicalPageBytes = notebook.text(pageId, text, [cited]);
  const input = {
    workspaceId: team.workspaceId,
    baseRevision: await baseOf(requestId),
    knowledgePageId: pageId,
    canonicalPageBytes,
    contentDigest: contentDigest(canonicalPageBytes),
    sourceReferences: [cited],
    rationale: text,
    confidence: 0.9,
  };
  const reply = await core.call('knowledge.proposal.draft', input, session, requestId);
  delete reply.body?.operationId;
  return reply;
};
/** Counts how often a text occurs as one complete JSON string value of a reply. */
const occurrences = async (operation: string, input: object, text: string) => {
  const reply = await call(operation, input);
  ok(reply);
  return reply.raw.split(JSON.stringify(text)).length - 1;
};

const CHANGES: readonly Change[] = [
  {
    name: 'a shared Thread',
    send: (requestId, text) =>
      call('thread.create', { name: text, visibility: 'workspace' }, requestId),
    count: async (text) =>
      ok(await call('thread.list', {})).items.filter(({ name }: { name: string }) => name === text)
        .length,
  },
  {
    name: 'a message to the Assistant',
    prepare: async () => {
      if (conversationId) return;
      await admitConversations(core, provider, team.administrator);
      conversationId = ok(await call('thread.create', { name: 'Conversation' })).id;
    },
    send: (requestId, text) =>
      call(
        'conversation.submit',
        { threadId: conversationId, input: text, targetRef: 'internal-role:assistant' },
        requestId
      ),
    count: (text) => occurrences('thread.items', { threadId: conversationId }, text),
  },
  {
    name: 'a message about finished work',
    send: (requestId, text) => call('thread.message-append', { threadId, text }, requestId),
    count: (text) => occurrences('thread.items', { threadId }, text),
  },
  {
    name: 'a Light App record',
    send: (requestId, text) =>
      call(
        'kernel.records.create',
        { appId, collection: 'entries', schemaRevision: 1, data: { note: text } },
        requestId
      ),
    count: (text) =>
      occurrences('kernel.records.list', { appId, collection: 'entries', schemaRevision: 1 }, text),
  },
  {
    name: 'a Material',
    send: (requestId, text) =>
      call(
        'material.create',
        { title: text, kind: 'markdown', sensitivity: 'internal' },
        requestId
      ),
    count: (text) => occurrences('material.list', {}, text),
  },
  {
    name: 'a Knowledge source',
    send: (requestId, text) =>
      call(
        'knowledge.source.register',
        { kind: 'document', title: text, content: text },
        requestId
      ),
    count: (text) => occurrences('knowledge.source.list', {}, text),
  },
  {
    name: 'a page of the notebook',
    send: async (requestId, text) =>
      call(
        'knowledge.notebook.create',
        {
          baseRevision: await baseOf(requestId),
          path: `${pageOf(text)}.md`,
          summary: text,
          content: notebook.text(pageOf(text), text),
        },
        requestId
      ),
    count: async (text) => (await notebook.ids()).filter((id) => id === pageOf(text)).length,
  },
  {
    name: 'an edit of a notebook page',
    prepare: keepPage,
    send: async (requestId, text) =>
      call(
        'knowledge.notebook.update',
        {
          baseRevision: await baseOf(requestId),
          changes: [{ path: `${edited}.md`, content: notebook.text(edited, text) }],
          summary: text,
        },
        requestId
      ),
    count: (text) => occurrences('knowledge.notebook.history', {}, text),
  },
  {
    name: 'a restored notebook page',
    prepare: keepPage,
    send: async (requestId, text) => restoreFrom(requestId, text, await revisionBefore(requestId)),
    sendOther: async (requestId, text) => restoreFrom(requestId, text, await baseOf(requestId)),
    count: (text) => occurrences('knowledge.notebook.history', {}, text),
  },
  {
    name: 'a Proposal for the notebook',
    send: proposePage,
    count: (text) => occurrences('attention.list', {}, text),
  },
  {
    name: 'an imported file',
    send: (requestId, text) =>
      importFile(
        core,
        team.workspaceId,
        { title: text, bytes: text },
        team.owner.session,
        requestId
      ),
    count: (text) => occurrences('artifact.list', {}, text),
  },
  {
    name: 'a file inside a request',
    send: (requestId, text) =>
      call(
        'artifact.import-inline',
        {
          title: text,
          mediaType: 'text/plain',
          byteLength: Buffer.byteLength(text),
          contentDigest: contentDigest(text),
          contentBase64: Buffer.from(text).toString('base64'),
        },
        requestId
      ),
    count: (text) => occurrences('artifact.list', {}, text),
  },
  {
    name: 'a new Workspace',
    send: (requestId, text) =>
      core.call('workspace.create', { name: text }, team.owner.session, requestId),
    count: async (text) =>
      ok(await core.call('workspace.list', {}, team.owner.session)).items.filter(
        ({ workspace }: { workspace: { name: string } }) => workspace.name === text
      ).length,
  },
];

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider(() => ({ text: 'Noted.' }));
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await configureModelProvider(core, team.administrator.session, provider);
  threadId = ok(await call('thread.create', { name: 'Record', visibility: 'workspace' })).id;
  notebook = openNotebook(() => core, team.workspaceId, team.owner);
  cited = await notebook.source(threadId);
  appId = ok(
    await call('kernel.apps.create', {
      format: 'openkit.light-app',
      schemaVersion: 1,
      title: 'Log',
      purpose: 'Keep entries.',
      collections: [
        {
          name: 'entries',
          type: 'base',
          description: 'Entries.',
          fields: [{ name: 'note', type: 'text', required: true, description: 'Note.' }],
          indexes: [],
        },
      ],
    })
  ).appId;
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

describe('one request identity has one effect', () => {
  it.each(CHANGES)(
    'creates $name once when the same request arrives twice at the same time',
    async ({ name, prepare, send, count }) => {
      // A-FLT-60, A-PRT-107
      await prepare?.();
      const requestId = randomUUID();
      const text = `Concurrent ${name}`;
      const replies = await Promise.all([send(requestId, text), send(requestId, text)]);
      expect(await count(text)).toBe(1);
      // A second arrival may be told that the first is still running; it never reports another result.
      const accepted = replies.filter(({ status }) => status < 300);
      expect(accepted.length).toBeGreaterThan(0);
      for (const { body } of accepted) expect(body).toEqual(accepted[0]!.body);
      for (const { status } of replies.filter((reply) => !accepted.includes(reply)))
        expect(status).toBe(409);
      expect(ok(await send(requestId, text))).toEqual(accepted[0]!.body);
      expect(await count(text)).toBe(1);
    }
  );

  it.each(CHANGES)(
    'refuses a different content for $name under a used request identity',
    async ({ name, prepare, send, sendOther, count }) => {
      // A-FLT-60: the identity stays bound to the content that was accepted first.
      await prepare?.();
      const requestId = randomUUID();
      const accepted = ok(await send(requestId, `Original ${name}`));
      const reused = [await send(requestId, `Changed ${name}`)];
      if (sendOther) reused.push(await sendOther(requestId, `Original ${name}`));
      for (const { status, body, raw } of reused) {
        expect(status, raw).toBe(409);
        expect(body.code, raw).toBe('idempotency_key_conflict');
      }
      expect(await count(`Changed ${name}`)).toBe(0);
      expect(await count(`Original ${name}`)).toBe(1);
      expect(ok(await send(requestId, `Original ${name}`))).toEqual(accepted);
    }
  );

  it.each(CHANGES)(
    'answers a repeated request for $name with the original result after a crash',
    async ({ name, prepare, send, count }) => {
      // A-FLT-57, A-FLT-60
      await prepare?.();
      const requestId = randomUUID();
      const text = `Repeated ${name}`;
      const body = ok(await send(requestId, text));
      const inferences = provider.requests.length;
      await core.kill();
      core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
      expect(ok(await send(requestId, text))).toEqual(body);
      expect(await count(text)).toBe(1);
      expect(provider.requests).toHaveLength(inferences);
    }
  );
});

describe('two people who send the same request identity', () => {
  type Session = typeof team.owner.session;
  /** What belongs to one person alone until that person shares it. */
  const OWNED = [
    {
      name: 'a private Thread',
      send: (session: Session, requestId: string, name: string) =>
        core.call('thread.create', { workspaceId: team.workspaceId, name }, session, requestId),
      ids: async (session: Session): Promise<string[]> =>
        ok(await core.call('thread.list', { workspaceId: team.workspaceId }, session)).items.map(
          ({ id }: { id: string }) => id
        ),
    },
    {
      name: 'a new Workspace',
      send: (session: Session, requestId: string, name: string) =>
        core.call('workspace.create', { name }, session, requestId),
      ids: async (session: Session): Promise<string[]> =>
        ok(await core.call('workspace.list', {}, session)).items.map(
          ({ workspace }: { workspace: { id: string } }) => workspace.id
        ),
    },
  ];

  it.each(OWNED)('do not get $name of each other', async ({ name, send, ids }) => {
    // A-POL-26, A-POL-28
    const { owner, member } = team;
    const requestId = randomUUID();
    const text = `Same identity for ${name}`;
    const first = ok(await send(owner.session, requestId, text));
    const before = await ids(owner.session);
    expect(before).toContain(first.id);

    // The second person gets something of their own, or a refusal; never the result of the first.
    const second = await send(member.session, requestId, text);
    expect(second.raw).not.toContain(first.id);
    if (second.status < 300) expect(await ids(member.session)).toContain(second.body.id);
    else expect(second.status, second.raw).toBeLessThan(500);
    expect(await ids(member.session)).not.toContain(first.id);

    // Nothing changed for the first person, and the identity still names the first result.
    expect(ok(await send(owner.session, requestId, text))).toEqual(first);
    expect(await ids(owner.session)).toEqual(before);
  });

  it('get a Proposal each, about what each of them wrote', async () => {
    // A-PRT-102: the identity belongs to the person who used it.
    const { owner, member } = team;
    const requestId = randomUUID();
    const winter = 'The harbour freezes in January.';
    const cranes = 'The harbour has two cranes.';
    const first = ok(await proposePage(requestId, winter, owner));
    const second = ok(await proposePage(requestId, cranes, member));
    expect(second.proposal.id).not.toBe(first.proposal.id);
    for (const [{ proposal }, text] of [
      [first, winter],
      [second, cranes],
    ] as const) {
      const input = { proposalId: proposal.id, path: `${pageOf(text)}.md` };
      expect(ok(await notebook.call('knowledge.proposal.read', input)).after).toContain(text);
    }
    expect(ok(await proposePage(requestId, winter, owner))).toEqual(first);
  });
});

/** A receipt of a request lasts seven days. */
const DAYS = 8;

describe('a request that comes again after its receipt ended', () => {
  const sent = new Map<string, () => { requestId: string; text: string; body: unknown }>();
  const renames = { first: randomUUID(), later: randomUUID() };
  const rename = (name: string, requestId: string) => call('workspace.update', { name }, requestId);

  beforeAll(async () => {
    core = await runningCore(core);
    for (const { name, prepare, send } of CHANGES)
      sent.set(
        name,
        await partOfSetup(async () => {
          await prepare?.();
          const requestId = randomUUID();
          const text = `Late ${name}`;
          return { requestId, text, body: ok(await send(requestId, text)) };
        })
      );
    ok(await rename('First name', renames.first));
    ok(await rename('Later name', renames.later));
    await core.stop();
    core = await startCore({ dataRoot: core.dataRoot, mode: 'server', daysLater: DAYS });
    // The sessions of the people ended in the meantime.
    team = { ...team, owner: await openSession(core, 'owner') };
    notebook = openNotebook(() => core, team.workspaceId, team.owner);
  });

  it.each(CHANGES)('makes no second change for $name', async ({ name, send, count }) => {
    // A-PRT-104, A-PRT-106
    const { requestId, text, body } = sent.get(name)!();
    expect(await count(text)).toBe(1);
    const inferences = provider.requests.length;
    const reply = await send(requestId, text);
    // Core still knows the original result, or says that it cannot prove it.
    if (reply.status < 300) expect(reply.body).toEqual(body);
    else expect(reply.status, reply.raw).toBe(409);
    expect(await count(text)).toBe(1);
    expect(provider.requests).toHaveLength(inferences);
  });

  it('does not undo a later change of the same Workspace', async () => {
    // A-PRT-104, A-PRT-103
    // The same request again, and another change that uses its identity.
    for (const name of ['First name', 'Another name']) {
      const reply = await rename(name, renames.first);
      expect(reply.status, reply.raw).toBeLessThan(500);
      const { items } = ok(await core.call('workspace.list', {}, team.owner.session));
      const names = items.map(({ workspace }: { workspace: { name: string } }) => workspace.name);
      expect(names).toContain('Later name');
      expect(names).not.toContain(name);
    }
  });
});
