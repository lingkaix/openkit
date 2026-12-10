import type { getControlStoreWorkerClient } from './control-store-worker-client.js';
import type { DatabasePort } from './database-port.js';
import { nativeProductScope } from './workspace-file-records.js';

/** Binds the named D2 command to the canonical Core file in this installation. */
export function bindCoreDatabasePort(
  client: Pick<ReturnType<typeof getControlStoreWorkerClient>, 'open' | 'accessTokenVerification'>,
  dataRoot: string
): DatabasePort {
  return {
    async verifyAccessToken(input, runBound) {
      const scope = nativeProductScope(dataRoot, { kind: 'server' });
      const database = `core:${scope.path}`;
      await client.open({
        database,
        path: scope.path,
        dataRoot,
        create: false,
        initialize: 'core',
        productOwner: scope.owner,
        contentMount: scope.contentMount,
      });
      return client.accessTokenVerification(database, input, runBound);
    },
  };
}
