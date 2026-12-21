// openkit-test-platform: posix

import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished } from 'vitest';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import { metadata, standaloneUserFixture } from './test-support/control-store-pool.fixture.js';

function count(path: string): number {
  const reader = new Database(path, { readonly: true, fileMustExist: true });
  try {
    reader.pragma('query_only = ON');
    return reader.prepare('SELECT count(*) FROM thread_read_receipts').pluck().get() as number;
  } finally {
    reader.close();
  }
}

describe('control store keyless acknowledgement', () => {
  it('never acknowledges a write held before COMMIT', async () => {
    const f = await standaloneUserFixture();
    const pause = getCoreWriteTestSeams().pauseWorkerAt('after-deciding-before-commit', {
      databaseKey: 'user',
      operation: 'write',
    });
    onTestFinished(() => pause.disarm());
    let acknowledged = false;
    const write = f.client.write('user', metadata('held')).then((result) => {
      acknowledged = true;
      return result;
    });
    try {
      await pause.reached;
      expect(acknowledged).toBe(false);
      expect(count(f.path)).toBe(0);
    } finally {
      pause.release();
      pause.disarm();
    }
    await write;
    expect(count(f.path)).toBe(1);
  });
});
