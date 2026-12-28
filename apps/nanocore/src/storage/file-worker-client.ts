import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { AgentEnvironmentPackage, KnowledgeMount } from '@openkit/config-schema';
import type { KnowledgeOwnerScope } from '@openkit/protocol';
import type {
  ConfigDeleteInput,
  ConfigDeleteResult,
  ConfigFileTreeSnapshot,
  ConfigListInput,
  ConfigListResult,
  ConfigReadInput,
  ConfigReadResult,
  ConfigReadTreeInput,
  ConfigSaveInput,
  ConfigSaveResult,
  RawWorkspaceConfigFiles,
} from '../config/runtime-config-file-ops.js';
import type { FileBackedEntry } from '../history/history-records.js';
import type {
  KnowledgePackageFile,
  KnowledgePackageLimits,
  KnowledgePackageManifest,
  KnowledgePackageMetadata,
} from '../knowledge/knowledge-package/format.js';
import type {
  KnowledgePackageContent,
  RemintedKnowledgePackage,
} from '../knowledge/knowledge-package-remint.js';
import type { attributeNotebookPages, NotebookPageEdits } from '../knowledge/notebook-edit.js';
import type {
  NotebookChange,
  NotebookComparison,
  NotebookIdentity,
} from '../knowledge/notebook-origins.js';
import type { ParseScopeKnowledgeSchemaResult } from '../knowledge/okf.js';
import {
  changesSubscriptionAccounts,
  type SubscriptionAccountAnswer,
  type SubscriptionAccountStep,
} from '../llm/provider-subscription-account-steps.js';
import type {
  ReadTranscriptInput,
  ReadTranscriptResult,
} from '../runtime/worker-transcript-reading.js';
import type {} from '../storage-operations/workspace.js';
import type { VaultStep, VaultStepAnswer } from '../vault/vault-steps.js';
import type {
  DataRootBackupPostureSummary,
  SealDataRootBackupInput,
  VerifiedDataRootBackup,
} from '../workspace/data-root-backup.js';
import type { CaptureDataRootInput, CapturedDataRoot } from '../workspace/data-root-capture.js';
import type {
  ServerWorkspaceBackupPurpose,
  ServerWorkspaceBackupRequestBinding,
} from '../workspace/workspace-backup-bundle.js';
import type {
  listWorkspaceBackups,
  WorkspaceBackupPostureSummary,
} from '../workspace/workspace-backup-shelf.js';
import type {
  ClosedWorkspaceInput,
  ClosedWorkspaceInventory,
  InspectedRestoreCopy,
  RestoreCopyInput,
  RestoreServerAuthority,
} from '../workspace/workspace-restore-inventory.js';
import type { ContentOwner } from './content-body.js';
import type {
  FileWorkerBackupDownloadChunkResult,
  FileWorkerBackupDownloadPlan,
  FileWorkerDeletedWorkspace,
  FileWorkerDerivedTextInput,
  FileWorkerDerivedTextOutcome,
  FileWorkerErrorCode,
  FileWorkerExportPlace,
  FileWorkerInstallPackageFilesResult,
  FileWorkerKeepAsFoundInput,
  FileWorkerKeptWorkspace,
  FileWorkerKnowledgeSearchMatch,
  FileWorkerMatchedHistoryItem,
  FileWorkerMessage,
  FileWorkerNotebookListPage,
  FileWorkerNotebookPageOrigin,
  FileWorkerNotebookRefusal,
  FileWorkerNotebookValidation,
  FileWorkerPinnedNotebookPage,
  FileWorkerReply,
  FileWorkerRequest,
  FileWorkerRetireRestoreSlotInput,
  FileWorkerReverseWorkspaceRestoreResult,
  FileWorkerSealClosureInput,
  FileWorkerStageWorkspaceRestoreResult,
  FileWorkerStoredNotebook,
  FileWorkerSuppressionImpact,
  FileWorkerSwapWorkspaceRestoreResult,
  FileWorkerSyncWorkspaceConfigResult,
  FileWorkerVerifyPlacedRestoreResult,
  FileWorkerWorkspaceBackupEstimateResult,
  FileWorkerWorkspaceBackupVerifyResult,
  FileWorkerWorkspaceDamage,
  FileWorkerWorkspaceExportVerifyResult,
  FileWorkerWorkspaceLoss,
  FileWorkerWorkspaceRestoreScan,
  FileWorkerWorkspaceRestoreSlots,
  FileWorkerWriteExportInput,
  SerializedAepSnapshotRecord,
} from './file-worker-protocol.js';
import type { UnsupportedRecord } from './fs-layout.js';
import type { WorkspaceSettingsEdit } from './workspace-settings-file.js';

/** Typed error raised by the shared off-Main file worker. */
export class FileWorkerError extends Error {
  constructor(
    public readonly code: FileWorkerErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'FileWorkerError';
  }
}

type FileWorkerCallRequest =
  | Omit<Extract<FileWorkerRequest, { kind: 'write-atomic' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'write-content-verified' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'read-verified' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'read-text' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'exists' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'sync-tree' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'ensure-workspace-kb-config' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'search-knowledge-pages' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'list-notebook-pages' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'list-notebook-page-origins' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'read-pinned-notebook-page' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'read-notebook-origins' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'read-notebook-pages' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'parse-scope-schema' }>, 'id'>
  | ({ readonly kind: 'attribute-notebook-pages' } & NotebookPageEdits)
  | Omit<Extract<FileWorkerRequest, { kind: 'validate-notebook-candidate' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'validate-memory-candidate' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'compute-suppression-impact' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'remint-knowledge-package' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'config-list' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'config-read' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'config-read-tree' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'config-save' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'config-delete' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'append-text-durable' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'read-jsonl-dir' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'user-kb-config' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'read-workspace-knowledge-mounts' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'dir-is-empty' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'assert-canonical-dirs' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'measure-files' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'measure-derived-tree' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'write-derived-text' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'write-derived-texts' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'remove-derived-tree' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'install-package-files' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'remove-package-files' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'exec-notebook-git' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'find-notebook-introducing-commits' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'write-knowledge-package-format' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'verify-knowledge-package-format' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'copy-workspace-for-export' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'measure-workspace-export' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'write-workspace-export' }>, 'id'>
  | Omit<
      Extract<
        FileWorkerRequest,
        { kind: 'open-workspace-export' | 'remove-staged-workspace-export' }
      >,
      'id'
    >
  | Omit<Extract<FileWorkerRequest, { kind: 'list-staged-workspace-exports' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'estimate-workspace-backup' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'capture-workspace-backup' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'list-workspace-backups' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'remove-workspace-backup' }>, 'id'>
  | ({ readonly kind: 'capture-data-root' } & CaptureDataRootInput)
  | ({ readonly kind: 'seal-data-root-backup' } & SealDataRootBackupInput)
  | { readonly kind: 'verify-data-root-backup'; readonly backupRoot: string }
  | Omit<Extract<FileWorkerRequest, { kind: 'read-workspace-restore-copy' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'read-closed-workspace-inventory' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'find-workspace-damage' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'keep-workspace-as-found' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'verify-workspace-backup' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'stage-workspace-restore-tree' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'swap-workspace-restore-roots' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'inspect-and-reverse-workspace-restore' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'verify-kept-workspace' }>, 'id'>
  | ({ readonly kind: 'retire-workspace-restore-slot' } & FileWorkerRetireRestoreSlotInput)
  | Omit<Extract<FileWorkerRequest, { kind: 'list-workspace-restore-slots' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'scan-workspace-restore-slots' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'verify-placed-workspace-restore' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'find-unsupported-workspace-record' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'read-workspace-config-files' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'prepare-backup-download-stream' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'read-backup-download-chunk' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'close-backup-download-stream' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'record-aep-snapshot' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'find-aep-snapshot' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'list-aep-snapshots' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'read-aep-snapshot-by-id' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'sync-workspace-config' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'remove-unused-deletion-copies' }>, 'id'>
  | Omit<Extract<FileWorkerRequest, { kind: 'seal-workspace-deletion-closure' }>, 'id'>
  | ({ readonly kind: 'remove-deleted-workspace' } & FileWorkerDeletedWorkspace)
  | { readonly kind: 'read-worker-transcript'; readonly transcript: ReadTranscriptInput }
  | {
      readonly kind: 'inspect-data-root-backup-posture';
      readonly dataRoot: string;
      readonly deploymentId: string;
    }
  | {
      readonly kind: 'inspect-workspace-backup-posture';
      readonly dataRoot: string;
      readonly workspaceId: string;
    }
  | { readonly kind: 'vault'; readonly step: VaultStep }
  | { readonly kind: 'subscription-account'; readonly step: SubscriptionAccountStep }
  | Omit<Extract<FileWorkerRequest, { kind: 'match-history-items' }>, 'id'>;

function isMutatingFileWorkerRequest(request: FileWorkerCallRequest): boolean {
  if (request.kind === 'user-kb-config') return request.ensure;
  if (request.kind === 'exec-notebook-git') return request.mutating;
  if (request.kind === 'measure-derived-tree') return request.ensure;
  if (request.kind === 'subscription-account') return changesSubscriptionAccounts(request.step);
  return (
    request.kind === 'write-atomic' ||
    request.kind === 'write-content-verified' ||
    request.kind === 'sync-tree' ||
    request.kind === 'ensure-workspace-kb-config' ||
    request.kind === 'config-save' ||
    request.kind === 'config-delete' ||
    request.kind === 'append-text-durable' ||
    request.kind === 'write-derived-text' ||
    request.kind === 'write-derived-texts' ||
    request.kind === 'remove-derived-tree' ||
    request.kind === 'install-package-files' ||
    request.kind === 'remove-package-files' ||
    request.kind === 'write-knowledge-package-format' ||
    request.kind === 'copy-workspace-for-export' ||
    request.kind === 'write-workspace-export' ||
    request.kind === 'open-workspace-export' ||
    request.kind === 'remove-staged-workspace-export' ||
    request.kind === 'capture-workspace-backup' ||
    request.kind === 'remove-workspace-backup' ||
    request.kind === 'capture-data-root' ||
    request.kind === 'seal-data-root-backup' ||
    request.kind === 'keep-workspace-as-found' ||
    request.kind === 'stage-workspace-restore-tree' ||
    request.kind === 'swap-workspace-restore-roots' ||
    request.kind === 'inspect-and-reverse-workspace-restore' ||
    request.kind === 'verify-kept-workspace' ||
    request.kind === 'retire-workspace-restore-slot' ||
    request.kind === 'record-aep-snapshot' ||
    request.kind === 'sync-workspace-config' ||
    request.kind === 'remove-unused-deletion-copies' ||
    request.kind === 'seal-workspace-deletion-closure' ||
    request.kind === 'remove-deleted-workspace'
  );
}

type WorkerOutcome =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: unknown };

interface PendingTask {
  readonly settle: (outcome: WorkerOutcome) => void;
  readonly outcome: Promise<WorkerOutcome>;
  readonly mutating: boolean;
}

interface WorkerSlot {
  readonly worker: Worker;
  readonly pending: Map<number, PendingTask>;
}

const postedFileWorkScope = new AsyncLocalStorage<Set<Promise<void>>>();

/**
 * Tracks every file-worker task actually posted within `fn` and awaits the worker's real
 * completion (or worker exit) for all of them before returning or rethrowing.
 */
export async function withTrackedFileWork<T>(fn: () => Promise<T>): Promise<T> {
  const posted = new Set<Promise<void>>();
  return postedFileWorkScope.run(posted, async () => {
    try {
      return await fn();
    } finally {
      while (posted.size > 0) {
        const snapshot = [...posted];
        await Promise.allSettled(snapshot);
      }
    }
  });
}

class SharedFileWorkerClient {
  private slot: WorkerSlot | null = null;
  private nextId = 1;

  private spawn(): Worker {
    if (import.meta.url.endsWith('.ts')) {
      const vitestBundle = join(
        tmpdir(),
        'nanocore-worker',
        'dist',
        'storage',
        'file-worker-entry.mjs'
      );
      if (process.env.VITEST === 'true' && existsSync(vitestBundle)) {
        return new Worker(pathToFileURL(vitestBundle));
      }
      const require = createRequire(import.meta.url);
      const loader = pathToFileURL(require.resolve('tsx/esm/api')).href;
      const entryUrl = new URL('./file-worker-entry.ts', import.meta.url).href;
      return new Worker(
        `import(${JSON.stringify(loader)}).then(({register}) => { register(); return import(${JSON.stringify(entryUrl)}); });`,
        { eval: true }
      );
    }
    return new Worker(new URL('./file-worker-entry.bundle.mjs', import.meta.url));
  }

  private ensureWorker(): WorkerSlot {
    if (this.slot) return this.slot;
    const worker = this.spawn();
    const pending = new Map<number, PendingTask>();
    const slot: WorkerSlot = { worker, pending };
    worker.unref();
    worker.on('message', (reply: FileWorkerReply) => {
      const entry = pending.get(reply.id);
      if (!entry) return;
      pending.delete(reply.id);
      if (pending.size === 0 && this.slot === slot) {
        worker.unref();
      }
      if (reply.ok) {
        entry.settle({ ok: true, value: reply.value });
      } else {
        entry.settle({ ok: false, error: new FileWorkerError(reply.code, reply.message) });
      }
    });
    const failOwnPending = (cause?: unknown) => {
      if (this.slot === slot) {
        this.slot = null;
      }
      const entries = [...pending.values()];
      pending.clear();
      for (const entry of entries) {
        entry.settle({
          ok: false,
          // Nobody knows how far a change got, so it is not a failure that the owner may repeat.
          error: entry.mutating
            ? new FileWorkerError(
                'recovery_required',
                'The file worker ended before it reported the result of a change.',
                { cause }
              )
            : new FileWorkerError('io_error', 'File worker exited unexpectedly.', { cause }),
        });
      }
    };
    worker.on('error', (error) => failOwnPending(error));
    worker.on('exit', (code) => {
      if (code !== 0 || pending.size > 0) failOwnPending();
      else if (this.slot === slot) this.slot = null;
    });
    this.slot = slot;
    return slot;
  }

  async call<T>(
    request: FileWorkerCallRequest,
    signal?: AbortSignal,
    onAbortAfterPost?: () => void
  ): Promise<T> {
    if (signal?.aborted) {
      throw new FileWorkerError('io_error', 'File operation aborted.');
    }
    const slot = this.ensureWorker();
    const id = this.nextId++;
    const mutating = isMutatingFileWorkerRequest(request);
    const activeScope = postedFileWorkScope.getStore();

    let settleWorker!: PendingTask['settle'];
    const workerOutcome = new Promise<WorkerOutcome>((resolve) => {
      settleWorker = resolve;
    });

    slot.pending.set(id, { settle: settleWorker, outcome: workerOutcome, mutating });
    slot.worker.ref();

    try {
      slot.worker.postMessage({ ...request, id } as FileWorkerRequest);
    } catch (error) {
      slot.pending.delete(id);
      if (slot.pending.size === 0 && this.slot === slot) {
        slot.worker.unref();
      }
      throw new FileWorkerError('io_error', 'Failed to post file worker task.', { cause: error });
    }

    if (activeScope) {
      const done = workerOutcome.then(() => undefined);
      activeScope.add(done);
      void done.finally(() => {
        activeScope.delete(done);
      });
    }

    if (mutating) {
      // Once dispatched to the worker, always return the real mutation outcome to the owner so
      // callers never discard a completed exclusive publication on a mid-flight client abort.
      // Batched disposable spill writes allow cooperative cancellation while still awaiting worker
      // completion so caller cleanup never races an in-flight write.
      const canCancel = request.kind === 'write-derived-texts';
      const onAbort = () => {
        try {
          slot.worker.postMessage({
            kind: 'cancel-task',
            targetId: id,
          } satisfies FileWorkerMessage);
        } catch {
          // Worker already exited.
        }
      };
      if (canCancel && signal) {
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      }
      try {
        const outcome = await workerOutcome;
        if (outcome.ok) return outcome.value as T;
        throw outcome.error;
      } finally {
        if (canCancel && signal) signal.removeEventListener('abort', onAbort);
      }
    }

    if (!signal) {
      const outcome = await workerOutcome;
      if (outcome.ok) return outcome.value as T;
      throw outcome.error;
    }
    let abortNotified = false;
    const notifyAbortAfterPost = () => {
      if (abortNotified) return;
      abortNotified = true;
      onAbortAfterPost?.();
    };
    if (signal.aborted) {
      notifyAbortAfterPost();
      throw new FileWorkerError('io_error', 'File operation aborted.');
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        try {
          slot.worker.postMessage({
            kind: 'cancel-task',
            targetId: id,
          } satisfies FileWorkerMessage);
        } catch {
          // Worker already exited.
        }
        notifyAbortAfterPost();
        reject(new FileWorkerError('io_error', 'File operation aborted.'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      void workerOutcome.then((outcome) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) {
          notifyAbortAfterPost();
          reject(new FileWorkerError('io_error', 'File operation aborted.'));
          return;
        }
        if (outcome.ok) resolve(outcome.value as T);
        else reject(outcome.error);
      });
    });
  }

  async shutdown(drainMs: number): Promise<void> {
    const end = Date.now() + drainMs;
    while (this.slot?.pending.size && Date.now() < end)
      await Promise.race([
        Promise.all([...this.slot.pending.values()].map(({ outcome }) => outcome)),
        new Promise((resolve) => setTimeout(resolve, end - Date.now())),
      ]);
    const slot = this.slot;
    this.slot = null;
    if (!slot) return;
    await slot.worker.terminate();
  }
}

const sharedFileWorker = new SharedFileWorkerClient();

/**
 * Ends the shared off-Main file worker.
 *
 * @param drainMs How long work that runs may still take. A change that is cut then ends like one that
 * a crash cut: its caller learns that nobody knows whether it was made.
 */
export async function shutdownFileWorker(drainMs = 0): Promise<void> {
  await sharedFileWorker.shutdown(drainMs);
}

export function fileWorkerExists(path: string, signal?: AbortSignal): Promise<boolean> {
  return sharedFileWorker
    .call<{ readonly exists: boolean }>({ kind: 'exists', path }, signal)
    .then((res) => res.exists);
}

export function fileWorkerSyncTree(path: string, signal?: AbortSignal): Promise<void> {
  return sharedFileWorker
    .call<{ readonly ok: true }>({ kind: 'sync-tree', path }, signal)
    .then(() => undefined);
}

export function fileWorkerWriteAtomic(
  path: string,
  bytes: Uint8Array | string,
  options?: {
    /** Refuses with `conflict` when the file exists already, and leaves it as it is. */
    readonly createOnly?: boolean | undefined;
    readonly createDirs?: boolean | undefined;
    readonly dirSync?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly byteLength: number; readonly digest: string }> {
  const payload = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes;
  return sharedFileWorker.call(
    {
      kind: 'write-atomic',
      path,
      createOnly: options?.createOnly,
      bytes: new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength),
      createDirs: options?.createDirs,
      dirSync: options?.dirSync,
    },
    options?.signal
  );
}

export function fileWorkerWriteContentVerified(
  path: string,
  bytes: Uint8Array,
  expectedDigest: string,
  options?: {
    readonly createDirs?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<{ readonly existed: boolean; readonly byteLength: number; readonly digest: string }> {
  return sharedFileWorker.call(
    {
      kind: 'write-content-verified',
      path,
      bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      expectedDigest,
      createDirs: options?.createDirs,
    },
    options?.signal
  );
}

/** Reads and verifies one regular file's exact byte length and SHA-256 digest off-Main. */
export async function fileWorkerReadVerifiedBytes(
  input: {
    readonly root: string;
    readonly relativePath: string;
    readonly expectedByteLength?: number | undefined;
    readonly expectedDigest?: string | undefined;
    readonly maxBytes?: number | undefined;
  },
  signal?: AbortSignal
): Promise<Uint8Array> {
  const res = await sharedFileWorker.call<{ readonly bytes: Uint8Array }>(
    {
      kind: 'read-verified',
      root: input.root,
      relativePath: input.relativePath,
      expectedByteLength: input.expectedByteLength,
      expectedDigest: input.expectedDigest,
      maxBytes: input.maxBytes,
    },
    signal
  );
  return res.bytes;
}

export async function fileWorkerReadVerifiedText(
  input: {
    readonly root: string;
    readonly relativePath: string;
    readonly expectedByteLength?: number | undefined;
    readonly expectedDigest?: string | undefined;
    readonly maxBytes?: number | undefined;
  },
  signal?: AbortSignal
): Promise<string> {
  const res = await sharedFileWorker.call<{ readonly bytes: Uint8Array }>(
    {
      kind: 'read-verified',
      root: input.root,
      relativePath: input.relativePath,
      expectedByteLength: input.expectedByteLength,
      expectedDigest: input.expectedDigest,
      maxBytes: input.maxBytes,
    },
    signal
  );
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(res.bytes);
  } catch (error) {
    throw new FileWorkerError('recovery_required', 'Content is not valid UTF-8.', { cause: error });
  }
}

export function fileWorkerReadText(
  path: string,
  options?: { readonly optional?: boolean | undefined; readonly signal?: AbortSignal | undefined }
): Promise<{ readonly exists: boolean; readonly text: string | null }> {
  return sharedFileWorker.call(
    { kind: 'read-text', path, optional: options?.optional },
    options?.signal
  );
}

export function fileWorkerEnsureWorkspaceKnowledgeConfig(
  input: {
    readonly workspaceRoot: string;
    readonly workspaceId: string;
    readonly preferredKnowledgeBaseId?: string | undefined;
  },
  signal?: AbortSignal
): Promise<{ readonly knowledgeBaseId: string }> {
  return sharedFileWorker.call(
    {
      kind: 'ensure-workspace-kb-config',
      workspaceRoot: input.workspaceRoot,
      workspaceId: input.workspaceId,
      ...(input.preferredKnowledgeBaseId !== undefined
        ? { preferredKnowledgeBaseId: input.preferredKnowledgeBaseId }
        : {}),
    },
    signal
  );
}

export function fileWorkerSearchKnowledgePages(
  input: {
    readonly repoPath: string;
    readonly revision: string;
    readonly query: string;
    readonly identity: NotebookIdentity;
  },
  signal?: AbortSignal
): Promise<readonly FileWorkerKnowledgeSearchMatch[]> {
  return sharedFileWorker
    .call<{ readonly matches: readonly FileWorkerKnowledgeSearchMatch[] }>(
      {
        kind: 'search-knowledge-pages',
        repoPath: input.repoPath,
        revision: input.revision,
        query: input.query,
        identity: input.identity,
      },
      signal
    )
    .then((res) => res.matches);
}

export function fileWorkerListNotebookPages(
  input: {
    readonly repoPath: string;
    readonly revision: string;
    readonly identity: NotebookIdentity;
  },
  signal?: AbortSignal
): Promise<readonly FileWorkerNotebookListPage[]> {
  return sharedFileWorker
    .call<{ readonly pages: readonly FileWorkerNotebookListPage[] }>(
      {
        kind: 'list-notebook-pages',
        repoPath: input.repoPath,
        revision: input.revision,
        identity: input.identity,
      },
      signal
    )
    .then((res) => res.pages);
}

/** Finds the work behind the texts that these comparisons name, without giving the texts to Main. */
export function fileWorkerReadNotebookOrigins(
  input: {
    readonly repoPath: string;
    readonly identity: NotebookIdentity;
    readonly comparisons: readonly NotebookComparison[];
  },
  signal?: AbortSignal
): Promise<readonly NotebookChange[]> {
  return sharedFileWorker.call({ kind: 'read-notebook-origins', ...input }, signal);
}

/**
 * Paths and origins of one published revision. A later call reuses them after the revision is still there.
 * The page bytes stay in the file worker.
 */
export function fileWorkerListNotebookPageOrigins(
  input: {
    readonly repoPath: string;
    readonly revision: string;
    readonly identity: NotebookIdentity;
  },
  signal?: AbortSignal
): Promise<readonly FileWorkerNotebookPageOrigin[]> {
  return sharedFileWorker
    .call<{ readonly pages: readonly FileWorkerNotebookPageOrigin[] }>(
      { kind: 'list-notebook-page-origins', ...input },
      signal
    )
    .then((res) => res.pages);
}

/** The newest text of one page whose digest matches, within 100 revisions of that page. */
export function fileWorkerReadPinnedNotebookPage(
  input: {
    readonly repoPath: string;
    readonly revision: string;
    readonly identity: NotebookIdentity;
    readonly objectId: string;
    readonly contentDigest: string;
  },
  signal?: AbortSignal
): Promise<FileWorkerPinnedNotebookPage> {
  return sharedFileWorker.call({ kind: 'read-pinned-notebook-page', ...input }, signal);
}

export function fileWorkerReadNotebookPages(
  input: {
    readonly repoPath: string;
    readonly revision: string;
    readonly ownerKind: 'workspace' | 'user' | 'server';
    readonly ownerScope?: KnowledgeOwnerScope | undefined;
    readonly scopeSchemaText: string;
    readonly paths?: readonly string[] | undefined;
  },
  signal?: AbortSignal
): Promise<FileWorkerStoredNotebook> {
  return sharedFileWorker.call<FileWorkerStoredNotebook>(
    {
      kind: 'read-notebook-pages',
      repoPath: input.repoPath,
      revision: input.revision,
      ownerKind: input.ownerKind,
      ...(input.ownerScope ? { ownerScope: input.ownerScope } : {}),
      scopeSchemaText: input.scopeSchemaText,
      ...(input.paths ? { paths: input.paths } : {}),
    },
    signal
  );
}

export function fileWorkerParseScopeSchema(
  scopeSchemaText: string,
  signal?: AbortSignal
): Promise<ParseScopeKnowledgeSchemaResult> {
  // The file worker already parses this schema when it reads pages; Main only needs the same answer.
  return sharedFileWorker.call<ParseScopeKnowledgeSchemaResult>(
    { kind: 'parse-scope-schema', scopeSchemaText },
    signal
  );
}

/** Stamps only the submitted pages and returns their exact bytes and citations. */
export function fileWorkerAttributeNotebookPages(
  input: NotebookPageEdits
): ReturnType<typeof attributeNotebookPages> {
  return sharedFileWorker.call({ kind: 'attribute-notebook-pages', ...input });
}

export function fileWorkerValidateNotebookCandidate(
  input: Omit<Extract<FileWorkerRequest, { kind: 'validate-notebook-candidate' }>, 'id' | 'kind'>,
  signal?: AbortSignal
): Promise<FileWorkerNotebookValidation> {
  return sharedFileWorker.call<FileWorkerNotebookValidation>(
    {
      kind: 'validate-notebook-candidate',
      ...input,
    },
    signal
  );
}

/** Checks which Sources the pages of a personal memory cite, and then its whole candidate. */
export function fileWorkerValidateMemoryCandidate(
  input: Omit<Extract<FileWorkerRequest, { kind: 'validate-memory-candidate' }>, 'id' | 'kind'>,
  signal?: AbortSignal
): Promise<FileWorkerNotebookValidation | FileWorkerNotebookRefusal> {
  return sharedFileWorker.call({ kind: 'validate-memory-candidate', ...input }, signal);
}

/** Parses notebook pages off-Main to compute citing pages, navigation changes, and confirmation digest. */
export function fileWorkerComputeSuppressionImpact(
  input: Omit<Extract<FileWorkerRequest, { kind: 'compute-suppression-impact' }>, 'id' | 'kind'>,
  signal?: AbortSignal
): Promise<FileWorkerSuppressionImpact> {
  return sharedFileWorker.call<FileWorkerSuppressionImpact>(
    { kind: 'compute-suppression-impact', ...input },
    signal
  );
}

/** Makes the content of a package the content of another Workspace. It writes nothing. */
export function fileWorkerRemintKnowledgePackage(
  content: KnowledgePackageContent,
  signal?: AbortSignal
): Promise<RemintedKnowledgePackage | FileWorkerNotebookRefusal> {
  return sharedFileWorker.call({ kind: 'remint-knowledge-package', content }, signal);
}

export function fileWorkerListConfigFiles(
  input: ConfigListInput,
  signal?: AbortSignal
): Promise<ConfigListResult> {
  return sharedFileWorker.call<ConfigListResult>({ kind: 'config-list', input }, signal);
}

export function fileWorkerReadConfigFile(
  input: ConfigReadInput,
  signal?: AbortSignal
): Promise<ConfigReadResult> {
  return sharedFileWorker.call<ConfigReadResult>({ kind: 'config-read', input }, signal);
}

export function fileWorkerReadConfigTree(
  input: ConfigReadTreeInput,
  signal?: AbortSignal
): Promise<ConfigFileTreeSnapshot> {
  return sharedFileWorker.call<ConfigFileTreeSnapshot>({ kind: 'config-read-tree', input }, signal);
}

export function fileWorkerSaveConfigFile(
  input: ConfigSaveInput,
  signal?: AbortSignal
): Promise<ConfigSaveResult> {
  return sharedFileWorker.call<ConfigSaveResult>({ kind: 'config-save', input }, signal);
}

export function fileWorkerDeleteConfigFile(
  input: ConfigDeleteInput,
  signal?: AbortSignal
): Promise<ConfigDeleteResult> {
  return sharedFileWorker.call<ConfigDeleteResult>({ kind: 'config-delete', input }, signal);
}

export function fileWorkerAppendTextDurable(
  input: {
    readonly parentDir: string;
    readonly dir: string;
    readonly fileName: string;
    readonly text: string;
  },
  signal?: AbortSignal
): Promise<void> {
  return sharedFileWorker
    .call<{ readonly ok: true }>({ kind: 'append-text-durable', ...input }, signal)
    .then(() => undefined);
}

export function fileWorkerReadJsonlDir(
  input: {
    readonly parentDir: string;
    readonly dir: string;
    readonly filePattern: string;
  },
  signal?: AbortSignal
): Promise<readonly { readonly name: string; readonly text: string }[]> {
  return sharedFileWorker
    .call<{ readonly files: readonly { readonly name: string; readonly text: string }[] }>(
      { kind: 'read-jsonl-dir', ...input },
      signal
    )
    .then((res) => res.files);
}

export function fileWorkerUserKnowledgeConfig(
  input: {
    readonly configPath: string;
    readonly memoryRoot: string;
    readonly ensure: boolean;
  },
  signal?: AbortSignal
): Promise<string | null> {
  return sharedFileWorker
    .call<{ readonly knowledgeBaseId: string | null }>({ kind: 'user-kb-config', ...input }, signal)
    .then((res) => res.knowledgeBaseId);
}

export function fileWorkerReadWorkspaceKnowledgeMounts(
  input: { readonly dataRoot: string; readonly workspaceId: string },
  signal?: AbortSignal
): Promise<readonly KnowledgeMount[]> {
  return sharedFileWorker
    .call<{ readonly mounts: readonly KnowledgeMount[] }>(
      { kind: 'read-workspace-knowledge-mounts', ...input },
      signal
    )
    .then((res) => res.mounts);
}

export function fileWorkerDirIsEmpty(path: string, signal?: AbortSignal): Promise<boolean> {
  return sharedFileWorker
    .call<{ readonly empty: boolean }>({ kind: 'dir-is-empty', path }, signal)
    .then((res) => res.empty);
}

export function fileWorkerAssertCanonicalDirs(
  paths: readonly string[],
  signal?: AbortSignal
): Promise<void> {
  return sharedFileWorker
    .call<{ readonly ok: true }>({ kind: 'assert-canonical-dirs', paths }, signal)
    .then(() => undefined);
}

/** Counts the bytes of a derived tree. Anything but plain files and directories makes it fail. */
export function fileWorkerMeasureDerivedTree(
  input: {
    readonly root: string;
    /** Creates the root when it is missing. */
    readonly ensure: boolean;
    readonly stopAfterBytes: number;
  },
  signal?: AbortSignal
): Promise<number> {
  return sharedFileWorker
    .call<{ readonly byteLength: number }>({ kind: 'measure-derived-tree', ...input }, signal)
    .then(({ byteLength }) => byteLength);
}

/**
 * Writes one text for another local process into a private directory, in small parts. The write fails
 * with `conflict` when the text is not the one that its size and digest name. After a failure a part
 * of the file can be there, and the caller removes it.
 */
export function fileWorkerWriteDerivedText(
  input: {
    readonly directory: string;
    readonly name: string;
    readonly text: string;
    readonly byteLength: number;
    readonly contentDigest: string;
    readonly deadlineAt: number;
  },
  signal?: AbortSignal
): Promise<void> {
  return sharedFileWorker
    .call<{ readonly ok: true }>({ kind: 'write-derived-text', ...input }, signal)
    .then(() => undefined);
}

/**
 * Writes a batch of temporary texts for another local process into one private directory. Capacity
 * or deadline exhaustion degrades only the affected entries; content conflicts, invalid UTF-8, or
 * aborts fail the batch immediately.
 */
export function fileWorkerWriteDerivedTexts(
  input: {
    readonly directory: string;
    readonly files: readonly FileWorkerDerivedTextInput[];
    readonly deadlineAt: number;
  },
  signal?: AbortSignal
): Promise<readonly FileWorkerDerivedTextOutcome[]> {
  return sharedFileWorker
    .call<{ readonly results: readonly FileWorkerDerivedTextOutcome[] }>(
      { kind: 'write-derived-texts', ...input },
      signal
    )
    .then(({ results }) => results);
}

/** Removes a file or a tree that can be made again. A missing path is removed already. */
export function fileWorkerRemoveDerivedTree(path: string): Promise<void> {
  return sharedFileWorker
    .call<{ readonly ok: true }>({ kind: 'remove-derived-tree', path })
    .then(() => undefined);
}

export function fileWorkerMeasureFiles(
  paths: readonly string[],
  signal?: AbortSignal
): Promise<readonly { readonly byteLength: number; readonly contentDigest: string }[]> {
  return sharedFileWorker
    .call<{
      readonly measurements: readonly {
        readonly byteLength: number;
        readonly contentDigest: string;
      }[];
    }>({ kind: 'measure-files', paths }, signal)
    .then((res) => res.measurements);
}

export function fileWorkerInstallPackageFiles(
  input: {
    readonly workspaceRoot: string;
    readonly files: readonly {
      readonly relativePath: string;
      readonly sourcePath: string;
      readonly expectedByteLength: number;
      readonly expectedDigest: string;
    }[];
  },
  signal?: AbortSignal
): Promise<FileWorkerInstallPackageFilesResult> {
  return sharedFileWorker.call<FileWorkerInstallPackageFilesResult>(
    { kind: 'install-package-files', ...input },
    signal
  );
}

export function fileWorkerRemovePackageFiles(
  input: {
    readonly copied: readonly string[];
    readonly createdDirectories: readonly string[];
  },
  signal?: AbortSignal
): Promise<void> {
  return sharedFileWorker
    .call<{ readonly ok: true }>({ kind: 'remove-package-files', ...input }, signal)
    .then(() => undefined);
}

export function fileWorkerExecNotebookGit(
  input: {
    readonly repositoryPath: string;
    readonly args: readonly string[];
    readonly input?: string | undefined;
    readonly author: string;
    readonly maxBuffer: number;
    readonly mutating: boolean;
  },
  signal?: AbortSignal
): Promise<Buffer> {
  return sharedFileWorker
    .call<{ readonly bytes: Uint8Array }>({ kind: 'exec-notebook-git', ...input }, signal)
    .then((res) => Buffer.from(res.bytes.buffer, res.bytes.byteOffset, res.bytes.byteLength));
}

export function fileWorkerFindNotebookIntroducingCommits(
  input: {
    readonly repositoryPath: string;
    readonly revision: string;
    readonly expectedBlobs: Readonly<Record<string, string>>;
  },
  signal?: AbortSignal
): Promise<Readonly<Record<string, string>>> {
  return sharedFileWorker
    .call<{ readonly commits: Readonly<Record<string, string>> }>(
      { kind: 'find-notebook-introducing-commits', ...input },
      signal
    )
    .then(({ commits }) => commits);
}

export function fileWorkerWriteKnowledgePackageFormat(
  input: {
    readonly directory: string;
    readonly limits: KnowledgePackageLimits;
    readonly metadata: KnowledgePackageMetadata;
    readonly inlineFiles: readonly { readonly path: string; readonly content: string }[];
    readonly rawFiles: readonly KnowledgePackageFile[];
    readonly canonicalDirs: readonly string[];
  },
  signal?: AbortSignal
): Promise<KnowledgePackageManifest> {
  return sharedFileWorker
    .call<{ readonly manifest: KnowledgePackageManifest }>(
      { kind: 'write-knowledge-package-format', ...input },
      signal
    )
    .then((res) => res.manifest);
}

export function fileWorkerVerifyKnowledgePackageFormat(
  input: {
    readonly directory: string;
    readonly limits: KnowledgePackageLimits;
  },
  signal?: AbortSignal
): Promise<KnowledgePackageManifest> {
  return sharedFileWorker
    .call<{ readonly manifest: KnowledgePackageManifest }>(
      { kind: 'verify-knowledge-package-format', ...input },
      signal
    )
    .then((res) => res.manifest);
}

/** Copies a Workspace for an export. The caller holds its freeze. */
export function fileWorkerCopyWorkspaceForExport(
  input: FileWorkerExportPlace & {
    readonly sourceGeneration: number;
    readonly maxAllowedBytes: number;
  }
): Promise<{ readonly bytes: number }> {
  return sharedFileWorker.call({ kind: 'copy-workspace-for-export', ...input });
}

export function fileWorkerMeasureWorkspaceExport(
  input: FileWorkerWriteExportInput
): Promise<{ readonly bytes: number }> {
  return sharedFileWorker.call({ kind: 'measure-workspace-export', ...input });
}

export function fileWorkerWriteWorkspaceExport(
  input: FileWorkerWriteExportInput & { readonly maxAllowedBytes: number }
): Promise<{ readonly fileCount: number; readonly totalBytes: number }> {
  return sharedFileWorker.call({ kind: 'write-workspace-export', ...input });
}

/** Gives a recorded export its place if it has none yet, and proves that it is whole. */
export function fileWorkerOpenWorkspaceExport(
  input: FileWorkerExportPlace,
  signal?: AbortSignal
): Promise<FileWorkerWorkspaceExportVerifyResult> {
  return sharedFileWorker.call({ kind: 'open-workspace-export', ...input }, signal);
}

export async function fileWorkerRemoveStagedWorkspaceExport(
  input: FileWorkerExportPlace
): Promise<void> {
  await sharedFileWorker.call({ kind: 'remove-staged-workspace-export', ...input });
}

export function fileWorkerListStagedWorkspaceExports(input: {
  readonly dataRoot: string;
  readonly workspaceId?: string | undefined;
}): Promise<readonly { readonly workspaceId: string; readonly exportId: string }[]> {
  return sharedFileWorker.call({ kind: 'list-staged-workspace-exports', ...input });
}

export function fileWorkerEstimateWorkspaceBackup(
  input: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly sourceGeneration: number;
  },
  signal?: AbortSignal
): Promise<FileWorkerWorkspaceBackupEstimateResult> {
  return sharedFileWorker.call<FileWorkerWorkspaceBackupEstimateResult>(
    { kind: 'estimate-workspace-backup', ...input },
    signal
  );
}

export function fileWorkerCaptureWorkspaceBackup(
  input: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly backupId: string;
    readonly sourceGeneration: number;
    readonly capturedRevision: number;
    readonly purpose: ServerWorkspaceBackupPurpose;
    readonly request: ServerWorkspaceBackupRequestBinding | null;
    readonly knowledgeBaseIds?: readonly string[] | undefined;
    readonly omittedVolumes?: readonly string[] | undefined;
    readonly createdAt: string;
    readonly expectedWorkerLossDigest?: string | null | undefined;
    readonly maxAllowedBytes?: number | undefined;
  },
  signal?: AbortSignal
): Promise<FileWorkerWorkspaceBackupVerifyResult> {
  return sharedFileWorker.call<FileWorkerWorkspaceBackupVerifyResult>(
    { kind: 'capture-workspace-backup', ...input },
    signal
  );
}

/** Lists the backups of a Workspace from their sealed manifests, the newest first. */
export function fileWorkerListWorkspaceBackups(
  input: { readonly dataRoot: string; readonly workspaceId: string },
  signal?: AbortSignal
): Promise<ReturnType<typeof listWorkspaceBackups>> {
  return sharedFileWorker.call({ kind: 'list-workspace-backups', ...input }, signal);
}

/**
 * Removes one backup of a Workspace, or what an earlier removal left of it. It answers only after no
 * name leads to its bytes. Only `workspace/backup-removal.ts` decides that a backup may go.
 */
export function fileWorkerRemoveWorkspaceBackup(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly backupId: string;
}): Promise<void> {
  return sharedFileWorker.call({ kind: 'remove-workspace-backup', ...input });
}

/** Copies the whole Data Root, or brings an earlier copy of it up to date. */
export function fileWorkerCaptureDataRoot(input: CaptureDataRootInput): Promise<CapturedDataRoot> {
  return sharedFileWorker.call({ kind: 'capture-data-root', ...input });
}

/** Checks a finished copy of the Data Root and makes it a backup. */
export function fileWorkerSealDataRootBackup(
  input: SealDataRootBackupInput
): Promise<VerifiedDataRootBackup> {
  return sharedFileWorker.call({ kind: 'seal-data-root-backup', ...input });
}

/** Checks a stored backup of the Data Root as a restore does. */
export function fileWorkerVerifyDataRootBackup(
  backupRoot: string,
  signal?: AbortSignal
): Promise<VerifiedDataRootBackup> {
  return sharedFileWorker.call({ kind: 'verify-data-root-backup', backupRoot }, signal);
}

/** Checks a closed Workspace. It fails when the check cannot finish. */
export function fileWorkerReadRestoreCopy(
  input: RestoreCopyInput,
  signal?: AbortSignal
): Promise<InspectedRestoreCopy> {
  return sharedFileWorker.call({ kind: 'read-workspace-restore-copy', input }, signal);
}

export function fileWorkerReadClosedWorkspaceInventory(
  input: ClosedWorkspaceInput,
  signal?: AbortSignal
): Promise<ClosedWorkspaceInventory> {
  return sharedFileWorker.call({ kind: 'read-closed-workspace-inventory', input }, signal);
}

type DamageTarget = {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly sourceGeneration: number;
};

export function fileWorkerFindWorkspaceDamage(
  input: DamageTarget & { readonly includeWorkerLoss: true },
  signal?: AbortSignal
): Promise<FileWorkerWorkspaceDamage | FileWorkerWorkspaceLoss | null>;
export function fileWorkerFindWorkspaceDamage(
  input: DamageTarget & { readonly includeWorkerLoss?: false },
  signal?: AbortSignal
): Promise<FileWorkerWorkspaceDamage | null>;
export function fileWorkerFindWorkspaceDamage(
  input: DamageTarget & { readonly includeWorkerLoss?: boolean },
  signal?: AbortSignal
): Promise<FileWorkerWorkspaceDamage | FileWorkerWorkspaceLoss | null> {
  return sharedFileWorker.call({ kind: 'find-workspace-damage', ...input }, signal);
}

/** Keeps a damaged Workspace as it was found, in a copy that nobody restores. */
export function fileWorkerKeepWorkspaceAsFound(
  input: FileWorkerKeepAsFoundInput,
  signal?: AbortSignal
): Promise<{ readonly manifestDigest: string; readonly bytes: number }> {
  return sharedFileWorker.call({ kind: 'keep-workspace-as-found', ...input }, signal);
}

export function fileWorkerVerifyWorkspaceBackup(
  input: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly backupId: string;
    readonly expectedPurposes?: readonly ServerWorkspaceBackupPurpose[] | undefined;
    readonly expectedSourceGeneration?: number | undefined;
    readonly expectedRequest?: ServerWorkspaceBackupRequestBinding | null | undefined;
  },
  signal?: AbortSignal
): Promise<FileWorkerWorkspaceBackupVerifyResult> {
  return sharedFileWorker.call<FileWorkerWorkspaceBackupVerifyResult>(
    { kind: 'verify-workspace-backup', ...input },
    signal
  );
}

export function fileWorkerStageWorkspaceRestoreTree(
  input: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly backupId: string;
    readonly w7Revision: number;
    readonly previousGeneration: number;
    readonly nextGeneration: number;
    readonly ownerUserId: string;
    readonly server: RestoreServerAuthority;
    readonly accessChangesDigest: string | undefined;
    readonly failedChecks: readonly string[];
    readonly restoredBy: { readonly userId: string; readonly requestId: string };
    readonly expectedPurposes: readonly ServerWorkspaceBackupPurpose[];
    readonly channelsBlocked: boolean;
    readonly maxAllowedBytes?: number | undefined;
  },
  signal?: AbortSignal
): Promise<FileWorkerStageWorkspaceRestoreResult> {
  return sharedFileWorker.call<FileWorkerStageWorkspaceRestoreResult>(
    { kind: 'stage-workspace-restore-tree', ...input },
    signal
  );
}

export function fileWorkerSwapWorkspaceRestoreRoots(
  input: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly w7Revision: number;
    readonly previousGeneration: number;
    readonly nextGeneration: number;
  },
  signal?: AbortSignal
): Promise<FileWorkerSwapWorkspaceRestoreResult> {
  return sharedFileWorker.call<FileWorkerSwapWorkspaceRestoreResult>(
    { kind: 'swap-workspace-restore-roots', ...input },
    signal
  );
}

export function fileWorkerInspectAndReverseWorkspaceRestore(
  input: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly w7Revision: number;
    readonly predecessorGeneration: number;
    readonly candidateGeneration: number;
    readonly inspectOnly?: boolean | undefined;
  },
  signal?: AbortSignal
): Promise<FileWorkerReverseWorkspaceRestoreResult> {
  return sharedFileWorker.call<FileWorkerReverseWorkspaceRestoreResult>(
    { kind: 'inspect-and-reverse-workspace-restore', ...input },
    signal
  );
}

/** Proves that the copy which a restore kept of the replaced Workspace is still complete. */
export function fileWorkerVerifyKeptWorkspace(
  input: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly kept: FileWorkerKeptWorkspace;
  },
  signal?: AbortSignal
): Promise<{ readonly manifestDigest: string }> {
  return sharedFileWorker.call({ kind: 'verify-kept-workspace', ...input }, signal);
}

export function fileWorkerRetireWorkspaceRestoreSlot(
  input: FileWorkerRetireRestoreSlotInput,
  signal?: AbortSignal
): Promise<void> {
  return sharedFileWorker
    .call<{ readonly ok: true }>({ kind: 'retire-workspace-restore-slot', ...input }, signal)
    .then(() => undefined);
}

/** Only boot needs to discover restore slots outside the selected Workspace. */
export function fileWorkerScanWorkspaceRestoreSlots(
  dataRoot: string
): Promise<FileWorkerWorkspaceRestoreScan> {
  return sharedFileWorker.call<FileWorkerWorkspaceRestoreScan>({
    kind: 'scan-workspace-restore-slots',
    dataRoot,
  });
}

export async function fileWorkerListWorkspaceRestoreSlots(
  input: { readonly dataRoot: string; readonly workspaceId: string },
  signal?: AbortSignal
): Promise<FileWorkerWorkspaceRestoreSlots> {
  try {
    return await sharedFileWorker.call<FileWorkerWorkspaceRestoreSlots>(
      { kind: 'list-workspace-restore-slots', ...input },
      signal
    );
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}

export function fileWorkerVerifyPlacedWorkspaceRestore(
  input: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly backupId: string;
    readonly w7Revision: number;
    readonly predecessorGeneration: number;
    readonly nextGeneration: number;
    readonly expectedManifestDigest: string;
    readonly expectedInventoryDigest: string;
    readonly expectedPurposes: readonly ServerWorkspaceBackupPurpose[];
  },
  signal?: AbortSignal
): Promise<FileWorkerVerifyPlacedRestoreResult> {
  return sharedFileWorker.call<FileWorkerVerifyPlacedRestoreResult>(
    { kind: 'verify-placed-workspace-restore', ...input },
    signal
  );
}

/** Finds a record in the files of one Workspace that this release cannot read. */
export function fileWorkerFindUnsupportedWorkspaceRecord(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
}): Promise<UnsupportedRecord | null> {
  return sharedFileWorker.call<UnsupportedRecord | null>({
    kind: 'find-unsupported-workspace-record',
    ...input,
  });
}

export function fileWorkerReadWorkspaceConfigFiles(
  input: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly rootDir?: string | undefined;
  },
  signal?: AbortSignal
): Promise<RawWorkspaceConfigFiles> {
  return sharedFileWorker.call<RawWorkspaceConfigFiles>(
    { kind: 'read-workspace-config-files', ...input },
    signal
  );
}

export function fileWorkerPrepareBackupDownloadStream(
  input: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly backupId: string;
  },
  signal?: AbortSignal
): Promise<FileWorkerBackupDownloadPlan> {
  const streamId = randomUUID();
  return sharedFileWorker.call<FileWorkerBackupDownloadPlan>(
    { kind: 'prepare-backup-download-stream', ...input, streamId },
    signal,
    () => {
      // Post close synchronously on the same worker FIFO so abandoned preparations release their
      // slot immediately after registration before any queued follow-up prepare executes.
      void fileWorkerCloseBackupDownloadStream({ streamId }).catch(() => undefined);
    }
  );
}

export function fileWorkerReadBackupDownloadChunk(
  input: {
    readonly streamId: string;
    readonly fileIndex: number;
    readonly maxBytes: number;
  },
  signal?: AbortSignal
): Promise<FileWorkerBackupDownloadChunkResult> {
  return sharedFileWorker.call<FileWorkerBackupDownloadChunkResult>(
    { kind: 'read-backup-download-chunk', ...input },
    signal
  );
}

export function fileWorkerRecordAepSnapshot(
  input: {
    readonly workspaceId: string;
    readonly databasePath: string;
    readonly environmentPackage: AgentEnvironmentPackage;
    readonly createdAt: string;
  },
  signal?: AbortSignal
): Promise<SerializedAepSnapshotRecord> {
  return sharedFileWorker.call<SerializedAepSnapshotRecord>(
    { kind: 'record-aep-snapshot', ...input },
    signal
  );
}

export function fileWorkerFindAepSnapshot(
  input: {
    readonly workspaceId: string;
    readonly databasePath: string;
    readonly launchId: string;
    readonly snapshotId: string;
  },
  signal?: AbortSignal
): Promise<SerializedAepSnapshotRecord | null> {
  return sharedFileWorker.call<SerializedAepSnapshotRecord | null>(
    { kind: 'find-aep-snapshot', ...input },
    signal
  );
}

export function fileWorkerListAepSnapshots(
  input: {
    readonly workspaceId: string;
    readonly databasePath: string;
    readonly threadIds?: readonly string[] | undefined;
    readonly turnId?: string | undefined;
  },
  signal?: AbortSignal
): Promise<SerializedAepSnapshotRecord[]> {
  return sharedFileWorker.call<SerializedAepSnapshotRecord[]>(
    { kind: 'list-aep-snapshots', ...input },
    signal
  );
}

export function fileWorkerReadAepSnapshotById(
  input: {
    readonly workspaceId: string;
    readonly databasePath: string;
    readonly threadIds?: readonly string[] | undefined;
    readonly snapshotId: string;
  },
  signal?: AbortSignal
): Promise<SerializedAepSnapshotRecord | null> {
  return sharedFileWorker.call<SerializedAepSnapshotRecord | null>(
    { kind: 'read-aep-snapshot-by-id', ...input },
    signal
  );
}

export function fileWorkerCloseBackupDownloadStream(
  input: { readonly streamId: string },
  signal?: AbortSignal
): Promise<void> {
  return sharedFileWorker
    .call<{ readonly ok: true }>({ kind: 'close-backup-download-stream', ...input }, signal)
    .then(() => undefined);
}

export function fileWorkerSyncWorkspaceConfig(
  input: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly edit: WorkspaceSettingsEdit;
    readonly expectedBaseDigest: string;
  },
  signal?: AbortSignal
): Promise<FileWorkerSyncWorkspaceConfigResult> {
  return sharedFileWorker.call<FileWorkerSyncWorkspaceConfigResult>(
    { kind: 'sync-workspace-config', ...input },
    signal
  );
}

/** Removes what an earlier attempt to delete a Workspace of this revision sealed and never used. */
export function fileWorkerRemoveUnusedDeletionCopies(
  input: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly registryRevision: number;
  },
  signal?: AbortSignal
): Promise<void> {
  return sharedFileWorker.call({ kind: 'remove-unused-deletion-copies', ...input }, signal);
}

/** Seals the records that outlive a Workspace. */
export function fileWorkerSealWorkspaceDeletionClosure(
  input: FileWorkerSealClosureInput,
  signal?: AbortSignal
): Promise<{ readonly manifestDigest: string }> {
  return sharedFileWorker.call({ kind: 'seal-workspace-deletion-closure', ...input }, signal);
}

/** Removes what is left of a deleted Workspace, and nothing that somebody put at its place. */
export function fileWorkerRemoveDeletedWorkspace(
  victim: FileWorkerDeletedWorkspace,
  signal?: AbortSignal
): Promise<{ readonly removed: boolean }> {
  return sharedFileWorker.call({ kind: 'remove-deleted-workspace', ...victim }, signal);
}

/** Reads the private copies of a Worker's transcript. Their size bounds the time that this takes. */
export function fileWorkerReadWorkerTranscript(
  transcript: ReadTranscriptInput
): Promise<ReadTranscriptResult> {
  return sharedFileWorker.call({ kind: 'read-worker-transcript', transcript });
}

export function fileWorkerVault(step: VaultStep, signal?: AbortSignal): Promise<VaultStepAnswer> {
  return sharedFileWorker.call({ kind: 'vault', step }, signal);
}

/** Observes deployment data-root backup posture off-Main. */
export function fileWorkerInspectDataRootBackupPosture(
  input: { readonly dataRoot: string; readonly deploymentId: string },
  signal?: AbortSignal
): Promise<DataRootBackupPostureSummary> {
  return sharedFileWorker.call({ kind: 'inspect-data-root-backup-posture', ...input }, signal);
}

/** Observes one Workspace's backup posture off-Main. */
export function fileWorkerInspectWorkspaceBackupPosture(
  input: { readonly dataRoot: string; readonly workspaceId: string },
  signal?: AbortSignal
): Promise<WorkspaceBackupPostureSummary> {
  return sharedFileWorker.call({ kind: 'inspect-workspace-backup-posture', ...input }, signal);
}

/** Runs one step on the files of the subscription accounts. */
export function fileWorkerSubscriptionAccount(
  step: SubscriptionAccountStep
): Promise<SubscriptionAccountAnswer> {
  return sharedFileWorker.call({ kind: 'subscription-account', step });
}

/** Reads, verifies, matches, and projects file-backed history Items off the main loop. */
export function fileWorkerMatchHistoryItems(
  input: {
    readonly dataRoot: string;
    readonly owner: ContentOwner;
    readonly query: string;
    readonly entries: readonly FileBackedEntry[];
    readonly projection: 'excerpt' | 'tool';
    readonly excludeTurnId?: string | undefined;
    readonly maxTextBytes?: number | undefined;
    readonly limit?: number | undefined;
  },
  signal?: AbortSignal
): Promise<{ readonly matches: readonly FileWorkerMatchedHistoryItem[] }> {
  return sharedFileWorker.call({ kind: 'match-history-items', ...input }, signal);
}
