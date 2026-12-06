import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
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

test('the real Git history rejects rewritten settled digests and forgotten tombstones', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-operation-stability-'));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  try {
    git('init', '--initial-branch=main');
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

const digestOf = (hex) => `sha256:${hex.repeat(64 / hex.length)}`;
const breakingEntry = (from, to, reason) => `- \`work.read\` \`${from}\` → \`${to}\` — ${reason}`;
const withNewline = (text) => (text.endsWith('\n') ? text : `${text}\n`);

test('one exact breaking-list line allows that settled digest change and no other settled change', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-breaking-list-'));
  const draft = join(root, 'release-notes/v0.2.0-breaking-list.txt');
  const notes = join(root, 'release-notes/v0.2.0.md');
  mkdirSync(join(root, 'release-notes'));
  const next = digestOf('0');
  const other = digestOf('1');
  const mid = digestOf('2');
  const end = digestOf('3');
  const check = (from, to) =>
    validateEvolution(
      snapshot({ 'work.read': from }),
      snapshot({ 'work.read': to }),
      readBreakingAllowances(root)
    );
  try {
    writeFileSync(
      draft,
      `# Draft of ### Breaking operation changes; copied into release-notes/v0.2.0.md at publishing commit C (R1)\n${breakingEntry(digest, next, 'field type changed')}\n`
    );
    check(settled(), { ...settled(), digest: next });
    for (const text of [
      breakingEntry(digest, next, ''),
      breakingEntry(digest, next, '   '),
      breakingEntry(other, next, 'wrong old digest'),
      breakingEntry(digest, other, 'wrong new digest'),
      '# comment only\n',
    ]) {
      writeFileSync(draft, withNewline(text));
      assert.throws(() => check(settled(), { ...settled(), digest: next }), /contract changed/);
    }
    writeFileSync(draft, `${breakingEntry(digest, next, 'field type changed')}\n`);
    assert.throws(
      () => check(settled(), { stability: 'release-coupled', state: 'active' }),
      /contract changed/
    );
    assert.throws(
      () =>
        validateEvolution(
          snapshot({ 'work.read': settled() }),
          snapshot({}),
          readBreakingAllowances(root)
        ),
      /identity removed/
    );
    assert.throws(() => check(settled('deprecated'), settled()), /reversed/);
    writeFileSync(draft, `${breakingEntry(digest, mid, 'first change')}\n`);
    check(settled(), { ...settled(), digest: mid });
    assert.throws(
      () => check({ ...settled(), digest: mid }, { ...settled(), digest: end }),
      /contract changed/
    );
    writeFileSync(
      draft,
      `${breakingEntry(digest, mid, 'first change')}\n${breakingEntry(mid, end, 'second change')}\n`
    );
    check({ ...settled(), digest: mid }, { ...settled(), digest: end });
    writeFileSync(draft, '# header only\n');
    writeFileSync(
      notes,
      `## Changes since the previous candidate\n\n### Other\n\n${breakingEntry(digest, next, 'wrong section')}\n\n### Breaking operation changes\n\n${breakingEntry(digest, next, 'listed in the notes')}\n\n## Known issues\n\nNone.\n`
    );
    check(settled(), { ...settled(), digest: next });
    writeFileSync(
      notes,
      `## Changes since the previous candidate\n\n### Other\n\n${breakingEntry(digest, next, 'wrong section')}\n\n## Known issues\n\nNone.\n`
    );
    assert.throws(() => check(settled(), { ...settled(), digest: next }), /contract changed/);
    writeFileSync(draft, `${breakingEntry(digest, next, 'draft still counts')}\n`);
    check(settled(), { ...settled(), digest: next });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the v0.2.0 tag closes the breaking list for a later snapshot transition', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-breaking-window-'));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  const next = digestOf('ab');
  const later = digestOf('cd');
  try {
    git('init', '--initial-branch=main');
    mkdirSync(join(root, 'scripts'));
    mkdirSync(join(root, 'release-notes'));
    const commit = (value, list) => {
      writeFileSync(join(root, 'scripts/operation-stability.json'), JSON.stringify(value));
      writeFileSync(join(root, 'release-notes/v0.2.0-breaking-list.txt'), list);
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
    const altered = snapshot({ 'work.read': { ...settled(), digest: next } });
    const listed = `${breakingEntry(digest, next, 'field type changed')}\n`;
    commit(
      initial,
      '# Draft of ### Breaking operation changes; copied into release-notes/v0.2.0.md at publishing commit C (R1)\n'
    );
    commit(altered, listed);
    validateHistory(root, altered);
    git('tag', 'v0.2.0', 'HEAD~1');
    assert.throws(() => validateHistory(root, altered), /contract changed/);
    git('tag', '-f', 'v0.2.0', 'HEAD');
    validateHistory(root, altered);
    const after = snapshot({ 'work.read': { ...settled(), digest: later } });
    commit(after, `${listed}${breakingEntry(next, later, 'second change')}\n`);
    assert.throws(() => validateHistory(root, after), /contract changed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a git exit of 0 with stderr is accepted and a non-zero exit fails closed', () => {
  const modulePath = join(
    dirname(fileURLToPath(import.meta.url)),
    '../scripts/validate-operation-stability.mjs'
  );
  const bin = mkdtempSync(join(tmpdir(), 'openkit-git-stderr-'));
  const root = mkdtempSync(join(tmpdir(), 'openkit-git-stderr-repo-'));
  const gitPath = join(bin, 'git');
  const checker = `
    import { validateHistory } from ${JSON.stringify(modulePath)};
    validateHistory(process.env.ROOT, { schemaVersion: 1, operations: {} });
  `;
  const run = () =>
    spawnSync(process.execPath, ['--input-type=module', '-e', checker], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ROOT: root },
    });
  try {
    writeFileSync(
      gitPath,
      `#!/bin/sh
echo "warning: noisy git" >&2
if [ "$1" = "-C" ]; then shift 2; fi
cmd="$1"; shift
if [ "$cmd" = "rev-parse" ] && [ "$1" = "--is-shallow-repository" ]; then echo false; exit 0; fi
if [ "$cmd" = "rev-parse" ]; then exit 1; fi
if [ "$cmd" = "log" ]; then printf '%s\\n' aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; exit 0; fi
if [ "$cmd" = "show" ]; then printf '%s\\n' '{"schemaVersion":1,"operations":{}}'; exit 0; fi
exit 9
`
    );
    chmodSync(gitPath, 0o755);
    const accepted = run();
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(accepted.stderr.includes('warning: noisy git'), false);

    writeFileSync(gitPath, '#!/bin/sh\necho "warning: noisy git" >&2\nexit 4\n');
    chmodSync(gitPath, 0o755);
    const failed = run();
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /exited 4|status 4|Command failed/);
  } finally {
    rmSync(bin, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
