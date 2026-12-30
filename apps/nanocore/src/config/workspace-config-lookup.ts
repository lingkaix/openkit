import {
  type ConfigEntityKey,
  type WorkspaceConfig,
  WorkspaceConfigSchema,
  type WorkspaceSettingsConfigV2,
} from '@openkit/config-schema';
import { type CommittedConfigRevisionRef, configEntityRefKey } from './config-spine-contract.js';

/** The projection and its reference are installed together by the scoped publisher. */
export interface LoadedWorkspaceConfig {
  readonly workspaceId: string;
  readonly path: string;
  readonly ref: CommittedConfigRevisionRef;
  readonly config: WorkspaceConfig;
}

export interface WorkspaceSettingsView {
  readonly committedConfigRefs: ReadonlyMap<string, CommittedConfigRevisionRef>;
  readonly workspaceConfigs: readonly LoadedWorkspaceConfig[];
}

export function workspaceSettingsKey(workspaceId: string): ConfigEntityKey {
  return {
    scopeKind: 'workspace',
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
}

/** A live install and an admitted overlay each select their own exact reference, never a name or ID alone. */
export function isInstalledProjection(
  snapshot: WorkspaceSettingsView,
  entry: LoadedWorkspaceConfig
) {
  const key = configEntityRefKey(workspaceSettingsKey(entry.workspaceId));
  const ref = snapshot.committedConfigRefs.get(key);
  return ref !== undefined && entry.ref === ref;
}

export function projectedWorkspaceSettings(snapshot: WorkspaceSettingsView, workspaceId: string) {
  return snapshot.workspaceConfigs.find(
    (entry) => entry.workspaceId === workspaceId && isInstalledProjection(snapshot, entry)
  );
}

/** The name comes from Workspace identity. Only this settings revision supplies mounts and defaults. */
export function projectWorkspaceSettings(
  ref: CommittedConfigRevisionRef,
  name: string,
  settings: WorkspaceSettingsConfigV2
): LoadedWorkspaceConfig {
  const workspaceId = ref.key.ownerId;
  const {
    knowledgeMounts,
    workDataCapture,
    channels,
    defaultAgentId,
    knowledgeMaintenance,
    agents,
    internalRoles,
    assistant,
    roots,
  } = settings;
  const defaultKnowledgeBaseId = knowledgeMounts?.find((mount) => mount.default)?.knowledgeBaseId;
  return {
    workspaceId,
    ref,
    path: `sqlite://workspaces/${workspaceId}/workspace.settings/default`,
    config: WorkspaceConfigSchema.parse({
      schemaVersion: 1,
      workspace: {
        name,
        ...(defaultKnowledgeBaseId !== undefined ? { defaultKnowledgeBaseId } : {}),
        ...(channels === 'off' ? { channels } : {}),
        ...(defaultAgentId !== undefined ? { defaultAgentId } : {}),
        ...(knowledgeMounts !== undefined ? { knowledgeMounts } : {}),
        ...(knowledgeMaintenance !== undefined ? { knowledgeMaintenance } : {}),
        ...(workDataCapture !== undefined ? { policy: { workDataCapture } } : {}),
        agents,
        internalRoles,
        assistant,
        roots,
      },
    }),
  };
}
