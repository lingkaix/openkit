import { hashKey } from '@tanstack/react-query';
import type { ChangeSnapshot } from './sent-change';
export type Baseline<V, R> = { readonly revision: R; readonly values: V };
export type Path = readonly string[];
export type Rules<V> = {
  /** Include all fields that control whether an edit is shown or sent. */
  dependsOn?: Partial<Record<keyof V, readonly (keyof V)[]>>;
  overwrites?: boolean;
  /** Typing a different destination can resolve a conflict with another form. */
  editableTarget?: boolean;
  duringSave?: 'editable' | 'separate';
};

export function equal(a: unknown, b: unknown) {
  return Object.is(a, b) || hashKey([a]) === hashKey([b]);
}

export function overlap(left: readonly Path[], right: readonly Path[]) {
  return left.some((a) => right.some((b) => a.slice(0, b.length).every((s, i) => s === b[i])));
}

type Draft<V, R> = { base: Baseline<V, R>; edits: Partial<V>; during?: number; rejected?: number };
export type Editor<V, R> = {
  current?: Baseline<V, R>;
  draft?: Draft<V, R>;
  generation: number;
  // Editing during a Material save may follow only that exact revision and text.
  saved?: { revision: unknown; values: V; generation: number };
};
export type Submission<V, R> = {
  base: Baseline<V, R>;
  values: V;
  generation: number;
};

export function present<V extends object, R>(
  editor: Editor<V, R>,
  rules: Rules<V>,
  blocked: boolean,
  own?: ChangeSnapshot,
  sent?: Submission<V, R>
) {
  const { draft, current } = editor;
  const behind = !!own?.awaitingRead;
  const active = own && !behind ? sent : undefined;
  const base = active?.base ?? (rules.overwrites ? draft?.base : current) ?? draft?.base ?? current;
  const differs = !!(
    rules.overwrites &&
    current &&
    draft &&
    !equal(current.revision, draft.base.revision)
  );
  const conflict = differs || !!draft?.rejected;
  const phase = active
    ? 'sent'
    : blocked
      ? 'blocked'
      : behind
        ? 'waiting'
        : conflict
          ? 'check'
          : current
            ? 'ready'
            : 'waiting';
  const fixed = blocked && !rules.editableTarget;
  const locked = !!active || behind || fixed;
  const editable =
    !!base &&
    !fixed &&
    (!locked ||
      rules.duringSave === 'separate' ||
      (rules.duringSave === 'editable' && (own?.phase === 'sending' || behind)));
  const showing = sent && (active || (rules.overwrites && editor.generation === sent.generation));
  const values =
    showing && !draft?.during
      ? sent.values
      : ({ ...(showing ? sent.values : (current?.values ?? base?.values)), ...draft?.edits } as V);
  return { base, values, differs, phase, locked, editable, behind, dirty: !!draft };
}

/** Clearing a written field releases it only against its own reviewed base. */
export function editFields<V extends object, R>(
  rules: Rules<V>,
  editor: Editor<V, R>,
  view: ReturnType<typeof present<V, R>>,
  patch: Partial<V>,
  during?: number
) {
  const base = view.base;
  if (!base || !view.editable) return;
  const edits = { ...editor.draft?.edits, ...patch };
  const choices = { ...edits };
  if (rules.overwrites && view.phase === 'ready') {
    for (const k of Object.keys(edits) as (keyof V)[])
      if (equal(edits[k], base.values[k])) delete edits[k];
  }
  for (const key of Object.keys(edits) as (keyof V)[]) {
    for (const control of rules.dependsOn?.[key] ?? [])
      edits[control] = Object.hasOwn(choices, control) ? choices[control] : view.values[control];
  }
  editor.generation++;
  editor.draft = Object.keys(edits).length
    ? { base, edits, during, rejected: editor.draft?.rejected }
    : undefined;
}
