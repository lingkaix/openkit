#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { analyzeStructure, SIGNALS } from './check-structure.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const baselineRelativePath = 'docs/core/convergence-baseline.json';
const retiredDuplicateCheckers = new Set(['object-model', 'module-deps']);

const checkers = [
  {
    id: 'truth-index',
    script: 'scripts/check-truth-index.mjs',
    countKeys: ['duplicates', 'stale', 'orphans', 'conceptsWithoutTest'],
  },
  {
    id: 'test-governance',
    script: 'scripts/validate-test-governance.mjs',
    countKeys: ['nanoCoreRawSqlWrites'],
  },
];

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.ok) {
    for (const error of args.errors) console.error(`convergence ratchet: ${error}`);
    return 2;
  }

  const baselinePath = join(args.root, baselineRelativePath);
  const baseline = readBaseline(baselinePath);
  if (baseline.errors.length > 0) {
    for (const error of baseline.errors) console.error(`convergence ratchet: ${error}`);
    return 1;
  }

  let predecessor = null;
  if (args.predecessor) {
    predecessor = readBaseline(args.predecessor, args.predecessor, 'predecessor');
    if (predecessor.errors.length > 0) {
      for (const error of predecessor.errors) console.error(`convergence ratchet: ${error}`);
      return 1;
    }
  }

  const failures = [];
  if (predecessor) {
    failures.push(...predecessorIncreases(baseline.value, predecessor.value));
  }
  let checked = 0;
  let equalCount = 0;
  for (const checker of checkers) {
    const scriptPath = join(args.root, checker.script);
    if (!existsSync(scriptPath)) {
      failures.push(`missing checker ${checker.script}`);
      continue;
    }

    checked += 1;
    const result = runChecker(checker, scriptPath, args.root);
    if (result.errors.length > 0) {
      failures.push(...result.errors);
      continue;
    }
    const expected = baseline.value.checkers[checker.id].counts;
    for (const key of checker.countKeys) {
      const actual = result.counts[key];
      const baselineValue = expected[key];
      if (actual > baselineValue) {
        failures.push(`${checker.id}.${key} is ${actual}, above baseline ${baselineValue}`);
      } else if (actual < baselineValue) {
        failures.push(
          `${checker.id}.${key} is ${actual}, below baseline ${baselineValue}; lower the baseline in the same change`
        );
      } else {
        equalCount += 1;
      }
    }
  }

  if (failures.length > 0) {
    for (const failure of failures) console.error(`convergence ratchet: ${failure}`);
    return 1;
  }

  console.log(
    `convergence ratchet: ${equalCount} counts equal baseline across ${checked} checkers`
  );
  const signals = structureSignalCounts(args.root);
  console.log(
    `convergence trend: D4 cognitiveComplexity=${signals.D4} D5 cohesionComponents=${signals.D5} D6 listThenSearch=${signals.D6} D7 passThrough=${signals.D7} (non-blocking)`
  );
  return 0;
}

function structureSignalCounts(root) {
  const { findings } = analyzeStructure(root);
  return Object.fromEntries(
    SIGNALS.map((detector) => [detector, Object.keys(findings[detector]).length])
  );
}

function parseArgs(argv) {
  const args = { ok: true, errors: [], root: repoRoot, predecessor: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') {
      const value = argv[index + 1];
      index += 1;
      if (typeof value !== 'string' || value.length === 0) args.errors.push('--root needs a value');
      else args.root = resolve(value);
    } else if (arg === '--predecessor') {
      const value = argv[index + 1];
      index += 1;
      if (typeof value !== 'string' || value.length === 0)
        args.errors.push('--predecessor needs a value');
      else args.predecessor = resolve(value);
    } else {
      args.errors.push(`unknown option ${arg}`);
    }
  }
  if (args.errors.length > 0) args.ok = false;
  return args;
}

function readBaseline(baselinePath, label = baselineRelativePath, mode = 'candidate') {
  let value;
  try {
    value = JSON.parse(readFileSync(baselinePath, 'utf8'));
  } catch (error) {
    return { errors: [`cannot read or parse ${label}: ${error.message}`] };
  }
  return { value, errors: validateBaseline(value, mode) };
}

/**
 * A count key the candidate has and the predecessor lacks is a first introduction.
 * The predecessor stays valid without it, and that allowance must equal the measured
 * count. A key the predecessor has must remain on the candidate and must not rise.
 */
function predecessorIncreases(candidate, predecessor) {
  const failures = [];
  for (const checker of checkers) {
    const predecessorEntry = predecessor.checkers[checker.id];
    if (!predecessorEntry) continue;
    const candidateCounts = candidate.checkers[checker.id]?.counts ?? {};
    const predecessorCounts = predecessorEntry.counts;
    for (const key of checker.countKeys) {
      if (!Object.hasOwn(predecessorCounts, key)) continue;
      if (!Object.hasOwn(candidateCounts, key)) {
        failures.push(
          `${checker.id}.${key} is present in the predecessor and missing from the candidate`
        );
        continue;
      }
      if (candidateCounts[key] > predecessorCounts[key]) {
        failures.push(
          `${checker.id}.${key} baseline ${candidateCounts[key]} is above predecessor ${predecessorCounts[key]}`
        );
      }
    }
  }
  return failures;
}

function validateBaseline(value, mode = 'candidate') {
  const errors = [];
  if (!isPlainObject(value)) return ['baseline must be an object'];
  rejectUnknownKeys(value, new Set(['schemaVersion', 'kind', 'checkers']), 'baseline', errors);
  if (value.schemaVersion !== 1) errors.push('baseline.schemaVersion must be 1');
  if (value.kind !== 'openkit-convergence-ratchet-baseline/v1') {
    errors.push('baseline.kind must be openkit-convergence-ratchet-baseline/v1');
  }
  if (!isPlainObject(value.checkers)) {
    errors.push('baseline.checkers must be an object');
    return errors;
  }

  const expectedIds = new Set(checkers.map((checker) => checker.id));
  for (const checker of checkers) {
    if (!Object.hasOwn(value.checkers, checker.id) && mode === 'candidate') {
      errors.push(`baseline.checkers.${checker.id} is missing`);
    }
  }
  for (const id of Object.keys(value.checkers)) {
    const retiredPredecessorCopy = mode === 'predecessor' && retiredDuplicateCheckers.has(id);
    if (!expectedIds.has(id) && !retiredPredecessorCopy) {
      errors.push(`baseline.checkers.${id} is not a known checker`);
    }
  }

  for (const checker of checkers) {
    if (!Object.hasOwn(value.checkers, checker.id)) continue;
    const entry = value.checkers[checker.id];
    const label = `baseline.checkers.${checker.id}`;
    if (!isPlainObject(entry)) {
      errors.push(`${label} must be an object`);
      continue;
    }
    rejectUnknownKeys(entry, new Set(['checkerCommit', 'counts']), label, errors);
    if (!/^[0-9a-f]{40}$/u.test(entry.checkerCommit ?? '')) {
      errors.push(`${label}.checkerCommit must be a full lowercase commit id`);
    }
    if (!isPlainObject(entry.counts)) {
      errors.push(`${label}.counts must be an object`);
      continue;
    }
    for (const key of checker.countKeys) {
      if (!Object.hasOwn(entry.counts, key)) {
        if (mode === 'candidate') errors.push(`${label}.counts.${key} is missing`);
      } else if (!isNonNegativeInteger(entry.counts[key])) {
        errors.push(`${label}.counts.${key} must be a nonnegative integer`);
      }
    }
    for (const key of Object.keys(entry.counts)) {
      if (!checker.countKeys.includes(key))
        errors.push(`${label}.counts.${key} is not owned by this checker`);
    }
  }
  return errors;
}

function runChecker(checker, scriptPath, root) {
  const errors = [];
  const result = spawnSync(process.execPath, [scriptPath], {
    cwd: root,
    encoding: 'utf8',
  });
  if (result.error) {
    errors.push(`${checker.id}: ${checker.script} could not run: ${result.error.message}`);
    return { errors };
  }
  if (result.signal) {
    errors.push(`${checker.id}: ${checker.script} ended by signal ${result.signal}`);
    return { errors };
  }
  if (result.status !== 0) {
    const detail = firstLine(result.stderr);
    errors.push(
      `${checker.id}: ${checker.script} exited ${result.status}${detail ? `: ${detail}` : ''}`
    );
    return { errors };
  }

  let counts;
  try {
    counts = JSON.parse(result.stdout.trim());
  } catch (error) {
    errors.push(`${checker.id}: ${checker.script} did not print one JSON object: ${error.message}`);
    return { errors };
  }
  if (!isPlainObject(counts)) {
    errors.push(`${checker.id}: ${checker.script} did not print one JSON object`);
    return { errors };
  }

  for (const key of checker.countKeys) {
    if (!Object.hasOwn(counts, key)) errors.push(`${checker.id}: count ${key} is missing`);
    else if (!isNonNegativeInteger(counts[key])) {
      errors.push(`${checker.id}: count ${key} must be a nonnegative integer`);
    }
  }
  for (const key of Object.keys(counts)) {
    if (!checker.countKeys.includes(key))
      errors.push(`${checker.id}: count ${key} is not in the baseline contract`);
  }
  return { counts, errors };
}

function rejectUnknownKeys(value, allowed, label, errors) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) errors.push(`${label}.${key} is not in the schema`);
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function firstLine(value) {
  return value.trim().split(/\r?\n/u, 1)[0] ?? '';
}

process.exitCode = main();
