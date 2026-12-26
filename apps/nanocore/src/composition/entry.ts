import { createMcpOAuth } from '../auth/mcp-oauth.js';
import { isStartupInProgress } from '../bootstrap/readiness.js';
import { createAppSearchOperation, type SearchSource } from '../entry/app-search.js';
import { type AttentionSource, createAttentionOperations } from '../entry/attention.js';
import { createAuditOperations } from '../entry/audit-operations.js';
import { createCallerOperationImplementations } from '../entry/caller-operation-implementations.js';
import { readOwnedWorkspace } from '../entry/caller-workspace.js';
import { registerRemoteMcpRoutes } from '../entry/remote-mcp-routes.js';
import { registerServiceRoutes } from '../entry/service-routes.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Entry: health, service metadata, the entry for outside agents, who the caller is, and what waits for a person. */
export function createEntryModule(
  services: CoreServices,
  attention: readonly AttentionSource[],
  search: readonly SearchSource[]
): CoreModule {
  const { dataRoot, mode } = services;
  const oauth = createMcpOAuth(services);
  return {
    owner: 'Entry',
    operations: {
      ...oauth.operations,
      ...createAppSearchOperation(search),
      ...createAttentionOperations(dataRoot, attention),
      ...createAuditOperations(dataRoot),
      ...createCallerOperationImplementations((workspaceId, context) =>
        readOwnedWorkspace(dataRoot, workspaceId, context)
      ),
    },
    routes: (app, auth) => {
      oauth.routes(app, auth);
      registerServiceRoutes({
        app,
        mode,
        started: () => !isStartupInProgress(services.readiness()),
      });
      registerRemoteMcpRoutes(app, services);
    },
  };
}
