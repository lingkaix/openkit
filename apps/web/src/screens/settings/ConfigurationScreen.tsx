import { ApiCallError } from '@openkit/core-client';
import { compareCodeUnits } from '@openkit/protocol';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createScanner } from 'jsonc-parser';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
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
import { workspaceOfferText } from '../account/workspace-offer-label';
import { useCurrentWorkspaceId, useWorkspaces } from '../workspace/data';
import {
  applyConfirmedAgentConnectors,
  editAgentConnectorsInDraft,
  parseAgentConnectorSelection,
} from './agent-connectors';
import {
  ActivationNotices,
  type ConfigEntityKey,
  type ConfigKindId,
  type ConfigRevisionSummary,
  type ConfigScopeKind,
  type ConfigValidateResult,
  configEntityLabel,
  configKeyId,
  configKindLabel,
  configScopeLabel,
  SettingsChangeNotices,
  summarizeActivationHorizons,
  useConfigDraft,
  useDraftConfirmation,
} from './config-draft';

interface ListedSetting {
  readonly id: string;
  readonly key: ConfigEntityKey;
  readonly label: string;
  readonly scopeLabel: string;
  readonly summary: ConfigRevisionSummary;
}

const SCOPE_ORDER: readonly ConfigScopeKind[] = ['server', 'workspace', 'user'];
const KIND_ORDER: readonly ConfigKindId[] = [
  'server.runtime',
  'gateway',
  'model-presets',
  'model-catalog',
  'provider',
  'subscription',
  'local-ai',
  'agent',
  'internal-roles',
  'policy',
  'supply.catalog',
  'workspace.settings',
  'workspace.data-sources',
  'user.preferences',
];

/**
 * Standing setting kinds managed through their own dedicated page or operations.
 * Configuration lists these with a link to the owning page instead of becoming a second raw editor.
 */
const DEDICATED_SETTING_OWNERS: Partial<
  Record<
    ConfigKindId,
    {
      readonly description: string;
      readonly links: readonly { readonly to: string; readonly label: string }[];
    }
  >
> = {
  policy: {
    description:
      'Policy is managed through its dedicated Policy operations and Administration rather than raw text edits here.',
    links: [{ to: '/settings/administration', label: 'Open Administration' }],
  },
  subscription: {
    description:
      'Subscription accounts are managed in Models and providers rather than raw text edits here.',
    links: [{ to: '/settings/gateway', label: 'Open Models and providers' }],
  },
  'local-ai': {
    description:
      'Local speech and local small model settings are managed in Models and providers rather than raw text edits here.',
    links: [{ to: '/settings/gateway', label: 'Open Models and providers' }],
  },
  'supply.catalog': {
    description:
      'Outside systems and shared MCP servers are managed on their dedicated settings pages rather than raw text edits here.',
    links: [
      { to: '/settings/outside-systems', label: 'Open Outside systems' },
      { to: '/settings/shared-mcp', label: 'Open Shared MCP' },
    ],
  },
  'user.preferences': {
    description:
      'Personal preferences are managed in Account and Appearance settings rather than raw text edits here.',
    links: [
      { to: '/settings/account', label: 'Open Account' },
      { to: '/settings/appearance', label: 'Open Appearance' },
    ],
  },
};

function sameConnectorSelection(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/** Deployment-admin settings editor over the S2 configuration operations. */
export function ConfigurationScreen() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const workspacesQuery = useWorkspaces();
  const [listVisible, setListVisible] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const agentConfirmation = useDraftConfirmation();

  const activeWorkspaces = useMemo(
    () => (workspacesQuery.data ?? []).filter((workspace) => workspace.status === 'active'),
    [workspacesQuery.data]
  );

  const settingsQuery = useQuery({
    queryKey: [
      'settings',
      'configuration',
      'entities',
      activeWorkspaces.map((workspace) => workspace.id),
    ],
    queryFn: async () => {
      const serverList = await client.operations['config.list']({
        scopeKind: 'server',
        ownerId: 'server',
        includeRemoved: false,
      });
      const items: ListedSetting[] = serverList.items
        .filter((summary) => !summary.removed)
        .map((summary) => ({
          id: configKeyId(summary.key),
          key: summary.key,
          label: configEntityLabel(summary.key),
          scopeLabel: configScopeLabel('server'),
          summary,
        }));

      const unavailableWorkspaces: string[] = [];
      if (activeWorkspaces.length > 0) {
        const wsResults = await Promise.allSettled(
          activeWorkspaces.map(async (workspace) => {
            const listed = await client.operations['config.list']({
              scopeKind: 'workspace',
              ownerId: workspace.id,
              includeRemoved: false,
            });
            return listed.items
              .filter((summary) => !summary.removed)
              .map((summary) => ({
                id: configKeyId(summary.key),
                key: summary.key,
                label: configEntityLabel(summary.key, workspace.name),
                scopeLabel: configScopeLabel('workspace'),
                summary,
              }));
          })
        );
        for (const [index, result] of wsResults.entries()) {
          if (result.status === 'fulfilled') items.push(...result.value);
          else unavailableWorkspaces.push(activeWorkspaces[index]!.name);
        }
      }

      items.sort((left, right) => {
        const scopeDiff =
          SCOPE_ORDER.indexOf(left.key.scopeKind) - SCOPE_ORDER.indexOf(right.key.scopeKind);
        if (scopeDiff !== 0) return scopeDiff;
        const ownerDiff = compareCodeUnits(left.key.ownerId, right.key.ownerId);
        if (ownerDiff !== 0) return ownerDiff;
        const kindDiff = KIND_ORDER.indexOf(left.key.kind) - KIND_ORDER.indexOf(right.key.kind);
        if (kindDiff !== 0) return kindDiff;
        return compareCodeUnits(left.key.instanceId, right.key.instanceId);
      });
      return { targetGeneration: serverList.targetGeneration, items, unavailableWorkspaces };
    },
    gcTime: 0,
    retry: false,
  });

  const listedItems = settingsQuery.data?.items ?? [];
  const unavailableWorkspaces = settingsQuery.data?.unavailableWorkspaces ?? [];

  useEffect(() => {
    if (!selectedId && listedItems[0]) {
      setSelectedId(listedItems[0].id);
    }
  }, [listedItems, selectedId]);

  const listed = listedItems.find((entry) => entry.id === selectedId) ?? null;
  const dedicatedOwner = listed ? (DEDICATED_SETTING_OWNERS[listed.key.kind] ?? null) : null;
  const editor = useConfigDraft(
    client,
    dedicatedOwner ? null : (listed?.key ?? null),
    ['settings', 'configuration', 'entity', dedicatedOwner ? null : selectedId],
    (content) => content,
    (_, value) => value,
    {
      reason: 'Update standing configuration in Configuration screen',
      noticeScope: 'configuration',
      changeSlot: 'configuration',
    }
  );
  const { read: setting, current, save: saveSetting } = editor;
  const selectedKey = dedicatedOwner ? listed!.key : (current?.base.key ?? listed?.key ?? null);
  const selectedLabel =
    listed?.label ?? (selectedKey ? configEntityLabel(selectedKey) : 'Configuration');
  const draft = current?.value ?? '';
  // Until the write settles, typing the original text can itself be an edit of the submission.
  const dirty =
    !dedicatedOwner &&
    (saveSetting.isPending || Boolean(editor.issue) || draft !== (current?.base.content ?? ''));

  const validateDraft = useMutation({
    mutationFn: () => {
      if (!current) throw new Error('No setting loaded.');
      return client.operations['config.validate']({
        key: current.base.key,
        expectedRevisionId: current.base.currentRevisionId,
        text: draft,
        remove: false,
      });
    },
  });

  const savedAgentConnectors = useMemo(
    () =>
      selectedKey?.kind === 'agent' && current
        ? parseAgentConnectorSelection(current.base.content)
        : null,
    [selectedKey?.kind, current]
  );
  const draftAgentConnectors = useMemo(
    () => (selectedKey?.kind === 'agent' && current ? parseAgentConnectorSelection(draft) : null),
    [selectedKey?.kind, current, draft]
  );
  const agentSelectionUnchanged = Boolean(
    savedAgentConnectors &&
      draftAgentConnectors &&
      savedAgentConnectors.parseable &&
      draftAgentConnectors.parseable &&
      savedAgentConnectors.duplicateKeys.length === 0 &&
      draftAgentConnectors.duplicateKeys.length === 0 &&
      savedAgentConnectors.hasConnectorsField === draftAgentConnectors.hasConnectorsField &&
      savedAgentConnectors.confirmed === draftAgentConnectors.confirmed &&
      sameConnectorSelection(savedAgentConnectors.connectors, draftAgentConnectors.connectors)
  );
  const agentConsentMatches = Boolean(
    selectedKey?.kind === 'agent' &&
      current &&
      draftAgentConnectors &&
      draftAgentConnectors.parseable &&
      draftAgentConnectors.duplicateKeys.length === 0 &&
      draftAgentConnectors.confirmed &&
      agentConfirmation.isConfirmedFor(current.base, draft)
  );
  const agentDuplicateKeysBlocked = Boolean(
    selectedKey?.kind === 'agent' &&
      current &&
      !dedicatedOwner &&
      dirty &&
      draftAgentConnectors &&
      draftAgentConnectors.parseable &&
      draftAgentConnectors.duplicateKeys.length > 0
  );
  const agentConfirmationRequired = Boolean(
    selectedKey?.kind === 'agent' &&
      current &&
      !dedicatedOwner &&
      dirty &&
      draftAgentConnectors &&
      draftAgentConnectors.parseable &&
      draftAgentConnectors.duplicateKeys.length === 0 &&
      !agentSelectionUnchanged &&
      !agentConsentMatches
  );

  const validation =
    validateDraft.data ??
    (!dirty || !saveSetting.data?.revisionId ? saveSetting.data?.checked : null);
  const cannotSave =
    !listed ||
    !dirty ||
    editor.blocked ||
    validateDraft.isPending ||
    agentDuplicateKeysBlocked ||
    agentConfirmationRequired;

  function save() {
    if (cannotSave) return;
    validateDraft.reset();
    editor.submit(() => {
      agentConfirmation.clear();
      void queryClient.invalidateQueries({ queryKey: ['settings', 'configuration', 'entities'] });
      void queryClient.invalidateQueries({
        queryKey: ['settings', 'configuration', 'connector-worker-check'],
      });
    });
  }

  /** Opens another setting only after resolving any unsaved draft. */
  function selectSetting(id: string) {
    if (id === selectedId) return;
    if (dirty && !window.confirm('Discard the unsaved configuration draft?')) return;
    editor.discard();
    agentConfirmation.clear();
    validateDraft.reset();
    setSelectedId(id);
  }

  const groupedItems = useMemo(() => {
    const groups = new Map<ConfigScopeKind, ListedSetting[]>();
    for (const item of listedItems) {
      const bucket = groups.get(item.key.scopeKind);
      if (bucket) bucket.push(item);
      else groups.set(item.key.scopeKind, [item]);
    }
    return SCOPE_ORDER.filter((scope) => groups.has(scope)).map((scope) => ({
      scope,
      label: configScopeLabel(scope),
      items: groups.get(scope) ?? [],
    }));
  }, [listedItems]);

  const adminDenied = isAdminDenied(settingsQuery.error);

  return (
    <Page className="max-w-[1280px]">
      <PageHeader
        eyebrow="Deployment administration"
        title="Configuration"
        subtitle="Inspect and edit the standing settings stored for this OpenKit deployment."
      />

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-ok bg-sunken p-3">
        <p className="text-sm text-fg-muted">
          For everyday configuration, use NanoCore’s Server Operation Agent in Administration with
          permissions you grant. Use this editor for inspection and careful manual edits.
        </p>
        <Link
          to="/settings/administration"
          className="rounded-ok text-sm font-bold text-accent-content outline-none hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
        >
          Open Administration
        </Link>
      </div>

      <SettingsChangeNotices
        client={client}
        scope="configuration"
        onCommitted={(committed) => {
          void queryClient.invalidateQueries({
            queryKey: ['settings', 'configuration', 'entities'],
          });
          void queryClient.invalidateQueries({
            queryKey: ['settings', 'configuration', 'connector-worker-check'],
          });
          if (committed.change.kind === 'config-write') {
            for (const entry of committed.change.entries) {
              void queryClient.invalidateQueries({
                queryKey: ['settings', 'configuration', 'entity', configKeyId(entry.key)],
                exact: true,
              });
            }
          }
        }}
      />

      {settingsQuery.isLoading ? (
        <Skeleton lines={6} />
      ) : settingsQuery.isError && adminDenied ? (
        <EmptyState
          icon="key"
          title="Access denied"
          hint="Deployment configuration requires derived server-admin authority on the signed-in session."
          action={
            <Button variant="secondary" onPress={() => void settingsQuery.refetch()}>
              Retry
            </Button>
          }
        />
      ) : settingsQuery.isError ? (
        <InlineAlert
          message="Couldn't load deployment configuration."
          onRetry={() => void settingsQuery.refetch()}
        />
      ) : listedItems.length === 0 && !current ? (
        <EmptyState
          icon="file"
          title="No configuration settings"
          hint="NanoCore did not report any standing configuration settings."
        />
      ) : (
        <div className="flex min-w-0 flex-col gap-3">
          {unavailableWorkspaces.length > 0 ? (
            <InlineAlert
              variant="notice"
              message={`Couldn't load settings for ${unavailableWorkspaces.join(', ')}.`}
              onRetry={() => void settingsQuery.refetch()}
            />
          ) : null}
          <div className="flex items-center gap-3">
            <ActionButton
              isQuiet
              size="sm"
              aria-expanded={listVisible}
              aria-controls="configuration-settings"
              onPress={() => setListVisible((visible) => !visible)}
            >
              <Icon name="folder" size="sm" />
              {listVisible ? 'Hide settings' : 'Show settings'}
            </ActionButton>
            <span className="text-xs text-fg-muted">{listedItems.length} settings</span>
          </div>
          <div
            className={`grid min-w-0 gap-4 ${listVisible ? 'grid-cols-1 md:grid-cols-[minmax(0,1fr)_minmax(0,3fr)]' : 'grid-cols-1'}`}
          >
            <div id="configuration-settings" hidden={!listVisible} className="min-w-0 self-start">
              <Card className="min-w-0 p-2">
                <h2 className="px-2 py-1.5 text-xs font-bold text-fg-muted">Settings</h2>
                <div className="max-h-96 overflow-auto">
                  <div className="flex flex-col gap-3">
                    {groupedItems.map((group) => (
                      <section key={group.scope} aria-label={group.label}>
                        <h3 className="px-2 py-1 text-xs font-bold text-fg-muted">{group.label}</h3>
                        <ul className="flex flex-col gap-0.5">
                          {group.items.map((entry) => {
                            const isSelected = entry.id === selectedId;
                            return (
                              <li key={entry.id}>
                                <ActionButton
                                  isQuiet
                                  size="sm"
                                  aria-current={isSelected ? 'true' : undefined}
                                  onPress={() => selectSetting(entry.id)}
                                  className={`w-full justify-start text-left ${
                                    isSelected
                                      ? 'bg-selected font-bold text-accent-content'
                                      : 'text-fg'
                                  }`}
                                >
                                  <span className="truncate">{entry.label}</span>
                                </ActionButton>
                              </li>
                            );
                          })}
                        </ul>
                      </section>
                    ))}
                  </div>
                </div>
              </Card>
            </div>

            <div className="flex min-w-0 flex-col gap-3">
              {dedicatedOwner && listed ? (
                <Card className="flex min-w-0 flex-col gap-3">
                  <div className="min-w-0">
                    <h2 className="break-all text-sm font-bold text-fg-strong">{listed.label}</h2>
                    <p className="text-xs text-fg-muted">
                      {configKindLabel(listed.key.kind)} · managed on its dedicated page
                    </p>
                  </div>
                  <p className="text-sm text-fg">{dedicatedOwner.description}</p>
                  <p className="break-all text-xs text-fg-muted">
                    Current revision: {listed.summary.revisionId}
                  </p>
                  <div className="flex flex-wrap gap-3">
                    {dedicatedOwner.links.map((link) => (
                      <Link
                        key={link.to}
                        to={link.to}
                        className="rounded-ok text-sm font-bold text-accent-content outline-none hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
                      >
                        {link.label}
                      </Link>
                    ))}
                  </div>
                </Card>
              ) : (
                <>
                  {setting.isLoading && !current ? (
                    <Skeleton lines={8} />
                  ) : setting.isError ? (
                    <InlineAlert
                      message="Couldn't load this configuration setting."
                      onRetry={editor.check}
                    />
                  ) : null}
                  {selectedKey && current && !isAdminDenied(setting.error) ? (
                    <Card className="flex min-w-0 flex-col gap-3">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0">
                          <h2 className="break-all text-sm font-bold text-fg-strong">
                            {selectedLabel}
                          </h2>
                          <p className="text-xs text-fg-muted">
                            {configKindLabel(selectedKey.kind)} · JSON with comments · conflicts are
                            detected
                          </p>
                        </div>
                        <StatusLight tone={dirty ? 'notice' : 'positive'}>
                          {editor.issue === 'unknown'
                            ? 'Save unconfirmed'
                            : saveSetting.isPending
                              ? 'Saving'
                              : dirty
                                ? 'Unsaved'
                                : 'Saved'}
                        </StatusLight>
                      </div>

                      <JsoncEditor
                        label={`${selectedLabel} source`}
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
                        <InlineAlert message="This setting is no longer listed. Your edits are still here." />
                      ) : null}
                      {editor.notice((content) => content)}
                      {saveSetting.isError && !editor.issue ? (
                        <InlineAlert
                          message="Couldn't save this configuration setting."
                          onRetry={cannotSave ? undefined : save}
                        />
                      ) : null}
                      {saveSetting.data?.revisionId ? (
                        <div className="flex flex-col gap-1 rounded-ok bg-positive-bg px-3 py-2 text-xs text-positive-fg">
                          <p className="font-bold">Configuration saved</p>
                          <p className="break-all">Revision {saveSetting.data.revisionId}</p>
                          <ActivationNotices
                            horizons={saveSetting.data.horizons}
                            warnings={saveSetting.data.warnings}
                          />
                        </div>
                      ) : null}

                      {agentDuplicateKeysBlocked ? (
                        <InlineAlert
                          variant="notice"
                          message="Fix duplicate outside-systems keys in the draft before saving."
                        />
                      ) : agentConfirmationRequired ? (
                        <InlineAlert
                          variant="notice"
                          message="Outside systems changed in this draft. Confirm the listed systems below before saving."
                        />
                      ) : null}
                      <div className="flex flex-wrap justify-end gap-2">
                        <ActionButton
                          isQuiet
                          size="sm"
                          isDisabled={setting.isFetching || saveSetting.isPending}
                          onPress={editor.check}
                        >
                          Reload setting
                        </ActionButton>
                        <ActionButton
                          isQuiet
                          size="sm"
                          isDisabled={!dirty || editor.blocked}
                          onPress={() => {
                            editor.discard();
                            agentConfirmation.clear();
                          }}
                        >
                          Reset draft
                        </ActionButton>
                        <Button
                          variant="secondary"
                          size="sm"
                          isDisabled={
                            !selectedKey || validateDraft.isPending || saveSetting.isPending
                          }
                          onPress={() => validateDraft.mutate()}
                        >
                          Validate draft
                        </Button>
                        <Button size="sm" isDisabled={cannotSave} onPress={save}>
                          Save settings
                        </Button>
                      </div>
                    </Card>
                  ) : null}
                  {selectedKey?.kind === 'agent' && current && !isAdminDenied(setting.error) ? (
                    <AgentConnectorsCard
                      agentInstanceId={selectedKey.instanceId}
                      savedContent={current.base.content}
                      draft={draft}
                      dirty={dirty}
                      disabled={editor.blocked || saveSetting.isPending}
                      confirmationRequired={agentConfirmationRequired}
                      selectionConfirmed={
                        Boolean(draftAgentConnectors?.confirmed) &&
                        (agentSelectionUnchanged || agentConsentMatches)
                      }
                      onEditDraft={(nextContent) => {
                        editor.edit(nextContent);
                        validateDraft.reset();
                      }}
                      onConfirm={(nextContent) => {
                        agentConfirmation.confirm(current.base, nextContent);
                        editor.edit(nextContent);
                        validateDraft.reset();
                      }}
                    />
                  ) : null}
                  {selectedKey ? <SchemaReference kind={selectedKey.kind} /> : null}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </Page>
  );
}

/** Explicit outside-system setup for one Agent setting without silently rewriting unmarked lists. */
function AgentConnectorsCard({
  agentInstanceId,
  savedContent,
  draft,
  dirty,
  disabled,
  confirmationRequired,
  selectionConfirmed,
  onEditDraft,
  onConfirm,
}: {
  agentInstanceId: string;
  savedContent: string;
  draft: string;
  dirty: boolean;
  disabled: boolean;
  confirmationRequired: boolean;
  selectionConfirmed: boolean;
  onEditDraft: (nextContent: string) => void;
  onConfirm: (nextContent: string) => void;
}) {
  const client = useCoreClient();
  const currentWorkspaceId = useCurrentWorkspaceId();
  const workspacesQuery = useWorkspaces();
  const [explicitWorkspaceId, setExplicitWorkspaceId] = useState<string | null>(null);
  const parsed = useMemo(() => parseAgentConnectorSelection(draft), [draft]);
  const savedParsed = useMemo(() => parseAgentConnectorSelection(savedContent), [savedContent]);
  const activeAgentId = savedParsed.agentId ?? parsed.agentId ?? agentInstanceId;

  const workspaceChoices = useMemo(
    () =>
      (workspacesQuery.data ?? [])
        .filter((workspace) => workspace.status === 'active')
        .map((workspace) => ({
          id: workspace.id,
          label: workspaceOfferText(workspace.name, workspace.id),
        })),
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
        agentId: activeAgentId,
      }),
    enabled: Boolean(checkWorkspaceId && activeAgentId),
    gcTime: 0,
    retry: false,
  });

  const agentName = parsed.agentLabel ?? agentInstanceId;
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
    for (const id of savedParsed.connectors) ids.add(id);
    for (const id of parsed.connectors) ids.add(id);
    return [...ids];
  }, [
    catalogEntries,
    workerCheckQuery.data?.selections,
    savedParsed.connectors,
    parsed.connectors,
  ]);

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
    (dirty || !parsed.confirmed || parsed.connectors.some((id) => !workerUsability.has(id)));

  function toggleConnector(id: string, selected: boolean) {
    if (hasDuplicates) return;
    const next = selected
      ? [...new Set([...parsed.connectors, id])]
      : parsed.connectors.filter((item) => item !== id);
    const nextContent = editAgentConnectorsInDraft(draft, next);
    if (nextContent !== null) onEditDraft(nextContent);
  }

  function confirmSelection() {
    if (hasDuplicates) return;
    const nextContent = applyConfirmedAgentConnectors(draft, parsed.connectors);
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
            !parsed.parseable || hasDuplicates || confirmationRequired || parsed.unmarked
              ? 'notice'
              : selectionConfirmed
                ? 'positive'
                : 'neutral'
          }
        >
          {!parsed.parseable || hasDuplicates
            ? 'Needs repair'
            : confirmationRequired
              ? 'Needs confirmation'
              : parsed.unmarked
                ? 'Not in use'
                : selectionConfirmed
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
            message="Save this Agent configuration to check which outside systems are available to Workers."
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
        <InlineAlert message="Fix JSONC syntax errors in this Agent setting before confirming outside systems." />
      ) : hasDuplicates ? (
        <InlineAlert
          message={`This Agent setting defines ${parsed.duplicateKeys.join(' and ')} more than once. Remove the duplicate key in the editor before confirming outside systems.`}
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
                const selected = parsed.connectors.includes(id);
                const checkedUsable = workerCheckQuery.isSuccess
                  ? workerUsability.get(id)
                  : undefined;
                const entry = catalogEntries.find((item) => item.id === id);
                const statusNote =
                  checkedUsable === true
                    ? `Available to Workers in ${selectedWorkspaceLabel}`
                    : checkedUsable === false
                      ? `Not ready for Workers in ${selectedWorkspaceLabel}`
                      : entry?.removed
                        ? 'Removed from outside systems'
                        : null;
                return (
                  <div key={id} className="flex flex-wrap items-center justify-between gap-2">
                    <Switch
                      isSelected={selected}
                      isDisabled={disabled}
                      onChange={(checked) => toggleConnector(id, checked)}
                    >
                      {id}
                    </Switch>
                    {statusNote ? (
                      <span className="text-xs text-fg-muted">{statusNote}</span>
                    ) : null}
                  </div>
                );
              })}
            </fieldset>
          )}

          {unavailableActive.length > 0 ? (
            <InlineAlert
              variant="notice"
              message={`Not ready for Workers in ${selectedWorkspaceLabel}: ${unavailableActive.join(', ')}.`}
            />
          ) : null}

          {hasUncheckedSelections ? (
            <p className="text-xs text-fg-muted">
              Save this setting to check Worker availability for your updated selection.
            </p>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" size="sm" isDisabled={disabled} onPress={confirmSelection}>
              {parsed.connectors.length > 0 ? 'Confirm these systems' : 'Confirm no systems'}
            </Button>
          </div>
        </>
      )}
    </Card>
  );
}

/** Loads the server-owned JSON Schema on demand through `runtime.schemas` (retained per S2:281 / 11d73d21). */
function SchemaReference({ kind }: { kind: ConfigKindId }) {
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

/** Displays server validation diagnostics, extension warnings, and activation horizons. */
function ValidationResult({ result }: { result: ConfigValidateResult }) {
  const { summary } = summarizeActivationHorizons(result.horizons);
  const errorCounts = new Map<string, number>();
  const keyedErrors = result.errors.map((message) => {
    const seen = (errorCounts.get(message) ?? 0) + 1;
    errorCounts.set(message, seen);
    return { key: `err:${seen}:${message}`, message };
  });
  return (
    <div
      role="status"
      className={`rounded-ok px-3 py-2 text-xs ${
        result.valid ? 'bg-positive-bg text-positive-fg' : 'bg-negative-bg text-negative-fg'
      }`}
    >
      <p className="font-bold">{result.valid ? 'Draft is valid' : 'Draft has errors'}</p>
      {keyedErrors.map((entry) => (
        <p key={entry.key}>{entry.message}</p>
      ))}
      {result.warnings.map((warning) => (
        <p key={`warn:${warning.path}:${warning.key}:${warning.message}`}>
          {warning.path ? `${warning.path}: ` : ''}
          {warning.message}
        </p>
      ))}
      {result.unavailableDependents.length > 0 ? (
        <p>Affected dependents: {result.unavailableDependents.join(', ')}</p>
      ) : null}
      {!result.nonLockoutOk ? (
        <p>This change would remove deployment-admin access and will be refused.</p>
      ) : null}
      {result.valid ? <p>{summary}</p> : null}
    </div>
  );
}

/** Checks whether a failed list read needs an explicit deployment-admin credential. */
function isAdminDenied(error: unknown): boolean {
  return error instanceof ApiCallError && (error.status === 401 || error.status === 403);
}
