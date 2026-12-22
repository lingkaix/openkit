import {
  parseWorkerLiveReport,
  WORKER_CONTRACT_V2,
  type WorkerLiveReport,
} from '@openkit/worker-protocol';

/**
 * Typed refusal emitted when a live Worker Shim poll fails the published `openkit-worker-v2`
 * contract check (RG-B7). Closes admission and triggers ordinary Sandbox retirement.
 */
export class WorkerReleaseIncompatibleError extends Error {
  readonly code = 'worker_release_incompatible' as const;
  readonly status = 409 as const;

  constructor(message = 'Worker live contract does not match openkit-worker-v2.') {
    super(message);
    this.name = 'WorkerReleaseIncompatibleError';
  }
}

/** Fails closed unless the live Worker Shim reports a valid `openkit-worker-v2` contract (RG-B7). */
export function requireCompatibleWorkerContract(observed: unknown): WorkerLiveReport {
  const parsed = parseWorkerLiveReport(observed);
  if (!parsed || parsed.contract !== WORKER_CONTRACT_V2) {
    throw new WorkerReleaseIncompatibleError();
  }
  return parsed;
}
