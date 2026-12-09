import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const AGENT = 'agent';
const SESSION = 'session';
const spacedTerm = new RegExp(`\\b${AGENT}\\s+${SESSION}s?\\b`, 'iu');
const hyphenatedTerm = new RegExp(
  `(?<![A-Za-z0-9_/.\\-])${AGENT}-${SESSION}s?(?![A-Za-z0-9_/\\-]|\\.[A-Za-z0-9])`,
  'iu'
);
const textExtensions = new Set([
  '.c',
  '.cc',
  '.cpp',
  '.css',
  '.go',
  '.graphql',
  '.h',
  '.html',
  '.java',
  '.js',
  '.json',
  '.jsonc',
  '.jsx',
  '.md',
  '.mjs',
  '.proto',
  '.py',
  '.rego',
  '.rs',
  '.sh',
  '.sql',
  '.toml',
  '.ts',
  '.tsx',
  '.yaml',
  '.yml',
]);
const excludedDirectories = new Set([
  '.codegraph',
  '.git',
  '.next',
  '.turbo',
  'build',
  'coverage',
  'dist',
  'external',
  'generated',
  'node_modules',
  'openapi',
  'target',
  'temp',
  'third_party',
  'vendor',
  'vendored',
]);
const historicalDocDirectories = new Set([
  'audits',
  'changes',
  'rejected',
  'retired',
  'superseded',
  'working_logs',
]);
const generatedFiles = new Set(['Cargo.lock', 'pnpm-lock.yaml', 'package-lock.json', 'yarn.lock']);

/** Returns whether one repository-relative directory is outside the active first-party corpus. */
function excludesDirectory(parts) {
  if (parts.some((part) => excludedDirectories.has(part))) return true;
  return parts[0] === 'docs' && parts.some((part) => historicalDocDirectories.has(part));
}

/** Returns whether one file is active first-party prose, source, config, or test text. */
function includesFile(parts) {
  const name = parts.at(-1);
  if (generatedFiles.has(name) || name.includes('.generated.')) return false;
  if (parts.join('/') === 'docs/INDEX.md') return false;
  return textExtensions.has(extname(name)) || ['Dockerfile', 'Containerfile'].includes(name);
}

/** Lists active first-party text files in stable repository-relative order. */
function activeFiles(directory = repoRoot, parts = []) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    const nextParts = [...parts, entry.name];
    if (entry.isDirectory()) {
      if (!excludesDirectory(nextParts))
        files.push(...activeFiles(join(directory, entry.name), nextParts));
    } else if (entry.isFile() && includesFile(nextParts)) {
      files.push(join(directory, entry.name));
    }
  }
  return files;
}

/** Removes inline code and Markdown link destinations before prose classification. */
function withoutInlineCode(text) {
  return text.replace(/`[^`]*`/gu, '').replace(/\]\([^)]*\)/gu, ']');
}

/** Extracts only comment/JSDoc and test-description prose from one source file. */
function sourceProse(lines, extension) {
  const prose = lines.map(() => []);
  let blockEnd = null;

  for (const [lineIndex, line] of lines.entries()) {
    let index = 0;
    let quote = null;
    let escaped = false;
    while (index < line.length) {
      if (blockEnd !== null) {
        const end = line.indexOf(blockEnd, index);
        prose[lineIndex].push(line.slice(index, end === -1 ? line.length : end));
        if (end === -1) break;
        index = end + blockEnd.length;
        blockEnd = null;
        continue;
      }
      const character = line[index];
      if (quote !== null) {
        if (escaped) escaped = false;
        else if (character === '\\') escaped = true;
        else if (character === quote) quote = null;
        index += 1;
        continue;
      }
      if (['"', "'", '`'].includes(character)) {
        quote = character;
        index += 1;
        continue;
      }
      if (line.startsWith('/*', index) || line.startsWith('<!--', index)) {
        blockEnd = line.startsWith('/*', index) ? '*/' : '-->';
        index += blockEnd === '*/' ? 2 : 4;
        continue;
      }
      if (line.startsWith('//', index)) {
        prose[lineIndex].push(line.slice(index + 2));
        break;
      }
      if (
        (extension === '.py' ||
          extension === '.sh' ||
          extension === '.yaml' ||
          extension === '.yml') &&
        character === '#'
      ) {
        prose[lineIndex].push(line.slice(index + 1));
        break;
      }
      if (extension === '.sql' && line.startsWith('--', index)) {
        prose[lineIndex].push(line.slice(index + 2));
        break;
      }
      index += 1;
    }

    const description = line.match(
      /\b(?:test|it|describe)(?:\.[A-Za-z]+)*(?:\([^)]*\))?\s*\(\s*(['"`])([^'"`]*)\1/u
    );
    if (description) prose[lineIndex].push(description[2]);
  }
  return prose;
}

/** Returns bounded line findings for non-canonical terminology in one text file. */
function terminologyFindings(path, text) {
  const lines = text.split(/\r?\n/u);
  const markdown = extname(path) === '.md';
  const prose = markdown ? lines.map(() => []) : sourceProse(lines, extname(path));
  let fenced = false;
  // YAML frontmatter holds identifiers (for example the `aspect` slug), not prose.
  let frontmatter = markdown && lines[0] === '---';
  const findings = [];

  for (const [lineIndex, line] of lines.entries()) {
    if (frontmatter) {
      if (lineIndex > 0 && line === '---') frontmatter = false;
      continue;
    }
    if (spacedTerm.test(line)) findings.push({ line: lineIndex + 1, term: 'spaced' });
    if (markdown) {
      if (/^\s*```/u.test(line)) {
        fenced = !fenced;
        continue;
      }
      if (!fenced) prose[lineIndex].push(line);
    }
    if (prose[lineIndex].some((fragment) => hyphenatedTerm.test(withoutInlineCode(fragment)))) {
      findings.push({ line: lineIndex + 1, term: 'hyphenated-prose' });
    }
  }
  return findings;
}

/** Paths that record history or mirror other owners; retired terms may stay there. */
const retiredTermSkips = [
  /^docs\/decisions\//u,
  /^release-notes\//u,
  /^docs\/okf-spec-v[^/]*-snapshot\.md$/u,
  /^docs\/core\/truth-index\.(?:md|json)$/u,
  /^docs\/glossary\.md$/u,
];

/** Splits one GFM table row on unescaped pipes and unescapes `\|` inside cells. */
function tableCells(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return [];
  return trimmed
    .slice(1, -1)
    .split(/(?<!\\)\|/u)
    .map((cell) => cell.trim().replaceAll('\\|', '|'));
}

/** Compiles a Match cell: `/pattern/flags`, or a bare pattern with the default `iu` flags. */
function matchPattern(cell) {
  const source = cell.replace(/^`|`$/gu, '');
  const literal = source.match(/^\/(.+)\/([dgimsuvy]*)$/u);
  return literal ? new RegExp(literal[1], literal[2]) : new RegExp(source, 'iu');
}

/** Parses the Retired Terms table of `docs/glossary.md` (AGENTS.md T-5). */
export function retiredTerms(glossary) {
  const section = glossary.split(/^### Retired Terms$/mu)[1]?.split(/^#{2,3} /mu)[0] ?? '';
  const rows = [];
  for (const line of section.split('\n')) {
    const cells = tableCells(line);
    if (![5, 6].includes(cells.length) || !cells[1].startsWith('`')) continue;
    const [term, match, scope, replacement, mode, except = ''] = cells;
    if (!['prose', 'raw'].includes(scope) || !['report', 'block'].includes(mode)) {
      throw new Error(`docs/glossary.md Retired Terms row "${term}" has an invalid scope or mode`);
    }
    rows.push({
      term,
      pattern: matchPattern(match),
      scope,
      replacement,
      mode,
      except: except.startsWith('`') ? matchPattern(except) : null,
    });
  }
  return rows;
}

/** Returns retired-term findings for one file; `prose` rows see only prose fragments. */
export function retiredTermFindings(path, text, rows) {
  const lines = text.split(/\r?\n/u);
  const markdown = extname(path) === '.md';
  const prose = markdown ? lines.map(() => []) : sourceProse(lines, extname(path));
  let fenced = false;
  let frontmatter = markdown && lines[0] === '---';
  const findings = [];
  for (const [lineIndex, line] of lines.entries()) {
    if (frontmatter) {
      if (lineIndex > 0 && line === '---') frontmatter = false;
    } else if (markdown) {
      if (/^\s*```/u.test(line)) fenced = !fenced;
      else if (!fenced) prose[lineIndex].push(line);
    }
    for (const row of rows) {
      if (row.except?.test(path) || row.except?.test(line)) continue;
      const hit =
        row.scope === 'raw'
          ? row.pattern.test(line)
          : prose[lineIndex].some((fragment) => row.pattern.test(withoutInlineCode(fragment)));
      if (hit)
        findings.push({
          line: lineIndex + 1,
          term: row.term,
          mode: row.mode,
          use: row.replacement,
        });
    }
  }
  return findings;
}

test('parses retired terms with flags and escaped pipes, and fails only block rows', () => {
  const rows = retiredTerms(
    [
      '### Retired Terms',
      '',
      '| Retired term | Match | Scope | Use instead | Mode |',
      '| --- | --- | --- | --- | --- |',
      '| Old Thing | `\\bold thing\\b` | prose | new thing | block |',
      '| Lease | `/((?<![A-Za-z])[Ll]ease\\|[a-z]Lease)/u` | raw | claim | report | `/^packages\\/storage\\/\\|lease_ttl/u` |',
      '',
      '### Next',
    ].join('\n')
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0].pattern.flags, 'iu');
  assert.equal(rows[1].pattern.flags, 'u');
  assert.equal(rows[1].pattern.source, '((?<![A-Za-z])[Ll]ease|[a-z]Lease)');
  const text =
    '// one OLD thing\nconst recoveryLease = 1;\nconst release = 2; // Please\nLease handles';
  assert.deepEqual(
    retiredTermFindings('a.ts', text, rows).map(({ line, mode }) => [line, mode]),
    [
      [1, 'block'],
      [2, 'report'],
      [4, 'report'],
    ]
  );
  assert.deepEqual(retiredTermFindings('a.md', 'See `old thing`.', rows), []);
  assert.deepEqual(retiredTermFindings('packages/storage/x.ts', 'const lease = 1;', rows), []);
  assert.deepEqual(retiredTermFindings('b.json', '"deadline": "Host lease_ttl"', rows), []);
});

test('retired terms from docs/glossary.md do not return in active first-party text', () => {
  const rows = retiredTerms(readFileSync(join(repoRoot, 'docs/glossary.md'), 'utf8'));
  const findings = activeFiles()
    .map((path) => relative(repoRoot, path).split(sep).join('/'))
    .filter((path) => !retiredTermSkips.some((skip) => skip.test(path)))
    .flatMap((path) =>
      retiredTermFindings(path, readFileSync(join(repoRoot, path), 'utf8'), rows).map(
        (finding) => ({
          ...finding,
          path,
        })
      )
    );
  const counts = new Map();
  for (const { term, mode, path } of findings) {
    const entry = counts.get(`${mode} ${term}`) ?? { lines: 0, files: new Set() };
    entry.lines += 1;
    entry.files.add(path);
    counts.set(`${mode} ${term}`, entry);
  }
  for (const [key, { lines, files }] of counts) {
    console.log(`retired-term ${key}: ${lines} line(s) in ${files.size} file(s)`);
  }
  const blocking = findings.filter(({ mode }) => mode === 'block');
  assert.equal(
    blocking.length,
    0,
    blocking
      .slice(0, 80)
      .map(({ path, line, term, use }) => `${path}:${line} ${term} -> ${use}`)
      .join('\n')
  );
});

test('skips YAML frontmatter identifiers in Markdown', () => {
  const hyphenated = `${AGENT}-${SESSION}`;
  assert.deepEqual(
    terminologyFindings('spec.md', `---\naspect: ${hyphenated}\n---\n# Title\n`),
    []
  );
  assert.deepEqual(terminologyFindings('spec.md', `---\naspect: x\n---\nOne ${hyphenated}.\n`), [
    { line: 4, term: 'hyphenated-prose' },
  ]);
});

test('classifies canonical names and encoded identifiers without false positives', () => {
  const allowed = [
    'AgentSession',
    'AgentSessions',
    'agentSessionId',
    'agent_session_id',
    'AuthSession',
    'WorkerBackendSession',
    'NanoHost transport session',
    `${AGENT}-${SESSION}-updated`,
    `runtime/${AGENT}-${SESSION}s`,
    `fixtures/${AGENT}-${SESSION}.json`,
  ].map((value) => `const value = ${JSON.stringify(value)};`);
  assert.deepEqual(terminologyFindings('sample.ts', allowed.join('\n')), []);
  assert.deepEqual(
    terminologyFindings(
      'sample.md',
      `See \`runtime/${AGENT}-${SESSION}s\` and \`${AGENT}-${SESSION}-updated\`.`
    ),
    []
  );

  const spaced = `${AGENT} ${SESSION}`;
  const hyphenated = `${AGENT}-${SESSION}`;
  assert.deepEqual(terminologyFindings('sample.ts', `/** One ${spaced}. */`), [
    { line: 1, term: 'spaced' },
  ]);
  assert.deepEqual(terminologyFindings('sample.ts', `// One ${hyphenated}.`), [
    { line: 1, term: 'hyphenated-prose' },
  ]);
  assert.deepEqual(
    terminologyFindings('sample.ts', `test('reuses one ${hyphenated}', () => {});`),
    [{ line: 1, term: 'hyphenated-prose' }]
  );
});

test('uses AgentSession as the canonical term throughout active first-party text', () => {
  const findings = activeFiles().flatMap((path) =>
    terminologyFindings(path, readFileSync(path, 'utf8')).map((finding) => ({
      ...finding,
      path: relative(repoRoot, path).split(sep).join('/'),
    }))
  );
  const summary = findings
    .slice(0, 80)
    .map(({ path, line, term }) => `${path}:${line} ${term}`)
    .join('\n');
  assert.equal(
    findings.length,
    0,
    `found ${findings.length} non-canonical terminology occurrence(s)${summary ? `:\n${summary}` : ''}`
  );
});
