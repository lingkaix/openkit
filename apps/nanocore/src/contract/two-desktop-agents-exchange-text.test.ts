// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { OperationOutput } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  joinWorkspace,
  ok,
  type Person,
  removeMember,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { closeAgents, connectAgent, issueToken } from '../test-support/outside-agent.js';
import { reviewChannelAllow } from '../test-support/unresolved-channel-refusal.js';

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

async function acceptedOffer(
  core: Core,
  owner: Person,
  peer: Person,
  grantOwnerId: string,
  grantPeerId: string,
  sendLimit: number,
  previous?: { id: string; binding: string }
) {
  const proposed = ok(
    await core.call(
      'channel.pair-propose',
      {
        workspaceId: team.workspaceId,
        grantId: grantOwnerId,
        peerUserId: peer.userId,
        sendLimit,
        ...(previous ? { replacesId: previous.id, replacesBinding: previous.binding } : {}),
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
  expect(accepted.offer.second).toEqual({
    user: peer.userId,
    displayName: peer.email.split('@')[0],
    grant: grantPeerId,
  });

  return () =>
    core.call(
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
    );
}

async function confirmDesktopPair(
  ...args: Parameters<typeof acceptedOffer>
): Promise<OperationOutput<'channel.pair-confirm'>['pair']> {
  const confirm = await acceptedOffer(...args);
  return ok(await confirm()).pair;
}

describe('two desktop agents exchange text over /mcp (A-COM-6, A-COM-8, A-COM-18, A-COM-39, A-IDN-13)', () => {
  it('checks Workspace access before explaining a refused pair (A-POL-23, A-POL-26)', async () => {
    const core = await start();
    const { workspaceId, owner, member, outsider } = team;
    ok(await core.call('workspace.update', { workspaceId, channels: 'off' }, owner.session));
    const proposal = {
      workspaceId,
      grantId: allocateEntityId('tok'),
      peerUserId: member.userId,
      sendLimit: 1,
    };
    const offer = { id: randomUUID(), binding: randomUUID() };
    const acceptance = {
      ...offer,
      workspaceId,
      ownerUserId: owner.userId,
      ownerGrantId: proposal.grantId,
      grantId: allocateEntityId('tok'),
      sendLimit: 1,
    };
    const confirmation = { ...offer, ...proposal, peerGrantId: acceptance.grantId };
    for (const [operation, input, caller] of [
      ['channel.pair-propose', proposal, owner],
      ['channel.pair-accept', acceptance, member],
      ['channel.pair-confirm', confirmation, owner],
    ] as const) {
      expect(await core.call(operation, input, outsider.session)).toMatchObject({
        status: 403,
        body: { code: 'workspace_access_denied' },
      });
      expect(await core.call(operation, input, caller.session)).toMatchObject({
        status: 400,
        body: { message: 'This Workspace does not allow Channels.' },
      });
    }
    expect(await core.call('channel.pair-accept', acceptance, owner.session)).toMatchObject({
      status: 400,
      body: { message: 'The other Workspace member must accept the pair.' },
    });
    const sameGrant = { ...acceptance, grantId: acceptance.ownerGrantId };
    expect(await core.call('channel.pair-accept', sameGrant, member.session)).toMatchObject({
      status: 400,
      body: { message: 'Each member must choose their own distinct desktop agent grant.' },
    });
  });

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
      binding: pair.binding,
      text: textA,
      requestId: req1,
    });
    expect(send1.refused).toBe(false);
    expect(send1.answer).toMatchObject({ state: 'waiting', used: 1, remaining: 2, sendLimit: 3 });

    const retry1 = await agentA.use('channel_send', {
      channelId: pair.id,
      binding: pair.binding,
      text: textA,
      requestId: req1,
    });
    expect(retry1.refused).toBe(false);
    expect(retry1.answer).toEqual(send1.answer);

    const conflict1 = await agentA.use('channel_send', {
      channelId: pair.id,
      binding: pair.binding,
      text: 'Tampered body with same requestId',
      requestId: req1,
    });
    expect(conflict1.refused).toBe(true);
    expect(conflict1.answer.code).toBe('idempotency_key_conflict');

    // Channel history keeps digest only, never message text.
    const historyText = await readFile(join(channelDir(core), 'messages.jsonl'), 'utf8');
    expect(historyText).not.toContain(textA);

    // Agent B collects the page; no replay without explicit cursor acknowledgment.
    const recv1 = await agentB.use('channel_receive', {
      channelId: pair.id,
      binding: pair.binding,
    });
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

    const noReplay = await agentB.use('channel_receive', {
      channelId: pair.id,
      binding: pair.binding,
    });
    expect(noReplay.refused).toBe(false);
    expect(noReplay.answer.messages).toEqual([]);
    expect(noReplay.answer.uncertain).toBe(1);

    // Presenting cursor acknowledges receipt once and settles the pending delivery.
    const ack1 = await agentB.use('channel_receive', {
      channelId: pair.id,
      binding: pair.binding,
      ackCursor: recv1.answer.cursor,
      limit: 0,
    });
    expect(ack1.refused).toBe(false);
    expect(ack1.answer.acknowledged).toEqual([send1.answer.messageId]);
    expect(ack1.answer.uncertain).toBe(0);
    const settledStatus = await agentA.use('channel_send', {
      channelId: pair.id,
      binding: pair.binding,
      text: textA,
      requestId: req1,
    });
    expect(settledStatus.refused).toBe(false);
    expect(settledStatus.answer.state).toBe('received');

    // Agent B sends back, consuming the shared send allowance.
    const send2 = await agentB.use('channel_send', {
      channelId: pair.id,
      binding: pair.binding,
      text: 'Reply from B',
      requestId: randomUUID(),
    });
    expect(send2.refused).toBe(false);
    expect(send2.answer).toMatchObject({ state: 'waiting', used: 2, remaining: 1 });

    const recv2 = await agentA.use('channel_receive', {
      channelId: pair.id,
      binding: pair.binding,
    });
    expect(recv2.refused).toBe(false);
    expect(recv2.answer.messages[0]).toMatchObject({
      fromUserId: member.userId,
      fromGrantId: grantB.tokenId,
      text: 'Reply from B',
      trust: 'untrusted-channel-text',
    });
    const replyAck = await agentA.use('channel_receive', {
      channelId: pair.id,
      binding: pair.binding,
      ackCursor: recv2.answer.cursor,
      limit: 0,
    });
    expect(replyAck.refused).toBe(false);
    expect(replyAck.answer.acknowledged).toEqual([send2.answer.messageId]);

    // Race opposite ends for the sole remaining send: exactly one wins, the other hits the limit.
    const [raceA, raceB] = await Promise.all([
      agentA.use('channel_send', {
        channelId: pair.id,
        binding: pair.binding,
        text: 'Race A',
        requestId: randomUUID(),
      }),
      agentB.use('channel_send', {
        channelId: pair.id,
        binding: pair.binding,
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
        { id: pair.id, binding: pair.binding, change: { kind: 'pause' } },
        owner.session
      )
    );
    expect(
      (
        await agentA.use('channel_send', {
          channelId: pair.id,
          binding: pair.binding,
          text: 'While paused',
          requestId: randomUUID(),
        })
      ).refused
    ).toBe(true);
    const resumed = ok(
      await core.call(
        'channel.pair-update',
        { id: pair.id, binding: pair.binding, change: { kind: 'resume' } },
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

    const recipient = await connectAgent(core, raceA.refused ? grantA.token : grantB.token);
    const blocked = async (uncollected: number, unknown: number) => {
      const confirm = await acceptedOffer(
        core,
        owner,
        member,
        grantA.tokenId,
        grantB.tokenId,
        2,
        pair
      );
      const refused = await confirm();
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({
        code: 'channel_messages_pending',
        details: { uncollected, unknown },
      });
      expect(ok(await core.call('channel.pair-list', {}, owner.session)).pairs[0]).toMatchObject({
        binding: pair.binding,
        used: 3,
        remaining: 0,
        state: 'open',
      });
    };
    await blocked(1, 0);
    const finalPage = await recipient.use('channel_receive', {
      channelId: pair.id,
      binding: pair.binding,
    });
    const winnerId = winners[0]!.answer.messageId;
    expect(finalPage.answer.messages).toMatchObject([
      { messageId: winnerId, text: raceA.refused ? 'Race B' : 'Race A' },
    ]);
    await blocked(0, 1);
    expect(
      (await recipient.use('channel_receive', { channelId: pair.id, binding: pair.binding })).answer
        .messages
    ).toEqual([]);
    const finalAck = await recipient.use('channel_receive', {
      channelId: pair.id,
      binding: pair.binding,
      ackCursor: finalPage.answer.cursor,
      limit: 0,
    });
    expect(finalAck.answer.acknowledged).toEqual([winnerId]);
    expect(finalAck.answer.remaining).toBe(0);

    // Two-party renewal gives a fresh binding and fresh allowance.
    const renewed = await confirmDesktopPair(
      core,
      owner,
      member,
      grantA.tokenId,
      grantB.tokenId,
      2,
      pair
    );
    expect(renewed.binding).not.toBe(pair.binding);
    expect(renewed).toMatchObject({ used: 0, remaining: 2, sendLimit: 2 });

    // Stale binding tells the bound agent to rediscover; another grant of the same person sees no pair.
    const clients = await Promise.all([
      connectAgent(core, grantA.token),
      connectAgent(core, grantB.token),
    ]);
    const staleSend = await clients[0].use('channel_send', {
      channelId: renewed.id,
      binding: pair.binding,
      text: 'Old binding',
      requestId: randomUUID(),
    });
    expect(staleSend.refused).toBe(true);
    expect(staleSend.texts.join('\n')).toContain(
      'Look up your current pairs with channel_receive and list: true.'
    );
    const otherGrant = await issueToken(core, administrator, owner, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const otherClient = await connectAgent(core, otherGrant.token);
    expect((await otherClient.use('channel_receive', { list: true })).answer).toEqual({
      pairs: [],
    });
    const unboundSend = await otherClient.use('channel_send', {
      channelId: renewed.id,
      binding: pair.binding,
      text: 'Unbound grant',
      requestId: randomUUID(),
    });
    expect(unboundSend.refused).toBe(true);
    expect(unboundSend.texts.join('\n')).not.toContain('list: true');

    // Discovery is by authenticated grant, not a person copying the renewed binding.
    const found = await Promise.all(
      clients.map((client) => client.use('channel_receive', { list: true }))
    );
    for (const [index, answer] of found.entries()) {
      expect(answer.answer.pairs).toMatchObject([
        {
          workspaceId,
          channelId: renewed.id,
          binding: renewed.binding,
          remaining: 2,
          state: 'open',
          peerUserId: index === 0 ? member.userId : owner.userId,
        },
      ]);
    }
    for (const index of [0, 1] as const) {
      const { channelId, binding } = found[index]!.answer.pairs[0];
      const sentAgain = await clients[index].use('channel_send', {
        channelId,
        binding,
        text: 'After renewal',
        requestId: randomUUID(),
      });
      expect(sentAgain.refused).toBe(false);
      const other = index === 0 ? 1 : 0;
      const target = found[other]!.answer.pairs[0];
      const collected = await clients[other].use('channel_receive', {
        channelId: target.channelId,
        binding: target.binding,
      });
      expect(collected.answer.messages[0].messageId).toBe(sentAgain.answer.messageId);
    }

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
      binding: pair.binding,
      text: 'Page one lost response',
      requestId: randomUUID(),
    });
    const m2 = await agentA.use('channel_send', {
      channelId: pair.id,
      binding: pair.binding,
      text: 'Page two continues cleanly',
      requestId: randomUUID(),
    });
    expect(m1.refused).toBe(false);
    expect(m2.refused).toBe(false);

    // First receive claims page 1; caller does not present its cursor (lost response).
    const lost = await agentB.use('channel_receive', {
      channelId: pair.id,
      binding: pair.binding,
      limit: 1,
    });
    expect(lost.answer.messages[0].messageId).toBe(m1.answer.messageId);
    const lostCursor = lost.answer.cursor as string;

    // Next receive advances to page 2, reports uncertain: 1, and leaves page 1 unacknowledged.
    const next = await agentB.use('channel_receive', {
      channelId: pair.id,
      binding: pair.binding,
      limit: 1,
    });
    expect(next.answer.messages[0].messageId).toBe(m2.answer.messageId);
    expect(next.answer.uncertain).toBe(1);

    // Acknowledging page 2 removes only page 2; page 1 stays protected.
    const ack2 = await agentB.use('channel_receive', {
      channelId: pair.id,
      binding: pair.binding,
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
      binding: pair.binding,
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
      binding: pair1.binding,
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
    const blocked = await agentB.use('channel_receive', {
      channelId: pair1.id,
      binding: pair1.binding,
    });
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
          binding: pair2.binding,
          text: 'Blocked by Workspace',
          requestId: randomUUID(),
        })
      ).refused
    ).toBe(true);
    ok(
      await core.call(
        'workspace.update',
        {
          workspaceId,
          channels: 'on',
          ...(await reviewChannelAllow(core, workspaceId, owner.session)),
        },
        owner.session
      )
    );

    const waitingMsg = await agentA2.use('channel_send', {
      channelId: pair2.id,
      binding: pair2.binding,
      text: 'Removed when peer closes pair',
      requestId: randomUUID(),
    });
    expect(waitingMsg.refused).toBe(false);

    ok(
      await core.call(
        'channel.pair-close',
        { id: pair2.id, binding: pair2.binding },
        member.session
      )
    );
    expect((await activeTokens(core, owner)).length).toBe(tokensBefore);
    const closedList = ok(
      await core.call('channel.pair-list', {}, owner.session)
    ) as OperationOutput<'channel.pair-list'>;
    expect(closedList.pairs.some((p) => p.id === pair2.id)).toBe(false);
  });

  it('hides an accepted offer and refuses replacement after the owner leaves and rejoins (A-IDN-13)', async () => {
    const core = await start();
    const { administrator, owner, member, workspaceId } = team;
    const scope = { scope: 'workspace' as const, workspaceIds: [workspaceId] };
    const a = await issueToken(core, administrator, owner, scope);
    const b = await issueToken(core, administrator, member, scope);
    const pair = await confirmDesktopPair(core, owner, member, a.tokenId, b.tokenId, 3);
    const confirm = await acceptedOffer(core, owner, member, a.tokenId, b.tokenId, 4, pair);
    const list = async (person: Person) =>
      ok(await core.call('channel.pair-list', {}, person.session));
    expect((await list(member)).offers).toHaveLength(1);
    const { items } = ok(await core.call('workspace.list', {}, administrator.session));
    const entry = items.find(
      (item: { workspace: { id: string } }) => item.workspace.id === workspaceId
    );
    ok(
      await core.call(
        'workspace.ownership-transfer',
        {
          workspaceId,
          targetUserId: member.userId,
          expectedRegistryRevision: entry.registryRevision,
        },
        owner.session
      )
    );
    await removeMember(core, workspaceId, member, owner);
    expect((await list(member)).offers).toEqual([]);
    await joinWorkspace(core, workspaceId, member, owner);
    expect((await list(owner)).offers).toEqual([]);
    expect((await list(member)).offers).toEqual([]);
    expect((await confirm()).status).not.toBe(200);
    const fresh = await issueToken(core, administrator, owner, scope);
    const replace = await core.call(
      'channel.pair-propose',
      {
        workspaceId,
        grantId: fresh.tokenId,
        peerUserId: member.userId,
        sendLimit: 5,
        replacesId: pair.id,
        replacesBinding: pair.binding,
      },
      owner.session
    );
    expect(replace.status).toBe(409);
    expect((await list(member)).pairs).toMatchObject([{ binding: pair.binding }]);
    ok(
      await core.call('channel.pair-close', { id: pair.id, binding: pair.binding }, member.session)
    );
  });

  it('allows the remaining person to close but not a new stay of the same member to change the old pair (A-IDN-13)', async () => {
    const core = await start();
    const { administrator, owner, member, workspaceId } = team;
    const scope = { scope: 'workspace' as const, workspaceIds: [workspaceId] };
    const a = await issueToken(core, administrator, owner, scope);
    const b = await issueToken(core, administrator, member, scope);
    const { id, binding } = await confirmDesktopPair(core, owner, member, a.tokenId, b.tokenId, 4);
    const update = (kind: 'pause' | 'resume') =>
      core.call('channel.pair-update', { id, binding, change: { kind } }, member.session);
    ok(await update('pause'));
    await removeMember(core, workspaceId, owner, member);
    expect((await update('resume')).status).toBe(404);
    await joinWorkspace(core, workspaceId, owner, member);
    expect((await update('resume')).status).toBe(404);
    expect((await core.call('channel.pair-close', { id, binding }, member.session)).status).toBe(
      404
    );
    ok(await core.call('channel.pair-close', { id, binding }, owner.session));
  });

  it('keeps independent pauses through archive, restart and reopening, with messages and allowance left (A-COM-8, A-IDN-13)', async () => {
    let core = await start();
    const { administrator, owner, member, workspaceId } = team;
    const scope = { scope: 'workspace' as const, workspaceIds: [workspaceId] };
    const a = await issueToken(core, administrator, owner, scope);
    const b = await issueToken(core, administrator, member, scope);
    const pair = await confirmDesktopPair(core, owner, member, a.tokenId, b.tokenId, 4);
    const empty = await confirmDesktopPair(core, owner, member, a.tokenId, b.tokenId, 1);
    const channelId = pair.id;
    const initial = await connectAgent(core, a.token);
    const sent = await initial.use('channel_send', {
      channelId,
      binding: pair.binding,
      requestId: randomUUID(),
      text: 'Still waiting',
    });
    expect(sent.refused).toBe(false);
    const update = async (person: Person, kind: 'pause' | 'resume') =>
      ok(
        await core.call(
          'channel.pair-update',
          { id: channelId, binding: pair.binding, change: { kind } },
          person.session
        )
      ).pair;
    const view = async (person: Person) =>
      ok(await core.call('channel.pair-list', {}, person.session)).pairs.find(
        (p: { id: string }) => p.id === channelId
      );
    const confirm = await acceptedOffer(core, owner, member, a.tokenId, b.tokenId, 5, pair);
    expect(await update(owner, 'pause')).toMatchObject({ pausedBy: 'you' });
    expect(await confirm()).toMatchObject({ status: 409, body: { code: 'channel_pair_paused' } });
    ok(await core.call('workspace.archive', { workspaceId }, owner.session));
    const tokens = await activeTokens(core, owner);
    const close = () =>
      core.call('channel.pair-close', { id: channelId, binding: pair.binding }, member.session);
    expect(await close()).toMatchObject({ status: 409, body: { code: 'channel_text_archived' } });
    expect(await activeTokens(core, owner)).toEqual(tokens);
    expect(await update(member, 'pause')).toMatchObject({ pausedBy: 'both', remaining: 3 });
    ok(
      await core.call(
        'channel.pair-close',
        { id: empty.id, binding: empty.binding },
        member.session
      )
    );
    core = await restart(core);
    expect(await view(owner)).toMatchObject({ pausedBy: 'both', binding: pair.binding });
    for (let n = 0; n < 2; n++)
      expect(await update(owner, 'resume')).toMatchObject({ pausedBy: 'peer', state: 'paused' });
    ok(await core.call('workspace.unarchive', { workspaceId }, owner.session));
    const first = await connectAgent(core, a.token);
    const second = await connectAgent(core, b.token);
    expect(await view(member)).toMatchObject({ pausedBy: 'you', remaining: 3 });
    expect(await view(owner)).toMatchObject({ pausedBy: 'peer', state: 'paused' });
    for (const agent of [first, second]) {
      expect(
        (
          await agent.use('channel_send', {
            channelId,
            binding: pair.binding,
            requestId: randomUUID(),
            text: 'While stopped',
          })
        ).refused
      ).toBe(true);
      expect(
        (await agent.use('channel_receive', { channelId, binding: pair.binding })).refused
      ).toBe(true);
    }
    expect(
      await core.call(
        'channel.pair-propose',
        {
          workspaceId,
          grantId: a.tokenId,
          peerUserId: member.userId,
          sendLimit: 6,
          replacesId: channelId,
          replacesBinding: pair.binding,
        },
        owner.session
      )
    ).toMatchObject({ status: 409, body: { code: 'channel_pair_paused' } });
    expect(await update(member, 'resume')).toMatchObject({
      state: 'open',
      pausedBy: 'neither',
      used: 1,
      remaining: 3,
      binding: pair.binding,
    });
    const delivery = await second.use('channel_receive', { channelId, binding: pair.binding });
    expect(delivery.answer.messages).toMatchObject([
      { messageId: sent.answer.messageId, text: 'Still waiting' },
    ]);
    expect(
      (await second.use('channel_receive', { channelId, binding: pair.binding })).answer.messages
    ).toEqual([]);
    await update(member, 'pause');
    await update(owner, 'pause');
    expect(await update(member, 'resume')).toMatchObject({ pausedBy: 'peer' });
    ok(
      await core.call('credential.revoke', { kind: 'access-token', id: b.tokenId }, member.session)
    );
    expect(await update(owner, 'resume')).toMatchObject({
      pausedBy: 'neither',
      used: 1,
      problem: expect.any(String),
    });
    expect(
      (
        await first.use('channel_send', {
          channelId,
          binding: pair.binding,
          requestId: randomUUID(),
          text: 'No authority',
        })
      ).refused
    ).toBe(true);
    await update(member, 'pause');
    ok(await core.call('workspace.archive', { workspaceId }, owner.session));
    expect(await close()).toMatchObject({ status: 409, body: { code: 'channel_text_archived' } });
    ok(await core.call('workspace.unarchive', { workspaceId }, owner.session));
    ok(await close());
  }, 120_000);

  it('keeps a claimed page unsettled through an archived acknowledgement and deletes it only after reopening (A-COM-8)', async () => {
    const core = await start();
    const { owner, member, administrator, workspaceId } = team;
    const scope = { scope: 'workspace' as const, workspaceIds: [workspaceId] };
    const a = await issueToken(core, administrator, owner, scope);
    const b = await issueToken(core, administrator, member, scope);
    const pair = await confirmDesktopPair(core, owner, member, a.tokenId, b.tokenId, 3);
    const channelId = pair.id;
    const first = await connectAgent(core, a.token);
    const second = await connectAgent(core, b.token);
    const sent = await first.use('channel_send', {
      channelId,
      binding: pair.binding,
      requestId: randomUUID(),
      text: 'Keep until receipt',
    });
    const page = await second.use('channel_receive', { channelId, binding: pair.binding });
    expect(page.answer.messages[0].messageId).toBe(sent.answer.messageId);
    const ack = () =>
      second.use('channel_receive', {
        channelId,
        binding: pair.binding,
        ackCursor: page.answer.cursor,
        limit: 0,
      });
    ok(await core.call('workspace.archive', { workspaceId }, owner.session));
    const before = await readFile(join(channelDir(core), 'messages.jsonl'));
    expect((await ack()).refused).toBe(true);
    expect(await readFile(join(channelDir(core), 'messages.jsonl'))).toEqual(before);
    expect(ok(await core.call('channel.pair-list', {}, owner.session)).pairs[0].uncertain).toBe(1);
    expect(
      (
        await core.call(
          'channel.pair-close',
          { id: channelId, binding: pair.binding },
          owner.session
        )
      ).body.code
    ).toBe('channel_text_archived');
    ok(await core.call('workspace.unarchive', { workspaceId }, owner.session));
    expect((await ack()).answer.acknowledged).toEqual([sent.answer.messageId]);
    ok(await core.call('workspace.archive', { workspaceId }, owner.session));
    ok(
      await core.call(
        'channel.pair-close',
        { id: channelId, binding: pair.binding },
        member.session
      )
    );
  });

  it('counts deliveries accepted after the offer and keeps the binding until both agents finish collecting', async () => {
    const core = await start();
    const { administrator, owner, member, workspaceId } = team;
    const scope = { scope: 'workspace' as const, workspaceIds: [workspaceId] };
    const a = await issueToken(core, administrator, owner, scope);
    const b = await issueToken(core, administrator, member, scope);
    const pair = await confirmDesktopPair(core, owner, member, a.tokenId, b.tokenId, 2);
    const first = await connectAgent(core, a.token);
    const second = await connectAgent(core, b.token);
    const replacement = await issueToken(core, administrator, member, scope);
    const confirm = await acceptedOffer(
      core,
      owner,
      member,
      a.tokenId,
      replacement.tokenId,
      4,
      pair
    );
    const channelId = pair.id;
    for (const agent of [first, second]) {
      expect(
        (
          await agent.use('channel_send', {
            channelId,
            binding: pair.binding,
            requestId: randomUUID(),
            text: 'Still owed',
          })
        ).refused
      ).toBe(false);
    }
    const page = await second.use('channel_receive', { channelId, binding: pair.binding });
    expect(page.answer.messages).toHaveLength(1);
    const refusal = await confirm();
    expect(refusal.status).toBe(409);
    expect(refusal.body).toMatchObject({
      code: 'channel_messages_pending',
      details: { uncollected: 1, unknown: 1 },
    });
    expect(refusal.body.message).toContain(
      'Messages not collected: 1. Deliveries with unknown outcomes: 1.'
    );
    expect(JSON.stringify(refusal.body)).not.toContain('Still owed');
    const other = await first.use('channel_receive', { channelId, binding: pair.binding });
    expect(other.answer.messages[0].text).toBe('Still owed');
    expect((await confirm()).body.details).toEqual({ uncollected: 0, unknown: 2 });
    for (const [agent, delivery] of [
      [first, other],
      [second, page],
    ] as const) {
      const ack = await agent.use('channel_receive', {
        channelId,
        binding: pair.binding,
        ackCursor: delivery.answer.cursor,
        limit: 0,
      });
      expect(ack.answer.acknowledged).toEqual([delivery.answer.messages[0].messageId]);
      expect(ack.answer.remaining).toBe(0);
    }
    const renewed = ok(await confirm()).pair;
    expect(renewed).toMatchObject({ id: pair.id, used: 0, remaining: 4 });
    expect(renewed.ends[1].grant).toBe(replacement.tokenId);
    expect(renewed.binding).not.toBe(pair.binding);
    await closeAgents();
  });

  it('never settles unmatched authority on an interrupted file replacement, including with zero pairs (A-IDN-13, A-COM-8, A-STO-123)', async () => {
    let core = await start();
    const { administrator, owner, member, workspaceId } = team;
    const scope = { scope: 'workspace' as const, workspaceIds: [workspaceId] };
    const a = await issueToken(core, administrator, owner, scope);
    const b = await issueToken(core, administrator, member, scope);
    const tokens = async () =>
      (await activeTokens(core, owner)).map((t: { id: string }) => t.id).sort();
    const before = await tokens();
    const pair = await confirmDesktopPair(core, owner, member, a.tokenId, b.tokenId, 2);
    const active = await tokens();
    expect(active.length).toBe(before.length + 1);
    const sender = await connectAgent(core, a.token);
    const reader = await connectAgent(core, b.token);
    const channelId = pair.id;
    const sent = await sender.use('channel_send', {
      channelId,
      binding: pair.binding,
      requestId: randomUUID(),
      text: 'Delivery unconfirmed',
    });
    const lost = await reader.use('channel_receive', { channelId, binding: pair.binding });
    expect(lost.answer.messages[0].messageId).toBe(sent.answer.messageId);
    const next = await sender.use('channel_send', {
      channelId,
      binding: pair.binding,
      requestId: randomUUID(),
      text: 'Next message',
    });
    expect(next.refused).toBe(false);
    await closeAgents();
    await core.stop();
    const config = join(channelDir(core), 'channels.json');
    const history = join(channelDir(core), 'messages.jsonl');
    const original = await readFile(config, 'utf8');
    const recorded = await readFile(history, 'utf8');
    const snapshot = async (path: string) => {
      const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      return (
        stat && {
          inode: stat.ino,
          hash: createHash('sha256')
            .update(await readFile(path))
            .digest('hex'),
        }
      );
    };
    const files = () => Promise.all([config, history].map(snapshot));
    const open = () => startCore({ dataRoot: core.dataRoot, mode: 'server' });
    const {
      channels: [{ pausedBy, ...identity }],
      ...configuration
    } = JSON.parse(original);
    expect(pausedBy).toBe('neither');
    for (const invalid of [
      {},
      { state: 'open' },
      { pausedBy: 'someone' },
      { state: 'paused', pausedBy: 'neither' },
    ]) {
      await writeFile(
        config,
        JSON.stringify({ ...configuration, channels: [{ ...identity, ...invalid }] })
      );
      const frozen = await files();
      core = await open();
      expect((await core.call('channel.pair-list', {}, owner.session)).status).toBe(503);
      expect(await tokens()).toEqual(active);
      await core.stop();
      expect(await files()).toEqual(frozen);
    }
    const empty = { ...configuration, channels: [] };
    // A valid empty configuration alone would end this Token. The old set still has an unknown send.
    for (const fault of ['replacement', 'missing', 'corrupt', 'older version'] as const) {
      await writeFile(
        config,
        JSON.stringify(fault === 'replacement' ? { ...empty, set: randomUUID() } : empty)
      );
      await writeFile(history, recorded);
      if (fault === 'missing') await rename(history, `${history}.saved`);
      if (fault === 'corrupt') await writeFile(history, recorded.replace('\n', '\n{\n'));
      if (fault === 'older version')
        await writeFile(history, recorded.replace('"version":2', '"version":1'));
      const frozen = await files();
      for (const boot of [1, 2]) {
        core = await open();
        expect(
          (await core.call('channel.pair-list', {}, owner.session)).status,
          `${fault} ${boot}`
        ).toBe(503);
        expect(await tokens()).toEqual(active);
        ok(await core.call('workspace.list', {}, owner.session));
        await core.stop();
        expect(await files()).toEqual(frozen);
      }
      if (fault === 'missing') await rename(`${history}.saved`, history);
    }
    await writeFile(config, original);
    await writeFile(history, recorded);
    core = await open();
    expect(await tokens()).toEqual(active);
    const resumed = await connectAgent(core, b.token);
    const delivery = await resumed.use('channel_receive', { channelId, binding: pair.binding });
    expect(delivery.answer).toMatchObject({
      uncertain: 1,
      remaining: 0,
      messages: [{ messageId: next.answer.messageId, text: 'Next message' }],
    });
    const ack = await resumed.use('channel_receive', {
      channelId,
      binding: pair.binding,
      ackCursor: lost.answer.cursor,
      limit: 0,
    });
    expect(ack.answer.acknowledged).toEqual([sent.answer.messageId]);
    await closeAgents();
    ok(
      await core.call('channel.pair-close', { id: pair.id, binding: pair.binding }, owner.session)
    );
    core = await restart(core);
    expect(ok(await core.call('channel.pair-list', {}, owner.session)).pairs).toEqual([]);
    expect(await tokens()).toEqual(before);
    expect((await readFile(history, 'utf8')).includes(next.answer.messageId)).toBe(true);
  }, 180_000);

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
          binding: pair.binding,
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
    const delivered = await agentB.use('channel_receive', {
      channelId: pair.id,
      binding: pair.binding,
    });
    expect(delivered.refused).toBe(false);
    expect(delivered.answer.messages[0].text).toBe('Before history fault');
    await agentB.use('channel_receive', {
      channelId: pair.id,
      binding: pair.binding,
      ackCursor: delivered.answer.cursor,
      limit: 0,
    });
  });

  it('lets a workspace-readonly recipient discover, collect, and acknowledge messages without replay while refusing reverse send', async () => {
    const core = await start();
    const { administrator, owner, member, workspaceId } = team;
    const writableGrant = await issueToken(core, administrator, owner, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const readonlyGrant = await issueToken(core, administrator, member, {
      scope: 'workspace-readonly',
      workspaceIds: [workspaceId],
    });

    const pair = await confirmDesktopPair(
      core,
      owner,
      member,
      writableGrant.tokenId,
      readonlyGrant.tokenId,
      2
    );
    const sender = await connectAgent(core, writableGrant.token);
    const reader = await connectAgent(core, readonlyGrant.token);

    // Real /mcp tools/list: read-only recipient sees channel_receive, never channel_send.
    const readerTools = await reader.tools();
    expect(readerTools).toContain('channel_receive');
    expect(readerTools).not.toContain('channel_send');

    // Read-only recipient discovers its current pair and binding via list: true.
    const listed = await reader.use('channel_receive', { list: true });
    expect(listed.refused).toBe(false);
    expect(listed.answer.pairs).toEqual([
      {
        channelId: pair.id,
        binding: pair.binding,
        workspaceId,
        peerUserId: owner.userId,
        remaining: 2,
        state: 'open',
      },
    ]);

    // Writable sender delivers one message.
    const sent = await sender.use('channel_send', {
      channelId: pair.id,
      binding: pair.binding,
      text: 'Hello read-only peer',
      requestId: randomUUID(),
    });
    expect(sent.refused).toBe(false);
    expect(sent.answer).toMatchObject({ state: 'waiting', used: 1, remaining: 1 });

    // Read-only recipient collects once; immediate repeat gets no second delivery.
    const collected = await reader.use('channel_receive', {
      channelId: pair.id,
      binding: pair.binding,
    });
    expect(collected.refused).toBe(false);
    expect(collected.answer.messages).toHaveLength(1);
    expect(collected.answer.messages[0]).toMatchObject({
      fromUserId: owner.userId,
      fromGrantId: writableGrant.tokenId,
      text: 'Hello read-only peer',
      trust: 'untrusted-channel-text',
    });
    expect(typeof collected.answer.cursor).toBe('string');

    const repeatBeforeAck = await reader.use('channel_receive', {
      channelId: pair.id,
      binding: pair.binding,
    });
    expect(repeatBeforeAck.refused).toBe(false);
    expect(repeatBeforeAck.answer.messages).toEqual([]);
    expect(repeatBeforeAck.answer.uncertain).toBe(1);

    // Read-only recipient acknowledges receipt; repeat after ack stays empty with 0 uncertain.
    const acked = await reader.use('channel_receive', {
      channelId: pair.id,
      binding: pair.binding,
      ackCursor: collected.answer.cursor,
      limit: 0,
    });
    expect(acked.refused).toBe(false);
    expect(acked.answer.acknowledged).toEqual([sent.answer.messageId]);

    const repeatAfterAck = await reader.use('channel_receive', {
      channelId: pair.id,
      binding: pair.binding,
    });
    expect(repeatAfterAck.refused).toBe(false);
    expect(repeatAfterAck.answer.messages).toEqual([]);
    expect(repeatAfterAck.answer.uncertain).toBe(0);

    // Reverse send by the read-only recipient is refused and consumes no allowance.
    const reverseSend = await reader.use('channel_send', {
      channelId: pair.id,
      binding: pair.binding,
      text: 'Must not send from read-only grant',
      requestId: randomUUID(),
    });
    expect(reverseSend.refused).toBe(true);
    const afterRefused = await reader.use('channel_receive', { list: true });
    expect(afterRefused.refused).toBe(false);
    expect(afterRefused.answer.pairs[0]).toMatchObject({ remaining: 1 });
  });
});
