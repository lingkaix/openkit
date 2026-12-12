import { chmodSync, statSync } from 'node:fs';
import { parentPort, receiveMessageOnPort, workerData } from 'node:worker_threads';
import { openWorkspaceGenerationSqliteForWorker } from './db.js';
import { makeVaultHistoryInert } from './vault-portable.js';
import { runWorkspaceCaptureWorker, type WorkspaceCaptureControl } from './workspace-backup.js';
import { WorkspaceRecoveryError } from './workspace-recovery-error.js';

/** Scrub deleted payloads and free pages too: the portable artifact contains SQLite bytes. */
function redactVaultBackup(path: string) {
  const mode = statSync(path).mode & 0o777;
  chmodSync(path, 0o600);
  try {
    const sqlite = openWorkspaceGenerationSqliteForWorker(path, { readonly: false });
    try {
      sqlite.pragma('secure_delete=ON');
      sqlite.transaction(() => makeVaultHistoryInert(sqlite))();
      sqlite.exec('VACUUM');
      sqlite.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      sqlite.close();
    }
  } finally {
    chmodSync(path, mode);
  }
}

const port = parentPort!;
const signal = new Int32Array(workerData.signal);
/** The one request-private rendezvous never blocks Main or a native writer host. */
function control(request: WorkspaceCaptureControl): number | undefined {
  Atomics.store(signal, 0, 0);
  port.postMessage(request);
  while (Atomics.load(signal, 0) === 0) Atomics.wait(signal, 0, 0);
  const reply = receiveMessageOnPort(port)?.message;
  if (!reply?.ok)
    throw new WorkspaceRecoveryError('recovery-required', 'Capture admission requires inspection.');
  return reply.result;
}
if (typeof workerData.vaultPath === 'string') {
  redactVaultBackup(workerData.vaultPath);
  port.postMessage('redacted');
} else
  try {
    const captured = await runWorkspaceCaptureWorker(
      workerData.input,
      control,
      redactVaultBackup,
      workerData.automatic
    );
    if (captured) {
      const { manifest: _, ...result } = captured;
      port.postMessage({ kind: 'done', result });
    } else port.postMessage({ kind: 'done', result: null });
  } catch (error) {
    port.postMessage({
      kind: 'failed',
      code: error instanceof WorkspaceRecoveryError ? error.code : 'recovery-required',
    });
  }
