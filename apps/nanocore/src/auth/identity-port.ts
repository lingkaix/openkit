// Temporary Wave 2 bridge kept ONLY for 3 held callers (knowledge/user-memory-service.ts,
// workspace/workspace-restore-steps.ts, workspace/restore-report.ts); delete this file at Wave 2 join.
export type { Actor } from './identity.js';
export { lookupCanonicalUserOffMain } from './identity-storage.js';
export {
  invalidateWorkspaceMembershipSnapshot,
  resolveWorkspaceAuthoritySnapshot,
} from './workspace-membership-context.js';
