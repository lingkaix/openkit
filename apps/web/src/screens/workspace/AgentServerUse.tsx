import { useIsFetching, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ChangeStatus } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { changeKey, type Output, type SentChanges, useSentChanges } from '../../app/sent-change';
import {
  Button,
  Dialog,
  DialogFooter,
  InlineAlert,
  isObservedAccessDenied,
  Modal,
  Picker,
} from '../../primitives';
import {
  type ConfigSource,
  configKeyId,
  configSourceFromRead,
  formatConfigDocument,
  prepareDocument,
  sameConfigKey,
  workspaceConfigKey,
} from '../settings/config-draft';
import { useAgents, workspaceKeys } from './data';

type Server =
  | Output<'catalog.read'>['mcp'][number]
  | Output<'catalog.shared-mcp-list'>['items'][number];

/** A shadowed shared row never represents usage of a local server of the same name. */
export function serverOn(server: Server) {
  return (
    server.enabled &&
    (!('shadowed' in server) ||
      (!server.shadowed && !server.disabled && server.availability !== 'removed'))
  );
}
type Selection = {
  workspaceId: string;
  serverId: string;
  serverName: string;
  agentId: string;
  name: string;
  shared: boolean;
};
const settings = (workspaceId: string) => workspaceConfigKey(workspaceId, 'workspace.settings');
const sourceKey = (workspaceId: string) => [
  'settings',
  'configuration',
  'entity',
  configKeyId(settings(workspaceId)),
];
const home = (workspaceId: string, shared: boolean) =>
  changeKey('agent-server', workspaceId, shared ? 'shared' : 'local');

/** Only the Workspace entry applies across profiles. Never copy the projected default into it. */
function entries(source: ConfigSource) {
  const agents = source.document?.agents ?? [];
  if (
    !Array.isArray(agents) ||
    agents.some(
      (entry) =>
        typeof entry?.agentId !== 'string' || (entry.mcp !== undefined && !Array.isArray(entry.mcp))
    )
  )
    throw new Error('Invalid Workspace Agent settings.');
  return agents as { agentId: string; mcp?: { id: string }[] }[];
}

const addServer = defineForm<Selection, Record<string, never>, ConfigSource>()({
  id: 'agent.add-server',
  operation: 'config.apply',
  labels: {},
  identity: (t) => [t.workspaceId, t.serverId],
  things: (t) => [
    [configKeyId(settings(t.workspaceId))],
    t.shared
      ? ['shared-mcp', t.workspaceId, t.serverId]
      : ['mcp', t.workspaceId, t.serverId, 'binding'],
  ],
  home: (t) => home(t.workspaceId, t.shared),
  reference: (t) => t.serverId,
  verb: (t) => t.serverName,
  context: (t) => t.name,
  words: (t) => `${t.name} was added`,
  refusal: 'The Agent settings were not saved. Check the Workspace and try again.',
  // The unanswered row replaces the editor, so the settings read must also work without it.
  result: ({ workspaceId, shared }) => ({
    all: [
      {
        queryKey: sourceKey(workspaceId),
        queryFn: (signal, client) =>
          client.operations['config.read']({ key: settings(workspaceId) }, { signal }),
      },
      shared ? workspaceKeys.sharedMcp(workspaceId) : workspaceKeys.catalog(workspaceId),
    ],
  }),
  input: ({ agentId, serverId }, _, { revision: source }, _id, _preview, validate) => {
    const agents = [...entries(source)];
    const index = agents.findIndex((entry) => entry.agentId === agentId);
    const entry = agents[index];
    agents[index < 0 ? agents.length : index] = {
      ...entry,
      agentId,
      mcp: [...(entry?.mcp ?? []), { id: serverId }],
    };
    const text = formatConfigDocument({ schemaVersion: 2, ...source.document, agents });
    return prepareDocument(
      { source, key: source.key, text, remove: false },
      'Add a tool server to a Workspace Agent',
      validate
    );
  },
});

/** A lost settings answer has one row, not an additional copy of the editable connection. */
export function unknownAddition(
  changes: SentChanges,
  workspaceId: string,
  shared: boolean,
  serverId: string
) {
  return changes
    .read()
    .some(
      (state) =>
        state.home === home(workspaceId, shared) &&
        state.reference === serverId &&
        (state.phase === 'unknown' || state.phase === 'checking')
    );
}

function currentUse(agents: NonNullable<Server['usedByAgents']>) {
  return agents.length
    ? `On. Used by default by ${agents.map((a) => a.name).join(', ')}.`
    : 'On, but no Agent uses it by default.';
}

/** The binding succeeded independently. A settings read never proves who made a change. */
export function AgentServerNotices({
  workspaceId,
  shared,
  serverId,
  servers,
}: {
  workspaceId: string;
  shared: boolean;
  serverId?: string;
  servers?: readonly Server[];
}) {
  const changes = useSentChanges(useCoreClient());
  return changes
    .read()
    .filter(
      (state) =>
        state.home === home(workspaceId, shared) && (!serverId || state.reference === serverId)
    )
    .map((state) => {
      if (state.phase !== 'unknown' && state.phase !== 'checking')
        return <ChangeStatus key={state.id} changes={changes} state={state} />;
      const server = servers?.find((row) => row.id === state.reference);
      return (
        <div key={state.id} role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          {!serverId && <strong>{server?.displayName ?? state.verb}</strong>}
          <p>
            {!servers || (server && serverOn(server)) ? 'The server is on. ' : ''}We can't tell
            whether {String(state.context)} was added.
          </p>
          <Modal
            trigger={<Button size="sm">Check again</Button>}
            onOpenChange={(open) => {
              if (open) void changes.readAgain(state);
            }}
          >
            <Dialog title="Current Agent settings" closeLabel="Close current Agent settings">
              <p role="status">
                {state.phase === 'checking' || !state.looked
                  ? 'Checking…'
                  : state.checkFailed || !server
                    ? 'Could not check current use.'
                    : !serverOn(server)
                      ? 'This server is off.'
                      : server.usedByAgents
                        ? currentUse(server.usedByAgents)
                        : "We can't tell which Agents use it."}
              </p>
              <DialogFooter>
                <Button
                  variant="secondary"
                  isDisabled={state.phase === 'checking'}
                  onPress={() => changes.leave(state)}
                >
                  Leave it
                </Button>
              </DialogFooter>
            </Dialog>
          </Modal>
        </div>
      );
    });
}

/** Current default usage and the separate, explicit choice for all profiles. */
export function AgentServerUse({
  workspaceId,
  server,
  blocked,
  shared = false,
  forAgent,
  failed = false,
}: {
  workspaceId: string;
  server: Server;
  blocked: boolean;
  shared?: boolean;
  forAgent?: string;
  failed?: boolean;
}) {
  const cache = useQueryClient();
  const queryKey = shared
    ? workspaceKeys.sharedMcp(workspaceId)
    : workspaceKeys.catalog(workspaceId);
  const reading = useIsFetching({ queryKey });
  const usage = failed ? undefined : server.usedByAgents;
  if (!usage)
    return (
      <InlineAlert
        variant="notice"
        message="On. We can't tell which Agents use it."
        onRetry={() => void cache.invalidateQueries({ queryKey })}
      />
    );
  return (
    <div className="flex min-w-0 flex-col gap-2 text-sm">
      <p className="break-words">
        {reading ? 'Checking current use…' : currentUse(usage)}
        {!reading && !forAgent && !usage.length && ' Choose the Agent that should use it.'}
      </p>
      <AgentChoice
        key={changeKey(workspaceId, server.id, forAgent ?? '')}
        workspaceId={workspaceId}
        server={server}
        shared={shared}
        blocked={blocked}
        forAgent={forAgent}
      />
    </div>
  );
}

function AgentChoice({
  workspaceId,
  server,
  shared,
  blocked,
  forAgent,
}: {
  workspaceId: string;
  server: Server;
  shared: boolean;
  blocked: boolean;
  forAgent?: string;
}) {
  const serverId = server.id;
  const client = useCoreClient();
  const cache = useQueryClient();
  const changes = useSentChanges(client);
  const { checking, failed } = useConnection();
  const [selected, setSelected] = useState<string>();
  const agents = useAgents(workspaceId);
  const read = useQuery({
    queryKey: sourceKey(workspaceId),
    retry: false,
    gcTime: 0,
    queryFn: ({ signal }) =>
      client.operations['config.read']({ key: settings(workspaceId) }, { signal }),
    select: (raw) => {
      if (!sameConfigKey(raw.key, settings(workspaceId)) || !raw.readSet)
        throw new Error('Workspace settings unavailable.');
      const source = configSourceFromRead(raw);
      return { source, bindings: entries(source) };
    },
  });
  if (isObservedAccessDenied(read.error) || agents.kind === 'denied')
    return <p>Ask a person who may configure this Workspace.</p>;
  if (read.isError || agents.kind === 'failed' || (agents.kind === 'observed' && agents.retained))
    return (
      <InlineAlert
        message="Couldn't check the Agent settings."
        onRetry={() => {
          void read.refetch();
          void agents.refetch();
        }}
      />
    );
  if (!read.isSuccess || agents.kind !== 'observed') return <p>Checking Agent settings…</p>;
  const { source, bindings } = read.data;
  const choices = agents.data.filter(
    (agent) =>
      agent.status !== 'disabled' &&
      !bindings.some(
        (entry) => entry.agentId === agent.id && entry.mcp?.some((server) => server.id === serverId)
      )
  );
  const id = forAgent ?? selected ?? source.document?.defaultAgentId;
  const agent = choices.find((item) => item.id === id);
  const form =
    agent &&
    changes.forms.bind(
      addServer,
      {
        workspaceId,
        serverId,
        serverName: server.displayName,
        shared,
        agentId: agent.id,
        name: agent.name,
      },
      { revision: source, values: {} },
      cache
    );
  const busy = blocked || checking || failed || read.isFetching || agents.isFetching;
  return (
    <div className="flex flex-wrap items-end gap-2">
      {!forAgent && choices.length > (agent ? 1 : 0) && (
        <Picker
          label="Agent"
          items={choices.map(({ id, name }) => ({ id, label: name }))}
          selectedKey={agent?.id ?? null}
          onSelectionChange={(key) => setSelected(key == null ? undefined : String(key))}
          isDisabled={busy || form?.locked}
        />
      )}
      {agent && (
        <Button
          size="sm"
          variant={server.usedByAgents?.length ? 'secondary' : 'accent'}
          isDisabled={busy || !form?.send}
          onPress={() => void form?.send?.()}
        >
          Add it to {agent.name} for everyone here
        </Button>
      )}
      {agent && <p className="text-xs text-fg-muted">It applies from the next run.</p>}
    </div>
  );
}
