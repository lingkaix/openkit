// openkit-test-platform: posix
import type { OperationOutput } from '@openkit/app-api-schemas';
import { ChannelResponseSchema, ChannelResultSchemas } from '@openkit/protocol/channel';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { switchOf } from '../test-support/conversation-policy.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  joinWorkspace,
  ok,
  openSession,
  type Person,
  removeMember,
  startCore,
  WEB_ORIGIN,
} from '../test-support/core-process.js';
import { raiseRestriction } from '../test-support/governed-change.js';
import { configureSignIn } from '../test-support/mcp-sign-in.js';
import {
  type ModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  answerQuestion,
  askingTask,
  openWorkers,
  seedWorkers,
  type WorkerSeed,
} from '../test-support/outside-host.js';
import { type OutsideProgram, startProgram } from '../test-support/outside-program.js';
import { openOperator } from '../test-support/stored-credentials.js';

let provider: ModelProvider;
let seed: WorkerSeed;
beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

// Shorten the idle wait of a real program poll. A timeout or a failed poll never proves silence.
const shorterWaits = { overMs: 20_000, by: 10 };
const start = async (dataRoot?: string) =>
  startCore({
    dataRoot: dataRoot ?? (await copyRoot(seed.team.dataRoot)),
    mode: 'server',
    shorterWaits,
  });

type Row = OperationOutput<'attention.list'>['items'][number];
async function attention(core: Core, person: Person, workspaceId: string): Promise<Row[]> {
  return ok(await core.call('attention.list', { workspaceId }, person.session)).items;
}

async function approval(core: Core, person: Person, workspaceId = seed.team.workspaceId) {
  const { approvalRequestId } = await raiseRestriction(core, workspaceId, person);
  const waiting = async () => {
    const rows = await attention(core, person, workspaceId);
    const row = rows.find(
      ({ source }) => source.type === 'approval' && source.approvalRequestId === approvalRequestId
    );
    expect(row?.kind).toBe('approval');
    return row!;
  };
  return { approvalRequestId, row: await waiting(), waiting };
}

// A-COM-43. Report each send on the next poll, including the poll that checks for a duplicate.
function reader(program: OutsideProgram, place: string) {
  let after = 0;
  const poll = () =>
    program.ask(
      'next',
      after ? { after, outcome: { result: 'sent', text: null } } : { after: 0, outcome: null }
    );
  async function next() {
    const { status, answer } = await poll();
    expect(status).toBe(200);
    const response = ChannelResponseSchema.parse(answer);
    if ('error' in response) throw new Error(response.error.message);
    const { send } = ChannelResultSchemas.next.parse(response.result);
    if (send) after = send.number;
    return send;
  }
  return {
    poll,
    reply: (text: string) => program.message(place, 'speaker', text),
    quiet: async () => expect(await next()).toBeNull(),
    async notice(row: Row, publicOrigin?: string) {
      const send = await next();
      expect.soft(send, `one notice for the waiting ${row.kind} at ${place}`).not.toBeNull();
      if (!send) return;
      // A-COM-42. The text is the same for both kinds. Only the separate link may identify the request.
      expect(send).toEqual({
        number: expect.any(Number),
        place,
        text: 'OpenKit needs your attention.',
        link: publicOrigin ? expect.any(String) : null,
      });
      if (publicOrigin) {
        expect(new URL(send.link!).origin).toBe(publicOrigin);
        const decoded = decodeURIComponent(send.link!.replaceAll('+', ' '));
        for (const detail of [
          row.title,
          row.summary,
          row.questionSummary?.text,
          'Shared',
          'owner',
          'member',
          'Which one?',
          'Desk',
          'Target',
        ])
          if (detail) expect(decoded).not.toContain(detail);
      }
    },
  };
}

// A-COM-39, A-IDN-13. A Server connection stays available when its Channel owner loses access.
async function inbox(
  core: Core,
  person: Person,
  place: string,
  workspaces: string[] | null = null,
  administrator = seed.team.administrator
) {
  const input = { name: place, owner: { kind: 'server' }, program: 'own', settings: {} };
  const { connection, key } = ok(
    await core.call('channel.connection-add', input, administrator.session)
  ) as OperationOutput<'channel.connection-add'>;
  if (!key) throw new Error('The program needs its connection key.');
  const program = await startProgram(core, key);
  const inside = { kind: 'inbox', workspaces };
  const { channel, code } = ok(
    await core.call('channel.open', { connection: connection.id, inside }, person.session)
  );
  const answer = { place, sender: 'speaker' };
  await program.message(place, answer.sender, code);
  const { id } = channel;
  expect(ok(await core.call('channel.confirm', { id, answer }, person.session))).toMatchObject({
    state: 'open',
    outside: answer,
  });
  return {
    id,
    ...reader(program, place),
    reconnect: async (at: Core) =>
      reader(await startProgram(at, key, { replaces: program.session }), place),
  };
}

async function questionRow(core: Core, person: Person, id: string) {
  return (await attention(core, person, seed.team.workspaceId)).find(
    (row) => row.kind === 'question' && row.id.includes(id)
  );
}

it('sends linked notices only to the responsible person even when both members read the Threads (A-PRT-54)', async () => {
  const { workspaceId } = seed.team;
  const { core, host } = await openWorkers(seed, undefined, { shorterWaits });
  await configureSignIn(
    core,
    await openOperator(core, await openSession(core, 'administrator')),
    WEB_ORIGIN
  );
  const administrator = await openSession(core, 'administrator');
  const owner = await openSession(core, 'owner');
  const member = await openSession(core, 'member');
  const first = await inbox(core, member, 'north', null, administrator);
  const second = await inbox(core, owner, 'south', null, administrator);
  const own = await approval(core, member);
  await Promise.all([first.notice(own.row, WEB_ORIGIN), second.quiet()]);

  // The same member who got a notice above reads both Threads but owns neither request.
  async function onlyOwner(row: Row) {
    ok(await core.call('thread.read', { workspaceId, threadId: row.threadId }, member.session));
    await Promise.all([first.quiet(), second.notice(row, WEB_ORIGIN)]);
  }
  const other = await approval(core, owner);
  await onlyOwner(other.row);
  const question = await askingTask(core, host, workspaceId, owner);
  const row = await questionRow(core, owner, question.requestId);
  expect(row?.threadId).toBe(question.task.threadId);
  await onlyOwner(row!);
  await Promise.all([first.quiet(), second.quiet()]);
  for (const decision of ['granted', 'denied']) {
    await second.reply(JSON.stringify({ approvalRequestId: other.approvalRequestId, decision }));
    await other.waiting();
  }
}, 60_000);

it('sends one unlinked question across a restart, ignores chat replies and omits a question answered in the App', async () => {
  const { owner, workspaceId } = seed.team;
  const { core, host } = await openWorkers(seed, undefined, { shorterWaits });
  const chat = await inbox(core, owner, 'west');
  const question = await askingTask(core, host, workspaceId, owner);
  const row = await questionRow(core, owner, question.requestId);
  expect(row?.threadId).toBe(question.task.threadId);
  await chat.notice(row!);
  await chat.quiet();

  const answered = await askingTask(core, host, workspaceId, owner);
  expect(await questionRow(core, owner, answered.requestId)).toBeDefined();
  ok(await answerQuestion(core, owner, answered.task, answered.requestId, 'Right'));
  expect(await questionRow(core, owner, answered.requestId)).toBeUndefined();
  await chat.quiet();
  await host.disconnect();
  await core.stop();
  const restarted = await start(core.dataRoot);
  const again = await chat.reconnect(restarted);
  expect(await questionRow(restarted, owner, question.requestId)).toBeDefined();
  await again.quiet();
  const fresh = await approval(restarted, owner);
  await again.notice(fresh.row);

  // An incoming message can have a fixed reply of its own. Check the question through the App.
  await again.reply('Left');
  await again.reply(
    JSON.stringify({ userInputRequestId: question.requestId, answers: { side: ['Right'] } })
  );
  expect(await questionRow(restarted, owner, question.requestId)).toBeDefined();
}, 60_000);

async function joinLater(core: Core) {
  const { owner, member } = seed.team;
  const { id } = ok(await core.call('workspace.create', { name: 'Later' }, owner.session));
  await joinWorkspace(core, id, owner, member);
  return id as string;
}

it('keeps a selection fixed while the inbox for all Workspaces includes a later membership', async () => {
  const core = await start();
  const { member, workspaceId } = seed.team;
  const selected = await inbox(core, member, 'one', [workspaceId]);
  const all = await inbox(core, member, 'all');
  const shared = await approval(core, member);
  await Promise.all([selected.notice(shared.row), all.notice(shared.row)]);
  const later = await approval(core, member, await joinLater(core));
  await Promise.all([selected.quiet(), all.notice(later.row)]);
  await all.quiet();
});

it.each(['membership ends', 'Workspace refuses Channels'])(
  'stops a waiting notice when the %s and keeps serving another Workspace (A-COM-40)',
  async (change) => {
    let core = await start();
    const { owner, member, workspaceId } = seed.team;
    const first = await inbox(core, member, 'east');
    let chat: Pick<Awaited<ReturnType<typeof inbox>>, 'notice' | 'quiet'> = first;
    const later = await joinLater(core);
    await chat.notice((await approval(core, member)).row);
    await approval(core, member);
    if (change === 'membership ends') {
      await removeMember(core, workspaceId, owner, member);
      await chat.quiet();
      await chat.notice((await approval(core, member, later)).row);
      await chat.quiet();
    } else {
      ok(await core.call('workspace.update', { workspaceId, channels: 'off' }, owner.session));
      await chat.quiet();
      await chat.notice((await approval(core, member, later)).row);
      await chat.quiet();

      // The same pending inbox stays quiet after Core restarts and reconnects, while the sibling Workspace still serves.
      await approval(core, member);
      await core.stop();
      core = await start(core.dataRoot);
      chat = await first.reconnect(core);
      await chat.quiet();
      await chat.notice((await approval(core, member, later)).row);
      await chat.quiet();
    }
  }
);

it.each(['Token revoked', 'User disabled', 'Channel paused', 'Channels switched off'])(
  'checks current rights before sending the next notice (A-IDN-13, %s)',
  async (change) => {
    const core = await start();
    const { administrator, member } = seed.team;
    const tokens = async () => {
      const { items } = ok(
        await core.call('credential.list', {}, member.session)
      ) as OperationOutput<'credential.list'>;
      return items.filter(({ kind }) => kind === 'access-token').map(({ id }) => id);
    };
    const before = new Set(await tokens());
    const chat = await inbox(core, member, 'north');
    await chat.notice((await approval(core, member)).row);
    await approval(core, member);
    switch (change) {
      case 'Token revoked': {
        const added = (await tokens()).filter((id) => !before.has(id));
        expect(added).toHaveLength(1);
        ok(
          await core.call(
            'credential.revoke',
            { kind: 'access-token', id: added[0] },
            member.session
          )
        );
        break;
      }
      case 'User disabled':
        ok(await core.call('user.disable', { targetUserId: member.userId }, administrator.session));
        break;
      case 'Channel paused':
        ok(
          await core.call(
            'channel.update',
            { id: chat.id, change: { kind: 'pause' } },
            member.session
          )
        );
        break;
      case 'Channels switched off': {
        const off = switchOf(administrator.userId, 'channel');
        const proposal = await proposePolicy(core, provider, administrator, (policy) => ({
          ...policy,
          statements: [...policy.statements, off],
        }));
        ok(await core.call('administration.configuration-apply', proposal, administrator.session));
        expect(await chat.poll()).toEqual({ status: 403, answer: null });
        return;
      }
    }
    await chat.quiet();
  }
);
