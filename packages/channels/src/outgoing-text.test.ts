import { expect, it } from 'vitest';
import { answer, notice } from './outgoing-text.js';

it('includes a complete link only when the notice and line break leave enough room', () => {
  const text = '🔔'.repeat(80);
  const link = 'l'.repeat(79);
  expect(notice(text, link, 160)).toEqual({ text, link });
  expect(notice(text, `${link}x`, 160)).toEqual({ text, link: null });
  expect(notice(text, null, 160)).toEqual({ text, link: null });
  expect(notice('x'.repeat(160), link, 160)).toEqual({ text: 'x'.repeat(160), link: null });
});

it('keeps at least 80 characters of a long answer beside its link', () => {
  const text = '🌍'.repeat(200);
  const link = 'l'.repeat(78);
  expect(answer(text, link, 160)).toEqual({ text: `${'🌍'.repeat(80)}…`, link });
  for (const where of [null, `${link}x`, 'l'.repeat(200)]) {
    const result = answer(text, where, 160);
    expect(result.link).toBeNull();
    expect(Array.from(result.text)).toHaveLength(160);
    expect(result.text.endsWith('… The whole answer is in OpenKit.')).toBe(true);
  }
  expect(answer('Short.', null, 160)).toEqual({ text: 'Short.', link: null });
});
