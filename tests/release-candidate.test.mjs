// openkit-test-platform: posix
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  candidateReference,
  imageIdentity,
  selectTag,
  validateCandidate,
  verifyIndex,
  workerImageOf,
} from '../scripts/release-candidate.mjs';
import { publicationInputsAt } from '../scripts/release-publication-check.mjs';

/** A complete digest-only candidate, observed in the exact workflow run that produced it. */
function fixture(sha = 'a'.repeat(40)) {
  const context = {
    repository: 'example/openkit',
    sha,
    tag: 'v0.1.0-rc.99',
    inputs: 'b'.repeat(64),
    proof: { runId: 41, attempt: 2, jobId: 900 },
    image: {
      id: 'app',
      repository: 'openkit-app',
      kind: 'app',
      platforms: ['linux/amd64', 'linux/arm64'],
    },
  };
  const record = {
    schemaVersion: 1,
    repository: context.repository,
    sha: context.sha,
    tag: context.tag,
    inputs: context.inputs,
    provenance: { runId: 41, attempt: 2 },
    id: 'app',
    image: 'ghcr.io/example/openkit-app',
    digest: `sha256:${'c'.repeat(64)}`,
    platforms: context.image.platforms.map((platform, index) => {
      const digest = `sha256:${String(index + 1).repeat(64)}`;
      return {
        platform,
        digest,
        labels: {
          'org.opencontainers.image.source': 'https://github.com/example/openkit',
          'org.opencontainers.image.revision': context.sha,
          'org.opencontainers.image.version': context.tag.slice(1),
        },
        appIdentity: { releaseTag: context.tag, sourceCommit: context.sha },
        smoke: { sha: context.sha, digest, conclusion: 'success' },
      };
    }),
  };
  return { record, context };
}

test('a complete exact-P candidate preserves the index and every platform digest', () => {
  const { record, context } = fixture();
  assert.equal(validateCandidate(record, context), record);
});

test('the registry index must contain precisely the recorded platform digests', () => {
  const { record } = fixture();
  const index = {
    manifests: record.platforms.map((p) => ({
      digest: p.digest,
      platform: { os: 'linux', architecture: p.platform.split('/')[1] },
    })),
  };
  assert.doesNotThrow(() => verifyIndex(record, index));
  for (const manifests of [
    [],
    index.manifests.slice(1),
    [...index.manifests, index.manifests[0]],
    [{ ...index.manifests[0], digest: `sha256:${'d'.repeat(64)}` }, index.manifests[1]],
  ])
    assert.throws(() => verifyIndex(record, { manifests }), /Candidate refused:/);
});

test('candidate selection requires one committed unused prerelease input and tolerates ordinary main', () => {
  assert.equal(selectTag({ notes: ['v0.1.0-rc.6'], tags: ['v0.1.0-rc.6'] }), '');
  assert.equal(selectTag({ notes: ['v0.1.0-rc.8'], tags: [] }), 'v0.1.0-rc.8');
  assert.throws(() => selectTag({ notes: ['v0.1.0-rc.8', 'v0.1.0-rc.9'], tags: [] }));
  assert.throws(() =>
    selectTag({ explicit: 'v0.1.0-rc.6', notes: ['v0.1.0-rc.6'], tags: ['v0.1.0-rc.6'] })
  );
});

test('App and Worker candidates embed the same exact release identity with deterministic OCI metadata', () => {
  const { context } = fixture();
  const input = { ...context, created: '2026-10-15T00:00:00Z' };
  const app = imageIdentity(input);
  assert.equal(
    app.args,
    `OPENKIT_RELEASE_TAG=${context.tag}\nOPENKIT_SOURCE_COMMIT=${context.sha}`
  );
  assert.equal(
    imageIdentity({ ...input, image: { ...context.image, kind: 'worker' } }).args,
    app.args
  );
  assert.equal(app.labels, imageIdentity(input).labels);
  assert.match(app.labels, /org.opencontainers.image.created=2026-10-15T00:00:00Z/);
});

/** Put a Cargo double on the path. The publication proof of every platform record asks Cargo for its inputs. */
function fakeCargo(directory, log) {
  const extractor = join(directory, 'seed-extractor');
  // Publication proof reads Cargo dep-info and validates its package-relative inputs in Git.
  writeFileSync(`${extractor}.d`, 'nanohost: src/main.rs\n\nsrc/main.rs:\n');
  writeFileSync(
    join(directory, 'cargo'),
    `#!${process.execPath}
const fs = require('node:fs');
// Publication proof uses a restricted environment without CALLS.
process.env.CALLS ??= ${JSON.stringify(log)};
fs.appendFileSync(process.env.CALLS, JSON.stringify({args:['cargo', ...process.argv.slice(2)]})+'\\n');
// Like a runner with an empty Cargo home: an offline build finds only what a locked fetch brought.
const fetched = ${JSON.stringify(join(directory, 'crates-fetched'))};
if (process.argv[2] === 'fetch') {
  if (!process.argv.includes('--locked')) process.exit(47);
  fs.writeFileSync(fetched, '');
  process.exit(0);
}
if (process.argv.includes('--offline') && !fs.existsSync(fetched)) process.exit(101);
console.log(JSON.stringify({reason:'compiler-artifact', manifest_path:require('node:path').join(process.cwd(),'apps/nanohost/Cargo.toml'), target:{name:'nanohost',kind:['bin']}, profile:{test:true}, executable:${JSON.stringify(extractor)}, filenames:[${JSON.stringify(extractor)}]}));
console.log(JSON.stringify({reason:'build-finished', success:true}));
`,
    { mode: 0o755 }
  );
  return extractor;
}

/** The index record that the Worker stage of the same run attempt leaves for the App build. */
function workerRecord({ sha = 'a'.repeat(40), ...change } = {}) {
  return {
    ...fixture(sha).record,
    id: 'worker-runtimes',
    image: 'ghcr.io/example/openkit-worker-runtimes',
    digest: `sha256:${'e'.repeat(64)}`,
    ...change,
  };
}
const workerImage = {
  reference: `ghcr.io/example/openkit-worker-runtimes@sha256:${'e'.repeat(64)}`,
  platforms: [
    { platform: 'linux/amd64', digest: `sha256:${'1'.repeat(64)}` },
    { platform: 'linux/arm64', digest: `sha256:${'2'.repeat(64)}` },
  ],
};

test('an App build takes the Worker image only from the index record of its own source and run attempt', () => {
  const { context } = fixture();
  const own = { ...context, runId: 41, attempt: 2 };
  assert.deepEqual(workerImageOf(workerRecord(), own), workerImage);
  for (const change of [
    { sha: 'b'.repeat(40) },
    { tag: 'v0.1.0-rc.98' },
    { provenance: { runId: 41, attempt: 1 } },
    { provenance: { runId: 40, attempt: 2 } },
    { id: 'worker-common' },
    { digest: undefined },
    { platforms: [] },
    { platforms: [{ platform: 'linux/amd64' }] },
  ])
    assert.throws(
      () => workerImageOf(workerRecord(change), own),
      /Candidate refused: Worker index/,
      JSON.stringify(change)
    );
  assert.equal(
    imageIdentity({ ...context, created: '', workerImage })
      .args.split('\n')
      .slice(2)
      .join('\n'),
    `OPENKIT_WORKER_IMAGE=${workerImage.reference}\nOPENKIT_WORKER_IMAGE_PLATFORMS=linux/amd64=sha256:${'1'.repeat(64)} linux/arm64=sha256:${'2'.repeat(64)}`
  );
});

for (const platform of ['linux/amd64', 'linux/arm64']) {
  test(`an App build requires the exact Worker smoke pass for ${platform}`, () => {
    const { context } = fixture();
    const own = { ...context, runId: 41, attempt: 2 };
    for (const change of [
      'missing platform',
      'duplicate',
      'missing smoke',
      'failure',
      'sha',
      'digest',
    ]) {
      const record = workerRecord();
      const entry = record.platforms.find((p) => p.platform === platform);
      if (change === 'missing platform')
        record.platforms = record.platforms.filter((p) => p !== entry);
      if (change === 'duplicate')
        entry.platform = record.platforms.find((p) => p !== entry).platform;
      if (change === 'missing smoke') delete entry.smoke;
      if (change === 'failure') entry.smoke.conclusion = 'failure';
      if (change === 'sha') entry.smoke.sha = 'b'.repeat(40);
      if (change === 'digest') entry.smoke.digest = record.digest;
      assert.throws(() => workerImageOf(record, own), /Candidate refused:/, change);
    }
  });
}

for (const [name, carried, expected] of [
  ['records an App that carries its Worker image', workerImage, 0],
  ['refuses an App that carries no Worker image', undefined, 1],
  [
    'refuses an App that carries another Worker image',
    { ...workerImage, reference: workerImage.reference.replace(/e{64}$/u, 'f'.repeat(64)) },
    1,
  ],
])
  test(`the App smoke ${name}`, (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'openkit-candidate-app-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const sha = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    fakeCargo(directory, join(directory, 'calls.log'));
    const record = join(directory, 'worker-runtimes.json');
    writeFileSync(record, JSON.stringify(workerRecord({ sha })));
    const identity = { releaseTag: 'v0.1.0-rc.99', sourceCommit: sha, workerImage: carried };
    writeFileSync(
      join(directory, 'docker'),
      `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('--entrypoint')) console.log(${JSON.stringify(JSON.stringify(identity))});
else if (args[0] === 'image') console.log('[{"Config":{"Labels":{}}}]');
else if (!['pull', 'run'].includes(args[0])) process.exit(46);
`,
      { mode: 0o755 }
    );
    const result = spawnSync(
      process.execPath,
      [
        'scripts/release-candidate.mjs',
        'platform',
        ...['--id', 'app', '--tag', 'v0.1.0-rc.99', '--platform', 'linux/amd64'],
        ...['--digest', `sha256:${'d'.repeat(64)}`, '--worker-record', record],
        ...['--directory', join(directory, 'observations')],
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${directory}:${process.env.PATH}`,
          GITHUB_REPOSITORY: 'example/openkit',
          GITHUB_SHA: sha,
          GITHUB_RUN_ID: '41',
          GITHUB_RUN_ATTEMPT: '2',
        },
      }
    );
    assert.equal(result.status, expected, result.stderr);
    if (expected) assert.match(result.stderr, /Worker image that the App carries/);
    assert.equal(existsSync(join(directory, 'observations/app-amd64.json')), !expected);
  });

test('candidate-only references cannot select any public release tag or Latest pointer', () => {
  const reference = candidateReference({
    image: 'ghcr.io/example/openkit-app',
    sha: 'a'.repeat(40),
    runId: 41,
    attempt: 2,
  });
  assert.match(reference, /:candidate-[a-f0-9]{40}-41-2$/);
  assert.doesNotMatch(reference, /:(?:v\d|\d|sha-|latest)/);
  assert.throws(() =>
    candidateReference({
      image: 'ghcr.io/example/openkit-app:latest',
      sha: 'a'.repeat(40),
      runId: 41,
      attempt: 2,
    })
  );
});

test('a new Git commit with an identical tree invalidates the old platform records before index publication', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-candidate-new-p-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture',
  };
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: root, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '--initial-branch=fixture');
  mkdirSync(join(root, '.github/workflows'), { recursive: true });
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'containers'));
  const image = fixture().context.image;
  writeFileSync(
    join(root, 'containers/images.json'),
    JSON.stringify({ images: [{ ...image, release: true }] })
  );
  writeFileSync(join(root, 'scripts/fixture.mjs'), 'export const fixture = true;\n');
  writeFileSync(
    join(root, '.github/workflows/ci.yml'),
    'jobs:\n' +
      ['publish-container-images', 'github-release', 'verify-release']
        .map((n) => `  ${n}:\n    steps:\n      - run: node scripts/fixture.mjs\n`)
        .join('')
  );
  git('add', '.');
  git('commit', '-m', 'fixture source P');
  const oldP = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  git('commit', '--allow-empty', '-m', 'new P with identical product bytes');
  const newP = git('rev-parse', 'HEAD');
  assert.notEqual(oldP, newP);
  assert.equal(git('rev-parse', 'HEAD^{tree}'), tree);
  const inputs = publicationInputsAt(root, newP).sha256;
  assert.equal(inputs, publicationInputsAt(root, oldP).sha256);
  const directory = join(root, 'observations');
  mkdirSync(directory);
  for (const p of fixture().record.platforms)
    writeFileSync(
      join(directory, `app-${p.platform.split('/')[1]}.json`),
      JSON.stringify({
        ...p,
        repository: 'example/openkit',
        sha: oldP,
        tag: 'v0.1.0-rc.99',
        inputs,
        id: 'app',
        provenance: { runId: 41, attempt: 2 },
      })
    );
  const log = join(root, 'calls.log');
  writeFileSync(
    join(root, 'docker'),
    `#!${process.execPath}\nrequire('node:fs').appendFileSync(process.env.CALLS, 'unexpected registry effect');\nprocess.exit(7);\n`,
    { mode: 0o755 }
  );
  const script = new URL('../scripts/release-candidate.mjs', import.meta.url).pathname;
  const result = spawnSync(
    process.execPath,
    [script, 'index', '--id', 'app', '--tag', 'v0.1.0-rc.99', '--directory', directory],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...env,
        PATH: `${root}:${process.env.PATH}`,
        GITHUB_REPOSITORY: 'example/openkit',
        GITHUB_SHA: newP,
        GITHUB_RUN_ID: '41',
        GITHUB_RUN_ATTEMPT: '2',
        CALLS: log,
      },
    }
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /platform provenance/);
  assert.equal(existsSync(log), false);
});

for (const platform of ['linux/amd64', 'linux/arm64'])
  for (const fail of [false, 'seed', 'base', 'derivation'])
    test(`actual candidate platform driver ${fail ? `refuses failed ${fail}` : 'records successful'} ${platform} digest smoke`, (t) => {
      const directory = mkdtempSync(join(tmpdir(), 'openkit-candidate-driver-'));
      t.after(() => rmSync(directory, { recursive: true, force: true }));
      const sha = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
      const digest = `sha256:${'d'.repeat(64)}`;
      const log = join(directory, 'calls.log');
      const output = join(directory, 'observations');
      const extractor = fakeCargo(directory, log);
      writeFileSync(
        extractor,
        `#!${process.execPath}
const fs = require('node:fs');
const source = fs.readFileSync(process.env.OPENKIT_WORKER_SEED_ARCHIVE, 'utf8').trim();
fs.appendFileSync(process.env.CALLS, JSON.stringify({args:['extract', source]})+'\\n');
if (process.env.FAIL_SMOKE === 'seed' && source.endsWith(':/sandbox/.')) process.exit(43);
console.log('test result: ok. 1 passed;');
`,
        { mode: 0o755 }
      );
      // Only the privilege boundary is doubled; the production shell check still exports and validates each target.
      writeFileSync(
        join(directory, 'sudo'),
        `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify({args:['sudo', ...args]})+'\\n');
if (args.shift() !== '-n') process.exit(44);
const result = require('node:child_process').spawnSync(args[0], args.slice(1), {stdio:'inherit'});
process.exit(result.status ?? 45);
`,
        { mode: 0o755 }
      );
      writeFileSync(
        join(directory, 'docker'),
        `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify({args, platform:process.env.DOCKER_DEFAULT_PLATFORM, from:args[0]==='build'?fs.readFileSync(require('node:path').join(args.at(-1),'Dockerfile'),'utf8').split('\\n')[0]:undefined})+'\\n');
if (args[0] === 'run') {
  if (process.env.FAIL_SMOKE === 'base' || (process.env.FAIL_SMOKE === 'derivation' && args.some(a=>a.startsWith('openkit/worker-common-derived-smoke:')))) process.exit(42);
} else if (args[0] === 'image') {
  if (args.includes('--format')) console.log(JSON.stringify({'/workspace':{}, '/sandbox':{}, '/openkit/threads':{}}));
  else console.log(JSON.stringify([{Config:{Labels:{
    'org.opencontainers.image.source':'https://github.com/example/openkit',
    'org.opencontainers.image.revision':process.env.GITHUB_SHA,
    'org.opencontainers.image.version':'0.1.0-rc.99'}}}]));
} else if (args[0] === 'create') console.log('seed-container-fixture');
else if (args[0] === 'cp') console.log(args[2]);
else if (!['pull','build','rm'].includes(args[0])) process.exit(46);
`,
        { mode: 0o755 }
      );
      const result = spawnSync(
        process.execPath,
        [
          'scripts/release-candidate.mjs',
          'platform',
          '--id',
          'worker-common',
          '--tag',
          'v0.1.0-rc.99',
          '--platform',
          platform,
          '--digest',
          digest,
          '--directory',
          output,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${directory}:${process.env.PATH}`,
            GITHUB_REPOSITORY: 'example/openkit',
            GITHUB_SHA: sha,
            GITHUB_RUN_ID: '41',
            GITHUB_RUN_ATTEMPT: '2',
            CALLS: log,
            FAIL_SMOKE: fail || '0',
          },
        }
      );
      assert.equal(result.status, fail ? 1 : 0, result.stdout + result.stderr);
      assert.ok(
        existsSync(log),
        `Candidate driver must reach the smoke path: ${result.stdout}${result.stderr}`
      );
      const calls = readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const argv = calls.map((c) => c.args);
      const seedCreate = calls.find((c) => c.args[0] === 'create');
      assert.deepEqual(seedCreate.args, [
        'create',
        '--pull=never',
        '--network=none',
        '--read-only',
        `ghcr.io/example/openkit-worker-common@${digest}`,
      ]);
      assert.equal(seedCreate.platform, platform);
      const targets =
        fail === 'seed'
          ? ['/openkit/threads', '/sandbox']
          : ['/openkit/threads', '/sandbox', '/workspace'];
      const sources = targets.map((target) => `seed-container-fixture:${target}/.`);
      assert.deepEqual(
        argv.filter((args) => args[0] === 'cp'),
        sources.map((source) => ['cp', '--archive', source, '-'])
      );
      assert.deepEqual(
        argv.filter((args) => args[0] === 'extract').map((args) => args[1]),
        sources
      );
      assert.ok(
        argv.some(
          (args) =>
            args[0] === 'rm' &&
            args.includes('--volumes') &&
            args.at(-1) === 'seed-container-fixture'
        ),
        'seed container and volumes are removed after success or refusal'
      );
      if (fail === 'seed') {
        assert.equal(argv.filter((args) => args[0] === 'run' || args[0] === 'build').length, 0);
      } else {
        assert.deepEqual(argv.filter((args) => args[0] === 'run')[0], [
          'run',
          '--rm',
          '--network=none',
          `ghcr.io/example/openkit-worker-common@${digest}`,
          'openkit-worker-common-base-smoke',
        ]);
        assert.equal(calls.find((c) => c.args[0] === 'run').platform, platform);
        if (fail !== 'base') {
          assert.equal(
            calls.find((c) => c.args[0] === 'build').from,
            `FROM ghcr.io/example/openkit-worker-common@${digest}`
          );
          assert.equal(argv.filter((args) => args[0] === 'run').length, 2);
          assert.ok(
            argv
              .filter((args) => args[0] === 'run')
              .every((args) => args.includes('--network=none'))
          );
        }
      }
      const file = join(output, `worker-common-${platform.split('/')[1]}.json`);
      assert.equal(existsSync(file), !fail);
      if (!fail)
        assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).smoke, {
          sha,
          digest,
          conclusion: 'success',
        });
      assert.ok(
        // Release Management permits stopped seed containers, but release tag/index assignment stays with promotion.
        !argv.some(
          (args) =>
            ['tag', 'push', 'manifest'].includes(args[0]) ||
            args.includes('--tag') ||
            (args[0] === 'buildx' && args[1] === 'imagetools' && args[2] === 'create')
        ),
        'a platform build/smoke cannot promote tags'
      );
    });

for (const [name, mutate] of [
  [
    'wrong repository',
    (r) => {
      r.repository = 'foreign/openkit';
    },
  ],
  [
    'wrong image coordinate',
    (r) => {
      r.image = 'ghcr.io/foreign/openkit-app';
    },
  ],
  [
    'wrong OCI source',
    (r) => {
      r.platforms[0].labels['org.opencontainers.image.source'] =
        'https://github.com/foreign/openkit';
    },
  ],
  [
    'wrong revision',
    (r) => {
      r.platforms[0].labels['org.opencontainers.image.revision'] = 'd'.repeat(40);
    },
  ],
  [
    'changed P even when publication inputs and tree are unchanged',
    (_r, c) => {
      c.sha = 'd'.repeat(40);
    },
  ],
  [
    'wrong intended tag',
    (r) => {
      r.tag = 'v0.1.0-rc.100';
    },
  ],
  [
    'wrong run',
    (r) => {
      r.provenance.runId++;
    },
  ],
  [
    'stale attempt',
    (r) => {
      r.provenance.attempt--;
    },
  ],
  [
    'missing observed job proof',
    (_r, c) => {
      c.proof = null;
    },
  ],
  [
    'changed unproved inputs',
    (r) => {
      r.inputs = 'd'.repeat(64);
    },
  ],
  [
    'missing platform',
    (r) => {
      r.platforms.pop();
    },
  ],
  [
    'duplicate platform',
    (r) => {
      r.platforms[1] = structuredClone(r.platforms[0]);
    },
  ],
  [
    'extra platform',
    (r) => {
      r.platforms.push(structuredClone(r.platforms[0]));
    },
  ],
  [
    'missing digest',
    (r) => {
      delete r.platforms[0].digest;
    },
  ],
  [
    'mismatched smoke digest',
    (r) => {
      r.platforms[0].smoke.digest = `sha256:${'d'.repeat(64)}`;
    },
  ],
  [
    'missing App identity',
    (r) => {
      delete r.platforms[0].appIdentity;
    },
  ],
  [
    'wrong App source',
    (r) => {
      r.platforms[0].appIdentity.sourceCommit = 'd'.repeat(40);
    },
  ],
  [
    'wrong App tag',
    (r) => {
      r.platforms[0].appIdentity.releaseTag = 'v0.1.0-rc.100';
    },
  ],
  [
    'missing smoke',
    (r) => {
      delete r.platforms[0].smoke;
    },
  ],
  [
    'failed smoke',
    (r) => {
      r.platforms[0].smoke.conclusion = 'failure';
    },
  ],
  [
    'smoke on another P',
    (r) => {
      r.platforms[0].smoke.sha = 'd'.repeat(40);
    },
  ],
  [
    'malformed index digest',
    (r) => {
      r.digest = 'candidate';
    },
  ],
])
  test(`candidate refuses ${name} before promotion`, () => {
    const { record, context } = fixture();
    mutate(record, context);
    assert.throws(() => validateCandidate(record, context), /Candidate refused:/);
  });

const secretStdout = 'SECRET_STDOUT_STAGE_FIXTURE';
const secretStderr = 'SECRET_STDERR_STAGE_FIXTURE';
const secretEnv = 'SECRET_ENV_STAGE_FIXTURE';
const secretArg = 'SECRET_ARG_STAGE_FIXTURE';

/** Drive one candidate platform smoke with synthetic docker, cargo and sudo children. */
function candidateStageFixture(t, { platform, fail }) {
  const directory = mkdtempSync(join(tmpdir(), 'openkit-candidate-stage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sha = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  const digest = `sha256:${'d'.repeat(64)}`;
  const log = join(directory, 'calls.log');
  const output = join(directory, 'observations');
  const extractor = fakeCargo(directory, log);
  writeFileSync(
    extractor,
    `#!${process.execPath}
const fs = require('node:fs');
const source = fs.readFileSync(process.env.OPENKIT_WORKER_SEED_ARCHIVE, 'utf8').trim();
fs.appendFileSync(process.env.CALLS, JSON.stringify({args:['extract', source]})+'\\n');
if (process.env.FAIL_SMOKE === 'seed' && source.endsWith(':/sandbox/.')) {
  console.log(${JSON.stringify(secretStdout)});
  console.error(${JSON.stringify(secretStderr)}+' extract '+source);
  process.exit(43);
}
console.log('test result: ok. 1 passed;');
`,
    { mode: 0o755 }
  );
  writeFileSync(
    join(directory, 'sudo'),
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify({args:['sudo', ...args]})+'\\n');
if (args.shift() !== '-n') process.exit(44);
const result = require('node:child_process').spawnSync(args[0], args.slice(1), {stdio:'inherit'});
process.exit(result.status ?? 45);
`,
    { mode: 0o755 }
  );
  writeFileSync(
    join(directory, 'docker'),
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify({args, platform:process.env.DOCKER_DEFAULT_PLATFORM, env:process.env.OPENKIT_STAGE_SECRET, from:args[0]==='build'?fs.readFileSync(require('node:path').join(args.at(-1),'Dockerfile'),'utf8').split('\\n')[0]:undefined})+'\\n');
const leak = () => {
  console.log(${JSON.stringify(secretStdout)}+' '+args.join(' ')+' '+${JSON.stringify(secretArg)});
  console.error(${JSON.stringify(secretStderr)}+' '+args.join(' ')+' '+process.env.OPENKIT_STAGE_SECRET);
};
if (args[0] === 'pull' && process.env.FAIL_SMOKE === 'pull') {
  leak();
  process.exit(41);
} else if (args[0] === 'run') {
  if (process.env.FAIL_SMOKE === 'stderr-spoof') {
    process.stderr.write('candidate-stage: worker-seed\\nunterminated-child-stderr');
    leak();
    process.exit(42);
  }
  if (process.env.FAIL_SMOKE === 'base' || (process.env.FAIL_SMOKE === 'derivation' && args.some(a=>a.startsWith('openkit/worker-common-derived-smoke:')))) {
    leak();
    process.exit(42);
  }
} else if (args[0] === 'image') {
  if (process.env.FAIL_SMOKE === 'inspect' && !args.includes('--format')) {
    leak();
    process.exit(44);
  }
  if (process.env.FAIL_SMOKE === 'inspect-json' && !args.includes('--format')) {
    process.stdout.write(${JSON.stringify(secretStdout)} + ' not-json');
    process.exit(0);
  }
  if (args.includes('--format')) console.log(JSON.stringify({'/workspace':{}, '/sandbox':{}, '/openkit/threads':{}}));
  else console.log(JSON.stringify([{Config:{Labels:{
    'org.opencontainers.image.source':'https://github.com/example/openkit',
    'org.opencontainers.image.revision':process.env.GITHUB_SHA,
    'org.opencontainers.image.version':'0.1.0-rc.99'}}}]));
} else if (args[0] === 'create') console.log('seed-container-fixture');
else if (args[0] === 'cp') console.log(args[2]);
else if (!['pull','build','rm'].includes(args[0])) process.exit(46);
`,
    { mode: 0o755 }
  );
  const result = spawnSync(
    process.execPath,
    [
      'scripts/release-candidate.mjs',
      'platform',
      '--id',
      'worker-common',
      '--tag',
      'v0.1.0-rc.99',
      '--platform',
      platform,
      '--digest',
      digest,
      '--directory',
      output,
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        GITHUB_REPOSITORY: 'example/openkit',
        GITHUB_SHA: sha,
        GITHUB_RUN_ID: '41',
        GITHUB_RUN_ATTEMPT: '2',
        CALLS: log,
        FAIL_SMOKE: fail,
        OPENKIT_STAGE_SECRET: secretEnv,
      },
    }
  );
  const calls = existsSync(log)
    ? readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  return { result, calls, output, digest, platform };
}

function assertSafeDiagnostic(result, stage, status) {
  const text = `${result.stdout}${result.stderr}`;
  assert.equal(result.status, 1, text);
  assert.match(result.stderr, new RegExp(`Candidate operation failed: ${stage} status ${status}`));
  for (const leak of [
    secretStdout,
    secretStderr,
    secretEnv,
    secretArg,
    'ghcr.io/example/openkit-worker-common',
    'scripts/docker/smoke-image.sh',
    '--platform',
    'DOCKER_DEFAULT_PLATFORM',
    'GITHUB_SHA',
  ])
    assert.equal(text.includes(leak), false, leak);
}

for (const platform of ['linux/amd64', 'linux/arm64']) {
  test(`candidate names a failed pull on ${platform} and stops later effects`, (t) => {
    const { result, calls, output } = candidateStageFixture(t, { platform, fail: 'pull' });
    assertSafeDiagnostic(result, 'pull', 41);
    assert.deepEqual(
      calls.filter((c) => c.args[0] === 'pull').map((c) => c.args),
      [
        [
          'pull',
          '--platform',
          platform,
          `ghcr.io/example/openkit-worker-common@sha256:${'d'.repeat(64)}`,
        ],
      ]
    );
    assert.equal(
      calls.filter((c) => ['create', 'run', 'image', 'build'].includes(c.args[0])).length,
      0
    );
    assert.equal(existsSync(join(output, `worker-common-${platform.split('/')[1]}.json`)), false);
  });

  test(`candidate names a failed Worker seed on ${platform} and stops later effects`, (t) => {
    const { result, calls, output, digest } = candidateStageFixture(t, { platform, fail: 'seed' });
    assertSafeDiagnostic(result, 'worker-seed', 43);
    assert.ok(calls.some((c) => c.args[0] === 'pull'));
    assert.equal(calls.filter((c) => c.args[0] === 'run' || c.args[0] === 'build').length, 0);
    assert.equal(
      calls.filter((c) => c.args[0] === 'image' && !c.args.includes('--format')).length,
      0
    );
    const seedCreate = calls.find((c) => c.args[0] === 'create');
    assert.deepEqual(seedCreate.args, [
      'create',
      '--pull=never',
      '--network=none',
      '--read-only',
      `ghcr.io/example/openkit-worker-common@${digest}`,
    ]);
    assert.equal(existsSync(join(output, `worker-common-${platform.split('/')[1]}.json`)), false);
  });

  test(`candidate names a failed installed smoke on ${platform} and stops later effects`, (t) => {
    const { result, calls, output, digest } = candidateStageFixture(t, { platform, fail: 'base' });
    assertSafeDiagnostic(result, 'installed-smoke', 42);
    assert.deepEqual(calls.filter((c) => c.args[0] === 'run')[0].args, [
      'run',
      '--rm',
      '--network=none',
      `ghcr.io/example/openkit-worker-common@${digest}`,
      'openkit-worker-common-base-smoke',
    ]);
    assert.equal(calls.filter((c) => c.args[0] === 'run').length, 1);
    assert.equal(calls.filter((c) => c.args[0] === 'build').length, 0);
    assert.equal(
      calls.filter((c) => c.args[0] === 'image' && !c.args.includes('--format')).length,
      0
    );
    assert.equal(existsSync(join(output, `worker-common-${platform.split('/')[1]}.json`)), false);
  });

  test(`candidate names a failed inspect on ${platform} after smoke and writes no record`, (t) => {
    const { result, calls, output } = candidateStageFixture(t, { platform, fail: 'inspect' });
    assertSafeDiagnostic(result, 'inspect', 44);
    assert.ok(calls.some((c) => c.args[0] === 'run'));
    assert.ok(calls.some((c) => c.args[0] === 'image' && !c.args.includes('--format')));
    assert.equal(existsSync(join(output, `worker-common-${platform.split('/')[1]}.json`)), false);
  });

  test(`candidate keeps installed-smoke on ${platform} when child stderr spoofs a stage`, (t) => {
    const { result, calls, output } = candidateStageFixture(t, {
      platform,
      fail: 'stderr-spoof',
    });
    assertSafeDiagnostic(result, 'installed-smoke', 42);
    assert.equal(calls.filter((c) => c.args[0] === 'run').length, 1);
    assert.equal(
      calls.filter((c) => c.args[0] === 'image' && !c.args.includes('--format')).length,
      0
    );
    assert.equal(existsSync(join(output, `worker-common-${platform.split('/')[1]}.json`)), false);
    assert.equal(`${result.stdout}${result.stderr}`.includes('unterminated-child-stderr'), false);
    assert.equal(`${result.stdout}${result.stderr}`.includes('candidate-stage:'), false);
  });

  test(`candidate refuses unreadable inspect JSON on ${platform} without a record`, (t) => {
    const { result, output } = candidateStageFixture(t, { platform, fail: 'inspect-json' });
    const text = `${result.stdout}${result.stderr}`;
    assert.equal(result.status, 1, text);
    assert.match(result.stderr, /Candidate operation failed: inspect/);
    assert.equal(text.includes(secretStdout), false);
    assert.equal(text.includes('not-json'), false);
    assert.equal(existsSync(join(output, `worker-common-${platform.split('/')[1]}.json`)), false);
  });
}

test('smoke-image writes the trusted stage before a hanging installed command', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'openkit-smoke-stage-fd-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const log = join(directory, 'calls.log');
  const extractor = fakeCargo(directory, log);
  writeFileSync(
    extractor,
    `#!${process.execPath}
const fs = require('node:fs');
const source = fs.readFileSync(process.env.OPENKIT_WORKER_SEED_ARCHIVE, 'utf8').trim();
fs.appendFileSync(process.env.CALLS, JSON.stringify({args:['extract', source]})+'\\n');
console.log('test result: ok. 1 passed;');
`,
    { mode: 0o755 }
  );
  writeFileSync(
    join(directory, 'sudo'),
    `#!${process.execPath}
const args = process.argv.slice(2);
if (args.shift() !== '-n') process.exit(44);
const result = require('node:child_process').spawnSync(args[0], args.slice(1), {stdio:'inherit'});
process.exit(result.status ?? 45);
`,
    { mode: 0o755 }
  );
  writeFileSync(
    join(directory, 'docker'),
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify({args})+'\\n');
if (args[0] === 'run') {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
  process.exit(42);
} else if (args[0] === 'image') {
  if (args.includes('--format')) console.log(JSON.stringify({'/workspace':{}, '/sandbox':{}, '/openkit/threads':{}}));
} else if (args[0] === 'create') console.log('seed-container-fixture');
else if (args[0] === 'cp') console.log(args[2]);
else if (!['rm'].includes(args[0])) process.exit(46);
`,
    { mode: 0o755 }
  );
  const child = spawn(
    'bash',
    ['scripts/docker/smoke-image.sh', 'worker-common', 'openkit/worker-common:stage-fd'],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        CALLS: log,
        OPENKIT_CANDIDATE_SMOKE_STAGE: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    }
  );
  t.after(() => {
    if (!child.killed) child.kill('SIGKILL');
  });
  const stage = await new Promise((resolve, reject) => {
    let text = '';
    const timer = setTimeout(
      () => reject(new Error('trusted stage not reported before hang')),
      10000
    );
    child.stdio[3].on('data', (chunk) => {
      text += chunk;
      if (text.split('\n').includes('installed-smoke')) {
        clearTimeout(timer);
        resolve(text);
      }
    });
    child.on('error', reject);
  });
  assert.match(stage, /(?:^|\n)worker-seed(?:\n|$)/);
  assert.match(stage, /(?:^|\n)installed-smoke(?:\n|$)/);
  child.kill('SIGKILL');
});

test('standalone smoke-image leaves an inherited fd 3 unchanged', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'openkit-smoke-standalone-fd-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const log = join(directory, 'calls.log');
  const inherited = join(directory, 'inherited-fd3.txt');
  writeFileSync(inherited, 'caller-owned-fd3\n');
  const extractor = fakeCargo(directory, log);
  writeFileSync(
    extractor,
    `#!${process.execPath}
const fs = require('node:fs');
const source = fs.readFileSync(process.env.OPENKIT_WORKER_SEED_ARCHIVE, 'utf8').trim();
fs.appendFileSync(process.env.CALLS, JSON.stringify({args:['extract', source]})+'\\n');
console.log('test result: ok. 1 passed;');
`,
    { mode: 0o755 }
  );
  writeFileSync(
    join(directory, 'sudo'),
    `#!${process.execPath}
const args = process.argv.slice(2);
if (args.shift() !== '-n') process.exit(44);
const result = require('node:child_process').spawnSync(args[0], args.slice(1), {stdio:'inherit'});
process.exit(result.status ?? 45);
`,
    { mode: 0o755 }
  );
  writeFileSync(
    join(directory, 'docker'),
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify({args})+'\\n');
if (args[0] === 'image') {
  if (args.includes('--format')) console.log(JSON.stringify({'/workspace':{}, '/sandbox':{}, '/openkit/threads':{}}));
} else if (args[0] === 'create') console.log('seed-container-fixture');
else if (args[0] === 'cp') console.log(args[2]);
else if (!['run','build','rm'].includes(args[0])) process.exit(46);
`,
    { mode: 0o755 }
  );
  const fd = spawnSync(
    'bash',
    [
      '-c',
      'exec 3>>"$1"; bash scripts/docker/smoke-image.sh worker-common openkit/worker-common:standalone-fd',
      'smoke-standalone',
      inherited,
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        CALLS: log,
      },
    }
  );
  assert.equal(fd.status, 0, fd.stdout + fd.stderr);
  assert.equal(readFileSync(inherited, 'utf8'), 'caller-owned-fd3\n');
});
