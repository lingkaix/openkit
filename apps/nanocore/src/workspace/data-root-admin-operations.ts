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
import { recordServerAuditEvent } from '../audit-events.js';
import { FileAdmissionError, type FileStorageAdmission } from '../files/file-admission.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { listScopeIds } from '../storage/cold-databases.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { type CoreStorageClient, getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  FileWorkerError,
  fileWorkerCaptureDataRoot,
  fileWorkerRemoveDerivedTree,
  fileWorkerSealDataRootBackup,
  fileWorkerVerifyDataRootBackup,
} from '../storage/file-worker-client.js';
import { createStorageLayoutReport } from '../storage/layout-report.js';
import type { VerifiedDataRootBackup } from './data-root-backup.js';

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

type DataRootOperationContext = Pick<AdmittedOperationContext, 'signal'> &
  Partial<Pick<AdmittedOperationContext, 'actorRef' | 'delegatedBy' | 'authentication'>>;

/** Exact native data-root joins; backup coverage and filesystem effects remain with the storage owners. */
type DataRootImplementations = {
  [K in keyof typeof DATA_ROOT_ADMIN_OPERATION_DEFINITIONS]: (
    input: OperationInput<K>,
    context?: DataRootOperationContext
  ) => OperationOutput<K> | Promise<OperationOutput<K>>;
};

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
 * all callers waiting while `fn` runs. Workspaces freeze first so selection reads from Core without
 * reopening a held Core database, leaf server and user databases hold next, and Core holds last so
 * every database stays continuously closed and proved at rest through `fn`.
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
  const heldWorkspaces = new Set<string>();
  const heldUsers = new Set<string>();

  const holdWorkspace = <R>(workspaceId: string, next: () => Promise<R>): Promise<R> => {
    let isHeld = false;
    return client
      .withWorkspaceFreeze(workspaceId, () => {
        isHeld = true;
        heldWorkspaces.add(workspaceId);
        return next();
      })
      .catch((cause: unknown) => {
        if (isHeld || (cause instanceof ControlStoreWorkerError && cause.code === 'replaced')) {
          throw cause;
        }
        throw new WorkspaceNotHeldError(workspaceId, cause);
      })
      .finally(() => {
        heldWorkspaces.delete(workspaceId);
      });
  };

  const holdUser = <R>(userId: string, next: () => Promise<R>): Promise<R> =>
    client.withDatabaseHold(`user:${userId}`, () => {
      heldUsers.add(userId);
      return next().finally(() => {
        heldUsers.delete(userId);
      });
    });

  const holdCoreAndRun = async (discoveryAttemptsRemaining: number): Promise<T> => {
    const outcome = await client.withDatabaseHold(
      'core',
      async (): Promise<
        | { readonly status: 'done'; readonly value: T }
        | { readonly status: 'new-workspaces'; readonly ids: readonly string[] }
      > => {
        const [currentUsers, currentWorkspaces] = await Promise.all([
          listScopeIds(join(dataRoot, 'users')),
          listScopeIds(join(dataRoot, 'workspaces')),
        ]);
        const newWorkspaces = currentWorkspaces.filter((id) => !heldWorkspaces.has(id));
        if (newWorkspaces.length > 0) {
          return { status: 'new-workspaces', ids: newWorkspaces };
        }
        const newUsers = currentUsers.filter((id) => !heldUsers.has(id));
        const runWithNewUsers = newUsers.reduceRight<() => Promise<T>>(
          (next, id) => () => holdUser(id, next),
          fn
        );
        return { status: 'done', value: await runWithNewUsers() };
      }
    );
    if (outcome.status === 'new-workspaces') {
      if (discoveryAttemptsRemaining <= 0) {
        throw new ControlStoreWorkerError('busy', 'not-committed');
      }
      return holdWorkspacesAndCore(outcome.ids, false, discoveryAttemptsRemaining - 1);
    }
    return outcome.value;
  };

  const holdWorkspacesAndCore = async (
    pendingWorkspaces: readonly string[],
    holdLeafDatabases: boolean,
    discoveryAttemptsRemaining: number
  ): Promise<T> =>
    pendingWorkspaces.reduceRight<() => Promise<T>>(
      (next, id) => () => holdWorkspace(id, next),
      async () => {
        if (!holdLeafDatabases) {
          return holdCoreAndRun(discoveryAttemptsRemaining);
        }
        const initialUsers = await listScopeIds(join(dataRoot, 'users'));
        const leafHolds = [
          (next: () => Promise<T>) => client.withDatabaseHold('nanohost', next),
          (next: () => Promise<T>) => client.withDatabaseHold('server-knowledge', next),
          ...initialUsers.map((id) => (next: () => Promise<T>) => holdUser(id, next)),
        ];
        return leafHolds.reduceRight<() => Promise<T>>(
          (next, hold) => () => hold(next),
          () => holdCoreAndRun(discoveryAttemptsRemaining)
        )();
      }
    )();

  const initialWorkspaces = await listScopeIds(join(dataRoot, 'workspaces'));
  return holdWorkspacesAndCore(initialWorkspaces, true, 4);
}

/**
 * Joins deployment administration to existing storage and backup mechanics on the shared storage worker.
 *
 * @param dataRoot Admitted storage root, or null when unavailable.
 * @param fileAdmission Existing configured file capacity owner.
 */
export function createDataRootAdminOperationImplementations(
  dataRoot: string | null,
  fileAdmission: FileStorageAdmission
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

    'backup.create': async (_input?: Record<string, never>, context?: DataRootOperationContext) => {
      if (!dataRoot) {
        return failure('Data-root backup is unavailable.', 'data_root_backup_unavailable', 503);
      }

      const backupId = allocateEntityId('drb');
      const backupRoot = dataRootBackupRoot(dataRoot, backupId);
      const startedAt = new Date().toISOString();
      const places = { dataRoot, backupRoot };
      const attribution = {
        actor: context?.actorRef ?? null,
        ...(context?.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
        ...(context?.authentication ? { authentication: context.authentication } : {}),
      };
      let sealed: VerifiedDataRootBackup;
      try {
        sealed = await withDataRootStorageHold(dataRoot, async () => {
          const captured = await fileWorkerCaptureDataRoot({
            ...places,
            earlier: null,
            isHeld: true,
          });
          return fileWorkerSealDataRootBackup({ backupRoot, backupId, startedAt, captured });
        });
      } catch (error) {
        // Without a manifest nobody can restore this copy, also when it cannot be removed now.
        await fileWorkerRemoveDerivedTree(backupRoot).catch(() => undefined);
        await recordServerAuditEvent(dataRoot, {
          ...attribution,
          workspaceId: null,
          category: 'system',
          action: 'backup.create',
          resource: `data-root-backup:${backupId}`,
          outcome: 'failed',
          severity: 'warning',
          errorCode: 'data_root_backup_failed',
          summary: 'Data-root backup failed.',
        }).catch(() => undefined);
        const isReplaced = error instanceof ControlStoreWorkerError && error.code === 'replaced';
        const isExplained =
          error instanceof WorkspaceNotHeldError ||
          error instanceof WritersStillBusyError ||
          (error instanceof FileWorkerError && error.code === 'recovery_required');
        return failure(
          isReplaced
            ? 'Core made no backup. A database file is not the one that Core opened. Put the original file back.'
            : isExplained
              ? `Core made no backup. ${error.message}`
              : 'Core made no backup.',
          'data_root_backup_failed',
          400,
          error
        );
      }
      // Record after sealing and outside backup removal so an Audit failure never deletes a created backup.
      await recordServerAuditEvent(dataRoot, {
        ...attribution,
        workspaceId: null,
        category: 'system',
        action: 'backup.create',
        resource: `data-root-backup:${backupId}`,
        outcome: 'succeeded',
        severity: 'info',
        errorCode: null,
        summary: 'Data-root backup created.',
      });
      return DataRootBackupCreateResponseSchema.parse(dataRootBackupResponse(sealed));
    },

    'backup.verify': async (input, context) => {
      const signal = context?.signal;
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
