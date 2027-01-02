// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { parsePremergeArgs, premerge, validateMergeSnapshot } from '../scripts/ci-premerge.mjs';
import {
  admissionIdentities,
  collectAdmission,
  decisionIssueDigest,
  publishTag,
  reconcileTriage,
} from '../scripts/release-coordinate.mjs';
import {
  command,
  commitAt,
  issueDelta,
  observeIssues,
  observePublication,
  observeRun,
  publicText,
  requireOrigin,
  validateRun,
  validateShaReferences,
} from '../scripts/release-observe.mjs';
import { readReleaseAssessment } from '../scripts/release-preflight.mjs';
import { candidateJobs, publicationJobs } from '../scripts/release-publication-check.mjs';

test('exact-head premerge refuses changed source, main, missing ancestry or dirty inputs', () => {
  const valid = {
    sha: 'a'.repeat(40),
    branchSha: 'a'.repeat(40),
    expectedMain: 'b'.repeat(40),
    currentMain: 'b'.repeat(40),
    ancestor: true,
    clean: true,
  };
  assert.doesNotThrow(() => validateMergeSnapshot(valid));
  for (const change of [
    { branchSha: 'c'.repeat(40) },
    { currentMain: 'c'.repeat(40) },
    { ancestor: false },
    { clean: false },
  ])
    assert.throws(() => validateMergeSnapshot({ ...valid, ...change }));
});

/** Stand-in GitHub observations exercise the real completeness and rerun comparator. */
function runFixture() {
  const run = {
    id: 41,
    run_attempt: 2,
    repository: { full_name: 'example/openkit' },
    head_sha: 'a'.repeat(40),
    head_branch: 'topic',
    event: 'workflow_dispatch',
    status: 'completed',
    conclusion: 'success',
    path: '.github/workflows/ci.yml',
  };
  const jobs = candidateJobs.map((name, i) => ({
    name,
    id: i + 1,
    run_attempt: 2,
    status: 'completed',
    conclusion: 'success',
  }));
  return {
    run,
    jobs,
    expected: { repository: 'example/openkit', sha: run.head_sha, branch: 'topic' },
  };
}

test('current CI proof refuses every absent, skipped, failed, duplicate and earlier-attempt required job', () => {
  const { run, jobs, expected } = runFixture();
  assert.equal(validateRun(run, jobs, expected).sha, run.head_sha);
  for (const job of jobs) {
    assert.throws(() =>
      validateRun(
        run,
        jobs.filter((j) => j !== job),
        expected
      )
    );
    assert.throws(() => validateRun(run, [...jobs, job], expected));
    for (const conclusion of ['skipped', 'failure', 'cancelled'])
      assert.throws(() =>
        validateRun(
          run,
          jobs.map((j) => (j === job ? { ...j, conclusion } : j)),
          expected
        )
      );
    assert.throws(() =>
      validateRun(
        run,
        jobs.map((j) => (j === job ? { ...j, run_attempt: 1 } : j)),
        expected
      )
    );
  }
  assert.throws(() => validateRun({ ...run, head_sha: 'b'.repeat(40) }, jobs, expected));
  assert.throws(() => validateRun({ ...run, event: 'pull_request' }, jobs, expected));
});

test('a rerun starting during retained CI observation invalidates the proof', () => {
  const { run, jobs, expected } = runFixture();
  let reads = 0;
  const read = (endpoint) =>
    endpoint.includes('/jobs?')
      ? [{ total_count: jobs.length, jobs }]
      : ++reads === 1
        ? run
        : { ...run, run_attempt: 3, status: 'in_progress' };
  assert.throws(() => observeRun({ ...expected, runId: run.id }, { read }), /attempt changed/);
});

/** Fresh API facts supply baseline identity; authored claims cannot fill missing provenance. */
function publicationFixture() {
  const { run } = runFixture();
  run.event = 'push';
  run.head_branch = 'v0.1.0-rc.8';
  const expected = {
    repository: run.repository.full_name,
    tag: run.head_branch,
    sha: run.head_sha,
    runId: run.id,
  };
  const jobs = publicationJobs.map((name, index) => ({
    name,
    id: index + 1,
    run_id: run.id,
    run_attempt: run.run_attempt,
    head_sha: run.head_sha,
    status: 'completed',
    conclusion: 'success',
  }));
  const tag = {
    ref: `refs/tags/${run.head_branch}`,
    object: { type: 'commit', sha: run.head_sha },
  };
  const read = (endpoint) =>
    endpoint.includes('/jobs?')
      ? [{ total_count: jobs.length, jobs }]
      : endpoint.includes('/git/ref/tags/')
        ? tag
        : run;
  return { run, jobs, tag, expected, read };
}

test('publication observation retains fresh run, tag and job provenance for lightweight and annotated tags', () => {
  const f = publicationFixture();
  for (const annotated of [false, true]) {
    const observed = observePublication(f.expected, {
      read: (endpoint) => {
        if (annotated && endpoint.includes('/git/ref/tags/'))
          return { ...f.tag, object: { type: 'tag', sha: 'b'.repeat(40) } };
        if (annotated && endpoint.includes('/git/tags/'))
          return { sha: 'b'.repeat(40), object: f.tag.object };
        return f.read(endpoint);
      },
    });
    assert.equal(observed.workflow, f.run.path);
    assert.equal(observed.event, 'push');
    assert.equal(observed.ref, f.tag.ref);
    assert.equal(observed.resolvedTagSha, f.run.head_sha);
    assert.deepEqual(observed.jobs[0], {
      id: f.jobs[0].id,
      name: f.jobs[0].name,
      conclusion: 'success',
      runId: f.run.id,
      attempt: f.run.run_attempt,
      sha: f.run.head_sha,
    });
  }
});

for (const field of ['run_id', 'run_attempt', 'head_sha']) {
  for (const change of ['missing', 'mismatched']) {
    test(`publication observation refuses ${change} job ${field}`, () => {
      const f = publicationFixture();
      if (change === 'missing') delete f.jobs[0][field];
      else f.jobs[0][field] = field === 'head_sha' ? 'b'.repeat(40) : 99;
      assert.throws(() => observePublication(f.expected, { read: f.read }), /job provenance/);
    });
  }
}

test('publication observation refuses a stale tag and a tag or run changed during collection', () => {
  const stale = publicationFixture();
  stale.tag.object.sha = 'b'.repeat(40);
  assert.throws(
    () => observePublication(stale.expected, { read: stale.read }),
    /tag commit differs/
  );
  for (const race of ['tag', 'run']) {
    const f = publicationFixture();
    let reads = 0;
    assert.throws(
      () =>
        observePublication(f.expected, {
          read: (endpoint) => {
            if (race === 'tag' && endpoint.includes('/git/ref/tags/') && ++reads === 2)
              return { ...f.tag, object: { type: 'commit', sha: 'b'.repeat(40) } };
            if (
              race === 'run' &&
              !endpoint.includes('/git/') &&
              !endpoint.includes('/jobs?') &&
              ++reads === 2
            )
              return { ...f.run, run_attempt: f.run.run_attempt + 1 };
            return f.read(endpoint);
          },
        }),
      /baseline attempt changed/
    );
  }
});

test('issue collection follows all pages and never exposes account addresses in draft text', () => {
  const issue = (number, state = 'open') => ({
    number,
    state,
    title: `Issue ${number}`,
    updated_at: '2026-10-15T00:00:00Z',
    closed_at: null,
    labels: [],
  });
  const read = (endpoint, options) => {
    assert.equal(options.paginate, true);
    return endpoint.includes('/issues?')
      ? [[issue(1)], [issue(2, 'closed')]]
      : [[{ name: 'release-blocker' }]];
  };
  const snapshot = observeIssues('example/openkit', { read });
  assert.equal(snapshot.complete, true);
  assert.equal(snapshot.issues.length, 2);
  assert.equal(snapshot.blockerLabelExists, true);
  assert.equal(
    publicText('Contact ' + 'account' + '@' + 'example.invalid'),
    'Contact [redacted-address]'
  );
  assert.throws(() => observeIssues('example/openkit', { read: () => ({ issues: [] }) }));
});

test('issue delta retains new, changed, reopened and missing findings without rewriting unchanged rows', () => {
  const previous = {
    issues: [
      { number: 1, state: 'open' },
      { number: 2, state: 'closed' },
      { number: 3, state: 'open' },
    ],
  };
  const current = {
    complete: true,
    issues: [
      { number: 1, state: 'open' },
      { number: 2, state: 'open' },
      { number: 4, state: 'open' },
    ],
  };
  assert.deepEqual(
    issueDelta(previous, current).map(({ number, change }) => ({ number, change })),
    [
      { number: 2, change: 'reopened' },
      { number: 4, change: 'new' },
      { number: 3, change: 'missing' },
    ]
  );
  assert.throws(() => issueDelta(previous, { ...current, complete: false }));
});

test('admission collection refuses incomplete or stale triage and cannot erase an observed blocker label', () => {
  const snapshot = {
    complete: true,
    blockerLabelExists: true,
    sha256: 'a'.repeat(64),
    issues: [{ number: 1, state: 'open', labels: [] }],
  };
  const triage = {
    complete: true,
    reconciled: true,
    issues: [
      {
        number: 1,
        state: 'open',
        applicable: true,
        blocker: false,
        owner: 'accepted-owner',
        disposition: 'deferred',
        disclosure: 'known issue',
      },
    ],
  };
  triage.decisionSha256 = decisionIssueDigest(snapshot, triage.issues);
  assert.equal(reconcileTriage(triage, snapshot).label, 'release-blocker');
  for (const change of [
    { issues: [] },
    { complete: false },
    { decisionSha256: 'b'.repeat(64) },
    { issues: [...triage.issues, ...triage.issues] },
  ])
    assert.throws(() => reconcileTriage({ ...triage, ...change }, snapshot));
  const labelled = {
    ...snapshot,
    issues: [{ ...snapshot.issues[0], labels: ['release-blocker'] }],
  };
  assert.throws(
    () =>
      reconcileTriage(
        { ...triage, decisionSha256: decisionIssueDigest(labelled, triage.issues) },
        labelled
      ),
    /blocker label conflicts/
  );
});

test('direct admission ignores unrelated edits and refuses material issue or disposition changes', () => {
  const row = {
    number: 1,
    state: 'open',
    applicable: true,
    blocker: false,
    owner: 'owner',
    disposition: 'reviewed',
    disclosure: 'known',
  };
  const issue = {
    number: 1,
    state: 'open',
    title: 'A reviewed finding',
    bodySha256: 'a'.repeat(64),
    labels: ['documentation'],
    updatedAt: '2026-11-20T10:00:00Z',
  };
  const snapshot = { complete: true, blockerLabelExists: true, issues: [issue] };
  const triage = {
    complete: true,
    reconciled: true,
    issues: [row],
    decisionSha256: decisionIssueDigest(snapshot, [row]),
  };
  const recheck = (issues, reviewed = triage) => reconcileTriage(reviewed, { ...snapshot, issues });
  assert.equal(
    recheck([{ ...issue, labels: ['feature'], updatedAt: '2026-11-20T10:05:00Z' }]).label,
    'release-blocker'
  );
  for (const issues of [
    [{ ...issue, labels: ['release-blocker'] }],
    [{ ...issue, bodySha256: 'b'.repeat(64) }],
    [{ ...issue, state: 'closed' }],
    [issue, { ...issue, number: 2, labels: ['release-blocker'] }],
    [],
  ])
    assert.throws(() => recheck(issues), /Current complete reviewed issue reconciliation/);
  for (const changed of [{ applicable: false }, { blocker: true }, { disposition: 'accepted' }])
    assert.throws(
      () => recheck([issue], { ...triage, issues: [{ ...row, ...changed }] }),
      /Current complete reviewed issue reconciliation/
    );
});

test('preparation validates real commit objects and refuses a hand-typed nonexistent SHA', () => {
  const head = commitAt('HEAD');
  assert.equal(validateShaReferences({ sha: head }), 1);
  assert.equal(validateShaReferences({ sha: head.toUpperCase() }), 1);
  assert.throws(() => validateShaReferences({ sha: 'f'.repeat(40) }));
  assert.throws(() => validateShaReferences({ sha: 'F'.repeat(40) }));
});

test('observation subprocesses stop at the declared deadline without exposing raw output', () => {
  assert.throws(
    () =>
      command(
        process.execPath,
        ['-e', 'console.log("private-output"); setInterval(() => {}, 1000)'],
        { timeout: 30 }
      ),
    (error) => error.message === `Release observation failed: ${process.execPath}`
  );
});

test('premerge uses only an ordinary exact-SHA fast-forward after successful fresh evidence', () => {
  const source = commitAt('HEAD');
  const calls = [];
  let changed = false;
  const run = (exe, args) => {
    calls.push([exe, ...args]);
    if (args[0] === 'remote') return 'https://github.com/example/openkit.git';
    if (args[0] === 'ls-remote') return `${changed ? 'b'.repeat(40) : source}\trefs/heads/topic`;
    return '';
  };
  const read = () => ({ object: { sha: source } });
  const observed = { sha: source, runId: 41, attempt: 2 };
  const observe = () => observed;
  premerge({ repository: 'example/openkit', branch: 'topic', runId: 41 }, { run, read, observe });
  assert.ok(!calls.some((c) => c.includes('push')));
  calls.length = 0;
  premerge(
    { repository: 'example/openkit', branch: 'topic', runId: 41, merge: true },
    { run, read, observe }
  );
  assert.deepEqual(
    calls.filter((c) => c.includes('push')),
    [['git', 'push', '--no-follow-tags', '--porcelain', 'origin', `${source}:refs/heads/main`]]
  );
  calls.length = 0;
  assert.throws(() =>
    premerge(
      { repository: 'example/openkit', branch: 'topic', runId: 41, merge: true },
      {
        run,
        read,
        observe: () => {
          changed = true;
          return observed;
        },
      }
    )
  );
  assert.ok(!calls.some((c) => c.includes('push')));
});

test('admission accepts whole-image absence on permitted retry and refuses unobserved or conflicting identities', () => {
  const source = commitAt('HEAD');
  const tag = { object: { type: 'commit', sha: source } };
  const authored = { state: 'same-tag-retry', permitted: true };
  for (const present of [
    ['true', 'true', 'true'],
    ['true', 'false', 'false'],
    ['false', 'false', 'false'],
  ])
    assert.equal(
      admissionIdentities(
        authored,
        tag,
        present.map((present) => ({ present })),
        source
      ).immutableReuseProved,
      true
    );
  const absent = [{ present: 'false' }];
  assert.equal(admissionIdentities({}, null, absent, source).state, 'unused');
  for (const [permission, observedTag, states] of [
    [{}, tag, absent],
    [{ ...authored, permitted: false }, tag, absent],
    [authored, null, [{ present: 'true' }]],
    [authored, { object: { type: 'commit', sha: 'a'.repeat(40) } }, absent],
    [authored, tag, [{ present: 'unknown' }]],
    [authored, tag, []],
  ])
    assert.throws(() => admissionIdentities(permission, observedTag, states, source));
});

test('the coordinator collects only for a direct stable tag with its exact grant', () => {
  const repository = 'lingkaix/openkit';
  const input = {
    repository,
    tag: 'v0.2.1',
    sha: 'a'.repeat(40),
    grant: { exactGrant: `v0.2.1@${'a'.repeat(40)}:1:1` },
  };
  const run = (_exe, args) =>
    args[0] === 'remote' ? `https://github.com/${repository}.git` : 'uncommitted fixture';
  assert.throws(() => collectAdmission(input, { run }), /Admission requires committed inputs/);
  assert.throws(
    () => collectAdmission({ ...input, grant: {} }, { run }),
    /Exact stable tag, source and candidate attempt grant required/
  );
  for (const tag of ['v0.2.0-rc.8', 'v0.1.1-rc.2', 'v0.1.2'])
    assert.throws(() => collectAdmission({ ...input, tag }, { run }), /direct stable grant/);
});

test('tag coordination refuses changed or failed admission before any tag effect', () => {
  const e = {
    repository: 'example/openkit',
    sha: commitAt('HEAD'),
    tag: 'v0.1.0-rc.99',
    identities: { state: 'unused' },
  };
  const calls = [];
  const run = (...args) => {
    calls.push(args);
    if (args[1][0] === 'remote') return 'https://github.com/example/openkit.git';
    return '';
  };
  const collect = () => ({ evidence: e });
  assert.throws(() =>
    publishTag(e, {
      collect,
      run,
      admit: () => {
        throw Error('injected admission refusal');
      },
    })
  );
  assert.deepEqual(calls, []);
  assert.throws(() =>
    publishTag(e, {
      collect: () => ({ evidence: { ...e, sha: 'a'.repeat(40) } }),
      run,
      admit: () => ({ status: 'eligible' }),
    })
  );
  assert.deepEqual(calls, []);
  publishTag(e, { collect, run, admit: () => ({ status: 'eligible' }) });
  assert.deepEqual(
    calls.filter((c) => c[1][0] === 'tag' || c[1][0] === 'push'),
    [
      ['git', ['tag', e.tag, e.sha]],
      [
        'git',
        [
          'push',
          '--no-follow-tags',
          '--porcelain',
          'origin',
          `refs/tags/${e.tag}:refs/tags/${e.tag}`,
        ],
      ],
    ]
  );
});

test('a foreign or multiple push destination cannot inherit the fetch origin authority', () => {
  for (const push of [
    'https://github.com/outside/other.git',
    'https://github.com/example/openkit.git\nhttps://github.com/outside/other.git',
  ]) {
    assert.throws(() =>
      requireOrigin('example/openkit', {
        run: (_exe, args) =>
          args.includes('--push') ? push : 'https://github.com/example/openkit.git',
      })
    );
  }
});

test('explicit branch and tag pushes suppress configured annotated-tag following', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-push-boundary-'));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture',
  };
  const git = (...args) => command('git', args, { cwd: root, env });
  try {
    git('init', '--initial-branch=fixture');
    git('commit', '--allow-empty', '-m', 'fixture');
    git('tag', '-a', 'unrelated', '-m', 'unrelated');
    git('init', '--bare', join(root, 'remote.git'));
    git('remote', 'add', 'origin', join(root, 'remote.git'));
    git('config', 'push.followTags', 'true');
    git('push', '--no-follow-tags', '--porcelain', 'origin', 'HEAD:refs/heads/main');
    assert.equal(git('ls-remote', 'origin', 'refs/tags/*'), '');
    git('tag', 'selected');
    git(
      'push',
      '--no-follow-tags',
      '--porcelain',
      'origin',
      'refs/tags/selected:refs/tags/selected'
    );
    const refs = git('ls-remote', 'origin', 'refs/tags/*');
    assert.match(refs, /refs\/tags\/selected/);
    assert.doesNotMatch(refs, /unrelated/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const PREPARE_SCRIPT = resolve('scripts/release-prepare.mjs');
const NOTES_SCRIPT = resolve('scripts/release-notes.mjs');
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};

function makePrepareRepo(t, { annotatedPrev = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-prepare-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, 'origin.git');
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'release-notes'), { recursive: true });
  const git = (...args) => command('git', args, { cwd: repo, env: GIT_ENV });
  command('git', ['init', '--bare', origin], { env: GIT_ENV });
  git('init', '--initial-branch=dev');
  git('remote', 'add', 'origin', origin);
  writeFileSync(join(repo, 'release-notes/README.md'), '# Release Notes\n');
  writeFileSync(join(repo, 'release-notes/v0.2.0-breaking-list.txt'), 'draft-list\n');
  writeFileSync(
    join(repo, 'release-notes/v0.1.0-rc.8.md'),
    '## Changes since the previous candidate\n\n- Historic.\n\n## Known issues\n\n- Historic issue.\n'
  );
  git('add', '.');
  git('commit', '-m', 'chore: historic baseline');
  git('tag', 'v0.1.0-rc.8');
  writeFileSync(
    join(repo, 'release-notes/v0.2.0-rc.12.manifest.json'),
    '{\n  "migrationFree": false,\n  "configurationCompatible": false,\n  "retainedDataCompatible": false,\n  "provenance": "v0-2-0-rc-12-fresh-install-assessment"\n}\n'
  );
  writeFileSync(
    join(repo, 'release-notes/v0.2.0-rc.12.md'),
    '## Changes since the previous candidate\n\n- Prior candidate.\n\n## Known issues\n\nRetained known issue from rc.12.\n'
  );
  git('add', '.');
  git('commit', '-m', 'chore: publish rc.12');
  if (annotatedPrev) git('tag', '-a', 'v0.2.0-rc.12', '-m', 'rc.12');
  else git('tag', 'v0.2.0-rc.12');
  git('push', 'origin', 'HEAD:refs/heads/main', 'refs/tags/v0.1.0-rc.8', 'refs/tags/v0.2.0-rc.12');
  git('fetch', 'origin', 'main');
  const runPrepare = (args = [], env = GIT_ENV) =>
    spawnSync(
      process.execPath,
      [PREPARE_SCRIPT, '--tag', 'v0.2.0-rc.13', '--previous-tag', 'v0.2.0-rc.12', ...args],
      { cwd: repo, env, encoding: 'utf8' }
    );
  const runRmLine = (stderr) => {
    const line = stderr.split('\n').find((l) => l.startsWith('rm -- '));
    assert.ok(line, `expected rm -- line in: ${stderr}`);
    const r = spawnSync('bash', ['-c', line], { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  return { root, origin, repo, git, runPrepare, runRmLine };
}

function snapshotTree(dir, prefix = '') {
  const out = new Map();
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    if (entry.name === '.git') continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const [k, v] of snapshotTree(full, rel)) out.set(k, v);
    } else {
      out.set(rel, createHash('sha256').update(readFileSync(full)).digest('hex'));
    }
  }
  return out;
}

test('release preparation creates exclusively the two validated fresh-install files while leaving all other checkout bytes unchanged', (t) => {
  const { repo, git } = makePrepareRepo(t);
  git('commit', '--allow-empty', '-m', 'fix: repair retry handling');
  git('commit', '--allow-empty', '-m', 'feat!: require explicit upgrade section');
  git('commit', '--allow-empty', '-m', 'perf: reduce observation reads');
  git('commit', '--allow-empty', '-m', 'chore: internal comment cleanup');
  const before = snapshotTree(repo);
  const nonFresh = spawnSync(
    'pnpm',
    ['release:prepare', '--', '--tag', 'v0.2.1', '--previous-tag', 'v0.2.0-rc.12'],
    { cwd: process.cwd(), encoding: 'utf8' }
  );
  assert.notEqual(nonFresh.status, 0);
  assert.match(nonFresh.stderr, /docs\/cookbooks\/release\.md#prepare-the-release/);
  assert.deepEqual([...snapshotTree(repo)], [...before]);

  const ok = spawnSync(
    process.execPath,
    [PREPARE_SCRIPT, '--', '--tag', 'v0.2.0-rc.13', '--previous-tag', 'v0.2.0-rc.12'],
    { cwd: repo, env: GIT_ENV, encoding: 'utf8' }
  );
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /chore: internal comment cleanup/);
  const after = snapshotTree(repo);
  const added = [...after.keys()].filter((k) => !before.has(k));
  assert.deepEqual(added, [
    'release-notes/v0.2.0-rc.13.manifest.json',
    'release-notes/v0.2.0-rc.13.md',
  ]);
  for (const [k, v] of before) assert.equal(after.get(k), v, k);
  const check = spawnSync(
    process.execPath,
    [NOTES_SCRIPT, '--check', '--repo-root', repo, '--tag', 'v0.2.0-rc.13'],
    { encoding: 'utf8' }
  );
  assert.equal(check.status, 0, check.stderr);
  assert.equal(readReleaseAssessment(repo, 'v0.2.0-rc.13').configurationCompatible, false);
  const notes = readFileSync(join(repo, 'release-notes/v0.2.0-rc.13.md'), 'utf8');
  assert.ok(notes.indexOf('feat!:') < notes.indexOf('fix:'));
  assert.doesNotMatch(notes, /chore: internal comment cleanup/);
  assert.match(notes, /Retained known issue from rc\.12\./);
});

test('release preparation refuses existing target files, partial manifests, dangling symlinks, tagged targets, untagged drafts, and half-write failures with an executable rm command', (t) => {
  const { repo, origin, git, runPrepare, runRmLine } = makePrepareRepo(t);
  git('commit', '--allow-empty', '-m', `feat: ${'x'.repeat(1300)}`);
  const md = join(repo, 'release-notes/v0.2.0-rc.13.md');
  const mf = join(repo, 'release-notes/v0.2.0-rc.13.manifest.json');

  writeFileSync(md, 'kept-notes\n');
  let r = runPrepare();
  assert.notEqual(r.status, 0);
  assert.equal(readFileSync(md, 'utf8'), 'kept-notes\n');
  assert.equal(existsSync(mf), false);
  runRmLine(r.stderr);
  assert.equal(runPrepare().status, 0);
  rmSync(md);
  rmSync(mf);

  writeFileSync(mf, '{"kept":true}\n');
  r = runPrepare();
  assert.notEqual(r.status, 0);
  assert.equal(readFileSync(mf, 'utf8'), '{"kept":true}\n');
  assert.equal(existsSync(md), false);
  runRmLine(r.stderr);
  assert.equal(runPrepare().status, 0);
  rmSync(md);
  rmSync(mf);

  symlinkSync('missing-target', md);
  r = runPrepare();
  assert.notEqual(r.status, 0);
  assert.equal(lstatSync(md).isSymbolicLink(), true);
  assert.equal(existsSync(mf), false);
  runRmLine(r.stderr);
  assert.equal(runPrepare().status, 0);
  rmSync(md);
  rmSync(mf);

  writeFileSync(md, 'tagged-notes\n');
  git('tag', 'v0.2.0-rc.13');
  r = runPrepare();
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.stderr, /^rm -- /m);
  assert.equal(readFileSync(md, 'utf8'), 'tagged-notes\n');
  git('push', 'origin', 'refs/tags/v0.2.0-rc.13');
  git('tag', '-d', 'v0.2.0-rc.13');
  r = runPrepare();
  assert.notEqual(r.status, 0);
  assert.equal(readFileSync(md, 'utf8'), 'tagged-notes\n');
  command('git', ['--git-dir', origin, 'tag', '-d', 'v0.2.0-rc.13']);
  rmSync(md);

  const older = join(repo, 'release-notes/v0.2.0-rc.99.md');
  writeFileSync(older, 'older-draft\n');
  r = runPrepare();
  assert.notEqual(r.status, 0);
  assert.equal(readFileSync(older, 'utf8'), 'older-draft\n');
  assert.equal(existsSync(mf), false);
  runRmLine(r.stderr);
  assert.equal(runPrepare().status, 0);
  rmSync(md);
  rmSync(mf);

  const rootSentinel = join(repo, 'old.md');
  const spacedDraft = join(repo, 'release-notes/v0.2.0-rc.13 old.md');
  writeFileSync(rootSentinel, 'keep-root-sentinel\n');
  writeFileSync(spacedDraft, 'spaced-draft\n');
  r = runPrepare();
  assert.notEqual(r.status, 0);
  runRmLine(r.stderr);
  assert.equal(readFileSync(rootSentinel, 'utf8'), 'keep-root-sentinel\n');
  assert.equal(existsSync(spacedDraft), false);
  assert.equal(runPrepare().status, 0);
  rmSync(md);
  rmSync(mf);

  const zero = spawnSync(
    'bash',
    [
      '-c',
      'ulimit -f 0 && exec "$@"',
      '--',
      process.execPath,
      PREPARE_SCRIPT,
      '--tag',
      'v0.2.0-rc.13',
      '--previous-tag',
      'v0.2.0-rc.12',
    ],
    { cwd: repo, env: GIT_ENV, encoding: 'utf8' }
  );
  assert.notEqual(zero.status, 0);
  assert.match(zero.stderr, /release-notes\/v0\.2\.0-rc\.13\.manifest\.json/);
  assert.match(zero.stderr, /created by this call/);
  runRmLine(zero.stderr);
  assert.equal(runPrepare().status, 0);
  rmSync(md);
  rmSync(mf);

  const half = spawnSync(
    'bash',
    [
      '-c',
      'ulimit -f 1 && exec "$@"',
      '--',
      process.execPath,
      PREPARE_SCRIPT,
      '--tag',
      'v0.2.0-rc.13',
      '--previous-tag',
      'v0.2.0-rc.12',
    ],
    { cwd: repo, env: GIT_ENV, encoding: 'utf8' }
  );
  assert.notEqual(half.status, 0);
  assert.equal(existsSync(mf), true);
  assert.match(half.stderr, /release-notes\/v0\.2\.0-rc\.13\.manifest\.json/);
  assert.match(half.stderr, /release-notes\/v0\.2\.0-rc\.13\.md/);
  runRmLine(half.stderr);
  assert.equal(runPrepare().status, 0);
  rmSync(md);
  rmSync(mf);

  const fifo = join(repo, '.git/plan-fifo');
  command('mkfifo', [fifo]);
  const runFifoRace = (writeExternal) =>
    spawnSync(
      'bash',
      [
        '-c',
        `( exec 3>"${fifo}"; ${writeExternal}; exec 3>&- ) & wp=$!; "${process.execPath}" "${PREPARE_SCRIPT}" --tag v0.2.0-rc.13 --previous-tag v0.2.0-rc.12 --plan "${fifo}"; rc=$?; kill "$wp" 2>/dev/null || true; wait "$wp" 2>/dev/null || true; exit "$rc"`,
      ],
      { cwd: repo, env: GIT_ENV, encoding: 'utf8' }
    );

  const pairRace = runFifoRace(`printf 'ext-mf\\n' > "${mf}"; printf 'ext-md\\n' > "${md}"`);
  assert.notEqual(pairRace.status, 0);
  assert.equal(readFileSync(mf, 'utf8'), 'ext-mf\n');
  assert.equal(readFileSync(md, 'utf8'), 'ext-md\n');
  assert.match(pairRace.stderr, /no files created by this call/);
  assert.match(pairRace.stderr, /inspect and reconcile/);
  assert.doesNotMatch(pairRace.stderr, /^rm -- /m);
  rmSync(mf);
  rmSync(md);

  const mfRace = runFifoRace(`printf 'ext-only-mf\\n' > "${mf}"`);
  assert.notEqual(mfRace.status, 0);
  assert.equal(readFileSync(mf, 'utf8'), 'ext-only-mf\n');
  assert.equal(existsSync(md), false);
  assert.match(mfRace.stderr, /no files created by this call/);
  assert.match(mfRace.stderr, /inspect and reconcile/);
  assert.doesNotMatch(mfRace.stderr, /^rm -- /m);
  rmSync(mf);

  const mdRace = runFifoRace(`printf 'ext-only-md\\n' > "${md}"`);
  assert.notEqual(mdRace.status, 0);
  assert.equal(readFileSync(md, 'utf8'), 'ext-only-md\n');
  assert.match(
    mdRace.stderr,
    /\(EEXIST; created by this call: release-notes\/v0\.2\.0-rc\.13\.manifest\.json\)/
  );
  assert.doesNotMatch(mdRace.stderr, /^rm -- .*v0\.2\.0-rc\.13\.md/m);
  assert.match(mdRace.stderr, /inspect and reconcile/);
  runRmLine(mdRace.stderr);
  assert.equal(existsSync(mf), false);
  assert.equal(readFileSync(md, 'utf8'), 'ext-only-md\n');
  rmSync(md);
  assert.equal(runPrepare().status, 0);
});

test('release preparation and commitAt resolve full tag refs, annotated tags, short landed_sha prefixes, plan privacy, and origin ancestry mismatches', (t) => {
  const { root, repo, origin, git, runPrepare } = makePrepareRepo(t, { annotatedPrev: true });
  git('commit', '--allow-empty', '-m', 'feat: first landed change');
  const c1 = commitAt('HEAD', { cwd: repo });
  git('commit', '--allow-empty', '-m', 'fix: second landed change');
  const c2 = commitAt('HEAD', { cwd: repo });
  git('branch', 'v0.2.0-rc.12', c2);
  git('branch', c1.slice(0, 8), c2);
  git('branch', 'deadbeef', c2);
  assert.equal(commitAt(c1.slice(0, 8), { cwd: repo }), c1);
  assert.throws(() => commitAt('deadbeef', { cwd: repo }));

  const planFile = join(root, 'plan.jsonl');
  writeFileSync(
    planFile,
    [
      JSON.stringify({
        id: 'PRIV_ID_JOINED',
        state: 'done',
        title: 'PRIV_TITLE_JOINED',
        owner: 'PRIV_OWNER_SECRET',
        notes: ['PRIV_NOTE_SECRET'],
        result: 'PRIV_RESULT_SECRET',
        done: 'PRIV_DONE_SECRET',
        landed_sha: c1.slice(0, 8),
      }),
      JSON.stringify({
        id: 'PRIV_OPEN_ROW',
        state: 'doing',
        title: 'PRIV_OPEN_TITLE',
        landed_sha: c2.slice(0, 8),
      }),
      JSON.stringify({
        id: 'PRIV_NONCANON_ROW',
        state: 'done',
        title: 'PRIV_NONCANON_TITLE',
        landed_sha: `${c2.slice(0, 8)} (historical note PRIV_NONCANON_SECRET)`,
      }),
      JSON.stringify({
        id: 'PRIV_DEAD_ROW',
        state: 'done',
        title: 'PRIV_DEAD_TITLE',
        landed_sha: 'deadbeef',
      }),
      JSON.stringify({
        id: 'PRIV_PROSE_ONLY',
        state: 'done',
        title: `Mentions ${c1}`,
        notes: [c1],
      }),
    ].join('\n')
  );
  const prevAnnotatedSha = command('git', ['rev-parse', 'refs/tags/v0.2.0-rc.12'], { cwd: repo });
  const raceStub = join(root, 'race-ssh.sh');
  writeFileSync(
    raceStub,
    `#!/usr/bin/env bash\nif [ "$1" = "-G" ]; then exit 255; fi\ngit -C "${repo}" tag -f v0.2.0-rc.12 refs/tags/v0.1.0-rc.8 >/dev/null 2>&1\nexec sh -c "\${@: -1}"\n`
  );
  chmodSync(raceStub, 0o755);
  git('remote', 'set-url', 'origin', `ssh://stub${origin}`);
  const ok = runPrepare(['--plan', planFile], { ...GIT_ENV, GIT_SSH_COMMAND: raceStub });
  git('remote', 'set-url', 'origin', origin);
  command('git', ['update-ref', 'refs/tags/v0.2.0-rc.12', prevAnnotatedSha], { cwd: repo });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Plan row: PRIV_ID_JOINED: PRIV_TITLE_JOINED/);
  assert.doesNotMatch(ok.stdout, /Plan row: PRIV_OPEN_ROW|Plan row: PRIV_NONCANON_ROW/);
  assert.doesNotMatch(
    ok.stdout,
    /PRIV_NOTE_SECRET|PRIV_DEAD_ROW|PRIV_PROSE_ONLY|PRIV_NONCANON_SECRET/
  );
  const notes = readFileSync(join(repo, 'release-notes/v0.2.0-rc.13.md'), 'utf8');
  const manifest = readFileSync(join(repo, 'release-notes/v0.2.0-rc.13.manifest.json'), 'utf8');
  assert.match(notes, /feat: first landed change/);
  assert.match(notes, /fix: second landed change/);
  assert.match(notes, /Retained known issue from rc\.12\./);
  assert.doesNotMatch(notes, /Historic issue\./);
  assert.doesNotMatch(notes + manifest, /PRIV_/);
  rmSync(join(repo, 'release-notes/v0.2.0-rc.13.md'));
  rmSync(join(repo, 'release-notes/v0.2.0-rc.13.manifest.json'));

  command('git', ['--git-dir', origin, 'tag', '-f', 'v0.2.0-rc.12', 'refs/tags/v0.1.0-rc.8']);
  const movedTag = runPrepare();
  assert.notEqual(movedTag.status, 0);
  assert.match(movedTag.stderr, new RegExp(prevAnnotatedSha));
  assert.match(movedTag.stderr, /SUPERVISOR/);
  command('git', ['--git-dir', origin, 'update-ref', 'refs/tags/v0.2.0-rc.12', prevAnnotatedSha]);

  const side = join(root, 'side');
  command('git', ['clone', origin, side], { env: GIT_ENV });
  command('git', ['checkout', '--orphan', 'diverged-tag'], { cwd: side, env: GIT_ENV });
  command('git', ['commit', '--allow-empty', '-m', 'chore: orphan tag'], {
    cwd: side,
    env: GIT_ENV,
  });
  command('git', ['tag', 'v0.2.0-rc.11'], { cwd: side, env: GIT_ENV });
  command('git', ['push', 'origin', 'refs/tags/v0.2.0-rc.11'], { cwd: side, env: GIT_ENV });
  git('fetch', 'origin', 'refs/tags/v0.2.0-rc.11:refs/tags/v0.2.0-rc.11');
  const nonAncestorTag = spawnSync(
    process.execPath,
    [PREPARE_SCRIPT, '--tag', 'v0.2.0-rc.13', '--previous-tag', 'v0.2.0-rc.11'],
    { cwd: repo, env: GIT_ENV, encoding: 'utf8' }
  );
  assert.notEqual(nonAncestorTag.status, 0);
  assert.match(nonAncestorTag.stderr, /SUPERVISOR/);
  command('git', ['checkout', '-B', 'main', 'origin/main'], { cwd: side, env: GIT_ENV });
  command('git', ['commit', '--allow-empty', '-m', 'fix: hotfix on main'], {
    cwd: side,
    env: GIT_ENV,
  });
  command('git', ['push', 'origin', 'HEAD:refs/heads/main'], { cwd: side, env: GIT_ENV });
  const staleMain = runPrepare();
  assert.notEqual(staleMain.status, 0);
  assert.match(staleMain.stderr, /git fetch origin main && git merge FETCH_HEAD/);
});

test('release preparation retries transient origin reads up to three attempts and command enforces SIGKILL deadlines', (t) => {
  const { root, repo, origin, git, runPrepare } = makePrepareRepo(t);
  git('commit', '--allow-empty', '-m', 'feat: retry verification');
  git('remote', 'set-url', 'origin', `ssh://stub${origin}`);
  const countFile = join(root, 'ssh-count');
  const stub = join(root, 'ssh-stub.sh');
  writeFileSync(
    stub,
    `#!/usr/bin/env bash\nif [ "$1" = "-G" ]; then exit 255; fi\nn=$(cat "${countFile}" 2>/dev/null || echo 0)\nn=$((n + 1))\necho "$n" > "${countFile}"\nif [ "$n" -le "$FAIL_UNTIL" ]; then exit 255; fi\nexec sh -c "\${@: -1}"\n`
  );
  chmodSync(stub, 0o755);

  writeFileSync(countFile, '0');
  const retryOk = runPrepare([], { ...GIT_ENV, GIT_SSH_COMMAND: stub, FAIL_UNTIL: '1' });
  assert.equal(retryOk.status, 0, retryOk.stderr);
  assert.equal(readFileSync(countFile, 'utf8').trim(), '2');
  rmSync(join(repo, 'release-notes/v0.2.0-rc.13.md'));
  rmSync(join(repo, 'release-notes/v0.2.0-rc.13.manifest.json'));

  writeFileSync(countFile, '0');
  const retryFail = runPrepare([], { ...GIT_ENV, GIT_SSH_COMMAND: stub, FAIL_UNTIL: '3' });
  assert.notEqual(retryFail.status, 0);
  assert.equal(readFileSync(countFile, 'utf8').trim(), '3');
  assert.match(retryFail.stderr, /origin not readable after 3 attempts/);
  assert.equal(existsSync(join(repo, 'release-notes/v0.2.0-rc.13.manifest.json')), false);

  const marker = join(root, 'sigterm-ignored-marker');
  assert.throws(
    () =>
      command(
        process.execPath,
        [
          '-e',
          `process.on('SIGTERM', () => {}); setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'late'), 5000);`,
        ],
        { timeout: 200 }
      ),
    /Release observation failed/
  );
  assert.equal(existsSync(marker), false);

  const ghDir = join(root, 'gh-bin');
  mkdirSync(ghDir);
  writeFileSync(
    join(ghDir, 'gh'),
    '#!/usr/bin/env bash\nif [[ "$2" == *"/issues?"* ]]; then echo \'[[{"number":1,"title":"Open issue","body":"detail","state":"open","updated_at":"2026-12-01T00:00:00Z","closed_at":null,"labels":[{"name":"release-blocker"}]}]]\'; else echo \'[[{"name":"release-blocker"}]]\'; fi\n'
  );
  chmodSync(join(ghDir, 'gh'), 0o755);
  const snapOut = join(root, 'observed-issues.json');
  const coordScript = resolve('scripts/release-coordinate.mjs');
  const snapRun = spawnSync(
    process.execPath,
    [coordScript, '--repository', 'lingkaix/openkit', '--observe-issues', snapOut],
    { env: { ...process.env, PATH: `${ghDir}:${process.env.PATH}` }, encoding: 'utf8' }
  );
  assert.equal(snapRun.status, 0, snapRun.stderr);
  const admissionIn = join(root, 'admission-in.json');
  writeFileSync(
    admissionIn,
    JSON.stringify({
      triage: { issues: [{ number: 1, state: 'open', applicable: true, blocker: true }] },
    })
  );
  const hashRun = spawnSync(
    process.execPath,
    [coordScript, '--input', admissionIn, '--issue-review-hash', snapOut],
    { encoding: 'utf8' }
  );
  assert.equal(hashRun.status, 0, hashRun.stderr);
  assert.match(hashRun.stdout.trim(), /^[a-f0-9]{64}$/);
});

test('named candidate verification binds exact grant, SHA-derived inputs and catalog, App-to-Worker identity, build-mode Golden attempt, and never lists runs on publication paths', async (t) => {
  const preflightMod = await import('../scripts/release-preflight.mjs');
  const evidenceMod = await import('../scripts/release-registry-evidence.mjs');
  const observeMod = await import('../scripts/release-observe.mjs');
  const candidateMod = await import('../scripts/release-candidate.mjs');
  const pubCheckMod = await import('../scripts/release-publication-check.mjs');

  const repository = 'example/openkit';
  const tag = 'v0.2.0-rc.13';
  const repoDir = mkdtempSync(join(tmpdir(), 'openkit-named-candidate-repo-'));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));
  mkdirSync(join(repoDir, '.github/workflows'), { recursive: true });
  mkdirSync(join(repoDir, 'scripts'), { recursive: true });
  mkdirSync(join(repoDir, 'containers'), { recursive: true });
  writeFileSync(
    join(repoDir, '.github/workflows/ci.yml'),
    'jobs:\n  publish-container-images:\n    run: scripts/pub.mjs\n  github-release:\n    run: scripts/pub.mjs\n  verify-release:\n    run: scripts/pub.mjs\n'
  );
  writeFileSync(join(repoDir, 'scripts/pub.mjs'), 'export const pub = true;\n');
  const fixtureCatalog = [
    {
      id: 'app',
      repository: 'openkit-app',
      kind: 'app',
      release: true,
      platforms: ['linux/amd64', 'linux/arm64'],
    },
    {
      id: 'worker-common',
      repository: 'openkit-worker-common',
      kind: 'worker',
      release: true,
      platforms: ['linux/amd64', 'linux/arm64'],
    },
    {
      id: 'worker-runtimes',
      repository: 'openkit-worker-runtimes',
      kind: 'worker',
      release: true,
      platforms: ['linux/amd64', 'linux/arm64'],
    },
  ];
  writeFileSync(
    join(repoDir, 'containers/images.json'),
    JSON.stringify({ images: fixtureCatalog })
  );
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const git = (...args) =>
    execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', env: gitEnv }).trim();
  git('init', '-q', '--initial-branch=dev');
  git('add', '.');
  git('commit', '-q', '-m', 'chore: fixture release commit');
  const sha = git('rev-parse', 'HEAD');
  // Corrupt the working-tree catalog after committing to prove readNamedCandidate reads strictly from sha, never cwd.
  writeFileSync(join(repoDir, 'containers/images.json'), '{"images":[]}');
  const realInputs = pubCheckMod.publicationInputsAt(repoDir, sha).sha256;
  const realCatalog = fixtureCatalog;

  // 1. Grant parser covers both direct stable and prerelease formats and refuses mismatches.
  assert.deepEqual(preflightMod.parseReleaseGrant('v0.2.0', sha, `v0.2.0@${sha}:41:2`), {
    kind: 'direct-stable',
    runId: 41,
    attempt: 2,
  });
  assert.deepEqual(preflightMod.parseReleaseGrant(tag, sha, `${tag}@${sha}:401:1:golden:501:1`), {
    kind: 'prerelease',
    runId: 401,
    attempt: 1,
    goldenRunId: 501,
    goldenAttempt: 1,
  });
  for (const bad of [
    '',
    undefined,
    `${tag}@${sha}:401:1`,
    `v0.2.0-rc.12@${sha}:401:1:golden:501:1`,
    `${tag}@${'0'.repeat(40)}:401:1:golden:501:1`,
    `${tag}@${sha}:0:1:golden:501:1`,
    `${tag}@${sha}:401:1:golden:501:0`,
  ]) {
    assert.throws(() => preflightMod.parseReleaseGrant(tag, sha, bad));
  }
  assert.throws(() =>
    preflightMod.parseReleaseGrant('v0.2.0', sha, `v0.2.0@${sha}:41:1:golden:501:1`)
  );

  // 2. Build fixture records matching the real SHA-derived catalog and inputs (including App-to-Worker binding).
  const requiredNames = [
    ...candidateJobs,
    'Prerelease registry admission',
    ...realCatalog.map((i) => `Candidate index (${i.id})`),
  ];
  const makeCiRun = (id = 401, override = {}) => ({
    id,
    run_attempt: 1,
    repository: { full_name: repository },
    head_sha: sha,
    head_branch: 'dev',
    event: 'workflow_dispatch',
    status: 'completed',
    conclusion: 'success',
    path: '.github/workflows/ci.yml',
    ...override,
  });
  const makeCiJobs = (attempt = 1) =>
    requiredNames.map((name, idx) => ({
      id: idx + 1,
      name,
      run_attempt: attempt,
      status: 'completed',
      conclusion: 'success',
    }));
  const makeGoldenRun = (id = 501, override = {}) => ({
    id,
    run_attempt: 1,
    repository: { full_name: repository },
    head_sha: sha,
    head_branch: 'dev',
    event: 'workflow_dispatch',
    status: 'completed',
    conclusion: 'success',
    path: '.github/workflows/golden-path.yml',
    ...override,
  });
  const makeGoldenJobs = (attempt = 1, amdConclusion = 'success', armConclusion = 'success') => [
    {
      id: 101,
      name: 'Fresh install, Turn, restart, Turn (amd64)',
      run_attempt: attempt,
      status: 'completed',
      conclusion: 'success',
      steps: [
        {
          name: 'Build the App and real Worker image',
          status: 'completed',
          conclusion: amdConclusion,
        },
        { name: 'Build the native NanoHost', status: 'completed', conclusion: amdConclusion },
      ],
    },
    {
      id: 102,
      name: 'Fresh install, Turn, restart, Turn (arm64)',
      run_attempt: attempt,
      status: 'completed',
      conclusion: 'success',
      steps: [
        {
          name: 'Build the App and real Worker image',
          status: 'completed',
          conclusion: armConclusion,
        },
        { name: 'Build the native NanoHost', status: 'completed', conclusion: armConclusion },
      ],
    },
  ];
  const makeRegistryRecord = ({
    runId = 401,
    attempt = 1,
    recordTag = tag,
    recordRepo = repository,
    inputs = realInputs,
    wrongWorkerRef = false,
  } = {}) => {
    const workerRuntimesIndex = `sha256:${'3'.repeat(64)}`;
    const workerRuntimesAmd = `sha256:${'a'.repeat(64)}`;
    const workerRuntimesArm = `sha256:${'b'.repeat(64)}`;
    const expectedWorkerImage = {
      reference: `ghcr.io/${recordRepo.split('/')[0]}/openkit-worker-runtimes@${wrongWorkerRef ? `sha256:${'9'.repeat(64)}` : workerRuntimesIndex}`,
      platforms: [
        { platform: 'linux/amd64', digest: workerRuntimesAmd },
        { platform: 'linux/arm64', digest: workerRuntimesArm },
      ],
    };
    const images = realCatalog.map((def, idx) => {
      const idxDigest =
        def.id === 'worker-runtimes' ? workerRuntimesIndex : `sha256:${String(idx + 1).repeat(64)}`;
      const amdDigest =
        def.id === 'worker-runtimes' ? workerRuntimesAmd : `sha256:${String(idx + 4).repeat(64)}`;
      const armDigest =
        def.id === 'worker-runtimes' ? workerRuntimesArm : `sha256:${String(idx + 7).repeat(64)}`;
      const coord = `ghcr.io/${recordRepo.split('/')[0]}/${def.repository}`;
      const mkPlatform = (platform, digest) => ({
        platform,
        digest,
        labels: {
          'org.opencontainers.image.source': `https://github.com/${recordRepo}`,
          'org.opencontainers.image.revision': sha,
          'org.opencontainers.image.version': recordTag.slice(1),
        },
        ...(def.kind === 'app'
          ? {
              appIdentity: {
                releaseTag: recordTag,
                sourceCommit: sha,
                workerImage: expectedWorkerImage,
              },
            }
          : {}),
        smoke: { sha, digest, conclusion: 'success' },
      });
      return {
        candidate: {
          schemaVersion: 1,
          repository: recordRepo,
          sha,
          tag: recordTag,
          inputs,
          provenance: { runId, attempt },
          id: def.id,
          image: coord,
          digest: idxDigest,
          platforms: [mkPlatform('linux/amd64', amdDigest), mkPlatform('linux/arm64', armDigest)],
        },
        inspectedDigest: idxDigest,
        index: {
          manifests: [
            { digest: amdDigest, platform: { os: 'linux', architecture: 'amd64' } },
            { digest: armDigest, platform: { os: 'linux', architecture: 'arm64' } },
          ],
        },
        state: { present: false, digest: '', latestBefore: '' },
      };
    });
    return {
      schemaVersion: 1,
      repository: recordRepo,
      sha,
      tag: recordTag,
      inputs,
      provenance: { runId, attempt },
      candidate: { runId, attempt },
      inspectionStartedAt: '2027-01-02T10:00:00Z',
      checkedAt: '2027-01-02T10:01:00Z',
      images,
    };
  };

  // Optional window in validateRegistryEvidence: omitted passes; partial or malformed refuses.
  const baseRec = makeRegistryRecord();
  const baseCtx = {
    repository,
    source: sha,
    tag,
    inputs: realInputs,
    candidate: { runId: 401, attempt: 1, jobs: makeCiJobs(1) },
    registry: { runId: 401, attempt: 1 },
    images: realCatalog,
  };
  assert.equal(evidenceMod.validateRegistryEvidence(baseRec, baseCtx), baseRec);
  for (const badWindow of [
    { notBefore: '2027-01-02T09:00:00Z' },
    { validUntil: '2027-01-02T12:00:00Z' },
    { notBefore: 'bad', validUntil: '2027-01-02T12:00:00Z' },
    { notBefore: '2027-01-02T09:00:00Z', validUntil: 'bad' },
  ]) {
    assert.throws(() =>
      evidenceMod.validateRegistryEvidence(baseRec, { ...baseCtx, ...badWindow })
    );
  }

  // 3. Harness where any /workflows/*/runs listing throws on publication paths.
  const makeDeps = ({
    allowList = false,
    ciRuns = [makeCiRun(401), makeCiRun(402)],
    goldenRuns = [makeGoldenRun(501), makeGoldenRun(502), makeGoldenRun(503), makeGoldenRun(504)],
    goldenJobsById = {
      501: makeGoldenJobs(1, 'success', 'success'),
      502: makeGoldenJobs(1, 'skipped', 'skipped'),
      503: makeGoldenJobs(1, 'success', 'skipped'),
      504: makeGoldenJobs(1, 'skipped', 'success'),
    },
    registryByRun = {},
    artifactOverride = {},
    failReadRunIds = new Set(),
    onLiveInspect,
    liveOverride,
  } = {}) => {
    const ciMap = new Map(ciRuns.map((r) => [r.id, r]));
    const goldenMap = new Map(goldenRuns.map((r) => [r.id, r]));
    const downloadedArtifacts = [];
    const read = (endpoint) => {
      if (/\/workflows\/[^/]+\/runs\b/.test(endpoint)) {
        if (!allowList) throw Error(`Publication path must never list runs: ${endpoint}`);
        if (endpoint.includes('/workflows/ci.yml/runs'))
          return [{ total_count: ciMap.size, workflow_runs: [...ciMap.values()] }];
        if (endpoint.includes('/workflows/golden-path.yml/runs'))
          return [{ total_count: goldenMap.size, workflow_runs: [...goldenMap.values()] }];
      }
      const runMatch = endpoint.match(new RegExp(`^repos/${repository}/actions/runs/(\\d+)$`));
      if (runMatch) {
        const id = Number(runMatch[1]);
        if (failReadRunIds.has(id)) throw Error(`API read failed for run ${id}`);
        if (ciMap.has(id)) return ciMap.get(id);
        if (goldenMap.has(id)) return goldenMap.get(id);
      }
      const jobsMatch = endpoint.match(
        new RegExp(`^repos/${repository}/actions/runs/(\\d+)/attempts/(\\d+)/jobs\\?`)
      );
      if (jobsMatch) {
        const id = Number(jobsMatch[1]);
        const att = Number(jobsMatch[2]);
        if (goldenMap.has(id)) {
          const jobs = goldenJobsById[id] ?? makeGoldenJobs(att);
          return [{ total_count: jobs.length, jobs }];
        }
        const jobs = makeCiJobs(att);
        return [{ total_count: jobs.length, jobs }];
      }
      const artMatch = endpoint.match(
        new RegExp(`^repos/${repository}/actions/runs/(\\d+)/artifacts\\?`)
      );
      if (artMatch) {
        const id = Number(artMatch[1]);
        if (artifactOverride[id] === null) return [{ total_count: 0, artifacts: [] }];
        const r = ciMap.get(id);
        return [
          {
            total_count: 1,
            artifacts: [
              {
                id: 9000 + id,
                name: `registry-admission-${r?.run_attempt ?? 1}`,
                expired: false,
                workflow_run: { id, head_sha: sha },
                ...(artifactOverride[id] ?? {}),
              },
            ],
          },
        ];
      }
      throw Error(`Unexpected endpoint: ${endpoint}`);
    };
    const run = (exe, args, opts) => {
      if (exe === 'git') return observeMod.command(exe, args, opts);
      if (exe === 'gh' && args[0] === 'run' && args[1] === 'download') {
        const id = Number(args[2]);
        const name = args[args.indexOf('--name') + 1];
        const dir = args[args.indexOf('--dir') + 1];
        downloadedArtifacts.push(name);
        const rec =
          registryByRun[id] ??
          makeRegistryRecord({ runId: id, attempt: ciMap.get(id)?.run_attempt ?? 1 });
        writeFileSync(join(dir, 'registry-admission.json'), JSON.stringify(rec));
        return '';
      }
      throw Error(`Unexpected command: ${exe} ${args.join(' ')}`);
    };
    const inspectLiveIndex = (img, digest) => {
      onLiveInspect?.({ ciMap, goldenMap });
      if (liveOverride) return liveOverride(img, digest);
      const rec = makeRegistryRecord();
      const entry = rec.images.find(
        (e) => e.candidate.image === img && e.candidate.digest === digest
      );
      if (!entry) throw Error(`Missing live index for ${img}@${digest}`);
      return entry.index;
    };
    return { read, run, inspectLiveIndex, pauseMs: 0, downloadedArtifacts, ciMap, goldenMap };
  };

  // Named 401:1 passes even when newer 402 exists and working-tree containers/images.json is corrupted; never calls /workflows/*/runs.
  const named = evidenceMod.readNamedCandidate(
    { repository, tag, sha, runId: 401, attempt: 1, branch: 'dev', repoRoot: repoDir },
    makeDeps()
  );
  assert.equal(named.runId, 401);
  assert.equal(named.attempt, 1);
  assert.equal(named.inputs, realInputs);

  // Named 402 failing (API fault, missing/expired artifact, wrong inputs, wrong App-to-Worker binding, changed attempt) refuses and never falls back to 401.
  assert.throws(() =>
    evidenceMod.readNamedCandidate(
      { repository, tag, sha, runId: 402, attempt: 1, repoRoot: repoDir },
      makeDeps({ failReadRunIds: new Set([402]) })
    )
  );
  assert.throws(() =>
    evidenceMod.readNamedCandidate(
      { repository, tag, sha, runId: 402, attempt: 1, repoRoot: repoDir },
      makeDeps({ artifactOverride: { 402: null } })
    )
  );
  assert.throws(() =>
    evidenceMod.readNamedCandidate(
      { repository, tag, sha, runId: 402, attempt: 1, repoRoot: repoDir },
      makeDeps({ artifactOverride: { 402: { expired: true } } })
    )
  );
  assert.throws(
    () =>
      evidenceMod.readNamedCandidate(
        { repository, tag, sha, runId: 401, attempt: 1, repoRoot: repoDir },
        makeDeps({
          registryByRun: { 401: makeRegistryRecord({ runId: 401, inputs: 'f'.repeat(64) }) },
        })
      ),
    /registry evidence|proved inputs/i
  );
  assert.throws(
    () =>
      evidenceMod.readNamedCandidate(
        { repository, tag, sha, runId: 401, attempt: 1, repoRoot: repoDir },
        makeDeps({
          registryByRun: { 401: makeRegistryRecord({ runId: 401, wrongWorkerRef: true }) },
        })
      ),
    /Worker image binding mismatch/i
  );
  // Newer green CI attempt 2 or Golden attempt 2 refuses a grant pinned to attempt 1.
  assert.throws(
    () =>
      evidenceMod.readNamedCandidate(
        { repository, tag, sha, runId: 401, attempt: 1, repoRoot: repoDir },
        makeDeps({ ciRuns: [makeCiRun(401, { run_attempt: 2 })] })
      ),
    /attempt/i
  );
  assert.throws(
    () =>
      observeMod.observeGoldenBuildRun(
        { repository, sha, runId: 501, expectedAttempt: 1 },
        makeDeps({ goldenRuns: [makeGoldenRun(501, { run_attempt: 2 })] })
      ),
    /attempt/i
  );
  assert.throws(
    () =>
      observeMod.observeGoldenBuildRun(
        { repository, sha, runId: 502, expectedAttempt: 1 },
        makeDeps()
      ),
    /Build-mode|Golden/i
  );
  // Both Golden architectures must build: amd64-built + arm64-skipped (and the reverse) are refused independently.
  for (const mixedId of [503, 504]) {
    assert.throws(
      () =>
        observeMod.observeGoldenBuildRun(
          { repository, sha, runId: mixedId, expectedAttempt: 1 },
          makeDeps()
        ),
      /Build-mode|Golden/i
    );
  }
  // Attempt advancing during live GHCR inspect refuses.
  assert.throws(
    () =>
      evidenceMod.readNamedCandidate(
        { repository, tag, sha, runId: 401, attempt: 1, repoRoot: repoDir },
        makeDeps({
          onLiveInspect: ({ ciMap }) => {
            ciMap.set(
              401,
              makeCiRun(401, { run_attempt: 2, status: 'in_progress', conclusion: null })
            );
          },
        })
      ),
    /attempt|changed/i
  );

  // fetchCandidate writes app.json directly from registry record (zero per-image artifact download) and refuses missing pins.
  const fetchDir = mkdtempSync(join(tmpdir(), 'openkit-named-fetch-'));
  try {
    const fetchDeps = makeDeps();
    const fetched = candidateMod.fetchCandidate(
      {
        identity: { repository, sha, inputs: realInputs },
        tag,
        image: realCatalog.find((i) => i.id === 'app'),
        directory: fetchDir,
        runId: 401,
        attempt: 1,
        goldenRunId: 501,
        goldenAttempt: 1,
        repoRoot: repoDir,
      },
      fetchDeps
    );
    assert.equal(fetched.proof.runId, 401);
    assert.equal(fetched.proof.goldenRunId, 501);
    assert.deepEqual(fetchDeps.downloadedArtifacts, ['registry-admission-1']);
    assert.equal(
      JSON.parse(readFileSync(join(fetchDir, 'app.json'), 'utf8')).digest,
      fetched.record.digest
    );
    for (const omitted of [
      { runId: undefined, attempt: 1, goldenRunId: 501, goldenAttempt: 1 },
      { runId: 401, attempt: undefined, goldenRunId: 501, goldenAttempt: 1 },
      { runId: 401, attempt: 1, goldenRunId: undefined, goldenAttempt: 1 },
      { runId: 401, attempt: 1, goldenRunId: 501, goldenAttempt: undefined },
    ]) {
      assert.throws(() =>
        candidateMod.fetchCandidate(
          {
            identity: { repository, sha, inputs: realInputs },
            tag,
            image: realCatalog.find((i) => i.id === 'app'),
            directory: fetchDir,
            repoRoot: repoDir,
            ...omitted,
          },
          makeDeps()
        )
      );
    }
  } finally {
    rmSync(fetchDir, { recursive: true, force: true });
  }

  // Main-push skip (isCandidateAlreadyAdmitted) is the sole search consumer.
  assert.equal(
    evidenceMod.isCandidateAlreadyAdmitted(
      { repository, tag, sha, repoRoot: repoDir },
      makeDeps({ allowList: true })
    ).admitted,
    true
  );
  for (const badDeps of [
    makeDeps({ allowList: true, ciRuns: [makeCiRun(401, { conclusion: 'failure' })] }),
    makeDeps({ allowList: true, goldenRuns: [makeGoldenRun(502)] }),
    makeDeps({ allowList: true, artifactOverride: { 401: { expired: true }, 402: null } }),
    makeDeps({
      allowList: true,
      registryByRun: {
        401: makeRegistryRecord({ runId: 401, recordTag: 'v0.2.0-rc.12' }),
        402: makeRegistryRecord({ runId: 402, recordRepo: 'foreign/openkit' }),
      },
    }),
    {
      ...makeDeps({ allowList: true }),
      read: () => {
        throw Error('API down');
      },
    },
  ]) {
    assert.equal(
      evidenceMod.isCandidateAlreadyAdmitted({ repository, tag, sha, repoRoot: repoDir }, badDeps)
        .admitted,
      false
    );
  }

  // Tagged premerge uses the named candidate + Golden attempt and reconfirms both without listing runs.
  const mainSha = 'c'.repeat(40);
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const makePremergeDeps = ({ bumpGoldenOnReconfirm = false } = {}) => {
    let goldenReads = 0;
    return {
      run: (exe, args) => {
        if (exe === 'git' && args[0] === 'remote') return `https://github.com/${repository}.git`;
        if (exe === 'git' && args[0] === 'check-ref-format') return '';
        if (exe === 'git' && args[0] === 'status') return '';
        if (exe === 'git' && args[0] === 'ls-remote') return `${headSha}\trefs/heads/dev`;
        if (exe === 'git' && args[0] === 'fetch') return '';
        if (exe === 'git' && args[0] === 'merge-base') return '';
        throw Error(`Unexpected premerge command: ${exe} ${args.join(' ')}`);
      },
      read: (endpoint) => {
        if (/\/workflows\/[^/]+\/runs\b/.test(endpoint))
          throw Error(`Premerge must never list runs: ${endpoint}`);
        if (endpoint === `repos/${repository}/git/ref/heads/main`)
          return { object: { sha: mainSha } };
        if (endpoint === `repos/${repository}/actions/runs/401`)
          return makeCiRun(401, { head_sha: headSha });
        if (endpoint === `repos/${repository}/actions/runs/501`) {
          goldenReads += 1;
          const att = bumpGoldenOnReconfirm && goldenReads > 3 ? 2 : 1;
          return makeGoldenRun(501, { head_sha: headSha, run_attempt: att });
        }
        if (endpoint === `repos/${repository}/actions/runs/501/attempts/1/jobs?per_page=100`)
          return [{ total_count: 2, jobs: makeGoldenJobs(1) }];
        throw Error(`Unexpected premerge endpoint: ${endpoint}`);
      },
      readCandidate: ({ runId, attempt }) => ({ runId, attempt, jobs: makeCiJobs(attempt) }),
    };
  };
  const pmOk = premerge(
    parsePremergeArgs([
      '--repository',
      repository,
      '--branch',
      'dev',
      '--tag',
      tag,
      '--run',
      '401',
      '--golden-run',
      '501',
    ]),
    makePremergeDeps()
  );
  assert.equal(pmOk.candidate.runId, 401);
  // Malformed decimal run/attempt pins throw in argument parsing and premerge without dispatching or pushing.
  for (const badRun of ['0', 'bad', '', '401.0000000000000001', '-1']) {
    const runArg = badRun.startsWith('-') ? [`--run=${badRun}`] : ['--run', badRun];
    assert.throws(
      () =>
        parsePremergeArgs([
          '--repository',
          repository,
          '--branch',
          'dev',
          '--tag',
          tag,
          ...runArg,
          '--golden-run',
          '501',
          '--merge',
        ]),
      /Invalid candidate runId/
    );
    assert.throws(
      () => observeMod.parsePositiveIntegerOption(badRun, 'candidate runId', { required: true }),
      /Invalid candidate runId/
    );
  }
  for (const badPin of [0, Number.NaN, '', 'bad', 401.5]) {
    let dispatchedOrPushed = false;
    const baseDeps = makePremergeDeps();
    assert.throws(
      () =>
        premerge(
          { repository, branch: 'dev', tag, runId: badPin, goldenRunId: 501, merge: true },
          {
            ...baseDeps,
            run: (exe, args) => {
              if ((exe === 'gh' && args[0] === 'workflow') || (exe === 'git' && args[0] === 'push'))
                dispatchedOrPushed = true;
              return baseDeps.run(exe, args);
            },
          }
        ),
      /Invalid candidate runId/
    );
    assert.equal(dispatchedOrPushed, false);
  }
  // Omitting --run preserves ordinary workflow dispatch when genuinely absent.
  assert.equal(
    parsePremergeArgs([
      '--repository',
      repository,
      '--branch',
      'dev',
      '--tag',
      tag,
      '--golden-run',
      '501',
    ]).runId,
    undefined
  );
  assert.throws(
    () =>
      premerge(
        { repository, branch: 'dev', tag, runId: 401, goldenRunId: 501, merge: false },
        makePremergeDeps({ bumpGoldenOnReconfirm: true })
      ),
    /attempt|changed/i
  );

  // 4. Static + transitive repo guard: publication paths and their imported helpers never list workflow runs outside the exact body of isCandidateAlreadyAdmitted (and test reuse stays confined to release-ci-reuse.mjs).
  const visited = new Set();
  const queue = [
    'scripts/release-security.mjs',
    'scripts/ci-premerge.mjs',
    'scripts/release-candidate.mjs',
    'scripts/release-registry-evidence.mjs',
  ];
  while (queue.length) {
    const file = queue.pop();
    if (visited.has(file)) continue;
    visited.add(file);
    const src = readFileSync(file, 'utf8');
    for (const match of src.matchAll(/import\s+([^;]*?)\s+from\s+['"](\.\.?\/[^'"]+)['"]/g)) {
      const target = join(dirname(file), match[2]).replace(/\\/g, '/');
      if (!target.startsWith('scripts/')) continue;
      if (target === 'scripts/release-ci-reuse.mjs') {
        // Only ci-l0-l2.mjs may import non-listing artifact helpers from release-ci-reuse.mjs; publication modules never import it.
        assert.equal(
          file,
          'scripts/ci-l0-l2.mjs',
          `Publication module imports test reuse: ${file}`
        );
        assert.match(match[1], /^\{\s*actionsRequest\s*,\s*findRunArtifactIds\s*\}$/);
        continue;
      }
      if (file === 'scripts/ci-premerge.mjs' && target === 'scripts/ci-l0-l2.mjs') {
        assert.match(match[1], /^\{\s*shardPlan\s*\}$/);
      }
      if (!visited.has(target)) queue.push(target);
    }
    if (file === 'scripts/release-registry-evidence.mjs') {
      const fnStart = src.indexOf('export function isCandidateAlreadyAdmitted');
      assert.ok(fnStart > 0);
      const bodyStart = src.indexOf(') {', fnStart);
      assert.ok(bodyStart > fnStart);
      let depth = 0;
      let fnEnd = -1;
      for (let i = bodyStart + 2; i < src.length; i += 1) {
        if (src[i] === '{') depth += 1;
        else if (src[i] === '}') {
          depth -= 1;
          if (depth === 0) {
            fnEnd = i + 1;
            break;
          }
        }
      }
      assert.ok(fnEnd > bodyStart, 'isCandidateAlreadyAdmitted body must be bounded');
      assert.doesNotMatch(src.slice(0, fnStart) + src.slice(fnEnd), /workflows\/[^\n]*\/runs/);
    } else {
      assert.doesNotMatch(
        src,
        /workflows\/[^\n]*\/runs/,
        `Publication dependency lists runs: ${file}`
      );
    }
  }
});

test('HTTP and registry read retries bound timeouts, isolate truncated downloads, retry 429 and 503, and stop immediately on 4xx and missing tags', async () => {
  const safetyMod = await import('../scripts/release-safety.mjs');
  const imageStateMod = await import('../scripts/release-image-state.mjs');

  let calls429 = 0;
  const okAfter429 = await safetyMod.fetchWithRetry('https://example.invalid/kev', {
    baseDelayMs: 1,
    fetchImpl: async () => {
      calls429 += 1;
      return calls429 < 3
        ? new Response('rate limited', { status: 429 })
        : new Response('ok', { status: 200 });
    },
  });
  assert.equal(okAfter429.status, 200);
  assert.equal(calls429, 3);

  let calls403 = 0;
  await assert.rejects(
    safetyMod.fetchWithRetry('https://example.invalid/forbidden', {
      baseDelayMs: 1,
      fetchImpl: async () => {
        calls403 += 1;
        return new Response('forbidden', { status: 403 });
      },
    }),
    /403/
  );
  assert.equal(calls403, 1);

  let hungCalls = 0;
  await assert.rejects(
    safetyMod.fetchWithRetry('https://example.invalid/hung', {
      timeoutMs: 30,
      baseDelayMs: 1,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          hungCalls += 1;
          init.signal.addEventListener('abort', () => reject(init.signal.reason));
        }),
    })
  );
  assert.equal(hungCalls, 3);

  // Delayed HTTP 200 body stays inside the attempt deadline, and mid-body transport failure retries while invalid JSON stays terminal.
  let stalledBodyCalls = 0;
  await assert.rejects(
    safetyMod.fetchWithRetry('https://example.invalid/slow-body', {
      timeoutMs: 40,
      baseDelayMs: 1,
      fetchImpl: async () => {
        stalledBodyCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          arrayBuffer: () =>
            new Promise((resolve) => setTimeout(() => resolve(new ArrayBuffer(2)), 500)),
        };
      },
    }),
    /timeout/i
  );
  assert.equal(stalledBodyCalls, 3);

  let bodyResetCalls = 0;
  const recoveredBody = await safetyMod.fetchWithRetry('https://example.invalid/body-reset', {
    timeoutMs: 200,
    baseDelayMs: 1,
    fetchImpl: async () => {
      bodyResetCalls += 1;
      if (bodyResetCalls === 1) {
        const broken = new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([123]));
            controller.error(new TypeError('terminated'));
          },
        });
        return new Response(broken, { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  assert.equal(bodyResetCalls, 2);
  assert.deepEqual(await recoveredBody.json(), { ok: true });

  const securityMod = await import('../scripts/check-security.mjs');
  let badJsonKevCalls = 0;
  await assert.rejects(
    securityMod.currentKev({
      fetchImpl: async () => {
        badJsonKevCalls += 1;
        return new Response('not-json', { status: 200 });
      },
    })
  );
  assert.equal(badJsonKevCalls, 1);

  const dlDir = mkdtempSync(join(tmpdir(), 'openkit-download-retry-'));
  try {
    const dest = join(dlDir, 'tool.bin');
    let streamCalls = 0;
    await assert.rejects(
      safetyMod.downloadFileWithRetry('https://example.invalid/tool.bin', dest, {
        baseDelayMs: 1,
        timeoutMs: 200,
        fetchImpl: async () => {
          streamCalls += 1;
          const broken = new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3]));
              controller.error(new TypeError('terminated mid-stream'));
            },
          });
          return new Response(broken, { status: 200 });
        },
      })
    );
    assert.equal(streamCalls, 3);
    assert.deepEqual(readdirSync(dlDir), []);

    let checksumCalls = 0;
    await assert.rejects(
      safetyMod.downloadFileWithRetry('https://example.invalid/tool.bin', dest, {
        baseDelayMs: 1,
        verifyBytes: () => {
          throw Error('SHA-256 mismatch');
        },
        fetchImpl: async () => {
          checksumCalls += 1;
          return new Response(Buffer.from('corrupt-bytes'), { status: 200 });
        },
      }),
      /SHA-256 mismatch/
    );
    assert.equal(checksumCalls, 1);
    assert.deepEqual(readdirSync(dlDir), []);
  } finally {
    rmSync(dlDir, { recursive: true, force: true });
  }

  const goodDigest = `sha256:${'f'.repeat(64)}`;
  let ghcrReads = 0;
  const recovered = imageStateMod.resolveImageDigest(
    'ghcr.io/example/openkit-app:v0.2.0-rc.13',
    () => {
      ghcrReads += 1;
      if (ghcrReads === 1)
        return {
          status: 1,
          stdout: '',
          stderr: 'unexpected status from HEAD request: 503 Service Unavailable',
        };
      return { status: 0, stdout: `${goodDigest}\n`, stderr: '' };
    },
    { baseDelayMs: 1 }
  );
  assert.equal(recovered, goodDigest);
  assert.equal(ghcrReads, 2);

  // Real spawnSync timeout result (ETIMEDOUT + SIGKILL) retries, whereas external SIGTERM stops in one attempt.
  let timeoutReads = 0;
  const recoveredFromRealTimeout = imageStateMod.resolveImageDigest(
    'ghcr.io/example/openkit-app:v0.2.0-rc.13',
    () => {
      timeoutReads += 1;
      if (timeoutReads === 1) {
        return spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
          encoding: 'utf8',
          timeout: 40,
          killSignal: 'SIGKILL',
        });
      }
      return { status: 0, stdout: `${goodDigest}\n`, stderr: '' };
    },
    { baseDelayMs: 1 }
  );
  assert.equal(recoveredFromRealTimeout, goodDigest);
  assert.equal(timeoutReads, 2);

  let termReads = 0;
  assert.throws(() =>
    imageStateMod.resolveImageDigest(
      'ghcr.io/example/openkit-app:v0.2.0-rc.13',
      () => {
        termReads += 1;
        return { status: null, signal: 'SIGTERM', stdout: '', stderr: '' };
      },
      { baseDelayMs: 1 }
    )
  );
  assert.equal(termReads, 1);

  // Subprocess retry helper stops immediately on HTTP 403 and external SIGTERM, and retries transient HTTP 503 and timeout.
  const observeMod = await import('../scripts/release-observe.mjs');
  const subDir = mkdtempSync(join(tmpdir(), 'openkit-sub-retry-'));
  try {
    const countFile = join(subDir, 'count');
    const stub = join(subDir, 'fake-cli');
    writeFileSync(
      stub,
      `#!${process.execPath}
const fs = require('node:fs');
const n = Number(fs.existsSync(${JSON.stringify(countFile)}) ? fs.readFileSync(${JSON.stringify(countFile)}, 'utf8') : '0') + 1;
fs.writeFileSync(${JSON.stringify(countFile)}, String(n));
const mode = process.env.STUB_MODE;
if (mode === '403') { console.error('gh: Forbidden (HTTP 403)'); process.exit(1); }
if (mode === '503' && n === 1) { console.error('gh: Service Unavailable (HTTP 503)'); process.exit(1); }
if (mode === 'timeout' && n === 1) { setTimeout(() => {}, 5000); return; }
console.log('ok');
`,
      { mode: 0o755 }
    );
    assert.throws(() =>
      observeMod.command(stub, [], {
        attempts: 3,
        pauseMs: 1,
        env: { ...process.env, STUB_MODE: '403' },
      })
    );
    assert.equal(readFileSync(countFile, 'utf8'), '1');

    rmSync(countFile, { force: true });
    assert.equal(
      observeMod.command(stub, [], {
        attempts: 3,
        pauseMs: 1,
        env: { ...process.env, STUB_MODE: '503' },
      }),
      'ok'
    );
    assert.equal(readFileSync(countFile, 'utf8'), '2');

    rmSync(countFile, { force: true });
    assert.equal(
      observeMod.command(stub, [], {
        attempts: 3,
        timeout: 150,
        pauseMs: 1,
        env: { ...process.env, STUB_MODE: 'timeout' },
      }),
      'ok'
    );
    assert.equal(readFileSync(countFile, 'utf8'), '2');

    // Exercise the workflow Fetch main ref CLI retry wrapper against HTTP 403 (1 attempt) and HTTP 503 (recovers on attempt 2).
    const { parse: parseYaml } = await import('yaml');
    const ciDoc = parseYaml(readFileSync(join(process.cwd(), '.github/workflows/ci.yml'), 'utf8'));
    const fetchStep = ciDoc.jobs['release-preflight'].steps.find(
      (s) => s.name === 'Fetch main ref'
    );
    const gitBin = join(subDir, 'git-bin');
    mkdirSync(gitBin);
    const gitCount = join(subDir, 'git-count');
    writeFileSync(
      join(gitBin, 'git'),
      `#!${process.execPath}
const fs = require('node:fs');
const n = Number(fs.existsSync(${JSON.stringify(gitCount)}) ? fs.readFileSync(${JSON.stringify(gitCount)}, 'utf8') : '0') + 1;
fs.writeFileSync(${JSON.stringify(gitCount)}, String(n));
if (process.env.GIT_MODE === '403') { console.error('fatal: unable to access repo: The requested URL returned error: 403'); process.exit(128); }
if (process.env.GIT_MODE === '503' && n === 1) { console.error('fatal: unable to access repo: The requested URL returned error: 503'); process.exit(128); }
process.exit(0);
`,
      { mode: 0o755 }
    );
    const fastFetchScript = fetchStep.run.replace(/sleep \$\(\(attempt \* 2\)\)/g, 'true');
    const fetch403 = spawnSync('bash', ['-c', fastFetchScript], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${gitBin}:${process.env.PATH}`, GIT_MODE: '403' },
    });
    assert.notEqual(fetch403.status, 0);
    assert.equal(readFileSync(gitCount, 'utf8'), '1');

    rmSync(gitCount, { force: true });
    const fetch503 = spawnSync('bash', ['-c', fastFetchScript], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${gitBin}:${process.env.PATH}`, GIT_MODE: '503' },
    });
    assert.equal(fetch503.status, 0, fetch503.stderr);
    assert.equal(readFileSync(gitCount, 'utf8'), '2');
  } finally {
    rmSync(subDir, { recursive: true, force: true });
  }

  let missingReads = 0;
  const absent = imageStateMod.resolveImageDigest(
    'ghcr.io/example/openkit-app:v0.2.0-rc.99',
    () => {
      missingReads += 1;
      return {
        status: 1,
        stdout: '',
        stderr: 'ERROR: ghcr.io/example/openkit-app:v0.2.0-rc.99: not found',
      };
    },
    { baseDelayMs: 1 }
  );
  assert.equal(absent, '');
  assert.equal(missingReads, 1);
});
