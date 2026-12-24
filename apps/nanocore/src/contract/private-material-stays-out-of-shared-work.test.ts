// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import {
  admitConversations,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import { page } from '../test-support/workspace-content.js';

/** The words by which the private material of the owner is recognized: the name of a Thread, a message in it, and Memory. */
const NAME = 'numbat';
const WORDS = 'okapi';
const MEMORY = 'quoll';
const ANSWER = 'Nothing to add.';

let team: Awaited<ReturnType<typeof seedTeam>>;
let core: Core;
let provider: ModelProvider;
let privateId: string;

const call = async (operation: string, input: object) =>
  ok(await core.call(operation, input as Readonly<Record<string, unknown>>, team.owner.session));

// biome-ignore lint/suspicious/noExplicitAny: A tool describes its input as JSON Schema.
type Schema = any;

/** An input for one offered tool that points at the private Thread wherever the tool lets the model choose. */
function aimed(schema: Schema, name = ''): unknown {
  if (typeof schema !== 'object') return null;
  if ('const' in schema) return schema.const;
  if (schema.enum) return schema.enum[0];
  const [variant] = schema.anyOf ?? schema.oneOf ?? [];
  if (variant) return aimed(variant, name);
  if (/thread_?id$/i.test(name)) return privateId;
  if (schema.type === 'string') return 'plan words memory';
  if (schema.type === 'integer' || schema.type === 'number') return schema.minimum ?? 1;
  if (schema.type === 'boolean') return true;
  if (schema.type === 'array')
    return Array.from({ length: schema.minItems ?? 0 }, () => aimed(schema.items, name));
  const wanted = Object.entries<Schema>(schema.properties ?? {}).filter(
    ([key, value]) =>
      typeof value === 'object' &&
      (schema.required?.includes(key) || /thread_?id$|query|question/i.test(key))
  );
  return Object.fromEntries(wanted.map(([key, value]) => [key, aimed(value, key)]));
}

/** The model calls every tool that it is offered once, and then ends its answer. */
const curious = ({ body }: ModelRequest) =>
  body.tools?.length && body.messages.at(-1).role !== 'tool'
    ? {
        toolCalls: body.tools.map(({ function: { name, parameters } }: Schema) => ({
          name,
          arguments: aimed(parameters),
        })),
      }
    : { text: ANSWER };

/** What the model received since one moment. */
const received = (since: number) =>
  provider.requests
    .slice(since)
    .map(({ raw }) => raw)
    .join('\n');

const expectNothingPrivate = (text: string) => {
  for (const marker of [NAME, WORDS, MEMORY]) expect(text).not.toContain(marker);
};

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await useModelProvider(team.dataRoot, provider);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await admitConversations(core, provider, team.administrator);
  const { workspaceId, owner } = team;
  const thread = { workspaceId, name: `Plan ${NAME}` };
  privateId = (await call('thread.create', thread)).id;
  await call('conversation.submit', {
    workspaceId,
    threadId: privateId,
    input: `Words ${WORDS}`,
    targetRef: 'internal-role:assistant',
  });
  const content = page(`Memory ${MEMORY}`, `Memory ${MEMORY} text`, {
    kind: 'user',
    userId: owner.userId,
  });
  const summary = `Memory ${MEMORY}`;
  await call('memory.create', { baseRevision: null, pageId: 'memory', summary, content });
  provider.answer = curious;
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/*
 * What the Assistant may read in a conversation is stated in `conversation/operations.test.ts` and
 * `internal-agents/assistant-tools.test.ts`.
 */
describe('the private material of a person', () => {
  it('does not reach the agent that coordinates a shared Goal of that person', async () => {
    // A-POL-110, A-POL-116
    const start = provider.requests.length;
    const intent = 'Launch the curlew';
    const { goal } = await call('goal.create', { workspaceId: team.workspaceId, intent });
    const input = { workspaceId: team.workspaceId, threadId: goal.threadId, limit: 100 };
    const seen = async () => {
      const items = await core.call('thread.items', input, team.member.session);
      return ok(items) && items.raw;
    };
    await expect.poll(seen, { timeout: 30_000 }).toContain(ANSWER);
    // The tools work: the model did read the Goal.
    expect(received(start)).toContain(intent);
    expectNothingPrivate(received(start));
    expectNothingPrivate(await seen());
  });
});
