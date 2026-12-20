import {
  ACTION_OPERATION_DEFINITIONS,
  type CONNECTOR_OPERATION_DEFINITIONS,
  isJsonOperationId,
  OPERATION_DEFINITIONS,
  type OperationInput,
  type OperationOutput,
  type OperationView,
  operationMcpEligible,
  type SERVER_MCP_OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import { digestMcpConfig, McpHttpDeclarationSchema } from '@openkit/config-schema';
import type {
  ConnectorAction,
  ConnectorSelection,
  ResourceCatalogOwner,
} from '@openkit/config-schema/action-declaration';
import { allocateEntityId, compareCodeUnits } from '@openkit/protocol';
import { z } from 'zod';
import {
  listServerAuditEvents,
  prepareAuditEvent,
  prepareServerAuditEvent,
} from '../audit-events.js';
import {
  authorizeWorkspace,
  DeploymentAdminRequiredError,
  requireAdministratorOperation,
} from '../auth/operation-authorizer.js';
import { mcpEntries } from '../catalog/catalog-operations.js';
import {
  CatalogConflictError,
  CatalogForbiddenError,
  CatalogIntegrityError,
  CatalogNotFoundError,
  connectorCatalog,
  createMcpConfig,
  loadResourceCatalog,
  McpBindingValidationError,
  removeMcpEntry,
  selectMcpVersion,
  setSharedMcpDisabled,
  updateMcpBinding,
} from '../catalog/resource-catalog.js';
import type { CommandRequestName, CommandRequestResponseKind } from '../lib/store.js';
import type { OperationInvocationDependencies } from '../operation-composition.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  commandInputHash,
  IdempotencyKeyConflictError,
  runIdempotentCommand,
} from '../runtime/idempotent-command.js';
import { CONNECTOR_COMMANDS } from '../storage/command-request-codecs.js';
import type { SERVER_MCP_CORE_COMMAND_RECEIPTS } from '../storage/control-store-admission-codecs.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { isActiveWorkspaceGeneration } from '../storage/fs-layout.js';
import { enterWorkspaceMutationGate } from '../storage/server-owner-bindings.js';
import { ControlStandaloneAuditInputSchema } from '../storage/standalone-audit-codecs.js';
import {
  VAULT_SERVER_MCP_COMMANDS,
  vaultCredentialWriterOf,
} from '../storage/vault-native-codecs.js';
import { assertCoreMayRotateCredentialFamily } from '../vault/credential-writer.js';
import {
  isCurrentServerMcpMaterial,
  isServerMcpGrant,
  isServerMcpReference,
} from '../vault/server-mcp-authority.js';
import { recordVaultAuditEvent } from '../vault/vault-admin-audit-events.js';
import { getVaultGrant, listVaultGrants, VaultGrantNarrowingError } from '../vault/vault-grants.js';
import { closeRevokedCredentialBindings } from '../vault/vault-operation-implementations.js';
import {
  getVaultReference,
  listVaultReferences,
  type VaultReferenceRecord,
} from '../vault/vault-references.js';
import { previewMcpDiscovery } from './mcp-discovery-preview.js';

type ServerConnectorTarget = NonNullable<
  OperationInput<'vault.server-mcp-grant-create'>['connectorTarget']
>;

/** The reviewed digest covers every action and HTTP mapping. Grant IDs are assigned after approval. */
function serverConnectorCapability(target: ServerConnectorTarget): string {
  const { entryId, versionDigest, connection, slot } = target;
  return `server-connector:${commandInputHash({
    entryId,
    versionDigest,
    connection: { ...connection, workspaceIds: connection.workspaceIds.toSorted(compareCodeUnits) },
    slot,
  })}`;
}

/** Server-shared MCP administration uses the existing catalog CAS, Core Vault records, receipts and Audit. */
export function createServerMcpOperationImplementations(
  dependencies: OperationInvocationDependencies
) {
  const { coreDb, store, inflightCommands } = dependencies;
  const root = () => {
    const dataRoot = dependencies.dataRoot ?? store?.getDataRoot();
    if (!dataRoot || !coreDb || !store || !inflightCommands)
      throw new OperationError('storage_unavailable', 'Server MCP storage is unavailable.', 503);
    return dataRoot;
  };
  const server = () => loadResourceCatalog(root(), { kind: 'server' });
  function canSelectServerConnector(selection: ConnectorSelection): boolean {
    const vault = dependencies.vaultUnlockState?.backend();
    if (!vault || selection.owner.kind !== 'server') return false;
    const { grants, ...connection } = selection.connection;
    const references = new Set<string>();
    for (const slot of ['appKey', 'secretKey'] as const) {
      const grant = getVaultGrant(coreDb!, grants[slot]);
      if (
        !isServerMcpGrant(grant) ||
        grant.issuance !== 'target' ||
        grant.status !== 'active' ||
        grant.approvalId !== null ||
        grant.targetAgentId !== null ||
        grant.targetLaunchId !== null ||
        grant.targetCapabilityId !==
          serverConnectorCapability({
            entryId: selection.entryId,
            versionDigest: selection.version.digest,
            connection,
            slot,
          })
      )
        return false;
      if (grant.expiresAt !== null) {
        const expiry = Date.parse(grant.expiresAt);
        if (
          !Number.isFinite(expiry) ||
          expiry <= Date.now() ||
          new Date(expiry).toISOString() !== grant.expiresAt
        )
          return false;
      }
      const reference = getVaultReference(coreDb!, grant.vaultReferenceId);
      if (!reference || !isCurrentServerMcpMaterial(vault, reference)) return false;
      references.add(reference.referenceId);
    }
    return references.size === 2;
  }
  const reference = (id: string) => {
    const value = getVaultReference(coreDb!, id);
    if (!isServerMcpReference(value))
      throw new OperationError('vault_reference_not_found', 'Server MCP reference not found.', 404);
    return value;
  };
  const grant = (id: string) => {
    const value = getVaultGrant(coreDb!, id);
    if (!isServerMcpGrant(value))
      throw new OperationError('vault_grant_not_found', 'Server MCP grant not found.', 404);
    reference(value.vaultReferenceId);
    return {
      ...value,
      ownerScope: 'server' as const,
      workspaceId: null,
      userId: null,
      lifetime: 'server' as const,
    };
  };
  const entry = (id: string) => {
    const catalog = server();
    const value = mcpEntries(catalog).find((item) => item.id === id);
    if (!value) throw new CatalogNotFoundError('Server MCP entry not found.');
    return value;
  };
  const backend = () => {
    const value = dependencies.vaultUnlockState?.backend();
    if (!value || value.health().state !== 'available')
      throw new OperationError(
        'vault_backend_not_available',
        'Vault backend is not available.',
        423
      );
    return value;
  };
  const currentBackendReference = (id: string) => {
    const value = reference(id);
    const vault = backend();
    if (!isCurrentServerMcpMaterial(vault, value))
      throw new OperationError(
        'recovery_required',
        'Server MCP credential requires inspection.',
        409
      );
    return { value, vault };
  };

  /** A pre-effect Audit marker fences missing receipts without claiming file, backend and SQL atomicity. */
  const command = async <T>(
    input: { requestId: string; grantId?: string; referenceId?: string },
    context: AdmittedOperationContext,
    name: CommandRequestName,
    kind: CommandRequestResponseKind,
    execute: () => T | Promise<T>,
    replay: (id: string) => T,
    responseId: (result: T) => string,
    workspaceId?: string
  ): Promise<T> => {
    root();
    const actor = publicOperationActor(context);
    const connector = CONNECTOR_COMMANDS.find((command) => command === name);
    const subject = connector ? 'Connector' : 'Server MCP';
    if (connector || !workspaceId)
      requireAdministratorOperation(coreDb!, actor, 'api.call', undefined, 'mcp');
    const scope = {
      actorId: actor.userId,
      ...(workspaceId ? { workspaceId } : { coreId: 'server' }),
    };
    const nativeVault = VAULT_SERVER_MCP_COMMANDS.some((value) => value === name);
    const standaloneStage = !nativeVault
      ? ControlStandaloneAuditInputSchema.shape.stage.parse(name)
      : null;
    const marker = `mcp-command:${commandInputHash({ name, scope, requestId: input.requestId })}`;
    try {
      const result = await runIdempotentCommand({
        store: store!,
        inflightCommands: inflightCommands!,
        command: name,
        requestId: input.requestId,
        scope,
        input,
        responseKind: kind,
        responseId,
        replay: (record) => replay(record.response.id),
        execute: async (receipt) => {
          if (!workspaceId)
            requireAdministratorOperation(coreDb!, actor, 'api.call', undefined, 'mcp');
          else if (
            !authorizeWorkspace(coreDb!, actor, workspaceId, {
              mutating: true,
              policyOperation: 'workspace.configure',
            })
          )
            throw new OperationError(
              WORKSPACE_ACCESS_DENIED.code,
              WORKSPACE_ACCESS_DENIED.message,
              WORKSPACE_ACCESS_DENIED.status
            );
          if (connector)
            requireAdministratorOperation(coreDb!, actor, 'api.call', undefined, 'mcp');
          if (listServerAuditEvents(coreDb!).some((event) => event.resource === marker))
            throw new OperationError(
              'recovery_required',
              `A prior ${subject} effect requires inspection. Do not repeat it.`,
              409
            );
          const started = {
            coreDb: coreDb!,
            actor: context.actorRef,
            authentication: context.authentication,
            workspaceId: workspaceId ?? null,
            requestId: input.requestId,
            action: name,
            resource: marker,
            outcome: 'unknown' as const,
            summary: `${subject} command started; inspect the current resource if no receipt is available.`,
          };
          if (nativeVault) {
            await recordVaultAuditEvent(started);
            await context.recheckAdmission?.();
            requireAdministratorOperation(coreDb!, actor, 'api.call', undefined, 'mcp');
          } else if (standaloneStage) {
            await getControlStoreWorkerClient().standaloneAudit(coreDb!, {
              stage: standaloneStage,
              event: prepareServerAuditEvent(started),
            });
            // Historical Audit cannot authorize a later physical catalog or session effect.
            if (!workspaceId)
              requireAdministratorOperation(coreDb!, actor, 'api.call', undefined, 'mcp');
            else if (
              !authorizeWorkspace(coreDb!, actor, workspaceId, {
                mutating: true,
                policyOperation: 'workspace.configure',
              })
            )
              throw new OperationError(
                WORKSPACE_ACCESS_DENIED.code,
                WORKSPACE_ACCESS_DENIED.message,
                WORKSPACE_ACCESS_DENIED.status
              );
            await context.recheckAdmission?.();
            if (!workspaceId)
              requireAdministratorOperation(coreDb!, actor, 'api.call', undefined, 'mcp');
            else if (
              !authorizeWorkspace(coreDb!, actor, workspaceId, {
                mutating: true,
                policyOperation: 'workspace.configure',
              })
            )
              throw new OperationError(
                WORKSPACE_ACCESS_DENIED.code,
                WORKSPACE_ACCESS_DENIED.message,
                WORKSPACE_ACCESS_DENIED.status
              );
          }
          const result = await execute();
          const succeeded = {
            coreDb: coreDb!,
            actor: context.actorRef,
            authentication: context.authentication,
            workspaceId: workspaceId ?? null,
            requestId: input.requestId,
            action: name,
            resource: `${kind}:${responseId(result)}`,
            ...(kind === 'vault_grant' ? { vaultGrantId: responseId(result) } : {}),
            outcome: 'succeeded' as const,
            summary: `${subject} command completed.`,
          };
          if (nativeVault) {
            await recordVaultAuditEvent(succeeded);
            const { responseKind, ...facts } = receipt;
            await getControlStoreWorkerClient().vault(coreDb!, 'server-mcp-command-receipt', {
              ...facts,
              command: name as (typeof VAULT_SERVER_MCP_COMMANDS)[number],
              scope: { actorId: actor.userId, coreId: 'server' },
              response: {
                kind: responseKind as 'vault_reference' | 'vault_grant',
                id: responseId(result),
              },
            });
          } else if (standaloneStage) {
            await getControlStoreWorkerClient().standaloneAudit(coreDb!, {
              stage: standaloneStage,
              event: prepareServerAuditEvent(succeeded),
            });
            if (store!.getDataRoot() !== null) {
              const { responseKind, ...facts } = receipt;
              await store!.publishCommandReceipt(
                connector
                  ? {
                      ...facts,
                      command: connector,
                      scope: workspaceId
                        ? { actorId: actor.userId, workspaceId }
                        : { actorId: actor.userId, coreId: 'server' },
                      response: { kind: 'catalog_connector', id: responseId(result) },
                    }
                  : name === 'catalog.shared-mcp-set-disabled'
                    ? {
                        ...facts,
                        command: name,
                        scope: { actorId: actor.userId, workspaceId: workspaceId! },
                        response: { kind: 'catalog_mcp', id: responseId(result) },
                      }
                    : {
                        ...facts,
                        command: name as (typeof SERVER_MCP_CORE_COMMAND_RECEIPTS)[number],
                        scope: { actorId: actor.userId, coreId: 'server' },
                        response: { kind: 'catalog_mcp', id: responseId(result) },
                      }
              );
            }
          }
          return result;
        },
      });
      if (
        workspaceId &&
        !authorizeWorkspace(coreDb!, actor, workspaceId, {
          mutating: true,
          policyOperation: 'workspace.configure',
        })
      )
        throw new OperationError(
          WORKSPACE_ACCESS_DENIED.code,
          WORKSPACE_ACCESS_DENIED.message,
          WORKSPACE_ACCESS_DENIED.status
        );
      return result;
    } catch (error) {
      // Preserve the existing public authority refusal after the new standalone ACK boundary.
      if (standaloneStage && error instanceof DeploymentAdminRequiredError)
        throw new OperationError('deployment_admin_required', error.message, 403, { cause: error });
      fail(error);
    }
  };
  const create = (
    input: Parameters<
      FamilyImplementations<
        typeof SERVER_MCP_OPERATION_DEFINITIONS
      >['administration.server-mcp-create']
    >[0] & { mcpId?: string },
    context: AdmittedOperationContext,
    stage: boolean
  ) =>
    command(
      input,
      context,
      stage ? 'administration.server-mcp-stage-version' : 'administration.server-mcp-create',
      'catalog_mcp',
      async () => {
        if (stage && !server().mcp.entries.some((item) => item.id === input.mcpId))
          throw new CatalogNotFoundError('Server MCP entry not found.');
        const result = createMcpConfig({
          allowedTools: input.allowedTools,
          declaration: input.declaration,
          displayName: input.displayName,
          expectedRevision: input.expectedRevision,
          ...(input.id ? { id: input.id } : {}),
          dataRoot: root(),
          owner: { kind: 'server' },
          createdAt: new Date().toISOString(),
          selectCurrent: !stage,
          ...(stage ? { id: input.mcpId! } : {}),
        });
        await dependencies.closeServerMcpSessions?.(undefined, result.version.entryId);
        return {
          entry: entry(result.version.entryId),
          revision: result.catalog.revision,
          versionDigest: result.version.digest,
        };
      },
      (id) => {
        const digest = digestMcpConfig(McpHttpDeclarationSchema.parse(input.declaration), null);
        if (
          !server().mcp.versions.some(
            (version) => version.entryId === id && version.digest === digest
          )
        )
          throw new CatalogIntegrityError('Retained MCP version is unavailable.');
        return { entry: entry(id), revision: server().revision, versionDigest: digest };
      },
      (result) => result.entry.id
    );

  type Target = OperationInput<'administration.connector-inspect'>;
  function checkConnector(
    { catalogScope: owner }: Target,
    context: AdmittedOperationContext,
    mutating: boolean
  ) {
    const dataRoot = root();
    const actor = publicOperationActor(context);
    requireAdministratorOperation(coreDb!, actor, 'api.call', undefined, 'mcp');
    if (
      owner.kind === 'workspace' &&
      (!isActiveWorkspaceGeneration(dataRoot, owner.workspaceId) ||
        !store!.getWorkspace(owner.workspaceId) ||
        !authorizeWorkspace(coreDb!, actor, owner.workspaceId, {
          mutating,
          policyOperation: mutating ? 'workspace.configure' : 'workspace.read',
        }))
    )
      throw new OperationError('not_found', 'Connector Workspace is unavailable.', 404);
    return dataRoot;
  }

  function inspect(input: Target, context: AdmittedOperationContext) {
    const catalog = loadResourceCatalog(checkConnector(input, context, false), input.catalogScope);
    const entry = catalog.connectors?.entries.find((item) => item.id === input.entryId);
    if (!entry) throw new OperationError('not_found', 'Connector not found.', 404);
    return {
      revision: catalog.revision,
      entry,
      versions: catalog.connectors!.versions.filter((v) => v.entryId === entry.id),
    };
  }

  async function mutateConnector(
    name: (typeof CONNECTOR_COMMANDS)[number],
    input: OperationInput<(typeof CONNECTOR_COMMANDS)[number]>,
    context: AdmittedOperationContext
  ) {
    const { catalogScope: owner, entryId, expectedRevision } = input;
    const dataRoot = checkConnector(input, context, true);
    const workspaceId = owner.kind === 'workspace' ? owner.workspaceId : undefined;
    const release = workspaceId
      ? enterWorkspaceMutationGate(getControlStoreWorkerClient(), dataRoot, workspaceId)
      : undefined;
    if (release === null)
      throw new OperationError('workspace_frozen', 'Workspace is temporarily frozen.', 409);
    try {
      return await command(
        input,
        context,
        name,
        'catalog_connector',
        () => {
          checkConnector(input, context, true);
          const base = { dataRoot, owner, entryId, expectedRevision };
          const result = connectorCatalog.publishConnector(
            'declaration' in input
              ? { ...base, kind: 'stage', declaration: input.declaration }
              : 'connection' in input
                ? {
                    ...base,
                    kind: 'select',
                    connection: input.connection,
                    versionDigest: input.versionDigest,
                    authorize: (selection) => {
                      const authorize = dependencies.authorizeConnectorSelection;
                      if (owner.kind === 'workspace')
                        return authorize?.(selection, context) === true;
                      if (authorize && authorize(selection, context) !== true) return false;
                      return canSelectServerConnector(selection);
                    },
                  }
                : {
                    ...base,
                    kind: name === 'administration.connector-disable' ? 'disable' : 'remove',
                  }
          );
          return { revision: result.revision };
        },
        (id) => {
          const state = inspect(input, context);
          if (
            id !== entryId ||
            ('declaration' in input &&
              !state.versions.some(
                (v) => v.digest === connectorCatalog.compileConnector(input.declaration).digest
              ))
          )
            throw new CatalogIntegrityError('Connector receipt target is missing.');
          return { revision: state.revision };
        },
        () => entryId,
        workspaceId
      );
    } finally {
      release?.();
    }
  }

  return {
    'administration.connector-inspect': inspect,
    'administration.connector-stage': async (input, context) => {
      let versionDigest: string;
      try {
        versionDigest = connectorCatalog.compileConnector(input.declaration).digest;
      } catch (error) {
        throw new OperationError('invalid_request', 'Invalid connector declaration.', 400, {
          cause: error,
        });
      }
      return {
        ...(await mutateConnector('administration.connector-stage', input, context)),
        versionDigest,
      };
    },
    'administration.connector-disable': (input, context) =>
      mutateConnector('administration.connector-disable', input, context),
    'administration.connector-remove': (input, context) =>
      mutateConnector('administration.connector-remove', input, context),
    'administration.connector-select': (input, context) =>
      mutateConnector('administration.connector-select', input, context),

    'administration.mcp-discovery-preview': (input, context) =>
      previewMcpDiscovery(dependencies, input, context),
    'administration.server-mcp-list': () => ({
      entries: mcpEntries(server()),
      revision: server().revision,
    }),
    'administration.server-mcp-read': (input) => {
      const catalog = server();
      const selected = mcpEntries(catalog).find((item) => item.id === input.mcpId);
      if (!selected) throw new OperationError('not_found', 'Server MCP entry not found.', 404);
      const binding = catalog.mcp.bindings.find((item) => item.entryId === input.mcpId);
      return {
        entry: selected,
        revision: catalog.revision,
        credentialBindings: binding?.credentialBindings ?? [],
        pinnedSchemaSnapshotId: binding?.pinnedSchemaSnapshotId ?? null,
        versions: catalog.mcp.versions
          .filter((version) => version.entryId === input.mcpId)
          .map((version) => ({
            digest: version.digest,
            createdAt: version.createdAt,
            declaration: version.declaration,
            packageRootDigest: version.packageRootDigest,
          })),
      };
    },
    'administration.server-mcp-create': (input, context) => create(input, context, false),
    'administration.server-mcp-stage-version': (input, context) => create(input, context, true),
    'administration.server-mcp-select-version': (input, context) =>
      command(
        input,
        context,
        'administration.server-mcp-select-version',
        'catalog_mcp',
        async () => {
          const result = selectMcpVersion({
            ...input,
            dataRoot: root(),
            owner: { kind: 'server' },
            entryId: input.mcpId,
          });
          await dependencies.closeServerMcpSessions?.(undefined, input.mcpId);
          return { revision: result.revision };
        },
        (id) => {
          entry(id);
          return { revision: server().revision };
        },
        () => input.mcpId
      ),
    'administration.server-mcp-update-binding': (input, context) =>
      command(
        input,
        context,
        'administration.server-mcp-update-binding',
        'catalog_mcp',
        async () => {
          const catalog = server();
          const selected = mcpEntries(catalog).find((item) => item.id === input.mcpId);
          if (selected?.availability !== 'available')
            throw new CatalogNotFoundError('Server MCP entry not found.');
          if (selected.inactive) throw new CatalogForbiddenError(selected.inactive.instruction);
          const previous = catalog.mcp.bindings.find((item) => item.entryId === input.mcpId);
          const credentials = input.credentialBindings ?? previous?.credentialBindings ?? [];
          for (const binding of credentials) {
            const authority = grant(binding.vaultGrantId);
            currentBackendReference(authority.vaultReferenceId);
            if (
              authority.status !== 'active' ||
              (authority.expiresAt && Date.parse(authority.expiresAt) <= Date.now())
            )
              throw new OperationError(
                'vault_grant_not_active',
                'Server MCP grant is not active.',
                409
              );
          }
          const result = updateMcpBinding({
            dataRoot: root(),
            owner: { kind: 'server' },
            entryId: input.mcpId,
            expectedRevision: input.expectedRevision,
            binding: {
              allowedTools: input.allowedTools,
              credentialBindings: credentials,
              enabled: input.enabled,
              revision: input.bindingRevision,
              pinnedSchemaSnapshotId:
                input.pinnedSchemaSnapshotId !== undefined
                  ? input.pinnedSchemaSnapshotId
                  : (previous?.pinnedSchemaSnapshotId ?? null),
              schemaPolicy: input.schemaPolicy,
              timeoutMs: input.timeoutMs,
            },
          });
          await dependencies.closeServerMcpSessions?.(undefined, input.mcpId);
          return { revision: result.revision };
        },
        (id) => {
          entry(id);
          return { revision: server().revision };
        },
        () => input.mcpId
      ),
    'administration.server-mcp-remove': (input, context) =>
      command(
        input,
        context,
        'administration.server-mcp-remove',
        'catalog_mcp',
        async () => {
          const result = removeMcpEntry({ ...input, dataRoot: root(), owner: { kind: 'server' } });
          await dependencies.closeServerMcpSessions?.(undefined, input.mcpId);
          return { revision: result.revision };
        },
        (id) => {
          entry(id);
          return { revision: server().revision };
        },
        () => input.mcpId
      ),
    'vault.server-mcp-reference-list': () => {
      root();
      return {
        items: listVaultReferences(coreDb!, { ownerScope: 'server' })
          .filter(isServerMcpReference)
          .map(projectReference),
      };
    },
    'vault.server-mcp-secret-create': (input, context) =>
      command(
        input,
        context,
        'vault.server-mcp-secret-create',
        'vault_reference',
        async () => {
          const vault = backend();
          const referenceId = allocateEntityId('vault');
          await recordVaultAuditEvent({
            coreDb: coreDb!,
            actor: context.actorRef,
            authentication: context.authentication,
            requestId: input.requestId,
            action: 'vault.server-mcp-secret-create',
            resource: `vault-reference:${referenceId}`,
            outcome: 'unknown',
            summary:
              'Shared MCP material storage started; inspect this exact reference and backend inventory if no receipt is available.',
          });
          requireAdministratorOperation(
            coreDb!,
            publicOperationActor(context),
            'api.call',
            undefined,
            'mcp'
          );
          await context.recheckAdmission?.();
          const inventory = vault.store({
            referenceId,
            material: input.material,
            metadata: { ownerScope: 'server' },
          });
          if (inventory.currentVersion !== 1 || inventory.revoked)
            throw new OperationError(
              'recovery_required',
              'Server MCP credential requires inspection.',
              409
            );
          const result = await getControlStoreWorkerClient().vault(coreDb!, 'reference-create', {
            serverMcp: { actor: publicOperationActor(context) },
            referenceId,
            ownerScope: 'server',
            secretKind: 'mcp-credential',
            displayName: 'Shared MCP credential',
            backendKind: vault.kind,
            backendLocator: `${vault.kind}://server/vault/${referenceId}`,
          });
          if (!result.inserted)
            throw new OperationError(
              'recovery_required',
              'Server MCP credential requires inspection.',
              409
            );
          return projectReference(result.reference);
        },
        (id) => projectReference(reference(id)),
        (result) => result.referenceId
      ),
    'vault.server-mcp-secret-rotate': (input, context) =>
      command(
        input,
        context,
        'vault.server-mcp-secret-rotate',
        'vault_reference',
        async () => {
          const { vault, value: current } = currentBackendReference(input.referenceId);
          assertCoreMayRotateCredentialFamily(current);
          const result = vault.rotate({ referenceId: input.referenceId, material: input.material });
          const updated = projectReference(
            await getControlStoreWorkerClient().vault(coreDb!, 'reference-advance', {
              serverMcp: { actor: publicOperationActor(context) },
              referenceId: input.referenceId,
              currentVersion: result.currentVersion,
              expectedWriterGeneration: vaultCredentialWriterOf(current).generation,
            })
          );
          await dependencies.closeServerMcpSessions?.();
          return updated;
        },
        (id) => projectReference(reference(id)),
        (result) => result.referenceId
      ),
    'vault.server-mcp-secret-revoke': (input, context) =>
      command(
        input,
        context,
        'vault.server-mcp-secret-revoke',
        'vault_reference',
        async () => {
          reference(input.referenceId);
          // Metadata first fences future use even when backend revocation or session cleanup fails.
          const result = await getControlStoreWorkerClient().vault(coreDb!, 'reference-revoke', {
            referenceId: input.referenceId,
            serverMcp: { actor: publicOperationActor(context) },
          });
          const failures: unknown[] = [];
          try {
            backend().revoke({ referenceId: input.referenceId });
          } catch (error) {
            failures.push(error);
          }
          const closures = await Promise.allSettled([
            closeRevokedCredentialBindings(dependencies, { referenceId: input.referenceId }),
            dependencies.closeServerMcpSessions?.(),
          ]);
          for (const closure of closures)
            if (closure.status === 'rejected') failures.push(closure.reason);
          if (failures.length)
            throw failures.length === 1 ? failures[0] : new AggregateError(failures);
          return projectReference(result);
        },
        (id) => projectReference(reference(id)),
        (result) => result.referenceId
      ),
    'vault.server-mcp-grant-create': (input, context) =>
      command(
        input,
        context,
        'vault.server-mcp-grant-create',
        'vault_grant',
        async () => {
          const { value: expectedReference } = currentBackendReference(input.referenceId);
          if (input.expiresAt && Date.parse(input.expiresAt) <= Date.now())
            throw new OperationError('invalid_request', 'Grant expiry must be in the future.', 400);
          const target = input.connectorTarget;
          if (target) {
            const catalog = server().connectors;
            if (
              !catalog?.entries.some((entry) => entry.id === target.entryId && !entry.removed) ||
              !catalog.versions.some(
                (version) =>
                  version.entryId === target.entryId && version.digest === target.versionDigest
              )
            )
              throw new OperationError('not_found', 'Server connector version not found.', 404);
          }
          const created = await getControlStoreWorkerClient().vault(coreDb!, 'grant-create', {
            serverMcp: { actor: publicOperationActor(context), reference: expectedReference },
            grantId: allocateEntityId('grant'),
            vaultReferenceId: input.referenceId,
            ownerScope: 'server',
            lifetime: 'server',
            allowedInjectionPaths: ['gateway-only'],
            subjectSummary: target
              ? 'Server connector Gateway-only credential'
              : 'Shared MCP Gateway-only credential',
            targetAgentId: input.targetAgentId ?? null,
            targetLaunchId: input.targetLaunchId ?? null,
            targetCapabilityId: target
              ? serverConnectorCapability(target)
              : (input.targetCapabilityId ?? null),
            expiresAt: input.expiresAt ? new Date(input.expiresAt).toISOString() : null,
          });
          return grant(created.grantId);
        },
        grant,
        (result) => result.grantId
      ),
    'vault.server-mcp-grant-list': () => {
      root();
      return {
        items: listVaultGrants(coreDb!, { ownerScope: 'server' })
          .filter(
            (item) =>
              item.ownerScope === 'server' &&
              getVaultReference(coreDb!, item.vaultReferenceId)?.secretKind === 'mcp-credential'
          )
          .map((item) => grant(item.grantId)),
      };
    },
    'vault.server-mcp-grant-revoke': (input, context) =>
      command(
        input,
        context,
        'vault.server-mcp-grant-revoke',
        'vault_grant',
        async () => {
          grant(input.grantId);
          const result = await getControlStoreWorkerClient().vault(coreDb!, 'grant-revoke', {
            grantId: input.grantId,
            serverMcp: { actor: publicOperationActor(context) },
          });
          await dependencies.closeServerMcpSessions?.();
          return grant(result.grantId);
        },
        grant,
        (result) => result.grantId
      ),
    'vault.server-mcp-grant-narrow': (input, context) =>
      command(
        input,
        context,
        'vault.server-mcp-grant-narrow',
        'vault_grant',
        async () => {
          grant(input.grantId);
          const replacementGrantId = allocateEntityId('grant');
          const result = await getControlStoreWorkerClient().vault(
            coreDb!,
            'server-mcp-grant-narrow',
            {
              serverMcp: { actor: publicOperationActor(context) },
              grant: {
                grantId: input.grantId,
                replacementGrantId,
                constraints: input.constraints,
              },
              audit: prepareAuditEvent({
                workspaceId: null,
                actor: context.actorRef,
                authentication: context.authentication,
                requestId: input.requestId,
                action: 'vault.server-mcp-grant-narrow',
                outcome: 'succeeded',
                resource: `vault-grant:${input.grantId}`,
                vaultGrantId: replacementGrantId,
                summary:
                  'Server MCP grant narrowed through replacement. Explicit binding update is required.',
              }),
            }
          );
          await dependencies.closeServerMcpSessions?.();
          return {
            revokedGrant: grant(result.revokedGrant.grantId),
            grant: grant(result.grant.grantId),
          };
        },
        (id) => ({ revokedGrant: grant(input.grantId), grant: grant(id) }),
        (result) => result.grant.grantId
      ),
    'catalog.shared-mcp-list': (input) => {
      const local = loadResourceCatalog(root(), {
        kind: 'workspace',
        workspaceId: input.workspaceId,
      });
      return {
        revision: local.revision,
        items: mcpEntries(server()).map((item) => ({
          ...item,
          disabled: local.mcp.disabledServerIds.includes(item.id),
          shadowed: local.mcp.entries.some((entry) => entry.id === item.id),
        })),
      };
    },
    'catalog.shared-mcp-set-disabled': (input, context) =>
      command(
        input,
        context,
        'catalog.shared-mcp-set-disabled',
        'catalog_mcp',
        async () => {
          const result = setSharedMcpDisabled({ ...input, dataRoot: root() });
          await dependencies.closeServerMcpSessions?.(input.workspaceId, input.mcpId);
          return { revision: result.revision };
        },
        () => ({
          revision: loadResourceCatalog(root(), {
            kind: 'workspace',
            workspaceId: input.workspaceId,
          }).revision,
        }),
        () => input.mcpId,
        input.workspaceId
      ),
  } satisfies FamilyImplementations<
    typeof SERVER_MCP_OPERATION_DEFINITIONS & typeof CONNECTOR_OPERATION_DEFINITIONS
  >;
}

function describeConnector({
  key,
  version,
  bindingRevision,
  action,
}: ConnectorAction): OperationOutput<'action.describe'> {
  return {
    key,
    version,
    bindingRevision,
    purpose: action.purpose,
    effect: action.effect,
    inputSummary: Object.keys(action.input.properties),
    input: action.input,
    output: action.output,
  };
}

/** Combine eligible static definitions and current Workspace Actions before filtering. */
function* operationView<T extends { key: { origin: 'connector' | 'app' } }>(
  actions: Iterable<T>,
  visible: (entry: OperationView<T>) => boolean,
  includeCore = true
): Generator<OperationView<T>> {
  if (includeCore)
    for (const [id, definition] of Object.entries(OPERATION_DEFINITIONS)) {
      if (
        !isJsonOperationId(id) ||
        Object.hasOwn(ACTION_OPERATION_DEFINITIONS, id) ||
        !operationMcpEligible(definition) ||
        !definition.credentials.some((credential) => credential === 'user-bearer')
      )
        continue;
      const entry = { origin: 'core' as const, id, definition };
      if (visible(entry)) yield entry;
    }
  for (const descriptor of actions) {
    const entry = { origin: descriptor.key.origin, descriptor };
    if (visible(entry)) yield entry;
  }
}

/** Project connector metadata only after discovery admission. Never release a Connection. */
export const actionDiscovery = {
  operationView,
  *connectors(
    dataRoot: string,
    workspaceId: string,
    visible: (descriptor: ConnectorAction) => boolean,
    pin?: OperationInput<'action.describe'>
  ) {
    const load = (scope: ResourceCatalogOwner) => loadResourceCatalog(dataRoot, scope);
    if (pin) {
      const action = connectorCatalog.resolveConnectorAction(load, pin);
      if (action && visible(action)) yield describeConnector(action);
      return;
    }
    const scopes: ResourceCatalogOwner[] = [{ kind: 'workspace', workspaceId }, { kind: 'server' }];
    for (const scope of scopes) {
      for (const action of connectorCatalog.connectorActions(load(scope), scope, workspaceId)) {
        if (visible(action)) yield describeConnector(action);
      }
    }
  },
};

/** Public results contain only MCP-specific reference metadata. */
function projectReference(value: VaultReferenceRecord) {
  return {
    referenceId: value.referenceId,
    ownerScope: 'server' as const,
    workspaceId: null,
    secretKind: 'mcp-credential' as const,
    backendKind: value.backendKind,
    currentVersion: value.currentVersion,
    status: value.status,
  };
}

/** Never publish backend messages, which can contain material or credential-bearing endpoints. */
function fail(error: unknown): never {
  if (error instanceof OperationError) throw error;
  if (error instanceof CatalogConflictError)
    throw new OperationError('conflict', 'Catalog revision conflict.', 409);
  if (error instanceof CatalogNotFoundError)
    throw new OperationError('not_found', 'Server MCP entry not found.', 404);
  if (error instanceof CatalogForbiddenError)
    throw new OperationError('forbidden', 'Server MCP operation denied.', 403);
  if (error instanceof IdempotencyKeyConflictError)
    throw new OperationError(error.code, error.message, error.status);
  if (error instanceof VaultGrantNarrowingError)
    throw new OperationError('invalid_request', error.message, error.status);
  if (error instanceof z.ZodError || error instanceof McpBindingValidationError)
    throw new OperationError(
      'invalid_request',
      'Invalid Server MCP declaration, binding or grant constraints.',
      400
    );
  if (error instanceof CatalogIntegrityError)
    throw new OperationError('recovery_required', 'Catalog authority requires inspection.', 409);
  throw new OperationError(
    'recovery_required',
    'Server MCP operation could not complete. Inspect current resources before another request.',
    409,
    { cause: error }
  );
}
