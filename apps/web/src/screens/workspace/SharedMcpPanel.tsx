import { ApiCallError } from '@openkit/core-client';
import { useQueryClient } from '@tanstack/react-query';
import { ChangeStatus } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { useCoreClient } from '../../app/core-client';
import { changeKey, currentList, type Output, useSentChanges } from '../../app/sent-change';
import { Button, Card, EmptyState, InlineAlert, ListRow, Skeleton } from '../../primitives';
import { AgentServerNotices, AgentServerUse, serverOn, unknownAddition } from './AgentServerUse';
import { useSharedMcp, workspaceKeys } from './data';

type Supply = Output<'catalog.shared-mcp-list'>;
type Server = { workspaceId: string; mcpId: string; name: string };
const sharedKey = workspaceKeys.sharedMcp;
const supplyHome = (w: string) => changeKey('shared-mcp', w);
const binding = (s: Server) => ['shared-mcp', s.workspaceId, s.mcpId];
function sharedChange(disabled: boolean) {
  const stop = disabled ? { alsoBlocks: (s: Server) => [binding(s)] } : {};
  return defineForm<Server, Record<string, never>, Supply['readSet']>()({
    ...stop,
    result: (t) => sharedKey(t.workspaceId),
    id: disabled ? 'shared.disable' : 'shared.restore',
    operation: 'catalog.shared-mcp-set-disabled',
    labels: {},
    identity: binding,
    things: (s) => [disabled ? ['disable', ...binding(s)] : binding(s)],
    home: (s) => supplyHome(s.workspaceId),
    words: (s) => s.name + (disabled ? ' was disabled here' : ' was restored here'),
    refusal: 'The shared supply change was refused.',
    input: ({ workspaceId, mcpId }, _, base) => ({
      workspaceId,
      mcpId,
      disabled,
      expectedReadSet: base.revision,
    }),
  });
}
const restore = sharedChange(false),
  disable = sharedChange(true);

/** Read and disable only the selected Workspace projection of administrator-owned MCP supply. */
export function SharedMcpPanel({
  workspaceId,
  blocked,
}: {
  workspaceId: string;
  blocked: boolean;
}) {
  const client = useCoreClient();
  const supply = useSharedMcp(workspaceId);
  const changes = useSentChanges(client);
  const cache = useQueryClient();
  const states = changes.read().filter((s) => s.home === supplyHome(workspaceId));
  const denied = supply.error instanceof ApiCallError && [401, 403].includes(supply.error.status);
  const busy = blocked || supply.isFetching;
  return (
    <Card className="flex flex-col gap-3">
      <h2 className="text-sm font-bold text-fg">Shared MCP servers</h2>
      <p className="text-xs text-fg-muted">
        Disabling a shared server affects only this Workspace. Each tool call still requires
        permission.
      </p>
      <Button size="sm" isDisabled={busy} onPress={() => void supply.refetch()}>
        Refresh shared supply
      </Button>
      {states.map((state) => (
        <ChangeStatus
          key={state.id}
          changes={changes}
          state={state}
          current={state.looked && currentList}
        />
      ))}
      <AgentServerNotices
        workspaceId={workspaceId}
        shared
        servers={supply.isSuccess ? supply.data.items : undefined}
      />
      {denied ? (
        <EmptyState
          icon="key"
          title="Shared supply access denied"
          hint="Current Workspace read or configuration authority is required."
        />
      ) : supply.isLoading ? (
        <Skeleton lines={3} />
      ) : supply.isError ? (
        <InlineAlert message="Couldn't read current shared supply. Refresh before changing it." />
      ) : supply.data?.items.length ? (
        supply.data.items.map((entry) => {
          if (unknownAddition(changes, workspaceId, true, entry.id)) return null;
          const command = changes.forms.bind(
            entry.disabled ? restore : disable,
            { workspaceId, mcpId: entry.id, name: entry.displayName },
            { revision: supply.data.readSet, values: {} },
            cache
          );
          return (
            <div key={entry.id} className="flex flex-col gap-2">
              <ListRow className="flex-wrap">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-bold text-fg">{entry.displayName}</p>
                  <p className="text-xs text-fg-muted">
                    {entry.id}
                    {entry.availability === 'removed'
                      ? ' · removed on Server'
                      : !entry.enabled
                        ? ' · inactive on Server'
                        : entry.disabled
                          ? ' · disabled here'
                          : null}
                  </p>
                  <p className="text-xs text-fg-muted">
                    Configured tools: {entry.allowedTools.join(', ') || 'none'}
                  </p>
                  {entry.shadowed ? (
                    <p className="text-xs text-fg-muted">
                      A local configuration or retained removal suppresses this shared server.
                      Resolve that local entry before shared supply can be used.
                    </p>
                  ) : null}
                </div>
                {!entry.shadowed && entry.availability !== 'removed' ? (
                  <Button
                    size="sm"
                    isDisabled={busy || !command.send}
                    onPress={() => void command.send?.()}
                  >
                    {entry.disabled
                      ? `Restore ${entry.displayName} here`
                      : `Disable ${entry.displayName} here`}
                  </Button>
                ) : null}
              </ListRow>
              {serverOn(entry) && (
                <AgentServerUse workspaceId={workspaceId} server={entry} blocked={busy} shared />
              )}
            </div>
          );
        })
      ) : (
        <EmptyState
          icon="connect"
          title="No shared MCP servers"
          hint="A deployment administrator can add shared supply."
        />
      )}
    </Card>
  );
}
