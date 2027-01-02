#!/usr/bin/env node
/**
 * Upgrade-only Codex App Server schema qualification check (D21 / Sprint 8).
 *
 * Resolves the locked `@openai/codex` binary, verifies its version matches the pinned
 * Worker version, generates JSON schemas into a trap-cleaned temporary directory, and
 * compares all seven consumed facts against `packages/worker-shim/src/adapters/codex-app-server.ts`.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const WORKER_SHIM_ROOT = resolve(SCRIPT_DIR, '..');
const REPO_ROOT = resolve(WORKER_SHIM_ROOT, '../..');

/** Reads one generated schema JSON file from `schemaDir`. */
function readSchemaFile(schemaDir, relativePath) {
  return JSON.parse(readFileSync(join(schemaDir, relativePath), 'utf8'));
}

/** Extracts string enum values (including oneOf branches) from a JSON Schema definition. */
function schemaEnums(schemaDir, relativePath, definition) {
  const entry = readSchemaFile(schemaDir, relativePath).definitions?.[definition];
  return [...(entry?.enum ?? []), ...(entry?.oneOf ?? []).flatMap((item) => item.enum ?? [])];
}

/**
 * Compares generated Codex App Server JSON schemas in `schemaDir` against the seven
 * consumed facts owned by `codex-app-server.ts`. Returns an array of failure messages.
 *
 * @param {string} schemaDir Directory containing generated Codex JSON schemas.
 * @param {{
 *   CODEX_THREAD_ITEM_TYPES: readonly string[],
 *   CODEX_TURN_STATUSES: readonly string[],
 *   CODEX_APPROVAL_POLICY: string,
 *   CODEX_SANDBOX: string,
 *   CODEX_COMMAND_APPROVAL_DECISIONS: readonly string[],
 *   CODEX_ELICITATION_ACTIONS: readonly string[],
 *   CODEX_TURN_START_REQUIRED_FIELDS: readonly string[],
 *   CODEX_TURN_START_ALWAYS_SENT_FIELDS: readonly string[],
 * }} facts Exported constants from `codex-app-server.ts`.
 * @returns {string[]} Non-empty list of contract drift errors when incompatible.
 */
export function verifyGeneratedCodexSchemas(schemaDir, facts) {
  const errors = [];

  const threadItemTypes = (
    readSchemaFile(schemaDir, 'v2/ItemCompletedNotification.json').definitions?.ThreadItem?.oneOf ??
    []
  ).flatMap((item) => item.properties?.type?.enum ?? []);
  const expectedItems = new Set(facts.CODEX_THREAD_ITEM_TYPES);
  const actualItems = new Set(threadItemTypes);
  const missingItems = [...expectedItems].filter((v) => !actualItems.has(v));
  const extraItems = [...actualItems].filter((v) => !expectedItems.has(v));
  if (missingItems.length > 0 || extraItems.length > 0) {
    errors.push(
      `ThreadItem discriminants drifted (missing: [${missingItems.join(', ')}], extra: [${extraItems.join(', ')}]).`
    );
  }

  const turnStatuses = schemaEnums(schemaDir, 'v2/TurnCompletedNotification.json', 'TurnStatus');
  const expectedStatuses = new Set(facts.CODEX_TURN_STATUSES);
  const actualStatuses = new Set(turnStatuses);
  const missingStatuses = [...expectedStatuses].filter((v) => !actualStatuses.has(v));
  const extraStatuses = [...actualStatuses].filter((v) => !expectedStatuses.has(v));
  if (missingStatuses.length > 0 || extraStatuses.length > 0) {
    errors.push(
      `TurnStatus discriminants drifted (missing: [${missingStatuses.join(', ')}], extra: [${extraStatuses.join(', ')}]).`
    );
  }

  const approvalPolicies = schemaEnums(schemaDir, 'v2/ThreadStartParams.json', 'AskForApproval');
  if (!approvalPolicies.includes(facts.CODEX_APPROVAL_POLICY)) {
    errors.push(
      `AskForApproval no longer contains "${facts.CODEX_APPROVAL_POLICY}" (got [${approvalPolicies.join(', ')}]).`
    );
  }

  const sandboxModes = schemaEnums(schemaDir, 'v2/ThreadStartParams.json', 'SandboxMode');
  if (!sandboxModes.includes(facts.CODEX_SANDBOX)) {
    errors.push(
      `SandboxMode no longer contains "${facts.CODEX_SANDBOX}" (got [${sandboxModes.join(', ')}]).`
    );
  }

  const commandDecisions = schemaEnums(
    schemaDir,
    'CommandExecutionRequestApprovalResponse.json',
    'CommandExecutionApprovalDecision'
  );
  for (const decision of facts.CODEX_COMMAND_APPROVAL_DECISIONS) {
    if (!commandDecisions.includes(decision)) {
      errors.push(`CommandExecutionApprovalDecision is missing "${decision}".`);
    }
  }

  const elicitationActions = schemaEnums(
    schemaDir,
    'McpServerElicitationRequestResponse.json',
    'McpServerElicitationAction'
  );
  for (const action of facts.CODEX_ELICITATION_ACTIONS) {
    if (!elicitationActions.includes(action)) {
      errors.push(`McpServerElicitationAction is missing "${action}".`);
    }
  }

  const turnStartRequired = readSchemaFile(schemaDir, 'v2/TurnStartParams.json').required ?? [];
  for (const field of facts.CODEX_TURN_START_REQUIRED_FIELDS) {
    if (!turnStartRequired.includes(field)) {
      errors.push(`v2/TurnStartParams.json no longer requires "${field}".`);
    }
  }
  const alwaysSent = new Set(facts.CODEX_TURN_START_ALWAYS_SENT_FIELDS);
  const unsentRequired = turnStartRequired.filter((field) => !alwaysSent.has(field));
  if (unsentRequired.length > 0) {
    errors.push(
      `v2/TurnStartParams.json requires field(s) that codex.ts does not always send: [${unsentRequired.join(', ')}].`
    );
  }

  return errors;
}

/** Reads the pinned Codex version from `packages/worker-shim/package.json`. */
export function readPinnedCodexVersion(workerShimRoot = WORKER_SHIM_ROOT) {
  const pkg = JSON.parse(readFileSync(join(workerShimRoot, 'package.json'), 'utf8'));
  const version = pkg.devDependencies?.['@openai/codex'];
  if (typeof version !== 'string' || version.trim().length === 0) {
    throw new Error(
      'packages/worker-shim/package.json is missing devDependencies["@openai/codex"].'
    );
  }
  return version.trim();
}

/**
 * Verifies the entire reported version token matches the pinned Codex version exactly
 * (for example `codex-cli 0.180.0` or `0.180.0`, refusing suffixes such as `0.180.0-beta.1`).
 */
export function matchesPinnedCodexVersion(versionOutput, pinnedVersion) {
  const tokens = versionOutput.trim().split(/\s+/u).filter(Boolean);
  if (tokens.length === 1) return tokens[0] === pinnedVersion;
  if (tokens.length === 2 && tokens[0] === 'codex-cli') return tokens[1] === pinnedVersion;
  return false;
}

/**
 * Loads the consumed Codex adapter facts directly from current TypeScript source
 * (`src/adapters/codex-app-server.ts`) so stale or missing `dist/` output cannot hide drift.
 */
export async function loadCodexAdapterFacts(
  workerShimRoot = WORKER_SHIM_ROOT,
  repoRoot = REPO_ROOT
) {
  const esbuild = createRequire(join(repoRoot, 'package.json'))('esbuild');
  const sourcePath = join(workerShimRoot, 'src/adapters/codex-app-server.ts');
  const tempRoot = mkdtempSync(join(tmpdir(), 'openkit-codex-adapter-facts-'));
  try {
    const outfile = join(tempRoot, 'codex-app-server.mjs');
    esbuild.buildSync({
      entryPoints: [sourcePath],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile,
    });
    return await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

/** Runs the full Codex App Server version and schema check against live source facts. */
export async function runCodexAppServerCheck(options = {}) {
  const workerShimRoot = options.workerShimRoot ?? WORKER_SHIM_ROOT;
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const pinnedVersion = readPinnedCodexVersion(workerShimRoot);
  const codexBin = options.codexBin ?? join(workerShimRoot, 'node_modules', '.bin', 'codex');
  const versionOut = execFileSync(codexBin, ['--version'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 15_000,
  }).trim();
  if (!matchesPinnedCodexVersion(versionOut, pinnedVersion)) {
    throw new Error(
      `Locked codex binary version mismatch: expected ${pinnedVersion}, got "${versionOut}".`
    );
  }

  const adapterFacts = await loadCodexAdapterFacts(workerShimRoot, repoRoot);
  const tempRoot = mkdtempSync(join(tmpdir(), 'openkit-codex-schema-check-'));
  try {
    execFileSync(codexBin, ['app-server', 'generate-json-schema', '--out', tempRoot], {
      cwd: repoRoot,
      stdio: 'pipe',
      timeout: 30_000,
    });
    const errors = verifyGeneratedCodexSchemas(tempRoot, adapterFacts);
    if (errors.length > 0) {
      throw new Error(`Codex App Server schema check failed:\n- ${errors.join('\n- ')}`);
    }
    return `Codex App Server schema check PASS (codex ${pinnedVersion}, 7 consumed facts verified).`;
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function main() {
  console.log(await runCodexAppServerCheck());
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
