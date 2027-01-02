import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

/**
 * Independent oracle for Development Security "Supply-Chain Controls".
 *
 * The configuration files are the subject, read as parsed configuration
 * properties: pnpm, Cargo and uv dependency-resolution settings, and the
 * pull-request graph of the CI workflow, which must hold no write permission and
 * must publish nothing to a registry. `yaml` is resolved from the checkout under
 * test, so the oracle stays
 * anchored on the candidate it is run against.
 */

const require = createRequire(join(process.cwd(), 'package.json'));
const { parse } = require('yaml');
const settings = parse(readFileSync(join(process.cwd(), 'pnpm-workspace.yaml'), 'utf8'));
const workflow = parse(readFileSync(join(process.cwd(), '.github/workflows/ci.yml'), 'utf8'));
const cargoConfig = readFileSync(join(process.cwd(), '.cargo/config.toml'), 'utf8');
const uvConfig = readFileSync(join(process.cwd(), 'uv.toml'), 'utf8');
const workerDockerfile = readFileSync(join(process.cwd(), 'containers/workers/Dockerfile'), 'utf8');

/** A security exemption names one exact version, for example `pkg@1.2.3`. */
const exactVersion = /^(?:@[^/@]+\/)?[^/@]+@\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/u;
/** A pinned action names a full commit sha, never a tag or a branch. */
const commitPin = /^[^@\s]+@[0-9a-f]{40}$/u;

/** Reads one string assignment from the small owned TOML configuration files. */
function tomlString(source, table, key) {
  let current = '';
  for (const line of source.split('\n')) {
    const tableMatch = line.match(/^\[([^\]]+)\]\s*(?:#.*)?$/u);
    if (tableMatch) {
      current = tableMatch[1].trim();
      continue;
    }
    if (current !== table) continue;
    const assignment = line.match(/^([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"\s*(?:#.*)?$/u);
    if (assignment?.[1] === key) return assignment[2];
  }
  return undefined;
}

/** True when a semantic version is at least the required minimum. */
function versionAtLeast(version, minimum) {
  const actual = version.split('.').map(Number);
  const required = minimum.split('.').map(Number);
  if (actual.length !== 3 || actual.some((part) => !Number.isInteger(part))) return false;
  for (let index = 0; index < 3; index += 1) {
    if (actual[index] !== required[index]) return actual[index] > required[index];
  }
  return true;
}

/** Extracts a captured exact version or fails with the owning file's description. */
function capturedVersion(source, pattern, description) {
  const match = source.match(pattern);
  assert.ok(match, `${description} is not pinned exactly`);
  return match[1];
}

/** Returns the scopes a job would hold as writable. */
function writeScopes(permissions) {
  if (permissions === 'write-all') return ['write-all'];
  if (permissions === 'read-all' || permissions == null) return [];
  return Object.entries(permissions)
    .filter(([, value]) => value === 'write')
    .map(([scope]) => scope);
}

/** True when the text starts with a group that closes only at its final character. */
function wrapsParentheses(text) {
  let depth = 0;
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === "'") quoted = !quoted;
    else if (!quoted && character === '(') depth += 1;
    else if (!quoted && character === ')') depth -= 1;
    if (depth === 0) return index === text.length - 1;
  }
  return false;
}

/** Splits a condition at the occurrences of its outermost operator only. */
function splitOutermost(text, operator) {
  const parts = [];
  let depth = 0;
  let quoted = false;
  let current = '';
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === "'") quoted = !quoted;
    else if (!quoted && character === '(') depth += 1;
    else if (!quoted && character === ')') depth -= 1;
    if (!quoted && depth === 0 && text.startsWith(operator, index)) {
      parts.push(current);
      current = '';
      index += operator.length - 1;
      continue;
    }
    current += character;
  }
  parts.push(current);
  return parts;
}

/** Value of one leaf condition for a pull-request event: `undefined` means unknown. */
function leafValue(leaf) {
  const text = leaf.trim();
  if (text === 'always()') return true;
  const event = text.match(/^github\.event_name (==|!=) '([^']*)'$/u);
  if (event) return event[1] === '==' ? event[2] === 'pull_request' : event[2] !== 'pull_request';
  const ref = text.match(/^startsWith\(github\.ref, '([^']*)'\)$/u);
  if (!ref) return undefined;
  if (ref[1] === 'refs/pull/') return true;
  return ['refs/tags/', 'refs/heads/main'].includes(ref[1]) ? false : undefined;
}

/**
 * Evaluates a condition for a pull-request event.
 *
 * Three-valued: an unknown fact never excludes a job, so a job is treated as
 * pull-request reachable unless its condition is refuted outright.
 */
function conditionValue(source) {
  let text = source.trim();
  while (wrapsParentheses(text)) text = text.slice(1, -1).trim();
  for (const [operator, combine] of [
    ['||', (values) => values.includes(true) || (values.includes(undefined) ? undefined : false)],
    [
      '&&',
      (values) => (values.includes(false) ? false : values.includes(undefined) ? undefined : true),
    ],
  ]) {
    const parts = splitOutermost(text, operator);
    if (parts.length > 1) return combine(parts.map((part) => conditionValue(part)));
  }
  return leafValue(text);
}

/** True unless the job condition is refuted for a pull-request event. */
function admitsPullRequest(condition) {
  return !condition || conditionValue(String(condition)) !== false;
}

/**
 * True when an action input asks for publication.
 *
 * YAML may deliver the value as a boolean or as a quoted string, and both forms
 * configure the step identically.
 */
function truthyInput(value) {
  return value === true || String(value).toLowerCase() === 'true';
}

/** True when a step builds the image inside its own job instead of publishing it. */
function buildsLocally(step) {
  if (/build-push-action/u.test(step.uses ?? '')) return !truthyInput(step.with?.push);
  return /docker (?:build|buildx build)\b/u.test(step.run ?? '');
}

test('pnpm enforces the dependency age rule, build allowlist and exotic-subdependency refusal', () => {
  assert.equal(settings.minimumReleaseAge, 4320, 'the three-day rule is a native pnpm setting');
  assert.equal(settings.strictDepBuilds, true, 'dependency build scripts fail closed');
  assert.equal(
    settings.blockExoticSubdeps,
    true,
    'exotic subdependencies are refused unconditionally'
  );
  const exemptions = settings.minimumReleaseAgeExclude ?? [];
  assert.ok(Array.isArray(exemptions), 'the exemption list is a list of exact versions');
  for (const exemption of exemptions) {
    assert.match(exemption, exactVersion, `${exemption} must exempt one exact version`);
  }
});

test('Cargo and uv enforce the same three-day dependency age rule', () => {
  assert.equal(
    tomlString(cargoConfig, 'registry', 'global-min-publish-age'),
    '3 days',
    'Cargo resolution uses the native three-day publish-age rule'
  );
  assert.equal(
    tomlString(cargoConfig, 'resolver', 'incompatible-publish-age'),
    'deny',
    'Cargo refuses versions inside the publish-age window'
  );
  assert.equal(
    tomlString(uvConfig, '', 'exclude-newer'),
    '3 days',
    'uv resolution uses the native three-day upload-age rule'
  );

  const copy = 'COPY --chmod=0644 uv.toml /etc/uv/uv.toml';
  const install = 'uv pip install --config-file /etc/uv/uv.toml';
  const copyIndex = workerDockerfile.indexOf(copy);
  const installIndex = workerDockerfile.indexOf(install);
  assert.notEqual(copyIndex, -1, 'the worker image carries the owned uv configuration');
  assert.ok(
    installIndex > copyIndex,
    'the worker Python tool install explicitly consumes the owned uv configuration'
  );
});

test('the pinned Cargo and uv tools support their native age settings', () => {
  const rustPins = [
    [
      'apps/nanohost/mise.toml',
      readFileSync(join(process.cwd(), 'apps/nanohost/mise.toml'), 'utf8'),
      /^rust\s*=\s*"(\d+\.\d+\.\d+)"\s*$/mu,
    ],
    [
      'packages/retrieval-kernel/mise.toml',
      readFileSync(join(process.cwd(), 'packages/retrieval-kernel/mise.toml'), 'utf8'),
      /^rust\s*=\s*"(\d+\.\d+\.\d+)"\s*$/mu,
    ],
    [
      'containers/test-env/Dockerfile',
      readFileSync(join(process.cwd(), 'containers/test-env/Dockerfile'), 'utf8'),
      /^ENV RUST_VERSION=(\d+\.\d+\.\d+)\s*$/mu,
    ],
    [
      'containers/app/Dockerfile',
      readFileSync(join(process.cwd(), 'containers/app/Dockerfile'), 'utf8'),
      /^ENV RUST_VERSION=(\d+\.\d+\.\d+)\s*$/mu,
    ],
  ];
  for (const [owner, source, pattern] of rustPins) {
    const pin = capturedVersion(source, pattern, `${owner} Rust`);
    assert.ok(
      versionAtLeast(pin, '1.100.0'),
      `${owner} Rust ${pin} cannot enforce Cargo publish-age resolution`
    );
  }

  const uvPin = capturedVersion(
    workerDockerfile,
    /^FROM ghcr\.io\/astral-sh\/uv:(\d+\.\d+\.\d+)@sha256:/mu,
    'worker uv'
  );
  assert.ok(
    versionAtLeast(uvPin, '0.9.25'),
    `worker uv ${uvPin} cannot enforce relative upload-age resolution and package-scoped overrides`
  );
});

test('the pull-request graph holds no write permission and publishes nothing to a registry', () => {
  assert.ok(workflow.on.pull_request !== undefined, 'the workflow still runs on pull requests');
  const jobs = Object.entries(workflow.jobs).filter(([, job]) => admitsPullRequest(job.if));
  assert.ok(jobs.length > 0, 'the pull-request graph still runs jobs');

  const violations = [];
  for (const [id, job] of jobs) {
    for (const scope of writeScopes(job.permissions ?? workflow.permissions)) {
      violations.push(`${id} holds ${scope}: write on a pull request`);
    }
    for (const step of job.steps) {
      if (truthyInput(step.with?.push)) violations.push(`${id} pushes an image on a pull request`);
      if (/(?:docker push\b|--push\b)/u.test(step.run ?? '')) {
        violations.push(`${id} pushes an image on a pull request`);
      }
    }
  }
  assert.deepEqual(violations, []);

  const builders = jobs.filter(([, job]) => job.steps.some((step) => buildsLocally(step)));
  assert.ok(builders.length > 0, 'the pull-request graph still builds the changed image in place');
  for (const [id, job] of builders) {
    assert.deepEqual(
      writeScopes(job.permissions ?? workflow.permissions),
      [],
      `${id} builds read-only`
    );
  }
});

test('Worker Runtimes pins the shipped Pi native-state patch', () => {
  const { pi } = JSON.parse(readFileSync('containers/worker-runtimes/versions.json', 'utf8'));
  const patch = readFileSync('patches/pi-coding-agent-1.11.0-openkit-native-state.patch');
  assert.equal(createHash('sha256').update(patch).digest('hex'), pi.patchSha256);
});

test('every workflow pins each action to a full commit sha', () => {
  const directory = join(process.cwd(), '.github/workflows');
  const files = readdirSync(directory).filter((name) => name.endsWith('.yml'));
  assert.ok(files.length > 0, 'the repository still declares workflows');
  for (const file of files) {
    const parsed = parse(readFileSync(join(directory, file), 'utf8'));
    for (const [id, job] of Object.entries(parsed.jobs ?? {})) {
      if (job.uses) assert.match(job.uses, commitPin, `${file}: ${id} reusable workflow pin`);
      for (const step of job.steps ?? []) {
        if (step.uses) assert.match(step.uses, commitPin, `${file}: ${id}: ${step.name}`);
      }
    }
  }
});

/** Unscoped minimum-version floors declared in `pnpm-workspace.yaml` `overrides`. */
function dependencyFloors(overrides) {
  const floors = [];
  for (const [selector, range] of Object.entries(overrides ?? {})) {
    if (selector.includes('>')) continue;
    const target = selector.match(/^(@?[^@]+)(?:@(\d+(?:\.\d+)?))?$/u);
    const minimum = String(range).match(/^\^(\d+\.\d+\.\d+)$/u);
    if (!target || !minimum) continue;
    const [, name, explicitLine] = target;
    const [major, minor] = minimum[1].split('.');
    const line = explicitLine ?? (major === '0' ? `0.${minor}` : major);
    floors.push({ name, line, minimum: minimum[1] });
  }
  return floors;
}

/** Reports every locked package whose version falls below its matching repository floor. */
function belowFloorVersions(floors, entries) {
  const violations = [];
  for (const { name, version, source } of entries) {
    for (const floor of floors) {
      if (name !== floor.name) continue;
      if (version !== floor.line && !version.startsWith(`${floor.line}.`)) continue;
      if (!versionAtLeast(version, floor.minimum)) {
        violations.push(`${source}: ${name}@${version} is below minimum ${floor.minimum}`);
      }
    }
  }
  return violations;
}

/** Extracts `(name, version)` entries from a `pnpm-lock.yaml` or npm `package-lock.json`. */
function lockedPackageEntries(relativePath) {
  const content = readFileSync(join(process.cwd(), relativePath), 'utf8');
  if (relativePath.endsWith('.yaml')) {
    const lock = parse(content);
    const entries = [];
    for (const key of Object.keys(lock.packages ?? {})) {
      const match = key.match(/^(@?[^@]+)@(\d+\.\d+\.\d+)(?:$|[(-])/u);
      if (match) entries.push({ name: match[1], version: match[2], source: relativePath });
    }
    return entries;
  }
  const lock = JSON.parse(content);
  const entries = [];
  for (const [location, meta] of Object.entries(lock.packages ?? {})) {
    if (!location || !meta?.version) continue;
    const match = location.match(/(?:^|\/)node_modules\/(@[^/]+\/[^/]+|[^/]+)$/u);
    if (match) entries.push({ name: match[1], version: meta.version, source: relativePath });
  }
  return entries;
}

test('every JS lockfile meets repository dependency floors declared solely in pnpm-workspace.yaml', () => {
  const rootPkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
  assert.equal(
    rootPkg.pnpm?.overrides,
    undefined,
    'repository dependency overrides live solely in pnpm-workspace.yaml so Docker deploys inherit them'
  );
  const floors = dependencyFloors(settings.overrides);
  assert.ok(floors.length > 0, 'pnpm-workspace.yaml declares repository minimum-version overrides');

  const sampleFloor = floors.find((floor) => floor.name === 'cross-spawn' && floor.line === '7');
  assert.ok(sampleFloor, 'cross-spawn@7 floor stays declared in pnpm-workspace.yaml');
  assert.deepEqual(
    belowFloorVersions(floors, [
      { name: 'cross-spawn', version: '7.0.6', source: 'fixture' },
      { name: 'cross-spawn', version: sampleFloor.minimum, source: 'fixture' },
    ]),
    [`fixture: cross-spawn@7.0.6 is below minimum ${sampleFloor.minimum}`],
    'floor check must reject versions below a repository minimum'
  );

  const violations = [
    'pnpm-lock.yaml',
    'containers/workers/runtime-supply/package-lock.json',
    'containers/test-env/browser-tools/package-lock.json',
  ].flatMap((lockfile) => belowFloorVersions(floors, lockedPackageEntries(lockfile)));
  assert.deepEqual(violations, []);
});

const retiredUpstreamPaths = [
  'packages/codex-app-server-schema',
  'apps/nanohost/openshell/git-objects',
  'apps/nanohost/openshell/network-endpoint-assumptions.json',
];

const retiredUpstreamReaderPatterns = [
  {
    name: 'codex-schema-package-reader',
    pattern: /@openkit\/codex-app-server-schema|codex-app-server-schema\/generated-schema/u,
  },
  {
    name: 'openshell-citation-reader',
    pattern: /openshell\/git-objects|network-endpoint-assumptions\.json|\bsourceLocations\b/u,
  },
  {
    name: 'vendored-ipadic-archive-reader',
    pattern:
      /(?:^|[\s'"`/=])vendor\/[^\s'"`]+\.(?:tar\.gz|tgz|tar\.xz|tar\.bz2|zip)\b|packages\/retrieval-kernel\/vendor\/?(?:['"`\s,;)\]]|$)|packages\/retrieval-kernel\/vendor\/(?!IPADIC-COPYING\b|README\.md\b)/u,
  },
];

const scannedReaderRoots = ['apps', 'packages', 'scripts', 'containers', 'tests'];
const ignoredScanDirs = new Set([
  'node_modules',
  'dist',
  'target',
  '.turbo',
  '.git',
  'build',
  'coverage',
]);
const scannedTextFile =
  /(?:^|\/)(?:Dockerfile|[^/]+\.(?:[cm]?[jt]sx?|py|sh|rs|json|jsonc|ya?ml))$/u;

/** Finds retired copied upstream schemas, raw Git objects, and vendored archives. */
function findRetiredUpstreamPaths(repoRoot) {
  const violations = [];
  for (const relativePath of retiredUpstreamPaths) {
    if (existsSync(join(repoRoot, relativePath))) {
      violations.push(`retired upstream path exists: ${relativePath}`);
    }
  }
  const vendorDir = join(repoRoot, 'packages/retrieval-kernel/vendor');
  if (existsSync(vendorDir)) {
    for (const entry of readdirSync(vendorDir)) {
      if (/\.(?:tar\.gz|tgz|tar\.xz|tar\.bz2|zip)$/iu.test(entry)) {
        violations.push(
          `retired vendored archive exists: packages/retrieval-kernel/vendor/${entry}`
        );
      }
    }
  }
  const transportPath = join(repoRoot, 'apps/nanohost/openshell/transport-assumptions.json');
  if (existsSync(transportPath)) {
    const parsed = JSON.parse(readFileSync(transportPath, 'utf8'));
    if ('sources' in parsed) {
      violations.push(
        'retired citation field exists: apps/nanohost/openshell/transport-assumptions.json#sources'
      );
    }
    if (
      Array.isArray(parsed.assumptions) &&
      parsed.assumptions.some(
        (item) => item && typeof item === 'object' && 'sourceLocations' in item
      )
    ) {
      violations.push(
        'retired citation field exists: apps/nanohost/openshell/transport-assumptions.json#sourceLocations'
      );
    }
  }
  return violations;
}

/** Reports references to retired copied upstream packages, citations, or vendored archives. */
function findRetiredUpstreamReaders(entries) {
  const violations = [];
  for (const { path, content } of entries) {
    if (path === 'tests/security-supply-chain.test.mjs') continue;
    for (const { name, pattern } of retiredUpstreamReaderPatterns) {
      if (pattern.test(content)) {
        violations.push(`${path}: ${name}`);
      }
    }
  }
  return violations;
}

/** Collects text source, script, container, and test files beneath the scanned roots. */
function collectRepoReaderEntries(repoRoot) {
  const entries = [];
  const walk = (relativeDir) => {
    const absoluteDir = join(repoRoot, relativeDir);
    if (!existsSync(absoluteDir)) return;
    for (const dirent of readdirSync(absoluteDir, { withFileTypes: true })) {
      if (ignoredScanDirs.has(dirent.name)) continue;
      const relativePath = `${relativeDir}/${dirent.name}`;
      if (dirent.isDirectory()) {
        walk(relativePath);
      } else if (dirent.isFile() && scannedTextFile.test(relativePath)) {
        entries.push({
          path: relativePath,
          content: readFileSync(join(repoRoot, relativePath), 'utf8'),
        });
      }
    }
  };
  for (const rootDir of scannedReaderRoots) walk(rootDir);
  return entries;
}

test('repository keeps only pins, notices, and verified caches — never copied upstream schemas, git objects, archives, or their readers', (t) => {
  // Self-check: retired paths and retired readers fail while pins, notices, and verified caches pass.
  const fixture = mkdtempSync(join(tmpdir(), 'supply-chain-upstream-copies-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  mkdirSync(join(fixture, 'packages/codex-app-server-schema'), { recursive: true });
  mkdirSync(join(fixture, 'apps/nanohost/openshell/git-objects'), { recursive: true });
  mkdirSync(join(fixture, 'packages/retrieval-kernel/vendor'), { recursive: true });
  writeFileSync(join(fixture, 'apps/nanohost/openshell/network-endpoint-assumptions.json'), '{}');
  writeFileSync(
    join(fixture, 'apps/nanohost/openshell/transport-assumptions.json'),
    JSON.stringify({ sources: [], assumptions: [{ sourceLocations: [] }] })
  );
  writeFileSync(
    join(fixture, 'packages/retrieval-kernel/vendor/mecab-ipadic-2.7.0-20250920.tar.gz'),
    'archive'
  );
  writeFileSync(join(fixture, 'packages/retrieval-kernel/vendor/IPADIC-COPYING'), 'license');
  assert.deepEqual(findRetiredUpstreamPaths(fixture), [
    'retired upstream path exists: packages/codex-app-server-schema',
    'retired upstream path exists: apps/nanohost/openshell/git-objects',
    'retired upstream path exists: apps/nanohost/openshell/network-endpoint-assumptions.json',
    'retired vendored archive exists: packages/retrieval-kernel/vendor/mecab-ipadic-2.7.0-20250920.tar.gz',
    'retired citation field exists: apps/nanohost/openshell/transport-assumptions.json#sources',
    'retired citation field exists: apps/nanohost/openshell/transport-assumptions.json#sourceLocations',
  ]);
  assert.deepEqual(
    findRetiredUpstreamReaders([
      { path: 'a.ts', content: "import '@openkit/codex-app-server-schema';" },
      { path: 'b.mjs', content: "readFileSync('apps/nanohost/openshell/git-objects/ab/cd');" },
      {
        path: 'c.mjs',
        content: "const f = 'apps/nanohost/openshell/network-endpoint-assumptions.json';",
      },
      {
        path: 'd.py',
        content: "default='packages/retrieval-kernel/vendor/mecab-ipadic-2.7.0-20250920.tar.gz'",
      },
      {
        path: 'containers/test-env/Dockerfile.copy',
        content: 'COPY packages/retrieval-kernel/vendor/ /usr/local/lib/openkit/vendor/',
      },
      {
        path: 'containers/test-env/Dockerfile.archive',
        content:
          'RUN python3 /usr/local/lib/openkit/retrieval-dictionary.py --archive /usr/local/lib/openkit/vendor/mecab-ipadic-2.7.0-20250920.tar.gz',
      },
      {
        path: 'tests/retrieval-packaging.test.mjs',
        content: [
          "const archiveName = 'mecab-ipadic-2.7.0-20250920.tar.gz';",
          "const archive = join(root, 'packages/retrieval-kernel/vendor', archiveName);",
        ].join('\n'),
      },
      {
        path: 'allowed.mjs',
        content: [
          "const pkg = '@openai/codex';",
          "const notice = 'packages/retrieval-kernel/vendor/IPADIC-COPYING';",
          "const cached = '/opt/openkit-lindera/5.3.0-fmt2/mecab-ipadic-2.7.0-20250920.tar.gz';",
          "const url = 'https://Lindera.dev/mecab-ipadic-2.7.0-20250920.tar.gz';",
          "const pin = 'apps/nanohost/openshell/release.json';",
        ].join('\n'),
      },
    ]),
    [
      'a.ts: codex-schema-package-reader',
      'b.mjs: openshell-citation-reader',
      'c.mjs: openshell-citation-reader',
      'd.py: vendored-ipadic-archive-reader',
      'containers/test-env/Dockerfile.copy: vendored-ipadic-archive-reader',
      'containers/test-env/Dockerfile.archive: vendored-ipadic-archive-reader',
      'tests/retrieval-packaging.test.mjs: vendored-ipadic-archive-reader',
    ]
  );

  // Live checkout: zero retired paths and zero retired readers even with files absent.
  assert.deepEqual(findRetiredUpstreamPaths(process.cwd()), []);
  assert.deepEqual(findRetiredUpstreamReaders(collectRepoReaderEntries(process.cwd())), []);
});
