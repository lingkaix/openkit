// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, expect, it } from 'vitest';
import { createGate } from '../history/gate.js';
import { openThread } from '../history/thread-commands.js';
import { workspaceHistory } from '../history/work-history.js';
import { createTurn } from '../history/work-history-writes.js';
import {
  disposeCores,
  ok,
  openSession,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { DiscordSender } from '../test-support/discord-sender.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { coreDbPath } from './fs-layout.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { workspaceTarget } from './workspace-target.js';

afterAll(disposeCores);

it('A-IDN-13: Discord discloses a non-secret question only to its responsible user and answers the exact request once', async () => {
  const { dataRoot, workspaceId, owner, member } = await seedTeam();
  const discord = new DiscordSender();
  await discord.configure(dataRoot);
  const userId = owner.userId;
  async function ask(isSecret: boolean, userId = owner.userId) {
    const actor = { kind: 'user' as const, id: userId };
    const history = workspaceHistory(dataRoot, workspaceId, {
      kind: 'user',
      userId,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    });
    const { id: threadId } = await openThread(history, {
      actor,
      authentication: null,
      userId,
      visibility: 'workspace',
      requestId: randomUUID(),
      name: 'Choose',
    });
    const { id: raisingTurnId } = await createTurn(
      workspaceHistory(dataRoot, workspaceId, CORE_CALLER),
      {
        turn: {
          id: allocateEntityId('tu'),
          owner: { kind: 'workspace', workspaceId },
          threadId,
          triggerActor: actor,
          error: null,
          configVersion: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        },
        preview: 'Question',
        start: true,
      }
    );
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    const requestId = `pr_${randomUUID()}`;
    const db = new Database(target.dbPath, { readonly: true });
    const revision = db
      .prepare('SELECT revision FROM control_turns WHERE id=?')
      .pluck()
      .get(raisingTurnId);
    db.close();
    if (typeof revision !== 'number') throw new Error('Missing parent Turn');
    await createGate(dataRoot, target, {
      requestId,
      workspaceId,
      threadId,
      raisingTurnId,
      requestItemId: allocateEntityId('it'),
      kind: 'user-input',
      requesterKind: 'worker',
      responsibleUserId: userId,
      expectedGeneration: target.generation,
      expectedTurnRevision: revision,
      questions: [
        {
          id: 'q1',
          header: 'Confirm',
          question: isSecret ? 'Private question' : 'Proceed with the report?',
          isSecret,
          isOther: false,
          options: null,
        },
      ],
    });
    return { workspace: workspaceId, thread: threadId, request: requestId };
  }
  const question = await ask(false);
  const secret = await ask(true);
  const ofMember = await ask(false, member.userId);
  await shutdownAllCoreStorageClients();
  const core = await startCore({ dataRoot, mode: 'server' });
  const { session } = await openSession(core, 'owner');
  const { challenge } = ok(await core.call('channel.discord.pair', {}, session));
  const deliver = (name: string, fields: Record<string, string>) =>
    discord.deliver(core, discord.command('4801', name, fields));
  ok(await deliver('pair', { challenge }));
  const list = async () => ok(await core.call('notification.list', {}, session));
  const page = await list();
  expect(page.items).toHaveLength(2);
  expect(JSON.stringify(page)).not.toContain('Private question');
  expect(JSON.stringify(page)).not.toContain('Proceed with the report?');
  expect(
    (
      await core.call(
        'notification.send',
        { deliveryId: page.items[0].id, expectedAttemptId: null },
        session
      )
    ).body.code
  ).toBe('channel_unavailable');
  expect((await deliver('inspect', secret)).raw).not.toContain('Private question');
  const secretLink = `https://openkit.example.invalid/tasks/${workspaceId}/${secret.thread}?requestId=${secret.request}`;
  const appOnly = ok(await deliver('inspect', secret)).data.content;
  expect.soft(appOnly).toContain(secretLink);
  expect.soft(appOnly).not.toContain('Approval');
  const home = ok(await discord.deliver(core, discord.command('4812', 'approve', question))).data
    .content;
  expect.soft(home).toContain('https://openkit.example.invalid');
  expect(home).not.toContain(question.request);
  const inspection = discord.command('4801', 'inspect', question);
  const reply = ok(await discord.deliver(core, inspection));
  const inspectAgain = ok(await discord.deliver(core, inspection)).data.content;
  expect.soft(inspectAgain).toContain('Inspect the request again');
  expect(inspectAgain).not.toContain('Proceed with the report?');
  expect(reply.data.content).toContain('Proceed with the report?');
  const disclosure = /Disclosure: (\S+)/.exec(reply.data.content)![1]!;
  const answers = JSON.stringify({ q1: ['yes'] });
  const notSettled = discord.command('4801', 'answer', {
    ...question,
    disclosure: 'unrecognized',
    answers,
  });
  expect(ok(await discord.deliver(core, notSettled)).data.content).not.toBe('Response recorded.');
  const answer = discord.command('4801', 'answer', { ...question, disclosure, answers });
  expect(ok(await discord.deliver(core, answer)).data.content).toBe('Response recorded.');
  expect(ok(await discord.deliver(core, answer)).data.content).not.toBe('Response recorded.');
  expect((await deliver('inspect', question)).raw).not.toContain('Proceed with the report?');
  expect((await list()).items).toHaveLength(1);
  const repeat = 'This response was already recorded. Check the request in OpenKit.';
  expect.soft(ok(await discord.deliver(core, answer)).data.content).toBe(repeat);
  // A member who owns nothing answers their own question the same way, and nobody else reads it.
  expect((await deliver('inspect', ofMember)).raw).not.toContain('Proceed with the report?');
  const memberSession = (await openSession(core, 'member')).session;
  const memberPairing = ok(await core.call('channel.discord.pair', {}, memberSession));
  const byMember = async (name: string, fields: Record<string, string>) =>
    ok(await discord.deliver(core, discord.command('4802', name, fields))).data.content;
  await byMember('pair', { challenge: memberPairing.challenge });
  const shown = await byMember('inspect', ofMember);
  expect(shown).toContain('Proceed with the report?');
  const memberAnswer = {
    ...ofMember,
    disclosure: /Disclosure: (\S+)/.exec(shown)![1]!,
    answers,
  };
  expect(await byMember('answer', memberAnswer)).toBe('Response recorded.');
  expect(await byMember('inspect', ofMember)).not.toContain('Proceed with the report?');
  await core.kill();
  const restarted = await startCore({ dataRoot, mode: 'server' });
  expect.soft(ok(await discord.deliver(restarted, answer)).data.content).toBe(repeat);
  // A different invocation resolved this same Gate. That does not prove success for the earlier submission.
  expect(ok(await discord.deliver(restarted, notSettled)).data.content).toBe(
    'Inspect the original request in OpenKit. This delivery will not be repeated.'
  );
  await restarted.stop();
  const stored = new Database(coreDbPath(dataRoot), { readonly: true });
  try {
    const scopes = stored
      .prepare(
        `SELECT json_extract(scope_json,'$.externalAccountId') AS account,json_extract(scope_json,'$.origin.operation') AS operation,json_extract(scope_json,'$.origin.userId') AS responder FROM idempotency_requests WHERE command_name='channel.inbound' AND json_extract(scope_json,'$.origin.requestId')=?`
      )
      .all(question.request);
    expect(scopes).toContainEqual({
      account: '4801',
      operation: 'question.answer',
      responder: userId,
    });
  } finally {
    stored.close();
  }
});
