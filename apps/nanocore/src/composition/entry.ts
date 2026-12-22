import { type AttentionSource, createAttentionOperations } from '../attention.js';
import { createAuditOperations } from '../audit-operations.js';
import { createCallerOperationImplementations } from '../caller-operation-implementations.js';
import { readOwnedWorkspace } from '../caller-workspace.js';
import { registerServiceRoutes } from '../service-routes.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Entry: health, service metadata, who the caller is, and what waits for a person. */
export function createEntryModule(
  { dataRoot, mode }: CoreServices,
  attention: readonly AttentionSource[]
): CoreModule {
  return {
    owner: 'Entry',
    operations: {
      ...createAttentionOperations(dataRoot, attention),
      ...createAuditOperations(dataRoot),
      ...createCallerOperationImplementations((workspaceId, context) =>
        readOwnedWorkspace(dataRoot, workspaceId, context)
      ),
    },
    routes: (app) => registerServiceRoutes({ app, mode }),
  };
}
