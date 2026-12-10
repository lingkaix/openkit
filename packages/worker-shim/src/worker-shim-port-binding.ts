import { WorkerShim } from './harness.js';
import {
  bindWorkerShimPort,
  type GovernedWorkerShimPort,
  type WorkerShimPort,
} from './worker-shim-port.js';

/**
 * Instantiates `WorkerShim` (`satisfies WorkerShimPort`) and binds it to P19 `GovernedWorkerShimPort`.
 */
export function createBoundWorkerShim(...args: ConstructorParameters<typeof WorkerShim>): {
  readonly shim: WorkerShim;
  readonly port: GovernedWorkerShimPort;
} {
  const shim = new WorkerShim(...args) satisfies WorkerShimPort;
  return {
    shim,
    port: bindWorkerShimPort(shim),
  };
}
