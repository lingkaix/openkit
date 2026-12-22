import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { OperationError } from '../operation-error.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import {
  type SnapshotProof,
  SnapshotProofSchema,
  type SnapshotRequest,
  snapshotStage,
} from './snapshots.js';

const active = new Set<string>();
function unavailable() {
  return new OperationError(
    'unavailable',
    'The Light App snapshot could not be completed. Try again.',
    503
  );
}

function launch(request: SnapshotRequest) {
  const options = { workerData: request };
  if (import.meta.url.endsWith('.ts')) {
    const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm/api')).href;
    const entry = new URL('../storage/app-snapshot-worker.ts', import.meta.url).href;
    return new Worker(
      `import(${JSON.stringify(loader)}).then(({register})=>{register();return import(${JSON.stringify(entry)})})`,
      { ...options, eval: true }
    );
  }
  return new Worker(new URL('../storage/app-snapshot-worker.js', import.meta.url), options);
}

/** A busy app cannot keep a backup, or the shared database worker, busy indefinitely. */
async function snapshot(
  request: SnapshotRequest,
  signal: AbortSignal | undefined
): Promise<SnapshotProof> {
  const worker = launch(request);
  const stop = () => void worker.terminate();
  const timer = setTimeout(stop, Math.max(1, request.deadline - Date.now()));
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const reply = await new Promise<unknown>((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', () => reject(unavailable()));
      worker.once('exit', () => reject(unavailable()));
      if (signal?.aborted) stop();
    });
    if (reply === 'limit_exceeded')
      throw new OperationError(
        'limit_exceeded',
        'Restoring an app requires both recovery copies to fit in 16 MiB each.',
        400
      );
    if (reply === null && request.restoreId)
      throw new OperationError(
        'recovery_required',
        'The selected recovery copy could not be verified.',
        409
      );
    const parsed = SnapshotProofSchema.safeParse(reply);
    if (
      !parsed.success ||
      parsed.data.metadata.snapshotId !== request.snapshotId ||
      Date.now() > request.deadline
    )
      throw unavailable();
    return parsed.data;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    await worker.terminate();
  }
}

/** Only the registered app update can move this request's private copy into recovery storage. */
export async function withSnapshot<T>(
  dataRoot: string,
  workspaceId: string,
  appId: string,
  signal: AbortSignal | undefined,
  apply: (proof: SnapshotProof) => Promise<T>,
  restoreId?: string
): Promise<T> {
  const key = JSON.stringify([dataRoot, workspaceId, appId]);
  if (active.has(key) || active.size >= 2) throw unavailable();
  active.add(key);
  try {
    const request = {
      dataRoot,
      workspaceId,
      appId,
      snapshotId: randomUUID(),
      restoreId,
      deadline: Date.now() + 30_000,
    };
    const stage = dirname(snapshotStage(request));
    if ((await realpath(dirname(stage))) !== dirname(stage)) throw unavailable();
    await mkdir(stage, { mode: 0o700 });
    const owned = await lstat(stage);
    let unknown = false;
    try {
      return await apply(await snapshot(request, signal));
    } catch (error) {
      unknown = error instanceof ControlStoreWorkerError && error.commit === 'unknown';
      throw error;
    } finally {
      if (!unknown) {
        const current = await lstat(stage);
        if (current.dev === owned.dev && current.ino === owned.ino)
          await rm(stage, { recursive: true });
      }
    }
  } finally {
    active.delete(key);
  }
}
