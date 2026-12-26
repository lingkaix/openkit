import type {
  AgentEnvironmentPackage,
  McpPersonActions,
  ResolvedWorkspaceMcpServer,
} from '@openkit/config-schema';
import type {
  ConnectorAction,
  ResourceCatalogOwner,
} from '@openkit/config-schema/action-declaration';
import { type ActorRef, type AuditEvent, responsibleUserIdForActor } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { WorkerMcpGatewayCredentials } from '../capability/worker-mcp-gateway.js';
import { OperationError } from '../operation-error.js';
import { allowsGrantUse } from '../vault/grant-use.js';
import {
  actionMcpCapability,
  isActionMcpCapabilityId,
  isActiveServerMcpReference,
  isServerMcpGrant,
  serverConnectorCapability,
} from '../vault/server-mcp-authority.js';
import { vaultSecretMaterialToString } from '../vault/vault-backend.js';
import type { VaultGrantRecord } from '../vault/vault-grants.js';
import type { VaultReferenceRecord } from '../vault/vault-references.js';
import {
  createVaultInjectionPlanOffMain,
  createVaultInjectionReceiptOffMain,
  getVaultGrantOffMain,
  getVaultReferenceOffMain,
  hasOpenStopRequestForLaunchOffMain,
} from '../vault/vault-storage.js';
import type { VaultUnlockState } from '../vault/vault-unlock-state.js';
import { createVaultUseAuditedBackend } from '../vault/vault-use-audited-backend.js';
import { isTargetIssuedEffectAuthority } from '../workspace/workspace-import-authority.js';

/** What Core does at a tool server. A grant can name one of them. */
export type ToolServerOperation = 'mcp.list-tools' | 'mcp.call-tool';

/** Who uses the credentials of one tool server, and for which recorded call. */
export interface ToolCredentialUse {
  readonly server: ResolvedWorkspaceMcpServer;
  readonly environment: AgentEnvironmentPackage;
  readonly operation: ToolServerOperation;
  readonly callId: string;
  /** The person who approved the call, or the actor of the Turn. */
  readonly actor: ActorRef;
}

/** One person-Action caller opening credentials for an HTTP MCP server without fabricating a Worker. */
export interface PersonActionCredentialUse {
  readonly scope: ResourceCatalogOwner;
  readonly workspaceId: string;
  readonly serverId: string;
  readonly endpoint: string;
  readonly credentialBindings: McpPersonActions['credentialBindings'];
  readonly operation: 'action.read' | 'action.call';
  readonly callId: string;
  readonly actor: ActorRef;
  readonly delegatedBy?: AuditEvent['delegatedBy'];
}

/** The opened credentials of one tool server. They stay in Core and in its connection to the server. */
export interface ToolCredentials {
  readonly material?: WorkerMcpGatewayCredentials;
  readonly grantIds: readonly string[];
  readonly credentialVersions: readonly {
    readonly grantId: string;
    readonly secretVersion: number;
  }[];
  /** Fails when a grant or its credential changed since it was opened. */
  readonly check: () => Promise<void>;
  /** Records that the server received them. */
  readonly delivered: () => Promise<void>;
}

/** Exact-equality check for one person-Action MCP grant against its current scope, server, endpoint, and slot. */
export function isPersonActionGrantEligible(
  use: {
    readonly scope: ResourceCatalogOwner;
    readonly serverId: string;
    readonly endpoint: string;
    readonly slot: string;
    readonly nowMs?: number | undefined;
  },
  grant: VaultGrantRecord,
  reference: VaultReferenceRecord,
  backendKind?: string
): boolean {
  const isShared = use.scope.kind === 'server';
  const expectedCapability = actionMcpCapability({
    scope: use.scope,
    serverId: use.serverId,
    endpoint: use.endpoint,
    slot: use.slot,
  });
  const nowMs = use.nowMs ?? Date.now();
  if (grant.expiresAt !== null) {
    const expiry = Date.parse(grant.expiresAt);
    if (
      !Number.isFinite(expiry) ||
      expiry <= nowMs ||
      new Date(expiry).toISOString() !== grant.expiresAt
    ) {
      return false;
    }
  }
  if (backendKind !== undefined && reference.backendKind !== backendKind) return false;
  if (
    grant.issuance !== 'target' ||
    !isTargetIssuedEffectAuthority(grant.grantId) ||
    (grant.approvalId !== null &&
      (!isTargetIssuedEffectAuthority(grant.approvalId) || grant.policyDecisionId === null)) ||
    grant.status !== 'active' ||
    reference.status !== 'active' ||
    grant.targetAgentId !== null ||
    grant.targetLaunchId !== null ||
    grant.targetCapabilityId !== expectedCapability ||
    !grant.allowedInjectionPaths.includes('gateway-only')
  ) {
    return false;
  }
  if (isShared) {
    return (
      isServerMcpGrant(grant) &&
      reference.ownerScope === 'server' &&
      reference.workspaceId === null &&
      reference.userId === null &&
      reference.secretKind === 'mcp-credential'
    );
  }
  return (
    grant.ownerScope === 'workspace' &&
    grant.workspaceId === use.scope.workspaceId &&
    reference.ownerScope === 'workspace' &&
    reference.workspaceId === use.scope.workspaceId
  );
}

/** Checks current eligibility of every person-Action credential binding without reading secret bytes. */
export async function arePersonActionGrantsCurrent(
  dataRoot: string,
  vault: VaultUnlockState,
  input: {
    readonly scope: ResourceCatalogOwner;
    readonly serverId: string;
    readonly endpoint: string;
    readonly credentialBindings: McpPersonActions['credentialBindings'];
  }
): Promise<boolean> {
  if (input.credentialBindings.length === 0) return true;
  const backend = vault.backend();
  if (backend.health().state !== 'available') return false;
  const owner =
    input.scope.kind === 'server'
      ? ({ ownerScope: 'server' } as const)
      : ({ ownerScope: 'workspace', workspaceId: input.scope.workspaceId } as const);
  for (const binding of input.credentialBindings) {
    const grant = await getVaultGrantOffMain(dataRoot, owner, binding.vaultGrantId);
    const reference =
      grant && (await getVaultReferenceOffMain(dataRoot, owner, grant.vaultReferenceId));
    if (
      !grant ||
      !reference ||
      !isPersonActionGrantEligible(
        {
          scope: input.scope,
          serverId: input.serverId,
          endpoint: input.endpoint,
          slot: binding.slot,
        },
        grant,
        reference,
        backend.kind
      ) ||
      (input.scope.kind === 'server' && !isActiveServerMcpReference(backend, reference))
    ) {
      return false;
    }
  }
  return true;
}

/** One Server-scoped HTTP Connector read opening its bound Vault credentials without a Worker. */
export interface ConnectorActionCredentialUse {
  readonly workspaceId: string;
  readonly pin: ConnectorAction;
  readonly callId: string;
  readonly actor: ActorRef;
  readonly delegatedBy?: AuditEvent['delegatedBy'];
}

/** Opened credentials for one Server-scoped HTTP Connector read. */
export interface ConnectorActionCredentials {
  readonly appKey: string;
  readonly secretKey: string;
  /** Records that the upstream Connector received them. */
  readonly delivered: () => Promise<void>;
}

/** Opened planned Vault grant values shared across Worker MCP, person MCP, and Connector callers. */
interface OpenedPlannedVaultGrants {
  readonly values: Readonly<Record<string, string>>;
  readonly grantIds: readonly string[];
  readonly credentialVersions: readonly {
    readonly grantId: string;
    readonly secretVersion: number;
  }[];
  readonly check: () => Promise<void>;
  readonly delivered: () => Promise<void>;
}

/**
 * Single Vault plan/use/receipt opener shared by Workers, person MCP Actions, and Connector reads.
 * Keeps injection-plan and injection-receipt lifecycle in one owner.
 */
async function openPlannedVaultGrants(
  dataRoot: string,
  input: {
    readonly slots: readonly {
      readonly slot: string;
      readonly grantId: string;
      readonly capabilityId: (grant: VaultGrantRecord) => string;
      readonly recordIdParts: (grant: VaultGrantRecord) => readonly string[];
      readonly recordPrefix: 'mcp' | 'conn';
      readonly backendCapabilityRequirement: string;
      readonly receiptSummary: string;
    }[];
    readonly isShared: boolean;
    readonly workspaceId: string;
    readonly callId: string;
    readonly actor: ActorRef;
    readonly delegatedBy?: AuditEvent['delegatedBy'];
    readonly packageSnapshotId: string | null;
    readonly launchId: string | null;
    readonly requireDistinctReferences?: boolean | undefined;
    readonly requireCurrent: (
      slot: string,
      grantId: string
    ) => Promise<{
      readonly grant: VaultGrantRecord;
      readonly reference: VaultReferenceRecord;
      readonly backend: ReturnType<VaultUnlockState['backend']>;
    }>;
    readonly logEvent: string;
    readonly refusalCode: string;
    readonly refusalStatus: 403 | 404;
    readonly refusalMessage: string;
  }
): Promise<OpenedPlannedVaultGrants> {
  if (input.slots.length === 0) {
    return {
      values: {},
      grantIds: [],
      credentialVersions: [],
      check: async () => {},
      delivered: async () => {},
    };
  }
  const owner = input.isShared
    ? ({ ownerScope: 'server' } as const)
    : ({ ownerScope: 'workspace', workspaceId: input.workspaceId } as const);
  const values: Record<string, string> = {};
  const opened: {
    readonly slot: string;
    readonly grant: VaultGrantRecord;
    readonly version: number;
    readonly planId: string;
    readonly receiptId: string;
    readonly summary: string;
  }[] = [];
  const seenReferences = new Set<string>();
  try {
    if (input.isShared && !responsibleUserIdForActor(input.actor)) {
      throw new Error('Nobody is responsible for this use of a shared credential.');
    }
    if (
      input.launchId !== null &&
      (await hasOpenStopRequestForLaunchOffMain(dataRoot, {
        workspaceId: input.workspaceId,
        launchId: input.launchId,
      }))
    ) {
      throw new Error('This Worker was asked to stop and can no longer use credentials.');
    }
    for (const entry of input.slots) {
      const { grant, reference, backend } = await input.requireCurrent(entry.slot, entry.grantId);
      if (input.requireDistinctReferences) {
        if (seenReferences.has(reference.referenceId)) {
          throw new Error('Connector credential slots must use distinct Vault references.');
        }
        seenReferences.add(reference.referenceId);
      }
      const recordId = (kind: 'plan' | 'receipt') =>
        `${kind}_${entry.recordPrefix}_${sha256CanonicalJson(entry.recordIdParts(grant)).slice('sha256:'.length, 31)}`;
      const planId = recordId('plan');
      await createVaultInjectionPlanOffMain(dataRoot, {
        planId,
        grantId: grant.grantId,
        capabilityId: entry.capabilityId(grant),
        ...(input.packageSnapshotId === null ? {} : { packageSnapshotId: input.packageSnapshotId }),
        injectionVisibility: 'gateway-only',
        expirationBehavior: grant.expiresAt ? `expires-at:${grant.expiresAt}` : 'grant-lifetime',
        revocationBehavior: 'close-gateway-session',
        redactionRule: 'exact-resolved-material',
        backendCapabilityRequirement: entry.backendCapabilityRequirement,
      });
      const value = vaultSecretMaterialToString(
        await createVaultUseAuditedBackend({
          backend,
          db: input.isShared
            ? { dataRoot }
            : { dataRoot, scope: 'workspace', workspaceId: input.workspaceId },
          ownerScope: owner.ownerScope,
          ...(input.isShared
            ? { consumerWorkspaceId: input.workspaceId }
            : { workspaceId: input.workspaceId }),
          actor: input.actor,
          ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
          resolvingPath: 'grant',
          grantId: grant.grantId,
          planId,
          ...(input.launchId === null ? {} : { launchId: input.launchId }),
          capabilityCallId: input.callId,
        }).resolve({
          referenceId: reference.referenceId,
          version: reference.currentVersion,
          reference,
        })
      );
      values[entry.slot] = value;
      opened.push({
        slot: entry.slot,
        grant,
        version: reference.currentVersion,
        planId,
        receiptId: recordId('receipt'),
        summary: entry.receiptSummary,
      });
    }
  } catch (error) {
    logRedactedErrorCause(input.logEvent, error, {});
    throw new OperationError(input.refusalCode, input.refusalMessage, input.refusalStatus, {
      cause: error,
    });
  }

  return {
    values,
    grantIds: opened.map(({ grant }) => grant.grantId),
    credentialVersions: opened.map(({ grant, version }) => ({
      grantId: grant.grantId,
      secretVersion: version,
    })),
    check: async () => {
      try {
        if (
          input.launchId !== null &&
          (await hasOpenStopRequestForLaunchOffMain(dataRoot, {
            workspaceId: input.workspaceId,
            launchId: input.launchId,
          }))
        ) {
          throw new Error('This Worker was asked to stop and can no longer use credentials.');
        }
        for (const { slot, grant, version } of opened) {
          const { reference } = await input.requireCurrent(slot, grant.grantId);
          if (reference.currentVersion !== version) {
            throw new Error('A credential changed while it was used.');
          }
        }
      } catch (error) {
        logRedactedErrorCause(input.logEvent, error, {});
        throw new OperationError(input.refusalCode, input.refusalMessage, input.refusalStatus, {
          cause: error,
        });
      }
    },
    delivered: async () => {
      const injectedAt = new Date().toISOString();
      for (const { grant, planId, receiptId, summary } of opened) {
        await createVaultInjectionReceiptOffMain(dataRoot, {
          receiptId,
          planId,
          grantId: grant.grantId,
          ...(input.launchId === null ? {} : { launchId: input.launchId }),
          capabilityCallId: input.callId,
          backendSummary: summary,
          injectedAt,
          expiresAt: grant.expiresAt,
          revocationStatus: 'active',
        });
      }
    },
  };
}

/** Shared credential opener used by both Workers and person Actions against the single Vault owner. */
async function openBoundMcpCredentials(
  dataRoot: string,
  input: {
    readonly bindings: readonly {
      readonly slot: string;
      readonly vaultGrantId: string;
      readonly sink: { readonly kind: string; readonly name: string };
      readonly presentation?: 'raw' | 'bearer' | undefined;
    }[];
    readonly isShared: boolean;
    readonly workspaceId: string;
    readonly serverId: string;
    readonly operation: string;
    readonly callId: string;
    readonly actor: ActorRef;
    readonly delegatedBy?: AuditEvent['delegatedBy'];
    readonly packageSnapshotId: string | null;
    readonly launchId: string | null;
    readonly requireCurrent: (
      slot: string,
      grantId: string
    ) => Promise<{
      readonly grant: VaultGrantRecord;
      readonly reference: VaultReferenceRecord;
      readonly backend: ReturnType<VaultUnlockState['backend']>;
    }>;
    readonly logEvent: string;
    readonly refusalCode: string;
    readonly refusalStatus: 403 | 404;
    readonly refusalMessage: string;
  }
): Promise<ToolCredentials> {
  if (input.bindings.length === 0) {
    return {
      grantIds: [],
      credentialVersions: [],
      check: async () => {},
      delivered: async () => {},
    };
  }
  const planned = await openPlannedVaultGrants(dataRoot, {
    slots: input.bindings.map((binding) => ({
      slot: binding.slot,
      grantId: binding.vaultGrantId,
      capabilityId: (grant) => grant.targetCapabilityId ?? input.operation,
      recordIdParts: (grant) => [
        input.callId,
        input.serverId,
        input.operation,
        binding.slot,
        grant.grantId,
      ],
      recordPrefix: 'mcp',
      backendCapabilityRequirement: 'mcp-gateway:http',
      receiptSummary: `mcp-gateway:http:${binding.sink.kind}`,
    })),
    isShared: input.isShared,
    workspaceId: input.workspaceId,
    callId: input.callId,
    actor: input.actor,
    ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
    packageSnapshotId: input.packageSnapshotId,
    launchId: input.launchId,
    requireCurrent: input.requireCurrent,
    logEvent: input.logEvent,
    refusalCode: input.refusalCode,
    refusalStatus: input.refusalStatus,
    refusalMessage: input.refusalMessage,
  });

  const headers: Record<string, string> = {};
  const query: Record<string, string> = {};
  let bearer: string | undefined;
  try {
    for (const { slot, sink, presentation } of input.bindings) {
      const value = planned.values[slot] ?? '';
      if (presentation === 'bearer') {
        if (!value) throw new Error('A credential of a tool server is empty.');
        bearer = value;
      } else if (sink.kind === 'header') headers[sink.name] = value;
      else if (sink.kind === 'query') query[sink.name] = value;
      else throw new Error('A tool server over HTTP has no environment.');
    }
  } catch (error) {
    logRedactedErrorCause(input.logEvent, error, {});
    throw new OperationError(input.refusalCode, input.refusalMessage, input.refusalStatus, {
      cause: error,
    });
  }

  return {
    material: {
      ...(bearer === undefined ? {} : { bearer }),
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(Object.keys(query).length ? { query } : {}),
    },
    grantIds: planned.grantIds,
    credentialVersions: planned.credentialVersions,
    check: planned.check,
    delivered: planned.delivered,
  };
}

/** Checks current eligibility of one Server-scoped Connector grant slot without reading secret bytes. */
async function requireCurrentServerConnectorSlot(
  dataRoot: string,
  vault: VaultUnlockState,
  pin: ConnectorAction,
  slot: 'appKey' | 'secretKey'
): Promise<{
  readonly grant: VaultGrantRecord;
  readonly reference: VaultReferenceRecord;
  readonly backend: ReturnType<VaultUnlockState['backend']>;
} | null> {
  if (pin.key.scope.kind !== 'server') return null;
  const backend = vault.backend();
  if (backend.health().state !== 'available') return null;
  const owner = { ownerScope: 'server' as const };
  const { grants, ...connection } = pin.connection;
  const grant = await getVaultGrantOffMain(dataRoot, owner, grants[slot]);
  if (
    !grant ||
    grant.issuance !== 'target' ||
    grant.status !== 'active' ||
    grant.approvalId !== null ||
    grant.targetAgentId !== null ||
    grant.targetLaunchId !== null
  ) {
    return null;
  }
  const expectedCapability = serverConnectorCapability({
    entryId: pin.key.entryId,
    versionDigest: pin.version,
    connection,
    slot,
  });
  if (!isServerMcpGrant(grant) || grant.targetCapabilityId !== expectedCapability) {
    return null;
  }
  if (grant.expiresAt !== null) {
    const expiry = Date.parse(grant.expiresAt);
    if (
      !Number.isFinite(expiry) ||
      expiry <= Date.now() ||
      new Date(expiry).toISOString() !== grant.expiresAt
    ) {
      return null;
    }
  }
  const reference = await getVaultReferenceOffMain(dataRoot, owner, grant.vaultReferenceId);
  if (
    !reference ||
    reference.status !== 'active' ||
    reference.backendKind !== backend.kind ||
    !isActiveServerMcpReference(backend, reference)
  ) {
    return null;
  }
  return { grant, reference, backend };
}

/** Checks current eligibility of both Server-scoped Connector Vault grants without reading secrets. */
export async function areServerConnectorGrantsCurrent(
  dataRoot: string,
  vault: VaultUnlockState,
  pin: ConnectorAction
): Promise<boolean> {
  if (pin.key.scope.kind !== 'server') return false;
  const references = new Set<string>();
  for (const slot of ['appKey', 'secretKey'] as const) {
    const current = await requireCurrentServerConnectorSlot(dataRoot, vault, pin, slot);
    if (!current) return false;
    references.add(current.reference.referenceId);
  }
  return references.size === 2;
}

/**
 * Opens the Server-scoped Vault credentials of one HTTP Connector read through the shared Vault
 * plan/use/receipt owner without fabricating a Worker.
 */
export async function openConnectorActionCredentials(
  dataRoot: string,
  vault: VaultUnlockState,
  use: ConnectorActionCredentialUse
): Promise<ConnectorActionCredentials> {
  if (use.pin.key.scope.kind !== 'server') {
    throw new OperationError(
      'not_found',
      'Action not found. Search again for the Actions that you may call now.',
      404
    );
  }
  const { grants, ...connectionWithoutGrants } = use.pin.connection;
  const planned = await openPlannedVaultGrants(dataRoot, {
    slots: (['appKey', 'secretKey'] as const).map((slot) => ({
      slot,
      grantId: grants[slot],
      capabilityId: () =>
        serverConnectorCapability({
          entryId: use.pin.key.entryId,
          versionDigest: use.pin.version,
          connection: connectionWithoutGrants,
          slot,
        }),
      recordIdParts: (grant) => [use.callId, use.pin.key.entryId, slot, grant.grantId],
      recordPrefix: 'conn',
      backendCapabilityRequirement: 'connector-gateway:http',
      receiptSummary: 'connector-gateway:http',
    })),
    isShared: true,
    workspaceId: use.workspaceId,
    callId: use.callId,
    actor: use.actor,
    ...(use.delegatedBy === undefined ? {} : { delegatedBy: use.delegatedBy }),
    packageSnapshotId: null,
    launchId: null,
    requireDistinctReferences: true,
    requireCurrent: async (slot) => {
      const current = await requireCurrentServerConnectorSlot(
        dataRoot,
        vault,
        use.pin,
        slot as 'appKey' | 'secretKey'
      );
      if (!current) {
        throw new Error('The Server connector grant is not current.');
      }
      return current;
    },
    logEvent: 'action.connector.credential-failure',
    refusalCode: 'not_found',
    refusalStatus: 404,
    refusalMessage: 'Action not found. Search again for the Actions that you may call now.',
  });
  return {
    appKey: planned.values.appKey ?? '',
    secretKey: planned.values.secretKey ?? '',
    delivered: planned.delivered,
  };
}

/**
 * Opens the credentials that the catalog names for one tool server for a Worker.
 *
 * Each opening is recorded in the Vault before the material exists in this process. The Worker learns
 * only that a credential cannot be used now, never which one or why.
 */
export async function openToolCredentials(
  dataRoot: string,
  vault: VaultUnlockState,
  use: ToolCredentialUse
): Promise<ToolCredentials> {
  const { server, environment, operation, callId, actor } = use;
  const { workspaceId, launchId } = environment.scope;
  const isShared = server.scope === 'server';
  const owner = isShared
    ? ({ ownerScope: 'server' } as const)
    : ({ ownerScope: 'workspace', workspaceId } as const);

  return openBoundMcpCredentials(dataRoot, {
    bindings: server.credentialBindings,
    isShared,
    workspaceId,
    serverId: server.id,
    operation,
    callId,
    actor,
    packageSnapshotId: environment.snapshotId,
    launchId,
    requireCurrent: async (_slot, grantId) => {
      const grant = await getVaultGrantOffMain(dataRoot, owner, grantId);
      const reference =
        grant && (await getVaultReferenceOffMain(dataRoot, owner, grant.vaultReferenceId));
      const backend = vault.backend();
      if (
        !grant ||
        !reference ||
        !mayUseToolServerCredentialGrant(
          {
            serverScope: server.scope ?? 'workspace',
            workspaceId,
            agentId: environment.agent.agentId,
            launchId,
            operation,
          },
          grant,
          reference
        ) ||
        reference.backendKind !== backend.kind ||
        (isShared && !isActiveServerMcpReference(backend, reference))
      ) {
        throw new Error('The grant of a tool server is not current.');
      }
      return { grant, reference, backend };
    },
    logEvent: 'worker.mcp.credential-failure',
    refusalCode: 'mcp-denied',
    refusalStatus: 403,
    refusalMessage: 'This tool server cannot be used with its credentials now.',
  });
}

/**
 * Opens the separate person-Action credentials of one HTTP MCP server for a person or their agent.
 * Records real actor attribution with null packageSnapshotId and null launchId (never a Worker).
 */
export async function openPersonActionCredentials(
  dataRoot: string,
  vault: VaultUnlockState,
  use: PersonActionCredentialUse
): Promise<ToolCredentials> {
  const isShared = use.scope.kind === 'server';
  const owner = isShared
    ? ({ ownerScope: 'server' } as const)
    : ({ ownerScope: 'workspace', workspaceId: use.scope.workspaceId } as const);

  return openBoundMcpCredentials(dataRoot, {
    bindings: use.credentialBindings,
    isShared,
    workspaceId: use.workspaceId,
    serverId: use.serverId,
    operation: use.operation,
    callId: use.callId,
    actor: use.actor,
    ...(use.delegatedBy === undefined ? {} : { delegatedBy: use.delegatedBy }),
    packageSnapshotId: null,
    launchId: null,
    requireCurrent: async (slot, grantId) => {
      const grant = await getVaultGrantOffMain(dataRoot, owner, grantId);
      const reference =
        grant && (await getVaultReferenceOffMain(dataRoot, owner, grant.vaultReferenceId));
      const backend = vault.backend();
      if (
        !grant ||
        !reference ||
        backend.health().state !== 'available' ||
        !isPersonActionGrantEligible(
          {
            scope: use.scope,
            serverId: use.serverId,
            endpoint: use.endpoint,
            slot,
          },
          grant,
          reference,
          backend.kind
        ) ||
        (isShared && !isActiveServerMcpReference(backend, reference))
      ) {
        throw new Error('The person-Action grant of this tool server is not current.');
      }
      return { grant, reference, backend };
    },
    logEvent: 'action.mcp.credential-failure',
    refusalCode: 'not_found',
    refusalStatus: 404,
    refusalMessage: 'Action not found. Search again for the Actions that you may call now.',
  });
}

/** Whether one grant gives this Worker the credential behind it, for this operation and at this time. */
export function mayUseToolServerCredentialGrant(
  use: {
    readonly serverScope: 'workspace' | 'server';
    readonly workspaceId: string;
    readonly agentId: string;
    readonly launchId: string;
    readonly operation: ToolServerOperation;
    readonly nowMs?: number | undefined;
  },
  grant: VaultGrantRecord,
  reference: VaultReferenceRecord
): boolean {
  if (isActionMcpCapabilityId(grant.targetCapabilityId)) {
    return false;
  }
  const isShared = use.serverScope === 'server';
  const scope = isShared ? 'server' : 'workspace';
  const workspaceId = isShared ? null : use.workspaceId;
  const isServerGrant =
    grant.userId === null &&
    grant.lifetime === 'server' &&
    grant.allowedInjectionPaths.length === 1 &&
    reference.userId === null &&
    reference.secretKind === 'mcp-credential';
  if (
    use.nowMs !== undefined &&
    grant.expiresAt !== null &&
    Date.parse(grant.expiresAt) <= use.nowMs
  ) {
    return false;
  }
  return (
    allowsGrantUse(grant, {
      injectionPath: 'gateway-only',
      agentId: use.agentId,
      launchId: use.launchId,
      capabilityId: use.operation,
    }) &&
    reference.status === 'active' &&
    grant.ownerScope === scope &&
    reference.ownerScope === scope &&
    grant.workspaceId === workspaceId &&
    reference.workspaceId === workspaceId &&
    (!isShared || isServerGrant)
  );
}
