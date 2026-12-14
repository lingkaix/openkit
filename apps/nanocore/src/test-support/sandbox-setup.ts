import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { NanoHostCreatorSession } from '../runtime/nanohost-effect-identity.js';
import type { SandboxSetup } from './sandbox-setup-worker.js';

/** Resolve only after the fixture writer has closed its real Native connection. */
export async function seedSandbox(path: string, setup: SandboxSetup) {
  const worker = new Worker(
    join(tmpdir(), 'nanocore-worker', 'dist', 'test-support', 'sandbox-setup-worker.js'),
    { workerData: { path, setup } }
  );
  let result: NanoHostCreatorSession | null | undefined;
  worker.once('message', (value) => {
    result = value;
  });
  const [code] = await once(worker, 'exit');
  if (code !== 0) throw new Error(`Sandbox fixture worker exited with code ${code}`);
  return result;
}
