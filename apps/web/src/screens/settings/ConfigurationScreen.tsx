import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createScanner } from 'jsonc-parser';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Collection, Link, Tree, TreeItem, TreeItemContent } from 'react-aria-components';
import { useCoreClient } from '../../app/core-client';
import {
  ActionButton,
  Button,
  Card,
  CodeView,
  EmptyState,
  Icon,
  InlineAlert,
  Page,
  PageHeader,
  Picker,
  Skeleton,
  StatusLight,
  Switch,
} from '../../primitives';
import { applyConfirmedAgentConnectors, parseAgentConnectorSelection } from './agent-connectors';
import { useCurrentWorkspaceId, useWorkspaces } from './data';
import { useFileDraft } from './file-draft';

type RuntimeConfigFileList = Awaited<ReturnType<CoreClient['operations']['runtime.file-list']>>;
type RuntimeConfigFileSummary = RuntimeConfigFileList['files'][number];
type RuntimeConfigValidation = Awaited<ReturnType<CoreClient['operations']['runtime.validate']>>;
type RuntimeConfigReload = Awaited<ReturnType<CoreClient['operations']['runtime.reload']>>;

/** One relative-path entry in the authorized configuration tree. */
interface ConfigTreeNode {
  id: string;
  name: string;
  children: ConfigTreeNode[];
  file: RuntimeConfigFileSummary | null;
}

/** Mutable folder used only while assembling the relative-path tree. */
interface MutableConfigTreeNode {
  name: string;
  children: Map<string, MutableConfigTreeNode>;
  file: RuntimeConfigFileSummary | null;
}

/** Deployment-admin source editor over the existing unified runtime-config API. */
export function ConfigurationScreen() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const [filesVisible, setFilesVisible] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const files = useQuery({
    queryKey: ['settings', 'configuration', 'files'],
    queryFn: () => client.operations['runtime.file-list']({}),
    gcTime: 0,
    retry: false,
  });

  useEffect(() => {
    if (!selectedId) setSelectedId(files.data?.files[0]?.id ?? null);
  }, [files.data?.files, selectedId]);

  const editor = useFileDraft(
    client,
    selectedId,
    ['settings', 'configuration', 'file', selectedId],
    (content) => content,
    (_, value) => value
  );
  const { read: file, current, save: saveFile } = editor;
  const listed = files.data?.files.find((file) => file.id === selectedId);
  const selectedFile = current?.base.file ?? listed;
  const draft = current?.value ?? '';
  // Until the write settles, typing the original text can itself be an edit of the submission.
  const dirty =
    saveFile.isPending || Boolean(editor.issue) || draft !== (current?.base.content ?? '');
  const validateDraft = useMutation({
    mutationFn: () =>
      client.operations['runtime.validate']({
        files: [{ id: selectedId as string, content: draft }],
        mode: 'safe',
      }),
  });
  const validation =
    validateDraft.data ?? (!dirty || !saveFile.data?.revision ? saveFile.data?.checked : null);
  const cannotSave = !listed || !dirty || editor.blocked || validateDraft.isPending;
  function save() {
    if (cannotSave) return;
    validateDraft.reset();
    editor.submit(() => {
      void queryClient.invalidateQueries({ queryKey: ['settings', 'configuration', 'files'] });
    });
  }
  const applyConfiguration = useMutation({
    mutationFn: () => client.operations['runtime.reload']({ dryRun: false, mode: 'safe' }),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ['settings', 'configuration', 'connector-worker-check'],
      });
    },
  });
  const cannotApply = !listed || dirty || editor.blocked || applyConfiguration.isPending;
  const tree = useMemo(() => buildConfigTree(files.data?.files ?? []), [files.data?.files]);

  /** Opens another file only after resolving any unsaved draft. */
  function selectFile(id: string) {
    if (id === selectedId) return;
    if (dirty && !window.confirm('Discard the unsaved configuration draft?')) return;
    editor.discard();
    validateDraft.reset();
    applyConfiguration.reset();
    setSelectedId(id);
  }

  const adminDenied = isAdminDenied(files.error);

  return (
    <Page className="max-w-[1280px]">
      <PageHeader
        eyebrow="Deployment administration"
        title="Configuration"
        subtitle="Inspect and edit the JSONC documents that currently configure this OpenKit deployment."
      />

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-ok bg-sunken p-3">
        <p className="text-sm text-fg-muted">
          For everyday configuration, use NanoCore’s Server Operation Agent in Administration with
          permissions you grant. Use this file editor for inspection and careful manual edits.
        </p>
        <Link
          href="/settings/administration"
          className="rounded-ok text-sm font-bold text-accent-content outline-none hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
        >
          Open Administration
        </Link>
      </div>

      {files.isLoading ? (
        <Skeleton lines={6} />
      ) : files.isError && adminDenied ? (
        <EmptyState
          icon="key"
          title="Access denied"
          hint="Deployment configuration requires derived server-admin authority on the signed-in session."
          action={
            <Button variant="secondary" onPress={() => void files.refetch()}>
              Retry
            </Button>
          }
        />
      ) : files.isError ? (
        <InlineAlert
          message="Couldn't load deployment configuration."
          onRetry={() => void files.refetch()}
        />
      ) : files.data?.files.length === 0 && !current ? (
        <EmptyState
          icon="file"
          title="No configuration files"
          hint="NanoCore did not report any authored runtime configuration documents."
        />
      ) : (
        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex items-center gap-3">
            <ActionButton
              isQuiet
              size="sm"
              aria-expanded={filesVisible}
              aria-controls="configuration-files"
              onPress={() => setFilesVisible((visible) => !visible)}
            >
              <Icon name="folder" size="sm" />
              {filesVisible ? 'Hide files' : 'Show files'}
            </ActionButton>
            <span className="text-xs text-fg-muted">{files.data?.files.length} files</span>
          </div>
          <div
            className={`grid min-w-0 gap-4 ${filesVisible ? 'grid-cols-1 md:grid-cols-[minmax(0,1fr)_minmax(0,3fr)]' : 'grid-cols-1'}`}
          >
            <div id="configuration-files" hidden={!filesVisible} className="min-w-0 self-start">
              <Card className="min-w-0 p-2">
                <h2 className="px-2 py-1.5 text-xs font-bold text-fg-muted">Configuration files</h2>
                <div className="max-h-96 overflow-auto">
                  <ConfigTree nodes={tree} selectedId={selectedId} onSelect={selectFile} />
                </div>
              </Card>
            </div>

            <div className="flex min-w-0 flex-col gap-3">
              {file.isLoading && !current ? (
                <Skeleton lines={8} />
              ) : file.isError ? (
                <InlineAlert
                  message="Couldn't load this configuration file."
                  onRetry={editor.check}
                />
              ) : null}
              {selectedFile && current && !isAdminDenied(file.error) ? (
                <Card className="flex min-w-0 flex-col gap-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h2 className="break-all font-mono text-sm font-bold text-fg-strong">
                        {selectedFile.path}
                      </h2>
                      <p className="text-xs text-fg-muted">
                        {selectedFile.kind} · JSON with comments · conflicts are detected
                      </p>
                    </div>
                    <StatusLight tone={dirty ? 'notice' : 'positive'}>
                      {editor.issue === 'unknown'
                        ? 'Save unconfirmed'
                        : saveFile.isPending
                          ? 'Saving'
                          : dirty
                            ? 'Unsaved'
                            : 'Saved'}
                    </StatusLight>
                  </div>

                  <JsoncEditor
                    label={`${selectedFile.path} source`}
                    value={draft}
                    onChange={(value) => {
                      editor.edit(value);
                      validateDraft.reset();
                    }}
                  />

                  {validation ? <ValidationResult result={validation} /> : null}
                  {validateDraft.isError ? (
                    <InlineAlert
                      message="Couldn't validate this draft."
                      onRetry={() => validateDraft.mutate()}
                    />
                  ) : null}
                  {!listed ? (
                    <InlineAlert message="This file is no longer listed. Your edits are still here." />
                  ) : null}
                  {editor.notice((content) => content)}
                  {saveFile.isError && !editor.issue ? (
                    <InlineAlert
                      message="Couldn't save this configuration file."
                      onRetry={cannotSave ? undefined : save}
                    />
                  ) : null}
                  {applyConfiguration.isError ? (
                    <InlineAlert
                      message="Couldn't apply the saved configuration."
                      onRetry={cannotApply ? undefined : () => applyConfiguration.mutate()}
                    />
                  ) : null}
                  {applyConfiguration.data ? (
                    <ReloadResult result={applyConfiguration.data} />
                  ) : null}

                  <div className="flex flex-wrap justify-end gap-2">
                    <ActionButton
                      isQuiet
                      size="sm"
                      isDisabled={file.isFetching || saveFile.isPending}
                      onPress={editor.check}
                    >
                      Reload file
                    </ActionButton>
                    <ActionButton
                      isQuiet
                      size="sm"
                      isDisabled={!dirty || editor.blocked}
                      onPress={editor.discard}
                    >
                      Reset draft
                    </ActionButton>
                    <Button
                      variant="secondary"
                      size="sm"
                      isDisabled={!selectedId || validateDraft.isPending || saveFile.isPending}
                      onPress={() => validateDraft.mutate()}
                    >
                      Validate draft
                    </Button>
                    <Button size="sm" isDisabled={cannotSave} onPress={save}>
                      Save file
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      isDisabled={cannotApply}
                      onPress={() => applyConfiguration.mutate()}
                    >
                      Apply saved configuration
                    </Button>
                  </div>
                </Card>
              ) : null}
              {selectedFile?.kind === 'agent' && current && !isAdminDenied(file.error) ? (
                <AgentConnectorsCard
                  fileId={selectedFile.id}
                  savedContent={current.base.content}
                  draft={draft}
                  dirty={dirty}
                  disabled={editor.blocked || saveFile.isPending}
                  onConfirm={(nextContent) => {
                    editor.edit(nextContent);
                    validateDraft.reset();
                  }}
                />
              ) : null}
              {selectedFile ? <SchemaReference kind={selectedFile.kind} /> : null}
            </div>
          </div>
        </div>
      )}

      <p className="text-xs text-fg-muted">
        Policy-bearing settings remain in their current server, Agent, Workspace, and data-source
        documents. A standalone Policy file will appear here only after it has an enforcement-backed
        runtime owner.
      </p>
    </Page>
  );
}

/** Explicit outside-system setup for one Base Agent document without silently rewriting unmarked lists. */
function AgentConnectorsCard({
  fileId,
  savedContent,
  draft,
  dirty,
  disabled,
  onConfirm,
}: {
  fileId: string;
  savedContent: string;
  draft: string;
  dirty: boolean;
  disabled: boolean;
  onConfirm: (nextContent: string) => void;
}) {
  const client = useCoreClient();
  const currentWorkspaceId = useCurrentWorkspaceId();
  const workspacesQuery = useWorkspaces();
  const [explicitWorkspaceId, setExplicitWorkspaceId] = useState<string | null>(null);
  const parsed = useMemo(() => parseAgentConnectorSelection(draft), [draft]);
  const savedParsed = useMemo(() => parseAgentConnectorSelection(savedContent), [savedContent]);
  const activeAgentId = savedParsed.agentId ?? parsed.agentId;
  const parsedKey = `${fileId}:${parsed.connectors.join(',')}:${parsed.confirmed}`;
  const [selectionState, setSelectionState] = useState<{
    key: string;
    ids: readonly string[];
  }>(() => ({ key: parsedKey, ids: parsed.connectors }));
  const chosenIds = selectionState.key === parsedKey ? selectionState.ids : parsed.connectors;

  const workspaceChoices = useMemo(
    () =>
      (workspacesQuery.data ?? [])
        .filter((workspace) => workspace.status === 'active')
        .map((workspace) => ({ id: workspace.id, label: workspace.name })),
    [workspacesQuery.data]
  );
  const checkWorkspaceId =
    explicitWorkspaceId && workspaceChoices.some((choice) => choice.id === explicitWorkspaceId)
      ? explicitWorkspaceId
      : currentWorkspaceId && workspaceChoices.some((choice) => choice.id === currentWorkspaceId)
        ? currentWorkspaceId
        : (workspaceChoices[0]?.id ?? null);
  const selectedWorkspaceLabel =
    workspaceChoices.find((choice) => choice.id === checkWorkspaceId)?.label ?? checkWorkspaceId;

  const connectorsQuery = useQuery({
    queryKey: ['settings', 'configuration', 'server-connectors'],
    queryFn: () => client.operations['administration.connector-list']({}),
    gcTime: 0,
    retry: false,
  });

  const workerCheckQuery = useQuery({
    queryKey: [
      'settings',
      'configuration',
      'connector-worker-check',
      checkWorkspaceId,
      activeAgentId,
    ],
    queryFn: () =>
      client.operations['administration.connector-worker-check']({
        workspaceId: checkWorkspaceId as string,
        agentId: activeAgentId as string,
      }),
    enabled: Boolean(checkWorkspaceId && activeAgentId),
    gcTime: 0,
    retry: false,
  });

  const agentName = parsed.agentLabel ?? fileId;
  const catalogEntries = connectorsQuery.data?.entries ?? [];
  const workerUsability = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const selection of workerCheckQuery.data?.selections ?? []) {
      map.set(selection.entryId, selection.usable);
    }
    return map;
  }, [workerCheckQuery.data?.selections]);

  const selectableIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of catalogEntries) {
      if (!entry.removed) ids.add(entry.id);
    }
    for (const selection of workerCheckQuery.data?.selections ?? []) ids.add(selection.entryId);
    for (const id of chosenIds) ids.add(id);
    return [...ids];
  }, [catalogEntries, workerCheckQuery.data?.selections, chosenIds]);

  const unavailableActive = workerCheckQuery.isSuccess
    ? workerCheckQuery.data.selections
        .filter((selection) => !selection.usable)
        .map((selection) => selection.entryId)
    : [];
  const workerCheckNotLoaded =
    workerCheckQuery.error instanceof ApiCallError && workerCheckQuery.error.status === 404;
  const workerCheckChanged =
    workerCheckQuery.error instanceof ApiCallError &&
    workerCheckQuery.error.code === 'configuration_changed';
  const hasDuplicates = parsed.duplicateKeys.length > 0;
  const hasUncheckedSelections =
    !hasDuplicates &&
    workerCheckQuery.isSuccess &&
    (dirty || !parsed.confirmed || chosenIds.some((id) => !workerUsability.has(id)));

  function toggleConnector(id: string, selected: boolean) {
    const next = selected
      ? [...new Set([...chosenIds, id])]
      : chosenIds.filter((item) => item !== id);
    setSelectionState({ key: parsedKey, ids: next });
  }

  function confirmSelection() {
    if (hasDuplicates) return;
    const nextContent = applyConfirmedAgentConnectors(draft, chosenIds);
    if (nextContent !== null) onConfirm(nextContent);
  }

  return (
    <Card className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-bold text-fg-strong">Outside systems for {agentName}</h2>
          <p className="text-xs text-fg-muted">
            This choice doesn’t give access. OpenKit checks the Worker and the person it runs for
            each time.
          </p>
        </div>
        <StatusLight
          tone={
            !parsed.parseable || hasDuplicates || parsed.unmarked
              ? 'notice'
              : parsed.confirmed
                ? 'positive'
                : 'neutral'
          }
        >
          {!parsed.parseable || hasDuplicates
            ? 'Needs repair'
            : parsed.unmarked
              ? 'Not in use'
              : parsed.confirmed
                ? 'Confirmed'
                : 'Not set'}
        </StatusLight>
      </div>

      {parsed.unmarked ? (
        <InlineAlert
          variant="notice"
          message="These systems are listed but not in use. Review the list before using it."
        />
      ) : null}

      {workspaceChoices.length > 0 ? (
        <div className="flex flex-wrap items-end gap-2">
          <Picker
            label="Workspace to check"
            selectedKey={checkWorkspaceId ?? ''}
            onSelectionChange={(key) => {
              if (key !== null) setExplicitWorkspaceId(String(key));
            }}
            items={workspaceChoices}
          />
          {activeAgentId && checkWorkspaceId ? (
            <ActionButton
              isQuiet
              size="sm"
              isDisabled={workerCheckQuery.isFetching}
              onPress={() => void workerCheckQuery.refetch()}
            >
              Check availability
            </ActionButton>
          ) : null}
        </div>
      ) : workspacesQuery.isError ? (
        <InlineAlert
          message="Couldn’t load Workspaces to check Worker availability."
          onRetry={() => void workspacesQuery.refetch()}
        />
      ) : workspacesQuery.isSuccess ? (
        <p className="text-xs text-fg-muted">
          Create a Workspace to check which outside systems are available to Workers.
        </p>
      ) : null}

      {!connectorsQuery.isError && workerCheckQuery.isError ? (
        workerCheckNotLoaded ? (
          <InlineAlert
            variant="notice"
            message="Save and apply this Agent configuration to check which outside systems are available to Workers."
          />
        ) : workerCheckChanged ? (
          <InlineAlert
            variant="notice"
            message="Agent setup changed while checking. Check again."
            onRetry={() => void workerCheckQuery.refetch()}
          />
        ) : (
          <InlineAlert
            message="We couldn’t check which systems are available. Your selection hasn’t changed."
            onRetry={() => void workerCheckQuery.refetch()}
          />
        )
      ) : null}

      {!parsed.parseable ? (
        <InlineAlert message="Fix JSONC syntax errors in this Agent file before confirming outside systems." />
      ) : hasDuplicates ? (
        <InlineAlert
          message={`This Agent file defines ${parsed.duplicateKeys.join(' and ')} more than once. Remove the duplicate key in the editor before confirming outside systems.`}
        />
      ) : connectorsQuery.isLoading ? (
        <Skeleton lines={3} />
      ) : connectorsQuery.isError ? (
        <InlineAlert
          message="We couldn’t check which systems are available. Your selection hasn’t changed."
          onRetry={() => void connectorsQuery.refetch()}
        />
      ) : (
        <>
          {selectableIds.length === 0 ? (
            <p className="text-xs text-fg-muted">No systems selected.</p>
          ) : (
            <fieldset className="flex flex-col gap-1.5 border-0 p-0">
              <legend className="text-xs font-bold text-fg-strong">Choose systems</legend>
              {selectableIds.map((id) => {
                const selected = chosenIds.includes(id);
                const checkedUsable = workerCheckQuery.isSuccess
                  ? workerUsability.get(id)
                  : undefined;
                return (
                  <div key={id} className="flex flex-wrap items-center justify-between gap-2">
                    <Switch
                      isSelected={selected}
                      isDisabled={disabled}
                      onChange={(next) => toggleConnector(id, next)}
                    >
                      {id}
                    </Switch>
                    {checkedUsable === true ? (
                      <StatusLight tone="positive" size="sm">
                        Available to Workers
                      </StatusLight>
                    ) : checkedUsable === false ? (
                      <StatusLight tone="notice" size="sm">
                        Unavailable to Workers
                      </StatusLight>
                    ) : selected && workerCheckQuery.isSuccess ? (
                      <StatusLight tone="neutral" size="sm">
                        Not active yet
                      </StatusLight>
                    ) : null}
                  </div>
                );
              })}
            </fieldset>
          )}

          {chosenIds.length === 0 && selectableIds.length > 0 ? (
            <p className="text-xs text-fg-muted">No systems selected.</p>
          ) : null}

          {unavailableActive.map((id) => (
            <InlineAlert
              key={id}
              variant="notice"
              message={`${id} is unavailable to Workers${selectedWorkspaceLabel ? ` in ${selectedWorkspaceLabel}` : ''}. Choose another system or remove it before starting ${agentName}.`}
            />
          ))}

          {hasUncheckedSelections ? (
            <p className="text-xs text-fg-muted">
              Save and apply configuration to check updated selections for Workers.
            </p>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" size="sm" isDisabled={disabled} onPress={confirmSelection}>
              {chosenIds.length > 0 ? 'Confirm these systems' : 'Confirm no systems'}
            </Button>
          </div>
        </>
      )}
    </Card>
  );
}

/** Shows the selected file kind's server-owned schema on explicit administrator request. */
function SchemaReference({ kind }: { kind: RuntimeConfigFileSummary['kind'] }) {
  const client = useCoreClient();
  const [expanded, setExpanded] = useState(false);
  const catalog = useQuery({
    queryKey: ['settings', 'configuration', 'schemas'],
    queryFn: () => client.operations['runtime.schemas']({}),
    enabled: expanded,
    gcTime: 0,
    retry: false,
  });
  const entry = catalog.data?.schemas.find((schema) => schema.kind === kind);

  return (
    <Card className="flex min-w-0 flex-col gap-3">
      <div>
        <ActionButton
          isQuiet
          size="sm"
          aria-expanded={expanded}
          aria-controls="configuration-schema"
          onPress={() => setExpanded((value) => !value)}
        >
          {expanded ? 'Hide schema' : 'Show schema'}
        </ActionButton>
      </div>
      <div id="configuration-schema" hidden={!expanded}>
        {expanded ? (
          catalog.isLoading ? (
            <Skeleton lines={4} />
          ) : catalog.isError ? (
            <InlineAlert
              message={
                isAdminDenied(catalog.error)
                  ? 'Schema access denied. Deployment-admin authority is required.'
                  : "Couldn't load configuration schemas."
              }
              onRetry={() => void catalog.refetch()}
            />
          ) : entry ? (
            <div className="flex min-w-0 flex-col gap-3">
              <h2 className="text-sm font-bold text-fg-strong">{entry.title}</h2>
              <div className="max-h-96 overflow-auto">
                <CodeView
                  label={`${kind} JSON Schema`}
                  value={JSON.stringify(entry.schema, null, 2)}
                />
              </div>
            </div>
          ) : (
            <p className="text-sm text-fg-muted">No schema available for {kind}.</p>
          )
        ) : null}
      </div>
    </Card>
  );
}

/** Builds a deterministic folder tree from runtime-config relative paths. */
function buildConfigTree(files: RuntimeConfigFileSummary[]): ConfigTreeNode[] {
  const root: MutableConfigTreeNode = { name: '', children: new Map(), file: null };
  for (const file of files) {
    let parent = root;
    for (const part of file.path.split('/')) {
      let node = parent.children.get(part);
      if (!node) {
        node = { name: part, children: new Map(), file: null };
        parent.children.set(part, node);
      }
      parent = node;
    }
    parent.file = file;
  }
  return freezeTree(root);
}

/** Converts one mutable tree level into sorted render nodes. */
function freezeTree(node: MutableConfigTreeNode, parentPath = ''): ConfigTreeNode[] {
  return [...node.children.values()]
    .sort((left, right) => {
      const folderOrder = Number(Boolean(left.file)) - Number(Boolean(right.file));
      return folderOrder || left.name.localeCompare(right.name);
    })
    .map((child) => ({
      id: child.file?.id ?? `folder:${parentPath}${child.name}`,
      name: child.name,
      file: child.file,
      children: freezeTree(child, `${parentPath}${child.name}/`),
    }));
}

/** Renders a React Aria tree with folder expansion, keyboard navigation, and controlled file selection. */
function ConfigTree({
  nodes,
  selectedId,
  onSelect,
}: {
  nodes: ConfigTreeNode[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const entries = nodes.flatMap(function flatten(node): ConfigTreeNode[] {
    return [node, ...node.children.flatMap(flatten)];
  });
  return (
    <Tree
      aria-label="Configuration files"
      items={nodes}
      defaultExpandedKeys={entries.filter((node) => !node.file).map((node) => node.id)}
      selectionMode="single"
      selectedKeys={selectedId ? [selectedId] : []}
      onSelectionChange={(keys) => {
        const entry = entries.find((node) => keys !== 'all' && keys.has(node.id));
        if (entry?.file) onSelect(entry.file.id);
      }}
      className="min-w-0 text-xs"
    >
      {renderConfigTreeNode}
    </Tree>
  );
}

/** Renders one uniquely keyed folder or file using React Aria's disclosure control. */
function renderConfigTreeNode(node: ConfigTreeNode): ReactNode {
  return (
    <TreeItem
      id={node.id}
      textValue={node.name}
      aria-label={node.name}
      className="rounded-ok outline-none hover:bg-overlay data-[focus-visible]:outline-2 data-[focus-visible]:outline-solid data-[focus-visible]:outline-offset-2 data-[focus-visible]:outline-focus data-[selected]:bg-selected data-[selected]:font-bold data-[selected]:text-accent-content"
    >
      <TreeItemContent>
        {({ isExpanded, level }) => (
          <div
            className="flex min-w-0 items-center gap-2 py-1.5 pr-2"
            style={{ paddingInlineStart: `calc(${level} * var(--spacing) * 2)` }}
          >
            {node.file ? (
              <Icon name="file" size="sm" />
            ) : (
              <ActionButton slot="chevron" isQuiet size="sm" className="shrink-0 px-1">
                <Icon name={isExpanded ? 'chevron-down' : 'chevron-right'} size="sm" />
                <Icon name="folder" size="sm" />
              </ActionButton>
            )}
            <span className="truncate" title={node.file?.path ?? node.name}>
              {node.name}
            </span>
          </div>
        )}
      </TreeItemContent>
      <Collection items={node.children}>{renderConfigTreeNode}</Collection>
    </TreeItem>
  );
}

/** Native textarea with a synchronized, non-interactive JSONC syntax layer. */
function JsoncEditor({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const highlight = useRef<HTMLPreElement>(null);
  return (
    <div className="relative h-[34rem] min-w-0 overflow-hidden rounded-ok border border-border bg-sunken focus-within:border-accent focus-within:outline-2 focus-within:outline-solid focus-within:outline-offset-2 focus-within:outline-focus">
      <pre
        ref={highlight}
        aria-hidden
        className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre p-3 font-mono text-sm leading-5 text-fg"
        style={{ tabSize: 2 }}
      >
        <code>{highlightJsonc(value)}</code>
      </pre>
      <textarea
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        onScroll={(event) => {
          if (!highlight.current) return;
          highlight.current.scrollTop = event.currentTarget.scrollTop;
          highlight.current.scrollLeft = event.currentTarget.scrollLeft;
        }}
        spellCheck={false}
        className="absolute inset-0 size-full resize-none overflow-auto whitespace-pre bg-transparent p-3 font-mono text-sm leading-5 text-transparent caret-accent outline-none"
        style={{ tabSize: 2 }}
      />
    </div>
  );
}

/** Tokenizes JSONC without parsing or rewriting the exact editor text. */
function highlightJsonc(source: string): ReactNode[] {
  const scanner = createScanner(source, false);
  const parts: ReactNode[] = [];
  let cursor = 0;
  while (scanner.getPosition() < source.length) {
    scanner.scan();
    const offset = scanner.getTokenOffset();
    const end = offset + scanner.getTokenLength();
    if (offset > cursor) parts.push(source.slice(cursor, offset));
    const text = source.slice(offset, end);
    const kind = highlightKind(text);
    parts.push(
      kind ? (
        <span key={offset} data-jsonc-token={kind} className={highlightClass(kind)}>
          {text}
        </span>
      ) : (
        text
      )
    );
    cursor = end;
  }
  if (cursor < source.length) parts.push(source.slice(cursor));
  return parts;
}

/** Maps exact scanner token text to the small semantic syntax palette. */
function highlightKind(token: string): string | null {
  if (token.startsWith('//') || token.startsWith('/*')) return 'comment';
  if (token.startsWith('"')) return 'string';
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(token)) return 'number';
  if (token === 'true' || token === 'false' || token === 'null') return 'keyword';
  return null;
}

/** Returns semantic token classes for one JSONC token family. */
function highlightClass(kind: string): string {
  if (kind === 'comment') return 'text-fg-muted';
  if (kind === 'string') return 'text-positive-fg';
  if (kind === 'number') return 'text-notice-fg';
  return 'font-bold text-accent-content';
}

/** Displays server validation diagnostics and the resulting safe reload plan. */
function ValidationResult({ result }: { result: RuntimeConfigValidation }) {
  return (
    <div
      role="status"
      className={`rounded-ok px-3 py-2 text-xs ${
        result.valid ? 'bg-positive-bg text-positive-fg' : 'bg-negative-bg text-negative-fg'
      }`}
    >
      <p className="font-bold">{result.valid ? 'Draft is valid' : 'Draft has errors'}</p>
      {result.diagnostics.map((diagnostic, index) => (
        <p key={`${diagnostic.code}:${diagnostic.range?.startLine ?? index}`}>
          {diagnostic.range ? `Line ${diagnostic.range.startLine}: ` : ''}
          {diagnostic.message}
        </p>
      ))}
      {result.valid ? (
        <p>
          {result.plan.applied.length + result.plan.deferred.length} live changes ·{' '}
          {result.plan.requiresRestart.length} restart required
        </p>
      ) : null}
    </div>
  );
}

/** Displays the truthful result of applying saved runtime configuration. */
function ReloadResult({ result }: { result: RuntimeConfigReload }) {
  const applied = result.status === 'applied';
  return (
    <div
      role="status"
      className={`rounded-ok px-3 py-2 text-xs ${
        applied ? 'bg-positive-bg text-positive-fg' : 'bg-notice-bg text-notice-fg'
      }`}
    >
      <p className="font-bold">{applied ? 'Configuration applied' : `Reload ${result.status}`}</p>
      {result.plan.warnings.map((warning) => (
        <p key={`${warning.code}:${warning.message}`}>{warning.message}</p>
      ))}
      <p>
        Runtime version {result.runtimeConfig.currentVersion} · {result.plan.requiresRestart.length}{' '}
        changes require restart
      </p>
    </div>
  );
}

/** Checks whether a failed list read needs an explicit deployment-admin credential. */
function isAdminDenied(error: unknown): boolean {
  return error instanceof ApiCallError && (error.status === 401 || error.status === 403);
}
