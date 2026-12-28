import type {
  AgentEnvironmentPackage,
  McpPersonActions,
  ResolvedWorkspaceMcpServer,
} from '@openkit/config-schema';
import type {
  GeneralConnectorAction,
  LegacyConnectorAction,
  ResourceCatalogOwner,
} from '@openkit/config-schema/action-declaration';
import { type ActorRef, type AuditEvent, responsibleUserIdForActor } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { WorkerMcpGatewayCredentials } from '../capability/worker-mcp-gateway.js';
import { connectorOriginForRegion } from '../catalog/action-http.js';
import { type ConnectorGrantPin, connectorGrantCheck } from '../catalog/connector-grant.js';
import { OperationError } from '../operation-error.js';
import { normalizeExactOrigin, originOfEndpoint } from '../vault/destination.js';
import { allowsGrantUse } from '../vault/grant-use.js';
import {
  actionMcpCapability,
  isActionMcpCapabilityId,
  isActiveServerMcpReference,
  isServerMcpGrant,
  serverConnectorCapability,
} from '../vault/server-mcp-authority.js';
import { claimVaultValue, recordVaultUseDeliveredOffMain } from '../vault/vault-claim.js';
import type { VaultGrantRecord } from '../vault/vault-grants.js';
import {
  inspectServerConnectorGrant,
  type ServerConnectorGrantCheck,
} from '../vault/vault-port.js';
import type { VaultReferenceRecord } from '../vault/vault-references.js';
import {
  getGrantedReferenceOffMain,
  getVaultGrantOffMain,
  getVaultReferenceOffMain,
  grantedItemOwner,
  hasOpenStopRequestForLaunchOffMain,
} from '../vault/vault-storage.js';
import type { VaultUnlockState } from '../vault/vault-unlock-state.js';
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

function workspaceGrantMatchesItem(
  grant: VaultGrantRecord,
  reference: VaultReferenceRecord,
  workspaceId: string
): boolean {
  return (
    grant.ownerScope === 'workspace' &&
    grant.workspaceId === workspaceId &&
    (grant.shareId
      ? reference.ownerScope === 'user' &&
        !!reference.userId &&
        grant.referenceUserId === reference.userId
      : reference.ownerScope === 'workspace' && reference.workspaceId === workspaceId)
  );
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
  reference: VaultReferenceRecord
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
  if (grant.destination == null) return false;
  try {
    if (normalizeExactOrigin(grant.destination) !== originOfEndpoint(use.endpoint)) {
      return false;
    }
  } catch {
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
  return workspaceGrantMatchesItem(grant, reference, use.scope.workspaceId);
}

/** Checks current eligibility of every person-Action credential binding without reading secret bytes. */
export async function inspectPersonActionGrants(
  dataRoot: string,
  vault: VaultUnlockState,
  input: {
    readonly scope: ResourceCatalogOwner;
    readonly serverId: string;
    readonly endpoint: string;
    readonly credentialBindings: McpPersonActions['credentialBindings'];
  }
) {
  const versions: { grantId: string; referenceId: string; field: string; secretVersion: number }[] =
    [];
  if (input.credentialBindings.length === 0) return versions;
  const backend = vault.backend();
  if (backend.health().state !== 'available') return null;
  const owner =
    input.scope.kind === 'server'
      ? ({ ownerScope: 'server' } as const)
      : ({ ownerScope: 'workspace', workspaceId: input.scope.workspaceId } as const);
  for (const binding of input.credentialBindings) {
    const grant = await getVaultGrantOffMain(dataRoot, owner, binding.vaultGrantId);
    const reference = grant && (await getGrantedReferenceOffMain(dataRoot, grant));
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
        reference
      ) ||
      (input.scope.kind === 'server' && !isActiveServerMcpReference(backend, reference))
    ) {
      return null;
    }
    versions.push({
      grantId: binding.vaultGrantId,
      referenceId: reference.referenceId,
      field: binding.slot,
      secretVersion: reference.currentVersion,
    });
  }
  return versions;
}

/** One Server-scoped HTTP Connector read opening its bound Vault credentials without a Worker. */
export interface ConnectorActionCredentialUse {
  readonly workspaceId: string;
  readonly pin: LegacyConnectorAction;
  readonly callId: string;
  readonly actor: ActorRef;
  readonly delegatedBy?: AuditEvent['delegatedBy'];
}

/** One general HTTP-OpenAPI connector call opening its audience-bound Vault credential (or none). */
export interface GeneralConnectorCredentialUse {
  readonly workspaceId: string;
  readonly pin: GeneralConnectorAction;
  readonly expectedVersion?: number | undefined;
  readonly audience: 'people' | 'workers';
  readonly callId: string;
  readonly actor: ActorRef;
  readonly delegatedBy?: AuditEvent['delegatedBy'];
  readonly agentId?: string | null | undefined;
  readonly launchId?: string | null | undefined;
}

/** Opened credential for one general HTTP-OpenAPI connector call. */
export interface GeneralConnectorCredentials {
  readonly secret: string | null;
  readonly grantId: string | null;
  readonly referenceId: string | null;
  readonly secretVersion: number | null;
  readonly check: () => Promise<void>;
  readonly delivered: () => Promise<void>;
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
 * Single Vault claim/delivery opener shared by Workers, person MCP Actions, and Connector reads.
 * Every secret leaves storage exclusively through `claimVaultValue` (`A-VLT-9`, `A-VLT-33`).
 */
async function openClaimedVaultGrants(
  dataRoot: string,
  input: {
    readonly slots: readonly {
      readonly slot: string;
      readonly grantId: string;
      readonly capabilityId: (grant: VaultGrantRecord) => string;
      readonly deliverySummary: string;
    }[];
    readonly isShared: boolean;
    readonly workspaceId: string;
    readonly callId: string;
    readonly actor: ActorRef;
    readonly delegatedBy?: AuditEvent['delegatedBy'];
    readonly agentId: string | null;
    readonly launchId: string | null;
    readonly destination?: string | undefined;
    readonly connectorDigestVerified?: boolean | undefined;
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
  const values: Record<string, string> = {};
  const opened: {
    readonly slot: string;
    readonly grant: VaultGrantRecord;
    readonly version: number;
    readonly useId: string;
    readonly summary: string;
  }[] = [];
  const seenReferences = new Set<string>();
  const responsibleUserId = responsibleUserIdForActor(input.actor);
  try {
    if (input.isShared && !responsibleUserId) {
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
      const claimed = await claimVaultValue({
        dataRoot,
        backend,
        owner: grantedItemOwner(grant),
        grantOwnerScope: grant.ownerScope,
        ...(input.isShared || grant.referenceUserId
          ? { consumerWorkspaceId: input.workspaceId }
          : {}),
        referenceId: reference.referenceId,
        expectedVersion: reference.currentVersion,
        resolvingPath: 'grant',
        grantId: grant.grantId,
        injectionPath: 'gateway-only',
        ...(input.destination !== undefined ? { destination: input.destination } : {}),
        ...(input.connectorDigestVerified ? { connectorDigestVerified: true } : {}),
        ...(input.agentId !== null ? { agentId: input.agentId } : {}),
        ...(input.launchId !== null ? { launchId: input.launchId } : {}),
        capabilityId: entry.capabilityId(grant),
        capabilityCallId: input.callId,
        ...(responsibleUserId ? { responsibleUserId } : {}),
        actor: input.actor,
        ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
      });
      const value = claimed.value.toString('utf8');
      claimed.value.fill(0);
      values[entry.slot] = value;
      opened.push({
        slot: entry.slot,
        grant,
        version: claimed.reference.currentVersion,
        useId: claimed.use.useId,
        summary: entry.deliverySummary,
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
      const deliveredAt = new Date().toISOString();
      for (const { grant, useId, summary } of opened) {
        await recordVaultUseDeliveredOffMain(dataRoot, grantedItemOwner(grant), {
          useIds: [useId],
          deliveredAt,
          deliveryProof: { summary },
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
    readonly endpoint: string;
    readonly operation: string;
    readonly callId: string;
    readonly actor: ActorRef;
    readonly delegatedBy?: AuditEvent['delegatedBy'];
    readonly agentId: string | null;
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
  let destinationOrigin: string;
  try {
    destinationOrigin = originOfEndpoint(input.endpoint);
  } catch (error) {
    logRedactedErrorCause(input.logEvent, error, {});
    throw new OperationError(input.refusalCode, input.refusalMessage, input.refusalStatus, {
      cause: error,
    });
  }
  const claimed = await openClaimedVaultGrants(dataRoot, {
    slots: input.bindings.map((binding) => ({
      slot: binding.slot,
      grantId: binding.vaultGrantId,
      capabilityId: (grant) => grant.targetCapabilityId ?? input.operation,
      deliverySummary: `mcp-gateway:http:${binding.sink.kind}`,
    })),
    isShared: input.isShared,
    workspaceId: input.workspaceId,
    callId: input.callId,
    actor: input.actor,
    ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
    agentId: input.agentId,
    launchId: input.launchId,
    destination: destinationOrigin,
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
      const value = claimed.values[slot] ?? '';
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
    grantIds: claimed.grantIds,
    credentialVersions: claimed.credentialVersions,
    check: claimed.check,
    delivered: claimed.delivered,
  };
}

/** Checks current eligibility of one Server-scoped Connector grant slot without reading secret bytes. */
async function requireCurrentServerConnectorSlot(
  dataRoot: string,
  vault: VaultUnlockState,
  pin: LegacyConnectorAction,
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
    !isActiveServerMcpReference(backend, reference)
  ) {
    return null;
  }
  return { grant, reference, backend };
}

/** Checks current eligibility of both Server-scoped Connector Vault grants without reading secrets. */
export async function inspectServerConnectorGrants(
  dataRoot: string,
  vault: VaultUnlockState,
  pin: LegacyConnectorAction
) {
  if (pin.key.scope.kind !== 'server') return null;
  const versions = [];
  const references = new Set<string>();
  for (const slot of ['appKey', 'secretKey'] as const) {
    const current = await requireCurrentServerConnectorSlot(dataRoot, vault, pin, slot);
    if (!current) return null;
    versions.push({
      grantId: pin.connection.grants[slot],
      referenceId: current.reference.referenceId,
      field: slot,
      secretVersion: current.reference.currentVersion,
    });
    references.add(current.reference.referenceId);
  }
  return references.size === 2 ? versions : null;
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
  const claimed = await openClaimedVaultGrants(dataRoot, {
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
      deliverySummary: 'connector-gateway:http',
    })),
    isShared: true,
    workspaceId: use.workspaceId,
    callId: use.callId,
    actor: use.actor,
    ...(use.delegatedBy === undefined ? {} : { delegatedBy: use.delegatedBy }),
    agentId: null,
    launchId: null,
    destination: connectorOriginForRegion(use.pin.connection.region),
    connectorDigestVerified: true,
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
    appKey: claimed.values.appKey ?? '',
    secretKey: claimed.values.secretKey ?? '',
    delivered: claimed.delivered,
  };
}

interface ConnectorGrantStatus {
  readonly field?: string;
  readonly usable: boolean;
  readonly reason: string;
  readonly grantId: string | null;
  readonly referenceId: string | null;
  readonly secretVersion: number | null;
}

/** Checks current eligibility of one general HTTP-OpenAPI connector audience grant without reading secrets. */
export async function inspectGeneralConnectorGrant(
  dataRoot: string,
  vault: VaultUnlockState | undefined,
  pin: ConnectorGrantPin,
  audience: 'people' | 'workers',
  expectedVersion?: number
): Promise<ConnectorGrantStatus> {
  const audienceEnabled =
    audience === 'people' ? pin.connection.audiences.people : pin.connection.audiences.workers;
  if (!audienceEnabled) {
    return {
      usable: false,
      reason: `audience_${audience}_disabled`,
      grantId: null,
      referenceId: null,
      secretVersion: null,
    };
  }
  if (pin.authentication.kind === 'none') {
    return {
      usable: true,
      reason: 'no_secret_required',
      grantId: null,
      referenceId: null,
      secretVersion: null,
    };
  }
  const check = connectorGrantCheck(pin, audience);
  if (!check) {
    return {
      usable: false,
      reason: `missing_${audience}_grant`,
      grantId: null,
      referenceId: null,
      secretVersion: null,
    };
  }
  const { grantId } = check;
  if (!vault) {
    return {
      usable: false,
      reason: 'vault_unavailable',
      grantId,
      referenceId: null,
      secretVersion: null,
    };
  }
  const backend = vault.backend();
  if (backend.health().state !== 'available') {
    return {
      usable: false,
      reason: 'vault_locked',
      grantId,
      referenceId: null,
      secretVersion: null,
    };
  }
  return inspectConnectorGrantMetadata(dataRoot, pin.key.scope, { ...check, expectedVersion });
}

/** Approval checks the same grant restrictions without opening a Vault backend. */
export async function inspectConnectorGrantMetadata(
  dataRoot: string,
  scope: ResourceCatalogOwner,
  check: ServerConnectorGrantCheck
): Promise<ConnectorGrantStatus> {
  const { grantId } = check;
  const owner =
    scope.kind === 'server'
      ? ({ ownerScope: 'server' } as const)
      : ({ ownerScope: 'workspace', workspaceId: scope.workspaceId } as const);
  const grant = await getVaultGrantOffMain(dataRoot, owner, grantId);
  if (
    !grant ||
    grant.issuance !== 'target' ||
    grant.status !== 'active' ||
    grant.targetAgentId !== null ||
    grant.targetLaunchId !== null
  ) {
    return {
      usable: false,
      reason: 'grant_inactive_or_missing',
      grantId,
      referenceId: grant?.vaultReferenceId ?? null,
      secretVersion: null,
    };
  }
  if (
    grant.targetCapabilityId !== check.targetCapabilityId ||
    !grant.allowedInjectionPaths.includes('gateway-only')
  ) {
    return {
      usable: false,
      reason: 'grant_target_mismatch',
      grantId,
      referenceId: grant.vaultReferenceId,
      secretVersion: null,
    };
  }
  if (grant.destination == null) {
    return {
      usable: false,
      reason: 'grant_missing_destination',
      grantId,
      referenceId: grant.vaultReferenceId,
      secretVersion: null,
    };
  }
  try {
    if (normalizeExactOrigin(grant.destination) !== check.destination) {
      return {
        usable: false,
        reason: 'grant_destination_mismatch',
        grantId,
        referenceId: grant.vaultReferenceId,
        secretVersion: null,
      };
    }
  } catch {
    return {
      usable: false,
      reason: 'grant_destination_invalid',
      grantId,
      referenceId: grant.vaultReferenceId,
      secretVersion: null,
    };
  }
  if (grant.expiresAt !== null) {
    const expiry = Date.parse(grant.expiresAt);
    if (
      !Number.isFinite(expiry) ||
      expiry <= Date.now() ||
      new Date(expiry).toISOString() !== grant.expiresAt
    ) {
      return {
        usable: false,
        reason: 'grant_expired',
        grantId,
        referenceId: grant.vaultReferenceId,
        secretVersion: null,
      };
    }
  }
  if (scope.kind === 'server') {
    // A grant narrowed to an Agent or launch cannot supply a general audience.
    // The Vault snapshot must also confirm the exact selection and material version.
    const verified = await inspectServerConnectorGrant(dataRoot, check);
    if (!verified || verified.referenceId !== grant.vaultReferenceId) {
      return {
        usable: false,
        reason: 'reference_inactive',
        grantId,
        referenceId: grant.vaultReferenceId,
        secretVersion: null,
      };
    }
    return { usable: true, reason: 'active', grantId, ...verified };
  }
  const reference = await getGrantedReferenceOffMain(dataRoot, grant);
  if (!reference || reference.status !== 'active') {
    return {
      usable: false,
      reason: 'reference_inactive',
      grantId,
      referenceId: grant.vaultReferenceId,
      secretVersion: null,
    };
  }
  return {
    usable: true,
    ...(grant.field ? { field: grant.field } : {}),
    reason: 'active',
    grantId,
    referenceId: reference.referenceId,
    secretVersion: reference.currentVersion,
  };
}

/** Opens the audience-bound Vault credential for one general HTTP-OpenAPI connector call. */
export async function openGeneralConnectorCredentials(
  dataRoot: string,
  vault: VaultUnlockState | undefined,
  use: GeneralConnectorCredentialUse
): Promise<GeneralConnectorCredentials> {
  const status = await inspectGeneralConnectorGrant(
    dataRoot,
    vault,
    use.pin,
    use.audience,
    use.expectedVersion
  );
  if (!status.usable) {
    throw new OperationError(
      'not_found',
      'Action not found. Search again for the Actions that you may call now.',
      404
    );
  }
  if (use.pin.authentication.kind === 'none') {
    return {
      secret: null,
      grantId: null,
      referenceId: null,
      secretVersion: null,
      check: async () => {
        const fresh = await inspectGeneralConnectorGrant(dataRoot, vault, use.pin, use.audience);
        if (!fresh.usable) throw new Error('General connector audience is no longer active.');
      },
      delivered: async () => {},
    };
  }
  const check = connectorGrantCheck(use.pin, use.audience);
  if (!check || status.secretVersion === null || status.grantId !== check.grantId)
    throw new OperationError('not_found', 'Action not found.', 404);
  const { grantId } = check;
  const owner =
    use.pin.key.scope.kind === 'server'
      ? ({ ownerScope: 'server' } as const)
      : ({ ownerScope: 'workspace', workspaceId: use.pin.key.scope.workspaceId } as const);
  const claimed = await openClaimedVaultGrants(dataRoot, {
    slots: [
      {
        slot: 'secret',
        grantId,
        capabilityId: () => check.targetCapabilityId,
        deliverySummary: `connector-gateway:http-openapi:${use.audience}`,
      },
    ],
    isShared: use.pin.key.scope.kind === 'server',
    workspaceId: use.workspaceId,
    callId: use.callId,
    actor: use.actor,
    ...(use.delegatedBy === undefined ? {} : { delegatedBy: use.delegatedBy }),
    agentId: use.agentId ?? null,
    launchId: use.launchId ?? null,
    destination: check.destination,
    connectorDigestVerified: true,
    requireCurrent: async () => {
      const fresh = await inspectGeneralConnectorGrant(
        dataRoot,
        vault,
        use.pin,
        use.audience,
        status.secretVersion ?? undefined
      );
      if (
        !fresh.usable ||
        fresh.referenceId !== status.referenceId ||
        fresh.field !== status.field ||
        !vault
      ) {
        throw new Error('The general connector grant is not current.');
      }
      const grant = await getVaultGrantOffMain(dataRoot, owner, grantId);
      const reference = grant && (await getGrantedReferenceOffMain(dataRoot, grant));
      if (
        !grant ||
        !reference ||
        reference.referenceId !== status.referenceId ||
        reference.currentVersion !== status.secretVersion
      )
        throw new Error('The general connector grant changed.');
      return { grant, reference, backend: vault.backend() };
    },
    logEvent: 'action.general-connector.credential-failure',
    refusalCode: 'not_found',
    refusalStatus: 404,
    refusalMessage: 'Action not found. Search again for the Actions that you may call now.',
  });
  return {
    secret: claimed.values.secret ?? null,
    grantId,
    referenceId: status.referenceId,
    secretVersion: claimed.credentialVersions[0]?.secretVersion ?? status.secretVersion,
    check: claimed.check,
    delivered: claimed.delivered,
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
  const endpoint = server.transport.kind === 'http' ? server.transport.endpoint : '';

  return openBoundMcpCredentials(dataRoot, {
    bindings: server.credentialBindings,
    isShared,
    workspaceId,
    endpoint,
    operation,
    callId,
    actor,
    agentId: environment.agent.agentId,
    launchId,
    requireCurrent: async (_slot, grantId) => {
      const grant = await getVaultGrantOffMain(dataRoot, owner, grantId);
      const reference =
        grant &&
        (await getGrantedReferenceOffMain(
          dataRoot,
          grant,
          responsibleUserIdForActor(actor) ?? null
        ));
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
 * Records real actor attribution with null launchId (never a Worker).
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
    endpoint: use.endpoint,
    operation: use.operation,
    callId: use.callId,
    actor: use.actor,
    ...(use.delegatedBy === undefined ? {} : { delegatedBy: use.delegatedBy }),
    agentId: null,
    launchId: null,
    requireCurrent: async (slot, grantId) => {
      const grant = await getVaultGrantOffMain(dataRoot, owner, grantId);
      const reference =
        grant &&
        (await getGrantedReferenceOffMain(
          dataRoot,
          grant,
          responsibleUserIdForActor(use.actor) ?? null
        ));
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
          reference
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
    (isShared
      ? isServerGrant &&
        grant.ownerScope === 'server' &&
        reference.ownerScope === 'server' &&
        grant.workspaceId === null &&
        reference.workspaceId === null
      : workspaceGrantMatchesItem(grant, reference, use.workspaceId))
  );
}
