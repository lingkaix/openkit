import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  deriveStoryEnvelope,
  isAnchorId,
  parseStoryAnchors,
  parseStoryDocument,
  validateStoryDocument,
} from './story-metadata.mjs';
import { readContractTargets } from './truth-targets.mjs';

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

function read(root, path) {
  return readFileSync(join(root, path), 'utf8');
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

function doctrineTargets(root) {
  const text = read(root, 'docs/engineering-doctrine.md');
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
  const vision = read(root, 'docs/product-vision.md');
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
    if (entry.isFile() && entry.name.endsWith('.story.md')) files.push(`${dir}/${entry.name}`);
    if (entry.isDirectory()) {
      for (const nested of readdirSync(join(root, dir, entry.name), { withFileTypes: true })) {
        if (nested.isFile() && nested.name.endsWith('.story.md'))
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

function scanTestTags(root, edges) {
  const files = ['apps', 'packages'].flatMap((dir) =>
    existsSync(join(root, dir)) ? walk(root, dir) : []
  );
  for (const file of files.sort()) {
    if (![...SOURCE_EXTS].some((ext) => file.endsWith(ext)) || file.endsWith('.story.md')) continue;
    const lines = read(root, file).split('\n');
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

function checkEnforcers(root, cell, source, diagnostics) {
  const packageJson = JSON.parse(read(root, 'package.json'));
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
      if (!packageJson.scripts?.[key])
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

  for (const target of doctrineTargets(repoRoot)) addTarget(targets, target, diagnostics);
  for (const target of readContractTargets(repoRoot))
    addTarget(targets, { ...target, projection: true }, diagnostics);

  for (const file of storyFiles(repoRoot)) {
    try {
      const story = parseStoryDocument(read(repoRoot, file), file);
      validateStoryDocument(story, repoRoot, file);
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
    for (const { cells, line } of rows(read(repoRoot, file))) {
      const [id, , enforcedBy, traces] = cells;
      if (!RULE_ID.test(id)) continue;
      const source = `${file}:${line}`;
      addTarget(
        targets,
        { id, kind: 'rule', source, projection: true, enforcedBy, traces },
        diagnostics
      );
      checkEnforcers(repoRoot, enforcedBy, source, diagnostics);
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

  scanTestTags(repoRoot, edges);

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
      checkEnforcers(repoRoot, enforcer, unit.source, diagnostics);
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
  return { ok: out.length === 0, counts, diagnostics: out, model };
}
