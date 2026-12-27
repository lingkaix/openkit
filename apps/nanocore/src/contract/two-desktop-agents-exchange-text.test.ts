// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { OperationOutput } from '@openkit/app-api-schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { closeAgents, connectAgent, issueToken } from '../test-support/outside-agent.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
beforeAll(async () => {
  team = await seedTeam();
}, 60_000);
afterAll(async () => {
  await closeAgents();
  await disposeCores();
});

const start = async () => startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
const restart = async (core: Core, between: () => Promise<void> = async () => undefined) => {
  await core.stop();
  await between();
  return startCore({ dataRoot: core.dataRoot, mode: 'server' });
};

const channelDir = (core: Core) => join(core.dataRoot, 'server', 'extensions', 'channels');

async function activeTokens(core: Core, { session }: Person) {
  const { items } = ok(await core.call('credential.list', {}, session));
  return items.filter(
    (item: { kind: string; record: { status: string } }) =>
      item.kind === 'access-token' && item.record.status === 'active'
  );
}

async function confirmDesktopPair(
  core: Core,
  owner: Person,
  peer: Person,
  grantOwnerId: string,
  grantPeerId: string,
  sendLimit: number,
  replacesId?: string
): Promise<OperationOutput<'channel.pair-confirm'>['pair']> {
  const proposed = ok(
    await core.call(
      'channel.pair-propose',
      {
        workspaceId: team.workspaceId,
        grantId: grantOwnerId,
        peerUserId: peer.userId,
        sendLimit,
        ...(replacesId ? { replacesId } : {}),
      },
      owner.session
    )
  ) as OperationOutput<'channel.pair-propose'>;

  const accepted = ok(
    await core.call(
      'channel.pair-accept',
      {
        id: proposed.offer.id,
        binding: proposed.offer.binding,
        workspaceId: team.workspaceId,
        ownerUserId: owner.userId,
        ownerGrantId: grantOwnerId,
        grantId: grantPeerId,
        sendLimit,
      },
      peer.session
    )
  ) as OperationOutput<'channel.pair-accept'>;
  expect(accepted.offer.second).toEqual({ user: peer.userId, grant: grantPeerId });

  const confirmed = ok(
    await core.call(
      'channel.pair-confirm',
      {
        id: accepted.offer.id,
        binding: accepted.offer.binding,
        workspaceId: team.workspaceId,
        grantId: grantOwnerId,
        peerUserId: peer.userId,
        peerGrantId: grantPeerId,
        sendLimit,
      },
      owner.session
    )
  ) as OperationOutput<'channel.pair-confirm'>;
  return confirmed.pair;
}

describe('two desktop agents exchange text over /mcp (A-COM-6, A-COM-8, A-COM-18, A-COM-39, A-IDN-13)', () => {
  it('confirms a pair by both members, exchanges text with receipt cleanup, enforces shared limit race, pause/resume, restart and two-party renewal', async () => {
    let core = await start();
    const { administrator, owner, member, workspaceId } = team;
    const grantA = await issueToken(core, administrator, owner, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const grantB = await issueToken(core, administrator, member, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });

    const agentA = await connectAgent(core, grantA.token);
    const agentB = await connectAgent(core, grantB.token);

    // Both desktop agents see the native send and receive Tools, never pair management.
    const toolsA = await agentA.tools();
    expect(toolsA).toContain('channel_send');
    expect(toolsA).toContain('channel_receive');
    expect(toolsA.some((name) => name.includes('pair'))).toBe(false);
    const modelManage = await agentA.call('channel.pair-propose', {
      workspaceId,
      grantId: grantA.tokenId,
      peerUserId: member.userId,
      sendLimit: 3,
    });
    expect(modelManage.refused).toBe(true);

    // Owner cannot confirm before peer accepts, and peer cannot accept a different limit.
    const proposed = ok(
      await core.call(
        'channel.pair-propose',
        { workspaceId, grantId: grantA.tokenId, peerUserId: member.userId, sendLimit: 3 },
        owner.session
      )
    ) as OperationOutput<'channel.pair-propose'>;
    const earlyConfirm = await core.call(
      'channel.pair-confirm',
      {
        id: proposed.offer.id,
        binding: proposed.offer.binding,
        workspaceId,
        grantId: grantA.tokenId,
        peerUserId: member.userId,
        peerGrantId: grantB.tokenId,
        sendLimit: 3,
      },
      owner.session
    );
    expect(earlyConfirm.status).toBe(400);

    const wrongLimit = await core.call(
      'channel.pair-accept',
      {
        id: proposed.offer.id,
        binding: proposed.offer.binding,
        workspaceId,
        ownerUserId: owner.userId,
        ownerGrantId: grantA.tokenId,
        grantId: grantB.tokenId,
        sendLimit: 4,
      },
      member.session
    );
    expect(wrongLimit.status).toBe(409);

    ok(
      await core.call(
        'channel.pair-accept',
        {
          id: proposed.offer.id,
          binding: proposed.offer.binding,
          workspaceId,
          ownerUserId: owner.userId,
          ownerGrantId: grantA.tokenId,
          grantId: grantB.tokenId,
          sendLimit: 3,
        },
        member.session
      )
    );
    const pair = (
      ok(
        await core.call(
          'channel.pair-confirm',
          {
            id: proposed.offer.id,
            binding: proposed.offer.binding,
            workspaceId,
            grantId: grantA.tokenId,
            peerUserId: member.userId,
            peerGrantId: grantB.tokenId,
            sendLimit: 3,
          },
          owner.session
        )
      ) as OperationOutput<'channel.pair-confirm'>
    ).pair;
    expect(pair).toMatchObject({
      state: 'open',
      sendLimit: 3,
      used: 0,
      remaining: 3,
      problem: null,
    });

    // Agent A sends text; identical retry returns original receipt; changed text conflicts.
    const req1 = randomUUID();
    const textA = 'First desktop message from A';
    const send1 = await agentA.use('channel_send', {
      channelId: pair.id,
      text: textA,
      requestId: req1,
    });
    expect(send1.refused).toBe(false);
    expect(send1.answer).toMatchObject({ state: 'waiting', used: 1, remaining: 2, sendLimit: 3 });

    const retry1 = await agentA.use('channel_send', {
      channelId: pair.id,
      text: textA,
      requestId: req1,
    });
    expect(retry1.refused).toBe(false);
    expect(retry1.answer).toEqual(send1.answer);

    const conflict1 = await agentA.use('channel_send', {
      channelId: pair.id,
      text: 'Tampered body with same requestId',
      requestId: req1,
    });
    expect(conflict1.refused).toBe(true);
    expect(conflict1.answer.code).toBe('idempotency_key_conflict');

    // Channel history keeps digest only, never message text.
    const historyText = await readFile(join(channelDir(core), 'messages.jsonl'), 'utf8');
    expect(historyText).not.toContain(textA);

    // Agent B collects the page; no replay without explicit cursor acknowledgment.
    const recv1 = await agentB.use('channel_receive', { channelId: pair.id });
    expect(recv1.refused).toBe(false);
    expect(recv1.answer.messages).toHaveLength(1);
    expect(recv1.answer.messages[0]).toMatchObject({
      messageId: send1.answer.messageId,
      fromUserId: owner.userId,
      fromGrantId: grantA.tokenId,
      text: textA,
      trust: 'untrusted-channel-text',
    });
    expect(typeof recv1.answer.cursor).toBe('string');

    const noReplay = await agentB.use('channel_receive', { channelId: pair.id });
    expect(noReplay.refused).toBe(false);
    expect(noReplay.answer.messages).toEqual([]);
    expect(noReplay.answer.uncertain).toBe(1);

    // Presenting cursor acknowledges receipt once and settles the pending delivery.
    const ack1 = await agentB.use('channel_receive', {
      channelId: pair.id,
      ackCursor: recv1.answer.cursor,
      limit: 0,
    });
    expect(ack1.refused).toBe(false);
    expect(ack1.answer.acknowledged).toEqual([send1.answer.messageId]);
    expect(ack1.answer.uncertain).toBe(0);
    const settledStatus = await agentA.use('channel_send', {
      channelId: pair.id,
      text: textA,
      requestId: req1,
    });
    expect(settledStatus.refused).toBe(false);
    expect(settledStatus.answer.state).toBe('received');

    // Agent B sends back, consuming the shared send allowance.
    const send2 = await agentB.use('channel_send', {
      channelId: pair.id,
      text: 'Reply from B',
      requestId: randomUUID(),
    });
    expect(send2.refused).toBe(false);
    expect(send2.answer).toMatchObject({ state: 'waiting', used: 2, remaining: 1 });

    const recv2 = await agentA.use('channel_receive', { channelId: pair.id });
    expect(recv2.refused).toBe(false);
    expect(recv2.answer.messages[0]).toMatchObject({
      fromUserId: member.userId,
      fromGrantId: grantB.tokenId,
      text: 'Reply from B',
      trust: 'untrusted-channel-text',
    });
    await agentA.use('channel_receive', {
      channelId: pair.id,
      ackCursor: recv2.answer.cursor,
      limit: 0,
    });

    // Race opposite ends for the sole remaining send: exactly one wins, the other hits the limit.
    const [raceA, raceB] = await Promise.all([
      agentA.use('channel_send', {
        channelId: pair.id,
        text: 'Race A',
        requestId: randomUUID(),
      }),
      agentB.use('channel_send', {
        channelId: pair.id,
        text: 'Race B',
        requestId: randomUUID(),
      }),
    ]);
    const winners = [raceA, raceB].filter((r) => !r.refused);
    const losers = [raceA, raceB].filter((r) => r.refused);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(winners[0]!.answer).toMatchObject({ used: 3, remaining: 0 });
    expect(losers[0]!.answer.code).toBe('channel_send_limit_reached');

    // Pause and resume retain spent allowance; restart also retains spent allowance.
    ok(
      await core.call(
        'channel.pair-update',
        { id: pair.id, change: { kind: 'pause' } },
        owner.session
      )
    );
    expect(
      (
        await agentA.use('channel_send', {
          channelId: pair.id,
          text: 'While paused',
          requestId: randomUUID(),
        })
      ).refused
    ).toBe(true);
    const resumed = ok(
      await core.call(
        'channel.pair-update',
        { id: pair.id, change: { kind: 'resume' } },
        owner.session
      )
    ) as OperationOutput<'channel.pair-update'>;
    expect(resumed.pair).toMatchObject({ state: 'open', used: 3, remaining: 0 });

    await closeAgents();
    core = await restart(core);
    const listedAfterRestart = ok(
      await core.call('channel.pair-list', {}, owner.session)
    ) as OperationOutput<'channel.pair-list'>;
    expect(listedAfterRestart.pairs[0]).toMatchObject({ id: pair.id, used: 3, remaining: 0 });

    // Two-party renewal gives a fresh binding and fresh allowance.
    const renewed = await confirmDesktopPair(
      core,
      owner,
      member,
      grantA.tokenId,
      grantB.tokenId,
      2,
      pair.id
    );
    expect(renewed.binding).not.toBe(pair.binding);
    expect(renewed).toMatchObject({ used: 0, remaining: 2, sendLimit: 2 });

    // No automatic Thread creation or automatic replies occurred.
    const threads = ok(await core.call('thread.list', { workspaceId }, owner.session));
    expect(threads.items).toHaveLength(0);
  });

  it('advances past a lost response without replaying or acknowledging it, and settles only its page on late proof across restart', async () => {
    let core = await start();
    const { administrator, owner, member, workspaceId } = team;
    const grantA = await issueToken(core, administrator, owner, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const grantB = await issueToken(core, administrator, member, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const pair = await confirmDesktopPair(core, owner, member, grantA.tokenId, grantB.tokenId, 4);
    let agentA = await connectAgent(core, grantA.token);
    let agentB = await connectAgent(core, grantB.token);

    const m1 = await agentA.use('channel_send', {
      channelId: pair.id,
      text: 'Page one lost response',
      requestId: randomUUID(),
    });
    const m2 = await agentA.use('channel_send', {
      channelId: pair.id,
      text: 'Page two continues cleanly',
      requestId: randomUUID(),
    });
    expect(m1.refused).toBe(false);
    expect(m2.refused).toBe(false);

    // First receive claims page 1; caller does not present its cursor (lost response).
    const lost = await agentB.use('channel_receive', { channelId: pair.id, limit: 1 });
    expect(lost.answer.messages[0].messageId).toBe(m1.answer.messageId);
    const lostCursor = lost.answer.cursor as string;

    // Next receive advances to page 2, reports uncertain: 1, and leaves page 1 unacknowledged.
    const next = await agentB.use('channel_receive', { channelId: pair.id, limit: 1 });
    expect(next.answer.messages[0].messageId).toBe(m2.answer.messageId);
    expect(next.answer.uncertain).toBe(1);

    // Acknowledging page 2 removes only page 2; page 1 stays protected.
    const ack2 = await agentB.use('channel_receive', {
      channelId: pair.id,
      ackCursor: next.answer.cursor,
      limit: 0,
    });
    expect(ack2.answer.acknowledged).toEqual([m2.answer.messageId]);
    expect(ack2.answer.uncertain).toBe(1);

    // Restart preserves the uncertain state and protected row; late proof settles only page 1.
    await closeAgents();
    core = await restart(core);
    agentA = await connectAgent(core, grantA.token);
    agentB = await connectAgent(core, grantB.token);

    const lateAck = await agentB.use('channel_receive', {
      channelId: pair.id,
      ackCursor: lostCursor,
      limit: 0,
    });
    expect(lateAck.refused).toBe(false);
    expect(lateAck.answer.acknowledged).toEqual([m1.answer.messageId]);
    expect(lateAck.answer.uncertain).toBe(0);
  });

  it('refuses pending disclosure when sender grant is withdrawn, enforces Workspace refusal, and cleans up Token and text on peer close', async () => {
    const core = await start();
    const { administrator, owner, member, workspaceId } = team;
    const grantA1 = await issueToken(core, administrator, owner, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const grantA2 = await issueToken(core, administrator, owner, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const grantB = await issueToken(core, administrator, member, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });

    // Pair 1: sender grant withdrawn after acceptance refuses pending disclosure and removes text.
    const pair1 = await confirmDesktopPair(core, owner, member, grantA1.tokenId, grantB.tokenId, 3);
    const agentA1 = await connectAgent(core, grantA1.token);
    const agentB = await connectAgent(core, grantB.token);
    const sent = await agentA1.use('channel_send', {
      channelId: pair1.id,
      text: 'Withdrawn sender secret',
      requestId: randomUUID(),
    });
    expect(sent.refused).toBe(false);

    ok(
      await core.call(
        'credential.revoke',
        { kind: 'access-token', id: grantA1.tokenId },
        owner.session
      )
    );
    const blocked = await agentB.use('channel_receive', { channelId: pair1.id });
    expect(blocked.refused).toBe(true);
    expect(blocked.texts.join('\n')).not.toContain('Withdrawn sender secret');

    // Pair 2: Workspace refusal blocks exchange; peer closing pair removes text and revokes Channel Token.
    const tokensBefore = (await activeTokens(core, owner)).length;
    const pair2 = await confirmDesktopPair(core, owner, member, grantA2.tokenId, grantB.tokenId, 3);
    expect((await activeTokens(core, owner)).length).toBe(tokensBefore + 1);
    const agentA2 = await connectAgent(core, grantA2.token);

    ok(await core.call('workspace.update', { workspaceId, channels: 'off' }, owner.session));
    expect(
      (
        await agentA2.use('channel_send', {
          channelId: pair2.id,
          text: 'Blocked by Workspace',
          requestId: randomUUID(),
        })
      ).refused
    ).toBe(true);
    ok(await core.call('workspace.update', { workspaceId, channels: 'on' }, owner.session));

    const waitingMsg = await agentA2.use('channel_send', {
      channelId: pair2.id,
      text: 'Removed when peer closes pair',
      requestId: randomUUID(),
    });
    expect(waitingMsg.refused).toBe(false);

    ok(await core.call('channel.pair-close', { id: pair2.id }, member.session));
    expect((await activeTokens(core, owner)).length).toBe(tokensBefore);
    const closedList = ok(
      await core.call('channel.pair-list', {}, owner.session)
    ) as OperationOutput<'channel.pair-list'>;
    expect(closedList.pairs.some((p) => p.id === pair2.id)).toBe(false);
  });

  it('stops Channels without reconciling or revoking Tokens on missing, mismatched or damaged history, and recovers on exact repair', async () => {
    let core = await start();
    const { administrator, owner, member, workspaceId } = team;
    const grantA = await issueToken(core, administrator, owner, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const grantB = await issueToken(core, administrator, member, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const pair = await confirmDesktopPair(core, owner, member, grantA.tokenId, grantB.tokenId, 3);
    let agentA = await connectAgent(core, grantA.token);
    expect(
      (
        await agentA.use('channel_send', {
          channelId: pair.id,
          text: 'Before history fault',
          requestId: randomUUID(),
        })
      ).refused
    ).toBe(false);
    await closeAgents();

    const activeCountBefore = (await activeTokens(core, owner)).length;
    const configPath = join(channelDir(core), 'channels.json');
    const historyPath = join(channelDir(core), 'messages.jsonl');
    const goodConfig = await readFile(configPath, 'utf8');
    const goodHistory = await readFile(historyPath, 'utf8');
    const lines = goodHistory.trimEnd().split('\n');
    const mismatchedSet = `${[
      lines[0]!.replace(/"set":"[^"]+"/u, '"set":"00000000-0000-4000-8000-000000000000"'),
      ...lines.slice(1),
    ].join('\n')}\n`;
    const damagedMiddle = `${[lines[0]!, '{"broken":true', ...lines.slice(1)].join('\n')}\n`;

    const faults: Array<{ name: string; inject: () => Promise<void> }> = [
      { name: 'missing history', inject: () => rm(historyPath, { force: true }) },
      { name: 'mismatched set', inject: () => writeFile(historyPath, mismatchedSet) },
      { name: 'corrupt line', inject: () => writeFile(historyPath, damagedMiddle) },
    ];

    for (const fault of faults) {
      core = await restart(core, fault.inject);
      // Repeat startup to prove no rewrite or reconciliation occurred on the first start.
      core = await restart(core);

      const listReply = await core.call('channel.pair-list', {}, owner.session);
      expect(listReply.status, fault.name).toBe(503);
      // Preexisting Channel integration Token and desktop grants stay intact.
      expect((await activeTokens(core, owner)).length, fault.name).toBe(activeCountBefore);
      // Configuration is untouched.
      expect(await readFile(configPath, 'utf8'), fault.name).toBe(goodConfig);
      // Independent Core work goes on.
      ok(
        await core.call('thread.create', { workspaceId, name: `Work ${fault.name}` }, owner.session)
      );
    }

    // Exact repair restores usability without reissuing the binding or Token.
    core = await restart(core, () => writeFile(historyPath, goodHistory));
    const repaired = ok(
      await core.call('channel.pair-list', {}, owner.session)
    ) as OperationOutput<'channel.pair-list'>;
    expect(repaired.pairs[0]).toMatchObject({ id: pair.id, state: 'open', used: 1, remaining: 2 });
    agentA = await connectAgent(core, grantA.token);
    const agentB = await connectAgent(core, grantB.token);
    const delivered = await agentB.use('channel_receive', { channelId: pair.id });
    expect(delivered.refused).toBe(false);
    expect(delivered.answer.messages[0].text).toBe('Before history fault');
    await agentB.use('channel_receive', {
      channelId: pair.id,
      ackCursor: delivered.answer.cursor,
      limit: 0,
    });
  });
});
