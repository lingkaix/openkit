// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ChannelFiles } from './files.js';
import { Outgoing } from './outgoing.js';
import { HistoryEntrySchema, occurrence } from './records.js';
import { Sessions } from './sessions.js';

const start = Date.parse('2026-12-25T11:00:00Z');
const later = start + 8 * 24 * 60 * 60_000;
const at = new Date(start).toISOString();
const connection = 'connection';
const sent = { result: 'sent', text: null } as const;
const next = (session: string) => ({ session, after: 0, outcome: null }) as const;
const initialize = (session: string, replaces: string | null = null) =>
  ({
    session,
    replaces,
    program: { name: 'bridge', version: '1.0' },
    protocolVersion: 1,
    capabilities: { input: true, textLimit: 5000 },
  }) as const;
const agreed = { protocolVersion: 1, input: true, textLimit: 4000 };

function open(program = 'own') {
  const dir = mkdtempSync(join(tmpdir(), 'channels-'));
  const files = new ChannelFiles(dir, start);
  files.configure({
    ...files.configuration,
    connections: [
      {
        id: connection,
        program,
        owner: { kind: 'server' },
        by: 'owner',
        name: 'test',
        settings: {},
        account: null,
        held: null,
        enabled: true,
      },
    ],
  });
  const sessions = new Sessions(files, start);
  const session = randomUUID();
  expect(
    sessions.initialize(
      connection,
      initialize(session),
      start,
      program === 'own' ? undefined : session
    )
  ).toEqual(agreed);
  function claim(number: number) {
    files.append({
      out: `${session}/${number}`,
      for: `item-${number}`,
      channel: 'channel',
      binding: 'generation',
      state: 'sending',
      at,
    });
  }
  function restart(now = later) {
    const loaded = new ChannelFiles(dir, now);
    loaded.compact(now, new Set());
    const reopened = new ChannelFiles(dir, now);
    return { files: reopened, sessions: new Sessions(reopened, now) };
  }
  return { dir, files, sessions, session, claim, restart };
}

describe('One connection serves several Workspaces', () => {
  const inbox = { id: 'inbox', binding: 'first' };
  const source = { workspace: 'one', generation: 1, id: 'approval:request' };
  const item = occurrence(source);
  const notice = (original: typeof source) => ({
    item: occurrence(original),
    target: { ...inbox, source: original },
  });

  it('requires exactly the recorded inbox source, never a source on another kind of claim', () => {
    const claim = {
      out: `${randomUUID()}/1`,
      channel: inbox.id,
      binding: inbox.binding,
      state: 'sending',
      at,
    };
    expect(HistoryEntrySchema.safeParse({ ...claim, for: item, source }).success).toBe(true);
    expect(HistoryEntrySchema.safeParse({ ...claim, for: item }).success).toBe(false);
    expect(HistoryEntrySchema.safeParse({ ...claim, for: 'fixed', source }).success).toBe(false);
    for (const change of [
      { id: 'question:other' },
      { workspace: 'another' },
      { generation: 0 },
      { text: 'outside' },
    ]) {
      expect(
        HistoryEntrySchema.safeParse({ ...claim, for: item, source: { ...source, ...change } })
          .success
      ).toBe(false);
    }
  });

  it.each([1, 2])(
    'reopens a claim from generation one when discovery now reads generation %i',
    async (generation) => {
      const { files, sessions, session, restart } = open();
      const first = new Outgoing(connection, files, sessions, () => [notice(source)]);
      expect(
        await first.attempt(
          session,
          () => start,
          async () => 'released'
        )
      ).toBe(true);
      const reopened = restart(start + 1000);
      const discovered = { ...source, generation };
      const next = new Outgoing(connection, reopened.files, reopened.sessions, () => [
        notice(discovered),
      ]);
      expect(
        await next.attempt(
          session,
          () => start + 2000,
          async (claim) => {
            expect(claim).toMatchObject({ out: `${session}/1`, source });
            return 'source' in claim && claim.source.generation === generation
              ? 'released'
              : 'refused';
          }
        )
      ).toBe(generation === 1);
      if (generation === 1)
        reopened.sessions.poll(connection, { session, after: 1, outcome: sent }, start + 3000);
      else expect(reopened.files.history.attempts.get(item)?.[0]?.result?.state).toBe('unknown');
      expect(
        await next.attempt(
          session,
          () => start + 4000,
          async () => 'released'
        )
      ).toBe(false);
      expect(reopened.files.history.attempts.get(item)).toHaveLength(1);
    }
  );

  it.each(['undecided', 'refused'] as const)(
    'pauses only the withheld request across a minute of fresh reads and a restart (%s)',
    async (decision) => {
      const { files, sessions, session, restart } = open();
      let current = { files, sessions };
      let checks = 0;
      async function poll(second: number) {
        const next = new Outgoing(connection, current.files, current.sessions, () => [
          notice({ ...source }),
        ]);
        await next.attempt(
          session,
          () => start + second * 1000,
          async () => {
            checks++;
            return decision;
          }
        );
      }
      for (let second = 0; second < 60; second++) {
        if (second === 30) current = restart(start + 30_000);
        await poll(second);
      }
      expect(checks).toBe(1);
      const attempts = current.files.history.attempts.get(item)!;
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.result?.state).toBe('withheld');
      await poll(60);
      expect(checks).toBe(2);
      expect(attempts).toHaveLength(2);
    }
  );

  it.each([null, inbox])(
    'starts every pause after the check and never extends the original deadline (%j)',
    async (target) => {
      const { files, sessions, session, restart } = open();
      const waiting = () => [{ item: 'reply', target }];
      let now = start;
      const clock = () => now;
      const first = new Outgoing(connection, files, sessions, waiting);
      await first.attempt(session, clock, async () => {
        now += 5000;
        return 'undecided';
      });
      const reopened = restart(now + 10);
      const delivery = new Outgoing(connection, reopened.files, reopened.sessions, waiting);
      now += 59_999;
      expect(await delivery.attempt(session, clock, async () => 'released')).toBe(false);
      now++;
      const claimed = now;
      expect(await delivery.attempt(session, clock, async () => 'released')).toBe(true);
      await delivery.attempt(session, clock, async () => {
        now += 5000;
        return 'undecided';
      });
      now += 4999;
      expect(await delivery.attempt(session, clock, async () => 'released')).toBe(false);
      expect(delivery.retryAt).toBe(now + 1);
      now = claimed + 299_000;
      await delivery.attempt(session, clock, async () => 'undecided');
      now = claimed + 300_000;
      expect(await delivery.attempt(session, clock, async () => 'released')).toBe(false);
      expect(reopened.files.history.last.get(connection)?.sends.get(2)?.result?.state).toBe(
        'unknown'
      );
    }
  );

  it('ends an unreadable repeat five minutes from its original claim across restart and lets another Workspace send', async () => {
    const { files, sessions, session, restart } = open();
    const first = new Outgoing(connection, files, sessions, () => [notice(source)]);
    expect(
      await first.attempt(
        session,
        () => start,
        async () => 'released'
      )
    ).toBe(true);
    const reopened = restart(start + 240_000);
    const other = { ...source, workspace: 'two' };
    const next = new Outgoing(connection, reopened.files, reopened.sessions, () => [
      notice(source),
      notice(other),
    ]);
    const state = reopened.files.history.last.get(connection)!;
    expect(
      await next.attempt(
        session,
        () => start + 299_999,
        async () => 'undecided'
      )
    ).toBe(false);
    expect(state.open?.out).toBe(`${session}/1`);
    expect(
      await next.attempt(
        session,
        () => start + 300_000,
        async () => {
          throw new Error('The deadline cannot start another check');
        }
      )
    ).toBe(false);
    expect(state.sends.get(1)?.result?.state).toBe('unknown');
    expect(
      await next.attempt(
        session,
        () => start + 300_001,
        async (claim) => {
          expect(claim).toMatchObject({ out: `${session}/2`, source: other });
          return 'released';
        }
      )
    ).toBe(true);
    reopened.sessions.poll(connection, { session, after: 1, outcome: sent }, start + 300_002);
    expect(state.sends.get(1)?.result?.state).toBe('sent');
    expect(state.open?.out).toBe(`${session}/2`);
  });
  it('records the claim before checking, then tries another waiting item before a held Workspace', async () => {
    const { files, sessions, session } = open();
    const delivery = new Outgoing(connection, files, sessions, () => [
      notice(source),
      notice({ ...source, workspace: 'two' }),
    ]);
    expect(
      await delivery.attempt(
        session,
        () => start,
        async (claim) => {
          expect(files.history.last.get(connection)?.open).toEqual(claim);
          expect(claim.for).toBe(item);
          return 'undecided';
        }
      )
    ).toBe(false);
    expect(files.history.attempts.get(item)?.[0]?.result?.state).toBe('withheld');
    expect(
      await delivery.attempt(
        session,
        () => start + 1,
        async (claim) => {
          expect(claim.for).toBe(occurrence({ ...source, workspace: 'two' }));
          expect(claim.out).toBe(`${session}/2`);
          return 'released';
        }
      )
    ).toBe(true);
    sessions.poll(connection, { session, after: 2, outcome: sent }, start + 2);
    expect(
      await delivery.attempt(
        session,
        () => start + 60_000,
        async (claim) => {
          expect(claim.for).toBe(item);
          expect(claim.out).toBe(`${session}/3`);
          return 'released';
        }
      )
    ).toBe(true);
  });

  it('tries a newly discovered item first if the only previous item was held', async () => {
    const { files, sessions, session } = open();
    const waiting = [{ item: 'held', target: inbox }];
    const delivery = new Outgoing(connection, files, sessions, () => waiting);
    await delivery.attempt(
      session,
      () => start,
      async () => 'undecided'
    );
    waiting.push({ item: 'new', target: inbox });
    await delivery.attempt(
      session,
      () => start + 1,
      async (claim) => {
        expect(claim.for).toBe('new');
        return 'released';
      }
    );
    expect(files.history.last.get(connection)?.open?.for).toBe('new');
  });

  it('keeps a repeated send open across a long backup but closes a denied repeat as unknown', async () => {
    const { files, sessions, session } = open();
    const delivery = new Outgoing(connection, files, sessions, () => [
      { item: 'held', target: inbox },
    ]);
    expect(
      await delivery.attempt(
        session,
        () => start,
        async () => 'released'
      )
    ).toBe(true);
    expect(
      await delivery.attempt(
        session,
        () => start + 30000,
        async () => 'undecided'
      )
    ).toBe(false);
    expect(files.history.last.get(connection)?.open?.out).toBe(`${session}/1`);
    expect(
      await delivery.attempt(
        session,
        () => start + 60000,
        async () => 'refused'
      )
    ).toBe(false);
    expect(files.history.attempts.get('held')?.[0]?.result?.state).toBe('unknown');
    expect(
      await delivery.attempt(
        session,
        () => start + 61000,
        async () => 'released'
      )
    ).toBe(false);
    expect(
      sessions.poll(connection, { session, after: 1, outcome: sent }, start + 62000)
    ).toMatchObject({ reported: 1 });
  });

  it('never decides the same first release twice during a concurrent poll or takeover', async () => {
    const { files, sessions, session } = open();
    const delivery = new Outgoing(connection, files, sessions, () => [
      { item: 'item', target: inbox },
    ]);
    const held = Promise.withResolvers<'undecided'>();
    const first = delivery.attempt(
      session,
      () => start,
      () => held.promise
    );
    expect(
      await delivery.attempt(
        session,
        () => start + 1,
        async () => 'released'
      )
    ).toBe('later');
    sessions.initialize(connection, initialize(randomUUID(), session), start + 2);
    held.resolve('undecided');
    expect(await first).toBe(false);
    expect(files.history.attempts.get('item')?.[0]?.result?.state).toBe('unknown');
  });

  it('only retries a certain non-send after its pause; a terminal result survives restart', async () => {
    const { files, sessions, session, restart } = open();
    const waiting = () => [{ item: 'item', target: inbox }];
    const delivery = new Outgoing(connection, files, sessions, waiting);
    let now = start;
    for (const [index, delay] of [60000, 300000, 1800000].entries()) {
      expect(
        await delivery.attempt(
          session,
          () => now,
          async () => 'released'
        )
      ).toBe(true);
      sessions.poll(
        connection,
        { session, after: index + 1, outcome: { result: 'not-sent', text: null } },
        now
      );
      now += delay;
      expect(
        await delivery.attempt(
          session,
          () => now - 1,
          async () => 'released'
        )
      ).toBe(false);
    }
    expect(
      await delivery.attempt(
        session,
        () => now,
        async () => 'released'
      )
    ).toBe(true);
    sessions.poll(
      connection,
      { session, after: 4, outcome: { result: 'refused', text: null } },
      now
    );
    const next = restart(now + 1);
    const reopened = new Outgoing(connection, next.files, next.sessions, waiting);
    expect(
      await reopened.attempt(
        session,
        () => now + 1,
        async () => 'released'
      )
    ).toBe(false);
  });
});

describe('Channel sessions on disk', () => {
  it('never lets the first copy return after a lost start and a takeover', () => {
    const { session, sessions, restart } = open();
    const another = randomUUID();
    expect(sessions.initialize(connection, initialize(another), start + 89_999)).toMatchObject({
      code: -32002,
      data: { session, active: true },
    });
    expect(sessions.initialize(connection, initialize(another), start + 120_000)).toMatchObject({
      code: -32002,
      data: { session, active: false },
    });
    const request = initialize(another, session);
    expect(sessions.initialize(connection, request, start + 120_000)).toEqual(agreed);
    for (const minute of [9, 11]) {
      const now = start + minute * 60_000;
      const active = restart(now).sessions;
      expect(active.initialize(connection, initialize(session), now)).toEqual({
        code: -32001,
        message: 'session_ended',
        data: { replaced: true },
      });
      expect(active.initialize(connection, request, now)).toEqual(agreed);
      expect(
        active.initialize(
          connection,
          { ...request, capabilities: { input: false, textLimit: 5000 } },
          now
        )
      ).toMatchObject({ code: -32005 });
      expect(active.current(connection, randomUUID(), now)).toMatchObject({
        code: -32001,
        data: { replaced: false },
      });
    }
  });

  it.each([7, 8])(
    'keeps last send %i separately from status report 4 after eight days',
    (number) => {
      const { session, sessions, claim, restart } = open();
      const ready = {
        session,
        state: 'ready',
        report: 4,
        account: { id: 'app', name: 'demo' },
      } as const;
      expect(sessions.status(connection, ready, start)).toBeUndefined();
      claim(number);
      expect(
        sessions.poll(connection, { session, after: number, outcome: sent }, start)
      ).toMatchObject({ reported: number });
      const active = restart().sessions;
      expect(active.status(connection, ready, later)).toBeUndefined();
      expect(active.status(connection, { ...ready, report: 3 }, later)).toMatchObject({
        code: -32005,
      });
      expect(active.poll(connection, { session, after: 7, outcome: sent }, later)).toMatchObject(
        number === 7 ? { reported: 7 } : { code: -32005 }
      );
      expect(
        active.poll(
          connection,
          { session, after: number, outcome: { ...sent, text: 'changed' } },
          later
        )
      ).toMatchObject({ code: -32005 });
      expect(
        active.status(
          connection,
          { session, state: 'stopped', report: 5, after: number, outcome: sent },
          later
        )
      ).toBeUndefined();
    }
  );

  it('retains a closed but reportable attempt beyond the ordinary retention window', () => {
    const { session, files, claim, restart } = open();
    claim(1);
    files.append({ out: `${session}/1`, state: 'unknown', at });
    const recovered = restart();
    expect(recovered.sessions.poll(connection, next(session), later)).toMatchObject({
      reported: 0,
      highest: 1,
    });
    const result = recovered.sessions.poll(connection, { session, after: 1, outcome: sent }, later);
    if ('code' in result) throw new Error(result.message);
    expect(result.reported).toBe(1);
    expect(result.highest + 1).toBe(2);
    expect(recovered.sessions.claim(connection, session, 'next-item', null, later)).toMatchObject({
      out: `${session}/2`,
    });
    expect(recovered.files.history.last.get(connection)?.sends.get(1)?.result?.state).toBe('sent');
  });

  it('keeps an earlier reportable number even if the highest one was withheld', () => {
    const { session, files, claim, restart } = open();
    claim(1);
    files.append({ out: `${session}/1`, state: 'unknown', at });
    claim(2);
    files.append({ out: `${session}/2`, state: 'withheld', at });
    const active = restart().sessions;
    expect(active.poll(connection, { session, after: 1, outcome: sent }, later)).toMatchObject({
      reported: 1,
    });
    expect(active.claim(connection, session, 'next-item', null, later)).toMatchObject({
      out: `${session}/3`,
    });
    expect(active.claim(connection, session, 'other-item', null, later)).toMatchObject({
      out: `${session}/3`,
      for: 'next-item',
    });
  });

  it('keeps a gap unavailable even after the last withheld attempt expires', () => {
    const { session, files, claim, restart } = open();
    claim(1);
    files.append({ out: `${session}/1`, state: 'withheld', at });
    const recovered = restart();
    expect(recovered.sessions.poll(connection, next(session), later)).toMatchObject({
      reported: 0,
      highest: 1,
    });
    expect(
      recovered.sessions.poll(connection, { session, after: 1, outcome: sent }, later)
    ).toMatchObject({ code: -32005 });
  });

  it('accepts a late outcome without consuming a later open send and drains it only on orderly stop', () => {
    const { session, files, sessions, claim, restart } = open();
    claim(1);
    files.append({ out: `${session}/1`, state: 'unknown', at });
    claim(2);
    const report = { session, after: 1, outcome: sent };
    expect(sessions.poll(connection, report, start)).toMatchObject({
      open: { out: `${session}/2` },
    });
    const stop = { ...report, report: 1, state: 'stopped' } as const;
    expect(sessions.status(connection, stop, start)).toBeUndefined();
    const active = restart(start + 1);
    expect(active.sessions.status(connection, stop, start + 1)).toBeUndefined();
    expect(active.sessions.status(connection, { ...stop, report: 2 }, start + 1)).toMatchObject({
      code: -32005,
    });
    expect(active.files.history.last.get(connection)?.sends.get(2)?.result?.state).toBe('not-sent');
    expect(
      active.sessions.initialize(connection, initialize(randomUUID()), start + 1)
    ).toMatchObject({ code: -32002, data: { active: false } });
  });

  it('ends a local session on restart and never repeats its initialization', () => {
    const { dir, session, sessions, claim, restart } = open('discord');
    expect(sessions.initialize(connection, initialize(session), start, session)).toMatchObject({
      code: -32600,
    });
    expect(sessions.initialize(connection, initialize(randomUUID()), start, session)).toMatchObject(
      { code: -32602 }
    );
    claim(1);
    const active = restart(start + 1);
    expect(active.sessions.poll(connection, next(session), start + 1)).toMatchObject({
      code: -32001,
      data: { replaced: false },
    });
    expect(active.files.history.last.get(connection)?.sends.get(1)?.result?.state).toBe('unknown');
    expect(readFileSync(join(dir, 'messages.jsonl'), 'utf8')).not.toContain('bridge');
  });
});
