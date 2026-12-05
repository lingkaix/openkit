import {
  type MaterializedWorkspaceRoot,
  requireCredentialFreeHttpsGitLocator,
  type WorkerSandboxAccess,
  type WorkspaceDataSource,
  type WorkspaceDataSourceCatalog,
} from '@openkit/config-schema';

export const WORKSPACE_REPOSITORY_SOURCE = 'workspace-repository';
export const WORKSPACE_REPOSITORY_EXTENSION = 'openkit.workspace-repository';

/** Accept only direct public GitHub repository URLs and construct the Git transport address. */
export function publicWorkspaceRepositoryUrl(value: string): string | undefined {
  const match =
    /^https:\/\/github\.com\/([a-z0-9-]{1,39})\/([a-z0-9_.-]{1,100}?)(?:\.git)?\/?$/i.exec(value);
  if (!match) return;
  const [, owner, repository] = match;
  if (!repository || repository === '.' || repository === '..') return;
  return `https://github.com/${owner!.toLowerCase()}/${repository.toLowerCase()}.git`;
}

/** Proves the stock or repository-specific Git read pair for the Worker image Git binary. */
export function admitsWorkspaceRepositoryGitRead(
  grants: WorkerSandboxAccess['network'],
  repository: string
): boolean {
  const { hostname, pathname } = new URL(repository);
  return grants.some(
    (grant) =>
      grant.host.trim().replace(/\.+$/, '').toLowerCase() === hostname &&
      grant.port === 443 &&
      grant.protocol === 'rest' &&
      grant.binaries.includes('/usr/bin/git') &&
      (grant.access === 'read-write' ||
        (grant.rules?.some(
          ({ method, path }) =>
            method === 'GET' && (path === '/**/info/refs*' || path === `${pathname}/info/refs*`)
        ) &&
          grant.rules.some(
            ({ method, path }) =>
              method === 'POST' &&
              (path === '/**/git-upload-pack' || path === `${pathname}/git-upload-pack`)
          )))
  );
}

/** Only the explicit Workspace attachment can act as the generic Agent's default. */
export function workspaceRepositorySource(
  catalog: WorkspaceDataSourceCatalog | undefined
): WorkspaceDataSource | undefined {
  return catalog?.sources.find(
    (source) =>
      source.id === WORKSPACE_REPOSITORY_SOURCE &&
      source.extensions[WORKSPACE_REPOSITORY_EXTENSION] === 1
  );
}

/** Refuses a marked record that has drifted outside the public repository contract. */
export function requireWorkspaceRepositoryLocator(source: WorkspaceDataSource) {
  const locator = requireCredentialFreeHttpsGitLocator(source.locator);
  if (
    source.kind !== 'git' ||
    source.status !== 'active' ||
    source.access !== 'read-write' ||
    source.sensitivity !== 'public' ||
    source.vaultGrantRef ||
    !source.allowedSlotKinds.includes('worktree') ||
    publicWorkspaceRepositoryUrl(locator.url) !== locator.url ||
    locator.commit.length !== 40
  ) {
    throw new Error('The attached Workspace repository is unavailable.');
  }
  return locator;
}

/** Use the existing root ID to carry the captured source digest through admission and recovery. */
export function workspaceRepositoryRootId(catalogEntryDigest: string): string {
  return `${WORKSPACE_REPOSITORY_SOURCE}-${catalogEntryDigest.slice('sha256:'.length)}`;
}

/** Identifies the reserved root shape on an existing scheduler entry. */
export function isSuppliedWorkspaceRepositoryRoot(
  root: Pick<MaterializedWorkspaceRoot, 'id' | 'sourceKind'>
): boolean {
  return root.sourceKind === 'remote-git' && /^workspace-repository-[a-f0-9]{64}$/.test(root.id);
}
