import type { verifyOpenKitAccessTokenRecord } from './access-token-verification.js';

export { workspaceRegistry } from '../storage/schema/workspace-membership.js';
export { auditAuthenticationFromActor } from './audit-attribution.js';
export { isCanonicalUserActive, lookupCanonicalUser } from './canonical-user-records.js';
export type { Actor } from './identity.js';
export {
  type CoreAuthorityReadResult,
  coreStorageTarget,
  disableCanonicalUserOffMain,
  isCanonicalUserActiveOffMain,
  lookupCanonicalUserOffMain,
  readCoreAuthorityOffMain,
  readLocalUserIdOffMain,
  readWorkspaceMembershipOffMain,
  resolveSessionDeploymentAdminTokenIdOffMain,
  workspaceIdentityTarget,
} from './identity-storage.js';
export {
  hasRegisteredWorkspaceMembershipReader,
  invalidateWorkspaceMembershipSnapshot,
  listLoadedWorkspaceMembershipSnapshots,
  listWorkspaceDeletionInvitationClosureRows,
  listWorkspaceDeletionMembershipClosureRows,
  projectWorkspaceInvitationRow,
  projectWorkspaceMemberRow,
  registerWorkspaceMembershipReader,
  registerWorkspaceMembershipWriter,
  requireWorkspaceMembershipWriter,
  resolveAllWorkspaceMembershipSnapshots,
  resolveWorkspaceAuthoritySnapshot,
  resolveWorkspaceMembershipSnapshot,
  runWithWorkspaceMembershipContext,
  type WorkspaceAuthorityActorInput,
  type WorkspaceAuthorityCoreSnapshot,
  type WorkspaceAuthorityRegistryFact,
  type WorkspaceAuthorityUserFact,
  type WorkspaceAuthorityWorkerQueryInput,
  type WorkspaceAuthorityWorkerQueryResult,
  type WorkspaceInvitationRowData,
  type WorkspaceMemberRowData,
  type WorkspaceMembershipReadContext,
  type WorkspaceMembershipReceiptInput,
  type WorkspaceMembershipSnapshot,
  type WorkspaceMembershipSyncReader,
  type WorkspaceMembershipSyncWriter,
} from './workspace-membership-context.js';

/** P04: verifies a bearer at Entry without passing the database or token store. */
export interface IdentityPort {
  /** The Identity owner returns null for revoked, invalid or run-subject credentials. */
  verifyBearerToken(
    secret: string,
    options?: Parameters<typeof verifyOpenKitAccessTokenRecord>[2]
  ): ReturnType<typeof verifyOpenKitAccessTokenRecord>;
}
