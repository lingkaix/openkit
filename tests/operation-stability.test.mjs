import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { readReleaseNotesInput } from '../scripts/release-notes.mjs';
import {
  parseBreakingList,
  parseBreakingOperationChanges,
  readBreakingAllowances,
  semanticDigest,
  validateEvolution,
  validateHistory,
  validateRegistry,
  validateSnapshot,
} from '../scripts/validate-operation-stability.mjs';

const definition = {
  stability: 'settled',
  binding: 'json',
  successStatus: 200,
  description: 'Read one admitted record without effects.',
  mutating: false,
  credentials: ['user-bearer'],
  scope: { kind: 'user' },
  target: { kind: 'user' },
  policyOperation: 'workspace.read',
  inputSchema: z.object({ id: z.string() }).strict(),
  outputSchema: z.object({ value: z.string() }).strict(),
};
const digest = semanticDigest(definition);
const settled = (state = 'active') => ({ stability: 'settled', state, digest });
const snapshot = (operations) => ({ schemaVersion: 1, operations });

test('settled digest freezes schema, meaning, effects and authority, excluding transport status', () => {
  for (const amendment of [
    { inputSchema: z.object({ id: z.number() }).strict() },
    { outputSchema: z.object({ value: z.number() }).strict() },
    { description: 'Delete the admitted record.' },
    { mutating: true },
    { credentials: ['deployment-administrator'] },
    { scope: { kind: 'server' } },
    { policyOperation: 'workspace.write' },
    { insertionPoints: { stages: ['commit'] } },
  ])
    assert.notEqual(semanticDigest({ ...definition, ...amendment }), digest);
  assert.equal(semanticDigest({ ...definition, binding: 'streaming', successStatus: 201 }), digest);
  assert.equal(semanticDigest({ ...definition, remoteMcp: 'native' }), digest);
  assert.equal(semanticDigest(Object.fromEntries(Object.entries(definition).reverse())), digest);
});

test('settled additions, deprecation with unchanged invocation, and retirement are allowed', () => {
  const initial = snapshot({ 'work.read': settled() });
  const deprecated = snapshot({ 'work.read': settled('deprecated'), 'work.next': settled() });
  validateEvolution(initial, deprecated);
  validateRegistry(deprecated, { 'work.read': definition, 'work.next': definition });
  const retired = snapshot({ 'work.read': settled('retired'), 'work.next': settled() });
  validateEvolution(deprecated, retired);
  validateRegistry(retired, { 'work.next': definition });
});

test('settled digest replacement, demotion, removal and deprecation reversal refuse', () => {
  for (const operations of [
    { 'work.read': { ...settled(), digest: `sha256:${'0'.repeat(64)}` } },
    { 'work.read': { stability: 'release-coupled', state: 'active' } },
    {},
  ])
    assert.throws(() =>
      validateEvolution(snapshot({ 'work.read': settled() }), snapshot(operations))
    );
  assert.throws(() =>
    validateEvolution(
      snapshot({ 'work.read': settled('deprecated') }),
      snapshot({ 'work.read': settled() })
    )
  );
});

test('no retired identity is reused, including an operation that never settled', () => {
  for (const entry of [settled('retired'), { stability: 'release-coupled', state: 'retired' }]) {
    assert.throws(
      () =>
        validateEvolution(
          snapshot({ 'work.read': entry }),
          snapshot({ 'work.read': { ...entry, state: 'active' } })
        ),
      /reused/
    );
    assert.throws(
      () => validateRegistry(snapshot({ 'work.read': entry }), { 'work.read': definition }),
      /remains registered/
    );
  }
});

test('missing or invalid metadata and an absent active operation refuse', () => {
  for (const entry of [
    { ...settled(), stability: 'stable' },
    { ...settled(), state: 'blocked' },
    { ...settled(), digest: null },
    { ...settled(), typo: true },
  ])
    assert.throws(() => validateSnapshot(snapshot({ 'work.read': entry })));
  assert.throws(() => validateRegistry(snapshot({ 'work.read': settled() }), {}));
  assert.throws(() => validateRegistry(snapshot({}), { 'work.read': definition }));
  assert.throws(() =>
    validateRegistry(snapshot({ 'work.read': settled() }), {
      'work.read': { ...definition, mutating: true },
    })
  );
});

const breakingDefinition = {
  ...definition,
  outputSchema: z.object({ value: z.number() }).strict(),
};
const breakingDigest = semanticDigest(breakingDefinition);
const breakingRow = {
  id: 'work.read',
  before: digest,
  after: breakingDigest,
  reason: 'Return numeric values.',
};
const breakingBefore = snapshot({ 'work.read': settled(), 'other.read': settled() });
const breakingAfter = snapshot({
  ...breakingBefore.operations,
  'work.read': { ...settled(), digest: breakingDigest },
});

test('BREAKING-020 exact pair accepts one atomic callable replacement', () => {
  validateEvolution(breakingBefore, breakingAfter, [breakingRow]);
});

for (const [label, rows] of [
  ['wrong ID', [{ ...breakingRow, id: 'other.read' }]],
  ['wrong old digest', [{ ...breakingRow, before: `sha256:${'0'.repeat(64)}` }]],
  ['wrong new digest', [{ ...breakingRow, after: `sha256:${'0'.repeat(64)}` }]],
  ['missing reason', [{ ...breakingRow, reason: '' }]],
  ['missing digest', [{ ...breakingRow, after: undefined }]],
  ['unused row', [breakingRow, { ...breakingRow, id: 'other.read' }]],
  ['duplicate row', [breakingRow, breakingRow]],
]) {
  test(`BREAKING-020 exact pair rejects ${label}`, () => {
    assert.throws(() => validateEvolution(breakingBefore, breakingAfter, rows));
  });
}

test('BREAKING-020 exact pair cannot cover an unlisted change or a state change', () => {
  const unrelated = structuredClone(breakingAfter);
  unrelated.operations['other.read'].digest = breakingDigest;
  assert.throws(() => validateEvolution(breakingBefore, unrelated, [breakingRow]));
  for (const state of ['deprecated', 'retired']) {
    const changed = structuredClone(breakingAfter);
    changed.operations['work.read'].state = state;
    assert.throws(() => validateEvolution(breakingBefore, changed, [breakingRow]));
  }
  assert.throws(() => validateEvolution(breakingBefore, breakingBefore, [breakingRow]));
});

/** Formats fixture notes with the exact existing release headings and one canonical list. */
function fixtureNotes(rows, body = 'Fixture changes.') {
  const lines = rows.map((row) =>
    typeof row === 'string'
      ? row
      : `- \`${row.id}\` \`${row.before}\` → \`${row.after}\` — ${row.reason}`
  );
  return `## Changes since the previous candidate\n\n${body}\n\n${lines.length ? `### Breaking operation changes\n\n${lines.join('\n')}\n\n` : ''}## Known issues\n\nFixture limits.\n`;
}

/** Creates real disposable Git trees so list-only commits and tag ancestry remain observable. */
function historyFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'operation-breaking-history-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git('init', '-q');
  git('remote', 'add', 'origin', '.');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'release-notes'));
  let sequence = 0;
  const write = (state, rows) => {
    writeFileSync(join(root, 'scripts/operation-stability.json'), JSON.stringify(state));
    writeFileSync(
      join(root, 'release-notes/v0.2.0.md'),
      fixtureNotes(rows, `Fixture changes ${sequence++}.`)
    );
  };
  const commit = (state, rows = []) => {
    write(state, rows);
    git('add', '.');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  const writeCarriers = (state, draftRows = [], notesRows = null) => {
    write(state, []);
    writeFileSync(
      join(root, 'release-notes/v0.2.0-breaking-list.txt'),
      '# Draft\n' +
        draftRows
          .map((row) =>
            typeof row === 'string'
              ? row
              : `- \`${row.id}\` \`${row.before}\` → \`${row.after}\` — ${row.reason}`
          )
          .join('\n') +
        '\n'
    );
    if (notesRows === null) rmSync(join(root, 'release-notes/v0.2.0.md'), { force: true });
    else writeFileSync(join(root, 'release-notes/v0.2.0.md'), fixtureNotes(notesRows));
  };
  const commitCarriers = (state, draftRows = [], notesRows = null) => {
    writeCarriers(state, draftRows, notesRows);
    git('add', '.');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  return { root, git, write, commit, writeCarriers, commitCarriers };
}

test('BREAKING-020 notes preserve the complete published row and reject malformed lists', (t) => {
  const f = historyFixture(t);
  f.commit(breakingBefore);
  f.commit(breakingAfter, [breakingRow]);
  const row = `- \`${breakingRow.id}\` \`${digest}\` → \`${breakingDigest}\` — ${breakingRow.reason}`;
  assert.ok(readReleaseNotesInput(f.root, 'v0.2.0').includes(row));
  assert.equal(parseBreakingOperationChanges(fixtureNotes([breakingRow]))[0].line, row);
  for (const invalid of [
    row.replace(` — ${breakingRow.reason}`, ' — '),
    row.replace(`\`${digest}\``, '``'),
    row.replace(`\`${breakingDigest}\``, '``'),
  ]) {
    assert.throws(
      () => parseBreakingOperationChanges(fixtureNotes([invalid])),
      /Invalid breaking operation change row/
    );
  }
  assert.throws(
    () =>
      parseBreakingOperationChanges(
        fixtureNotes([breakingRow]).replace(
          '## Known issues',
          '### Breaking operation changes\n\n## Known issues'
        )
      ),
    /one Changes subsection/
  );
  assert.throws(
    () =>
      parseBreakingOperationChanges(
        `## Changes since the previous candidate\n\nFixture changes.\n\n## Known issues\n\n### Breaking operation changes\n\n${row}\n`
      ),
    /one Changes subsection/
  );
});

test('BREAKING-020 history accepts an atomic replacement and checks the real registry', (t) => {
  const f = historyFixture(t);
  f.commit(breakingBefore);
  f.commit(breakingAfter, [breakingRow]);
  validateHistory(f.root, breakingAfter);
  validateRegistry(breakingAfter, { 'work.read': breakingDefinition, 'other.read': definition });
  assert.throws(
    () => validateRegistry(breakingAfter, { 'work.read': definition, 'other.read': definition }),
    /Settled semantic contract differs/
  );
});

for (const order of ['digest-first', 'list-first']) {
  test(`BREAKING-020 history refuses split ${order} commits even after repair`, (t) => {
    const f = historyFixture(t);
    f.commit(breakingBefore);
    f.commit(
      order === 'digest-first' ? breakingAfter : breakingBefore,
      order === 'digest-first' ? [] : [breakingRow]
    );
    f.commit(breakingAfter, [breakingRow]);
    assert.throws(
      () => validateHistory(f.root, breakingAfter),
      /Settled semantic contract changed|Unused/
    );
  });
}

for (const amendment of ['delete', 'rewrite']) {
  test(`BREAKING-020 history refuses ${amendment} of a published row`, (t) => {
    const f = historyFixture(t);
    f.commit(breakingBefore);
    f.commit(breakingAfter, [breakingRow]);
    f.commit(
      breakingAfter,
      amendment === 'delete' ? [] : [{ ...breakingRow, reason: 'Rewritten reason.' }]
    );
    assert.throws(() => validateHistory(f.root, breakingAfter), /must be preserved unchanged/);
  });
}

test('BREAKING-020 full history accepts a legal next exact replacement', (t) => {
  const f = historyFixture(t);
  f.commit(breakingBefore);
  f.commit(breakingAfter, [breakingRow]);
  const next = structuredClone(breakingAfter);
  next.operations['other.read'].digest = breakingDigest;
  f.commit(next, [breakingRow, { ...breakingRow, id: 'other.read' }]);
  validateHistory(f.root, next);
  validateRegistry(next, { 'work.read': breakingDefinition, 'other.read': breakingDefinition });
});

test('BREAKING-020 ordinary notes edits do not create an exception', (t) => {
  const f = historyFixture(t);
  f.commit(breakingBefore);
  f.commit(breakingAfter, [breakingRow]);
  f.commit(breakingAfter, [breakingRow]);
  validateHistory(f.root, breakingAfter);
});

test('BREAKING-020 prerelease tag does not close the exact stable-tag window', (t) => {
  const f = historyFixture(t);
  f.commit(breakingBefore);
  f.git('tag', 'v0.2.0-rc.1');
  f.commit(breakingAfter, [breakingRow]);
  validateHistory(f.root, breakingAfter);
});

test('BREAKING-020 verified remote tag absence permits the pre-tag replacement', (t) => {
  const f = historyFixture(t);
  f.commit(breakingBefore);
  f.git('config', 'remote.origin.tagOpt', '--no-tags');
  f.commit(breakingAfter, [breakingRow]);
  validateHistory(f.root, breakingAfter);
});

test('BREAKING-020 unavailable tag inventory does not establish an open window', (t) => {
  const f = historyFixture(t);
  f.commit(breakingBefore);
  f.git('remote', 'set-url', 'origin', join(f.root, 'missing.git'));
  assert.throws(() => validateHistory(f.root, breakingBefore), /inventory was not obtained/);
});

test('BREAKING-020 full fetch without tags cannot hide a published release', (t) => {
  const published = historyFixture(t);
  published.commit(breakingBefore);
  published.git('tag', 'v0.2.0');
  published.commit(breakingAfter, [breakingRow]);
  const consumer = historyFixture(t);
  consumer.git('remote', 'set-url', 'origin', published.root);
  consumer.git('fetch', '--no-tags', 'origin', 'HEAD');
  consumer.git('reset', '--hard', 'FETCH_HEAD');
  assert.equal(consumer.git('rev-parse', '--is-shallow-repository'), 'false');
  assert.equal(consumer.git('tag', '--list', 'v0.2.0'), '');
  assert.throws(() => validateHistory(consumer.root, breakingAfter), /inventory is incomplete/);
});

test('BREAKING-020 tag and clean successor retain their historical exception', (t) => {
  const f = historyFixture(t);
  f.commit(breakingBefore);
  f.commit(breakingAfter, [breakingRow]);
  f.git('tag', 'v0.2.0');
  validateHistory(f.root, breakingAfter);
  f.commit(breakingAfter, [breakingRow]);
  validateHistory(f.root, breakingAfter);
});

for (const location of ['commit', 'worktree', 'unlanded-branch']) {
  test(`BREAKING-020 tag refuses a new exact exception in a ${location}`, (t) => {
    const f = historyFixture(t);
    const base = f.commit(breakingBefore);
    f.commit(breakingAfter, [breakingRow]);
    f.git('tag', 'v0.2.0');
    const next = structuredClone(breakingAfter);
    const other = { ...breakingRow, id: 'other.read' };
    next.operations['other.read'].digest = breakingDigest;
    if (location === 'unlanded-branch') {
      f.git('checkout', '-qb', 'unlanded', base);
      next.operations['work.read'] = settled();
      f.commit(next, [other]);
    } else if (location === 'commit') f.commit(next, [breakingRow, other]);
    else f.write(next, [breakingRow, other]);
    assert.throws(() => validateHistory(f.root, next), /closed by v0.2.0/);
  });
}

test('BREAKING-020 complete history refuses a shallow checkout', (t) => {
  const f = historyFixture(t);
  const commit = f.commit(breakingBefore);
  writeFileSync(join(f.root, '.git/shallow'), `${commit}\n`);
  assert.throws(() => validateHistory(f.root, breakingBefore), /complete checkout/);
});

test('the real Git history rejects rewritten settled digests and forgotten tombstones', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-operation-stability-'));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  try {
    git('init', '--initial-branch=main');
    git('remote', 'add', 'origin', '.');
    mkdirSync(join(root, 'scripts'));
    const commit = (value) => {
      writeFileSync(join(root, 'scripts/operation-stability.json'), JSON.stringify(value));
      git('add', '.');
      git(
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.test',
        'commit',
        '-m',
        'fixture'
      );
    };
    const initial = snapshot({ 'work.read': settled() });
    commit(initial);
    validateHistory(root, initial);
    const altered = snapshot({ 'work.read': { ...settled(), digest: `sha256:${'0'.repeat(64)}` } });
    commit(altered);
    assert.throws(() => validateHistory(root, altered), /contract changed/);
    // Replacing the current snapshot with the original cannot erase the bad committed transition.
    assert.throws(() => validateHistory(root, initial), /contract changed/);
    git('reset', '--hard', 'HEAD~1');
    const retired = snapshot({ 'work.read': settled('retired') });
    commit(retired);
    assert.throws(() => validateHistory(root, snapshot({})), /identity removed/);
    assert.throws(() => validateHistory(root, initial), /reused/);
    validateHistory(root, retired);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// BLG witnesses retain both carriers; every row still authorizes exactly one parent/child change.
for (const carrier of ['draft', 'notes', 'union']) {
  test(`one exact breaking-list line allows that settled digest change and no other settled change: ${carrier}`, (t) => {
    const f = historyFixture(t);
    const rows = [breakingRow];
    const place = (state, entries) =>
      carrier === 'draft'
        ? f.commitCarriers(state, entries)
        : carrier === 'notes'
          ? f.commitCarriers(state, [], entries)
          : f.commitCarriers(state, entries, entries);
    place(breakingBefore, []);
    place(breakingAfter, rows);
    validateHistory(f.root, breakingAfter);
    assert.deepEqual(
      readBreakingAllowances(f.root).map((row) => row.reason),
      [breakingRow.reason]
    );
    for (const amend of [
      { ...breakingRow, id: 'other.read' },
      { ...breakingRow, before: `sha256:${'0'.repeat(64)}` },
      { ...breakingRow, after: `sha256:${'0'.repeat(64)}` },
      { ...breakingRow, reason: '' },
      { ...breakingRow, reason: '   ' },
    ]) {
      const other = historyFixture(t);
      const commit = (state, entries) =>
        carrier === 'draft'
          ? other.commitCarriers(state, entries)
          : carrier === 'notes'
            ? other.commitCarriers(state, [], entries)
            : other.commitCarriers(state, entries, entries);
      commit(breakingBefore, []);
      commit(breakingAfter, [amend]);
      assert.throws(() => validateHistory(other.root, breakingAfter));
    }
    const comment = historyFixture(t);
    comment.commitCarriers(breakingBefore);
    comment.commitCarriers(breakingAfter, ['# comment only']);
    assert.throws(() => validateHistory(comment.root, breakingAfter), /contract changed/);
  });
}

test('two carriers contribute distinct atomic rows and an exact cross-carrier copy is not a second authorization', (t) => {
  const f = historyFixture(t);
  f.commitCarriers(breakingBefore);
  const both = structuredClone(breakingAfter);
  both.operations['other.read'].digest = breakingDigest;
  const other = { ...breakingRow, id: 'other.read' };
  f.commitCarriers(both, [breakingRow], [breakingRow, other]);
  validateHistory(f.root, both);
  assert.equal(readBreakingAllowances(f.root).length, 2);
  assert.throws(
    () =>
      parseBreakingList(
        `${fixtureNotes([breakingRow])
          .split('\n')
          .find((line) => line.startsWith('- '))}\n${fixtureNotes([breakingRow])
          .split('\n')
          .find((line) => line.startsWith('- '))}`
      ),
    /Duplicate/
  );
});

test('the v0.2.0 tag closes the breaking list for a later snapshot transition', (t) => {
  const f = historyFixture(t);
  const initial = f.commitCarriers(breakingBefore);
  f.commitCarriers(breakingAfter, [breakingRow], [breakingRow]);
  validateHistory(f.root, breakingAfter);
  f.git('tag', 'v0.2.0', initial);
  assert.throws(() => validateHistory(f.root, breakingAfter), /closed by v0.2.0/);
  f.git('tag', '-f', 'v0.2.0', 'HEAD');
  validateHistory(f.root, breakingAfter);
  const next = structuredClone(breakingAfter);
  next.operations['other.read'].digest = breakingDigest;
  f.commitCarriers(next, [breakingRow, { ...breakingRow, id: 'other.read' }], [breakingRow]);
  assert.throws(() => validateHistory(f.root, next), /closed by v0.2.0/);
});

for (const move of ['copy', 'move']) {
  test(`publishing C ${move} retains complete draft evidence once and clean successors pass`, (t) => {
    const f = historyFixture(t);
    f.commitCarriers(breakingBefore);
    f.commitCarriers(breakingAfter, [breakingRow]);
    f.commitCarriers(breakingAfter, move === 'copy' ? [breakingRow] : [], [breakingRow]);
    validateHistory(f.root, breakingAfter);
    assert.equal(readBreakingAllowances(f.root).length, 1);
    f.git('tag', 'v0.2.0');
    f.git('commit', '--allow-empty', '-qm', 'clean successor');
    validateHistory(f.root, breakingAfter);
  });
}

for (const amendment of ['omit', 'reason', 'order', 'duplicate', 'conflict']) {
  test(`publishing C rejects ${amendment} rather than laundering historical authority`, (t) => {
    const f = historyFixture(t);
    f.commitCarriers(breakingBefore);
    f.commitCarriers(breakingAfter, [breakingRow]);
    const next = structuredClone(breakingAfter);
    next.operations['other.read'].digest = breakingDigest;
    const second = { ...breakingRow, id: 'other.read' };
    f.commitCarriers(next, [breakingRow, second]);
    validateHistory(f.root, next);
    const bad =
      amendment === 'omit'
        ? [breakingRow]
        : amendment === 'reason'
          ? [{ ...breakingRow, reason: 'changed' }, second]
          : amendment === 'order'
            ? [second, breakingRow]
            : amendment === 'duplicate'
              ? [breakingRow, breakingRow, second]
              : [{ ...breakingRow, after: `sha256:${'f'.repeat(64)}` }, second];
    f.commitCarriers(next, [breakingRow, second], bad);
    assert.throws(() => validateHistory(f.root, next));
  });
}

for (const mutation of ['delete', 'reason', 'reorder']) {
  test(`draft-only history rejects ${mutation} even when the snapshot stays unchanged`, (t) => {
    const f = historyFixture(t);
    f.commitCarriers(breakingBefore);
    f.commitCarriers(breakingAfter, [breakingRow]);
    const next = structuredClone(breakingAfter);
    next.operations['other.read'].digest = breakingDigest;
    const second = { ...breakingRow, id: 'other.read' };
    f.commitCarriers(next, [breakingRow, second]);
    validateHistory(f.root, next);
    f.commitCarriers(
      next,
      mutation === 'delete'
        ? []
        : mutation === 'reason'
          ? [{ ...breakingRow, reason: 'changed' }, second]
          : [second, breakingRow]
    );
    assert.throws(() => validateHistory(f.root, next), /must be preserved unchanged/);
  });
}

for (const order of ['digest-first', 'list-first']) {
  test(`draft-only history rejects split ${order} commits after a later repair`, (t) => {
    const f = historyFixture(t);
    f.commitCarriers(breakingBefore);
    f.commitCarriers(
      order === 'digest-first' ? breakingAfter : breakingBefore,
      order === 'digest-first' ? [] : [breakingRow]
    );
    f.commitCarriers(breakingAfter, [breakingRow]);
    assert.throws(() => validateHistory(f.root, breakingAfter), /contract changed|Unused/);
  });
}

test('inventory without origin and an unreadable release ref cannot establish an open window', (t) => {
  const f = historyFixture(t);
  f.commitCarriers(breakingBefore);
  validateHistory(f.root, breakingBefore);
  f.git('remote', 'remove', 'origin');
  assert.throws(() => validateHistory(f.root, breakingBefore), /inventory was not obtained/);
  f.git('remote', 'add', 'origin', '.');
  const blob = f.git('hash-object', '-w', 'scripts/operation-stability.json');
  f.git('update-ref', 'refs/tags/v0.2.0', blob);
  assert.throws(() => validateHistory(f.root, breakingBefore), /unreadable/);
});

test('a merge cannot hide an invalid transition or repair its forgotten authorization', (t) => {
  const f = historyFixture(t);
  const base = f.commitCarriers(breakingBefore);
  const main = f.git('branch', '--show-current');
  f.git('checkout', '-qb', 'bad');
  f.commitCarriers(breakingAfter);
  f.git('checkout', main);
  f.git('commit', '--allow-empty', '-qm', 'main advances');
  const tree = f.git('rev-parse', 'HEAD^{tree}');
  const merged = f.git(
    'commit-tree',
    tree,
    '-p',
    'HEAD',
    '-p',
    'bad',
    '-m',
    'merge retains first parent tree'
  );
  f.git('reset', '--hard', merged);
  assert.notEqual(base, merged);
  assert.throws(
    () => validateHistory(f.root, breakingBefore),
    /contract changed|preserved unchanged/
  );
});

test('listed rows cannot demote, remove or reverse a settled identity', () => {
  for (const current of [
    snapshot({
      ...breakingBefore.operations,
      'work.read': { stability: 'release-coupled', state: 'active' },
    }),
    snapshot({ 'other.read': settled() }),
  ])
    assert.throws(() => validateEvolution(breakingBefore, current, [breakingRow]));
  assert.throws(() =>
    validateEvolution(
      snapshot({ 'work.read': settled('deprecated') }),
      snapshot({ 'work.read': { ...settled(), digest: breakingDigest } }),
      [breakingRow]
    )
  );
});

test('two consecutive exact pairs independently authorize the same settled operation', (t) => {
  const f = historyFixture(t);
  f.commitCarriers(breakingBefore);
  f.commitCarriers(breakingAfter, [breakingRow]);
  const end = structuredClone(breakingAfter);
  end.operations['work.read'].digest = `sha256:${'f'.repeat(64)}`;
  const next = {
    ...breakingRow,
    before: breakingDigest,
    after: end.operations['work.read'].digest,
    reason: 'Second independent meaning.',
  };
  f.writeCarriers(end, [breakingRow]);
  assert.throws(() => validateHistory(f.root, end), /contract changed/);
  f.commitCarriers(end, [breakingRow, next]);
  validateHistory(f.root, end);
});

test('publication cannot delete its ledger even when the draft still carries the same rows', (t) => {
  const f = historyFixture(t);
  f.commitCarriers(breakingBefore);
  f.commitCarriers(breakingAfter, [breakingRow]);
  f.commitCarriers(breakingAfter, [breakingRow], [breakingRow]);
  validateHistory(f.root, breakingAfter);
  f.commitCarriers(breakingAfter, [breakingRow], []);
  assert.throws(
    () => validateHistory(f.root, breakingAfter),
    /Published breaking operation history/
  );
});

test('ordinary notes outside the exact breaking subsection cannot authorize a digest change', (t) => {
  const f = historyFixture(t);
  f.commitCarriers(breakingBefore);
  f.write(breakingAfter, []);
  writeFileSync(
    join(f.root, 'release-notes/v0.2.0.md'),
    fixtureNotes([breakingRow]).replace('### Breaking operation changes', '### Other')
  );
  f.git('add', '.');
  f.git('commit', '-qm', 'ordinary notes only');
  assert.throws(() => validateHistory(f.root, breakingAfter), /contract changed/);
});

test('an unreadable published snapshot cannot supply trustworthy tag facts', (t) => {
  const f = historyFixture(t);
  const base = f.commitCarriers(breakingBefore);
  const main = f.git('branch', '--show-current');
  f.git('checkout', '-qb', 'bad-release');
  writeFileSync(join(f.root, 'scripts/operation-stability.json'), '{invalid');
  f.git('add', '.');
  f.git('commit', '-qm', 'invalid snapshot');
  f.git('tag', 'v0.2.0');
  f.git('checkout', main);
  assert.equal(f.git('rev-parse', 'HEAD'), base);
  assert.throws(() => validateHistory(f.root, breakingBefore), /unreadable/);
});

test('stable publication contains the final logical rows including its own atomic replacement', (t) => {
  for (const complete of [true, false]) {
    const f = historyFixture(t);
    f.commitCarriers(breakingBefore);
    f.commitCarriers(breakingAfter, [breakingRow]);
    const final = structuredClone(breakingAfter);
    final.operations['other.read'].digest = breakingDigest;
    const second = { ...breakingRow, id: 'other.read' };
    // P already had notes; C can leave their bytes unchanged while adding a legal draft row.
    f.commitCarriers(breakingAfter, [breakingRow], [breakingRow]);
    f.commitCarriers(
      final,
      [breakingRow, second],
      complete ? [breakingRow, second] : [breakingRow]
    );
    f.git('tag', 'v0.2.0');
    if (complete) {
      validateHistory(f.root, final);
      assert.equal(readBreakingAllowances(f.root).length, 2);
    } else {
      assert.throws(
        () => validateHistory(f.root, final),
        /complete final logical breaking history/
      );
    }
  }
});

test('confirmed absent local tags differ from a broken ref omitted by successful enumeration', (t) => {
  const origin = historyFixture(t);
  origin.commitCarriers(breakingBefore);
  const f = historyFixture(t);
  f.commitCarriers(breakingBefore);
  f.git('remote', 'set-url', 'origin', origin.root);
  validateHistory(f.root, breakingBefore);
  mkdirSync(join(f.root, '.git/refs/tags'), { recursive: true });
  writeFileSync(join(f.root, '.git/refs/tags/v0.2.0'), 'broken\n');
  assert.throws(() => validateHistory(f.root, breakingBefore), /inventory is unknown/);
  rmSync(join(f.root, '.git/refs/tags/v0.2.0'));
  validateHistory(f.root, breakingBefore);
});

test('post-stable documentation merge refuses an ordinary parent transition with the rebase exit', (t) => {
  for (const changes of [1, 2]) {
    const f = historyFixture(t);
    const base = f.commitCarriers(breakingBefore);
    const main = f.git('branch', '--show-current');
    f.git('checkout', '-qb', 'documentation', base);
    writeFileSync(join(f.root, 'README.md'), 'Documentation only.\n');
    f.git('add', '.');
    f.git('commit', '-qm', 'documentation');
    f.git('checkout', main);
    f.commitCarriers(breakingAfter, [breakingRow]);
    // Even legal one-step and multi-step histories cannot bypass the per-parent stable cutoff.
    const published = structuredClone(breakingAfter);
    const rows = [breakingRow];
    if (changes === 2) {
      published.operations['work.read'].digest = semanticDigest({
        ...definition,
        outputSchema: z.object({ value: z.boolean() }).strict(),
      });
      rows.push({
        ...breakingRow,
        before: breakingDigest,
        after: published.operations['work.read'].digest,
        reason: 'Return Boolean values.',
      });
      f.commitCarriers(published, rows);
    }
    const stable = f.commitCarriers(published, rows, rows);
    f.git('tag', 'v0.2.0');
    validateHistory(f.root, published);
    f.git('merge', '--no-ff', 'documentation', '-m', 'merge documentation');
    assert.equal(f.git('diff', '--name-only', stable, 'HEAD'), 'README.md');
    assert.throws(
      () => validateHistory(f.root, published),
      /closed by v0\.2\.0.*Rebase or squash the branch onto the tagged line and run again\./
    );
  }
});

test('merge still refuses loss of an identity from either valid parent', (t) => {
  const f = historyFixture(t);
  f.commitCarriers(breakingBefore);
  const main = f.git('branch', '--show-current');
  f.git('tag', 'v0.2.0');
  f.git('checkout', '-qb', 'identity-parent');
  const additional = structuredClone(breakingBefore);
  additional.operations['parent.read'] = settled();
  f.commitCarriers(additional);
  validateHistory(f.root, additional);
  f.git('checkout', main);
  validateHistory(f.root, breakingBefore);
  const tree = f.git('rev-parse', 'HEAD^{tree}');
  const dropping = f.git(
    'commit-tree',
    tree,
    '-p',
    'HEAD',
    '-p',
    'identity-parent',
    '-m',
    'drops other parent identity'
  );
  f.git('reset', '--hard', dropping);
  assert.throws(() => validateHistory(f.root, breakingBefore), /identity removed/);
});

test('post-stable rollback merge cannot restore a superseded digest from its documentation parent', (t) => {
  const f = historyFixture(t);
  const base = f.commitCarriers(breakingBefore);
  const main = f.git('branch', '--show-current');
  f.git('checkout', '-qb', 'documentation', base);
  writeFileSync(join(f.root, 'README.md'), 'Documentation only.\n');
  f.git('add', '.');
  f.git('commit', '-qm', 'documentation');
  const documentation = f.git('rev-parse', 'HEAD');
  f.git('checkout', main);
  f.commitCarriers(breakingAfter, [breakingRow]);
  const stable = f.commitCarriers(breakingAfter, [breakingRow], [breakingRow]);
  f.git('tag', 'v0.2.0');
  validateHistory(f.root, breakingAfter);
  f.git('checkout', 'documentation');
  validateHistory(f.root, breakingBefore);
  f.git('checkout', main);

  // The same rollback must fail as an ordinary worktree change and as a real two-parent merge.
  f.writeCarriers(breakingBefore, [breakingRow], [breakingRow]);
  assert.throws(() => validateHistory(f.root, breakingBefore), /Settled semantic contract changed/);
  writeFileSync(join(f.root, 'README.md'), 'Documentation only.\n');
  f.git('add', '.');
  const tree = f.git('write-tree');
  const rollback = f.git(
    'commit-tree',
    tree,
    '-p',
    stable,
    '-p',
    documentation,
    '-m',
    'rollback published digest'
  );
  f.git('reset', '--hard', rollback);
  assert.equal(
    f.git('diff', '--name-only', stable, 'HEAD'),
    'README.md\nscripts/operation-stability.json'
  );
  assert.throws(
    () => validateHistory(f.root, breakingBefore),
    /Settled semantic contract changed.*Rebase or squash the branch onto the tagged line and run again\./
  );
});
