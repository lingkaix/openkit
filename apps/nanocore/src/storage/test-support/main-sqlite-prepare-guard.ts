import Database from 'better-sqlite3';
import { expect, vi } from 'vitest';

/** Asserts that `action` executes zero synchronous `better-sqlite3` `prepare` calls on Main across the supplied handles and `Database.prototype.prepare`. */
export async function expectZeroMainSqlitePrepares<T>(
  handles: readonly Database.Database[],
  action: () => T | Promise<T>
): Promise<T> {
  const spies = [
    vi.spyOn(Database.prototype, 'prepare'),
    ...handles
      .filter((handle) => Object.hasOwn(handle, 'prepare'))
      .map((handle) => vi.spyOn(handle, 'prepare')),
  ];
  try {
    const result = await action();
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
    }
    return result;
  } finally {
    for (const spy of spies) {
      spy.mockRestore();
    }
  }
}
