import {
  requireCredentialFreeHttpsGitLocator,
  type WorkerSandboxAccess,
  type WorkspaceDataSource,
  type WorkspaceDataSourceCatalog,
} from '@openkit/config-schema';
import type { PolicyDocumentV1 } from '@openkit/protocol';
import { isActionConditionRight } from '../policy/statements.js';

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

/**
 * Tells whether a statement can take a source away from a Worker. A statement that gives a right, names
 * an agent or watches Tool calls takes nothing. A restriction of a Tool or of an App Action holds at that
 * call, also in a Worker that has a repository.
 */
function canTakeSourceAway(statement: PolicyDocumentV1['statements'][number]): boolean {
  if (statement.kind === 'managed-boundary') return true;
  if (statement.kind !== 'permission' || statement.effect === 'allow') return false;
  return statement.scope.actions.some(
    (action) => action !== 'tool.use' && !isActionConditionRight(action)
  );
}

/**
 * Pure source Policy decision shared by Workspace attachment and runtime Worker dispatch.
 * Skips only inactive statements, those that can take no source away, and scopes proved unrelated to this
 * Workspace source dispatch.
 */
export function hasUnprovedWorkspaceSourcePolicy(
  policy: PolicyDocumentV1 | undefined,
  workspaceId: string,
  threadContext?: {
    readonly threadId: string;
    readonly resolveThreadScopes: () => readonly string[];
  }
): boolean {
  let scopes: readonly string[] | undefined;
  return (
    policy?.statements.some((statement) => {
      if (statement.state !== 'active') return false;
      if (!canTakeSourceAway(statement)) return false;
      if (statement.scope.resources.length === 0) return true;
      return statement.scope.resources.some((resource) => {
        if (resource.kind !== 'container') return true;
        const { owner, kind, id } = resource.container;
        // These two name a setting of the deployment. No Workspace lies in them.
        if (kind === 'context-preset' || kind === 'route-group-switch') return false;
        if (owner.kind === 'workspace' && owner.workspaceId !== workspaceId) return false;
        if (owner.kind === 'workspace' && kind === 'thread') {
          // A Workspace attachment has no target Thread. Its future Thread cannot be proved unrelated.
          if (!threadContext || id === threadContext.threadId) return true;
          scopes ??= threadContext.resolveThreadScopes();
          return scopes.includes(id);
        }
        return true;
      });
    }) ?? false
  );
}
