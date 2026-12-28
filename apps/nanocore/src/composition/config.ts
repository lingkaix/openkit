import type { ActorRef } from '@openkit/protocol';
import { recordWorkspaceAuditEvent } from '../audit-events.js';
import { auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { createAgentNativeEnvironmentService } from '../config/agent-native-environment.js';
import {
  assertLegacyFileConfigReadAdmitted,
  assertLegacyFileConfigWriteAdmitted,
} from '../config/boot-config.js';
import {
  createConfigOperationImplementations,
  hydrateRuntimeConfigFromS2Storage,
} from '../config/config-operation-implementations.js';
import { applyAdministrationConfiguration } from '../config/configuration-apply.js';
import type { ConfigurationRevisionService } from '../config/index.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { createRuntimeConfigOperationImplementations } from '../config/runtime-config-operation-implementations.js';
import { workspaceAuthority } from '../operation-admission.js';
import { publicOperationActor } from '../operation-contract.js';
import { authorizedWorkspaceSet } from '../policy/operation-authorizer.js';
import { revokeVaultProviderCredential } from '../providers/vault-credential-resolver.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Configuration: runtime file administration, safe reload, and confirmed configuration apply. */
export function createConfigModule(
  services: CoreServices,
  configurationRevisions?: ConfigurationRevisionService
): CoreModule {
  const { admission, dataRoot, runtimeConfig, vault } = services;
  const filesForActor = (actor: Actor, removalActor?: ActorRef) => {
    const workspaceIds = authorizedWorkspaceSet({ dataRoot }, actor, {
      mutating: false,
      policyOperation: 'workspace.read',
    });
    const authentication = auditAuthenticationFromActor(actor);
    return new RuntimeConfigFileService({
      actor: { kind: 'user', id: actor.userId },
      dataRoot,
      userId: actor.userId,
      workspaceIds: [...workspaceIds],
      runtimeConfigManager: runtimeConfig,
      readRuntimeConfigStatus: () => runtimeConfig.status(),
      releaseWorkerImage: services.releaseWorkerImage,
      ...(removalActor
        ? {
            revokeProviderSecret: (secretRef: string) =>
              revokeVaultProviderCredential(
                { coreDb: { dataRoot }, vaultBackend: () => vault.backend() },
                secretRef,
                removalActor
              ),
          }
        : {}),
      onCredentialBindingChange: async (change) => {
        await recordWorkspaceAuditEvent(dataRoot, {
          workspaceId: change.workspaceId,
          category: 'system',
          action: 'workspace.credential-binding.update',
          actor: { kind: 'user', id: actor.userId },
          ...(authentication ? { authentication } : {}),
          agentId: change.agentId,
          vaultGrantId: change.nextGrantId,
          resource: `workspace-credential-binding:${change.agentId}:${change.requirementId}`,
          outcome: 'succeeded',
          severity: 'info',
          summary: `Preferred credential binding ${change.requirementId} changed from ${change.previousGrantId ?? 'none'} to ${change.nextGrantId ?? 'none'}; Kernel authorization allowed.`,
        });
      },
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
  const runtimeOps = createRuntimeConfigOperationImplementations({
    filesForActor,
    manager: runtimeConfig,
    nativeEnvironment: createAgentNativeEnvironmentService({
      dataRoot,
      manager: runtimeConfig,
      filesForActor,
    }),
  });
  const withAllWorkspaces = <I, O>(
    op: (
      input: I,
      context: Parameters<(typeof runtimeOps)['runtime.file-list']>[1]
    ) => O | Promise<O>
  ) => {
    return (input: I, context: Parameters<(typeof runtimeOps)['runtime.file-list']>[1]) =>
      withWorkerWorkspaceMembership(
        admission,
        { ...workspaceAuthority(admission, publicOperationActor(context)), mode: 'all' },
        () => op(input, context)
      );
  };

  const guardLegacyFileRead = <I, O>(
    op: (
      input: I,
      context: Parameters<(typeof runtimeOps)['runtime.file-list']>[1]
    ) => O | Promise<O>
  ) => {
    return (input: I, context: Parameters<(typeof runtimeOps)['runtime.file-list']>[1]) => {
      assertLegacyFileConfigReadAdmitted(dataRoot, runtimeConfig.hasActiveS2Config());
      return op(input, context);
    };
  };

  const guardLegacyFileWrite = <I, O>(
    op: (
      input: I,
      context: Parameters<(typeof runtimeOps)['runtime.file-list']>[1]
    ) => O | Promise<O>
  ) => {
    return (input: I, context: Parameters<(typeof runtimeOps)['runtime.file-list']>[1]) => {
      assertLegacyFileConfigWriteAdmitted(dataRoot, runtimeConfig.hasActiveS2Config());
      return op(input, context);
    };
  };

  const configOps = createConfigOperationImplementations(services);

  return {
    owner: 'Config',
    recover: async () => {
      await hydrateRuntimeConfigFromS2Storage(dataRoot, runtimeConfig, services.shutdown);
    },
    operations: {
      ...configOps,
      'administration.configuration-apply': (request, context) =>
        applyAdministrationConfiguration(services, request, context, configurationRevisions),
      'runtime.agent-environment-read': withAllWorkspaces(
        runtimeOps['runtime.agent-environment-read']
      ),
      'runtime.agent-environment-update': withAllWorkspaces(
        runtimeOps['runtime.agent-environment-update']
      ),
      'runtime.reload': (input) => {
        assertLegacyFileConfigWriteAdmitted(dataRoot, runtimeConfig.hasActiveS2Config());
        return runtimeOps['runtime.reload'](input);
      },
      'runtime.schemas': withAllWorkspaces(guardLegacyFileRead(runtimeOps['runtime.schemas'])),
      'runtime.file-list': withAllWorkspaces(guardLegacyFileRead(runtimeOps['runtime.file-list'])),
      'runtime.file-read': withAllWorkspaces(guardLegacyFileRead(runtimeOps['runtime.file-read'])),
      'runtime.file-create': withAllWorkspaces(
        guardLegacyFileWrite(runtimeOps['runtime.file-create'])
      ),
      'runtime.file-update': withAllWorkspaces(
        guardLegacyFileWrite(runtimeOps['runtime.file-update'])
      ),
      'runtime.file-delete': withAllWorkspaces(
        guardLegacyFileWrite(runtimeOps['runtime.file-delete'])
      ),
      'runtime.validate': withAllWorkspaces(guardLegacyFileRead(runtimeOps['runtime.validate'])),
    },
  };
}
