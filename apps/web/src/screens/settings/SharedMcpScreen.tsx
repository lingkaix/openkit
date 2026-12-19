import { ApiCallError } from '@openkit/core-client';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useConnection, useCoreClient } from '../../app/core-client';
import {
  Button,
  Card,
  EmptyState,
  InlineAlert,
  ListRow,
  Page,
  PageHeader,
  Skeleton,
} from '../../primitives';
import { redactSecretShapedText } from './secret-safe';

/** Keep untrusted exception details out of the rendered screen and query cache. */
function safeFailure(error: unknown) {
  return new ApiCallError(
    error instanceof ApiCallError ? error.status : 0,
    'Shared MCP administration failed.'
  );
}
/** Test current server denial independently from cached metadata. */
function denied(error: unknown) {
  return error instanceof ApiCallError && [401, 403].includes(error.status);
}

/** Inspect the Server catalog. Only an authorized operator can change or contact supply. */
export function SharedMcpScreen() {
  const client = useCoreClient();
  const connection = useConnection();
  const [selected, setSelected] = useState<string | null>(null);
  const supply = useQuery({
    queryKey: ['settings', 'shared-mcp'],
    queryFn: async () => {
      try {
        return await client.operations['administration.server-mcp-list']({});
      } catch (error) {
        throw safeFailure(error);
      }
    },
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnMount: 'always',
  });
  const current = supply.isSuccess && supply.data.entries.some((entry) => entry.id === selected);
  const detail = useQuery({
    queryKey: ['settings', 'shared-mcp', selected],
    enabled: current,
    queryFn: async () => {
      try {
        return await client.operations['administration.server-mcp-read']({ mcpId: selected ?? '' });
      } catch (error) {
        throw safeFailure(error);
      }
    },
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnMount: 'always',
  });
  const busy = connection.checking || connection.failed || supply.isFetching || detail.isFetching;
  const accessDenied = denied(supply.error) || denied(detail.error);
  async function refresh() {
    const latest = await supply.refetch();
    if (latest.isSuccess && latest.data.entries.some((entry) => entry.id === selected))
      await detail.refetch();
    else setSelected(null);
  }
  return (
    <Page>
      <PageHeader
        eyebrow="Administration"
        title="Shared MCP"
        subtitle="Inspect Server supply here. Use the administrator CLI to manage servers and Vault to manage grants."
      />
      {connection.failed ? (
        <InlineAlert
          message="Disconnected. Current supply is unavailable."
          onRetry={connection.retry}
        />
      ) : null}
      <Button isDisabled={busy} onPress={() => void refresh()}>
        Reload current configuration
      </Button>
      {accessDenied ? (
        <EmptyState
          icon="key"
          title="Shared MCP administration access denied"
          hint="Current deployment-administrator authority is required."
        />
      ) : connection.failed || connection.checking || supply.isLoading ? (
        <Skeleton lines={6} />
      ) : supply.isError ? (
        <InlineAlert message="Couldn't read current Server supply." />
      ) : (
        <div className="flex flex-col gap-6">
          <Card className="flex flex-col gap-3">
            <h2 className="text-sm font-bold text-fg">Server supply</h2>
            {supply.data?.entries.length ? (
              supply.data.entries.map((entry) => (
                <ListRow key={entry.id} className="flex-wrap">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-bold text-fg">
                      {redactSecretShapedText(entry.displayName)}
                    </p>
                    <p className="text-xs text-fg-muted">
                      {redactSecretShapedText(entry.id)} ·{' '}
                      {entry.availability === 'removed'
                        ? 'removed, history retained'
                        : entry.enabled
                          ? 'enabled for selection'
                          : 'inactive'}
                    </p>
                    {entry.inactive ? (
                      <p className="text-xs text-fg-muted">{entry.inactive.instruction}</p>
                    ) : null}
                  </div>
                  <Button size="sm" isDisabled={busy} onPress={() => setSelected(entry.id)}>
                    Inspect {redactSecretShapedText(entry.displayName)}
                  </Button>
                </ListRow>
              ))
            ) : (
              <EmptyState
                icon="connect"
                title="No shared MCP servers"
                hint="An authorized operator can add a server through the administrator CLI."
              />
            )}
          </Card>
          {current && detail.isLoading ? <Skeleton lines={5} /> : null}
          {current && detail.isError ? (
            <InlineAlert message="Couldn't read the selected configuration." />
          ) : null}
          {current && detail.isSuccess && detail.data.entry.id === selected ? (
            <Card className="flex flex-col gap-3">
              <h2 className="text-sm font-bold text-fg">
                {redactSecretShapedText(detail.data.entry.displayName)} versions
              </h2>
              <p className="text-xs text-fg-muted">
                Catalog revision {detail.data.revision} · Binding revision{' '}
                {detail.data.entry.bindingRevision}
              </p>
              <p className="text-sm text-fg">
                Allowed tools ·{' '}
                {detail.data.entry.allowedTools.map(redactSecretShapedText).join(', ') || 'None'}
              </p>
              {detail.data.versions.map((version) => (
                <ListRow key={version.digest} className="flex-wrap">
                  <div className="min-w-0 flex-1 break-all text-xs text-fg-muted">
                    <p>
                      {version.digest} · {version.createdAt}
                      {version.digest === detail.data.entry.currentVersionDigest
                        ? ' · current'
                        : ''}
                    </p>
                    {version.declaration.kind === 'stdio' ? (
                      <dl>
                        <dt>Retained stdio command</dt>
                        <dd className="whitespace-pre-wrap">
                          <code>{redactSecretShapedText(version.declaration.command)}</code>
                        </dd>
                        <dt>Arguments</dt>
                        <dd>
                          <code>
                            {JSON.stringify(version.declaration.args.map(redactSecretShapedText))}
                          </code>
                        </dd>
                      </dl>
                    ) : null}
                  </div>
                </ListRow>
              ))}
            </Card>
          ) : null}
        </div>
      )}
    </Page>
  );
}
