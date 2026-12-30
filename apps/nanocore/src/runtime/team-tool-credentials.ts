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
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { WorkerMcpGatewayCredentials } from '../capability/worker-mcp-gateway.js';
import { type ConnectorGrantPin, connectorGrantCheck } from '../catalog/connector-grant.js';
import { OperationError } from '../operation-error.js';
import { normalizeExactOrigin, originOfEndpoint } from '../vault/destination.js';
import { allowsGrantUse, grantUseRefusal, referenceRefusal } from '../vault/grant-use.js';
import {
  actionMcpCapability,
  isActionMcpCapabilityId,
  isActiveServerMcpReference,
  isServerMcpGrant,
} from '../vault/server-mcp-authority.js';
import { claimVaultValue, recordVaultUseDeliveredOffMain } from '../vault/vault-claim.js';
import type { VaultGrantRecord } from '../vault/vault-grants.js';
import {
  inspectServerConnectorGrant,
  inspectSession,
  type ServerConnectorGrantCheck,
} from '../vault/vault-port.js';
import type { VaultReferenceRecord } from '../vault/vault-references.js';
import {
  getGrantedReferenceOffMain,
  getVaultGrantOffMain,
  grantedItemOwner,
  hasOpenStopRequestForLaunchOffMain,
} from '../vault/vault-storage.js';
import type { VaultUnlockState } from '../vault/vault-unlock-state.js';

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
  /** Vault evidence only. Safe to keep with this exact cached transport. */
  readonly recheckCredentials?: () => Promise<void>;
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
  const now = use.nowMs ?? Date.now();
  if (
    grantUseRefusal(grant, now) ||
    referenceRefusal(reference, now) ||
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
  actor: ActorRef,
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
  let loginRequired = false;
  if (input.credentialBindings.length === 0) return { versions, loginRequired };
  const backend = vault.backend();
  if (backend.health().state !== 'available') return null;
  const owner =
    input.scope.kind === 'server'
      ? ({ ownerScope: 'server' } as const)
      : ({ ownerScope: 'workspace', workspaceId: input.scope.workspaceId } as const);
  for (const binding of input.credentialBindings) {
    const grant = await getVaultGrantOffMain(dataRoot, owner, binding.vaultGrantId);
    const session =
      grant && (await inspectSession(dataRoot, grant, responsibleUserIdForActor(actor) ?? null));
    const reference = session?.reference;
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
    if (session?.status === 'login-required') loginRequired = true;
    versions.push({
      grantId: binding.vaultGrantId,
      referenceId: reference.referenceId,
      field: binding.slot,
      secretVersion: reference.currentVersion,
    });
  }
  return { versions, loginRequired };
}

/** One HTTP-OpenAPI connector call opening its audience-bound Vault credential (or none). */
export interface ConnectorCredentialUse {
  readonly workspaceId: string;
  readonly pin: ConnectorAction;
  readonly expectedVersion?: number | undefined;
  readonly audience: 'people' | 'workers';
  readonly callId: string;
  readonly actor: ActorRef;
  readonly delegatedBy?: AuditEvent['delegatedBy'];
  readonly agentId?: string | null | undefined;
  readonly launchId?: string | null | undefined;
}

/** Opened credential for one HTTP-OpenAPI connector call. */
export interface ConnectorCredentials {
  readonly secret: string | null;
  readonly grantId: string | null;
  readonly referenceId: string | null;
  readonly secretVersion: number | null;
  readonly check: () => Promise<void>;
  readonly delivered: () => Promise<void>;
}

type CredentialOpening = {
  readonly actor: ActorRef;
  readonly delegatedBy?: AuditEvent['delegatedBy'];
  readonly requireCurrent: (
    slot: string,
    grantId: string
  ) => Promise<{
    readonly grant: VaultGrantRecord;
    readonly reference: VaultReferenceRecord;
    readonly backend: ReturnType<VaultUnlockState['backend']>;
  }>;
} & (
  | {
      readonly callId: string;
      readonly workspaceId: string;
      readonly isShared: boolean;
      readonly agentId: string | null;
      readonly launchId: string | null;
      readonly logEvent: string;
      readonly refusalCode: string;
      readonly refusalStatus: 403 | 404;
      readonly refusalMessage: string;
    }
  | {
      // Temporary discovery has neither a capability call nor a Worker.
      readonly callId: null;
      readonly workspaceId: string | null;
      readonly isShared: false;
      readonly agentId: null;
      readonly launchId: null;
      readonly operation: 'mcp.list-tools';
      readonly responsibleUserId: string;
      readonly recheckAdmission: () => Promise<void>;
      readonly claimRefusal: (cause: unknown, destination: string) => OperationError;
      readonly auditDelivery: (grantId: string, useId: string) => Promise<void>;
    }
);

function credentialFailure(input: CredentialOpening, cause: unknown): never {
  if (input.callId === null) throw cause;
  logRedactedErrorCause(input.logEvent, cause, {});
  throw new OperationError(input.refusalCode, input.refusalMessage, input.refusalStatus, { cause });
}

type CredentialPin = {
  slot: string;
  grant: VaultGrantRecord;
  referenceId: string;
  version: number;
};
async function checkClaimedSet(
  pins: readonly CredentialPin[],
  expiresAt: number,
  resolve: (pin: CredentialPin) => Promise<VaultReferenceRecord | null>,
  changed: () => Error
) {
  for (const pin of pins) {
    const current = await resolve(pin);
    if (
      !current ||
      current.referenceId !== pin.referenceId ||
      current.currentVersion !== pin.version
    )
      throw changed();
  }
  // A first field or share can expire during the last read.
  if (!(Date.now() < expiresAt)) throw changed();
}

// Capture only the selection and its bound. Cached HTTP cleanup has no Turn or admission to replay.
function transportCredentialCheck(
  dataRoot: string,
  pins: readonly CredentialPin[],
  expiresAt: number
) {
  return () =>
    checkClaimedSet(
      pins,
      expiresAt,
      ({ grant }) => getGrantedReferenceOffMain(dataRoot, grant),
      () => new OperationError('forbidden', 'MCP credential is no longer current.', 403)
    );
}

/** Gateway openings share one claim, current-set check and delivery path (A-VLT-9, A-VLT-33). */
async function openClaimedVaultGrants(
  dataRoot: string,
  input: CredentialOpening & {
    readonly slots: readonly {
      readonly slot: string;
      readonly grantId: string;
      readonly capabilityId: (grant: VaultGrantRecord) => string;
      readonly deliverySummary: string;
    }[];
    readonly destination: string;
  }
) {
  const values: Record<string, string> = {};
  const opened: {
    readonly slot: string;
    readonly grant: VaultGrantRecord;
    readonly referenceId: string;
    readonly version: number;
    readonly useId: string;
    readonly summary: string;
  }[] = [];
  let expiresAt = Number.POSITIVE_INFINITY;

  const checkAdmission = async () => {
    if (input.callId === null) {
      await input.recheckAdmission();
    } else if (
      input.launchId !== null &&
      (await hasOpenStopRequestForLaunchOffMain(dataRoot, {
        workspaceId: input.workspaceId,
        launchId: input.launchId,
      }))
    ) {
      throw new Error('This Worker was asked to stop and can no longer use credentials.');
    }
  };

  const changed = () =>
    input.callId === null
      ? new OperationError('forbidden', 'MCP preview material changed.', 403)
      : new Error('A credential changed while it was used.');
  const check = async () => {
    try {
      await checkAdmission();
      await checkClaimedSet(
        opened,
        expiresAt,
        async ({ slot, grant }) => (await input.requireCurrent(slot, grant.grantId)).reference,
        changed
      );
    } catch (error) {
      credentialFailure(input, error);
    }
  };

  try {
    const responsibleUserId =
      input.callId === null ? input.responsibleUserId : responsibleUserIdForActor(input.actor);
    if (input.isShared && !responsibleUserId) {
      throw new Error('Nobody is responsible for this use of a shared credential.');
    }
    for (const entry of input.slots) {
      await checkAdmission();
      const { grant, reference, backend } = await input.requireCurrent(entry.slot, entry.grantId);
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
        destination: input.destination,
        ...(input.agentId !== null ? { agentId: input.agentId } : {}),
        ...(input.launchId !== null ? { launchId: input.launchId } : {}),
        capabilityId: entry.capabilityId(grant),
        ...(input.callId !== null ? { capabilityCallId: input.callId } : {}),
        ...(responsibleUserId && (input.callId !== null || grant.referenceUserId)
          ? { responsibleUserId }
          : {}),
        actor: input.actor,
        ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
      }).catch((error: unknown) => {
        if (input.callId === null) throw input.claimRefusal(error, input.destination);
        throw error;
      });
      try {
        values[entry.slot] = claimed.value.toString('utf8');
      } finally {
        claimed.value.fill(0);
      }
      if (claimed.valueExpiresAt !== null) {
        expiresAt = Math.min(expiresAt, Date.parse(claimed.valueExpiresAt));
      }
      opened.push({
        slot: entry.slot,
        grant,
        referenceId: claimed.reference.referenceId,
        version: claimed.reference.currentVersion,
        useId: claimed.use.useId,
        summary: entry.deliverySummary,
      });
    }
  } catch (error) {
    credentialFailure(input, error);
  }

  return {
    values,
    grantIds: opened.map(({ grant }) => grant.grantId),
    credentialVersions: opened.map(({ grant, version }) => ({
      grantId: grant.grantId,
      secretVersion: version,
    })),
    check,
    recheckCredentials: transportCredentialCheck(
      dataRoot,
      opened.map(({ slot, grant, referenceId, version }) => ({
        slot,
        grant,
        referenceId,
        version,
      })),
      expiresAt
    ),
    delivered: async () => {
      const deliveredAt = new Date().toISOString();
      for (const { grant, useId, summary } of opened) {
        const { updatedCount } = await recordVaultUseDeliveredOffMain(
          dataRoot,
          grantedItemOwner(grant),
          {
            useIds: [useId],
            deliveredAt,
            deliveryProof:
              input.callId === null ? { transport: 'mcp-gateway:http:preview' } : { summary },
          }
        );
        if (updatedCount !== 1) throw new Error('Vault could not confirm credential delivery.');
      }
      if (input.callId === null) {
        for (const { grant, useId } of opened) await input.auditDelivery(grant.grantId, useId);
      }
    },
  };
}

/** Binds MCP credentials to the exact HTTP sinks for Workers, person Actions and temporary discovery. */
export async function openBoundMcpCredentials(
  dataRoot: string,
  input: CredentialOpening & {
    readonly bindings: readonly {
      readonly slot: string;
      readonly vaultGrantId: string;
      readonly sink: { readonly kind: string; readonly name: string };
      readonly presentation?: 'raw' | 'bearer' | undefined;
    }[];
    readonly endpoint: string;
    readonly operation: string;
  }
): Promise<ToolCredentials> {
  if (input.bindings.length === 0) {
    return {
      grantIds: [],
      credentialVersions: [],
      check: input.callId === null ? input.recheckAdmission : async () => {},
      delivered: async () => {},
    };
  }
  let destination: string;
  try {
    destination = originOfEndpoint(input.endpoint);
  } catch (error) {
    credentialFailure(input, error);
  }
  const claimed = await openClaimedVaultGrants(dataRoot, {
    ...input,
    slots: input.bindings.map((binding) => ({
      slot: binding.slot,
      grantId: binding.vaultGrantId,
      capabilityId: (grant) => grant.targetCapabilityId ?? input.operation,
      deliverySummary: `mcp-gateway:http:${binding.sink.kind}`,
    })),
    destination,
  });

  const headers: Record<string, string> = {};
  const query: Record<string, string> = {};
  let bearer: string | undefined;
  try {
    for (const { slot, sink, presentation } of input.bindings) {
      const value = claimed.values[slot] ?? '';
      if (!value && input.callId === null) {
        throw new OperationError(
          'forbidden',
          'MCP preview credential material is unavailable.',
          403
        );
      }
      if (presentation === 'bearer') {
        if (!value) throw new Error('A credential of a tool server is empty.');
        bearer = value;
      } else if (sink.kind === 'header') headers[sink.name] = value;
      else if (sink.kind === 'query') query[sink.name] = value;
      else throw new Error('A tool server over HTTP has no environment.');
    }
  } catch (error) {
    credentialFailure(input, error);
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
    recheckCredentials: claimed.recheckCredentials,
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

/** Checks current eligibility of one HTTP-OpenAPI connector audience grant without reading secrets. */
export async function inspectConnectorGrant(
  dataRoot: string,
  vault: VaultUnlockState | undefined,
  pin: ConnectorGrantPin,
  audience: 'people' | 'workers',
  expectedVersion?: number,
  projection: 'availability' | 'action' = 'availability'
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
  const status = await inspectConnectorGrantMetadata(dataRoot, pin.key.scope, {
    ...check,
    expectedVersion,
  });
  // Setup treats a known version as proof that the secret step is complete.
  if (projection === 'availability' && status.reason === 'login-required')
    return {
      usable: false,
      reason: 'reference_inactive',
      grantId,
      referenceId: status.referenceId,
      secretVersion: null,
    };
  return status;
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
  const refusal = grant && grantUseRefusal(grant, Date.now());
  if (!grant || refusal || grant.targetAgentId !== null || grant.targetLaunchId !== null) {
    return {
      usable: false,
      reason: refusal ?? 'grant_inactive_or_missing',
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
    const { loginRequired, ...pin } = verified;
    return {
      usable: !loginRequired,
      reason: loginRequired ? 'login-required' : 'active',
      grantId,
      ...pin,
    };
  }
  const session = await inspectSession(dataRoot, grant);
  const reference = session?.reference;
  if (
    !reference ||
    (check.expectedVersion !== undefined && check.expectedVersion !== reference.currentVersion)
  ) {
    return {
      usable: false,
      reason: 'reference_inactive',
      grantId,
      referenceId: grant.vaultReferenceId,
      secretVersion: null,
    };
  }
  return {
    usable: session.status === 'usable',
    ...(grant.field ? { field: grant.field } : {}),
    reason: session.status === 'usable' ? 'active' : 'login-required',
    grantId,
    referenceId: reference.referenceId,
    secretVersion: reference.currentVersion,
  };
}

/** Opens the audience-bound Vault credential for one HTTP-OpenAPI connector call. */
export async function openConnectorCredentials(
  dataRoot: string,
  vault: VaultUnlockState | undefined,
  use: ConnectorCredentialUse
): Promise<ConnectorCredentials> {
  const status = await inspectConnectorGrant(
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
        const fresh = await inspectConnectorGrant(dataRoot, vault, use.pin, use.audience);
        if (!fresh.usable) throw new Error('Connector audience is no longer active.');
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
    requireCurrent: async () => {
      const fresh = await inspectConnectorGrant(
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
        throw new Error('The connector grant is not current.');
      }
      const grant = await getVaultGrantOffMain(dataRoot, owner, grantId);
      const reference = grant && (await getGrantedReferenceOffMain(dataRoot, grant));
      if (
        !grant ||
        !reference ||
        reference.referenceId !== status.referenceId ||
        reference.currentVersion !== status.secretVersion
      )
        throw new Error('The connector grant changed.');
      return { grant, reference, backend: vault.backend() };
    },
    logEvent: 'action.connector.credential-failure',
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
  return (
    !referenceRefusal(reference, use.nowMs ?? Date.now()) &&
    allowsGrantUse(grant, {
      nowMs: use.nowMs,
      injectionPath: 'gateway-only',
      agentId: use.agentId,
      launchId: use.launchId,
      capabilityId: use.operation,
    }) &&
    (isShared
      ? isServerGrant &&
        grant.ownerScope === 'server' &&
        reference.ownerScope === 'server' &&
        grant.workspaceId === null &&
        reference.workspaceId === null
      : workspaceGrantMatchesItem(grant, reference, use.workspaceId))
  );
}
