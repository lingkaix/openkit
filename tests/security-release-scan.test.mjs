// Release secret scope: the exact head tree, never earlier public history. Values are never asserted or printed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { repository } from './support/git-repository.mjs';

const root = process.cwd();
const { checkSecurity, releaseSecretMatches } = await import(
  pathToFileURL(join(root, 'scripts/check-security.mjs')).href
);
const { scanSecrets, secretDiagnostic } = await import(
  pathToFileURL(join(root, 'scripts/check-secrets.mjs')).href
);
const prefix = 'okt_';
const genuine = prefix + 'Q'.repeat(40);
const markedFake = `${prefix}FAKE_${'Q'.repeat(40)}`;

test('release scope passes when only earlier history carried a credential form', (t) => {
  const r = repository(t);
  writeFileSync(join(r.dir, 'fixture.test.mjs'), `const token = '${genuine}';\n`);
  r.commit('historical credential form');
  unlinkSync(join(r.dir, 'fixture.test.mjs'));
  writeFileSync(join(r.dir, 'marked.test.mjs'), `const token = '${markedFake}';\n`);
  const head = r.commit('remove it and keep a FAKE_ form');
  assert.ok(scanSecrets({ repoRoot: r.dir, base: r.base, head }).length > 0);
  assert.equal(releaseSecretMatches({ repoRoot: r.dir, head }).length, 0);
});

test('release scope fails on a credential form in the head tree and reports only its location', (t) => {
  const r = repository(t);
  writeFileSync(join(r.dir, 'notes.md'), `first\n\nkey ${genuine}\n`);
  const head = r.commit('credential form in the tree');
  const matches = releaseSecretMatches({ repoRoot: r.dir, head });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].file, 'notes.md');
  assert.equal(matches[0].line, 3);
  const diagnostic = secretDiagnostic(matches[0]);
  assert.ok(!diagnostic.includes(genuine));
  assert.ok(!JSON.stringify(matches).includes(genuine));
});

test('the security snapshot retains reusable workflow input validation', async (t) => {
  const r = repository(t);
  mkdirSync(join(r.dir, '.github/workflows'), { recursive: true });
  writeFileSync(
    join(r.dir, '.github/workflows/caller.yml'),
    `name: Caller
on: push
permissions: {}
jobs:
  call:
    uses: ./.github/workflows/reusable.yml # zizmor: ignore[self-repository] fixture exercises actionlint reusable metadata
`
  );
  writeFileSync(
    join(r.dir, '.github/workflows/reusable.yml'),
    `name: Reusable
on:
  workflow_call:
    inputs:
      required-input:
        required: true
        type: string
jobs:
  called:
    runs-on: ubuntu-24.04
    steps:
      - run: echo fixture
`
  );
  const head = r.commit('workflow caller missing a required input');
  const report = [];
  const original = console.error;
  console.error = (...parts) => report.push(parts.join(' '));
  try {
    await assert.rejects(
      checkSecurity({ repoRoot: r.dir, base: r.base, head }),
      /Workflow lint refused/u
    );
  } finally {
    console.error = original;
  }
  assert.match(report.join('\n'), /input "required-input" is required/u);
  assert.match(report.join('\n'), /\[workflow-call\]/u);
});

test('release mode takes no base and refuses a staged index', async () => {
  await assert.rejects(checkSecurity({ release: true, base: 'v0.0.1' }), /takes no base/);
  await assert.rejects(checkSecurity({ release: true, staged: true }), /staged index/);
});

test('release scope reads each tree entry by object id, so a non-UTF-8 name cannot select a clean blob', (t) => {
  const r = repository(t);
  const badName = Buffer.concat([Buffer.from('data-'), Buffer.from([255]), Buffer.from('.txt')]);
  writeFileSync(Buffer.concat([Buffer.from(`${r.dir}/`), badName]), `${genuine}\n`);
  writeFileSync(join(r.dir, 'data-\uFFFD.txt'), 'clean replacement-name blob\n');
  const head = r.commit('byte-name fixture');
  assert.equal(releaseSecretMatches({ repoRoot: r.dir, head }).length, 1);
});

test('published-source admission scans the exact source tree through the release API', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'release-published-caller-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bootstrap = `
    import assert from 'node:assert/strict';
    import { mock } from 'node:test';
    import { createHash } from 'node:crypto';
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { pathToFileURL } from 'node:url';
    const root = process.env.REPO_ROOT, dir = process.env.FIXTURE;
    process.argv[1] = join(dir, 'eval-bootstrap.mjs');
    const { default: childDefault, ...child } = await import('node:child_process');
    const platforms = ['linux/amd64', 'linux/arm64'].map((platform, i) => ({ platform, digest: 'sha256:' + String(i + 2).repeat(64) }));
    const execFileSync = (program, args, options) => program === 'docker'
      ? JSON.stringify({ schemaVersion: 2, manifests: platforms.map((p) => ({ digest: p.digest, platform: { os: 'linux', architecture: p.platform.split('/')[1] } })) })
      : child.execFileSync(program, args, options);
    mock.module('node:child_process', { defaultExport: { ...childDefault, execFileSync }, namedExports: { ...child, execFileSync } });
    const calls = [];
    mock.module(pathToFileURL(join(root, 'scripts/check-security.mjs')).href, {
      namedExports: { checkSecurity: async (input) => { calls.push(input); return []; }, checkImages: async () => [] },
    });
    const { createReleaseManifest } = await import(pathToFileURL(join(root, 'scripts/release-record.mjs')).href);
    const { promotionAssets } = await import(pathToFileURL(join(root, 'scripts/release-promotion.mjs')).href);
    const { scanPublishedImages } = await import(pathToFileURL(join(root, 'scripts/release-security.mjs')).href);
    const tag = 'v0.0.16-rc.1', repository = 'notrucked/openkit', index = 'sha256:' + '1'.repeat(64);
    const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
    const git = (...args) => child.execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env }).trim();
    const facts = { previousAppImageId: 'sha256:' + '4'.repeat(64), migrationFree: true, configurationCompatible: true, retainedDataCompatible: true, recovery: 'previous-image-compatible', provenance: 'synthetic-reviewed-facts' };
    const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
    mkdirSync(join(dir, 'release-notes'));
    writeFileSync(join(dir, 'release-notes', tag + '.manifest.json'), JSON.stringify(facts));
    git('init', '-q', '--initial-branch=main'); git('add', '.'); git('commit', '-q', '-m', 'fixture');
    const sha = git('rev-parse', 'HEAD');
    git('tag', tag);
    const assets = join(dir, 'assets'); mkdirSync(assets);
    const rows = [];
    for (const name of promotionAssets(tag).filter((n) => n !== 'SHA256SUMS' && n !== 'openkit-release-' + tag + '.json')) {
      const bytes = Buffer.from('synthetic ' + name + '\\n'); writeFileSync(join(assets, name), bytes); rows.push(hash(bytes) + '  ' + name);
    }
    const images = ['app', 'worker-common', 'worker-runtimes'].map((id) => ({ id, image: 'ghcr.io/notrucked/openkit-' + id, digest: index, prerelease: true, tags: [tag, tag.slice(1), 'sha-' + sha.slice(0, 12)], platforms }));
    const manifest = createReleaseManifest({ repository, tag, sha, images, checksums: rows.join('\\n') + '\\n', assertions: { ...facts, sourceCommit: sha, appDigest: index } });
    const name = 'openkit-release-' + tag + '.json', bytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\\n');
    writeFileSync(join(assets, name), bytes);
    writeFileSync(join(assets, 'SHA256SUMS'), rows.join('\\n') + '\\n' + hash(bytes) + '  ' + name + '\\n');
    await scanPublishedImages({ directory: assets, repoRoot: dir, repository, sha });
    assert.deepEqual(calls.map(({ release, head, base }) => ({ release, head, base })), [{ release: true, head: sha, base: undefined }]);
  `;
  const r = spawnSync(
    process.execPath,
    [
      '--experimental-test-module-mocks',
      '--no-warnings',
      '--input-type=module',
      '--eval',
      bootstrap,
    ],
    { encoding: 'utf8', env: { ...process.env, REPO_ROOT: root, FIXTURE: dir } }
  );
  assert.equal(r.status, 0, r.stderr);
});

// .github/workflows/README.md, Security Checks. The subprocess may emit only fixed verdicts.
function additions(r, event, terms = 'dummy.value\nsecond+sample') {
  const input = join(r.dir, '.git/event.json');
  writeFileSync(input, JSON.stringify(event));
  const result = spawnSync(process.execPath, [join(root, 'scripts/check-public-added-lines.mjs')], {
    cwd: r.dir,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GITHUB_EVENT_PATH: input, PUBLIC_ADDED_LINES_TERMS: terms },
  });
  assert.equal(result.stdout, '');
  return { status: result.status, outcome: result.stderr.trim() };
}

test('private additions check each introduced commit and never reflect the path or text', (t) => {
  const r = repository(t);
  const path = join(r.dir, 'notes.md');
  writeFileSync(path, 'unchanged dummy.value\n');
  const before = r.commit('old stock');
  const push = (after) => additions(r, { before, after, ref: 'refs/heads/dev' });
  writeFileSync(path, 'unchanged dummy.value\ndummyXvalue\n');
  assert.deepEqual(push(r.commit('clean edit')), { status: 0, outcome: '' });
  unlinkSync(path);
  assert.deepEqual(push(r.commit('remove stock')), { status: 0, outcome: '' });
  writeFileSync(path, '++ SECOND+SAMPLE\n');
  r.commit('listed addition');
  unlinkSync(path);
  const after = r.commit('remove the new line');
  const blocked = { status: 1, outcome: 'Private addition detected' };
  assert.deepEqual(push(after), blocked);
  r.git('mv', 'README.md', 'dummy.value\n::warning::source');
  const head = r.commit('rename');
  r.git('checkout', '-q', after);
  assert.deepEqual(additions(r, { before: after, after: head }), blocked);
});

test('private additions skip generated content but check source lines and generated names', (t) => {
  const r = repository(t);
  r.git('update-ref', 'refs/remotes/origin/main', r.base);
  const cli = join(r.dir, 'skills/openkit-ops/scripts');
  const schemas = join(r.dir, 'packages/protocol/generated/json-schema');
  mkdirSync(cli, { recursive: true });
  mkdirSync(schemas, { recursive: true });
  writeFileSync(join(cli, 'openkit'), 'dummy.value\n');
  writeFileSync(join(schemas, 'turn.schema.json'), '"dummy.value"\n');
  const generated = r.commit('generated outputs');
  const branch = {
    before: '0'.repeat(40),
    after: generated,
    repository: { default_branch: 'main' },
  };
  assert.deepEqual(additions(r, branch), { status: 0, outcome: '' });

  const blocked = { status: 1, outcome: 'Private addition detected' };
  writeFileSync(join(r.dir, 'skills/openkit-cli.mjs'), 'dummy.value\n');
  const source = r.commit('source');
  assert.deepEqual(additions(r, { before: generated, after: source }), blocked);
  writeFileSync(join(schemas, 'dummy.value.json'), '{}\n');
  const named = r.commit('named schema');
  assert.deepEqual(additions(r, { before: source, after: named }), blocked);
});

test('missing configuration blocks every branch and missing history never passes', (t) => {
  const r = repository(t);
  const push = { before: r.base, after: r.base, ref: 'refs/heads/main' };
  const unconfigured = {
    status: 1,
    outcome: 'Private additions check requires PUBLIC_ADDED_LINES_TERMS',
  };
  assert.deepEqual(additions(r, push, ''), unconfigured);
  assert.deepEqual(additions(r, { ...push, ref: 'refs/heads/topic' }, '  '), unconfigured);
  assert.deepEqual(additions(r, { ...push, before: '1'.repeat(40) }), {
    status: 1,
    outcome: 'Private additions check could not read the change',
  });
});

test('named candidate clearance shares one KEV fetch, reconfirms both attempts after scans, and prints the exact grant through pnpm release:clear', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'release-standing-clearance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bootstrap = `
    import assert from 'node:assert/strict';
    import { execFileSync, spawnSync } from 'node:child_process';
    import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
    import { delimiter, join } from 'node:path';
    import { pathToFileURL } from 'node:url';

    const root = process.env.REPO_ROOT;
    const dir = process.env.FIXTURE;
    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    const repoDir = join(dir, 'repo');
    mkdirSync(join(repoDir, '.github/workflows'), { recursive: true });
    mkdirSync(join(repoDir, 'scripts'), { recursive: true });
    mkdirSync(join(repoDir, 'containers'), { recursive: true });
    writeFileSync(join(repoDir, 'package-lock.json'), JSON.stringify({ name: 'fixture', lockfileVersion: 3, packages: {} }));
    writeFileSync(join(repoDir, '.github/workflows/ci.yml'), 'jobs:\\n  publish-container-images:\\n    run: scripts/pub.mjs\\n  github-release:\\n    run: scripts/pub.mjs\\n  verify-release:\\n    run: scripts/pub.mjs\\n');
    writeFileSync(join(repoDir, 'scripts/pub.mjs'), 'export const pub = true;\\n');
    const catalogImages = [
      { id: 'app', repository: 'openkit-app', kind: 'app', release: true, platforms: ['linux/amd64', 'linux/arm64'] },
      { id: 'worker-common', repository: 'openkit-worker-common', kind: 'worker', release: true, platforms: ['linux/amd64', 'linux/arm64'] },
      { id: 'worker-runtimes', repository: 'openkit-worker-runtimes', kind: 'worker', release: true, platforms: ['linux/amd64', 'linux/arm64'] },
    ];
    writeFileSync(join(repoDir, 'containers/images.json'), JSON.stringify({ images: catalogImages }));
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
    const git = (...args) => execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', env: gitEnv }).trim();
    git('init', '-q', '--initial-branch=dev');
    git('add', '.');
    git('commit', '-q', '-m', 'chore: fixture release commit');
    const sha = git('rev-parse', 'HEAD');
    const { candidateJobs, publicationInputsAt } = await import(pathToFileURL(join(root, 'scripts/release-publication-check.mjs')).href);
    const realInputs = publicationInputsAt(repoDir, sha).sha256;

    const pins = JSON.parse(readFileSync(join(root, 'scripts/security-tools.json'), 'utf8'));
    const writeStub = (name, body) => {
      const p = join(bin, name);
      writeFileSync(p, '#!/usr/bin/env node\\n' + body);
      chmodSync(p, 0o755);
    };
    writeStub('osv-scanner', \`
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('osv-scanner version: ' + \${JSON.stringify(pins['osv-scanner'].version)}); process.exit(0); }
      const locks = [];
      for (let i = 0; i < args.length; i++) if (args[i] === '-L') locks.push(args[i + 1]);
      if (locks.length) console.log(JSON.stringify({ results: locks.map((p) => ({ source: { path: p, type: 'lockfile' }, packages: [] })) }));
      else console.log(JSON.stringify({ results: [{ source: { path: '/etc/os-release', type: 'os' }, packages: [{ package: { name: 'base-files', version: '13', purl: 'pkg:deb/debian/base-files@13' }, groups: [], vulnerabilities: [] }] }] }));
    \`);
    for (const tool of ['actionlint', 'zizmor']) {
      const ver = tool === 'zizmor' ? 'zizmor ' + pins[tool].version : pins[tool].version;
      const out = tool === 'zizmor' ? "console.log('[]');" : '';
      writeStub(tool, \`if (process.argv.includes('--version')) { console.log(\${JSON.stringify(ver)}); process.exit(0); } \${out} process.exit(0);\`);
    }
    process.env.PATH = bin + delimiter + process.env.PATH;

    const kevCountFile = join(dir, 'cli-kev-count');
    const preloadPath = join(dir, 'kev-preload.mjs');
    writeFileSync(
      preloadPath,
      \`import { readFileSync, writeFileSync, existsSync } from 'node:fs';
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).includes('known_exploited_vulnerabilities.json')) {
    const n = Number(existsSync(\${JSON.stringify(kevCountFile)}) ? readFileSync(\${JSON.stringify(kevCountFile)}, 'utf8') : '0') + 1;
    writeFileSync(\${JSON.stringify(kevCountFile)}, String(n));
    return new Response(JSON.stringify({ catalogVersion: '2027.01.02', vulnerabilities: [{ cveID: 'CVE-2024-0001' }] }), { status: 200 });
  }
  return origFetch(url, init);
};
\`
    );
    const cliRequired = [...candidateJobs, 'Prerelease registry admission', ...catalogImages.map((i) => 'Candidate index (' + i.id + ')')];
    const workerRuntimesIdx = 'sha256:' + '3'.repeat(64);
    const workerRuntimesAmd = 'sha256:' + 'a'.repeat(64);
    const workerRuntimesArm = 'sha256:' + 'b'.repeat(64);
    const workerImage = {
      reference: 'ghcr.io/example/openkit-worker-runtimes@' + workerRuntimesIdx,
      platforms: [
        { platform: 'linux/amd64', digest: workerRuntimesAmd },
        { platform: 'linux/arm64', digest: workerRuntimesArm },
      ],
    };
    const cliRegistry = {
      schemaVersion: 1,
      repository: 'example/openkit',
      sha,
      tag: 'v0.2.0-rc.13',
      inputs: realInputs,
      provenance: { runId: 701, attempt: 1 },
      candidate: { runId: 701, attempt: 1 },
      inspectionStartedAt: '2027-01-02T10:00:00Z',
      checkedAt: '2027-01-02T10:01:00Z',
      images: catalogImages.map((img, i) => {
        const idx = img.id === 'worker-runtimes' ? workerRuntimesIdx : 'sha256:' + String(i + 1).repeat(64);
        const amd = img.id === 'worker-runtimes' ? workerRuntimesAmd : 'sha256:' + String(i + 4).repeat(64);
        const arm = img.id === 'worker-runtimes' ? workerRuntimesArm : 'sha256:' + String(i + 7).repeat(64);
        return {
          candidate: {
            schemaVersion: 1,
            repository: 'example/openkit',
            sha,
            tag: 'v0.2.0-rc.13',
            inputs: realInputs,
            provenance: { runId: 701, attempt: 1 },
            id: img.id,
            image: 'ghcr.io/example/' + img.repository,
            digest: idx,
            platforms: [
              {
                platform: 'linux/amd64',
                digest: amd,
                labels: { 'org.opencontainers.image.source': 'https://github.com/example/openkit', 'org.opencontainers.image.revision': sha, 'org.opencontainers.image.version': '0.2.0-rc.13' },
                ...(img.kind === 'app' ? { appIdentity: { releaseTag: 'v0.2.0-rc.13', sourceCommit: sha, workerImage } } : {}),
                smoke: { sha, digest: amd, conclusion: 'success' },
              },
              {
                platform: 'linux/arm64',
                digest: arm,
                labels: { 'org.opencontainers.image.source': 'https://github.com/example/openkit', 'org.opencontainers.image.revision': sha, 'org.opencontainers.image.version': '0.2.0-rc.13' },
                ...(img.kind === 'app' ? { appIdentity: { releaseTag: 'v0.2.0-rc.13', sourceCommit: sha, workerImage } } : {}),
                smoke: { sha, digest: arm, conclusion: 'success' },
              },
            ],
          },
          inspectedDigest: idx,
          index: { manifests: [{ digest: amd, platform: { os: 'linux', architecture: 'amd64' } }, { digest: arm, platform: { os: 'linux', architecture: 'arm64' } }] },
          state: { present: false, digest: '', latestBefore: '' },
        };
      }),
    };
    const cliDataFile = join(dir, 'cli-fixture.json');
    const ghStateFile = join(dir, 'gh-state.json');
    writeFileSync(cliDataFile, JSON.stringify({ sha, cliRequired, cliRegistry }));
    writeFileSync(ghStateFile, JSON.stringify({ goldenReads: 0, bumpGoldenAfter: 99 }));
    writeStub(
      'gh',
      \`const fs = require('node:fs');
const path = require('node:path');
const { sha, cliRequired, cliRegistry } = JSON.parse(fs.readFileSync(\${JSON.stringify(cliDataFile)}, 'utf8'));
const state = JSON.parse(fs.readFileSync(\${JSON.stringify(ghStateFile)}, 'utf8'));
const args = process.argv.slice(2);
if (args[0] === 'api') {
  const ep = args[1];
  if (ep.includes('/workflows/') && ep.includes('/runs')) { console.error('Forbidden run listing: ' + ep); process.exit(2); }
  const ciRun = { id: 701, run_attempt: 1, repository: { full_name: 'example/openkit' }, head_sha: sha, head_branch: 'dev', event: 'workflow_dispatch', status: 'completed', conclusion: 'success', path: '.github/workflows/ci.yml' };
  const goldenRun = { id: 801, run_attempt: 1, repository: { full_name: 'example/openkit' }, head_sha: sha, head_branch: 'dev', event: 'workflow_dispatch', status: 'completed', conclusion: 'success', path: '.github/workflows/golden-path.yml' };
  if (ep === 'repos/example/openkit/actions/runs/701') { console.log(JSON.stringify(ciRun)); process.exit(0); }
  if (ep.includes('/actions/runs/701/attempts/1/jobs')) {
    const jobs = cliRequired.map((name, i) => ({ id: i + 1, name, run_attempt: 1, status: 'completed', conclusion: 'success' }));
    console.log(JSON.stringify([{ total_count: jobs.length, jobs }]));
    process.exit(0);
  }
  if (ep.includes('/actions/runs/701/artifacts')) {
    console.log(JSON.stringify([{ total_count: 1, artifacts: [{ id: 9701, name: 'registry-admission-1', expired: false, workflow_run: { id: 701, head_sha: sha } }] }]));
    process.exit(0);
  }
  if (ep === 'repos/example/openkit/actions/runs/801') {
    state.goldenReads += 1;
    fs.writeFileSync(\${JSON.stringify(ghStateFile)}, JSON.stringify(state));
    const att = state.goldenReads > state.bumpGoldenAfter ? 2 : 1;
    console.log(JSON.stringify({ ...goldenRun, run_attempt: att }));
    process.exit(0);
  }
  if (ep.includes('/actions/runs/801/attempts/1/jobs')) {
    const gJob = (arch, id) => ({
      id, name: 'Fresh install, Turn, restart, Turn (' + arch + ')', run_attempt: 1, status: 'completed', conclusion: 'success',
      steps: [
        { name: 'Build the App and real Worker image', status: 'completed', conclusion: 'success' },
        { name: 'Build the native NanoHost', status: 'completed', conclusion: 'success' },
      ],
    });
    console.log(JSON.stringify([{ total_count: 2, jobs: [gJob('amd64', 101), gJob('arm64', 102)] }]));
    process.exit(0);
  }
  process.exit(1);
}
if (args[0] === 'run' && args[1] === 'download') {
  const dest = args[args.indexOf('--dir') + 1];
  fs.writeFileSync(path.join(dest, 'registry-admission.json'), JSON.stringify(cliRegistry));
  process.exit(0);
}
process.exit(1);\`
    );
    writeStub(
      'docker',
      \`const fs = require('node:fs');
const { cliRegistry } = JSON.parse(fs.readFileSync(\${JSON.stringify(cliDataFile)}, 'utf8'));
const ref = process.argv[process.argv.length - 1];
const entry = cliRegistry.images.find((e) => e.candidate.image + '@' + e.candidate.digest === ref);
if (!entry) process.exit(1);
console.log(JSON.stringify(entry.index));\`
    );
    const cliOut = join(dir, 'clearance-cli.json');
    const runClear = (out) =>
      spawnSync(
        'pnpm',
        ['release:clear', '--', '--repository', 'example/openkit', '--tag', 'v0.2.0-rc.13', '--sha', sha, '--run-id', '701', '--golden-run-id', '801', '--repo-root', repoDir, '--output', out],
        { cwd: root, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '--import=' + pathToFileURL(preloadPath).href } }
      );
    const cliRes = runClear(cliOut);
    assert.equal(cliRes.status, 0, cliRes.stderr || cliRes.stdout);
    assert.equal(readFileSync(kevCountFile, 'utf8'), '1');
    const expectedGrant = 'v0.2.0-rc.13@' + sha + ':701:1:golden:801:1';
    const cliWritten = JSON.parse(readFileSync(cliOut, 'utf8'));
    assert.equal(cliWritten.grant, expectedGrant);
    assert.equal(cliWritten.imagesScanned, 6);
    assert.equal(JSON.parse(cliRes.stdout.trim().split('\\n').at(-1)).grant, expectedGrant);

    // If Golden attempt advances to 2 after scans finish, clearance refuses and writes no output file.
    writeFileSync(ghStateFile, JSON.stringify({ goldenReads: 0, bumpGoldenAfter: 3 }));
    const racedOut = join(dir, 'clearance-raced.json');
    const racedRes = runClear(racedOut);
    assert.notEqual(racedRes.status, 0);
  `;
  const r = spawnSync(
    process.execPath,
    ['--no-warnings', '--input-type=module', '--eval', bootstrap],
    { encoding: 'utf8', env: { ...process.env, REPO_ROOT: root, FIXTURE: dir } }
  );
  assert.equal(r.status, 0, r.stderr);
});
