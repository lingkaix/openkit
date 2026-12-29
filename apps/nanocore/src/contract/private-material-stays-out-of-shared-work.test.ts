// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import {
  admitConversations,
  configureModelProvider,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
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
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await configureModelProvider(core, team.administrator.session, provider);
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

  it('has the same readers wherever its Artifact is shown', async () => {
    // A-POL-52, A-POL-53
    const { administrator } = team;
    const mine = (operation: string, input: object) =>
      core.call(operation, input as Readonly<Record<string, unknown>>, administrator.session);
    const { items: workspaces } = ok(await mine('workspace.list', {}));
    const workspaceId = workspaces.find(
      ({ ownerUserId }: { ownerUserId: string }) => ownerUserId === administrator.userId
    ).workspace.id;
    // The administration conversation is private, and the change that it prepared is an Artifact there.
    const [{ id: artifactId, version }] = ok(await mine('artifact.list', { workspaceId })).items;
    const thread = async (visibility: string) =>
      ok(await mine('thread.create', { workspaceId, name: 'Place', visibility })).id;
    const commit = (threadId: string) =>
      mine('artifact.version-commit', {
        workspaceId,
        threadId,
        artifactId,
        expectedArtifactVersion: version,
        title: `Plan ${NAME}`,
        summary: WORDS,
        content: { format: 'text', body: MEMORY },
      });

    const shared = await thread('workspace');
    expect(await commit(shared)).toMatchObject({
      status: 409,
      body: { code: 'private_artifact' },
    });
    expect(ok(await mine('thread.items', { workspaceId, threadId: shared })).items).toEqual([]);
    const versions = ok(await mine('artifact.version-list', { workspaceId, artifactId })).items;
    expect(versions).toHaveLength(version);

    // Only that person reads this Thread, so the version may stand there.
    expect((await commit(await thread('private'))).status).toBe(201);
  });
});
