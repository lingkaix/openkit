#!/usr/bin/env node
/**
 * Blocks a tracked Markdown file that cites a repository path in backticks when that path is absent.
 *
 * A citation is a backtick token with no spaces or placeholders. It starts at the repository root
 * (`apps/`, `packages/`, `tests/`, `docs/`, `skills/`, `containers/`, `.github/`), with `scripts/`
 * (the nearest directory that has a `scripts/` folder, otherwise the repository `scripts/`), or
 * with `src/` from the nearest package. A module guide under `src/` may also cite `./` and `../`.
 * A citation needs a known file extension. Decision records and audits name removed files on
 * purpose and are not checked. A line that says "not a repository path" is an example that is
 * meant to be absent. HTML comments are skipped.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { admit, readRepoFile } from './lib/repo-reader.mjs';

const ROOT_PREFIXES = [
  'apps/',
  'packages/',
  'tests/',
  'docs/',
  'skills/',
  'containers/',
  '.github/',
];
const SKIP_FILES = [/^docs\/decisions\//u, /^docs\/audits\//u];
const EXTENSIONS = new Set([
  'cjs',
  'example',
  'js',
  'json',
  'jsonc',
  'jsx',
  'md',
  'mjs',
  'py',
  'rs',
  'sh',
  'toml',
  'ts',
  'tsx',
  'yaml',
  'yml',
]);
const SPAN = /(?<!`)`([^`\n]+)`(?!`)/gu;
const EXEMPT = 'not a repository path';

const scriptPath = fileURLToPath(import.meta.url);

/** Environment for git so a parent GIT_DIR cannot hide this checkout. */
function gitEnv() {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  return env;
}

/** @param {string} root Repository root. @returns {string[]} Tracked Markdown paths. */
function trackedMarkdown(root) {
  const listed = spawnSync('git', ['ls-files', '-z'], {
    cwd: root,
    encoding: 'utf8',
    env: gitEnv(),
  });
  if (listed.status !== 0) {
    throw new Error(listed.stderr || 'git ls-files failed');
  }
  return listed.stdout.split('\0').filter((path) => path.endsWith('.md'));
}

/** Replaces HTML comments with spaces so a cited path inside one is not a citation. */
function maskComments(text) {
  return text.replace(/<!--[\s\S]*?-->/gu, (comment) => comment.replace(/[^\n]/gu, ' '));
}

/**
 * One path-shaped token, or null when the token is a command, a placeholder, or prose.
 *
 * @param {string} raw
 */
function cleanCandidate(raw) {
  let text = raw.trim().replace(/^['"]+|['"]+$/gu, '');
  if (text.includes('=')) text = text.slice(text.lastIndexOf('=') + 1);
  text = text.replace(/^[('"[]+/u, '').replace(/[),.;:]+$/u, '');
  text = text.split('#')[0].split('?')[0];
  text = text.replace(/:\d+(?:-\d+)?$/u, '');
  if (
    !text ||
    /\s/u.test(text) ||
    text.startsWith('/') ||
    text.includes('//') ||
    text.includes('...') ||
    /[<>*[\]{}$]/u.test(text)
  ) {
    return null;
  }
  return text;
}

/** @param {string} citation */
function isCheckedShape(citation) {
  if (citation.endsWith('/')) return false;
  const base = citation.slice(citation.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return false;
  if (/YYYY|short_name/u.test(citation)) return false;
  return EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}

/** @param {string} citation */
function isCitationPrefix(citation) {
  return (
    citation.startsWith('src/') ||
    citation.startsWith('scripts/') ||
    citation.startsWith('./') ||
    citation.startsWith('../') ||
    ROOT_PREFIXES.some((prefix) => citation.startsWith(prefix))
  );
}

/**
 * Nearest ancestor that contains a `scripts/` directory, or the repository root.
 *
 * @param {string} root
 * @param {string} markdownFile
 */
function scriptsHome(root, markdownFile) {
  let dir = dirname(markdownFile);
  while (dir !== '.' && dir !== '') {
    if (admit(root, join(dir, 'scripts')) === 'directory') return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return '';
}

/**
 * Nearest package directory below the repository root, or null at the root package.
 *
 * @param {string} root
 * @param {string} markdownFile
 */
function packageDir(root, markdownFile) {
  let dir = dirname(markdownFile);
  while (dir !== '.' && dir !== '') {
    if (admit(root, join(dir, 'package.json')) === 'file') return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Repository-relative path a citation names, or null when this file should not check it.
 *
 * @param {string} root
 * @param {string} markdownFile
 * @param {string} citation
 */
function resolveCitation(root, markdownFile, citation) {
  if (citation.startsWith('src/')) {
    const pkg = packageDir(root, markdownFile);
    if (pkg === null) return null;
    return join(pkg, citation);
  }
  if (citation.startsWith('scripts/')) {
    const home = scriptsHome(root, markdownFile);
    const local = home === '' ? citation : join(home, citation);
    if (home !== '' && admit(root, local) === 'file') return local;
    if (admit(root, citation) === 'file') return citation;
    return local;
  }
  if (citation.startsWith('./') || citation.startsWith('../')) {
    if (!markdownFile.includes('/src/')) return null;
    const resolved = relative(root, resolve(root, dirname(markdownFile), citation));
    if (resolved.startsWith('..') || resolved === '') return null;
    return resolved;
  }
  return citation;
}

/** @param {string} span */
function candidates(span) {
  /** @type {string[]} */
  const found = [];
  for (const part of span.split(/\s+/u)) {
    const cleaned = cleanCandidate(part);
    if (cleaned && isCitationPrefix(cleaned) && isCheckedShape(cleaned)) found.push(cleaned);
  }
  return found;
}

/**
 * Missing backtick citations in tracked Markdown.
 *
 * @param {string} root Repository root.
 * @returns {string[]} `file:line: missing path <path>` lines.
 */
export function findings(root) {
  /** @type {string[]} */
  const missing = [];
  for (const file of trackedMarkdown(root)) {
    if (SKIP_FILES.some((pattern) => pattern.test(file))) continue;
    const raw = readRepoFile(root, file);
    if (raw === null) {
      missing.push(`${file}:1: missing path ${file}`);
      continue;
    }
    const text = maskComments(raw);
    const lines = text.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.includes(EXEMPT)) continue;
      SPAN.lastIndex = 0;
      let match = SPAN.exec(line);
      while (match) {
        for (const citation of candidates(match[1])) {
          const resolved = resolveCitation(root, file, citation);
          if (resolved === null) continue;
          if (admit(root, resolved) !== 'file') {
            missing.push(`${file}:${index + 1}: missing path ${citation}`);
          }
        }
        match = SPAN.exec(line);
      }
    }
  }
  return missing;
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  const { values: options } = parseArgs({
    options: {
      root: { type: 'string', default: join(dirname(scriptPath), '..') },
    },
  });
  const result = findings(resolve(options.root));
  if (result.length === 0) {
    console.log('doc paths: every cited repository path exists');
  } else {
    for (const finding of result) console.error(finding);
    console.error(`doc paths: ${result.length} missing`);
    process.exitCode = 1;
  }
}
