// openkit-test-platform: posix
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import {
  lastToolResult,
  type ModelProvider,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import { workspaceGenerationPath } from './fs-layout.js';

/*
 * A-POL-59: a Turn names what it was given of Knowledge. A Turn from before an update names nothing,
 * so nobody can check its answer: no later run gets it, and the conversation goes on. A Turn that has
 * to name it and does not is damaged, and that is never taken for an old one.
 */

const QUESTION = 'Where is the violet lantern?';
const ANSWER = 'The place is violet-lantern-51.';

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let workspaceId: string;
let threadId: string;

const start = () => startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await useModelProvider(team.dataRoot, provider);
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await start();
});

beforeEach(async () => {
  workspaceId = ok(await core.call('workspace.create', { name: 'Old' }, team.owner.session)).id;
  threadId = ok(await call('thread.create', { name: 'Talk', visibility: 'private' })).id;
  ok((await say(QUESTION, ANSWER)).response);
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const call = (operation: string, input: object) =>
  core.call(operation, { workspaceId, ...input }, team.owner.session);

/** Says something to the Assistant, whose model first reads the history with these inputs. */
async function say(input: string, reply: string, reads: readonly object[] = []) {
  const seen: string[] = [];
  const results: unknown[] = [];
  provider.answer = (request) => {
    seen.push(request.raw);
    const result = lastToolResult(request);
    if (result !== undefined) results.push(result);
    const next = reads[results.length];
    return next
      ? { toolCalls: [{ name: 'thread_history_read', arguments: { ...next, limit: 20 } }] }
      : { text: reply };
  };
  const target = { threadId, targetRef: 'internal-role:assistant' };
  const response = await call('conversation.submit', { ...target, input });
  return { response, results, seen: seen.join('\n') };
}

// biome-ignore lint/suspicious/noExplicitAny: Items are read by their documented members.
const items = async (): Promise<any[]> => ok(await call('thread.items', { threadId })).items;

/** Takes these members out of the stored Turns while Core is stopped. */
async function without(...members: ('knowledgeTraces' | 'requiredFeatures')[]) {
  await core.stop();
  const place = join(team.dataRoot, 'workspaces', workspaceId);
  const workspace = new Database(workspaceGenerationPath(place, workspaceId, 1));
  for (const member of members)
    workspace
      .prepare('UPDATE control_turns SET record_json = json_remove(record_json, ?)')
      .run(`$.${member}`);
  workspace.close();
  core = await start();
}

it('starts the conversation again once, and says why', async () => {
  const [first, last] = await items();
  await without('knowledgeTraces', 'requiredFeatures');
  const range = { threadId, firstItemId: first.id, lastItemId: last.id };
  const next = await say('Repeat it.', 'I have to look again.', [{ query: 'violet' }, { range }]);
  ok(next.response);
  expect(next.seen).toContain(QUESTION);
  expect(next.seen).not.toContain(ANSWER);
  const asked = { items: [{ text: QUESTION }] };
  expect(next.results).toMatchObject([asked, asked]);

  const later = await say('And now?', 'Still nothing.');
  ok(later.response);
  expect(later.seen).toContain(QUESTION);
  expect(later.seen).toContain('I have to look again.');
  expect(later.seen).not.toContain(ANSWER);

  const shown = await items();
  expect(shown.filter(({ text }) => text === ANSWER)).toHaveLength(1);
  expect(shown.filter(({ type }) => type === 'status')).toMatchObject([
    {
      level: 'info',
      title: 'Earlier answers are not used any more',
      summary: expect.stringMatching(/from before an update.*their sources cannot be checked/),
    },
  ]);
});

it('refuses the run when a Turn lost what it has to name', async () => {
  await without('knowledgeTraces');
  const next = await say('Repeat it.', 'As I said.');
  expect(next.response).toMatchObject({ status: 409, body: { code: 'recovery_required' } });
  expect(next.seen).toBe('');
});
