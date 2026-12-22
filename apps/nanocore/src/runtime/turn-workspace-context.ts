import {
  type MaterializedWorkspaceRoot,
  materializeWorkspaceRoots,
  requireCredentialFreeHttpsGitLocator,
  resolveWorkspaceDataSourceReference,
} from '@openkit/config-schema';

import type { AgentManifest } from '../agents/manifest.js';
import {
  type RuntimeConfigSnapshot,
  WORKSPACE_MATERIALIZATION_UNSUPPORTED_MESSAGE,
} from '../config/runtime-config.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import { ensureWorkspaceLayout } from '../storage/fs-layout.js';
import {
  requireWorkspaceRepositoryLocator,
  workspaceRepositoryRootId,
  workspaceRepositorySource,
} from '../workspace/repository-source.js';
import {
  assertSupportedWorkspaceSourceInputs,
  blockedWorkspaceSource,
} from './workspace-source-admission.js';

const REMOTE_GIT_WORKER_ROOT = '/workspace/openkit';

/**
 * Resolves the selected Agent input or the generic Worker's Workspace repository.
 *
 * @param snapshot Runtime config snapshot captured for the Turn.
 * @param store Shared product store that contains the Workspace.
 * @param workspaceId Workspace id that owns the Turn.
 * @param selectedManifest Explicit Agent selected before workspace resolution.
 * @returns Worker launch roots for the accepted Turn.
 * @throws TurnStartValidationError when the selected source is unavailable or unsafe.
 */
/** Data root string or store-like provider used to locate configured Workspace roots. */
export type WorkspaceRootStoreRef = string | { readonly getDataRoot: () => string | null };

export function materializeWorkspaceRootsForTurn(
  snapshot: RuntimeConfigSnapshot,
  store: WorkspaceRootStoreRef,
  workspaceId: string,
  selectedManifest: AgentManifest
): MaterializedWorkspaceRoot[] {
  const inputs = selectedManifest.workspace?.inputs ?? [];
  let remoteRoot: MaterializedWorkspaceRoot | null = null;
  if (inputs.length > 1) {
    throw blockedWorkspaceSource('Exactly one Agent workspace input is supported.');
  }
  const catalog = workspaceDataSourceCatalog(snapshot, workspaceId);
  const attached = inputs.length === 0 ? workspaceRepositorySource(catalog) : undefined;
  const input =
    inputs[0] ??
    (attached
      ? { id: attached.id, sourceRef: attached.id, access: 'read-write' as const }
      : undefined);
  if (input) {
    if (typeof input.sourceRef !== 'string') {
      throw blockedWorkspaceSource(WORKSPACE_MATERIALIZATION_UNSUPPORTED_MESSAGE);
    }
    if (
      typeof input?.id !== 'string' ||
      (input.access !== 'read-only' && input.access !== 'read-write')
    ) {
      throw blockedWorkspaceSource('Agent workspace input requires id, sourceRef, and access.');
    }
    assertSupportedWorkspaceSourceInputs(selectedManifest);
    if (!catalog) {
      throw blockedWorkspaceSource(
        `Workspace data source catalog required for sourceRef: ${input.sourceRef}`
      );
    }

    const source = catalog.sources.find((entry) => entry.id === input.sourceRef);
    if (source && (source.kind !== 'git' || source.vaultGrantRef)) {
      throw blockedWorkspaceSource(WORKSPACE_MATERIALIZATION_UNSUPPORTED_MESSAGE);
    }
    if (input.access !== 'read-write') {
      throw blockedWorkspaceSource('Remote Git workspace input must be read-write.');
    }

    let resolved: ReturnType<typeof resolveWorkspaceDataSourceReference>;
    try {
      resolved = resolveWorkspaceDataSourceReference({
        access: input.access,
        catalog,
        slotKind: 'worktree',
        sourceRef: input.sourceRef,
      });
    } catch (error) {
      throw blockedWorkspaceSource(error instanceof Error ? error.message : String(error));
    }

    let locator: ReturnType<typeof requireCredentialFreeHttpsGitLocator>;
    try {
      locator = attached
        ? requireWorkspaceRepositoryLocator(attached)
        : requireCredentialFreeHttpsGitLocator(resolved.locator);
    } catch (error) {
      throw blockedWorkspaceSource(error instanceof Error ? error.message : String(error));
    }
    const id = attached ? workspaceRepositoryRootId(resolved.catalogEntryDigest) : input.id;
    if (
      findWorkspaceConfig(snapshot, workspaceId)?.config.workspace?.roots.some(
        (root) => root.id === id
      )
    ) {
      throw blockedWorkspaceSource(`Workspace input id conflicts with a configured root: ${id}`);
    }
    remoteRoot = {
      access: input.access,
      id,
      sourceCommit: locator.commit,
      sourceKind: 'remote-git',
      workerPath: REMOTE_GIT_WORKER_ROOT,
    };
  }

  const configuredRoots = materializeConfiguredWorkspaceRoots(snapshot, store, workspaceId);
  return remoteRoot ? [remoteRoot, ...configuredRoots] : configuredRoots;
}

/** Resolves bounded host-local roots owned by Workspace configuration. */
function materializeConfiguredWorkspaceRoots(
  snapshot: RuntimeConfigSnapshot,
  store: WorkspaceRootStoreRef,
  workspaceId: string
): MaterializedWorkspaceRoot[] {
  const dataRoot = typeof store === 'string' ? store : store.getDataRoot();
  const workspaceConfig = findWorkspaceConfig(snapshot, workspaceId);
  if (!dataRoot || !workspaceConfig) {
    return [];
  }

  const layout = ensureWorkspaceLayout(dataRoot, workspaceId);
  return materializeWorkspaceRoots({
    config: workspaceConfig.config,
    workspaceRoot: layout.root,
    createMissing: true,
  });
}

/** Returns the selected Workspace catalog snapshot, when configured. */
function workspaceDataSourceCatalog(snapshot: RuntimeConfigSnapshot, workspaceId: string) {
  return snapshot.workspaceDataSourceCatalogs.find((entry) => entry.workspaceId === workspaceId)
    ?.catalog;
}
