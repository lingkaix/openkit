import { hashKey } from '@tanstack/react-query';
import type { ChangeSnapshot } from './sent-change';

export type Baseline<V, R> = { readonly revision: R; readonly values: V };
export type Path = readonly string[];
export type Rules = { overwrites?: boolean; duringSave?: 'editable' };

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
  conflict?: boolean;
  reading?: 'loading' | 'refresh-failed';
};
type Event<V, R> =
  | { kind: 'bind'; current?: Baseline<V, R> }
  | { kind: 'read'; from: string; current: Baseline<V, R>; headOnly: boolean; textOnly: boolean }
  | { kind: 'edit'; patch: Partial<V> }
  | { kind: 'keep' | 'discard' | 'leave' | 'retry-read' | 'read-failed' | 'read-ended' }
  | { kind: 'take'; values: V }
  | { kind: 'press'; things: readonly Path[] }
  | { kind: 'lost'; attempt: Attempt<V, R> }
  | { kind: 'refused'; attempt: Attempt<V, R>; conflict: boolean }
  | { kind: 'confirmed'; attempt: Attempt<V, R>; receipt?: Receipt<V, R> };

function equal(a: unknown, b: unknown) {
  return Object.is(a, b) || hashKey([a]) === hashKey([b]);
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

export function reservation<V, R>(record: FormRecord<V, R>) {
  return record.active ?? record.pending?.[0]?.attempt;
}

export function viewOf<V extends object, R>(
  record: FormRecord<V, R>,
  rules: Rules,
  blocked: boolean,
  older = false
) {
  const { current, draft, active } = record;
  const behind = !!record.pending?.length;
  const base = active?.base ?? (rules.overwrites ? draft?.base : current) ?? draft?.base ?? current;
  const values =
    active && !draft?.typed ? active.values : ({ ...base?.values, ...draft?.edits } as V);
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
  const locked = !!active || blocked || behind || older;
  const editable =
    !!base && !older && !blocked && (!locked || (rules.duringSave === 'editable' && !record.lost));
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
  rules: Rules,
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
          edits: draft?.edits ?? (rules.overwrites ? view.values : {}),
          follows: attempt,
        },
      };
    }
    case 'lost':
      return active === event.attempt ? { ...record, lost: true } : record;
    case 'leave':
      return active && record.lost ? { ...record, active: undefined, lost: false } : record;
    case 'refused':
      if (active !== event.attempt || record.lost) return record;
      return {
        ...record,
        active: undefined,
        lost: false,
        conflict: !!rules.overwrites && event.conflict,
        draft: draft && { base: draft.base, edits: draft.edits },
      };
    case 'confirmed': {
      // A new note or reason is consumed on acceptance. A saved value stays
      // visible until the corresponding read catches up, even after Leave.
      const consume = draft?.follows === event.attempt && !(rules.overwrites && event.receipt);
      return {
        ...record,
        ...(active === event.attempt ? { active: undefined, lost: false } : {}),
        draft: consume ? undefined : draft,
        pending: event.receipt ? [...(record.pending ?? []), event.receipt] : record.pending,
      };
    }
    case 'edit': {
      const view = viewOf(record, rules, blocked);
      if (!view.editable || !view.base) return record;
      const edits = { ...draft?.edits, ...event.patch };
      if (
        !view.locked &&
        view.phase === 'ready' &&
        rules.overwrites &&
        equal({ ...view.base.values, ...edits }, view.base.values)
      )
        return { ...record, draft: undefined };
      const follows =
        active ?? record.pending?.find((r) => !r.late && r.attempt === draft?.follows)?.attempt;
      return { ...record, draft: { base: view.base, edits, follows, typed: true } };
    }
    case 'discard':
      return blocked || reservation(record)
        ? record
        : { ...record, draft: undefined, conflict: false, reading: undefined };
    case 'keep':
    case 'take':
      if (
        blocked ||
        reservation(record) ||
        !current ||
        !draft ||
        !viewOf(record, rules, false).differs
      )
        return record;
      return {
        ...record,
        conflict: false,
        reading: undefined,
        draft: { base: current, edits: event.kind === 'take' ? event.values : draft.edits },
      };
    case 'retry-read':
      return { ...record, reading: 'loading' };
    case 'read-failed':
      return { ...record, reading: 'refresh-failed' };
    case 'read-ended':
      return { ...record, reading: undefined };
  }
}
