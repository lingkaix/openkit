#!/usr/bin/env node
/** Partition complete deterministic owners without changing any owner's test selection or thresholds. */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { nanoCorePartitionCount } from './ci-vitest-sequencer.mjs';
import { actionsRequest, findRunArtifactIds } from './release-ci-reuse.mjs';
import {
  coveredSuite,
  mergeCoveredSuite,
  packageSuite,
  prepareCoverage,
  rootNodeInventory,
  rootSuite,
  runLatencyTests,
  testOwners,
} from './release-tests.mjs';

/** Share measured setup work and partition only where the complete runner cost justifies it. */
export function shardPlan(root = process.cwd()) {
  const owners = testOwners(root);
  if (new Set(owners.map((o) => o.name)).size !== owners.length)
    throw Error('Duplicate deterministic test owner');
  const vitest = owners.filter((owner) => owner.vitest);
  const plan = [
    {
      id: 'static',
      kind: 'static',
      owners: [],
      tasks: ['check:repo', 'check:omni-validate', 'lint:rust', 'typecheck', 'build'],
    },
    { id: 'root', kind: 'root', owners: [] },
    {
      id: 'native-nanohost',
      kind: 'native',
      owners: owners
        .filter((owner) => !owner.vitest && owner.name === '@openkit/nanohost')
        .map((owner) => owner.name),
    },
    {
      id: 'native-other',
      kind: 'native',
      owners: owners
        .filter((owner) => !owner.vitest && owner.name !== '@openkit/nanohost')
        .map((owner) => owner.name),
    },
    ...vitest
      .filter((owner) => ['@openkit/worker-shim', '@openkit/nanocore'].includes(owner.name))
      .flatMap((owner) => {
        const id = owner.name.replace('@openkit/', '');
        const count = owner.name === '@openkit/nanocore' ? nanoCorePartitionCount : 2;
        return Array.from({ length: count }, (_, index) => ({
          id: `${id}-${index + 1}`,
          kind: 'coverage',
          owners: [owner.name],
          partition: { index: index + 1, count },
        }));
      }),
    {
      id: 'web',
      kind: 'coverage',
      owners: vitest.filter((owner) => owner.name === '@openkit/web').map((owner) => owner.name),
    },
    {
      id: 'coverage-packages',
      kind: 'coverage',
      owners: vitest
        .filter(
          (owner) =>
            !['@openkit/nanocore', '@openkit/worker-shim', '@openkit/web'].includes(owner.name)
        )
        .map((owner) => owner.name),
    },
  ];
  // Put measured long suites first in the matrix; hosted scheduling can reorder jobs.
  const priority = (shard) =>
    shard.owners[0] === '@openkit/worker-shim'
      ? 0
      : shard.owners[0] === '@openkit/nanocore'
        ? 1
        : 2;
  return plan.sort((a, b) => priority(a) - priority(b));
}

/** Derive one whole-owner coverage merge for each partitioned suite. */
export function coveragePlan(root = process.cwd()) {
  return shardPlan(root)
    .filter((s) => s.partition?.index === 1)
    .map((s) => ({
      id: s.owners[0].replace('@openkit/', ''),
      owners: s.owners,
      count: s.partition.count,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Maps each consumer's planned artifact to its exact Actions job name. */
function artifactJobs(merge) {
  const shards = shardPlan().filter(
    (s) => !merge || (s.partition && merge.owners.includes(s.owners[0]))
  );
  const jobs = new Map(shards.map((s) => [s.id, `L0-L2 shard (${s.id})`]));
  if (!merge) {
    for (const s of coveragePlan()) jobs.set(`${s.id}-coverage`, `L0-L2 coverage (${s.id})`);
  }
  return jobs;
}

/** The download action can warn and succeed if only some selected IDs disappear. */
function requireDownloadedObservations(directory, jobs) {
  const missing = [...jobs.keys()].filter((id) => !existsSync(join(directory, `${id}.json`)));
  if (missing.length)
    throw Error(`Missing downloaded L0-L2 artifacts: ${missing.join(', ')}. Use Re-run all jobs.`);
}

/** A gate is complete only when every expected shard has exactly one successful observation. */
export function requireShardResults(
  results,
  expected = [...shardPlan().map((s) => s.id), ...coveragePlan().map((s) => `${s.id}-coverage`)]
) {
  if (
    !Array.isArray(results) ||
    results.length !== expected.length ||
    new Set(expected).size !== expected.length ||
    expected.some(
      (id) => results.filter((r) => r.id === id && r.conclusion === 'success').length !== 1
    )
  )
    throw Error('Incomplete successful L0-L2 shard set');
  if (expected.includes('root')) {
    const files = results.find((r) => r.id === 'root').files;
    if (
      !Array.isArray(files) ||
      JSON.stringify(files.slice().sort()) !== JSON.stringify(rootNodeInventory().files)
    )
      throw Error('Incomplete exactly-once root and script Node test inventory');
  }
}

/** Preserve command errors and signals while exposing deciding output. */
function command(args, root) {
  const result = spawnSync(args[0], args.slice(1), { cwd: root, stdio: 'inherit' });
  if (result.error || result.signal || result.status !== 0)
    throw Error(`CI shard command failed: ${args[0]}`);
}

/** The workflow decides whether its shards and merges collect coverage; an unknown value stops them. */
function measuresCoverage() {
  const value = process.env.OPENKIT_CI_COVERAGE ?? 'on';
  if (value !== 'on' && value !== 'off') throw Error('OPENKIT_CI_COVERAGE must be on or off');
  return value === 'on';
}

/** Execute one admitted owner partition without omitting its existing prerequisites or skip guard. */
export function runShard(
  id,
  {
    root = process.cwd(),
    inventoryOnly = false,
    workers = 2,
    webShard,
    measuresCoverage = true,
    execute = command,
    runPackage = packageSuite,
    prepare = prepareCoverage,
    runCoverage = coveredSuite,
  } = {}
) {
  if (id === 'web-e2e') {
    // Playwright owns discovery and file grouping. A missing selector would run the whole suite.
    if (!webShard) throw Error('Web e2e requires --shard INDEX/TOTAL');
    execute(['pnpm', '-w', 'test:e2e:web', `--shard=${webShard}`, '--reporter=list'], root);
    return;
  }
  const shard = shardPlan(root).find((s) => s.id === id);
  if (!shard) throw Error('Unknown L0-L2 shard');
  const nanoCore = shard.owners[0] === '@openkit/nanocore';
  if (!Number.isSafeInteger(workers) || workers < 1 || workers > 4 || (!nanoCore && workers !== 2))
    throw Error('Invalid NanoCore workers');
  const owners = testOwners(root).filter((o) => shard.owners.includes(o.name));
  if (shard.kind === 'coverage') {
    prepare(owners, { root, bundle: nanoCore || shard.owners.includes('@openkit/web') });
    const directory = resolve(
      root,
      'temp/ci-shards',
      ...(shard.partition ? [owners[0].name.replace('@openkit/', '')] : [])
    );
    mkdirSync(directory, { recursive: true });
    if (shard.partition) mkdirSync(join(directory, 'blobs'), { recursive: true });
    const executions = owners.map((owner) =>
      runCoverage(owner, {
        inventoryOnly,
        ...(measuresCoverage ? {} : { measuresCoverage }),
        ...(nanoCore ? { workers } : {}),
        partition: shard.partition,
        reportFile: inventoryOnly
          ? undefined
          : join(
              directory,
              `${shard.partition ? id : owner.name.replace('@openkit/', '')}-execution.report`
            ),
        blobFile:
          !inventoryOnly && shard.partition ? join(directory, 'blobs', `${id}.json`) : undefined,
      })
    );
    for (const execution of executions) console.log(JSON.stringify(execution));
    return {
      owners: shard.owners,
      ...(nanoCore ? { workers } : {}),
      ...(shard.partition ? { partition: shard.partition } : {}),
      executions,
    };
  } else if (shard.kind === 'static') {
    if (inventoryOnly) throw Error('Inventory admission selects coverage shards only');
    for (const task of shard.tasks) execute(['pnpm', '-w', task], root);
  } else if (shard.kind === 'native') {
    if (inventoryOnly) throw Error('Inventory admission selects coverage shards only');
    // Only NanoHost's native protocol seam consumes the built NanoCore process.
    if (shard.owners.includes('@openkit/nanohost'))
      execute(['pnpm', 'exec', 'turbo', 'run', 'build', '--filter=@openkit/nanocore...'], root);
    for (const owner of owners) runPackage(owner, { root });
  } else {
    if (inventoryOnly) throw Error('Inventory admission selects coverage shards only');
    const files = rootSuite({ root });
    execute(['python3', '-I', '-B', 'scripts/docker/app-update-helper.test.py'], root);
    return { files };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === '--matrix') {
      console.log(JSON.stringify({ include: shardPlan() }));
    } else if (args.length === 1 && args[0] === '--coverage-matrix') {
      console.log(JSON.stringify({ include: coveragePlan() }));
    } else if (args[0] === '--artifact-ids' && args.length <= 2) {
      const merge =
        args[1] === undefined ? undefined : coveragePlan().find((s) => s.id === args[1]);
      if (args.length === 2 && !merge) throw Error('Unknown L0-L2 coverage merge');
      const ids = await findRunArtifactIds(
        {
          repositoryId: Number(process.env.GITHUB_REPOSITORY_ID),
          runId: Number(process.env.GITHUB_RUN_ID),
          attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
          sha: process.env.GITHUB_SHA,
        },
        artifactJobs(merge),
        actionsRequest(process.env.GITHUB_TOKEN)
      );
      console.log(ids.join(','));
    } else if (args[0] === '--merge-coverage' && args.length === 2) {
      const merge = coveragePlan().find((s) => s.id === args[1]);
      if (!merge) throw Error('Unknown L0-L2 coverage merge');
      const owner = testOwners(process.cwd()).find((o) => merge.owners.includes(o.name));
      const artifacts = resolve('temp/ci-shards');
      requireDownloadedObservations(artifacts, artifactJobs(merge));
      const directory = join(artifacts, merge.id);
      const execution = mergeCoveredSuite(owner, {
        directory,
        reportFile: join(directory, `${merge.id}-merged-execution.report`),
        count: merge.count,
        measuresCoverage: measuresCoverage(),
      });
      writeFileSync(
        resolve('temp/ci-shards', `${merge.id}-coverage.json`),
        JSON.stringify({ id: `${merge.id}-coverage`, conclusion: 'success', execution })
      );
    } else if (args[0] === '--join' && args.length === 2) {
      requireDownloadedObservations(args[1], artifactJobs());
      const files = readdirSync(args[1]).filter((f) => f.endsWith('.json'));
      requireShardResults(files.map((f) => JSON.parse(readFileSync(join(args[1], f), 'utf8'))));
    } else if (args.length === 1 && args[0] === '--latency') {
      runLatencyTests();
    } else if (args.length === 1 && args[0] === '--prepare') {
      prepareCoverage(testOwners(process.cwd()).filter((owner) => owner.vitest));
      // The root CLI also consumes Core Client itself, not just its coverage dependencies.
      command(
        ['pnpm', 'exec', 'turbo', 'run', 'build', '--filter=@openkit/core-client...'],
        process.cwd()
      );
      command([process.execPath, 'scripts/check-generated-files.mjs', '--bundle'], process.cwd());
    } else if (
      args.length === 4 &&
      args[0] === '--run' &&
      args[1] === 'web-e2e' &&
      args[2] === '--shard'
    ) {
      runShard(args[1], { webShard: args[3] });
    } else if (
      args[0] === '--run' &&
      (args.length === 2 || (args.length === 4 && args[2] === '--workers'))
    ) {
      const details = runShard(args[1], {
        workers: args.length === 4 ? Number(args[3]) : 2,
        measuresCoverage: measuresCoverage(),
      });
      const directory = resolve('temp/ci-shards');
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        join(directory, `${args[1]}.json`),
        JSON.stringify({ id: args[1], conclusion: 'success', ...details })
      );
    } else {
      throw Error(
        'Usage: node scripts/ci-l0-l2.mjs --matrix | --coverage-matrix | --prepare | --latency | --run ID [--workers N] | --run web-e2e --shard INDEX/TOTAL | --artifact-ids [COVERAGE_OWNER] | --merge-coverage ID | --join DIRECTORY'
      );
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
