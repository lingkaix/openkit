#!/usr/bin/env node
/**
 * Blocks a Core anchor whose enforcer names a test file or a test case that does not exist.
 *
 * Core README, Anchors: the enforcer names a contract test by path and case name.
 */
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { admit, readRepoFile } from './lib/repo-reader.mjs';

const CORE_DIR = 'docs/core';
const PROMISE = /^\s*[-*] .*\(`(A-[A-Z]+-\d+)`; tier \d; enforced by: (.+)\)\s*$/u;
const TEST_PATH =
  /(?:`)?((?:apps|packages|scripts|tests)\/[A-Za-z0-9_./-]+\.(?:test|spec)\.[cm]?[jt]sx?)(?:`)?/gu;
const QUOTED = /"([^"]+)"/gu;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

const scriptPath = fileURLToPath(import.meta.url);

/** Reads a quoted or template string that starts at `index`. */
function readString(text, index) {
  const quote = text[index];
  if (quote !== "'" && quote !== '"' && quote !== '`') return null;
  let value = '';
  for (let i = index + 1; i < text.length; i += 1) {
    if (text[i] === '\\') {
      value += text[i + 1] ?? '';
      i += 1;
      continue;
    }
    if (text[i] === quote) return { value, end: i + 1 };
    value += text[i];
  }
  return null;
}

/** Skips a balanced `(...)` or `` `...` `` that starts at `index`. */
function skipGroup(text, index) {
  const open = text[index];
  if (open === '`') {
    for (let i = index + 1; i < text.length; i += 1) {
      if (text[i] === '\\') {
        i += 1;
        continue;
      }
      if (text[i] === '`') return i + 1;
    }
    return text.length;
  }
  if (open !== '(') return index;
  let depth = 0;
  for (let i = index; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const str = readString(text, i);
      if (!str) return text.length;
      i = str.end - 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

function skipWs(text, index) {
  let i = index;
  while (i < text.length && /\s/u.test(text[i])) i += 1;
  return i;
}

/** Skips TypeScript type arguments that start at `index`. */
function skipAngles(text, index) {
  if (text[index] !== '<') return index;
  let depth = 0;
  for (let i = index; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const str = readString(text, i);
      if (!str) return text.length;
      i = str.end - 1;
      continue;
    }
    if (ch === '<') depth += 1;
    else if (ch === '>') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

/** Collects the titles of `it` and `test` calls, including `it.each`. */
export function testTitles(source) {
  const titles = new Set();
  const start = /\b(?:it|test)(?:\.[A-Za-z_$][\w$]*)*/gu;
  for (const match of source.matchAll(start)) {
    let i = skipWs(source, match.index + match[0].length);
    if (source[i] === '<') i = skipWs(source, skipAngles(source, i));
    // `it.each(...)` and `it.each\`...\`` take the table first; the title is the next call.
    if (source[i] === '`') i = skipWs(source, skipGroup(source, i));
    else if (source[i] === '(') {
      const after = skipWs(source, i + 1);
      if (source[after] !== "'" && source[after] !== '"' && source[after] !== '`') {
        i = skipWs(source, skipGroup(source, i));
      }
    }
    if (source[i] !== '(') continue;
    i = skipWs(source, i + 1);
    const title = readString(source, i);
    if (title) titles.add(title.value);
  }
  return titles;
}

/** Lists named test files and case names from one Core enforcer clause. */
export function namedTests(enforcer) {
  const named = [];
  const paths = [...enforcer.matchAll(TEST_PATH)];
  for (const [index, match] of paths.entries()) {
    const path = match[1];
    if (!TEST_FILE.test(path)) continue;
    const start = match.index + match[0].length;
    const end = index + 1 < paths.length ? paths[index + 1].index : enforcer.length;
    const cases = [...enforcer.slice(start, end).matchAll(QUOTED)].map((item) => item[1]);
    named.push({ path, cases });
  }
  return named;
}

/** Returns one finding per missing file, missing case list, or missing case name. */
export function findings(repoRoot) {
  const core = join(repoRoot, CORE_DIR);
  if (admit(repoRoot, CORE_DIR) !== 'directory') {
    return [`${CORE_DIR}: missing directory`];
  }
  const out = [];
  const titlesOf = new Map();
  for (const name of readdirSync(core)
    .filter((file) => file.endsWith('.md'))
    .sort()) {
    const source = `${CORE_DIR}/${name}`;
    const text = readRepoFile(repoRoot, source);
    if (text === null) {
      out.push(`${source}: unreadable`);
      continue;
    }
    for (const [lineIndex, line] of text.split('\n').entries()) {
      const promise = PROMISE.exec(line);
      if (!promise) continue;
      const where = `${source}:${lineIndex + 1} ${promise[1]}`;
      for (const { path, cases } of namedTests(promise[2])) {
        if (admit(repoRoot, path) !== 'file') {
          out.push(`${where}: missing test file ${path}`);
          continue;
        }
        if (cases.length === 0) {
          out.push(`${where}: ${path} names no test case`);
          continue;
        }
        if (!titlesOf.has(path)) {
          titlesOf.set(path, testTitles(readRepoFile(repoRoot, path) ?? ''));
        }
        const titles = titlesOf.get(path);
        for (const title of cases) {
          if (!titles.has(title)) out.push(`${where}: missing test case ${path} "${title}"`);
        }
      }
    }
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  const { values: options } = parseArgs({
    options: {
      root: { type: 'string', default: join(dirname(scriptPath), '..') },
    },
  });
  const result = findings(resolve(options.root));
  if (result.length === 0) {
    console.log('named Core tests: every named test case exists');
  } else {
    for (const finding of result) console.error(finding);
    console.error(`named Core tests: ${result.length} missing`);
    process.exitCode = 1;
  }
}
