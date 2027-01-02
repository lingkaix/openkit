#!/usr/bin/env node
/** Build evidence for digest-only prerelease candidates and refuse promotion across source identities. */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { parseReleaseNotesInput } from './release-notes.mjs';
import {
  githubJson,
  observeGoldenBuildRun,
  parsePositiveIntegerOption,
  reconfirmRunAttempt,
} from './release-observe.mjs';
import {
  isDirectStableTag,
  isFreshInstallCandidateTag,
  parseVersionTag,
} from './release-preflight.mjs';
import { publicationInputsAt } from './release-publication-check.mjs';
import { isCandidateAlreadyAdmitted, readNamedCandidate } from './release-registry-evidence.mjs';
import {
  workerImageOf as safetyWorkerImageOf,
  validateCandidate,
  validateCandidatePlatform,
  verifyIndex,
} from './release-safety.mjs';

export { validateCandidate, verifyIndex };

/** Preserve historical identity checks for previous 0.x releases and admit direct stable candidates. */
function candidateTag(tag) {
  if (isDirectStableTag(tag)) return true;
  try {
    return parseVersionTag(tag).includes('-');
  } catch {
    return false;
  }
}

const digestPattern = /^sha256:[a-f0-9]{64}$/;
/** Refuse before a candidate can influence a release identity. */
function requireFact(value, message) {
  if (!value) throw Error(`Candidate refused: ${message}`);
}

/** Name the Worker image that an App carries, from the index record of the same source and run attempt. */
export function workerImageOf(record, opts) {
  return safetyWorkerImageOf(record, {
    ...opts,
    image:
      opts.image?.id === 'worker-runtimes'
        ? opts.image
        : catalog().find((entry) => entry.id === 'worker-runtimes'),
  });
}

/** Map a child failure to a closed status token; never copy command output. */
function safeStatus(error) {
  const source = error?.error ?? error;
  if (source?.code === 'ETIMEDOUT' || error?.killed) return 'timeout';
  if (typeof error?.signal === 'string' && error.signal) return `signal ${error.signal}`;
  if (typeof source?.signal === 'string' && source.signal) return `signal ${source.signal}`;
  if (Number.isInteger(error?.status)) return `status ${error.status}`;
  if (Number.isInteger(source?.status)) return `status ${source.status}`;
  return 'status unknown';
}

/** Read the last trusted smoke stage written before the failing command; ignore command output. */
function trustedSmokeStage(text) {
  let stage = 'smoke';
  for (const line of String(text ?? '').split('\n')) {
    if (line === 'worker-seed' || line === 'installed-smoke') stage = line;
  }
  return stage;
}

/** Parse inspect output without echoing unreadable stdout. */
function readInspect(text) {
  try {
    const parsed = JSON.parse(text);
    requireFact(
      Array.isArray(parsed) &&
        parsed[0] &&
        parsed[0].Config &&
        parsed[0].Config.Labels &&
        typeof parsed[0].Config.Labels === 'object',
      'inspect labels'
    );
    return parsed[0];
  } catch (error) {
    if (typeof error?.message === 'string' && error.message.startsWith('Candidate refused:'))
      throw error;
    throw Error('Candidate operation failed: inspect status unknown');
  }
}

/** Capture only non-secret program output; transport errors never print command environments. */
function run(executable, args, { env = process.env, stage } = {}) {
  try {
    return execFileSync(executable, args, {
      encoding: 'utf8',
      timeout: 600000,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    }).trim();
  } catch (error) {
    if (stage) throw Error(`Candidate operation failed: ${stage} ${safeStatus(error)}`);
    throw Error(`Candidate operation failed: ${executable}`);
  }
}

/** Run the smoke owner with a trusted stage channel that children cannot write. */
function runSmoke(args, env) {
  const result = spawnSync('bash', args, {
    encoding: 'utf8',
    timeout: 600000,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    env,
  });
  if (result.status === 0) return (result.stdout ?? '').trim();
  throw Error(
    `Candidate operation failed: ${trustedSmokeStage(result.output?.[3])} ${safeStatus(result)}`
  );
}

/** Read the existing catalog; no second image or platform owner exists. */
function catalog() {
  return JSON.parse(readFileSync('containers/images.json', 'utf8')).images.filter((i) => i.release);
}

/** Require the checked-out immutable source and optionally compute its publication input closure. */
function source({ includeInputs = true } = {}) {
  const repository = process.env.GITHUB_REPOSITORY;
  const sha = process.env.GITHUB_SHA;
  requireFact(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository ?? ''), 'source repository');
  requireFact(run('git', ['rev-parse', 'HEAD']) === sha, 'checkout differs from P');
  return includeInputs
    ? { repository, sha, inputs: publicationInputsAt(process.cwd(), sha).sha256 }
    : { repository, sha };
}

/** Emit bounded Actions outputs without evaluating the supplied values as shell text. */
function output(values) {
  for (const [key, value] of Object.entries(values)) {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (text.includes('\n')) console.log(`${key}<<OPENKIT_OUTPUT\n${text}\nOPENKIT_OUTPUT`);
    else console.log(`${key}=${text}`);
  }
}

/** Resolve the intended tag from an explicit dispatch or the single committed untagged notes input. */
export function selectTag({ explicit = '', notes, tags, repository }) {
  const candidates = notes.filter(
    (tag) =>
      candidateTag(tag) &&
      !tags.includes(tag) &&
      (repository !== 'lingkaix/openkit' ||
        isDirectStableTag(tag) ||
        isFreshInstallCandidateTag(tag) ||
        /^v[1-9]\d*\.0\.0-/u.test(tag))
  );
  if (explicit) {
    requireFact(candidates.includes(explicit), 'intended tag needs committed unused notes');
    return explicit;
  }
  requireFact(candidates.length <= 1, 'ambiguous intended release tag');
  return candidates[0] ?? '';
}

/** Derive every native platform build once and retain the existing Worker smoke job identities. The Workers come first, because an App carries the reference of its Worker image. */
export function candidateMatrix(images) {
  return {
    include: images.flatMap((i) =>
      i.platforms.map((platform) => ({
        ...i,
        platform,
        architecture: platform.split('/')[1],
        runner: platform === 'linux/arm64' ? 'ubuntu-24.04-arm' : 'ubuntu-24.04',
        jobName:
          i.kind === 'worker'
            ? `Smoke ${i.id} (${platform})`
            : `Candidate image (${i.id}, ${platform})`,
      }))
    ),
  };
}

/** Preserve release OCI labels and supply the same immutable identity to App and Worker builds. Only an App build takes `workerImage`. */
export function imageIdentity({ repository, sha, tag, created, image, workerImage }) {
  requireFact(candidateTag(tag), 'candidate tag identity');
  const labels = [
    `org.opencontainers.image.title=${image.repository}`,
    `org.opencontainers.image.description=OpenKit ${image.id} release image`,
    `org.opencontainers.image.source=https://github.com/${repository}`,
    `org.opencontainers.image.revision=${sha}`,
    `org.opencontainers.image.version=${tag.slice(1)}`,
    `org.opencontainers.image.created=${created}`,
    'org.opencontainers.image.licenses=Apache-2.0',
    `org.openkit.image.id=${image.id}`,
    `org.openkit.image.kind=${image.kind}`,
  ];
  if (image.runtimes?.length)
    labels.push(`org.openkit.worker.runtimes=${image.runtimes.join(',')}`);
  if (image.workerContract) labels.push(`org.openkit.worker.contract=${image.workerContract}`);
  const args = ['app', 'worker'].includes(image.kind)
    ? [`OPENKIT_RELEASE_TAG=${tag}`, `OPENKIT_SOURCE_COMMIT=${sha}`]
    : [];
  if (workerImage)
    args.push(
      `OPENKIT_WORKER_IMAGE=${workerImage.reference}`,
      `OPENKIT_WORKER_IMAGE_PLATFORMS=${workerImage.platforms.map((p) => `${p.platform}=${p.digest}`).join(' ')}`
    );
  return {
    image: `ghcr.io/${repository.split('/')[0].toLowerCase()}/${image.repository}`,
    labels: labels.join('\n'),
    args: args.join('\n'),
  };
}

/** Keep pre-tag registry references outside every public release identity namespace. */
export function candidateReference({ image, sha, runId, attempt }) {
  requireFact(
    /^ghcr\.io\/[a-z0-9._/-]+$/.test(image) &&
      /^[a-f0-9]{40}$/.test(sha) &&
      Number.isSafeInteger(runId) &&
      runId > 0 &&
      Number.isSafeInteger(attempt) &&
      attempt > 0,
    'candidate-only reference'
  );
  return `${image}:candidate-${sha}-${runId}-${attempt}`;
}

/** Run exact registry bytes, then record metadata and the App identity from that same immutable image. */
function smokePlatform({ image, digest, platform, definition, workerImage }) {
  requireFact(digestPattern.test(digest), 'built platform digest');
  const reference = `${image}@${digest}`;
  run('docker', ['pull', '--platform', platform, reference], { stage: 'pull' });
  // The catalog smoke owner also proves network-free Worker-base derivation; do not replace it with only the installed smoke command.
  runSmoke(['scripts/docker/smoke-image.sh', definition.id, reference], {
    ...process.env,
    DOCKER_DEFAULT_PLATFORM: platform,
    OPENKIT_CANDIDATE_SMOKE_STAGE: '1',
  });
  const observed = readInspect(
    run('docker', ['image', 'inspect', reference], { stage: 'inspect' })
  );
  const result = {
    platform,
    digest,
    labels: observed.Config.Labels,
    smoke: { sha: process.env.GITHUB_SHA, digest, conclusion: 'success' },
  };
  if (definition.kind === 'app') {
    try {
      result.appIdentity = JSON.parse(
        run('docker', [
          'run',
          '--rm',
          '--platform',
          platform,
          '--entrypoint',
          'cat',
          reference,
          '/usr/local/lib/openkit/release-identity.json',
        ])
      );
    } catch (error) {
      if (typeof error?.message === 'string' && error.message.startsWith('Candidate ')) throw error;
      throw Error('Candidate refused: App identity');
    }
    requireFact(
      isDeepStrictEqual(result.appIdentity.workerImage, workerImage),
      'Worker image that the App carries'
    );
  }
  return result;
}

/** Materialize one image record strictly from the named, verified candidate run and build-mode Golden pair; never searches and never downloads per-image artifacts. */
export function fetchCandidate(
  {
    identity,
    tag,
    image,
    directory,
    runId,
    attempt,
    goldenRunId,
    goldenAttempt,
    repoRoot = process.cwd(),
  },
  deps = {}
) {
  requireFact(Number.isSafeInteger(runId) && runId >= 1, 'explicit granted runId');
  requireFact(Number.isSafeInteger(attempt) && attempt >= 1, 'explicit granted attempt');
  requireFact(
    Number.isSafeInteger(goldenRunId) && goldenRunId >= 1,
    'explicit granted goldenRunId'
  );
  requireFact(
    Number.isSafeInteger(goldenAttempt) && goldenAttempt >= 1,
    'explicit granted goldenAttempt'
  );
  const read = deps.read ?? githubJson;
  const observeGolden = deps.observeGolden ?? observeGoldenBuildRun;
  const verified = readNamedCandidate(
    {
      repository: identity.repository,
      tag,
      sha: identity.sha,
      runId,
      attempt,
      repoRoot,
    },
    { ...deps, read }
  );
  const golden = observeGolden(
    {
      repository: identity.repository,
      sha: identity.sha,
      runId: goldenRunId,
      expectedAttempt: goldenAttempt,
    },
    { read }
  );
  reconfirmRunAttempt(
    {
      repository: identity.repository,
      sha: identity.sha,
      runId: verified.runId,
      attempt: verified.attempt,
      workflowPath: '.github/workflows/ci.yml',
    },
    { read }
  );
  reconfirmRunAttempt(
    {
      repository: identity.repository,
      sha: identity.sha,
      runId: golden.runId,
      attempt: golden.attempt,
      workflowPath: '.github/workflows/golden-path.yml',
    },
    { read }
  );
  const entry = verified.images.find((r) => r.candidate?.id === image.id);
  requireFact(entry, 'verified registry image entry');
  if (identity.inputs !== undefined)
    requireFact(entry.candidate.inputs === identity.inputs, 'candidate inputs match checkout');
  const indexJob = verified.jobs.find((j) => j.name === `Candidate index (${image.id})`);
  requireFact(indexJob && Number.isSafeInteger(indexJob.id) && indexJob.id > 0, 'index job proof');
  const proof = {
    runId: verified.runId,
    attempt: verified.attempt,
    jobId: indexJob.id,
    goldenRunId: golden.runId,
    goldenAttempt: golden.attempt,
  };
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${image.id}.json`), JSON.stringify(entry.candidate));
  return { record: entry.candidate, proof };
}

/** Operate only candidate build evidence; release-tag mutation stays in the existing promotion step. */
async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      id: { type: 'string' },
      tag: { type: 'string' },
      platform: { type: 'string' },
      digest: { type: 'string' },
      directory: { type: 'string' },
      'worker-record': { type: 'string' },
      'run-id': { type: 'string' },
      attempt: { type: 'string' },
      'golden-run-id': { type: 'string' },
      'golden-attempt': { type: 'string' },
    },
  });
  const action = positionals[0];
  const images = catalog();
  if (action === 'select') {
    const tag = selectTag({
      explicit: values.tag,
      repository: process.env.GITHUB_REPOSITORY,
      notes: readdirSync('release-notes')
        .filter((n) => n.endsWith('.md'))
        .map((n) => n.slice(0, -3)),
      tags: run('git', ['tag', '--list']).split('\n'),
    });
    if (tag) parseReleaseNotesInput(readFileSync(`release-notes/${tag}.md`, 'utf8'), tag);
    const direct = isDirectStableTag(tag);
    let alreadyAdmitted = false;
    if (
      tag &&
      !direct &&
      process.env.GITHUB_EVENT_NAME === 'push' &&
      process.env.GITHUB_REF === 'refs/heads/main' &&
      process.env.GITHUB_REPOSITORY &&
      /^[a-f0-9]{40}$/u.test(process.env.GITHUB_SHA ?? '')
    ) {
      alreadyAdmitted = isCandidateAlreadyAdmitted({
        repository: process.env.GITHUB_REPOSITORY,
        tag,
        sha: process.env.GITHUB_SHA,
        repoRoot: process.cwd(),
      }).admitted;
    }
    output({
      enabled: String(Boolean(tag)),
      direct: String(direct),
      tag,
      already_admitted: String(alreadyAdmitted),
      'worker-matrix': candidateMatrix(images.filter((i) => i.kind === 'worker')),
      'app-matrix': candidateMatrix(images.filter((i) => i.kind === 'app')),
    });
    return;
  }
  const identity = source({ includeInputs: action !== 'fetch' });
  const image = images.find((i) => i.id === values.id);
  requireFact(image && values.tag, 'catalog image and intended tag');
  /** Read the Worker image for an App build or smoke; a Worker carries none. */
  const workerImage = () => {
    if (image.kind !== 'app') return undefined;
    requireFact(values['worker-record'], 'an App needs the index record of its Worker image');
    return workerImageOf(JSON.parse(readFileSync(values['worker-record'], 'utf8')), {
      ...identity,
      tag: values.tag,
      runId: Number(process.env.GITHUB_RUN_ID),
      attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
    });
  };
  if (action === 'identity') {
    output(
      imageIdentity({
        ...identity,
        tag: values.tag,
        image,
        created: run('git', ['show', '-s', '--format=%cI', identity.sha]),
        workerImage: workerImage(),
      })
    );
  } else if (action === 'platform') {
    requireFact(image.platforms.includes(values.platform), 'catalog platform');
    const metadata = imageIdentity({ ...identity, tag: values.tag, image, created: '' });
    const platform = smokePlatform({
      image: metadata.image,
      digest: values.digest,
      platform: values.platform,
      definition: image,
      workerImage: workerImage(),
    });
    const record = {
      ...identity,
      tag: values.tag,
      id: image.id,
      provenance: {
        runId: Number(process.env.GITHUB_RUN_ID),
        attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
      },
      ...platform,
    };
    mkdirSync(values.directory, { recursive: true });
    writeFileSync(
      join(values.directory, `${image.id}-${values.platform.split('/')[1]}.json`),
      JSON.stringify(record)
    );
  } else if (action === 'index') {
    const records = readdirSync(values.directory)
      .filter((n) => n.startsWith(`${image.id}-`) && n.endsWith('.json'))
      .map((n) => JSON.parse(readFileSync(join(values.directory, n), 'utf8')));
    requireFact(records.length === image.platforms.length, 'complete platform records');
    for (const r of records)
      requireFact(
        r.repository === identity.repository &&
          r.sha === identity.sha &&
          r.tag === values.tag &&
          r.inputs === identity.inputs &&
          r.provenance.runId === Number(process.env.GITHUB_RUN_ID) &&
          r.provenance.attempt === Number(process.env.GITHUB_RUN_ATTEMPT),
        'platform provenance'
      );
    const platforms = image.platforms.map((platform) => {
      const matches = records.filter((r) => r.platform === platform);
      requireFact(matches.length === 1, 'unique catalog platform');
      validateCandidatePlatform(matches[0], { ...identity, tag: values.tag, image });
      const { digest, labels, smoke, appIdentity } = matches[0];
      return { platform, digest, labels, smoke, ...(appIdentity ? { appIdentity } : {}) };
    });
    const coordinate = imageIdentity({ ...identity, tag: values.tag, image, created: '' }).image;
    const candidate = candidateReference({
      image: coordinate,
      sha: identity.sha,
      runId: Number(process.env.GITHUB_RUN_ID),
      attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
    });
    // Only the index has a candidate-only reference. Platform builds push by digest; no release identity moves.
    run('docker', [
      'buildx',
      'imagetools',
      'create',
      '--tag',
      candidate,
      ...platforms.map((r) => `${coordinate}@${r.digest}`),
    ]);
    const digest = run('docker', [
      'buildx',
      'imagetools',
      'inspect',
      '--format',
      '{{.Manifest.Digest}}',
      candidate,
    ]);
    requireFact(digestPattern.test(digest), 'candidate index digest');
    const record = {
      schemaVersion: 1,
      ...identity,
      tag: values.tag,
      id: image.id,
      image: coordinate,
      digest,
      provenance: records[0].provenance,
      platforms,
    };
    verifyIndex(
      record,
      JSON.parse(
        run('docker', ['buildx', 'imagetools', 'inspect', '--raw', `${coordinate}@${digest}`])
      )
    );
    writeFileSync(join(values.directory, `${image.id}.json`), JSON.stringify(record));
  } else if (action === 'fetch') {
    const { record, proof } = fetchCandidate({
      identity,
      tag: values.tag,
      image,
      directory: values.directory,
      runId: parsePositiveIntegerOption(values['run-id'], 'candidate runId', { required: true }),
      attempt: parsePositiveIntegerOption(values.attempt, 'candidate attempt', { required: true }),
      goldenRunId: parsePositiveIntegerOption(values['golden-run-id'], 'build-mode goldenRunId', {
        required: true,
      }),
      goldenAttempt: parsePositiveIntegerOption(
        values['golden-attempt'],
        'build-mode goldenAttempt',
        { required: true }
      ),
    });
    output({
      digest: record.digest,
      run_id: String(proof.runId),
      attempt: String(proof.attempt),
      golden_run_id: String(proof.goldenRunId),
      golden_attempt: String(proof.goldenAttempt),
      proof,
      record: join(values.directory, `${image.id}.json`),
    });
  } else
    throw Error(
      'Usage: release-candidate.mjs select|identity|platform|index|fetch with explicit inputs'
    );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
