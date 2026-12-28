import { lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  isUnavailableWorkspaceOperation,
  OpenKitConfigSchema,
  WorkspaceConfigSchema,
} from '@openkit/config-schema';
import { compareCodeUnits } from '@openkit/protocol';
import { readCanonicalTextFileAsync, readLayoutDirectory } from '@openkit/storage';
import { type ParseError, parse as parseJsonc } from 'jsonc-parser';
import { z } from 'zod';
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
  readWorkspaceMembershipForRestoreInTx,
  reconcileWorkspaceMembershipOnRestoreInTx,
} from '../auth/membership-copy.js';
import { restoreGatewayHistoryInTx } from '../capability/gateway-storage.js';
import { resourceCatalogDocumentPath } from '../catalog/resource-catalog.js';
import { disableCatalogToolsOnRestore } from '../catalog/supply-copy.js';
import { deleteAllChannelMessageSourcesInTx } from '../composition/channel-message-sources-sql.js';
import type { RevisionScope } from '../config/index.js';
import { BootConfigError } from '../config/mode.js';
import {
  type RestoreNanoHostCredentialsSnapshot,
  readNanoHostCredentialsForRestoreInTx,
  reconcileNanoHostCredentialsOnRestoreInTx,
} from '../hosts/nanohost-transport-storage-ops.js';
import {
  readPolicyHeadIdInTx,
  readPolicyRevisionInTx,
  WORKSPACE_POLICY_REVISION_TABLES,
} from '../policy/policy-revision-sql.js';
import { copyPermissionDecisionRowInTx } from '../policy/policy-storage.js';
import { readPermissionDecisionRowV1 } from '../policy/retained-records-v1.js';
import { checkPolicyDocument, UnavailablePolicyFeature } from '../policy/statements.js';
import { restorePolicyHistoryInTx } from '../policy/work-policy-grants.js';
import { pauseRestoredAutomations } from '../runtime/automation-storage-ops.js';
import { settleRestoredSchedulerClaimsInTx } from '../runtime/execution-turn-storage-ops.js';
import type { StorageReadTx } from '../storage/control-store.js';
import {
  coreDbPath,
  readDataRootLayoutMarker,
  resolveDataRootPath,
  serverStoragePath,
  userDbPath,
  workspaceGenerationPath,
  workspaceLiveDir,
} from '../storage/fs-layout.js';
import { writeInstallationAuditIdInTx } from '../storage/installation-audit.js';
import {
  restoreFileStat,
  SPLIT_STORAGE_JOURNALS,
  withPrivateReadOnlyDatabase,
  withStagedDatabaseWrite,
} from '../storage/migrate.js';
import { StorageOperationRefusalError } from '../storage/storage-operation-refusal.js';
import { createRestoredUserDatabase, userDatabaseRecordPrefix } from '../storage/user-database.js';
import { DATA_ROOT_BACKUP_MANIFEST_FILE } from './data-root-backup.js';
import { checkRestoreVersion, RestoreSourceUnreadableError } from './data-root-restore-record.js';
import { hostEpochs, restoreWorkspaceVault, wholeVaultRestore } from './data-root-restore-vault.js';
import { settleRestoredWork } from './workspace-drain.js';

const REPLACED_ROOT_NAME_RE = /^(.+)\.replaced-(\d{8}T\d{6}Z-[0-9a-f]{8})$/;
const RESTORE_PREVIOUS_SUFFIX = '.restore-previous';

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
  readonly unknownSuppressionOwners: readonly string[];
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
}

interface ReplacedCoreInspection {
  readonly betterAuth: RestoreBetterAuthSnapshot;
  readonly accessTokens: RestoreAccessTokenSnapshot;
  readonly workspaceRegistry: ReadonlyMap<string, WorkspaceRegistryRestoreRow>;
  readonly hasRecordedNanoHostOwner: boolean;
  readonly hasRecordedServerKnowledgeOwner: boolean;
  readonly recordedUserDbIds: ReadonlySet<string>;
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

/** Reads and verifies the active scoped SQLite Policy revision for restore inspection or capture. */
function inspectPolicyRevisionForRestoreInTx(tx: StorageReadTx, scope: RevisionScope) {
  const label = scope.kind === 'server' ? 'Server Policy' : 'Workspace Policy';
  for (const table of WORKSPACE_POLICY_REVISION_TABLES) {
    if (!tx.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", table)) {
      throw new RestoreSourceUnreadableError(`${label}: missing table ${table}`);
    }
  }
  try {
    const head = readPolicyHeadIdInTx(tx, scope);
    const revision = head ? readPolicyRevisionInTx(tx, scope, head) : null;
    if (!revision) throw new RestoreSourceUnreadableError(`${label}: missing active revision`);
    return revision;
  } catch (error) {
    if (
      !(error instanceof StorageOperationRefusalError) ||
      error.diagnostic?.owner !== 'Policy' ||
      error.diagnostic.stage !== 'validate'
    )
      throw error;
    const check = error.diagnostic.check;
    if (
      check === 'policy-revision-unsupported-version' ||
      check === 'policy-revision-extensions-unsupported'
    ) {
      throw new Error(`${label} uses a newer or unsupported format.`, { cause: error });
    }
    if (check === 'policy-revision-document-validation') {
      const cause = error.cause;
      if (cause instanceof z.ZodError) {
        if (cause.issues.every(isUnavailableWorkspaceOperation))
          throw new Error(`${label} operation is unavailable in this release.`, { cause: error });
      } else if (
        !(
          cause instanceof Error &&
          cause.message === 'Workspace Policy belongs to a different owner.'
        )
      )
        throw error;
    }
    throw new RestoreSourceUnreadableError(`${label} is invalid: ${check}`, { cause: error });
  }
}

/** Validates the active Server Policy revision document against the Server operation catalog. */
function inspectServerPolicyRevisionInTx(tx: StorageReadTx) {
  const revision = inspectPolicyRevisionForRestoreInTx(tx, { kind: 'server' });
  const document = checkPolicyDocument(revision.document);
  if (document instanceof UnavailablePolicyFeature) throw document;
  if (document instanceof Error)
    throw new RestoreSourceUnreadableError('Server Policy is invalid', { cause: document });
  return revision;
}

/** Verifies the linked Core `permission_decisions` record of an active Server Policy revision. */
function verifyServerPolicyDecisionRecordInTx(tx: StorageReadTx, decisionId: string | null): void {
  if (!decisionId) return;
  const row = tx.get<Record<string, unknown>>(
    'SELECT * FROM permission_decisions WHERE decision_id = ?',
    decisionId
  );
  if (!row) {
    throw new RestoreSourceUnreadableError(
      `Server Policy permission decision ${decisionId} is missing`
    );
  }
  try {
    readPermissionDecisionRowV1(row);
  } catch (error) {
    throw new RestoreSourceUnreadableError('Server Policy permission decision record is invalid', {
      cause: error,
    });
  }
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
  readonly backupStartedAt?: string | undefined;
  readonly allowBackupAccessFor?: readonly string[] | undefined;
  readonly now?: Date | undefined;
}): Promise<RestoreReconciliationReport> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const backupStartedAt = input.backupStartedAt ?? input.backupCreatedAt;
  const replacedRoot = input.replacesSource.replacedPath;
  const acceptedOwnersSet = new Set(
    (input.allowBackupAccessFor ?? []).map((owner) => owner.trim()).filter(Boolean)
  );

  // Keep private read-only DB inspection copies inside stagingRoot so an interrupted restore leaves
  // nothing beside dataRoot and the next restore removes them together with stagingRoot.
  const scratchParentDir = join(resolve(input.stagingRoot), '.openkit-restore-ro');
  mkdirSync(scratchParentDir, { recursive: true, mode: 0o700 });

  try {
    // Inspect staged Core to learn which non-deleted Workspaces and Users exist in the backup.
    const { stagedWorkspaces, stagedUserIds } = await withPrivateReadOnlyDatabase(
      coreDbPath(input.stagingRoot),
      (tx) => ({
        stagedWorkspaces: tx.all<WorkspaceRegistryRestoreRow>(
          `SELECT workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, revision
           FROM workspace_registry
           WHERE status <> 'deleted' AND lifecycle_state <> 'deleted'
           ORDER BY workspace_id`
        ),
        stagedUserIds: tx
          .all<{ id: string }>('SELECT id FROM users ORDER BY id')
          .map((row) => row.id),
      }),
      scratchParentDir
    );
    const stagedNanoHostPath = serverStoragePath(input.stagingRoot, 'nanohost');
    const stagedHasNanoHost = await restoreFileStat(stagedNanoHostPath);

    const unreadableOwners = new Map<string, string>();
    const unknownSuppressionOwnersSet = new Set<string>();
    const readableReplacedUserIds = new Set<string>();
    function inspectCurrentPolicy(tx: StorageReadTx, workspaceId?: string) {
      try {
        return workspaceId
          ? inspectPolicyRevisionForRestoreInTx(tx, { kind: 'workspace', workspaceId })
          : inspectServerPolicyRevisionInTx(tx);
      } catch (error) {
        if (!(error instanceof RestoreSourceUnreadableError)) throw error;
        unreadableOwners.set(
          workspaceId ? `workspace-policy:${workspaceId}` : 'server-policy',
          error.reason
        );
        return null;
      }
    }
    let replacedCore: ReplacedCoreInspection | null = null;
    let replacedNanoHost: RestoreNanoHostCredentialsSnapshot | null = null;
    const vault = wholeVaultRestore({
      stagingRoot: input.stagingRoot,
      replacedRoot,
      scratch: scratchParentDir,
      now: nowIso,
      backupId: input.backupId,
      backupStartedAt,
    });

    if (input.replacesSource.mode === 'none' || !input.replacesSource.replacedPath) {
      unknownSuppressionOwnersSet.add('server-knowledge');
      for (const userId of stagedUserIds) unknownSuppressionOwnersSet.add(`user:${userId}`);
      for (const ws of stagedWorkspaces)
        unknownSuppressionOwnersSet.add(`workspace:${ws.workspace_id}`);
    } else {
      const replacedPath = input.replacesSource.replacedPath;

      // 1. Server configuration (checked before SQLite Policy so requiredFeatures stops first).
      // Converted S2 roots retire config/server.jsonc; Policy then comes only from Core SQLite.
      const replacedServerConfigPath = resolveDataRootPath(replacedPath, 'config', 'server.jsonc');
      if (await restoreFileStat(replacedServerConfigPath)) {
        try {
          const raw = await readReplacedConfig(replacedServerConfigPath, 'config/server.jsonc');
          checkReplacedConfig('config/server.jsonc', raw, OpenKitConfigSchema);
        } catch (error) {
          if (!(error instanceof RestoreSourceUnreadableError))
            throw new Error(inspectionMessage('Server Policy', error), { cause: error });
          unreadableOwners.set(
            'server-policy',
            `Server Policy (config/server.jsonc) could not be read (${error.reason}); restrictions made after ${input.backupCreatedAt} would be lost.`
          );
        }
      }

      // 2. Core database owner (including active Server Policy SQLite revision and decision record).
      try {
        replacedCore = await withPrivateReadOnlyDatabase(
          coreDbPath(replacedPath),
          (tx) => {
            requireRestoreTables(tx, [
              'users',
              'account',
              'openkit_access_tokens',
              'token_workspaces',
              'server_settings',
              'workspace_registry',
              'permission_decisions',
              'audit_events',
              'capability_calls',
              'usage_records',
            ]);
            const activeServerPolicy = inspectCurrentPolicy(tx);
            if (activeServerPolicy) {
              verifyServerPolicyDecisionRecordInTx(
                tx,
                activeServerPolicy.publication?.decisionId ??
                  activeServerPolicy.initial?.sourceDecisionId ??
                  null
              );
            }
            const betterAuth = readBetterAuthSnapshotForRestoreInTx(tx);
            const accessTokens = readAccessTokenSnapshotForRestoreInTx(tx, now, 'replaced');
            const registryRows = tx.all<WorkspaceRegistryRestoreRow>(
              `SELECT workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, revision
             FROM workspace_registry`
            );
            const hasRecordedNanoHostOwner = Boolean(
              tx.get('SELECT 1 FROM server_settings WHERE key = ?', 'storage.server-owner:nanohost')
            );
            const hasRecordedServerKnowledgeOwner = Boolean(
              tx.get(
                'SELECT 1 FROM server_settings WHERE key = ?',
                'storage.server-owner:server-knowledge'
              )
            );
            const recordedUserDbIds = new Set(
              tx
                .all<{ key: string }>(
                  'SELECT key FROM server_settings WHERE key LIKE ?',
                  `${userDatabaseRecordPrefix}%`
                )
                .map((row) => row.key.slice(userDatabaseRecordPrefix.length))
            );
            return {
              betterAuth,
              accessTokens,
              workspaceRegistry: new Map(registryRows.map((row) => [row.workspace_id, row])),
              hasRecordedNanoHostOwner,
              hasRecordedServerKnowledgeOwner,
              recordedUserDbIds,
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
          `Core database (users, passwords, Tokens, Workspace ownership) could not be read (${error.reason}); backup time is ${input.backupCreatedAt}.`
        );
        unreadableOwners.set(
          'server-policy',
          `Server Policy cannot be verified because the replaced Core database could not be read (${error.reason}); restrictions made after ${input.backupCreatedAt} would be lost.`
        );
      }

      // 3. NanoHost database owner (when the backup has a NanoHost store)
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
                vault.epochs.push(...hostEpochs(tx));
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

      // 4. Per-Workspace DB and Policy owners
      for (const stagedWs of stagedWorkspaces) {
        const wsId = stagedWs.workspace_id;
        const replacedWsRow = replacedCore?.workspaceRegistry.get(wsId);
        const isDeletedInReplaced =
          replacedCore !== null &&
          (!replacedWsRow ||
            replacedWsRow.status === 'deleted' ||
            replacedWsRow.lifecycle_state === 'deleted');

        if (isDeletedInReplaced) continue;

        // Workspace configuration is independently locatable even when Core cannot identify the DB.
        // Converted S2 roots retire config/workspace.jsonc; Policy then comes only from the Workspace database.
        const replacedWorkspaceConfigPath = resolveDataRootPath(
          replacedPath,
          'workspaces',
          wsId,
          'config',
          'workspace.jsonc'
        );
        if (await restoreFileStat(replacedWorkspaceConfigPath)) {
          try {
            const raw = await readReplacedConfig(
              replacedWorkspaceConfigPath,
              `Workspace ${wsId} config/workspace.jsonc`
            );
            checkReplacedConfig(`Workspace ${wsId} config`, raw, WorkspaceConfigSchema);
          } catch (error) {
            if (!(error instanceof RestoreSourceUnreadableError))
              throw new Error(inspectionMessage(`Workspace ${wsId} Policy`, error), {
                cause: error,
              });
            unreadableOwners.set(
              `workspace-policy:${wsId}`,
              `Workspace Policy for ${wsId} (config/workspace.jsonc) could not be read (${error.reason}); restrictions made after ${input.backupCreatedAt} would be lost.`
            );
          }
        }

        // Workspace DB (memberships, invitations, Policy revision, and Knowledge masks) needs active_db_generation from Core.
        if (!replacedCore || !replacedWsRow || replacedWsRow.active_db_generation === null) {
          const reason = !replacedCore
            ? 'replaced Core database could not be read'
            : 'active database generation is missing in replaced Core';
          unreadableOwners.set(
            `workspace-policy:${wsId}`,
            `Workspace Policy for ${wsId} cannot be verified (${reason}); restrictions made after ${input.backupCreatedAt} would be lost.`
          );
          unreadableOwners.set(
            `workspace:${wsId}`,
            `Workspace ${wsId} database (memberships and invitations) could not be read (${reason}); backup time is ${input.backupCreatedAt}.`
          );
          unknownSuppressionOwnersSet.add(`workspace:${wsId}`);
        } else {
          const replacedWsDbPath = workspaceGenerationPath(
            workspaceLiveDir(replacedPath, wsId),
            wsId,
            replacedWsRow.active_db_generation
          );
          let policyInspected = false;
          try {
            await withPrivateReadOnlyDatabase(
              replacedWsDbPath,
              (tx) => {
                inspectCurrentPolicy(tx, wsId);
                policyInspected = true;
                requireRestoreTables(tx, [
                  'workspace_members',
                  'workspace_invitations',
                  'permission_decisions',
                  'audit_events',
                  'capability_calls',
                  'usage_records',
                ]);
                readWorkspaceMembershipForRestoreInTx(tx, wsId);
                try {
                  requireRestoreTables(tx, ['notebook_suppressions']);
                  tx.get('SELECT 1 FROM notebook_suppressions LIMIT 1');
                } catch {
                  unknownSuppressionOwnersSet.add(`workspace:${wsId}`);
                }
              },
              scratchParentDir,
              'workspace'
            );
          } catch (error) {
            if (!(error instanceof RestoreSourceUnreadableError))
              throw new Error(inspectionMessage(`Workspace ${wsId} database`, error), {
                cause: error,
              });
            if (!policyInspected) {
              unreadableOwners.set(
                `workspace-policy:${wsId}`,
                `Workspace Policy for ${wsId} cannot be verified because the replaced Workspace database could not be read (${error.reason}); restrictions made after ${input.backupCreatedAt} would be lost.`
              );
            }
            unreadableOwners.set(
              `workspace:${wsId}`,
              `Workspace ${wsId} database (memberships and invitations) could not be read (${error.reason}); backup time is ${input.backupCreatedAt}.`
            );
            unknownSuppressionOwnersSet.add(`workspace:${wsId}`);
          }
        }
      }

      // 5. Replaced Server Knowledge and User Memory suppression stores (A-KNW-28 disclosure).
      const replacedServerKnowledgePath = serverStoragePath(replacedPath, 'server-knowledge');
      const hasReplacedServerKnowledgeFile = await restoreFileStat(replacedServerKnowledgePath);
      if (hasReplacedServerKnowledgeFile) {
        try {
          await withPrivateReadOnlyDatabase(
            replacedServerKnowledgePath,
            (tx) => {
              requireRestoreTables(tx, ['notebook_suppressions']);
              tx.get('SELECT 1 FROM notebook_suppressions LIMIT 1');
            },
            scratchParentDir,
            SPLIT_STORAGE_JOURNALS['server-knowledge']
          );
        } catch (error) {
          if (!(error instanceof RestoreSourceUnreadableError))
            throw new Error(inspectionMessage('replaced Server Knowledge database', error), {
              cause: error,
            });
          unknownSuppressionOwnersSet.add('server-knowledge');
        }
      } else if (!replacedCore || replacedCore.hasRecordedServerKnowledgeOwner) {
        unknownSuppressionOwnersSet.add('server-knowledge');
      }

      for (const userId of stagedUserIds) {
        const replacedUserDbPath = userDbPath(replacedPath, userId);
        const hasReplacedUserDbFile = await restoreFileStat(replacedUserDbPath);
        if (hasReplacedUserDbFile) {
          try {
            await withPrivateReadOnlyDatabase(
              replacedUserDbPath,
              (tx) => {
                requireRestoreTables(tx, ['permission_decisions', 'audit_events']);
                readableReplacedUserIds.add(userId);
                try {
                  requireRestoreTables(tx, ['notebook_suppressions']);
                  tx.get('SELECT 1 FROM notebook_suppressions LIMIT 1');
                } catch {
                  unknownSuppressionOwnersSet.add(`user:${userId}`);
                }
              },
              scratchParentDir,
              'user'
            );
          } catch (error) {
            if (!(error instanceof RestoreSourceUnreadableError))
              throw new Error(inspectionMessage(`replaced User ${userId} database`, error), {
                cause: error,
              });
            unreadableOwners.set(
              `user:${userId}`,
              `User ${userId} database (permission decisions and audit history) could not be read (${error.reason}); backup time is ${input.backupCreatedAt}.`
            );
            unknownSuppressionOwnersSet.add(`user:${userId}`);
          }
        } else if (replacedCore && replacedCore.recordedUserDbIds.has(userId)) {
          unreadableOwners.set(
            `user:${userId}`,
            `User ${userId} database is missing in the replaced deployment; backup time is ${input.backupCreatedAt}.`
          );
          unknownSuppressionOwnersSet.add(`user:${userId}`);
        } else if (!replacedCore) {
          unknownSuppressionOwnersSet.add(`user:${userId}`);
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

    const notices: string[] = [...input.replacesSource.notices];
    const acceptedBackupAccessOwners = [...unreadableOwners.keys()].sort(compareCodeUnits);
    const unknownSuppressionOwners = [...unknownSuppressionOwnersSet].sort(compareCodeUnits);
    const operatorAcceptedBackupAccess =
      input.replacesSource.mode === 'none' || acceptedBackupAccessOwners.length > 0;
    notices.push(
      `Users disabled and Workspace members removed after ${input.backupCreatedAt} return to their captured state.`
    );
    if (!replacedCore) {
      notices.push(
        'Core database endings were not compared. Backup passwords cannot be used. Use openkit-operator admin recover-access for an active User. A signed-in administrator can use user.disable; a disabled User cannot be enabled again.'
      );
    }
    if (!replacedCore || unreadableOwners.has('server-policy')) {
      notices.push(
        `Server Policy could not be compared: restrictions made for the server after ${input.backupCreatedAt} are lost.`
      );
    }
    if (unknownSuppressionOwners.length > 0) {
      notices.push(
        `Forgets and masks made after ${input.backupCreatedAt} could not be compared and are unknown for: ${unknownSuppressionOwners.join(', ')}. Review and reapply any needed forgets or masks.`
      );
    }

    const sourceOnly = await vault.serverAndUsers(
      replacedCore?.betterAuth.users.map(({ id }) => id) ?? [],
      replacedCore?.workspaceRegistry.values() ?? []
    );
    if (input.replacesSource.mode === 'named' && sourceOnly.length)
      notices.push(
        `Vaults kept only in the named source, not restored: ${sourceOnly.sort(compareCodeUnits).join(', ')}.`
      );

    const restoreSystemActor = {
      kind: 'system' as const,
      id: 'openkit-restore',
      responsibleUserId: null,
    };
    const disabledSupplyTargets: DisabledSupplyTarget[] = [];
    const reconcileStagedCore = (replacedCoreTx: StorageReadTx | null) =>
      withStagedDatabaseWrite(coreDbPath(input.stagingRoot), 'core', (tx) => {
        const betterAuthResult = reconcileBetterAuthOnRestoreInTx(
          tx,
          replacedCore?.betterAuth ?? null
        );
        const tokenResult = reconcileAccessTokensOnRestoreInTx(
          tx,
          replacedCore?.accessTokens ?? null,
          now
        );
        restorePolicyHistoryInTx(tx, replacedCoreTx, {
          mode: 'restore',
          copyDecisionRow: copyPermissionDecisionRowInTx,
        });
        if (replacedCoreTx) {
          restoreGatewayHistoryInTx(tx, replacedCoreTx, { server: true });
        }
        const capturedServerPolicy = inspectServerPolicyRevisionInTx(tx).document;
        const schedulerResult = settleRestoredSchedulerClaimsInTx(tx, now);
        const disabledServerTargets = disableCatalogToolsOnRestore({
          tx,
          catalogPath: resourceCatalogDocumentPath(input.stagingRoot, { kind: 'server' }),
          owner: { kind: 'server' },
          now: nowIso,
          actor: restoreSystemActor,
          requestId: `backup-restore:${input.backupId}:server`,
          actionPrefix: 'backup.restore.supply-deactivate',
        });
        const users = tx.all<{ id: string; status: 'active' | 'disabled' }>(
          'SELECT id, status FROM users'
        );
        return {
          betterAuthResult,
          tokenResult,
          schedulerResult,
          capturedServerPolicy,
          disabledServerTargets,
          capturedUsers: new Map(users.map(({ id, status }) => [id, status])),
        };
      });
    const coreOutcome =
      replacedRoot && replacedCore
        ? await withPrivateReadOnlyDatabase(
            coreDbPath(replacedRoot),
            (replacedCoreTx) => reconcileStagedCore(replacedCoreTx),
            scratchParentDir,
            'core'
          )
        : reconcileStagedCore(null);

    // Reconcile per-User Policy decisions, standing uses, and work grant closures (S3 §§4.3, 4.5).
    for (const userId of stagedUserIds) {
      const stagedUserDbPath = userDbPath(input.stagingRoot, userId);
      const hasStagedUserDb = Boolean(await restoreFileStat(stagedUserDbPath));
      if (replacedRoot && readableReplacedUserIds.has(userId)) {
        await withPrivateReadOnlyDatabase(
          userDbPath(replacedRoot, userId),
          (replacedUserTx) => {
            const hasReplacedPolicyHistory =
              Boolean(replacedUserTx.get('SELECT 1 FROM permission_decisions LIMIT 1')) ||
              Boolean(replacedUserTx.get('SELECT 1 FROM audit_events LIMIT 1'));
            if (!hasStagedUserDb) {
              if (!hasReplacedPolicyHistory) return;
              createRestoredUserDatabase(input.stagingRoot, userId);
            }
            withStagedDatabaseWrite(stagedUserDbPath, 'user', (tx) => {
              restorePolicyHistoryInTx(tx, replacedUserTx, {
                mode: 'restore',
                copyDecisionRow: copyPermissionDecisionRowInTx,
              });
            });
          },
          scratchParentDir,
          'user'
        );
      } else if (hasStagedUserDb) {
        withStagedDatabaseWrite(stagedUserDbPath, 'user', (tx) => {
          restorePolicyHistoryInTx(tx, null, {
            mode: 'restore',
            copyDecisionRow: copyPermissionDecisionRowInTx,
          });
        });
      }
    }

    function reportDisabledTargets(
      targets: ReturnType<typeof disableCatalogToolsOnRestore>,
      workspaceId: string | null,
      workspaceName: string | null,
      label: string
    ) {
      if (!targets.length) return;
      for (const { targetKind, targetId } of targets) {
        if (targetKind !== 'mcp' && targetKind !== 'connector') continue;
        disabledSupplyTargets.push({
          scope: workspaceId ? 'workspace' : 'server',
          workspaceId,
          workspaceName,
          targetKind,
          targetId,
        });
      }
      const names = targets.map((target) => `${target.targetKind}:${target.targetId}`).join(', ');
      notices.push(
        `Switched off tools and connectors in ${label}. Review their destinations before enabling them again: ${names}.`
      );
    }
    reportDisabledTargets(coreOutcome.disabledServerTargets, null, null, 'the Server catalog');
    const { unprovedUserIds } = coreOutcome.betterAuthResult;
    if (unprovedUserIds.length) {
      notices.push(
        `Sign-in credentials were not restored for Users missing or disabled in the replaced deployment: ${unprovedUserIds.join(', ')}.`
      );
    }

    const nanoHostResult = stagedHasNanoHost
      ? withStagedDatabaseWrite(stagedNanoHostPath, 'nanohost', (tx) => {
          vault.epochs.push(...hostEpochs(tx));
          return reconcileNanoHostCredentialsOnRestoreInTx(tx, replacedNanoHost, now);
        })
      : { endedHostEnrolments: 0, endedHostTokens: 0 };

    let revokedWorkspaceInvitations = 0;
    let settledRestoredTurns = 0;
    let pausedAutomations = 0;
    for (const stagedWs of stagedWorkspaces) {
      const wsId = stagedWs.workspace_id;
      const replacedWsRow = replacedCore?.workspaceRegistry.get(wsId);
      const deleted =
        replacedWsRow?.status === 'deleted' || replacedWsRow?.lifecycle_state === 'deleted';
      const stagedWsRoot = workspaceLiveDir(input.stagingRoot, wsId);
      const stagedWorkspaceConfigPath = resolveDataRootPath(
        input.stagingRoot,
        'workspaces',
        wsId,
        'config',
        'workspace.jsonc'
      );
      let wsName: string | undefined;
      if (await restoreFileStat(stagedWorkspaceConfigPath)) {
        const { workspace } = WorkspaceConfigSchema.parse(
          parseStrictJsonc(await readCanonicalTextFileAsync(stagedWorkspaceConfigPath))
        );
        wsName = workspace.name;
      } else if (stagedWs.active_db_generation !== null) {
        // Converted roots keep the Workspace name in SQLite after workspace.jsonc is retired.
        try {
          wsName = await withPrivateReadOnlyDatabase(
            workspaceGenerationPath(stagedWsRoot, wsId, stagedWs.active_db_generation),
            (tx) => {
              const row = tx.get<{ readonly record_json: string }>(
                'SELECT record_json FROM control_workspaces WHERE id = ?',
                wsId
              );
              if (!row) return undefined;
              const parsed = JSON.parse(row.record_json) as { readonly name?: unknown };
              return typeof parsed.name === 'string' && parsed.name.trim().length > 0
                ? parsed.name
                : undefined;
            },
            scratchParentDir,
            'workspace'
          );
        } catch {
          wsName = undefined;
        }
      }
      const wsLabel = wsName ? `Workspace "${wsName}" (${wsId})` : `Workspace ${wsId}`;
      if (unreadableOwners.has(`workspace:${wsId}`)) {
        notices.push(
          `Workspace members removed from ${wsLabel} after ${input.backupCreatedAt} return to their captured state. The replaced Workspace database could not be compared.`
        );
      }
      if (!replacedCore || unreadableOwners.has(`workspace-policy:${wsId}`)) {
        notices.push(
          `Workspace Policy for ${wsLabel} could not be compared: restrictions made for ${wsLabel} after ${input.backupCreatedAt} are lost.`
        );
      }
      if (coreOutcome.capturedUsers.get(stagedWs.owner_user_id) === 'disabled') {
        notices.push(
          `${wsLabel} has a disabled owner. An administrator can use workspace.access-recover to transfer ownership.`
        );
      }
      if (stagedWs.active_db_generation === null) {
        throw new Error(`Restore authority: ${wsLabel} has no captured database generation.`);
      }
      const stagedWsDbPath = workspaceGenerationPath(
        stagedWsRoot,
        wsId,
        stagedWs.active_db_generation
      );
      const source =
        replacedRoot && replacedWsRow?.active_db_generation != null
          ? workspaceGenerationPath(
              workspaceLiveDir(replacedRoot, wsId),
              wsId,
              replacedWsRow.active_db_generation
            )
          : null;
      const wsResult = await vault.withOwner(`workspace:${wsId}`, source, (current) =>
        withStagedDatabaseWrite(stagedWsDbPath, 'workspace', (tx) => {
          // Hot backups already scrub pending Channel message text at sealing; clear it again
          // on restore so a cold or foreign Data Root copy can never carry waiting text (A-STO-123).
          deleteAllChannelMessageSourcesInTx(tx);
          const membership = reconcileWorkspaceMembershipOnRestoreInTx(tx, {
            workspaceId: wsId,
            ownerUserId: stagedWs.owner_user_id,
            capturedUsers: coreOutcome.capturedUsers,
            capturedServerPolicy: coreOutcome.capturedServerPolicy,
            capturedWorkspacePolicy: inspectPolicyRevisionForRestoreInTx(tx, {
              kind: 'workspace',
              workspaceId: wsId,
            }).document,
            now,
          });
          restoreWorkspaceVault(vault, tx, current, deleted);
          restorePolicyHistoryInTx(tx, current, {
            mode: 'restore',
            copyDecisionRow: copyPermissionDecisionRowInTx,
          });
          if (current) {
            restoreGatewayHistoryInTx(tx, current);
          }
          const paused = pauseRestoredAutomations(tx, nowIso);
          const owner = { kind: 'workspace' as const, workspaceId: wsId };
          const disabledWsTargets = disableCatalogToolsOnRestore({
            tx,
            catalogPath: resourceCatalogDocumentPath(input.stagingRoot, owner),
            owner,
            now: nowIso,
            actor: restoreSystemActor,
            requestId: `backup-restore:${input.backupId}:${wsId}`,
            actionPrefix: 'backup.restore.supply-deactivate',
          });
          return { paused, disabledWsTargets, ...membership };
        })
      );
      revokedWorkspaceInvitations += wsResult.revokedWorkspaceInvitations;
      pausedAutomations += wsResult.paused;
      reportDisabledTargets(wsResult.disabledWsTargets, wsId, wsName ?? null, wsLabel);
      // History settles captured work in its own transaction (A-STO-32).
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
    if (vault.epochs.length)
      notices.push(
        'Hosts returning on an earlier Epoch restart. Their service may wait before starting again.'
      );
    notices.push(
      'Vault withdrawals and rotations from readable owners are preserved. All Vault grants and shares have ended. Review restored settings with vault.restore-status and confirm them with vault.restore-confirm before use.'
    );
    if (vault.unreadableOwners.length) {
      const owners = vault.unreadableOwners.map(({ owner }) => owner).sort(compareCodeUnits);
      notices.push(`Vault changes since ${backupStartedAt} are unknown for: ${owners.join(', ')}.`);
    }

    const counts: RestoreReconciliationCounts = {
      endedSessions: coreOutcome.betterAuthResult.endedSessions,
      endedVerificationCodes: coreOutcome.betterAuthResult.endedVerificationCodes,
      reconciledUserAccounts: coreOutcome.betterAuthResult.reconciledUserAccounts,
      disabledUsers: 0,
      disabledUsersMissingInReplaced: 0,
      endedAccessTokens: coreOutcome.tokenResult.endedAccessTokens,
      narrowedAccessTokens: coreOutcome.tokenResult.narrowedAccessTokens,
      endedHostEnrolments: nanoHostResult.endedHostEnrolments,
      endedHostTokens: nanoHostResult.endedHostTokens,
      updatedWorkspaceOwners: 0,
      removedWorkspaceMembers: 0,
      revokedWorkspaceInvitations,
      serverPolicyApplied: false,
      updatedWorkspacePolicies: 0,
      restrictedDeletedWorkspacePolicies: 0,
      settledRestoredTurns,
      settledSchedulerAttempts: coreOutcome.schedulerResult.settledSchedulerAttempts,
      cancelledSchedulerAdmissions: coreOutcome.schedulerResult.cancelledSchedulerAdmissions,
      pausedAutomations,
      disabledSupplyTargets: disabledSupplyTargets.length,
    };

    // 5. Record one Audit event in the restored Core database with backup ID, counts, and operator statement.
    const auditEventId = withStagedDatabaseWrite(coreDbPath(input.stagingRoot), 'core', (tx) => {
      vault.finish(
        tx,
        input.replacesSource.mode === 'none'
          ? ['core', ...stagedWorkspaces.map((row) => `workspace:${row.workspace_id}`)]
          : acceptedBackupAccessOwners
      );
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
      writeInstallationAuditIdInTx(tx, {
        auditEventId: event.id,
        now: nowIso,
        allowReplace: true,
      });
      return event.id;
    });

    return {
      replacesMode: input.replacesSource.mode,
      replacesPath: input.replacesSource.replacedPath,
      auditEventId,
      operatorAcceptedBackupAccess,
      acceptedBackupAccessOwners,
      unknownSuppressionOwners,
      disabledUsersMissingInReplaced: [],
      disabledSupplyTargets,
      counts,
      notices,
    };
  } finally {
    rmSync(scratchParentDir, { recursive: true, force: true });
  }
}
