import type { ConnectorAction } from '@openkit/config-schema/action-declaration';
import { originOfEndpoint } from '../vault/destination.js';
import { connectorCapability } from '../vault/server-mcp-authority.js';
import type { ServerConnectorGrantCheck } from '../vault/vault-port.js';

export type ConnectorGrantPin = Pick<
  ConnectorAction,
  'version' | 'connection' | 'authentication'
> & {
  readonly key: Pick<ConnectorAction['key'], 'scope' | 'entryId'>;
};

/** Use the staged version and exact selection for review, publication, approval and use. */
export function connectorGrantCheck(
  { key, version, connection, authentication }: ConnectorGrantPin,
  audience: 'people' | 'workers'
): ServerConnectorGrantCheck | null {
  const grantId = connection.grants[audience]?.secret;
  if (!connection.audiences[audience] || authentication.kind !== 'header' || !grantId) return null;
  return {
    grantId,
    destination: originOfEndpoint(connection.endpoint),
    targetCapabilityId: connectorCapability({
      scope: key.scope,
      entryId: key.entryId,
      versionDigest: version,
      ...connection,
      audience,
      headerName: authentication.headerName,
      scheme: authentication.scheme,
    }),
  };
}
