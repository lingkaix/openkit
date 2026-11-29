import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { OPERATION_REGISTRY } from '@openkit/app-api-schemas';
import { z } from 'zod';
import { readReleaseNotesInput } from '../scripts/release-notes.mjs';
import {
  parseBreakingOperationChanges,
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
  return { root, git, write, commit };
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

/** Checks the current published projection without assuming CI fetched Git history. */
function assertPublishedRuntimeTarget(current, registry, notes) {
  const id = 'nanohost.runtime-target';
  assert.deepEqual(
    Object.keys(registry).filter((key) => key.startsWith(id)),
    [id]
  );
  assert.notEqual(current.operations[id].state, 'retired');
  const rows = parseBreakingOperationChanges(notes);
  const own = rows.filter((row) => row.id === id);
  assert(own.length > 0);
  assert.equal(
    own[0].before,
    'sha256:538ff5f1e60d81e991bd363a0a64aac1bbc7687ba6f0ec4f23a28eb5592ff9d2'
  );
  assert.equal(own.at(-1).after, current.operations[id].digest);
  for (const row of rows) assert.ok(notes.includes(row.line));
  validateRegistry(current, registry);
  const stale = {
    ...registry,
    [id]: {
      ...registry[id],
      outputSchema: z
        .object({
          ...registry[id].outputSchema.shape,
          physicalEpoch: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .nullable(),
        })
        .strict(),
    },
  };
  assert.throws(() => validateRegistry(current, stale), /Settled semantic contract differs/);
}

test('C1.6 checks current published rows without checkout-history assumptions', () => {
  const root = new URL('..', import.meta.url).pathname;
  const current = JSON.parse(
    readFileSync(new URL('../scripts/operation-stability.json', import.meta.url), 'utf8')
  );
  assertPublishedRuntimeTarget(current, OPERATION_REGISTRY, readReleaseNotesInput(root, 'v0.2.0'));
});

test('BREAKING-020 current projection accepts a legal next in-place replacement', () => {
  const root = new URL('..', import.meta.url).pathname;
  const current = JSON.parse(
    readFileSync(new URL('../scripts/operation-stability.json', import.meta.url), 'utf8')
  );
  const [id, before] = Object.entries(current.operations).find(
    ([id, entry]) =>
      id !== 'nanohost.runtime-target' && entry.stability === 'settled' && entry.state !== 'retired'
  );
  const replacement = {
    ...OPERATION_REGISTRY[id],
    description: OPERATION_REGISTRY[id].description + ' Next fixture meaning.',
  };
  const after = semanticDigest(replacement);
  const oldDigest = before.digest;
  current.operations[id].digest = after;
  const notes = readReleaseNotesInput(root, 'v0.2.0').replace(
    '## Known issues',
    `- \`${id}\` \`${oldDigest}\` → \`${after}\` — Next fixture replacement.\n\n## Known issues`
  );
  assertPublishedRuntimeTarget(current, { ...OPERATION_REGISTRY, [id]: replacement }, notes);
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
