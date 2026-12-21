#!/usr/bin/env node
/**
 * check-test-types.mjs — type-check test files per package against a shrink-only error budget.
 *
 * Why: test files have never been type-checked (scaffold inheritance, no decision). Dead code,
 * unbound names, wrong argument counts and impossible comparisons pass silently; the DEAD-CHAINS-1221
 * unit removed references to a production-deleted function that survived for weeks because nothing
 * type-checked the test surface. Decision: docs/decisions/20261221-test_file_typecheck.md.
 *
 * Rule: per package, the number of type errors in files under the package directory must equal the
 * baseline count exactly. Above fails and prints the errors; below fails with "lower the baseline
 * in the same change" — the ratchet only shrinks. A count is only compared when the compilation
 * completed: a signal, an exit other than 0 or 1, a configuration error (positioned in a
 * tsconfig file or unpositioned, such as the empty-input TS18003), or an exit 1 without any
 * positioned diagnostic is an execution failure, not a zero.
 *
 * Memory: apps/nanocore's single test compile peaks at 11.4-12.1 GB per process (os.wait4
 * ru_maxrss, the /usr/bin/time -v figure) because every test file pulls the production surface
 * into memory — inside the 12.8 GB budget (80 percent of the 16 GB CI runner). Sharding the
 * compile was built and reverted in review: shards lose global type augmentations declared in
 * sibling test files (a file move can introduce a spurious error) and no union rule preserves
 * the raw diagnostic count exactly. See docs/decisions/20261221-test_file_typecheck.md.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const baselinePath = join(repoRoot, 'scripts', 'test-typecheck-baseline.json');

function findPackages() {
  const found = [];
  for (const area of ['apps', 'packages']) {
    const areaPath = join(repoRoot, area);
    if (!existsSync(areaPath)) continue;
    for (const entry of readdirSync(areaPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = join(area, entry.name);
      if (existsSync(join(repoRoot, dir, 'tsconfig.test.json'))) found.push(dir);
    }
  }
  return found.sort();
}

const positionedPattern = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;
const unpositionedPattern = /^error (TS\d+): (.*)$/;

/**
 * Split compiler output into positioned diagnostics (file(line,col), with the in-package
 * subset resolved against the package directory), unpositioned global errors (TS18003
 * empty input, configuration and fatal errors) and errors positioned in tsconfig files.
 * Unpositioned and tsconfig-file errors never count; their presence means the compilation
 * did not check the source surface normally.
 */
export function parseDiagnostics(output, packageDir, root = repoRoot) {
  const packageAbsolute = join(root, packageDir);
  const prefix = packageAbsolute + sep;
  const inPackage = [];
  let positionedAnywhere = 0;
  const unpositioned = [];
  const configErrors = [];
  for (const line of output.split('\n')) {
    const positioned = line.match(positionedPattern);
    if (positioned) {
      positionedAnywhere += 1;
      let file = positioned[1];
      if (!file.startsWith(sep) && !/^[A-Za-z]:/.test(file)) file = resolve(packageAbsolute, file);
      if (/^tsconfig[^/]*\.json$/.test(file.split(sep).pop())) {
        configErrors.push({
          file,
          line: Number(positioned[2]),
          code: positioned[4],
          message: positioned[5],
        });
      } else if (file.startsWith(prefix)) {
        inPackage.push({
          file: file.slice(prefix.length),
          line: Number(positioned[2]),
          col: Number(positioned[3]),
          code: positioned[4],
          message: positioned[5],
        });
      }
      continue;
    }
    const global = line.trim().match(unpositionedPattern);
    if (global) unpositioned.push({ code: global[1], message: global[2] });
  }
  return { inPackage, positionedAnywhere, unpositioned, configErrors };
}

/**
 * Decide whether a spawn result is a completed compilation or an execution failure.
 * Returns a failure description or null. A completed run may exit nonzero: ordinary
 * errors are positioned diagnostics, and a run whose only errors sit in another package
 * counts zero locally. What may never pass as zero: signal termination, a fatal or
 * configuration error (always unpositioned), or a nonzero exit with no positioned
 * diagnostic at all.
 */
export function compilationFailure(result, diagnostics) {
  if (result.error) return `tsc failed to start: ${result.error.message}`;
  if (result.signal) return `tsc terminated by signal ${result.signal}; no count is compared`;
  if (diagnostics.unpositioned.length > 0) {
    const first = diagnostics.unpositioned[0];
    return `tsc did not complete a compilation: ${first.code} ${first.message}`;
  }
  if (diagnostics.configErrors.length > 0) {
    const first = diagnostics.configErrors[0];
    return `tsc reports a configuration error, not a source count: ${first.code} ${first.message}`;
  }
  if (result.status !== 0 && result.status !== 1) {
    return `tsc exited ${result.status}; only exits 0 and 1 are completed compilations`;
  }
  if (result.status === 1 && diagnostics.positionedAnywhere === 0) {
    return 'tsc exited 1 without any diagnostic; no count is compared';
  }
  return null;
}

/** Every baseline value must be a nonnegative safe integer before any comparison. */
export function baselineValueProblems(baseline) {
  const problems = [];
  for (const [key, value] of Object.entries(baseline.packages ?? {})) {
    if (!Number.isSafeInteger(value) || value < 0) {
      problems.push(
        `baseline entry ${key} is not a nonnegative safe integer: ${JSON.stringify(value)}`
      );
    }
  }
  return problems;
}

/** The comparison result for one package: a failure line plus the lines to print. */
export function compareCount(dir, count, expected, errors) {
  if (expected === undefined) {
    return {
      failure: `${dir}: no baseline entry; add one with the current count ${count}`,
      prints: errors.map(
        (error) => `  ${dir}/${error.file}:${error.line} ${error.code} ${error.message}`
      ),
    };
  }
  if (count > expected) {
    return {
      failure: `${dir}: ${count} test type errors, above baseline ${expected}`,
      prints: errors.map(
        (error) => `  ${dir}/${error.file}:${error.line} ${error.code} ${error.message}`
      ),
    };
  }
  if (count < expected) {
    return {
      failure: `${dir}: ${count} test type errors, below baseline ${expected}; lower the baseline in the same change`,
      prints: [],
    };
  }
  return { failure: null, prints: [] };
}

function main() {
  const args = process.argv.slice(2);
  const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;
  if (!existsSync(baselinePath)) {
    console.error(`test-types: missing baseline ${baselinePath}`);
    return 2;
  }
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  if (baseline.kind !== 'openkit-test-typecheck-baseline/v1') {
    console.error('test-types: baseline kind is not openkit-test-typecheck-baseline/v1');
    return 2;
  }
  const valueProblems = baselineValueProblems(baseline);
  if (valueProblems.length > 0) {
    for (const problem of valueProblems) console.error(`test-types: ${problem}`);
    return 2;
  }
  const tscBin = join(repoRoot, 'node_modules', '.bin', 'tsc');
  if (!existsSync(tscBin)) {
    console.error('test-types: node_modules/.bin/tsc not found; run pnpm install first');
    return 2;
  }
  let packages = findPackages();
  if (only) packages = packages.filter((dir) => dir === only || dir.endsWith(`/${only}`));
  if (packages.length === 0) {
    console.error('test-types: no package with a tsconfig.test.json found');
    return 2;
  }

  const failures = [];
  let total = 0;
  let checked = 0;
  for (const dir of packages) {
    const result = spawnSync(tscBin, ['-p', 'tsconfig.test.json', '--noEmit'], {
      cwd: join(repoRoot, dir),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env },
    });
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    const diagnostics = parseDiagnostics(output, dir);
    const executionFailure = compilationFailure(result, diagnostics);
    if (executionFailure) {
      failures.push(`${dir}: ${executionFailure}`);
      continue;
    }
    const errors = diagnostics.inPackage;
    const count = errors.length;
    total += count;
    checked += 1;
    const comparison = compareCount(dir, count, baseline.packages?.[dir], errors);
    for (const line of comparison.prints) console.error(line);
    if (comparison.failure) {
      failures.push(comparison.failure);
    } else {
      console.error(`test-types: ${dir} at baseline ${baseline.packages[dir]}`);
    }
    if (/Cannot find module '@openkit\//.test(output) && count > 0) {
      console.error(
        `test-types: hint: ${dir} reports unresolved @openkit modules; workspace package builds (dist) may be missing — run: pnpm exec turbo run build`
      );
    }
  }
  for (const key of Object.keys(baseline.packages ?? {})) {
    if (!packages.includes(key) && (!only || key.endsWith(`/${only}`) || key === only)) {
      failures.push(
        `test-types: baseline entry ${key} has no tsconfig.test.json; remove the stale entry`
      );
    }
  }
  if (failures.length > 0) {
    for (const failure of failures) console.error(`test-types: ${failure}`);
    return 1;
  }
  console.error(`test-types: ${checked} packages at baseline, ${total} errors total`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
