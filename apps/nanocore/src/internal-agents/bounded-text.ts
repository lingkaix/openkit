/**
 * Takes text from `start` while its JSON form stays within `maxBytes`, and never splits a character.
 *
 * @returns The part, and where the next part starts, or null when the part reaches the end.
 */
export function takeBounded(
  text: string,
  start: number,
  maxBytes: number
): { readonly part: string; readonly next: number | null } {
  let bytes = 0;
  let end = start;
  while (end < text.length) {
    const character = String.fromCodePoint(text.codePointAt(end) as number);
    // The JSON form counts, because a quote or a line break takes more room there.
    const size = Buffer.byteLength(JSON.stringify(character)) - 2;
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += character.length;
  }
  return { part: text.slice(start, end), next: end < text.length ? end : null };
}

/** Encodes where a reader goes on. The model hands it back as it got it. */
export function encodeCursor(value: Readonly<Record<string, number>>): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/** Reads a cursor of `encodeCursor` with these number fields, or null when it is not one. */
export function decodeCursor<K extends string>(
  cursor: string,
  fields: readonly K[]
): Record<K, number> | null {
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (Object.keys(record).length !== fields.length) return null;
    for (const field of fields) {
      const number = record[field];
      if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 0) return null;
    }
    return record as Record<K, number>;
  } catch {
    return null;
  }
}
