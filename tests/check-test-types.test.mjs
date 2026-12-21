import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  baselineValueProblems,
  compareCount,
  compilationFailure,
  parseDiagnostics,
} from '../scripts/check-test-types.mjs';

const root = process.cwd();
const dir = 'packages/worker-protocol';

function result(partial) {
  return { status: 1, signal: null, error: null, stdout: '', stderr: '', ...partial };
}

// The reviewer's probe: a tsconfig that selects no input makes TypeScript exit 2 with the
// unpositioned TS18003. Even with a budget of zero, this is an execution failure, never a pass.
test('an empty-input TS18003 run is an execution failure, not zero errors', () => {
  const output =
    "error TS18003: No inputs were found in config file 'tsconfig.test.json'. Specified 'include' paths were '[\"missing/**/*.ts\"]' and 'exclude' paths were '[]'.\n";
  const diagnostics = parseDiagnostics(output, dir, root);
  assert.equal(diagnostics.inPackage.length, 0);
  assert.equal(diagnostics.unpositioned.length, 1);
  const failure = compilationFailure(result({ status: 2 }), diagnostics);
  assert.match(failure, /TS18003/);
});

// The reviewer's probe: a compiler stand-in terminating itself with SIGTERM must not pass at zero.
test('a signal-terminated compiler is an execution failure', () => {
  const diagnostics = parseDiagnostics('', dir, root);
  const failure = compilationFailure(result({ status: null, signal: 'SIGTERM' }), diagnostics);
  assert.match(failure, /SIGTERM/);
});

// A spawn failure (binary missing or not executable) is an execution failure.
test('a spawn failure is an execution failure', () => {
  const diagnostics = parseDiagnostics('', dir, root);
  const failure = compilationFailure(
    result({ error: new Error('spawn tsc ENOENT'), status: null }),
    diagnostics
  );
  assert.match(failure, /failed to start/);
});

// A nonzero exit with no positioned diagnostic at all is unexplained; it must not pass at zero.
test('an exit 2 without any diagnostic is an execution failure', () => {
  const diagnostics = parseDiagnostics('', dir, root);
  const failure = compilationFailure(result({ status: 2 }), diagnostics);
  assert.match(failure, /exited 2/);
});

// The R2 reviewer probe, paired: tsconfig "files": [] makes TypeScript exit 2 with TS18002
// positioned inside tsconfig.test.json — in the package directory, so without the failure
// class it would spend the budget of 1 on the configuration error and pass. Both layers
// must reject it: exit 2 is not a completed compilation, and a tsconfig-positioned error
// is configuration, never a source count.
test('TS18002 positioned in the tsconfig fails even at budget 1', () => {
  const output =
    "tsconfig.test.json(1,10): error TS18002: The 'files' list in config file 'tsconfig.test.json' is empty.\n";
  const diagnostics = parseDiagnostics(output, 'packages/policy-kernel', root);
  assert.equal(diagnostics.inPackage.length, 0);
  assert.equal(diagnostics.configErrors.length, 1);
  const failure = compilationFailure(result({ status: 2 }), diagnostics);
  assert.match(failure, /exited 2|configuration error/);
  // Even hypothetically at exit 1 the configuration error is a compilation failure,
  // so the budget of 1 can never be spent on it.
  const atExit1 = compilationFailure(result({ status: 1 }), diagnostics);
  assert.match(atExit1, /configuration error/);
});

test('ordinary type errors at exit 1 remain a completed compilation', () => {
  const output = "case.test.ts(1,6): error TS2304: Cannot find name 'localMissing'.\n";
  const diagnostics = parseDiagnostics(output, dir, root);
  assert.equal(compilationFailure(result({ status: 1 }), diagnostics), null);
  assert.equal(diagnostics.inPackage.length, 1);
});

// The control case: a clean compilation exits 0 with no diagnostics and counts zero.
test('a clean compilation counts zero and is no execution failure', () => {
  const diagnostics = parseDiagnostics('', dir, root);
  assert.equal(compilationFailure(result({ status: 0 }), diagnostics), null);
  assert.equal(diagnostics.inPackage.length, 0);
});

// The reviewer's control case: a run whose only errors sit in a sibling package exits nonzero
// yet completed the compilation; the local count is zero and may pass a zero budget.
test('foreign-only errors complete the compilation and count zero locally', () => {
  const output =
    "../worker-protocol-extra/other.ts(1,1): error TS2304: Cannot find name 'foreignName'.\n";
  const diagnostics = parseDiagnostics(output, dir, root);
  assert.equal(diagnostics.positionedAnywhere, 1);
  assert.equal(diagnostics.inPackage.length, 0);
  assert.equal(compilationFailure(result({ status: 1 }), diagnostics), null);
  const comparison = compareCount(dir, 0, 0, diagnostics.inPackage);
  assert.equal(comparison.failure, null);
});

// The reviewer's probe: object and string baseline values must fail validation, while the
// numeric 25 passes validation and still rejects a count of 26.
test('baseline values must be nonnegative safe integers', () => {
  for (const bad of [{ count: 25 }, 'invalid', -1, 1.5, NaN, 2 ** 60]) {
    const problems = baselineValueProblems({
      kind: 'openkit-test-typecheck-baseline/v1',
      packages: { [dir]: bad },
    });
    assert.equal(problems.length, 1, `value ${JSON.stringify(bad)} must fail`);
    assert.match(problems[0], /nonnegative safe integer/);
  }
  assert.equal(
    baselineValueProblems({ kind: 'openkit-test-typecheck-baseline/v1', packages: { [dir]: 25 } })
      .length,
    0
  );
});

// With a valid baseline of 25 a count of 26 is a rise, and the printed list carries every
// in-package error — including the last, newest one — with file, line, code and message.
test('a rise prints the full in-package error list including the last error', () => {
  const errors = [];
  for (let index = 1; index <= 26; index += 1) {
    errors.push({
      file: 'case.test.ts',
      line: index,
      code: 'TS2304',
      message: `Cannot find name 'name${index}'.`,
    });
  }
  const comparison = compareCount(dir, 26, 25, errors);
  assert.match(comparison.failure, /26 test type errors, above baseline 25/);
  assert.equal(comparison.prints.length, 26);
  assert.equal(comparison.prints[25], `  ${dir}/case.test.ts:26 TS2304 Cannot find name 'name26'.`);
});

// Errors attributed inside the package are counted; errors in other packages are not.
test('attribution counts only files under the package directory', () => {
  const output = [
    "case.test.ts(2,5): error TS2304: Cannot find name 'localName'.",
    "../../apps/nanocore/src/other.ts(1,1): error TS2339: Property 'x' does not exist on type 'y'.",
    '',
  ].join('\n');
  const diagnostics = parseDiagnostics(output, dir, root);
  assert.equal(diagnostics.positionedAnywhere, 2);
  assert.equal(diagnostics.inPackage.length, 1);
  assert.deepEqual(diagnostics.inPackage[0], {
    file: 'case.test.ts',
    line: 2,
    col: 5,
    code: 'TS2304',
    message: "Cannot find name 'localName'.",
  });
});

// A drop below the baseline fails with the shrink-only instruction.
test('a drop fails with the lower-the-baseline instruction', () => {
  const comparison = compareCount(dir, 3, 4, []);
  assert.match(comparison.failure, /lower the baseline in the same change/);
});

/**
 * The reviewer's B1 probe: exercise the public command as a child process in a temporary
 * tree with a small compiler stand-in, so the wiring through main() and process.exitCode
 * is covered. The stand-in reads STANDIN_MODE from the environment, which the checker
 * passes through to its compiler child.
 */
function writeCliTree(mode) {
  const tree = mkdtempSync(join(tmpdir(), 'check-test-types-cli-'));
  mkdirSync(join(tree, 'scripts'), { recursive: true });
  cpSync(
    join(root, 'scripts', 'check-test-types.mjs'),
    join(tree, 'scripts', 'check-test-types.mjs')
  );
  writeFileSync(
    join(tree, 'scripts', 'test-typecheck-baseline.json'),
    `${JSON.stringify({ kind: 'openkit-test-typecheck-baseline/v1', packages: { 'packages/probe': mode === 'errors' || mode === 'ts18002' ? 1 : 0 } }, null, 2)}\n`
  );
  mkdirSync(join(tree, 'packages', 'probe'), { recursive: true });
  writeFileSync(
    join(tree, 'packages', 'probe', 'tsconfig.test.json'),
    '{\n  "files": ["case.test.ts"]\n}\n'
  );
  mkdirSync(join(tree, 'node_modules', '.bin'), { recursive: true });
  const standin = `#!/usr/bin/env node
const mode = process.env.STANDIN_MODE ?? 'clean';
if (mode === 'clean') process.exit(0);
if (mode === 'signal') process.kill(process.pid, 'SIGTERM');
if (mode === 'ts18003') {
  console.log("error TS18003: No inputs were found in config file 'tsconfig.test.json'.");
  process.exit(2);
}
if (mode === 'ts18002') {
  console.log("tsconfig.test.json(1,10): error TS18002: The 'files' list in config file 'tsconfig.test.json' is empty.");
  process.exit(2);
}
if (mode === 'errors') {
  console.log("case.test.ts(1,6): error TS2304: Cannot find name 'localMissing'.");
  process.exit(1);
}
process.exit(0);
`;
  writeFileSync(join(tree, 'node_modules', '.bin', 'tsc'), standin);
  chmodSync(join(tree, 'node_modules', '.bin', 'tsc'), 0o755);
  return tree;
}

function runCli(tree, mode) {
  return spawnSync(
    process.execPath,
    [join(tree, 'scripts', 'check-test-types.mjs'), '--only', 'probe'],
    {
      cwd: tree,
      encoding: 'utf8',
      env: { ...process.env, STANDIN_MODE: mode },
    }
  );
}

function runCliCase(t, mode) {
  const tree = writeCliTree(mode);
  t.after(() => rmSync(tree, { recursive: true, force: true }));
  return runCli(tree, mode);
}

test('the CLI exits 0 when a clean compilation matches the budget', (t) => {
  const run = runCliCase(t, 'clean');
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  assert.match(run.stderr, /at baseline 0/);
});

test('the CLI exits 0 when ordinary compilation errors match the budget exactly', (t) => {
  const run = runCliCase(t, 'errors');
  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  assert.match(run.stderr, /at baseline 1/);
});

test('the CLI fails the empty-input TS18003 instead of passing at zero', (t) => {
  const run = runCliCase(t, 'ts18003');
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /TS18003/);
});

test('the CLI fails the TS18002 files-empty configuration error', (t) => {
  const run = runCliCase(t, 'ts18002');
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /configuration error|exited 2/);
});

test('the CLI fails a signal-terminated compiler', (t) => {
  const run = runCliCase(t, 'signal');
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /SIGTERM/);
});

// The delta reviewer's probe: two distinct diagnostics at the same file, line, column and
// code are two errors, not one. TypeScript emits such pairs (two TS2320 interface-conflict
// errors share one position; only continuation lines differ). A key-based merge undercounts.
test('parseDiagnostics keeps same-position distinct diagnostics as separate errors', () => {
  const output =
    "src/probe.test.ts(3,11): error TS2320: Interface 'C' cannot simultaneously extend types 'A' and 'B'.\n" +
    "src/probe.test.ts(3,11): error TS2320: Interface 'C' cannot simultaneously extend types 'A' and 'B'.\n";
  const diagnostics = parseDiagnostics(output, dir, root);
  assert.equal(diagnostics.inPackage.length, 2);
});
