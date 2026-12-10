import { WORKER_ADAPTERS } from './adapter-registry.js';
import { bindHarnessAdapterPort, type HarnessAdapterPort } from './harness-adapter-port.js';

/** Production P18 `HarnessAdapterPort` bound directly to `WORKER_ADAPTERS`. */
export const defaultHarnessAdapterPort: HarnessAdapterPort =
  bindHarnessAdapterPort(WORKER_ADAPTERS);
