import type { authorizeWorkspace, requireThreadAudience } from './operation-authorizer.js';

type AudienceCheck = typeof requireThreadAudience;

/** P05: current Workspace authorization and exact Thread audience checks. */
export interface PolicyPort {
  authorizeWorkspace(
    actor: Parameters<typeof authorizeWorkspace>[1],
    workspaceId: Parameters<typeof authorizeWorkspace>[2],
    access: Parameters<typeof authorizeWorkspace>[3]
  ): ReturnType<typeof authorizeWorkspace>;
  checkThreadAudience(
    entry: Parameters<AudienceCheck>[2],
    workspaceId: Parameters<AudienceCheck>[3],
    threadId: Parameters<AudienceCheck>[4],
    operation: Parameters<AudienceCheck>[5],
    retained: Parameters<AudienceCheck>[6]
  ): ReturnType<AudienceCheck>;
}
