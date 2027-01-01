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

type Draft<V, R> = {
  base: Baseline<V, R>;
  edits: Partial<V>;
  // Only typing during this save follows its receipt. Editing after Leave severs this link.
  follows?: Attempt<V, R>;
  typed?: boolean;
};
export type Attempt<V, R> = {
  base: Baseline<V, R>;
  values: V;
  things: readonly Path[];
};
type Receipt<V, R> = {
  snapshot: ChangeSnapshot;
  late: boolean;
  checkValues: boolean;
  headSeen?: R;
  attempt: Attempt<V, R>;
  result: Baseline<V, R>;
  from: string;
};
export type FormRecord<V, R> = {
  current?: Baseline<V, R>;
  draft?: Draft<V, R>;
  active?: Attempt<V, R>;
  lost?: boolean;
  pending?: readonly Receipt<V, R>[];
  // When no revision was returned, the next successful read must have
  // started after this specific confirmation, including a late one.
  awaiting?: { attempt: Attempt<V, R>; snapshot: ChangeSnapshot; retry: () => Promise<void> };
  conflict?: boolean;
  reading?: 'loading' | 'refresh-failed' | 'denied';
};
type Event<V, R> =
  | { kind: 'bind'; current?: Baseline<V, R> }
  | { kind: 'read'; from: string; current: Baseline<V, R>; headOnly: boolean; textOnly: boolean }
  | { kind: 'edit'; patch: Partial<V> }
  | { kind: 'keep' | 'discard' | 'leave' | 'retry-read' | 'read-ended' }
  | { kind: 'read-failed'; denied: boolean }
  | { kind: 'take'; values: V }
  | { kind: 'press'; things: readonly Path[] }
  | { kind: 'lost'; attempt: Attempt<V, R> }
  | { kind: 'refused'; attempt: Attempt<V, R>; conflict: boolean }
  | {
      kind: 'confirmed';
      attempt: Attempt<V, R>;
      receipt?: Receipt<V, R>;
      awaiting?: FormRecord<V, R>['awaiting'];
    }
  | { kind: 'refreshed'; awaiting: NonNullable<FormRecord<V, R>['awaiting']> };

function equal(a: unknown, b: unknown) {
  return Object.is(a, b) || hashKey([a]) === hashKey([b]);
}

// A patch names the fields the person edited. Returning one field to its
// reviewed value releases that field only while the review is still current.
function written<V extends object>(edits: Partial<V>, baseline: V) {
  const result = { ...edits };
  for (const field of Object.keys(result) as (keyof V)[]) {
    if (equal(result[field], baseline[field])) delete result[field];
  }
  return Object.keys(result).length ? result : undefined;
}

// A successful write may leave the revision unchanged. Compare with the
// server's result first. Opaque revision ids have no arithmetic ordering.
function evidence<V, R>(seen: Baseline<V, R>, receipt: Receipt<V, R>) {
  const expected = receipt.result.revision;
  if (equal(seen.revision, expected))
    return !receipt.checkValues || equal(seen.values, receipt.result.values) ? 'same' : 'different';
  return seen.revision == null || equal(seen.revision, receipt.attempt.base.revision)
    ? 'older'
    : 'different';
}

export function viewOf<V extends object, R>(
  record: FormRecord<V, R>,
  rules: Rules<V>,
  blocked: boolean,
  older = false
) {
  const { current, draft, active } = record;
  const behind = !!record.awaiting || !!record.pending?.length;
  // The returned notebook revision identifies the new original bytes, including
  // metadata and line endings that were not fields of the preceding edit.
  const samePage =
    rules.duringSave === 'separate' && current && equal(draft?.base.revision, current.revision);
  const base =
    active?.base ??
    (rules.overwrites && !samePage ? draft?.base : current) ??
    draft?.base ??
    current;
  // Keep the reviewed base for the conflict choice. Only the sent attempt
  // and its pending receipt supply a whole frozen body to the display.
  const sent = active ?? record.pending?.find((r) => r.attempt === draft?.follows)?.attempt;
  const values =
    sent && !draft?.typed
      ? sent.values
      : ({ ...(sent?.values ?? current?.values ?? base?.values), ...draft?.edits } as V);
  const differs = !!(
    rules.overwrites &&
    draft &&
    current &&
    !equal(current.revision, draft.base.revision)
  );
  const conflict = differs || record.conflict;
  const phase = active
    ? 'sent'
    : older
      ? 'waiting'
      : blocked
        ? 'blocked'
        : behind
          ? 'waiting'
          : conflict
            ? 'check'
            : !current
              ? 'waiting'
              : 'ready';
  const fixedBlock = blocked && !rules.editableTarget;
  const locked = !!active || fixedBlock || behind || older;
  const editable =
    !!base &&
    !older &&
    !fixedBlock &&
    (!locked ||
      (rules.duringSave === 'editable' && !record.lost) ||
      rules.duringSave === 'separate');
  return {
    base: older && !active ? undefined : base,
    values,
    phase,
    locked,
    editable,
    behind,
    differs,
    dirty: !!draft && (!!draft.typed || !record.pending?.some((r) => r.attempt === draft.follows)),
  };
}

/** A receipt is evidence of a write. Only an observation of the affected resource
 * can retire it. The immutable attempt identifies both the press and its draft. */
export function transition<V extends object, R>(
  record: FormRecord<V, R>,
  event: Event<V, R>,
  rules: Rules<V>,
  blocked = false
): FormRecord<V, R> {
  const { active, draft, current } = record;
  switch (event.kind) {
    case 'bind':
      return equal(event.current, current) ? record : { ...record, current: event.current };
    case 'read': {
      if (!record.pending?.length) return record;
      const seen = event.current;
      let next = record;
      // A head releases the resource. Only its editor needs the text to carry
      // forward edits made while saving, and must wait for the exact content.
      const pending = record.pending.flatMap((receipt) => {
        if (receipt.from !== event.from || (event.textOnly && receipt.headSeen !== seen.revision))
          return [receipt];
        const proof = evidence(seen, receipt);
        if (proof === 'older') return [receipt];
        if (event.headOnly && receipt.checkValues && next.draft?.follows === receipt.attempt)
          return [
            receipt.headSeen === seen.revision ? receipt : { ...receipt, headSeen: seen.revision },
          ];
        if (next.draft?.follows === receipt.attempt) {
          const later = next.draft.typed;
          next = {
            ...next,
            draft: later
              ? {
                  base: proof === 'same' ? receipt.result : next.draft.base,
                  edits: next.draft.edits,
                }
              : undefined,
            conflict: later && proof === 'different',
          };
        }
        return [];
      });
      return pending.length === record.pending.length &&
        pending.every((r, i) => r === record.pending?.[i])
        ? next
        : { ...next, pending, reading: undefined };
    }
    case 'press': {
      const view = viewOf(record, rules, blocked);
      if (view.phase !== 'ready' || !view.base) return record;
      const attempt = { base: view.base, values: view.values, things: event.things };
      return {
        ...record,
        active: attempt,
        lost: false,
        draft: {
          base: view.base,
          edits: draft?.edits ?? {},
          follows: attempt,
        },
      };
    }
    case 'lost':
      return active === event.attempt ? { ...record, lost: true } : record;
    case 'leave':
    case 'refused': {
      if (!active) return record;
      if (event.kind === 'refused' ? active !== event.attempt || record.lost : !record.lost)
        return record;
      const retained = draft && Object.keys(draft.edits).length ? draft : undefined;
      return {
        ...record,
        active: undefined,
        lost: false,
        conflict: !!retained && !!rules.overwrites && event.kind === 'refused' && event.conflict,
        draft:
          event.kind === 'refused' && retained
            ? { base: retained.base, edits: retained.edits }
            : retained,
      };
    }
    case 'refreshed':
      return record.awaiting === event.awaiting
        ? { ...record, awaiting: undefined, reading: undefined }
        : record;
    case 'confirmed': {
      // A new note or reason is consumed on acceptance. A saved value stays
      // visible until the corresponding read catches up, even after Leave.
      const consume =
        draft?.follows === event.attempt && !draft.typed && !(rules.overwrites && event.receipt);
      return {
        ...record,
        ...(active === event.attempt ? { active: undefined, lost: false } : {}),
        draft: consume ? undefined : draft,
        reading: event.awaiting ? undefined : record.reading,
        awaiting: event.awaiting ?? record.awaiting,
        pending: event.receipt ? [...(record.pending ?? []), event.receipt] : record.pending,
      };
    }
    case 'edit': {
      const view = viewOf(record, rules, blocked);
      if (!view.editable || !view.base) return record;
      const patch = { ...draft?.edits, ...event.patch };
      const edits =
        rules.overwrites && view.phase === 'ready' ? written<V>(patch, view.base.values) : patch;
      if (!edits) return { ...record, draft: undefined };
      // Capture the displayed choice after removing edits that returned to base.
      // A choice made in this same patch takes precedence over the previous view.
      if (rules.dependsOn) {
        for (const field of Object.keys(edits) as (keyof V)[]) {
          for (const control of rules.dependsOn[field] ?? []) {
            edits[control] = Object.hasOwn(patch, control) ? patch[control] : view.values[control];
          }
        }
      }
      const follows =
        active ?? record.pending?.find((r) => !r.late && r.attempt === draft?.follows)?.attempt;
      return { ...record, draft: { base: view.base, edits, follows, typed: true } };
    }
    case 'discard':
      return viewOf(record, rules, blocked).locked
        ? record
        : { ...record, draft: undefined, conflict: false, reading: undefined };
    case 'keep':
    case 'take': {
      const view = viewOf(record, rules, blocked);
      if (view.locked || !current || !draft || !view.differs) return record;
      return {
        ...record,
        conflict: false,
        reading: undefined,
        draft: { base: current, edits: event.kind === 'take' ? event.values : draft.edits },
      };
    }
    case 'retry-read':
      return { ...record, reading: 'loading' };
    case 'read-failed':
      return { ...record, reading: event.denied ? 'denied' : 'refresh-failed' };
    case 'read-ended':
      return { ...record, reading: undefined };
  }
}
