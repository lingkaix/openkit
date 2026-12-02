#!/usr/bin/env node
/** Refresh measured NanoCore file costs from successful original-owner shard reports. */
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { nanoCoreShardCount } from './ci-l0-l2.mjs';

const reportPattern = /^nanocore-([1-9]\d*)-execution\.report$/u;

function walkFiles(directory, files = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) walkFiles(path, files);
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

function median(values) {
  if (!values.length) throw Error('NanoCore timing median requires observations');
  const ordered = values.slice().sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
}

function reportPath(file) {
  const normalized = file.split('\\').join('/');
  if (normalized.startsWith('src/')) return normalized;
  const match = normalized.match(/(?:^|\/)apps\/nanocore\/(src\/.+\.test\.ts)$/u);
  return match?.[1];
}

function readRun(directory) {
  const name = basename(resolve(directory));
  if (!/^[1-9]\d*$/u.test(name) || !Number.isSafeInteger(Number(name)))
    throw Error('NanoCore timing source directory must end in a numeric run id');
  const reports = new Map();
  for (const file of walkFiles(directory)) {
    const match = basename(file).match(reportPattern);
    if (match && basename(dirname(file)) === 'nanocore') reports.set(Number(match[1]), file);
  }
  const shards = [...reports.keys()].sort((a, b) => a - b);
  if (shards.length !== nanoCoreShardCount || shards.some((shard, index) => shard !== index + 1))
    throw Error(`NanoCore timing run ${name} lacks a complete contiguous shard report set`);
  const files = {};
  for (const shard of shards) {
    const file = reports.get(shard);
    const report = JSON.parse(readFileSync(file, 'utf8'));
    if (report?.success !== true || !Array.isArray(report.testResults))
      throw Error(`NanoCore timing report ${file} is not a successful execution report`);
    for (const result of report.testResults) {
      const path = reportPath(result.name);
      if (
        !path ||
        result.status !== 'passed' ||
        !Number.isFinite(result.startTime) ||
        !Number.isFinite(result.endTime) ||
        result.endTime <= result.startTime
      )
        throw Error(`NanoCore timing report ${file} has invalid file evidence`);
      if (files[path] !== undefined)
        throw Error(`NanoCore timing run ${name} does not execute ${path} exactly once`);
      files[path] = result.endTime - result.startTime;
    }
  }
  return { id: Number(name), shardCount: shards.length, files };
}

function currentTestFiles(root) {
  const base = join(root, 'apps/nanocore/src');
  if (!existsSync(base)) throw Error('NanoCore timing refresh requires apps/nanocore/src');
  return new Set(
    walkFiles(base)
      .map((file) => relative(base, file).split(sep).join('/'))
      .filter((file) => file.endsWith('.test.ts'))
      .map((file) => `src/${file}`)
  );
}

/** Write deterministic median file milliseconds from two or three complete successful run directories. */
export function refreshTimings(
  runDirectories,
  { root = process.cwd(), output = join(root, 'scripts/ci-nanocore-timings.json') } = {}
) {
  if (!Array.isArray(runDirectories) || runDirectories.length < 2 || runDirectories.length > 3)
    throw Error('NanoCore timing refresh requires two or three run directories');
  const runs = runDirectories.map(readRun);
  if (new Set(runs.map((run) => run.id)).size !== runs.length)
    throw Error('NanoCore timing refresh requires distinct source runs');
  const current = currentTestFiles(root);
  const paths = [...new Set(runs.flatMap((run) => Object.keys(run.files)))].sort();
  const files = {};
  for (const path of paths) {
    if (!current.has(path)) continue;
    const observations = runs.map((run) => run.files[path]).filter((value) => value !== undefined);
    if (observations.length) files[path] = Math.max(1, Math.round(median(observations)));
  }
  const values = Object.values(files);
  if (!values.length) throw Error('NanoCore timing refresh found no current measured files');
  const data = {
    sourceRuns: runs.map((run) => run.id),
    fallbackMs: Math.max(1, Math.round(median(values))),
    files,
  };
  const temporary = join(dirname(output), `.${basename(output)}.${process.pid}.tmp`);
  const text = JSON.stringify(data, null, 2).replace(
    /"sourceRuns": \[[\s\S]+?\]/u,
    `"sourceRuns": [${data.sourceRuns.join(', ')}]`
  );
  writeFileSync(temporary, `${text}\n`);
  renameSync(temporary, output);
  return { data, output };
}

function argumentsParser(args) {
  const directories = [];
  let output;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--output' && index + 1 < args.length) output = resolve(args[++index]);
    else if (args[index].startsWith('-')) throw Error('Unknown NanoCore timing refresh option');
    else directories.push(resolve(args[index]));
  }
  return { directories, output };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { directories, output } = argumentsParser(process.argv.slice(2));
    const result = refreshTimings(directories, { ...(output ? { output } : {}) });
    console.log(
      JSON.stringify({
        sourceRuns: result.data.sourceRuns,
        files: Object.keys(result.data.files).length,
        fallbackMs: result.data.fallbackMs,
        output: result.output,
      })
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
