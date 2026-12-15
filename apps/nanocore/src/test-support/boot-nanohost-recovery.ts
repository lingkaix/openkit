import type { CoreDb } from '../storage/db.js';
import {
  currentAdmittedTestNanoHostOwner,
  reopenAdmittedTestNanoHost,
} from './admitted-nanohost.js';

/**
 * Boot opens the admitted NanoHost owner once per process. After a fixture restart
 * (`shutdownControlStoreWorkerClient`), the next Boot rejoins the persisted owner before recovery.
 */
export async function bootTestNanoHost(coreDb: CoreDb): Promise<void> {
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!owner) return;
  const probe = await owner.readSnapshot('nanohost.pending-epoch-retirement', {});
  if (probe.state === 'ready') return;
  await reopenAdmittedTestNanoHost(coreDb);
}
