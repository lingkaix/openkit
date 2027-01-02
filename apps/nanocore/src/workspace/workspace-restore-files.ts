import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { compareCodeUnits, isEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type { WorkspaceRestoreKnowledgeSchemaChange } from '@openkit/protocol/retained';
import {
  assertCanonicalDirectory,
  ensureCanonicalDirectory,
  syncCanonicalDirectory,
  verifyPrivateFileCopy,
} from '@openkit/storage';
import {
  enforceWorkspaceRestoreAuthorityInTx,
  readWorkspaceMembershipForRestoreInTx,
} from '../auth/membership-copy.js';
import {
  gatewayCopy,
  type WorkspaceRestoreWithGatewayNarrowing,
} from '../capability/gateway-copy.js';
import { decisions, type WorkspaceRestoreWithPolicyNarrowing } from '../policy/policy-copy.js';
import {
  type PolicyRestoreLoss,
  type PolicyRestorePlan,
  planPolicyRestoreNarrowing,
} from '../policy/policy-revision-sql.js';
import { admitSealedWorkspaceBackupPath } from '../storage/backup-set.js';
import { WorkerTaskError } from '../storage/file-worker-error.js';
import {
  ensureWorkspaceLayoutRoot,
  readDataRootLayoutMarker,
  resolveDataRootPath,
  WORKSPACE_RESTORE_NAMESPACE_DIR,
  workspaceGenerationPath,
  workspaceLiveDir,
  workspaceRestoreCandidateDir,
  workspaceRestorePredecessorDir,
  workspaceRestoreSlotDir,
} from '../storage/fs-layout.js';
import {
  finishRestoredWorkspaceGeneration,
  PORTABLE_WORKSPACE_DB_RELATIVE_PATH,
  withReadOnlyTxInWorker,
} from '../storage/migrate.js';
import {
  ensureDirectoriesTrackingCreated,
  fileState,
  measureTree,
  removeTree,
  syncInstalledFile,
  syncTreeBottomUpSync,
} from '../storage/stored-trees.js';
import { type ReplacedWorkspace, restoreWorkspaceRecords } from '../storage/workspace-copy.js';
import {
  projectWorkspaceGrantEndCount,
  projectWorkspaceSavedSecrets,
} from '../vault/vault-port.js';
import { workspaceVaultRestoreId } from '../vault/vault-restore-merge.js';
import { WORKSPACE_RECORDS } from '../workspace-record-families.js';
import type {
  FileWorkerRetireRestoreSlotInput,
  FileWorkerReverseWorkspaceRestoreResult,
  FileWorkerStageWorkspaceRestoreResult,
  FileWorkerSwapWorkspaceRestoreResult,
  FileWorkerVerifyPlacedRestoreResult,
  FileWorkerWorkspaceRestoreScan,
  FileWorkerWorkspaceRestoreSlotEntry,
  FileWorkerWorkspaceRestoreSlots,
} from './file-operations.js';
import {
  DATABASE_CHECK,
  isLiveLightAppBackupDbPath,
  type ServerWorkspaceBackupPurpose,
  verifyServerWorkspaceBackupSealSync,
} from './workspace-backup-bundle.js';
import { requireReadableCopy, verifyReadableBackup } from './workspace-backup-files.js';
import { verifyKeptWorkspace } from './workspace-damage.js';
import {
  type RestoreServerAuthority,
  readScopedWorkspacePolicyForRestoreInTx,
} from './workspace-restore-inventory.js';
import { workspaceRestoreAccessDigest } from './workspace-storage-operations.js';

/**
 * Builds the restore as a private tree beside the live Workspaces. It copies the backup, and then
 * every owner changes what must not come back as it was.
 */
export async function stageWorkspaceRestoreTreeAsync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly backupId: string;
  readonly w7Revision: number;
  readonly previousGeneration: number;
  readonly nextGeneration: number;
  readonly ownerUserId: string;
  readonly server: RestoreServerAuthority;
  readonly accessChangesDigest: string | undefined;
  /** Checks that the replaced live Workspace failed; empty when healthy. */
  readonly failedChecks: readonly string[];
  readonly restoredBy: { readonly userId: string; readonly requestId: string };
  readonly expectedPurposes: readonly ServerWorkspaceBackupPurpose[];
  readonly channelsBlocked: boolean;
  readonly maxAllowedBytes?: number | undefined;
}): Promise<FileWorkerStageWorkspaceRestoreResult> {
  const marker = readDataRootLayoutMarker(input.dataRoot);
  const bundleDir = resolveDataRootPath(
    input.dataRoot,
    'server',
    'backups',
    'workspaces',
    input.workspaceId,
    input.backupId
  );
  const verified = await verifyReadableBackup({
    bundleDir,
    expectedWorkspaceId: input.workspaceId,
    expectedBackupId: input.backupId,
    expectedDeploymentId: marker.deploymentId,
    expectedPurposes: input.expectedPurposes,
  });

  const workspacesDir = resolveDataRootPath(input.dataRoot, 'workspaces');
  const createdAncestors = ensureDirectoriesTrackingCreated(workspacesDir, [
    WORKSPACE_RESTORE_NAMESPACE_DIR,
    input.workspaceId,
    String(input.w7Revision),
  ]);
  const slotDir = workspaceRestoreSlotDir(input.dataRoot, input.workspaceId, input.w7Revision);
  const stageDir = workspaceRestoreCandidateDir(
    input.dataRoot,
    input.workspaceId,
    input.w7Revision
  );
  const predecessorDir = workspaceRestorePredecessorDir(
    input.dataRoot,
    input.workspaceId,
    input.w7Revision
  );
  if (
    lstatSync(stageDir, { throwIfNoEntry: false }) ||
    lstatSync(predecessorDir, { throwIfNoEntry: false })
  ) {
    throw new WorkerTaskError(
      'conflict',
      'Workspace restore slot already contains a candidate or predecessor directory.'
    );
  }
  if (lstatSync(workspacesDir).dev !== lstatSync(slotDir).dev) {
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace restore slot does not reside on the same filesystem as live Workspaces.'
    );
  }
  for (const ancestor of [...createdAncestors].reverse()) {
    syncCanonicalDirectory(dirname(ancestor));
  }

  mkdirSync(stageDir, { mode: 0o700 });
  const databasePath = workspaceGenerationPath(stageDir, input.workspaceId, input.nextGeneration);
  const { inventory, directories } = verified.manifest;
  const admittedDatabases = new Set<string>([
    PORTABLE_WORKSPACE_DB_RELATIVE_PATH,
    ...inventory.map(({ path }) => path).filter(isLiveLightAppBackupDbPath),
  ]);
  const copied = new Map<string, { readonly state: string; readonly sha256: string }>();
  let copiedBytes = 0;
  for (const entry of inventory) {
    if (!admitSealedWorkspaceBackupPath(entry.path, { kind: 'file', admittedDatabases })) {
      continue;
    }
    const isDatabase = entry.path === PORTABLE_WORKSPACE_DB_RELATIVE_PATH;
    const target = isDatabase ? `${databasePath}.creating` : join(stageDir, entry.path);
    ensureCanonicalDirectory(dirname(target));
    await verifyPrivateFileCopy(
      join(verified.bundleDir, entry.path),
      { byteLength: entry.bytes, contentDigest: entry.sha256 },
      target
    );
    chmodSync(target, isDatabase || isLiveLightAppBackupDbPath(entry.path) ? 0o600 : entry.mode);
    syncInstalledFile(target);
    if (!isDatabase)
      copied.set(entry.path, {
        state: fileState(lstatSync(target, { bigint: true })),
        sha256: entry.sha256,
      });
    copiedBytes += entry.bytes;
    if (input.maxAllowedBytes !== undefined && copiedBytes > input.maxAllowedBytes) {
      throw new WorkerTaskError(
        'storage_capacity_unavailable',
        'Workspace restore staging exceeded admitted destination capacity.'
      );
    }
  }
  for (const { path } of directories) {
    if (admitSealedWorkspaceBackupPath(path, { kind: 'directory', admittedDatabases })) {
      ensureCanonicalDirectory(join(stageDir, path));
    }
  }
  ensureWorkspaceLayoutRoot(stageDir);

  const interruptedTurnIds: string[] = [];
  const restoreState: {
    unboundReferences?: string[] | undefined;
    knowledgeSchemaChange?: WorkspaceRestoreKnowledgeSchemaChange | undefined;
    closedWorkAllowGrantIds?: readonly string[] | undefined;
    workAllowClosureAuditEventId?: string | null | undefined;
  } = {};
  const failed = new Set(input.failedChecks);
  if (!Number.isInteger(input.nextGeneration) || input.nextGeneration <= 0) {
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace restore staging requires a valid positive next database generation.'
    );
  }
  const targetGeneration = String(input.nextGeneration);
  const lostPolicyHistory = failed.has(DATABASE_CHECK) || failed.has(decisions.name);
  const gatewayHistoryFamilyName = gatewayCopy[0]!.name;
  const lostGatewayHistory = failed.has(DATABASE_CHECK) || failed.has(gatewayHistoryFamilyName);
  let serverPolicyNarrowing:
    | { readonly loss: PolicyRestoreLoss; readonly plan: PolicyRestorePlan }
    | undefined;
  if (lostPolicyHistory || lostGatewayHistory) {
    const serverPolicy = input.server.currentServerPolicy;
    if (!serverPolicy || 'unreadable' in serverPolicy) {
      throw new WorkerTaskError(
        'conflict',
        'Current Server Policy is unreadable; cannot verify continuity narrowing before swap.'
      );
    }
    const loss: PolicyRestoreLoss = {
      finite: lostPolicyHistory ? [{ kind: 'workspace', workspaceId: input.workspaceId }] : [],
      writes: lostGatewayHistory ? [{ workspaceId: input.workspaceId }] : [],
    };
    const plan = planPolicyRestoreNarrowing(serverPolicy, loss, input.workspaceId);
    if (plan.blocked.length > 0) {
      throw new WorkerTaskError(
        'conflict',
        `Server Policy rules affecting this Workspace also cover another Workspace or the Server and cannot be narrowed by a single-Workspace restore (${plan.blocked.map((s) => s.id).join(', ')}). A Server administrator must change those rules first or run a whole-deployment restore.`
      );
    }
    serverPolicyNarrowing = { loss, plan };
  }
  const liveDir = workspaceLiveDir(input.dataRoot, input.workspaceId);
  const restore = (replaced: ReplacedWorkspace | null) =>
    finishRestoredWorkspaceGeneration(databasePath, (write) => {
      const params: Parameters<typeof restoreWorkspaceRecords>[2] &
        Pick<WorkspaceRestoreWithPolicyNarrowing, 'policyRestoreNarrowing'> &
        Pick<WorkspaceRestoreWithGatewayNarrowing, 'gatewayRestoreNarrowing'> = {
        workspaceId: input.workspaceId,
        targetGeneration,
        root: stageDir,
        files: new Set(copied.keys()),
        replaced,
        liveRoot: liveDir,
        channelsBlocked: input.channelsBlocked,
        ownerUserId: input.ownerUserId,
        now: new Date().toISOString(),
        restoredBy: input.restoredBy,
        interruptedTurnIds,
        unboundReferences: undefined as string[] | undefined,
        knowledgeSchemaChange: undefined as WorkspaceRestoreKnowledgeSchemaChange | undefined,
        ...(lostPolicyHistory
          ? {
              policyRestoreNarrowing: {
                finiteLossWorkspaceIds: [input.workspaceId],
                blockedCount: 0,
                systemActorId: 'openkit-restore',
              },
            }
          : {}),
        ...(lostGatewayHistory
          ? {
              gatewayRestoreNarrowing: {
                writeLossWorkspaceIds: [input.workspaceId],
                blockedCount: 0,
              },
            }
          : {}),
      };
      write((tx) => {
        const vault = {
          copy: tx,
          current: replaced?.isReadable('Vault history') ? replaced.tx : null,
        };
        const secrets = projectWorkspaceSavedSecrets(vault);
        const grants = projectWorkspaceGrantEndCount(vault);
        if (secrets.savedSecrets === 'unknown')
          throw new WorkerTaskError('conflict', 'The saved secrets could not be verified.');
        let capturedWorkspacePolicy: unknown;
        let capturedWorkspacePolicyReadable = false;
        try {
          capturedWorkspacePolicy = readScopedWorkspacePolicyForRestoreInTx(
            tx,
            input.workspaceId
          ).document;
          capturedWorkspacePolicyReadable = true;
        } catch {
          capturedWorkspacePolicyReadable = false;
        }
        const projection = enforceWorkspaceRestoreAuthorityInTx(tx, {
          ...input.server,
          workspaceId: input.workspaceId,
          currentMembers: replaced?.isReadable('members and invitations')
            ? readWorkspaceMembershipForRestoreInTx(replaced.tx, input.workspaceId).members
            : null,
          capturedWorkspacePolicy,
          capturedWorkspacePolicyReadable,
          capturedThreadIds: new Set(
            tx
              .all<{ id: string }>(
                'SELECT id FROM control_threads WHERE workspace_id = ?',
                input.workspaceId
              )
              .map((row) => row.id)
          ),
          nowIso: params.now,
        });
        if (
          input.accessChangesDigest !== undefined &&
          input.accessChangesDigest !==
            workspaceRestoreAccessDigest(
              `sha256:${sha256CanonicalJson(projection)}`,
              secrets,
              grants
            )
        )
          throw new WorkerTaskError('conflict', 'Workspace authority changed after review.');
      });
      restoreWorkspaceRecords(WORKSPACE_RECORDS, write, params);
      restoreState.unboundReferences = params.unboundReferences;
      restoreState.knowledgeSchemaChange = params.knowledgeSchemaChange;
      if (lostPolicyHistory) {
        write((tx) => {
          const closureAudit = tx.get<{ readonly auditEventId: string }>(
            `SELECT audit_event_id AS auditEventId
             FROM audit_events
             WHERE action = 'policy.work-grant.restore-close'
             ORDER BY rowid DESC
             LIMIT 1`
          );
          if (closureAudit) {
            const closedRows = tx.all<{ readonly grantId: string }>(
              `SELECT grant_id AS grantId
               FROM work_policy_grant_closures
               WHERE audit_event_id = ? AND cause = 'authority_lost'
               ORDER BY grant_id ASC`,
              closureAudit.auditEventId
            );
            restoreState.closedWorkAllowGrantIds = closedRows.map((row) => row.grantId);
            restoreState.workAllowClosureAuditEventId = closureAudit.auditEventId;
          } else {
            restoreState.closedWorkAllowGrantIds = [];
            restoreState.workAllowClosureAuditEventId = null;
          }
        });
      }
    });
  if (!failed.has(DATABASE_CHECK)) {
    withReadOnlyTxInWorker(
      workspaceGenerationPath(liveDir, input.workspaceId, input.previousGeneration),
      (tx) =>
        restore({
          tx,
          root: liveDir,
          isReadable: (familyName) => !failed.has(familyName),
        })
    );
  } else restore(null);

  // The deepest directories come first, because a directory of the person can be read-only.
  for (const { path, mode } of [...directories].sort((a, b) => b.path.length - a.path.length)) {
    if (admitSealedWorkspaceBackupPath(path, { kind: 'directory', admittedDatabases })) {
      chmodSync(join(stageDir, path), mode);
    }
  }
  syncTreeBottomUpSync(stageDir);
  syncCanonicalDirectory(slotDir);

  const staged = measureTree(stageDir, {
    unchanged: (path, state) => {
      const file = copied.get(path);
      return file?.state === state ? file.sha256 : undefined;
    },
  });
  return {
    stageDir,
    inventoryDigest: staged.digest,
    totalBytes: staged.totalBytes,
    fileCount: staged.files.length,
    interruptedTurnIds,
    vault: {
      unboundReferenceIds: restoreState.unboundReferences ?? [],
      ...(failed.has(DATABASE_CHECK) || failed.has('Vault history')
        ? {
            confirmation: {
              restoreId: workspaceVaultRestoreId(
                input.workspaceId,
                input.restoredBy.userId,
                input.restoredBy.requestId
              ),
              backupStartedAt: verified.manifest.createdAt,
              warning: `Credential changes after ${verified.manifest.createdAt} are unknown. Check each credential before you give it a permission again.`,
            },
          }
        : {}),
    },
    ...(restoreState.knowledgeSchemaChange !== undefined
      ? { knowledgeSchemaChange: restoreState.knowledgeSchemaChange }
      : {}),
    ...(restoreState.closedWorkAllowGrantIds !== undefined
      ? { closedWorkAllowGrantIds: restoreState.closedWorkAllowGrantIds }
      : {}),
    ...(restoreState.workAllowClosureAuditEventId !== undefined
      ? { workAllowClosureAuditEventId: restoreState.workAllowClosureAuditEventId }
      : {}),
    ...(serverPolicyNarrowing !== undefined ? { serverPolicyNarrowing } : {}),
  };
}

/**
 * Reads the restore at the place of the live Workspace, before Core serves it: it is the tree that
 * the restore built, and its owners can read every record in it. (A-STO-57)
 */
export async function verifyPlacedWorkspaceRestore(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly backupId: string;
  readonly w7Revision: number;
  readonly predecessorGeneration: number;
  readonly nextGeneration: number;
  readonly expectedManifestDigest: string;
  readonly expectedInventoryDigest: string;
  readonly expectedPurposes: readonly ServerWorkspaceBackupPurpose[];
}): Promise<FileWorkerVerifyPlacedRestoreResult> {
  const { dataRoot, workspaceId, w7Revision } = input;
  const { manifest } = verifyServerWorkspaceBackupSealSync({
    bundleDir: resolveDataRootPath(
      dataRoot,
      'server',
      'backups',
      'workspaces',
      workspaceId,
      input.backupId
    ),
    expectedWorkspaceId: workspaceId,
    expectedBackupId: input.backupId,
    expectedDeploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
    expectedPurposes: input.expectedPurposes,
    expectedManifestDigest: input.expectedManifestDigest,
  });

  const liveDir = workspaceLiveDir(dataRoot, workspaceId);
  assertCanonicalDirectory(liveDir);
  const placed = measureTree(liveDir);
  if (placed.digest !== input.expectedInventoryDigest) {
    throw new WorkerTaskError(
      'recovery_required',
      'The restored Workspace is not the one that the restore built.'
    );
  }
  const databasePath = workspaceGenerationPath(liveDir, workspaceId, input.nextGeneration);
  await requireReadableCopy(
    {
      workspaceId,
      root: liveDir,
      databasePath,
      files: placed.files.map(({ path }) => path),
      restored: true,
    },
    manifest.omissions
  );

  const live = lstatSync(liveDir, { bigint: true });
  const database = lstatSync(databasePath, { bigint: true });
  // A damaged Workspace can have lost its database.
  const replaced = lstatSync(
    workspaceGenerationPath(
      workspaceRestorePredecessorDir(dataRoot, workspaceId, w7Revision),
      workspaceId,
      input.predecessorGeneration
    ),
    { bigint: true, throwIfNoEntry: false }
  );
  return {
    placedInventoryDigest: placed.digest,
    fileCount: placed.files.length,
    totalBytes: placed.totalBytes,
    placementProof: {
      w7Revision,
      sourceManifestDigest: input.expectedManifestDigest,
      placedInventoryDigest: placed.digest,
      liveDev: live.dev.toString(),
      liveIno: live.ino.toString(),
      dbDev: database.dev.toString(),
      dbIno: database.ino.toString(),
      dbSize: Number(database.size),
      predecessorDbDev: replaced?.dev.toString() ?? null,
      predecessorDbIno: replaced?.ino.toString() ?? null,
    },
  };
}

/** Whether something is at a place where the restore puts whole trees. It must be a directory. */
function hasTree(path: string, device: number): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== device)
    throw new WorkerTaskError('recovery_required', 'A Workspace restore path is unsafe.');
  assertCanonicalDirectory(path);
  return true;
}

/** A missing revision is meaningful only below real directories on the Workspace device. */
function hasRestoreSlot(slot: string, device: number): boolean {
  const workspace = dirname(slot);
  const root = dirname(workspace);
  return (
    hasTree(dirname(root), device) &&
    hasTree(root, device) &&
    hasTree(workspace, device) &&
    hasTree(slot, device)
  );
}

export function swapWorkspaceRestoreRootsSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly w7Revision: number;
  readonly previousGeneration: number;
  readonly nextGeneration: number;
}): FileWorkerSwapWorkspaceRestoreResult {
  const workspacesDir = resolveDataRootPath(input.dataRoot, 'workspaces');
  const slotDir = workspaceRestoreSlotDir(input.dataRoot, input.workspaceId, input.w7Revision);
  const liveDir = workspaceLiveDir(input.dataRoot, input.workspaceId);
  const stageDir = workspaceRestoreCandidateDir(
    input.dataRoot,
    input.workspaceId,
    input.w7Revision
  );
  const predecessorDir = workspaceRestorePredecessorDir(
    input.dataRoot,
    input.workspaceId,
    input.w7Revision
  );
  const device = lstatSync(workspacesDir).dev;
  if (!hasRestoreSlot(slotDir, device) || !hasTree(stageDir, device) || !hasTree(liveDir, device))
    throw new WorkerTaskError('recovery_required', 'A tree of the Workspace restore is missing.');
  if (hasTree(predecessorDir, device))
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace restore predecessor location is already occupied.'
    );
  // Two whole-root atomic renames on the same filesystem, syncing both parents after EACH rename.
  renameSync(liveDir, predecessorDir);
  syncCanonicalDirectory(workspacesDir);
  syncCanonicalDirectory(slotDir);

  renameSync(stageDir, liveDir);
  syncCanonicalDirectory(workspacesDir);
  syncCanonicalDirectory(slotDir);

  return { liveDir, predecessorDir };
}

/**
 * Puts back the Workspace that a stopped restore was about to replace. With `inspectOnly` it moves
 * nothing, and only tells whether it could.
 */
export function inspectAndReverseWorkspaceRestoreSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly w7Revision: number;
  readonly predecessorGeneration: number;
  readonly candidateGeneration: number;
  readonly inspectOnly?: boolean | undefined;
}): FileWorkerReverseWorkspaceRestoreResult {
  const workspacesDir = resolveDataRootPath(input.dataRoot, 'workspaces');
  const slotDir = workspaceRestoreSlotDir(input.dataRoot, input.workspaceId, input.w7Revision);
  const liveDir = workspaceLiveDir(input.dataRoot, input.workspaceId);
  const stageDir = workspaceRestoreCandidateDir(
    input.dataRoot,
    input.workspaceId,
    input.w7Revision
  );
  const predecessorDir = workspaceRestorePredecessorDir(
    input.dataRoot,
    input.workspaceId,
    input.w7Revision
  );
  const device = lstatSync(workspacesDir).dev;
  const hasSlot = hasRestoreSlot(slotDir, device);
  const hasLive = hasTree(liveDir, device);
  const hasCandidateStage = hasSlot && hasTree(stageDir, device);
  const candidateDatabase = workspaceGenerationPath(
    liveDir,
    input.workspaceId,
    input.candidateGeneration
  );
  const candidateIsLive =
    hasLive && lstatSync(candidateDatabase, { throwIfNoEntry: false }) !== undefined;
  const move = (from: string, to: string) => {
    renameSync(from, to);
    syncCanonicalDirectory(workspacesDir);
    syncCanonicalDirectory(slotDir);
  };

  // Only the swap fills the place of the predecessor, so without one nothing was moved. The place
  // tells which tree it is, also when its database is damaged.
  if (!hasSlot || !hasTree(predecessorDir, device)) {
    if (!hasLive || candidateIsLive)
      throw new WorkerTaskError(
        'recovery_required',
        `Contradictory Workspace restore layout for ${input.workspaceId} at W7 revision ${input.w7Revision}.`
      );
    if (input.inspectOnly) return { outcome: 'reversible', hasCandidateStage };
    syncCanonicalDirectory(workspacesDir);
    if (hasSlot) syncCanonicalDirectory(slotDir);
    return { outcome: 'predecessor-at-live', hasCandidateStage };
  }
  const candidateMoves = candidateIsLive && !hasCandidateStage;
  if (!candidateMoves && (hasLive || !hasCandidateStage))
    // Nobody can tell what belongs where. Everything stays for an inspection.
    throw new WorkerTaskError(
      'recovery_required',
      `Contradictory Workspace restore layout for ${input.workspaceId} at W7 revision ${input.w7Revision}.`
    );
  if (input.inspectOnly) return { outcome: 'reversible', hasCandidateStage: true };
  if (candidateMoves) move(liveDir, stageDir);
  move(predecessorDir, liveDir);
  return { outcome: 'predecessor-at-live', hasCandidateStage: true };
}

/**
 * Removes what a restore no longer needs. The replaced Workspace can hold work that no backup has, so
 * its kept copy is read again in full first, and the replaced Workspace stays when that fails.
 */
export async function retireWorkspaceRestoreSlot(
  input: FileWorkerRetireRestoreSlotInput
): Promise<void> {
  const workspacesDir = resolveDataRootPath(input.dataRoot, 'workspaces');
  const wsDev = lstatSync(workspacesDir).dev;
  const restoreRoot = join(workspacesDir, WORKSPACE_RESTORE_NAMESPACE_DIR);
  const wsRestoreDir = join(restoreRoot, input.workspaceId);
  const slotDir = workspaceRestoreSlotDir(input.dataRoot, input.workspaceId, input.w7Revision);
  const victimDir =
    input.victim === 'predecessor'
      ? workspaceRestorePredecessorDir(input.dataRoot, input.workspaceId, input.w7Revision)
      : workspaceRestoreCandidateDir(input.dataRoot, input.workspaceId, input.w7Revision);

  if (!hasRestoreSlot(slotDir, wsDev)) return;
  if (hasTree(victimDir, wsDev)) {
    if (input.victim === 'predecessor') {
      if (!input.kept.admission || !input.kept.manifestDigest)
        throw new WorkerTaskError(
          'recovery_required',
          'The recorded kept copy cannot be identified.'
        );
      await verifyKeptWorkspace(input);
    }
    removeTree(victimDir);
    syncCanonicalDirectory(slotDir);
  }

  // Prune empty slot and empty per-Workspace restore parent cleanly.
  if (readdirSync(slotDir).length === 0) {
    rmdirSync(slotDir);
    syncCanonicalDirectory(wsRestoreDir);
  }
  if (
    lstatSync(wsRestoreDir, { throwIfNoEntry: false }) &&
    readdirSync(wsRestoreDir).length === 0
  ) {
    rmdirSync(wsRestoreDir);
    syncCanonicalDirectory(restoreRoot);
  }
}

function inspectSlotChild(path: string, device: number): boolean | null {
  try {
    return hasTree(path, device);
  } catch {
    // Only the child is unknown. An invalid or unreadable namespace is still an error.
    return null;
  }
}

function restoreNamespace(dataRoot: string) {
  const root = resolveDataRootPath(dataRoot, 'workspaces', WORKSPACE_RESTORE_NAMESPACE_DIR);
  const workspaces = lstatSync(dirname(root));
  if (!workspaces.isDirectory())
    throw new WorkerTaskError('recovery_required', 'The Workspaces directory is unsafe.');
  if (!hasTree(root, workspaces.dev)) return null;
  // A shared failure cannot be attributed to the first Workspace below it.
  accessSync(root, constants.R_OK | constants.X_OK);
  return { root, device: workspaces.dev };
}

function readRestoreSlots(
  { root, device }: { readonly root: string; readonly device: number },
  workspaceId: string,
  listed: boolean
): FileWorkerWorkspaceRestoreSlotEntry[] {
  const wsDir = join(root, workspaceId);
  if (!hasTree(wsDir, device)) {
    if (!listed) return [];
    throw new WorkerTaskError(
      'recovery_required',
      'The Workspace restore directory changed during inspection.'
    );
  }
  const slots: FileWorkerWorkspaceRestoreSlotEntry[] = [];
  for (const revision of readdirSync(wsDir).sort(compareCodeUnits)) {
    const w7Revision = Number(revision);
    const slotDir = join(wsDir, revision);
    if (!/^[1-9]\d*$/.test(revision) || !Number.isSafeInteger(w7Revision))
      throw new WorkerTaskError('recovery_required', 'The restore slot cannot be inspected.');
    // The revision name was observed. Never follow an invalid slot to inspect its children.
    const directory = inspectSlotChild(slotDir, device);
    slots.push({
      workspaceId,
      w7Revision,
      hasCandidate: directory ? inspectSlotChild(join(slotDir, 'candidate'), device) : null,
      hasPredecessor: directory ? inspectSlotChild(join(slotDir, 'predecessor'), device) : null,
    });
  }
  return slots;
}

export function listWorkspaceRestoreSlotsSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
}): FileWorkerWorkspaceRestoreSlots {
  if (!isEntityId('ws', input.workspaceId))
    throw new WorkerTaskError('recovery_required', 'The Workspace restore owner is invalid.');
  const namespace = restoreNamespace(input.dataRoot);
  if (!namespace) return [];
  try {
    return readRestoreSlots(namespace, input.workspaceId, false);
  } catch {
    // The shared root and owner are trusted, but no revision list can be asserted.
    return null;
  }
}

/** A-FLT-68. Shared enumeration must succeed, but each Workspace owns its own layout. */
export function scanWorkspaceRestoreSlotsSync(dataRoot: string): FileWorkerWorkspaceRestoreScan {
  const failures: { workspaceId: string; message: string }[] = [];
  const slots: FileWorkerWorkspaceRestoreSlotEntry[] = [];
  const namespace = restoreNamespace(dataRoot);
  if (namespace) {
    for (const workspaceId of readdirSync(namespace.root).sort(compareCodeUnits)) {
      if (!isEntityId('ws', workspaceId))
        throw new WorkerTaskError(
          'recovery_required',
          'The restore directory contains an unknown owner.'
        );
      try {
        const found = readRestoreSlots(namespace, workspaceId, true);
        if (found.some((slot) => slot.hasCandidate === null || slot.hasPredecessor === null))
          failures.push({
            workspaceId,
            message: 'The contents of a Workspace restore slot cannot be inspected.',
          });
        else {
          for (const slot of found) slots.push(slot);
        }
      } catch (cause) {
        failures.push({
          workspaceId,
          message:
            cause instanceof WorkerTaskError
              ? cause.message
              : 'The Workspace restore directory cannot be inspected.',
        });
      }
    }
  }
  return { failures, slots };
}
