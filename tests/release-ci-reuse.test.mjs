import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findReusableJob, findRunArtifactIds } from '../scripts/release-ci-reuse.mjs';

const sha = 'a'.repeat(40);
const options = {
  repository: 'example/openkit',
  workflow: 'ci.yml',
  sha,
  jobName: 'L3 NanoCore e2e',
};
const base = 'https://api.github.com/repos/example/openkit/actions';
const runsUrl = `${base}/workflows/ci.yml/runs?head_sha=${sha}&per_page=100&page=1`;
const jobsUrl = `${base}/runs/10/attempts/2/jobs?per_page=100&page=1`;
const runUrl = `${base}/runs/10`;
const run = {
  id: 10,
  run_attempt: 2,
  event: 'workflow_dispatch',
  status: 'completed',
  head_sha: sha,
};
const job = {
  id: 20,
  run_attempt: 2,
  name: options.jobName,
  status: 'completed',
  conclusion: 'success',
};

/** Serves only named fixture responses, so a changed endpoint cannot silently make a network request. */
function http(routes) {
  return async (url) => {
    assert.ok(Object.hasOwn(routes, url), `Unexpected request: ${url}`);
    const route = routes[url];
    return new Response(JSON.stringify(route.body), {
      status: route.status ?? 200,
      headers: route.headers,
    });
  };
}

/** Supplies one run and its latest-attempt jobs for boundary variations. */
function fixture(runOverride = {}, jobOverride = {}) {
  const candidate = { ...run, ...runOverride };
  return http({
    [runsUrl]: { body: { total_count: 1, workflow_runs: [candidate] } },
    [runUrl]: { body: candidate },
    [jobsUrl]: { body: { total_count: 1, jobs: [{ ...job, ...jobOverride }] } },
  });
}

const artifactOptions = { repositoryId: 1295205734, runId: run.id, attempt: 2, sha };
const evidenceRunUrl = `https://api.github.com/repositories/${artifactOptions.repositoryId}/actions/runs/${run.id}`;
const artifactJobs = new Map([
  ['nanocore-1', 'L0-L2 shard (nanocore-1)'],
  ['nanocore-4', 'L0-L2 shard (nanocore-4)'],
  ['nanocore-coverage', 'L0-L2 coverage (nanocore)'],
]);

/** Represents a run-wide artifact under the workflow's attempt-scoped naming rule. */
function runArtifact(shard, attempt, id, overrides = {}) {
  return {
    name: `l0-l2-${shard}-attempt-${attempt}`,
    id,
    expired: false,
    workflow_run: { id: run.id, head_sha: sha },
    ...overrides,
  };
}

/** Represents a job as returned by an attempt-specific API endpoint. */
function shardJob(shard, attempt, overrides = {}) {
  return {
    name: artifactJobs.get(shard),
    run_id: run.id,
    run_attempt: attempt,
    head_sha: sha,
    status: 'completed',
    conclusion: 'success',
    ...overrides,
  };
}

/** Serves an artifact list split across pages and jobs from both attempts. */
function runArtifacts(first, second, earlierJobs, latestJobs) {
  const firstUrl = `${evidenceRunUrl}/artifacts?per_page=100&page=1`;
  const next = firstUrl.replace('&page=1', '&page=2');
  const attemptJobsUrl = (attempt) =>
    `${evidenceRunUrl}/attempts/${attempt}/jobs?per_page=100&page=1`;
  const total_count = first.length + second.length;
  return http({
    [firstUrl]: {
      body: { total_count, artifacts: first },
      headers: { link: `<${next}>; rel="next"` },
    },
    [next]: { body: { total_count, artifacts: second } },
    [attemptJobsUrl(1)]: { body: { total_count: earlierJobs.length, jobs: earlierJobs } },
    [attemptJobsUrl(2)]: { body: { total_count: latestJobs.length, jobs: latestJobs } },
  });
}

test('failed-job rerun selects the newest successful artifact per shard and merge', async () => {
  const request = runArtifacts(
    [runArtifact('nanocore-4', 1, 41), runArtifact('nanocore-coverage', 1, 51)],
    [
      runArtifact('nanocore-1', 1, 11),
      runArtifact('nanocore-4', 2, 42),
      runArtifact('nanocore-coverage', 2, 52),
    ],
    [
      shardJob('nanocore-1', 1),
      shardJob('nanocore-4', 1, { conclusion: 'failure' }),
      shardJob('nanocore-coverage', 1),
    ],
    [shardJob('nanocore-1', 2), shardJob('nanocore-4', 2), shardJob('nanocore-coverage', 2)]
  );
  assert.deepEqual(await findRunArtifactIds(artifactOptions, artifactJobs, request), [11, 42, 52]);
});

test('failed, expired, foreign, or missing evidence fails closed and names every missing job', async () => {
  const request = runArtifacts(
    [runArtifact('nanocore-1', 1, 11), runArtifact('nanocore-4', 1, 41, { expired: true })],
    [
      runArtifact('nanocore-4', 2, 42, { workflow_run: { id: run.id, head_sha: 'b'.repeat(40) } }),
      runArtifact('nanocore-coverage', 2, 52, { workflow_run: { id: 99, head_sha: sha } }),
    ],
    [shardJob('nanocore-1', 1, { conclusion: 'failure' }), shardJob('nanocore-4', 1)],
    [shardJob('nanocore-1', 2), shardJob('nanocore-4', 2), shardJob('nanocore-coverage', 2)]
  );
  await assert.rejects(
    findRunArtifactIds(artifactOptions, artifactJobs, request),
    /Missing successful L0-L2 artifacts: nanocore-1, nanocore-4, nanocore-coverage.*Re-run all jobs/u
  );
});

test('exact successful job in a completed dispatch latest attempt is reusable', async () => {
  assert.deepEqual(await findReusableJob(options, fixture()), { runId: 10, attempt: 2, jobId: 20 });
});

test('exact successful job in a completed main push is reusable', async () => {
  assert.deepEqual(
    await findReusableJob(options, fixture({ event: 'push', head_branch: 'main' })),
    { runId: 10, attempt: 2, jobId: 20 }
  );
});
for (const head_branch of ['feature/release', 'v0.1.0-rc.6', undefined]) {
  test(`push with branch ${head_branch} cannot supply main-push evidence`, async () => {
    assert.equal(await findReusableJob(options, fixture({ event: 'push', head_branch })), null);
  });
}
test('main-push proof remains per job when another job fails', async () => {
  assert.deepEqual(
    await findReusableJob(
      options,
      fixture({ event: 'push', head_branch: 'main', conclusion: 'failure' })
    ),
    { runId: 10, attempt: 2, jobId: 20 }
  );
});
test('main push on a different commit cannot supply tag evidence', async () => {
  assert.equal(
    await findReusableJob(
      options,
      fixture({ event: 'push', head_branch: 'main', head_sha: 'b'.repeat(40) })
    ),
    null
  );
});
test('main-push branch changing during job inspection invalidates evidence', async () => {
  let reads = 0;
  const request = fixture({ event: 'push', head_branch: 'main' });
  assert.equal(
    await findReusableJob(options, async (url) => {
      if (url === runUrl && ++reads === 2)
        return new Response(JSON.stringify({ ...run, event: 'push', head_branch: 'feature' }));
      return request(url);
    }),
    null
  );
});
test('an admitted event kind changing during job inspection invalidates evidence', async () => {
  let reads = 0;
  const request = fixture({ event: 'push', head_branch: 'main' });
  assert.equal(
    await findReusableJob(options, async (url) => {
      if (url === runUrl && ++reads === 2) return new Response(JSON.stringify(run));
      return request(url);
    }),
    null
  );
});

for (const [name, value] of [
  ['wrong SHA', 'b'.repeat(40)],
  ['parent SHA', 'c'.repeat(40)],
]) {
  test(`${name} cannot supply tag evidence`, async () => {
    assert.equal(await findReusableJob(options, fixture({ head_sha: value })), null);
  });
}

test('pull-request event cannot supply tag evidence', async () => {
  assert.equal(await findReusableJob(options, fixture({ event: 'pull_request' })), null);
});

for (const conclusion of ['skipped', 'cancelled', 'failure']) {
  test(`job conclusion ${conclusion} cannot be reused`, async () => {
    assert.equal(await findReusableJob(options, fixture({}, { conclusion })), null);
  });
}

test('success only in an earlier attempt cannot be reused', async () => {
  assert.equal(await findReusableJob(options, fixture({}, { run_attempt: 1 })), null);
});

test('second run page holding exact success is reached before deciding', async () => {
  const next = runsUrl.replace('&page=1', '&page=2');
  const request = http({
    [runsUrl]: {
      body: { total_count: 2, workflow_runs: [{ ...run, id: 9, head_sha: 'b'.repeat(40) }] },
      headers: { link: `<${next}>; rel="next"` },
    },
    [next]: { body: { total_count: 2, workflow_runs: [run] } },
    [runUrl]: { body: run },
    [jobsUrl]: { body: { total_count: 1, jobs: [job] } },
  });
  assert.deepEqual(await findReusableJob(options, request), { runId: 10, attempt: 2, jobId: 20 });
});

test('second job page holding the match is reached', async () => {
  const next = jobsUrl.replace('&page=1', '&page=2');
  const request = http({
    [runsUrl]: { body: { total_count: 1, workflow_runs: [run] } },
    [runUrl]: { body: run },
    [jobsUrl]: {
      body: { total_count: 2, jobs: [{ ...job, id: 19, name: 'Other job' }] },
      headers: { link: `<${next}>; rel="next"` },
    },
    [next]: { body: { total_count: 2, jobs: [job] } },
  });
  assert.deepEqual(await findReusableJob(options, request), { runId: 10, attempt: 2, jobId: 20 });
});

test('API error rejects evidence', async () => {
  await assert.rejects(
    findReusableJob(options, http({ [runsUrl]: { status: 403, body: {} } })),
    /HTTP 403/u
  );
});

test('invalid JSON and incomplete pagination reject evidence', async () => {
  await assert.rejects(
    findReusableJob(options, async () => new Response('not JSON')),
    /JSON/u
  );
  await assert.rejects(
    findReusableJob(
      options,
      http({
        [runsUrl]: { body: { total_count: 2, workflow_runs: [run] } },
      })
    ),
    /pagination/u
  );
});

test('missing exact job and incomplete run cannot be reused', async () => {
  assert.equal(await findReusableJob(options, fixture({}, { name: 'Other job' })), null);
  assert.equal(await findReusableJob(options, fixture({ status: 'in_progress' })), null);
});

test('rerun starting during job inspection invalidates the latest-attempt proof', async () => {
  let reads = 0;
  const request = fixture();
  assert.equal(
    await findReusableJob(options, async (url) => {
      if (url === runUrl && ++reads === 2)
        return new Response(JSON.stringify({ ...run, run_attempt: 3, status: 'queued' }));
      return request(url);
    }),
    null
  );
});

test('completed newer failed attempt during job inspection invalidates the latest-attempt proof', async () => {
  let reads = 0;
  const request = fixture();
  assert.equal(
    await findReusableJob(options, async (url) => {
      if (url === runUrl && ++reads === 2)
        return new Response(
          JSON.stringify({ ...run, run_attempt: 3, status: 'completed', conclusion: 'failure' })
        );
      return request(url);
    }),
    null
  );
});

test('malformed required run or job identities are API parse errors', async () => {
  await assert.rejects(
    findReusableJob(options, fixture({ run_attempt: undefined })),
    /invalid run identity/u
  );
  await assert.rejects(
    findReusableJob(options, fixture({}, { id: undefined })),
    /invalid job identity/u
  );
});

test('duplicate matching jobs cannot prove unambiguous success', async () => {
  assert.equal(
    await findReusableJob(
      options,
      http({
        [runsUrl]: { body: { total_count: 1, workflow_runs: [run] } },
        [runUrl]: { body: run },
        [jobsUrl]: { body: { total_count: 2, jobs: [job, { ...job, id: 21 }] } },
      })
    ),
    null
  );
});

test('off-endpoint pagination cannot send the job token to another origin', async () => {
  await assert.rejects(
    findReusableJob(
      options,
      http({
        [runsUrl]: {
          body: { total_count: 2, workflow_runs: [run] },
          headers: { link: '<https://example.invalid/page2>; rel="next"' },
        },
      })
    ),
    /unsafe pagination/u
  );
});

test('successful selected job remains reusable when an unrelated job failed the completed run', async () => {
  assert.deepEqual(await findReusableJob(options, fixture({ conclusion: 'failure' })), {
    runId: 10,
    attempt: 2,
    jobId: 20,
  });
});
