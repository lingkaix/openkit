import { expect, it } from 'vitest';
import { takeBounded } from './bounded-text.js';

const TEXTS = [
  'Where is the lantern?',
  'It is not "so".\nReally.',
  'sch\u00f6n \u706f\u7b3c \ud83d\ude00 ok',
];

it('takes whole characters up to the limit of their JSON form, and goes on from there', () => {
  // The quote takes two bytes in JSON, the last character four.
  expect(takeBounded('a"\ud83d\ude00b', 0, 3)).toEqual({ part: 'a"', next: 2 });
  expect(takeBounded('a"\ud83d\ude00b', 2, 4)).toEqual({ part: '\ud83d\ude00', next: 4 });
  expect(takeBounded('a"\ud83d\ude00b', 4, 4)).toEqual({ part: 'b', next: null });
});

it('never cuts a text that fits, however often it runs', async () => {
  // The fault of the compiler shows only after a few hundred calls with time between them.
  const cut: string[] = [];
  for (let call = 0; call < 4000; call += 1) {
    const text = JSON.parse(JSON.stringify(TEXTS[call % TEXTS.length])) as string;
    const { part, next } = takeBounded(text, 0, 200);
    if (next !== null || part !== text) cut.push(part);
    if (call % 50 === 0) await new Promise((resolve) => setTimeout(resolve, 1));
  }
  expect(cut).toEqual([]);
});
