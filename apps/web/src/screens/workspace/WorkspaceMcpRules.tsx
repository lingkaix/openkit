import type { ConfigReadSet, OperationOutput } from '@openkit/app-api-schemas';
import { useQueryClient } from '@tanstack/react-query';
import { defineForm } from '../../app/change-form';
import { useCoreClient } from '../../app/core-client';
import { DraftConflictNotice } from '../../app/DraftConflictNotice';
import { changeKey, useSentChanges } from '../../app/sent-change';
import { Button, EmptyState, ListRow, TextField } from '../../primitives';
import { compareFields } from '../settings/setting-forms';
import { AgentServerNotices, AgentServerUse, unknownAddition } from './AgentServerUse';
import { workspaceKeys } from './data';

type Catalog = OperationOutput<'catalog.read'>;
type Entry = Catalog['mcp'][number];
type Target = { workspaceId: string; mcpId: string };
type Binding = {
  readSet: ConfigReadSet;
  bindingRevision: Entry['bindingRevision'];
  enabled: boolean;
  schemaPolicy: Entry['schemaPolicy'];
  timeoutMs: Entry['timeoutMs'];
  allowedTools: string[];
};
type Empty = Record<string, never>;
type Workspace = { workspaceId: string };
export const catalogHome = (t: Workspace) => changeKey('catalog', t.workspaceId);
export const catalogResult = (t: Workspace) => workspaceKeys.catalog(t.workspaceId);
const path = (t: Target) => ['mcp', t.workspaceId, t.mcpId];
const binding = (t: Target) => [...path(t), 'binding'];
function tools(raw: string) {
  return raw
    .split(',')
    .map((tool) => tool.trim())
    .filter(Boolean);
}
function payload({ workspaceId, mcpId }: Target, b: Binding) {
  return {
    workspaceId,
    mcpId,
    expectedReadSet: b.readSet,
    bindingRevision: b.bindingRevision,
    schemaPolicy: b.schemaPolicy ?? 'tracking',
    timeoutMs: b.timeoutMs ?? 60000,
    enabled: b.enabled,
    allowedTools: b.allowedTools,
  };
}
const common = { result: catalogResult, home: catalogHome };
const rules = defineForm<Target, { allowed: string }, Binding>()({
  ...common,
  id: 'mcp.rules',
  operation: 'catalog.mcp-binding',
  labels: { allowed: 'Configured tools' },
  overwrites: true,
  identity: binding,
  things: (t) => [binding(t)],
  words: (t) => `the rules for ${t.mcpId} were saved`,
  refusal: "Couldn't save the configured tools.",
  input: (t, v, b) => ({ ...payload(t, b.revision), allowedTools: tools(v.allowed) }),
});
function switchBinding(enabled: boolean) {
  const stop = enabled ? {} : { alsoBlocks: (t: Target) => [binding(t)] };
  return defineForm<Target, Empty, Binding>()({
    ...common,
    ...stop,
    id: enabled ? 'mcp.enable' : 'mcp.disable',
    operation: 'catalog.mcp-binding',
    labels: {},
    identity: binding,
    things: (t) => [enabled ? binding(t) : ['disable', ...binding(t)]],
    words: (t) => t.mcpId + (enabled ? ' was enabled' : ' was disabled'),
    refusal: "Couldn't update that MCP server.",
    input: (t, _, b) => ({ ...payload(t, b.revision), enabled }),
  });
}
const enable = switchBinding(true),
  disable = switchBinding(false);
const selectVersion = defineForm<
  Target & { digest: string },
  Empty,
  { readSet: ConfigReadSet; current: Entry['currentVersionDigest'] }
>()({
  ...common,
  id: 'catalog.mcp-select',
  operation: 'catalog.mcp-select',
  labels: {},
  identity: (t) => [...path(t), t.digest],
  things: (t) => [[...path(t), 'default']],
  words: (t) => `the default version of ${t.mcpId} was changed`,
  refusal: "Couldn't select that MCP version.",
  input: (t, _, b) => ({
    ...t,
    expectedReadSet: b.revision.readSet,
    expectedCurrentDigest: b.revision.current,
  }),
});
const blank = { id: '', displayName: '', endpoint: '', allowed: '' };
const create = defineForm<Workspace, typeof blank, ConfigReadSet>()({
  risk: 'duplicate' as const,
  ...common,
  id: 'catalog.mcp-create',
  operation: 'catalog.mcp-create',
  editableTarget: true,
  labels: {
    id: 'Id',
    displayName: 'Display name',
    endpoint: 'Endpoint',
    allowed: 'Configured tools',
  },
  identity: (t) => [t.workspaceId],
  things: (t, v) => [path({ ...t, mcpId: v.id.trim() })],
  words: 'the MCP server was created',
  refusal: "Couldn't create that MCP configuration.",
  input: (t, v, b) => ({
    ...t,
    id: v.id.trim(),
    displayName: v.displayName.trim(),
    declaration: { kind: 'http', endpoint: v.endpoint.trim() },
    allowedTools: tools(v.allowed),
    expectedReadSet: b.revision,
  }),
});

/** The switch uses the observed binding even when a different list of tools is being edited. */
export function WorkspaceMcpRules({
  workspaceId,
  summary,
  blocked,
  failed,
}: {
  workspaceId: string;
  summary: Catalog;
  blocked: boolean;
  failed?: boolean;
}) {
  const changes = useSentChanges(useCoreClient());
  const cache = useQueryClient();
  const { readSet } = summary;
  const add = changes.forms.bind(
    create,
    { workspaceId },
    { revision: readSet, values: blank },
    cache
  );
  const { id, displayName, endpoint, allowed } = add.values;
  return (
    <>
      <AgentServerNotices workspaceId={workspaceId} shared={false} servers={summary.mcp} />
      {summary.mcp.length ? (
        summary.mcp.map((server) => {
          if (unknownAddition(changes, workspaceId, false, server.id)) return null;
          const t = { workspaceId, mcpId: server.id };
          const { bindingRevision, enabled, schemaPolicy, timeoutMs, allowedTools } = server;
          const revision = {
            readSet,
            bindingRevision,
            enabled,
            schemaPolicy,
            timeoutMs,
            allowedTools,
          };
          const toggle = changes.forms.bind(
            enabled ? disable : enable,
            t,
            { revision, values: {} },
            cache
          );
          const current = { allowed: allowedTools.join(', ') };
          const edit = changes.forms.bind(rules, t, { revision, values: current }, cache);
          return (
            <div key={server.id} className="flex flex-col gap-2">
              <ListRow>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-bold text-fg-strong">{server.displayName}</p>
                  <p className="text-xs text-fg-muted">
                    {server.transportKind ?? 'unconfigured'} · {enabled ? 'enabled' : 'inactive'}
                  </p>
                </div>
                <Button
                  size="sm"
                  isDisabled={blocked || !toggle.send}
                  onPress={() => void toggle.send?.()}
                >
                  {enabled ? 'Disable' : 'Enable'}
                </Button>
              </ListRow>
              {enabled && (
                <AgentServerUse
                  workspaceId={workspaceId}
                  server={server}
                  blocked={blocked}
                  failed={failed}
                />
              )}
              <section
                data-held={edit.locked}
                aria-label={`${server.displayName} configured tools`}
                className="flex flex-col gap-3"
              >
                <p className="text-xs text-fg-muted">
                  Save changes only after review. Listing a tool here configures the connection;
                  Policy still decides whether a call may run.
                </p>
                <TextField
                  label={`${server.displayName} configured tools`}
                  description={`Current configured tools: ${current.allowed || 'None'}`}
                  value={edit.values.allowed}
                  onChange={(allowed) => edit.edit({ allowed })}
                  isDisabled={blocked || !edit.editable}
                />
                <DraftConflictNotice
                  form={edit}
                  label="Review configured tools"
                  {...compareFields(edit.written, rules.labels, current, edit.values)}
                />
                <Button
                  size="sm"
                  isDisabled={blocked || !edit.send || !tools(edit.values.allowed).length}
                  onPress={() => void edit.send?.()}
                >
                  Save {server.displayName} configured tools
                </Button>
                {edit.state?.phase === 'confirmed' ? (
                  <p role="status">Configured tools saved.</p>
                ) : null}
              </section>
              {(server.versions ?? []).map(({ digest }) => {
                const current = server.currentVersionDigest;
                const pick = changes.forms.bind(
                  selectVersion,
                  { ...t, digest },
                  { revision: { readSet, current }, values: {} },
                  cache
                );
                return (
                  <Button
                    key={digest}
                    size="sm"
                    isDisabled={blocked || !pick.send || digest === current}
                    onPress={() => void pick.send?.()}
                  >
                    {digest === current ? 'Current ' : 'Select '}
                    {digest.slice(7, 15)}
                  </Button>
                );
              })}
            </div>
          );
        })
      ) : (
        <EmptyState
          icon="connect"
          title="No MCP servers"
          hint="Add a configuration, then enable it when ready."
        />
      )}
      <div className="flex flex-col gap-3 pt-3" data-held={add.locked}>
        <TextField
          label="Id"
          value={id}
          onChange={(id) => add.edit({ id })}
          placeholder="echo"
          isDisabled={blocked || !add.editable}
        />
        <TextField
          label="Display name"
          value={displayName}
          onChange={(displayName) => add.edit({ displayName })}
          placeholder="Echo"
          isDisabled={blocked || !add.editable}
        />
        <TextField
          label="Endpoint"
          value={endpoint}
          onChange={(endpoint) => add.edit({ endpoint })}
          placeholder="https://example.invalid/mcp"
          isDisabled={blocked || !add.editable}
        />
        <TextField
          label="Configured tools"
          value={allowed}
          onChange={(allowed) => add.edit({ allowed })}
          placeholder="echo"
          description="Comma-separated tool names offered by this server. Policy still decides each call."
          isDisabled={blocked || !add.editable}
        />
        <Button
          size="sm"
          isDisabled={
            blocked ||
            !add.send ||
            !id.trim() ||
            !displayName.trim() ||
            !endpoint.trim() ||
            !tools(allowed).length
          }
          onPress={() => void add.send?.()}
        >
          Add inactive configuration
        </Button>
      </div>
    </>
  );
}
