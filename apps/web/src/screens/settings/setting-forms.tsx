import { useLayoutEffect, useRef } from 'react';

/** Only the view that initiated a press may receive a one-time value. */
export function useRecipient(context: unknown) {
  const recipient = useRef<{ context: unknown; signal: AbortSignal } | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    recipient.current = { context, signal: controller.signal };
    return () => controller.abort();
  }, [context]);
  return () =>
    recipient.current && Object.is(recipient.current.context, context)
      ? recipient.current.signal
      : AbortSignal.abort();
}

/** Print only the changed fields. Callers supply the safe display values, never a wire body. */
export function compareFields<T extends object>(
  written: readonly string[],
  labels: Record<keyof T, string>,
  current: T,
  draft: T,
  display?: (field: keyof T, values: T) => string | undefined
) {
  const lines = (values: T) =>
    (Object.keys(labels) as (keyof T)[])
      .filter((key) => written.includes(String(key)))
      .map((key) => {
        const raw = values[key];
        const text =
          display?.(key, values) ??
          (typeof raw === 'boolean' ? (raw ? 'Yes' : 'No') : typeof raw === 'string' ? raw : '');
        return `${labels[key]} — ${text || 'None'}`;
      })
      .join('\n');
  return { currentText: lines(current), draftText: lines(draft) };
}
