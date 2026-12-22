// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, expect, it } from 'vitest';
import { createGate } from '../runtime/gate.js';
import { openThread } from '../runtime/thread-commands.js';
import { workspaceHistory } from '../runtime/work-history.js';
import { createTurn } from '../runtime/work-history-writes.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  disposeCores,
  ok,
  openSession,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { DiscordSender } from '../test-support/discord-sender.js';

afterAll(disposeCores);

it('A-IDN-13: Discord discloses a non-secret question only to its responsible user and answers the exact request once', async () => {
  const { dataRoot, workspaceId, owner } = await seedTeam();
  const discord = new DiscordSender();
  await discord.configure(dataRoot);
  const userId = owner.userId;
  const actor = { kind: 'user' as const, id: userId };
  const history = workspaceHistory(dataRoot, workspaceId, {
    kind: 'user',
    userId,
    isDeploymentAdministrator: false,
  });
  async function ask(isSecret: boolean) {
    const { id: threadId } = await openThread(history, {
      actor,
      authentication: null,
      userId,
      visibility: 'private',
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
      expectedTurnRevision: 1,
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
  await shutdownAllCoreStorageClients();
  const core = await startCore({ dataRoot, mode: 'server' });
  const { session } = await openSession(core, 'owner');
  const { challenge } = ok(await core.call('channel.discord.pair', {}, session));
  const deliver = (name: string, fields: Record<string, string>) =>
    discord.deliver(core, discord.command('4801', name, fields));
  ok(await deliver('pair', { challenge }));
  expect((await deliver('inspect', secret)).raw).not.toContain('Private question');
  const reply = ok(await deliver('inspect', question));
  expect(reply.data.content).toContain('Proceed with the report?');
  const disclosure = /Disclosure: (\S+)/.exec(reply.data.content)![1]!;
  const answers = JSON.stringify({ q1: ['yes'] });
  const answer = discord.command('4801', 'answer', { ...question, disclosure, answers });
  expect(ok(await discord.deliver(core, answer)).data.content).toBe('Response recorded.');
  expect(ok(await discord.deliver(core, answer)).data.content).not.toBe('Response recorded.');
  expect((await deliver('inspect', question)).raw).not.toContain('Proceed with the report?');
});
