#!/usr/bin/env node
/** Validate the exact branch head before an explicitly requested ordinary fast-forward of main. */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { shardPlan } from './ci-l0-l2.mjs';
import {
  command,
  commitAt,
  githubJson,
  observeGoldenBuildRun,
  observeRun,
  parsePositiveIntegerOption,
  reconfirmRunAttempt,
  requireOrigin,
  requireRepository,
} from './release-observe.mjs';
import { candidateJobs } from './release-publication-check.mjs';
import { readNamedCandidate } from './release-registry-evidence.mjs';

/** Refuse any changed branch or main observation before an external branch update. */
export function validateMergeSnapshot({
  sha,
  branchSha,
  expectedMain,
  currentMain,
  ancestor,
  clean,
}) {
  if (
    !/^[a-f0-9]{40}$/.test(sha ?? '') ||
    !/^[a-f0-9]{40}$/.test(expectedMain ?? '') ||
    branchSha !== sha ||
    expectedMain !== currentMain ||
    ancestor !== true ||
    clean !== true
  )
    throw Error('Pre-merge source or main changed; select and validate the exact head again');
}

/** Dispatch and inspect one exact-head release gate; only --merge can update main. */
export function premerge(
  { repository, branch, tag, runId, attempt, goldenRunId, goldenAttempt, merge = false },
  {
    run = command,
    read = githubJson,
    observe = observeRun,
    observeGolden = observeGoldenBuildRun,
    readCandidate = readNamedCandidate,
  } = {}
) {
  requireRepository(repository);
  requireOrigin(repository, { run });
  if (!branch || branch === 'main') throw Error('Explicit non-main source branch required');
  run('git', ['check-ref-format', `refs/heads/${branch}`]);
  if (run('git', ['status', '--porcelain', '--untracked-files=normal']))
    throw Error('Commit the reviewed worktree before pre-merge validation');
  const source = commitAt('HEAD');
  const branchHead = () => {
    const lines = run('git', ['ls-remote', 'origin', `refs/heads/${branch}`]).split('\n');
    if (lines.length !== 1 || lines[0].split(/\s+/)[1] !== `refs/heads/${branch}`)
      throw Error('Unambiguous remote branch head required');
    return lines[0].split(/\s+/)[0];
  };
  const mainHead = () => read(`repos/${repository}/git/ref/heads/main`).object.sha;
  const expectedMain = mainHead();
  if (branchHead() !== source) throw Error('Remote branch is not the reviewed local HEAD');
  run('git', ['fetch', 'origin', 'main']);
  run('git', ['merge-base', '--is-ancestor', expectedMain, source]);
  runId = parsePositiveIntegerOption(runId, 'candidate runId');
  attempt = parsePositiveIntegerOption(attempt, 'candidate attempt');
  goldenRunId = parsePositiveIntegerOption(goldenRunId, 'build-mode goldenRunId', {
    required: Boolean(tag),
  });
  goldenAttempt = parsePositiveIntegerOption(goldenAttempt, 'build-mode goldenAttempt');
  if (runId === undefined) {
    const text = run('gh', [
      'workflow',
      'run',
      'ci.yml',
      '--repo',
      repository,
      '--ref',
      branch,
      '-f',
      'gate=release-gate',
    ]);
    const matches = [...text.matchAll(/https:\/\/github\.com\/([^\s]+)\/actions\/runs\/(\d+)/g)];
    if (matches.length !== 1 || matches[0][1] !== repository)
      throw Error('Dispatch result unknown; inspect Actions before another request');
    runId = Number(matches[0][2]);
    run('gh', ['run', 'watch', String(runId), '--repo', repository, '--exit-status'], {
      timeout: 14400000,
    });
  }
  const shardJobs = shardPlan().map((s) => `L0-L2 shard (${s.id})`);
  const required = [...candidateJobs, ...shardJobs];
  let proof;
  let golden;
  if (tag) {
    const resolveAttempt = (id, explicit) => {
      if (explicit !== undefined) return explicit;
      const meta = read(`repos/${repository}/actions/runs/${id}`);
      if (meta?.id !== id || !Number.isSafeInteger(meta.run_attempt) || meta.run_attempt < 1)
        throw Error(`Unable to resolve current attempt for run ${id}`);
      return meta.run_attempt;
    };
    const resolvedAttempt = resolveAttempt(runId, attempt);
    const resolvedGoldenAttempt = resolveAttempt(goldenRunId, goldenAttempt);
    proof = readCandidate(
      {
        repository,
        tag,
        sha: source,
        runId,
        attempt: resolvedAttempt,
        branch,
        extraRequiredJobs: shardJobs,
      },
      { run, read, observe }
    );
    golden = observeGolden(
      { repository, sha: source, runId: goldenRunId, expectedAttempt: resolvedGoldenAttempt },
      { read }
    );
  } else {
    proof = observe({ repository, sha: source, runId, branch, required });
  }
  const currentMain = mainHead();
  run('git', ['fetch', 'origin', 'main']);
  let isMainAncestor = false;
  try {
    run('git', ['merge-base', '--is-ancestor', currentMain, source]);
    isMainAncestor = true;
  } catch {
    isMainAncestor = false;
  }
  validateMergeSnapshot({
    sha: source,
    branchSha: branchHead(),
    expectedMain,
    currentMain,
    ancestor: isMainAncestor,
    clean: !run('git', ['status', '--porcelain', '--untracked-files=normal']),
  });
  if (tag) {
    reconfirmRunAttempt(
      {
        repository,
        sha: source,
        runId: proof.runId,
        attempt: proof.attempt,
        branch,
        workflowPath: '.github/workflows/ci.yml',
      },
      { read }
    );
    reconfirmRunAttempt(
      {
        repository,
        sha: source,
        runId: golden.runId,
        attempt: golden.attempt,
        workflowPath: '.github/workflows/golden-path.yml',
      },
      { read }
    );
  }
  if (commitAt('HEAD') !== source) throw Error('Local HEAD changed after CI');
  if (merge) {
    requireOrigin(repository, { run });
    // The ordinary non-force push also rejects a conflicting main advance after the final observation.
    run('git', ['push', '--no-follow-tags', '--porcelain', 'origin', `${source}:refs/heads/main`]);
    if (mainHead() !== source) throw Error('Main update result unknown; inspect before retry');
  }
  return { sha: source, branch, expectedMain, candidate: proof, mainUpdated: merge };
}

/** Parse CLI arguments for premerge, validating any supplied decimal run and attempt pins before conversion. */
export function parsePremergeArgs(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      repository: { type: 'string' },
      branch: { type: 'string' },
      tag: { type: 'string' },
      run: { type: 'string' },
      attempt: { type: 'string' },
      'golden-run': { type: 'string' },
      'golden-attempt': { type: 'string' },
      merge: { type: 'boolean', default: false },
    },
  });
  return {
    repository: values.repository,
    branch: values.branch,
    tag: values.tag,
    runId: parsePositiveIntegerOption(values.run, 'candidate runId'),
    attempt: parsePositiveIntegerOption(values.attempt, 'candidate attempt'),
    goldenRunId: parsePositiveIntegerOption(values['golden-run'], 'build-mode goldenRunId'),
    goldenAttempt: parsePositiveIntegerOption(values['golden-attempt'], 'build-mode goldenAttempt'),
    merge: values.merge,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    console.log(JSON.stringify(premerge(parsePremergeArgs(process.argv.slice(2)))));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
