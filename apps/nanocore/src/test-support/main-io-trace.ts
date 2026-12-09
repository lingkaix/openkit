import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import type Database from 'better-sqlite3';
import { vi } from 'vitest';

/** Counts synchronous Main calls in each category of the S5-V4-F8 comparison. */
export interface MainIoCounts {
  identity: number;
  open: number;
  query: number;
}

let current: MainIoCounts | undefined;

function count(category: keyof MainIoCounts): void {
  if (!current) return;
  // The engineer excluded only the existing shared capacity admission.
  const stack = new Error().stack ?? '';
  if (stack.includes('FileStorageAdmission') || stack.includes('reserveCapacity')) return;
  current[category] += 1;
}

/** Instruments SQLite construction in the Vitest Main module, not in storage workers. */
export function traceMainDatabase(ctor: typeof Database): typeof Database {
  return new Proxy(ctor, {
    construct(target, args, newTarget) {
      count('open');
      return Reflect.construct(target, args, newTarget);
    },
  });
}

/** Verifies the trace with an open, a cached statement and a physical identity read. */
export async function traceMainIoControls(path: string): Promise<MainIoCounts[]> {
  const { default: ctor } = await import('better-sqlite3');
  const db = new ctor(path, { readonly: true });
  try {
    const select = db.prepare('SELECT 1');
    const controls = [
      () => undefined,
      () => new ctor(path, { readonly: true }).close(),
      () => select.get(),
      () => fs.statSync(path),
    ];
    const counts: MainIoCounts[] = [];
    for (const control of controls) {
      counts.push((await traceMainIo(async () => control())).counts);
    }
    return counts;
  } finally {
    db.close();
  }
}

/** Counts actual statement calls, including previously prepared statements, for one awaited phase. */
export async function traceMainIo<T>(run: () => Promise<T>) {
  const { default: ctor } = await import('better-sqlite3');
  if (current) throw new Error('Main I/O trace phases must not overlap.');
  const sample = new ctor(':memory:');
  const statements = Object.getPrototypeOf(sample.prepare('SELECT 1')) as Record<
    string,
    (...args: unknown[]) => unknown
  >;
  sample.close();
  const counts: MainIoCounts = { identity: 0, open: 0, query: 0 };
  const restore: Array<() => void> = [];
  try {
    for (const operation of ['all', 'get', 'iterate', 'run']) {
      const real = statements[operation]!;
      const spy = vi.spyOn(statements, operation).mockImplementation(function (
        this: unknown,
        ...args
      ) {
        count('query');
        return real.apply(this, args);
      });
      restore.push(() => spy.mockRestore());
    }
    for (const operation of ['exec', 'pragma'] as const) {
      const real = ctor.prototype[operation];
      const spy = vi.spyOn(ctor.prototype, operation).mockImplementation(function (
        this: Database.Database,
        ...args: unknown[]
      ) {
        count('query');
        return Reflect.apply(real, this, args);
      });
      restore.push(() => spy.mockRestore());
    }
    const native = fs.realpathSync.native;
    for (const operation of ['statSync', 'lstatSync', 'fstatSync', 'realpathSync'] as const) {
      const real = fs[operation];
      const spy = vi.spyOn(fs, operation).mockImplementation((...args: unknown[]) => {
        count('identity');
        return Reflect.apply(real, fs, args);
      });
      if (operation === 'realpathSync') {
        Object.assign(spy, {
          native: (...args: unknown[]) => {
            count('identity');
            return Reflect.apply(native, fs.realpathSync, args);
          },
        });
      }
      restore.push(() => spy.mockRestore());
    }
    syncBuiltinESMExports();
    current = counts;
    return { counts, value: await run() };
  } finally {
    current = undefined;
    for (const reset of restore.reverse()) reset();
    syncBuiltinESMExports();
  }
}
