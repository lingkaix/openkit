import type { CascadeAffectedSummary, WorkspaceDeletionState } from '@openkit/app-api-schemas';
import {
  ApiCallError,
  createRequestId,
  parseWorkspaceSharingError,
  type WorkspaceRecord,
} from '@openkit/core-client';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useConnection, useOptionalCoreClient } from '../../app/core-client';
import {
  ActionButton,
  Button,
  Card,
  Dialog,
  DialogFooter,
  InlineAlert,
  Modal,
  Page,
  PageHeader,
  Skeleton,
  StatusLight,
  TextField,
} from '../../primitives';
import { isUnauthenticated, useAccountCredentials, useAccountIdentity } from '../account/session';
import {
  CascadeImpactList,
  hasCascadePreviewSupport,
  useCascadePreview,
} from '../chat/CascadeImpactList';
import { useWorkspaceAcceptsChanges, type WorkspaceKnownLifecycleCommandState } from '../chat/data';
import { WorkspaceRepositoryCard } from '../workspace/WorkspaceRepositoryCard';
import { parseWorkspaceFreezeRefusal, WorkspaceFreezeRefusalPanel } from '../workspace-freeze';
import {
  isArchiveDrainingError,
  isUnknownLifecycleOutcome,
  useArchiveWorkspace,
  useCurrentWorkspaceId,
  useDeleteWorkspace,
  useRefreshWorkspaceDiscovery,
  useRefreshWorkspaceLifecycleState,
  useSettingsWorkspace,
  useSharedUnarchiveWorkspaceState,
  useUnarchiveWorkspace,
  useUpdateWorkspaceName,
  useWorkspaceSummaries,
} from './data';

/**
 * General settings (WP-7, board 10).
 *
 * The shell sidebar owns category navigation; this page contains only Workspace-authorized settings.
 * Appearance lives at `/settings/appearance` (AppearanceScreen). Deployment administration for Configuration and Gateway is a separately gated Settings workflow.
 * Honors §9.13: skeleton form, inline save error, and Save disabled when disconnected.
 */
export function GeneralSettingsScreen() {
  const workspaceId = useCurrentWorkspaceId();
  const workspace = useSettingsWorkspace(workspaceId);
  const updateName = useUpdateWorkspaceName(workspaceId);
  const expired = isUnauthenticated(updateName.error);
  const deleteWorkspace = useDeleteWorkspace();
  const summaries = useWorkspaceSummaries();
  const { failed: disconnected } = useConnection();

  const [displayName, setDisplayName] = useState('');
  const [lifecycleCommand, setLifecycleCommand] = useState<{
    readonly workspaceId: string;
    readonly state: WorkspaceKnownLifecycleCommandState;
  } | null>(null);

  useEffect(() => {
    if (workspace.data?.name) {
      setDisplayName(workspace.data.name);
    }
  }, [workspace.data?.name]);

  const loading = !workspaceId || workspace.isLoading;
  const loadError = workspace.isError;
  const workspaceSummary = summaries.data?.find((item) => item.workspace.id === workspaceId);
  const deletionOutcome = deleteWorkspace.isSuccess ? deleteWorkspace.data.deletion : null;
  const deletionVariables = deleteWorkspace.variables ?? null;
  const activeCommandState =
    workspaceId && lifecycleCommand?.workspaceId === workspaceId ? lifecycleCommand.state : null;

  useEffect(() => {
    if (!workspaceId || lifecycleCommand?.workspaceId !== workspaceId) return;
    if (workspace.data?.deletionPending) {
      setLifecycleCommand(null);
      return;
    }
    if (
      workspace.data?.status === 'archived' &&
      (!workspaceSummary || workspaceSummary.workspace.status === 'archived')
    ) {
      setLifecycleCommand(null);
    }
  }, [
    lifecycleCommand,
    workspace.data?.deletionPending,
    workspace.data?.status,
    workspaceId,
    workspaceSummary,
  ]);

  const projectionAcceptsChanges = useWorkspaceAcceptsChanges(workspaceId, workspace.data);
  const acceptsChanges = useWorkspaceAcceptsChanges(
    workspaceId,
    workspace.data,
    activeCommandState
  );
  const deletionPending = Boolean(workspace.data?.deletionPending);
  const archiving =
    !deletionPending && projectionAcceptsChanges && activeCommandState === 'archiving';
  const settledArchived = !deletionPending && !archiving && !acceptsChanges;

  function retry() {
    void workspace.refetch();
  }

  function save() {
    if (!acceptsChanges || expired || disconnected || updateName.isPending) return;
    const next = displayName.trim();
    if (!next || !workspaceId) return;
    updateName.mutate(next);
  }

  function closeLifecycleOutcome() {
    deleteWorkspace.reset();
  }

  const dirty = Boolean(workspace.data && displayName.trim() !== workspace.data.name);
  const saveDisabled =
    !acceptsChanges ||
    expired ||
    disconnected ||
    !dirty ||
    updateName.isPending ||
    !displayName.trim();

  return (
    <Page>
      <PageHeader
        eyebrow="Workspace"
        title="General"
        subtitle="Workspace identity, knowledge, and lifecycle."
        actions={
          disconnected ? (
            <StatusLight tone="notice">Save disabled — disconnected</StatusLight>
          ) : null
        }
      />

      {deletionOutcome && deletionVariables ? (
        <WorkspaceDeletionOutcome
          deletion={deletionOutcome}
          deleteVariables={deletionVariables}
          onDone={closeLifecycleOutcome}
        />
      ) : loading ? (
        <Skeleton lines={6} />
      ) : loadError ? (
        <InlineAlert
          message={
            workspace.error instanceof ApiCallError &&
            (workspace.error.status === 401 ||
              workspace.error.status === 403 ||
              workspace.error.code === 'workspace_access_denied')
              ? 'Workspace access denied.'
              : "Couldn't load settings."
          }
          onRetry={retry}
        />
      ) : workspace.data ? (
        <>
          <section className="flex flex-col gap-3" aria-labelledby="settings-workspace">
            <h2
              id="settings-workspace"
              className="text-eyebrow font-bold tracking-eyebrow text-fg-muted"
            >
              Workspace
            </h2>
            <Card className="flex flex-col gap-3">
              <TextField
                label="Display name"
                value={displayName}
                onChange={setDisplayName}
                isDisabled={disconnected || !acceptsChanges}
                description="Shown in the sidebar and in Needs you for this Workspace."
              />
              <p className="text-xs text-fg-muted">
                Theme and density live under{' '}
                <Link
                  to="/settings/appearance"
                  className="font-bold text-accent outline-none hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
                >
                  Appearance
                </Link>
                .
              </p>
              {expired ? (
                <InlineAlert
                  message="Your sign-in expired. This name stays here only while this page is open. Copy it before signing in again."
                  action={
                    <Button
                      size="sm"
                      isDisabled={disconnected}
                      onPress={() => window.location.reload()}
                    >
                      Sign in again
                    </Button>
                  }
                />
              ) : updateName.isError ? (
                <InlineAlert
                  message="Couldn't save that display name."
                  onRetry={acceptsChanges ? save : undefined}
                />
              ) : null}
              <div className="flex justify-end gap-2">
                <ActionButton
                  isQuiet
                  size="sm"
                  isDisabled={disconnected || !acceptsChanges || !dirty || updateName.isPending}
                  onPress={() => setDisplayName(workspace.data?.name ?? '')}
                >
                  Reset
                </ActionButton>
                <Button size="sm" isDisabled={saveDisabled} onPress={save}>
                  Save changes
                </Button>
              </div>
            </Card>
          </section>
          {workspace.data.repositorySupply && (
            <WorkspaceRepositoryCard
              key={workspace.data.id}
              workspaceId={workspace.data.id}
              directWorkspace={workspace.data}
              knownCommandState={activeCommandState}
              repository={workspace.data.repositorySupply}
              disconnected={disconnected}
              refresh={workspace.refetch}
            />
          )}
          <KnowledgeSection
            knowledgeCount={workspace.data.counts.knowledgeEntryCount}
            disconnected={disconnected}
          />
          <WorkspaceLifecycleSection
            archived={settledArchived}
            archiving={archiving}
            disconnected={disconnected}
            deleteWorkspace={deleteWorkspace}
            onCommandState={(state) =>
              setLifecycleCommand({ workspaceId: workspace.data.id, state })
            }
            onReopened={() => setLifecycleCommand(null)}
            registryRevision={workspaceSummary?.registryRevision ?? null}
            relation={workspaceSummary ?? null}
            workspace={workspace.data}
          />
        </>
      ) : null}
    </Page>
  );
}

/**
 * Knowledge / Memory section — deep-link into the Knowledge surface.
 *
 * @param props Knowledge entry count for the active workspace.
 */
function KnowledgeSection({
  knowledgeCount,
  disconnected,
}: {
  knowledgeCount: number | null;
  disconnected: boolean;
}) {
  const known =
    knowledgeCount === null
      ? 'The number is not available.'
      : knowledgeCount === 0
        ? 'No knowledge entries yet.'
        : `${knowledgeCount} entr${knowledgeCount === 1 ? 'y' : 'ies'} saved for agents.`;
  return (
    <section className="flex flex-col gap-3" aria-labelledby="settings-knowledge">
      <h2 id="settings-knowledge" className="text-eyebrow font-bold tracking-eyebrow text-fg-muted">
        Knowledge & Memory
      </h2>
      <Card className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-bold text-fg-strong">Workspace knowledge</p>
          <p className="text-xs text-fg-muted">
            {known}
            {knowledgeCount !== null && disconnected ? ' Counts may be stale.' : ''}
          </p>
        </div>
        <Link
          to="/knowledge"
          className="inline-flex h-7 items-center rounded-full border border-border bg-card px-3 text-xs font-bold text-fg outline-none hover:border-border-hover hover:bg-sunken focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
        >
          Open Knowledge
        </Link>
      </Card>
    </section>
  );
}

type WorkspaceLifecycleRelation = {
  readonly isOwner?: boolean;
  readonly membershipStatus?: string | null;
  readonly accessCause?: string;
};

type ExtendedWorkspaceRecord = WorkspaceRecord & {
  readonly deletionPending?: boolean;
  readonly isOwner?: boolean;
  readonly membershipStatus?: string | null;
  readonly accessCause?: string;
};

/** Active Workspace owners and deployment administrators may archive or reopen a Workspace. */
export function useCanManageWorkspaceLifecycle(
  relation: WorkspaceLifecycleRelation | null | undefined
): boolean {
  const directAuthority = Boolean(
    relation &&
      ((relation.isOwner && relation.membershipStatus === 'active') ||
        relation.accessCause === 'administrator')
  );
  const authority = useServerAdministratorAuthority(Boolean(relation && !directAuthority));
  return directAuthority || authority === 'admin';
}

/** Selected-Workspace lifecycle controls governed by the multi-user Workspace owner. */
function WorkspaceLifecycleSection({
  archived,
  archiving,
  deleteWorkspace,
  disconnected,
  onCommandState,
  onReopened,
  registryRevision,
  relation,
  workspace,
}: {
  archived: boolean;
  archiving: boolean;
  deleteWorkspace: ReturnType<typeof useDeleteWorkspace>;
  disconnected: boolean;
  onCommandState: (state: WorkspaceKnownLifecycleCommandState) => void;
  onReopened: () => void;
  registryRevision: number | null;
  relation: WorkspaceLifecycleRelation | null;
  workspace: ExtendedWorkspaceRecord;
}) {
  const personal = workspace.kind === 'personal';
  const canManage = useCanManageWorkspaceLifecycle(relation ?? workspace);
  const refreshLifecycleState = useRefreshWorkspaceLifecycleState(workspace.id);
  const deletionPending = Boolean(workspace.deletionPending);
  const lifecycleWorkspace = archived ? { ...workspace, status: 'archived' as const } : workspace;

  return (
    <section className="flex flex-col gap-3" aria-labelledby="settings-lifecycle">
      <h2 id="settings-lifecycle" className="text-eyebrow font-bold tracking-eyebrow text-fg-muted">
        Lifecycle
      </h2>
      <Card className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-bold text-fg-strong">
            {deletionPending
              ? 'Deletion pending'
              : archiving
                ? 'Archiving Workspace'
                : archived
                  ? 'Archived, read only'
                  : 'Archive Workspace'}
          </p>
          <p className="mt-1 text-xs text-fg-muted">
            {personal
              ? 'A personal home cannot be archived.'
              : deletionPending
                ? 'Permanent deletion is in progress. This Workspace cannot be reopened.'
                : archiving
                  ? 'Work in this Workspace is stopping. Members and administrators who have access can still read earlier Threads, Knowledge pages, and Artifacts.'
                  : archived
                    ? 'New work and changes are paused. Members and administrators who have access can still read earlier Threads, Knowledge pages, and Artifacts.'
                    : 'Pause new work, stop running work and connected Channels, and keep earlier Threads, Knowledge pages, and Artifacts read only.'}
          </p>
        </div>
        {personal ? (
          <StatusLight tone="neutral">Archive unavailable</StatusLight>
        ) : deletionPending ? (
          <StatusLight tone="notice">Deletion pending</StatusLight>
        ) : archiving ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              isDisabled={disconnected}
              onPress={() => void refreshLifecycleState()}
            >
              Check Workspace
            </Button>
            {canManage ? (
              <ReopenWorkspaceDialog
                key={`reopen-archiving:${workspace.id}`}
                archiving
                disconnected={disconnected}
                onReopened={onReopened}
                triggerLabel="Reopen Workspace"
                workspace={workspace}
              />
            ) : null}
          </div>
        ) : archived ? (
          canManage ? (
            <ReopenWorkspaceDialog
              key={`reopen:${workspace.id}`}
              disconnected={disconnected}
              onReopened={onReopened}
              triggerLabel="Reopen Workspace"
              workspace={lifecycleWorkspace}
            />
          ) : (
            <StatusLight tone="neutral">Archived, read only</StatusLight>
          )
        ) : canManage ? (
          <ArchiveWorkspaceDialog
            key={`archive:${workspace.id}`}
            disconnected={disconnected}
            onCommandState={onCommandState}
            workspace={workspace}
          />
        ) : (
          <StatusLight tone="neutral">Owner or administrator only</StatusLight>
        )}
      </Card>
      <Card className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-bold text-fg-strong">Delete Workspace</p>
          <p className="mt-1 text-xs text-fg-muted">
            {personal
              ? 'A personal home cannot be deleted.'
              : 'Deleting removes this Workspace for every member. This cannot be undone.'}
          </p>
        </div>
        {personal ? (
          <StatusLight tone="neutral">Deletion unavailable</StatusLight>
        ) : registryRevision === null ? (
          <InlineAlert message="Workspace lifecycle state is unavailable." />
        ) : (
          <DeleteWorkspaceDialog
            key={workspace.id}
            deleteWorkspace={deleteWorkspace}
            disconnected={disconnected}
            registryRevision={registryRevision}
            workspace={workspace}
          />
        )}
      </Card>
    </section>
  );
}

function formatEnglishList(parts: readonly string[]): string {
  if (parts.length <= 1) return parts[0] ?? '';
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}`;
}

/** Summarizes Core's numeric archive preview plus who can still read the Workspace afterwards. */
function ArchiveConsequencesSummary({ affected }: { readonly affected?: CascadeAffectedSummary }) {
  const runningGoalCount = affected ? affected.goals.filter((goal) => goal.running).length : null;
  const runningTaskCount = affected ? affected.tasks.filter((task) => task.running).length : null;
  const runningWorkCount = affected ? affected.runningCount : null;
  const waitingRequestCount = affected ? affected.pendingRequests.length : null;
  const enabledAutomations = affected?.enabledAutomationCount;
  const connectedChannels = affected?.connectedChannelCount;

  const runningParts: string[] = [];
  if (runningGoalCount !== null && runningGoalCount > 0) {
    runningParts.push(`${runningGoalCount} running ${runningGoalCount === 1 ? 'Goal' : 'Goals'}`);
  }
  if (runningTaskCount !== null && runningTaskCount > 0) {
    runningParts.push(`${runningTaskCount} running ${runningTaskCount === 1 ? 'Task' : 'Tasks'}`);
  }
  if (runningWorkCount !== null && runningWorkCount > 0) {
    runningParts.push(
      `${runningWorkCount} running work ${runningWorkCount === 1 ? 'item' : 'items'}`
    );
  }

  const bullets: string[] = [];
  if (runningParts.length > 0) {
    bullets.push(`${formatEnglishList(runningParts)} will stop, and open Sandboxes will close.`);
  }
  if (waitingRequestCount !== null && waitingRequestCount > 0) {
    bullets.push(
      `${waitingRequestCount} waiting ${waitingRequestCount === 1 ? 'request' : 'requests'} will end.`
    );
  }
  if (typeof enabledAutomations === 'number') {
    const hasAutomations = enabledAutomations > 0;
    const automationWords = `${enabledAutomations} enabled ${enabledAutomations === 1 ? 'Automation' : 'Automations'} will stop`;
    if (typeof connectedChannels === 'number') {
      const hasChannels = connectedChannels > 0;
      const channelWords = `${connectedChannels} connected ${connectedChannels === 1 ? 'Channel' : 'Channels'} will stop`;
      if (hasAutomations && hasChannels) {
        bullets.push(`${automationWords}, and ${channelWords}.`);
      } else if (hasAutomations) {
        bullets.push(`${automationWords}.`);
      } else if (hasChannels) {
        bullets.push(`${channelWords}.`);
      }
    } else if (hasAutomations) {
      bullets.push(
        `${automationWords}. The number of connected Channels is not known; connected Channels will also stop.`
      );
    } else {
      bullets.push('The number of connected Channels is not known; connected Channels will stop.');
    }
  } else if (affected !== undefined) {
    bullets.push('Enabled Automations and connected Channels will stop.');
  }

  const noRunningWorkOrRequests =
    affected !== undefined && runningParts.length === 0 && waitingRequestCount === 0;

  return (
    <section
      aria-label="What archiving changes"
      className="flex flex-col gap-1.5 rounded-ok border border-separator bg-sunken/40 p-3 text-xs text-fg-muted"
    >
      {affected === undefined ? (
        <p className="text-fg">
          Enabled Automations and connected Channels will stop. Open Sandboxes will also close.
        </p>
      ) : bullets.length === 0 ? (
        <p className="text-fg">Nothing is running in this Workspace right now.</p>
      ) : (
        <>
          {noRunningWorkOrRequests ? (
            <p className="text-fg">No work or waiting requests are running right now.</p>
          ) : null}
          <ul className="flex list-disc flex-col gap-1 pl-4 text-fg">
            {bullets.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </>
      )}
      <p>
        After archiving, this Workspace is archived, read only. Members and administrators who have
        access can still read earlier Threads, Knowledge pages, and Artifacts.
      </p>
    </section>
  );
}

/** Digest-bound confirmation dialog for archiving one active non-personal Workspace. */
function ArchiveWorkspaceDialog({
  disconnected,
  onCommandState,
  workspace,
}: {
  disconnected: boolean;
  onCommandState: (state: WorkspaceKnownLifecycleCommandState) => void;
  workspace: WorkspaceRecord;
}) {
  const [open, setOpen] = useState(false);
  const [digestChanged, setDigestChanged] = useState(false);
  const [pendingRequestId, setPendingRequestId] = useState<string | null>(null);
  const submitInFlight = useRef(false);
  const client = useOptionalCoreClient();
  const previewSupported = hasCascadePreviewSupport(client);
  const archiveWorkspace = useArchiveWorkspace();
  const refreshLifecycleState = useRefreshWorkspaceLifecycleState(workspace.id);
  const archivePreview = useCascadePreview(
    { workspaceId: workspace.id, action: 'workspace.archive' },
    open
  );

  const errorForWorkspace =
    archiveWorkspace.isError && archiveWorkspace.variables?.workspaceId === workspace.id
      ? archiveWorkspace.error
      : null;
  const unknownOutcome = errorForWorkspace !== null && isUnknownLifecycleOutcome(errorForWorkspace);
  const previewBlocking =
    previewSupported &&
    (archivePreview.isLoading || archivePreview.isError || !archivePreview.data);
  const confirmDisabled =
    disconnected || archiveWorkspace.isPending || previewBlocking || unknownOutcome;

  function changeOpen(next: boolean) {
    if (!next && archiveWorkspace.isPending) return;
    setOpen(next);
    if (!next) {
      setDigestChanged(false);
      if (!unknownOutcome) {
        setPendingRequestId(null);
        if (archiveWorkspace.isError) archiveWorkspace.reset();
      }
    }
  }

  function sendArchive(
    requestId: string,
    confirmCascadeDigest: string | undefined,
    refreshOnError = false
  ) {
    if (submitInFlight.current) return;
    submitInFlight.current = true;
    setDigestChanged(false);
    archiveWorkspace.mutate(
      {
        workspaceId: workspace.id,
        requestId,
        ...(confirmCascadeDigest ? { confirmCascadeDigest } : {}),
      },
      {
        onSuccess: (result) => {
          setPendingRequestId(null);
          if (!result.deletionPending) {
            onCommandState(result.state === 'archiving' ? 'archiving' : 'archived');
          }
          setOpen(false);
        },
        onError: (error) => {
          if (isArchiveDrainingError(error)) {
            setPendingRequestId(null);
            archiveWorkspace.reset();
            onCommandState('archiving');
            setOpen(false);
            return;
          }
          if (
            error instanceof ApiCallError &&
            error.status === 409 &&
            error.code === 'cascade_confirmation_required'
          ) {
            setPendingRequestId(null);
            setDigestChanged(true);
            archiveWorkspace.reset();
            void archivePreview.refetch();
            return;
          }
          if (refreshOnError) void refreshLifecycleState();
        },
        onSettled: () => {
          submitInFlight.current = false;
        },
      }
    );
  }

  function submit() {
    if (confirmDisabled) return;
    const nextRequestId = pendingRequestId ?? createRequestId();
    setPendingRequestId(nextRequestId);
    sendArchive(nextRequestId, archivePreview.data?.confirmationDigest);
  }

  function checkAfterUnknown() {
    if (disconnected || archiveWorkspace.isPending || !pendingRequestId) return;
    sendArchive(pendingRequestId, archiveWorkspace.variables?.confirmCascadeDigest, true);
  }

  return (
    <Modal
      isDismissable={!archiveWorkspace.isPending}
      isOpen={open}
      onOpenChange={changeOpen}
      trigger={
        <Button
          variant="secondary"
          size="sm"
          isDisabled={disconnected || archiveWorkspace.isPending}
        >
          Archive Workspace
        </Button>
      }
    >
      <Dialog
        title="Archive Workspace"
        closeLabel={archiveWorkspace.isPending ? undefined : 'Close archive confirmation'}
      >
        <p>
          Archive {workspace.name}? New work and changes stop until someone reopens this Workspace.
        </p>
        <CascadeImpactList
          action="workspace.archive"
          preview={archivePreview.data}
          isLoading={archivePreview.isLoading}
          isError={archivePreview.isError}
          onRetry={() => void archivePreview.refetch()}
        />
        <ArchiveConsequencesSummary affected={archivePreview.data?.affected} />
        {digestChanged ? (
          <InlineAlert
            variant="notice"
            message="Affected work in this Workspace changed. Review the updated summary before confirming."
          />
        ) : null}
        {unknownOutcome ? (
          <InlineAlert
            variant="notice"
            message="Couldn't confirm whether archiving finished. Check the Workspace state before making another decision."
            action={
              <Button
                variant="secondary"
                size="sm"
                isDisabled={disconnected || archiveWorkspace.isPending}
                onPress={checkAfterUnknown}
              >
                Check Workspace
              </Button>
            }
          />
        ) : errorForWorkspace ? (
          <ArchiveOrReopenFailure action="archive" error={errorForWorkspace} />
        ) : null}
        <DialogFooter>
          <Button slot="close" variant="secondary" isDisabled={archiveWorkspace.isPending}>
            Cancel
          </Button>
          <Button variant="primary" isDisabled={confirmDisabled} onPress={submit}>
            Archive Workspace
          </Button>
        </DialogFooter>
      </Dialog>
    </Modal>
  );
}

/** Shared confirmation dialog for reopening an archived or archiving Workspace. */
export function ReopenWorkspaceDialog({
  archiving = false,
  disconnected,
  onReopened,
  triggerLabel = 'Reopen Workspace',
  workspace,
}: {
  archiving?: boolean;
  disconnected: boolean;
  onReopened?: () => void;
  triggerLabel?: string;
  workspace: Pick<WorkspaceRecord, 'id' | 'name' | 'status'>;
}) {
  const [open, setOpen] = useState(false);
  const submitInFlight = useRef(false);
  const reopenable = workspace.status === 'archived' || archiving;
  const unarchiveWorkspace = useUnarchiveWorkspace(workspace.id);
  const sharedUnarchive = useSharedUnarchiveWorkspaceState(
    workspace.id,
    reopenable ? 'archived' : 'active'
  );
  const refreshLifecycleState = useRefreshWorkspaceLifecycleState(workspace.id);
  const reopenPreview = useCascadePreview(
    { workspaceId: workspace.id, action: 'workspace.archive' },
    open && workspace.status === 'archived'
  );
  const enabledAutomations = reopenPreview.data?.affected.enabledAutomationCount;

  const isPending = unarchiveWorkspace.isPending || sharedUnarchive.isPending;
  const unknownRequestId = sharedUnarchive.unresolvedUnknownRequestId;
  const unknownOutcome = unknownRequestId !== null;
  const errorForWorkspace =
    !unknownOutcome &&
    unarchiveWorkspace.isError &&
    unarchiveWorkspace.variables?.workspaceId === workspace.id
      ? unarchiveWorkspace.error
      : null;
  const confirmDisabled = disconnected || isPending || unknownOutcome;

  useEffect(() => {
    if (!reopenable && open) {
      onReopened?.();
      setOpen(false);
    }
  }, [onReopened, open, reopenable]);

  function changeOpen(next: boolean) {
    if (!next && isPending) return;
    setOpen(next);
    if (!next && !unknownOutcome && unarchiveWorkspace.isError) {
      unarchiveWorkspace.reset();
    }
  }

  function sendReopen(requestId: string, refreshOnError = false) {
    if (submitInFlight.current) return;
    submitInFlight.current = true;
    unarchiveWorkspace.mutate(
      { workspaceId: workspace.id, requestId },
      {
        onSuccess: () => {
          onReopened?.();
          setOpen(false);
        },
        onError: () => {
          if (refreshOnError) void refreshLifecycleState();
        },
        onSettled: () => {
          submitInFlight.current = false;
        },
      }
    );
  }

  function submit() {
    if (confirmDisabled) return;
    sendReopen(createRequestId());
  }

  function checkAfterUnknown() {
    if (disconnected || isPending || !unknownRequestId) return;
    sendReopen(unknownRequestId, true);
  }

  const automationLine =
    typeof enabledAutomations === 'number'
      ? enabledAutomations === 0
        ? 'No Automations are enabled right now.'
        : `${enabledAutomations} ${enabledAutomations === 1 ? 'Automation is' : 'Automations are'} enabled and will run again at ${enabledAutomations === 1 ? 'its' : 'their'} next scheduled time.`
      : 'Enabled Automations will run again at their next scheduled time.';

  return (
    <Modal
      isDismissable={!isPending}
      isOpen={open}
      onOpenChange={changeOpen}
      trigger={
        <Button variant="secondary" size="sm" isDisabled={disconnected || isPending}>
          {triggerLabel}
        </Button>
      }
    >
      <Dialog
        title="Reopen Workspace"
        closeLabel={isPending ? undefined : 'Close reopen confirmation'}
      >
        <p>
          Reopen {workspace.name}? Members will be able to send the next message or start the next
          Task in existing Threads.
        </p>
        <section
          aria-label="What reopening changes"
          className="flex flex-col gap-1.5 rounded-ok border border-separator bg-sunken/40 p-3 text-xs text-fg-muted"
        >
          <p className="text-fg">
            Work that stopped and requests that ended when this Workspace was archived do not
            restart on their own. Connected Channels can exchange new messages again without
            replaying missed ones.
          </p>
          <p className="text-fg">
            {automationLine} Runs missed while archived do not all run at once.{' '}
            <Link
              to="/automations"
              onClick={() => changeOpen(false)}
              className="font-bold text-accent underline underline-offset-2 outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
            >
              Open Automations
            </Link>
          </p>
        </section>
        {unknownOutcome ? (
          <InlineAlert
            variant="notice"
            message="Couldn't confirm whether reopening finished. Check the Workspace state before making another decision."
            action={
              <Button
                variant="secondary"
                size="sm"
                isDisabled={disconnected || isPending}
                onPress={checkAfterUnknown}
              >
                Check Workspace
              </Button>
            }
          />
        ) : errorForWorkspace ? (
          <ArchiveOrReopenFailure action="reopen" error={errorForWorkspace} />
        ) : null}
        <DialogFooter>
          <Button slot="close" variant="secondary" isDisabled={isPending}>
            Cancel
          </Button>
          <Button variant="primary" isDisabled={confirmDisabled} onPress={submit}>
            Reopen Workspace
          </Button>
        </DialogFooter>
      </Dialog>
    </Modal>
  );
}

function ArchiveOrReopenFailure({
  action,
  error,
}: {
  action: 'archive' | 'reopen';
  error: unknown;
}) {
  const refusal = parseWorkspaceFreezeRefusal(error);
  if (refusal) {
    return <WorkspaceFreezeRefusalPanel refusal={refusal} />;
  }
  const sharing = parseWorkspaceSharingError(error);
  if (
    sharing?.code === 'workspace_access_denied' ||
    (error instanceof ApiCallError && (error.status === 401 || error.status === 403))
  ) {
    return <InlineAlert message="Workspace access denied." />;
  }
  if (error instanceof ApiCallError && error.status === 409) {
    return (
      <InlineAlert
        message={
          action === 'archive'
            ? 'Archiving conflicts with the current Workspace state.'
            : 'Reopening conflicts with the current Workspace state.'
        }
      />
    );
  }
  return (
    <InlineAlert
      message={
        action === 'archive'
          ? "Couldn't archive that Workspace."
          : "Couldn't reopen that Workspace."
      }
    />
  );
}

/** Typed-name destructive confirmation for the settled Workspace deletion operation. */
function DeleteWorkspaceDialog({
  deleteWorkspace,
  disconnected,
  registryRevision,
  workspace,
}: {
  deleteWorkspace: ReturnType<typeof useDeleteWorkspace>;
  disconnected: boolean;
  registryRevision: number;
  workspace: WorkspaceRecord;
}) {
  const [open, setOpen] = useState(false);
  const [typedName, setTypedName] = useState('');
  const submitInFlight = useRef(false);
  const refreshWorkspaceDiscovery = useRefreshWorkspaceDiscovery();
  const authority = useServerAdministratorAuthority(open);
  const deletePreview = useCascadePreview(
    { workspaceId: workspace.id, action: 'workspace.delete' },
    open
  );
  const errorForWorkspace =
    deleteWorkspace.isError && deleteWorkspace.variables?.workspaceId === workspace.id
      ? deleteWorkspace.error
      : null;
  const terminalRefusal = errorForWorkspace !== null && isTerminalDeleteRefusal(errorForWorkspace);
  const exactName = typedName === workspace.name;
  const disabled = disconnected || deleteWorkspace.isPending || !exactName || terminalRefusal;

  function changeOpen(next: boolean) {
    if (!next && deleteWorkspace.isPending) return;
    setOpen(next);
    if (!next) {
      setTypedName('');
      if (deleteWorkspace.isError) deleteWorkspace.reset();
    }
  }

  function refreshAfterConflict() {
    deleteWorkspace.reset();
    setTypedName('');
    setOpen(false);
    void refreshWorkspaceDiscovery();
  }

  function submit() {
    if (disabled || submitInFlight.current) return;
    submitInFlight.current = true;
    const prior = deleteWorkspace.variables;
    const retrySameRequest =
      errorForWorkspace !== null &&
      !terminalRefusal &&
      prior?.workspaceId === workspace.id &&
      prior.expectedRegistryRevision === registryRevision;
    deleteWorkspace.mutate(
      {
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        expectedRegistryRevision: registryRevision,
        confirmation: `permanently-delete-workspace:${workspace.id}:${registryRevision}`,
        requestId: retrySameRequest ? prior.requestId : createRequestId(),
      },
      {
        onSuccess: () => changeOpen(false),
        onSettled: () => {
          submitInFlight.current = false;
        },
      }
    );
  }

  return (
    <Modal
      isDismissable={!deleteWorkspace.isPending}
      isOpen={open}
      onOpenChange={changeOpen}
      trigger={
        <Button
          variant="negative"
          fillStyle="outline"
          size="sm"
          isDisabled={disconnected || deleteWorkspace.isPending}
        >
          Delete Workspace
        </Button>
      }
    >
      <Dialog
        title="Delete Workspace"
        closeLabel={deleteWorkspace.isPending ? undefined : 'Close delete confirmation'}
      >
        <p>
          Delete {workspace.name}? This removes the Workspace for every member and cannot be undone.
        </p>
        <CascadeImpactList
          action="workspace.delete"
          preview={deletePreview.data}
          isLoading={deletePreview.isLoading}
          isError={deletePreview.isError}
          onRetry={() => void deletePreview.refetch()}
        />
        <PreDeleteBackupsNotice authority={authority} />
        <TextField
          label="Type the Workspace name"
          value={typedName}
          onChange={setTypedName}
          isDisabled={deleteWorkspace.isPending}
          description={`Enter ${workspace.name} exactly.`}
        />
        {errorForWorkspace ? (
          <LifecycleFailure
            active={workspace.status === 'active'}
            error={errorForWorkspace}
            onRefresh={refreshAfterConflict}
          />
        ) : null}
        <DialogFooter>
          <Button slot="close" variant="secondary" isDisabled={deleteWorkspace.isPending}>
            Cancel
          </Button>
          <Button variant="negative" isDisabled={disabled} onPress={submit}>
            Permanently delete
          </Button>
        </DialogFooter>
      </Dialog>
    </Modal>
  );
}

/** Result of one deletion command issued from this screen. */
function WorkspaceDeletionOutcome({
  deletion,
  deleteVariables,
  onDone,
}: {
  deletion: WorkspaceDeletionState;
  deleteVariables: {
    workspaceId: string;
    workspaceName: string;
  };
  onDone: () => void;
}) {
  const blocked = deletion.status === 'active' && deletion.phase === 'blocked';
  const deleted = deletion.status === 'deleted';
  const authority = useServerAdministratorAuthority(!blocked);

  const title = blocked
    ? 'Deletion blocked'
    : deleted
      ? 'Workspace deleted'
      : 'Deletion in progress';
  const message = blocked
    ? `${deleteVariables.workspaceName} was not deleted. Resolve the blocker before starting a new deletion request.`
    : deleted
      ? `${deleteVariables.workspaceName} was deleted.`
      : `${deleteVariables.workspaceName} has a recorded deletion request in phase ${deletion.phase}.`;

  return (
    <section className="flex flex-col gap-3" aria-labelledby="workspace-deletion-outcome">
      <h2
        id="workspace-deletion-outcome"
        className="text-eyebrow font-bold tracking-eyebrow text-fg-muted"
      >
        Workspace lifecycle
      </h2>
      <Card className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <p className="text-lg font-heading text-fg-strong">{title}</p>
          <p className="text-sm text-fg">{message}</p>
          <p className="text-xs text-fg-muted">
            Workspace {deletion.workspaceId} · deletion request {deletion.requestId} · phase{' '}
            {deletion.phase}
          </p>
        </div>
        {!blocked ? <PostDeleteBackupsOutcome deletion={deletion} authority={authority} /> : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onPress={onDone}>
            Done
          </Button>
        </div>
      </Card>
    </section>
  );
}

const BACKUP_OPERATOR_GUIDE_URL =
  'https://github.com/lingkaix/openkit/blob/main/skills/openkit-ops/references/nanocore-operations.en.md#backup-and-restore';

type ServerAdministratorAuthority = 'admin' | 'member' | 'unknown';

/** Resolves current server-administrator authority for backup-removal guidance; fails closed when unverified. */
function useServerAdministratorAuthority(enabled: boolean): ServerAdministratorAuthority {
  const identity = useAccountIdentity();
  const caller = identity.isSuccess && identity.fetchStatus === 'idle' ? identity.data : undefined;
  const { current: credentials } = useAccountCredentials(
    enabled && !!caller && caller.kind !== 'local'
  );
  if (!caller) return 'unknown';
  if (caller.kind === 'local') return 'admin';
  if (!credentials) return 'unknown';
  return credentials.canManageServerCredentials ? 'admin' : 'member';
}

function BackupRemovalAuthorityLine({
  authority,
}: {
  readonly authority: ServerAdministratorAuthority;
}) {
  if (authority !== 'admin') {
    return <p>Only a server administrator can remove them.</p>;
  }
  return (
    <p>
      You can remove them afterwards.{' '}
      <a
        href={BACKUP_OPERATOR_GUIDE_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="font-bold text-accent underline underline-offset-2 outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
      >
        Operator guide
      </a>
    </p>
  );
}

/** Discloses only what is known before confirmation about backups, saved secrets, and removal rights. */
function PreDeleteBackupsNotice({
  authority,
}: {
  readonly authority: ServerAdministratorAuthority;
}) {
  return (
    <section
      aria-label="Backups"
      className="flex flex-col gap-1.5 rounded-ok border border-separator bg-sunken/40 p-3 text-xs text-fg-muted"
    >
      <p>
        Backups are not deleted. Earlier backups of this Workspace stay on this server and can still
        contain its saved secrets in encrypted form. After deletion, OpenKit shows which backups
        remain if it can check them.
      </p>
      <BackupRemovalAuthorityLine authority={authority} />
    </section>
  );
}

/** Shows the exact remaining backups reported after deletion, secret retention, and removal rights. */
function PostDeleteBackupsOutcome({
  deletion,
  authority,
}: {
  readonly deletion: WorkspaceDeletionState;
  readonly authority: ServerAdministratorAuthority;
}) {
  const wholeServerNote = (
    <p className="text-[11px] text-fg-muted">
      Backups of the whole server are kept separately and can also contain this Workspace.
    </p>
  );

  if (deletion.status !== 'deleted') {
    return (
      <section
        aria-label="Backups"
        className="flex flex-col gap-2 rounded-ok border border-separator bg-sunken/40 p-3 text-xs text-fg-muted"
      >
        <p>The deletion is not finished. No backup list is available yet.</p>
        {wholeServerNote}
      </section>
    );
  }

  const remaining = deletion.remainingBackupIds;
  const cleanupIncomplete = deletion.phase !== 'cleaned';

  if (remaining === undefined) {
    return (
      <section
        aria-label="Backups"
        className="flex flex-col gap-2 rounded-ok border border-separator bg-sunken/40 p-3 text-xs text-fg-muted"
      >
        <InlineAlert
          variant="notice"
          message="OpenKit could not check which backups are left. Some may still exist."
        />
        {deletion.recoveryBackupId ? (
          <p>
            A last copy was made at the deletion:{' '}
            <span className="break-all font-mono text-fg-strong">{deletion.recoveryBackupId}</span>.
            It contains no saved secrets.
            {cleanupIncomplete ? ' Do not remove it yet; the deletion is not finished.' : ''}
          </p>
        ) : null}
        <BackupRemovalAuthorityLine authority={authority} />
        {wholeServerNote}
      </section>
    );
  }

  const earlierBackups = Array.from(
    new Set(remaining.filter((backupId) => backupId !== deletion.recoveryBackupId))
  );
  const finalCopyRemaining =
    deletion.recoveryBackupId !== null && remaining.includes(deletion.recoveryBackupId)
      ? deletion.recoveryBackupId
      : null;

  return (
    <section
      aria-label="Backups"
      className="flex flex-col gap-2 rounded-ok border border-separator bg-sunken/40 p-3 text-xs text-fg-muted"
    >
      {earlierBackups.length > 0 ? (
        <>
          <p>
            These backups are still on this server and can contain saved secrets in encrypted form:
          </p>
          <ul
            aria-label="Earlier backups of this Workspace"
            className="flex flex-col gap-1 font-mono text-xs text-fg-strong"
          >
            {earlierBackups.map((backupId) => (
              <li key={backupId} className="break-all">
                {backupId}
              </li>
            ))}
          </ul>
          <BackupRemovalAuthorityLine authority={authority} />
        </>
      ) : (
        <p className="text-fg-strong">
          No earlier backups of this Workspace are left on this server.
        </p>
      )}
      {finalCopyRemaining ? (
        <p>
          A last copy was made at the deletion:{' '}
          <span className="break-all font-mono text-fg-strong">{finalCopyRemaining}</span>. It
          contains no saved secrets.
          {cleanupIncomplete ? ' Do not remove it yet; the deletion is not finished.' : ''}
        </p>
      ) : null}
      {earlierBackups.length === 0 && finalCopyRemaining ? (
        <BackupRemovalAuthorityLine authority={authority} />
      ) : null}
      {wholeServerNote}
    </section>
  );
}

/** Terminal authority/state refusals require a fresh confirmed action, not an in-dialog replay. */
function isTerminalDeleteRefusal(error: unknown): boolean {
  return (
    error instanceof ApiCallError &&
    (error.status === 401 || error.status === 403 || error.status === 409)
  );
}

/** Safe lifecycle failure projection; raw transport and server text never render. */
function LifecycleFailure({
  active,
  error,
  onRefresh,
  onRetry,
}: {
  active: boolean;
  error: unknown;
  onRefresh?: () => void;
  onRetry?: () => void;
}) {
  const refusal = parseWorkspaceFreezeRefusal(error);
  if (refusal) {
    return <WorkspaceFreezeRefusalPanel refusal={refusal} onRetry={onRetry} />;
  }

  const sharing = parseWorkspaceSharingError(error);
  if (sharing?.code === 'workspace_access_denied') {
    return <InlineAlert message="Workspace access denied." />;
  }
  if (sharing?.code === 'personal_workspace_not_deletable') {
    return <InlineAlert message="A personal home cannot be deleted." />;
  }
  if (sharing?.code === 'workspace_deletion_blocked') {
    return (
      <div className="flex flex-col gap-2">
        <InlineAlert message="Deletion is blocked by retention policy." />
        {sharing.details.holdRecordIds.length > 0 ? (
          <ul className="flex flex-col gap-1 text-xs text-fg-muted" aria-label="Retention holds">
            {sharing.details.holdRecordIds.map((holdRecordId) => (
              <li key={holdRecordId}>{holdRecordId}</li>
            ))}
          </ul>
        ) : null}
      </div>
    );
  }
  if (sharing?.code === 'workspace_deletion_in_progress') {
    return (
      <InlineAlert
        message={`Another deletion request is already in progress in phase ${sharing.details.phase}.`}
      />
    );
  }
  if (sharing?.code === 'revision_conflict') {
    return (
      <InlineAlert
        message="Workspace changed. Refresh settings before starting a new deletion request."
        action={
          onRefresh ? (
            <Button variant="secondary" size="sm" onPress={onRefresh}>
              Refresh settings
            </Button>
          ) : undefined
        }
      />
    );
  }
  if (error instanceof ApiCallError && (error.status === 401 || error.status === 403)) {
    return <InlineAlert message="Workspace access denied." />;
  }
  if (error instanceof ApiCallError && error.code === 'recovery_required') {
    return <InlineAlert message="Recovery requires operator inspection." />;
  }
  if (error instanceof ApiCallError && error.status === 409) {
    if (active && error.code === 'workspace_lifecycle_conflict') {
      return <InlineAlert message="Archive this Workspace first, then delete it here." />;
    }
    return <InlineAlert message="Deletion conflicts with the current Workspace state." />;
  }
  return <InlineAlert message="Couldn't delete that Workspace." onRetry={onRetry} />;
}
