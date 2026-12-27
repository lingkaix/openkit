import type { GeneralConnectorAction } from '@openkit/config-schema/action-declaration';
import { originOfEndpoint } from '../vault/destination.js';
import { generalConnectorCapability } from '../vault/server-mcp-authority.js';
import type { ServerConnectorGrantCheck } from '../vault/vault-port.js';

export type ConnectorGrantPin = Pick<
  GeneralConnectorAction,
  'version' | 'connection' | 'authentication'
> & {
  readonly key: Pick<GeneralConnectorAction['key'], 'scope' | 'entryId'>;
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
    targetCapabilityId: generalConnectorCapability({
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
