import type { CoreClient } from '@openkit/core-client';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import {
  type Baseline,
  type Editor,
  editFields,
  equal,
  type Path,
  present,
  type Rules,
  type Submission,
} from './form-transition';
import type {
  ConfigValidate,
  Input,
  Operation,
  Output,
  Press,
  Preview,
  Secret,
  SentChanges,
} from './sent-change';
export type ProjectionKey =
  | QueryKey
  | { queryKey: QueryKey; queryFn: (signal: AbortSignal, client: CoreClient) => Promise<unknown> };
export type ReadSet =
  | ProjectionKey
  | { all: readonly [ProjectionKey, ...ProjectionKey[]] }
  | 'none';
/** A moving projection resolves its windows at the start of each read, never during render. */
export type Result = ReadSet | { current(cache: QueryClient): ReadSet };
export type Warning = 'duplicate' | 'replace';
export type FormDefinition<T, V extends object, R, K extends Operation> = Rules<V> & {
  result:
    | Result
    | { select(target: T, values: V, answer?: Output<K>, requestId?: string): Result }['select'];
  risk?: Warning;
  related?(cache: QueryClient, target: T): unknown;
  /** Retained bytes that must be forgotten when their deletion is confirmed. */
  forget?(target: T): readonly QueryKey[];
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
  continuation?(
    target: T,
    values: V,
    cache: QueryClient,
    forms: ChangeForms
  ): Press<K>['continuation'];
  followUp?(
    result: Output<K>,
    target: T,
    values: V,
    requestId: string,
    cache: QueryClient,
    forms: ChangeForms
  ): ReturnType<NonNullable<Press<K>['followUp']>>;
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

export interface DirectReply<K extends Operation> {
  signal: AbortSignal;
  confirmed?(result: Output<K>, requestId: string): void;
  refused?(error: unknown): void;
}

export type { Baseline } from './form-transition';

/** Snapshots hold immutable file references. Browser file bytes never enter a copy operation. */
export function freeze<T>(value: T): T {
  if (!value || typeof value !== 'object' || value instanceof Blob) return value;
  if (Array.isArray(value)) return Object.freeze(value.map(freeze)) as T;
  return Object.freeze(
    Object.fromEntries(Object.entries(value).map(([k, v]) => [k, freeze(v)]))
  ) as T;
}

export type FormPress = {
  submission: Submission<object, unknown>;
  things: readonly Path[];
  saved(answer: unknown, requestId: string): Result;
  refused(id: number): void;
  related(): unknown;
};

const staleCodes = new Set([
  'revision_conflict',
  'config_revision_conflict',
  'automation_conflict',
  'workspace_repository_unavailable',
  'schema_stale',
  'conflict',
]);

/** The editor owns the draft only. Every hold, including a peer's, comes from the visit. */
export class ChangeForms {
  private editors = new Map<string, Editor<object, unknown>>();
  private readonly owner: SentChanges;
  constructor(owner: SentChanges) {
    this.owner = owner;
  }
  clear() {
    this.editors.clear();
  }
  bind<T, V extends object, R, K extends Operation>(
    def: FormDefinition<T, V, R, K>,
    target: T,
    current: Baseline<V, R> | undefined,
    cache: QueryClient
  ) {
    const owner = this.owner;
    owner.attach(cache);
    const key = JSON.stringify([def.id, ...def.identity(target)]);
    const editor = (this.editors.get(key) ?? { generation: 0 }) as Editor<V, R>;
    if (!owner.ended) this.editors.set(key, editor as Editor<object, unknown>);
    if (!equal(editor.current, current)) editor.current = freeze(current);
    const bound = editor.current;
    const derive = () => {
      const own = owner.reservation(key);
      const sent = own?.form?.submission as Submission<V, R> | undefined;
      const displayed = present(editor, def, false, own?.state, sent);
      const things = displayed.base ? def.things(target, displayed.values, displayed.base) : [];
      const by = owner.blocking(things, key);
      return {
        view: by ? present(editor, def, true, own?.state, sent) : displayed,
        by,
        things,
        sent,
        own,
      };
    };
    const own = owner.reservation(key);
    const state = owner.get(key);
    const saved = editor.saved;
    if (saved && !own && bound) {
      if (
        editor.draft?.during === saved.generation &&
        equal(bound.revision, saved.revision) &&
        (def.duringSave === 'separate' || equal(bound.values, saved.values))
      )
        editor.draft.base = bound;
      editor.saved = undefined;
    }
    const { view, by, things } = derive();
    const generation = editor.generation;
    const matches = () =>
      !owner.ended && editor.current === bound && generation === editor.generation;
    const send = (secret?: Secret<K>, direct?: DirectReply<K>) => {
      if (
        !matches() ||
        direct?.signal.aborted ||
        derive().view.phase !== 'ready' ||
        !view.base ||
        state?.opening
      )
        return Promise.resolve(undefined);
      const t = freeze(target);
      const values = freeze(view.values);
      const base = view.base;
      const submit = ++editor.generation;
      const submission = { values, base, generation: submit };
      const result = (out?: Output<K>, id?: string) =>
        typeof def.result === 'function' ? def.result(t, values, out, id) : def.result;
      return owner.dispatch<K>(
        {
          key,
          operation: def.operation,
          words: typeof def.words === 'function' ? def.words(t, values, base) : def.words,
          result: result(),
          risk: def.risk,
          home: def.home?.(t),
          refusal: def.refusal,
          context: def.context?.(t, values, base),
          verb: def.verb?.(t, values),
          reference: def.reference?.(t, values),
          fixedId: (def.fixedId ? () => def.fixedId!(t, values) : undefined) as Press<K>['fixedId'],
          prepare: async (id, preview, validate) =>
            def.input(t, values, base, id, preview, validate),
          validate: def.validate ? (out, id) => def.validate!(out, id, t, values, base) : undefined,
          continuation: def.continuation?.(t, values, cache, this),
          followUp: def.followUp
            ? (out, id) => def.followUp!(out, t, values, id, cache, this)
            : undefined,
        },
        secret,
        {
          submission,
          things: freeze([...things, ...(def.alsoBlocks?.(t) ?? [])]),
          related: () => def.related?.(cache, t),
          saved: (response, requestId) => {
            const answer = response as Output<K> | undefined;
            for (const queryKey of def.forget?.(t) ?? []) cache.removeQueries({ queryKey });
            if (editor.generation === submit) editor.draft = undefined;
            if (def.duringSave && answer) {
              const revision =
                'revisionId' in Object(answer)
                  ? (answer as Output<'material.revision-save'>).revisionId
                  : (answer as Output<'knowledge.notebook.update'>).notebookRevision;
              editor.saved = { revision, values, generation: submit };
            }
            return result(answer, requestId);
          },
          refused: (id) => {
            if (editor.generation === submit && editor.draft && def.overwrites)
              editor.draft.rejected = id;
          },
        },
        direct
      );
    };
    const choose = (take?: V) => {
      if (!matches() || !bound || !editor.draft || !view.differs || derive().view.locked) return;
      editor.generation++;
      editor.draft = { base: bound, edits: take ? freeze(take) : editor.draft.edits };
      owner.edited(key);
    };
    return {
      key,
      state,
      by,
      ...view,
      written: Object.keys(editor.draft?.edits ?? {}) as readonly string[],
      send: view.phase === 'ready' && !state?.opening ? send : undefined,
      status: view.differs
        ? ('ready' as const)
        : state?.checkFailed
          ? ('refresh-failed' as const)
          : ('loading' as const),
      readAgain: () => (state ? owner.readAgain(state) : Promise.resolve()),
      edit: (patch: Partial<V>) => {
        if (owner.ended) return;
        const latest = derive();
        if (!latest.view.editable) return;
        editFields(
          def,
          editor,
          latest.view,
          freeze(patch),
          latest.own?.state.resurfaced ? undefined : latest.sent?.generation
        );
        owner.edited(key);
      },
      discard: () => {
        if (owner.ended || derive().view.locked) return;
        editor.generation++;
        editor.draft = editor.saved = undefined;
        owner.edited(key);
      },
      takeCurrent: choose,
      continueFromCurrent: () => choose(),
    };
  }
}
export function revisionRefusal(code?: string) {
  return code !== undefined && staleCodes.has(code);
}
