import { useEffect, useState } from 'react';
import { StatusLight } from './StatusLight';

const TICK_MS = 30_000;

/** True only for HTTP authority denial; ordinary refresh failures retain prior observations. */
export function isObservedAccessDenied(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('status' in error)) return false;
  const status = (error as { status?: unknown }).status;
  return status === 401 || status === 403;
}

/** Converts a TanStack Query success timestamp into the shared observation-time input. */
export function observedAtFromMillis(value: number | null | undefined): string | null {
  return typeof value === 'number' && value > 0 ? new Date(value).toISOString() : null;
}

/** Formats one instant exactly as the existing operational-time displays do. */
function formatInstant(value: string): string {
  return new Date(value).toLocaleString(undefined, { timeZoneName: 'short' });
}

/** Shared presentation for externally observed state: its observation instant and freshness. */
export function ObservedState({
  observedAt,
  staleAfterMs,
  retained = false,
  className,
  label = 'Observed',
}: {
  observedAt: string | null;
  staleAfterMs: number;
  retained?: boolean;
  className?: string;
  label?: string;
}) {
  const [now, setNow] = useState(() => Date.now());
  const [lastObservedAt, setLastObservedAt] = useState(observedAt);
  if (lastObservedAt !== observedAt) {
    setLastObservedAt(observedAt);
    setNow(Date.now());
  }
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);
  const parsed = observedAt ? Date.parse(observedAt) : Number.NaN;
  const valid = Number.isFinite(parsed);
  const stale = !valid || now - parsed > staleAfterMs;
  const state = retained ? 'Retained' : stale ? 'Stale' : 'Fresh';
  return (
    <span
      className={`inline-flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-muted ${className ?? ''}`}
      data-observed-state={state.toLowerCase()}
    >
      <span>
        {label} at{' '}
        {valid && observedAt ? (
          <time
            dateTime={observedAt}
            title={`${new Date(observedAt).toLocaleString(undefined, { timeZoneName: 'long' })} (${Intl.DateTimeFormat().resolvedOptions().timeZone}) · ${observedAt}`}
          >
            {formatInstant(observedAt)}
          </time>
        ) : (
          'unknown'
        )}
      </span>
      <StatusLight size="sm" tone={state === 'Fresh' ? 'positive' : 'notice'}>
        {state}
      </StatusLight>
    </span>
  );
}
