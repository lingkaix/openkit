// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { OPERATION_REGISTRY } from '@openkit/app-api-schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  disposeCores,
  ok,
  type Reply,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  admitConversations,
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { PUBLISHED_OPERATIONS, publishedInput } from '../test-support/operation-inputs.js';

/** The shared operation catalog declares which published operations only read. */
const CATALOG = OPERATION_REGISTRY as unknown as Readonly<
  Record<string, { readonly mutating: boolean }>
>;

const NAME = 'Private plan pangolin';
const QUESTION = 'Private question quokka';
const ANSWER = 'Private answer axolotl';

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let privateThread: { readonly threadId: string; readonly turnId: string; readonly itemId: string };

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await configureModelProvider(core, team.administrator.session, provider);
  await admitConversations(core, provider, team.administrator);
  const { workspaceId, owner } = team;
  const thread = ok(await core.call('thread.create', { workspaceId, name: NAME }, owner.session));
  provider.answer = () => ({ text: ANSWER });
  const { turn } = ok(
    await core.call(
      'conversation.submit',
      { workspaceId, threadId: thread.id, input: QUESTION, targetRef: 'internal-role:assistant' },
      owner.session
    )
  );
  expect(turn.status).toBe('completed');
  privateThread = { threadId: thread.id, turnId: turn.id, itemId: turn.items.at(-1).id };
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** Calls every published operation that only reads, with the exact identities of the private Thread. */
async function look(caller: Caller): Promise<Map<string, Reply>> {
  const { workspaceId } = team;
  const { threadId, turnId, itemId } = privateThread;
  const fixed = {
    workspaceId,
    threadId,
    turnId,
    itemId,
    originThreadId: threadId,
    query: 'Private',
    limit: 10,
    view: 'items',
  };
  const replies = new Map<string, Reply>();
  for (const operation of PUBLISHED_OPERATIONS)
    if (!operation.query.length && CATALOG[operation.id]?.mutating === false)
      replies.set(
        operation.id,
        await core.call(operation.id, publishedInput(operation, fixed), caller)
      );
  replies.set(
    'event stream',
    await core.request(
      `/api/workspaces/${workspaceId}/threads/${threadId}/events?turnId=${turnId}&since=0`,
      { method: 'GET' },
      caller
    )
  );
  return replies;
}

/** Names the operations whose reply shows the name or the text of the private Thread. */
function disclosing(replies: ReadonlyMap<string, Reply>): string[] {
  return [...replies]
    .filter(([, { raw }]) => [NAME, QUESTION, ANSWER].some((text) => raw.includes(text)))
    .map(([operation]) => operation)
    .sort();
}

it('refuses a rename with an undeclared visibility change and leaves the shared Thread intact', async () => {
  const { workspaceId, owner, member } = team;
  const original = { name: 'Shared plan', visibility: 'workspace' };
  const thread = ok(await core.call('thread.create', { workspaceId, ...original }, owner.session));
  const target = { workspaceId, threadId: thread.id };
  const update = await core.call(
    'thread.update',
    { ...target, name: 'Private plan', visibility: 'private' },
    owner.session
  );
  expect(update).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
  expect(ok(await core.call('thread.read', target, member.session))).toMatchObject(original);
});

describe('a private Thread in a shared Workspace', () => {
  it('shows its name and text to its owner, and to no other member through any read', async () => {
    // A-POL-52, A-POL-54, A-STO-8
    const seenByOwner = disclosing(await look(team.owner.session));
    // The same calls find the Thread for the person who may read it.
    for (const operation of [
      'app.search',
      'conversation.navigation',
      'thread.dashboard',
      'thread.items',
      'thread.list',
      'thread.read',
      'thread.timeline',
      'turn.read',
    ])
      expect(seenByOwner, operation).toContain(operation);

    const replies = await look(team.member.session);
    expect(disclosing(replies)).toEqual([]);
    for (const operation of ['thread.read', 'thread.items', 'turn.read', 'event stream'])
      expect([403, 404], operation).toContain(replies.get(operation)?.status);
  });

  it('refuses every contribution of another member', async () => {
    // A-POL-52: placement in the Workspace grants nothing on the Thread.
    const { workspaceId, member, owner } = team;
    const { threadId, turnId } = privateThread;
    const requests = provider.requests.length;
    const before = ok(await core.call('thread.items', { workspaceId, threadId }, owner.session));
    for (const [operation, input] of [
      ['conversation.submit', { input: 'Intrusion', targetRef: 'internal-role:assistant' }],
      ['thread.update', { name: 'Intrusion' }],
      ['thread.archive', {}],
      ['task.start', { input: 'Intrusion' }],
      ['turn.start', { input: 'Intrusion' }],
      ['turn.interrupt', { turnId }],
    ] as const) {
      const reply = await core.call(operation, { workspaceId, threadId, ...input }, member.session);
      expect([403, 404], `${operation}: ${reply.raw}`).toContain(reply.status);
    }
    expect(ok(await core.call('thread.items', { workspaceId, threadId }, owner.session))).toEqual(
      before
    );
    expect(
      ok(await core.call('thread.read', { workspaceId, threadId }, owner.session))
    ).toMatchObject({ name: NAME, status: 'active' });
    expect(provider.requests).toHaveLength(requests);
  });

  it('takes an Artifact only from its own person', async () => {
    // A-POL-52, A-POL-74: an administrator reads the Thread, and presents nothing there.
    const { workspaceId, administrator, owner } = team;
    const { threadId } = privateThread;
    const bytes = Buffer.from('Notes');
    const { artifactId } = ok(
      await core.call(
        'artifact.import-inline',
        {
          workspaceId,
          title: 'Notes',
          mediaType: 'text/plain',
          byteLength: bytes.byteLength,
          contentDigest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
          contentBase64: bytes.toString('base64'),
        },
        owner.session
      )
    );
    const present = [
      ['artifact.introduce', {}],
      [
        'artifact.version-commit',
        { title: 'Notes', summary: null, content: { format: 'text', body: 'More notes' } },
      ],
    ] as const;
    const call = (index: 0 | 1, caller: Caller) => {
      const [operation, input] = present[index];
      const fixed = { workspaceId, threadId, artifactId, expectedArtifactVersion: 1 };
      return core.call(operation, { ...fixed, ...input }, caller);
    };
    const items = async () =>
      ok(await core.call('thread.items', { workspaceId, threadId }, owner.session)).items;
    const before = await items();
    for (const index of [0, 1] as const)
      expect.soft((await call(index, administrator.session)).status).toBe(404);
    expect(await items()).toEqual(before);
    for (const index of [0, 1] as const)
      expect((await call(index, owner.session)).status).toBe(201);
    expect(await items()).toHaveLength(before.length + 2);
  });

  it('is readable for a current administrator, who does not become a member', async () => {
    // A-POL-74, A-POL-76
    const { workspaceId, administrator, owner } = team;
    const { threadId } = privateThread;
    const reply = await core.call('thread.items', { workspaceId, threadId }, administrator.session);
    expect(reply.status).toBe(200);
    expect(reply.raw).toContain(ANSWER);
    const { items } = ok(await core.call('workspace.member-list', { workspaceId }, owner.session));
    expect(items.map((item: { userId: string }) => item.userId)).not.toContain(
      administrator.userId
    );
  });

  it('gets no answer of the Assistant for an administrator, who may read it', async () => {
    // A-POL-75: this server lets the Assistant answer a private Thread for its owner only.
    const { workspaceId, administrator, owner } = team;
    const { threadId } = privateThread;
    const place = { workspaceId, threadId };
    const before = ok(await core.call('thread.items', place, owner.session));
    const requests = provider.requests.length;
    const ask = { ...place, input: 'Go on', targetRef: 'internal-role:assistant' };
    const refused = await core.call('conversation.submit', ask, administrator.session);
    expect(refused.status, refused.raw).toBe(403);
    expect(refused.body.code).toBe('context_permission_denied');
    expect(provider.requests).toHaveLength(requests);
    expect(ok(await core.call('thread.items', place, owner.session))).toEqual(before);
  });
});
