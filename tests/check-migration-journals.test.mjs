import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  listJournalScopes,
  unionJournalScopes,
  validateJournalEntries,
} from '../scripts/lib/drizzle-journal.mjs';

const script = join(process.cwd(), 'scripts', 'check-migration-journals.mjs');

/**
 * An entry appended after a later one: two branches each extend one journal, and the
 * merge resolution appends the earlier entry (when 1798310000000) behind the later
 * entries (last when 1798350000000), so its when is no longer increasing.
 */
const OUT_OF_ORDER_ENTRIES = [
  { idx: 0, tag: '0000_baseline', when: 1798200000000 },
  { idx: 1, tag: '0001_scope_owner_guards', when: 1798300000000 },
  { idx: 2, tag: '0002_vault_use_stop_requested_at', when: 1798350000000 },
  { idx: 3, tag: '0003_permission_decision_evaluated_rules', when: 1798310000000 },
];

function makeTree(journals) {
  const root = mkdtempSync(join(tmpdir(), 'journal-check-'));
  for (const [scope, entries] of Object.entries(journals)) {
    const meta = join(root, 'apps/nanocore/drizzle', scope, 'meta');
    mkdirSync(meta, { recursive: true });
    writeFileSync(
      join(meta, '_journal.json'),
      JSON.stringify({ version: '7', dialect: 'sqlite', entries })
    );
  }
  return root;
}

function runCheck(root) {
  return spawnSync('node', [script, '--root', root], { encoding: 'utf8' });
}

const VALID = [
  { idx: 0, tag: '0000_baseline', when: 1798200000000 },
  { idx: 1, tag: '0001_add', when: 1798210000000 },
];

test('a valid journal tree exits 0', () => {
  const root = makeTree({ core: VALID, workspace: VALID });
  try {
    const result = runCheck(root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /2 scope\(s\) valid/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the real merge-ordering case fails and names the folder and both entries', () => {
  const root = makeTree({ core: OUT_OF_ORDER_ENTRIES });
  try {
    const result = runCheck(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /apps\/nanocore\/drizzle\/core/u);
    assert.match(result.stderr, /0003_permission_decision_evaluated_rules \(when 1798310000000\)/u);
    assert.match(result.stderr, /0002_vault_use_stop_requested_at \(when 1798350000000\)/u);
    assert.match(result.stderr, /must strictly increase/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the script itself decides under a path with a space: the same wrong order exits 1 there and in a plain path', () => {
  const fixture = makeTree({ core: OUT_OF_ORDER_ENTRIES });
  const base = mkdtempSync(join(tmpdir(), 'journal-home-'));
  try {
    for (const home of [join(base, 'plain'), join(base, 'tree with space')]) {
      mkdirSync(join(home, 'scripts', 'lib'), { recursive: true });
      copyFileSync(script, join(home, 'scripts', 'check-migration-journals.mjs'));
      copyFileSync(
        join(process.cwd(), 'scripts', 'lib', 'drizzle-journal.mjs'),
        join(home, 'scripts', 'lib', 'drizzle-journal.mjs')
      );
      const result = spawnSync(
        'node',
        [join(home, 'scripts', 'check-migration-journals.mjs'), '--root', fixture],
        { encoding: 'utf8' }
      );
      assert.equal(result.status, 1, `${home}: stdout ${result.stdout} stderr ${result.stderr}`);
      assert.match(result.stderr, /must strictly increase/u);
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
    rmSync(base, { recursive: true, force: true });
  }
});

test('discovery is by listing: a scope outside the legacy fixed list is checked', () => {
  const root = makeTree({ 'services/server-knowledge': OUT_OF_ORDER_ENTRIES, core: VALID });
  try {
    const scopes = listJournalScopes(root);
    assert.deepEqual(scopes, ['core', 'services/server-knowledge']);
    const result = runCheck(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /apps\/nanocore\/drizzle\/services\/server-knowledge/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a folder without meta/_journal.json is not a journal scope', () => {
  const root = makeTree({ core: VALID });
  mkdirSync(join(root, 'apps/nanocore/drizzle/extensions'), { recursive: true });
  try {
    assert.deepEqual(listJournalScopes(root), ['core']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('equal when values violate strict increase', () => {
  const entries = [
    { idx: 0, tag: '0000_a', when: 1000 },
    { idx: 1, tag: '0001_b', when: 1000 },
  ];
  const violations = validateJournalEntries(entries, 'core');
  assert.equal(violations.length, 1);
  assert.match(violations[0], /0001_b \(when 1000\) follows entry 0000_a \(when 1000\)/u);
});

test('idx sequence, tag number and tag shape violations are each reported', () => {
  const violations = validateJournalEntries(
    [
      { idx: 0, tag: '0000_a', when: 1000 },
      { idx: 5, tag: '0002_BadName', when: 2000 },
      { idx: 2, tag: '0001_mismatch', when: 3000 },
    ],
    'workspace'
  );
  assert.ok(
    violations.some((v) => /idx 5 at position 1/u.test(v)),
    violations.join('\n')
  );
  assert.ok(
    violations.some((v) => /no valid NNNN_name tag/u.test(v)),
    violations.join('\n')
  );
  assert.ok(
    violations.some((v) => /0001_mismatch number differs from position 2/u.test(v)),
    violations.join('\n')
  );
});

test('an empty or missing entries array is a violation', () => {
  assert.equal(validateJournalEntries([], 'core').length, 1);
  assert.equal(validateJournalEntries(undefined, 'core').length, 1);
});

test('no journal folder at all fails and names the path that was looked in', () => {
  const root = makeTree({});
  try {
    const result = runCheck(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /apps\/nanocore\/drizzle: no journal folder found/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('unionJournalScopes merges both tagged trees and names one-tag scopes', () => {
  const { union, onlyOne } = unionJournalScopes(
    ['app', 'core', 'user'],
    ['app', 'core', 'workspace']
  );
  assert.deepEqual(union, ['app', 'core', 'user', 'workspace']);
  assert.deepEqual(onlyOne, ['user', 'workspace']);
});

test('unionJournalScopes: a deleted journal is asymmetric, an empty pair is empty', () => {
  assert.deepEqual(unionJournalScopes(['core'], ['core']).onlyOne, []);
  assert.deepEqual(unionJournalScopes(['core'], []).onlyOne, ['core']);
  assert.deepEqual(unionJournalScopes([], []).union, []);
});
