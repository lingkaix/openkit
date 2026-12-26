/** Maximum accepted search query length in characters. */
export const MAX_SEARCH_QUERY_LENGTH = 256;
/** Maximum accepted search terms in one query. */
export const MAX_SEARCH_QUERY_TERMS = 32;

const TITLE_CHARACTERS = 200;
const WORD_CHAR = /[\p{L}\p{N}_]/u;
const WHITESPACE = /\s/;
const REGEXP_SPECIAL = /[.*+?^${}()|[\]\\]/g;

interface SearchTerm {
  readonly kind: 'word' | 'phrase';
  readonly matcher: RegExp;
  readonly prechecks: readonly RegExp[];
}

export interface ParsedSearchQuery {
  readonly terms: readonly SearchTerm[];
}

export type SearchQueryParseResult =
  | { readonly ok: true; readonly query: ParsedSearchQuery }
  | {
      readonly ok: false;
      readonly reason: 'too_long' | 'too_many_terms';
      readonly message: string;
    };

const escapeRegExp = (value: string): string => value.replace(REGEXP_SPECIAL, '\\$&');

function compileTerm(kind: 'word' | 'phrase', words: readonly string[]): SearchTerm {
  if (kind === 'word') {
    return { kind, matcher: new RegExp(escapeRegExp(words[0]!), 'iu'), prechecks: [] };
  }
  const firstChar = Array.from(words[0]!)[0]!;
  const lastChar = Array.from(words.at(-1)!).at(-1)!;
  const left = WORD_CHAR.test(firstChar) ? '(?<![\\p{L}\\p{N}_])' : '';
  const right = WORD_CHAR.test(lastChar) ? '(?![\\p{L}\\p{N}_])' : '';
  const body = words.map(escapeRegExp).join('\\s+');
  const uniqueWords =
    words.length > 1 ? [...new Set(words)].sort((a, b) => b.length - a.length) : [];
  return {
    kind,
    matcher: new RegExp(`${left}${body}${right}`, 'iu'),
    prechecks: uniqueWords.map((word) => new RegExp(escapeRegExp(word), 'iu')),
  };
}

/**
 * Parses a case-insensitive word search query shared by `thread.history.read` and `app.search`.
 * Whitespace splits unquoted terms (substring matches in any order); text in closed double quotes
 * becomes one whole-word phrase term in that order; an unclosed quote is treated as plain words.
 */
export function parseSearchQuery(rawQuery: string): SearchQueryParseResult {
  if (rawQuery.length > MAX_SEARCH_QUERY_LENGTH) {
    return {
      ok: false,
      reason: 'too_long',
      message: `Search query must be at most ${MAX_SEARCH_QUERY_LENGTH} characters.`,
    };
  }
  const terms: SearchTerm[] = [];
  for (let i = 0; i < rawQuery.length; ) {
    const ch = rawQuery[i]!;
    if (WHITESPACE.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      const close = rawQuery.indexOf('"', i + 1);
      if (close !== -1) {
        const words = rawQuery
          .slice(i + 1, close)
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        if (words.length > 0) terms.push(compileTerm('phrase', words));
        i = close + 1;
      } else {
        i += 1;
      }
      continue;
    }
    const start = i;
    while (i < rawQuery.length && !WHITESPACE.test(rawQuery[i]!) && rawQuery[i] !== '"') i += 1;
    const word = rawQuery.slice(start, i);
    if (word.length > 0) terms.push(compileTerm('word', [word]));
  }
  if (terms.length > MAX_SEARCH_QUERY_TERMS) {
    return {
      ok: false,
      reason: 'too_many_terms',
      message: `Search query must have at most ${MAX_SEARCH_QUERY_TERMS} terms.`,
    };
  }
  return { ok: true, query: { terms } };
}

function matchTermIndex(text: string, term: SearchTerm): number {
  for (const precheck of term.prechecks) {
    if (!precheck.test(text)) return -1;
  }
  const found = term.matcher.exec(text);
  return found ? found.index : -1;
}

function resolveParsed(query: string | ParsedSearchQuery): ParsedSearchQuery | null {
  if (typeof query !== 'string') return query;
  const parsed = parseSearchQuery(query);
  return parsed.ok ? parsed.query : null;
}

/** Whether a text contains every term that a person looks for. */
export function containsQuery(
  text: string | null | undefined,
  query: string | ParsedSearchQuery
): boolean {
  if (!text) return false;
  const parsed = resolveParsed(query);
  if (!parsed || parsed.terms.length === 0) return false;
  return parsed.terms.every((term) => matchTermIndex(text, term) >= 0);
}

/** Whether every search term appears across the given fields without joining quoted phrases across fields. */
export function containsQueryInFields(
  fields: readonly (string | null | undefined)[],
  query: string | ParsedSearchQuery
): boolean {
  const combined = fields.filter((field): field is string => Boolean(field)).join('\0');
  return containsQuery(combined, query);
}

/** Shortens a long text to the part around its first matching term. */
export function matchExcerpt(text: string, query: string | ParsedSearchQuery): string {
  if (text.length <= TITLE_CHARACTERS) return text;
  const parsed = resolveParsed(query);
  let first = -1;
  if (parsed) {
    for (const term of parsed.terms) {
      const index = matchTermIndex(text, term);
      if (index >= 0 && (first < 0 || index < first)) first = index;
    }
  }
  const start = Math.max(0, first - TITLE_CHARACTERS / 4);
  const part = text.slice(start, start + TITLE_CHARACTERS).trim();
  return `${start > 0 ? '…' : ''}${part}…`;
}
