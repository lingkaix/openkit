import {
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { afterEach, describe, expect, it } from 'vitest';
import { type DesktopContext, type DesktopEnd, desktopCommands, PairOffers } from './desktop.js';
import { ChannelFiles } from './files.js';
import type { DesktopPair } from './records.js';

const dirs: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'channels-desktop-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const digestOf = (value: string) => `sha256:${sha256Hex(value)}`;
const messageKey = (grant: string, requestId: string) =>
  `sha256:${sha256CanonicalJson({ grant, requestId })}`;
const pageDigest = (channel: string, binding: string, recipient: string, cursor: string) =>
  `sha256:${sha256CanonicalJson({ channel, binding, recipient, cursor })}`;

const END_A: DesktopEnd = {
  kind: 'desktop',
  workspace: 'ws_1',
  user: 'usr_a',
  membership: 'mem_a',
  grant: 'tok_a',
};
const END_B: DesktopEnd = {
  kind: 'desktop',
  workspace: 'ws_1',
  user: 'usr_b',
  membership: 'mem_b',
  grant: 'tok_b',
};

function setup(dir = tempDir(), initialNow = Date.parse('2026-12-27T12:00:00.000Z')) {
  let clock = initialNow;
  const files = new ChannelFiles(dir, clock);
  const offers = new PairOffers();
  const ctx: DesktopContext = { files, offers, now: () => clock };
  return {
    dir,
    files,
    offers,
    ctx,
    advance: (ms: number) => {
      clock += ms;
    },
    confirmPair: (sendLimit: number, previous?: DesktopPair): DesktopPair => {
      const proposed = desktopCommands['pair-offer-propose'](ctx, {
        owner: END_A.user,
        workspace: END_A.workspace,
        first: END_A,
        peerUser: END_B.user,
        sendLimit,
        peerMembership: END_B.membership,
        ...(previous ? { replacesId: previous.id, replacesBinding: previous.binding } : {}),
      });
      if ('refused' in proposed) throw new Error(`propose failed: ${proposed.refused}`);
      const accepted = desktopCommands['pair-offer-accept'](ctx, {
        id: proposed.id,
        binding: proposed.binding,
        workspace: proposed.workspace,
        owner: proposed.owner,
        ownerGrant: proposed.first.grant,
        second: END_B,
        sendLimit: proposed.sendLimit,
      });
      if ('refused' in accepted) throw new Error(`accept failed: ${accepted.refused}`);
      const prepared = desktopCommands['pair-offer-prepare-confirm'](ctx, {
        id: accepted.id,
        binding: accepted.binding,
        owner: END_A.user,
        workspace: END_A.workspace,
        firstGrant: END_A.grant,
        firstMembership: END_A.membership,
        peerUser: END_B.user,
        peerGrant: END_B.grant,
        peerMembership: END_B.membership,
        sendLimit,
      });
      if ('refused' in prepared) throw new Error(`prepare failed: ${prepared.refused}`);
      expect(desktopCommands['pair-change'](ctx, prepared)).toBe(true);
      return prepared.next;
    },
  };
}

describe('desktop pair confirmation and pair-change guards', () => {
  it('requires both members to confirm the exact pair and limit, and discards offers on restart', () => {
    const first = setup();
    const proposed = desktopCommands['pair-offer-propose'](first.ctx, {
      owner: END_A.user,
      workspace: END_A.workspace,
      first: END_A,
      peerUser: END_B.user,
      peerMembership: END_B.membership,
      sendLimit: 4,
    });
    expect('refused' in proposed).toBe(false);
    if ('refused' in proposed) return;

    // Owner cannot confirm before peer accepts.
    expect(
      desktopCommands['pair-offer-prepare-confirm'](first.ctx, {
        id: proposed.id,
        binding: proposed.binding,
        owner: END_A.user,
        workspace: END_A.workspace,
        firstGrant: END_A.grant,
        firstMembership: END_A.membership,
        peerUser: END_B.user,
        peerGrant: END_B.grant,
        peerMembership: END_B.membership,
        sendLimit: 4,
      })
    ).toEqual({ refused: 'waiting' });

    // Mismatched limit or grant refuses peer acceptance.
    expect(
      desktopCommands['pair-offer-accept'](first.ctx, {
        id: proposed.id,
        binding: proposed.binding,
        workspace: END_A.workspace,
        owner: END_A.user,
        ownerGrant: END_A.grant,
        second: END_B,
        sendLimit: 5,
      })
    ).toEqual({ refused: 'changed' });

    expect(
      desktopCommands['pair-offer-accept'](first.ctx, {
        id: proposed.id,
        binding: proposed.binding,
        workspace: END_A.workspace,
        owner: END_A.user,
        ownerGrant: END_A.grant,
        second: { ...END_B, grant: END_A.grant },
        sendLimit: 4,
      })
    ).toEqual({ refused: 'changed' });

    const accepted = desktopCommands['pair-offer-accept'](first.ctx, {
      id: proposed.id,
      binding: proposed.binding,
      workspace: END_A.workspace,
      owner: END_A.user,
      ownerGrant: END_A.grant,
      second: END_B,
      sendLimit: 4,
    });
    expect('refused' in accepted).toBe(false);
    expect(desktopCommands['pair-offer-list'](first.ctx, { user: END_A.user })).toHaveLength(1);
    expect(desktopCommands['pair-offer-list'](first.ctx, { user: END_B.user })).toHaveLength(1);
    expect(desktopCommands['pair-offer-list'](first.ctx, { user: 'usr_c' })).toHaveLength(0);

    // Restart forgets provisional offer and leaves no stored pair.
    const restarted = setup(first.dir);
    expect(desktopCommands['pair-offer-list'](restarted.ctx, { user: END_A.user })).toEqual([]);
    expect(restarted.files.configuration.channels).toEqual([]);
  });

  it('rejects pair-change on exact mismatch, altered ends/limit with same binding, or reused binding with usage', () => {
    const env = setup();
    const pair = env.confirmPair(2);

    // Exact current record comparison catches altered sendLimit or pausedBy in current.
    expect(
      desktopCommands['pair-change'](env.ctx, {
        current: { ...pair, pausedBy: 'first' },
        next: { ...pair, pausedBy: 'neither' },
      })
    ).toEqual({ refused: 'changed' });

    // Altering sendLimit or ends without changing binding is refused.
    expect(
      desktopCommands['pair-change'](env.ctx, {
        current: pair,
        next: { ...pair, sendLimit: 10 },
      })
    ).toEqual({ refused: 'changed' });
    expect(
      desktopCommands['pair-change'](env.ctx, {
        current: pair,
        next: { ...pair, ends: [END_A, { ...END_B, grant: 'tok_b2' }] },
      })
    ).toEqual({ refused: 'changed' });

    // Record one send against pair.binding, then renew to a fresh binding.
    const msg = messageKey(END_A.grant, 'req-1');
    expect(
      desktopCommands['message-accept'](env.ctx, {
        message: msg,
        channel: pair.id,
        binding: pair.binding,
        generation: 1,
        sender: 'first',
        digest: digestOf('hello'),
      })
    ).toEqual({ message: msg, state: 'waiting', used: 1 });

    const offered = desktopCommands['pair-offer-propose'](env.ctx, {
      owner: END_A.user,
      workspace: END_A.workspace,
      first: END_A,
      peerUser: END_B.user,
      sendLimit: 2,
      replacesId: pair.id,
      replacesBinding: pair.binding,
      peerMembership: END_B.membership,
    });
    if ('refused' in offered) throw new Error(offered.refused);
    const { id, binding, workspace, owner, sendLimit } = offered;
    const terms = { id, binding, workspace, owner, sendLimit };
    expect(
      desktopCommands['pair-offer-accept'](env.ctx, {
        ...terms,
        ownerGrant: END_A.grant,
        second: END_B,
      })
    ).toMatchObject({ second: END_B });
    const prepare = () =>
      desktopCommands['pair-offer-prepare-confirm'](env.ctx, {
        ...terms,
        firstGrant: END_A.grant,
        firstMembership: END_A.membership,
        peerUser: END_B.user,
        peerGrant: END_B.grant,
        peerMembership: END_B.membership,
      });
    expect(prepare()).toEqual({ refused: 'pending', uncollected: 1, unknown: 0 });
    const proof = {
      id: pair.id,
      binding: pair.binding,
      sender: 'first' as const,
      page: pageDigest(pair.id, pair.binding, END_B.user, 'cursor'),
    };
    expect(desktopCommands['message-claim'](env.ctx, { ...proof, messages: [msg] })).toBe(true);
    expect(prepare()).toEqual({ refused: 'pending', uncollected: 0, unknown: 1 });
    expect(desktopCommands['pair-usage'](env.ctx, pair)).toEqual({ used: 1, uncertain: 1 });
    expect(desktopCommands['message-received'](env.ctx, proof)).toEqual({
      messages: [msg],
      settled: true,
    });
    const renewed = env.confirmPair(2, pair);
    expect(renewed.binding).not.toBe(pair.binding);
    expect(
      desktopCommands['pair-usage'](env.ctx, { id: renewed.id, binding: renewed.binding })
    ).toEqual({
      used: 0,
      uncertain: 0,
    });

    // Cannot revert back to the spent binding.
    expect(
      desktopCommands['pair-change'](env.ctx, {
        current: renewed,
        next: { ...renewed, binding: pair.binding },
      })
    ).toEqual({ refused: 'changed' });
  });
});

describe('serialized send allowance, deduplication, pages, loss, compaction and restart', () => {
  it('enforces shared allowance across opposite ends and rejects changed text or target conflicts', () => {
    const env = setup();
    const pairA = env.confirmPair(1);
    const pairB = env.confirmPair(5);

    const firstMsg = messageKey(END_A.grant, 'req-shared');
    const secondMsg = messageKey(END_B.grant, 'req-opposite');

    // First end takes the sole send; opposite end hits the shared limit.
    expect(
      desktopCommands['message-accept'](env.ctx, {
        message: firstMsg,
        channel: pairA.id,
        binding: pairA.binding,
        generation: 1,
        sender: 'first',
        digest: digestOf('only-one'),
      })
    ).toEqual({ message: firstMsg, state: 'waiting', used: 1 });

    expect(
      desktopCommands['message-accept'](env.ctx, {
        message: secondMsg,
        channel: pairA.id,
        binding: pairA.binding,
        generation: 1,
        sender: 'second',
        digest: digestOf('too-late'),
      })
    ).toEqual({ refused: 'limit' });

    // Identical retry returns the original receipt without charging again.
    expect(
      desktopCommands['message-accept'](env.ctx, {
        message: firstMsg,
        channel: pairA.id,
        binding: pairA.binding,
        generation: 1,
        sender: 'first',
        digest: digestOf('only-one'),
      })
    ).toEqual({ message: firstMsg, state: 'waiting', used: 1 });

    // Same requestId with changed text conflicts.
    expect(
      desktopCommands['message-accept'](env.ctx, {
        message: firstMsg,
        channel: pairA.id,
        binding: pairA.binding,
        generation: 1,
        sender: 'first',
        digest: digestOf('different-text'),
      })
    ).toEqual({ refused: 'conflict' });

    // Same requestId directed to a different pair conflicts (A-COM-6).
    expect(
      desktopCommands['message-accept'](env.ctx, {
        message: firstMsg,
        channel: pairB.id,
        binding: pairB.binding,
        generation: 1,
        sender: 'first',
        digest: digestOf('only-one'),
      })
    ).toEqual({ refused: 'conflict' });

    // Same requestId with different generation conflicts.
    expect(
      desktopCommands['message-accept'](env.ctx, {
        message: firstMsg,
        channel: pairA.id,
        binding: pairA.binding,
        generation: 2,
        sender: 'first',
        digest: digestOf('only-one'),
      })
    ).toEqual({ refused: 'conflict' });

    // Pausing and resuming retains usage and does not replenish sendLimit.
    const paused: DesktopPair = { ...pairA, pausedBy: 'first' };
    expect(desktopCommands['pair-change'](env.ctx, { current: pairA, next: paused })).toBe(true);
    expect(
      desktopCommands['message-peek'](env.ctx, {
        id: pairA.id,
        binding: pairA.binding,
        sender: 'first',
        limit: 5,
      })
    ).toEqual({ refused: 'changed' });
    expect(desktopCommands['pair-change'](env.ctx, { current: paused, next: pairA })).toBe(true);
    expect(
      desktopCommands['pair-usage'](env.ctx, { id: pairA.id, binding: pairA.binding })
    ).toEqual({
      used: 1,
      uncertain: 0,
    });
  });

  it('claims bounded pages, advances past lost responses, settles late proof only for its page, and survives compaction and restart', () => {
    const env = setup();
    const pair = env.confirmPair(5);
    const m1 = messageKey(END_A.grant, 'req-1');
    const m2 = messageKey(END_A.grant, 'req-2');
    const m3 = messageKey(END_A.grant, 'req-3');
    const secretText = 'SUPER_SECRET_BODY_DO_NOT_LOG';

    for (const [id, text] of [
      [m1, `${secretText}-1`],
      [m2, `${secretText}-2`],
      [m3, `${secretText}-3`],
    ] as const) {
      expect(
        desktopCommands['message-accept'](env.ctx, {
          message: id,
          channel: pair.id,
          binding: pair.binding,
          generation: 1,
          sender: 'first',
          digest: digestOf(text),
        })
      ).toMatchObject({ message: id, state: 'waiting' });
    }

    // Recipient B peeks first page of 2 messages and claims them; response is then "lost".
    const peek1 = desktopCommands['message-peek'](env.ctx, {
      id: pair.id,
      binding: pair.binding,
      sender: 'first',
      limit: 2,
    });
    expect('refused' in peek1).toBe(false);
    if ('refused' in peek1) return;
    expect(peek1.messages.map((m) => m.message)).toEqual([m1, m2]);
    expect(peek1.uncertain).toBe(0);

    const p1 = pageDigest(pair.id, pair.binding, END_B.user, 'cursor-1');
    expect(
      desktopCommands['message-claim'](env.ctx, {
        id: pair.id,
        binding: pair.binding,
        sender: 'first',
        messages: [m1, m2],
        page: p1,
      })
    ).toBe(true);

    // Sender retrying m1 sees state 'unknown' (claimed, unacknowledged).
    expect(
      desktopCommands['message-check'](env.ctx, {
        message: m1,
        channel: pair.id,
        binding: pair.binding,
        generation: 1,
        sender: 'first',
        digest: digestOf(`${secretText}-1`),
      })
    ).toEqual({ message: m1, state: 'unknown', used: 3 });

    // Next peek advances past the two uncertain messages without replaying or acknowledging them.
    const peek2 = desktopCommands['message-peek'](env.ctx, {
      id: pair.id,
      binding: pair.binding,
      sender: 'first',
      limit: 5,
    });
    expect('refused' in peek2).toBe(false);
    if ('refused' in peek2) return;
    expect(peek2.messages.map((m) => m.message)).toEqual([m3]);
    expect(peek2.uncertain).toBe(2);

    const p2 = pageDigest(pair.id, pair.binding, END_B.user, 'cursor-2');
    expect(
      desktopCommands['message-claim'](env.ctx, {
        id: pair.id,
        binding: pair.binding,
        sender: 'first',
        messages: [m3],
        page: p2,
      })
    ).toBe(true);

    // Wrong direction (other recipient) cannot acknowledge p2.
    expect(
      desktopCommands['message-received'](env.ctx, {
        id: pair.id,
        binding: pair.binding,
        sender: 'second',
        page: p2,
      })
    ).toEqual({ refused: 'cursor' });

    // Settling p2 does NOT settle p1.
    expect(
      desktopCommands['message-received'](env.ctx, {
        id: pair.id,
        binding: pair.binding,
        sender: 'first',
        page: p2,
      })
    ).toEqual({ messages: [m3], settled: true });
    expect(
      desktopCommands['message-received'](env.ctx, {
        id: pair.id,
        binding: pair.binding,
        sender: 'first',
        page: p2,
      })
    ).toEqual({ messages: [m3], settled: false });

    // Compaction far in the future and restart preserve charges, receipts, and uncertain p1.
    env.advance(30 * 24 * 60 * 60_000);
    env.files.compact(env.ctx.now(), new Set());

    // Verify raw body text never entered Channel files.
    const configRaw = readFileSync(join(env.dir, 'channels.json'), 'utf8');
    const historyRaw = readFileSync(join(env.dir, 'messages.jsonl'), 'utf8');
    expect(configRaw).not.toContain(secretText);
    expect(historyRaw).not.toContain(secretText);

    const restarted = setup(env.dir, env.ctx.now());
    expect(
      desktopCommands['pair-usage'](restarted.ctx, { id: pair.id, binding: pair.binding })
    ).toEqual({ used: 3, uncertain: 2 });
    expect(desktopCommands['message-retained'](restarted.ctx, null).map((m) => m.message)).toEqual([
      m1,
      m2,
    ]);

    // Late proof of p1 settles p1 cleanly after restart.
    expect(
      desktopCommands['message-received'](restarted.ctx, {
        id: pair.id,
        binding: pair.binding,
        sender: 'first',
        page: p1,
      })
    ).toEqual({ messages: [m1, m2], settled: true });
    expect(desktopCommands['message-retained'](restarted.ctx, null)).toEqual([]);
    expect(
      desktopCommands['pair-usage'](restarted.ctx, { id: pair.id, binding: pair.binding })
    ).toEqual({ used: 3, uncertain: 0 });
  });

  it.each(['channels.json', 'messages.jsonl', 'both'])(
    'never initializes over a live set after loss of %s (A-COM-8)',
    (lost) => {
      const env = setup();
      const pair = env.confirmPair(2);
      const bound = { id: pair.id, binding: pair.binding };
      const message = messageKey(END_A.grant, 'lost');
      expect(
        desktopCommands['message-accept'](env.ctx, {
          channel: pair.id,
          binding: pair.binding,
          sender: 'first',
          message,
          generation: 1,
          digest: digestOf('waiting'),
        })
      ).toMatchObject({ used: 1 });
      expect(
        desktopCommands['message-claim'](env.ctx, {
          ...bound,
          sender: 'first',
          messages: [message],
          page: digestOf('page'),
        })
      ).toBe(true);
      const paths = ['channels.json', 'messages.jsonl'].map((file) => join(env.dir, file));
      const snapshot = () =>
        paths.map((path) => (existsSync(path) ? [statSync(path).ino, readFileSync(path)] : null));
      const before = snapshot();
      for (const path of paths)
        if (lost === 'both' || path.endsWith(lost)) renameSync(path, `${path}.held`);
      const damaged = snapshot();
      expect(() =>
        desktopCommands['pair-change'](env.ctx, {
          current: pair,
          next: { ...pair, pausedBy: 'first' },
        })
      ).toThrow();
      expect(snapshot()).toEqual(damaged);
      for (const path of paths) if (existsSync(`${path}.held`)) renameSync(`${path}.held`, path);
      expect(snapshot()).toEqual(before);
      const reopened = setup(env.dir);
      expect(desktopCommands['pair-usage'](reopened.ctx, bound)).toEqual({ used: 1, uncertain: 1 });
      expect(
        desktopCommands['message-peek'](reopened.ctx, { ...bound, sender: 'first', limit: 2 })
      ).toEqual({ messages: [], uncertain: 1 });
    }
  );

  it('rebuilds claims before partial or complete settlement of a page (A-COM-8)', () => {
    const env = setup();
    const pair = env.confirmPair(3);
    const page = digestOf('two');
    const first = messageKey(END_B.grant, 'one');
    const messages = [first, messageKey(END_B.grant, 'two')];
    const direction = { id: pair.id, binding: pair.binding, sender: 'second' as const };
    for (const message of messages)
      expect(
        desktopCommands['message-accept'](env.ctx, {
          channel: pair.id,
          binding: pair.binding,
          sender: 'second',
          message,
          generation: 1,
          digest: digestOf('text'),
        })
      ).toMatchObject({ state: 'waiting' });
    expect(desktopCommands['message-claim'](env.ctx, { ...direction, page, messages })).toBe(true);
    env.files.append({
      message: first,
      state: 'received',
      at: new Date(env.ctx.now()).toISOString(),
    });
    env.files.compact(env.ctx.now(), new Set());
    const next = setup(env.dir);
    expect(desktopCommands['pair-usage'](next.ctx, direction)).toEqual({ used: 2, uncertain: 1 });
    expect(desktopCommands['message-received'](next.ctx, { ...direction, page })).toEqual({
      messages,
      settled: true,
    });
    next.files.compact(next.ctx.now(), new Set());
    const restarted = setup(env.dir);
    expect(desktopCommands['pair-usage'](restarted.ctx, direction)).toEqual({
      used: 2,
      uncertain: 0,
    });
    expect(desktopCommands['message-received'](restarted.ctx, { ...direction, page })).toEqual({
      messages,
      settled: false,
    });
  });

  it('retains both local senders after a new grant and closure, refusing swapped or absent attribution (A-COM-18)', () => {
    const env = setup();
    const pair = env.confirmPair(2);
    for (const sender of ['first', 'second'] as const) {
      const end = sender === 'first' ? END_A : END_B;
      const message = messageKey(end.grant, 'original');
      const direction = { id: pair.id, binding: pair.binding, sender };
      const page = digestOf(sender);
      expect(
        desktopCommands['message-accept'](env.ctx, {
          channel: pair.id,
          binding: pair.binding,
          sender,
          message,
          generation: 1,
          digest: digestOf('original'),
        })
      ).toMatchObject({ state: 'waiting' });
      expect(
        desktopCommands['message-claim'](env.ctx, { ...direction, messages: [message], page })
      ).toBe(true);
      expect(desktopCommands['message-received'](env.ctx, { ...direction, page })).toEqual({
        messages: [message],
        settled: true,
      });
    }
    const path = join(env.dir, 'messages.jsonl');
    const healthy = readFileSync(path, 'utf8');
    for (const changed of [
      healthy.replace(`"senderUser":"${END_A.user}"`, `"senderUser":"${END_B.user}"`),
      healthy.replace(`"senderGrant":"${END_A.grant}"`, `"senderGrant":"${END_B.grant}"`),
      healthy.replace(`"senderGrant":"${END_A.grant}",`, ''),
      healthy.replace(`"senderUser":"${END_A.user}",`, ''),
    ]) {
      expect(changed).not.toBe(healthy);
      writeFileSync(path, changed);
      expect(() => setup(env.dir)).toThrow();
      expect(readFileSync(path, 'utf8')).toBe(changed);
    }
    writeFileSync(path, healthy);
    const next: DesktopPair = {
      ...pair,
      binding: 'next',
      ends: [END_A, { ...END_B, grant: 'tok_next' }],
    };
    expect(desktopCommands['pair-change'](env.ctx, { current: pair, next })).toBe(true);
    expect(desktopCommands['pair-change'](env.ctx, { current: next, next: null })).toBe(true);
    env.files.compact(env.ctx.now(), new Set());
    const restored = setup(env.dir);
    for (const end of [END_A, END_B])
      expect(
        restored.files.history.messages.get(messageKey(end.grant, 'original'))?.receipt
      ).toMatchObject({ senderUser: end.user, senderGrant: end.grant, binding: pair.binding });
  });

  it('supports pre-claim and post-claim refusal and blocks cursor settlement of refused pages', () => {
    const env = setup();
    const pair = env.confirmPair(4);
    const mPre = messageKey(END_A.grant, 'pre-refuse');
    const mPost = messageKey(END_A.grant, 'post-refuse');

    for (const id of [mPre, mPost]) {
      desktopCommands['message-accept'](env.ctx, {
        message: id,
        channel: pair.id,
        binding: pair.binding,
        generation: 1,
        sender: 'first',
        digest: digestOf(id),
      });
    }

    // Pre-claim refusal.
    expect(
      desktopCommands['message-refuse'](env.ctx, {
        id: pair.id,
        binding: pair.binding,
        sender: 'first',
        messages: [mPre],
      })
    ).toBe(true);

    // Post-claim pre-disclosure refusal.
    const p = pageDigest(pair.id, pair.binding, END_B.user, 'cursor-refused');
    expect(
      desktopCommands['message-claim'](env.ctx, {
        id: pair.id,
        binding: pair.binding,
        sender: 'first',
        messages: [mPost],
        page: p,
      })
    ).toBe(true);
    expect(
      desktopCommands['message-refuse'](env.ctx, {
        id: pair.id,
        binding: pair.binding,
        sender: 'first',
        messages: [mPost],
        page: p,
      })
    ).toBe(true);
    expect(
      desktopCommands['message-received'](env.ctx, {
        id: pair.id,
        binding: pair.binding,
        sender: 'first',
        page: p,
      })
    ).toEqual({ refused: 'cursor' });
    expect(desktopCommands['message-retained'](env.ctx, null)).toEqual([]);
  });
});
