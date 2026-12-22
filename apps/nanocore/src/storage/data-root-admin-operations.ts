import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  DATA_ROOT_ADMIN_OPERATION_DEFINITIONS,
  OperationInput,
  OperationOutput,
} from '@openkit/app-api-schemas';
import {
  DataRootBackupCreateResponseSchema,
  DataRootBackupVerifyResponseSchema,
  StorageLayoutReportResponseSchema,
} from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { OperationError } from '../operation-error.js';
import { FileAdmissionError, type FileStorageAdmission } from './artifacts/file-admission.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { getCoreStorageClient } from './core-write-entry.js';
import {
  type VerifiedDataRootBackupManifest,
  verifyDataRootBackupManifestAsync,
  writeHotDataRootBackup,
} from './data-root-backup.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { createStorageLayoutReport } from './layout-report.js';

/**
 * Returns the server-managed backup root for one data-root backup id.
 *
 * @param dataRoot Live NanoCore data root.
 * @param backupId Server-managed backup id.
 * @returns Backup root outside the live data root.
 */
function dataRootBackupRoot(dataRoot: string, backupId: string): string {
  return join(`${dataRoot}.backups`, backupId);
}

/**
 * Projects a verified data-root backup manifest into the public App API response shape.
 *
 * @param verified Parsed manifest plus checked inventory paths.
 * @returns Public backup response without filesystem paths.
 */
function dataRootBackupResponse(verified: VerifiedDataRootBackupManifest): unknown {
  return {
    backupId: verified.manifest.id,
    manifest: verified.manifest,
    fileCount: verified.checkedFiles.length,
    totalBytes: verified.manifest.contentInventory.reduce((total, entry) => total + entry.bytes, 0),
    checkedFiles: verified.checkedFiles,
  };
}

/** Exact native data-root joins; backup coverage and filesystem effects remain with the storage owners. */
type DataRootImplementations = {
  [K in keyof typeof DATA_ROOT_ADMIN_OPERATION_DEFINITIONS]: (
    input: OperationInput<K>
  ) => OperationOutput<K> | Promise<OperationOutput<K>>;
};

/** Seals publisher admission, drains accepted work and returns the release for this Data Root. */
export type PauseDataRootPublishers = (dataRoot: string) => Promise<(() => void) | null>;

/** Lists all currently known off-Main database keys (Workspace, Light App, User, NanoHost) under `dataRoot`. */
function listExtraDatabaseKeys(dataRoot: string): string[] {
  const keys: string[] = ['nanohost'];
  const workspacesRoot = join(dataRoot, 'workspaces');
  if (existsSync(workspacesRoot)) {
    for (const wsEntry of readdirSync(workspacesRoot, { withFileTypes: true })) {
      if (!wsEntry.isDirectory()) continue;
      const wsId = wsEntry.name;
      keys.push(`workspace:${wsId}`);
      const lightAppsRoot = join(workspacesRoot, wsId, 'light-apps');
      if (existsSync(lightAppsRoot)) {
        for (const appEntry of readdirSync(lightAppsRoot, { withFileTypes: true })) {
          if (appEntry.isDirectory()) {
            keys.push(`app:${wsId}:${appEntry.name}`);
          }
        }
      }
    }
  }
  const usersRoot = join(dataRoot, 'users');
  if (existsSync(usersRoot)) {
    for (const userEntry of readdirSync(usersRoot, { withFileTypes: true })) {
      if (userEntry.isDirectory()) {
        keys.push(`user:${userEntry.name}`);
      }
    }
  }
  return keys.sort();
}

/**
 * Holds and checkpoints `'core'` first (freezing new Workspace/User registration), then nests
 * read-preserving checkpoint holds across every Workspace, Light App, User, and NanoHost handle
 * in deterministic key order while `fn` runs.
 */
async function withDataRootStorageHold<T>(dataRoot: string, fn: () => Promise<T>): Promise<T> {
  const client = getCoreStorageClient(dataRoot);
  const holdOptions = { closeAndCheckpoint: true, preserveSelection: true } as const;
  return client.withDatabaseHold(
    'core',
    async () => {
      const extraKeys = listExtraDatabaseKeys(dataRoot);
      const nest = (index: number): Promise<T> => {
        if (index >= extraKeys.length) return fn();
        return client.withDatabaseHold(extraKeys[index]!, () => nest(index + 1), holdOptions);
      };
      return nest(0);
    },
    holdOptions
  );
}

/**
 * Joins deployment administration to existing storage and backup mechanics on the shared storage worker.
 *
 * @param dataRoot Admitted storage root, or null when unavailable.
 * @param fileAdmission Existing configured file capacity owner.
 * @param pausePublishers Complete hold for publishers outside the native SQL pool, when proved.
 */
export function createDataRootAdminOperationImplementations(
  dataRoot: string | null,
  fileAdmission?: FileStorageAdmission,
  pausePublishers?: PauseDataRootPublishers
) {
  return {
    'storage.layout-report': async () => {
      if (!dataRoot) {
        return failure('Storage layout report is unavailable.', 'storage_layout_unavailable', 503);
      }

      try {
        return await withDataRootStorageHold(dataRoot, async () =>
          StorageLayoutReportResponseSchema.parse(
            await createStorageLayoutReport(dataRoot, fileAdmission)
          )
        );
      } catch (error) {
        if (error instanceof FileAdmissionError && error.code === 'storage_capacity_unavailable')
          throw new OperationError(
            'operation_storage_no_space',
            'Storage capacity is unavailable.',
            507,
            { cause: error }
          );
        if (error instanceof ControlStoreWorkerError && error.code === 'unavailable')
          throw new OperationError(
            'storage_layout_unavailable',
            'Storage layout report is unavailable.',
            503,
            { cause: error }
          );
        throw error;
      }
    },

    'backup.create': async () => {
      if (!dataRoot) {
        return failure('Data-root backup is unavailable.', 'data_root_backup_unavailable', 503);
      }

      const resumePublishers = await pausePublishers?.(dataRoot);
      if (!resumePublishers) {
        return failure(
          'Data-root writers could not join the backup pause.',
          'data_root_backup_unavailable',
          503
        );
      }

      try {
        const backupId = allocateEntityId('drb');
        const verified = await withDataRootStorageHold(dataRoot, () =>
          writeHotDataRootBackup({
            dataRoot,
            backupRoot: dataRootBackupRoot(dataRoot, backupId),
            backupId,
            sourceDeploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
            startedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
          })
        );

        return DataRootBackupCreateResponseSchema.parse(dataRootBackupResponse(verified));
      } catch (error) {
        return failure(
          'Data-root backup verification failed.',
          'data_root_backup_failed',
          400,
          error
        );
      } finally {
        resumePublishers();
      }
    },

    'backup.verify': async (input) => {
      if (!dataRoot) {
        return failure(
          'Data-root backup verification is unavailable.',
          'data_root_backup_unavailable',
          503
        );
      }

      try {
        const verified = await verifyDataRootBackupManifestAsync({
          backupRoot: dataRootBackupRoot(dataRoot, input.backupId),
        });

        return DataRootBackupVerifyResponseSchema.parse(dataRootBackupResponse(verified));
      } catch (error) {
        return failure(
          'Data-root backup verification failed.',
          'data_root_backup_verify_failed',
          400,
          error
        );
      }
    },
  } satisfies DataRootImplementations;
}

/** Retains storage failures without constructing an HTTP response. */
function failure(message: string, code: string, status: number, cause?: unknown): never {
  throw new OperationError(code, message, status, cause === undefined ? {} : { cause });
}
