import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { BootDriftReport } from '../config/boot-config.js';
import { configFiles } from '../config/file-operations.js';
import { type FileWorkerMatchedHistoryItem, historyFiles } from '../history/file-operations.js';
import {
  type FileWorkerDerivedTextOutcome,
  type FileWorkerInstallPackageFilesResult,
  type FileWorkerKnowledgeSearchMatch,
  type FileWorkerNotebookListPage,
  type FileWorkerNotebookPageOrigin,
  type FileWorkerNotebookRefusal,
  type FileWorkerNotebookValidation,
  type FileWorkerPinnedNotebookPage,
  type FileWorkerStoredNotebook,
  type FileWorkerSuppressionImpact,
  knowledgeFiles,
} from '../knowledge/file-operations.js';
import type { KnowledgePackageManifest } from '../knowledge/knowledge-package/format.js';
import type {
  KnowledgePackageContent,
  RemintedKnowledgePackage,
} from '../knowledge/knowledge-package-remint.js';
import type { attributeNotebookPages, NotebookPageEdits } from '../knowledge/notebook-edit.js';
import type { NotebookChange } from '../knowledge/notebook-origins.js';
import type { ParseScopeKnowledgeSchemaResult } from '../knowledge/okf.js';
import type { SerializedAepSnapshotRecord } from '../runtime/aep-snapshot-worker-ops.js';
import { runtimeFiles } from '../runtime/file-operations.js';
import type {
  ReadTranscriptInput,
  ReadTranscriptResult,
} from '../runtime/worker-transcript-reading.js';
import { vaultFiles } from '../vault/file-operations.js';
import type { VaultStep, VaultStepAnswer } from '../vault/vault-steps.js';
import type {
  DataRootBackupPostureSummary,
  SealDataRootBackupInput,
  VerifiedDataRootBackup,
} from '../workspace/data-root-backup.js';
import type { CaptureDataRootInput, CapturedDataRoot } from '../workspace/data-root-capture.js';
import {
  type FileWorkerBackupDownloadChunkResult,
  type FileWorkerBackupDownloadPlan,
  type FileWorkerDeletedWorkspace,
  type FileWorkerExportPlace,
  type FileWorkerKeepAsFoundInput,
  type FileWorkerRestoredWorkspaceSqlConfigResult,
  type FileWorkerRetireRestoreSlotInput,
  type FileWorkerReverseWorkspaceRestoreResult,
  type FileWorkerSealClosureInput,
  type FileWorkerStageWorkspaceRestoreResult,
  type FileWorkerSwapWorkspaceRestoreResult,
  type FileWorkerVerifyPlacedRestoreResult,
  type FileWorkerWorkspaceBackupEstimateResult,
  type FileWorkerWorkspaceBackupVerifyResult,
  type FileWorkerWorkspaceDamage,
  type FileWorkerWorkspaceExportVerifyResult,
  type FileWorkerWorkspaceLoss,
  type FileWorkerWorkspaceRestoreScan,
  type FileWorkerWorkspaceRestoreSlots,
  type FileWorkerWriteExportInput,
  workspaceFiles,
} from '../workspace/file-operations.js';
import type {
  listWorkspaceBackups,
  WorkspaceBackupPostureSummary,
} from '../workspace/workspace-backup-shelf.js';
import type {
  ClosedWorkspaceInput,
  ClosedWorkspaceInventory,
  InspectedRestoreCopy,
  RestoreCopyInput,
} from '../workspace/workspace-restore-inventory.js';
import { ControlStoreBusyError } from './control-store-errors.js';
import { storageFiles } from './file-operations.js';
import type {
  FileInput,
  FileOperation,
  FileWorkerCancelMessage,
  FileWorkerErrorCode,
  FileWorkerReply,
} from './file-worker-protocol.js';
import type { UnsupportedRecord } from './fs-layout.js';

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
      if (process.env.VITEST === 'true') {
        return new Worker(
          join(tmpdir(), 'nanocore-worker', 'dist', 'storage', 'file-worker-entry.bundle.mjs')
        );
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
        entry.settle({
          ok: false,
          error:
            reply.code === 'storage_busy'
              ? new ControlStoreBusyError()
              : new FileWorkerError(reply.code, reply.message),
        });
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

  async call<Input extends object, Output>(
    operation: FileOperation<Input, Output>,
    input: NoInfer<Input>,
    signal?: AbortSignal,
    onAbortAfterPost?: () => void
  ): Promise<Output> {
    if (signal?.aborted) {
      throw new FileWorkerError('io_error', 'File operation aborted.');
    }
    const slot = this.ensureWorker();
    const id = this.nextId++;
    const { kind, mutating: effect } = operation;
    // Classify exactly the snapshot we post, including conditional writes.
    const request = { ...input, kind, id };
    const mutating = typeof effect === 'function' ? effect(request) : effect;
    const activeScope = postedFileWorkScope.getStore();

    let settleWorker!: PendingTask['settle'];
    const workerOutcome = new Promise<WorkerOutcome>((resolve) => {
      settleWorker = resolve;
    });

    slot.pending.set(id, { settle: settleWorker, outcome: workerOutcome, mutating });
    slot.worker.ref();

    try {
      slot.worker.postMessage(request);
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
      const canCancel = kind === knowledgeFiles['write-derived-texts'].kind;
      const onAbort = () => {
        try {
          slot.worker.postMessage({
            kind: 'cancel-task',
            targetId: id,
          } satisfies FileWorkerCancelMessage);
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
        if (outcome.ok) return outcome.value as Output;
        throw outcome.error;
      } finally {
        if (canCancel && signal) signal.removeEventListener('abort', onAbort);
      }
    }

    if (!signal) {
      const outcome = await workerOutcome;
      if (outcome.ok) return outcome.value as Output;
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
    return new Promise<Output>((resolve, reject) => {
      const onAbort = () => {
        try {
          slot.worker.postMessage({
            kind: 'cancel-task',
            targetId: id,
          } satisfies FileWorkerCancelMessage);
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
        if (outcome.ok) resolve(outcome.value as Output);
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
  return sharedFileWorker.call(storageFiles.exists, { path }, signal).then((res) => res.exists);
}

export function fileWorkerSyncTree(path: string, signal?: AbortSignal): Promise<void> {
  return sharedFileWorker.call(storageFiles['sync-tree'], { path }, signal).then(() => undefined);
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
    storageFiles['write-atomic'],
    {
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
    storageFiles['write-content-verified'],
    {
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
  input: FileInput<(typeof storageFiles)['read-verified']>,
  signal?: AbortSignal
): Promise<Uint8Array> {
  const res = await sharedFileWorker.call(
    storageFiles['read-verified'],
    {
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
  input: FileInput<(typeof storageFiles)['read-verified']>,
  signal?: AbortSignal
): Promise<string> {
  const res = await sharedFileWorker.call(
    storageFiles['read-verified'],
    {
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
    storageFiles['read-text'],
    { path, optional: options?.optional },
    options?.signal
  );
}

export function fileWorkerEnsureWorkspaceKnowledgeConfig(
  input: FileInput<(typeof configFiles)['ensure-workspace-kb-config']>,
  signal?: AbortSignal
): Promise<{ readonly knowledgeBaseId: string }> {
  return sharedFileWorker.call(
    configFiles['ensure-workspace-kb-config'],
    {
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
  input: FileInput<(typeof knowledgeFiles)['search-knowledge-pages']>,
  signal?: AbortSignal
): Promise<readonly FileWorkerKnowledgeSearchMatch[]> {
  return sharedFileWorker
    .call(
      knowledgeFiles['search-knowledge-pages'],
      {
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
  input: FileInput<(typeof knowledgeFiles)['list-notebook-pages']>,
  signal?: AbortSignal
): Promise<readonly FileWorkerNotebookListPage[]> {
  return sharedFileWorker
    .call(
      knowledgeFiles['list-notebook-pages'],
      { repoPath: input.repoPath, revision: input.revision, identity: input.identity },
      signal
    )
    .then((res) => res.pages);
}

/** Finds the work behind the texts that these comparisons name, without giving the texts to Main. */
export function fileWorkerReadNotebookOrigins(
  input: FileInput<(typeof knowledgeFiles)['read-notebook-origins']>,
  signal?: AbortSignal
): Promise<readonly NotebookChange[]> {
  return sharedFileWorker.call(knowledgeFiles['read-notebook-origins'], input, signal);
}

/**
 * Paths and origins of one published revision. A later call reuses them after the revision is still there.
 * The page bytes stay in the file worker.
 */
export function fileWorkerListNotebookPageOrigins(
  input: FileInput<(typeof knowledgeFiles)['list-notebook-page-origins']>,
  signal?: AbortSignal
): Promise<readonly FileWorkerNotebookPageOrigin[]> {
  return sharedFileWorker
    .call(knowledgeFiles['list-notebook-page-origins'], input, signal)
    .then((res) => res.pages);
}

/** The newest text of one page whose digest matches, within 100 revisions of that page. */
export function fileWorkerReadPinnedNotebookPage(
  input: FileInput<(typeof knowledgeFiles)['read-pinned-notebook-page']>,
  signal?: AbortSignal
): Promise<FileWorkerPinnedNotebookPage> {
  return sharedFileWorker.call(knowledgeFiles['read-pinned-notebook-page'], input, signal);
}

export function fileWorkerReadNotebookPages(
  input: FileInput<(typeof knowledgeFiles)['read-notebook-pages']>,
  signal?: AbortSignal
): Promise<FileWorkerStoredNotebook> {
  return sharedFileWorker.call(
    knowledgeFiles['read-notebook-pages'],
    {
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
  return sharedFileWorker.call(knowledgeFiles['parse-scope-schema'], { scopeSchemaText }, signal);
}

/** Stamps only the submitted pages and returns their exact bytes and citations. */
export function fileWorkerAttributeNotebookPages(
  input: NotebookPageEdits
): ReturnType<typeof attributeNotebookPages> {
  return sharedFileWorker.call(knowledgeFiles['attribute-notebook-pages'], input);
}

export function fileWorkerValidateNotebookCandidate(
  input: FileInput<(typeof knowledgeFiles)['validate-notebook-candidate']>,
  signal?: AbortSignal
): Promise<FileWorkerNotebookValidation> {
  return sharedFileWorker.call(knowledgeFiles['validate-notebook-candidate'], input, signal);
}

/** Checks which Sources the pages of a personal memory cite, and then its whole candidate. */
export function fileWorkerValidateMemoryCandidate(
  input: FileInput<(typeof knowledgeFiles)['validate-memory-candidate']>,
  signal?: AbortSignal
): Promise<FileWorkerNotebookValidation | FileWorkerNotebookRefusal> {
  return sharedFileWorker.call(knowledgeFiles['validate-memory-candidate'], input, signal);
}

/** Parses notebook pages off-Main to compute citing pages, navigation changes, and confirmation digest. */
export function fileWorkerComputeSuppressionImpact(
  input: FileInput<(typeof knowledgeFiles)['compute-suppression-impact']>,
  signal?: AbortSignal
): Promise<FileWorkerSuppressionImpact> {
  return sharedFileWorker.call(knowledgeFiles['compute-suppression-impact'], input, signal);
}

/** Makes the content of a package the content of another Workspace. It writes nothing. */
export function fileWorkerRemintKnowledgePackage(
  content: KnowledgePackageContent,
  signal?: AbortSignal
): Promise<RemintedKnowledgePackage | FileWorkerNotebookRefusal> {
  return sharedFileWorker.call(knowledgeFiles['remint-knowledge-package'], { content }, signal);
}

export function fileWorkerReadJsonlDir(
  input: FileInput<(typeof storageFiles)['read-jsonl-dir']>,
  signal?: AbortSignal
): Promise<readonly { readonly name: string; readonly text: string }[]> {
  return sharedFileWorker
    .call(storageFiles['read-jsonl-dir'], input, signal)
    .then((res) => res.files);
}

export function fileWorkerAssertKnowledgeMountNamespaces(
  input: FileInput<(typeof configFiles)['assert-knowledge-mount-namespaces']>,
  signal?: AbortSignal
): Promise<void> {
  return sharedFileWorker
    .call(configFiles['assert-knowledge-mount-namespaces'], input, signal)
    .then(() => undefined);
}

export function fileWorkerDirIsEmpty(path: string, signal?: AbortSignal): Promise<boolean> {
  return sharedFileWorker
    .call(storageFiles['dir-is-empty'], { path }, signal)
    .then((res) => res.empty);
}

export function fileWorkerAssertCanonicalDirs(
  paths: readonly string[],
  signal?: AbortSignal
): Promise<void> {
  return sharedFileWorker
    .call(storageFiles['assert-canonical-dirs'], { paths }, signal)
    .then(() => undefined);
}

/** Counts the bytes of a derived tree. Anything but plain files and directories makes it fail. */
export function fileWorkerMeasureDerivedTree(
  input: FileInput<(typeof knowledgeFiles)['measure-derived-tree']>,
  signal?: AbortSignal
): Promise<number> {
  return sharedFileWorker
    .call(knowledgeFiles['measure-derived-tree'], input, signal)
    .then(({ byteLength }) => byteLength);
}

/**
 * Writes one text for another local process into a private directory, in small parts. The write fails
 * with `conflict` when the text is not the one that its size and digest name. After a failure a part
 * of the file can be there, and the caller removes it.
 */
export function fileWorkerWriteDerivedText(
  input: FileInput<(typeof knowledgeFiles)['write-derived-text']>,
  signal?: AbortSignal
): Promise<void> {
  return sharedFileWorker
    .call(knowledgeFiles['write-derived-text'], input, signal)
    .then(() => undefined);
}

/**
 * Writes a batch of temporary texts for another local process into one private directory. Capacity
 * or deadline exhaustion degrades only the affected entries; content conflicts, invalid UTF-8, or
 * aborts fail the batch immediately.
 */
export function fileWorkerWriteDerivedTexts(
  input: FileInput<(typeof knowledgeFiles)['write-derived-texts']>,
  signal?: AbortSignal
): Promise<readonly FileWorkerDerivedTextOutcome[]> {
  return sharedFileWorker
    .call(knowledgeFiles['write-derived-texts'], input, signal)
    .then(({ results }) => results);
}

/** Removes a file or a tree that can be made again. A missing path is removed already. */
export function fileWorkerRemoveDerivedTree(path: string): Promise<void> {
  return sharedFileWorker
    .call(knowledgeFiles['remove-derived-tree'], { path })
    .then(() => undefined);
}

export function fileWorkerMeasureFiles(
  paths: readonly string[],
  signal?: AbortSignal
): Promise<readonly { readonly byteLength: number; readonly contentDigest: string }[]> {
  return sharedFileWorker
    .call(storageFiles['measure-files'], { paths }, signal)
    .then((res) => res.measurements);
}

export function fileWorkerInstallPackageFiles(
  input: FileInput<(typeof knowledgeFiles)['install-package-files']>,
  signal?: AbortSignal
): Promise<FileWorkerInstallPackageFilesResult> {
  return sharedFileWorker.call(knowledgeFiles['install-package-files'], input, signal);
}

export function fileWorkerRemovePackageFiles(
  input: FileInput<(typeof knowledgeFiles)['remove-package-files']>,
  signal?: AbortSignal
): Promise<void> {
  return sharedFileWorker
    .call(knowledgeFiles['remove-package-files'], input, signal)
    .then(() => undefined);
}

export function fileWorkerExecNotebookGit(
  input: FileInput<(typeof knowledgeFiles)['exec-notebook-git']>,
  signal?: AbortSignal
): Promise<Buffer> {
  return sharedFileWorker
    .call(knowledgeFiles['exec-notebook-git'], input, signal)
    .then((res) => Buffer.from(res.bytes.buffer, res.bytes.byteOffset, res.bytes.byteLength));
}

export function fileWorkerFindNotebookIntroducingCommits(
  input: FileInput<(typeof knowledgeFiles)['find-notebook-introducing-commits']>,
  signal?: AbortSignal
): Promise<Readonly<Record<string, string>>> {
  return sharedFileWorker
    .call(knowledgeFiles['find-notebook-introducing-commits'], input, signal)
    .then(({ commits }) => commits);
}

export function fileWorkerWriteKnowledgePackageFormat(
  input: FileInput<(typeof knowledgeFiles)['write-knowledge-package-format']>,
  signal?: AbortSignal
): Promise<KnowledgePackageManifest> {
  return sharedFileWorker
    .call(knowledgeFiles['write-knowledge-package-format'], input, signal)
    .then((res) => res.manifest);
}

export function fileWorkerVerifyKnowledgePackageFormat(
  input: FileInput<(typeof knowledgeFiles)['verify-knowledge-package-format']>,
  signal?: AbortSignal
): Promise<KnowledgePackageManifest> {
  return sharedFileWorker
    .call(knowledgeFiles['verify-knowledge-package-format'], input, signal)
    .then((res) => res.manifest);
}

/** Copies a Workspace for an export. The caller holds its freeze. */
export function fileWorkerCopyWorkspaceForExport(
  input: FileWorkerExportPlace & {
    readonly sourceGeneration: number;
    readonly maxAllowedBytes: number;
  }
): Promise<{ readonly bytes: number }> {
  return sharedFileWorker.call(workspaceFiles['copy-workspace-for-export'], input);
}

export function fileWorkerMeasureWorkspaceExport(
  input: FileWorkerWriteExportInput
): Promise<{ readonly bytes: number }> {
  return sharedFileWorker.call(workspaceFiles['measure-workspace-export'], input);
}

export function fileWorkerWriteWorkspaceExport(
  input: FileWorkerWriteExportInput & { readonly maxAllowedBytes: number }
): Promise<{ readonly fileCount: number; readonly totalBytes: number }> {
  return sharedFileWorker.call(workspaceFiles['write-workspace-export'], input);
}

/** Gives a recorded export its place if it has none yet, and proves that it is whole. */
export function fileWorkerOpenWorkspaceExport(
  input: FileWorkerExportPlace,
  signal?: AbortSignal
): Promise<FileWorkerWorkspaceExportVerifyResult> {
  return sharedFileWorker.call(workspaceFiles['open-workspace-export'], input, signal);
}

export async function fileWorkerRemoveStagedWorkspaceExport(
  input: FileWorkerExportPlace
): Promise<void> {
  await sharedFileWorker.call(workspaceFiles['remove-staged-workspace-export'], input);
}

export function fileWorkerListStagedWorkspaceExports(
  input: FileInput<(typeof workspaceFiles)['list-staged-workspace-exports']>
): Promise<readonly { readonly workspaceId: string; readonly exportId: string }[]> {
  return sharedFileWorker.call(workspaceFiles['list-staged-workspace-exports'], input);
}

export function fileWorkerEstimateWorkspaceBackup(
  input: FileInput<(typeof workspaceFiles)['estimate-workspace-backup']>,
  signal?: AbortSignal
): Promise<FileWorkerWorkspaceBackupEstimateResult> {
  return sharedFileWorker.call(workspaceFiles['estimate-workspace-backup'], input, signal);
}

export function fileWorkerCaptureWorkspaceBackup(
  input: FileInput<(typeof workspaceFiles)['capture-workspace-backup']>,
  signal?: AbortSignal
): Promise<FileWorkerWorkspaceBackupVerifyResult> {
  return sharedFileWorker.call(workspaceFiles['capture-workspace-backup'], input, signal);
}

/** Lists the backups of a Workspace from their sealed manifests, the newest first. */
export function fileWorkerListWorkspaceBackups(
  input: FileInput<(typeof workspaceFiles)['list-workspace-backups']>,
  signal?: AbortSignal
): Promise<ReturnType<typeof listWorkspaceBackups>> {
  return sharedFileWorker.call(workspaceFiles['list-workspace-backups'], input, signal);
}

/**
 * Removes one backup of a Workspace, or what an earlier removal left of it. It answers only after no
 * name leads to its bytes. Only `workspace/backup-removal.ts` decides that a backup may go.
 */
export async function fileWorkerRemoveWorkspaceBackup(
  input: FileInput<(typeof workspaceFiles)['remove-workspace-backup']>
): Promise<void> {
  await sharedFileWorker.call(workspaceFiles['remove-workspace-backup'], input);
}

/** Copies the whole Data Root, or brings an earlier copy of it up to date. */
export function fileWorkerCaptureDataRoot(input: CaptureDataRootInput): Promise<CapturedDataRoot> {
  return sharedFileWorker.call(workspaceFiles['capture-data-root'], input);
}

/** Checks a finished copy of the Data Root and makes it a backup. */
export function fileWorkerSealDataRootBackup(
  input: SealDataRootBackupInput
): Promise<VerifiedDataRootBackup> {
  return sharedFileWorker.call(workspaceFiles['seal-data-root-backup'], input);
}

/** Checks a stored backup of the Data Root as a restore does. */
export function fileWorkerVerifyDataRootBackup(
  backupRoot: string,
  signal?: AbortSignal
): Promise<VerifiedDataRootBackup> {
  return sharedFileWorker.call(workspaceFiles['verify-data-root-backup'], { backupRoot }, signal);
}

/** Checks a closed Workspace. It fails when the check cannot finish. */
export function fileWorkerReadRestoreCopy(
  input: RestoreCopyInput,
  signal?: AbortSignal
): Promise<InspectedRestoreCopy> {
  return sharedFileWorker.call(workspaceFiles['read-workspace-restore-copy'], { input }, signal);
}

export function fileWorkerReadClosedWorkspaceInventory(
  input: ClosedWorkspaceInput,
  signal?: AbortSignal
): Promise<ClosedWorkspaceInventory> {
  return sharedFileWorker.call(
    workspaceFiles['read-closed-workspace-inventory'],
    { input },
    signal
  );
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
  return sharedFileWorker.call(workspaceFiles['find-workspace-damage'], input, signal);
}

/** Keeps a damaged Workspace as it was found, in a copy that nobody restores. */
export function fileWorkerKeepWorkspaceAsFound(
  input: FileWorkerKeepAsFoundInput,
  signal?: AbortSignal
): Promise<{ readonly manifestDigest: string; readonly bytes: number }> {
  return sharedFileWorker.call(workspaceFiles['keep-workspace-as-found'], input, signal);
}

export function fileWorkerVerifyWorkspaceBackup(
  input: FileInput<(typeof workspaceFiles)['verify-workspace-backup']>,
  signal?: AbortSignal
): Promise<FileWorkerWorkspaceBackupVerifyResult> {
  return sharedFileWorker.call(workspaceFiles['verify-workspace-backup'], input, signal);
}

export function fileWorkerStageWorkspaceRestoreTree(
  input: FileInput<(typeof workspaceFiles)['stage-workspace-restore-tree']>,
  signal?: AbortSignal
): Promise<FileWorkerStageWorkspaceRestoreResult> {
  return sharedFileWorker.call(workspaceFiles['stage-workspace-restore-tree'], input, signal);
}

export function fileWorkerSwapWorkspaceRestoreRoots(
  input: FileInput<(typeof workspaceFiles)['swap-workspace-restore-roots']>,
  signal?: AbortSignal
): Promise<FileWorkerSwapWorkspaceRestoreResult> {
  return sharedFileWorker.call(workspaceFiles['swap-workspace-restore-roots'], input, signal);
}

export function fileWorkerInspectAndReverseWorkspaceRestore(
  input: FileInput<(typeof workspaceFiles)['inspect-and-reverse-workspace-restore']>,
  signal?: AbortSignal
): Promise<FileWorkerReverseWorkspaceRestoreResult> {
  return sharedFileWorker.call(
    workspaceFiles['inspect-and-reverse-workspace-restore'],
    input,
    signal
  );
}

/** Proves that the copy which a restore kept of the replaced Workspace is still complete. */
export function fileWorkerVerifyKeptWorkspace(
  input: FileInput<(typeof workspaceFiles)['verify-kept-workspace']>,
  signal?: AbortSignal
): Promise<{ readonly manifestDigest: string }> {
  return sharedFileWorker.call(workspaceFiles['verify-kept-workspace'], input, signal);
}

export function fileWorkerRetireWorkspaceRestoreSlot(
  input: FileWorkerRetireRestoreSlotInput,
  signal?: AbortSignal
): Promise<void> {
  return sharedFileWorker
    .call(workspaceFiles['retire-workspace-restore-slot'], input, signal)
    .then(() => undefined);
}

/** Only boot needs to discover restore slots outside the selected Workspace. */
export function fileWorkerScanWorkspaceRestoreSlots(
  dataRoot: string
): Promise<FileWorkerWorkspaceRestoreScan> {
  return sharedFileWorker.call(workspaceFiles['scan-workspace-restore-slots'], { dataRoot });
}

export async function fileWorkerListWorkspaceRestoreSlots(
  input: FileInput<(typeof workspaceFiles)['list-workspace-restore-slots']>,
  signal?: AbortSignal
): Promise<FileWorkerWorkspaceRestoreSlots> {
  try {
    return await sharedFileWorker.call(
      workspaceFiles['list-workspace-restore-slots'],
      input,
      signal
    );
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}

export function fileWorkerVerifyPlacedWorkspaceRestore(
  input: FileInput<(typeof workspaceFiles)['verify-placed-workspace-restore']>,
  signal?: AbortSignal
): Promise<FileWorkerVerifyPlacedRestoreResult> {
  return sharedFileWorker.call(workspaceFiles['verify-placed-workspace-restore'], input, signal);
}

/** Finds a record in the files of one Workspace that this release cannot read. */
export function fileWorkerFindUnsupportedWorkspaceRecord(
  input: FileInput<(typeof workspaceFiles)['find-unsupported-workspace-record']>
): Promise<UnsupportedRecord | null> {
  return sharedFileWorker.call(workspaceFiles['find-unsupported-workspace-record'], input);
}

export function fileWorkerReadRestoredWorkspaceSqlConfig(
  input: FileInput<(typeof workspaceFiles)['read-restored-workspace-sql-config']>,
  signal?: AbortSignal
): Promise<FileWorkerRestoredWorkspaceSqlConfigResult> {
  return sharedFileWorker.call(workspaceFiles['read-restored-workspace-sql-config'], input, signal);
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
  return sharedFileWorker.call(
    workspaceFiles['prepare-backup-download-stream'],
    { ...input, streamId },
    signal,
    () => {
      // Post close synchronously on the same worker FIFO so abandoned preparations release their
      // slot immediately after registration before any queued follow-up prepare executes.
      void fileWorkerCloseBackupDownloadStream({ streamId }).catch(() => undefined);
    }
  );
}

export function fileWorkerReadBackupDownloadChunk(
  input: FileInput<(typeof workspaceFiles)['read-backup-download-chunk']>,
  signal?: AbortSignal
): Promise<FileWorkerBackupDownloadChunkResult> {
  return sharedFileWorker.call(workspaceFiles['read-backup-download-chunk'], input, signal);
}

export function fileWorkerRecordAepSnapshot(
  input: FileInput<(typeof runtimeFiles)['record-aep-snapshot']>,
  signal?: AbortSignal
): Promise<SerializedAepSnapshotRecord> {
  return sharedFileWorker.call(runtimeFiles['record-aep-snapshot'], input, signal);
}

export function fileWorkerFindAepSnapshot(
  input: FileInput<(typeof runtimeFiles)['find-aep-snapshot']>,
  signal?: AbortSignal
): Promise<SerializedAepSnapshotRecord | null> {
  return sharedFileWorker.call(runtimeFiles['find-aep-snapshot'], input, signal);
}

export function fileWorkerListAepSnapshots(
  input: FileInput<(typeof runtimeFiles)['list-aep-snapshots']>,
  signal?: AbortSignal
): Promise<SerializedAepSnapshotRecord[]> {
  return sharedFileWorker.call(runtimeFiles['list-aep-snapshots'], input, signal);
}

export function fileWorkerReadAepSnapshotById(
  input: FileInput<(typeof runtimeFiles)['read-aep-snapshot-by-id']>,
  signal?: AbortSignal
): Promise<SerializedAepSnapshotRecord | null> {
  return sharedFileWorker.call(runtimeFiles['read-aep-snapshot-by-id'], input, signal);
}

export function fileWorkerCloseBackupDownloadStream(
  input: FileInput<(typeof workspaceFiles)['close-backup-download-stream']>,
  signal?: AbortSignal
): Promise<void> {
  return sharedFileWorker
    .call(workspaceFiles['close-backup-download-stream'], input, signal)
    .then(() => undefined);
}

/** Removes what an earlier attempt to delete a Workspace of this revision sealed and never used. */
export function fileWorkerRemoveUnusedDeletionCopies(
  input: FileInput<(typeof workspaceFiles)['remove-unused-deletion-copies']>,
  signal?: AbortSignal
): Promise<void> {
  return sharedFileWorker.call(workspaceFiles['remove-unused-deletion-copies'], input, signal);
}

/** Seals the records that outlive a Workspace. */
export function fileWorkerSealWorkspaceDeletionClosure(
  input: FileWorkerSealClosureInput,
  signal?: AbortSignal
): Promise<{ readonly manifestDigest: string }> {
  return sharedFileWorker.call(workspaceFiles['seal-workspace-deletion-closure'], input, signal);
}

/** Removes what is left of a deleted Workspace, and nothing that somebody put at its place. */
export function fileWorkerRemoveDeletedWorkspace(
  victim: FileWorkerDeletedWorkspace,
  signal?: AbortSignal
): Promise<{ readonly removed: boolean }> {
  return sharedFileWorker.call(workspaceFiles['remove-deleted-workspace'], victim, signal);
}

/** Reads the private copies of a Worker's transcript. Their size bounds the time that this takes. */
export function fileWorkerReadWorkerTranscript(
  transcript: ReadTranscriptInput
): Promise<ReadTranscriptResult> {
  return sharedFileWorker.call(runtimeFiles['read-worker-transcript'], { transcript });
}

export function fileWorkerVault(step: VaultStep, signal?: AbortSignal): Promise<VaultStepAnswer> {
  return sharedFileWorker.call(vaultFiles.vault, { step }, signal);
}

/** Observes deployment data-root backup posture off-Main. */
export function fileWorkerInspectDataRootBackupPosture(
  input: FileInput<(typeof workspaceFiles)['inspect-data-root-backup-posture']>,
  signal?: AbortSignal
): Promise<DataRootBackupPostureSummary> {
  return sharedFileWorker.call(workspaceFiles['inspect-data-root-backup-posture'], input, signal);
}

/** Observes one Workspace's backup posture off-Main. */
export function fileWorkerInspectWorkspaceBackupPosture(
  input: FileInput<(typeof workspaceFiles)['inspect-workspace-backup-posture']>,
  signal?: AbortSignal
): Promise<WorkspaceBackupPostureSummary> {
  return sharedFileWorker.call(workspaceFiles['inspect-workspace-backup-posture'], input, signal);
}

/** Compares observable on-disk `config/boot.jsonc` inputs against captured launch facts off-Main. */
export function fileWorkerInspectBootDrift(
  input: FileInput<(typeof configFiles)['inspect-boot-drift']>,
  signal?: AbortSignal
): Promise<BootDriftReport> {
  return sharedFileWorker.call(configFiles['inspect-boot-drift'], input, signal);
}

/** Reads, verifies, matches, and projects file-backed history Items off the main loop. */
export function fileWorkerMatchHistoryItems(
  input: FileInput<(typeof historyFiles)['match-history-items']>,
  signal?: AbortSignal
): Promise<{ readonly matches: readonly FileWorkerMatchedHistoryItem[] }> {
  return sharedFileWorker.call(historyFiles['match-history-items'], input, signal);
}
