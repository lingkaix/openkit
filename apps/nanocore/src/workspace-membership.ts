import type { CoreDb } from './storage/db.js';
import { ensurePersonalWorkspace } from './workspace-provisioning.js';

export {
  type RecordWorkspaceOwnerMembershipInput,
  WorkspaceOwnerMembershipRemovedError,
} from './storage/workspace-owner-records.js';
export { ensurePersonalWorkspace } from './workspace-provisioning.js';

/** Typed callback supplied by legacy Workspace/History callers when publishing a personal Workspace home. */
export interface QuickChatWorkspacePublisher {
  ensureQuickChatWorkspace(
    userId: string,
    options: { readonly workspaceId: string; readonly publish: () => Promise<void> }
  ): Promise<unknown>;
}

/** Input for ensuring one active user's built-in personal Workspace. */
export interface EnsureUserQuickChatWorkspaceInput {
  /** Core owner carrying `dataRoot`. */
  coreDb: Pick<CoreDb, 'dataRoot'>;
  /** Optional legacy publisher; ignored when off-Main provisioning handles creation directly. */
  store?: QuickChatWorkspacePublisher | undefined;
  /** Active canonical user that owns the private Workspace. */
  userId: string;
}

/**
 * Reserves owner membership and publishes the user's built-in personal Workspace through W1 (RG-A2).
 */
export async function ensureUserQuickChatWorkspace(
  input: EnsureUserQuickChatWorkspaceInput
): Promise<void> {
  await ensurePersonalWorkspace(input.coreDb.dataRoot, input.userId);
}
