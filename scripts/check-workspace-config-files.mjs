#!/usr/bin/env node
/**
 * Blocks retired Workspace configuration filenames (`workspace.jsonc` and `data-sources.jsonc`) in
 * production sources outside the explicit, minimal allowed-module list (ENG-POLICY-ONE-TRUTH-1228,
 * docs/decisions/20261229-workspace_config_single_owner.md).
 *
 * No grandfathered counts: every allowed module is listed by exact repository path with its narrow
 * permitted purpose (export/apply round trips or explicit retired-file refusal only).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const RETIRED_WORKSPACE_CONFIG_RE = /(?:workspace|data-sources)\.jsonc/giu;

/**
 * Explicit, minimal allowed production modules that may name `workspace.jsonc` or
 * `data-sources.jsonc`. Only export/apply round trips and explicit retired-file refusal belong
 * here; live reads, writes, projections, copies, imports, and upgrades are forbidden.
 */
export const ALLOWED_MODULES = Object.freeze({
  'apps/nanocore/src/config/runtime-config-file-ops.ts':
    'Explicit retired-file refusal of workspaces/*/workspace.jsonc and workspaces/*/data-sources.jsonc in parseConfigFileId.',
});

/** Returns true when a repository-relative path is a production source file subject to this check. */
export function isProductionSourcePath(relPath) {
  return (
    /^(?:apps|packages)\//.test(relPath) &&
    relPath.includes('/src/') &&
    /\.[cm]?[jt]sx?$/.test(relPath) &&
    !/\.(?:test|spec)\.[^.]+$/.test(relPath) &&
    !relPath.includes('/test-support/') &&
    !relPath.includes('/__fixtures__/') &&
    !relPath.includes('/e2e/') &&
    !relPath.includes('/generated/')
  );
}

/** Finds every retired Workspace config filename match in one production file. */
export function findRetiredWorkspaceConfigMatches(relPath, text) {
  const matches = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    for (const match of line.matchAll(RETIRED_WORKSPACE_CONFIG_RE)) {
      matches.push({
        path: relPath,
        line: index + 1,
        name: match[0],
      });
    }
  }
  return matches;
}

/** Validates one production file against the explicit allowed-module list. */
export function checkWorkspaceConfigFileText(relPath, text, allowedModules = ALLOWED_MODULES) {
  if (!isProductionSourcePath(relPath)) return [];
  const matches = findRetiredWorkspaceConfigMatches(relPath, text);
  if (matches.length === 0) return [];
  const reason = allowedModules[relPath];
  if (typeof reason === 'string' && reason.trim().length > 0) return [];
  return matches.map(
    (entry) =>
      `${entry.path}:${entry.line}: retired Workspace config filename "${entry.name}" is forbidden in production outside ALLOWED_MODULES (use SQLite standing configuration owner)`
  );
}

/** Checks every tracked production file in `repoRoot` and verifies `allowedModules` stays minimal. */
export function checkWorkspaceConfigFiles(repoRoot, allowedModules = ALLOWED_MODULES) {
  const failures = [];
  const allowedEntries = Object.entries(allowedModules);
  for (const [relPath, reason] of allowedEntries) {
    if (typeof reason !== 'string' || reason.trim().length === 0) {
      failures.push(`${relPath}: ALLOWED_MODULES entry requires a non-empty reason`);
    }
    if (!isProductionSourcePath(relPath)) {
      failures.push(`${relPath}: ALLOWED_MODULES entry is not a production source path`);
    }
  }

  const paths = execFileSync('git', ['ls-files', '-z', 'apps', 'packages'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
    .split('\0')
    .filter((relPath) => relPath.length > 0 && isProductionSourcePath(relPath));

  const matchedAllowed = new Set();
  for (const relPath of paths) {
    const absPath = resolve(repoRoot, relPath);
    if (!existsSync(absPath)) continue;
    const text = readFileSync(absPath, 'utf8');
    const matches = findRetiredWorkspaceConfigMatches(relPath, text);
    if (matches.length === 0) continue;
    const reason = allowedModules[relPath];
    if (typeof reason === 'string' && reason.trim().length > 0) {
      matchedAllowed.add(relPath);
      continue;
    }
    for (const entry of matches) {
      failures.push(
        `${entry.path}:${entry.line}: retired Workspace config filename "${entry.name}" is forbidden in production outside ALLOWED_MODULES (use SQLite standing configuration owner)`
      );
    }
  }

  for (const [relPath] of allowedEntries) {
    if (!existsSync(resolve(repoRoot, relPath))) {
      failures.push(`${relPath}: ALLOWED_MODULES entry no longer exists; remove it`);
    } else if (!matchedAllowed.has(relPath)) {
      failures.push(
        `${relPath}: ALLOWED_MODULES entry no longer references retired filenames; remove it`
      );
    }
  }

  return {
    failures,
    allowedCount: matchedAllowed.size,
    checkedFiles: paths.length,
  };
}

function main() {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const result = checkWorkspaceConfigFiles(repoRoot);
  if (result.failures.length > 0) {
    console.error(result.failures.join('\n'));
    process.exitCode = 1;
  } else {
    console.log(
      `Workspace config single-owner check: PASS (${result.checkedFiles} production files checked, ${result.allowedCount} allowed module)`
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
