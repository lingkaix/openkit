import type { ReactNode } from 'react';

/** Decimal 1 MB cap from the Conversation Timeline specification. The cap itself renders inline. */
export const INLINE_OUTPUT_BYTE_CAP = 1_000_000;

export const INLINE_OUTPUT_OVER_CAP_NOTICE = 'This output is over 1 MB.';

/** Missing or non-finite length is over the cap. */
export function outputExceedsInlineOutputCap(byteLength: number): boolean {
  return !Number.isFinite(byteLength) || byteLength < 0 || byteLength > INLINE_OUTPUT_BYTE_CAP;
}

/** UTF-8 size of a text output. */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function usableDestination(href: string | null | undefined): string | null {
  if (href == null) return null;
  const value = href.trim();
  if (value.length === 0 || value.startsWith('#')) return null;
  return value;
}

/**
 * Under the cap, the node is unchanged. Over it, use the existing download or
 * open destination when one exists; otherwise render an honest plain-text notice.
 */
export function capInlineOutput(
  byteLength: number,
  inline: ReactNode,
  href?: string | null
): ReactNode {
  if (!outputExceedsInlineOutputCap(byteLength)) return inline;
  const destination = usableDestination(href);
  if (destination) {
    return (
      <a className="text-accent underline" href={destination}>
        Open output
      </a>
    );
  }
  return <span>{INLINE_OUTPUT_OVER_CAP_NOTICE}</span>;
}

/** Inline output slot. Over 1 MB becomes its open action or the shared text fallback. */
export function InlineOutput(props: {
  byteLength: number;
  href?: string | null;
  children: ReactNode;
}) {
  return capInlineOutput(props.byteLength, props.children, props.href);
}
