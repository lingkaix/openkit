import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { compareCodeUnits, WorkspaceIdSchema } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  assertCanonicalDirectory,
  readCanonicalTextFile,
  syncCanonicalDirectory,
} from '@openkit/storage';
import {
  existingWorkspaceDeletionClosureRoot,
  WorkspaceDeletionClosureSchema,
} from '../workspace-deletion-evidence.js';
import { WorkerTaskError } from './file-worker-error.js';
import type {
  FileWorkerReapDeletedWorkspaceRootResult,
  FileWorkerWorkspaceDeletionPreparationsResult,
} from './file-worker-protocol.js';
import { readDataRootLayoutMarker, resolveDataRootPath, workspaceLiveDir } from './fs-layout.js';
import { auditVerifiedVictimTreeSync, removeVerifiedVictimTreeSync } from './stored-trees.js';
import { verifyServerWorkspaceBackupSealSync } from './workspace-backup-bundle.js';

/**
 * Inspects published `final` backups and retention closures off-Main to detect any sealed
 * deletion preparation left without W8 for a given `(workspaceId, requestId)` (gaps Part 5).
 */
export function inspectWorkspaceDeletionPreparationsSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly requestId: string;
  readonly command: 'workspace.delete' | 'workspace.archive';
}): FileWorkerWorkspaceDeletionPreparationsResult {
  const workspaceId = WorkspaceIdSchema.parse(input.workspaceId);
  const matchingBackupIds: string[] = [];
  const matchingClosureIds: string[] = [];

  const wsBackupsDir = resolveDataRootPath(
    input.dataRoot,
    'server',
    'backups',
    'workspaces',
    workspaceId
  );
  const backupsStat = lstatSync(wsBackupsDir, { throwIfNoEntry: false });
  if (backupsStat) {
    if (!backupsStat.isDirectory() || backupsStat.isSymbolicLink()) {
      throw new WorkerTaskError(
        'recovery_required',
        'Workspace backups parent is not a canonical directory.'
      );
    }
    assertCanonicalDirectory(wsBackupsDir);
    for (const entry of readdirSync(wsBackupsDir, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    )) {
      if (
        !entry.isDirectory() ||
        entry.isSymbolicLink() ||
        entry.name.startsWith('.') ||
        entry.name.startsWith('workspace-capture-')
      ) {
        continue;
      }
      const manifestPath = join(wsBackupsDir, entry.name, 'manifest.json');
      const manifestStat = lstatSync(manifestPath, { throwIfNoEntry: false });
      if (!manifestStat || !manifestStat.isFile() || manifestStat.isSymbolicLink()) continue;
      try {
        const parsed = JSON.parse(readCanonicalTextFile(manifestPath)) as {
          readonly purpose?: unknown;
          readonly request?: { readonly command?: unknown; readonly requestId?: unknown } | null;
        };
        if (
          parsed.purpose === 'final' &&
          parsed.request &&
          parsed.request.command === input.command &&
          parsed.request.requestId === input.requestId
        ) {
          matchingBackupIds.push(entry.name);
        }
      } catch {
        // Unreadable manifest in published backups dir fails closed for deletion preparation inspection.
        throw new WorkerTaskError(
          'recovery_required',
          `Published Workspace backup manifest is unreadable: ${entry.name}`
        );
      }
    }
  }

  const wsClosuresDir = resolveDataRootPath(
    input.dataRoot,
    'server',
    'exports',
    'workspace-closures',
    workspaceId
  );
  const closuresStat = lstatSync(wsClosuresDir, { throwIfNoEntry: false });
  if (closuresStat) {
    if (!closuresStat.isDirectory() || closuresStat.isSymbolicLink()) {
      throw new WorkerTaskError(
        'recovery_required',
        'Workspace closures parent is not a canonical directory.'
      );
    }
    assertCanonicalDirectory(wsClosuresDir);
    for (const entry of readdirSync(wsClosuresDir, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    )) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) {
        continue;
      }
      const manifestPath = join(wsClosuresDir, entry.name, 'workspace-closure.json');
      const manifestStat = lstatSync(manifestPath, { throwIfNoEntry: false });
      if (!manifestStat || !manifestStat.isFile() || manifestStat.isSymbolicLink()) continue;
      try {
        const parsed = JSON.parse(readCanonicalTextFile(manifestPath)) as {
          readonly deletionRequestId?: unknown;
        };
        if (parsed.deletionRequestId === input.requestId) {
          matchingClosureIds.push(entry.name);
        }
      } catch {
        throw new WorkerTaskError(
          'recovery_required',
          `Published Workspace deletion closure manifest is unreadable: ${entry.name}`
        );
      }
    }
  }

  return {
    hasMatchingBackup: matchingBackupIds.length > 0,
    hasMatchingClosure: matchingClosureIds.length > 0,
    matchingBackupIds,
    matchingClosureIds,
  };
}

/**
 * Victim-only off-Main reaper for committed W8 and W3 Workspace deletions (gaps Part 5, design §Delete and reap #5).
 * Never sweeps by prefix or infers erasure from a failed existence check: verifies parent, mount,
 * protected W8 backup + closure, and exact retired generation BEFORE unlinking a single byte.
 */
export function reapDeletedWorkspaceRootSync(
  input:
    | {
        readonly dataRoot: string;
        readonly workspaceId: string;
        readonly edge: 'W8';
        readonly retiredGeneration: number;
        readonly finalBackupId: string;
        readonly finalManifestDigest: string;
        readonly closureId: string;
        readonly closureDigest: string;
      }
    | {
        readonly dataRoot: string;
        readonly workspaceId: string;
        readonly edge: 'W3';
      }
): FileWorkerReapDeletedWorkspaceRootResult {
  const workspaceId = WorkspaceIdSchema.parse(input.workspaceId);
  const workspacesDir = resolveDataRootPath(input.dataRoot, 'workspaces');
  assertCanonicalDirectory(workspacesDir);
  const wsDev = lstatSync(workspacesDir).dev;

  const liveDir = workspaceLiveDir(input.dataRoot, workspaceId);
  const rootStat = lstatSync(liveDir, { throwIfNoEntry: false });
  if (!rootStat) {
    return { outcome: 'cleaned', removed: false };
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.dev !== wsDev) {
    throw new WorkerTaskError('recovery_required', `Deleted Workspace root is unsafe: ${liveDir}`);
  }
  assertCanonicalDirectory(liveDir);

  if (input.edge === 'W8') {
    const marker = readDataRootLayoutMarker(input.dataRoot);
    try {
      verifyServerWorkspaceBackupSealSync({
        bundleDir: resolveDataRootPath(
          input.dataRoot,
          'server',
          'backups',
          'workspaces',
          workspaceId,
          input.finalBackupId
        ),
        expectedWorkspaceId: workspaceId,
        expectedBackupId: input.finalBackupId,
        expectedDeploymentId: marker.deploymentId,
        expectedPurposes: ['final'],
        expectedSourceGeneration: input.retiredGeneration,
        expectedManifestDigest: input.finalManifestDigest,
      });
    } catch (error) {
      throw new WorkerTaskError(
        'recovery_required',
        `Protected W8 final backup could not be verified before reaping: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    let closureRoot: string;
    try {
      closureRoot = existingWorkspaceDeletionClosureRoot(
        input.dataRoot,
        workspaceId,
        input.closureId
      );
    } catch (error) {
      throw new WorkerTaskError(
        'recovery_required',
        `Protected W8 deletion closure root is unavailable: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    const closureManifestPath = join(closureRoot, 'workspace-closure.json');
    const closureStat = lstatSync(closureManifestPath, { throwIfNoEntry: false });
    if (!closureStat || !closureStat.isFile() || closureStat.isSymbolicLink()) {
      throw new WorkerTaskError(
        'recovery_required',
        `Protected W8 deletion closure manifest is missing: ${input.closureId}`
      );
    }
    const closureManifestText = readCanonicalTextFile(closureManifestPath);
    const closureManifest = WorkspaceDeletionClosureSchema.parse(JSON.parse(closureManifestText));
    const actualClosureDigest = `sha256:${sha256Hex(closureManifestText)}`;
    if (
      closureManifest.sourceDeploymentId !== marker.deploymentId ||
      closureManifest.sourceWorkspaceId !== workspaceId ||
      closureManifest.closureId !== input.closureId ||
      closureManifest.recoveryBackupId !== input.finalBackupId ||
      closureManifest.recoveryBackupManifestDigest !== input.finalManifestDigest ||
      actualClosureDigest !== input.closureDigest
    ) {
      throw new WorkerTaskError(
        'recovery_required',
        `Protected W8 deletion closure disagrees with committed W8 original: ${input.closureId}`
      );
    }
  }

  const expectedGen = input.edge === 'W8' ? input.retiredGeneration : 1;
  auditVerifiedVictimTreeSync(liveDir, wsDev, workspaceId, expectedGen);
  removeVerifiedVictimTreeSync(liveDir, wsDev);
  syncCanonicalDirectory(workspacesDir);
  return { outcome: 'cleaned', removed: true };
}
