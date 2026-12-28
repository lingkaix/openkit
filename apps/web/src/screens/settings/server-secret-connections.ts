import type { OperationInput } from '@openkit/app-api-schemas';
import type { CoreClient } from '@openkit/core-client';

export type AccountConfirmation = {
  grantId: string;
  connectorTarget: Omit<
    Extract<OperationInput<'vault.server-mcp-grant-create'>['connectorTarget'], { slot: 'secret' }>,
    'expectedVersion'
  >;
};

/** A capability digest cannot identify an account. Use the exact bound grant and its selected declaration. */
export async function serverSecretConnections(
  client: CoreClient,
  grantIds: ReadonlySet<string>
): Promise<AccountConfirmation[]> {
  if (!grantIds.size) return [];
  const catalog = await client.operations['administration.connector-list']({});
  const results: AccountConfirmation[] = [];
  const audiences = ['people', 'workers'] as const;
  for (const entry of catalog.entries) {
    const binding = entry.binding;
    if (entry.removed || !entry.currentDigest || !binding || !('kind' in binding.connection))
      continue;
    const listed = binding.connection;
    if (!audiences.some((audience) => grantIds.has(listed.grants[audience]?.secret ?? '')))
      continue;
    const inspected = await client.operations['administration.connector-inspect']({
      catalogScope: { kind: 'server' },
      entryId: entry.id,
    });
    const current = inspected.entry;
    const selected = current.binding;
    if (
      catalog.revision !== inspected.revision ||
      current.id !== entry.id ||
      current.removed ||
      current.currentDigest !== entry.currentDigest ||
      !selected ||
      selected.revision !== binding.revision ||
      !('kind' in selected.connection)
    )
      continue;
    const declaration = inspected.versions.find(
      (version) => version.entryId === entry.id && version.digest === entry.currentDigest
    )?.declaration;
    if (declaration?.kind !== 'http-openapi' || declaration.authentication.kind !== 'header')
      continue;
    const { connectionId, endpoint, accountId, connectionValues, workspaceIds, grants } =
      selected.connection;
    for (const audience of audiences) {
      const grantId = grants[audience]?.secret;
      if (
        !grantId ||
        !grantIds.has(grantId) ||
        listed.grants[audience]?.secret !== grantId ||
        !listed.audiences[audience] ||
        !selected.connection.audiences[audience]
      )
        continue;
      results.push({
        grantId,
        connectorTarget: {
          entryId: entry.id,
          versionDigest: entry.currentDigest,
          slot: 'secret',
          audience,
          authentication: declaration.authentication,
          connection: {
            kind: 'http-openapi',
            connectionId,
            endpoint,
            accountId,
            connectionValues,
            workspaceIds,
          },
        },
      });
    }
  }
  return results;
}
