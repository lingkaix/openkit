import type { WorkspaceDeletionState } from '@openkit/app-api-schemas';
import {
  ApiCallError,
  createRequestId,
  parseWorkspaceSharingError,
  type WorkspaceRecord,
} from '@openkit/core-client';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useConnection } from '../../app/core-client';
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
import { useAccountCredentials, useAccountIdentity } from '../account/session';
import { CascadeImpactList, useCascadePreview } from '../chat/CascadeImpactList';
import { WorkspaceRepositoryCard } from '../workspace/WorkspaceRepositoryCard';
import { parseWorkspaceFreezeRefusal, WorkspaceFreezeRefusalPanel } from '../workspace-freeze';
import {
  useCurrentWorkspaceId,
  useDeleteWorkspace,
  useRefreshWorkspaceDiscovery,
  useSettingsWorkspace,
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
  const deleteWorkspace = useDeleteWorkspace();
  const summaries = useWorkspaceSummaries();
  const { failed: disconnected } = useConnection();

  const [displayName, setDisplayName] = useState('');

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

  function retry() {
    void workspace.refetch();
  }

  function save() {
    const next = displayName.trim();
    if (!next || !workspaceId) return;
    updateName.mutate(next);
  }

  function closeLifecycleOutcome() {
    deleteWorkspace.reset();
  }

  const dirty = Boolean(workspace.data && displayName.trim() !== workspace.data.name);
  const saveDisabled = disconnected || !dirty || updateName.isPending || !displayName.trim();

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
                isDisabled={disconnected}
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
              {updateName.isError ? (
                <InlineAlert message="Couldn't save that display name." onRetry={save} />
              ) : null}
              <div className="flex justify-end gap-2">
                <ActionButton
                  isQuiet
                  size="sm"
                  isDisabled={disconnected || !dirty || updateName.isPending}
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
            disconnected={disconnected}
            deleteWorkspace={deleteWorkspace}
            registryRevision={workspaceSummary?.registryRevision ?? null}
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

/** Selected-Workspace lifecycle controls governed by the multi-user Workspace owner. */
function WorkspaceLifecycleSection({
  deleteWorkspace,
  disconnected,
  registryRevision,
  workspace,
}: {
  deleteWorkspace: ReturnType<typeof useDeleteWorkspace>;
  disconnected: boolean;
  registryRevision: number | null;
  workspace: WorkspaceRecord;
}) {
  const personal = workspace.kind === 'personal';
  return (
    <section className="flex flex-col gap-3" aria-labelledby="settings-lifecycle">
      <h2 id="settings-lifecycle" className="text-eyebrow font-bold tracking-eyebrow text-fg-muted">
        Lifecycle
      </h2>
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
          <LifecycleFailure error={errorForWorkspace} onRefresh={refreshAfterConflict} />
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

function preDeleteBackupAuthorityNotice(authority: ServerAdministratorAuthority): string {
  switch (authority) {
    case 'admin':
      return 'Only a server administrator can remove Workspace backups. As a server administrator, you can permanently remove any remaining Workspace backups after deletion with workspace.backup-remove.';
    case 'member':
      return 'Only a server administrator can remove Workspace backups. Ask a server administrator to remove any remaining backups after deletion.';
    case 'unknown':
      return 'Only a server administrator can remove Workspace backups. If you do not have server administrator rights, ask a server administrator to remove any remaining backups after deletion.';
  }
}

/** Discloses only what is known before confirmation about backups, saved secrets, and removal rights. */
function PreDeleteBackupsNotice({
  authority,
}: {
  readonly authority: ServerAdministratorAuthority;
}) {
  return (
    <section
      aria-labelledby="workspace-delete-backups-notice"
      className="flex flex-col gap-1.5 rounded-ok border border-separator bg-sunken/40 p-3 text-xs text-fg-muted"
    >
      <p id="workspace-delete-backups-notice" className="font-bold text-fg-strong">
        Backups that remain after deletion
      </p>
      <p>
        Deleting this Workspace does not remove earlier Workspace backups or deployment backups.
        Which earlier backups remain on this server is not known until deletion finishes, and
        OpenKit lists their IDs in the deletion result.
      </p>
      <p>
        Backups are separate from live Workspace data. Earlier Workspace backups and deployment
        backups can still hold encrypted saved secrets (without the master key) until removed. The
        final copy made at deletion holds no saved secrets.
      </p>
      <p>{preDeleteBackupAuthorityNotice(authority)}</p>
    </section>
  );
}

function postDeleteBackupAuthorityNotice(
  authority: ServerAdministratorAuthority,
  workspaceId: string,
  state: 'listed' | 'none' | 'unknown' | 'in-progress'
): string {
  if (state === 'in-progress') {
    switch (authority) {
      case 'admin':
        return `Only a server administrator can remove Workspace backups. As a server administrator, check the remaining backup IDs once deletion finishes and remove any you do not want to keep for Workspace ${workspaceId} with workspace.backup-remove.`;
      case 'member':
        return `Only a server administrator can remove Workspace backups. Once deletion finishes, ask a server administrator to remove any remaining backups for Workspace ${workspaceId}.`;
      case 'unknown':
        return `Only a server administrator can remove Workspace backups. If you do not have server administrator rights, ask a server administrator to remove any remaining backups for Workspace ${workspaceId} once deletion finishes.`;
    }
  }
  if (state === 'none') {
    switch (authority) {
      case 'admin':
        return 'Only a server administrator can remove backups. As a server administrator, review any separate deployment backups if you need them removed.';
      case 'member':
        return 'Only a server administrator can remove backups. Ask a server administrator if any separate deployment backups also need to be removed.';
      case 'unknown':
        return 'Only a server administrator can remove backups. If you do not have server administrator rights, ask a server administrator if any separate deployment backups also need to be removed.';
    }
  }
  if (state === 'unknown') {
    switch (authority) {
      case 'admin':
        return `Only a server administrator can remove Workspace backups. As a server administrator, check the remaining backups for Workspace ${workspaceId} on the server and permanently remove any you do not want to keep with workspace.backup-remove using confirmation permanently-remove-workspace-backup:<backupId>.`;
      case 'member':
        return `Only a server administrator can remove Workspace backups. Ask a server administrator to check and remove any remaining backups for Workspace ${workspaceId}.`;
      case 'unknown':
        return `Only a server administrator can remove Workspace backups. If you do not have server administrator rights, ask a server administrator to check and remove any remaining backups for Workspace ${workspaceId}.`;
    }
  }
  switch (authority) {
    case 'admin':
      return `Only a server administrator can remove Workspace backups. As a server administrator, you can permanently remove each remaining backup for Workspace ${workspaceId} with workspace.backup-remove using confirmation permanently-remove-workspace-backup:<backupId>.`;
    case 'member':
      return `Only a server administrator can remove Workspace backups. Ask a server administrator to remove the backups listed above for Workspace ${workspaceId}.`;
    case 'unknown':
      return `Only a server administrator can remove Workspace backups. If you do not have server administrator rights, ask a server administrator to remove the backups listed above for Workspace ${workspaceId}.`;
  }
}

/** Shows the exact remaining backups reported by Core after deletion, secret retention, and removal rights. */
function PostDeleteBackupsOutcome({
  deletion,
  authority,
}: {
  readonly deletion: WorkspaceDeletionState;
  readonly authority: ServerAdministratorAuthority;
}) {
  if (deletion.status !== 'deleted') {
    return (
      <section
        aria-labelledby="workspace-deletion-backups"
        className="flex flex-col gap-2 rounded-ok border border-separator bg-sunken/40 p-3 text-xs text-fg-muted"
      >
        <h3 id="workspace-deletion-backups" className="font-bold text-fg-strong">
          Backups that remain
        </h3>
        <p>
          The list of remaining Workspace backups is not available until deletion finishes. Earlier
          Workspace backups and any deployment backups are not removed by Workspace deletion; they
          are separate from live Workspace data and can still hold encrypted saved secrets (without
          the master key) until removed.
        </p>
        <p>{postDeleteBackupAuthorityNotice(authority, deletion.workspaceId, 'in-progress')}</p>
      </section>
    );
  }

  const remaining = deletion.remainingBackupIds;
  const needsCleanupNote = deletion.phase !== 'cleaned';

  if (remaining === undefined) {
    return (
      <section
        aria-labelledby="workspace-deletion-backups"
        className="flex flex-col gap-2 rounded-ok border border-separator bg-sunken/40 p-3 text-xs text-fg-muted"
      >
        <h3 id="workspace-deletion-backups" className="font-bold text-fg-strong">
          Backups that remain
        </h3>
        <InlineAlert
          variant="notice"
          message="Core could not list which backups of this Workspace remain on this server."
        />
        <p>
          Earlier backups of this Workspace and any deployment backups may still exist. Backups are
          separate from live Workspace data and can still hold encrypted saved secrets (without the
          master key) until removed.
        </p>
        {deletion.recoveryBackupId ? (
          <p>
            Core recorded final deletion copy{' '}
            <span className="break-all font-mono text-fg-strong">{deletion.recoveryBackupId}</span>,
            which holds no saved secrets; it may also remain on this server.
            {needsCleanupNote
              ? ' Core still needs this final copy until cleanup finishes; repeat the deletion or restart Core before removing it.'
              : ''}
          </p>
        ) : null}
        <p>{postDeleteBackupAuthorityNotice(authority, deletion.workspaceId, 'unknown')}</p>
      </section>
    );
  }

  if (remaining.length === 0) {
    return (
      <section
        aria-labelledby="workspace-deletion-backups"
        className="flex flex-col gap-2 rounded-ok border border-separator bg-sunken/40 p-3 text-xs text-fg-muted"
      >
        <h3 id="workspace-deletion-backups" className="font-bold text-fg-strong">
          Backups that remain
        </h3>
        <p className="text-fg-strong">
          No Workspace backups of this Workspace remain on this server.
        </p>
        <p>
          Any deployment backups taken separately are not removed by Workspace deletion. Backups are
          separate from live Workspace data and can still hold encrypted saved secrets (without the
          master key) until removed.
        </p>
        <p>{postDeleteBackupAuthorityNotice(authority, deletion.workspaceId, 'none')}</p>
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
      aria-labelledby="workspace-deletion-backups"
      className="flex flex-col gap-2 rounded-ok border border-separator bg-sunken/40 p-3 text-xs text-fg-muted"
    >
      <h3 id="workspace-deletion-backups" className="font-bold text-fg-strong">
        Backups that remain
      </h3>
      {earlierBackups.length > 0 ? (
        <>
          <p>
            These earlier Workspace backups stay on this server after deletion. Backups are separate
            from live Workspace data and can still hold encrypted saved secrets (without the master
            key) until removed.
          </p>
          <ul
            aria-label="Earlier Workspace backups that remain"
            className="flex flex-col gap-1 font-mono text-xs text-fg-strong"
          >
            {earlierBackups.map((backupId) => (
              <li key={backupId} className="break-all">
                {backupId}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="text-fg-strong">No earlier Workspace backups remain on this server.</p>
      )}
      {finalCopyRemaining ? (
        <p>
          Final copy made at deletion:{' '}
          <span className="break-all font-mono text-fg-strong">{finalCopyRemaining}</span>. This
          final copy holds no saved secrets, and stays on this server until removed.
          {needsCleanupNote
            ? ' Core still needs this final copy until cleanup finishes; repeat the deletion or restart Core before removing it.'
            : ''}
        </p>
      ) : null}
      <p>
        Any deployment backups taken separately are not removed by Workspace deletion and can still
        hold encrypted saved secrets (without the master key) until removed.
      </p>
      <p>{postDeleteBackupAuthorityNotice(authority, deletion.workspaceId, 'listed')}</p>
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
  error,
  onRefresh,
  onRetry,
}: {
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
    return <InlineAlert message="Deletion conflicts with the current Workspace state." />;
  }
  return <InlineAlert message="Couldn't delete that Workspace." onRetry={onRetry} />;
}
