import { createAppSearchOperation, type SearchSource } from '../app-search.js';
import { type AttentionSource, createAttentionOperations } from '../attention.js';
import { createAuditOperations } from '../audit-operations.js';
import { isStartupInProgress } from '../bootstrap/readiness.js';
import { createCallerOperationImplementations } from '../caller-operation-implementations.js';
import { readOwnedWorkspace } from '../caller-workspace.js';
import { createMcpOAuth } from '../mcp-oauth.js';
import { registerRemoteMcpRoutes } from '../remote-mcp-routes.js';
import { registerServiceRoutes } from '../service-routes.js';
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
