import { readFileSync } from 'node:fs';
import {
  CHANNEL_FRAME_BYTES,
  CHANNEL_TEXT_LIMIT,
  ChannelErrorSchema,
  ChannelOutcomeSchema,
  ChannelRequestSchema,
} from '@openkit/protocol/channel';
import { expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const page = read('../../../skills/openkit-ops/references/channel-program.en.md');
const blocks = (language: string) =>
  [...page.matchAll(/^```(\w+)\n(.*?)^```$/gmsu)].flatMap(([, found, text]) =>
    found === language ? [text!] : []
  );

it('prints the example program as it is', () => {
  expect(blocks('js')).toEqual([read('./telegram.mjs')]);
});

it('shows only stored examples of the protocol, and every kind of request', () => {
  const stored = JSON.parse(read('../../protocol/conformance/channel-v1.json'));
  const shown = blocks('json').map((text) => JSON.parse(text));
  for (const example of shown)
    expect([...stored.requests, ...stored.responses]).toContainEqual(example);
  for (const request of stored.requests) expect(shown).toContainEqual(request);
});

it('names every method, result, error and limit of the protocol', () => {
  for (const { shape } of ChannelRequestSchema.options)
    expect(page).toContain(`### \`${shape.method.value}\``);
  for (const result of ChannelOutcomeSchema.shape.result.options)
    expect(page).toContain(`| \`${result}\` |`);
  for (const { shape } of ChannelErrorSchema.options)
    for (const code of shape.code.values) {
      const row = page.split('\n').find((line) => line.startsWith(`| ${code} |`));
      expect(row, String(code)).toBeDefined();
      if ('value' in shape.message) expect(row).toContain(`\`${shape.message.value}\``);
    }
  expect(page).toContain(`${CHANNEL_FRAME_BYTES / 1024} KiB`);
  expect(page).toContain(CHANNEL_TEXT_LIMIT.toLocaleString('en'));
});
