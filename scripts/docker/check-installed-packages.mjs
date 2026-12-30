#!/usr/bin/env node
/**
 * Verifies that deployed first-party OpenKit package roots and their installed `@openkit/*` dependencies ship no test files, uncompiled TypeScript sources, test configurations, or test-support directories.
 */

import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, posix, relative, sep } from 'node:path';

const FORBIDDEN_DIRECTORIES = new Set([
  '__fixtures__',
  '__snapshots__',
  '__tests__',
  'e2e',
  'focused-growth',
  'src',
  'test',
  'test-support',
  'tests',
]);
const TEST_ARTIFACT_PATTERN = /\.(?:test|spec|test-d)\.(?:[cm]?[jt]sx?|d\.[cm]?ts)(?:\.map)?$/u;
const UNCOMPILED_TS_PATTERN = /\.[cm]?tsx?$/u;
const DECLARATION_TS_PATTERN = /\.d\.[cm]?ts$/u;
const TEST_CONFIG_OR_PROBE_PATTERN =
  /^(?:tsconfig(?:\..+)?\.json|vitest(?:\..+)?\.config\.[cm]?[jt]s|vitest-worker-setup\.[cm]?[jt]s|playwright(?:\..+)?\.config\.[cm]?[jt]s|deepseek-fault-probe\.(?:[cm]?[jt]s|d\.[cm]?ts)(?:\.map)?)$/u;

function normalizeRelativePath(root, target) {
  return relative(root, target).split('\\').join(posix.sep);
}

function isWithinRoot(root, candidate) {
  return candidate === root || candidate.startsWith(`${root}${sep}`);
}

function collectOpenKitDependencySpecifiers(record, required, target) {
  if (!record || typeof record !== 'object') return;
  for (const name of Object.keys(record)) {
    if (!name.startsWith('@openkit/')) continue;
    target.set(name, required || target.get(name) === true);
  }
}

function readOpenKitPackageManifest(packageRoot) {
  const manifestPath = join(packageRoot, 'package.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`Deployed OpenKit package root is missing package.json: ${packageRoot}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (typeof manifest.name !== 'string' || !manifest.name.startsWith('@openkit/')) {
    throw new Error(`Deployed package root is not an @openkit/* package: ${packageRoot}`);
  }
  const dependencies = new Map();
  collectOpenKitDependencySpecifiers(manifest.dependencies, true, dependencies);
  collectOpenKitDependencySpecifiers(manifest.optionalDependencies, false, dependencies);
  collectOpenKitDependencySpecifiers(manifest.peerDependencies, false, dependencies);
  return { packageName: manifest.name, dependencies };
}

function resolveOpenKitDependency(canonicalDeployedRoot, packageRoot, dependencyName) {
  let current = packageRoot;
  while (isWithinRoot(canonicalDeployedRoot, current)) {
    const candidate = join(current, 'node_modules', dependencyName);
    if (existsSync(candidate)) return candidate;
    if (current === canonicalDeployedRoot) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function inspectPackageFiles(packageRoot, packageName, currentDir, violations) {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const entryPath = join(currentDir, entry.name);
    const relativePath = normalizeRelativePath(packageRoot, entryPath);
    if (entry.isDirectory()) {
      if (FORBIDDEN_DIRECTORIES.has(entry.name)) {
        violations.push(`${packageName} (${packageRoot}): forbidden directory ${relativePath}/`);
        continue;
      }
      inspectPackageFiles(packageRoot, packageName, entryPath, violations);
      continue;
    }
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    if (
      TEST_ARTIFACT_PATTERN.test(entry.name) ||
      TEST_CONFIG_OR_PROBE_PATTERN.test(entry.name) ||
      (UNCOMPILED_TS_PATTERN.test(entry.name) && !DECLARATION_TS_PATTERN.test(entry.name))
    ) {
      violations.push(`${packageName} (${packageRoot}): forbidden file ${relativePath}`);
    }
  }
}

function collectOpenKitPackages(canonicalDeployedRoot, rootDir, visited, packages) {
  const canonicalRoot = realpathSync(rootDir);
  if (visited.has(canonicalRoot)) return;
  visited.add(canonicalRoot);
  const { packageName, dependencies } = readOpenKitPackageManifest(canonicalRoot);
  packages.push({ packageName, packageRoot: canonicalRoot });

  for (const [dependencyName, required] of dependencies) {
    const resolved = resolveOpenKitDependency(canonicalDeployedRoot, canonicalRoot, dependencyName);
    if (resolved === null) {
      if (required) {
        throw new Error(
          `Unable to resolve installed OpenKit dependency ${dependencyName} from ${packageName} (${canonicalRoot})`
        );
      }
      continue;
    }
    collectOpenKitPackages(canonicalDeployedRoot, resolved, visited, packages);
  }

  const scopedDirs = [join(canonicalRoot, 'node_modules', '@openkit')];
  const parentDir = dirname(canonicalRoot);
  if (
    isWithinRoot(canonicalDeployedRoot, parentDir) &&
    basename(parentDir) === '@openkit' &&
    basename(dirname(parentDir)) === 'node_modules'
  ) {
    scopedDirs.push(parentDir);
  }
  for (const scopedModulesDir of scopedDirs) {
    if (!existsSync(scopedModulesDir)) continue;
    for (const entry of readdirSync(scopedModulesDir, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      collectOpenKitPackages(
        canonicalDeployedRoot,
        join(scopedModulesDir, entry.name),
        visited,
        packages
      );
    }
  }
}

const roots = process.argv.slice(2);
if (roots.length === 0) {
  process.stderr.write(
    'Usage: check-installed-packages.mjs <deployed-package-root> [...deployed-package-roots]\n'
  );
  process.exit(1);
}

const inspectedRoots = new Set();
const packages = [];
for (const root of roots) {
  if (!existsSync(root)) {
    process.stderr.write(`Deployed OpenKit package root does not exist: ${root}\n`);
    process.exit(1);
  }
  const canonicalDeployedRoot = realpathSync(root);
  const visitedInDeploy = new Set();
  const discoveredInDeploy = [];
  collectOpenKitPackages(
    canonicalDeployedRoot,
    canonicalDeployedRoot,
    visitedInDeploy,
    discoveredInDeploy
  );
  for (const item of discoveredInDeploy) {
    if (inspectedRoots.has(item.packageRoot)) continue;
    inspectedRoots.add(item.packageRoot);
    packages.push(item);
  }
}

const violations = [];
for (const { packageName, packageRoot } of packages) {
  inspectPackageFiles(packageRoot, packageName, packageRoot, violations);
}

if (violations.length > 0) {
  process.stderr.write(
    `Installed OpenKit production packages shipped test or source inputs:\n${violations.map((item) => `  - ${item}`).join('\n')}\n`
  );
  process.exit(1);
}
