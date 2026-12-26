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
import { applyEdits, modify } from 'jsonc-parser';
import { selectAgent } from '../agents/selector.js';
import { resolveAgentSandboxNetwork } from '../agents/setup-resolver.js';
import { recordWorkspaceAuditEvent } from '../audit-events.js';
import { auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import type { Actor } from '../auth/identity.js';
import { parseJsoncObject } from '../config/jsonc.js';
import {
  type RuntimeConfigManager,
  type RuntimeConfigSnapshot,
  resolveDefaultAgentId,
} from '../config/runtime-config.js';
import {
  type AsyncRuntimeConfigFileService,
  RuntimeConfigFileService,
  RuntimeConfigFileServiceError,
} from '../config/runtime-config-files.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import type { ReleaseWorkerImageResolution } from '../diagnostics/release-identity.js';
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
import { isWorkspaceOperationAuthorized } from '../policy/operation-authorizer.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { withTrackedFileWork } from '../storage/file-worker-client.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { resolveRepositoryCommit } from './repository-ref.js';
import {
  admitsWorkspaceRepositoryGitRead,
  hasUnprovedWorkspaceSourcePolicy,
  publicWorkspaceRepositoryUrl,
  requireWorkspaceRepositoryLocator,
  WORKSPACE_REPOSITORY_EXTENSION,
  WORKSPACE_REPOSITORY_SOURCE,
  workspaceRepositorySource,
} from './repository-source.js';

type RepositorySupplyView = NonNullable<OperationOutput<'workspace.read'>['repositorySupply']>;
const configureAccess = { policyOperation: 'workspace.configure', mutating: true } as const;
const format = { insertSpaces: true, tabSize: 2 };

/** Reads the exact catalog file off Main and keeps the absent-file case distinct from a read failure. */
async function readCatalogAsync(files: AsyncRuntimeConfigFileService, id: string) {
  let file: RuntimeConfigFileReadResponse;
  try {
    file = await files.readFile(id);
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

function assertWorkspaceAttachmentSourcePolicy(
  snapshot: RuntimeConfigSnapshot,
  workspaceId: string
): void {
  const workspace = snapshot.workspaceConfigs.find((entry) => entry.workspaceId === workspaceId);
  if (
    hasUnprovedWorkspaceSourcePolicy(snapshot.openKitConfig.policy?.mediation, workspaceId) ||
    hasUnprovedWorkspaceSourcePolicy(workspace?.config.workspace.policy?.mediation, workspaceId)
  ) {
    throw new TurnStartValidationError(
      'workspace_source_policy_blocked',
      'Current workspace source Policy intersection cannot be proved.'
    );
  }
}

/** Performs repository configuration through the off-Main file worker, durable Audit, Workspace freeze, and runtime snapshot owners. */
export function createWorkspaceRepositoryOperations(dependencies: {
  readonly dataRoot: string;
  readonly runtimeConfig: RuntimeConfigManager;
  readonly releaseWorkerImage: ReleaseWorkerImageResolution;
}) {
  const { dataRoot, runtimeConfig, releaseWorkerImage } = dependencies;
  const filesForActor = (actor: Actor, workspaceId: string) => {
    const authentication = auditAuthenticationFromActor(actor);
    return new RuntimeConfigFileService({
      actor: { kind: 'user', id: actor.userId },
      dataRoot,
      userId: actor.userId,
      workspaceIds: [workspaceId],
      runtimeConfigManager: runtimeConfig,
      readRuntimeConfigStatus: () => runtimeConfig.status(),
      releaseWorkerImage,
      onDataSourceAuthorityChange: async (change) => {
        await recordWorkspaceAuditEvent(dataRoot, {
          workspaceId: change.workspaceId,
          category: 'system',
          action: 'data_source_catalog.authority.update',
          actor: { kind: 'user', id: actor.userId },
          ...(authentication ? { authentication } : {}),
          resource: `data-source-catalog:${change.sourceId}`,
          outcome: 'succeeded',
          severity: 'info',
          summary: `Workspace data source catalog authority changed for ${change.sourceId}: ${change.fields.join(', ')}.${change.nextPublicCommit ? ` Public commit: ${change.nextPublicCommit}.` : ''}`,
        });
      },
    }).asyncView();
  };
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

  async function read(
    workspaceId: string,
    context: AdmittedOperationContext
  ): Promise<RepositorySupplyView | undefined> {
    if (!canConfigure(context, workspaceId)) return;
    try {
      const { catalog, revision } = await readCatalogAsync(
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
        const initial = await readCatalogAsync(files, id);
        if (initial.revision !== expectedRevision)
          throw new OperationError(
            'config_revision_conflict',
            'The repository configuration changed. Reload it before saving.',
            409
          );

        const initialExisting = workspaceRepositorySource(initial.catalog ?? undefined);
        const initialLocator = initialExisting ? readRepositoryLocator(initialExisting) : undefined;
        if (
          initial.catalog?.sources.length &&
          (initial.catalog.sources.length !== 1 || initialLocator?.url !== repository)
        ) {
          throw new OperationError(
            'workspace_repository_unavailable',
            'This Workspace already has different source configuration.',
            409
          );
        }

        const requireAttachmentPolicy = (
          existingSource: ReturnType<typeof workspaceRepositorySource>
        ) => {
          if (existingSource) return;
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
        requireAttachmentPolicy(initialExisting);
        const commit = await resolveRepositoryCommit(repository, branch);

        // Enter shared Workspace writer admission BEFORE resolving the Workspace write target
        // and hold it through catalog save, durable Audit, and runtime activation so a Workspace
        // freeze can neither overlap publication nor observe partial state.
        const leaveWorkspace = getCoreStorageClient(dataRoot).enterWorkspace(workspaceId);
        try {
          return await withTrackedFileWork(async () => {
            await context.recheckAdmission?.();
            requireCurrentAuthority();
            await workspaceTarget(dataRoot, workspaceId, {
              access: 'write',
              signal: context.signal,
            });
            const current = await readCatalogAsync(files, id);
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
            requireAttachmentPolicy(existing);
            const write = { id, kind: 'data-source' as const, content, expectedRevision };
            const result =
              current.revision === null
                ? await files.createFile(write)
                : await files.updateFile(write);
            const revision = result.file.revision;
            if (revision === null) throw new Error('Saved source catalog revision is unavailable.');

            const catalog = parseWorkspaceDataSourceCatalog(parseJsoncObject(content, id));
            let active = false;
            try {
              await context.recheckAdmission?.();
              const reread = await files.readFile(id);
              if (reread.file.revision !== revision) {
                throw new Error('Source catalog changed.');
              }
              const verifySaved = () => {
                requireCurrentAuthority();
                requireAttachmentPolicy(existing);
              };
              await runtimeConfig.publishWorkspaceSourceCatalog(workspaceId, catalog, verifySaved);
              active = true;
            } catch {
              // The file and Audit completed. The separated activation outcome stays explicit.
            }
            return { state: 'configured', url: repository, revision, active } as const;
          });
        } finally {
          leaveWorkspace();
        }
      } catch (error) {
        if (error instanceof RuntimeConfigFileServiceError)
          throw new OperationError(error.code, error.message, error.status, { cause: error });
        if (error instanceof ControlStoreWorkerError) {
          throw new OperationError(
            error.code === 'busy' ? 'workspace_storage_busy' : 'storage_unavailable',
            error.code === 'busy' ? 'Workspace storage is busy.' : error.message,
            503,
            { cause: error }
          );
        }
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
