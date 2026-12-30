import type { WorkspaceConfig } from '@openkit/config-schema';

/**
 * Parsed workspace config loaded from its canonical Workspace path.
 */
export interface LoadedWorkspaceConfig {
  /** Workspace id that owns this config. */
  workspaceId: string;
  /** Absolute source path loaded from disk. */
  path: string;
  /** Parsed workspace config. */
  config: WorkspaceConfig;
}
