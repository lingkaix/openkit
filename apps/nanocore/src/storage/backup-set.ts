import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DataRootBackupOmission } from '@openkit/config-schema';
import { compareCodeUnits } from '@openkit/protocol';
import { WorkerTaskError } from './file-worker-error.js';

/** Single owning list of top-level Workspace directories excluded from backups and copies. */
export const WORKSPACE_BACKUP_EXCLUDED_DIRS = ['indexes', 'logs', 'projections'] as const;

const WORKSPACE_BACKUP_EXCLUDED_DIR_SET: ReadonlySet<string> = new Set(
  WORKSPACE_BACKUP_EXCLUDED_DIRS
);

const CHANNEL_STATE_PREFIX = 'server/extensions/channels';
const BOOTSTRAP_TOKEN_PATH = 'server/files/auth/bootstrap-token.txt';
const DATA_ROOT_MANIFEST_PATH = 'openkit-data-root-backup.json';

/** Single declarative rule describing one excluded non-Workspace Data Root directory. */
export interface DataRootExcludedDirRule {
  /** Normalized relative directory pattern (`*` matches one path segment). */
  readonly pattern: string;
  readonly category: 'rebuildable' | 'operational';
}

/** Single declarative table of excluded non-Workspace Data Root directories (directory or descendants only). */
export const DATA_ROOT_EXCLUDED_DIRS: readonly DataRootExcludedDirRule[] = [
  { pattern: 'local', category: 'rebuildable' },
  { pattern: 'server/indexes', category: 'rebuildable' },
  { pattern: 'server/migrations', category: 'rebuildable' },
  { pattern: 'server/vendor/models.dev', category: 'rebuildable' },
  { pattern: 'server/runtime/config', category: 'rebuildable' },
  { pattern: 'server/runtime/agents', category: 'rebuildable' },
  { pattern: 'server/runtime/sessions', category: 'rebuildable' },
  { pattern: 'server/runtime/worker-backend-sessions', category: 'rebuildable' },
  { pattern: 'server/files/local-ai/models', category: 'rebuildable' },
  { pattern: 'server/files/local-ai/bin', category: 'rebuildable' },
  { pattern: 'server/files/local-ai/staging', category: 'rebuildable' },
  { pattern: 'server/files/workspace-archive-requests', category: 'rebuildable' },
  { pattern: 'server/exports/.staging', category: 'rebuildable' },
  { pattern: 'server/exports/workspace-closures/.staging', category: 'rebuildable' },
  { pattern: 'users/*/indexes', category: 'rebuildable' },
  { pattern: 'users/*/logs', category: 'rebuildable' },
  { pattern: 'logs', category: 'operational' },
  { pattern: 'server/logs', category: 'operational' },
  { pattern: 'server/backups', category: 'operational' },
  { pattern: 'server/exports/workspaces', category: 'operational' },
];

const EXCLUDED_REBUILDABLE_DATA_ROOT_FILES: ReadonlySet<string> = new Set([
  'server/runtime/nanocore.lock',
  'server/runtime/nanohost.lock',
]);

/** One Workspace path decision returned by the single backup-set owner. */
export type WorkspaceBackupPathDecision =
  | { readonly action: 'include' }
  | {
      readonly action: 'exclude';
      readonly category: 'rebuildable';
      readonly reason: string;
      readonly omission?: { readonly what: string; readonly reason: string } | undefined;
    }
  | { readonly action: 'refuse'; readonly reason: 'unresolved-restore-staging' };

/** One Data Root path decision returned by the single backup-set owner. */
export type DataRootBackupPathDecision =
  | { readonly action: 'include' }
  | {
      readonly action: 'exclude';
      readonly category: 'rebuildable' | 'operational' | 'forbidden';
      readonly reason: string;
    }
  | { readonly action: 'refuse'; readonly reason: 'unresolved-workspace-restore' };

/** Verified metadata needed from one sealed Workspace backup bundle without reading its payload. */
export interface ExcludedWorkspaceBackupMetadata {
  readonly purpose: string;
  readonly asFound?: unknown;
  readonly request?: { readonly command?: unknown } | null;
}

/** Non-secret count of earlier Workspace backups excluded during a Data Root capture. */
export interface ExcludedWorkspaceBackupSummary {
  readonly total: number;
  readonly manual: number;
  readonly asFound: number;
  readonly unreadable: number;
  readonly byWorkspace: Readonly<Record<string, number>>;
}

function matchesPathOrDescendant(relPath: string, prefix: string): boolean {
  return relPath === prefix || relPath.startsWith(`${prefix}/`);
}

function matchPattern(parts: readonly string[], pattern: string): 'exact' | 'descendant' | 'none' {
  const patternParts = pattern.split('/');
  if (parts.length < patternParts.length) return 'none';
  for (let index = 0; index < patternParts.length; index += 1) {
    const segment = patternParts[index]!;
    if (segment !== '*' && segment !== parts[index]) return 'none';
  }
  return parts.length === patternParts.length ? 'exact' : 'descendant';
}

/** Whether a top-level Workspace directory is a rebuildable or log directory omitted from copies. */
export function isWorkspaceBackupExcludedDir(topLevelSegment: string): boolean {
  return WORKSPACE_BACKUP_EXCLUDED_DIR_SET.has(topLevelSegment);
}

/** Whether a Workspace-relative path lies under an excluded top-level Workspace directory. */
export function isWorkspaceBackupExcludedPath(relPath: string): boolean {
  const parts = relPath.split('/');
  return parts.length > 1 && isWorkspaceBackupExcludedDir(parts[0] ?? '');
}

/** Whether a Workspace top-level entry is an unresolved restore staging directory. */
export function isWorkspaceUnresolvedRestoreDir(entryName: string): boolean {
  return (
    entryName === '.restore' ||
    entryName.startsWith('.restore-stage-gen') ||
    entryName.startsWith('.restore-predecessor-gen')
  );
}

/** Whether a Data Root path belongs to forbidden Channel extension state (A-STO-123). */
export function isForbiddenChannelStatePath(relPath: string): boolean {
  return matchesPathOrDescendant(relPath, CHANNEL_STATE_PREFIX);
}

/** Whether a Data Root path is the forbidden plaintext Server bootstrap token file. */
export function isBootstrapTokenPath(relPath: string): boolean {
  return relPath === BOOTSTRAP_TOKEN_PATH;
}

/** Whether a Data Root inventory contains any forbidden Channel state entry (A-STO-123). */
export function inventoryContainsForbiddenChannelState(
  inventory: readonly { readonly path: string }[]
): boolean {
  return inventory.some(({ path }) => isForbiddenChannelStatePath(path));
}

/** Whether a path is strictly the -shm sidecar of an admitted SQLite database (never an ordinary lookalike). */
export function isAdmittedSqliteShmSidecarPath(
  relPath: string,
  admittedDatabases: ReadonlySet<string>
): boolean {
  return relPath.endsWith('-shm') && admittedDatabases.has(relPath.slice(0, -4));
}

/** Decides whether one Workspace-relative path belongs in a Workspace backup or restore. */
export function classifyWorkspaceBackupPath(
  relPath: string,
  options: {
    readonly kind: 'file' | 'directory';
    readonly admittedDatabases: ReadonlySet<string>;
  }
): WorkspaceBackupPathDecision {
  const parts = relPath.split('/');
  const top = parts[0] ?? '';
  if (isWorkspaceUnresolvedRestoreDir(top)) {
    return { action: 'refuse', reason: 'unresolved-restore-staging' };
  }
  if (
    isWorkspaceBackupExcludedDir(top) &&
    ((parts.length === 1 && options.kind === 'directory') || parts.length > 1)
  ) {
    return {
      action: 'exclude',
      category: 'rebuildable',
      reason: 'reconstructible-projection',
      ...(parts.length === 1 && options.kind === 'directory'
        ? { omission: { what: `projection:${top}`, reason: 'reconstructible-projection' } }
        : {}),
    };
  }
  if (
    options.kind === 'file' &&
    isAdmittedSqliteShmSidecarPath(relPath, options.admittedDatabases)
  ) {
    return {
      action: 'exclude',
      category: 'rebuildable',
      reason: 'sqlite-shm-sidecar',
    };
  }
  return { action: 'include' };
}

/**
 * Single decision gate for paths read from a sealed Workspace backup bundle during verify or
 * restore: returns true if included, false if excluded, and throws `recovery_required` on refusal.
 */
export function admitSealedWorkspaceBackupPath(
  relPath: string,
  options: {
    readonly kind: 'file' | 'directory';
    readonly admittedDatabases: ReadonlySet<string>;
  }
): boolean {
  const decision = classifyWorkspaceBackupPath(relPath, options);
  if (decision.action === 'refuse') {
    throw new WorkerTaskError(
      'recovery_required',
      `Workspace backup contains unresolved restore staging ${options.kind}: ${relPath}.`
    );
  }
  return decision.action === 'include';
}

/** Decides whether one Data Root path is included, excluded, or refused. */
export function classifyDataRootBackupPath(
  relPath: string,
  options: {
    readonly kind: 'file' | 'directory';
    readonly admittedDatabases?: ReadonlySet<string> | undefined;
  }
): DataRootBackupPathDecision {
  if (relPath === DATA_ROOT_MANIFEST_PATH) {
    return { action: 'exclude', category: 'operational', reason: 'backup-manifest' };
  }
  if (isForbiddenChannelStatePath(relPath)) {
    return { action: 'exclude', category: 'forbidden', reason: 'channel-state' };
  }
  if (isBootstrapTokenPath(relPath)) {
    return { action: 'exclude', category: 'forbidden', reason: 'bootstrap-token' };
  }
  if (relPath === 'workspaces/.restore') {
    return options.kind === 'directory'
      ? { action: 'include' }
      : { action: 'refuse', reason: 'unresolved-workspace-restore' };
  }
  if (relPath.startsWith('workspaces/.restore/')) {
    return { action: 'refuse', reason: 'unresolved-workspace-restore' };
  }
  const parts = relPath.split('/');
  if (parts[0] === 'workspaces') {
    if (parts.length >= 2 && parts[1] === '.staging') {
      if (parts.length === 2 ? options.kind === 'directory' : true) {
        return { action: 'exclude', category: 'rebuildable', reason: 'workspaces/.staging' };
      }
    }
    if (parts.length >= 3) {
      const wsChild = parts[2]!;
      if (isWorkspaceUnresolvedRestoreDir(wsChild)) {
        return { action: 'refuse', reason: 'unresolved-workspace-restore' };
      }
      if (
        isWorkspaceBackupExcludedDir(wsChild) &&
        ((parts.length === 3 && options.kind === 'directory') || parts.length > 3)
      ) {
        return {
          action: 'exclude',
          category: 'rebuildable',
          reason: 'workspace-projection-or-logs',
        };
      }
    }
  }
  if (options.kind === 'file' && EXCLUDED_REBUILDABLE_DATA_ROOT_FILES.has(relPath)) {
    return { action: 'exclude', category: 'rebuildable', reason: relPath };
  }
  for (const rule of DATA_ROOT_EXCLUDED_DIRS) {
    const match = matchPattern(parts, rule.pattern);
    if (match === 'descendant' || (match === 'exact' && options.kind === 'directory')) {
      return { action: 'exclude', category: rule.category, reason: rule.pattern };
    }
  }
  if (
    options.kind === 'file' &&
    options.admittedDatabases &&
    isAdmittedSqliteShmSidecarPath(relPath, options.admittedDatabases)
  ) {
    return { action: 'exclude', category: 'rebuildable', reason: 'sqlite-shm-sidecar' };
  }

  // Outside the exclusion lists, every entry is ordinary data: copied and restored.
  return { action: 'include' };
}

/** Counts earlier Workspace backups excluded under `server/backups/workspaces/` via the sealed manifest reader. */
export function collectExcludedWorkspaceBackupSummary(
  dataRoot: string,
  readSealedManifest: (input: {
    readonly workspaceId: string;
    readonly backupId: string;
    readonly bundleDir: string;
  }) => ExcludedWorkspaceBackupMetadata | null
): ExcludedWorkspaceBackupSummary {
  const empty: ExcludedWorkspaceBackupSummary = {
    total: 0,
    manual: 0,
    asFound: 0,
    unreadable: 0,
    byWorkspace: {},
  };
  const serverDir = join(dataRoot, 'server');
  const serverStat = lstatSync(serverDir, { throwIfNoEntry: false });
  if (!serverStat || !serverStat.isDirectory() || serverStat.isSymbolicLink()) {
    return empty;
  }
  const backupsDir = join(serverDir, 'backups');
  const backupsStat = lstatSync(backupsDir, { throwIfNoEntry: false });
  if (!backupsStat || !backupsStat.isDirectory() || backupsStat.isSymbolicLink()) {
    return empty;
  }
  const root = join(backupsDir, 'workspaces');
  const rootStat = lstatSync(root, { throwIfNoEntry: false });
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return empty;
  }
  let total = 0;
  let manual = 0;
  let asFound = 0;
  let unreadable = 0;
  const byWorkspace: Record<string, number> = {};
  for (const wsEntry of readdirSync(root, { withFileTypes: true }).sort((a, b) =>
    compareCodeUnits(a.name, b.name)
  )) {
    if (wsEntry.name.startsWith('.') || !wsEntry.isDirectory()) continue;
    const wsDir = join(root, wsEntry.name);
    let wsCount = 0;
    for (const bundleEntry of readdirSync(wsDir, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    )) {
      if (bundleEntry.name.startsWith('.') || !bundleEntry.isDirectory()) continue;
      total += 1;
      wsCount += 1;
      let metadata: ExcludedWorkspaceBackupMetadata | null = null;
      try {
        metadata = readSealedManifest({
          workspaceId: wsEntry.name,
          backupId: bundleEntry.name,
          bundleDir: join(wsDir, bundleEntry.name),
        });
      } catch {
        metadata = null;
      }
      if (!metadata) {
        unreadable += 1;
      } else if (metadata.asFound) {
        asFound += 1;
      } else if (
        metadata.purpose === 'backup' &&
        metadata.request?.command !== 'workspace.backup-daily'
      ) {
        manual += 1;
      }
    }
    if (wsCount > 0) {
      byWorkspace[wsEntry.name] = wsCount;
    }
  }
  return { total, manual, asFound, unreadable, byWorkspace };
}

/** Builds deterministic A-FLT-70 omission entries for one Data Root backup manifest without secrets. */
export function buildDataRootBackupOmissions(input: {
  readonly excludedBackups: ExcludedWorkspaceBackupSummary;
  readonly legalHoldWorkspaceIds: ReadonlySet<string>;
  readonly retainedWorkerVolumes: readonly string[];
}): DataRootBackupOmission[] {
  const omissions: DataRootBackupOmission[] = [
    {
      what: 'vault-master-key',
      reason: 'encrypted-without-key',
    },
    {
      what: 'channel-connections',
      reason: 'excluded',
    },
  ];
  if (input.excludedBackups.total > 0) {
    let legalHoldCount = 0;
    for (const [workspaceId, count] of Object.entries(input.excludedBackups.byWorkspace)) {
      if (input.legalHoldWorkspaceIds.has(workspaceId)) {
        legalHoldCount += count;
      }
    }
    const unreadableSuffix =
      input.excludedBackups.unreadable > 0 ? `,unreadable=${input.excludedBackups.unreadable}` : '';
    omissions.push({
      what: `earlier-workspace-backups:${input.excludedBackups.total}`,
      reason: `earlier-backups-excluded(manual=${input.excludedBackups.manual},legal-hold=${legalHoldCount},as-found=${input.excludedBackups.asFound}${unreadableSuffix})`,
    });
  }
  for (const volumeRef of [...new Set(input.retainedWorkerVolumes)].sort(compareCodeUnits)) {
    omissions.push({
      what: `worker-volume:${volumeRef}`,
      reason: 'host-retained-volume-not-in-backup',
    });
  }
  return omissions;
}
