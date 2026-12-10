import type { getControlStoreWorkerClient } from './control-store-worker-client.js';

type TokenVerification = ReturnType<typeof getControlStoreWorkerClient>['accessTokenVerification'];

/** P03: a named D2 FULL operation bound to one admitted Core file. No raw handle or SQL. */
export interface DatabasePort {
  /** Uses the worker's native acknowledgement and errors; no durable per-use receipt is exposed. */
  verifyAccessToken(
    input: Parameters<TokenVerification>[1],
    runBound: boolean
  ): ReturnType<TokenVerification>;
}
