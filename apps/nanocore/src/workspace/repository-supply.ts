import { isDeepStrictEqual } from 'node:util';
import type {
  OperationOutput,
  RuntimeConfigFileReadResponse,
  WORKSPACE_REPOSITORY_OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import {
  parseWorkspaceDataSourceCatalog,
  requireCredentialFreeHttpsGitLocator,
} from '@openkit/config-schema';
import type { PolicyDocumentV1 } from '@openkit/protocol';
import { applyEdits, modify } from 'jsonc-parser';
import { selectAgent } from '../agents/selector.js';
import { resolveAgentSandboxNetwork } from '../agents/setup-resolver.js';
import type { Actor } from '../auth/identity.js';
import { isWorkspaceOperationAuthorized } from '../auth/operation-authorizer.js';
import { parseJsoncObject } from '../config/jsonc.js';
import {
  type RuntimeConfigManager,
  type RuntimeConfigSnapshot,
  resolveDefaultAgentId,
} from '../config/runtime-config.js';
import {
  RuntimeConfigFileService,
  RuntimeConfigFileServiceError,
} from '../config/runtime-config-files.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import {
  OperationError,
  TurnStartValidationError,
  WORKSPACE_ACCESS_DENIED,
} from '../operation-error.js';
import { resolveRepositoryCommit } from './repository-ref.js';
import {
  admitsWorkspaceRepositoryGitRead,
  publicWorkspaceRepositoryUrl,
  requireWorkspaceRepositoryLocator,
  WORKSPACE_REPOSITORY_EXTENSION,
  WORKSPACE_REPOSITORY_SOURCE,
  workspaceRepositorySource,
} from './repository-source.js';

type RepositorySupplyView = NonNullable<OperationOutput<'workspace.read'>['repositorySupply']>;
const configureAccess = { policyOperation: 'workspace.configure', mutating: true } as const;
const format = { insertSpaces: true, tabSize: 2 };

/** Reads the exact catalog file and keeps the absent-file case distinct from a read failure. */
function readCatalog(files: RuntimeConfigFileService, id: string) {
  let file: RuntimeConfigFileReadResponse;
  try {
    file = files.readFile(id);
  } catch (error) {
    if (error instanceof RuntimeConfigFileServiceError && error.code === 'config_file_not_found')
      return { revision: null, content: '{"schemaVersion":1,"sources":[]}', catalog: null };
    throw error;
  }
  const { revision } = file.file;
  if (revision === null) throw new Error('Source catalog file revision is unavailable.');
  try {
    return {
      content: file.content,
      revision,
      catalog: parseWorkspaceDataSourceCatalog(parseJsoncObject(file.content, id)),
    };
  } catch (cause) {
    throw new OperationError(
      'workspace_repository_unavailable',
      'This Workspace has unsupported source configuration.',
      409,
      { cause }
    );
  }
}

function hasUnprovedWorkspacePolicy(
  policy: PolicyDocumentV1 | undefined,
  workspaceId: string
): boolean {
  return (
    policy?.statements.some((statement) => {
      if (statement.state !== 'active') return false;
      if (statement.scope.resources.length === 0) return true;
      return statement.scope.resources.some((resource) => {
        if (resource.kind !== 'container') return true;
        const { owner, kind } = resource.container;
        if (owner.kind === 'workspace' && owner.workspaceId !== workspaceId) return false;
        if (owner.kind === 'workspace' && kind === 'thread') return true;
        return true;
      });
    }) ?? false
  );
}

function assertWorkspaceAttachmentSourcePolicy(
  snapshot: RuntimeConfigSnapshot,
  workspaceId: string
): void {
  const workspace = snapshot.workspaceConfigs.find((entry) => entry.workspaceId === workspaceId);
  if (
    hasUnprovedWorkspacePolicy(snapshot.openKitConfig.policy?.mediation, workspaceId) ||
    hasUnprovedWorkspacePolicy(workspace?.config.workspace.policy?.mediation, workspaceId)
  ) {
    throw new TurnStartValidationError(
      'workspace_source_policy_blocked',
      'Current workspace source Policy intersection cannot be proved.'
    );
  }
}

/** Performs repository configuration through the existing file, Audit and runtime snapshot owners. */
export function createWorkspaceRepositoryOperations(dependencies: {
  readonly dataRoot: string;
  readonly runtimeConfig: RuntimeConfigManager;
}) {
  const { dataRoot, runtimeConfig } = dependencies;
  const filesForActor = (actor: Actor, workspaceId: string) =>
    new RuntimeConfigFileService({
      actor: { kind: 'user', id: actor.userId },
      dataRoot,
      userId: actor.userId,
      workspaceIds: [workspaceId],
      runtimeConfigManager: runtimeConfig,
      readRuntimeConfigStatus: () => runtimeConfig.status(),
    });
  const canConfigure = (context: AdmittedOperationContext, workspaceId: string) =>
    isWorkspaceOperationAuthorized(
      { dataRoot },
      publicOperationActor(context),
      workspaceId,
      configureAccess
    );
  const catalogId = (workspaceId: string) => `workspaces/${workspaceId}/data-sources.jsonc`;
  const activeSource = (workspaceId: string) =>
    workspaceRepositorySource(
      runtimeConfig
        .current()
        .workspaceDataSourceCatalogs.find((entry) => entry.workspaceId === workspaceId)?.catalog
    );

  function read(
    workspaceId: string,
    context: AdmittedOperationContext
  ): RepositorySupplyView | undefined {
    if (!canConfigure(context, workspaceId)) return;
    try {
      const { catalog, revision } = readCatalog(
        filesForActor(publicOperationActor(context), workspaceId),
        catalogId(workspaceId)
      );
      if (!catalog?.sources.length) return { state: 'empty', revision };
      const source = workspaceRepositorySource(catalog);
      if (!source || revision === null || catalog.sources.length !== 1)
        return { state: 'unavailable' };
      const locator = requireWorkspaceRepositoryLocator(source);
      return {
        state: 'configured',
        url: locator.url,
        revision,
        active: isDeepStrictEqual(source, activeSource(workspaceId)),
      };
    } catch {
      return { state: 'unavailable' };
    }
  }

  const operations = {
    'workspace.repository-supply': async (
      { workspaceId, url, branch, expectedRevision },
      context
    ) => {
      const repository = publicWorkspaceRepositoryUrl(url);
      if (!repository || (branch !== undefined && !validBranch(branch)))
        throw new OperationError(
          'workspace_repository_invalid',
          'Enter a public GitHub repository URL and a branch name.',
          400
        );

      const requireCurrentAuthority = () => {
        if (!canConfigure(context, workspaceId))
          throw new OperationError(
            WORKSPACE_ACCESS_DENIED.code,
            WORKSPACE_ACCESS_DENIED.message,
            WORKSPACE_ACCESS_DENIED.status
          );
      };
      requireCurrentAuthority();
      const files = filesForActor(publicOperationActor(context), workspaceId);
      const id = catalogId(workspaceId);

      try {
        const current = readCatalog(files, id);
        if (current.revision !== expectedRevision)
          throw new OperationError(
            'config_revision_conflict',
            'The repository configuration changed. Reload it before saving.',
            409
          );

        const existing = workspaceRepositorySource(current.catalog ?? undefined);
        const existingLocator = existing ? readRepositoryLocator(existing) : undefined;
        if (
          current.catalog?.sources.length &&
          (current.catalog.sources.length !== 1 || existingLocator?.url !== repository)
        ) {
          throw new OperationError(
            'workspace_repository_unavailable',
            'This Workspace already has different source configuration.',
            409
          );
        }

        const requireAttachmentPolicy = () => {
          if (existing) return;
          const snapshot = runtimeConfig.current();
          try {
            assertWorkspaceAttachmentSourcePolicy(snapshot, workspaceId);
          } catch (error) {
            if (!(error instanceof TurnStartValidationError)) throw error;
            throw repositoryPolicyRefusal(error);
          }
          if (
            !hasGenericWorkerGitRead(
              snapshot,
              workspaceId,
              publicOperationActor(context).userId,
              repository
            )
          )
            throw repositoryPolicyRefusal();
        };
        requireAttachmentPolicy();
        const commit = await resolveRepositoryCommit(repository, branch);
        await context.recheckAdmission?.();
        requireCurrentAuthority();
        if (readCatalog(files, id).revision !== expectedRevision)
          throw new OperationError(
            'config_revision_conflict',
            'The repository configuration changed. Reload it before saving.',
            409
          );

        const locator = requireCredentialFreeHttpsGitLocator({ url: repository, commit });
        if (existingLocator?.commit === commit)
          return {
            state: 'configured',
            url: repository,
            revision: current.revision!,
            active: isDeepStrictEqual(existing, activeSource(workspaceId)),
          } as const;

        const content = applyEdits(
          current.content,
          existing
            ? modify(current.content, ['sources', 0, 'locator'], locator, {
                formattingOptions: format,
              })
            : modify(
                current.content,
                ['sources'],
                [
                  {
                    id: WORKSPACE_REPOSITORY_SOURCE,
                    kind: 'git',
                    displayName: repository.split('/').at(-1)!.slice(0, -4),
                    locator,
                    access: 'read-write',
                    sensitivity: 'public',
                    allowedSlotKinds: ['worktree'],
                    status: 'active',
                    extensions: { [WORKSPACE_REPOSITORY_EXTENSION]: 1 },
                  },
                ],
                { formattingOptions: format }
              )
        );
        requireAttachmentPolicy();
        const write = { id, kind: 'data-source' as const, content, expectedRevision };
        const result =
          current.revision === null ? await files.createFile(write) : await files.updateFile(write);
        const revision = result.file.revision;
        if (revision === null) throw new Error('Saved source catalog revision is unavailable.');

        const verifySaved = () => {
          requireCurrentAuthority();
          requireAttachmentPolicy();
          if (files.readFile(id).file.revision !== revision)
            throw new Error('Source catalog changed.');
        };
        const catalog = parseWorkspaceDataSourceCatalog(parseJsoncObject(content, id));
        let active = false;
        try {
          await context.recheckAdmission?.();
          await runtimeConfig.publishWorkspaceSourceCatalog(workspaceId, catalog, verifySaved);
          active = true;
        } catch {
          // The file and Audit completed. The separated activation outcome stays explicit.
        }
        return { state: 'configured', url: repository, revision, active } as const;
      } catch (error) {
        if (error instanceof RuntimeConfigFileServiceError)
          throw new OperationError(error.code, error.message, error.status, { cause: error });
        throw error;
      }
    },
  } satisfies FamilyImplementations<typeof WORKSPACE_REPOSITORY_OPERATION_DEFINITIONS>;

  return { read, operations };
}

/** Uses the normal Worker selection. With no default, only one eligible generic Agent is unambiguous. */
function hasGenericWorkerGitRead(
  snapshot: RuntimeConfigSnapshot,
  workspaceId: string,
  userId: string,
  repository: string
): boolean {
  const defaultAgentId = resolveDefaultAgentId(snapshot, workspaceId, userId);
  const genericAgents = snapshot.agentManifests.filter(
    (agent) => agent.readiness?.status !== 'disabled' && !agent.workspace?.inputs?.length
  );
  const selected = selectAgent(
    {
      defaultAgentId:
        defaultAgentId ?? (genericAgents.length === 1 ? (genericAgents[0]?.id ?? null) : null),
    },
    {},
    genericAgents
  );
  if (!('id' in selected)) return false;
  const binding = findWorkspaceConfig(snapshot, workspaceId)?.config.workspace.agents.find(
    (agent) => agent.agentId === selected.id
  );
  return admitsWorkspaceRepositoryGitRead(
    resolveAgentSandboxNetwork(selected.sandbox, binding?.sandbox),
    repository
  );
}

/** Keeps unproved source and network Policy behind the same bounded response. */
function repositoryPolicyRefusal(cause?: TurnStartValidationError): OperationError {
  return new OperationError(
    'workspace_repository_policy_blocked',
    'Repository access is blocked by Policy. Ask an operator to check source Policy and the generic Worker’s Git read grant.',
    409,
    { cause }
  );
}

/** An edited or unavailable attachment must go through the operator configuration path. */
function readRepositoryLocator(source: Parameters<typeof requireWorkspaceRepositoryLocator>[0]) {
  try {
    return requireWorkspaceRepositoryLocator(source);
  } catch {
    return undefined;
  }
}

/** Accepts literal branch names; Git patterns, revision syntax and full ref names are excluded. */
function validBranch(branch: string): boolean {
  return (
    branch !== 'HEAD' &&
    !branch.startsWith('refs/') &&
    !branch.startsWith('-') &&
    !branch.includes('..') &&
    !branch.endsWith('.') &&
    branch
      .split('/')
      .every((part) => /^[a-z0-9_-][a-z0-9_.-]*$/i.test(part) && !part.endsWith('.lock'))
  );
}
