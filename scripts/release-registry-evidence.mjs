#!/usr/bin/env node
/** Keep registry authority in CI and transport only exact-source observations through repository artifacts. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { parseVersionTag } from './lib/release-version.mjs';
import { inspectReleaseImageState, resolveImageDigest } from './release-image-state.mjs';
import {
  command,
  commitAt,
  downloadArtifactIsolated,
  githubJson,
  observeGoldenBuildRun,
  observeRun,
  reconfirmRunAttempt,
  requireRepository,
} from './release-observe.mjs';
import { candidateJobs, publicationInputsAt, registryJob } from './release-publication-check.mjs';
import {
  canonical,
  sha,
  validateCandidate,
  verifyIndex,
  workerImageOf,
} from './release-safety.mjs';

/** Refuse absent, stale or mismatched evidence before it can admit a tag. */
export function validateRegistryEvidence(
  record,
  {
    repository,
    source,
    tag,
    inputs,
    candidate,
    registry,
    images,
    notBefore,
    validUntil,
    now = new Date(),
  }
) {
  const checked = Date.parse(record?.checkedAt);
  const started = Date.parse(record?.inspectionStartedAt);
  const hasWindow = notBefore !== undefined || validUntil !== undefined;
  const windowValid =
    !hasWindow ||
    (notBefore !== undefined &&
      validUntil !== undefined &&
      Number.isFinite(Date.parse(notBefore)) &&
      Number.isFinite(Date.parse(validUntil)) &&
      started >= Date.parse(notBefore) &&
      checked >= Date.parse(notBefore) &&
      checked <= now.getTime() &&
      now.getTime() < Date.parse(validUntil));
  if (
    record?.schemaVersion !== 1 ||
    record.repository !== repository ||
    record.sha !== source ||
    record.tag !== tag ||
    record.inputs !== inputs ||
    record.provenance?.runId !== registry.runId ||
    record.provenance.attempt !== registry.attempt ||
    record.candidate?.runId !== candidate.runId ||
    record.candidate.attempt !== candidate.attempt ||
    !Number.isFinite(started) ||
    !Number.isFinite(checked) ||
    started > checked ||
    !windowValid ||
    !Array.isArray(record.images) ||
    images.length < 1 ||
    new Set(images.map((i) => i.id)).size !== images.length ||
    record.images.length !== images.length
  )
    throw Error('Current exact-P registry evidence required');
  const entriesById = new Map();
  for (const image of images) {
    const matches = record.images.filter((r) => r.candidate?.id === image.id);
    if (matches.length !== 1) throw Error('Complete unique registry image observations required');
    const entry = matches[0];
    const job = candidate.jobs.find((j) => j.name === `Candidate index (${image.id})`);
    validateCandidate(entry.candidate, {
      repository,
      sha: source,
      tag,
      inputs,
      proof: { runId: candidate.runId, attempt: candidate.attempt, jobId: job?.id },
      image,
    });
    verifyIndex(entry.candidate, entry.index);
    if (
      entry.inspectedDigest !== entry.candidate.digest ||
      typeof entry.state?.present !== 'boolean' ||
      (entry.state.present
        ? entry.state.digest !== entry.candidate.digest
        : entry.state.digest !== '') ||
      (entry.state.latestBefore !== '' &&
        !/^sha256:[a-f0-9]{64}$/.test(entry.state.latestBefore ?? ''))
    )
      throw Error('Conflicting immutable registry identity');
    entriesById.set(image.id, entry);
  }
  const workerDef = images.find((i) => i.id === 'worker-runtimes');
  const appEntry = entriesById.get('app');
  if (workerDef && appEntry) {
    const workerEntry = entriesById.get('worker-runtimes');
    const expectedWorker = workerImageOf(workerEntry.candidate, {
      repository,
      sha: source,
      tag,
      runId: candidate.runId,
      attempt: candidate.attempt,
      image: workerDef,
    });
    for (const platform of appEntry.candidate.platforms) {
      if (!isDeepStrictEqual(platform.appIdentity?.workerImage, expectedWorker))
        throw Error('App candidate Worker image binding mismatch');
    }
  }
  return record;
}

/** Download from one observed current attempt; no registry command or credential is needed here. */
export function readRegistryEvidence(
  { repository, source, tag, inputs, candidate, images, notBefore, validUntil, expectedAttempt },
  {
    run = command,
    observe = observeRun,
    read = githubJson,
    directory,
    now = new Date(),
    pauseMs = 2000,
  } = {}
) {
  const registry = observe({
    repository,
    sha: source,
    runId: candidate.runId,
    required: [registryJob],
  });
  if (expectedAttempt !== undefined && registry.attempt !== expectedAttempt)
    throw Error('Registry observation attempt differs from named grant');
  const artifactMetadata = () => {
    const pages = read(
      `repos/${repository}/actions/runs/${registry.runId}/artifacts?per_page=100`,
      { paginate: true }
    );
    if (!Array.isArray(pages) || pages.some((p) => !Array.isArray(p.artifacts)))
      throw Error('Complete artifact pagination required');
    const artifacts = pages.flatMap((p) => p.artifacts);
    const matches = artifacts.filter((a) => a.name === `registry-admission-${registry.attempt}`);
    if (
      pages.some((p) => p.total_count !== artifacts.length) ||
      matches.length !== 1 ||
      !Number.isSafeInteger(matches[0].id) ||
      matches[0].id < 1 ||
      matches[0].expired !== false ||
      matches[0].workflow_run?.id !== registry.runId ||
      matches[0].workflow_run.head_sha !== source
    )
      throw Error('Unique current non-expired source artifact required');
    return matches[0].id;
  };
  const artifactId = artifactMetadata();
  const { recordBytes, record } = downloadArtifactIsolated({
    repository,
    runId: registry.runId,
    artifactName: `registry-admission-${registry.attempt}`,
    run,
    pauseMs,
    readResult: (dir) => {
      const bytes = readFileSync(join(dir, 'registry-admission.json'));
      const parsed = JSON.parse(bytes.toString('utf8'));
      try {
        validateRegistryEvidence(parsed, {
          repository,
          source,
          tag,
          inputs,
          candidate,
          registry,
          images,
          notBefore,
          validUntil,
          now,
        });
      } catch (validationError) {
        validationError.nonRetryable = true;
        throw validationError;
      }
      return { recordBytes: bytes, record: parsed };
    },
  });
  if (directory) {
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(join(directory, 'registry-admission.json'), recordBytes, {
      flag: 'wx',
      mode: 0o600,
    });
  }
  try {
    const current = observe({
      repository,
      sha: source,
      runId: registry.runId,
      required: [registryJob],
    });
    if (canonical(current) !== canonical(registry) || artifactMetadata() !== artifactId)
      throw Error('Registry observation attempt changed');
  } catch (error) {
    if (directory) rmSync(join(directory, 'registry-admission.json'), { force: true });
    throw error;
  }
  return {
    ...record,
    ...registry,
    artifactId,
    recordSha256: sha(recordBytes),
    images: record.images,
  };
}

/** Verify one explicitly named candidate run and attempt, deriving inputs and catalog from the exact commit SHA. */
export function readNamedCandidate(
  {
    repository,
    tag,
    sha: source,
    runId,
    attempt,
    branch,
    extraRequiredJobs = [],
    repoRoot = process.cwd(),
    notBefore,
    validUntil,
  },
  {
    run = command,
    read = githubJson,
    observe = observeRun,
    directory,
    now = new Date(),
    pauseMs = 2000,
    resolveInputs,
    resolveCatalog,
    inspectLiveIndex = (image, digest) =>
      JSON.parse(
        run('docker', ['buildx', 'imagetools', 'inspect', '--raw', `${image}@${digest}`], {
          attempts: 3,
          timeout: 60000,
        })
      ),
  } = {}
) {
  requireRepository(repository);
  parseVersionTag(tag);
  if (!/^[a-f0-9]{40}$/u.test(source ?? '')) throw Error('Exact 40-hex candidate SHA required');
  if (!Number.isSafeInteger(runId) || runId < 1)
    throw Error('Explicit named candidate runId required');
  if (!Number.isSafeInteger(attempt) || attempt < 1)
    throw Error('Explicit named candidate attempt required');
  const inputs = resolveInputs
    ? resolveInputs(repoRoot, source)
    : publicationInputsAt(repoRoot, source).sha256;
  const images = resolveCatalog
    ? resolveCatalog(repoRoot, source)
    : JSON.parse(
        run('git', ['show', `${source}:containers/images.json`], { cwd: repoRoot })
      ).images.filter((i) => i.release === true);
  if (!/^[a-f0-9]{64}$/u.test(inputs ?? '') || !Array.isArray(images) || images.length < 1)
    throw Error('Exact commit publication inputs and release catalog required');
  const required = [
    ...new Set([
      ...candidateJobs,
      registryJob,
      ...images.map((i) => `Candidate index (${i.id})`),
      ...extraRequiredJobs,
    ]),
  ];
  const observeWithRead = (opts) => observe(opts, { read });
  const candidate = observeWithRead({ repository, sha: source, runId, required, branch });
  if (candidate.attempt !== attempt)
    throw Error('Named candidate attempt differs from observed latest attempt');
  const evidence = readRegistryEvidence(
    {
      repository,
      source,
      tag,
      inputs,
      candidate,
      images,
      notBefore,
      validUntil,
      expectedAttempt: attempt,
    },
    { run, observe: observeWithRead, read, directory, now, pauseMs }
  );
  for (const def of images) {
    const entry = evidence.images.find((r) => r.candidate?.id === def.id);
    if (!entry) throw Error(`Complete candidate image required for ${def.id}`);
    const live = inspectLiveIndex(entry.candidate.image, entry.candidate.digest);
    verifyIndex(entry.candidate, live);
    for (const platform of def.platforms) {
      const hits = live.manifests.filter(
        (m) => `${m.platform?.os}/${m.platform?.architecture}` === platform
      );
      if (hits.length !== 1) throw Error(`Live GHCR digest mismatch for ${def.id} (${platform})`);
    }
  }
  reconfirmRunAttempt(
    {
      repository,
      sha: source,
      runId: candidate.runId,
      attempt: candidate.attempt,
      branch,
      workflowPath: '.github/workflows/ci.yml',
    },
    { read }
  );
  const pages = read(`repos/${repository}/actions/runs/${candidate.runId}/artifacts?per_page=100`, {
    paginate: true,
  });
  if (!Array.isArray(pages) || pages.some((p) => !Array.isArray(p.artifacts)))
    throw Error('Complete artifact pagination required');
  const artifacts = pages.flatMap((p) => p.artifacts);
  const matches = artifacts.filter((a) => a.name === `registry-admission-${candidate.attempt}`);
  if (
    pages.some((p) => p.total_count !== artifacts.length) ||
    matches.length !== 1 ||
    matches[0].id !== evidence.artifactId ||
    matches[0].expired !== false ||
    matches[0].workflow_run?.id !== candidate.runId ||
    matches[0].workflow_run.head_sha !== source
  )
    throw Error('Registry observation artifact changed after live verification');
  return {
    runId: candidate.runId,
    attempt: candidate.attempt,
    jobs: candidate.jobs,
    images: evidence.images,
    catalog: images,
    inputs,
    recordSha256: evidence.recordSha256,
    record: evidence,
  };
}

/** Main-push skip only: search completed runs on exact SHA and admit only when both CI and build-mode Golden pass full verification. */
export function isCandidateAlreadyAdmitted(
  { repository, tag, sha: source, repoRoot = process.cwd() },
  deps = {}
) {
  const read = deps.read ?? githubJson;
  const observeGolden = deps.observeGolden ?? observeGoldenBuildRun;
  const listRuns = (workflow) => {
    const response = read(
      `repos/${repository}/actions/workflows/${workflow}/runs?head_sha=${source}&status=completed&per_page=100`,
      { paginate: true }
    );
    const pages = Array.isArray(response) ? response : response ? [response] : [];
    if (!pages.length || pages.some((p) => !Array.isArray(p?.workflow_runs)))
      throw Error('Incomplete workflow run pagination');
    const runs = pages.flatMap((p) => p.workflow_runs);
    if (pages.some((p) => Number.isSafeInteger(p.total_count) && p.total_count !== runs.length))
      throw Error('Incomplete workflow run list');
    return runs.sort((a, b) => (b?.id ?? 0) - (a?.id ?? 0));
  };
  try {
    requireRepository(repository);
    parseVersionTag(tag);
    if (!/^[a-f0-9]{40}$/u.test(source ?? '')) return { admitted: false };
    let golden = null;
    for (const gr of listRuns('golden-path.yml')) {
      if (gr?.head_sha !== source || gr.conclusion !== 'success') continue;
      try {
        golden = observeGolden(
          { repository, sha: source, runId: gr.id, expectedAttempt: gr.run_attempt },
          { read }
        );
        break;
      } catch {}
    }
    if (!golden) return { admitted: false };
    const runCmd = deps.run ?? command;
    const derivedInputs = deps.resolveInputs
      ? deps.resolveInputs(repoRoot, source)
      : publicationInputsAt(repoRoot, source).sha256;
    const derivedCatalog = deps.resolveCatalog
      ? deps.resolveCatalog(repoRoot, source)
      : JSON.parse(
          runCmd('git', ['show', `${source}:containers/images.json`], { cwd: repoRoot })
        ).images.filter((i) => i.release === true);
    for (const cr of listRuns('ci.yml')) {
      if (
        cr?.head_sha !== source ||
        cr.status !== 'completed' ||
        cr.conclusion !== 'success' ||
        !(cr.event === 'workflow_dispatch' || (cr.event === 'push' && cr.head_branch === 'main'))
      )
        continue;
      try {
        const candidate = readNamedCandidate(
          { repository, tag, sha: source, runId: cr.id, attempt: cr.run_attempt, repoRoot },
          {
            ...deps,
            read,
            resolveInputs: () => derivedInputs,
            resolveCatalog: () => derivedCatalog,
          }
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
        return { admitted: true, candidate, golden };
      } catch {}
    }
    return { admitted: false };
  } catch {
    return { admitted: false };
  }
}

/** Observe completed candidate dependencies even while this same run is finishing its final read-only job. */
export function producerCandidate(
  repository,
  source,
  runId,
  currentAttempt,
  images,
  { read = githubJson } = {}
) {
  const required = [...candidateJobs, ...images.map((i) => `Candidate index (${i.id})`)];
  const metadata = read(`repos/${repository}/actions/runs/${runId}`);
  const pages = read(
    `repos/${repository}/actions/runs/${runId}/attempts/${currentAttempt}/jobs?per_page=100`,
    { paginate: true }
  );
  const jobs = pages.flatMap((p) => p.jobs);
  if (
    metadata.head_sha !== source ||
    metadata.run_attempt !== currentAttempt ||
    metadata.path !== '.github/workflows/ci.yml' ||
    metadata.repository.full_name !== repository ||
    !(
      (metadata.event === 'push' && metadata.head_branch === 'main') ||
      metadata.event === 'workflow_dispatch'
    ) ||
    pages.some((p) => p.total_count !== jobs.length) ||
    required.some((name) => {
      const matches = jobs.filter((j) => j.name === name);
      return (
        matches.length !== 1 ||
        matches[0].run_attempt !== currentAttempt ||
        matches[0].status !== 'completed' ||
        matches[0].conclusion !== 'success'
      );
    })
  )
    throw Error('Complete current candidate dependencies required');
  return { runId, attempt: currentAttempt, jobs };
}

/** Execute registry reads only in the reviewed CI job using its existing package-read authority. */
export function collectRegistryEvidence(
  { repository, source, tag, directory },
  { run = command } = {}
) {
  if (
    process.env.GITHUB_REPOSITORY !== repository ||
    process.env.GITHUB_SHA !== source ||
    process.env.GITHUB_JOB !== 'candidate-registry' ||
    commitAt('HEAD') !== source
  )
    throw Error('Registry producer is limited to the exact-source CI job');
  const currentRun = Number(process.env.GITHUB_RUN_ID),
    currentAttempt = Number(process.env.GITHUB_RUN_ATTEMPT);
  if (
    !Number.isSafeInteger(currentRun) ||
    currentRun < 1 ||
    !Number.isSafeInteger(currentAttempt) ||
    currentAttempt < 1
  )
    throw Error('CI run identity required');
  const images = JSON.parse(readFileSync('containers/images.json', 'utf8')).images.filter(
    (i) => i.release
  );
  const candidate = producerCandidate(repository, source, currentRun, currentAttempt, images);
  const inputs = publicationInputsAt(process.cwd(), source).sha256;
  const observations = [];
  const inspectionStartedAt = new Date().toISOString();
  mkdirSync(directory, { recursive: true });
  for (const image of images) {
    const dest = join(directory, image.id);
    const { recordBytes, record } = downloadArtifactIsolated({
      repository,
      runId: candidate.runId,
      artifactName: `candidate-${image.id}-${candidate.attempt}`,
      run,
      readResult: (dir) => {
        const bytes = readFileSync(join(dir, `${image.id}.json`));
        const parsed = JSON.parse(bytes.toString('utf8'));
        const job = candidate.jobs.find((j) => j.name === `Candidate index (${image.id})`);
        try {
          validateCandidate(parsed, {
            repository,
            sha: source,
            tag,
            inputs,
            proof: { runId: candidate.runId, attempt: candidate.attempt, jobId: job?.id },
            image,
          });
        } catch (validationError) {
          validationError.nonRetryable = true;
          throw validationError;
        }
        return { recordBytes: bytes, record: parsed };
      },
    });
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, `${image.id}.json`), recordBytes, { flag: 'wx' });
    const index = JSON.parse(
      run(
        'docker',
        ['buildx', 'imagetools', 'inspect', '--raw', `${record.image}@${record.digest}`],
        { attempts: 3, timeout: 60000 }
      )
    );
    verifyIndex(record, index);
    const inspectedDigest = resolveImageDigest(`${record.image}@${record.digest}`);
    const state = inspectReleaseImageState({
      versionTag: `${record.image}:${tag}`,
      versionWithoutVTag: `${record.image}:${tag.slice(1)}`,
      shaTag: `${record.image}:sha-${source.slice(0, 12)}`,
      latestTag: `${record.image}:latest`,
    });
    observations.push({ candidate: record, index, inspectedDigest, state });
  }
  const record = {
    schemaVersion: 1,
    repository,
    sha: source,
    tag,
    inputs,
    provenance: { runId: currentRun, attempt: currentAttempt },
    candidate: { runId: candidate.runId, attempt: candidate.attempt },
    inspectionStartedAt,
    checkedAt: new Date().toISOString(),
    images: observations,
  };
  validateRegistryEvidence(record, {
    repository,
    source,
    tag,
    inputs,
    candidate,
    registry: { runId: currentRun, attempt: currentAttempt },
    images,
    notBefore: record.inspectionStartedAt,
    validUntil: new Date(Date.parse(record.checkedAt) + 1).toISOString(),
    now: new Date(record.checkedAt),
  });
  writeFileSync(
    join(directory, 'registry-admission.json'),
    `${JSON.stringify(record, null, 2)}\n`,
    { flag: 'wx' }
  );
  return record;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values } = parseArgs({
      options: {
        tag: { type: 'string' },
        directory: { type: 'string' },
      },
    });
    if (!values.tag || !values.directory)
      throw Error('Explicit intended tag and output directory required');
    const record = collectRegistryEvidence({
      repository: process.env.GITHUB_REPOSITORY,
      source: process.env.GITHUB_SHA,
      tag: values.tag,
      directory: values.directory,
    });
    console.log(
      JSON.stringify({ sha: record.sha, checkedAt: record.checkedAt, images: record.images.length })
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
