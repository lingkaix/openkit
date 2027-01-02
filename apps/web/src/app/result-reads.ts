import type { CoreClient } from '@openkit/core-client';
import type { Query, QueryClient, QueryKey } from '@tanstack/react-query';
import { hashKey } from '@tanstack/react-query';
import { isObservedAccessDenied } from '../primitives/ObservedState';
import type { ProjectionKey, ReadSet as Result } from './change-form';

function keys(result: Result): readonly ProjectionKey[] {
  return result === 'none' ? [] : 'all' in result ? result.all : [result];
}
function exact(item: ProjectionKey) {
  return 'queryKey' in item ? item.queryKey : item;
}

type Fetch = {
  query: Query;
  start: number;
  done: Promise<unknown>;
  finish(error?: unknown): void;
};

/** A cache hit, manual publication or joined request never earns a fresh start. */
export class ResultReads {
  private cache?: QueryClient;
  private stop?: () => void;
  private flights = new Map<string, Fetch>();
  private successes = new Map<string, number>();
  private failures = new Map<string, { start: number; denied: boolean }>();
  private tick: () => number;
  private changed: () => void;
  private client: () => CoreClient;
  constructor(tick: () => number, changed: () => void, client: () => CoreClient) {
    this.client = client;
    this.tick = tick;
    this.changed = changed;
  }
  clear() {
    this.stop?.();
    this.cache = undefined;
    for (const flight of this.flights.values()) flight.finish(new Error());
    this.successes.clear();
    this.failures.clear();
  }
  attach(cache: QueryClient) {
    if (this.cache === cache) return;
    if (this.cache) this.clear();
    this.cache = cache;
    this.stop = cache.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' && event.type !== 'removed') return;
      const query = event.query;
      const hash = hashKey(query.queryKey);
      const active = this.flights.get(hash);
      if (event.type === 'removed') {
        if (active?.query === query) active.finish(new Error());
        return;
      }
      const action = event.action;
      if (action.type === 'fetch') {
        const start = this.tick();
        let resolve!: (error?: unknown) => void;
        const promise = new Promise<unknown>((finish) => {
          resolve = finish;
        });
        const timer = setTimeout(() => {
          if (this.flights.get(hash) !== flight) return;
          flight.finish(new Error('The read took too long.'));
          void query.cancel({ revert: true });
        }, 30_000);
        const flight: Fetch = {
          query,
          start,
          done: promise,
          finish: (error) => {
            clearTimeout(timer);
            if (this.flights.get(hash) === flight) {
              this.flights.delete(hash);
              if (error) this.failures.set(hash, { start, denied: isObservedAccessDenied(error) });
              else {
                this.accept(query.queryKey, start);
              }
              if (this.cache) this.changed();
            }
            resolve(error);
          },
        };
        this.flights.set(hash, flight);
        active?.finish(new Error());
      } else if (active?.query === query) {
        if (action.type === 'success' && !action.manual) active.finish();
        else if (action.type === 'error') active.finish(action.error ?? new Error());
        else if (action.type === 'setState' && query.state.fetchStatus === 'idle')
          active.finish(new Error());
      }
    });
  }
  private accept(key: QueryKey, start: number) {
    const hash = hashKey(key);
    if (start <= (this.successes.get(hash) ?? 0)) return;
    this.successes.set(hash, start);
    if ((this.failures.get(hash)?.start ?? 0) <= start) this.failures.delete(hash);
  }
  covers(result: Result, after: number) {
    return keys(result).every((item) => (this.successes.get(hashKey(exact(item))) ?? 0) > after);
  }
  failure(result: Result, after: number) {
    return keys(result)
      .flatMap((item) => {
        if (this.covers(item, after)) return [];
        const failed = this.failures.get(hashKey(exact(item)));
        return failed && failed.start > after ? [failed] : [];
      })
      .sort((a, b) => Number(b.denied) - Number(a.denied))[0];
  }
  /** A related prefix may include a required read. Never cancel or duplicate that fetch. */
  invalidateRelated(result: Result, prefixes: readonly QueryKey[]) {
    const required = new Set(keys(result).map((item) => hashKey(exact(item))));
    for (const queryKey of prefixes) {
      void this.cache?.invalidateQueries({
        queryKey,
        predicate: (query) => !required.has(hashKey(query.queryKey)),
      });
    }
  }
  async run(result: Result, after: number) {
    const attempts = keys(result).filter((item) => !this.covers(item, after));
    const errors = await Promise.all(attempts.map((item) => this.fetch(item, after)));
    return errors.find(Boolean);
  }
  private async fetch(item: ProjectionKey, after: number): Promise<unknown> {
    const key = exact(item);
    const hash = hashKey(key);
    const cache = this.cache;
    const prior = this.flights.get(hash);
    if (prior && prior.start > after) return prior.done;
    const existing = cache?.getQueryCache().find({ queryKey: key, exact: true });
    if (!cache || (!existing?.options.queryFn && !('queryFn' in item))) {
      this.failures.set(hash, { start: this.tick(), denied: false });
      this.changed();
      return new Error('The view is not loaded.');
    }
    // Cancelling reverts synchronously, including a pending first load.
    if (existing && existing.state.fetchStatus !== 'idle') void existing.cancel({ revert: true });
    if (this.covers(item, after)) return;
    const started = this.flights.get(hash);
    if (started && started.start > after) return started.done;
    const run =
      existing?.options.queryFn && (existing.getObserversCount() || !('queryFn' in item))
        ? existing.fetch()
        : 'queryFn' in item
          ? cache.fetchQuery({
              queryKey: key,
              staleTime: 0,
              retry: false,
              queryFn: ({ signal }) => item.queryFn(signal, this.client()),
            })
          : undefined;
    void run?.catch(() => {});
    const active = this.flights.get(hash);
    if (active && active.start > after) return active.done;
    if (!this.covers(item, after)) {
      this.failures.set(hash, { start: this.tick(), denied: false });
      this.changed();
      return new Error('The read could not start.');
    }
  }
}
