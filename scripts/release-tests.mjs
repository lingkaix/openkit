#!/usr/bin/env node
/** Execute deterministic suites once; inventory-only proves collection equivalence before recipe admission. */
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { nanoCoreLatencyFiles } from './ci-vitest-sequencer.mjs';

/** Reuse the existing skip guard while streaming deciding test output to CI. */
function guardedExecution({ cwd, command, env, coverage }) {
  // The summary of an earlier run must not count for this one.
  if (coverage) rmSync(coverage.summary, { force: true });
  const guard = new URL('./validate-test-governance.mjs', import.meta.url);
  const result = spawnSync(process.execPath, [guard.pathname, '--run', '--', ...command], {
    cwd,
    env,
    stdio: 'inherit',
  });
  if (result.error || result.signal || result.status !== 0)
    return [
      `Guarded test execution failed: ${result.error?.message ?? result.signal ?? result.status}`,
    ];
  if (!coverage) return [];
  const script = fileURLToPath(new URL('./coverage-numbers.mjs', import.meta.url));
  const { name, summary, table, processes } = coverage;
  const numbers = spawnSync(
    process.execPath,
    [script, cwd, name, summary, table ?? '', ...processes.filter(existsSync)],
    { stdio: 'inherit' }
  );
  return numbers.status === 0 ? [] : ['The run gave no coverage numbers'];
}

const runErrors = `--reporter=${fileURLToPath(new URL('./vitest-run-errors.mjs', import.meta.url))}`;

// A missed threshold is reported and fails nothing. The values stay in the packages.
const thresholdsReportOnly = [
  '--coverage.thresholds.lines=0',
  '--coverage.thresholds.functions=0',
  '--coverage.thresholds.branches=0',
  '--coverage.thresholds.statements=0',
  '--coverage.thresholds.100=false',
];
const wholeCoverage = [
  ...thresholdsReportOnly,
  '--coverage.reporter=text',
  '--coverage.reporter=json-summary',
];

/** What a package that also counts started processes says about them. Other packages write no such file. */
const processCounts = (owner) => join(owner.cwd, 'coverage/processes.json');

/** Where the coverage of a whole package is, and where its table for the job summary goes. */
const coverageNumbers = (owner, reportFile, processes = [processCounts(owner)]) => ({
  name: owner.name,
  summary: join(owner.cwd, 'coverage/coverage-summary.json'),
  table: reportFile && `${reportFile}.coverage.md`,
  processes,
});

/** Discover package tests; deduplicate only a declared unit/coverage pair. */
export function testOwners(root) {
  return ['apps', 'packages'].flatMap((group) =>
    readdirSync(join(root, group), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => {
        let pkg;
        try {
          pkg = JSON.parse(readFileSync(join(root, group, entry.name, 'package.json'), 'utf8'));
        } catch (error) {
          if (error.code === 'ENOENT') return [];
          throw error;
        }
        if (!pkg.scripts?.test) return [];
        const unit = pkg.scripts.test,
          coverage = pkg.scripts['test:coverage'];
        if (coverage || unit.startsWith('vitest ')) {
          if (
            unit !== 'vitest run --reporter=tap-flat' ||
            (coverage !== undefined && coverage !== 'vitest run --coverage')
          )
            throw Error(`Test Strategy: unproved overlapping commands for ${pkg.name}`);
        }
        return [{ name: pkg.name, cwd: join(root, group, entry.name), vitest: Boolean(coverage) }];
      })
  );
}
function normalizedCases(list) {
  if (
    !Array.isArray(list) ||
    !list.length ||
    list.some((v) => typeof v.name !== 'string' || typeof v.file !== 'string')
  )
    throw Error('Test Strategy: missing collected inventory');
  return list.map(({ name, file }) => JSON.stringify([file, name])).sort();
}

/** Compare complete collected case names and file identities, preserving duplicate cardinality. */
export function compareInventory(unit, covered) {
  const a = normalizedCases(unit),
    b = normalizedCases(covered);
  if (JSON.stringify(a) !== JSON.stringify(b))
    throw Error('Test Strategy: coverage collected a different test inventory');
  return a.length;
}

/** Keep the ordinary skip guard and check every required result, even when Vitest matches fewer files. */
export function runLatencyTests(root = process.cwd(), files = nanoCoreLatencyFiles) {
  if (files.length === 0) throw Error('NanoCore latency: the job selected no case.');
  const cwd = join(root, 'apps/nanocore');
  const directory = join(root, 'temp/ci-latency');
  mkdirSync(directory, { recursive: true });
  const reportFile = join(directory, 'execution.report');
  const errors = guardedExecution({
    cwd,
    env: { ...process.env, VITEST_MAX_WORKERS: '1' },
    command: [
      process.execPath,
      join(cwd, 'node_modules/vitest/vitest.mjs'),
      'run',
      '--maxWorkers=1',
      '--no-file-parallelism',
      '--retry=0',
      '--no-coverage',
      '--reporter=tap-flat',
      '--reporter=verbose',
      '--reporter=json',
      `--outputFile.json=${reportFile}`,
      ...files,
    ],
  });
  if (errors.length) throw Error(`NanoCore latency: ${errors.join('; ')}`);
  const report = JSON.parse(readFileSync(reportFile, 'utf8'));
  verifyExecutionInventory(
    files.map((file) => ({ file: join(cwd, file) })),
    report
  );
  for (const file of report.testResults) {
    if (file.assertionResults.length !== 1 || file.assertionResults[0].status !== 'passed')
      throw Error(`NanoCore latency: expected one passing measurement in ${file.name}`);
  }
}

/**
 * Either prove inventory admission or execute the admitted coverage recipe with the existing skip guard.
 * Without `measuresCoverage` the same cases run under the same guards and no coverage is collected.
 */
export function coveredSuite(
  owner,
  {
    inventoryOnly = false,
    workers = 2,
    reportFile,
    partition,
    blobFile,
    measuresCoverage = true,
    spawn = spawnSync,
    run = guardedExecution,
  } = {}
) {
  const cli = join(owner.cwd, 'node_modules/vitest/vitest.mjs');
  // Vitest's environment overrides CLI worker limits; keep NanoCore's actual child cap exact.
  const nanoCore = owner.name === '@openkit/nanocore';
  if (!Number.isSafeInteger(workers) || workers < 1 || workers > 4 || (!nanoCore && workers !== 2))
    throw Error('Test Strategy: invalid NanoCore workers');
  const env = nanoCore ? { ...process.env, VITEST_MAX_WORKERS: String(workers) } : undefined;
  if (
    partition &&
    (!Number.isSafeInteger(partition.index) ||
      !Number.isSafeInteger(partition.count) ||
      partition.index < 1 ||
      partition.count < 2 ||
      partition.index > partition.count ||
      (!inventoryOnly && (!reportFile || !blobFile)))
  )
    throw Error('Test Strategy: invalid coverage partition');
  const partitionArgs = partition ? [`--shard=${partition.index}/${partition.count}`] : [];
  if (nanoCore && partition) env.OPENKIT_NANOCORE_COVERAGE_PARTITIONS = '1';
  const collect = (coverage, filesOnly = false) => {
    const r = spawn(
      process.execPath,
      [
        cli,
        'list',
        '--json',
        // Vitest 5 parses statically by default, which ignores --shard and approximates case names.
        '--no-static-parse',
        `--maxWorkers=${nanoCore ? workers : 4}`,
        '--pool=threads',
        // Partition collection only builds a case inventory. Let those files share one module graph;
        // isolated coverage execution still decides the actual inventory and any mismatch fails closed.
        ...(nanoCore && partition ? ['--no-isolate'] : []),
        ...(coverage ? ['--coverage'] : []),
        ...(filesOnly ? ['--filesOnly'] : []),
        ...partitionArgs,
      ],
      { cwd: owner.cwd, env, encoding: 'utf8', timeout: 600000, maxBuffer: 64 * 1024 * 1024 }
    );
    if (r.error || r.signal || r.status !== 0)
      throw Error(
        `Test Strategy: collection failed for ${owner.name}: ${r.error?.message ?? r.signal ?? r.stderr}`
      );
    return JSON.parse(r.stdout);
  };
  // The file-only list ignores --shard. Collect cases for each partition instead.
  const ordinary = partition || inventoryOnly ? collect(false) : undefined;
  const count =
    inventoryOnly || (partition && measuresCoverage)
      ? compareInventory(ordinary, collect(true))
      : partition
        ? normalizedCases(ordinary).length
        : undefined;
  if (!inventoryOnly) {
    const expected = partition
      ? ordinary
      : reportFile
        ? collect(measuresCoverage, true)
        : undefined;
    if (partition) {
      mkdirSync(resolve(blobFile, '..'), { recursive: true });
      writeFileSync(`${reportFile}.inventory`, JSON.stringify({ partition, expected }));
    }
    const coverageFlags = partition
      ? [...thresholdsReportOnly, '--coverage.reporter=json']
      : wholeCoverage;
    rmSync(processCounts(owner), { force: true });
    const errors = run({
      cwd: owner.cwd,
      env,
      ...(partition || !measuresCoverage ? {} : { coverage: coverageNumbers(owner, reportFile) }),
      command: [
        process.execPath,
        cli,
        'run',
        '--retry=0',
        '--fsModuleCache=false',
        '--cache=false',
        ...(nanoCore ? [`--maxWorkers=${workers}`] : []),
        ...(measuresCoverage ? ['--coverage', ...coverageFlags] : []),
        '--reporter=tap-flat',
        runErrors,
        ...(reportFile ? ['--reporter=json', `--outputFile.json=${reportFile}`] : []),
        ...partitionArgs,
        ...(partition ? ['--reporter=blob', `--outputFile.blob=${blobFile}`] : []),
      ],
    });
    if (errors.length) throw Error(`${owner.name}: ${errors.join('; ')}`);
    // The merge of the shards runs in another job and has only these files.
    if (partition && existsSync(processCounts(owner)))
      copyFileSync(processCounts(owner), `${reportFile}.processes`);
    if (reportFile) {
      const report = JSON.parse(readFileSync(reportFile, 'utf8'));
      verifyExecutionInventory(expected, report);
    }
  }
  return {
    name: owner.name,
    cases: count,
    inventory: partition
      ? 'partition cases equal'
      : inventoryOnly
        ? 'equal'
        : reportFile
          ? 'execution files equal'
          : 'not collected',
    execution: inventoryOnly
      ? 'not run'
      : measuresCoverage
        ? 'coverage passed'
        : 'passed, coverage not collected',
  };
}
/** Refuse an incomplete or overlapping partition set before admitting whole-owner coverage. */
export function verifyCoveragePartitions(partitions, expectedFiles, count) {
  if (
    !Array.isArray(partitions) ||
    partitions.length !== count ||
    !Number.isSafeInteger(count) ||
    count < 2
  )
    throw Error('Test Strategy: incomplete coverage partitions');
  const cases = [],
    files = [];
  for (let index = 1; index <= count; index++) {
    const matches = partitions.filter(
      (entry) => entry.partition?.index === index && entry.partition?.count === count
    );
    if (matches.length !== 1) throw Error('Test Strategy: missing or duplicate coverage partition');
    const entry = matches[0];
    normalizedCases(entry.expected);
    verifyExecutionInventory(entry.expected, entry.report);
    for (const file of entry.report.testResults) {
      if (
        file.status !== 'passed' ||
        file.assertionResults.some((result) => result.status !== 'passed')
      )
        throw Error('Test Strategy: non-passing coverage partition case');
      files.push(file.name);
      cases.push(
        ...file.assertionResults.map((a) => ({
          file: file.name,
          name: [...a.ancestorTitles, a.title].join(' > '),
        }))
      );
    }
  }
  if (
    JSON.stringify(files.sort()) !== JSON.stringify(expectedFiles.map((entry) => entry.file).sort())
  )
    throw Error('Test Strategy: coverage partition union differs from complete file inventory');
  return cases;
}

/**
 * Merge actual Vitest blob coverage and report it once beside the unchanged thresholds of the owner.
 * Without `measuresCoverage` the merge still proves that every case ran exactly once and passed.
 */
export function mergeCoveredSuite(
  owner,
  {
    directory,
    reportFile,
    count = 8,
    measuresCoverage = true,
    spawn = spawnSync,
    run = guardedExecution,
  } = {}
) {
  const cli = join(owner.cwd, 'node_modules/vitest/vitest.mjs');
  // Vitest's environment overrides CLI worker limits; keep NanoCore's actual child cap exact.
  const nanoCore = owner.name === '@openkit/nanocore';
  const env = nanoCore
    ? { ...process.env, VITEST_MAX_WORKERS: '2', OPENKIT_NANOCORE_COVERAGE_PARTITIONS: '1' }
    : undefined;
  const collected = spawn(
    process.execPath,
    [
      cli,
      'list',
      '--json',
      '--filesOnly',
      `--maxWorkers=${nanoCore ? 2 : 4}`,
      '--pool=threads',
      ...(measuresCoverage ? ['--coverage'] : []),
    ],
    { cwd: owner.cwd, env, encoding: 'utf8', timeout: 600000, maxBuffer: 64 * 1024 * 1024 }
  );
  if (collected.error || collected.signal || collected.status !== 0)
    throw Error('Test Strategy: complete coverage file collection failed');
  const names = readdirSync(directory).filter((name) =>
    name.endsWith('-execution.report.inventory')
  );
  const partitions = names.map((name) => ({
    ...JSON.parse(readFileSync(join(directory, name), 'utf8')),
    report: JSON.parse(readFileSync(join(directory, name.slice(0, -'.inventory'.length)), 'utf8')),
  }));
  const cases = verifyCoveragePartitions(partitions, JSON.parse(collected.stdout), count);
  const blobs = readdirSync(join(directory, 'blobs'));
  if (
    blobs.length !== count ||
    names.some((name) => !blobs.includes(name.replace('-execution.report.inventory', '.json')))
  )
    throw Error('Test Strategy: missing or extra coverage blob');
  const processes = names
    .map((name) => join(directory, name.replace(/\.inventory$/, '.processes')))
    .filter(existsSync);
  if (processes.length > 0 && processes.length < count)
    throw Error('Test Strategy: a coverage partition does not say which processes it counted');
  const errors = run({
    cwd: owner.cwd,
    env,
    ...(measuresCoverage ? { coverage: coverageNumbers(owner, reportFile, processes) } : {}),
    command: [
      process.execPath,
      cli,
      `--merge-reports=${join(directory, 'blobs')}`,
      // A cache of earlier runs hides what a merge in a new checkout does.
      '--fsModuleCache=false',
      '--cache=false',
      ...(nanoCore ? ['--maxWorkers=2'] : []),
      ...(measuresCoverage ? ['--coverage', ...wholeCoverage] : []),
      '--reporter=tap-flat',
      runErrors,
      '--reporter=json',
      `--outputFile.json=${reportFile}`,
    ],
  });
  if (errors.length) throw Error(`${owner.name}: merged coverage failed: ${errors.join('; ')}`);
  verifyExecutionInventory(cases, JSON.parse(readFileSync(reportFile, 'utf8')));
  return {
    name: owner.name,
    files: new Set(cases.map((entry) => entry.file)).size,
    cases: cases.length,
    execution: measuresCoverage
      ? 'merged coverage reported'
      : 'merged cases passed, coverage not collected',
  };
}

/** Compare collected case and file cardinality with the actual JSON reporter, including duplicate names. */
export function verifyExecutionInventory(expected, report) {
  if (report?.success !== true || !Array.isArray(report.testResults))
    throw Error('Test Strategy: missing successful execution report');
  const files = report.testResults.map((r) => r.name);
  const expectedFiles = [...new Set(expected.map((c) => c.file))].sort();
  if (JSON.stringify([...files].sort()) !== JSON.stringify(expectedFiles))
    throw Error('Test Strategy: a collected file did not execute exactly once');
  if (expected.every((c) => c.name === undefined)) return files.length;
  const executed = report.testResults.flatMap((r) =>
    r.assertionResults.map((a) => ({
      file: r.name,
      name: [...a.ancestorTitles, a.title].join(' > '),
    }))
  );
  return compareInventory(expected, executed);
}
/** Run distinct package tests under the same failure and skip admission as coverage and root suites. */
export function packageSuite(owner, { root = process.cwd(), run = guardedExecution } = {}) {
  const errors = run({ cwd: root, command: ['pnpm', '--filter', owner.name, 'test'] });
  if (errors.length) throw Error(`${owner.name}: ${errors.join('; ')}`);
}
/** Build coverage dependencies and the NanoCore helpers imported by CLI-backed tests before collection. */
export function prepareCoverage(owners, { root = process.cwd(), bundle = false } = {}) {
  const command = (args) => {
    const r = spawnSync(args[0], args.slice(1), { cwd: root, stdio: 'inherit' });
    if (r.error || r.signal || r.status !== 0)
      throw Error(`Test Strategy: failed command ${args.join(' ')}`);
  };
  if (owners.length)
    command([
      'pnpm',
      'exec',
      'turbo',
      'run',
      'build',
      ...owners.map((o) => `--filter=${o.name}${o.name === '@openkit/nanocore' ? '...' : '^...'}`),
      ...(bundle && !owners.some((o) => o.name === '@openkit/nanocore')
        ? ['--filter=@openkit/nanocore...']
        : []),
      // Worker transport tests import real NanoCore helpers that use Policy and Storage.
      ...(owners.some((o) => o.name === '@openkit/worker-shim')
        ? ['--filter=@openkit/policy-kernel', '--filter=@openkit/storage']
        : []),
    ]);
  if (bundle) command([process.execPath, 'scripts/check-generated-files.mjs', '--bundle']);
}
/**
 * Where the root suite takes Node test files, with everything below except in tests/. A file in another place
 * may need Cargo or a container, so check:repo refuses it until somebody chooses its runner.
 */
const nestedNodeTestRoots = ['scripts', 'containers/workers', 'apps/nanocore/e2e'];

/** Derive every root Node test owner from the selected places and the existing full host lane. */
export function rootNodeInventory(root = process.cwd()) {
  // This projection admits the existing main/manual host gate. A changed expression needs a proved contract update.
  const fullHostCondition = `(github.event_name == 'push' && github.ref == 'refs/heads/main') || (github.event_name == 'workflow_dispatch' && contains(fromJSON('["smoke","release-gate","full"]'), inputs.gate))`;
  // Vitest and Playwright own the TypeScript tests, also beside the Node tests of apps/nanocore/e2e.
  const testFile = /\.(?:test|spec)\.[cm]?jsx?$/u;
  const ignored = new Set(['.git', '.turbo', 'coverage', 'dist', 'node_modules', 'temp']);
  const top = join(root, 'tests');
  const candidates = (existsSync(top) ? readdirSync(top, { withFileTypes: true }) : [])
    .filter((entry) => entry.isFile() && testFile.test(entry.name))
    .map((entry) => `tests/${entry.name}`);
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory() && !ignored.has(entry.name)) walk(path);
      else if (testFile.test(entry.name)) {
        if (!entry.isFile()) throw Error('Node test inventory requires regular files');
        candidates.push(relative(root, path).split('\\').join('/'));
      }
    }
  };
  for (const place of nestedNodeTestRoots)
    if (existsSync(join(root, place))) walk(join(root, place));
  // Without the workflow no file has a host job, and a container subject is refused below.
  const workflowPath = join(root, '.github/workflows/ci.yml');
  const workflow = existsSync(workflowPath) ? readFileSync(workflowPath, 'utf8') : '';
  const jobs = [
    ...workflow.matchAll(/^ {2}([a-z0-9-]+):\n(.*?)(?=^ {2}[a-z0-9-]+:\n|(?![\s\S]))/gms),
  ];
  const files = [];
  const host = [];
  for (const file of candidates.sort()) {
    const owners = jobs.flatMap((job) =>
      [
        ...job[2].matchAll(
          /^\s+(?:-\s+)?run: bash scripts\/test-env\.sh host node --test ([^\r\n]+)/gm
        ),
      ].flatMap((match) =>
        match[1]
          .trim()
          .split(/\s+/u)
          .filter((argument) => argument === file)
          .map(() => job)
      )
    );
    const containerSubject = readFileSync(join(root, file), 'utf8')
      .split(/\r?\n/u)
      .includes('// openkit-test-container-subject');
    if (containerSubject || owners.length) {
      // A host subject must have one explicit full-gate invocation. Never run it again inside the root container.
      const condition = owners[0]?.[2].match(/^ {4}if: (.*)$/m)?.[1] ?? '';
      if (!containerSubject || owners.length !== 1 || condition !== fullHostCondition)
        throw Error(`Missing or duplicate full-gate test owner: ${file}`);
      host.push({ file, job: owners[0][1] });
    } else files.push(file);
  }
  if (new Set(files).size !== files.length) throw Error('Duplicate root Node test ownership');
  return { files: files.sort(), host };
}

/**
 * Root Node test files whose cases need the native toolchain, with the reason a local runner
 * prints. The CI root shard runs them after building the native inputs; Cargo never runs on a
 * developer machine, so the local root command excludes them by this declaration. Exclusion
 * here is suite composition owned by the inventory, not an in-test skip: every file stays in
 * the CI inventory exactly once, and a file missing from the inventory fails the local admission.
 */
export const nativeRootFileReasons = new Map([
  ['tests/release-publication-check.test.mjs', 'needs cargo; runs in CI root shard'],
]);

/** Project the root inventory into the local command's files and the declared native exclusions. */
export function localRootFiles(root = process.cwd()) {
  const { files } = rootNodeInventory(root);
  for (const file of nativeRootFileReasons.keys())
    if (!files.includes(file))
      throw Error(`Declared native root file is not in the root inventory: ${file}`);
  return {
    local: files.filter((file) => file.startsWith('tests/') && !nativeRootFileReasons.has(file)),
    excluded: [...nativeRootFileReasons.entries()],
  };
}

/** Run the local root suite: every tests/ inventory file except the declared native ones. */
export function localRootSuite({ root = process.cwd() } = {}) {
  const { local, excluded } = localRootFiles(root);
  for (const [file, reason] of excluded) console.log(`excluded ${file}: ${reason}`);
  const errors = guardedExecution({
    cwd: root,
    command: [process.execPath, '--test', ...local.map((file) => join(root, file))],
  });
  if (errors.length) throw Error(`Root tests: ${errors.join('; ')}`);
  return local;
}

/** The Cargo call that compiles the NanoHost test binary, or names the finished file, in the usual target directory. */
export const nanoHostTestBinary = [
  ...['test', '--locked', '--offline', '--bin', 'nanohost', '--no-run'],
  '--message-format=json-render-diagnostics',
];

/** Prepare P29's real native producer from the same checkout before its offline script fixture runs. */
export function prepareScriptFixtures(files, { root = process.cwd() } = {}) {
  if (!files.includes('scripts/host-worker-update/native-inspection.test.mjs')) return;
  if (process.platform !== 'linux') throw Error('P29 native script fixture requires Linux');
  if (process.env.P29_TEST_PRODUCER_ROOT !== undefined)
    throw Error('P29 same-checkout native producer override is forbidden in the root lane');
  if (!existsSync(join(root, 'apps/nanohost/src/observe/live_inspection.rs')))
    throw Error('P02 live inspection producer must be present before P29 tests');
  const pins = [
    ...readFileSync(join(root, 'apps/nanohost/mise.toml'), 'utf8').matchAll(
      /^rust = "(\d+\.\d+\.\d+)"$/gm
    ),
  ];
  const rust = spawnSync('rustc', ['--version'], { cwd: root, encoding: 'utf8' });
  if (
    pins.length !== 1 ||
    rust.error ||
    rust.signal ||
    rust.status !== 0 ||
    !rust.stdout.startsWith(`rustc ${pins[0][1]} `)
  )
    throw Error('P29 native script fixture requires the pinned Rust compiler');
  const fetched = spawnSync(
    'cargo',
    ['fetch', '--locked', '--manifest-path', join(root, 'apps/nanohost/Cargo.toml')],
    {
      cwd: root,
      stdio: 'inherit',
      timeout: 300000,
    }
  );
  if (fetched.error || fetched.signal || fetched.status !== 0)
    throw Error('P29 native script fixture requires complete locked Cargo inputs');
  // A cold compile takes minutes on a busy machine, so it belongs to no test and has no time limit.
  const compiled = spawnSync('cargo', nanoHostTestBinary, {
    cwd: join(root, 'apps/nanohost'),
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  if (compiled.error || compiled.signal || compiled.status !== 0)
    throw Error('P29 native script fixture requires the NanoHost test binary');
}

/** Run the same selected Node files in local unit and release root lanes, with the existing skip guard. */
export function rootNodeSuite({ root = process.cwd() } = {}) {
  const { files } = rootNodeInventory(root);
  prepareScriptFixtures(files, { root });
  const errors = guardedExecution({
    cwd: root,
    command: [process.execPath, '--test', ...files.map((file) => join(root, file))],
  });
  if (errors.length) throw Error(`Root tests: ${errors.join('; ')}`);
  return files;
}

/** Build the root suite prerequisites and check the starting CLI before running tests. */
function prepareRootSuite(root) {
  const command = (args) => {
    const r = spawnSync(args[0], args.slice(1), { cwd: root, stdio: 'inherit' });
    if (r.error || r.signal || r.status !== 0)
      throw Error(`Test Strategy: failed command ${args.join(' ')}`);
  };
  command([
    'pnpm',
    'exec',
    'turbo',
    'run',
    'build',
    '--filter=@openkit/core-client...',
    '--filter=@openkit/retrieval-kernel',
    '--filter=@openkit/nanocore...',
    '--concurrency=1',
  ]);
  command([process.execPath, 'scripts/check-generated-files.mjs', '--bundle']);
}

/** A standalone root shard cannot rely on an earlier preparation job. */
export function rootSuite({ root = process.cwd() } = {}) {
  prepareRootSuite(root);
  return rootNodeSuite({ root });
}
/** Run distinct native/catalog tests and root tests without losing the previous unit gate's build checks. */
export function releaseTests({ root = process.cwd(), inventoryOnly = false } = {}) {
  const owners = testOwners(root);
  if (!inventoryOnly) prepareRootSuite(root);
  // Dependency builds were previously supplied by turbo test's ^build edges.
  prepareCoverage(
    owners.filter((o) => o.vitest),
    { root }
  );
  for (const owner of owners.filter((o) => o.vitest))
    console.log(JSON.stringify(coveredSuite(owner, { inventoryOnly })));
  if (inventoryOnly) return;
  for (const owner of owners.filter((o) => !o.vitest)) packageSuite(owner, { root });
  rootNodeSuite({ root });
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === '--root-node') rootNodeSuite();
    else if (args.length === 1 && args[0] === '--root-local') localRootSuite();
    else if (args.length === 1 && args[0] === '--node-inventory')
      console.log(JSON.stringify(rootNodeInventory()));
    else if (!args.length || (args.length === 1 && args[0] === '--inventory-only'))
      releaseTests({ inventoryOnly: args.includes('--inventory-only') });
    else
      throw Error(
        'Usage: node scripts/release-tests.mjs [--inventory-only | --root-node | --root-local | --node-inventory]'
      );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
