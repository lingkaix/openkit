import { createAuditOperations } from '../audit-operations.js';
import { createCallerOperationImplementations } from '../caller-operation-implementations.js';
import { registerServiceRoutes } from '../service-routes.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Entry: health, service metadata and who the caller is. */
export function createEntryModule({ dataRoot, mode }: CoreServices): CoreModule {
  return {
    owner: 'Entry',
    operations: { ...createCallerOperationImplementations(), ...createAuditOperations(dataRoot) },
    routes: (app) => registerServiceRoutes({ app, mode }),
  };
}
