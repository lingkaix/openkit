export { workspaceRegistry } from '../storage/schema/workspace-membership.js';
export { auditAuthenticationFromActor } from './audit-attribution.js';
export { isCanonicalUserActive } from './canonical-user-records.js';
export type { Actor } from './identity.js';
export {
  type CoreAuthorityReadResult,
  coreStorageTarget,
  disableCanonicalUserOffMain,
  isCanonicalUserActiveOffMain,
  lookupActiveDisplayNamesOffMain,
  lookupCanonicalUserOffMain,
  readCoreAuthorityOffMain,
  readWorkspaceMembershipOffMain,
  resolveSessionDeploymentAdminTokenIdOffMain,
  workspaceIdentityTarget,
} from './identity-storage.js';
export {
  hasRegisteredWorkspaceMembershipReader,
  invalidateWorkspaceMembershipSnapshot,
  listLoadedWorkspaceMembershipSnapshots,
  projectWorkspaceInvitationRow,
  projectWorkspaceMemberRow,
  requireWorkspaceMembershipWriter,
  resolveWorkspaceAuthoritySnapshot,
  resolveWorkspaceMembershipSnapshot,
  runWithWorkspaceMembershipContext,
  type WorkspaceAuthorityActorInput,
  type WorkspaceAuthorityCoreSnapshot,
  type WorkspaceAuthorityRegistryFact,
  type WorkspaceAuthorityUserFact,
  type WorkspaceInvitationRowData,
  type WorkspaceMemberRowData,
  type WorkspaceMembershipReadContext,
  type WorkspaceMembershipReceiptInput,
  type WorkspaceMembershipSnapshot,
  type WorkspaceMembershipSyncReader,
  type WorkspaceMembershipSyncWriter,
} from './workspace-membership-context.js';
