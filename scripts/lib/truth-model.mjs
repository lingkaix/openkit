import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { admit, parseRepoJson, readRepoFile, truthError } from './repo-reader.mjs';
import {
  deriveStoryEnvelope,
  isAnchorId,
  parseStoryAcceptance,
  parseStoryAnchors,
  parseStoryDocument,
  STORY_ACCEPTANCE,
  validateStoryDocument,
} from './story-metadata.mjs';
import { contractTargets, corePromiseTargets, LIFECYCLE_CONTRACT } from './truth-targets.mjs';

export { readRepoFile };

const IMPLEMENTATION_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BIOME = resolve(IMPLEMENTATION_ROOT, 'node_modules/.bin/biome');

/** Serializes the registry in the same byte format enforced by the repository formatter. */
export function serializeTruthModel(model) {
  return execFileSync(BIOME, ['format', '--stdin-file-path=docs/core/truth-index.json'], {
    input: `${JSON.stringify(model, null, 2)}\n`,
    encoding: 'utf8',
    cwd: IMPLEMENTATION_ROOT,
  });
}

const ROW_HEADER = /^\| ID \| Rule \| Enforced-by \| Traces to \|$/u;
const RULE_ID = /^[A-Z]{1,3}(?:-[A-Z]+)?-[A-Z]?\d+[a-f]?$/u;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.turbo', 'temp', 'target']);
const SOURCE_EXTS = new Set(['.ts', '.tsx', '.js', '.mjs']);

/** Reads a truth source through the shared reader; a missing or unsupported entry becomes a diagnostic. */
function readSource(root, path, diagnostics) {
  const text = readRepoFile(root, path);
  if (text === null) {
    const entry = admit(root, path) === 'missing' ? 'missing' : 'unsupported';
    diagnostics.push({ class: entry, path, message: `${path}: ${entry} entry, not read` });
  }
  return text;
}

/** Lists non-directory entries below an admitted directory; symlinked directories are entries. */
function walk(root, dir, files = []) {
  if (dir !== '' && admit(root, dir) !== 'directory')
    throw truthError('unsupported', dir, 'not a directory inside the repository');
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(root, path, files);
    } else {
      files.push(path);
    }
  }
  return files;
}

function rows(text) {
  const out = [];
  let active = false;
  for (const [index, line] of text.split('\n').entries()) {
    if (ROW_HEADER.test(line)) {
      active = true;
      continue;
    }
    if (!active) continue;
    if (/^\|---/u.test(line)) continue;
    if (!line.startsWith('| ')) {
      active = false;
      continue;
    }
    const cells = line
      .slice(1, -1)
      .split(' | ')
      .map((cell) => cell.trim());
    if (cells.length === 4) out.push({ cells, line: index + 1 });
  }
  return out;
}

function doctrineTargets(root, diagnostics) {
  const text = readSource(root, 'docs/engineering-doctrine.md', diagnostics) ?? '';
  const targets = [];
  for (const match of text.matchAll(/\*\*(D-P\d+)\*\*/gu))
    targets.push({ id: match[1], kind: 'principle' });
  targets.push(
    { id: 'PREM', kind: 'doctrine-section' },
    { id: 'NG', kind: 'doctrine-section' },
    { id: 'WCW', kind: 'doctrine-section' },
    { id: 'FLOW', kind: 'doctrine-section' }
  );
  const ranked = text.match(/## Ranked Trade-offs\n([\s\S]*?)\n## /u)?.[1] ?? '';
  const count = [...ranked.matchAll(/^\d+\. /gmu)].length;
  for (let index = 1; index <= count; index += 1)
    targets.push({ id: `RT-${index}`, kind: 'doctrine-section' });
  const vision = readSource(root, 'docs/product-vision.md', diagnostics) ?? '';
  for (const match of vision.matchAll(/^##+ ((?:\d+(?:\.\d+)?)\.?) +(.+)$/gmu)) {
    targets.push({ id: `PV:${match[1]}`, kind: 'vision-section' });
    targets.push({ id: `PV:${match[2].trim()}`, kind: 'vision-section' });
  }
  return targets.map((target) => ({
    ...target,
    source: target.id.startsWith('PV:') ? 'docs/product-vision.md' : 'docs/engineering-doctrine.md',
    projection: true,
  }));
}

function storyFiles(root) {
  const dir = 'tests/stories';
  if (admit(root, dir) === 'missing') return [];
  // Every non-directory entry is listed so that the shared reader reports a link; depth stays two.
  return walk(root, dir)
    .filter((file) => file.endsWith('.story.md') && file.split('/').length <= 4)
    .sort();
}

function addTarget(map, target, diagnostics) {
  if (!target.id) return;
  if (map.has(target.id))
    diagnostics.push({
      class: 'duplicate',
      message: `duplicate truth ID ${target.id} at ${target.source} and ${map.get(target.id).source}`,
    });
  else map.set(target.id, target);
}

function scanTestTags(root, edges, diagnostics) {
  const files = ['apps', 'packages'].flatMap((dir) =>
    admit(root, dir) === 'missing' ? [] : walk(root, dir)
  );
  for (const file of files.sort()) {
    if (![...SOURCE_EXTS].some((ext) => file.endsWith(ext)) || file.endsWith('.story.md')) continue;
    const text = readSource(root, file, diagnostics);
    if (text === null) continue;
    const lines = text.split('\n');
    for (const [index, line] of lines.entries()) {
      for (const match of line.matchAll(
        /\[(C-[A-Za-z0-9][A-Za-z0-9._-]*(?:\s*[,/]\s*[A-Za-z0-9][A-Za-z0-9._-]*)*)\]/gu
      )) {
        for (const part of match[1].split(/\s*[,/]\s*/u)) {
          const id = part.startsWith('C-') ? part : `C-${part}`;
          edges.push({ kind: 'test-tag', from: file, to: id, source: `${file}:${index + 1}` });
        }
      }
    }
  }
}

function checkEnforcers(root, scripts, cell, source, diagnostics) {
  for (const segment of cell.split('+').map((part) => part.trim())) {
    const ci = /^CI\s*(?:\((.*)\))?$/u.exec(segment.replace(/`/g, ''));
    if (!ci) continue;
    const workflow = ci[1]?.match(/\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml/u)?.[0];
    if (workflow && !existsSync(join(root, workflow))) {
      diagnostics.push({
        class: 'enforcer',
        message: `${source}: missing CI workflow ${workflow}`,
      });
    }
  }
  for (const match of cell.matchAll(/check:([^+]+)/gu)) {
    let value = match[1].trim().replace(/`/g, '');
    value = value.split(/\s+\(/u)[0].trim();
    if (/^CI(?:\b|$)/u.test(value)) continue;
    if (/^pnpm\s+/u.test(value)) {
      const key = value.split(/\s+/u)[1];
      if (!scripts[key])
        diagnostics.push({
          class: 'enforcer',
          message: `${source}: missing package command ${key}`,
        });
      continue;
    }
    const path = value.split(/\s+/u)[0];
    if (/^(?:scripts|tests|docs)\//u.test(path)) {
      if (!existsSync(join(root, path)))
        diagnostics.push({ class: 'enforcer', message: `${source}: missing check path ${path}` });
    } else {
      diagnostics.push({
        class: 'enforcer',
        message: `${source}: unresolved check target ${value}`,
      });
    }
  }
}

/** Rule rows with an ID from every AGENTS.md and role file; each row's file is that ID's home. */
function ruleRows(repoRoot, diagnostics) {
  const out = [];
  const missingRoles = admit(repoRoot, 'docs/roles') === 'missing';
  const roles = missingRoles ? [] : walk(repoRoot, 'docs/roles');
  if (missingRoles)
    diagnostics.push({
      class: 'missing',
      path: 'docs/roles',
      message: 'docs/roles: missing entry',
    });
  const ruleFiles = [
    ...walk(repoRoot, '').filter((file) => file.endsWith('AGENTS.md')),
    ...roles.filter((file) => file.endsWith('.md')),
  ];
  for (const file of ruleFiles) {
    const text = readSource(repoRoot, file, diagnostics);
    if (text === null) continue;
    for (const { cells, line } of rows(text))
      if (RULE_ID.test(cells[0])) out.push({ id: cells[0], file, line, cells });
  }
  return out;
}

/** Collects the truth registry inputs without mutating their owning sources. */
export function collectTruthModel(repoRoot) {
  const diagnostics = [];
  const targets = new Map();
  const units = [];
  const edges = [];
  const gaps = [];
  const storyTraces = new Map();
  const storyIds = new Map();

  for (const target of doctrineTargets(repoRoot, diagnostics))
    addTarget(targets, target, diagnostics);
  const contract = readSource(repoRoot, LIFECYCLE_CONTRACT, diagnostics);
  const contractTargetList =
    contract === null ? [] : contractTargets(parseRepoJson(LIFECYCLE_CONTRACT, contract));
  for (const target of contractTargetList)
    addTarget(targets, { ...target, projection: true }, diagnostics);
  const promises = new Map();
  for (const target of corePromiseTargets(repoRoot)) addTarget(promises, target, diagnostics);
  const owningIds = new Set([...contractTargetList.map((target) => target.id), ...promises.keys()]);
  const packageJson = readSource(repoRoot, 'package.json', diagnostics) ?? '{}';
  const scripts = parseRepoJson('package.json', packageJson).scripts ?? {};
  const stories = storyFiles(repoRoot);
  const acceptanceText = stories.length
    ? readSource(repoRoot, STORY_ACCEPTANCE, diagnostics)
    : null;
  const acceptance = acceptanceText === null ? null : parseStoryAcceptance(acceptanceText);

  for (const file of acceptance ? stories : []) {
    const text = readSource(repoRoot, file, diagnostics);
    if (text === null) continue;
    try {
      const story = parseStoryDocument(text, file);
      validateStoryDocument(story, repoRoot, file, owningIds, acceptance);
      const envelope = deriveStoryEnvelope(story.metadata);
      const anchors = parseStoryAnchors(story.metadata, file);
      if (targets.has(envelope.id)) {
        diagnostics.push({
          class: 'duplicate',
          message: `${file}: story ID ${envelope.id} collides with target at ${targets.get(envelope.id).source}`,
        });
      }
      if (storyIds.has(envelope.id)) {
        diagnostics.push({
          class: 'duplicate',
          message: `${file}: duplicate story ID ${envelope.id} already used by ${storyIds.get(envelope.id)}`,
        });
      } else {
        storyIds.set(envelope.id, file);
      }
      units.push({ envelope, anchors, source: file });
      if (!storyTraces.has(envelope.id)) storyTraces.set(envelope.id, envelope.traces);
      for (const entry of anchors) {
        if (!isAnchorId(entry))
          gaps.push({
            kind: entry.startsWith('legacy:') ? 'legacy-citation' : 'unresolved-citation',
            id: entry,
            story: envelope.id,
            source: file,
          });
      }
    } catch (error) {
      const diagnostic = boundaryDiagnostic(repoRoot, error);
      diagnostics.push({
        class:
          error?.diagnosticClass ?? (typeof error?.path === 'string' ? diagnostic.class : 'schema'),
        path: diagnostic.path || file,
        message: diagnostic.message,
      });
    }
  }

  // Only a cited promise enters the registry, so an edit of any other promise leaves it unchanged.
  for (const id of new Set([...storyTraces.values()].flat())) {
    const promise = promises.get(id);
    if (promise) addTarget(targets, { ...promise, projection: true }, diagnostics);
  }

  const ruleOrphans = [];
  for (const { id, file, line, cells } of ruleRows(repoRoot, diagnostics)) {
    const [, , enforcedBy, traces] = cells;
    const source = `${file}:${line}`;
    addTarget(
      targets,
      { id, kind: 'rule', source, projection: true, enforcedBy, traces },
      diagnostics
    );
    checkEnforcers(repoRoot, scripts, enforcedBy, source, diagnostics);
    const traceTokens = traces
      .split(',')
      .map((token) => token.trim())
      .filter(Boolean);
    if (traceTokens.length === 0) ruleOrphans.push({ kind: 'rule-without-trace', id, source });
    for (const trace of traceTokens) {
      edges.push({ kind: 'rule-trace', from: id, to: trace, source });
    }
  }

  scanTestTags(repoRoot, edges, diagnostics);

  const incoming = new Map();
  for (const [story, traces] of storyTraces)
    for (const id of traces)
      incoming.set(id, [...(incoming.get(id) ?? []), { kind: 'story', from: story }]);
  for (const edge of edges) incoming.set(edge.to, [...(incoming.get(edge.to) ?? []), edge]);

  for (const target of targets.values()) {
    if (
      target.kind === 'contract' &&
      !(incoming.get(target.id) ?? []).some(
        (edge) => edge.kind === 'story' || edge.kind === 'test-tag'
      )
    ) {
      gaps.push({ kind: 'unmarked-contract', id: target.id, source: target.source });
    }
  }

  const orphanStories = units.filter((unit) => unit.envelope.traces.length === 0);
  const orphans = ruleOrphans.concat(
    orphanStories.map((unit) => ({
      kind: 'story-without-anchor',
      id: unit.envelope.id,
      source: unit.source,
    }))
  );
  const principleIds = [...targets.values()]
    .filter((target) => target.kind === 'principle')
    .map((target) => target.id);
  for (const id of principleIds) {
    if (!(incoming.get(id) ?? []).some((edge) => edge.kind === 'rule-trace'))
      orphans.push({ kind: 'principle-without-rule', id, source: targets.get(id).source });
  }

  for (const unit of units) {
    for (const id of unit.envelope.premises) {
      if (!targets.has(id))
        diagnostics.push({
          class: 'dangling',
          message: `${unit.source}: dangling story premise ${id}`,
        });
    }
    for (const enforcer of unit.envelope.enforced_by) {
      checkEnforcers(repoRoot, scripts, enforcer, unit.source, diagnostics);
      if (!/\b(?:judgment|to-build:|check:)/u.test(enforcer)) {
        diagnostics.push({
          class: 'enforcer',
          message: `${unit.source}: unresolved story enforcer ${enforcer}`,
        });
      }
    }
    for (const id of unit.envelope.traces) {
      if (!targets.has(id))
        diagnostics.push({
          class: 'dangling',
          message: `${unit.source}: dangling story anchor ${id}`,
        });
    }
  }
  for (const edge of edges) {
    if (!targets.has(edge.to))
      diagnostics.push({
        class: 'dangling',
        message: `${edge.source}: dangling ${edge.kind} target ${edge.to}`,
      });
  }

  const sortedTargets = [...targets.values()].sort((a, b) => a.id.localeCompare(b.id));
  const sortedGaps = gaps.sort((a, b) =>
    `${a.kind}:${a.id}:${a.story ?? ''}`.localeCompare(`${b.kind}:${b.id}:${b.story ?? ''}`)
  );
  return {
    diagnostics,
    incoming,
    model: {
      schemaVersion: 1,
      kind: 'openkit-truth-index/v1',
      units: units.sort((a, b) => a.envelope.id.localeCompare(b.envelope.id)),
      targets: sortedTargets,
      edges: edges.sort((a, b) =>
        `${a.kind}:${a.from}:${a.to}:${a.source}`.localeCompare(
          `${b.kind}:${b.from}:${b.to}:${b.source}`
        )
      ),
      gaps: sortedGaps,
      orphans,
    },
  };
}

const EMPTY_MODEL = {
  schemaVersion: 1,
  kind: 'openkit-truth-index/v1',
  units: [],
  targets: [],
  edges: [],
  gaps: [],
  orphans: [],
};

/** S1: one structured diagnostic (class, repository path, message) for any error that escaped. */
export function boundaryDiagnostic(repoRoot, error) {
  const absolute = typeof error?.path === 'string' ? error.path : null;
  const path =
    error?.truthPath ??
    (absolute ? relative(resolve(repoRoot), resolve(absolute)).split('\\').join('/') : '');
  const message = (error instanceof Error ? error.message : String(error)).replaceAll(
    `${resolve(repoRoot)}/`,
    ''
  );
  return { class: error?.diagnosticClass ?? 'error', path, message };
}

/** Validates the generated registry and returns normalized diagnostics; it never throws. */
export function checkTruthModel(repoRoot) {
  try {
    const { diagnostics, model } = collectTruthModel(repoRoot);
    const out = [...diagnostics];
    for (const orphan of model.orphans)
      out.push({ class: 'orphan', message: `${orphan.source}: ${orphan.kind} ${orphan.id}` });
    for (const gap of model.gaps)
      out.push({
        class: gap.kind,
        message: `${gap.source}: gap ${gap.id}${gap.story ? ` in ${gap.story}` : ''}`,
      });
    const counts = {};
    for (const diagnostic of out) counts[diagnostic.class] = (counts[diagnostic.class] ?? 0) + 1;
    // The authority census is advisory: it never changes `ok`, `counts`, or `diagnostics`.
    const authorityClaims = findUnregisteredAuthorityClaims(repoRoot);
    return { ok: out.length === 0, counts, diagnostics: out, model, authorityClaims };
  } catch (error) {
    const diagnostic = boundaryDiagnostic(repoRoot, error);
    return {
      ok: false,
      counts: { [diagnostic.class]: 1 },
      diagnostics: [diagnostic],
      model: EMPTY_MODEL,
      authorityClaims: [],
    };
  }
}

// Authority homes by family, as root AGENTS.md section DM defines them. Only these register a claim.
const GENERATED_FILES = new Set([
  'docs/INDEX.md',
  'docs/core/truth-index.md',
  'docs/core/truth-index.json',
]);
const AUTHORITY_HOMES = [
  /^docs\/(?:product-vision|engineering-doctrine)\.md$/u, // Intent
  /^AGENTS\.md$|^docs\/roles\/[a-z][a-z-]*\.md$/u, // Rules (local AGENTS.md files own path rules only)
  /^docs\/core\/[a-z][a-z0-9-]*\.md$/u, // Core (README.md and AGENTS.md there are Reference)
  /^docs\/core\/[a-z][a-z0-9-]*\.json$|^tests\/stories\/.+\.story\.md$/u, // Contract
];
// DM-8: the legacy archive tag and the directories it preserves.
const LEGACY_TAG = 'legacy-docs-20261205';
const LEGACY_DIRS = ['docs/specs', 'docs/changes', 'docs/decisions'];
// Standard non-rule acronyms excluded unless actually defined in the rule collection.
const NON_RULE_PREFIX = /^(?:UTF|SHA|CRC|GPT|MPL)-/u;
const RULE_ID_TOKEN = new RegExp(`(?<![\\w-])${RULE_ID.source.slice(1, -1)}(?![\\w-])`, 'gu');
const CLAIM_KINDS = [
  ['must', /\b(?:must|shall)\b/iu],
  ['owns', /\b(?:owns|owned by|owner (?:of|for)|ownership of)\b/iu],
  [
    'source-of-truth',
    /\b(?:source[- ]of[- ]truth|authoritative|(?:sole|single|only|design|final) authority|authority (?:is|for|over))\b/iu,
  ],
];
// S2: a citation is a backticked span or a Markdown link; (a) a sentence-final parenthetical that
// holds only citations, (b) a Markdown link whose text is a rule ID.
const CITE = '(?:`[^`\\s]+`|\\[[^\\]]*\\]\\([^)\\s]+\\))';
const OWNER_PARENTHETICAL = new RegExp(`\\((${CITE}(?:[,;] ?${CITE})*)\\)[.!?]?$`, 'u');
const ASCII_PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/u;
const ABBREVIATION = /(?:^|[\s(])(?:e\.g|i\.e)$/iu;
const SENTENCE_START = /[A-Za-z0-9`*_[(]/u;

function isAuthorityHome(path) {
  return !GENERATED_FILES.has(path) && AUTHORITY_HOMES.some((home) => home.test(path));
}

function legacyArchive(root) {
  try {
    const args = ['ls-tree', '-r', '--name-only', LEGACY_TAG, '--', ...LEGACY_DIRS];
    return new Set(
      execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).split('\n')
    );
  } catch {
    return new Set();
  }
}

function isEscaped(text, index) {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) slashes += 1;
  return slashes % 2 === 1;
}

function skipCodeSpan(text, start) {
  let run = 1;
  while (text[start + run] === '`') run += 1;
  for (let j = start + run; j < text.length; ) {
    if (text[j] !== '`') {
      j += 1;
      continue;
    }
    let endRun = 1;
    while (text[j + endRun] === '`') endRun += 1;
    if (endRun === run) return j + endRun;
    j += endRun;
  }
  return start + run;
}

function readLinkAt(text, start, allowNestedBrackets = false) {
  let closeBracket = -1;
  let bracketDepth = 0;
  for (let i = start + 1; i < text.length; ) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length && ASCII_PUNCT.test(text[i + 1])) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      i = skipCodeSpan(text, i);
      continue;
    }
    if (ch === '[') {
      if (!allowNestedBrackets) return null;
      bracketDepth += 1;
    } else if (ch === ']') {
      if (bracketDepth === 0) {
        closeBracket = i;
        break;
      }
      bracketDepth -= 1;
    }
    i += 1;
  }
  if (closeBracket === -1 || text[closeBracket + 1] !== '(') return null;
  let i = closeBracket + 2;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1;
  let target = '';
  if (text[i] === '<') {
    i += 1;
    const targetStart = i;
    while (i < text.length && text[i] !== '>' && text[i] !== '<' && text[i] !== '\n') {
      if (text[i] === '\\' && i + 1 < text.length && ASCII_PUNCT.test(text[i + 1])) i += 2;
      else i += 1;
    }
    if (text[i] !== '>') return null;
    target = text.slice(targetStart, i);
    i += 1;
  } else {
    const targetStart = i;
    let depth = 0;
    while (i < text.length && !/\s/u.test(text[i])) {
      if (text[i] === '\\' && i + 1 < text.length && ASCII_PUNCT.test(text[i + 1])) {
        i += 2;
        continue;
      }
      if (text[i] === '(') depth += 1;
      else if (text[i] === ')') {
        if (depth === 0) break;
        depth -= 1;
      }
      i += 1;
    }
    target = text.slice(targetStart, i);
  }
  const afterTarget = i;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1;
  if (i > afterTarget && (text[i] === '"' || text[i] === "'")) {
    const quote = text[i];
    i += 1;
    while (i < text.length && text[i] !== quote) {
      if (text[i] === '\\' && i + 1 < text.length && ASCII_PUNCT.test(text[i + 1])) i += 2;
      else i += 1;
    }
    if (text[i] !== quote) return null;
    i += 1;
    while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1;
  }
  if (text[i] !== ')') return null;
  return {
    text: text.slice(start + 1, closeBracket),
    target,
    start,
    end: i + 1,
  };
}

function skipMarkdownInline(text, i) {
  const ch = text[i];
  if (ch === '\\' && i + 1 < text.length && ASCII_PUNCT.test(text[i + 1])) return i + 2;
  if (ch === '`') return skipCodeSpan(text, i);
  if (ch === '!' && text[i + 1] === '[') {
    const image = readLinkAt(text, i + 1, true);
    return image ? image.end : i + 2;
  }
  return -1;
}

/** Extracts actual inline Markdown links, skipping code spans, images, and backslash escapes. */
function markdownLinks(text) {
  const links = [];
  for (let i = 0; i < text.length; ) {
    const skipped = skipMarkdownInline(text, i);
    if (skipped !== -1) {
      i = skipped;
      continue;
    }
    const link = text[i] === '[' ? readLinkAt(text, i) : null;
    if (link) {
      links.push(link);
      i = link.end;
      continue;
    }
    i += 1;
  }
  return links;
}

/** Splits one prose block into sentences across uppercase and lowercase starts without breaking code spans or links. */
function splitSentences(text) {
  const out = [];
  let start = 0;
  for (let i = 0; i < text.length; ) {
    const skipped = skipMarkdownInline(text, i);
    if (skipped !== -1) {
      i = skipped;
      continue;
    }
    const link = text[i] === '[' ? readLinkAt(text, i) : null;
    if (link) {
      i = link.end;
      continue;
    }
    if (text[i] === '.' || text[i] === '!' || text[i] === '?') {
      let next = i + 1;
      while (next < text.length && /\s/u.test(text[next])) next += 1;
      if (
        next > i + 1 &&
        next < text.length &&
        SENTENCE_START.test(text[next]) &&
        !(text[i] === '.' && ABBREVIATION.test(text.slice(start, i)))
      ) {
        out.push(text.slice(start, i + 1));
        start = next;
        i = next;
        continue;
      }
    }
    i += 1;
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/** Splits Markdown into sentences: wrapped lines join, while table rows, headings and fences stand alone. */
function sentences(text) {
  const units = [];
  let current = null;
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    const standalone = /^(?:\||#|```)/u.test(line);
    if (line === '' || standalone || /^(?:[-*+] |\d+[.)] |>)/u.test(line)) current = null;
    if (line === '') continue;
    const body =
      standalone && line.startsWith('|')
        ? line.replace(/^\||\|$/gu, '').replace(/ \| /gu, ' ')
        : line;
    if (current) current.text += ` ${body}`;
    else {
      current = { line: index + 1, text: body };
      units.push(current);
    }
    if (standalone) current = null;
  }
  return units.flatMap(({ line, text }) =>
    splitSentences(text).map((sentence) => ({ line, sentence }))
  );
}

function normalizeTarget(target) {
  const legacy = target.startsWith('legacy:') ? 'legacy:' : '';
  const bare = target
    .slice(legacy.length)
    .replace(/\.$/u, '')
    .replace(/[#?].*$/u, '')
    .replace(/:\d+(?:-\d+)?$/u, '');
  return legacy + (bare === '' ? '' : posix.normalize(bare));
}

function resolveLinkTarget(path, target) {
  if (!target) return null;
  if (target.startsWith('legacy:')) return normalizeTarget(target);
  if (/^[a-z][a-z0-9+.-]+:|^#/iu.test(target)) return null;
  const dir = posix.dirname(path);
  return normalizeTarget(target.startsWith('/') ? target.slice(1) : posix.join(dir, target));
}

function resolveCodeTarget(path, code) {
  if (code.startsWith('legacy:')) return normalizeTarget(code);
  if (!/\/|\.(?:md|json)(?:[#:]|$)/u.test(code)) return null;
  return normalizeTarget(code.startsWith('.') ? posix.join(posix.dirname(path), code) : code);
}

function citedTargets(path, sentence) {
  const out = new Set();
  for (const link of markdownLinks(sentence)) {
    const resolved = resolveLinkTarget(path, link.target);
    if (resolved) out.add(resolved);
  }
  for (const [, code] of sentence.matchAll(/`([^`\s]+)`/gu)) {
    const resolved = resolveCodeTarget(path, code);
    if (resolved) out.add(resolved);
  }
  for (const [, target] of sentence.matchAll(/legacy:([^\s`)\]>,;]*)/gu))
    out.add(normalizeTarget(`legacy:${target}`));
  return [...out];
}

function hasRuleIdClaim(sentence, homes) {
  for (const [token] of sentence.matchAll(RULE_ID_TOKEN)) {
    if (homes.has(token) || !NON_RULE_PREFIX.test(token)) return true;
  }
  return false;
}

/**
 * Advisory census of authority claims in documents outside the authority and generated families.
 * Exactly two syntactic forms register a claim: (a) the sentence ends with a parenthetical that
 * holds only citations, and every cited target normalizes to an existing authority home or to a
 * file in the legacy archive (DM-8); (b) the sentence links a rule ID to that ID's home in the rule
 * collection, or is the defining row of that rule ID in its home. The meaning of the surrounding
 * prose is out of scope by definition. Returns unregistered claims and every unsupported entry of
 * the repository walk.
 */
export function findUnregisteredAuthorityClaims(repoRoot) {
  const archive = legacyArchive(repoRoot);
  const homes = new Map();
  const homeRows = new Set();
  for (const { id, file, line } of ruleRows(repoRoot, [])) {
    if (!homes.has(id)) homes.set(id, file);
    homeRows.add(`${file}:${line}`);
  }
  const owns = (path, cite) => {
    let target = null;
    if (cite.startsWith('`') && cite.endsWith('`')) {
      target = resolveCodeTarget(path, cite.slice(1, -1));
    } else {
      const [link] = markdownLinks(cite);
      if (link && link.start === 0 && link.end === cite.length)
        target = resolveLinkTarget(path, link.target);
    }
    if (!target) return false;
    return target.startsWith('legacy:')
      ? archive.has(target.slice('legacy:'.length))
      : isAuthorityHome(target) && admit(repoRoot, target) === 'file';
  };
  const registered = (path, line, sentence) => {
    if (homeRows.has(`${path}:${line}`)) return true;
    for (const link of markdownLinks(sentence)) {
      const home = homes.get(link.text);
      if (home !== undefined && resolveLinkTarget(path, link.target) === home) return true;
    }
    const trimmed = sentence.trim();
    const paren = OWNER_PARENTHETICAL.exec(trimmed);
    const citations = paren && !isEscaped(trimmed, paren.index) ? paren[1] : undefined;
    return (
      citations !== undefined &&
      [...citations.matchAll(new RegExp(CITE, 'gu'))].every(([cite]) => owns(path, cite))
    );
  };
  const findings = [];
  for (const path of walk(repoRoot, '').sort()) {
    if (admit(repoRoot, path) === 'unsupported') {
      findings.push({ path, kind: 'unsupported' });
      continue;
    }
    if (!path.endsWith('.md') || isAuthorityHome(path) || GENERATED_FILES.has(path)) continue;
    const text = readRepoFile(repoRoot, path);
    if (text === null) continue;
    for (const { line, sentence } of sentences(text)) {
      const kind =
        CLAIM_KINDS.find(([, pattern]) => pattern.test(sentence))?.[0] ??
        (hasRuleIdClaim(sentence, homes) ? 'rule-id' : undefined);
      if (!kind || registered(path, line, sentence)) continue;
      findings.push({ path, line, kind, claim: sentence, cited: citedTargets(path, sentence) });
    }
  }
  return findings;
}
