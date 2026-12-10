import { WorkspaceDeletionResponseSchema } from '@openkit/app-api-schemas';
import type { OperationInvocationDependencies } from './operation-composition.js';
import type { OperationImplementations } from './operation-contract.js';
import { ConvergenceRemovedError, OperationError } from './operation-error.js';
import { bindWorkspacePort } from './storage/workspace-port-binding.js';

/** Joins exact deletion requests and tombstone recovery to their existing lifecycle owners. */
export function createWorkspaceDeletionOperationImplementations(
  input: Pick<
    OperationInvocationDependencies,
    | 'coreDb'
    | 'dataRoot'
    | 'fileAdmission'
    | 'closeWorkspaceMcpSessions'
    | 'repositoryWorkspaceDb'
    | 'store'
    | 'runtimeConfigManager'
    | 'diagnosticsServices'
  >
) {
  return {
    'workspace.delete': async (value, context) => {
      if (!input.coreDb || !input.store)
        throw new OperationError(
          'workspace_deletion_unavailable',
          'Workspace deletion is unavailable.',
          503
        );
      if (
        value.confirmation !==
        `permanently-delete-workspace:${value.workspaceId}:${value.expectedRegistryRevision}`
      )
        throw new OperationError(
          'invalid_request',
          'Workspace deletion confirmation does not match.',
          400
        );
      if (context.kind !== 'public')
        throw new OperationError('workspace_access_denied', 'Workspace access denied.', 403);
      const release = input.diagnosticsServices?.releaseIdentity;
      const workspace = bindWorkspacePort({
        coreDb: input.coreDb,
        store: input.store,
        workspaceId: value.workspaceId,
        deletion:
          input.fileAdmission && release?.sourceCommit
            ? {
                admission: input.fileAdmission,
                release: {
                  version: release.releaseTag ?? 'source',
                  buildId: release.sourceCommit,
                },
              }
            : undefined,
      });
      const deleted = await workspace.deleteGeneration(
        context.actor,
        value.expectedRegistryRevision,
        value.requestId
      );
      return WorkspaceDeletionResponseSchema.parse({
        deletion: {
          workspaceId: value.workspaceId,
          requestId: value.requestId,
          status: 'deleted',
          phase: deleted.cleaned ? 'cleaned' : 'deleted',
          recoveryBackupId: deleted.recoveryBackupId,
          closureId: deleted.closureId,
          retainedStaging: false,
        },
      });
    },
    // Deleted-Workspace recovery publishes a backup copy through the B-1 restore ceremony; disabled until rebuilt.
    'workspace.deleted-recover': async () => {
      throw new ConvergenceRemovedError('B-1');
    },
  } satisfies Pick<OperationImplementations, 'workspace.delete' | 'workspace.deleted-recover'>;
}
