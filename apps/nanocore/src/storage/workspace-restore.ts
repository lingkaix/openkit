import { randomUUID } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import {
  type WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS,
  WorkspaceSnapshotReportSchema,
} from '@openkit/app-api-schemas';
import { compareCodeUnits } from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import {
  createPrivateMetadataDirectory,
  ensureCanonicalDirectory,
  publishCanonicalPath,
  publishDurableFile,
  readCanonicalPathIdentity,
  removePrivateTree,
  syncCanonicalDirectory,
  syncCanonicalTreeAsync,
} from '@openkit/storage';
import { z } from 'zod';
import { invalidateWorkspaceMembershipSnapshot } from '../auth/identity-port.js';
import type { FsStore } from '../lib/store.js';
import type { OperationInvocationDependencies } from '../operation-composition.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { workspaceGenerationPath } from './fs-layout.js';
import {
  FileAdmissionError,
  inspectWorkspaceSnapshot,
  invokeWorkspaceRecoveryOperation,
  readWorkspaceBackupManifest,
  readWorkspaceRecoveryBlockers,
  stageWorkspaceBackup,
  WORKSPACE_BACKUP_POLICY,
  type WorkspaceBackupStageInput,
  workspaceSnapshotOperationPolicy,
} from './workspace-backup.js';
import {
  readWorkspaceSnapshotMetadata,
  WORKSPACE_BACKUP_MANIFEST_FILE,
  type WorkspaceBackupManifest,
} from './workspace-backup-bundle.js';
import { nativeProductScope } from './workspace-file-records.js';
import {
  type Actor,
  commitWorkspaceLifecycle,
  deleteArchived,
  getControlStoreWorkerClient,
  isCanonicalUserActive,
  planWorkspaceGoalStopsAtRoot,
  preflightWorkspaceGeneration,
  readDataRootLayoutMarker,
  readWorkspaceDrainCensusAtRoot,
  readWorkspaceLifecycle,
  readWorkspaceLifecycleReceipt,
  readWorkspaceRestoreInventory,
  reapPublishedWorkspacePredecessor,
  recordWorkspaceRestoreCandidate,
  runWorkspaceLifecycleExclusive,
  workspaceLifecycleConflict,
} from './workspace-lifecycle.js';
import {
  abandonWorkspaceCapture,
  inspectWorkspaceRecoveryAtCore,
  readWorkspaceCaptureRecoveryAtCore,
} from './workspace-move.js';
import { validateWorkspaceMoveMapping } from './workspace-move-mapping.js';
import {
  isMoveTargetKey,
  type MoveTarget,
  type MoveW1Receipt,
  signMoveW1Receipt,
  verifyMoveW1Receipt,
} from './workspace-move-receipt.js';
import type { WorkspaceRecoveryCliArgs } from './workspace-recovery-cli.js';
import {
  WORKSPACE_RECOVERY_ERROR_CODES,
  WorkspaceRecoveryError,
} from './workspace-recovery-error.js';
import {
  finishRecoveryExecution,
  listRecoveryExecutions,
  type OfflineRecoveryAuthority,
  type ReadStoppedWorkspaceTaskEvidence,
  readRecoveryExecution,
  recoveryReport,
  refuseRecovery,
  resumeWorkspaceCaptureOwner,
  withRecoveryRoot,
} from './workspace-recovery-journal.js';
import {
  captureRestorePredecessor,
  type RestoreInventory,
  RestoreInventorySchema,
  reapRestoreInventory,
  restoreDatabaseSuffixes,
  restoreInventoryCommand,
  restoreStagePath,
  verifyRestoreCandidate,
} from './workspace-restore-inventory.js';

type WorkspaceSnapshotReport = import('zod').infer<typeof WorkspaceSnapshotReportSchema>;
const moveRollbackReceipt = z.strictObject({ refusal: z.enum(WORKSPACE_RECOVERY_ERROR_CODES) });

function restoreCommitUnknown(error: unknown): boolean {
  return error instanceof Error && 'commit' in error && error.commit === 'unknown';
}

function parseRestoreReceipt(receipt: string): WorkspaceSnapshotReport {
  const result: unknown = JSON.parse(receipt);
  const rollback = moveRollbackReceipt.safeParse(result);
  if (rollback.success) refuseRecovery(rollback.data.refusal);
  return WorkspaceSnapshotReportSchema.parse(result);
}

/** Signs only the target's original committed MOVE W1 receipt. */
export async function readSignedMoveW1Receipt(
  dataRoot: string,
  workspaceId: string,
  requestId: string,
  signingKey: Buffer
): Promise<MoveW1Receipt> {
  return withRecoveryRoot(dataRoot, async (coreDb) => {
    const retained = readWorkspaceLifecycleReceipt(
      { coreDb, workspaceId },
      'workspace.backup-restore',
      requestId
    );
    if (!retained) refuseRecovery('recovery-required');
    const original = parseRestoreReceipt(retained);
    if (
      original.command !== 'move-in' ||
      original.disposition !== 'imported' ||
      !original.capture ||
      original.workspaceId !== workspaceId
    )
      refuseRecovery('request-conflict');
    return signMoveW1Receipt(
      {
        deploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
        requestId,
        workspaceId,
        manifestDigest: original.capture.manifestDigest,
        generation: 1,
      },
      signingKey
    );
  });
}

type TargetArgs = Extract<WorkspaceRecoveryCliArgs, { command: 'restore' | 'move-in' }>;
export type WorkspaceTargetRecoveryInput = TargetArgs & {
  readonly expectedRelease: WorkspaceBackupManifest['release'];
  readonly snapshotSource?: WorkspaceBackupStageInput['snapshotSource'];
};

function refuseRestorePredecessor(
  fact: ReturnType<typeof readWorkspaceLifecycle>,
  offline: boolean
): never {
  if (fact?.state === 'active') {
    const message = 'Use workspace.archive to archive the Active Workspace before restoring it.';
    if (offline) throw new WorkspaceRecoveryError('recovery-required', message);
    throw workspaceLifecycleConflict(message);
  }
  throw workspaceLifecycleConflict(
    'Workspace restore requires an Archived predecessor without pending deletion.'
  );
}

async function entryInfo(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function entryExists(path: string): Promise<boolean> {
  return !!(await entryInfo(path));
}

async function listRelativeFiles(
  root: string,
  current = root
): Promise<
  Array<{
    readonly path: string;
    readonly bytes: number;
    readonly mode: number;
    readonly sha256: string;
  }>
> {
  const results: Array<{
    readonly path: string;
    readonly bytes: number;
    readonly mode: number;
    readonly sha256: string;
  }> = [];
  for (const name of await readdir(current)) {
    const full = join(current, name);
    const info = await lstat(full);
    if (info.isDirectory()) {
      results.push(...(await listRelativeFiles(root, full)));
    } else if (info.isFile()) {
      const content = await readFile(full);
      results.push({
        path: relative(root, full).replaceAll('\\', '/'),
        bytes: info.size,
        mode: info.mode & 0o777,
        sha256: `sha256:${sha256Hex(content)}`,
      });
    }
  }
  return results;
}

async function prepareInventory(
  dataRoot: string,
  input: Omit<RestoreInventory, 'stageIdentity' | 'candidate'>
) {
  const stage = restoreStagePath(dataRoot, input);
  await createPrivateMetadataDirectory(stage);
  const stageIdentity = await readCanonicalPathIdentity(stage);
  syncCanonicalDirectory(dirname(stage));
  return RestoreInventorySchema.parse({ ...input, stageIdentity });
}

async function placeRestoreCandidate(
  owner: Parameters<typeof commitWorkspaceLifecycle>[0],
  freeze: Parameters<typeof commitWorkspaceLifecycle>[1],
  inventory: RestoreInventory,
  candidate: string,
  result: WorkspaceSnapshotReport,
  currentAuthority: () => void,
  activeTargetMemberIds?: string[]
): Promise<RestoreInventory> {
  const dataRoot = owner.coreDb.dataRoot;
  const root = join(dataRoot, 'workspaces', owner.workspaceId);
  const targetDbPath = workspaceGenerationPath(root, owner.workspaceId, inventory.generation);
  for (const suffix of restoreDatabaseSuffixes) {
    if (await entryExists(targetDbPath + suffix)) refuseRecovery('candidate-conflict');
  }
  if ((await readdir(join(candidate, 'db'))).some((name) => name !== 'workspace.sqlite'))
    refuseRecovery('candidate-conflict');
  const placements: { source: string; destination: string }[] = [];
  const files: NonNullable<RestoreInventory['candidate']>['files'] = [];
  for (const entry of await listRelativeFiles(candidate)) {
    const path = entry.path === 'db/workspace.sqlite' ? relative(root, targetDbPath) : entry.path;
    const destination = join(root, path);
    const source = join(candidate, entry.path);
    const file = { path, bytes: entry.bytes, sha256: entry.sha256 };
    if (await entryExists(destination)) {
      if (!inventory.predecessor || destination === targetDbPath)
        refuseRecovery('candidate-conflict');
      files.push(file);
      continue;
    }
    if (inventory.predecessor && (path.startsWith('config/') || path.startsWith('light-apps/')))
      refuseRecovery('safety-unproved');
    ensureCanonicalDirectory(dirname(destination));
    const identity = await readCanonicalPathIdentity(source);
    const parent = await readCanonicalPathIdentity(dirname(destination));
    if (!identity || !parent) refuseRecovery('candidate-conflict');
    files.push({ ...file, owned: { identity, parent } });
    placements.push({ source, destination });
  }
  await syncCanonicalTreeAsync(candidate);
  const predecessor = await captureRestorePredecessor(dataRoot, inventory);
  const proved = RestoreInventorySchema.parse({
    ...inventory,
    candidate: {
      result,
      files,
      ...(predecessor && { predecessor }),
      ...(activeTargetMemberIds && { activeTargetMemberIds }),
    },
  });
  await recordWorkspaceRestoreCandidate(owner, freeze, proved, currentAuthority);
  for (const { source, destination } of placements) publishCanonicalPath(source, destination, true);
  return proved;
}

async function publishRestoreInventory(
  owner: Parameters<typeof commitWorkspaceLifecycle>[0],
  freeze: Parameters<typeof commitWorkspaceLifecycle>[1],
  restoring: Parameters<typeof commitWorkspaceLifecycle>[3],
  inventory: RestoreInventory,
  currentAuthority: () => void,
  actor?: Actor
): Promise<WorkspaceSnapshotReport> {
  if (
    restoring.state !== 'restoring' ||
    restoring.generation !== inventory.predecessor ||
    !inventory.candidate ||
    (inventory.predecessor !== null && !inventory.candidate.predecessor) ||
    !(await verifyRestoreCandidate(owner.coreDb.dataRoot, inventory))
  )
    refuseRecovery('recovery-required');
  await reapRestoreInventory(owner.coreDb.dataRoot, inventory, true);
  const result = inventory.candidate.result;
  await commitWorkspaceLifecycle(owner, freeze, 'W1', restoring, {
    ...(actor ? { actor } : {}),
    currentAuthority: () => {
      currentAuthority();
      if (inventory.deadline <= Date.now()) refuseRecovery('recovery-required');
    },
    generation: inventory.generation,
    releaseInventory: inventory,
    receipt: {
      command: 'workspace.backup-restore',
      requestId: inventory.requestId,
      inputHash: inventory.inputHash,
      result: JSON.stringify(result),
    },
  });
  return result;
}

function restoreRequestHash(input: {
  readonly workspaceId: string;
  readonly backupId: string;
  readonly acknowledgeLostSafety: boolean;
}): string {
  return `sha256:${sha256CanonicalJson({
    workspaceId: input.workspaceId,
    backupId: input.backupId,
    acknowledgeLostSafety: input.acknowledgeLostSafety,
  })}`;
}

/** Stages a verified backup into a new generation (W7 -> stage generation+1 -> W1; W2 on rollback). */
export async function restoreArchivedWorkspace(
  owned: Pick<
    ReturnType<typeof workspaceSnapshotOperationPolicy>,
    'dataRoot' | 'coreDb' | 'currentAuthority' | 'verification'
  > & {
    readonly actor?: Actor;
    readonly store?: FsStore;
    readonly sourceBundle?: string;
    readonly readStoppedTaskEvidence?: ReadStoppedWorkspaceTaskEvidence;
  },
  input: {
    readonly workspaceId: string;
    readonly backupId: string;
    readonly requestId: string;
    readonly acknowledgeLostSafety: boolean;
  }
): Promise<WorkspaceSnapshotReport> {
  const { workspaceId, backupId } = input;
  const { dataRoot, coreDb, actor } = owned;
  const owner = { ...owned, workspaceId };
  owned.currentAuthority();
  const inputHash = restoreRequestHash(input);
  const readReceipt = () => {
    try {
      return readWorkspaceLifecycleReceipt(
        owner,
        'workspace.backup-restore',
        input.requestId,
        inputHash
      );
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'request-conflict')
        refuseRecovery('request-conflict');
      throw error;
    }
  };
  const offline = owned.sourceBundle !== undefined;
  if (!readReceipt()) {
    const current = readWorkspaceLifecycle(coreDb.sqlite, workspaceId);
    if (current?.state !== 'archived') refuseRestorePredecessor(current, offline);
  }

  return runWorkspaceLifecycleExclusive(owner, async (freeze) => {
    owned.currentAuthority();
    const replay = readReceipt();
    await reapPublishedWorkspacePredecessor(owner, freeze);
    if (replay) {
      const result = parseRestoreReceipt(replay);
      if (
        owned.sourceBundle &&
        result.capture?.manifestDigest !==
          `sha256:${sha256Hex(await readFile(join(owned.sourceBundle, WORKSPACE_BACKUP_MANIFEST_FILE)))}`
      )
        refuseRecovery('request-conflict');
      return result;
    }
    const predecessor = readWorkspaceLifecycle(coreDb.sqlite, workspaceId);
    if (
      predecessor?.state !== 'archived' ||
      predecessor.generation === null ||
      predecessor.deleteAfter
    )
      refuseRestorePredecessor(predecessor, offline);

    const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
    const snapshotSource = owned.sourceBundle
      ? undefined
      : {
          dataRoot,
          source: { kind: 'local-snapshot' as const, workspaceId, backupId },
        };
    const bundleRoot =
      owned.sourceBundle ?? join(dataRoot, 'server/backups/workspaces', workspaceId, backupId);
    const manifest = owned.sourceBundle
      ? readWorkspaceBackupManifest(bundleRoot)
      : (
          await readWorkspaceSnapshotMetadata({
            ...WORKSPACE_BACKUP_POLICY,
            dataRoot,
            workspaceId,
            backupId,
          })
        ).manifest;
    if (manifest.sourceDeploymentId !== deploymentId) refuseRecovery('deployment-mismatch');
    if (manifest.purpose !== 'backup') refuseRecovery('safety-unproved');
    if (manifest.accounts.ownerId !== predecessor.ownerId)
      throw new WorkspaceRecoveryError(
        'safety-unproved',
        'This backup belongs to a previous Workspace owner.'
      );
    if (
      manifest.requiredFeatures.some(
        (feature) => !owned.verification.supportedRequiredFeatures.includes(feature)
      )
    )
      throw new WorkspaceRecoveryError(
        'safety-unproved',
        'This backup requires a feature unavailable for overwrite restore.'
      );

    owned.currentAuthority();
    const generation = predecessor.generation + 1;
    const root = join(dataRoot, 'workspaces', workspaceId);
    const targetDbPath = workspaceGenerationPath(root, workspaceId, generation);
    const stage = restoreStagePath(dataRoot, input);
    if ((await entryExists(stage)) || (await entryExists(targetDbPath)))
      refuseRecovery('candidate-conflict');

    const inventoryBytes = manifest.inventory.reduce((sum, entry) => sum + BigInt(entry.bytes), 0n);
    try {
      owned.verification.admission
        .reserve({
          stagingBytes: inventoryBytes,
          extractionBytes: inventoryBytes,
          derivativeBytes: 0n,
          publicationBytes: 0n,
        })
        .release();
    } catch (error) {
      if (error instanceof FileAdmissionError) refuseRecovery('capacity-exceeded');
      throw error;
    }

    preflightWorkspaceGeneration(owner);
    ensureCanonicalDirectory(dirname(stage));
    const inventory = await prepareInventory(dataRoot, {
      workspaceId,
      requestId: input.requestId,
      inputHash,
      predecessor: predecessor.generation,
      generation,
      deadline: Date.now() + 120_000,
      blobDigests: [...new Set(manifest.inventory.map((entry) => entry.sha256))],
    });
    const deadline = performance.now() + 120_000;
    // Frozen W7 commits the original retention root before any candidate bytes are prepared.
    const restoring = await commitWorkspaceLifecycle(owner, freeze, 'W7', predecessor, {
      ...(actor ? { actor } : {}),
      currentAuthority: owned.currentAuthority,
      receipt: {
        command: restoreInventoryCommand,
        requestId: workspaceId,
        inputHash,
        result: JSON.stringify(inventory),
      },
    }).catch(async (error: unknown) => {
      if (!restoreCommitUnknown(error) && !readWorkspaceRestoreInventory(owner))
        await reapRestoreInventory(dataRoot, inventory, false);
      throw error;
    });
    try {
      const candidate = join(stage, 'workspaces', workspaceId);
      ensureCanonicalDirectory(dirname(candidate));
      const staged = await stageWorkspaceBackup({
        ...owned.verification,
        bundleRoot,
        ...(snapshotSource ? { snapshotSource } : {}),
        candidateRoot: candidate,
        expectedWorkspaceId: workspaceId,
        expectedSourceDeploymentId: deploymentId,
        purpose: 'backup',
      });

      const client = getControlStoreWorkerClient();
      const scope = nativeProductScope(stage, { kind: 'workspace', workspaceId });
      publishCanonicalPath(join(candidate, 'db', 'workspace.sqlite'), scope.path);
      const database = `workspace:${scope.path}`;
      client.setFileStorageAdmission(stage, owned.verification.admission.forPath(candidate));
      await client.open({
        database,
        path: scope.path,
        dataRoot: stage,
        create: false,
        initialize: 'workspace',
        productOwner: scope.owner,
        contentMount: scope.contentMount,
      });
      try {
        const safety = await client.recoverySafety(database, {
          workspaceId,
          sourceDataRoot: dataRoot,
          reuseWorkspaceFiles: true,
        });
        if (safety !== 'preserved') refuseRecovery('safety-unproved');
        await client.recoveryCleanup(database, {
          workspaceId,
          action: 'workspace.restore',
          preparation: {
            now: new Date().toISOString(),
            requiredFeatures: staged.manifest.requiredFeatures,
            restricted: false,
            ownerId: predecessor.ownerId,
            memberMappings: [],
          },
          summary: JSON.stringify({ backupId, manifestDigest: staged.report.manifestDigest }),
        });
        for (;;) {
          if (performance.now() > deadline) refuseRecovery('recovery-required');
          if (await client.recoveryHistory(database, workspaceId)) break;
        }
        const goals = planWorkspaceGoalStopsAtRoot(owner, actor, stage);
        for (const goal of goals) {
          if (performance.now() > deadline) refuseRecovery('recovery-required');
          owned.currentAuthority();
          if ((await client.goal(database, goal)).refusal) refuseRecovery('safety-unproved');
        }
      } finally {
        await client.close(database);
      }

      let drainCensus = readWorkspaceDrainCensusAtRoot(coreDb, stage, workspaceId);
      if (drainCensus.length && owned.readStoppedTaskEvidence) {
        try {
          drainCensus = await owned.readStoppedTaskEvidence((readNativeEvidence) =>
            readWorkspaceDrainCensusAtRoot(coreDb, stage, workspaceId, readNativeEvidence)
          );
        } catch {
          refuseRecovery('safety-unproved');
        }
      }
      if (drainCensus.length) refuseRecovery('safety-unproved');

      {
        const coreScope = nativeProductScope(dataRoot, { kind: 'server' });
        const coreDatabase = `core:${coreScope.path}`;
        await client.open({
          database: coreDatabase,
          path: coreScope.path,
          dataRoot,
          create: false,
          initialize: 'core',
          productOwner: coreScope.owner,
          contentMount: coreScope.contentMount,
        });
        await client.coreSharing(coreDatabase, {
          command: 'workspace.membership.reconcile-restore',
          targetWorkspaceId: workspaceId,
          candidateDbPath: scope.path,
          nowIso: new Date().toISOString(),
        });
      }

      const portablePath = join(candidate, 'db', 'workspace.sqlite');
      publishCanonicalPath(scope.path, portablePath);
      if (performance.now() > deadline) refuseRecovery('recovery-required');
      const result = WorkspaceSnapshotReportSchema.parse(
        recoveryReport('restore', 'restored', staged.report)
      );
      const proved = await placeRestoreCandidate(
        owner,
        freeze,
        inventory,
        candidate,
        result,
        owned.currentAuthority
      );
      await publishRestoreInventory(
        owner,
        freeze,
        restoring,
        proved,
        owned.currentAuthority,
        actor
      );
      invalidateWorkspaceMembershipSnapshot(dataRoot, workspaceId);
      return result;
    } catch (error) {
      const committed = readReceipt();
      if (committed) {
        owned.currentAuthority();
        return parseRestoreReceipt(committed);
      }
      if (restoreCommitUnknown(error)) throw error;
      const latest = readWorkspaceLifecycle(coreDb.sqlite, workspaceId);
      const retained = readWorkspaceRestoreInventory(owner);
      if (
        latest?.state === 'restoring' &&
        latest.revision === restoring.revision &&
        retained?.requestId === inventory.requestId
      ) {
        preflightWorkspaceGeneration(owner);
        await reapRestoreInventory(dataRoot, retained, false);
        await commitWorkspaceLifecycle(owner, freeze, 'W2', restoring, {
          releaseInventory: retained,
        });
      }
      throw error;
    }
  });
}

/** Imports a MOVE bundle onto a fresh target Workspace (Restoring -> stage g1 -> W1 read-back; W3 on failure). */
export async function moveInWorkspaceBackup(input: {
  readonly dataRoot: string;
  readonly bundleRoot: string;
  readonly requestId: string;
  readonly targetOwnerId: string;
  readonly memberMappings: readonly {
    readonly sourceAccountId: string;
    readonly targetAccountId: string;
  }[];
  readonly expectedRelease: WorkspaceBackupManifest['release'];
  readonly admission: WorkspaceBackupStageInput['admission'];
}): Promise<WorkspaceSnapshotReport> {
  const manifest = readWorkspaceBackupManifest(input.bundleRoot);
  if (manifest.purpose !== 'move') refuseRecovery('invalid-bundle');
  const manifestDigest = `sha256:${sha256Hex(await readFile(join(input.bundleRoot, WORKSPACE_BACKUP_MANIFEST_FILE)))}`;
  const workspaceId = manifest.workspaceId;
  const inputHash = `sha256:${sha256CanonicalJson({
    workspaceId,
    backupId: manifest.backupId,
    manifestDigest,
    targetOwnerId: input.targetOwnerId,
    memberMappings: [...input.memberMappings].sort((left, right) =>
      compareCodeUnits(left.sourceAccountId, right.sourceAccountId)
    ),
  })}`;

  return withRecoveryRoot(input.dataRoot, async (coreDb, fileAdmission) => {
    const owner = { coreDb, workspaceId };
    const readReceipt = () => {
      try {
        return readWorkspaceLifecycleReceipt(
          owner,
          'workspace.backup-restore',
          input.requestId,
          inputHash
        );
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'request-conflict')
          refuseRecovery('request-conflict');
        throw error;
      }
    };
    const replay = readReceipt();
    if (replay) return parseRestoreReceipt(replay);

    const existing = readWorkspaceLifecycle(coreDb.sqlite, workspaceId);
    if (existing) refuseRecovery('identity-collision');
    const targetRoot = join(input.dataRoot, 'workspaces', workspaceId);
    const targetConfig = join(targetRoot, 'config');
    // A configured final Workspace already occupies the identity, even without a registry row.
    // Individual destination files are still checked by candidate placement.
    if (
      (await entryInfo(targetRoot))?.isDirectory() &&
      (await entryInfo(targetConfig))?.isDirectory() &&
      (await entryInfo(join(targetConfig, 'workspace.jsonc')))?.isFile()
    )
      refuseRecovery('identity-collision');
    const targetAccountIds = [
      ...new Set([
        input.targetOwnerId,
        ...input.memberMappings.map((pair) => pair.targetAccountId),
      ]),
    ];
    const mapping = validateWorkspaceMoveMapping({
      manifest,
      manifestDigest,
      importingAdministratorId: input.targetOwnerId,
      targetOwnerId: input.targetOwnerId,
      memberMappings: input.memberMappings,
      targetAccounts: targetAccountIds.map((accountId) => ({
        accountId,
        status: isCanonicalUserActive(coreDb, accountId) ? 'active' : 'disabled',
      })),
    });
    if (mapping.disposition !== 'ready') refuseRecovery('mapping-refused');

    const stagingParent = join(input.dataRoot, 'server', 'backups');
    ensureCanonicalDirectory(stagingParent);
    const client = getControlStoreWorkerClient();
    const scope = nativeProductScope(input.dataRoot, { kind: 'server' });
    const database = `core:${scope.path}`;
    await client.open({
      database,
      path: scope.path,
      dataRoot: input.dataRoot,
      create: false,
      initialize: 'core',
      productOwner: scope.owner,
      contentMount: scope.contentMount,
    });
    const inventory = await prepareInventory(input.dataRoot, {
      workspaceId,
      requestId: input.requestId,
      inputHash,
      predecessor: null,
      generation: 1,
      deadline: Date.now() + 120_000,
      blobDigests: [...new Set(manifest.inventory.map((entry) => entry.sha256))],
    });
    await client
      .privateWorkspace(database, {
        action: 'register-move',
        userId: input.targetOwnerId,
        inventory,
      })
      .catch(async (error: unknown) => {
        if (restoreCommitUnknown(error) || readWorkspaceRestoreInventory(owner)) throw error;
        await reapRestoreInventory(input.dataRoot, inventory, false);
        if (error instanceof FileAdmissionError && error.code === 'storage_capacity_unavailable')
          refuseRecovery('capacity-exceeded');
        throw error;
      });

    return runWorkspaceLifecycleExclusive(owner, async (freeze) => {
      const restoring = readWorkspaceLifecycle(coreDb.sqlite, workspaceId);
      if (!restoring || restoring.state !== 'restoring' || restoring.generation !== null)
        throw workspaceLifecycleConflict('Target MOVE Workspace is not in Restoring.');
      const stageRoot = restoreStagePath(input.dataRoot, inventory);
      try {
        const candidate = join(stageRoot, 'workspaces', workspaceId);
        ensureCanonicalDirectory(dirname(candidate));
        const staged = await stageWorkspaceBackup({
          ...WORKSPACE_BACKUP_POLICY,
          admission: input.admission,
          expectedRelease: input.expectedRelease,
          stagingParent: stageRoot,
          bundleRoot: input.bundleRoot,
          candidateRoot: candidate,
          expectedWorkspaceId: workspaceId,
          expectedSourceDeploymentId: manifest.sourceDeploymentId,
          purpose: 'move',
        });
        if (
          staged.report.manifestDigest !== manifestDigest ||
          sha256CanonicalJson(staged.manifest) !== sha256CanonicalJson(manifest)
        )
          refuseRecovery('request-conflict');

        const client = getControlStoreWorkerClient();
        const scope = nativeProductScope(stageRoot, { kind: 'workspace', workspaceId });
        const portablePath = join(candidate, 'db', 'workspace.sqlite');
        publishCanonicalPath(portablePath, scope.path);
        const database = `workspace:${scope.path}`;
        client.setFileStorageAdmission(stageRoot, fileAdmission.forPath(candidate));
        await client.open({
          database,
          path: scope.path,
          dataRoot: stageRoot,
          create: false,
          initialize: 'workspace',
          productOwner: scope.owner,
          contentMount: scope.contentMount,
        });
        try {
          const now = new Date().toISOString();
          await client.recoveryCleanup(database, {
            workspaceId,
            action: 'workspace.move-in',
            preparation: {
              now,
              requiredFeatures: staged.manifest.requiredFeatures,
              restricted: false,
              ownerId: mapping.accountMap.resolvedTargetOwnerId,
              memberMappings: mapping.accountMap.memberMappings,
            },
            summary: JSON.stringify({ backupId: manifest.backupId, manifestDigest }),
          });
          const deadline = performance.now() + 120_000;
          while (!(await client.recoveryHistory(database, workspaceId))) {
            if (performance.now() >= deadline) refuseRecovery('recovery-required');
          }
          await client.write(database, [
            {
              mode: 'run',
              sql: "UPDATE control_workspaces SET revision = revision + 1, record_json = json_set(record_json, '$.importedFrom', json(?)) WHERE id = ?",
              parameters: [
                JSON.stringify({
                  sourceDeploymentId: manifest.sourceDeploymentId,
                  sourceWorkspaceId: workspaceId,
                  exportCreatedAt: manifest.capture.completedAt,
                  manifestDigest,
                }),
                workspaceId,
              ],
              expectChanges: 1,
            },
          ]);
        } finally {
          await client.close(database);
        }
        {
          const coreScope = nativeProductScope(input.dataRoot, { kind: 'server' });
          const coreDatabase = `core:${coreScope.path}`;
          await client.open({
            database: coreDatabase,
            path: coreScope.path,
            dataRoot: input.dataRoot,
            create: false,
            initialize: 'core',
            productOwner: coreScope.owner,
            contentMount: coreScope.contentMount,
          });
          await client.coreSharing(coreDatabase, {
            command: 'workspace.membership.seed-move',
            targetWorkspaceId: workspaceId,
            candidateDbPath: scope.path,
            targetOwnerId: mapping.accountMap.resolvedTargetOwnerId,
            targetMemberUserIds: mapping.accountMap.memberMappings.map(
              (pair) => pair.targetAccountId
            ),
            nowIso: new Date().toISOString(),
          });
        }
        publishCanonicalPath(scope.path, portablePath);

        const result = WorkspaceSnapshotReportSchema.parse({
          ...recoveryReport('move-in', 'imported', staged.report),
          droppedSourceMemberIds: mapping.droppedSourceMemberIds,
          currentRevision: restoring.revision + 1,
          nextAction: 'none',
        });
        const proved = await placeRestoreCandidate(
          owner,
          freeze,
          inventory,
          candidate,
          result,
          () => undefined,
          [
            ...new Set([
              mapping.accountMap.resolvedTargetOwnerId,
              ...mapping.accountMap.memberMappings.map((pair) => pair.targetAccountId),
            ]),
          ].sort()
        );
        const published = await publishRestoreInventory(
          owner,
          freeze,
          restoring,
          proved,
          () => undefined
        );
        invalidateWorkspaceMembershipSnapshot(input.dataRoot, workspaceId);
        return published;
      } catch (error) {
        const committed = readReceipt();
        if (committed) return parseRestoreReceipt(committed);
        if (restoreCommitUnknown(error)) throw error;
        const latest = readWorkspaceLifecycle(coreDb.sqlite, workspaceId);
        const retained = readWorkspaceRestoreInventory(owner);
        if (
          latest?.state === 'restoring' &&
          latest.generation === null &&
          retained?.requestId === inventory.requestId
        ) {
          await reapRestoreInventory(input.dataRoot, retained, false);
          const refusal =
            error instanceof WorkspaceRecoveryError ? error.code : 'recovery-required';
          await commitWorkspaceLifecycle(owner, freeze, 'W3', latest, {
            releaseInventory: retained,
            receipt: {
              command: 'workspace.backup-restore',
              requestId: input.requestId,
              inputHash,
              result: JSON.stringify(moveRollbackReceipt.parse({ refusal })),
            },
          });
        }
        throw error;
      }
    });
  });
}

type FinishWorkspacePolicy = Omit<
  ReturnType<typeof workspaceSnapshotOperationPolicy>,
  'store' | 'actor'
> & {
  readonly store?: FsStore;
  readonly actor?: Actor;
  readonly offlineMove?: NonNullable<
    NonNullable<Parameters<typeof deleteArchived>[0]['deletion']>['offlineMove']
  >;
};

async function verifyRetainedMoveCut(
  owned: FinishWorkspacePolicy,
  retained: NonNullable<ReturnType<typeof readRecoveryExecution>>,
  allowPreparedMove: boolean
) {
  const stagingParent = owned.verification.stagingParent;
  ensureCanonicalDirectory(stagingParent);
  const stage = join(stagingParent, `.verify-move-${randomUUID()}`);
  await createPrivateMetadataDirectory(stage);
  try {
    const result = await stageWorkspaceBackup({
      ...owned.verification,
      bundleRoot: retained.candidate_ref,
      candidateRoot: join(stage, 'candidate'),
      expectedWorkspaceId: retained.workspace_id,
      expectedSourceDeploymentId: readDataRootLayoutMarker(owned.dataRoot).deploymentId,
      purpose: 'move',
      ...(allowPreparedMove ? { allowPreparedMove: true } : {}),
    });
    if (
      result.report.manifestDigest !== retained.proof.capture.manifestDigest ||
      result.manifest.backupId !== retained.backup_id
    )
      refuseRecovery('request-conflict');
    return result.report;
  } finally {
    await removePrivateTree(stage);
  }
}

/** Completes a pending MOVE source retirement (W8) or Restoring target read-back (W1). */
export async function finishWorkspaceRecoveryAtCore(
  owned: FinishWorkspacePolicy,
  input: {
    readonly workspaceId: string;
    readonly selection:
      | { readonly kind: 'capture'; readonly backupId: string }
      | { readonly kind: 'admission'; readonly requestId: string };
    readonly moveTarget?: MoveTarget | undefined;
    readonly targetW1Receipt?: MoveW1Receipt | undefined;
  }
): Promise<WorkspaceSnapshotReport> {
  const { coreDb, actor, offlineMove } = owned;
  const owner = {
    coreDb,
    workspaceId: input.workspaceId,
    ...(owned.store ? { store: owned.store } : {}),
    deletion: {
      admission: owned.verification.admission,
      release: owned.verification.expectedRelease,
      ...(offlineMove ? { offlineMove } : {}),
    },
  };
  if (input.selection.kind === 'admission') {
    if (input.moveTarget || input.targetW1Receipt) refuseRecovery('invalid-arguments');
    const { requestId } = input.selection;
    return runWorkspaceLifecycleExclusive(owner, async (freeze) => {
      owned.currentAuthority();
      const receipt = readWorkspaceLifecycleReceipt(owner, 'workspace.backup-restore', requestId);
      let result: WorkspaceSnapshotReport;
      if (receipt) result = parseRestoreReceipt(receipt);
      else {
        const inventory = readWorkspaceRestoreInventory(owner);
        const restoring = readWorkspaceLifecycle(coreDb.sqlite, input.workspaceId);
        if (!restoring || inventory?.requestId !== requestId || !inventory.candidate)
          throw workspaceLifecycleConflict(
            'Workspace admission has no verified candidate for this request.'
          );
        result = await publishRestoreInventory(
          owner,
          freeze,
          restoring,
          inventory,
          owned.currentAuthority,
          actor
        );
      }
      return WorkspaceSnapshotReportSchema.parse({
        ...result,
        command: 'finish',
        selection: input.selection,
        nextAction: 'none',
      });
    });
  }

  if (!offlineMove) refuseRecovery('safety-unproved');
  const { backupId } = input.selection;
  return runWorkspaceLifecycleExclusive(owner, async (freeze) => {
    const assertCurrent = () => {
      owned.currentAuthority();
      if (readWorkspaceLifecycle(coreDb.sqlite, input.workspaceId)?.state !== 'archived')
        throw workspaceLifecycleConflict('MOVE sealing and retirement require the Archived fence.');
    };
    owned.currentAuthority();
    const fact = readWorkspaceLifecycle(coreDb.sqlite, input.workspaceId);
    const retained = readRecoveryExecution(coreDb, backupId);
    if (!fact || !retained) refuseRecovery('recovery-required');
    if (
      retained.purpose !== 'move' ||
      retained.workspace_id !== input.workspaceId ||
      retained.state === 'abandoned'
    )
      refuseRecovery('request-conflict');
    const pinned = retained.proof.result.moveTarget;
    if (
      pinned &&
      input.moveTarget &&
      sha256CanonicalJson(pinned) !== sha256CanonicalJson(input.moveTarget)
    )
      refuseRecovery('request-conflict');
    const receipt = input.targetW1Receipt;
    if (receipt) {
      if (
        retained.state !== 'finished' ||
        !pinned ||
        !verifyMoveW1Receipt(
          receipt,
          pinned,
          input.workspaceId,
          retained.proof.capture.manifestDigest
        )
      )
        refuseRecovery('safety-unproved');
      const requestId = receipt.requestId;
      const replay = readWorkspaceLifecycleReceipt(owner, 'workspace.lifecycle-delete', requestId);
      if (replay) {
        const move = JSON.parse(replay).move;
        if (
          fact.state !== 'deleted' ||
          move?.backupId !== backupId ||
          sha256CanonicalJson(move.receipt) !== sha256CanonicalJson(receipt)
        )
          refuseRecovery('request-conflict');
        return WorkspaceSnapshotReportSchema.parse({
          ...recoveryReport('finish', 'moved-out', retained.proof.capture),
          selection: input.selection,
          currentRevision: fact.revision,
        });
      }
      assertCurrent();
      await verifyRetainedMoveCut(owned, retained, false);
      assertCurrent();
      const retired = await deleteArchived(owner, freeze, fact, actor, requestId, {
        backupId,
        receipt,
      });
      return WorkspaceSnapshotReportSchema.parse({
        ...recoveryReport('finish', 'moved-out', retained.proof.capture),
        selection: input.selection,
        currentRevision: retired.deleted.revision,
      });
    }
    assertCurrent();
    if (retained.proof.result.currentRevision !== fact.revision) refuseRecovery('request-conflict');
    const target = pinned ?? input.moveTarget;
    if (
      !target ||
      !isMoveTargetKey(target) ||
      target.deploymentId === retained.proof.manifest.sourceDeploymentId
    )
      refuseRecovery('invalid-arguments');
    if (
      listRecoveryExecutions(coreDb, input.workspaceId).some(
        (item) =>
          item.admission_id !== backupId &&
          item.state === 'finished' &&
          item.proof.result.moveTarget
      )
    )
      refuseRecovery('request-conflict');
    const verified = await verifyRetainedMoveCut(owned, retained, true);
    const result = {
      ...recoveryReport('finish', 'sealed', verified),
      selection: input.selection,
      moveTarget: target,
      currentRevision: fact.revision,
      nextAction: 'finish' as const,
    };
    assertCurrent();
    if (retained.state !== 'finished')
      finishRecoveryExecution(coreDb, backupId, 'finished', result);
    else if (!pinned) refuseRecovery('request-conflict');
    assertCurrent();
    const seal = join(retained.candidate_ref, 'seal.json');
    if (!(await entryExists(seal)))
      await publishDurableFile({
        destinationPath: seal,
        bytes: JSON.stringify({
          format: 'openkit-workspace-backup-seal',
          version: 1,
          backupId,
          purpose: 'move',
          manifestDigest: verified.manifestDigest,
        }),
      });
    return WorkspaceSnapshotReportSchema.parse(result);
  });
}

export interface WorkspaceRecoveryScopePort {
  readonly refuseScope: (
    dataRoot: string,
    failure: {
      readonly scope: 'workspace' | 'user';
      readonly id: string;
      readonly check: 'recovery';
    }
  ) => void;
  readonly scopeAdmissionFailures: (dataRoot: string) => readonly {
    readonly scope: 'workspace' | 'user';
    readonly id: string;
    readonly check: string;
  }[];
  readonly settleWorkspaceRecoveryScope: (input: {
    readonly dataRoot: string;
    readonly failure: never;
  }) => void;
}

/** Abandons an unfinished restore/MOVE via W2 (Archived predecessor), W3 (fresh target), or capture abandon. */
export async function abandonWorkspaceRecoveryAtCore(
  owned: Pick<
    ReturnType<typeof workspaceSnapshotOperationPolicy>,
    'dataRoot' | 'coreDb' | 'currentAuthority'
  > & {
    readonly actor?: Actor;
    readonly offline?: OfflineRecoveryAuthority;
    readonly store?: FsStore;
    readonly runtimeConfigManager?: OperationInvocationDependencies['runtimeConfigManager'];
    readonly recoveryScope?: WorkspaceRecoveryScopePort;
  },
  input: {
    readonly workspaceId: string;
    readonly selection:
      | { readonly kind: 'capture'; readonly backupId: string }
      | { readonly kind: 'admission'; readonly requestId: string };
  }
): Promise<WorkspaceSnapshotReport> {
  const { coreDb, dataRoot, actor } = owned;
  const owner = { coreDb, workspaceId: input.workspaceId };
  const client = getControlStoreWorkerClient();
  if (
    input.selection.kind === 'capture' &&
    !owned.offline &&
    client.isWorkspaceMutationClosed(dataRoot, input.workspaceId)
  ) {
    const source = readWorkspaceCaptureRecoveryAtCore(coreDb, { ...input, dataRoot });
    const manager = owned.runtimeConfigManager;
    const recoveryScope = owned.recoveryScope;
    if (
      !owned.store ||
      !manager ||
      !recoveryScope ||
      manager.getDataRoot() === null ||
      resolve(manager.getDataRoot()!) !== resolve(dataRoot)
    )
      refuseRecovery('recovery-required');
    const inspect = () =>
      readWorkspaceRecoveryBlockers(
        { coreDb, store: owned.store!, workspaceId: input.workspaceId, operation: 'restore' },
        { captureId: source.capture.captureId }
      );
    const freeze = resumeWorkspaceCaptureOwner(
      coreDb,
      input.workspaceId,
      source.capture.captureId,
      inspect
    );
    if (freeze.status !== 'frozen')
      throw workspaceLifecycleConflict('Workspace recovery is not admitted.');
    try {
      owned.currentAuthority();
      const report = abandonWorkspaceCapture(coreDb, { ...input, dataRoot });
      owned.currentAuthority();
      const failure = recoveryScope
        .scopeAdmissionFailures(dataRoot)
        .find(
          (row) =>
            row.scope === 'workspace' && row.id === input.workspaceId && row.check !== 'index'
        );
      if (failure && failure.check !== 'recovery') refuseRecovery('recovery-required');
      try {
        owned.store.reloadRecoveredWorkspace(input.workspaceId, freeze);
        await manager.reloadRecoveredWorkspace(input.workspaceId, freeze);
      } catch {
        refuseRecovery('recovery-required');
      }
      owned.currentAuthority();
      if (inspect().length) refuseRecovery('recovery-required');
      owned.store.settleRecoveredWorkspacePublication(input.workspaceId, freeze);
      if (failure)
        recoveryScope.settleWorkspaceRecoveryScope({ dataRoot, failure: failure as never });
      client.reopenWorkspaceMutations(dataRoot, input.workspaceId, 'capture');
      return WorkspaceSnapshotReportSchema.parse(report);
    } catch (error) {
      recoveryScope.refuseScope(dataRoot, {
        scope: 'workspace',
        id: input.workspaceId,
        check: 'recovery',
      });
      client.restoreWorkspaceRecoveryClosed(dataRoot, input.workspaceId, {
        captureId: source.capture.captureId,
      });
      throw error;
    } finally {
      freeze.release();
    }
  }
  return runWorkspaceLifecycleExclusive(owner, async (freeze) => {
    const fact = readWorkspaceLifecycle(coreDb.sqlite, input.workspaceId);
    if (fact?.state === 'restoring' && input.selection.kind === 'admission') {
      const inventory = readWorkspaceRestoreInventory(owner);
      if (inventory) {
        if (
          inventory.requestId !== input.selection.requestId ||
          inventory.predecessor !== fact.generation ||
          readWorkspaceLifecycleReceipt(
            owner,
            'workspace.backup-restore',
            inventory.requestId,
            inventory.inputHash
          )
        )
          refuseRecovery('request-conflict');
        owned.currentAuthority();
        if (fact.generation !== null) preflightWorkspaceGeneration(owner);
        await reapRestoreInventory(dataRoot, inventory, false);
      }
      if (fact.generation === null) {
        // Frozen W3 (Restoring -> Deleted) abandons a fresh target with no prior generation.
        const deleted = await commitWorkspaceLifecycle(owner, freeze, 'W3', fact, {
          ...(actor ? { actor } : {}),
          currentAuthority: owned.currentAuthority,
          ...(inventory
            ? {
                releaseInventory: inventory,
                receipt: {
                  command: 'workspace.backup-restore' as const,
                  requestId: inventory.requestId,
                  inputHash: inventory.inputHash,
                  result: JSON.stringify({ refusal: 'recovery-required' }),
                },
              }
            : {}),
        });
        return WorkspaceSnapshotReportSchema.parse({
          command: 'abandon',
          workspaceId: input.workspaceId,
          selection: input.selection,
          currentRevision: deleted.revision,
          disposition: 'abandoned',
          droppedSourceMemberIds: [],
          restrictedRecovery: false,
          nextAction: 'none',
        });
      }
      // Frozen W2 (Restoring -> Archived) returns to the intact Archived predecessor.
      preflightWorkspaceGeneration(owner);
      const archived = await commitWorkspaceLifecycle(owner, freeze, 'W2', fact, {
        ...(actor ? { actor } : {}),
        currentAuthority: owned.currentAuthority,
        ...(inventory ? { releaseInventory: inventory } : {}),
      });
      return WorkspaceSnapshotReportSchema.parse({
        command: 'abandon',
        workspaceId: input.workspaceId,
        selection: input.selection,
        currentRevision: archived.revision,
        disposition: 'abandoned',
        droppedSourceMemberIds: [],
        restrictedRecovery: false,
        nextAction: 'none',
      });
    }
    if (input.selection.kind === 'capture') {
      owned.currentAuthority();
      const report = abandonWorkspaceCapture(coreDb, { ...input, dataRoot }, owned.offline);
      return WorkspaceSnapshotReportSchema.parse(report);
    }
    throw workspaceLifecycleConflict('Workspace is not in Restoring state.');
  });
}

/** Composes same-deployment restore and MOVE recovery through the single Workspace lifecycle owner. */
export function createWorkspaceRestoreOperationImplementations(
  dependencies: OperationInvocationDependencies,
  recoveryScope?: WorkspaceRecoveryScopePort
) {
  type Definitions = typeof WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS;
  type SelectedInput = import('zod').infer<Definitions['workspace.recovery-finish']['inputSchema']>;
  type RestoreInput = import('zod').infer<Definitions['workspace.backup-restore']['inputSchema']>;
  return {
    'workspace.recovery-finish': (input: SelectedInput, context: AdmittedOperationContext) =>
      invokeWorkspaceRecoveryOperation(() =>
        finishWorkspaceRecoveryAtCore(
          workspaceSnapshotOperationPolicy(dependencies, context),
          input
        )
      ),
    'workspace.recovery-abandon': (input: SelectedInput, context: AdmittedOperationContext) =>
      invokeWorkspaceRecoveryOperation(() =>
        abandonWorkspaceRecoveryAtCore(
          {
            ...workspaceSnapshotOperationPolicy(dependencies, context),
            runtimeConfigManager: dependencies.runtimeConfigManager,
            ...(recoveryScope ? { recoveryScope } : {}),
          },
          input
        )
      ),
    'workspace.recovery-inspect': (
      input: import('zod').infer<Definitions['workspace.recovery-inspect']['inputSchema']>,
      context: AdmittedOperationContext
    ) =>
      invokeWorkspaceRecoveryOperation(async () => {
        const owned = workspaceSnapshotOperationPolicy(dependencies, context);
        const selected = { ...input, dataRoot: owned.dataRoot };
        if (input.selection.kind === 'admission') {
          const receipt = readWorkspaceLifecycleReceipt(
            { coreDb: owned.coreDb, workspaceId: input.workspaceId },
            'workspace.backup-restore',
            input.selection.requestId
          );
          if (receipt) {
            return WorkspaceSnapshotReportSchema.parse({
              ...parseRestoreReceipt(receipt),
              command: 'inspect',
              selection: input.selection,
            });
          }
          return WorkspaceSnapshotReportSchema.parse(
            inspectWorkspaceRecoveryAtCore(owned.coreDb, selected)
          );
        }
        const facts = readWorkspaceCaptureRecoveryAtCore(owned.coreDb, selected);
        const state = facts.capture;
        const current = facts;
        const retained = readRecoveryExecution(owned.coreDb, input.selection.backupId);
        if (retained)
          return WorkspaceSnapshotReportSchema.parse(
            inspectWorkspaceRecoveryAtCore(owned.coreDb, selected, {
              revision: current.revision,
              movedOut: !!current.movedOut,
            })
          );
        const basic = {
          command: 'inspect' as const,
          workspaceId: input.workspaceId,
          selection: input.selection,
          currentRevision: current.revision,
          droppedSourceMemberIds: [],
          restrictedRecovery: false as const,
        };
        if (state.state !== 'finished')
          return WorkspaceSnapshotReportSchema.parse({
            ...basic,
            disposition: state.state === 'abandoned' ? 'abandoned' : 'pending',
            nextAction: state.state === 'active' ? 'abandon' : 'none',
          });
        const verified = await inspectWorkspaceSnapshot(
          { workspaceId: input.workspaceId, backupId: input.selection.backupId },
          owned
        );
        owned.currentAuthority();
        return WorkspaceSnapshotReportSchema.parse({
          ...recoveryReport('inspect', 'sealed', verified.report),
          ...basic,
        });
      }),
    'workspace.backup-restore': (input: RestoreInput, context: AdmittedOperationContext) =>
      invokeWorkspaceRecoveryOperation(() =>
        restoreArchivedWorkspace(workspaceSnapshotOperationPolicy(dependencies, context), input)
      ),
  };
}
