import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { ReceiptSetup } from './receipt-setup-worker.js';

/** Vitest compiles this fixture with the real Worker modules before each run. */
export async function seedReceipt(path: string, receipt: ReceiptSetup) {
  const worker = new Worker(
    join(tmpdir(), 'nanocore-worker', 'dist', 'test-support', 'receipt-setup-worker.js'),
    {
      workerData: { path, receipt },
    }
  );
  const [code] = await once(worker, 'exit');
  if (code !== 0) throw new Error(`Receipt setup worker exited with code ${code}`);
}
