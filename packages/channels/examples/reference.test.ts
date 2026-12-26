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

it('shows every stored request, each answer beside its own request, and only stored errors', () => {
  const { requests, responses } = JSON.parse(read('../../protocol/conformance/channel-v1.json'));
  const shown = blocks('json').map((text) => JSON.parse(text));
  expect(shown.filter(({ method }) => method)).toHaveLength(requests.length);
  for (const [index, example] of shown.entries()) {
    if (example.method) expect(requests).toContainEqual(example);
    else expect(responses).toContainEqual(example);
    if (example.result)
      expect(shown[index - 1]).toMatchObject({ id: example.id, method: expect.any(String) });
  }
});

it('names every method, result and error of the protocol, and its limits where it defines them', () => {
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
  const limit = CHANNEL_TEXT_LIMIT.toLocaleString('en');
  const cut = (CHANNEL_TEXT_LIMIT + 1).toLocaleString('en');
  const size = `${CHANNEL_FRAME_BYTES / 1024} KiB`;
  for (const definition of [
    `- A body has at most ${size}.`,
    `More than ${limit} counts as ${limit}`,
    `A text of more than ${limit} characters starts no work`,
    `larger than ${size}, cut it to ${cut} characters`,
  ])
    expect(page).toContain(definition);
});
