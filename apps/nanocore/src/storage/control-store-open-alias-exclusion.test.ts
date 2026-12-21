// openkit-test-platform: posix

import { existsSync, linkSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { poolFixture } from './test-support/control-store-pool.fixture.js';

function nativeRequests(path: string): string[] {
  const reader = new Database(path, { readonly: true, fileMustExist: true });
  try {
    reader.pragma('query_only = ON');
    return reader
      .prepare(
        "SELECT request_id FROM idempotency_requests WHERE command_name <> 'core-write.receipt' ORDER BY request_id"
      )
      .pluck()
      .all() as string[];
  } finally {
    reader.close();
  }
}

function holdNextOpenOkReply() {
  const reached = Promise.withResolvers<void>();
  const emit = Worker.prototype.emit;
  let resume: (() => void) | undefined;
  const spy = vi.spyOn(Worker.prototype, 'emit').mockImplementation(function (
    this: Worker,
    event,
    ...args
  ) {
    const frame = args[0] as
      | { kind?: string; operation?: string; reply?: { status?: string } }
      | undefined;
    if (
      event === 'message' &&
      frame?.kind === 'core-write-reply' &&
      frame.operation === 'open' &&
      frame.reply?.status === 'ok' &&
      !resume
    ) {
      resume = () => {
        emit.call(this, event, ...args);
      };
      reached.resolve();
      return true;
    }
    return emit.call(this, event, ...args);
  });
  const release = () => {
    const deliver = resume;
    resume = undefined;
    spy.mockRestore();
    deliver?.();
  };
  onTestFinished(release);
  return { reached: reached.promise, release };
}

describe('control store open alias exclusion', () => {
  it.each([false, true])(
    'excludes canonical and hardlink aliases process-wide with held fresh ACK = %s',
    async (held) => {
      const f = await poolFixture(4);
      const original = f.scope(held ? 4 : 0);
      let opening: Promise<unknown> | undefined;
      let hold: ReturnType<typeof holdNextOpenOkReply> | undefined;
      if (held) {
        hold = holdNextOpenOkReply();
        opening = f.client.open(original);
        await hold.reached;
      }
      try {
        // In the held case these real initialized bytes exist before the successful open reply is delivered.
        expect(nativeRequests(original.path)).toEqual([]);
        const canonicalAlias = join(f.root, 'canonical-alias.sqlite');
        const hardlink = join(f.root, 'hardlink-alias.sqlite');
        symlinkSync(original.path, canonicalAlias);
        linkSync(original.path, hardlink);
        for (const [index, path] of [original.path, canonicalAlias, hardlink].entries()) {
          await expect(
            f.client.open({
              database: `alias-${index}`,
              path,
              create: false,
              initialize: 'workspace',
            })
          ).rejects.toMatchObject({ code: 'invalid-request', commit: 'not-committed' });
        }
      } finally {
        hold?.release();
        await opening;
      }
    }
  );

  it('admits only one writer when a fresh target races its pre-existing dangling leaf symlink', async () => {
    const f = await poolFixture(4);
    const target = f.scope(4);
    const alias = join(f.root, 'dangling.sqlite');
    symlinkSync(target.path, alias);
    expect(existsSync(target.path)).toBe(false);
    const hold = holdNextOpenOkReply();
    const observe = (open: Promise<unknown>) =>
      open.then(
        () => ({ status: 'ok' as const }),
        (error: unknown) => ({ status: 'error' as const, error })
      );
    const resume = await f.client.pauseForDataRootBackup();
    const opens: ReturnType<typeof observe>[] = [];
    try {
      try {
        // Hold posting so both parent admissions see the target absent, regardless of Worker scheduling.
        opens.push(
          observe(
            f.client.open({
              database: 'dangling-alias',
              path: alias,
              create: true,
              initialize: 'workspace',
            })
          ),
          observe(
            f.client.open({
              database: target.database,
              path: target.path,
              create: true,
              initialize: 'workspace',
            })
          )
        );
        expect(existsSync(target.path)).toBe(false);
      } finally {
        resume();
      }
      await hold.reached;
      expect(nativeRequests(target.path)).toEqual([]);
      // The real initialized winner's successful ACK is held; only a truthful loser can settle now.
      expect(await Promise.race(opens)).toMatchObject({
        status: 'error',
        error: { code: 'invalid-request', commit: 'not-committed' },
      });
    } finally {
      hold.release();
    }
    const results = await Promise.all(opens);
    expect(results.filter((result) => result.status === 'ok')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'error')).toHaveLength(1);
  });
});
