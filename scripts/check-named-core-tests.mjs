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
import ts from 'typescript6';

import { admit, readRepoFile } from './lib/repo-reader.mjs';

const CORE_DIR = 'docs/core';
const PROMISE = /^\s*[-*] .*\(`(A-[A-Z]+-\d+)`; tier \d; enforced by: (.+)\)\s*$/u;
const TEST_PATH =
  /(?:`)?((?:apps|packages|scripts|tests)\/[A-Za-z0-9_./-]+\.(?:test|spec)\.[cm]?[jt]sx?)(?:`)?/gu;
const QUOTED = /"([^"]+)"/gu;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

const scriptPath = fileURLToPath(import.meta.url);

/** @param {string} path Test file path. */
function scriptKind(path) {
  if (path.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (path.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (path.endsWith('.ts') || path.endsWith('.mts') || path.endsWith('.cts')) {
    return ts.ScriptKind.TS;
  }
  return ts.ScriptKind.JS;
}

/** True when `expr` is `it`, `test`, or a modifier such as `it.skip`, but not `it.each`. */
function isTestCallee(expr) {
  if (ts.isIdentifier(expr) && (expr.text === 'it' || expr.text === 'test')) return true;
  return (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    (expr.expression.text === 'it' || expr.expression.text === 'test') &&
    expr.name.text !== 'each'
  );
}

/** True when `expr` is `it.each` or `test.each`. */
function isEachProperty(expr) {
  return (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    (expr.expression.text === 'it' || expr.expression.text === 'test') &&
    expr.name.text === 'each'
  );
}

/** True when `expr` is the table call or tagged table of `it.each` or `test.each`. */
function isEachTable(expr) {
  if (ts.isCallExpression(expr)) return isEachProperty(expr.expression);
  if (ts.isTaggedTemplateExpression(expr)) return isEachProperty(expr.tag);
  return false;
}

/**
 * The source spelling of a case title. A template expression keeps `${...}` as written.
 *
 * @param {import('typescript6').Node | undefined} node Title argument.
 * @param {import('typescript6').SourceFile} source Parsed file.
 */
function titleSpelling(node, source) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    const raw = node.getText(source);
    return raw.startsWith('`') && raw.endsWith('`') ? raw.slice(1, -1) : raw;
  }
  return null;
}

/**
 * Collects the titles of `it` and `test` calls, including `it.each`.
 *
 * @param {string} text Test file source.
 * @param {string} [path] File path, used only to choose the parser kind.
 */
export function testTitles(text, path = 'file.ts') {
  const titles = new Set();
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind(path));
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      (isTestCallee(node.expression) || isEachTable(node.expression))
    ) {
      const title = titleSpelling(node.arguments[0], source);
      if (title !== null) titles.add(title);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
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
          titlesOf.set(path, testTitles(readRepoFile(repoRoot, path) ?? '', path));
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
