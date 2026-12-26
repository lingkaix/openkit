import { describe, expect, it } from 'vitest';
import {
  containsQuery,
  containsQueryInFields,
  MAX_SEARCH_QUERY_LENGTH,
  MAX_SEARCH_QUERY_TERMS,
  matchExcerpt,
  parseSearchQuery,
} from './search-text.js';

describe('search-text', () => {
  it('matches case-insensitive words in any order as substrings', () => {
    const message = "Let's deploy PostgreSQL 17 on Friday with max_retries=5 and ENG-4821.";
    expect(containsQuery(message, 'PostgreSQL')).toBe(true);
    expect(containsQuery(message, 'friday postgresql')).toBe(true);
    expect(containsQuery(message, 'max retries')).toBe(true);
    expect(containsQuery(message, 'ENG-')).toBe(true);
    expect(containsQuery(message, 'postgresql monday')).toBe(false);
    expect(containsQuery('Changed max-retries and maxRetries.', 'max retries')).toBe(true);
  });

  it('matches quoted text only as whole words in that exact order', () => {
    expect(containsQuery('Please pin this version.', '"pin"')).toBe(true);
    expect(containsQuery('Set (pin) now.', '"pin"')).toBe(true);
    expect(containsQuery('Check shipping and spinning status.', '"pin"')).toBe(false);
    expect(containsQuery('The item is pinned.', '"pin"')).toBe(false);
    expect(containsQuery('The BLUE\n  door opened.', '"blue door"')).toBe(true);
    expect(containsQuery('The blue doorstep opened.', '"blue door"')).toBe(false);
    expect(containsQuery('The door is blue.', '"blue door"')).toBe(false);
    expect(containsQuery('Fixed (#1042) today.', '"#1042"')).toBe(true);
    expect(containsQuery('Fixed #10420 today.', '"#1042"')).toBe(false);
    expect(containsQuery('Meet at the Café!', '"café"')).toBe(true);
    expect(containsQuery('Meet at the cafeteria!', '"café"')).toBe(false);
    expect(containsQuery('Flight to İstanbul departs soon.', 'İstanbul')).toBe(true);
    expect(containsQuery('Flight to İstanbul departs soon.', '"İstanbul"')).toBe(true);
  });

  it('treats an unclosed quote as plain words and never matches everything on empty or quote-only input', () => {
    expect(containsQuery('Weekly report is ready.', '"weekly rep')).toBe(true);
    expect(containsQuery('foo bar baz', 'foo "bar baz')).toBe(true);
    for (const empty of ['', '   ', '""', '"   "', '"', '"""']) {
      const parsed = parseSearchQuery(empty);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.query.terms).toEqual([]);
      expect(containsQuery('Any message text', empty)).toBe(false);
    }
  });

  it('enforces the 256-character and 32-term bounds without silent truncation', () => {
    expect(parseSearchQuery('a'.repeat(MAX_SEARCH_QUERY_LENGTH)).ok).toBe(true);
    expect(parseSearchQuery('a'.repeat(MAX_SEARCH_QUERY_LENGTH + 1))).toMatchObject({
      ok: false,
      reason: 'too_long',
    });
    const maxTerms = Array.from({ length: MAX_SEARCH_QUERY_TERMS }, (_, i) => `w${i}`).join(' ');
    expect(parseSearchQuery(maxTerms).ok).toBe(true);
    const tooManyTerms = Array.from({ length: MAX_SEARCH_QUERY_TERMS + 1 }, (_, i) => `w${i}`).join(
      ' '
    );
    expect(parseSearchQuery(tooManyTerms)).toMatchObject({
      ok: false,
      reason: 'too_many_terms',
    });
    expect(containsQuery('a'.repeat(300), 'a'.repeat(MAX_SEARCH_QUERY_LENGTH + 1))).toBe(false);
  });

  it('matches words across fields without letting a quoted phrase bridge a field boundary', () => {
    expect(containsQueryInFields(['Deploy plan', 'PostgreSQL 17 on Friday'], 'deploy friday')).toBe(
      true
    );
    expect(
      containsQueryInFields(['Deploy plan', 'PostgreSQL 17 on Friday'], '"plan" "postgresql"')
    ).toBe(true);
    expect(
      containsQueryInFields(['Deploy plan', 'PostgreSQL 17 on Friday'], '"plan postgresql"')
    ).toBe(false);
    expect(containsQueryInFields([null, undefined, ''], 'deploy')).toBe(false);
  });

  it('extracts excerpts around the earliest matching term', () => {
    const multi = `${'a'.repeat(400)} Friday ${'b'.repeat(400)} PostgreSQL ${'c'.repeat(400)}`;
    expect(matchExcerpt(multi, 'PostgreSQL Friday')).toContain('Friday');
    const quoted = `${'a'.repeat(400)} shipping ${'b'.repeat(400)} pin ${'c'.repeat(400)}`;
    const excerpt = matchExcerpt(quoted, '"pin"');
    expect(excerpt).toContain(' pin ');
    expect(excerpt).not.toContain('shipping');
  });
});
