import type {
  CONNECTOR_OPERATION_DEFINITIONS,
  OperationInput,
  SERVER_MCP_OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import {
  type ConnectorSelection,
  isGeneralConnectorConnection,
  isGeneralConnectorDeclaration,
} from '@openkit/config-schema/action-declaration';
import { z } from 'zod';
import { auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import {
  authorityActorFromActor,
  withWorkerWorkspaceMembership,
} from '../auth/workspace-membership-worker-read.js';
import {
  connectorGrants,
  readSupplyPolicy,
  requireConnectorReview,
} from '../catalog/connector-review.js';
import {
  CatalogConflictError,
  CatalogForbiddenError,
  CatalogIntegrityError,
  CatalogNotFoundError,
  catalogTargetKey,
  McpBindingValidationError,
  mcpEntries,
} from '../catalog/resource-catalog.js';
import {
  createServerMcpOffMain,
  disableOrRemoveConnectorOffMain,
  findConnectorSelectReplayOffMain,
  findServerMcpUpdateBindingReplayOffMain,
  readResourceCatalogOffMain,
  readServerCatalogOffMain,
  readWorkspaceCatalogOffMain,
  removeServerMcpOffMain,
  type SupplyCommandSender,
  selectConnectorOffMain,
  selectServerMcpVersionOffMain,
  setSharedMcpDisabledOffMain,
  stageConnectorOffMain,
  stageServerMcpVersionOffMain,
  updateServerMcpBindingOffMain,
} from '../catalog/supply-storage.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import {
  IdempotencyKeyConflictError,
  OperationError,
  WORKSPACE_ACCESS_DENIED,
} from '../operation-error.js';
import {
  type AuthorityDataRoot,
  authorizeWorkspace,
  DeploymentAdminRequiredError,
  requireAdministratorOperation,
} from '../policy/operation-authorizer.js';
import { isPersonActionGrantEligible } from '../runtime/team-tool-credentials.js';
import { checkWorkerConnectors } from '../runtime/worker-supply.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { isActiveWorkspaceGeneration } from '../storage/fs-layout.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  isActionMcpCapabilityId,
  isActiveServerMcpReference,
  isServerMcpGrant,
  isServerMcpReference,
  serverConnectorCapability,
} from '../vault/server-mcp-authority.js';
import { VaultGrantNarrowingError } from '../vault/vault-grants.js';
import { getVaultGrantOffMain, getVaultReferenceOffMain } from '../vault/vault-storage.js';
import type { VaultUnlockState } from '../vault/vault-unlock-state.js';
import { previewMcpDiscovery } from './mcp-discovery-preview.js';

type ServerMcpAdminOperationDefinitions = Omit<
  typeof SERVER_MCP_OPERATION_DEFINITIONS,
  | 'vault.server-mcp-reference-list'
  | 'vault.server-mcp-secret-create'
  | 'vault.server-mcp-secret-rotate'
  | 'vault.server-mcp-secret-revoke'
  | 'vault.server-mcp-grant-create'
  | 'vault.server-mcp-grant-list'
  | 'vault.server-mcp-grant-revoke'
  | 'vault.server-mcp-grant-narrow'
>;

/** Dependencies for off-Main Server MCP administration and connector catalog operations. */
export interface ServerMcpOperationDependencies {
  readonly dataRoot?: string | undefined;
  readonly coreDb?: AuthorityDataRoot | undefined;
  readonly vaultUnlockState?: VaultUnlockState | undefined;
  readonly runtimeConfig?: Pick<RuntimeConfigManager, 'current'>;
  readonly closeServerMcpSessions?:
    | ((workspaceId?: string, serverId?: string) => Promise<void>)
    | undefined;
  readonly authorizeConnectorSelection?:
    | ((selection: ConnectorSelection, context: AdmittedOperationContext) => boolean)
    | undefined;
}

/** Server-shared MCP administration and connector operations over off-Main Vault & Audit storage. */
export function createServerMcpOperationImplementations(
  dependencies: ServerMcpOperationDependencies
): FamilyImplementations<
  ServerMcpAdminOperationDefinitions & typeof CONNECTOR_OPERATION_DEFINITIONS
> {
  const root = (): string => {
    const dataRoot = dependencies.dataRoot ?? dependencies.coreDb?.dataRoot;
    if (!dataRoot) {
      throw new OperationError('storage_unavailable', 'Server MCP storage is unavailable.', 503);
    }
    return dataRoot;
  };
  const owner = (): AuthorityDataRoot => ({ dataRoot: root() });
  const readServerCatalog = (
    context: AdmittedOperationContext,
    options?: Parameters<typeof readServerCatalogOffMain>[3]
  ) => readServerCatalogOffMain(root(), context.caller, context.signal, options);

  async function canSelectServerConnector(selection: ConnectorSelection): Promise<boolean> {
    if (selection.owner.kind !== 'server') return false;
    const dataRoot = root();
    if (
      isGeneralConnectorDeclaration(selection.version.declaration) &&
      isGeneralConnectorConnection(selection.connection)
    ) {
      const grants = await connectorGrants(
        dataRoot,
        dependencies.vaultUnlockState,
        selection.entryId,
        selection.version.digest,
        selection.version.declaration,
        selection.connection
      );
      return grants.every((grant) => grant.usable);
    }
    if (
      isGeneralConnectorDeclaration(selection.version.declaration) ||
      isGeneralConnectorConnection(selection.connection)
    ) {
      return false;
    }
    const vault = dependencies.vaultUnlockState?.backend();
    if (!vault) return false;
    const { grants, ...connection } = selection.connection;
    const references = new Set<string>();
    for (const slot of ['appKey', 'secretKey'] as const) {
      const grant = await getVaultGrantOffMain(dataRoot, { ownerScope: 'server' }, grants[slot]);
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
      ) {
        return false;
      }
      if (grant.expiresAt !== null) {
        const expiry = Date.parse(grant.expiresAt);
        if (
          !Number.isFinite(expiry) ||
          expiry <= Date.now() ||
          new Date(expiry).toISOString() !== grant.expiresAt
        ) {
          return false;
        }
      }
      const reference = await getVaultReferenceOffMain(
        dataRoot,
        { ownerScope: 'server' },
        grant.vaultReferenceId
      );
      if (!reference || !isActiveServerMcpReference(vault, reference)) return false;
      references.add(reference.referenceId);
    }
    return references.size === 2;
  }

  const readServerReference = async (id: string) => {
    const value = await getVaultReferenceOffMain(root(), { ownerScope: 'server' }, id);
    if (!isServerMcpReference(value)) {
      throw new OperationError('vault_reference_not_found', 'Server MCP reference not found.', 404);
    }
    return value;
  };

  const readServerGrant = async (id: string) => {
    const value = await getVaultGrantOffMain(root(), { ownerScope: 'server' }, id);
    if (!isServerMcpGrant(value)) {
      throw new OperationError('vault_grant_not_found', 'Server MCP grant not found.', 404);
    }
    await readServerReference(value.vaultReferenceId);
    return {
      ...value,
      ownerScope: 'server' as const,
      workspaceId: null,
      userId: null,
      lifetime: 'server' as const,
    };
  };

  const backend = () => {
    const value = dependencies.vaultUnlockState?.backend();
    if (!value || value.health().state !== 'available') {
      throw new OperationError(
        'vault_backend_not_available',
        'Vault backend is not available.',
        423
      );
    }
    return value;
  };

  const currentBackendReference = async (id: string) => {
    const value = await readServerReference(id);
    const vault = backend();
    if (!isActiveServerMcpReference(vault, value)) {
      throw new OperationError(
        'recovery_required',
        'Server MCP credential requires inspection.',
        409
      );
    }
    return { value, vault };
  };

  const commandSender = (context: AdmittedOperationContext): SupplyCommandSender => {
    const actor = publicOperationActor(context);
    const authentication = context.authentication ?? auditAuthenticationFromActor(actor);
    return {
      actor: context.actorRef,
      ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
      ...(authentication ? { authentication } : {}),
    };
  };

  const makeAuthorityCheck = (
    context: AdmittedOperationContext,
    options: { readonly connector: boolean; readonly workspaceId?: string | undefined }
  ) => {
    const authorityOwner = owner();
    const actor = publicOperationActor(context);
    const { connector, workspaceId } = options;
    return () =>
      withWorkerWorkspaceMembership(
        authorityOwner,
        workspaceId
          ? {
              mode: 'workspace',
              workspaceId,
              memberUserIds: [actor.userId],
              actor: authorityActorFromActor(actor),
            }
          : {
              mode: 'none',
              memberUserIds: [actor.userId],
              actor: authorityActorFromActor(actor),
            },
        () => {
          if (connector || !workspaceId) {
            requireAdministratorOperation(authorityOwner, actor, 'api.call', undefined, 'mcp');
          }
          if (
            workspaceId &&
            !authorizeWorkspace(authorityOwner, actor, workspaceId, {
              mutating: true,
              policyOperation: 'workspace.configure',
            })
          ) {
            throw new OperationError(
              WORKSPACE_ACCESS_DENIED.code,
              WORKSPACE_ACCESS_DENIED.message,
              WORKSPACE_ACCESS_DENIED.status
            );
          }
        }
      );
  };

  const runSupplyCommand = async <T>(
    context: AdmittedOperationContext,
    options: {
      readonly connector: boolean;
      readonly workspaceId?: string | undefined;
      readonly afterMutation?: ((result: T) => Promise<void>) | undefined;
    },
    execute: (
      onAfterAdmit: () => Promise<void>
    ) => Promise<{ readonly replayed: boolean; readonly value: T }>
  ): Promise<T> => {
    const checkAuthority = makeAuthorityCheck(context, options);
    const onAfterAdmit = async () => {
      await context.recheckAdmission?.();
      await checkAuthority();
    };
    try {
      await checkAuthority();
      const { replayed, value } = await execute(onAfterAdmit);
      await checkAuthority();
      if (!replayed) {
        await options.afterMutation?.(value);
      }
      return value;
    } catch (error) {
      fail(error);
    }
  };

  type Target = OperationInput<'administration.connector-inspect'>;
  async function checkConnector(
    { catalogScope: catalogOwner }: Pick<Target, 'catalogScope'>,
    context: AdmittedOperationContext,
    mutating: boolean
  ): Promise<string> {
    const dataRoot = root();
    const authorityOwner = owner();
    const actor = publicOperationActor(context);
    const workspaceId = catalogOwner.kind === 'workspace' ? catalogOwner.workspaceId : null;
    await withWorkerWorkspaceMembership(
      authorityOwner,
      workspaceId
        ? {
            mode: 'workspace',
            workspaceId,
            memberUserIds: [actor.userId],
            actor: authorityActorFromActor(actor),
          }
        : {
            mode: 'none',
            memberUserIds: [actor.userId],
            actor: authorityActorFromActor(actor),
          },
      async () => {
        requireAdministratorOperation(authorityOwner, actor, 'api.call', undefined, 'mcp');
        if (workspaceId) {
          let hasActiveTarget = false;
          try {
            await workspaceTarget(dataRoot, workspaceId, {
              access: mutating ? 'write' : 'read',
            });
            hasActiveTarget = true;
          } catch {
            hasActiveTarget = false;
          }
          if (
            !hasActiveTarget ||
            !isActiveWorkspaceGeneration(dataRoot, workspaceId) ||
            !authorizeWorkspace(authorityOwner, actor, workspaceId, {
              mutating,
              policyOperation: mutating ? 'workspace.configure' : 'workspace.read',
            })
          ) {
            throw new OperationError('not_found', 'Connector Workspace is unavailable.', 404);
          }
        }
      }
    ).catch(fail);
    return dataRoot;
  }

  async function inspect(input: Target, context: AdmittedOperationContext) {
    const dataRoot = await checkConnector(input, context, false);
    const catalog = await readResourceCatalogOffMain(
      dataRoot,
      input.catalogScope,
      context.caller,
      context.signal,
      {
        confirmedTargetKeys: [
          catalogTargetKey({ targetKind: 'connector', targetId: input.entryId }),
        ],
      }
    );
    const found = catalog.connectors?.entries.find((item) => item.id === input.entryId);
    if (!found) throw new OperationError('not_found', 'Connector not found.', 404);
    return {
      revision: catalog.revision,
      entry: found,
      versions: catalog.connectors!.versions.filter((v) => v.entryId === found.id),
    };
  }

  async function evaluateConnectorSelectionAuthorization(
    dataRoot: string,
    input: OperationInput<'administration.connector-select'>,
    context: AdmittedOperationContext
  ): Promise<boolean> {
    const { catalogScope: catalogOwner, entryId } = input;
    const catalog = await readResourceCatalogOffMain(
      dataRoot,
      catalogOwner,
      context.caller,
      context.signal,
      { confirmedTargetKeys: [catalogTargetKey({ targetKind: 'connector', targetId: entryId })] }
    );
    const version = catalog.connectors?.versions.find(
      (v) => v.entryId === entryId && v.digest === input.versionDigest
    );
    if (!version) return false;
    const candidateSelection: ConnectorSelection = {
      owner: catalogOwner,
      entryId,
      version,
      connection: input.connection,
    };
    const custom = dependencies.authorizeConnectorSelection;
    if (catalogOwner.kind === 'workspace') {
      return custom?.(candidateSelection, context) === true;
    }
    return (
      (!custom || custom(candidateSelection, context) === true) &&
      (await canSelectServerConnector(candidateSelection))
    );
  }

  return {
    'administration.connector-list': async (_input, context) => {
      await checkConnector({ catalogScope: { kind: 'server' } }, context, false);
      const catalog = await readServerCatalog(context, { confirmedTargetKinds: ['connector'] });
      return {
        revision: catalog.revision,
        entries: (catalog.connectors?.entries ?? []).filter((entry) => !entry.removed),
      };
    },
    'administration.connector-worker-check': async ({ workspaceId, agentId }, context) => {
      const target = { catalogScope: { kind: 'workspace' as const, workspaceId } };
      const dataRoot = await checkConnector(target, context, false);
      const active = () => {
        const agents = dependencies.runtimeConfig
          ?.current()
          .agentManifests.filter((agent) => agent.id === agentId);
        if (!agents || agents.length !== 1 || !agents[0])
          throw new OperationError('not_found', 'Agent setup is unavailable.', 404);
        return agents[0];
      };
      const agent = active();
      const checked = await checkWorkerConnectors(
        dataRoot,
        workspaceId,
        agent.connectors ?? [],
        dependencies.vaultUnlockState,
        context.signal
      );
      await checkConnector(target, context, false);
      if (active() !== agent)
        throw new OperationError(
          'configuration_changed',
          'Agent setup changed. Check it again.',
          409
        );
      return {
        workspaceId,
        agentId,
        selections: checked.map(({ entryId, pin }) => ({ entryId, usable: pin !== null })),
      };
    },
    'administration.connector-inspect': inspect,
    'administration.connector-stage': async (input, context) => {
      const dataRoot = await checkConnector(input, context, true);
      const workspaceId =
        input.catalogScope.kind === 'workspace' ? input.catalogScope.workspaceId : undefined;
      return runSupplyCommand(context, { connector: true, workspaceId }, (onAfterAdmit) =>
        stageConnectorOffMain(dataRoot, {
          caller: context.caller,
          sender: commandSender(context),
          command: input,
          onAfterAdmit: async () => {
            await onAfterAdmit();
            await requireConnectorReview(dataRoot, context, input);
            await checkConnector(input, context, true);
          },
          signal: context.signal,
        })
      );
    },
    'administration.connector-disable': async (input, context) => {
      const dataRoot = await checkConnector(input, context, true);
      const workspaceId =
        input.catalogScope.kind === 'workspace' ? input.catalogScope.workspaceId : undefined;
      return runSupplyCommand(context, { connector: true, workspaceId }, (onAfterAdmit) =>
        disableOrRemoveConnectorOffMain(dataRoot, {
          kind: 'disable',
          caller: context.caller,
          sender: commandSender(context),
          command: input,
          onAfterAdmit: async () => {
            await onAfterAdmit();
            await checkConnector(input, context, true);
          },
          signal: context.signal,
        })
      );
    },
    'administration.connector-remove': async (input, context) => {
      const dataRoot = await checkConnector(input, context, true);
      const workspaceId =
        input.catalogScope.kind === 'workspace' ? input.catalogScope.workspaceId : undefined;
      return runSupplyCommand(context, { connector: true, workspaceId }, (onAfterAdmit) =>
        disableOrRemoveConnectorOffMain(dataRoot, {
          kind: 'remove',
          caller: context.caller,
          sender: commandSender(context),
          command: input,
          onAfterAdmit: async () => {
            await onAfterAdmit();
            await checkConnector(input, context, true);
          },
          signal: context.signal,
        })
      );
    },
    'administration.connector-select': async (input, context) => {
      const dataRoot = await checkConnector(input, context, true);
      const workspaceId =
        input.catalogScope.kind === 'workspace' ? input.catalogScope.workspaceId : undefined;
      const sender = commandSender(context);
      return runSupplyCommand(context, { connector: true, workspaceId }, async (onAfterAdmit) => {
        const replay = await findConnectorSelectReplayOffMain(dataRoot, {
          caller: context.caller,
          sender,
          command: input,
          signal: context.signal,
        });
        if (replay !== null) {
          return { replayed: true, value: replay.value };
        }
        const authorized = await evaluateConnectorSelectionAuthorization(dataRoot, input, context);
        return selectConnectorOffMain(dataRoot, {
          reviewPolicy: readSupplyPolicy,
          caller: context.caller,
          sender,
          command: input,
          authorized,
          onAfterAdmit: async () => {
            await onAfterAdmit();
            if (
              isGeneralConnectorConnection(input.connection) &&
              !(await evaluateConnectorSelectionAuthorization(dataRoot, input, context))
            )
              throw new OperationError('forbidden', 'Connector grant is no longer current.', 403);
            await requireConnectorReview(dataRoot, context, input);
            await checkConnector(input, context, true);
          },
          signal: context.signal,
        });
      });
    },

    'administration.mcp-discovery-preview': (input, context) =>
      previewMcpDiscovery(dependencies, input, context),
    'administration.server-mcp-list': async (_input, context) => {
      const catalog = await readServerCatalog(context, { confirmedTargetKinds: ['mcp'] });
      return {
        entries: mcpEntries(catalog),
        revision: catalog.revision,
      };
    },
    'administration.server-mcp-read': async (input, context) => {
      const catalog = await readServerCatalog(context, {
        confirmedTargetKeys: [catalogTargetKey({ targetKind: 'mcp', targetId: input.mcpId })],
      });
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
    'administration.server-mcp-create': (input, context) =>
      runSupplyCommand(
        context,
        {
          connector: false,
          afterMutation: async (result) => {
            await dependencies.closeServerMcpSessions?.(undefined, result.entry.id);
          },
        },
        (onAfterAdmit) =>
          createServerMcpOffMain(root(), {
            caller: context.caller,
            sender: commandSender(context),
            command: input,
            onAfterAdmit,
            signal: context.signal,
          })
      ),
    'administration.server-mcp-stage-version': (input, context) =>
      runSupplyCommand(
        context,
        {
          connector: false,
          afterMutation: async (result) => {
            await dependencies.closeServerMcpSessions?.(undefined, result.entry.id);
          },
        },
        (onAfterAdmit) =>
          stageServerMcpVersionOffMain(root(), {
            caller: context.caller,
            sender: commandSender(context),
            command: input,
            onAfterAdmit,
            signal: context.signal,
          })
      ),
    'administration.server-mcp-select-version': (input, context) =>
      runSupplyCommand(
        context,
        {
          connector: false,
          afterMutation: async () => {
            await dependencies.closeServerMcpSessions?.(undefined, input.mcpId);
          },
        },
        (onAfterAdmit) =>
          selectServerMcpVersionOffMain(root(), {
            reviewPolicy: readSupplyPolicy,
            caller: context.caller,
            sender: commandSender(context),
            command: input,
            onAfterAdmit,
            signal: context.signal,
          })
      ),
    'administration.server-mcp-update-binding': (input, context) =>
      runSupplyCommand(
        context,
        {
          connector: false,
          afterMutation: async () => {
            await dependencies.closeServerMcpSessions?.(undefined, input.mcpId);
          },
        },
        async (onAfterAdmit) => {
          const dataRoot = root();
          const sender = commandSender(context);
          const replay = await findServerMcpUpdateBindingReplayOffMain(dataRoot, {
            caller: context.caller,
            sender,
            command: input,
            signal: context.signal,
          });
          if (replay !== null) {
            return { replayed: true, value: replay.value };
          }
          const catalog = await readServerCatalog(context, {
            confirmedTargetKeys: [catalogTargetKey({ targetKind: 'mcp', targetId: input.mcpId })],
          });
          const selected = mcpEntries(catalog).find((item) => item.id === input.mcpId);
          if (selected?.availability !== 'available') {
            throw new CatalogNotFoundError('Server MCP entry not found.');
          }
          const previous = catalog.mcp.bindings.find((item) => item.entryId === input.mcpId);
          const entry = catalog.mcp.entries.find((item) => item.id === input.mcpId);
          const version = catalog.mcp.versions.find(
            (item) => item.entryId === input.mcpId && item.digest === entry?.currentVersionDigest
          );
          const credentials = input.credentialBindings ?? previous?.credentialBindings ?? [];
          for (const binding of credentials) {
            const authority = await readServerGrant(binding.vaultGrantId);
            if (isActionMcpCapabilityId(authority.targetCapabilityId)) {
              throw new OperationError(
                'invalid_request',
                'A person Action MCP grant cannot be used in Worker credentialBindings.',
                400
              );
            }
            await currentBackendReference(authority.vaultReferenceId);
            if (
              authority.status !== 'active' ||
              (authority.expiresAt && Date.parse(authority.expiresAt) <= Date.now())
            ) {
              throw new OperationError(
                'vault_grant_not_active',
                'Server MCP grant is not active.',
                409
              );
            }
          }
          const effectivePersonActions =
            input.personActions === null
              ? undefined
              : input.personActions === undefined
                ? previous?.personActions
                : input.personActions;
          if (effectivePersonActions && effectivePersonActions.credentialBindings.length > 0) {
            if (!version || version.declaration.kind !== 'http') {
              throw new OperationError(
                'invalid_request',
                'Person Actions require an active HTTP MCP server declaration.',
                400
              );
            }
            backend();
            for (const binding of effectivePersonActions.credentialBindings) {
              const authority = await readServerGrant(binding.vaultGrantId);
              const { value: reference } = await currentBackendReference(
                authority.vaultReferenceId
              );
              if (
                !isPersonActionGrantEligible(
                  {
                    scope: { kind: 'server' },
                    serverId: input.mcpId,
                    endpoint: version.declaration.endpoint,
                    slot: binding.slot,
                  },
                  authority,
                  reference
                )
              ) {
                throw new OperationError(
                  'invalid_request',
                  `Person Action credential binding for slot ${binding.slot} requires an active exact action-mcp grant for this endpoint.`,
                  400
                );
              }
            }
          }
          return updateServerMcpBindingOffMain(dataRoot, {
            reviewPolicy: readSupplyPolicy,
            caller: context.caller,
            sender,
            command: input,
            onAfterAdmit,
            signal: context.signal,
          });
        }
      ),
    'administration.server-mcp-remove': (input, context) =>
      runSupplyCommand(
        context,
        {
          connector: false,
          afterMutation: async () => {
            await dependencies.closeServerMcpSessions?.(undefined, input.mcpId);
          },
        },
        (onAfterAdmit) =>
          removeServerMcpOffMain(root(), {
            caller: context.caller,
            sender: commandSender(context),
            command: input,
            onAfterAdmit,
            signal: context.signal,
          })
      ),
    'catalog.shared-mcp-list': async (input, context) => {
      const [local, serverCatalog] = await Promise.all([
        readWorkspaceCatalogOffMain(root(), input.workspaceId, context.caller, context.signal, {
          confirmedTargetKinds: ['mcp', 'shared-mcp-disable'],
        }),
        readServerCatalog(context, { confirmedTargetKinds: ['mcp'] }),
      ]);
      return {
        revision: local.revision,
        items: mcpEntries(serverCatalog).map((item) => ({
          ...item,
          disabled: local.mcp.disabledServerIds.includes(item.id),
          shadowed: local.mcp.entries.some((candidate) => candidate.id === item.id),
        })),
      };
    },
    'catalog.shared-mcp-set-disabled': (input, context) =>
      runSupplyCommand(
        context,
        {
          connector: false,
          workspaceId: input.workspaceId,
          afterMutation: async () => {
            await dependencies.closeServerMcpSessions?.(input.workspaceId, input.mcpId);
          },
        },
        (onAfterAdmit) =>
          setSharedMcpDisabledOffMain(root(), {
            reviewPolicy: readSupplyPolicy,
            caller: context.caller,
            sender: commandSender(context),
            command: input,
            onAfterAdmit,
            signal: context.signal,
          })
      ),
  };
}

/** Never publish backend messages, which can contain material or credential-bearing endpoints. */
function fail(error: unknown): never {
  if (error instanceof DeploymentAdminRequiredError) {
    throw new OperationError('deployment_admin_required', error.message, 403, { cause: error });
  }
  if (error instanceof OperationError) {
    if (error.code === 'catalog_not_found') {
      throw new OperationError('not_found', 'Server MCP entry not found.', 404, { cause: error });
    }
    if (error.code === 'catalog_forbidden') {
      throw new OperationError('forbidden', 'Server MCP operation denied.', 403, { cause: error });
    }
    throw error;
  }
  if (error instanceof ControlStoreWorkerError && error.code === 'commit-unknown') {
    throw new OperationError(
      'recovery_required',
      'Server MCP operation completion evidence is unavailable. Inspect current resources before another request.',
      409,
      { cause: error }
    );
  }
  if (error instanceof CatalogConflictError) {
    throw new OperationError('conflict', 'Catalog revision conflict.', 409, { cause: error });
  }
  if (error instanceof CatalogNotFoundError) {
    throw new OperationError('not_found', 'Server MCP entry not found.', 404, { cause: error });
  }
  if (error instanceof CatalogForbiddenError) {
    throw new OperationError('forbidden', 'Server MCP operation denied.', 403, { cause: error });
  }
  if (error instanceof IdempotencyKeyConflictError) {
    throw new OperationError(error.code, error.message, error.status, { cause: error });
  }
  if (error instanceof VaultGrantNarrowingError) {
    throw new OperationError('invalid_request', error.message, error.status, { cause: error });
  }
  if (error instanceof z.ZodError || error instanceof McpBindingValidationError) {
    throw new OperationError(
      'invalid_request',
      'Invalid Server MCP declaration, binding or grant constraints.',
      400,
      { cause: error }
    );
  }
  if (error instanceof CatalogIntegrityError) {
    throw new OperationError('recovery_required', 'Catalog authority requires inspection.', 409, {
      cause: error,
    });
  }
  throw new OperationError(
    'recovery_required',
    'Server MCP operation could not complete. Inspect current resources before another request.',
    409,
    { cause: error }
  );
}
