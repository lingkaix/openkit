// openkit-test-platform: posix
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { coreDbPath, workspaceGenerationPath } from './fs-layout.js';

/*
 * What the Assistant does when the stored access changes in the middle of its work. No public operation
 * makes these changes at an exact moment, so the cases write them into the records of a running Core.
 */

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await configureModelProvider(core, team.administrator.session, provider);
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

function change<T>(path: string, use: (db: Database.Database) => T): T {
  const db = new Database(path, { fileMustExist: true });
  try {
    return use(db);
  } finally {
    db.close();
  }
}

/** Freezes a Workspace as a restore of it does while it runs, or ends that. */
function setWorkspaceState(workspaceId: string, state: 'active' | 'restoring'): void {
  change(coreDbPath(core.dataRoot), (db) =>
    db
      .prepare('UPDATE workspace_registry SET lifecycle_state = ? WHERE workspace_id = ?')
      .run(state, workspaceId)
  );
}

/** Makes a Thread the private one of this person, so that nobody else may read it. */
function giveThreadTo(threadId: string, userId: string): void {
  const { workspaceId } = team;
  const { generation } = change(coreDbPath(core.dataRoot), (db) =>
    db
      .prepare(
        'SELECT active_db_generation AS generation FROM workspace_registry WHERE workspace_id = ?'
      )
      .get(workspaceId)
  ) as { readonly generation: number };
  const root = join(core.dataRoot, 'workspaces', workspaceId);
  change(workspaceGenerationPath(root, workspaceId, generation), (db) =>
    db
      .prepare(
        `UPDATE control_threads SET record_json =
           json_set(record_json, '$.visibility', 'private', '$.privateOwnerUserId', ?) WHERE id = ?`
      )
      .run(userId, threadId)
  );
}

/** The private conversation of this person with the Assistant. */
async function talk({ session }: Person) {
  const call = (operation: string, input: object) =>
    core.call(operation, { workspaceId: team.workspaceId, ...input }, session);
  const { id: threadId } = ok(await call('thread.create', { name: 'Talk', visibility: 'private' }));
  const items = async (): Promise<{ type: string; turnId: string; title?: string }[]> =>
    ok(await call('thread.items', { threadId })).items;
  return {
    call,
    threadId,
    items,
    titled: async (title: string) => (await items()).filter((item) => item.title === title),
    submit: (input: string) =>
      call('conversation.submit', { threadId, targetRef: 'internal-role:assistant', input }),
  };
}

it('starts confirmed work after its Workspace was frozen for a while, and refuses nothing', async () => {
  const { owner } = team;
  const garden = await core.call('workspace.create', { name: 'Garden' }, owner.session);
  const receiver: string = ok(garden).id;
  const talking = await talk(owner);
  const intent = 'Publish one field guide';
  provider.answer = (request: ModelRequest) =>
    lastToolResult(request) === undefined
      ? {
          toolCalls: [{ name: 'goal_create', arguments: { intent, targetWorkspaceId: receiver } }],
        }
      : { text: 'Shall I start this?' };
  const { item } = ok(await talking.submit('Have somebody do this.'));
  provider.answer = () => ({ text: 'Not yet.' });

  setWorkspaceState(receiver, 'restoring');
  const { threadId } = talking;
  const answers = { handoff: ['Confirm exact handoff'] };
  const answer = { threadId, userInputRequestId: item.userInputRequestId, answers };
  ok(await talking.call('question.answer', answer));
  expect(await talking.titled('Handoff refused')).toEqual([]);
  expect(await talking.titled('Goal Mode handoff')).toEqual([]);

  setWorkspaceState(receiver, 'active');
  // The next event of the conversation tries again.
  ok(await talking.submit('Is it done?'));
  await expect
    .poll(async () => (await talking.titled('Goal Mode handoff')).length, { timeout: 20_000 })
    .toBe(1);
  expect(await talking.titled('Handoff refused')).toEqual([]);
  const { items } = ok(await talking.call('thread.list', { workspaceId: receiver }));
  expect(items).toMatchObject([{ name: intent }]);
});

it('publishes no answer when a Thread that it read was closed to the person before the end', async () => {
  const { owner, member } = team;
  const talking = await talk(owner);
  const { id: threadId } = ok(
    await talking.call('thread.create', { name: 'Log', visibility: 'workspace' })
  );
  const text = 'The green door is painted.';
  ok(await talking.call('thread.message-append', { threadId, text }));
  const answersBefore = (await talking.items()).filter(({ type }) => type === 'assistant-message');
  const found: unknown[] = [];
  let closes = false;
  provider.answer = (request: ModelRequest) => {
    const result = lastToolResult(request);
    if (result === undefined)
      return { toolCalls: [{ name: 'thread_history_read', arguments: { query: 'green door' } }] };
    found.push(result);
    if (closes) giveThreadTo(threadId, member.userId);
    return { text: 'It is painted.' };
  };
  // The same run answers while the Thread stays open.
  expect((await talking.submit('Which door?')).body).toMatchObject({ outcome: 'answered' });
  closes = true;
  const reply = await talking.submit('Which door is painted?');
  expect(found).toHaveLength(2);
  for (const result of found) expect(JSON.stringify(result)).toContain(text);
  expect(reply, reply.raw).toMatchObject({
    status: 200,
    body: {
      outcome: 'refused',
      turn: { status: 'failed', error: { code: 'context_permission_denied' } },
    },
  });
  const items = await talking.items();
  const ofTurn = items.filter(({ turnId }) => turnId === reply.body.turn.id);
  expect(ofTurn.map(({ type }) => type)).toContain('status');
  for (const shown of [reply.raw, JSON.stringify(ofTurn)]) {
    expect(shown).not.toContain('It is painted.');
    expect(shown).not.toContain(text);
  }
  const answers = items.filter(({ type }) => type === 'assistant-message');
  expect(answers).toHaveLength(answersBefore.length + 1);
});
