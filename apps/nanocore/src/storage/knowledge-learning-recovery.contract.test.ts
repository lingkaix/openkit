// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  type ModelProvider,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import { workspaceGenerationPath } from './fs-layout.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
let seed: string;
let provider: ModelProvider;
let core: Core;
const start = () => startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
beforeAll(async () => {
  team = await seedTeam();
  seed = team.dataRoot;
  provider = await startModelProvider();
  await useModelProvider(team.dataRoot, provider);
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
});
beforeEach(async () => {
  team = { ...team, dataRoot: await copyRoot(seed) };
  core = await start();
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const call = (operation: string, input: object, requestId?: string) =>
  core.call(operation, { workspaceId: team.workspaceId, ...input }, team.owner.session, requestId);
const learn = (requestId?: string) =>
  call('knowledge.maintain', { instruction: 'Learn from the messages.' }, requestId);
async function say(input: string) {
  provider.answer = () => ({ text: 'Thank you.' });
  const { id: threadId } = ok(
    await call('thread.create', { name: 'Harbour', visibility: 'workspace' })
  );
  if (Buffer.byteLength(input) <= 65536)
    return ok(await call('thread.message-append', { threadId, text: input })).turnId as string;
  // The message of a failed Turn is still a statement from its author.
  expect(
    (
      await call('conversation.submit', {
        threadId,
        input,
        targetRef: 'internal-role:knowledge-manager',
      })
    ).status
  ).toBe(502);
  return ok(await call('thread.items', { threadId })).items.find(
    (item: { type: string }) => item.type === 'user-message'
  ).turnId as string;
}

function workspaceDatabase() {
  const { workspaceId, dataRoot } = team;
  return new Database(
    workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1)
  );
}

// Only the injected write fails. Remove the fault before Core opens the database again.
async function refuseWrite(trigger: string, requestId: string) {
  const database = workspaceDatabase();
  try {
    database.exec(
      'CREATE TRIGGER refuse_learning ' +
        trigger +
        " BEGIN SELECT RAISE(ABORT,'injected_write_failure'); END"
    );
    return await learn(requestId);
  } finally {
    database.exec('DROP TRIGGER IF EXISTS refuse_learning');
    database.close();
  }
}
const submit = {
  toolCalls: [{ name: 'knowledge_notebook_update', arguments: { summary: 'Harbour hours.' } }],
};

it('does not pass an oversized Turn without its Audit after restart (A-KNW-14)', async () => {
  const large = await say('茶'.repeat(22000));
  const next = await say('Harbour opens at six.');
  const inputs: string[] = [];
  provider.answer = (request) => {
    inputs.push(JSON.stringify(request.body.messages));
    return submit;
  };
  const refused = await refuseWrite(
    "BEFORE INSERT ON audit_events WHEN NEW.action='knowledge.maintenance.skip'",
    randomUUID()
  );
  await core.kill();
  core = await start();
  const result = ok(await learn());
  const audit = ok(await call('audit.workspace-list', { limit: 100 })).auditEvents;
  expect(audit).toContainEqual(
    expect.objectContaining({ action: 'knowledge.maintenance.skip', resource: 'turn:' + large })
  );
  expect(ok(refused).outcome).toBe('failed');
  expect(result.outcome).toBe('no-change');
  expect(inputs.at(-1)?.includes(next)).toBe(true);
  expect(inputs.some((input) => input.includes('茶茶茶'))).toBe(false);
  expect(ok(await call('thread.items', { threadId: result.threadId })).items).toContainEqual(
    expect.objectContaining({ summary: expect.stringContaining(large) })
  );
});
