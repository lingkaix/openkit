#!/usr/bin/env node
/**
 * Blocks retired configuration filenames (`workspace.jsonc`, `data-sources.jsonc`, `server.jsonc`,
 * and `user.jsonc`) in production sources outside explicit, minimal allowed-module lists
 * (ENG-POLICY-ONE-TRUTH-1228, docs/decisions/20261229-workspace_config_single_owner.md,
 * rc9-live-config-owners-1229).
 *
 * No grandfathered counts: every allowed module is listed by exact repository path with its narrow
 * permitted purpose (earlier-release marker refusal, shipped template input, export/apply round
 * trips, UI copy, or Sprint-11-deferred dormant loader/offline teardown only).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const RETIRED_WORKSPACE_CONFIG_RE = /(?:workspace|data-sources)\.jsonc/giu;
const RETIRED_SERVER_USER_CONFIG_RE = /(?:^|[^A-Za-z0-9_-])((?:server|user)\.jsonc)/giu;

/**
 * Deleted submit-time generation substitution symbols forbidden in production sources
 * (SUP-LIVE-CONFIG-READ-GENERATION-1229, review-live-config-20bd2626-1229-item1.md).
 * Callers must pass the caller's reviewed generation to the ordered writer rather than
 * substituting a freshly read submit-time generation.
 */
export const DELETED_SUBMIT_GENERATION_SYMBOLS = Object.freeze([
  'S2CandidateTarget',
  'currentPrepared.s2Target.targetGeneration',
  'targetGeneration: s2.targetGeneration',
]);

/**
 * Explicit, minimal allowed production modules that may name `workspace.jsonc` or
 * `data-sources.jsonc`. Only export/apply round trips and explicit retired-file refusal belong
 * here; live reads, writes, projections, copies, imports, and upgrades are forbidden.
 */
export const ALLOWED_MODULES = Object.freeze({
  'apps/nanocore/src/config/runtime-config-file-ops.ts':
    'Explicit retired-file refusal of workspaces/*/workspace.jsonc and workspaces/*/data-sources.jsonc in parseConfigFileId.',
});

/**
 * Explicit, minimal allowed production modules that may name `server.jsonc` or `user.jsonc`
 * (rc9-live-config-owners-1229). Live Server and User config/Knowledge reads and writes must use
 * their SQLite standing owners; only earlier-release marker detection, shipped template inputs,
 * UI/error copy, and Sprint-11-deferred dormant loader/offline modules may appear here.
 */
export const ALLOWED_SERVER_USER_CONFIG_MODULES = Object.freeze({
  'apps/nanocore/src/config/boot-config.ts':
    'Earlier-release config/server.jsonc marker detection and unconverted/mixed root refusal.',
  'apps/nanocore/src/config/fresh-core-defaults.ts':
    'Shipped config/templates/server.jsonc input for initial SQLite standing defaults.',
  'apps/nanocore/src/storage/boot-preparation.ts':
    'Earlier-release config/server.jsonc marker refusal documentation.',
  'apps/nanocore/src/storage/storage-refusals.ts':
    'Explicit unconverted mixed-root refusal message naming config/server.jsonc.',
  'apps/nanocore/src/config/openkit-config.ts':
    'Sprint-11-deferred legacy server.jsonc loader helper.',
  'apps/nanocore/src/config/runtime-config-file-ops.ts':
    'Sprint-11-deferred retired file-ops module guarded closed on S2 SQLite roots.',
  'apps/nanocore/src/config/runtime-config-files.ts':
    'Sprint-11-deferred retired RuntimeConfigFileService guarded closed on S2 SQLite roots.',
  'apps/nanocore/src/config/runtime-config-operation-implementations.ts':
    'Sprint-11-deferred retired runtime.validate diagnostic guarded closed on S2 SQLite roots.',
  'apps/nanocore/src/config/runtime-config.ts':
    'Sprint-11-deferred dormant sync loader and earlier-release boot refusal.',
  'apps/nanocore/src/policy/policy-revision-kind.ts':
    'Sprint-11-deferred offline Policy file-mode helper (no shipped RC9 caller).',
  'apps/nanocore/src/conversation/targets.ts':
    'User-facing guidance text only (no file I/O; Sprint-11 copy cleanup).',
  'apps/web/src/screens/workspace/FirstRunScreen.tsx':
    'Web UI first-run help copy only (no file I/O; Sprint-11 copy cleanup).',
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

/** Finds any deleted submit-time generation substitution symbol in one production file. */
export function findDeletedSubmitGenerationMatches(relPath, text) {
  const matches = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    for (const symbol of DELETED_SUBMIT_GENERATION_SYMBOLS) {
      if (line.includes(symbol)) {
        matches.push({
          path: relPath,
          line: index + 1,
          symbol,
        });
      }
    }
  }
  return matches;
}

/** Checks one in-memory production file for deleted submit-time generation substitution symbols. */
export function checkDeletedSubmitGenerationText(relPath, text) {
  if (!isProductionSourcePath(relPath)) return [];
  return findDeletedSubmitGenerationMatches(relPath, text).map(
    (entry) =>
      `${entry.path}:${entry.line}: deleted submit-time generation substitution symbol "${entry.symbol}" is forbidden (SUP-LIVE-CONFIG-READ-GENERATION-1229; pass the caller's reviewed targetGeneration to the ordered writer)`
  );
}

/** Finds every retired Server or User config filename match in one production file. */
export function findRetiredServerUserConfigMatches(relPath, text) {
  const matches = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    for (const match of line.matchAll(RETIRED_SERVER_USER_CONFIG_RE)) {
      matches.push({
        path: relPath,
        line: index + 1,
        name: match[1] ?? match[0],
      });
    }
  }
  return matches;
}

/** Validates one production file against the explicit Workspace allowed-module list. */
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

/** Validates one production file against the explicit Server/User allowed-module list. */
export function checkServerUserConfigFileText(
  relPath,
  text,
  allowedModules = ALLOWED_SERVER_USER_CONFIG_MODULES
) {
  if (!isProductionSourcePath(relPath)) return [];
  const matches = findRetiredServerUserConfigMatches(relPath, text);
  if (matches.length === 0) return [];
  const reason = allowedModules[relPath];
  if (typeof reason === 'string' && reason.trim().length > 0) return [];
  return matches.map(
    (entry) =>
      `${entry.path}:${entry.line}: retired Server/User config filename "${entry.name}" is forbidden in production outside ALLOWED_SERVER_USER_CONFIG_MODULES (use SQLite standing configuration owner)`
  );
}

function validateAllowlistEntries(allowedModules, label, failures) {
  for (const [relPath, reason] of Object.entries(allowedModules)) {
    if (typeof reason !== 'string' || reason.trim().length === 0) {
      failures.push(`${relPath}: ${label} entry requires a non-empty reason`);
    }
    if (!isProductionSourcePath(relPath)) {
      failures.push(`${relPath}: ${label} entry is not a production source path`);
    }
  }
}

function validateAllowlistNotStale(repoRoot, allowedModules, matchedSet, label, failures) {
  for (const [relPath] of Object.entries(allowedModules)) {
    if (!existsSync(resolve(repoRoot, relPath))) {
      failures.push(`${relPath}: ${label} entry no longer exists; remove it`);
    } else if (!matchedSet.has(relPath)) {
      failures.push(`${relPath}: ${label} entry no longer references retired filenames; remove it`);
    }
  }
}

/** Checks every tracked production file in `repoRoot` and verifies both allowlists stay minimal. */
export function checkWorkspaceConfigFiles(
  repoRoot,
  allowedModules = ALLOWED_MODULES,
  allowedServerUserModules = ALLOWED_SERVER_USER_CONFIG_MODULES
) {
  const failures = [];
  validateAllowlistEntries(allowedModules, 'ALLOWED_MODULES', failures);
  validateAllowlistEntries(
    allowedServerUserModules,
    'ALLOWED_SERVER_USER_CONFIG_MODULES',
    failures
  );

  const paths = execFileSync('git', ['ls-files', '-z', 'apps', 'packages'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
    .split('\0')
    .filter((relPath) => relPath.length > 0 && isProductionSourcePath(relPath));

  const matchedAllowed = new Set();
  const matchedServerUserAllowed = new Set();
  for (const relPath of paths) {
    const absPath = resolve(repoRoot, relPath);
    if (!existsSync(absPath)) continue;
    const text = readFileSync(absPath, 'utf8');

    const wsMatches = findRetiredWorkspaceConfigMatches(relPath, text);
    if (wsMatches.length > 0) {
      const reason = allowedModules[relPath];
      if (typeof reason === 'string' && reason.trim().length > 0) {
        matchedAllowed.add(relPath);
      } else {
        for (const entry of wsMatches) {
          failures.push(
            `${entry.path}:${entry.line}: retired Workspace config filename "${entry.name}" is forbidden in production outside ALLOWED_MODULES (use SQLite standing configuration owner)`
          );
        }
      }
    }

    const suMatches = findRetiredServerUserConfigMatches(relPath, text);
    if (suMatches.length > 0) {
      const reason = allowedServerUserModules[relPath];
      if (typeof reason === 'string' && reason.trim().length > 0) {
        matchedServerUserAllowed.add(relPath);
      } else {
        for (const entry of suMatches) {
          failures.push(
            `${entry.path}:${entry.line}: retired Server/User config filename "${entry.name}" is forbidden in production outside ALLOWED_SERVER_USER_CONFIG_MODULES (use SQLite standing configuration owner)`
          );
        }
      }
    }

    for (const entry of findDeletedSubmitGenerationMatches(relPath, text)) {
      failures.push(
        `${entry.path}:${entry.line}: deleted submit-time generation substitution symbol "${entry.symbol}" is forbidden (SUP-LIVE-CONFIG-READ-GENERATION-1229; pass the caller's reviewed targetGeneration to the ordered writer)`
      );
    }
  }

  validateAllowlistNotStale(repoRoot, allowedModules, matchedAllowed, 'ALLOWED_MODULES', failures);
  validateAllowlistNotStale(
    repoRoot,
    allowedServerUserModules,
    matchedServerUserAllowed,
    'ALLOWED_SERVER_USER_CONFIG_MODULES',
    failures
  );

  return {
    failures,
    allowedCount: matchedAllowed.size,
    allowedServerUserCount: matchedServerUserAllowed.size,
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
      `Config file single-owner check: PASS (${result.checkedFiles} production files checked, ${result.allowedCount} workspace + ${result.allowedServerUserCount} server/user allowed modules)`
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
