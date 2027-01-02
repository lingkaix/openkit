import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';

import { checkWorkflows } from '../scripts/check-workflows.mjs';
import {
  installSecurityTool,
  requireTool,
  verifyToolDownload,
} from '../scripts/install-security-tools.mjs';

/**
 * Supplemental oracle for Development Security "Supply-Chain Controls".
 *
 * The committed security tools are checksum-bound before installation, and the
 * pinned linter itself decides whether a workflow configuration is admitted. Every
 * workflow below is synthetic and temporary; the real checkout is never linted here.
 */

const registry = JSON.parse(
  readFileSync(new URL('../scripts/security-tools.json', import.meta.url), 'utf8')
);
const platform = { x64: 'amd64', arm64: 'arm64' }[process.arch];
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** A minimal workflow whose only variable part is its step list. */
const workflow = (steps) => `name: Fixture
on:
  push:
    branches: [main]
permissions: {}
jobs:
  fixture:
    runs-on: ubuntu-24.04
    steps:
${steps}`;

/** Lints synthetic workflows in a throwaway repository and returns the outcome. */
function lintFiles(files, { actionlintConfig } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-workflow-lint-'));
  mkdirSync(join(root, '.github/workflows'), { recursive: true });
  // actionlint reads workflow metadata only after discovering the project marker.
  mkdirSync(join(root, '.git'));
  if (actionlintConfig) writeFileSync(join(root, '.github/actionlint.yaml'), actionlintConfig);
  for (const [name, source] of Object.entries(files)) {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  const report = [];
  const [log, error] = [console.log, console.error];
  console.log = () => {};
  console.error = (...parts) => report.push(parts.join(' '));
  try {
    checkWorkflows({ repoRoot: root, all: true });
    return { refused: false, message: '', report: report.join('\n') };
  } catch (failure) {
    return { refused: true, message: failure.message, report: report.join('\n') };
  } finally {
    console.log = log;
    console.error = error;
  }
}

/** Lints one synthetic workflow in a throwaway repository and returns the outcome. */
function lint(source, options) {
  return lintFiles({ '.github/workflows/fixture.yml': source }, options);
}

test('the tool registry binds a full checksum and the verifier admits only matching bytes', () => {
  assert.match(registry.zizmor.version, /^\d+\.\d+\.\d+$/u);
  const pin = registry.zizmor.platforms[platform];
  assert.ok(pin, `the registry pins the ${platform} platform`);
  assert.match(pin.sha256, /^[a-f0-9]{64}$/u, 'a checksum is never abbreviated');
  assert.match(pin.url, /^https:\/\//u);

  const payload = Buffer.from('development security tool fixture\n');
  const altered = Buffer.from('altered development security tool fixture\n');
  assert.doesNotThrow(() => verifyToolDownload(payload, digest(payload)));
  assert.throws(() => verifyToolDownload(altered, digest(payload)), /checksum mismatch/u);
  assert.throws(() => verifyToolDownload(payload, digest(altered)), /checksum mismatch/u);
  for (const invalid of [
    undefined,
    '',
    'unknown-checksum',
    digest(payload).toUpperCase(),
    `sha256:${digest(payload)}`,
    '0'.repeat(63),
    'z'.repeat(64),
  ])
    assert.throws(() => verifyToolDownload(payload, invalid), /checksum mismatch/u);
});

test('an altered download is refused before any tool binary is installed', async () => {
  const destination = join(mkdtempSync(join(tmpdir(), 'openkit-security-tools-')), 'tools');
  const requested = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requested.push(String(url));
    const bytes = new TextEncoder().encode('altered development security tool fixture');
    return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer };
  };
  try {
    await assert.rejects(
      installSecurityTool({ tool: 'zizmor', directory: destination }),
      /checksum mismatch/u
    );
  } finally {
    globalThis.fetch = original;
  }
  assert.deepEqual(requested, [registry.zizmor.platforms[platform].url]);
  assert.equal(existsSync(join(destination, 'zizmor')), false, 'no unverified binary lands');
  assert.equal(existsSync(destination), false, 'the destination is never created');
});

test('the pinned linter admits a workflow with no findings', () => {
  const result = lint(workflow('      - name: Print\n        run: echo fixture\n'));
  assert.equal(result.refused, false, result.message);
  assert.equal(result.report, '', 'a clean workflow reports nothing');
});

test('the pinned linter refuses an action pinned to a tag', () => {
  const result = lint(
    workflow(
      '      - uses: actions/checkout@v4\n        with:\n          persist-credentials: false\n'
    )
  );
  assert.equal(result.refused, true);
  assert.match(result.message, /Workflow lint refused/u);
  assert.match(result.report, /unpinned-uses/u);
});

test('the pinned linter refuses template injection into a shell command', () => {
  const result = lint(workflow(`      - run: echo "\${{ github.event.pull_request.title }}"\n`));
  assert.equal(result.refused, true);
  assert.match(result.message, /Workflow lint refused/u);
  assert.match(result.report, /template-injection/u);
});

test('the pinned linter refuses a job-level runner context', () => {
  const refused = lint(`name: Fixture
on: push
permissions: {}
jobs:
  fixture:
    runs-on: ubuntu-24.04
    env:
      CACHE: \${{ runner.temp }}/cache
    steps:
      - run: echo fixture
`);
  assert.equal(refused.refused, true);
  assert.match(refused.message, /Workflow lint refused/u);
  assert.match(refused.report, /context "runner" is not allowed here/u);
  const admitted = lint(`name: Fixture
on: push
permissions: {}
jobs:
  fixture:
    runs-on: ubuntu-24.04
    steps:
      - name: Print
        env:
          CACHE: \${{ runner.temp }}/cache
        run: echo fixture
`);
  assert.equal(admitted.refused, false, admitted.message);
});

test('actionlint applies the repository config in a project', () => {
  const result = lint(
    `name: Fixture
on: push
permissions: {}
jobs:
  fixture:
    runs-on: ubuntu-26.04
    steps:
      - run: echo fixture
`,
    {
      actionlintConfig: `self-hosted-runner:
  labels:
    - ubuntu-26.04
`,
    }
  );
  assert.equal(result.refused, false, result.message);
});

test('actionlint refuses a missing required input to a local reusable workflow', () => {
  const result = lintFiles({
    '.github/workflows/caller.yml': `name: Caller
on: push
permissions: {}
jobs:
  call:
    uses: ./.github/workflows/reusable.yml # zizmor: ignore[self-repository] fixture exercises actionlint reusable metadata
`,
    '.github/workflows/reusable.yml': `name: Reusable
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
`,
  });
  assert.equal(result.refused, true);
  assert.match(result.message, /Workflow lint refused/u);
  assert.match(result.report, /input "required-input" is required/u);
  assert.match(result.report, /\[workflow-call\]/u);
});

test('actionlint recursively reports a nested workflow YAML finding in a project', () => {
  const result = lintFiles({
    '.github/workflows/fixture.yml': workflow('      - run: echo fixture\n'),
    '.github/workflows/nested/bad.yml': `name: Nested
on: push
permissions: {}
jobs:
  fixture:
    runs-on: ubuntu-24.04
    env:
      CACHE: \${{ runner.temp }}/cache
    steps:
      - run: echo fixture
`,
  });
  assert.equal(result.refused, true);
  assert.match(result.message, /Workflow lint refused/u);
  assert.match(result.report, /\.github\/workflows\/nested\/bad\.yml/u);
  assert.match(result.report, /context "runner" is not allowed here/u);
});

test('a host runner that lints workflows installs pinned actionlint in that job', () => {
  const directory = join(process.cwd(), '.github/workflows');
  const failures = [];
  let hostLints = 0;
  for (const name of readdirSync(directory).filter((entry) => /\.ya?ml$/u.test(entry))) {
    const document = parse(readFileSync(join(directory, name), 'utf8'));
    for (const [id, job] of Object.entries(document.jobs ?? {})) {
      if (job.container) continue;
      let installed = false;
      for (const step of job.steps ?? []) {
        const run = typeof step.run === 'string' ? step.run : '';
        const installAt = run.search(/install-security-tools\.mjs\s+--all\b/u);
        const lintAt = run.search(/scripts\/check-workflows\.mjs\b/u);
        if (installAt !== -1 && (lintAt === -1 || installAt < lintAt)) installed = true;
        if (lintAt !== -1) {
          hostLints += 1;
          if (!installed)
            failures.push(
              `${name} job ${id} runs check-workflows.mjs before the security-tool manifest is installed`
            );
        }
      }
    }
  }
  assert.deepEqual(failures, []);
  assert.ok(hostLints >= 5, `expected the known host lint steps, found ${hostLints}`);
});

test('a missing gate binary names the environment and the install command', () => {
  assert.throws(
    () => requireTool('actionlint', { PATH: '', OPENKIT_TEST_ENVIRONMENT: 'host' }),
    /actionlint \d+\.\d+\.\d+ required by this gate; found absent in environment host\. Install: pnpm security:tools --tool actionlint --directory <dir on PATH>\. Pin: scripts\/security-tools\.json/u
  );
});

test('no workflow or test-env Dockerfile installs a gate binary with --tool', () => {
  const root = process.cwd();
  const files = [join(root, 'containers/test-env/Dockerfile')];
  for (const name of readdirSync(join(root, '.github/workflows'))) {
    if (/\.ya?ml$/u.test(name)) files.push(join(root, '.github/workflows', name));
  }
  const hits = files.filter((file) => /--tool\b/u.test(readFileSync(file, 'utf8')));
  assert.deepEqual(hits, []);
});
