/** Error thrown when a single-tx authoritative SQLite write affects an unexpected number of rows (B-3). */
export class ExactRowCountError extends Error {
  public readonly expected: number;
  public readonly actual: number;
  public readonly label: string;

  public constructor(expected: number, actual: number, label: string) {
    super(`Expected ${expected} affected row(s) for ${label}, observed ${actual}.`);
    this.name = 'ExactRowCountError';
    this.expected = expected;
    this.actual = actual;
    this.label = label;
  }
}

/**
 * B-3: Shared exact-row write executor for authoritative SQLite mutations.
 * Accepts either a Drizzle query / better-sqlite3 statement (`{ run(...params) }`) or a thunk `() => { changes }`.
 * Throws `ExactRowCountError` on any row-count mismatch so the enclosing transaction rolls back atomically.
 */
export function runExactChanges<T extends { readonly changes: number }>(
  expected: number,
  label: string,
  run: (() => T) | { run(...params: readonly unknown[]): T },
  ...params: readonly unknown[]
): T {
  const result = typeof run === 'function' ? run() : run.run(...params);
  if (result.changes !== expected) {
    throw new ExactRowCountError(expected, result.changes, label);
  }
  return result;
}
