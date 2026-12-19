import { type OperationInput, SERVER_MCP_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient, createRequestId } from '@openkit/core-client';
import { useMutation, useQuery } from '@tanstack/react-query';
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
  Picker,
  Skeleton,
  TextField,
} from '../../primitives';
import { McpDiscoveryPreview } from './McpDiscoveryPreview';
import { redactSecretShapedText } from './secret-safe';

type Definitions = typeof SERVER_MCP_OPERATION_DEFINITIONS;
type MutationId = Extract<keyof Definitions, `administration.server-mcp-${string}`>;
type Mutation = { [K in MutationId]: { operation: K; input: OperationInput<K> } }[MutationId];
type Run = <K extends MutationId>(operation: K, input: OperationInput<K>) => void;
type HttpBinding = NonNullable<
  OperationInput<'administration.server-mcp-update-binding'>['credentialBindings']
>[number];
type Detail = Awaited<ReturnType<CoreClient['operations']['administration.server-mcp-read']>>;
/** Parse explicit comma-separated tool names without inventing an allowlist. */
function tools(value: string) {
  return [
    ...new Set(
      value
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean)
    ),
  ];
}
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
/** Configure Server-owned MCP supply through the current administrator's typed operations. */
export function SharedMcpScreen() {
  const client = useCoreClient();
  const connection = useConnection();
  const [selected, setSelected] = useState<string | null>(null);
  const [newId, setNewId] = useState('');
  const [newName, setNewName] = useState('');
  const [newEndpoint, setNewEndpoint] = useState('');
  const [newTools, setNewTools] = useState('');
  const [validationError, setValidationError] = useState(false);
  const [previewPending, setPreviewPending] = useState(false);
  const [previewFailure, setPreviewFailure] = useState<number | null>(null);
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
  const detail = useQuery({
    queryKey: ['settings', 'shared-mcp', selected],
    enabled: !!selected && !supply.isError,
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
  const action = useMutation({
    mutationFn: async (write: Mutation) => {
      try {
        await client.operations[write.operation](write.input as never);
      } catch (error) {
        throw safeFailure(error);
      }
    },
    retry: false,
    onSuccess: async () => {
      await supply.refetch();
      if (selected) await detail.refetch();
    },
  });
  /** Validate before a cache entry can retain the draft, including common pasted credential shapes. */
  const run: Run = (operation, input) => {
    const bytes = JSON.stringify(input);
    const parsed = SERVER_MCP_OPERATION_DEFINITIONS[operation].inputSchema.safeParse(input);
    if (
      !SERVER_MCP_OPERATION_DEFINITIONS[operation].mutating ||
      redactSecretShapedText(bytes) !== bytes ||
      !parsed.success
    ) {
      setValidationError(true);
      return;
    }
    setValidationError(false);
    action.mutate({ operation, input: parsed.data } as Mutation);
  };
  const busy =
    connection.checking ||
    connection.failed ||
    supply.isFetching ||
    detail.isFetching ||
    action.isPending;
  const previewBlocked =
    busy || supply.isError || detail.isError || action.isError || previewFailure !== null;
  const blocked = previewBlocked || previewPending;
  const accessDenied =
    [supply.error, detail.error, action.error].some(denied) ||
    previewFailure === 401 ||
    previewFailure === 403;
  /** Explicit read after an uncertain write; this never repeats the write. */
  async function refresh() {
    const currentSupply = await supply.refetch();
    if (!currentSupply.isSuccess) return;
    if (selected) {
      const currentDetail = await detail.refetch();
      if (!currentDetail.isSuccess) return;
    }
    action.reset();
    setPreviewFailure(null);
  }
  return (
    <Page>
      <PageHeader
        eyebrow="Administration"
        title="Shared MCP"
        subtitle="Configure Server supply. Workspaces keep their own selection, disablement and mutable server data."
      />
      {connection.failed ? (
        <InlineAlert message="Disconnected. Changes are unavailable." onRetry={connection.retry} />
      ) : null}
      <Button isDisabled={busy || previewPending} onPress={() => void refresh()}>
        Reload current configuration
      </Button>
      {accessDenied ? (
        <EmptyState
          icon="key"
          title="Shared MCP administration access denied"
          hint="Current deployment-administrator authority is required."
        />
      ) : supply.isLoading ? (
        <Skeleton lines={6} />
      ) : supply.isError ? (
        <InlineAlert message="Couldn't read current Server supply." />
      ) : (
        <div className="flex flex-col gap-6">
          {validationError ? (
            <InlineAlert message="Check configuration fields. No change was sent. Use Vault for credential material." />
          ) : null}
          {previewFailure !== null ? (
            <InlineAlert
              message={
                previewFailure === 409
                  ? 'Discovery requires inspection. Configuration may be stale or cleanup unconfirmed. Inspect before another invocation. Reload current configuration only reads configuration and does not prove cleanup. Any new preview must be deliberate and may contact upstream again.'
                  : 'Discovery failed or its connection or cleanup outcome is unknown. Inspect before another invocation. Reload current configuration only reads configuration and does not prove cleanup. Any new preview must be deliberate and may contact upstream again.'
              }
            />
          ) : null}
          {action.isError ? (
            <InlineAlert message="The change failed or its outcome is unknown. Your draft is kept. Inspect current state with Reload current configuration before another change." />
          ) : null}
          {action.isSuccess ? (
            <p role="status" className="text-sm text-fg-muted">
              Change accepted. Inspect the current read below; this does not prove a tool call.
            </p>
          ) : null}
          <Card className="flex flex-col gap-3">
            <h2 className="text-sm font-bold text-fg">Server supply</h2>
            {supply.data?.entries.length ? (
              supply.data.entries.map((entry) => (
                <ListRow key={entry.id} className="flex-wrap">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-bold text-fg">{entry.displayName}</p>
                    <p className="text-xs text-fg-muted">
                      {entry.id} ·{' '}
                      {entry.availability === 'removed'
                        ? 'removed; history retained'
                        : entry.enabled
                          ? 'enabled for selection'
                          : 'inactive'}
                    </p>
                    {entry.inactive ? (
                      <p className="text-xs text-fg-muted">{entry.inactive.instruction}</p>
                    ) : null}
                  </div>
                  <Button
                    size="sm"
                    isDisabled={busy || previewPending || action.isError || previewFailure !== null}
                    onPress={() => {
                      action.reset();
                      setSelected(entry.id);
                    }}
                  >
                    Configure {entry.displayName}
                  </Button>
                </ListRow>
              ))
            ) : (
              <EmptyState
                icon="connect"
                title="No shared MCP servers"
                hint="Add an inactive configuration below."
              />
            )}
          </Card>
          {selected && detail.isLoading ? <Skeleton lines={5} /> : null}
          {selected && detail.isError ? (
            <InlineAlert message="Couldn't read the selected configuration. Reload before changing it." />
          ) : null}
          {selected && detail.data && !detail.data.entry.inactive && !detail.isError ? (
            <McpDiscoveryPreview
              key={`preview:${selected}:${detail.dataUpdatedAt}`}
              data={detail.data}
              blocked={previewBlocked}
              onFailure={setPreviewFailure}
              onBusyChange={setPreviewPending}
            />
          ) : null}
          {selected && detail.data && !detail.isError ? (
            <McpEditor
              key={`${selected}:${detail.dataUpdatedAt}`}
              data={detail.data}
              blocked={blocked}
              run={run}
            />
          ) : null}
          <Card className="flex flex-col gap-3">
            <h2 className="text-sm font-bold text-fg">Add shared configuration</h2>
            <TextField label="New MCP id" value={newId} onChange={setNewId} isDisabled={blocked} />
            <TextField
              label="New display name"
              value={newName}
              onChange={setNewName}
              isDisabled={blocked}
            />
            <TextField
              label="New HTTP endpoint"
              value={newEndpoint}
              onChange={setNewEndpoint}
              isDisabled={blocked}
            />
            <TextField
              label="New allowed tools"
              description="Comma-separated exact tool names, or leave empty for inactive discovery with no binding. Configuration does not discover or call tools."
              value={newTools}
              onChange={setNewTools}
              isDisabled={blocked}
            />
            <Button
              isDisabled={blocked || !newId.trim() || !newName.trim() || !newEndpoint.trim()}
              onPress={() =>
                run('administration.server-mcp-create', {
                  id: newId.trim(),
                  displayName: newName.trim(),
                  allowedTools: tools(newTools),
                  expectedRevision: supply.data?.revision ?? 0,
                  requestId: createRequestId(),
                  declaration: { kind: 'http', endpoint: newEndpoint.trim() },
                })
              }
            >
              Add inactive shared configuration
            </Button>
            <p className="text-xs text-fg-muted">
              New supply is disabled. Credential material belongs in Vault administration. This form
              makes no upstream connection.
            </p>
          </Card>
        </div>
      )}
    </Page>
  );
}
/** Keep an exact read's editable draft until a deliberate reread or completed mutation. */
function McpEditor({ data, blocked, run }: { data: Detail; blocked: boolean; run: Run }) {
  const { entry } = data;
  const selected = data.versions.find(
    (version) => version.digest === entry.currentVersionDigest
  )?.declaration;
  const [allowed, setAllowed] = useState(entry.allowedTools.join(', '));
  const [schemaPolicy, setSchemaPolicy] = useState(entry.schemaPolicy ?? 'tracking');
  const [pin, setPin] = useState(data.pinnedSchemaSnapshotId ?? '');
  const [timeout, setTimeout] = useState(String(entry.timeoutMs ?? 60000));
  const [endpoint, setEndpoint] = useState(selected?.kind === 'http' ? selected.endpoint : '');
  const [bindings, setBindings] = useState(data.credentialBindings);
  const [bindingsChanged, setBindingsChanged] = useState(false);
  const [slot, setSlot] = useState('');
  const [grant, setGrant] = useState('');
  const [sinkName, setSinkName] = useState('');
  const [sinkKind, setSinkKind] = useState('header');
  const [presentation, setPresentation] = useState('raw');
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const httpBindings = bindings.every(
    (binding): binding is HttpBinding => binding.sink.kind !== 'env'
  );
  const invalid =
    (bindingsChanged && !httpBindings) ||
    !tools(allowed).length ||
    !Number.isInteger(Number(timeout)) ||
    Number(timeout) <= 0 ||
    Number(timeout) > 2147483647 ||
    (schemaPolicy === 'pinned' && !pin.trim());
  const unavailable = blocked || !!entry.inactive || entry.availability === 'removed';
  /** Preserve omitted credential bindings unless the user explicitly edits their full list. */
  function save(enabled: boolean) {
    run('administration.server-mcp-update-binding', {
      mcpId: entry.id,
      expectedRevision: data.revision,
      bindingRevision: entry.bindingRevision,
      requestId: createRequestId(),
      allowedTools: tools(allowed),
      enabled,
      schemaPolicy: schemaPolicy as 'tracking' | 'pinned',
      timeoutMs: Number(timeout),
      ...(schemaPolicy === 'pinned' ? { pinnedSchemaSnapshotId: pin.trim() } : {}),
      ...(bindingsChanged && httpBindings ? { credentialBindings: bindings } : {}),
    });
  }
  return (
    <Card className="flex flex-col gap-3">
      <h2 className="text-sm font-bold text-fg">Configure {entry.displayName}</h2>
      <p className="text-xs text-fg-muted">
        Catalog revision {data.revision} · Binding revision {entry.bindingRevision}
      </p>
      <TextField
        label="Allowed tools"
        value={allowed}
        onChange={setAllowed}
        isDisabled={unavailable}
      />
      <TextField
        label="Timeout (milliseconds)"
        value={timeout}
        onChange={setTimeout}
        isDisabled={unavailable}
      />
      <Picker
        label="Schema policy"
        selectedKey={schemaPolicy}
        onSelectionChange={(key) => setSchemaPolicy(key === 'pinned' ? 'pinned' : 'tracking')}
        items={[
          { id: 'tracking', label: 'Track current schema' },
          { id: 'pinned', label: 'Require exact schema snapshot' },
        ]}
        isDisabled={unavailable}
      />
      {schemaPolicy === 'pinned' ? (
        <TextField
          label="Pinned schema snapshot id"
          value={pin}
          onChange={setPin}
          isDisabled={unavailable}
        />
      ) : null}
      <h3 className="text-sm font-bold text-fg">Credential grant bindings</h3>
      <p className="text-xs text-fg-muted">
        Use an existing Server MCP Vault grant issued through the administrator CLI. Enter no secret
        material. Saving an edited list explicitly replaces the current bindings.
      </p>
      {bindings.map((binding, index) => (
        <ListRow key={binding.slot} className="flex-wrap">
          <p className="min-w-0 flex-1 text-xs text-fg-muted">
            {binding.slot} · {binding.sink.kind}: {binding.sink.name} · {binding.vaultGrantId} ·{' '}
            {binding.presentation ?? 'raw'}
          </p>
          <Button
            size="sm"
            isDisabled={unavailable}
            onPress={() => {
              setBindings(bindings.filter((_, position) => index !== position));
              setBindingsChanged(true);
            }}
          >
            Remove binding {binding.slot}
          </Button>
        </ListRow>
      ))}
      <TextField label="Credential slot" value={slot} onChange={setSlot} isDisabled={unavailable} />
      <TextField
        label="Server MCP grant id"
        value={grant}
        onChange={setGrant}
        isDisabled={unavailable}
      />
      <Picker
        label="Credential sink"
        selectedKey={sinkKind}
        onSelectionChange={(key) => setSinkKind(String(key))}
        items={[
          { id: 'header', label: 'HTTP header' },
          { id: 'query', label: 'HTTP query parameter' },
        ]}
        isDisabled={unavailable}
      />
      <TextField
        label="Sink name"
        value={sinkName}
        onChange={setSinkName}
        isDisabled={unavailable}
      />
      <Picker
        label="Credential presentation"
        selectedKey={presentation}
        onSelectionChange={(key) => setPresentation(String(key))}
        items={[
          { id: 'raw', label: 'Raw' },
          { id: 'bearer', label: 'Bearer Authorization' },
        ]}
        isDisabled={unavailable}
      />
      <Button
        isDisabled={
          unavailable ||
          !slot.trim() ||
          !grant.trim() ||
          !sinkName.trim() ||
          bindings.some((binding) => binding.slot === slot.trim())
        }
        onPress={() => {
          setBindings([
            ...bindings,
            {
              slot: slot.trim(),
              vaultGrantId: grant.trim(),
              sink: { kind: sinkKind as 'header' | 'query', name: sinkName.trim() },
              presentation: presentation as 'raw' | 'bearer',
            },
          ]);
          setBindingsChanged(true);
          setSlot('');
          setGrant('');
          setSinkName('');
        }}
      >
        Add grant binding to draft
      </Button>
      <div className="flex flex-wrap gap-2">
        <Button isDisabled={unavailable || invalid} onPress={() => save(entry.enabled)}>
          Save binding
        </Button>
        <Button isDisabled={unavailable || invalid} onPress={() => save(!entry.enabled)}>
          {entry.enabled ? 'Disable shared supply' : 'Enable shared supply'}
        </Button>
      </div>
      <h3 className="text-sm font-bold text-fg">Immutable versions</h3>
      {data.versions.map((version) => (
        <ListRow key={version.digest} className="flex-wrap">
          <div className="min-w-0 flex-1 break-all text-xs text-fg-muted">
            <p>
              {version.digest} · {version.createdAt}
              {version.digest === entry.currentVersionDigest ? ' · current' : ''}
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
          <Button
            size="sm"
            isDisabled={
              unavailable ||
              version.declaration.kind !== 'http' ||
              version.digest === entry.currentVersionDigest
            }
            onPress={() =>
              run('administration.server-mcp-select-version', {
                mcpId: entry.id,
                digest: version.digest,
                expectedRevision: data.revision,
                requestId: createRequestId(),
              })
            }
          >
            Select version {version.digest}
          </Button>
        </ListRow>
      ))}
      {selected?.kind === 'http' ? (
        <>
          <TextField
            label="Version HTTP endpoint"
            value={endpoint}
            onChange={setEndpoint}
            isDisabled={unavailable}
          />
          <Button
            isDisabled={unavailable || invalid || !endpoint.trim()}
            onPress={() =>
              run('administration.server-mcp-stage-version', {
                mcpId: entry.id,
                id: entry.id,
                displayName: entry.displayName,
                allowedTools: tools(allowed),
                expectedRevision: data.revision,
                requestId: createRequestId(),
                declaration: { ...selected, endpoint: endpoint.trim() },
              })
            }
          >
            Stage version without selecting
          </Button>
        </>
      ) : null}
      <p className="text-xs text-fg-muted">
        Staging preserves current selection and grants. Selecting a version does not prove upstream
        availability. Removal retains immutable history and consuming Workspace data.
      </p>
      <Button
        variant="secondary"
        isDisabled={unavailable}
        onPress={() => setConfirmRemoval(!confirmRemoval)}
      >
        {confirmRemoval ? 'Keep shared supply' : 'Review removal'}
      </Button>
      {confirmRemoval ? (
        <Button
          isDisabled={unavailable}
          onPress={() =>
            run('administration.server-mcp-remove', {
              mcpId: entry.id,
              expectedRevision: data.revision,
              requestId: createRequestId(),
            })
          }
        >
          Confirm removal of {entry.displayName}
        </Button>
      ) : null}
    </Card>
  );
}
