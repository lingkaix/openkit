// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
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
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  startModelProvider,
  toolNames,
} from '../test-support/model-provider-stub.js';
import { page } from '../test-support/workspace-content.js';
import { workspaceGenerationPath } from './fs-layout.js';

/*
 * A-POL-59: a Turn names what it was given of Knowledge. A Turn from before an update names nothing,
 * and its conversation simply goes on. A Turn that has to name it and lost the list is never taken for
 * one that was given nothing: later runs are told, and a backup names what is lost.
 *
 * A-EVO-15: what a Turn was given names the notebook revision of that time. It is never rewritten, so
 * a revision in the shorter form of an earlier notebook format stays in it and is read as before.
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
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await start();
  await configureModelProvider(core, team.administrator.session, provider);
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

const workspaceRoot = () => join(team.dataRoot, 'workspaces', workspaceId);

/** Changes the stored records of the Workspace while Core is stopped. */
async function whileStopped(change: (records: Database.Database) => void) {
  await core.stop();
  const records = new Database(workspaceGenerationPath(workspaceRoot(), workspaceId, 1));
  change(records);
  records.close();
  core = await start();
}

/** Takes these members out of the stored Turns. */
const without = (...members: ('knowledgeTraces' | 'requiredFeatures')[]) =>
  whileStopped((records) => {
    for (const member of members)
      records
        .prepare('UPDATE control_turns SET record_json = json_remove(record_json, ?)')
        .run(`$.${member}`);
  });

/** Names another notebook revision in all that this Turn was given. */
const renameGiven = (turnId: string, revision: string, other: string) =>
  whileStopped((records) => {
    const digestOf = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;
    const place = join(workspaceRoot(), 'threads', threadId, 'turns', turnId, 'retrieval-traces');
    const files = readdirSync(place);
    expect(files).not.toEqual([]);
    for (const file of files) {
      const text = readFileSync(join(place, file), 'utf8');
      expect(text).toContain(revision);
      const renamed = text.replaceAll(revision, other);
      writeFileSync(join(place, file), renamed);
      const { changes } = records
        .prepare('UPDATE control_turns SET record_json = replace(record_json, ?, ?) WHERE id = ?')
        .run(digestOf(text), digestOf(renamed), turnId);
      expect(changes).toBe(1);
    }
  });

it('goes on as before with a Turn from before the list', async () => {
  const [first, last] = await items();
  await without('knowledgeTraces', 'requiredFeatures');
  const range = { threadId, firstItemId: first.id, lastItemId: last.id };
  const next = await say('Repeat it.', 'As I said.', [{ query: 'violet' }, { range }]);
  ok(next.response);
  expect(next.seen).toContain(ANSWER);
  expect(next.seen).not.toMatch(/earlier_knowledge|sourcesCannotBeChecked/);
  const chronological = { items: [{ text: QUESTION }, { text: ANSWER }] };
  const newestFirst = { items: [{ text: ANSWER }, { text: QUESTION }] };
  expect(next.results).toMatchObject([newestFirst, chronological]);
  expect((await items()).map(({ type }) => type)).not.toContain('status');
});

it('goes on, and says it, when a Turn lost its list', async () => {
  const [{ turnId }] = await items();
  await without('knowledgeTraces');
  const next = await say('Repeat it.', 'As I said.', [{ query: 'violet' }]);
  ok(next.response);
  expect(next.seen).toContain(ANSWER);
  expect(next.seen).toContain('earlier_knowledge');
  expect(next.results).toMatchObject([
    { items: [{ knowledge: { sourcesCannotBeChecked: true } }, { text: QUESTION }] },
  ]);
  const backupId = `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;
  const input = { workspaceId, backupId, purpose: 'backup' };
  const { administrator } = team;
  const report = ok(await core.call('workspace.backup-capture', input, administrator.session));
  const path = `threads/${threadId}/turns/${turnId}/retrieval-traces`;
  expect(report.capture.coverage.lostWorkerFiles).toEqual([{ turnId, path, state: 'missing' }]);
});

it('still knows what a Turn was given when that names a revision of an earlier notebook format', async () => {
  const notebook = async () => ok(await call('knowledge.notebook.list', {}));
  const write = async (operation: string, input: object) => {
    const { notebookRevision: baseRevision } = await notebook();
    const command = { baseRevision, summary: 'Change it.', ...input };
    return ok(await call(`knowledge.notebook.${operation}`, command));
  };
  const lantern = page('Violet lantern', ANSWER, { kind: 'workspace', workspaceId });
  await write('create', { path: 'lantern.md', content: lantern });

  const use = (name: string, input: object) => ({ toolCalls: [{ name, arguments: input }] });
  provider.answer = (request) => {
    // biome-ignore lint/suspicious/noExplicitAny: Results are read by their documented members.
    const result = lastToolResult(request) as any;
    if (!toolNames(request).includes('knowledge_result'))
      return result ? { text: ANSWER } : use('knowledge_ask', { question: QUESTION });
    if (!result) return use('knowledge_retrieval', { query: 'violet lantern' });
    const { pageId, selected } = result;
    if (selected) return use('knowledge_page_read', { pageId: selected[0].pageId });
    return use('knowledge_result', { answer: ANSWER, citationIds: [pageId], uncertainty: null });
  };
  const target = { threadId, targetRef: 'internal-role:assistant' };
  ok(await call('conversation.submit', { ...target, input: 'Look it up.' }));
  const { turnId } = (await items()).at(-1);
  await renameGiven(turnId, (await notebook()).notebookRevision, 'a1b2c3d4'.repeat(5));

  const same = await say('Repeat it.', 'As I said.');
  ok(same.response);
  expect(same.seen).not.toMatch(/earlier_knowledge|sourcesCannotBeChecked/);
  const { contentDigest: expectedContentDigest } = (await notebook()).pages.find(
    ({ id }: { id: string }) => id === 'lantern'
  );
  await write('delete', { path: 'lantern.md', expectedContentDigest, confirmRemoval: true });
  const gone = await say('Repeat it again.', 'I cannot.');
  ok(gone.response);
  // A lost record could not name the page.
  expect(gone.seen).toMatch(/earlier_knowledge.*lantern.*withdrawn/);
});
