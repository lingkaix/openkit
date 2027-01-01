import { type ReactNode, useState } from 'react';
import { ActionButton } from '../../primitives';
import type { ApprovalField, PlainApprovalEffect } from './approval-effect';

/** Keep the entire value readable in the card. Expanding a long value removes its inner scroll. */
function ApprovalValue({ field }: { field: ApprovalField }) {
  const [expanded, setExpanded] = useState(false);
  const { value, label } = field;
  if (field.itemCount != null)
    return (
      <span className="ok-meta">
        {field.itemCount === 1 ? '1 item' : `${field.itemCount} items`}
      </span>
    );
  if (value === undefined) return null;
  if (typeof value !== 'string') return <code>{String(value)}</code>;
  const long = value.length > 320 || value.split('\n', 9).length > 8;
  const ambiguous =
    !value.trim() || value.trim() !== value || /^(true|false|null|-?\d+(\.\d+)?)$/.test(value);
  return (
    <>
      <div
        className={`whitespace-pre-wrap wrap-anywhere ${long && !expanded ? 'max-h-40 overflow-y-auto' : ''}`}
      >
        {ambiguous ? <q>{value}</q> : value}
      </div>
      {long ? (
        <ActionButton
          isQuiet
          size="sm"
          aria-expanded={expanded}
          aria-label={`${expanded ? 'Collapse' : 'Expand'} ${label}`}
          onPress={() => setExpanded(!expanded)}
        >
          {expanded ? 'Collapse' : 'Expand'}
        </ActionButton>
      ) : null}
    </>
  );
}

/** Quote keys that would otherwise look blank or like a quoted empty key. */
function fieldName(label: string) {
  return !label || label.trim() !== label || label.includes('"') || /[\r\n\t]/.test(label)
    ? JSON.stringify(label)
    : label;
}

/** Only the authorized preview supplies approval values. Keep user data out of the label column. */
export function ApprovalDetails({
  effect,
  showSummary = true,
}: {
  effect: PlainApprovalEffect;
  showSummary?: boolean;
}) {
  // Walk the projection once. Each collection's definition contains its own child list.
  const [expanded, setExpanded] = useState(false);
  let next = 0;
  function renderLevel(depth: number): ReactNode {
    const rows: ReactNode[] = [];
    while (effect.fields[next]?.depth === depth) {
      const field = effect.fields[next++]!;
      rows.push(
        <div key={field.position} className="min-w-0">
          <dt className="whitespace-pre-wrap text-xs font-bold text-fg-muted">
            {depth >= 5 ? <span className="mr-2 font-normal">Level {depth + 1}</span> : null}
            <bdi>
              {depth === 0 &&
              field.label === 'action' &&
              !effect.fields.some((f) => f.depth === 0 && f.label === 'Action')
                ? 'Action'
                : fieldName(field.label)}
            </bdi>
          </dt>
          <dd>
            <ApprovalValue field={field} />
            {effect.fields[next]?.depth === depth + 1 ? renderLevel(depth + 1) : null}
          </dd>
        </div>
      );
    }
    return (
      <dl
        className={`flex min-w-0 flex-col gap-2 ${depth > 0 && depth <= 5 ? 'mt-1 border-s border-separator ps-3' : ''}`}
      >
        {rows}
      </dl>
    );
  }
  return (
    <section aria-label="Complete exact effect" className="min-w-0 space-y-2 wrap-anywhere">
      {showSummary && effect.summary ? (
        <p className="whitespace-pre-wrap font-medium">{effect.summary}</p>
      ) : null}
      {effect.notice ? <p>{effect.notice}</p> : null}
      {renderLevel(0)}
      {effect.appDetail ? (
        <>
          <ActionButton
            size="sm"
            isQuiet
            aria-expanded={expanded}
            onPress={() => setExpanded(!expanded)}
          >
            Technical details
          </ActionButton>
          {expanded ? (
            <pre className="whitespace-pre-wrap wrap-anywhere text-xs">{effect.appDetail}</pre>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
