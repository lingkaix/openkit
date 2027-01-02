import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';

const read = (relativePath) => readFileSync(new URL(`../${relativePath}`, import.meta.url), 'utf8');

const miseConfig = read('.mise.toml');
const nanohostMiseConfig = read('apps/nanohost/mise.toml');
const rootManifest = JSON.parse(read('package.json'));
const nodeVersionFile = read('.node-version').trim();
const nvmrc = read('.nvmrc').trim();
const ciWorkflow = read('.github/workflows/ci.yml');
const lefthookConfig = read('lefthook.yml');
const repoInitScript = read('scripts/repo-init.sh');
const testImageDockerfile = read('containers/test-env/Dockerfile');

/**
 * Reads one `[tools]` version from a mise.toml body without a TOML dependency.
 *
 * The file is deliberately small enough that a line read is sufficient, and a
 * parser dependency here would outweigh the invariant it serves.
 *
 * @param {string} source Text of the mise.toml file.
 * @param {string} relativePath Path used in assertion messages.
 * @param {string} tool Tool key as it appears in the `[tools]` table.
 * @returns {string} Declared version value.
 */
function misePinFrom(source, relativePath, tool) {
  const escaped = tool.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const match = source.match(new RegExp(`^"?${escaped}"?\\s*=\\s*"([^"]+)"`, 'mu'));
  assert.ok(match, `${relativePath} does not pin ${tool}`);
  return match[1];
}

/**
 * Reads one `[tools]` version from root `.mise.toml`.
 *
 * @param {string} tool Tool key as it appears in the `[tools]` table.
 * @returns {string} Declared version value.
 */
function misePin(tool) {
  return misePinFrom(miseConfig, '.mise.toml', tool);
}

/**
 * Reads one pinned version out of the test execution image Dockerfile.
 *
 * @param {RegExp} pattern Pattern whose first capture group is the version.
 * @param {string} description Human name of the pin, used in the failure message.
 * @returns {string} Declared version value.
 */
function testImagePin(pattern, description) {
  const match = testImageDockerfile.match(pattern);
  assert.ok(match, `containers/test-env/Dockerfile does not pin ${description}`);
  return match[1];
}

test('.mise.toml stays a version anchor and defines no tasks', () => {
  // docs/toolchain.md Toolchain Provisioning Boundary: root package.json owns the
  // command surface, so a mise task table would restore a second owner for it.
  assert.doesNotMatch(
    miseConfig,
    /^\[tasks[.\]]/mu,
    '.mise.toml defines tasks; repository commands are owned by root package.json scripts'
  );
});

test('every declaration of the pnpm version agrees', () => {
  const pinned = misePin('npm:pnpm');
  assert.match(
    pinned,
    /^\d+\.\d+\.\d+$/u,
    `.mise.toml pnpm pin "${pinned}" is not an exact version`
  );
  assert.equal(rootManifest.packageManager, `pnpm@${pinned}`);
  // A Corepack activation may carry the committed integrity hash; the activated runtime version
  // must still equal the exact mise pin, and the activation itself must be hash-bound.
  const activation = testImagePin(/corepack prepare pnpm@(\S+) --activate/u, 'pnpm');
  const [activated, integrity] = activation.split('+');
  assert.equal(
    activated,
    pinned,
    `the image activates pnpm ${activated}, not the mise pin ${pinned}`
  );
  assert.match(
    integrity ?? '',
    /^sha512\.[0-9a-f]{128}$/u,
    'the activated pnpm carries a committed sha512 integrity hash'
  );
});

test('every declaration of the exact Node version agrees', () => {
  const pinned = misePin('node');
  assert.match(
    pinned,
    /^\d+\.\d+\.\d+$/u,
    `.mise.toml Node pin "${pinned}" is not an exact version`
  );
  assert.equal(nodeVersionFile, pinned);
  assert.equal(nvmrc, pinned);
  assert.equal(rootManifest.engines.node, pinned);
});

test('every declaration of the exact Biome version agrees', () => {
  const pinned = misePin('biome');
  assert.match(
    pinned,
    /^\d+\.\d+\.\d+$/u,
    `.mise.toml Biome pin "${pinned}" is not an exact version`
  );
  assert.equal(rootManifest.devDependencies['@biomejs/biome'], pinned);
});

test('the NanoHost Rust pin and the test image Rust pin agree exactly', () => {
  // apps/nanohost/mise.toml owns the NanoHost-scoped Rust version. The test
  // execution image must mirror that exact version without mise: the stable
  // parseable declaration is a single Dockerfile line
  // `ENV RUST_VERSION=<major.minor.patch>` (unquoted), which rustup install
  // steps must consume rather than hard-coding a second literal.
  const pinned = misePinFrom(nanohostMiseConfig, 'apps/nanohost/mise.toml', 'rust');
  assert.match(
    pinned,
    /^\d+\.\d+\.\d+$/u,
    `apps/nanohost/mise.toml Rust pin "${pinned}" is not an exact version`
  );
  assert.equal(
    testImagePin(/^ENV RUST_VERSION=(\d+\.\d+\.\d+)\s*$/mu, 'an exact RUST_VERSION'),
    pinned
  );
});

test('the generic test execution image does not provision Codex', () => {
  // docs/toolchain.md Test Execution Environment: real Codex checks run on the host or in a dedicated worker image.
  assert.doesNotMatch(
    testImageDockerfile,
    /codex/iu,
    'containers/test-env/Dockerfile provisions Codex; the generic repository-gate image must not install a worker runtime'
  );
});

test('CI keeps Node and pnpm in test-env and uses the app-owned Rust setup path', () => {
  // docs/toolchain.md Test Execution Environment: any-placed Node and pnpm gates
  // take those runtimes from test-env, while the native NanoHost job follows its
  // app-scoped mise Rust owner instead of adding a rustup mirror.
  assert.doesNotMatch(
    ciWorkflow,
    /uses:\s*pnpm\/action-setup@/u,
    'ci.yml provisions pnpm directly; the test execution image already pins it'
  );
  assert.doesNotMatch(
    ciWorkflow,
    /uses:\s*actions\/setup-node@/u,
    'ci.yml provisions Node directly; the test execution image already pins it'
  );
  assert.doesNotMatch(
    ciWorkflow,
    /\brustup(?:\s|$)/u,
    'ci.yml bypasses the NanoHost-scoped mise Rust pin with rustup'
  );
});

test('the tracked hooks activate the root any-placed gates', () => {
  // CONTRIBUTING.md Local Validation Workflow: initialized repositories run
  // staged checks before commit and validate Conventional Commit messages.
  assert.match(
    lefthookConfig,
    /^commit-msg:\s*[\s\S]*?^\s+run:\s*pnpm run commitmsg:check -- \{1\}\s*$/mu,
    'lefthook.yml does not activate commit-msg through the root commitmsg:check any-placement script'
  );
  assert.match(
    lefthookConfig,
    /^pre-commit:\s*[\s\S]*?^\s+run:\s*pnpm run lint:staged && pnpm run check:security --staged\s*$/mu,
    'lefthook.yml must run the root lint:staged gate before the staged security gate'
  );
  assert.doesNotMatch(
    lefthookConfig,
    /^\s+run:\s*bash scripts\/check-commit-msg\.sh\s/mu,
    'lefthook.yml invokes the commit-message checker directly on the host'
  );
});

test('tracked lefthook config is the single hook configuration owner', () => {
  assert.deepEqual(
    {
      exampleConfigExists: existsSync(new URL('../lefthook.example.yml', import.meta.url)),
      repoInitPromotesExample: repoInitScript.includes('lefthook.example.yml'),
    },
    {
      exampleConfigExists: false,
      repoInitPromotesExample: false,
    },
    'lefthook.example.yml and its repo-init promotion duplicate the tracked lefthook.yml owner'
  );
});

test('CI derives the test image build context and Dockerfile from the image manifest', () => {
  const workflow = parse(ciWorkflow);
  const testImageJob = workflow?.jobs?.['test-image'];
  assert.ok(testImageJob, 'ci.yml does not declare the test-image job');
  const steps = testImageJob.steps ?? [];
  const expectedStep = steps.find((step) => step.id === 'expected');
  assert.ok(expectedStep, 'ci.yml test-image job does not declare the expected-identity step');
  assert.match(
    `${expectedStep.name ?? ''}\n${expectedStep.run ?? ''}`,
    /containers\/images\.json/u,
    'ci.yml test-image job does not read containers/images.json'
  );
  for (const field of ['context', 'dockerfile']) {
    assert.match(
      expectedStep.run ?? '',
      new RegExp(`test-image-tag\\.mjs --field ${field}\\b`, 'u'),
      `ci.yml test-image job does not derive ${field} from the image manifest`
    );
  }
  const buildStep = steps.find((step) => step.uses?.startsWith('docker/build-push-action@'));
  assert.ok(buildStep, 'ci.yml test-image job does not build the test execution image');
  assert.equal(
    buildStep.with?.context,
    '$' + '{{ steps.expected.outputs.context }}',
    'ci.yml test-image build context is not derived from the manifest output'
  );
  assert.equal(
    buildStep.with?.file,
    '$' + '{{ steps.expected.outputs.dockerfile }}',
    'ci.yml test-image Dockerfile is not derived from the manifest output'
  );
});

test('every any-placed CI gate runs inside the test execution image', () => {
  const workflow = parse(ciWorkflow);
  assert.ok(workflow?.jobs, 'ci.yml does not declare jobs');
  const image = '$' + '{{ needs.test-image.outputs.image }}';
  // Jobs admitted to consume the published image keep the container metadata naming it.
  for (const job of [
    'l0-l2-shards',
    'nano-core-e2e',
    'web-e2e-shards',
    'smoke',
    'release-preflight',
  ]) {
    assert.equal(
      workflow.jobs[job]?.container?.image,
      image,
      `ci.yml job ${job} does not run inside the test execution image`
    );
  }

  // A pull request cannot pull the published image, so pr-check resolves the same
  // manifest-selected image, builds it job-locally, loads it, and runs the any-placed gate
  // inside that container. Inside-image execution is preserved; only placement moves.
  const steps = workflow.jobs['pr-check'].steps;
  const resolve = steps.find((entry) => entry.id === 'local-image');
  assert.ok(resolve, 'ci.yml pr-check does not resolve its job-local image inputs');
  for (const field of ['context', 'dockerfile'])
    assert.match(
      resolve.run,
      new RegExp(`test-image-tag\\.mjs --field ${field}\\)`, 'u'),
      `ci.yml pr-check does not derive its ${field} from the image manifest`
    );
  assert.match(resolve.run, /test-image-tag\.mjs --digest/u);

  const build = steps.find((entry) => entry.uses?.startsWith('docker/build-push-action@'));
  assert.ok(build, 'ci.yml pr-check does not build the job-local test image');
  assert.equal(build.with.context, '$' + '{{ steps.local-image.outputs.context }}');
  assert.equal(build.with.file, '$' + '{{ steps.local-image.outputs.dockerfile }}');
  assert.equal(build.with.load, true, 'the job-local image is not loaded for local use');
  assert.equal(build.with.push, false, 'the job-local image would be published');
  assert.equal(
    build.with['build-args'].trim(),
    'OPENKIT_TEST_IMAGE_BUILD_INPUT_DIGEST=$' + '{{ steps.local-image.outputs.digest }}'
  );

  const gate = steps.find(
    (entry) => entry.name === 'Run lightweight repository check in the job-local image'
  );
  assert.ok(gate, 'ci.yml pr-check does not run its any-placed gate in the job-local image');
  assert.match(
    gate.run,
    /^docker run --rm --init \\$/mu,
    'the any-placed gate does not start a container'
  );
  assert.ok(
    gate.run.includes(` ${build.with.tags} \\\n`),
    `the any-placed gate does not run inside ${build.with.tags}`
  );
  assert.match(gate.run, /bash scripts\/test-env\.sh any pnpm install --frozen-lockfile/u);
  assert.match(gate.run, /pnpm -w check:repo/u);
});

test('the one NanoHost installer host gate runs outside the test image', () => {
  const leaf = 'bash tests/support/nanohost-release-installer-live.sh';
  const workflow = parse(ciWorkflow);
  const runLinesOf = (job) =>
    (job.steps ?? []).flatMap((step) =>
      String(step.run ?? '')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith('#'))
    );
  const matched = Object.entries(workflow?.jobs ?? {}).filter(([, job]) =>
    runLinesOf(job).some((line) => line === leaf)
  );
  assert.equal(matched.length, 1, 'ci.yml must invoke the installer shell leaf in one job');
  const [jobName, job] = matched[0];
  assert.match(jobName, /nanohost.*installer|installer.*nanohost/u);
  assert.equal(job.container, undefined, `${jobName} must run outside the test image`);
  const commands = runLinesOf(job);
  assert.ok(
    commands.some((line) => /apt-get install[^\n]*bubblewrap[^\n]*slirp4netns/u.test(line)),
    `${jobName} must install bubblewrap and slirp4netns in a run step`
  );
  assert.ok(
    commands.some((line) => /sysctl -w kernel\.unprivileged_userns_clone=1\b/u.test(line)),
    `${jobName} must enable unprivileged userns clone in a run step`
  );
  assert.ok(
    commands.some((line) =>
      /sysctl -w kernel\.apparmor_restrict_unprivileged_userns=0\b/u.test(line)
    ),
    `${jobName} must disable apparmor unprivileged userns restriction in a run step`
  );
});
