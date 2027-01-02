#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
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
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertNanoHostElf, elfLibcRequirements, NANOHOST_TARGETS } from './lib/nanohost-elf.mjs';
import {
  assertOpenShellSdkRevision,
  parseNanoHostHostManifest,
  parseOpenShellRelease,
  parseVersionTag,
} from './release-preflight.mjs';
import { listInlineMarkdownLinkTargets } from './validate-doc-model.mjs';

const NANOHOST_FILES = [
  'MANIFEST.json',
  'SHA256SUMS',
  'host-manifest.json',
  'install.sh',
  'licenses/openkit-LICENSE',
  'licenses/openshell-LICENSE',
  'licenses/openshell-THIRD-PARTY-NOTICES',
  'nanohost',
  'openkit-nanohost.service',
  'openshell-gateway',
];
const INNER_CHECKSUM_FILES = NANOHOST_FILES.filter((name) => name !== 'SHA256SUMS');

/**
 * Archives the portable release assets and writes their shared checksum file.
 *
 * @param {object} input Packaging input.
 * @param {string} input.repoRoot Repository root.
 * @param {string} input.tag Product release tag.
 * @param {string} [input.ref] Git revision to archive.
 * @param {string} input.outputDir Destination directory.
 * @param {{target: string, binaryPath: string, gatewayArchivePath: string, openshellLicensePath: string, openshellNoticesPath: string}[]} [input.nanohost] Target-selected NanoHost packaging inputs.
 * @returns {{ opsArchivePath: string, checksumPath: string, nanohostArchivePaths: string[] }} Produced assets.
 */
export function packageReleaseAssets(input) {
  parseVersionTag(input.tag);
  const selectedRef = input.ref ?? 'HEAD';
  if (!/^[0-9A-Za-z][0-9A-Za-z._/-]*$/.test(selectedRef)) {
    throw new Error(`Git revision contains unsupported characters: ${selectedRef}`);
  }
  const repoRoot = resolve(input.repoRoot);
  // Resolve once so every archived byte and its identity use the same immutable source.
  const ref = run('git', ['rev-parse', `${selectedRef}^{commit}`], {
    cwd: repoRoot,
    message: 'Unable to resolve release source commit',
  }).stdout.trim();
  const outputDir = resolve(input.outputDir);
  mkdirSync(outputDir, { recursive: true });

  const ops = packageOperationsSkill(repoRoot, ref, input.tag, outputDir);
  const checksums = [[ops.archiveName, sha256File(ops.archivePath)]];
  const nanohostArchivePaths = [];
  const targets = new Set();
  for (const nanohost of input.nanohost ?? []) {
    if (!Object.hasOwn(NANOHOST_TARGETS, nanohost.target) || targets.has(nanohost.target)) {
      throw new Error(`Unsupported or duplicate NanoHost target: ${nanohost.target}`);
    }
    targets.add(nanohost.target);
    const archivePath = packageNanoHost({ ...nanohost, outputDir, ref, repoRoot, tag: input.tag });
    nanohostArchivePaths.push(archivePath);
    checksums.push([basename(archivePath), sha256File(archivePath)]);
  }
  const checksumPath = resolve(outputDir, 'SHA256SUMS');
  writeFileSync(
    checksumPath,
    `${checksums.map(([name, digest]) => `${digest}  ${name}`).join('\n')}\n`
  );
  return {
    opsArchivePath: ops.archivePath,
    checksumPath,
    nanohostArchivePaths,
  };
}

/** Build in an isolated checkout of the resolved commit. Only the CLI leaves the build tree. */
function packageOperationsSkill(repoRoot, ref, tag, outputDir) {
  const prefix = `openkit-ops-skill-${tag}`;
  const archiveName = `${prefix}.tar.gz`;
  const archivePath = resolve(outputDir, archiveName);
  const temporary = mkdtempSync(join(tmpdir(), 'openkit-ops-package-'));
  try {
    const source = join(temporary, 'source');
    const tar = join(temporary, 'release.tar');
    mkdirSync(source);
    run('git', ['archive', `--output=${tar}`, ref], {
      cwd: repoRoot,
      message: 'Unable to read selected release sources',
    });
    run('tar', ['-xf', tar, '-C', source], { message: 'Unable to stage release sources' });
    const scripts = 'skills/openkit-ops/scripts';
    const cli = join(source, scripts, 'openkit');
    const preexisting = lstatSync(cli, { throwIfNoEntry: false });
    // A temporary filesystem can otherwise select an empty store even after a frozen install.
    const store = run('pnpm', ['store', 'path'], {
      message: 'Unable to locate the pnpm store',
    }).stdout.trim();
    run('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts', '--store-dir', store], {
      cwd: source,
      message: 'Unable to install selected release inputs',
    });
    run('pnpm', ['bundle:openkit', `--define:OPENKIT_CLI_RELEASE=${JSON.stringify(tag)}`], {
      cwd: source,
      message: 'Unable to bundle the administrator CLI',
    });
    const built = lstatSync(cli, { throwIfNoEntry: false });
    if (preexisting || !built?.isFile() || !(built.mode & 0o111))
      throw Error('The selected build must produce a new executable administrator CLI.');

    const identity = join(temporary, 'release-identity.json');
    writeMode(
      identity,
      `${JSON.stringify({ sourceCommit: ref, releaseTag: tag }, null, 2)}\n`,
      0o644
    );
    run(
      'git',
      [
        'archive',
        `--prefix=${prefix}/`,
        `--output=${tar}`,
        `--add-file=${identity}`,
        ref,
        '--',
        'LICENSE',
        'skills/openkit-ops',
        'scripts/docker/app-update-helper.py',
      ],
      { cwd: repoRoot, message: 'Unable to archive release assets' }
    );

    // git archive --add-file omits the directory entry needed by the installed Skill.
    const destination = join(temporary, prefix, scripts);
    mkdirSync(destination, { recursive: true });
    writeMode(join(destination, 'openkit'), readFileSync(cli), 0o755);
    run(
      'tar',
      [
        '--format=gnu',
        '--mtime=@0',
        '--owner=0',
        '--group=0',
        '--numeric-owner',
        '--mode=0755',
        '-rf',
        tar,
        '--',
        `${prefix}/${scripts}`,
      ],
      { cwd: temporary, message: 'Unable to add the administrator CLI' }
    );
    writeFileSync(
      archivePath,
      run('gzip', ['-n', '-9', '-c', tar], {
        encoding: null,
        maxBuffer: 512 * 1024 * 1024,
        message: 'Unable to compress the operations Skill archive',
      }).stdout
    );
    return { archiveName, archivePath };
  } finally {
    rmSync(temporary, { force: true, recursive: true });
  }
}

/**
 * Extracts one operations Skill archive and verifies its helper, entrypoint and references.
 *
 * @param {object} input Verification input.
 * @param {string} input.archivePath Path to `openkit-ops-skill-<tag>.tar.gz`.
 * @param {string} input.destDir Empty directory that receives the extracted envelope.
 * @returns {{ envelopePath: string, skillPath: string, cliPath: string }} Extracted envelope and entrypoint.
 * @throws {Error} When release identity, package inputs, reference closure, executable mode, Node runtime or local discovery are invalid.
 */
export function verifyOperationsSkillArchive(input) {
  const archivePath = resolve(input.archivePath);
  const destDir = resolve(input.destDir);
  mkdirSync(destDir, { recursive: true });
  run('tar', ['-xzf', archivePath, '-C', destDir], {
    message: 'Unable to extract the operations Skill archive',
  });
  const entries = readdirSync(destDir);
  if (entries.length !== 1) {
    throw new Error('Operations Skill archive must contain one envelope directory.');
  }
  const envelopePath = join(destDir, entries[0]);
  if (!lstatSync(envelopePath, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('Operations Skill archive envelope is missing.');
  }
  const identityPath = join(envelopePath, 'release-identity.json');
  if (!lstatSync(identityPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Operations Skill archive is missing release-identity.json.');
  }
  const identity = JSON.parse(readFileSync(identityPath, 'utf8'));
  if (
    !identity ||
    typeof identity !== 'object' ||
    Array.isArray(identity) ||
    typeof identity.sourceCommit !== 'string' ||
    !/^[0-9a-f]{40}$/.test(identity.sourceCommit) ||
    typeof identity.releaseTag !== 'string'
  ) {
    throw new Error('Operations Skill archive release identity is invalid.');
  }
  parseVersionTag(identity.releaseTag);
  if (entries[0] !== `openkit-ops-skill-${identity.releaseTag}`) {
    throw new Error('Operations Skill archive release tag does not match its envelope.');
  }
  const licensePath = join(envelopePath, 'LICENSE');
  const skillPath = join(envelopePath, 'skills', 'openkit-ops', 'SKILL.md');
  if (!lstatSync(licensePath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Operations Skill archive is missing LICENSE.');
  }
  if (!lstatSync(skillPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Operations Skill archive is missing skills/openkit-ops/SKILL.md.');
  }
  const helperPath = join(envelopePath, 'scripts', 'docker', 'app-update-helper.py');
  if (!lstatSync(helperPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Operations Skill archive is missing scripts/docker/app-update-helper.py.');
  }
  // The verifier checkout is the reviewed release source, independent of archive contents.
  const reviewedHelper = readFileSync(new URL('./docker/app-update-helper.py', import.meta.url));
  if (!readFileSync(helperPath).equals(reviewedHelper)) {
    throw new Error('App-update helper bytes do not match the reviewed checkout.');
  }

  const skillRoot = join(envelopePath, 'skills', 'openkit-ops');
  for (const filePath of listMarkdownFiles(skillRoot)) {
    const relativeFile = relative(envelopePath, filePath).split('\\').join('/');
    const content = readFileSync(filePath, 'utf8');
    for (const target of listInlineMarkdownLinkTargets(content)) {
      if (target.startsWith('/') || target.startsWith('docs/') || target.startsWith('../')) {
        throw new Error(`${relativeFile}: packaged reference is not inside the archive: ${target}`);
      }
      const resolvedPath = resolve(dirname(filePath), target);
      const relativeResolved = relative(envelopePath, resolvedPath).split('\\').join('/');
      if (relativeResolved.startsWith('../') || relativeResolved === '..') {
        throw new Error(`${relativeFile}: packaged reference is not inside the archive: ${target}`);
      }
      if (!lstatSync(resolvedPath, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`${relativeFile}: packaged reference does not exist: ${target}`);
      }
    }
  }

  const cliPath = join(skillRoot, 'scripts', 'openkit');
  const cli = lstatSync(cliPath, { throwIfNoEntry: false });
  if (!cli?.isFile() || (cli.mode & 0o111) === 0) {
    throw new Error('Operations Skill archive requires an executable scripts/openkit.');
  }
  if (![24, 26].includes(Number(process.versions.node.split('.')[0]))) {
    throw new Error('Operations Skill CLI verification requires Node.js 24 or 26.');
  }
  const discovery = run(process.execPath, [cliPath, 'ops', 'search', 'workspace'], {
    cwd: envelopePath,
    message: 'Packaged administrator CLI discovery failed',
  });
  const result = JSON.parse(discovery.stdout);
  if (
    result.ok !== true ||
    result.command !== 'ops.search' ||
    !Array.isArray(result.data) ||
    !result.data.some((entry) => entry.id === 'workspace.list')
  ) {
    throw new Error('Packaged administrator CLI returned invalid discovery.');
  }
  return { envelopePath, skillPath, cliPath };
}

/** Lists Markdown files below one directory recursively. */
function listMarkdownFiles(directory) {
  if (!existsSync(directory)) {
    return [];
  }
  const paths = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      paths.push(...listMarkdownFiles(path));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      paths.push(path);
    }
  }
  return paths;
}

/** Packages one exact reproducible target-selected NanoHost distribution. */
function packageNanoHost(input) {
  const release = parseOpenShellRelease(
    gitFile(input.repoRoot, input.ref, 'apps/nanohost/openshell/release.json').toString('utf8')
  );
  assertOpenShellSdkRevision(
    release,
    gitFile(input.repoRoot, input.ref, 'apps/nanohost/Cargo.toml').toString('utf8'),
    gitFile(input.repoRoot, input.ref, 'apps/nanohost/Cargo.lock').toString('utf8')
  );
  const platform = NANOHOST_TARGETS[input.target];
  const archiveRelease = release.gateway.targets[input.target].archive;
  const gatewayRelease = release.gateway.targets[input.target].executable;
  const licenseRelease = release.redistribution.license;
  const noticesRelease = release.redistribution.notices;
  const profileBytes = gitFile(
    input.repoRoot,
    input.ref,
    'apps/nanohost/deploy/host-manifest.json'
  );
  const hostManifest = parseNanoHostHostManifest(profileBytes.toString('utf8'));
  const productCommit = run('git', ['rev-parse', `${input.ref}^{commit}`], {
    cwd: input.repoRoot,
    encoding: 'utf8',
    message: 'Unable to resolve NanoHost product commit',
  }).stdout.trim();
  assertChecksum(input.gatewayArchivePath, archiveRelease.sha256, 'OpenShell Gateway archive');
  assertChecksum(input.openshellLicensePath, licenseRelease.sha256, 'OpenShell license');
  assertChecksum(input.openshellNoticesPath, noticesRelease.sha256, 'OpenShell notices');
  assertNanoHostElf(readFileSync(input.binaryPath), input.target, 'NanoHost binary');

  const gatewayList = run('tar', ['-tzf', resolve(input.gatewayArchivePath)], {
    encoding: 'utf8',
    message: 'Unable to inspect the OpenShell Gateway archive',
  })
    .stdout.trim()
    .split('\n')
    .filter(Boolean);
  if (gatewayList.length !== 1 || gatewayList[0].replace(/^\.\//, '') !== 'openshell-gateway') {
    throw new Error('OpenShell Gateway archive must contain exactly openshell-gateway.');
  }
  const gatewayBytes = run(
    'tar',
    ['-xOzf', resolve(input.gatewayArchivePath), '--', gatewayList[0]],
    { encoding: null, maxBuffer: 512 * 1024 * 1024, message: 'Unable to extract OpenShell Gateway' }
  ).stdout;
  assertDigest(gatewayBytes, gatewayRelease.sha256, 'OpenShell Gateway');
  assertNanoHostElf(gatewayBytes, input.target, 'OpenShell Gateway');

  const prefix = `openkit-nanohost-${input.tag}-linux-${platform.architecture}`;
  const archivePath = join(input.outputDir, `${prefix}.tar.gz`);
  const temporary = mkdtempSync(join(tmpdir(), 'openkit-nanohost-package-'));
  try {
    const root = join(temporary, prefix);
    mkdirSync(join(root, 'licenses'), { recursive: true });
    chmodSync(root, 0o755);
    chmodSync(join(root, 'licenses'), 0o755);
    writeMode(join(root, 'nanohost'), readFileSync(input.binaryPath), 0o755);
    writeMode(join(root, 'openshell-gateway'), gatewayBytes, 0o755);
    writeMode(
      join(root, 'openkit-nanohost.service'),
      gitFile(input.repoRoot, input.ref, 'apps/nanohost/deploy/openkit-nanohost.service'),
      0o644
    );
    writeMode(
      join(root, 'install.sh'),
      gitFile(input.repoRoot, input.ref, 'apps/nanohost/deploy/install.sh'),
      0o755
    );
    writeMode(
      join(root, 'licenses/openkit-LICENSE'),
      gitFile(input.repoRoot, input.ref, 'LICENSE'),
      0o644
    );
    writeMode(
      join(root, licenseRelease.bundlePath),
      readFileSync(input.openshellLicensePath),
      0o644
    );
    writeMode(
      join(root, noticesRelease.bundlePath),
      readFileSync(input.openshellNoticesPath),
      0o644
    );

    writeMode(join(root, 'host-manifest.json'), profileBytes, 0o644);
    const manifest = {
      schemaVersion: 2,
      tag: input.tag,
      productCommit,
      target: input.target,
      architecture: platform.architecture,
      profileId: hostManifest.profileId,
      profileDigest: createHash('sha256').update(profileBytes).digest('hex'),
      libcRequirements: {
        nanohost: elfLibcRequirements(readFileSync(input.binaryPath)),
        'openshell-gateway': elfLibcRequirements(gatewayBytes),
      },
      files: NANOHOST_FILES,
      destinations: {
        nanohost: '/usr/lib/openkit/nanohost',
        'openshell-gateway': '/usr/lib/openkit/openshell-gateway',
        'openkit-nanohost.service': '/etc/systemd/system/openkit-nanohost.service',
      },
      openshellRelease: {
        version: release.version,
        sourceCommit: release.source.commit,
        gatewayArchive: { name: archiveRelease.name, sha256: archiveRelease.sha256 },
        gateway: { sha256: gatewayRelease.sha256 },
        license: { sha256: licenseRelease.sha256 },
        notices: { sha256: noticesRelease.sha256 },
      },
    };
    writeMode(join(root, 'MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`, 0o644);
    writeMode(
      join(root, 'SHA256SUMS'),
      `${INNER_CHECKSUM_FILES.map((name) => `${sha256File(join(root, name))}  ${name}`).join('\n')}\n`,
      0o644
    );

    const tarPath = join(temporary, `${prefix}.tar`);
    const members = [
      prefix,
      `${prefix}/licenses`,
      ...NANOHOST_FILES.map((name) => `${prefix}/${name}`),
    ];
    run(
      'tar',
      [
        '--format=gnu',
        '--no-recursion',
        '--mtime=@0',
        '--owner=0',
        '--group=0',
        '--numeric-owner',
        '-cf',
        tarPath,
        '--',
        ...members,
      ],
      { cwd: temporary, message: 'Unable to create the NanoHost archive' }
    );
    writeFileSync(
      archivePath,
      run('gzip', ['-n', '-9', '-c', tarPath], {
        encoding: null,
        maxBuffer: 512 * 1024 * 1024,
        message: 'Unable to compress the NanoHost archive',
      }).stdout
    );
    return archivePath;
  } finally {
    rmSync(temporary, { force: true, recursive: true });
  }
}

/** Returns one tracked file from the selected release revision. */
function gitFile(repoRoot, ref, path) {
  return run('git', ['show', `${ref}:${path}`], {
    cwd: repoRoot,
    encoding: null,
    maxBuffer: 32 * 1024 * 1024,
    message: `Unable to read ${path} from ${ref}`,
  }).stdout;
}

/** Writes one bundle member with its contract mode. */
function writeMode(path, bytes, mode) {
  writeFileSync(path, bytes, { mode });
  chmodSync(path, mode);
}

/** Rejects one file whose SHA-256 differs from its release identity. */
function assertChecksum(path, expected, label) {
  assertDigest(readFileSync(path), expected, label);
}

/** Rejects bytes whose SHA-256 differs from its release identity. */
function assertDigest(bytes, expected, label) {
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (expected !== actual) {
    throw new Error(`${label} checksum does not match the OpenShell release.`);
  }
}

/** Computes one lowercase SHA-256. */
function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** Runs one required system tool. */
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    encoding: options.encoding === undefined ? 'utf8' : options.encoding,
    maxBuffer: options.maxBuffer,
  });
  if (result.status !== 0) {
    const stderr = Buffer.isBuffer(result.stderr) ? result.stderr.toString() : result.stderr;
    const stdout = Buffer.isBuffer(result.stdout) ? result.stdout.toString() : result.stdout;
    throw new Error(
      `${options.message}: ${(stderr || stdout || result.error?.message || '').trim()}`
    );
  }
  return result;
}

/** Parses packaging CLI flags. */
function parseArgs(argv) {
  const args = {};
  const allowed = new Set([
    'tag',
    'ref',
    'repo-root',
    'output-dir',
    'nanohost-amd64-binary',
    'nanohost-arm64-binary',
    'openshell-amd64-gateway-archive',
    'openshell-arm64-gateway-archive',
    'openshell-license',
    'openshell-notices',
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') continue;
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (!allowed.has(key) || Object.hasOwn(args, key)) {
      throw new Error(`Unknown or duplicate argument: --${key}`);
    }
    const value = argv[++index];
    if (value === undefined || value.startsWith('--'))
      throw new Error(`Missing value for --${key}.`);
    args[key] = value;
  }
  return args;
}

/** Runs the portable release packager CLI. */
function main() {
  const args = parseArgs(process.argv.slice(2));
  const nanohost = [];
  for (const [target, { architecture }] of Object.entries(NANOHOST_TARGETS)) {
    const binaryPath = args[`nanohost-${architecture}-binary`];
    const gatewayArchivePath = args[`openshell-${architecture}-gateway-archive`];
    if (!binaryPath && !gatewayArchivePath) continue;
    if (
      !binaryPath ||
      !gatewayArchivePath ||
      !args['openshell-license'] ||
      !args['openshell-notices']
    ) {
      throw new Error(
        `NanoHost ${target} packaging requires the binary, Gateway archive, license, and notices.`
      );
    }
    nanohost.push({
      target,
      binaryPath,
      gatewayArchivePath,
      openshellLicensePath: args['openshell-license'],
      openshellNoticesPath: args['openshell-notices'],
    });
  }
  if (!nanohost.length && (args['openshell-license'] || args['openshell-notices'])) {
    throw new Error('OpenShell redistribution inputs require a NanoHost target.');
  }
  const result = packageReleaseAssets({
    nanohost,
    outputDir: String(args['output-dir'] ?? 'dist/release'),
    ref: String(args.ref ?? 'HEAD'),
    repoRoot: String(args['repo-root'] ?? process.cwd()),
    tag: String(args.tag ?? process.env.GITHUB_REF_NAME ?? ''),
  });
  console.log(`Release operations Skill archive: ${result.opsArchivePath}`);
  for (const archivePath of result.nanohostArchivePaths)
    console.log(`Release NanoHost archive: ${archivePath}`);
  console.log(`Release checksum: ${result.checksumPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
