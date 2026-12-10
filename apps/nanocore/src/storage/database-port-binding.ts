import type { ControlLocalIdentity } from '../auth/local-identity-codecs.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import {
  bindDatabasePort,
  type DatabaseMutationRegistry,
  type DatabasePort,
  type DatabaseQueryRegistry,
  type RegisteredDatabaseMutation,
} from './database-port.js';
import type { CoreDb } from './db.js';
import type { ControlStandaloneAuditInput } from './standalone-audit-codecs.js';

export interface DefaultCoreDatabaseMutations extends DatabaseMutationRegistry {
  readonly 'identity.localIdentity': RegisteredDatabaseMutation<
    'core',
    { readonly coreDb: CoreDb; readonly local: ControlLocalIdentity },
    string
  >;
  readonly 'audit.standalone': RegisteredDatabaseMutation<
    'core',
    { readonly coreDb: CoreDb; readonly audit: ControlStandaloneAuditInput },
    void
  >;
}

/** Composition wiring binding `getControlStoreWorkerClient()` named operations to P03 `DatabasePort`. */
export function createProductionDatabasePort<
  TMutations extends DatabaseMutationRegistry = DefaultCoreDatabaseMutations,
  TQueries extends DatabaseQueryRegistry = DatabaseQueryRegistry,
>(overrides?: {
  readonly mutations?: TMutations;
  readonly queries?: TQueries;
}): DatabasePort<TMutations, TQueries> {
  const client = getControlStoreWorkerClient();
  const defaultMutations: DefaultCoreDatabaseMutations = {
    'identity.localIdentity': {
      fileFamily: 'core',
      execute: (_file, input) => client.localIdentity(input.coreDb, input.local),
    },
    'audit.standalone': {
      fileFamily: 'core',
      execute: (_file, input) => client.standaloneAudit(input.coreDb, input.audit),
    },
  };
  return bindDatabasePort({
    client,
    shutdownClient: shutdownControlStoreWorkerClient,
    mutations: (overrides?.mutations ?? defaultMutations) as unknown as TMutations,
    queries: overrides?.queries ?? ({} as TQueries),
  });
}
