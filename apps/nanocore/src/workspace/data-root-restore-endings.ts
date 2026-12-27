import { lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  type CatalogTargetKey,
  checkWorkspacePolicyDocument,
  isUnavailableWorkspaceOperation,
  OpenKitConfigSchema,
  parseWorkspacePolicyDocument,
  type ResourceCatalogDocument,
  WORKSPACE_RESOURCE_POLICY_FEATURE,
  WorkspaceConfigSchema,
} from '@openkit/config-schema';
import type { ResourceCatalogOwner } from '@openkit/config-schema/action-declaration';
import { compareCodeUnits, type PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { readCanonicalTextFileAsync, readLayoutDirectory } from '@openkit/storage';
import { applyEdits, modify, type ParseError, parse as parseJsonc } from 'jsonc-parser';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import {
  type RestoreBetterAuthSnapshot,
  readBetterAuthSnapshotForRestoreInTx,
  reconcileBetterAuthOnRestoreInTx,
} from '../auth/better-auth-native.js';
import {
  type RestoreAccessTokenSnapshot,
  readAccessTokenSnapshotForRestoreInTx,
  reconcileAccessTokensOnRestoreInTx,
} from '../auth/identity-tx.js';
import {
  type RestoreWorkspaceMembershipSnapshot,
  readWorkspaceMembershipForRestoreInTx,
  reconcileWorkspaceMembershipOnRestoreInTx,
} from '../auth/membership-copy.js';
import {
  type CatalogTargetRef,
  catalogTargetKey,
  computeCatalogTargetDigest,
  prepareCatalogDigestView,
  resourceCatalogDocumentPath,
} from '../catalog/resource-catalog.js';
import {
  disableCatalogToolsOnRestore,
  inspectConfirmedEnabledSupplyDigestsInTx,
} from '../catalog/supply-copy.js';
import {
  type RestoreChannelBindingsSnapshot,
  readChannelBindingsForRestoreInTx,
  reconcileChannelsOnRestoreInTx,
} from '../channels/discord-storage.js';
import { BootConfigError } from '../config/mode.js';
import {
  type RestoreNanoHostCredentialsSnapshot,
  readNanoHostCredentialsForRestoreInTx,
  reconcileNanoHostCredentialsOnRestoreInTx,
} from '../hosts/nanohost-transport-storage-ops.js';
import { isPolicyRestriction } from '../policy/default-policy.js';
import {
  inspectServerPolicyAdmissionsInTx,
  type RestoreServerPolicyAdmissionsSnapshot,
  reconcileServerPolicyAdmissionsOnRestoreInTx,
} from '../policy/policy-storage.js';
import {
  checkPolicyDocument,
  UnavailablePolicyFeature,
  validatePolicyDocument,
} from '../policy/statements.js';
import { pauseRestoredAutomations } from '../runtime/automation-storage-ops.js';
import { settleRestoredSchedulerClaimsInTx } from '../runtime/execution-turn-storage-ops.js';
import { writeFileAtomic } from '../storage/atomic-file-write.js';
import type { StorageReadTx } from '../storage/control-store.js';
import {
  coreDbPath,
  readDataRootLayoutMarker,
  resolveDataRootPath,
  serverStoragePath,
  workspaceGenerationPath,
  workspaceLiveDir,
} from '../storage/fs-layout.js';
import { runObjectFactWrite } from '../storage/lifecycle-commit-p03.js';
import {
  restoreFileStat,
  SPLIT_STORAGE_JOURNALS,
  withPrivateReadOnlyDatabase,
  withStagedDatabaseWrite,
} from '../storage/migrate.js';
import { DATA_ROOT_BACKUP_MANIFEST_FILE } from './data-root-backup.js';
import { checkRestoreVersion, RestoreSourceUnreadableError } from './data-root-restore-record.js';
import { settleRestoredWork } from './workspace-drain.js';

const REPLACED_ROOT_NAME_RE = /^(.+)\.replaced-(\d{8}T\d{6}Z-[0-9a-f]{8})$/;
const RESTORE_PREVIOUS_SUFFIX = '.restore-previous';
const JSONC_FORMATTING = { formattingOptions: { insertSpaces: true, tabSize: 2 } } as const;

/** Parsed kept-root filename structure used for lexical replacement ordering. */
interface ParsedKeptRoot {
  readonly path: string;
  readonly realPath: string;
  readonly dir: string;
  readonly baseName: string;
  readonly kind: 'replaced' | 'restore-previous';
  readonly stamp: string | null;
}

/** Resolved source deployment against which the staged backup is reconciled. */
export interface ResolvedReplacesSource {
  readonly mode: 'target' | 'named' | 'none';
  readonly replacedPath: string | null;
  readonly lockDistinctPath: string | null;
  readonly notices: readonly string[];
}

/** One tool or connector binding switched off by whole-deployment restore (`A-FLT-71`). */
export interface DisabledSupplyTarget {
  readonly scope: 'server' | 'workspace';
  readonly workspaceId: string | null;
  readonly workspaceName: string | null;
  readonly targetKind: 'mcp' | 'connector';
  readonly targetId: string;
}

/** Counts of access endings and reconciliations recorded by whole-deployment restore. */
export interface RestoreReconciliationCounts {
  readonly endedSessions: number;
  readonly endedVerificationCodes: number;
  readonly reconciledUserAccounts: number;
  readonly disabledUsers: number;
  readonly disabledUsersMissingInReplaced: number;
  readonly endedAccessTokens: number;
  readonly narrowedAccessTokens: number;
  readonly endedHostEnrolments: number;
  readonly endedHostTokens: number;
  readonly endedChannelBindings: number;
  readonly endedChannelChallenges: number;
  readonly endedChannelDisclosures: number;
  readonly updatedWorkspaceOwners: number;
  readonly removedWorkspaceMembers: number;
  readonly revokedWorkspaceInvitations: number;
  readonly serverPolicyApplied: boolean;
  readonly updatedWorkspacePolicies: number;
  readonly restrictedDeletedWorkspacePolicies: number;
  readonly settledRestoredTurns: number;
  readonly settledSchedulerAttempts: number;
  readonly cancelledSchedulerAdmissions: number;
  readonly pausedAutomations: number;
  readonly disabledSupplyTargets: number;
}

/** Operator-visible reconciliation report returned alongside the restore result. */
export interface RestoreReconciliationReport {
  readonly replacesMode: 'target' | 'named' | 'none';
  readonly replacesPath: string | null;
  readonly auditEventId: string;
  readonly operatorAcceptedBackupAccess: boolean;
  readonly acceptedBackupAccessOwners: readonly string[];
  readonly disabledUsersMissingInReplaced: readonly string[];
  readonly disabledSupplyTargets: readonly DisabledSupplyTarget[];
  readonly counts: RestoreReconciliationCounts;
  readonly notices: readonly string[];
}

interface WorkspaceRegistryRestoreRow {
  readonly workspace_id: string;
  readonly owner_user_id: string;
  readonly status: string;
  readonly lifecycle_state: string;
  readonly active_db_generation: number | null;
  readonly revision: number;
}

interface ReplacedCoreInspection {
  readonly betterAuth: RestoreBetterAuthSnapshot;
  readonly accessTokens: RestoreAccessTokenSnapshot;
  readonly channelBindings: RestoreChannelBindingsSnapshot;
  readonly workspaceRegistry: ReadonlyMap<string, WorkspaceRegistryRestoreRow>;
  readonly serverPolicyAdmissions: RestoreServerPolicyAdmissionsSnapshot;
  readonly hasRecordedNanoHostOwner: boolean;
  readonly confirmedServerSupplyDigests: ReadonlyMap<CatalogTargetKey, string> | null;
}

interface ValidatedServerPolicy {
  readonly rawMediation: unknown;
  readonly hasActiveStatements: boolean;
  readonly admissions: RestoreServerPolicyAdmissionsSnapshot;
}

interface ValidatedWorkspacePolicy {
  readonly rawMediation: unknown;
  readonly hasStatements: boolean;
}

/** Parses `<base>.replaced-<YYYYMMDDTHHMMSSZ>-<8hex>` or `<base>.restore-previous`. */
function parseKeptRootName(fullPath: string): ParsedKeptRoot | null {
  const resolved = resolve(fullPath);
  const name = basename(resolved);
  const dir = dirname(resolved);
  const realPath = realpathSync(resolved);
  if (name.endsWith(RESTORE_PREVIOUS_SUFFIX) && name.length > RESTORE_PREVIOUS_SUFFIX.length) {
    return {
      path: resolved,
      realPath,
      dir,
      baseName: name.slice(0, -RESTORE_PREVIOUS_SUFFIX.length),
      kind: 'restore-previous',
      stamp: null,
    };
  }
  const match = REPLACED_ROOT_NAME_RE.exec(name);
  if (match) {
    return {
      path: resolved,
      realPath,
      dir,
      baseName: match[1]!,
      kind: 'replaced',
      stamp: match[2]!,
    };
  }
  return null;
}

// These tables carry the access records read for each owner. An SQL failure
// cannot establish that a table is missing.
function requireRestoreTables(tx: StorageReadTx, names: readonly string[]) {
  const tables = new Set(
    tx
      .all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .map((row) => row.name)
  );
  for (const name of names) {
    if (!tables.has(name))
      throw new RestoreSourceUnreadableError(`required table ${name} is missing`);
  }
}

function inspectionMessage(site: string, cause: unknown): string {
  const code =
    cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
      ? `${cause.code} `
      : '';
  const message = cause instanceof Error ? cause.message : String(cause);
  return `Restore failed inspecting ${site}: ${code}${message}`;
}

/** A missing or unrecognized layout does not identify a deployment. An inspection failure stops discovery. */
function readDeploymentIdIfReadable(root: string): string | null {
  try {
    if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return null;
    const marker = lstatSync(join(root, 'server', 'layout.json'), { throwIfNoEntry: false });
    if (!marker?.isFile()) return null;
    return readDataRootLayoutMarker(root).deploymentId;
  } catch (cause) {
    if (cause instanceof BootConfigError && cause.code === 'data_root_layout_unsupported')
      return null;
    throw new Error(inspectionMessage('deployment layout', cause), { cause: cause });
  }
}

/** Returns true when `candidate` is strictly later in kept-root order than `named`. */
function isKeptRootStrictlyLater(candidate: ParsedKeptRoot, named: ParsedKeptRoot): boolean {
  if (candidate.realPath === named.realPath) return false;
  if (candidate.kind === 'restore-previous' && named.kind === 'replaced') {
    return candidate.dir === named.dir && candidate.baseName === named.baseName;
  }
  if (candidate.kind === 'replaced' && named.kind === 'replaced') {
    return compareCodeUnits(candidate.stamp!, named.stamp!) > 0;
  }
  return false;
}

/** Compares two kept roots for choosing the latest one to name in a refusal message. */
function compareKeptRootsDesc(left: ParsedKeptRoot, right: ParsedKeptRoot): number {
  if (isKeptRootStrictlyLater(left, right)) return -1;
  if (isKeptRootStrictlyLater(right, left)) return 1;
  if (left.kind === 'restore-previous' && right.kind !== 'restore-previous') return -1;
  if (right.kind === 'restore-previous' && left.kind !== 'restore-previous') return 1;
  if (left.stamp && right.stamp) {
    const byStamp = compareCodeUnits(right.stamp, left.stamp);
    if (byStamp !== 0) return byStamp;
  }
  return compareCodeUnits(left.path, right.path);
}

/** Finds all kept roots (`.replaced-*` or `.restore-previous`) of `deploymentId` inside `directory`. */
function listKeptRootsOfDeployment(directory: string, deploymentId: string): ParsedKeptRoot[] {
  const results: ParsedKeptRoot[] = [];
  for (const entry of readLayoutDirectory(directory)) {
    if (!entry.isDirectory()) continue;
    const candidatePath = join(directory, entry.name);
    const parsed = parseKeptRootName(candidatePath);
    if (!parsed) continue;
    if (readDeploymentIdIfReadable(candidatePath) !== deploymentId) continue;
    results.push(parsed);
  }
  return results;
}

/** Finds any sibling kept Data Root (not a backup) of `deploymentId` in `directory` (for `--replaces none`). */
function findAnySiblingOfDeployment(
  directory: string,
  deploymentId: string,
  excludeRealPaths: ReadonlySet<string>
): string | null {
  const entries = readLayoutDirectory(directory)
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort(compareCodeUnits);
  for (const name of entries) {
    const candidatePath = join(directory, name);
    const realCandidate = realpathSync(candidatePath);
    if (excludeRealPaths.has(realCandidate)) continue;
    if (lstatSync(join(candidatePath, DATA_ROOT_BACKUP_MANIFEST_FILE), { throwIfNoEntry: false }))
      continue;
    if (readDeploymentIdIfReadable(candidatePath) === deploymentId) {
      return resolve(candidatePath);
    }
  }
  return null;
}

/**
 * Resolves and validates `--replaces` against the target Data Root, backup deployment ID, and any
 * sibling kept roots in both the target directory and the named root's directory.
 */
export function resolveReplacesSource(input: {
  readonly backupRoot: string;
  readonly dataRoot: string;
  readonly stagingRoot: string;
  readonly replaceExistingTarget: boolean;
  readonly sourceDeploymentId: string;
  readonly replaces?: string | undefined;
}): ResolvedReplacesSource {
  const resolvedTarget = resolve(input.dataRoot);
  const targetParent = dirname(resolvedTarget);
  const targetDeploymentId = input.replaceExistingTarget
    ? readDeploymentIdIfReadable(resolvedTarget)
    : null;
  const targetMatchesDeployment =
    input.replaceExistingTarget && targetDeploymentId === input.sourceDeploymentId;

  if (input.replaces === undefined) {
    if (targetMatchesDeployment) {
      return {
        mode: 'target',
        replacedPath: resolvedTarget,
        lockDistinctPath: null,
        notices: [],
      };
    }
    const reason = !input.replaceExistingTarget
      ? 'the target Data Root is missing or empty'
      : targetDeploymentId === null
        ? 'the target Data Root has no readable deployment layout'
        : `the target Data Root belongs to another deployment (${targetDeploymentId}, backup is ${input.sourceDeploymentId})`;
    throw new Error(
      `Cannot identify the replaced deployment because ${reason}. Pass --replaces <data-root> naming the replaced Data Root of deployment ${input.sourceDeploymentId}, or --replaces none when no replaced Data Root exists.`
    );
  }

  if (input.replaces === 'none') {
    if (targetMatchesDeployment) {
      throw new Error(
        `Refusing --replaces none because the target Data Root at ${resolvedTarget} already holds deployment ${input.sourceDeploymentId}. Omit --replaces to compare against the target.`
      );
    }
    const exclude = new Set<string>();
    for (const p of [resolvedTarget, resolve(input.stagingRoot), resolve(input.backupRoot)]) {
      exclude.add(p);
      if (lstatSync(p, { throwIfNoEntry: false })) exclude.add(realpathSync(p));
    }
    const sibling = findAnySiblingOfDeployment(targetParent, input.sourceDeploymentId, exclude);
    if (sibling) {
      throw new Error(
        `Refusing --replaces none because a kept Data Root of deployment ${input.sourceDeploymentId} exists beside the target at ${sibling}. Pass --replaces ${sibling} instead.`
      );
    }
    return {
      mode: 'none',
      replacedPath: null,
      lockDistinctPath: null,
      notices: [],
    };
  }

  const namedResolved = resolve(input.replaces);
  const namedStat = lstatSync(namedResolved, { throwIfNoEntry: false });
  if (!namedStat || namedStat.isSymbolicLink() || !namedStat.isDirectory()) {
    throw new Error(
      `Refusing --replaces ${namedResolved}: the path does not exist or is not a directory.`
    );
  }
  const namedDeploymentId = readDeploymentIdIfReadable(namedResolved);
  if (namedDeploymentId === null) {
    throw new Error(
      `Refusing --replaces ${namedResolved}: no readable deployment layout was found there.`
    );
  }
  if (namedDeploymentId !== input.sourceDeploymentId) {
    throw new Error(
      `Refusing --replaces ${namedResolved}: deployment ID ${namedDeploymentId} does not match backup deployment ${input.sourceDeploymentId}.`
    );
  }

  let sameAsTarget = namedResolved === resolvedTarget;
  if (!sameAsTarget && lstatSync(resolvedTarget, { throwIfNoEntry: false })) {
    sameAsTarget = realpathSync(namedResolved) === realpathSync(resolvedTarget);
  }
  if (sameAsTarget) {
    return {
      mode: 'target',
      replacedPath: resolvedTarget,
      lockDistinctPath: null,
      notices: [],
    };
  }

  const namedParsed = parseKeptRootName(namedResolved);
  const notices: string[] = [];
  if (namedParsed) {
    const scanDirs = new Set([targetParent, namedParsed.dir]);
    const allKept = new Map<string, ParsedKeptRoot>();
    for (const dir of scanDirs) {
      for (const kept of listKeptRootsOfDeployment(dir, input.sourceDeploymentId)) {
        allKept.set(kept.realPath, kept);
      }
    }
    const laterKept = [...allKept.values()]
      .filter((candidate) => isKeptRootStrictlyLater(candidate, namedParsed))
      .sort(compareKeptRootsDesc);
    if (laterKept.length > 0) {
      const latest = laterKept[0]!;
      throw new Error(
        `Refusing older kept Data Root ${namedResolved}: a later kept Data Root of deployment ${input.sourceDeploymentId} exists at ${latest.path}. Pass --replaces ${latest.path} instead.`
      );
    }

    // Repaired kept root beside an existing present Data Root: accept with an explicit warning notice.
    const oldPath = join(namedParsed.dir, namedParsed.baseName);
    const presentPaths = new Set<string>();
    if (readDeploymentIdIfReadable(oldPath) === input.sourceDeploymentId) {
      presentPaths.add(resolve(oldPath));
    }
    if (targetMatchesDeployment) {
      presentPaths.add(resolvedTarget);
    }
    for (const presentPath of [...presentPaths].sort(compareCodeUnits)) {
      notices.push(
        `The present Data Root at ${presentPath} is later than the named kept root ${namedResolved} and its endings are not carried. To keep both, take a backup of the kept root and restore it over the present deployment.`
      );
    }
  }

  return {
    mode: 'named',
    replacedPath: namedResolved,
    lockDistinctPath: namedResolved,
    notices,
  };
}

/** Parses strict JSONC text without tolerating syntax errors. */
function parseStrictJsonc(text: string): unknown {
  const errors: ParseError[] = [];
  const parsed = parseJsonc(text, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  }) as unknown;
  if (errors.length > 0 || parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RestoreSourceUnreadableError('configuration file is not valid JSONC');
  }
  return parsed;
}

function checkDocumentVersion(subject: string, document: unknown) {
  if (document && typeof document === 'object' && 'schemaVersion' in document)
    checkRestoreVersion(subject, document.schemaVersion);
}

async function readReplacedConfig(path: string, subject: string) {
  const stat = await restoreFileStat(path);
  if (!stat) throw new RestoreSourceUnreadableError(`${subject}: file is missing`);
  if (!stat.isFile()) throw new RestoreSourceUnreadableError(`${subject}: expected a regular file`);
  const raw = parseStrictJsonc(await readCanonicalTextFileAsync(path));
  checkDocumentVersion(subject, raw);
  return raw;
}

function checkReplacedConfig(
  subject: string,
  raw: unknown,
  schema: typeof OpenKitConfigSchema | typeof WorkspaceConfigSchema
) {
  // A required feature can change the meaning of the rest of the document.
  // Check each name independently, even when a sibling is malformed.
  const features = (raw as { requiredFeatures?: unknown }).requiredFeatures;
  if (Array.isArray(features)) {
    const unavailable = features.filter(
      (name) =>
        typeof name === 'string' &&
        name.length > 0 &&
        !schema.shape.requiredFeatures.safeParse([name]).success
    );
    if (unavailable.length)
      throw new Error(
        `Required features unavailable in this release: ${JSON.stringify(unavailable)}`
      );
  }
  const result = schema.safeParse(raw);
  if (result.success) return;
  if (result.error.issues.every(isUnavailableWorkspaceOperation))
    throw new Error('Workspace Policy operation is unavailable in this release.');
  throw new RestoreSourceUnreadableError(`${subject}: invalid configuration or policy schema`);
}

/** Reads and validates the replaced Server Policy together with its Core admission records. */
async function inspectReplacedServerPolicy(
  replacedPath: string,
  admissions: RestoreServerPolicyAdmissionsSnapshot
): Promise<ValidatedServerPolicy> {
  const configPath = resolveDataRootPath(replacedPath, 'config', 'server.jsonc');
  const raw = await readReplacedConfig(configPath, 'config/server.jsonc');
  const rawMediation = (raw as { policy?: { mediation?: unknown } }).policy?.mediation;
  checkDocumentVersion('Server Policy', rawMediation);
  checkReplacedConfig('config/server.jsonc', raw, OpenKitConfigSchema);
  if (rawMediation === undefined) {
    if (admissions.policyWriteEffect === 'unknown') {
      throw new RestoreSourceUnreadableError('last Server Policy write outcome is unknown');
    }
    return { rawMediation: undefined, hasActiveStatements: false, admissions };
  }
  const document = checkPolicyDocument(rawMediation);
  if (document instanceof UnavailablePolicyFeature) throw document;
  if (document instanceof Error)
    throw new RestoreSourceUnreadableError('Server Policy is invalid', { cause: document });
  const hasActiveStatements = document.statements.some(
    (statement) => statement.state !== 'inactive'
  );
  if (hasActiveStatements) {
    const digest = policyDigest(document);
    if (!admissions.admittedRevisions.has(digest)) {
      throw new RestoreSourceUnreadableError(
        'Server Policy revision has no admitted policy.write decision'
      );
    }
  } else if (admissions.policyWriteEffect === 'unknown') {
    throw new RestoreSourceUnreadableError('last Server Policy write outcome is unknown');
  }
  return { rawMediation, hasActiveStatements, admissions };
}

/** Reads and validates one replaced Workspace's Policy from `config/workspace.jsonc`. */
async function inspectReplacedWorkspacePolicy(
  replacedPath: string,
  workspaceId: string
): Promise<ValidatedWorkspacePolicy> {
  const configPath = resolveDataRootPath(
    replacedPath,
    'workspaces',
    workspaceId,
    'config',
    'workspace.jsonc'
  );
  const raw = await readReplacedConfig(
    configPath,
    `Workspace ${workspaceId} config/workspace.jsonc`
  );
  const rawMediation = (raw as { workspace?: { policy?: { mediation?: unknown } } }).workspace
    ?.policy?.mediation;
  checkDocumentVersion('Workspace Policy', rawMediation);
  checkReplacedConfig(`Workspace ${workspaceId} config`, raw, WorkspaceConfigSchema);
  if (rawMediation === undefined) {
    return { rawMediation: undefined, hasStatements: false };
  }
  const document = checkWorkspacePolicyDocument(workspaceId, rawMediation);
  if (document instanceof Error)
    throw new RestoreSourceUnreadableError(`Workspace ${workspaceId} Policy is invalid`, {
      cause: document,
    });
  return { rawMediation, hasStatements: document.statements.length > 0 };
}

/** Splices only `policy.mediation` into `stagingRoot/config/server.jsonc` and validates the result. */
async function applyServerPolicyToStagedConfig(
  stagingRoot: string,
  rawMediation: unknown
): Promise<boolean> {
  const configPath = resolveDataRootPath(stagingRoot, 'config', 'server.jsonc');
  const beforeText = await readCanonicalTextFileAsync(configPath);
  const beforeParsed = parseStrictJsonc(beforeText) as {
    readonly policy?: { readonly mediation?: unknown };
  };
  if (rawMediation === undefined && beforeParsed.policy?.mediation === undefined) {
    return false;
  }
  const edits = modify(beforeText, ['policy', 'mediation'], rawMediation, JSONC_FORMATTING);
  const afterText = applyEdits(beforeText, edits);
  const afterParsed = parseStrictJsonc(afterText) as {
    readonly policy?: { readonly mediation?: unknown };
  };
  OpenKitConfigSchema.parse(afterParsed);
  if (afterParsed.policy?.mediation !== undefined) {
    validatePolicyDocument(afterParsed.policy.mediation);
  }
  if (afterText !== beforeText) {
    writeFileAtomic(configPath, afterText);
    return true;
  }
  return beforeParsed.policy?.mediation !== undefined || rawMediation !== undefined;
}

/** Splices only `workspace.policy.mediation` (and required feature when needed) into staged `workspace.jsonc`. */
async function applyWorkspacePolicyToStagedConfig(
  stagingRoot: string,
  workspaceId: string,
  policy: ValidatedWorkspacePolicy
): Promise<boolean> {
  const configPath = resolveDataRootPath(
    stagingRoot,
    'workspaces',
    workspaceId,
    'config',
    'workspace.jsonc'
  );
  const beforeText = await readCanonicalTextFileAsync(configPath);
  const beforeParsed = WorkspaceConfigSchema.parse(parseStrictJsonc(beforeText));
  if (policy.rawMediation === undefined && beforeParsed.workspace.policy?.mediation === undefined) {
    return false;
  }
  let afterText = applyEdits(
    beforeText,
    modify(beforeText, ['workspace', 'policy', 'mediation'], policy.rawMediation, JSONC_FORMATTING)
  );
  if (policy.hasStatements) {
    const requiredFeatures = [
      ...new Set([...(beforeParsed.requiredFeatures ?? []), WORKSPACE_RESOURCE_POLICY_FEATURE]),
    ];
    afterText = applyEdits(
      afterText,
      modify(afterText, ['requiredFeatures'], requiredFeatures, JSONC_FORMATTING)
    );
  }
  const afterParsed = WorkspaceConfigSchema.parse(parseStrictJsonc(afterText));
  if (afterParsed.workspace.policy?.mediation !== undefined) {
    parseWorkspacePolicyDocument(workspaceId, afterParsed.workspace.policy.mediation);
  }
  if (afterText === beforeText) return false;
  writeFileAtomic(configPath, afterText);
  return true;
}

/** Reads the Workspace's display name from the staged backup config, if readable. */
async function readStagedWorkspaceName(
  stagingRoot: string,
  workspaceId: string
): Promise<string | null> {
  try {
    const configPath = resolveDataRootPath(
      stagingRoot,
      'workspaces',
      workspaceId,
      'config',
      'workspace.jsonc'
    );
    const parsed = WorkspaceConfigSchema.parse(
      parseStrictJsonc(await readCanonicalTextFileAsync(configPath))
    );
    return parsed.workspace.name;
  } catch {
    return null;
  }
}

/** Drops active `allow` permissions and preserves restrictions for a Workspace deleted after backup. */
async function restrictDeletedWorkspacePolicyInStagedConfig(
  stagingRoot: string,
  workspaceId: string
): Promise<boolean> {
  const configPath = resolveDataRootPath(
    stagingRoot,
    'workspaces',
    workspaceId,
    'config',
    'workspace.jsonc'
  );
  const beforeText = await readCanonicalTextFileAsync(configPath);
  const beforeParsed = WorkspaceConfigSchema.parse(parseStrictJsonc(beforeText));
  const currentMediation = beforeParsed.workspace.policy?.mediation;
  if (!currentMediation || currentMediation.statements.length === 0) return false;
  const filteredStatements = currentMediation.statements.filter(
    (statement) => statement.state === 'inactive' || isPolicyRestriction(statement)
  );
  if (filteredStatements.length === currentMediation.statements.length) return false;
  const filteredDocument: PolicyDocumentV1 = parseWorkspacePolicyDocument(workspaceId, {
    ...currentMediation,
    statements: filteredStatements,
  });
  const afterText = applyEdits(
    beforeText,
    modify(beforeText, ['workspace', 'policy', 'mediation'], filteredDocument, JSONC_FORMATTING)
  );
  WorkspaceConfigSchema.parse(parseStrictJsonc(afterText));
  writeFileAtomic(configPath, afterText);
  return true;
}

function passwordBackupNotice(backupCreatedAt: string): string {
  return `Core database endings were not compared: passwords are those of ${backupCreatedAt}; whoever changed theirs after it signs in with the old password and changes it again. For a password that leaked, keep the server closed to others, run openkit-operator admin recover-access to restore an active server-admin Token for an administrator, start Core, sign in as that administrator, and disable the affected person with user.disable. Nobody can enable a disabled person again.`;
}

/** Keeps an enabled supply target on only when it is enabled and identical in the replaced catalog. */
function keepSupplyTargetWhenUnchanged(
  confirmedDigests: ReadonlyMap<CatalogTargetKey, string> | null,
  owner: ResourceCatalogOwner
): (target: CatalogTargetRef, currentCatalog: ResourceCatalogDocument) => boolean {
  if (!confirmedDigests || confirmedDigests.size === 0) return () => false;
  let cachedCatalog: ResourceCatalogDocument | undefined;
  let cachedView: ReturnType<typeof prepareCatalogDigestView> | undefined;
  return (target, currentCatalog) => {
    const replacedDigest = confirmedDigests.get(catalogTargetKey(target));
    if (!replacedDigest) return false;
    if (cachedCatalog !== currentCatalog || !cachedView) {
      cachedCatalog = currentCatalog;
      cachedView = prepareCatalogDigestView(currentCatalog);
    }
    return computeCatalogTargetDigest(currentCatalog, owner, target, cachedView) === replacedDigest;
  };
}

function credentialsTemporaryWarning(backupCreatedAt: string): string {
  return `Vault values, credentials and their permissions are those of the backup from ${backupCreatedAt}, including any withdrawn or replaced after that backup, and have to be checked; withdraw or rotate any affected secret before resuming use. Emergency credential stops requested after that backup are not known to the restored Core, so Sandboxes from that time have to be checked and removed on the Host.`;
}

/**
 * Reconciles a verified private restore staging tree against the replaced deployment before
 * publication. Reads only from private copies of the replaced deployment, writes only to
 * `stagingRoot`, and leaves the target untouched on any refusal.
 */
export async function reconcileStagedRestoreEndings(input: {
  readonly stagingRoot: string;
  readonly replacesSource: ResolvedReplacesSource;
  readonly backupId: string;
  readonly backupCreatedAt: string;
  readonly allowBackupAccessFor?: readonly string[] | undefined;
  readonly now?: Date | undefined;
}): Promise<RestoreReconciliationReport> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const acceptedOwnersSet = new Set(
    (input.allowBackupAccessFor ?? []).map((owner) => owner.trim()).filter(Boolean)
  );

  // Keep private read-only DB inspection copies inside stagingRoot so an interrupted restore leaves
  // nothing beside dataRoot and the next restore removes them together with stagingRoot.
  const scratchParentDir = join(resolve(input.stagingRoot), '.openkit-restore-ro');
  mkdirSync(scratchParentDir, { recursive: true, mode: 0o700 });

  try {
    // Inspect staged Core to learn which non-deleted Workspaces exist in the backup.
    const stagedWorkspaces = await withPrivateReadOnlyDatabase(
      coreDbPath(input.stagingRoot),
      (tx) =>
        tx.all<WorkspaceRegistryRestoreRow>(
          `SELECT workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, revision
           FROM workspace_registry
           WHERE status <> 'deleted' AND lifecycle_state <> 'deleted'
           ORDER BY workspace_id`
        ),
      scratchParentDir
    );
    const stagedNanoHostPath = serverStoragePath(input.stagingRoot, 'nanohost');
    const stagedHasNanoHost = await restoreFileStat(stagedNanoHostPath);

    const unreadableOwners = new Map<string, string>();
    let replacedCore: ReplacedCoreInspection | null = null;
    let replacedNanoHost: RestoreNanoHostCredentialsSnapshot | null = null;
    let presentServerPolicy: ValidatedServerPolicy | null = null;
    const workspaceMemberships = new Map<string, RestoreWorkspaceMembershipSnapshot>();
    const workspaceSupplyDigests = new Map<string, ReadonlyMap<CatalogTargetKey, string> | null>();
    const workspacePolicies = new Map<string, ValidatedWorkspacePolicy>();
    const deletedWorkspaces = new Set<string>();

    if (input.replacesSource.mode !== 'none' && input.replacesSource.replacedPath) {
      const replacedPath = input.replacesSource.replacedPath;

      // 1. Core database owner
      try {
        replacedCore = await withPrivateReadOnlyDatabase(
          coreDbPath(replacedPath),
          (tx) => {
            requireRestoreTables(tx, [
              'users',
              'account',
              'openkit_access_tokens',
              'server_settings',
              'channel_account_bindings',
              'workspace_registry',
              'permission_decisions',
              'audit_events',
            ]);
            const betterAuth = readBetterAuthSnapshotForRestoreInTx(tx);
            const accessTokens = readAccessTokenSnapshotForRestoreInTx(tx, now, 'replaced');
            const channelBindings = readChannelBindingsForRestoreInTx(tx);
            const registryRows = tx.all<WorkspaceRegistryRestoreRow>(
              `SELECT workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, revision
             FROM workspace_registry`
            );
            const serverPolicyAdmissions = inspectServerPolicyAdmissionsInTx(tx);
            const hasRecordedNanoHostOwner = Boolean(
              tx.get('SELECT 1 FROM server_settings WHERE key = ?', 'storage.server-owner:nanohost')
            );
            const confirmedServerSupplyDigests = inspectConfirmedEnabledSupplyDigestsInTx(
              tx,
              resourceCatalogDocumentPath(replacedPath, { kind: 'server' }),
              { kind: 'server' }
            );
            return {
              betterAuth,
              accessTokens,
              channelBindings,
              workspaceRegistry: new Map(registryRows.map((row) => [row.workspace_id, row])),
              serverPolicyAdmissions,
              hasRecordedNanoHostOwner,
              confirmedServerSupplyDigests,
            };
          },
          scratchParentDir,
          'core'
        );
      } catch (error) {
        if (!(error instanceof RestoreSourceUnreadableError))
          throw new Error(inspectionMessage('replaced Core database', error), { cause: error });
        unreadableOwners.set(
          'core',
          `Core database (users, passwords, Tokens, channel pairings, Workspace ownership) could not be read (${error.reason}); backup time is ${input.backupCreatedAt}.`
        );
        unreadableOwners.set(
          'server-policy',
          `Server Policy cannot be verified because the replaced Core database could not be read (${error.reason}); restrictions made after ${input.backupCreatedAt} would be lost.`
        );
      }

      // 2. NanoHost database owner (when the backup has a NanoHost store)
      if (stagedHasNanoHost) {
        const replacedNanoHostPath = serverStoragePath(replacedPath, 'nanohost');
        try {
          if (await restoreFileStat(replacedNanoHostPath)) {
            replacedNanoHost = await withPrivateReadOnlyDatabase(
              replacedNanoHostPath,
              (tx) => {
                requireRestoreTables(tx, [
                  'nanohost_integration_identities',
                  'nanohost_transport_tokens',
                ]);
                return readNanoHostCredentialsForRestoreInTx(tx, now);
              },
              scratchParentDir,
              SPLIT_STORAGE_JOURNALS.nanohost
            );
          } else if (replacedCore && !replacedCore.hasRecordedNanoHostOwner) {
            // Replaced deployment never enrolled a Host: empty snapshot ends all staged Host credentials.
            replacedNanoHost = { identities: [], tokens: [], usableTokenIds: new Set() };
          } else {
            unreadableOwners.set(
              'nanohost',
              `NanoHost database is missing in the replaced deployment; backup time is ${input.backupCreatedAt}.`
            );
          }
        } catch (error) {
          if (!(error instanceof RestoreSourceUnreadableError))
            throw new Error(inspectionMessage('replaced NanoHost database', error), {
              cause: error,
            });
          unreadableOwners.set(
            'nanohost',
            `NanoHost database (Host enrolments and transport Tokens) could not be read (${error.reason}); backup time is ${input.backupCreatedAt}.`
          );
        }
      }

      // 3. Server Policy owner (file + Core admission together)
      if (replacedCore) {
        try {
          presentServerPolicy = await inspectReplacedServerPolicy(
            replacedPath,
            replacedCore.serverPolicyAdmissions
          );
        } catch (error) {
          if (!(error instanceof RestoreSourceUnreadableError))
            throw new Error(inspectionMessage('Server Policy', error), { cause: error });
          unreadableOwners.set(
            'server-policy',
            `Server Policy (config/server.jsonc and its admitted write) could not be read or verified (${error.reason}); restrictions made after ${input.backupCreatedAt} would be lost.`
          );
        }
      }

      // 4. Per-Workspace DB and Policy owners
      for (const stagedWs of stagedWorkspaces) {
        const wsId = stagedWs.workspace_id;
        const replacedWsRow = replacedCore?.workspaceRegistry.get(wsId);
        const isDeletedInReplaced =
          replacedCore !== null &&
          (!replacedWsRow ||
            replacedWsRow.status === 'deleted' ||
            replacedWsRow.lifecycle_state === 'deleted');

        if (isDeletedInReplaced) {
          deletedWorkspaces.add(wsId);
          continue;
        }

        // Workspace Policy (file) can be checked even if Core DB is unreadable.
        try {
          const wsPolicy = await inspectReplacedWorkspacePolicy(replacedPath, wsId);
          workspacePolicies.set(wsId, wsPolicy);
        } catch (error) {
          if (!(error instanceof RestoreSourceUnreadableError))
            throw new Error(inspectionMessage(`Workspace ${wsId} Policy`, error), { cause: error });
          unreadableOwners.set(
            `workspace-policy:${wsId}`,
            `Workspace Policy for ${wsId} (config/workspace.jsonc) could not be read (${error.reason}); restrictions made after ${input.backupCreatedAt} would be lost.`
          );
        }

        // Workspace DB (memberships & invitations) needs active_db_generation from Core.
        if (!replacedCore || !replacedWsRow || replacedWsRow.active_db_generation === null) {
          const reason = !replacedCore
            ? 'replaced Core database could not be read'
            : 'active database generation is missing in replaced Core';
          unreadableOwners.set(
            `workspace:${wsId}`,
            `Workspace ${wsId} database (memberships and invitations) could not be read (${reason}); backup time is ${input.backupCreatedAt}.`
          );
        } else {
          const replacedWsDbPath = workspaceGenerationPath(
            workspaceLiveDir(replacedPath, wsId),
            wsId,
            replacedWsRow.active_db_generation
          );
          try {
            const inspectedWs = await withPrivateReadOnlyDatabase(
              replacedWsDbPath,
              (tx) => {
                requireRestoreTables(tx, ['workspace_members', 'workspace_invitations']);
                return {
                  membership: readWorkspaceMembershipForRestoreInTx(tx, wsId),
                  confirmedSupplyDigests: inspectConfirmedEnabledSupplyDigestsInTx(
                    tx,
                    resourceCatalogDocumentPath(replacedPath, {
                      kind: 'workspace',
                      workspaceId: wsId,
                    }),
                    { kind: 'workspace', workspaceId: wsId }
                  ),
                };
              },
              scratchParentDir,
              'workspace'
            );
            workspaceMemberships.set(wsId, inspectedWs.membership);
            workspaceSupplyDigests.set(wsId, inspectedWs.confirmedSupplyDigests);
          } catch (error) {
            if (!(error instanceof RestoreSourceUnreadableError))
              throw new Error(inspectionMessage(`Workspace ${wsId} database`, error), {
                cause: error,
              });
            unreadableOwners.set(
              `workspace:${wsId}`,
              `Workspace ${wsId} database (memberships and invitations) could not be read (${error.reason}); backup time is ${input.backupCreatedAt}.`
            );
          }
        }
      }

      // Refuse unless the operator explicitly accepted every unreadable owner.
      const unaccepted = [...unreadableOwners.keys()]
        .filter((owner) => !acceptedOwnersSet.has(owner))
        .sort(compareCodeUnits);
      if (unaccepted.length > 0) {
        const details = unaccepted
          .map((owner) => `- ${owner}: ${unreadableOwners.get(owner)}`)
          .join('\n');
        const allSorted = [...unreadableOwners.keys()].sort(compareCodeUnits).join(',');
        throw new Error(
          `Cannot compare access endings for ${unaccepted.length} unreadable owner(s) (backup from ${input.backupCreatedAt}):\n${details}\nTo proceed using backup access for the unreadable owner(s) (sessions and open verification codes end, and only access Tokens proved usable in both Core databases may survive), re-run with --allow-backup-access-for ${allSorted}.`
        );
      }
    }

    // Workspace channel defaults and Worker image release settings are reconciled once those
    // configuration keys exist in the active schema.

    const notices: string[] = [...input.replacesSource.notices];
    const acceptedBackupAccessOwners = [...unreadableOwners.keys()].sort(compareCodeUnits);
    const operatorAcceptedBackupAccess =
      input.replacesSource.mode === 'none' || acceptedBackupAccessOwners.length > 0;

    if (!replacedCore) {
      notices.push(
        `Users disabled and Workspace members removed after ${input.backupCreatedAt} have access again because the replaced Core database was not compared.`
      );
      notices.push(passwordBackupNotice(input.backupCreatedAt));
    }
    if (!presentServerPolicy) {
      notices.push(
        `Server Policy could not be compared: restrictions made for the server after ${input.backupCreatedAt} are lost.`
      );
    }

    // Compute required post-backup Workspace owners so users FK stays satisfied when updating owner_user_id.
    const requiredOwnerUserIds: string[] = [];
    if (replacedCore) {
      for (const stagedWs of stagedWorkspaces) {
        const replacedWsRow = replacedCore.workspaceRegistry.get(stagedWs.workspace_id);
        if (replacedWsRow && replacedWsRow.owner_user_id !== stagedWs.owner_user_id) {
          requiredOwnerUserIds.push(replacedWsRow.owner_user_id);
        }
      }
    }

    // 1. Reconcile staged Core database (Better Auth, Workspace owners, Access Tokens, Channels, Policy admissions, Scheduler claims, Server Supply).
    const restoreSystemActor = {
      kind: 'system' as const,
      id: 'openkit-restore',
      responsibleUserId: null,
    };
    const disabledSupplyTargets: DisabledSupplyTarget[] = [];
    let updatedWorkspaceOwners = 0;
    const coreOutcome = withStagedDatabaseWrite(coreDbPath(input.stagingRoot), 'core', (tx) => {
      const betterAuthResult = reconcileBetterAuthOnRestoreInTx(
        tx,
        replacedCore?.betterAuth ?? null,
        requiredOwnerUserIds,
        now
      );

      if (replacedCore) {
        for (const stagedWs of stagedWorkspaces) {
          if (stagedWs.status === 'retired' || stagedWs.lifecycle_state === 'deleted') continue;
          const replacedWsRow = replacedCore.workspaceRegistry.get(stagedWs.workspace_id);
          if (!replacedWsRow || replacedWsRow.owner_user_id === stagedWs.owner_user_id) continue;
          runObjectFactWrite(tx, {
            kind: 'fact',
            object: 'Workspace',
            ownerModule: 'Workspace',
            subjectKey: { workspaceId: stagedWs.workspace_id },
            expectedVersion: stagedWs.revision,
            originalKey: `backup.restore.owner:${input.backupId}:${stagedWs.workspace_id}`,
            requestId: null,
            committedAt: nowIso,
            decide: () => ({
              authorized: true,
              patch: { ownerUserId: replacedWsRow.owner_user_id, updatedAt: nowIso },
            }),
          });
          updatedWorkspaceOwners += 1;
        }
      }

      const tokenResult = reconcileAccessTokensOnRestoreInTx(
        tx,
        replacedCore?.accessTokens ?? null,
        now
      );
      const channelResult = reconcileChannelsOnRestoreInTx(
        tx,
        replacedCore?.channelBindings ?? null,
        now
      );

      if (presentServerPolicy) {
        reconcileServerPolicyAdmissionsOnRestoreInTx(tx, presentServerPolicy.admissions);
      }

      const schedulerResult = settleRestoredSchedulerClaimsInTx(tx, now);
      const disabledServerTargets = disableCatalogToolsOnRestore({
        tx,
        catalogPath: resourceCatalogDocumentPath(input.stagingRoot, { kind: 'server' }),
        owner: { kind: 'server' },
        now: nowIso,
        actor: restoreSystemActor,
        requestId: `backup-restore:${input.backupId}:server`,
        keepTarget: keepSupplyTargetWhenUnchanged(
          replacedCore?.confirmedServerSupplyDigests ?? null,
          { kind: 'server' }
        ),
        actionPrefix: 'backup.restore.supply-deactivate',
      });

      const activeUsers = tx.all<{ readonly id: string }>(
        "SELECT id FROM users WHERE status = 'active'"
      );
      return {
        betterAuthResult,
        tokenResult,
        channelResult,
        schedulerResult,
        disabledServerTargets,
        activeUserIds: new Set(activeUsers.map((row) => row.id)),
      };
    });

    if (coreOutcome.disabledServerTargets.length > 0) {
      for (const target of coreOutcome.disabledServerTargets) {
        if (target.targetKind !== 'mcp' && target.targetKind !== 'connector') continue;
        disabledSupplyTargets.push({
          scope: 'server',
          workspaceId: null,
          workspaceName: null,
          targetKind: target.targetKind,
          targetId: target.targetId,
        });
      }
      const names = coreOutcome.disabledServerTargets
        .map((target) => `${target.targetKind}:${target.targetId}`)
        .join(', ');
      notices.push(
        `Switched off server tools/connectors that were changed, disabled, or could not be compared (enable again as needed): ${names}.`
      );
    }

    if (coreOutcome.betterAuthResult.disabledUsersMissingInReplaced.length > 0) {
      notices.push(
        `Disabled Users absent from the replaced deployment (no operation can enable a disabled User again): ${coreOutcome.betterAuthResult.disabledUsersMissingInReplaced.join(', ')}.`
      );
    }

    // 2. Reconcile staged Server Policy config file (policy.mediation only).
    const serverPolicyApplied = presentServerPolicy
      ? await applyServerPolicyToStagedConfig(input.stagingRoot, presentServerPolicy.rawMediation)
      : false;

    // 3. Reconcile staged NanoHost database (enrolments and transport tokens).
    const nanoHostResult = stagedHasNanoHost
      ? withStagedDatabaseWrite(stagedNanoHostPath, 'nanohost', (tx) =>
          reconcileNanoHostCredentialsOnRestoreInTx(tx, replacedNanoHost, now)
        )
      : { endedHostEnrolments: 0, endedHostTokens: 0 };

    // 4. Reconcile each non-deleted staged Workspace (memberships, invitations, waiting work, schedules, tools/connectors, Policy).
    let removedWorkspaceMembers = 0;
    let revokedWorkspaceInvitations = 0;
    let updatedWorkspacePolicies = 0;
    let restrictedDeletedWorkspacePolicies = 0;
    let settledRestoredTurns = 0;
    let pausedAutomations = 0;

    for (const stagedWs of stagedWorkspaces) {
      const wsId = stagedWs.workspace_id;
      const isDeleted = deletedWorkspaces.has(wsId);
      const replacedWsRow = replacedCore?.workspaceRegistry.get(wsId);
      const presentOwnerUserId = replacedWsRow?.owner_user_id ?? stagedWs.owner_user_id;
      const wsName = await readStagedWorkspaceName(input.stagingRoot, wsId);
      const wsLabel = wsName ? `Workspace "${wsName}" (${wsId})` : `Workspace ${wsId}`;
      const stagedWsRoot = workspaceLiveDir(input.stagingRoot, wsId);

      if (stagedWs.active_db_generation !== null) {
        const stagedWsDbPath = workspaceGenerationPath(
          stagedWsRoot,
          wsId,
          stagedWs.active_db_generation
        );
        if (await restoreFileStat(stagedWsDbPath)) {
          const wsResult = withStagedDatabaseWrite(stagedWsDbPath, 'workspace', (tx) => {
            const paused = pauseRestoredAutomations(tx, nowIso);
            const disabledWsTargets = disableCatalogToolsOnRestore({
              tx,
              catalogPath: resourceCatalogDocumentPath(input.stagingRoot, {
                kind: 'workspace',
                workspaceId: wsId,
              }),
              owner: { kind: 'workspace', workspaceId: wsId },
              now: nowIso,
              actor: restoreSystemActor,
              requestId: `backup-restore:${input.backupId}:${wsId}`,
              keepTarget: keepSupplyTargetWhenUnchanged(
                isDeleted ? null : (workspaceSupplyDigests.get(wsId) ?? null),
                { kind: 'workspace', workspaceId: wsId }
              ),
              actionPrefix: 'backup.restore.supply-deactivate',
            });
            if (isDeleted) {
              return {
                paused,
                disabledWsTargets,
                ...reconcileWorkspaceMembershipOnRestoreInTx(tx, {
                  mode: 'deleted',
                  workspaceId: wsId,
                  presentOwnerUserId,
                  activeUserIds: coreOutcome.activeUserIds,
                  now,
                }),
              };
            }
            const membership = workspaceMemberships.get(wsId);
            if (membership && replacedCore) {
              return {
                paused,
                disabledWsTargets,
                ...reconcileWorkspaceMembershipOnRestoreInTx(tx, {
                  mode: 'compare',
                  workspaceId: wsId,
                  replaced: membership,
                  presentOwnerUserId,
                  activeUserIds: coreOutcome.activeUserIds,
                  now,
                }),
              };
            }
            return {
              paused,
              disabledWsTargets,
              ...reconcileWorkspaceMembershipOnRestoreInTx(tx, {
                mode: 'unreadable-backup-accepted',
                workspaceId: wsId,
                presentOwnerUserId: replacedCore ? presentOwnerUserId : null,
                activeUserIds: replacedCore ? coreOutcome.activeUserIds : null,
                now,
              }),
            };
          });
          removedWorkspaceMembers += wsResult.removedWorkspaceMembers;
          revokedWorkspaceInvitations += wsResult.revokedWorkspaceInvitations;
          pausedAutomations += wsResult.paused;
          if (wsResult.disabledWsTargets.length > 0) {
            for (const target of wsResult.disabledWsTargets) {
              if (target.targetKind !== 'mcp' && target.targetKind !== 'connector') continue;
              disabledSupplyTargets.push({
                scope: 'workspace',
                workspaceId: wsId,
                workspaceName: wsName,
                targetKind: target.targetKind,
                targetId: target.targetId,
              });
            }
            const names = wsResult.disabledWsTargets
              .map((target) => `${target.targetKind}:${target.targetId}`)
              .join(', ');
            notices.push(
              `Switched off tools/connectors in ${wsLabel} that were changed, disabled, or could not be compared (enable again as needed): ${names}.`
            );
          }

          // Settle captured open/queued Turns, Items, Gates, Agents, Goals, and Tasks in their own
          // History-owned transaction so restored snapshots never re-launch old work (A-STO-32).
          const settledIds = withStagedDatabaseWrite(stagedWsDbPath, 'workspace', (tx) =>
            settleRestoredWork(
              {
                tx,
                owner: { kind: 'workspace', workspaceId: wsId },
                contentRoot: join(stagedWsRoot, 'evidence', 'backend'),
                now: nowIso,
                requestId: null,
              },
              wsId,
              restoreSystemActor
            )
          );
          settledRestoredTurns += settledIds.length;
        }
      }

      if (!isDeleted && replacedCore && !workspaceMemberships.has(wsId)) {
        notices.push(
          `Workspace members removed from ${wsLabel} after ${input.backupCreatedAt} have access again because the replaced Workspace database was not compared.`
        );
      }

      if (isDeleted) {
        if (await restrictDeletedWorkspacePolicyInStagedConfig(input.stagingRoot, wsId)) {
          restrictedDeletedWorkspacePolicies += 1;
        }
      } else {
        const wsPolicy = workspacePolicies.get(wsId);
        if (wsPolicy) {
          if (await applyWorkspacePolicyToStagedConfig(input.stagingRoot, wsId, wsPolicy)) {
            updatedWorkspacePolicies += 1;
          }
        } else {
          notices.push(
            `Workspace Policy for ${wsLabel} could not be compared: restrictions made for ${wsLabel} after ${input.backupCreatedAt} are lost.`
          );
        }
      }
    }

    notices.push(credentialsTemporaryWarning(input.backupCreatedAt));

    const counts: RestoreReconciliationCounts = {
      endedSessions: coreOutcome.betterAuthResult.endedSessions,
      endedVerificationCodes: coreOutcome.betterAuthResult.endedVerificationCodes,
      reconciledUserAccounts: coreOutcome.betterAuthResult.reconciledUserAccounts,
      disabledUsers: coreOutcome.betterAuthResult.disabledUsers.length,
      disabledUsersMissingInReplaced:
        coreOutcome.betterAuthResult.disabledUsersMissingInReplaced.length,
      endedAccessTokens: coreOutcome.tokenResult.endedAccessTokens,
      narrowedAccessTokens: coreOutcome.tokenResult.narrowedAccessTokens,
      endedHostEnrolments: nanoHostResult.endedHostEnrolments,
      endedHostTokens: nanoHostResult.endedHostTokens,
      endedChannelBindings: coreOutcome.channelResult.endedChannelBindings,
      endedChannelChallenges: coreOutcome.channelResult.endedChannelChallenges,
      endedChannelDisclosures: coreOutcome.channelResult.endedChannelDisclosures,
      updatedWorkspaceOwners,
      removedWorkspaceMembers,
      revokedWorkspaceInvitations,
      serverPolicyApplied,
      updatedWorkspacePolicies,
      restrictedDeletedWorkspacePolicies,
      settledRestoredTurns,
      settledSchedulerAttempts: coreOutcome.schedulerResult.settledSchedulerAttempts,
      cancelledSchedulerAdmissions: coreOutcome.schedulerResult.cancelledSchedulerAdmissions,
      pausedAutomations,
      disabledSupplyTargets: disabledSupplyTargets.length,
    };

    // 5. Record one Audit event in the restored Core database with backup ID, counts, and operator statement.
    const auditEventId = withStagedDatabaseWrite(coreDbPath(input.stagingRoot), 'core', (tx) => {
      const event = prepareAuditEvent({
        workspaceId: null,
        action: 'backup.restore',
        actor: { id: 'openkit-restore', kind: 'system', responsibleUserId: null },
        category: 'system',
        occurredAt: now,
        now,
        outcome: 'succeeded',
        resource: `backup:${input.backupId}`,
        severity: operatorAcceptedBackupAccess ? 'warning' : 'info',
        summary: JSON.stringify({
          backupId: input.backupId,
          backupCreatedAt: input.backupCreatedAt,
          replacesMode: input.replacesSource.mode,
          operatorAcceptedBackupAccess,
          acceptedBackupAccessOwners,
          counts,
        }),
      });
      appendAuditEvent(tx, event);
      return event.id;
    });

    return {
      replacesMode: input.replacesSource.mode,
      replacesPath: input.replacesSource.replacedPath,
      auditEventId,
      operatorAcceptedBackupAccess,
      acceptedBackupAccessOwners,
      disabledUsersMissingInReplaced: coreOutcome.betterAuthResult.disabledUsersMissingInReplaced,
      disabledSupplyTargets,
      counts,
      notices,
    };
  } finally {
    rmSync(scratchParentDir, { recursive: true, force: true });
  }
}
