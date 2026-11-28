import { describe, expect, it } from 'vitest';
import { notebookEmbeddedRawPaths } from './notebook-embeds.js';

/** Reserved index bytes keep path-resolution cases independent of ordinary Page profile fields. */
function index(body: string): string {
  return `---\nokf_version: "0.2"\n---\n# Notebook\n\n${body}\n`;
}

describe('Notebook embedded raw paths', () => {
  it('resolves RFC 3986 page-relative destinations, escapes, queries and reference-style images', () => {
    expect(
      notebookEmbeddedRawPaths(
        'index.md',
        index(
          [
            '![One](../raw/sources/a%20b.png?download=1#image)',
            '![Same](../raw/sources/a%20b.png)',
            '![Two][original]',
            '',
            '[original]: ../raw/sources/second.png',
          ].join('\n')
        )
      )
    ).toEqual(['sources/a b.png', 'sources/second.png']);
    // A nested reserved index has no frontmatter under OKF.
    expect(
      notebookEmbeddedRawPaths('topic/index.md', '# Topic\n\n![Nested](../../raw/sources/a.png)\n')
    ).toEqual(['sources/a.png']);
  });

  it('keeps code, external images, traversal, malformed URIs and excluded raw paths unadmitted', () => {
    expect(
      notebookEmbeddedRawPaths(
        'index.md',
        index(
          [
            '`![Inline example](../raw/sources/inline.png)`',
            '```md',
            '![Fenced example](../raw/sources/fenced.png)',
            '```',
            '![Outside](../raw/image.png)',
            '![Outside KB](../../raw/sources/outside.png)',
            '![Escape and return](../../knowledge-base/raw/sources/outside.png)',
            '![Whitespace traversal](< ../../raw/sources/outside.png>)',
            '![External](https://example.invalid/raw/sources/external.png)',
            '![Network](//example.invalid/raw/sources/network.png)',
            '![Bad escape](../raw/sources/%ZZ.png)',
            '![Encoded separator](../raw/sources/a%2fb.png)',
            '![Encoded traversal](../raw/sources/%2e%2e/outside.png)',
            '[Ordinary link](../raw/sources/link.png)',
          ].join('\n')
        )
      )
    ).toEqual([]);
  });
});
