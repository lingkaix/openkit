import { type MessagePort, parentPort } from 'node:worker_threads';
import type { initialWorkspaceW1 } from '../storage/workspace-recovery-target-native.js';

interface FixtureRequest {
  dataRoot: string;
  publication: ReturnType<typeof initialWorkspaceW1>;
  done: Int32Array;
  port: MessagePort;
}

// Reuse the worker across fixtures, but close each database before waking the caller.
parentPort?.on('message', async ({ dataRoot, publication, done, port }: FixtureRequest) => {
  try {
    const { openCoreDb } = await import('../storage/db.js');
    const { publishWorkspaceW1InDb } = await import(
      '../storage/workspace-recovery-target-native.js'
    );
    const db = openCoreDb(dataRoot);
    try {
      db.sqlite.transaction(() => publishWorkspaceW1InDb(db, publication)).immediate();
    } finally {
      db.sqlite.close();
    }
    port.postMessage(null);
  } catch (error) {
    port.postMessage(error);
  } finally {
    port.close();
    Atomics.store(done, 0, 1);
    Atomics.notify(done, 0);
  }
});
