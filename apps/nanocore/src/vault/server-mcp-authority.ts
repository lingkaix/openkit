import type { OperationInput } from '@openkit/app-api-schemas';
import type { ResourceCatalogOwner } from '@openkit/config-schema/action-declaration';
import type { ActionMcpGrantTarget } from '@openkit/config-schema/mcp-credentials';
import { compareCodeUnits } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type { VaultBackend } from './vault-backend.js';
import type { VaultGrantRecord } from './vault-grants.js';
import type { VaultReferenceRecord } from './vault-references.js';

/** Capability ID prefix reserved exclusively for person-Action HTTP MCP grants. */
export const ACTION_MCP_CAPABILITY_PREFIX = 'action-mcp:' as const;

/** Tells whether a Vault grant capability ID belongs to person Actions on an HTTP MCP server. */
export function isActionMcpCapabilityId(targetCapabilityId: string | null | undefined): boolean {
  return (
    typeof targetCapabilityId === 'string' &&
    targetCapabilityId.startsWith(ACTION_MCP_CAPABILITY_PREFIX)
  );
}

/** Exact destination-bound capability target for a person-Action MCP grant (`action-mcp:<sha256>`). */
export function actionMcpCapability(
  target: ActionMcpGrantTarget & { readonly scope: ResourceCatalogOwner }
): string {
  const { scope, serverId, endpoint, slot } = target;
  return `${ACTION_MCP_CAPABILITY_PREFIX}${sha256CanonicalJson({
    scope,
    serverId,
    endpoint,
    slot,
  })}`;
}

export type ServerConnectorTarget = NonNullable<
  OperationInput<'vault.server-mcp-grant-create'>['connectorTarget']
>;

/** Capability ID prefix reserved exclusively for digest-verified Server connector grants. */
export const SERVER_CONNECTOR_CAPABILITY_PREFIX = 'server-connector:' as const;

/** Tells whether a Vault grant capability ID belongs to a digest-verified Server connector. */
export function isServerConnectorCapabilityId(
  targetCapabilityId: string | null | undefined
): boolean {
  return (
    typeof targetCapabilityId === 'string' &&
    targetCapabilityId.startsWith(SERVER_CONNECTOR_CAPABILITY_PREFIX)
  );
}

/** The staged version, exact connection and single audience that may use this header. */
export function generalConnectorCapability(input: {
  readonly scope: ResourceCatalogOwner;
  readonly entryId: string;
  readonly versionDigest: string;
  readonly connectionId: string;
  readonly endpoint: string;
  readonly accountId: string;
  readonly connectionValues: Readonly<Record<string, string>>;
  readonly workspaceIds: readonly string[];
  readonly audience: 'people' | 'workers';
  readonly headerName: string;
  readonly scheme: 'bearer' | 'raw';
}): string {
  return `${SERVER_CONNECTOR_CAPABILITY_PREFIX}${sha256CanonicalJson({
    kind: 'http-openapi',
    scope: input.scope,
    entryId: input.entryId,
    versionDigest: input.versionDigest,
    connectionId: input.connectionId,
    endpoint: input.endpoint,
    accountId: input.accountId,
    connectionValues: input.connectionValues,
    workspaceIds: input.workspaceIds.toSorted(compareCodeUnits),
    audience: input.audience,
    headerName: input.headerName.toLowerCase(),
    scheme: input.scheme,
  })}`;
}

/**
 * Single owner of the Server connector grant capability target.
 * `workspaceIds` and optional `shopIds` are sorted by code unit before hashing; when `shopIds` is
 * absent, the hashed object is identical to pre-shopIds digests.
 */
export function serverConnectorCapability(target: ServerConnectorTarget): string {
  if (target.slot === 'secret') {
    return generalConnectorCapability({
      scope: { kind: 'server' },
      entryId: target.entryId,
      versionDigest: target.versionDigest,
      ...target.connection,
      audience: target.audience,
      headerName: target.authentication.headerName,
      scheme: target.authentication.scheme,
    });
  }
  const { entryId, versionDigest, connection, slot } = target;
  return `${SERVER_CONNECTOR_CAPABILITY_PREFIX}${sha256CanonicalJson({
    entryId,
    versionDigest,
    connection: {
      ...connection,
      workspaceIds: connection.workspaceIds.toSorted(compareCodeUnits),
      ...(connection.shopIds === undefined
        ? {}
        : { shopIds: connection.shopIds.toSorted(compareCodeUnits) }),
    },
    slot,
  })}`;
}

/** Classifies the bounded shared-MCP family without admitting other Server credential lifecycles. */
export function isServerMcpReference(
  value: VaultReferenceRecord | null
): value is VaultReferenceRecord {
  return (
    value !== null &&
    value.ownerScope === 'server' &&
    value.workspaceId === null &&
    value.userId === null &&
    value.secretKind === 'mcp-credential'
  );
}

/**
 * Whether Core has an active shared tool credential for this open Vault. It says nothing of its secret:
 * `isUsableSecret` and each use ask the Vault for that.
 */
export const isActiveServerMcpReference = (
  backend: VaultBackend,
  reference: VaultReferenceRecord
): boolean =>
  backend.health().state === 'available' &&
  isServerMcpReference(reference) &&
  reference.status === 'active';

/** Classifies the existing Server Gateway grant partition without strengthening revocation to active-only. */
export function isServerMcpGrant(value: VaultGrantRecord | null): value is VaultGrantRecord & {
  ownerScope: 'server';
  workspaceId: null;
  userId: null;
  lifetime: 'server';
} {
  return (
    value !== null &&
    value.ownerScope === 'server' &&
    value.workspaceId === null &&
    value.userId === null &&
    value.lifetime === 'server' &&
    value.allowedInjectionPaths.length === 1 &&
    value.allowedInjectionPaths[0] === 'gateway-only'
  );
}
