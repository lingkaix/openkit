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
import {
  admitConversations,
  type ModelProvider,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import { importFile, page } from '../test-support/workspace-content.js';

/** One accepted change: how it is requested, and how many times its content exists afterwards. */
interface Change {
  readonly name: string;
  /** Sends the change; `text` is the content that the caller asks for. */
  readonly send: (requestId: string, text: string) => Promise<Reply>;
  readonly count: (text: string) => Promise<number>;
}

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let conversationId: string;
let appId: string;

const call = (operation: string, input: object, requestId?: string) =>
  core.call(operation, { workspaceId: team.workspaceId, ...input }, team.owner.session, requestId);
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
    send: (requestId, text) =>
      call(
        'conversation.submit',
        { threadId: conversationId, input: text, targetRef: 'internal-role:assistant' },
        requestId
      ),
    count: (text) => occurrences('thread.items', { threadId: conversationId }, text),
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
  await useModelProvider(team.dataRoot, provider);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await admitConversations(core, provider, team.administrator);
  conversationId = ok(await call('thread.create', { name: 'Conversation' })).id;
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
}, 120_000);

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

describe('one request identity has one effect', () => {
  it.each(CHANGES)(
    'creates $name once when the same request arrives twice at the same time',
    async ({ name, send, count }) => {
      // A-FLT-60, A-PRT-107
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
    async ({ name, send, count }) => {
      // A-FLT-60: the identity stays bound to the content that was accepted first.
      const requestId = randomUUID();
      const accepted = ok(await send(requestId, `Original ${name}`));
      const reused = await send(requestId, `Changed ${name}`);
      expect(reused.status, reused.raw).toBe(409);
      expect(await count(`Changed ${name}`)).toBe(0);
      expect(ok(await send(requestId, `Original ${name}`))).toEqual(accepted);
    }
  );

  it('answers a repeated request with the original result after a crash', async () => {
    // A-FLT-57, A-FLT-60
    const sent = [];
    for (const change of CHANGES) {
      const requestId = randomUUID();
      const text = `Repeated ${change.name}`;
      sent.push({ change, requestId, text, body: ok(await change.send(requestId, text)) });
    }
    const inferences = provider.requests.length;
    await core.kill();
    core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
    for (const { change, requestId, text, body } of sent) {
      expect(ok(await change.send(requestId, text)), change.name).toEqual(body);
      expect(await change.count(text), change.name).toBe(1);
    }
    expect(provider.requests).toHaveLength(inferences);
  }, 60_000);

  it('applies one of two concurrent edits of the same Knowledge revision and reports the other as stale', async () => {
    // A-FLT-58: a losing edit changes nothing.
    const owner = { kind: 'workspace', workspaceId: team.workspaceId } as const;
    const { notebookRevision } = ok(await call('knowledge.notebook.list', {}));
    const replies = await Promise.all(
      ['first', 'second'].map((id) =>
        call('knowledge.notebook.create', {
          baseRevision: notebookRevision,
          path: `${id}.md`,
          summary: `Add ${id}`,
          content: page(`Page ${id}`, `Text ${id}`, owner),
        })
      )
    );
    expect(replies.map(({ status }) => status).sort()).toEqual([200, 409]);
    const { pages } = ok(await call('knowledge.notebook.list', {}));
    const winner = replies[0]!.status === 200 ? 'first' : 'second';
    expect(pages.map(({ id }: { id: string }) => id)).toEqual([winner]);
  });
});
