import type { CoreClient } from '@openkit/core-client';
import { type QueryClient, QueryObserver } from '@tanstack/react-query';
import { isObservedAccessDenied } from '../primitives/ObservedState';
import {
  type Baseline,
  type FormRecord,
  type Path,
  type Rules,
  transition,
  viewOf,
} from './form-transition';
import type {
  ChangeSnapshot,
  ConfigValidate,
  Input,
  Operation,
  Output,
  Press,
  Preview,
  Secret,
} from './sent-change';

export type Observation = { thing: Path; revision: unknown; values?: object; textOnly?: boolean };
export type ReadSource = (cache: QueryClient, key: readonly unknown[]) => readonly Observation[];

export type { Baseline } from './form-transition';

const readMarker = Symbol('confirmed projection');
const completedRead = { [readMarker]: true } as const;
type Projection = typeof completedRead;

type Completion<T, K extends Operation> =
  | { creates: true; answerIsRead?: never }
  | { answerIsRead: true }
  | {
      answerIsRead?(result: Output<K>): boolean;
      refresh(
        cache: QueryClient,
        target: T
      ): Promise<Projection | readonly [Projection, ...unknown[]]>;
    };

export type FormDefinition<T, V extends object, R, K extends Operation> = Rules<V> &
  Completion<T, K> & {
    id: string;
    operation: K;
    words: string | ((target: T, values: V, base: Baseline<V, R>) => string);
    refusal?: string;
    context?(target: T, values: V, base: Baseline<V, R>): unknown;
    labels: Readonly<Record<keyof V, string>>;
    identity(target: T): Path;
    things(target: T, values: V, base: Baseline<V, R>): readonly Path[];
    /** A stop can reserve a resource for ordinary actions without waiting for them. */
    alsoBlocks?(target: T): readonly Path[];
    verb?(target: T, values: V): string;
    fixedId?: K extends 'administration.configuration-apply' | 'app-update.start'
      ? (target: T, values: V) => Promise<string>
      : never;
    /** An effect can be observed by a different form, for example the Material editor. */
    observes?(target: T): Path;
    reads?: ReadSource;
    readFrom?(target: T): Path;
    home?(target: T): string;
    reference?(target: T, values: V): string | undefined;
    input(
      target: T,
      values: V,
      base: Baseline<V, R>,
      requestId: string,
      preview: Preview,
      validate: ConfigValidate
    ): Input<K> | Promise<Input<K>>;
    refresh(cache: QueryClient, target: T): Promise<unknown>;
    /** A consumed creation draft can start another, independent object immediately. */
    creates?: true;

    resultRevision?(result: Output<K>, target: T): R | undefined;
    followUp?(
      result: Output<K>,
      target: T,
      values: V,
      requestId: string,
      cache: QueryClient,
      forms: ChangeForms
    ): ReturnType<NonNullable<Press<K>['followUp']>>;
    install?(cache: QueryClient, target: T, result: Output<K>): void;
    validate?(result: Output<K>, id: string, target: T, values: V, base: Baseline<V, R>): void;
    duringSave?: K extends 'material.revision-save'
      ? 'editable'
      : K extends 'knowledge.notebook.update' | 'knowledge.notebook.create'
        ? 'separate'
        : never;
  };

export function defineForm<T, V extends object, R>() {
  type Static<K extends Operation> = FormDefinition<T, V, R, K> & {
    things(target: T): readonly Path[];
  };
  function define<K extends Operation>(definition: Static<K>): Static<K>;
  function define<K extends Operation>(
    definition: FormDefinition<T, V, R, K>
  ): FormDefinition<T, V, R, K>;
  function define<K extends Operation>(definition: FormDefinition<T, V, R, K>) {
    return definition;
  }
  return define;
}

/**
 * A projection can outlive the screen that requested the write. A missing,
 * disabled or paused query is not a read. Cancel any fetch that predates
 * confirmation before asking for a fresh result, including inactive queries.
 */
export async function readProjection(
  cache: QueryClient,
  queryKey: readonly unknown[],
  mode?: 'manual'
) {
  const filter = { queryKey, exact: true };
  const query = cache.getQueryCache().find(filter);
  if (!query) throw new Error('The view is not loaded.');
  const before = query.state.dataUpdateCount;
  // Recovery and guided login read only on demand. Keep that read observed even
  // if the person leaves while the result is being checked.
  const observer =
    mode === 'manual'
      ? new QueryObserver(cache, { ...query.options, queryKey: query.queryKey, enabled: false })
      : undefined;
  const release = observer?.subscribe(() => {});
  try {
    if (query.state.fetchStatus !== 'idle') await cache.cancelQueries(filter);
    if (cache.getQueryCache().find(filter) !== query) throw new Error('The view changed.');
    if (observer) {
      query.invalidate();
      await observer.refetch({ throwOnError: true });
    } else {
      await cache.invalidateQueries({ ...filter, refetchType: 'all' }, { throwOnError: true });
    }
    if (
      cache.getQueryCache().find(filter) !== query ||
      query.state.status !== 'success' ||
      query.state.fetchStatus !== 'idle' ||
      query.state.dataUpdateCount <= before
    )
      throw new Error('The view has not been refreshed.');
    return completedRead;
  } finally {
    release?.();
  }
}

// Documents can leave the cache on navigation. Notebook ranges also vary with the loaded page count.
export async function fetchProjection(
  cache: QueryClient,
  queryKey: readonly unknown[],
  queryFn: () => Promise<object>
) {
  await cache.cancelQueries({ queryKey, exact: true });
  await cache.fetchQuery({ queryKey, staleTime: 0, retry: false, queryFn });
  return completedRead;
}

export function overlap(left: readonly Path[], right: readonly Path[]) {
  return left.some((a) =>
    right.some((b) => a.slice(0, b.length).every((segment, i) => segment === b[i]))
  );
}

export interface FormEvents {
  lost(): void;
  leave(): void;
  confirmed(result: unknown, late: boolean): void;
  refused(state: ChangeSnapshot): void;
}

export interface DirectReply<K extends Operation> {
  signal: AbortSignal;
  confirmed?(result: Output<K>, requestId: string): void;
  refused?(error: unknown): void;
}

type Port = {
  readTurn: CoreClient['operations']['turn.read'];
  state(key: string): ChangeSnapshot | undefined;
  ended(): boolean;
  changed(key?: string): void;
  dispatch<K extends Operation>(
    press: Press<K>,
    secret: Secret<K> | undefined,
    events: FormEvents,
    direct?: DirectReply<K>
  ): Promise<ChangeSnapshot | undefined>;
};

/** Snapshots hold immutable file references. Browser file bytes never enter a copy operation. */
export function freeze<T>(value: T): T {
  if (!value || typeof value !== 'object' || value instanceof Blob) return value;
  if (Array.isArray(value)) return Object.freeze(value.map(freeze)) as T;
  return Object.freeze(
    Object.fromEntries(Object.entries(value).map(([k, v]) => [k, freeze(v)]))
  ) as T;
}

/** Visit-local adapter. The table owns the draft and all release decisions. */
export class ChangeForms {
  private records = new Map<string, FormRecord<object, unknown>>();
  private readOrder = 0;
  private seen = new WeakMap<readonly unknown[], number>();
  private newest = new Map<string, number>();
  private watchers = new Map<QueryClient, Map<ReadSource, () => void>>();
  private readonly port: Port;
  constructor(port: Port) {
    this.port = port;
  }
  readTurn(input: Parameters<Port['readTurn']>[0]) {
    return this.port.readTurn(input);
  }
  clear() {
    this.records.clear();
    this.newest.clear();
    for (const sources of this.watchers.values()) for (const stop of sources.values()) stop();
    this.watchers.clear();
  }
  private observe(from: string, revision: unknown, values?: object, textOnly = false) {
    if (typeof revision === 'number') {
      if ((this.newest.get(from) ?? -Infinity) >= revision) return false;
      // The board query already notifies its readers. Do not publish a form
      // update for every background read when no attempt changed.
      this.newest.set(from, revision);
      return false;
    }
    let changed = false;
    for (const [key, record] of this.records) {
      if (!record.pending?.some((p) => p.from === from)) continue;
      const next = transition(
        record,
        {
          kind: 'read',
          from,
          current: { revision, values: values ?? {} },
          headOnly: values === undefined,
          textOnly,
        },
        {}
      );
      if (next !== record) {
        this.records.set(key, next);
        changed = true;
      }
    }
    return changed;
  }
  private observeCache(cache: QueryClient, reads: ReadSource, key: readonly unknown[]) {
    let changed = false;
    for (const { thing, revision, values, textOnly } of reads(cache, key))
      if (this.observe(JSON.stringify(thing), revision, values, textOnly)) changed = true;
    return changed;
  }
  private watch(cache: QueryClient, reads: ReadSource) {
    let sources = this.watchers.get(cache);
    if (!sources) {
      sources = new Map();
      this.watchers.set(cache, sources);
    }
    if (sources.has(reads) || this.port.ended()) return;
    sources.set(
      reads,
      cache.getQueryCache().subscribe((event) => {
        if (event.type !== 'updated' || event.action.type !== 'success') return;
        const key = event.query.queryKey;
        this.seen.set(key, ++this.readOrder);
        if (this.observeCache(cache, reads, key)) this.port.changed();
      })
    );
    for (const query of cache.getQueryCache().getAll())
      this.observeCache(cache, reads, query.queryKey);
  }
  // Leave removes the dispatch entry. Its late read still belongs to the
  // original home, including when a new press has reused the form key.
  *awaitingReads() {
    for (const record of this.records.values()) {
      if (record.awaiting) yield record.awaiting.snapshot;
    }
  }
  retryRead(state: ChangeSnapshot) {
    const record = this.records.get(state.key);
    const awaiting = record?.awaiting;
    if (
      (record?.reading === 'refresh-failed' || record?.reading === 'denied') &&
      awaiting?.snapshot.requestId === state.requestId
    )
      return awaiting.retry;
  }
  readDenied(state: ChangeSnapshot) {
    const record = this.records.get(state.key);
    return record?.reading === 'denied' && record.awaiting?.snapshot.requestId === state.requestId;
  }
  private blocker(things: readonly Path[], except: string) {
    for (const [key, record] of this.records) {
      if (key === except) continue;
      if (record.active && overlap(record.active.things, things)) return this.port.state(key);
      if (record.awaiting && overlap(record.awaiting.attempt.things, things))
        return record.awaiting.snapshot;
      const pending = record.pending?.find((p) => !p.headSeen && overlap(p.attempt.things, things));
      if (pending) return pending.snapshot;
    }
  }
  bind<T, V extends object, R, K extends Operation>(
    def: FormDefinition<T, V, R, K>,
    target: T,
    current: Baseline<V, R> | undefined,
    cache: QueryClient
  ) {
    const identity = def.identity(target);
    const key = JSON.stringify([def.id, ...identity]);
    const source = def.observes ? JSON.stringify(def.observes(target)) : key;
    if (def.reads) this.watch(cache, def.reads);
    if (typeof current?.revision === 'number' && !this.port.ended())
      this.observe(source, current.revision);
    const older = (revision: unknown) =>
      typeof revision === 'number' && revision < (this.newest.get(source) ?? revision);
    const live = () => this.records.get(key) as FormRecord<V, R> | undefined;
    const write = (next: FormRecord<V, R>) => {
      if (!this.port.ended()) this.records.set(key, next as FormRecord<object, unknown>);
    };
    const record = transition<V, R>(live() ?? {}, { kind: 'bind', current: freeze(current) }, def);
    write(record);
    const shown = viewOf(record, def, false);
    const things =
      record.active?.things ?? (shown.base ? def.things(target, shown.values, shown.base) : []);
    const blocker = () => this.blocker(things, key);
    const by = blocker();
    const state = this.port.state(key);
    const stale = older(current?.revision);
    const view = viewOf(record, def, !!by, stale);
    const update = (event: Parameters<typeof transition<V, R>>[1], notify = false) => {
      const before = live();
      if (!before || this.port.ended()) return;
      if (
        (event.kind === 'press' ||
          event.kind === 'edit' ||
          event.kind === 'keep' ||
          event.kind === 'take') &&
        (stale || older(before.current?.revision))
      )
        return;
      const next = transition(before, event, def, !!blocker());
      if (next === before) return;
      write(next);
      if (notify) this.port.changed(key);
      return next;
    };
    const refresh = () => def.refresh(cache, target);
    let latestRead = 0;
    const inspect = async (): Promise<void> => {
      const awaiting = live()?.awaiting;
      if (awaiting && awaiting.retry !== inspect) return awaiting.retry();
      // A person may explicitly reload during a pending read. Only the replacement can settle it.
      const read = ++latestRead;
      const started = update({ kind: 'retry-read' });
      // A previous attempt reading its result must not dismiss a newer refusal.
      if (awaiting && started) this.port.changed();
      try {
        const result = await refresh();
        if (read !== latestRead) return;
        if (result && typeof result === 'object' && 'isError' in result && result.isError)
          throw 'error' in result ? result.error : new Error();
        if (awaiting) update({ kind: 'refreshed', awaiting });
        else if (live()?.reading === started?.reading && !live()?.awaiting)
          update({ kind: 'read-ended' });
      } catch (error) {
        if (
          read === latestRead &&
          live()?.reading === started?.reading &&
          live()?.awaiting === awaiting
        )
          update({ kind: 'read-failed', denied: isObservedAccessDenied(error) });
      }
      if (!this.port.ended()) this.port.changed();
    };
    const send = (secret?: Secret<K>, direct?: DirectReply<K>) => {
      if (direct?.signal.aborted) return Promise.resolve(undefined);
      if (live() !== record || this.port.state(key) !== state || state?.opening)
        return Promise.resolve(undefined);
      const reserved = def.alsoBlocks ? [...things, ...def.alsoBlocks(target)] : things;
      const attempt = update({ kind: 'press', things: freeze(reserved) })?.active;
      if (!attempt) return Promise.resolve(undefined);
      const started = this.readOrder;
      const t = freeze(target);
      const frozen = freeze(attempt.values);
      const captured = attempt.base;
      let last: ChangeSnapshot | undefined;
      const events: FormEvents = {
        lost: () => {
          update({ kind: 'lost', attempt });
        },
        leave: () => {
          last = this.port.state(key);
          update({ kind: 'leave' });
        },
        refused: (answer) => {
          const conflict =
            answer.code === 'revision_conflict' ||
            answer.code === 'config_revision_conflict' ||
            answer.code === 'automation_conflict' ||
            answer.code === 'workspace_repository_unavailable' ||
            answer.code === 'schema_stale' ||
            answer.code === 'conflict';
          if (update({ kind: 'refused', attempt, conflict }) && def.overwrites && conflict)
            void inspect();
        },
        confirmed: (response, late) => {
          const result = response as Output<K>;
          const revision = def.resultRevision?.(result, t);
          const from = def.readFrom ? JSON.stringify(def.readFrom(t)) : source;
          const snapshot =
            late && last
              ? {
                  ...last,
                  phase: 'confirmed' as const,
                  repeatable: false,
                  reason: undefined,
                  context: undefined,
                  checkFailed: false,
                }
              : this.port.state(key);
          const complete = typeof def.answerIsRead === 'function' && def.answerIsRead(result);
          const awaiting =
            snapshot &&
            revision === undefined &&
            !def.creates &&
            def.answerIsRead !== true &&
            !complete
              ? { attempt, snapshot, retry: inspect }
              : undefined;
          update({
            kind: 'confirmed',
            attempt,
            awaiting,
            receipt:
              revision !== undefined && snapshot
                ? {
                    attempt,
                    late,
                    result: { revision: freeze(revision), values: frozen },
                    checkValues: def.duringSave === 'editable',
                    from,
                    snapshot,
                  }
                : undefined,
          });
          def.install?.(cache, t, result);
          // The read may have won the race with the reply. An unrelated old
          // projection from before this press cannot prove a newer revision.
          if (revision !== undefined && def.reads) {
            for (const { queryKey } of cache.getQueryCache().getAll()) {
              for (const seen of def.reads(cache, queryKey)) {
                if (
                  !seen.textOnly &&
                  JSON.stringify(seen.thing) === from &&
                  (seen.revision === revision || (this.seen.get(queryKey) ?? 0) > started)
                )
                  this.observe(from, seen.revision, seen.values);
              }
            }
          }
          if (awaiting) void inspect();
          else if (!complete) void def.refresh(cache, t).catch(() => {});
          if (late) this.port.changed();
        },
      };
      return this.port.dispatch<K>(
        {
          key,
          operation: def.operation,
          words: typeof def.words === 'function' ? def.words(t, frozen, captured) : def.words,
          refusal: def.refusal,
          context: def.context?.(t, frozen, captured),
          home: def.home?.(t),
          followUp: def.followUp
            ? (out) => def.followUp!(out, t, frozen, this.port.state(key)!.requestId, cache, this)
            : undefined,
          reference: def.reference?.(t, frozen),
          verb: def.verb?.(t, frozen),
          fixedId: (def.fixedId ? () => def.fixedId!(t, frozen) : undefined) as Press<K>['fixedId'],
          prepare: async (id, preview, validate) =>
            def.input(t, frozen, captured, id, preview, validate),
          validate: def.validate
            ? (out, id) => def.validate!(out, id, t, frozen, captured)
            : undefined,
        },
        secret,
        events,
        direct
      );
    };
    return {
      key,
      state: state ?? record.awaiting?.snapshot,
      by,
      ...view,
      // For the comparison only. The transition owns the values to send.
      written: Object.keys(record.draft?.edits ?? {}) as readonly string[],
      send: view.phase === 'ready' && !state?.opening ? send : undefined,
      status: view.differs
        ? ('ready' as const)
        : record.reading === 'loading'
          ? ('loading' as const)
          : ('refresh-failed' as const),
      refresh: () =>
        record.awaiting
          ? record.awaiting.retry()
          : record.conflict || view.behind
            ? inspect()
            : refresh(),
      edit: (patch: Partial<V>) => {
        update({ kind: 'edit', patch: freeze(patch) }, true);
      },
      discard: () => {
        update({ kind: 'discard' }, true);
      },
      takeCurrent: (values: V) => {
        if (record === live()) update({ kind: 'take', values: freeze(values) }, true);
      },
      continueFromCurrent: () => {
        if (record === live()) update({ kind: 'keep' }, true);
      },
    };
  }
}
