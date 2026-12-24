// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  disposeCores,
  ok,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  lastToolResult,
  type ModelProvider,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import { workspaceGenerationPath } from './fs-layout.js';

/*
 * A-POL-59: a Turn names what it was given of Knowledge. A Turn from before an update names nothing,
 * and its conversation simply goes on. A Turn that has to name it and lost the list is never taken for
 * one that was given nothing: later runs are told, and a backup names what is lost.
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
  core = await runningCore(core);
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

it('goes on as before with a Turn from before the list', async () => {
  const [first, last] = await items();
  await without('knowledgeTraces', 'requiredFeatures');
  const range = { threadId, firstItemId: first.id, lastItemId: last.id };
  const next = await say('Repeat it.', 'As I said.', [{ query: 'violet' }, { range }]);
  ok(next.response);
  expect(next.seen).toContain(ANSWER);
  expect(next.seen).not.toMatch(/earlier_knowledge|sourcesCannotBeChecked/);
  const all = { items: [{ text: QUESTION }, { text: ANSWER }] };
  expect(next.results).toMatchObject([all, all]);
  expect((await items()).map(({ type }) => type)).not.toContain('status');
  await core.stop();
});

it('goes on, and says it, when a Turn lost its list', async () => {
  const [{ turnId }] = await items();
  await without('knowledgeTraces');
  const next = await say('Repeat it.', 'As I said.', [{ query: 'violet' }]);
  ok(next.response);
  expect(next.seen).toContain(ANSWER);
  expect(next.seen).toContain('earlier_knowledge');
  expect(next.results).toMatchObject([
    { items: [{ text: QUESTION }, { knowledge: { sourcesCannotBeChecked: true } }] },
  ]);
  const backupId = `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;
  const input = { workspaceId, backupId, purpose: 'backup' };
  const { administrator } = team;
  const report = ok(await core.call('workspace.backup-capture', input, administrator.session));
  const path = `threads/${threadId}/turns/${turnId}/retrieval-traces`;
  expect(report.capture.coverage.lostWorkerFiles).toEqual([{ turnId, path, state: 'missing' }]);
  await core.stop();
});
