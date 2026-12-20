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

/**
 * Finds a parsed workspace config in one runtime snapshot.
 *
 * @param snapshot Runtime config snapshot to search.
 * @param workspaceId Workspace id to find.
 * @returns Loaded workspace config, or null when no file exists.
 */
export function findWorkspaceConfig(
  snapshot: { readonly workspaceConfigs: readonly LoadedWorkspaceConfig[] },
  workspaceId: string
): LoadedWorkspaceConfig | null {
  return snapshot.workspaceConfigs.find((config) => config.workspaceId === workspaceId) ?? null;
}
