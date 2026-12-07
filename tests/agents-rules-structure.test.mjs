import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

/**
 * Structural check of the rule files: root `AGENTS.md` and `docs/roles/*.md`.
 *
 * It replaces the retired prose-presence projections (agents-root-contract,
 * change-execution-contract, verification-instruments-contract). It asserts only
 * observable structure: rule rows are well formed, rule IDs are unique, every
 * cited rule ID exists, traces use the handle vocabulary, and the Safety Kernel
 * row keeps its eight concerns. It does not judge rule meaning.
 */

const ROW_HEADER = /^\| ID \| Rule \| Enforced-by \| Traces to \|$/u;
const RULE_ID = /^(?:[A-Z]{1,2}-\d+[a-f]?)$/u;
const LIST_RULE = /^- ([A-Z]{2}-\d+):/u;
const CITED_ID = /\b(?:R|H|S|DA|W|Q|V|T|DM|K|TC|P|CQ|BU|TA|WR|RV|CN|RS|RL|AU|CO)-\d+[a-f]?\b/gu;
const TRACE_TOKEN = /^(?:D-P(?:1[0-8]|[1-9])|WCW|RT-[1-7]|PREM|NG|FLOW|PV:\S.*)$/u;
const ENFORCER = /\b(?:judgment|check:|to-build:)/u;
const SAFETY_KERNEL = [
  'authorization',
  'confidentiality',
  'credential handling',
  'data loss',
  'destructive action',
  'external effect and publication',
  'sandbox containment',
  'concurrent write ownership',
];

/**
 * Reads one repository file.
 *
 * @param {string} path Repository-relative path.
 * @returns {string} File contents.
 */
function read(path) {
  return readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
}

/**
 * Splits one Markdown table row into trimmed cells.
 *
 * @param {string} line Table row.
 * @returns {string[]} Cell texts without the outer pipes.
 */
function cells(line) {
  return line
    .slice(1, -1)
    .split(' | ')
    .map((cell) => cell.trim());
}

/**
 * Collects rule rows from every `ID | Rule | Enforced-by | Traces to` table.
 *
 * @param {string} text Rule file text.
 * @returns {string[][]} Rows as cell arrays.
 */
function ruleRows(text) {
  const rows = [];
  let inTable = false;
  for (const line of text.split('\n')) {
    if (ROW_HEADER.test(line)) {
      inTable = true;
      continue;
    }
    if (!inTable) continue;
    if (/^\|---/u.test(line)) continue;
    if (!line.startsWith('| ')) {
      inTable = false;
      continue;
    }
    rows.push(cells(line));
  }
  return rows;
}

const roleFiles = readdirSync(new URL('../docs/roles/', import.meta.url))
  .filter((name) => name.endsWith('.md'))
  .map((name) => `docs/roles/${name}`);
const ruleFiles = ['AGENTS.md', ...roleFiles].map((path) => ({ path, text: read(path) }));

/**
 * Lists every rule ID that the rule files define, with its defining file.
 *
 * @returns {Map<string, string[]>} Rule ID to defining paths.
 */
function definedIds() {
  const defined = new Map();
  const add = (id, path) => defined.set(id, [...(defined.get(id) ?? []), path]);
  for (const { path, text } of ruleFiles) {
    for (const line of text.split('\n')) {
      const listRule = line.match(LIST_RULE);
      if (listRule) add(listRule[1], path);
      const tableRow = line.match(/^\| ([A-Z]{1,2}-\d+[a-f]?) \|/u);
      if (tableRow) add(tableRow[1], path);
    }
  }
  return defined;
}

test('every rule row has an ID, a rule, an enforcer, and handle traces', () => {
  const defects = [];
  for (const { path, text } of ruleFiles) {
    for (const row of ruleRows(text)) {
      const [id, rule, enforcedBy, traces] = row;
      if (row.length !== 4) defects.push(`${path}: ${id}: ${row.length} cells`);
      if (!RULE_ID.test(id)) defects.push(`${path}: bad rule ID ${id}`);
      if (!rule) defects.push(`${path}: ${id}: empty rule`);
      if (!ENFORCER.test(enforcedBy ?? ''))
        defects.push(`${path}: ${id}: enforced-by ${enforcedBy}`);
      const tokens = (traces ?? '').split(',').map((token) => token.trim());
      for (const token of tokens) {
        if (!TRACE_TOKEN.test(token)) defects.push(`${path}: ${id}: trace ${token}`);
      }
    }
  }
  assert.deepEqual(defects, []);
});

test('rule IDs are unique across the rule files', () => {
  const duplicates = [...definedIds()].filter(([, paths]) => paths.length > 1);
  assert.deepEqual(duplicates, []);
});

test('every cited rule ID exists', () => {
  const defined = definedIds();
  // Surviving rows in the adopted root still name these removed rows. The root file is not rewritten.
  const adoptedRootMentions = new Set(['P-1', 'P-14', 'P-19']);
  const missing = [];
  for (const { path, text } of ruleFiles) {
    for (const match of text.matchAll(CITED_ID)) {
      if (defined.has(match[0])) continue;
      if (path === 'AGENTS.md' && adoptedRootMentions.has(match[0])) continue;
      missing.push(`${path}: ${match[0]}`);
    }
  }
  assert.deepEqual([...new Set(missing)], []);
});

test('the Safety Kernel row keeps its eight concerns', () => {
  const row = ruleRows(read('AGENTS.md')).find(([id]) => id === 'S-1');
  assert.ok(row, 'S-1 is missing');
  const rule = row[1].toLowerCase();
  assert.deepEqual(
    SAFETY_KERNEL.filter((concern) => !rule.includes(concern)),
    []
  );
});
