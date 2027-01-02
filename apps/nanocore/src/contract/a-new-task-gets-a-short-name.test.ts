// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  ok,
  readStandingConfig,
  startCore,
} from '../test-support/core-process.js';
import { dispatchFor, openGoal, patient, whenIdle } from '../test-support/goal-work.js';
import {
  type ModelProvider,
  type ModelReply,
  type ModelRequest,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  eventually,
  openWorkers,
  seedWorkers,
  type WorkerSeed,
} from '../test-support/outside-host.js';

/*
 * An administrator can choose a model that names the Threads of Tasks and Goals
 * (`titleLogicalModelId` of the Gateway). Without it, such a Thread keeps the first words of its text.
 */

let provider: ModelProvider;
let seed: WorkerSeed;
/** What the title model answers. */
let title: (words: string) => ModelReply | Promise<ModelReply>;

/** The words that a request wants a title for, or null for every other request of a model. */
function titleWords({ body }: ModelRequest): string | null {
  if (!JSON.stringify(body?.messages?.[0] ?? '').includes('into a short, natural title'))
    return null;
  const { content } = body.messages.at(-1);
  const text =
    typeof content === 'string'
      ? content
      : content.map(({ text: part }: { text: string }) => part).join('');
  return text.replace(/^User: /, '').replace(/\nTitle:$/, '');
}
const asked = () => provider.requests.flatMap((request) => titleWords(request) ?? []);

const GATEWAY_KEY = {
  scopeKind: 'server' as const,
  ownerId: 'server',
  kind: 'gateway',
  instanceId: 'default',
};

async function setTitleModel(core: Core, titleLogicalModelId?: string): Promise<void> {
  const current = await readStandingConfig(core, seed.team.administrator.session, GATEWAY_KEY);
  if (!current.currentRevisionId || !current.document) {
    throw new Error('Expected selected Server Gateway configuration.');
  }
  const { titleLogicalModelId: _previous, ...withoutTitleModel } = current.document;
  const nextDocument =
    titleLogicalModelId === undefined
      ? withoutTitleModel
      : { ...withoutTitleModel, titleLogicalModelId };
  await applyStandingConfig(
    core,
    seed.team.administrator.session,
    GATEWAY_KEY,
    nextDocument,
    current,
    titleLogicalModelId === undefined
      ? 'Clear gateway titleLogicalModelId for short-name fallback test.'
      : `Set gateway titleLogicalModelId to ${titleLogicalModelId} for short-name test.`
  );
}

beforeAll(async () => {
  provider = await startModelProvider((request) => {
    const words = titleWords(request);
    return words === null ? { text: 'Understood.' } : title(words);
  });
  seed = await seedWorkers(provider);
  const { dataRoot, administrator } = seed.team;
  await arrangeConversationPolicy(dataRoot, administrator.userId);
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  try {
    await setTitleModel(core, 'core');
  } finally {
    await core.stop();
  }
}, 300_000);
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** A person who gives Tasks from a conversation. */
async function person(core: Core) {
  const { workspaceId, owner } = seed.team;
  const call = async (operation: string, input: object = {}, requestId: string = randomUUID()) =>
    ok(await core.call(operation, { workspaceId, ...input }, owner.session, requestId));
  const { id: threadId } = await call('thread.create', { name: 'Talk', visibility: 'workspace' });
  const give = async (input: string, requestId?: string) => {
    const { turn, receivingThreadId } = await call(
      'conversation.submit',
      { threadId, targetRef: 'new-task-worker', input },
      requestId
    );
    return { workspaceId, threadId: receivingThreadId as string, turnId: turn.id as string };
  };
  const nameOf = async (id: string) =>
    (await call('thread.list')).items.find((thread: { id: string }) => thread.id === id)?.name;
  return { call, give, nameOf };
}

describe('the Thread of new work', () => {
  it('gets the title of the model, once, and shows the use of the model', async () => {
    title = () => ({ text: '"Repair the Linux build."' });
    const { core, host } = await openWorkers(seed);
    const { call, give, nameOf } = await person(core);
    const before = asked().length;
    const requestId = randomUUID();
    const words = 'Fix the build for me please.\nIt fails on Linux.';
    const task = await give(words, requestId);
    await expect.poll(() => nameOf(task.threadId), patient).toBe('Repair the Linux build');
    await give(words, requestId);
    await endOfTask(core, host, task, seed.team.owner);
    expect(asked().slice(before)).toEqual([words]);
    const { capabilityCalls } = await call('usage.read');
    expect(
      capabilityCalls.filter(
        ({ operation }: { operation: string }) => operation === 'llm.title_generation'
      )
    ).toMatchObject([{ threadId: task.threadId, status: 'succeeded' }]);
  }, 180_000);

  it('keeps the name that a person gave while the model thought', async () => {
    let answer = (_: ModelReply) => {};
    title = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    const { core, host } = await openWorkers(seed);
    const { call, give, nameOf } = await person(core);
    const before = asked().length;
    const task = await give('Fix the build.');
    await expect.poll(() => asked().length, patient).toBe(before + 1);
    await call('thread.update', { threadId: task.threadId, name: 'Mine' });
    answer({ text: 'Repair the Build' });
    const isOver = async () =>
      (await call('usage.read')).capabilityCalls.some(
        ({ operation, status }: { operation: string; status: string }) =>
          operation === 'llm.title_generation' && status === 'succeeded'
      ) || undefined;
    await eventually('the end of the title call', isOver, host);
    await endOfTask(core, host, task, seed.team.owner);
    expect(await nameOf(task.threadId)).toBe('Mine');
  }, 180_000);

  it.each([
    ['the model fails', () => ({ status: 400, message: 'No.' }), true],
    ['the model says nothing that can be a name', () => ({ text: 'a'.repeat(81) }), true],
    ['no model is chosen', () => ({ text: 'Never' }), false],
  ] as const)(
    'keeps its first words when %s, and the work goes on',
    async (_, reply, chosen) => {
      title = reply;
      const { core, host } = await openWorkers(seed);
      if (!chosen) await setTitleModel(core);
      const { give, nameOf } = await person(core);
      const before = asked().length;
      const task = await give('Fix the build.\nIt fails on Linux.');
      expect(await endOfTask(core, host, task, seed.team.owner)).toMatchObject({
        status: 'completed',
      });
      if (chosen) await expect.poll(() => asked().length, patient).toBeGreaterThan(before);
      expect(asked().length > before).toBe(chosen);
      expect(await nameOf(task.threadId)).toBe('Fix the build.');
    },
    180_000
  );

  it('is named also when it belongs to a Goal, and for each Task of that Goal', async () => {
    const names: Record<string, string> = {
      'Write one file': 'One Finished File',
      'Write the guide.': 'The Guide',
      'Check the examples.': 'The Examples',
    };
    title = (words) => ({ text: names[words] ?? 'Unexpected' });
    const goal = await openGoal(seed, provider, (view) => {
      const { cards, tasks } = view.record;
      if (!view.results.length && tasks.length < cards.length) {
        const card = cards.find(
          ({ cardId }: { cardId: string }) =>
            !tasks.some((task: { cardId: string }) => task.cardId === cardId)
        );
        if (card) {
          return dispatchFor(view.record, card.description, {
            cardId: card.cardId,
            cardRevision: card.revision,
          });
        }
      }
      return { text: 'Given.' };
    });
    await goal.host.disconnect();
    goal.host.capacity = 2;
    await goal.host.connect();
    await goal.selectCard('Write the guide.');
    const first = await goal.worker();
    await whenIdle(() =>
      goal.call('goal.card.create', {
        ...goal.address,
        description: 'Check the examples.',
        disposition: 'selected',
      })
    );
    const second = await goal.worker([first]);
    const nameOf = async (id: string) =>
      ok(await goal.call('thread.list')).items.find((thread: { id: string }) => thread.id === id)
        ?.name;
    await expect.poll(() => nameOf(goal.address.threadId), patient).toBe('One Finished File');
    await expect.poll(() => nameOf(first.lineage.threadId), patient).toBe('The Guide');
    await expect.poll(() => nameOf(second.lineage.threadId), patient).toBe('The Examples');
  }, 180_000);
});
