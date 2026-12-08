import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  deriveStoryEnvelope,
  isAnchorId,
  parseStoryAnchors,
  parseStoryDocument,
  validateStoryDocument,
} from './story-metadata.mjs';
import { contractTargets, LIFECYCLE_CONTRACT } from './truth-targets.mjs';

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

/** Classifies a repository path with lstat; a symlink, a symlinked parent, or any non-regular entry is 'unsupported'. */
function admit(root, path) {
  const absolute = resolve(root, path);
  const inside = relative(root, absolute);
  if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) return 'unsupported';
  let stat;
  try {
    stat = lstatSync(absolute);
  } catch {
    return 'missing';
  }
  if (!stat.isFile() || realpathSync(absolute) !== join(realpathSync(root), inside))
    return 'unsupported';
  return 'file';
}

/** The one reader of the truth checker: returns the text of an admitted regular file, otherwise null. */
export function readRepoFile(root, path) {
  return admit(root, path) === 'file' ? readFileSync(join(root, path), 'utf8') : null;
}

/** Reads a truth source through the shared reader; a missing or unsupported entry becomes a diagnostic. */
function readSource(root, path, diagnostics) {
  const text = readRepoFile(root, path);
  if (text === null) {
    const entry = admit(root, path);
    diagnostics.push({ class: entry, message: `${path}: ${entry} entry, not read` });
  }
  return text;
}

function walk(root, dir, files = []) {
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
  if (!existsSync(join(root, dir))) return [];
  const files = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    // Non-directory entries of any type are listed so that the shared reader reports a link.
    if (!entry.isDirectory() && entry.name.endsWith('.story.md'))
      files.push(`${dir}/${entry.name}`);
    if (entry.isDirectory()) {
      for (const nested of readdirSync(join(root, dir, entry.name), { withFileTypes: true })) {
        if (!nested.isDirectory() && nested.name.endsWith('.story.md'))
          files.push(`${dir}/${entry.name}/${nested.name}`);
      }
    }
  }
  return files.sort();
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
    existsSync(join(root, dir)) ? walk(root, dir) : []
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
  const contractTargetList = contract === null ? [] : contractTargets(JSON.parse(contract));
  for (const target of contractTargetList)
    addTarget(targets, { ...target, projection: true }, diagnostics);
  const contractIds = new Set(contractTargetList.map((target) => target.id));
  const scripts =
    JSON.parse(readSource(repoRoot, 'package.json', diagnostics) ?? '{}').scripts ?? {};

  for (const file of storyFiles(repoRoot)) {
    const text = readSource(repoRoot, file, diagnostics);
    if (text === null) continue;
    try {
      const story = parseStoryDocument(text, file);
      validateStoryDocument(story, repoRoot, file, contractIds);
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
      diagnostics.push({
        class: 'schema',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const ruleOrphans = [];
  const ruleFiles = [
    ...walk(repoRoot, '').filter((file) => file.endsWith('AGENTS.md')),
    ...walk(repoRoot, 'docs/roles').filter((file) => file.endsWith('.md')),
  ];
  for (const file of ruleFiles) {
    const text = readSource(repoRoot, file, diagnostics);
    if (text === null) continue;
    for (const { cells, line } of rows(text)) {
      const [id, , enforcedBy, traces] = cells;
      if (!RULE_ID.test(id)) continue;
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

/** Validates the generated registry and returns normalized diagnostics. */
export function checkTruthModel(repoRoot) {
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
// A rule-ID-shaped token; standard identifiers such as UTF-8 or SHA-256 are not rule IDs.
const INLINE_RULE_ID = `(?<![\\w-])(?!(?:UTF|SHA|CRC|GPT|MPL)-)${RULE_ID.source.slice(1, -1)}(?![\\w-])`;
const CLAIM_KINDS = [
  ['must', /\b(?:must|shall)\b/iu],
  ['owns', /\b(?:owns|owned by|owner (?:of|for)|ownership of)\b/iu],
  [
    'source-of-truth',
    /\b(?:source[- ]of[- ]truth|authoritative|(?:sole|single|only|design|final) authority|authority (?:is|for|over))\b/iu,
  ],
  ['rule-id', new RegExp(INLINE_RULE_ID, 'u')],
];
// R-4 local workflow: a local scope phrase, only commands from this list, only words from this list.
const LOCAL_SCOPE =
  /\b(?:this (?:directory|package|folder|file)|locally|local (?:tests?|setup))\b/iu;
const LOCAL_COMMAND =
  /^(?:pnpm|node)(?: (?:test|install|build|lint|typecheck|format|run|--test|--frozen-lockfile|--prefer-offline))+$/u;
const LOCAL_WORDS = new Set(
  'a an the to you must not run use in from for before after this its it here directory package folder file files local locally test tests setup set up install build lint typecheck format command commands first only when and or of with inside names lowercase judgment'.split(
    ' '
  )
);
// C3: the sentence must also be positively a local instruction or a file-naming convention.
const LOCAL_INSTRUCTION = /\byou (?:must|shall)(?: not)? (?:run|install) `[^`]+`/iu;
const LOCAL_CONVENTION =
  /\bfiles in this (?:directory|folder|package) (?:must|shall)(?: not)? use (?:lowercase|kebab-case) names\b/iu;
// C2: a citation is a Markdown link, a backtick span, or a legacy marker; only these forms name the
// owner of the claim, and an adjacent negation or contrast disclaims it.
const CITE = '(?:\\[[^\\]]*\\]\\([^)\\s]+\\)|`[^`\\s]+`|legacy:[^\\s`)\\],;]+)';
const OWNER_FORMS = [
  `\\((?:see )?${CITE}(?:(?:, |; | and )${CITE})*\\)`,
  `\\b(?:owned by|owners? (?:is|are)|defined (?:in|by)|specified in|governed by|stated in|see|per|according to) (?:the )?${CITE}`,
  `${CITE} (?:owns|defines|governs|is the (?:owner|source of truth))\\b`,
].map((form) => new RegExp(form, 'giu'));
const RULE_LINK = new RegExp(`\\[(${INLINE_RULE_ID})\\]\\([^)\\s]+\\)`, 'gu');
const DISCLAIMER =
  /\b(?:not|never|unlike|instead of|rather than|other than|except|nor|no)[\s,:]*$/iu;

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
    text.split(/(?<=[.!?])\s+(?=[A-Z0-9`*_[(])/u).map((sentence) => ({ line, sentence }))
  );
}

function citedTargets(path, sentence) {
  const dir = posix.dirname(path);
  const raw = [];
  for (const [, target] of sentence.matchAll(/\]\(([^)\s]+)[^)]*\)/gu))
    if (!/^[a-z][a-z0-9+.-]+:|^#/iu.test(target))
      raw.push(target.startsWith('/') ? target.slice(1) : posix.join(dir, target));
  for (const [, target] of sentence.matchAll(/`([^`\s]+)`/gu))
    if (!target.startsWith('legacy:') && /\/|\.(?:md|json)(?:[#:]|$)/u.test(target))
      raw.push(target.startsWith('.') ? posix.join(dir, target) : target);
  for (const [, target] of sentence.matchAll(/legacy:([^\s`)\]>,;]*)/gu))
    raw.push(`legacy:${target}`);
  return raw.map((target) => {
    const legacy = target.startsWith('legacy:') ? 'legacy:' : '';
    const bare = target
      .slice(legacy.length)
      .replace(/\.$/u, '')
      .replace(/[#?].*$/u, '')
      .replace(/:\d+(?:-\d+)?$/u, '');
    return legacy + (bare === '' ? '' : posix.normalize(bare));
  });
}

/** Citations in an owner form; a rule-ID link also carries the ID that its home must define. */
function ownerCitations(path, sentence) {
  const owners = [];
  const named = (match) => !DISCLAIMER.test(sentence.slice(0, match.index));
  for (const form of OWNER_FORMS)
    for (const match of sentence.matchAll(form))
      if (named(match)) owners.push(...citedTargets(path, match[0]).map((target) => ({ target })));
  for (const match of sentence.matchAll(RULE_LINK))
    if (named(match))
      owners.push(...citedTargets(path, match[0]).map((target) => ({ target, id: match[1] })));
  return owners;
}

function isLocalWorkflow(sentence, kinds) {
  if (kinds.some((kind) => kind === 'owns' || kind === 'source-of-truth')) return false;
  if (!LOCAL_SCOPE.test(sentence)) return false;
  if (!LOCAL_INSTRUCTION.test(sentence) && !LOCAL_CONVENTION.test(sentence)) return false;
  for (const [, code] of sentence.matchAll(/`([^`]*)`/gu))
    if (!LOCAL_COMMAND.test(code.trim())) return false;
  return sentence
    .replace(/`[^`]*`/gu, ' ')
    .replace(new RegExp(INLINE_RULE_ID, 'gu'), ' ')
    .toLowerCase()
    .split(/[^a-z]+/u)
    .every((word) => word === '' || LOCAL_WORDS.has(word));
}

/**
 * Advisory census of authority claims in documents outside the authority and generated families.
 * A claim is registered only by a citation in the same sentence that names its owner (an owner
 * form, not disclaimed) and normalizes to an existing authority home or to a file in the legacy
 * archive (DM-8). Returns unregistered claims and every unsupported entry of the repository walk.
 */
export function findUnregisteredAuthorityClaims(repoRoot) {
  const archive = legacyArchive(repoRoot);
  const owns = ({ target, id }) =>
    target.startsWith('legacy:')
      ? archive.has(target.slice('legacy:'.length))
      : isAuthorityHome(target) &&
        (id
          ? (readRepoFile(repoRoot, target) ?? '').includes(`| ${id} |`)
          : admit(repoRoot, target) === 'file');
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
      const kinds = CLAIM_KINDS.filter(([, pattern]) => pattern.test(sentence)).map(
        ([kind]) => kind
      );
      if (kinds.length === 0 || isLocalWorkflow(sentence, kinds)) continue;
      if (ownerCitations(path, sentence).some(owns)) continue;
      findings.push({
        path,
        line,
        kind: kinds[0],
        claim: sentence,
        cited: citedTargets(path, sentence),
      });
    }
  }
  return findings;
}
