import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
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

/**
 * Runs in a process of its own without the test runner, whose own compiled code hides the fault. It
 * shows after some hundred calls with time between them, in most processes on arm64 and rarely on x64.
 */
const MANY_CALLS = `
  const [module, texts] = process.argv.slice(1);
  const { takeBounded } = await import(module);
  const TEXTS = JSON.parse(texts);
  const cut = [];
  for (let call = 0; call < 4000; call += 1) {
    const text = JSON.parse(JSON.stringify(TEXTS[call % TEXTS.length]));
    const { part, next } = takeBounded(text, 0, 200);
    if (next !== null || part !== text) cut.push(part);
    if (call % 50 === 0) await new Promise((resolve) => setTimeout(resolve, 1));
  }
  console.log(JSON.stringify(cut));
`;

it('never cuts a text that fits, however often Node runs it', async () => {
  const module = new URL('./bounded-text.ts', import.meta.url).href;
  const args = ['--input-type=module', '-e', MANY_CALLS, module, JSON.stringify(TEXTS)];
  const { stdout } = await promisify(execFile)(process.execPath, args);
  expect(JSON.parse(stdout)).toEqual([]);
});
