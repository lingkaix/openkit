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
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { FileAdmissionError, type FileStorageAdmission } from './artifacts/file-admission.js';
import { listScopeIds } from './cold-databases.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { type CoreStorageClient, getCoreStorageClient } from './core-write-entry.js';
import type { VerifiedDataRootBackup } from './data-root-backup.js';
import {
  FileWorkerError,
  fileWorkerCaptureDataRoot,
  fileWorkerRemoveDerivedTree,
  fileWorkerSealDataRootBackup,
  fileWorkerVerifyDataRootBackup,
} from './file-worker-client.js';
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
function dataRootBackupResponse(verified: VerifiedDataRootBackup): unknown {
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
    input: OperationInput<K>,
    context: Pick<AdmittedOperationContext, 'signal'>
  ) => OperationOutput<K> | Promise<OperationOutput<K>>;
};

/** Seals publisher admission, drains accepted work and returns the release for this Data Root. */
export type PauseDataRootPublishers = (dataRoot: string) => Promise<(() => void) | null>;

/** A Workspace whose databases Core cannot close, because one of them is damaged or in use. */
class WorkspaceNotHeldError extends Error {
  constructor(workspaceId: string, cause: unknown) {
    super(`Core cannot close the databases of the Workspace ${workspaceId}.`, { cause });
  }
}

/** Work that writes files did not end while the backup waited for it. */
class WritersStillBusyError extends Error {
  constructor(cause: unknown) {
    super('Work that writes files did not end in time. Try again later.', { cause });
  }
}

/**
 * Lets the work with files come to its end, closes every database under `dataRoot` clean, and keeps
 * all callers waiting while `fn` runs. Core comes first of the databases, so that no Workspace or
 * person can be added. Each freeze reads its selection from Core, so Core closes once more at the end.
 */
async function withDataRootStorageHold<T>(dataRoot: string, fn: () => Promise<T>): Promise<T> {
  const client = getCoreStorageClient(dataRoot);
  let isQuiet = false;
  return client
    .withoutFileWriters(() => {
      isQuiet = true;
      return withDatabasesHeld(client, dataRoot, fn);
    })
    .catch((cause: unknown) => {
      throw isQuiet ? cause : new WritersStillBusyError(cause);
    });
}

async function withDatabasesHeld<T>(
  client: CoreStorageClient,
  dataRoot: string,
  fn: () => Promise<T>
): Promise<T> {
  return client.withDatabaseHold('core', async () => {
    const [userIds, workspaceIds] = await Promise.all([
      listScopeIds(join(dataRoot, 'users')),
      listScopeIds(join(dataRoot, 'workspaces')),
    ]);
    const holds = [
      (next: () => Promise<T>) => client.withDatabaseHold('nanohost', next),
      ...userIds.map(
        (id) => (next: () => Promise<T>) => client.withDatabaseHold(`user:${id}`, next)
      ),
      ...workspaceIds.map((id) => (next: () => Promise<T>) => {
        let isHeld = false;
        return client
          .withWorkspaceFreeze(id, () => {
            isHeld = true;
            return next();
          })
          .catch((cause: unknown) => {
            throw isHeld ? cause : new WorkspaceNotHeldError(id, cause);
          });
      }),
    ];
    return holds.reduceRight<() => Promise<T>>(
      (next, hold) => () => hold(next),
      async () => {
        await client.closeDb('core');
        return fn();
      }
    )();
  });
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
        if (
          error instanceof WritersStillBusyError ||
          (error instanceof ControlStoreWorkerError && error.code === 'unavailable')
        )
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

      const backupId = allocateEntityId('drb');
      const backupRoot = dataRootBackupRoot(dataRoot, backupId);
      const startedAt = new Date().toISOString();
      const places = { dataRoot, backupRoot };
      try {
        // Most of the copy is made while people work, so that the databases stay closed only shortly.
        const earlier = await fileWorkerCaptureDataRoot({
          ...places,
          earlier: null,
          isHeld: false,
        });
        const sealed = await withDataRootStorageHold(dataRoot, async () => {
          const captured = await fileWorkerCaptureDataRoot({ ...places, earlier, isHeld: true });
          return fileWorkerSealDataRootBackup({ backupRoot, backupId, startedAt, captured });
        });
        return DataRootBackupCreateResponseSchema.parse(dataRootBackupResponse(sealed));
      } catch (error) {
        // Without a manifest nobody can restore this copy, also when it cannot be removed now.
        await fileWorkerRemoveDerivedTree(backupRoot).catch(() => undefined);
        const isExplained =
          error instanceof WorkspaceNotHeldError ||
          error instanceof WritersStillBusyError ||
          (error instanceof FileWorkerError && error.code === 'recovery_required');
        return failure(
          isExplained ? `Core made no backup. ${error.message}` : 'Core made no backup.',
          'data_root_backup_failed',
          400,
          error
        );
      } finally {
        resumePublishers();
      }
    },

    'backup.verify': async (input, { signal }) => {
      if (!dataRoot) {
        return failure(
          'Data-root backup verification is unavailable.',
          'data_root_backup_unavailable',
          503
        );
      }

      try {
        const verified = await fileWorkerVerifyDataRootBackup(
          dataRootBackupRoot(dataRoot, input.backupId),
          signal
        );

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
