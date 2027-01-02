import { isDeepStrictEqual } from 'node:util';
import type {
  OperationOutput,
  WORKSPACE_REPOSITORY_OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import type {
  WorkspaceDataSourceCatalog,
  WorkspaceDataSourcesConfigV2,
} from '@openkit/config-schema';
import { ExistingConfigReadSetSchema } from '@openkit/config-schema/config-identity';
import type { z } from 'zod';
import { selectAgent } from '../agents/selector.js';
import { resolveAgentSandboxNetwork } from '../agents/setup-resolver.js';
import { auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import { configStorageOperations } from '../config/config-storage-operations.js';
import {
  projectWorkspaceDataSourcesV2ToCatalog,
  type RuntimeConfigManager,
  type RuntimeConfigSnapshot,
  resolveDefaultAgentId,
} from '../config/runtime-config.js';
import { projectedWorkspaceSettings } from '../config/workspace-config-lookup.js';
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
import { requireScopedPolicy } from '../policy/admitted-document.js';
import { isWorkspaceOperationAuthorized } from '../policy/operation-authorizer.js';
import { toStoragePolicyActor } from '../policy/policy-storage.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { resolveRepositoryCommit } from './repository-ref.js';
import {
  admitsWorkspaceRepositoryGitRead,
  hasUnprovedWorkspaceSourcePolicy,
  publicWorkspaceRepositoryUrl,
  requireWorkspaceRepositoryLocator,
  WORKSPACE_REPOSITORY_SOURCE,
  workspaceRepositorySource,
} from './repository-source.js';
import {
  changedRepositoryFields,
  workspaceStorageOperations,
} from './workspace-storage-operations.js';

type RepositorySupplyView = NonNullable<OperationOutput<'workspace.read'>['repositorySupply']>;
const configureAccess = { policyOperation: 'workspace.configure', mutating: true } as const;

type WorkspaceDataSourcesHeadState =
  | {
      readonly missingAuthority: true;
      readonly catalog: null;
      readonly saved: undefined;
      readonly readSet: null;
    }
  | {
      readonly missingAuthority: false;
      readonly catalog: WorkspaceDataSourceCatalog;
      /** The repository as it is saved; the catalog has no branch. */
      readonly saved: WorkspaceDataSourcesConfigV2['sources'][number] | undefined;
      readonly readSet: z.output<typeof ExistingConfigReadSetSchema>;
    };

/** Reads the committed SQLite `workspace.data-sources/default` head and generation off Main. */
async function readWorkspaceDataSourcesHeadOffMain(
  dataRoot: string,
  workspaceId: string,
  signal?: AbortSignal
): Promise<WorkspaceDataSourcesHeadState> {
  const wsTarget = await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
  const read = await getCoreStorageClient(dataRoot).read(
    wsTarget,
    configStorageOperations.ops.readHeadOrRevisionWithGenerationWorkspace,
    {
      key: {
        scopeKind: 'workspace',
        ownerId: workspaceId,
        kind: 'workspace.data-sources',
        instanceId: 'default',
      },
    },
    { signal }
  );
  const selected = read.selected;
  // Mandatory singleton: missing or removed head is damaged authority, never empty (A-STO-43, A-SUP-18).
  if (!selected || selected.removed || selected.document === null) {
    return {
      missingAuthority: true,
      readSet: null,
      catalog: null,
      saved: undefined,
    };
  }
  const doc = selected.document as WorkspaceDataSourcesConfigV2;
  try {
    return {
      missingAuthority: false,
      readSet: ExistingConfigReadSetSchema.parse(read.readSet),
      catalog: projectWorkspaceDataSourcesV2ToCatalog(doc),
      saved: doc.sources.find(({ id }) => id === WORKSPACE_REPOSITORY_SOURCE),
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

function assertWorkspaceAttachmentSourcePolicy(dataRoot: string, workspaceId: string): void {
  const { server, workspace } = requireScopedPolicy(dataRoot, workspaceId);
  if (
    hasUnprovedWorkspaceSourcePolicy(server, workspaceId) ||
    hasUnprovedWorkspaceSourcePolicy(workspace, workspaceId)
  ) {
    throw new TurnStartValidationError(
      'workspace_source_policy_blocked',
      'Current workspace source Policy intersection cannot be proved.'
    );
  }
}

/**
 * Performs repository configuration exclusively through the standing SQLite
 * `workspace.data-sources/default` owner, same-transaction durable Audit + permission decision,
 * Workspace freeze admission, and committed runtime snapshot publication.
 */
export function createWorkspaceRepositoryOperations(dependencies: {
  readonly dataRoot: string;
  readonly runtimeConfig: RuntimeConfigManager;
  readonly releaseWorkerImage: ReleaseWorkerImageResolution;
}) {
  const { dataRoot, runtimeConfig } = dependencies;
  const canConfigure = (context: AdmittedOperationContext, workspaceId: string) =>
    isWorkspaceOperationAuthorized(
      { dataRoot },
      publicOperationActor(context),
      workspaceId,
      configureAccess
    );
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
      const { missingAuthority, catalog, saved, readSet } =
        await readWorkspaceDataSourcesHeadOffMain(dataRoot, workspaceId, context.signal);
      if (missingAuthority) return { state: 'unavailable' };
      if (!catalog?.sources.length)
        return { state: 'empty', revision: readSet.expectedRevision, readSet };
      const source = workspaceRepositorySource(catalog);
      if (!source || catalog.sources.length !== 1) return { state: 'unavailable' };
      const locator = requireWorkspaceRepositoryLocator(source);
      return {
        state: 'configured',
        url: locator.url,
        ...branchOf(saved?.repository?.defaultBranch),
        revision: readSet.expectedRevision,
        readSet,
        active: isDeepStrictEqual(source, activeSource(workspaceId)),
      };
    } catch {
      return { state: 'unavailable' };
    }
  }

  const operations = {
    'workspace.repository-supply': async (
      { workspaceId, url, branch, expectedReadSet },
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
      const actor = publicOperationActor(context);
      const authentication = auditAuthenticationFromActor(actor);

      try {
        // Refuse immediately while a Workspace freeze holds or drains instead of blocking
        // behind the freeze on the pre-check read (A3).
        const leavePrecheck = getCoreStorageClient(dataRoot).enterWorkspace(workspaceId);
        let initial: Awaited<ReturnType<typeof readWorkspaceDataSourcesHeadOffMain>>;
        try {
          initial = await readWorkspaceDataSourcesHeadOffMain(
            dataRoot,
            workspaceId,
            context.signal
          );
        } finally {
          leavePrecheck();
        }
        if (initial.missingAuthority) {
          throw new OperationError(
            'recovery_required',
            'Workspace data source authority is missing and requires recovery.',
            409
          );
        }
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
            assertWorkspaceAttachmentSourcePolicy(dataRoot, workspaceId);
          } catch (error) {
            if (!(error instanceof TurnStartValidationError)) throw error;
            throw repositoryPolicyRefusal(error);
          }
          if (!hasGenericWorkerGitRead(snapshot, workspaceId, actor.userId, repository))
            throw repositoryPolicyRefusal();
        };
        requireAttachmentPolicy(initialExisting);
        const commit = await resolveRepositoryCommit(repository, branch);

        // Enter shared Workspace writer admission BEFORE resolving the Workspace write target
        // and hold it through atomic SQLite publication + durable Audit + runtime activation so a
        // Workspace freeze can neither overlap publication nor observe partial state.
        const leaveWorkspace = getCoreStorageClient(dataRoot).enterWorkspace(workspaceId);
        try {
          await context.recheckAdmission?.();
          requireCurrentAuthority();
          const wsTarget = await workspaceTarget(dataRoot, workspaceId, {
            access: 'write',
            signal: context.signal,
          });
          const current = await readWorkspaceDataSourcesHeadOffMain(
            dataRoot,
            workspaceId,
            context.signal
          );
          if (current.missingAuthority) {
            throw new OperationError(
              'recovery_required',
              'Workspace data source authority is missing and requires recovery.',
              409
            );
          }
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

          if (current.saved && !changedRepositoryFields(current.saved, { commit, branch }).length) {
            // No publication follows this branch, so the post-fetch observation decides it.
            if (!isDeepStrictEqual(current.readSet, expectedReadSet)) {
              throw new OperationError(
                'config_revision_conflict',
                'The repository configuration changed. Reload it before saving.',
                409
              );
            }
            return {
              state: 'configured',
              url: repository,
              ...branchOf(branch),
              revision: current.readSet.expectedRevision,
              readSet: current.readSet,
              active: isDeepStrictEqual(existing, activeSource(workspaceId)),
            } as const;
          }

          requireAttachmentPolicy(existing);
          const published = await getCoreStorageClient(dataRoot).write(
            wsTarget,
            workspaceStorageOperations.ops.publishRepositorySupply,
            {
              caller: {
                kind: 'user',
                userId: actor.userId,
                isDeploymentAdministrator:
                  context.caller.kind === 'user' ? context.caller.isDeploymentAdministrator : false,
              },
              actor: toStoragePolicyActor(actor),
              workspaceId,
              url: repository,
              expectedReadSet,
              commit,
              ...branchOf(branch),
              ...(authentication ? { authentication } : {}),
              dataRoot,
            },
            { signal: context.signal }
          );

          let active = false;
          try {
            await context.recheckAdmission?.();
            requireCurrentAuthority();
            requireAttachmentPolicy(existing);
            const reread = await readWorkspaceDataSourcesHeadOffMain(
              dataRoot,
              workspaceId,
              context.signal
            );
            if (reread.readSet?.expectedRevision !== published.value.revisionId) {
              throw new Error('Source catalog changed.');
            }
            runtimeConfig.publishCommittedConfigRevision(
              {
                scopeKind: 'workspace',
                ownerId: workspaceId,
                kind: 'workspace.data-sources',
                instanceId: 'default',
              },
              published.value.document,
              false,
              {
                revisionId: published.value.revisionId,
                documentDigest: published.value.documentDigest,
              }
            );
            active = true;
          } catch {
            // SQLite revision and Audit committed atomically. Separated activation stays explicit.
          }
          return {
            state: 'configured',
            url: repository,
            ...branchOf(branch),
            revision: published.value.revisionId,
            readSet: { ...expectedReadSet, expectedRevision: published.value.revisionId },
            active,
          } as const;
        } finally {
          leaveWorkspace();
        }
      } catch (error) {
        if (
          (error instanceof OperationError &&
            error.code === 'conflict' &&
            (error.storageCheck === 'config-expected-revision-stale' ||
              error.storageCheck === 'config-read-set-stale' ||
              error.storageCheck === 'workspace-mutation-generation-mismatch')) ||
          (error instanceof StorageOperationRefusalError && error.code === 'revision_conflict')
        ) {
          throw new OperationError(
            'config_revision_conflict',
            'The repository configuration changed. Reload it before saving.',
            409,
            { cause: error }
          );
        }
        if (error instanceof StorageOperationRefusalError) {
          if (error.code === 'conflict') {
            throw new OperationError(
              'workspace_repository_unavailable',
              'This Workspace already has different source configuration.',
              409,
              { cause: error }
            );
          }
          if (error.code === 'invalid_request') {
            throw new OperationError(
              'workspace_repository_invalid',
              'Enter a public GitHub repository URL and a branch name.',
              400,
              { cause: error }
            );
          }
          throw new OperationError(error.code, error.message, error.status, { cause: error });
        }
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

const branchOf = (branch: string | undefined) => (branch ? { branch } : {});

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
  const binding = projectedWorkspaceSettings(snapshot, workspaceId)?.config.workspace.agents.find(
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
      .every(
        (part) =>
          part.length > 0 &&
          !part.startsWith('.') &&
          !part.endsWith('.lock') &&
          /^[A-Za-z0-9._-]+$/.test(part)
      )
  );
}
