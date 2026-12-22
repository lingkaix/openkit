const TITLE_CHARACTERS = 200;

/** Whether a text contains the words that a person looks for. */
export function containsQuery(text: string | null | undefined, query: string): boolean {
  return text?.toLowerCase().includes(query) === true;
}

/** Shortens a long text to the part around its first match. */
export function matchExcerpt(text: string, query: string): string {
  if (text.length <= TITLE_CHARACTERS) return text;
  const start = Math.max(0, text.toLowerCase().indexOf(query) - TITLE_CHARACTERS / 4);
  const part = text.slice(start, start + TITLE_CHARACTERS).trim();
  return `${start > 0 ? '…' : ''}${part}…`;
}
