#!/usr/bin/env node
/**
 * Blocks retired configuration readers and publication paths. Earlier-release marker detection, shipped
 * template input and refusal messages may name server.jsonc.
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

const RETIRED_CONFIG_MODULE =
  /^apps\/nanocore\/src\/config\/(?:runtime-config-files|runtime-config-file-ops|config-service|config-view-cache)\.ts$/u;
const RETIRED_CONFIG_SYMBOL =
  /\b(?:runtime\.(?:file-list|file-read|file-create|file-update|file-delete|reload|validate)|RuntimeConfigFileService|S2ConfigService|readConfigTreeSync|fileWorkerReadConfigTree|loadRuntimeConfig|loadRuntimeConfigFromTree|prepareReloadCandidate|bindNanoHostTransportFence|nanoHostTransportFenced|nanoHostRestartRequired|openKitConfigPath|modelPresetsConfigPath|loadProviderProfiles|loadModelCatalog|parseOpenKitConfigWithDiagnosticsFromText|providerCredentialHandoverRequired|providerCredentialBinding|agentSummary|redactSourcePath|(?:read|require)ProviderSubscriptionAccountRecordFromDisk|parseProviderSubscriptionAccountRecord|applyTextConfigChangeInTx|removeProviderProfileInCoreTx|removeProviderProfileAtomic|ConfigReadSetPayloadSchema|ConfigReadSetDependencyPayloadSchema|checkReviewedPolicy|retainedCurrentWorkerEnvConfigSchema|retainedLegacyWorkerEnvConfigSchema|retainedWorkerEnvConfigSchema|isLegacyWorkerEnvConfigShape|RetainedLegacyWorkerEnvironmentConfigurationSchema|isLegacyWorkerEnvironmentConfiguration|GatewayConfigSchema|GatewayLogicalModelSchema|addLogicalRouteGraphIssues|ModelPresetsConfigSchema)\b/u;
const RETIRED_CONFIG_RPC =
  /['"`](?:config-list|config-read|config-read-tree|config-save|config-delete)['"`]/u;

const retiredBundleBases = /\bexpectedRevisions\b/u;
const retiredPublicationChecks = new Map([
  ['apps/nanocore/src/config/configuration-candidate.ts', /\bProviderModelMetadataSchema\b/u],
  ['apps/nanocore/src/config/config-bundle.ts', retiredBundleBases],
  ['apps/nanocore/src/catalog/supply-storage.ts', /\bhasConfigurationAuthority:\s*true\b/u],
  ['apps/nanocore/src/generative-kernel/light-app-operations.ts', /\bauthorizeSupply\b/u],
  [
    'apps/nanocore/src/config/agent-native-environment.ts',
    /\bactorRef: \{ kind: 'user', id: actor\.userId \}/u,
  ],
  ['apps/nanocore/src/config/runtime-config.ts', /\bcompiledServerPolicy\b/u],
  ['apps/nanocore/src/config/config-operation-implementations.ts', retiredBundleBases],
  ['apps/nanocore/src/config/config-storage-operations.ts', retiredBundleBases],
  ['packages/app-api-schemas/src/config-operations.ts', retiredBundleBases],
  [
    'apps/nanocore/src/workspace/repository-supply.ts',
    /expectedTargetGeneration: current\.targetGeneration\b/u,
  ],
  [
    'apps/nanocore/src/catalog/supply-catalog-sql.ts',
    /current\.revisionCount !== input\.expectedRevision\b/u,
  ],
  ['apps/nanocore/src/llm/provider-subscription-sql.ts', /expectedRevisionId: currentHeadId\b/u],
  [
    'apps/web/src/screens/settings/outside-systems-model.ts',
    /state\.observedCatalogRevision \+ 1\b/u,
  ],
]);

export const ALLOWED_MODULES = Object.freeze({});

/** Only server.jsonc has exceptions. */
export const ALLOWED_SERVER_USER_CONFIG_MODULES = Object.freeze({
  'apps/nanocore/src/config/boot-config.ts':
    'Earlier-release config/server.jsonc marker detection and unconverted/mixed root refusal.',
  'apps/nanocore/src/config/fresh-core-defaults.ts':
    'Shipped config/templates/server.jsonc input for initial SQLite standing defaults.',
  'apps/nanocore/src/storage/boot-preparation.ts':
    'Earlier-release config/server.jsonc marker refusal documentation.',
  'apps/nanocore/src/storage/storage-refusals.ts':
    'Explicit unconverted mixed-root refusal message naming config/server.jsonc.',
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

const testOpener = 'apps/nanocore/src/test-support/runtime-config.ts';
const configSqlOwner = 'apps/nanocore/src/config/config-spine-sql.ts';
const policySqlOwners = new Set([
  'apps/nanocore/src/policy/policy-head-read.ts',
  'apps/nanocore/src/policy/policy-revision-sql.ts',
]);

/** Reject the retired modules and their public and private entry points. */
export function checkWorkspaceConfigFileText(relPath, text, allowedModules = ALLOWED_MODULES) {
  if (relPath === testOpener) {
    return /\bloadStartupBootAndConfig\s*\(/u.test(text) &&
      /\bcreateRuntimeConfigManager\s*\(/u.test(text)
      ? [`${relPath}: use the manager returned by Boot instead of constructing another one`]
      : [];
  }
  if (!isProductionSourcePath(relPath)) return [];
  if (RETIRED_CONFIG_MODULE.test(relPath)) return [`${relPath}: retired configuration module`];
  const failures = [];
  for (const match of text.matchAll(/\b(?:FROM|JOIN)\s+(config|policy)_(?:heads|revisions)\b/giu)) {
    const config = match[1].toLowerCase() === 'config';
    if (config ? relPath === configSqlOwner : policySqlOwners.has(relPath)) continue;
    const line = text.slice(0, match.index).split('\n').length;
    failures.push(
      `${relPath}:${line}: read "${match[0]}" through its ${config ? 'Config' : 'Policy'} SQL owner`
    );
  }
  const publisher = relPath === 'apps/nanocore/src/config/config-operation-implementations.ts';
  const publication = retiredPublicationChecks.get(relPath);
  const administration =
    /^apps\/nanocore\/src\/(?:administration\/configuration-tools|config\/(?:configuration-candidate|configuration-apply|worker-git-read-repair))\.ts$/u.test(
      relPath
    );
  const worker = relPath.startsWith('apps/nanocore/src/storage/file-worker-');
  const server = relPath === 'apps/nanocore/src/config/openkit-config.ts';
  for (const [index, line] of text.split('\n').entries()) {
    const symbol =
      line.match(RETIRED_CONFIG_SYMBOL) ??
      (publication ? line.match(publication) : null) ??
      (publisher ? line.match(/\bexisting\.config\.workspace\.name\s*===\s*name\b/u) : null) ??
      (administration
        ? line.match(
            /\b(?:AuthoredAgentConfigSchema|getConfigSchemaCatalog|CandidateFileService|catalogFilesAsync|read\.file)\b/u
          )
        : null) ??
      (worker ? line.match(RETIRED_CONFIG_RPC) : null) ??
      (server ? line.match(/\bparseConfigText\b/u) : null);
    if (symbol)
      failures.push(`${relPath}:${index + 1}: retired configuration entry point "${symbol[0]}"`);
  }
  if (!allowedModules[relPath]?.trim()) {
    for (const entry of findRetiredWorkspaceConfigMatches(relPath, text)) {
      failures.push(
        `${entry.path}:${entry.line}: retired Workspace config filename "${entry.name}" is forbidden in production outside ALLOWED_MODULES (use SQLite standing configuration owner)`
      );
    }
  }
  return failures;
}

/** Validates one production file against the explicit Server/User allowed-module list. */
export function checkServerUserConfigFileText(
  relPath,
  text,
  allowedModules = ALLOWED_SERVER_USER_CONFIG_MODULES
) {
  if (!isProductionSourcePath(relPath)) return [];
  const matches = findRetiredServerUserConfigMatches(relPath, text).filter(
    ({ name }) => name !== 'server.jsonc' || !allowedModules[relPath]?.trim()
  );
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
    .filter((relPath) => relPath === testOpener || isProductionSourcePath(relPath));

  const matchedAllowed = new Set();
  const matchedServerUserAllowed = new Set();
  for (const relPath of paths) {
    const absPath = resolve(repoRoot, relPath);
    if (!existsSync(absPath)) continue;
    const text = readFileSync(absPath, 'utf8');

    if (allowedModules[relPath] && findRetiredWorkspaceConfigMatches(relPath, text).length) {
      matchedAllowed.add(relPath);
    }
    if (
      allowedServerUserModules[relPath] &&
      findRetiredServerUserConfigMatches(relPath, text).some(({ name }) => name === 'server.jsonc')
    ) {
      matchedServerUserAllowed.add(relPath);
    }
    failures.push(...checkWorkspaceConfigFileText(relPath, text, allowedModules));
    failures.push(...checkServerUserConfigFileText(relPath, text, allowedServerUserModules));
    failures.push(...checkDeletedSubmitGenerationText(relPath, text));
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
