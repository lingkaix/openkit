import { pathToFileURL } from 'node:url';
import { isDirectStableTag, parseVersionTag } from './lib/release-version.mjs';
import { fetchWithRetry } from './release-safety.mjs';

const apiOrigin = 'https://api.github.com';

/** Creates a read-only Actions API request with the job token, bounded retries and no redirects. */
export function actionsRequest(token, { fetchImpl = fetch, baseDelayMs = 250 } = {}) {
  if (!token) throw new Error('GITHUB_TOKEN is missing');
  return (url) =>
    fetchWithRetry(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2026-03-10',
      },
      redirect: 'error',
      timeoutMs: 30_000,
      baseDelayMs,
      fetchImpl,
    });
}

/** Reads JSON without reflecting API bodies, credentials, or transport diagnostics into logs. */
async function readJson(url, request) {
  const response = await request(url);
  if (!response.ok) throw new Error(`GitHub API HTTP ${response.status}`);
  try {
    return { body: await response.json(), link: response.headers.get('link') };
  } catch {
    throw new Error('GitHub API JSON parse error');
  }
}

/** Collects every page and refuses truncated searches, pagination cycles, or off-endpoint links. */
async function readPages(firstUrl, key, request) {
  let url = firstUrl;
  let total;
  const seen = new Set();
  const items = [];
  while (url) {
    if (seen.has(url)) throw new Error('GitHub API pagination cycle');
    seen.add(url);
    const { body, link } = await readJson(url, request);
    if (
      !Number.isSafeInteger(body?.total_count) ||
      body.total_count < 0 ||
      !Array.isArray(body[key])
    ) {
      throw new Error('GitHub API invalid page');
    }
    total ??= body.total_count;
    if (total !== body.total_count) throw new Error('GitHub API pagination changed');
    items.push(...body[key]);
    const next = link?.match(/<([^>]+)>;\s*rel="next"/u)?.[1];
    if (next) {
      const parsed = new URL(next);
      const first = new URL(firstUrl);
      if (
        parsed.origin !== apiOrigin ||
        parsed.pathname !== first.pathname ||
        parsed.username ||
        parsed.password
      ) {
        throw new Error('GitHub API unsafe pagination link');
      }
    }
    url = next;
  }
  if (items.length !== total) throw new Error('GitHub API incomplete pagination');
  return items;
}

/** Validates required run identity fields before they can affect evidence selection. */
function validateRun(run) {
  if (
    !Number.isSafeInteger(run?.id) ||
    run.id <= 0 ||
    !Number.isSafeInteger(run.run_attempt) ||
    run.run_attempt <= 0 ||
    typeof run.event !== 'string' ||
    typeof run.status !== 'string' ||
    typeof run.head_sha !== 'string' ||
    !/^[a-f0-9]{40}$/u.test(run.head_sha)
  ) {
    throw new Error('GitHub API invalid run identity');
  }
}

/** Tests exact commit/event/completion identity; requireSuccessfulRun demands whole-run green conclusion. */
function qualifies(run, sha, requireSuccessfulRun = false) {
  const admittedEvent =
    run?.event === 'workflow_dispatch' || (run?.event === 'push' && run.head_branch === 'main');
  return (
    admittedEvent &&
    run.head_sha === sha &&
    run.status === 'completed' &&
    (!requireSuccessfulRun || run.conclusion === 'success')
  );
}

/** Maps each of the eight closed reusing jobs to its affirmative execution step name. */
function requiredExecutionStep(jobName) {
  if (jobName === 'L0-L2 NanoCore latency') return 'Measure the nanoCoreLatencyFiles serially';
  if (/^L0-L2 shard \(.+\)$/u.test(jobName))
    return 'Run one complete shard as the unprivileged image user';
  if (/^L0-L2 coverage \(.+\)$/u.test(jobName))
    return 'Merge whole-owner coverage as the unprivileged image user';
  if (jobName === 'L3 NanoCore e2e') return 'Run NanoCore black-box e2e';
  if (/^L4 Web shard \(.+\)$/u.test(jobName)) return 'Run Web browser e2e';
  if (jobName === 'L5 smoke') return 'Run built-artifact smoke tests';
  if (jobName === 'L5 app-image stopped-server recovery')
    return 'Run the stopped-server recovery image smoke';
  if (/^NanoHost installer fixed-path gate \(.+\)$/u.test(jobName))
    return 'Run the isolated fixed-path installer gate';
  return null;
}

/** Requires affirmative execution of the job's real test step so runner housekeeping or reuse-only hops are never credited. */
function isOriginalExecutionJob(job) {
  const stepName = requiredExecutionStep(job?.name ?? '');
  if (!stepName || !Array.isArray(job?.steps)) return false;
  const matches = job.steps.filter((s) => s?.name === stepName);
  return (
    matches.length === 1 && matches[0].status === 'completed' && matches[0].conclusion === 'success'
  );
}

function sameTreeEntry(a, b) {
  return a?.path === b?.path && a?.mode === b?.mode && a?.type === b?.type && a?.sha === b?.sha;
}

function isEligiblePendingPrerelease(selectedTag) {
  if (!selectedTag || isDirectStableTag(selectedTag)) return false;
  try {
    return parseVersionTag(selectedTag).includes('-');
  } catch {
    return false;
  }
}

/** Resolves a linear parent commit only when release-notes/<selectedTag>.md is the sole changed existing 100644 blob. */
async function resolveSinglePrereleaseNotesParent(repository, sha, selectedTag, request) {
  const gitBase = `${apiOrigin}/repos/${repository}/git`;
  const { body: commit } = await readJson(`${gitBase}/commits/${sha}`, request);
  if (
    commit?.sha !== sha ||
    !/^[a-f0-9]{40}$/u.test(commit?.tree?.sha ?? '') ||
    !Array.isArray(commit?.parents) ||
    commit.parents.length !== 1 ||
    !/^[a-f0-9]{40}$/u.test(commit.parents[0]?.sha ?? '')
  ) {
    return null;
  }
  const parentSha = commit.parents[0].sha;
  const { body: parentCommit } = await readJson(`${gitBase}/commits/${parentSha}`, request);
  if (
    parentCommit?.sha !== parentSha ||
    !/^[a-f0-9]{40}$/u.test(parentCommit?.tree?.sha ?? '') ||
    parentCommit.tree.sha === commit.tree.sha
  ) {
    return null;
  }
  const [{ body: childRoot }, { body: parentRoot }] = await Promise.all([
    readJson(`${gitBase}/trees/${commit.tree.sha}`, request),
    readJson(`${gitBase}/trees/${parentCommit.tree.sha}`, request),
  ]);
  if (
    childRoot?.truncated !== false ||
    parentRoot?.truncated !== false ||
    !Array.isArray(childRoot.tree) ||
    !Array.isArray(parentRoot.tree) ||
    childRoot.tree.length !== parentRoot.tree.length
  ) {
    return null;
  }
  const childByPath = new Map(childRoot.tree.map((e) => [e.path, e]));
  let childNotesSha = null;
  let parentNotesSha = null;
  for (const parentEntry of parentRoot.tree) {
    const childEntry = childByPath.get(parentEntry.path);
    if (!childEntry) return null;
    if (parentEntry.path === 'release-notes') {
      if (parentEntry.type !== 'tree' || childEntry.type !== 'tree') return null;
      parentNotesSha = parentEntry.sha;
      childNotesSha = childEntry.sha;
      continue;
    }
    if (!sameTreeEntry(parentEntry, childEntry)) return null;
  }
  if (!childNotesSha || !parentNotesSha || childNotesSha === parentNotesSha) return null;

  const [{ body: childNotes }, { body: parentNotes }] = await Promise.all([
    readJson(`${gitBase}/trees/${childNotesSha}`, request),
    readJson(`${gitBase}/trees/${parentNotesSha}`, request),
  ]);
  if (
    childNotes?.truncated !== false ||
    parentNotes?.truncated !== false ||
    !Array.isArray(childNotes.tree) ||
    !Array.isArray(parentNotes.tree) ||
    childNotes.tree.length !== parentNotes.tree.length
  ) {
    return null;
  }
  const targetFile = `${selectedTag}.md`;
  const childNotesByPath = new Map(childNotes.tree.map((e) => [e.path, e]));
  let sawTargetChange = false;
  for (const parentItem of parentNotes.tree) {
    const childItem = childNotesByPath.get(parentItem.path);
    if (!childItem) return null;
    if (parentItem.path === targetFile) {
      if (
        parentItem.type !== 'blob' ||
        childItem.type !== 'blob' ||
        parentItem.mode !== '100644' ||
        childItem.mode !== '100644' ||
        parentItem.sha === childItem.sha
      ) {
        return null;
      }
      sawTargetChange = true;
      continue;
    }
    if (!sameTreeEntry(parentItem, childItem)) return null;
  }
  return sawTargetChange ? parentSha : null;
}

async function findExactOriginalJob(
  { repository, workflow, candidateSha, jobName, requireSuccessfulRun },
  request
) {
  const base = `${apiOrigin}/repos/${repository}/actions`;
  const runs = await readPages(
    `${base}/workflows/${workflow}/runs?head_sha=${candidateSha}&per_page=100&page=1`,
    'workflow_runs',
    request
  );
  for (const listed of runs) {
    validateRun(listed);
    if (!qualifies(listed, candidateSha, requireSuccessfulRun)) continue;
    const runUrl = `${base}/runs/${listed.id}`;
    const { body: run } = await readJson(runUrl, request);
    validateRun(run);
    if (run.id !== listed.id) {
      throw new Error('GitHub API invalid run identity');
    }
    if (!qualifies(run, candidateSha, requireSuccessfulRun) || run.event !== listed.event) continue;
    const jobs = await readPages(
      `${runUrl}/attempts/${run.run_attempt}/jobs?per_page=100&page=1`,
      'jobs',
      request
    );
    for (const job of jobs) {
      if (
        !Number.isSafeInteger(job?.id) ||
        job.id <= 0 ||
        !Number.isSafeInteger(job.run_attempt) ||
        job.run_attempt <= 0 ||
        typeof job.name !== 'string' ||
        typeof job.status !== 'string' ||
        !(job.conclusion === null || typeof job.conclusion === 'string')
      ) {
        throw new Error('GitHub API invalid job identity');
      }
    }
    const matches = jobs.filter(
      (job) => job?.name === jobName && job.run_attempt === run.run_attempt
    );
    if (
      matches.length !== 1 ||
      matches[0].status !== 'completed' ||
      matches[0].conclusion !== 'success' ||
      !isOriginalExecutionJob(matches[0])
    )
      continue;
    const job = matches[0];
    // A rerun can begin between the list and job reads; cite only the still-current completed attempt.
    const { body: current } = await readJson(runUrl, request);
    validateRun(current);
    if (
      current.id === run.id &&
      current.run_attempt === run.run_attempt &&
      current.event === run.event &&
      qualifies(current, candidateSha, requireSuccessfulRun)
    ) {
      return { runId: run.id, attempt: run.run_attempt, jobId: job.id };
    }
  }
  return null;
}

/** Finds one exact-named successful job in an admitted exact-SHA or single-prerelease notes-ancestor run's latest attempt. */
export async function findReusableJob(
  {
    repository,
    workflow,
    sha,
    jobName,
    eventName,
    runAttempt = 1,
    currentRunId,
    selectedTag,
    shardId,
    requireSuccessfulRun = false,
  },
  request
) {
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository) ||
    workflow !== 'ci.yml' ||
    !/^[a-f0-9]{40}$/u.test(sha) ||
    typeof jobName !== 'string' ||
    !jobName.trim()
  ) {
    throw new Error('Invalid reuse inputs');
  }

  // workflow_dispatch never reuses same-SHA runs; exact-SHA reuse applies only on push (or legacy unit calls omitting eventName).
  if (eventName !== 'workflow_dispatch') {
    const exact = await findExactOriginalJob(
      { repository, workflow, candidateSha: sha, jobName, requireSuccessfulRun },
      request
    );
    if (exact) return exact;
  }

  if (
    !selectedTag ||
    !isEligiblePendingPrerelease(selectedTag) ||
    shardId === 'static' ||
    requireSuccessfulRun
  ) {
    return null;
  }

  if (eventName === 'workflow_dispatch') {
    if (Number(runAttempt) !== 1) return null;
    const base = `${apiOrigin}/repos/${repository}/actions`;
    const currentRuns = await readPages(
      `${base}/workflows/${workflow}/runs?head_sha=${sha}&per_page=100&page=1`,
      'workflow_runs',
      request
    );
    for (const listed of currentRuns) validateRun(listed);
    const priorDispatches = currentRuns.filter(
      (r) =>
        r.event === 'workflow_dispatch' &&
        r.head_sha === sha &&
        (currentRunId === undefined || r.id !== currentRunId)
    );
    if (priorDispatches.length > 0) return null;
  } else if (eventName !== 'push') {
    return null;
  }

  let cursor = sha;
  for (let hop = 0; hop < 3; hop += 1) {
    const parentSha = await resolveSinglePrereleaseNotesParent(
      repository,
      cursor,
      selectedTag,
      request
    );
    if (!parentSha) return null;
    const ancestorProof = await findExactOriginalJob(
      { repository, workflow, candidateSha: parentSha, jobName, requireSuccessfulRun: false },
      request
    );
    if (ancestorProof) {
      return { sourceSha: parentSha, ...ancestorProof };
    }
    cursor = parentSha;
  }
  return null;
}

/** Selects one artifact per expected job, using the artifact name to bind its producing attempt. */
export async function findRunArtifactIds({ repositoryId, runId, attempt, sha }, expected, request) {
  try {
    if (
      !Number.isSafeInteger(repositoryId) ||
      repositoryId < 1 ||
      !Number.isSafeInteger(runId) ||
      runId < 1 ||
      !Number.isSafeInteger(attempt) ||
      attempt < 1 ||
      !/^[a-f0-9]{40}$/u.test(sha) ||
      !expected.size
    )
      throw new Error('Invalid current-run artifact inputs');
    // GitHub emits numeric repository paths in pagination links for these endpoints.
    const runUrl = `${apiOrigin}/repositories/${repositoryId}/actions/runs/${runId}`;
    const artifacts = await readPages(
      `${runUrl}/artifacts?per_page=100&page=1`,
      'artifacts',
      request
    );
    const available = artifacts.filter(
      (artifact) =>
        Number.isSafeInteger(artifact?.id) &&
        artifact.id > 0 &&
        artifact.expired === false &&
        artifact.workflow_run?.id === runId &&
        artifact.workflow_run.head_sha === sha
    );
    const selected = new Map();
    for (let n = attempt; n > 0 && selected.size < expected.size; n--) {
      const candidates = new Map();
      for (const [id] of expected) {
        if (selected.has(id)) continue;
        const matches = available.filter(
          (artifact) => artifact.name === `l0-l2-${id}-attempt-${n}`
        );
        if (matches.length > 1)
          throw new Error(`Ambiguous L0-L2 artifact for ${id} in attempt ${n}`);
        if (matches.length === 1) candidates.set(id, matches[0].id);
      }
      if (!candidates.size) continue;
      // Attempt responses can include carried jobs. Only an artifact named for this attempt is eligible here.
      const jobs = await readPages(
        `${runUrl}/attempts/${n}/jobs?per_page=100&page=1`,
        'jobs',
        request
      );
      for (const [id, artifactId] of candidates) {
        const matches = jobs.filter((job) => job?.name === expected.get(id));
        if (matches.length > 1) throw new Error(`Ambiguous L0-L2 job for ${id} in attempt ${n}`);
        const job = matches[0];
        if (
          job?.run_id === runId &&
          job.run_attempt === n &&
          job.head_sha === sha &&
          job.status === 'completed' &&
          job.conclusion === 'success'
        ) {
          selected.set(id, artifactId);
        }
      }
    }
    const missing = [...expected.keys()].filter((id) => !selected.has(id));
    if (missing.length)
      throw new Error(`Missing successful L0-L2 artifacts: ${missing.join(', ')}`);
    return [...expected.keys()].map((id) => selected.get(id));
  } catch (error) {
    throw new Error(`${error.message}. Use Re-run all jobs.`);
  }
}

function parseReuseCliArgs(args) {
  const parsed = {};
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (!flag?.startsWith('--') || value === undefined) return null;
    parsed[flag.slice(2)] = value;
  }
  if (!parsed.repository || !parsed.workflow || !parsed.sha || !parsed.job) return null;
  return parsed;
}

async function resolvePendingPrereleaseTag(repository, sha, explicitTag, request) {
  const gitBase = `${apiOrigin}/repos/${repository}/git`;
  const [{ body: commit }, { body: tagRefs }] = await Promise.all([
    readJson(`${gitBase}/commits/${sha}`, request),
    readJson(`${gitBase}/matching-refs/tags/v`, request),
  ]);
  if (
    commit?.sha !== sha ||
    !/^[a-f0-9]{40}$/u.test(commit?.tree?.sha ?? '') ||
    !Array.isArray(tagRefs)
  ) {
    return null;
  }
  const existingTags = new Set(
    tagRefs
      .map((r) =>
        typeof r?.ref === 'string' && r.ref.startsWith('refs/tags/') ? r.ref.slice(10) : ''
      )
      .filter(Boolean)
  );
  if (explicitTag) {
    return existingTags.has(explicitTag) || !isEligiblePendingPrerelease(explicitTag)
      ? null
      : explicitTag;
  }
  const { body: rootTree } = await readJson(`${gitBase}/trees/${commit.tree.sha}`, request);
  const notesTree = rootTree?.tree?.find((e) => e.path === 'release-notes' && e.type === 'tree');
  if (!notesTree) return null;
  const { body: notes } = await readJson(`${gitBase}/trees/${notesTree.sha}`, request);
  if (notes?.truncated !== false || !Array.isArray(notes.tree)) return null;
  const pending = notes.tree
    .filter((e) => e.type === 'blob' && e.mode === '100644' && e.path.endsWith('.md'))
    .map((e) => e.path.slice(0, -3))
    .filter((t) => !existingTags.has(t) && isEligiblePendingPrerelease(t));
  return pending.length === 1 ? pending[0] : null;
}

/** Runs the read-only helper with the job token; all errors conservatively select normal tag tests. */
async function main(args) {
  const parsed = parseReuseCliArgs(args);
  if (!parsed) {
    console.error(
      'Usage: node scripts/release-ci-reuse.mjs --repository <owner/repo> --workflow ci.yml --sha <full sha> --job <exact job name> [--event <event> --attempt <n> --run-id <id> --selected-tag <tag> --shard <id>]'
    );
    return 1;
  }
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    console.error('Reuse unavailable: GITHUB_TOKEN is missing');
    return 2;
  }
  try {
    const req = actionsRequest(token);
    let selectedTag = parsed['selected-tag'] || '';
    if (
      (parsed.event === 'push' || parsed.event === 'workflow_dispatch') &&
      process.env.GITHUB_REF !== `refs/tags/${selectedTag}`
    ) {
      selectedTag =
        (await resolvePendingPrereleaseTag(parsed.repository, parsed.sha, selectedTag, req)) ?? '';
    }
    const proof = await findReusableJob(
      {
        repository: parsed.repository,
        workflow: parsed.workflow,
        sha: parsed.sha,
        jobName: parsed.job,
        eventName: parsed.event,
        runAttempt: parsed.attempt ? Number(parsed.attempt) : 1,
        currentRunId: parsed['run-id'] ? Number(parsed['run-id']) : undefined,
        selectedTag,
        shardId: parsed.shard,
      },
      req
    );
    if (!proof) {
      console.log(
        'Reuse unavailable: no completed exact-SHA or single-prerelease notes-ancestor run has this successful job in its latest attempt'
      );
      return 1;
    }
    if (proof.sourceSha && proof.sourceSha !== parsed.sha) {
      console.log(
        `Reused run ${proof.runId} attempt ${proof.attempt} job ${proof.jobId} sha ${proof.sourceSha}`
      );
    } else {
      console.log(`Reused run ${proof.runId} attempt ${proof.attempt} job ${proof.jobId}`);
    }
    return 0;
  } catch {
    console.error('Reuse unavailable: GitHub API or response error');
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
