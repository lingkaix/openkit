#!/usr/bin/env node
/**
 * Runs every repository check in `pnpm check:repo` whose prerequisite inputs exist.
 *
 * Checks run sequentially in declared order so shared machines are not overloaded and total
 * wall-clock time matches the prior `&&` chain on a clean tree. Independent checks continue after
 * an earlier failure; checks whose declared prerequisite failed are marked `NOT RUN` and never
 * counted as passed. The final line is always `check:repo exit=N`, matching the exit code.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { shardPlan } from './ci-l0-l2.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Ordered repository checks and their build prerequisites.
 *
 * @type {readonly { readonly name: string, readonly command: readonly string[], readonly deps: readonly string[] }[]}
 */
export const REPO_CHECKS = Object.freeze([
  {
    name: 'validate-story-schema',
    command: ['node', 'scripts/validate-story-schema.mjs'],
    deps: [],
  },
  { name: 'validate-doc-model', command: ['node', 'scripts/validate-doc-model.mjs'], deps: [] },
  {
    name: 'generate-doc-index',
    command: ['node', 'scripts/generate-doc-index.mjs', '--check'],
    deps: [],
  },
  {
    name: 'generate-truth-index',
    command: ['node', 'scripts/generate-truth-index.mjs', '--check'],
    deps: [],
  },
  {
    name: 'check-named-core-tests',
    command: ['node', 'scripts/check-named-core-tests.mjs'],
    deps: [],
  },
  {
    name: 'validate-agent-interface-reachability',
    command: ['node', 'scripts/validate-agent-interface-reachability.mjs'],
    deps: [],
  },
  {
    name: 'validate-agent-session-terminology',
    command: ['node', 'scripts/validate-agent-session-terminology.mjs'],
    deps: [],
  },
  {
    name: 'validate-locale-ordering',
    command: ['node', 'scripts/validate-locale-ordering.mjs'],
    deps: [],
  },
  {
    name: 'validate-openapi-codegen-imports',
    command: ['node', 'scripts/validate-openapi-codegen-imports.mjs'],
    deps: [],
  },
  {
    name: 'check-replaced-error-cause',
    command: ['node', 'scripts/check-replaced-error-cause.mjs'],
    deps: [],
  },
  {
    name: 'check-package-boundaries',
    command: ['node', 'scripts/check-package-boundaries.mjs'],
    deps: [],
  },
  { name: 'check-structure', command: ['node', 'scripts/check-structure.mjs'], deps: [] },
  { name: 'check-storage-path', command: ['node', 'scripts/check-storage-path.mjs'], deps: [] },
  {
    name: 'check-workspace-config-files',
    command: ['node', 'scripts/check-workspace-config-files.mjs'],
    deps: [],
  },
  {
    name: 'check-migration-journals',
    command: ['node', 'scripts/check-migration-journals.mjs'],
    deps: [],
  },
  {
    name: 'build-nanocore-deps',
    command: [
      'turbo',
      'run',
      'build',
      '--filter=@openkit/nanocore^...',
      '--filter=@openkit/worker-shim^...',
    ],
    deps: [],
  },
  {
    name: 'build-nanocore',
    command: ['pnpm', '--filter', '@openkit/nanocore', 'build'],
    deps: ['build-nanocore-deps'],
  },
  {
    name: 'check-generated-files',
    command: ['node', 'scripts/check-generated-files.mjs'],
    deps: ['build-nanocore-deps', 'build-nanocore'],
  },
  {
    name: 'check-test-types',
    command: ['node', 'scripts/check-test-types.mjs'],
    deps: ['build-nanocore-deps'],
  },
  {
    name: 'validate-test-governance',
    command: ['node', 'scripts/validate-test-governance.mjs'],
    deps: [],
  },
  { name: 'check-workflows', command: ['node', 'scripts/check-workflows.mjs', '--all'], deps: [] },
  {
    name: 'security-supply-chain',
    command: ['node', '--test', 'tests/security-supply-chain.test.mjs'],
    deps: [],
  },
  {
    name: 'lifecycle-contract',
    command: ['node', '--test', 'tests/lifecycle-contract.test.mjs'],
    deps: [],
  },
  { name: 'check-biome', command: ['node', 'scripts/check-biome.mjs', '.'], deps: [] },
  {
    name: 'models-dev-catalog-test',
    command: ['pnpm', '--filter', '@openkit/models-dev-catalog', 'test'],
    deps: [],
  },
  {
    name: 'validate-operation-stability',
    command: ['node', 'scripts/validate-operation-stability.mjs'],
    deps: ['build-nanocore-deps'],
  },
  {
    name: 'operation-definitions-test',
    command: [
      'pnpm',
      '--filter',
      '@openkit/app-api-schemas',
      'exec',
      'vitest',
      'run',
      'src/operation-definitions.test.ts',
      '--reporter=tap-flat',
    ],
    deps: ['build-nanocore-deps'],
  },
]);

/** Validates unique check names, non-empty commands, and topological dependency order. */
export function validateCheckGraph(checks) {
  const seen = new Set();
  for (const check of checks) {
    if (!check?.name || typeof check.name !== 'string') throw Error('check:repo: check needs name');
    if (seen.has(check.name)) throw Error(`check:repo: duplicate check ${check.name}`);
    if (!Array.isArray(check.command) || check.command.length === 0)
      throw Error(`check:repo: empty command for ${check.name}`);
    for (const dep of check.deps ?? []) {
      if (!seen.has(dep))
        throw Error(`check:repo: ${check.name} depends on unknown or later check ${dep}`);
    }
    seen.add(check.name);
  }
}

/** Resolves `node` and local workspace binaries without extra package-manager wrappers. */
function resolveExecutable(bin, root) {
  if (bin === 'node') return process.execPath;
  if (bin === 'turbo') {
    const local = join(root, 'node_modules/.bin/turbo');
    if (existsSync(local)) return local;
  }
  return bin;
}

/** Executes one repository check synchronously with inherited stdio. */
function runCommand(command, root) {
  const result = spawnSync(resolveExecutable(command[0], root), command.slice(1), {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.error) return { ok: false, reason: result.error.message };
  if (result.signal) return { ok: false, reason: `signal ${result.signal}` };
  if (result.status !== 0) return { ok: false, reason: `exit ${result.status ?? 1}` };
  return { ok: true, reason: null };
}

/**
 * Runs every check whose declared prerequisites passed; marks blocked dependents `not-run`.
 *
 * @param {{ checks?: typeof REPO_CHECKS, root?: string, execute?: (command: readonly string[], root: string) => { ok: boolean, reason: string | null }, write?: (text: string) => void }} [options]
 */
export function runRepoChecks({
  checks = REPO_CHECKS,
  root = REPO_ROOT,
  execute = runCommand,
  write = (text) => process.stdout.write(text),
} = {}) {
  validateCheckGraph(checks);
  const outcomes = new Map();
  const results = [];
  const total = checks.length;
  for (let index = 0; index < total; index++) {
    const check = checks[index];
    const blockedBy = (check.deps ?? []).filter((dep) => outcomes.get(dep) !== 'passed');
    if (blockedBy.length > 0) {
      outcomes.set(check.name, 'not-run');
      results.push({ name: check.name, status: 'not-run', blockedBy, reason: null });
      write(
        `==> check:repo [${index + 1}/${total}] ${check.name}: NOT RUN (blocked by ${blockedBy.join(', ')})\n`
      );
      continue;
    }
    write(`==> check:repo [${index + 1}/${total}] ${check.name}\n`);
    const outcome = execute(check.command, root);
    if (outcome.ok) {
      outcomes.set(check.name, 'passed');
      results.push({ name: check.name, status: 'passed', blockedBy: [], reason: null });
    } else {
      outcomes.set(check.name, 'failed');
      results.push({
        name: check.name,
        status: 'failed',
        blockedBy: [],
        reason: outcome.reason ?? 'exit 1',
      });
    }
  }
  const passed = results.filter((entry) => entry.status === 'passed');
  const failed = results.filter((entry) => entry.status === 'failed');
  const notRun = results.filter((entry) => entry.status === 'not-run');
  const exitCode = failed.length === 0 && notRun.length === 0 ? 0 : 1;
  return { results, passed, failed, notRun, exitCode };
}

/** Formats per-check status lines, the failed-check list, and the trailing `check:repo exit=N`. */
export function formatCheckRepoSummary({ results, passed, failed, notRun, exitCode }) {
  const lines = ['check:repo results:'];
  for (const entry of results) {
    if (entry.status === 'passed') lines.push(`  PASS     ${entry.name}`);
    else if (entry.status === 'failed') lines.push(`  FAIL     ${entry.name} (${entry.reason})`);
    else lines.push(`  NOT RUN  ${entry.name} (blocked by ${entry.blockedBy.join(', ')})`);
  }
  lines.push(
    `check:repo summary: ${passed.length} passed, ${failed.length} failed, ${notRun.length} not run`
  );
  lines.push(
    `check:repo failed: ${failed.length > 0 ? failed.map((entry) => entry.name).join(', ') : 'none'}`
  );
  if (notRun.length > 0)
    lines.push(`check:repo not run: ${notRun.map((entry) => entry.name).join(', ')}`);
  lines.push(`check:repo exit=${exitCode}`);
  return `${lines.join('\n')}\n`;
}

/** No module may restore the source traversal or the separate schema build (allowed modules []). */
function checkStaticPlan() {
  const retired = [];
  const lifecycle = readFileSync(join(REPO_ROOT, 'scripts/check-lifecycle-contract.mjs'), 'utf8');
  if (lifecycle.includes('measureLifecycleSource')) retired.push('measureLifecycleSource');
  if (REPO_CHECKS.some(({ name }) => name === 'build-operation-schemas'))
    retired.push('build-operation-schemas');

  // Only package.json may offer these standalone commands. Both composites already run check:repo.
  const { scripts } = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  const tasks = shardPlan(REPO_ROOT)
    .filter(({ kind }) => kind === 'static')
    .flatMap(({ tasks }) => tasks);
  for (const task of ['check:lifecycle-contract', 'lint']) {
    if (tasks.includes(task)) retired.push(`static: ${task}`);
    if (
      scripts['verify:l0-l2']
        .split(/\s*&&\s*/u)
        .some((cmd) => cmd === `pnpm ${task}` || cmd === `pnpm run ${task}`)
    )
      retired.push(`verify:l0-l2: ${task}`);
  }
  if (retired.length) throw Error(`check:repo: remove duplicate checks: ${retired.join(', ')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    checkStaticPlan();
    const summary = runRepoChecks();
    process.stdout.write(formatCheckRepoSummary(summary));
    process.exitCode = summary.exitCode;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.stdout.write('check:repo exit=1\n');
    process.exitCode = 1;
  }
}
