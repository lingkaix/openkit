import { randomUUID } from 'node:crypto';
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
import type {
  ConnectorAction,
  ConnectorSelection,
  ResourceCatalogOwner,
} from '@openkit/config-schema/action-declaration';
import { compareCodeUnits } from '@openkit/protocol';
import { z } from 'zod';
import { listServerAuditEvents, recordServerAuditEvent } from '../audit-events.js';
import {
  type AuthorityDataRoot,
  authorizeWorkspace,
  DeploymentAdminRequiredError,
  requireAdministratorOperation,
} from '../auth/operation-authorizer.js';
import {
  authorityActorFromActor,
  withWorkerWorkspaceMembership,
} from '../auth/workspace-membership-worker-read.js';
import {
  CatalogConflictError,
  CatalogForbiddenError,
  CatalogIntegrityError,
  CatalogNotFoundError,
  connectorCatalog,
  loadResourceCatalog,
  McpBindingValidationError,
  mcpEntries,
} from '../catalog/resource-catalog.js';
import {
  publishConnectorOffMain,
  publishServerMcpOffMain,
  readResourceCatalogOffMain,
  readServerCatalogOffMain,
  readWorkspaceCatalogOffMain,
  setSharedMcpDisabledOffMain,
} from '../catalog/supply-storage.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { commandInputHash, IdempotencyKeyConflictError } from '../runtime/idempotent-command.js';
import { isActiveWorkspaceGeneration } from '../storage/fs-layout.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  isCurrentServerMcpMaterial,
  isServerMcpGrant,
  isServerMcpReference,
} from '../vault/server-mcp-authority.js';
import { VaultGrantNarrowingError } from '../vault/vault-grants.js';
import { getVaultGrantOffMain, getVaultReferenceOffMain } from '../vault/vault-storage.js';
import type { VaultUnlockState } from '../vault/vault-unlock-state.js';
import { previewMcpDiscovery } from './mcp-discovery-preview.js';

type ServerConnectorTarget = NonNullable<
  OperationInput<'vault.server-mcp-grant-create'>['connectorTarget']
>;

const CONNECTOR_COMMAND_NAMES = [
  'administration.connector-stage',
  'administration.connector-disable',
  'administration.connector-remove',
  'administration.connector-select',
] as const;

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
  readonly closeServerMcpSessions?:
    | ((workspaceId?: string, serverId?: string) => Promise<void>)
    | undefined;
  readonly authorizeConnectorSelection?:
    | ((selection: ConnectorSelection, context: AdmittedOperationContext) => boolean)
    | undefined;
}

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
  const readServerCatalog = (context: AdmittedOperationContext) =>
    readServerCatalogOffMain(root(), context.caller, context.signal);

  async function canSelectServerConnector(selection: ConnectorSelection): Promise<boolean> {
    const vault = dependencies.vaultUnlockState?.backend();
    if (!vault || selection.owner.kind !== 'server') return false;
    const dataRoot = root();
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
      if (!reference || !isCurrentServerMcpMaterial(vault, reference)) return false;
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
    if (!isCurrentServerMcpMaterial(vault, value)) {
      throw new OperationError(
        'recovery_required',
        'Server MCP credential requires inspection.',
        409
      );
    }
    return { value, vault };
  };

  const runAuditedCommand = async <T>(
    input: { requestId?: string | undefined },
    context: AdmittedOperationContext,
    name: string,
    kind: 'catalog_mcp' | 'catalog_connector',
    execute: () => T | Promise<T>,
    responseId: (result: T) => string,
    workspaceId?: string
  ): Promise<T> => {
    const dataRoot = root();
    const authorityOwner = owner();
    const actor = publicOperationActor(context);
    const connector = CONNECTOR_COMMAND_NAMES.some((candidate) => candidate === name);
    const subject = connector ? 'Connector' : 'Server MCP';
    const requestId = input.requestId ?? randomUUID();

    const checkAuthority = () =>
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

    const scope = {
      actorId: actor.userId,
      ...(workspaceId ? { workspaceId } : { coreId: 'server' }),
    };
    const marker = `mcp-command:${commandInputHash({ name, scope, requestId })}`;

    try {
      await checkAuthority();
      if (input.requestId) {
        const audits = await listServerAuditEvents(dataRoot, CORE_CALLER);
        if (audits.some((event) => event.resource === marker)) {
          throw new OperationError(
            'recovery_required',
            `A prior ${subject} effect requires inspection. Do not repeat it.`,
            409
          );
        }
      }

      await recordServerAuditEvent(dataRoot, {
        actor: context.actorRef,
        authentication: context.authentication,
        workspaceId: workspaceId ?? null,
        requestId,
        action: name,
        resource: marker,
        outcome: 'unknown',
        summary: `${subject} command started; inspect the current resource if no receipt is available.`,
      });
      await context.recheckAdmission?.();
      await checkAuthority();

      const result = await execute();

      await recordServerAuditEvent(dataRoot, {
        actor: context.actorRef,
        authentication: context.authentication,
        workspaceId: workspaceId ?? null,
        requestId,
        action: name,
        resource: `${kind}:${responseId(result)}`,
        outcome: 'succeeded',
        summary: `${subject} command completed.`,
      });
      await checkAuthority();
      return result;
    } catch (error) {
      if (error instanceof DeploymentAdminRequiredError) {
        throw new OperationError('deployment_admin_required', error.message, 403, { cause: error });
      }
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
    runAuditedCommand(
      input,
      context,
      stage ? 'administration.server-mcp-stage-version' : 'administration.server-mcp-create',
      'catalog_mcp',
      async () => {
        const published = await publishServerMcpOffMain(root(), {
          caller: context.caller,
          signal: context.signal,
          mutation: stage
            ? {
                kind: 'stage',
                mcpId: input.mcpId!,
                ...(input.allowedTools !== undefined ? { allowedTools: input.allowedTools } : {}),
                declaration: input.declaration,
                displayName: input.displayName,
                expectedRevision: input.expectedRevision,
              }
            : {
                kind: 'create',
                ...(input.allowedTools !== undefined ? { allowedTools: input.allowedTools } : {}),
                declaration: input.declaration,
                displayName: input.displayName,
                expectedRevision: input.expectedRevision,
                ...(input.id !== undefined ? { id: input.id } : {}),
              },
        });
        if (published.kind !== 'entry') {
          throw new OperationError('not_found', 'Server MCP entry not found.', 404);
        }
        await dependencies.closeServerMcpSessions?.(undefined, published.entry.id);
        return {
          entry: published.entry,
          revision: published.revision,
          versionDigest: published.versionDigest,
        };
      },
      (result) => result.entry.id
    );

  type Target = OperationInput<'administration.connector-inspect'>;
  async function checkConnector(
    { catalogScope: catalogOwner }: Target,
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
    );
    return dataRoot;
  }

  async function inspect(input: Target, context: AdmittedOperationContext) {
    const dataRoot = await checkConnector(input, context, false);
    const catalog = await readResourceCatalogOffMain(
      dataRoot,
      input.catalogScope,
      context.caller,
      context.signal
    );
    const found = catalog.connectors?.entries.find((item) => item.id === input.entryId);
    if (!found) throw new OperationError('not_found', 'Connector not found.', 404);
    return {
      revision: catalog.revision,
      entry: found,
      versions: catalog.connectors!.versions.filter((v) => v.entryId === found.id),
    };
  }

  async function mutateConnector(
    name: (typeof CONNECTOR_COMMAND_NAMES)[number],
    input: OperationInput<(typeof CONNECTOR_COMMAND_NAMES)[number]>,
    context: AdmittedOperationContext
  ) {
    const { catalogScope: catalogOwner, entryId, expectedRevision } = input;
    const dataRoot = await checkConnector(input, context, true);
    const workspaceId = catalogOwner.kind === 'workspace' ? catalogOwner.workspaceId : undefined;

    const evaluateSelectionAuthorization = async (): Promise<boolean> => {
      if (!('connection' in input)) return false;
      const catalog = await readResourceCatalogOffMain(
        dataRoot,
        catalogOwner,
        context.caller,
        context.signal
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
    };

    return runAuditedCommand(
      input,
      context,
      name,
      'catalog_connector',
      async () => {
        await checkConnector(input, context, true);
        const authorized = 'connection' in input ? await evaluateSelectionAuthorization() : false;
        const result = await publishConnectorOffMain(dataRoot, {
          caller: context.caller,
          owner: catalogOwner,
          entryId,
          expectedRevision,
          signal: context.signal,
          action:
            'declaration' in input
              ? { kind: 'stage', declaration: input.declaration }
              : 'connection' in input
                ? {
                    kind: 'select',
                    connection: input.connection,
                    versionDigest: input.versionDigest,
                    authorized,
                  }
                : {
                    kind: name === 'administration.connector-disable' ? 'disable' : 'remove',
                  },
        });
        return { revision: result.revision };
      },
      () => entryId,
      workspaceId
    );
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
    'administration.server-mcp-list': async (_input, context) => {
      const catalog = await readServerCatalog(context);
      return {
        entries: mcpEntries(catalog),
        revision: catalog.revision,
      };
    },
    'administration.server-mcp-read': async (input, context) => {
      const catalog = await readServerCatalog(context);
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
      runAuditedCommand(
        input,
        context,
        'administration.server-mcp-select-version',
        'catalog_mcp',
        async () => {
          const result = await publishServerMcpOffMain(root(), {
            caller: context.caller,
            signal: context.signal,
            mutation: {
              kind: 'select-version',
              mcpId: input.mcpId,
              digest: input.digest,
              expectedRevision: input.expectedRevision,
            },
          });
          await dependencies.closeServerMcpSessions?.(undefined, input.mcpId);
          return { revision: result.revision };
        },
        () => input.mcpId
      ),
    'administration.server-mcp-update-binding': (input, context) =>
      runAuditedCommand(
        input,
        context,
        'administration.server-mcp-update-binding',
        'catalog_mcp',
        async () => {
          const catalog = await readServerCatalog(context);
          const selected = mcpEntries(catalog).find((item) => item.id === input.mcpId);
          if (selected?.availability !== 'available') {
            throw new CatalogNotFoundError('Server MCP entry not found.');
          }
          if (selected.inactive) throw new CatalogForbiddenError(selected.inactive.instruction);
          const previous = catalog.mcp.bindings.find((item) => item.entryId === input.mcpId);
          const credentials = input.credentialBindings ?? previous?.credentialBindings ?? [];
          for (const binding of credentials) {
            const authority = await readServerGrant(binding.vaultGrantId);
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
          const result = await publishServerMcpOffMain(root(), {
            caller: context.caller,
            signal: context.signal,
            mutation: {
              kind: 'update-binding',
              mcpId: input.mcpId,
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
            },
          });
          await dependencies.closeServerMcpSessions?.(undefined, input.mcpId);
          return { revision: result.revision };
        },
        () => input.mcpId
      ),
    'administration.server-mcp-remove': (input, context) =>
      runAuditedCommand(
        input,
        context,
        'administration.server-mcp-remove',
        'catalog_mcp',
        async () => {
          const result = await publishServerMcpOffMain(root(), {
            caller: context.caller,
            signal: context.signal,
            mutation: {
              kind: 'remove',
              mcpId: input.mcpId,
              expectedRevision: input.expectedRevision,
            },
          });
          await dependencies.closeServerMcpSessions?.(undefined, input.mcpId);
          return { revision: result.revision };
        },
        () => input.mcpId
      ),
    'catalog.shared-mcp-list': async (input, context) => {
      const [local, serverCatalog] = await Promise.all([
        readWorkspaceCatalogOffMain(root(), input.workspaceId, context.caller, context.signal),
        readServerCatalog(context),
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
      runAuditedCommand(
        input,
        context,
        'catalog.shared-mcp-set-disabled',
        'catalog_mcp',
        async () => {
          const result = await setSharedMcpDisabledOffMain(root(), {
            caller: context.caller,
            workspaceId: input.workspaceId,
            mcpId: input.mcpId,
            expectedRevision: input.expectedRevision,
            disabled: input.disabled,
            signal: context.signal,
          });
          await dependencies.closeServerMcpSessions?.(input.workspaceId, input.mcpId);
          return { revision: result.revision };
        },
        () => input.mcpId,
        input.workspaceId
      ),
  };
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
  if (includeCore) {
    for (const [id, definition] of Object.entries(OPERATION_DEFINITIONS)) {
      if (
        !isJsonOperationId(id) ||
        Object.hasOwn(ACTION_OPERATION_DEFINITIONS, id) ||
        !operationMcpEligible(definition) ||
        !definition.credentials.some((credential) => credential === 'user-bearer')
      ) {
        continue;
      }
      const entry = { origin: 'core' as const, id, definition };
      if (visible(entry)) yield entry;
    }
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

/** Never publish backend messages, which can contain material or credential-bearing endpoints. */
function fail(error: unknown): never {
  if (error instanceof OperationError) {
    if (error.code === 'catalog_not_found') {
      throw new OperationError('not_found', 'Server MCP entry not found.', 404, { cause: error });
    }
    if (error.code === 'catalog_forbidden') {
      throw new OperationError('forbidden', 'Server MCP operation denied.', 403, { cause: error });
    }
    throw error;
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
