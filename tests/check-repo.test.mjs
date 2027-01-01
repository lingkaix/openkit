import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  formatCheckRepoSummary,
  REPO_CHECKS,
  runRepoChecks,
  validateCheckGraph,
} from '../scripts/check-repo.mjs';

test('package.json check:repo delegates to scripts/check-repo.mjs with a valid dependency graph', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(
    pkg.scripts['check:repo'],
    'bash scripts/test-env.sh any node scripts/check-repo.mjs'
  );
  assert.doesNotThrow(() => validateCheckGraph(REPO_CHECKS));
  const checks = new Map(REPO_CHECKS.map((check) => [check.name, check]));
  for (const name of [
    'validate-story-schema',
    'validate-doc-model',
    'generate-doc-index',
    'generate-truth-index',
    'check-named-core-tests',
    'check-doc-paths',
    'validate-agent-interface-reachability',
    'validate-agent-session-terminology',
    'validate-locale-ordering',
    'validate-openapi-codegen-imports',
    'check-replaced-error-cause',
    'check-package-boundaries',
    'check-structure',
    'check-web-e2e-texts',
    'check-storage-path',
    'check-workspace-config-files',
    'check-migration-journals',
    'build-nanocore-deps',
    'build-nanocore',
    'check-generated-files',
    'check-test-types',
    'validate-test-governance',
    'check-workflows',
    'security-supply-chain',
    'lifecycle-contract',
    'check-biome',
    'models-dev-catalog-test',
    'validate-operation-stability',
    'operation-definitions-test',
  ])
    assert.ok(checks.has(name), `missing required check ${name}`);
  const build = checks.get('build-nanocore-deps');
  const summary = runRepoChecks({
    execute: (command) =>
      command === build.command
        ? { ok: false, reason: 'prerequisite failed' }
        : { ok: true, reason: null },
    write() {},
  });
  assert.equal(summary.exitCode, 1);
  for (const name of ['validate-operation-stability', 'operation-definitions-test']) {
    assert.deepEqual(checks.get(name).deps, [build.name], name);
    assert.deepEqual(summary.notRun.find((entry) => entry.name === name)?.blockedBy, [build.name]);
  }
});

test('two planted faults both run and both appear in the failed list', () => {
  const ran = [];
  let out = '';
  const summary = runRepoChecks({
    checks: [
      { name: 'first', command: ['node', '-e', '0'], deps: [] },
      { name: 'planted-a', command: ['node', '-e', '1'], deps: [] },
      { name: 'middle', command: ['node', '-e', '0'], deps: [] },
      { name: 'planted-b', command: ['node', '-e', '1'], deps: [] },
    ],
    execute: (command) => {
      ran.push(command[2]);
      return command[2] === '0' ? { ok: true, reason: null } : { ok: false, reason: 'exit 1' };
    },
    write: (text) => {
      out += text;
    },
  });
  assert.deepEqual(ran, ['0', '1', '0', '1']);
  assert.equal(summary.exitCode, 1);
  assert.deepEqual(
    summary.failed.map((entry) => entry.name),
    ['planted-a', 'planted-b']
  );
  assert.deepEqual(summary.notRun, []);
  const formatted = formatCheckRepoSummary(summary);
  const lines = formatted.trim().split('\n');
  assert.equal(lines.at(-1), 'check:repo exit=1');
  assert.equal(lines.at(-2), 'check:repo failed: planted-a, planted-b');
  assert.match(out, /planted-a/u);
  assert.match(out, /planted-b/u);
});

test('a failed prerequisite marks its dependents not run while independent checks still execute', () => {
  const executed = [];
  const summary = runRepoChecks({
    checks: [
      { name: 'build-deps', command: ['build-deps'], deps: [] },
      { name: 'build-app', command: ['build-app'], deps: ['build-deps'] },
      { name: 'check-gen', command: ['check-gen'], deps: ['build-deps', 'build-app'] },
      { name: 'check-types', command: ['check-types'], deps: ['build-deps'] },
      { name: 'independent-ok', command: ['independent-ok'], deps: [] },
      { name: 'independent-bad', command: ['independent-bad'], deps: [] },
    ],
    execute: ([name]) => {
      executed.push(name);
      if (name === 'build-deps' || name === 'independent-bad')
        return { ok: false, reason: 'exit 1' };
      return { ok: true, reason: null };
    },
    write: () => {},
  });
  assert.deepEqual(executed, ['build-deps', 'independent-ok', 'independent-bad']);
  assert.equal(summary.exitCode, 1);
  assert.deepEqual(
    summary.passed.map((entry) => entry.name),
    ['independent-ok']
  );
  assert.deepEqual(
    summary.failed.map((entry) => entry.name),
    ['build-deps', 'independent-bad']
  );
  assert.deepEqual(
    summary.notRun.map((entry) => entry.name),
    ['build-app', 'check-gen', 'check-types']
  );
  const formatted = formatCheckRepoSummary(summary);
  assert.match(formatted, /NOT RUN {2}build-app \(blocked by build-deps\)/u);
  assert.match(formatted, /NOT RUN {2}check-gen \(blocked by build-deps, build-app\)/u);
  assert.match(formatted, /NOT RUN {2}check-types \(blocked by build-deps\)/u);
  assert.match(formatted, /check:repo failed: build-deps, independent-bad\n/u);
  assert.match(formatted, /check:repo not run: build-app, check-gen, check-types\n/u);
  assert.equal(formatted.trim().split('\n').at(-1), 'check:repo exit=1');
});

test('all passing checks end with check:repo exit=0 and failed none', () => {
  const summary = runRepoChecks({
    checks: [
      { name: 'a', command: ['a'], deps: [] },
      { name: 'b', command: ['b'], deps: ['a'] },
    ],
    execute: () => ({ ok: true, reason: null }),
    write: () => {},
  });
  assert.equal(summary.exitCode, 0);
  const lines = formatCheckRepoSummary(summary).trim().split('\n');
  assert.equal(lines.at(-2), 'check:repo failed: none');
  assert.equal(lines.at(-1), 'check:repo exit=0');
});

test('validateCheckGraph rejects unknown, forward, and duplicate check names', () => {
  assert.throws(
    () => validateCheckGraph([{ name: 'a', command: ['a'], deps: ['missing'] }]),
    /unknown or later/u
  );
  assert.throws(
    () =>
      validateCheckGraph([
        { name: 'a', command: ['a'], deps: ['b'] },
        { name: 'b', command: ['b'], deps: [] },
      ]),
    /unknown or later/u
  );
  assert.throws(
    () =>
      validateCheckGraph([
        { name: 'a', command: ['a'], deps: [] },
        { name: 'a', command: ['a'], deps: [] },
      ]),
    /duplicate/u
  );
});
