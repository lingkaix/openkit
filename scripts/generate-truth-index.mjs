#!/usr/bin/env node
import { lstatSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { collectTruthModel, readRepoFile, serializeTruthModel } from './lib/truth-model.mjs';

const INVENTORY_PATH = 'docs/core/convergence-inventory.json';
const MARKDOWN_PATH = 'docs/core/truth-index.md';
const JSON_PATH = 'docs/core/truth-index.json';

function isLegacyPath(path) {
  return typeof path === 'string' && path.startsWith('legacy:docs/');
}

function escapeCell(text) {
  return String(text).replaceAll('|', '\\|');
}

function formatSpecCell(concept) {
  if (!concept.spec || isLegacyPath(concept.spec.path)) {
    return '—';
  }
  return `${escapeCell(concept.spec.heading)} (\`${concept.spec.path}:${concept.spec.lineStart}\`)`;
}

function formatSchemaCell(concept) {
  const entries = (concept.schemaTypes ?? []).filter((entry) => !isLegacyPath(entry.path));
  if (entries.length === 0) return '—';
  return entries
    .map((entry) => `\`${escapeCell(entry.symbol)}\` (\`${entry.path}:${entry.lineStart}\`)`)
    .join('<br>');
}

function formatTestCell(concept) {
  const entries = concept.tests ?? [];
  if (entries.length === 0) return '—';
  return entries
    .map((entry) => `${escapeCell(entry.name)} (\`${entry.path}:${entry.lineStart}\`)`)
    .join('<br>');
}

function formatDuplicateLine(entry) {
  const places = (entry.places ?? []).filter((place) => !isLegacyPath(place.path));
  const suffix =
    places.length > 0
      ? ` Places: ${places.map((place) => `${place.label} \`${place.path}:${place.lineStart}\``).join('; ')}.`
      : '';
  return `- \`${entry.id}\` — ${entry.summary}${suffix}`;
}

/**
 * Renders the human-readable `docs/core/truth-index.md` projection from
 * `docs/core/convergence-inventory.json` in the existing table and list format.
 *
 * @param {Record<string, any>} inventory Parsed convergence inventory JSON.
 * @returns {string} Complete `docs/core/truth-index.md` content.
 */
export function renderTruthIndexMarkdown(inventory) {
  const concepts = inventory.concepts ?? [];
  const duplicates = inventory.duplicates ?? [];
  const stale = inventory.stale ?? [];
  const orphans = inventory.orphans ?? [];
  const conceptsWithoutTest = concepts.filter(
    (concept) => (concept.tests ?? []).length === 0
  ).length;
  const lines = [
    '---',
    'status: Accepted',
    '---',
    '# Truth-Source Index',
    '',
    'This document is the human-readable projection of `docs/core/convergence-inventory.json`. It records the current truth sources for core object, wire, and receipt concepts at the indexed repository head. It is an inventory for convergence work, not a new behavioral authority and not a twenty-second Core aspect. It does not reproduce citations to archived specification, change, or pre-reset decision documents.',
    '',
    'This document does not own concept semantics, module design, lifecycle design, test policy, or documentation precedence. The cited Core documents keep their existing authority. When sources disagree, the disagreement is recorded as a finding rather than resolved here.',
    '',
    '## Scope And Method',
    '',
    'The index starts from the durable objects in the v0.2.0 convergence object map and adds the current wire and receipt concepts needed to join that map to the module map. Every live cited path and line range is checked by `scripts/check-truth-index.mjs`. Schema entries also require the cited symbol in the cited lines, live specification entries require the cited heading text on the cited line, and test entries require an existing file, an integer line range, and the exact test name in that file.',
    '',
    'The [NanoHost physical address register](retained-format-register.json) links the Sandbox incarnation row to the name v1, reverse labels, collision and upgrade vectors in [the Host address owner](../../apps/nanohost/src/contract/openshell_address.rs). The Core row keeps the full incarnation.',
    '',
    '## Counts',
    '',
    '| Count | Value | Meaning |',
    '| --- | ---: | --- |',
    `| \`duplicates\` | ${duplicates.length} | Entries in the explicit duplicate-source findings list. |`,
    `| \`stale\` | ${stale.length} | Entries in the explicit stale or contradictory-source findings list. |`,
    `| \`orphans\` | ${orphans.length} | Explicit missing spec, schema, owner, or test findings. |`,
    `| \`conceptsWithoutTest\` | ${conceptsWithoutTest} | Concept rows with no named test. |`,
    '',
    'The checker prints exactly these four counts as JSON. Counts are observations only; this script does not ratchet them and never fails because a count increases.',
    '',
    '## Concept Rows',
    '',
    '| Concept | Object | Owner | Spec section | Schema, format, or wire type | Tests |',
    '| --- | --- | --- | --- | --- | --- |',
    ...concepts.map(
      (concept) =>
        `| \`${concept.id}\` | ${concept.atomicObject} | ${concept.ownerModule} | ${formatSpecCell(concept)} | ${formatSchemaCell(concept)} | ${formatTestCell(concept)} |`
    ),
    '',
    '## Duplicate Sources',
    '',
    ...(duplicates.length === 0 ? ['- None.'] : duplicates.map(formatDuplicateLine)),
    '',
    '## Stale Or Contradictory Sources',
    '',
    ...(stale.length === 0
      ? ['- None.']
      : stale.map((entry) => `- \`${entry.id}\` — ${entry.summary}`)),
    '',
    '## Orphans',
    '',
    ...(orphans.length === 0
      ? ['- None.']
      : orphans.map((entry) => `- \`${entry.id}\` — ${entry.summary}`)),
    '',
    '## Verification',
    '',
    'Run `node scripts/check-truth-index.mjs`.',
    '',
  ];
  return lines.join('\n');
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  const defaultRoot = resolve(dirname(scriptPath), '..');
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const rootIndex = args.indexOf('--root');
  const repoRoot = rootIndex === -1 ? defaultRoot : resolve(args[rootIndex + 1]);
  const output = resolve(repoRoot, JSON_PATH);
  const { diagnostics, model } = collectTruthModel(repoRoot);
  const blocking = diagnostics.filter((diagnostic) => diagnostic.class === 'schema');
  if (blocking.length > 0) {
    for (const diagnostic of blocking) console.error(diagnostic.message);
    process.exit(1);
  }
  const text = serializeTruthModel(model);

  const inventoryEntry = lstatSync(resolve(repoRoot, INVENTORY_PATH), { throwIfNoEntry: false });
  let markdown = null;
  if (inventoryEntry !== undefined) {
    const inventoryText = readRepoFile(repoRoot, INVENTORY_PATH);
    if (inventoryText === null) {
      console.error(`${INVENTORY_PATH} is not an admitted regular file.`);
      process.exit(1);
    }
    markdown = renderTruthIndexMarkdown(JSON.parse(inventoryText));
  }

  if (check) {
    let stale = false;
    const currentJson = readRepoFile(repoRoot, JSON_PATH);
    if (currentJson !== text) {
      console.error(`${JSON_PATH} is not current; run node scripts/generate-truth-index.mjs`);
      stale = true;
    }
    if (markdown !== null) {
      const currentMarkdown = readRepoFile(repoRoot, MARKDOWN_PATH);
      if (currentMarkdown !== markdown) {
        console.error(`${MARKDOWN_PATH} is not current; run node scripts/generate-truth-index.mjs`);
        stale = true;
      }
    }
    if (stale) process.exit(1);
    console.log('truth index is current');
  } else {
    writeFileSync(output, text);
    if (markdown !== null) {
      writeFileSync(resolve(repoRoot, MARKDOWN_PATH), markdown);
    }
    console.log(
      `generated ${JSON_PATH} (${model.units.length} stories, ${model.targets.length} targets)${markdown !== null ? ` and ${MARKDOWN_PATH}` : ''}`
    );
  }
}
