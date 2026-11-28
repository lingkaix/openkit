/**
 * Offline measurement of stock pi-ai streamed tool-argument parsing.
 *
 * One Responses function call of N argument deltas goes through
 * `processResponsesStream`. That path reparses the accumulated argument
 * document on every delta. The run prints parse counts and elapsed time.
 */
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { processResponsesStream } from '@earendil-works/pi-ai/api/openai-responses-shared';

const piAiPackagePath = fileURLToPath(
  new URL('../package.json', import.meta.resolve('@earendil-works/pi-ai'))
);
const piAiVersion = (JSON.parse(readFileSync(piAiPackagePath, 'utf8')) as { version: string })
  .version;

const SIZES = [8 * 1024, 64 * 1024] as const;
const DELTA_COUNTS = [100, 1000, 5000] as const;

interface Sample {
  readonly bytes: number;
  readonly deltas: number;
  readonly argumentParses: number;
  readonly jsonParses: number;
  readonly elapsedMs: number;
  readonly finalOk: boolean;
}

/** Builds one ASCII JSON object whose UTF-8 size is exactly `bytes`. */
function argumentJson(bytes: number): string {
  const prefix = '{"body":"';
  const suffix = '"}';
  const pad = bytes - prefix.length - suffix.length;
  if (pad < 1) throw new Error(`argument size ${bytes} is too small`);
  const value = `${prefix}${'a'.repeat(pad)}${suffix}`;
  if (Buffer.byteLength(value) !== bytes) throw new Error(`byte length drifted for ${bytes}`);
  return value;
}

/** Splits `value` into `count` nonempty pieces that join back to `value`. */
function splitDeltas(value: string, count: number): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let index = 0; index < count; index += 1) {
    const end = Math.round(((index + 1) * value.length) / count);
    const part = value.slice(start, end);
    if (part.length === 0) throw new Error(`empty delta at ${index} for ${value.length}`);
    parts.push(part);
    start = end;
  }
  if (parts.join('') !== value) throw new Error('delta split mismatch');
  return parts;
}

async function* events(deltas: readonly string[], full: string) {
  yield {
    type: 'response.output_item.added',
    output_index: 0,
    item: {
      type: 'function_call',
      call_id: 'call_measure',
      id: 'fc_measure',
      name: 'write_file',
      arguments: '',
    },
  };
  for (const delta of deltas) {
    yield { type: 'response.function_call_arguments.delta', output_index: 0, delta };
  }
  yield { type: 'response.function_call_arguments.done', output_index: 0, arguments: full };
  yield {
    type: 'response.output_item.done',
    output_index: 0,
    item: {
      type: 'function_call',
      call_id: 'call_measure',
      id: 'fc_measure',
      name: 'write_file',
      arguments: full,
    },
  };
  yield {
    type: 'response.completed',
    response: {
      id: 'resp_measure',
      status: 'completed',
      output: [
        {
          type: 'function_call',
          call_id: 'call_measure',
          id: 'fc_measure',
          name: 'write_file',
          arguments: full,
        },
      ],
      usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    },
  };
}

const stream = { push() {} };
const model = {
  id: 'measure',
  api: 'openai-responses',
  provider: 'openai',
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

async function measure(bytes: number, count: number): Promise<Sample> {
  const full = argumentJson(bytes);
  const deltas = splitDeltas(full, count);
  const originalParse = JSON.parse;
  let jsonParses = 0;
  let argumentParses = 0;
  // `{` is the accumulated argument document. partial-json's inner parses are quoted strings.
  JSON.parse = ((
    text: string,
    reviver?: (this: unknown, key: string, value: unknown) => unknown
  ) => {
    jsonParses += 1;
    if (typeof text === 'string' && text.charCodeAt(0) === 123) argumentParses += 1;
    return originalParse(text, reviver);
  }) as typeof JSON.parse;
  const output = {
    content: [] as Array<{ type?: string; arguments?: { body?: string } }>,
    stopReason: 'stop',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  const started = performance.now();
  try {
    await processResponsesStream(
      events(deltas, full),
      output as never,
      stream as never,
      model as never,
      undefined
    );
  } finally {
    JSON.parse = originalParse;
  }
  const elapsedMs = performance.now() - started;
  const body = output.content[0]?.arguments?.body;
  const finalOk = output.content[0]?.type === 'toolCall' && body === 'a'.repeat(bytes - 11);
  return { bytes, deltas: count, argumentParses, jsonParses, elapsedMs, finalOk };
}

function ratio(numerator: number, denominator: number): string {
  if (denominator === 0) return 'inf';
  return (numerator / denominator).toFixed(3);
}

const warmup = await measure(1024, 10);
if (!warmup.finalOk) throw new Error('warmup did not parse the streamed argument');

const samples: Sample[] = [];
for (const bytes of SIZES) {
  for (const deltas of DELTA_COUNTS) {
    const sample = await measure(bytes, deltas);
    samples.push(sample);
    console.log(
      [
        `bytes=${sample.bytes}`,
        `deltas=${sample.deltas}`,
        `argumentParses=${sample.argumentParses}`,
        `jsonParses=${sample.jsonParses}`,
        `elapsedMs=${sample.elapsedMs.toFixed(3)}`,
        `finalOk=${sample.finalOk}`,
      ].join(' ')
    );
  }
}

const at = (bytes: number, deltas: number) => {
  const sample = samples.find((row) => row.bytes === bytes && row.deltas === deltas);
  if (!sample) throw new Error(`missing sample ${bytes} ${deltas}`);
  return sample;
};

const scaleDeltas8Kb = ratio(at(8192, 5000).elapsedMs, at(8192, 100).elapsedMs);
const scaleDeltas64Kb = ratio(at(65536, 5000).elapsedMs, at(65536, 100).elapsedMs);
const scaleBytesAt5000 = ratio(at(65536, 5000).elapsedMs, at(8192, 5000).elapsedMs);
const max64KbMs = Math.max(
  at(65536, 100).elapsedMs,
  at(65536, 1000).elapsedMs,
  at(65536, 5000).elapsedMs
);
// Fifty times as many deltas at a fixed size is about 50x for a full reparse per delta.
const quadratic = Number(scaleDeltas8Kb) >= 10 && Number(scaleDeltas64Kb) >= 10;
const growth = quadratic ? 'quadratic' : 'linear';

console.log(`piAiVersion=${piAiVersion}`);
console.log(`scaleDeltas8KiB=${scaleDeltas8Kb}`);
console.log(`scaleDeltas64KiB=${scaleDeltas64Kb}`);
console.log(`scaleBytesAt5000Deltas=${scaleBytesAt5000}`);
console.log(`max64KiBMs=${max64KbMs.toFixed(3)}`);
console.log(`growth=${growth}`);
console.log(`over20msAt64KiB=${max64KbMs > 20}`);

if (samples.some((sample) => !sample.finalOk)) process.exit(1);
