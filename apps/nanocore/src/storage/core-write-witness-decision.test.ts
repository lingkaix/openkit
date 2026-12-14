import { setTimeout as delay } from 'node:timers/promises';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { expect, it, vi } from 'vitest';
import type { CommandFinalAck } from './core-write-decision-word.js';
import { nowMonotonicMs } from './core-write-time.js';
import { host } from './core-write-witness-host.fixture.js';
import { arm, journal, within } from './core-write-witness-journal.fixture.js';

const refused = { ok: false, error: { commit: 'not-committed' } };

it('X1 W1 queued journal entry owns its key, tenure, deadline and nested mutation before returning', async () => {
  const f = journal(await host());
  const wire = f.observePosts();
  const resume = await f.pause();
  const request = f.admission('original');
  const expected = structuredClone({ input: request.input, options: request.options });
  const pending = request.send();
  try {
    request.options.originalKey.key = 'other';
    request.options.expectedTenure.connectionGeneration = 2;
    request.options.expectedTenure.connectionId = 'other-session';
    request.options.deadline.deadlineMs = nowMonotonicMs();
    request.input.mutation.object.id = 'other';
    request.input.mutation.object.spec.imageReference = 'registry.invalid/changed:latest';
    expect(await Promise.race([pending, delay(50, 'queued')])).toBe('queued');
    expect(f.object('original')).toBeNull();
    expect(f.object('other')).toBeNull();
  } finally {
    resume();
  }
  expect(await within(pending)).toMatchObject({ ok: true });
  expect.soft(f.object('other')).toBeNull();
  const spec = expected.input.mutation.object.spec;
  expect.soft(f.object('original')).toMatchObject({ spec, specDigest: sha256CanonicalJson(spec) });
  const { signal: _signal, ...metadata } = expected.options;
  expect(wire.posted('original')).toMatchObject([
    { ...metadata, command: { input: expected.input } },
  ]);
});

it('X2 W3 queued writes expire behind a database pause without retaining the pause or capacity', async () => {
  const f = journal(await host());
  const resume = await f.pause();
  const start = performance.now();
  const elapsed: number[] = [];
  const writes = ['short', 'later'].map(async (id, i) => {
    const result = await f.submit(id, undefined, 100 + i * 100);
    elapsed[i] = performance.now() - start;
    return result;
  });
  try {
    expect
      .soft(await Promise.race([Promise.all(writes), delay(700, 'held past both deadlines')]))
      .toMatchObject([refused, refused]);
    for (const [i, ms] of elapsed.entries()) {
      expect.soft(ms).toBeGreaterThanOrEqual(100 + i * 100 - 1);
      expect.soft(ms).toBeLessThan(180 + i * 100);
    }
    expect(f.object('short')).toBeNull();
    expect(f.object('later')).toBeNull();
  } finally {
    resume();
    await within(Promise.all(writes));
  }
  expect(await within(f.submit('following'))).toMatchObject({ ok: true });
  const next = await within(f.pause());
  next();
  expect(f.object('following')?.want).toBe('run');
  expect(f.object('short')).toBeNull();
  expect(f.object('later')).toBeNull();
});

it('X3 W4 a pre-aborted command neither posts nor changes Core', async () => {
  const f = journal(await host());
  const wire = f.observePosts();
  const result = await f.submit('pre-abort', AbortSignal.abort());
  expect.soft(result).toMatchObject(refused);
  expect.soft(wire.journalPosted()).toBe(false);
  expect(f.object('pre-abort')).toBeNull();
});

it('X3 D1-W4 a deadline expires inside the real lock wait and the later unlock cannot commit', async () => {
  const f = journal(await host());
  const wire = f.observePosts();
  const unlock = f.lock();
  const pending = f.submit('lock-expiry', undefined, 150);
  try {
    await vi.waitFor(() => expect(wire.journalPosted()).toBe(true), { interval: 5 });
    expect(await Promise.race([pending, delay(40, 'waiting')])).toBe('waiting');
    expect
      .soft(await Promise.race([pending, delay(400, 'missed deadline')]))
      .toMatchObject(refused);
  } finally {
    unlock();
    await within(pending);
  }
  (await within(f.pause()))();
  expect(f.object('lock-expiry')).toBeNull();
});

it('X3 W4 a suppressed abort during SQLite lock wait proves not committed before unlock', async () => {
  const f = journal(await host());
  const wire = f.observePosts();
  const caller = new AbortController();
  caller.signal.addEventListener('abort', (event) => event.stopImmediatePropagation());
  const unlock = f.lock();
  const pending = f.submit('locked', caller.signal);
  try {
    await vi.waitFor(() => expect(wire.journalPosted()).toBe(true), { interval: 5 });
    expect(await Promise.race([pending, delay(60, 'waiting')])).toBe('waiting');
    caller.abort();
    expect
      .soft(await Promise.race([pending, delay(300, 'still waiting for SQLite')]))
      .toMatchObject(refused);
  } finally {
    unlock();
    await within(pending);
  }
  expect(await within(f.submit('after-lock'))).toMatchObject({ ok: true });
  expect(f.object('locked')).toBeNull();
  expect(f.object('after-lock')?.want).toBe('run');
});

for (const cut of [
  'after-lock-before-handler',
  'before-deciding-cas',
  'after-deciding-before-commit',
  'after-commit-before-reply',
] as const) {
  it(`X3 D1-W4 abort at ${cut} respects the irrevocable boundary`, async () => {
    const f = journal(await host());
    const caller = new AbortController();
    const id = `abort-${cut}`;
    const pause = arm((seams) => seams.pauseWorkerAt(cut, f.target(id)));
    const acks: CommandFinalAck[] = [];
    const stop = arm((seams) =>
      seams.observeAck((ack) => {
        if (ack.originalKey.key === id) acks.push(ack);
      })
    );
    const decided = cut === 'after-deciding-before-commit' || cut === 'after-commit-before-reply';
    const pending = f.submit(id, caller.signal);
    try {
      const hit = await within(pause.reached);
      expect(hit).toMatchObject({ databaseKey: f.database, cutpoint: cut });
      expect(Boolean(f.object(id))).toBe(cut === 'after-commit-before-reply');
      caller.abort();
      if (!decided) expect(await within(pending, 500)).toMatchObject(refused);
      pause.release();
      const result = await within(pending);
      if (decided && !result.ok) expect(result.error).toMatchObject({ commit: 'unknown' });
      await vi.waitFor(() => expect(acks).toHaveLength(1));
      expect(acks[0]).toMatchObject({
        commandId: hit.commandId,
        hostIncarnation: hit.hostIncarnation,
        productWritten: decided,
        stages: [
          { stage: 'outer-core-sql', disposition: decided ? 'committed' : 'proved-not-committed' },
        ],
      });
      expect(f.object(id)?.want).toBe(decided ? 'run' : undefined);
    } finally {
      pause.disarm();
      stop();
      await within(pending);
    }
  });
}

it('X3 D1-W4 deadline after DECIDING rolls back on the final clock check and retains the physical slot until ACK', async () => {
  const f = journal(await host());
  const id = 'deciding-expiry';
  const pause = arm((seams) => seams.pauseWorkerAt('after-deciding-before-commit', f.target(id)));
  const acks: CommandFinalAck[] = [];
  const stop = arm((seams) =>
    seams.observeAck((ack) => {
      if (ack.originalKey.key === id) acks.push(ack);
    })
  );
  const pending = f.submit(id, undefined, 500);
  try {
    await within(pause.reached);
    expect(await within(pending, 1200)).toMatchObject({ ok: false, error: { commit: 'unknown' } });
    const drained = f.pause();
    try {
      expect(await Promise.race([drained, delay(80, 'held')])).toBe('held');
    } finally {
      pause.release();
      (await within(drained))();
    }
    expect(acks).toMatchObject([
      {
        productWritten: false,
        stages: [{ stage: 'outer-core-sql', disposition: 'proved-not-committed' }],
      },
    ]);
    expect(f.object(id)).toBeNull();
  } finally {
    pause.disarm();
    stop();
    await within(pending);
  }
});

it('X3 W4 simultaneous revokes for ids 14, 1038 and 2^31 do not overwrite each other', async () => {
  const f = journal(await host());
  const wire = f.observePosts();
  const ids = [14, 1038, 2 ** 31];
  const pause = arm((seams) => seams.pauseWorkerAt('after-lock-before-handler', f.target('id-14')));
  const writes: ReturnType<typeof f.submit>[] = [];
  const callers = ids.map(() => new AbortController());
  try {
    for (const [i, id] of ids.entries()) {
      const restore = arm((seams) => seams.seedNextCommandId(id));
      try {
        writes.push(f.submit(`id-${id}`, callers[i]!.signal));
        await vi.waitFor(() => expect(wire.posted(`id-${id}`)[0]?.id).toBe(id));
      } finally {
        restore();
      }
    }
    await within(pause.reached);
    for (const caller of callers) caller.abort();
    expect(await within(Promise.all(writes), 500)).toMatchObject(ids.map(() => refused));
  } finally {
    pause.release();
    pause.disarm();
    await within(Promise.all(writes));
  }
  (await within(f.pause()))();
  for (const id of ids) expect(f.object(`id-${id}`)).toBeNull();
});

it('X3 W4 an old listener and timer cannot revoke a reused id after its ACK', async () => {
  const f = journal(await host());
  const old = new AbortController();
  const acks: CommandFinalAck[] = [];
  const stop = arm((seams) =>
    seams.observeAck((ack) => {
      if (ack.commandId === 14) acks.push(ack);
    })
  );
  const seed = arm((seams) => seams.seedNextCommandId(14));
  try {
    expect(await f.submit('old', old.signal, 400)).toMatchObject({ ok: true });
    expect(acks).toMatchObject([{ originalKey: { key: 'old' } }]);
  } finally {
    seed();
  }
  const pause = arm((seams) => seams.pauseWorkerAt('before-deciding-cas', f.target('new')));
  const reset = arm((seams) => seams.seedNextCommandId(14));
  const pending = f.submit('new');
  try {
    expect(await within(pause.reached)).toMatchObject({ commandId: 14 });
    old.abort();
    await delay(450);
    pause.release();
    expect(await within(pending)).toMatchObject({ ok: true });
    expect(acks).toMatchObject([{ originalKey: { key: 'old' } }, { originalKey: { key: 'new' } }]);
    for (const key of ['old', 'new']) expect(f.object(key)?.want).toBe('run');
  } finally {
    pause.disarm();
    reset();
    stop();
    await within(pending);
  }
});
