#!/usr/bin/env node
/** Rebuild NanoCore CI file costs from one downloaded full-log text export. */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const shardPattern = /^L0-L2 shard \(nanocore-\d+\)\t/u;
const timestampPattern = /^\uFEFF?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z (.*)$/u;
const resultPattern =
  /^(?:ok|not ok) (\d+) - (src\/\S+\.test\.ts) > .*# time=([0-9]+(?:\.[0-9]+)?)ms\s*$/u;
const resultWithoutDurationPattern = /^(?:ok|not ok) \d+ - src\/\S+\.test\.ts >/u;

/** Sum TAP case duration fields once per file; log output timestamps are batch flush times. */
function parseDurations(logText) {
  const measurements = [];
  const fileShards = new Map();
  const ordinals = new Map();
  for (const [lineIndex, rawLine] of logText.split('\n').entries()) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!shardPattern.test(line)) continue;
    const fields = line.split('\t');
    if (fields.length < 3)
      throw Error(`line ${lineIndex + 1}: shard log row has no timestamped payload`);
    const shard = fields[0];
    const message = timestampPattern.exec(fields.slice(2).join('\t'))?.[1];
    if (!message) continue;
    const result = resultPattern.exec(message);
    if (!result) {
      if (resultWithoutDurationPattern.test(message))
        throw Error(`line ${lineIndex + 1}: NanoCore TAP result has no duration field`);
      continue;
    }

    const [, ordinalText, file, durationText] = result;
    const ordinal = Number(ordinalText);
    const duration = Number(durationText);
    if (!Number.isSafeInteger(ordinal) || ordinal < 1 || !Number.isFinite(duration) || duration < 0)
      throw Error(`line ${lineIndex + 1}: invalid NanoCore TAP result number or duration`);
    const owner = fileShards.get(file);
    if (owner && owner !== shard)
      throw Error(`${file} appears in multiple shards: ${owner}, ${shard}`);
    fileShards.set(file, shard);
    const shardOrdinals = ordinals.get(shard) ?? new Set();
    if (shardOrdinals.has(ordinal)) throw Error(`${shard} repeats TAP result ${ordinal}`);
    shardOrdinals.add(ordinal);
    ordinals.set(shard, shardOrdinals);
    measurements.push([file, durationText]);
  }

  if (measurements.length === 0) throw Error('the log contains no measured NanoCore TAP results');
  for (const [shard, shardOrdinals] of ordinals) {
    const ordered = [...shardOrdinals].sort((a, b) => a - b);
    for (const [index, ordinal] of ordered.entries()) {
      if (ordinal !== index + 1) throw Error(`${shard} has an incomplete TAP result sequence`);
    }
  }
  return sumMeasurements(measurements);
}

function decimalUnits(value, scaleDigits) {
  const [whole, fraction = ''] = value.split('.');
  const scale = 10n ** BigInt(scaleDigits);
  return BigInt(whole) * scale + BigInt(fraction.padEnd(scaleDigits, '0') || '0');
}

/** Add decimal TAP fields exactly so binary rounding never moves a half millisecond. */
function sumMeasurements(measurements) {
  const scaleDigits = Math.max(
    ...measurements.map(([, duration]) => duration.split('.')[1]?.length ?? 0)
  );
  const totals = new Map();
  for (const [file, duration] of measurements) {
    const units = decimalUnits(duration, scaleDigits);
    totals.set(file, (totals.get(file) ?? 0n) + units);
  }
  return new Map([...totals].map(([file, units]) => [file, { units, scaleDigits }]));
}

function roundedFileMs({ units, scaleDigits }, file) {
  const scale = 10n ** BigInt(scaleDigits);
  const remainder = units % scale;
  let rounded = units / scale + (remainder * 2n >= scale ? 1n : 0n);
  if (rounded < 1n) rounded = 1n;
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER))
    throw Error(`${file} has an unsafe millisecond duration`);
  return Number(rounded);
}

function median(values) {
  const ordered = values.slice().sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
}

function positiveInteger(ms, file) {
  const rounded = Math.max(1, Math.round(ms));
  if (!Number.isSafeInteger(rounded)) throw Error(`${file} has an unsafe millisecond duration`);
  return rounded;
}

function buildTimings(logText, runId) {
  const totals = parseDurations(logText);
  const entries = [...totals]
    .map(([file, duration]) => [file, roundedFileMs(duration, file)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    sourceRuns: [runId],
    fallbackMs: positiveInteger(median(entries.map(([, ms]) => ms)), 'fallbackMs'),
    files: Object.fromEntries(entries),
  };
}

/** Match the repository JSON formatter instead of emitting a multiline one-item array. */
function serializeTimings(timings) {
  const entries = Object.entries(timings.files);
  return [
    '{',
    `  "sourceRuns": [${timings.sourceRuns.join(', ')}],`,
    `  "fallbackMs": ${timings.fallbackMs},`,
    '  "files": {',
    ...entries.map(
      ([file, ms], index) =>
        `    ${JSON.stringify(file)}: ${ms}${index === entries.length - 1 ? '' : ','}`
    ),
    '  }',
    '}',
    '',
  ].join('\n');
}

function main(argv) {
  if (argv.length < 2 || argv.length > 3) {
    console.error('Usage: node scripts/generate-ci-nanocore-timings.mjs RUN_ID LOG [OUTPUT]');
    return 2;
  }
  const [runIdText, logPath, outputPath] = argv;
  if (!/^[1-9]\d*$/u.test(runIdText) || !Number.isSafeInteger(Number(runIdText))) {
    console.error('generate-ci-nanocore-timings: RUN_ID must be a positive safe integer');
    return 2;
  }
  const defaultOutput = fileURLToPath(new URL('./ci-nanocore-timings.json', import.meta.url));
  try {
    const timings = buildTimings(readFileSync(resolve(logPath), 'utf8'), Number(runIdText));
    writeFileSync(resolve(outputPath ?? defaultOutput), serializeTimings(timings));
    console.log(
      `Wrote ${outputPath ?? defaultOutput}: ${Object.keys(timings.files).length} files.`
    );
    return 0;
  } catch (error) {
    console.error(`generate-ci-nanocore-timings: ${error.message}`);
    return 1;
  }
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === scriptPath)
  process.exitCode = main(process.argv.slice(2));
