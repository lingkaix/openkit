import type { WorkspaceDeletionState, WorkspaceSnapshotReport } from '@openkit/app-api-schemas';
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
import { parseWorkspaceFreezeRefusal, WorkspaceFreezeRefusalPanel } from '../workspace-freeze';
import {
  useArchiveWorkspace,
  useCurrentWorkspaceId,
  useDeleteWorkspace,
  useRecoverDeletedWorkspace,
  useRefreshWorkspaceDiscovery,
  useSettingsWorkspace,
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
  const archiveWorkspace = useArchiveWorkspace(workspaceId);
  const unarchiveWorkspace = useUnarchiveWorkspace(workspaceId);
  const deleteWorkspace = useDeleteWorkspace();
  const recoverWorkspace = useRecoverDeletedWorkspace();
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
    recoverWorkspace.reset();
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
          disconnected={disconnected}
          recoverWorkspace={recoverWorkspace}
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
          <KnowledgeSection
            knowledgeCount={workspace.data.counts.knowledgeEntryCount}
            disconnected={disconnected}
          />
          <WorkspaceLifecycleSection
            archiveWorkspace={archiveWorkspace}
            disconnected={disconnected}
            deleteWorkspace={deleteWorkspace}
            registryRevision={workspaceSummary?.registryRevision ?? null}
            unarchiveWorkspace={unarchiveWorkspace}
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
  knowledgeCount: number;
  disconnected: boolean;
}) {
  return (
    <section className="flex flex-col gap-3" aria-labelledby="settings-knowledge">
      <h2 id="settings-knowledge" className="text-eyebrow font-bold tracking-eyebrow text-fg-muted">
        Knowledge & Memory
      </h2>
      <Card className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-bold text-fg-strong">Workspace knowledge</p>
          <p className="text-xs text-fg-muted">
            {knowledgeCount === 0
              ? 'No knowledge entries yet.'
              : `${knowledgeCount} entr${knowledgeCount === 1 ? 'y' : 'ies'} saved for agents.`}
            {disconnected ? ' Counts may be stale.' : ''}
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
  archiveWorkspace,
  deleteWorkspace,
  disconnected,
  registryRevision,
  unarchiveWorkspace,
  workspace,
}: {
  archiveWorkspace: ReturnType<typeof useArchiveWorkspace>;
  deleteWorkspace: ReturnType<typeof useDeleteWorkspace>;
  disconnected: boolean;
  registryRevision: number | null;
  unarchiveWorkspace: ReturnType<typeof useUnarchiveWorkspace>;
  workspace: WorkspaceRecord;
}) {
  const personal = workspace.kind === 'personal';
  return (
    <section className="flex flex-col gap-3" aria-labelledby="settings-lifecycle">
      <h2 id="settings-lifecycle" className="text-eyebrow font-bold tracking-eyebrow text-fg-muted">
        Lifecycle
      </h2>
      {!personal ? (
        <Card className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-bold text-fg-strong">
              {workspace.status === 'archived' ? 'Unarchive Workspace' : 'Archive Workspace'}
            </p>
            <p className="mt-1 text-xs text-fg-muted">
              {workspace.status === 'archived'
                ? 'Reopen this Workspace for members after an archive or drain.'
                : 'Close admission and drain active work before deletion or long-term retention.'}
            </p>
          </div>
          {registryRevision === null ? (
            <InlineAlert message="Workspace lifecycle state is unavailable." />
          ) : workspace.status === 'archived' ? (
            <UnarchiveWorkspaceControl
              disconnected={disconnected}
              unarchiveWorkspace={unarchiveWorkspace}
              workspaceId={workspace.id}
            />
          ) : (
            <ArchiveWorkspaceControl
              archiveWorkspace={archiveWorkspace}
              disconnected={disconnected}
              workspaceId={workspace.id}
            />
          )}
        </Card>
      ) : null}
      <Card className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-bold text-fg-strong">Delete Workspace</p>
          <p className="mt-1 text-xs text-fg-muted">
            {personal
              ? 'A personal home cannot be deleted.'
              : 'Deleting removes this Workspace for every member. The server keeps a final operational backup for governed recovery.'}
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

/** One-click archive control for an active multi-member Workspace. */
function ArchiveWorkspaceControl({
  archiveWorkspace,
  disconnected,
  workspaceId,
}: {
  archiveWorkspace: ReturnType<typeof useArchiveWorkspace>;
  disconnected: boolean;
  workspaceId: string;
}) {
  const submitInFlight = useRef(false);
  const error =
    archiveWorkspace.isError && archiveWorkspace.variables?.workspaceId === workspaceId
      ? archiveWorkspace.error
      : null;

  function submit() {
    if (disconnected || archiveWorkspace.isPending || submitInFlight.current) return;
    submitInFlight.current = true;
    const prior = archiveWorkspace.variables;
    archiveWorkspace.mutate(
      {
        workspaceId,
        requestId:
          prior?.workspaceId === workspaceId && archiveWorkspace.isError
            ? prior.requestId
            : createRequestId(),
      },
      {
        onSettled: () => {
          submitInFlight.current = false;
        },
      }
    );
  }

  return (
    <div className="flex min-w-0 flex-col items-stretch gap-2 sm:items-end">
      {error ? <LifecycleFailure error={error} operation="archive" onRetry={submit} /> : null}
      <Button
        variant="secondary"
        fillStyle="outline"
        size="sm"
        isDisabled={disconnected || archiveWorkspace.isPending}
        onPress={submit}
      >
        Archive Workspace
      </Button>
    </div>
  );
}

/** One-click unarchive control for an archived Workspace. */
function UnarchiveWorkspaceControl({
  disconnected,
  unarchiveWorkspace,
  workspaceId,
}: {
  disconnected: boolean;
  unarchiveWorkspace: ReturnType<typeof useUnarchiveWorkspace>;
  workspaceId: string;
}) {
  const submitInFlight = useRef(false);
  const error =
    unarchiveWorkspace.isError && unarchiveWorkspace.variables?.workspaceId === workspaceId
      ? unarchiveWorkspace.error
      : null;

  function submit() {
    if (disconnected || unarchiveWorkspace.isPending || submitInFlight.current) return;
    submitInFlight.current = true;
    const prior = unarchiveWorkspace.variables;
    unarchiveWorkspace.mutate(
      {
        workspaceId,
        requestId:
          prior?.workspaceId === workspaceId && unarchiveWorkspace.isError
            ? prior.requestId
            : createRequestId(),
      },
      {
        onSettled: () => {
          submitInFlight.current = false;
        },
      }
    );
  }

  return (
    <div className="flex min-w-0 flex-col items-stretch gap-2 sm:items-end">
      {error ? <LifecycleFailure error={error} operation="unarchive" onRetry={submit} /> : null}
      <Button
        variant="secondary"
        fillStyle="outline"
        size="sm"
        isDisabled={disconnected || unarchiveWorkspace.isPending}
        onPress={submit}
      >
        Unarchive Workspace
      </Button>
    </div>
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
          Delete {workspace.name}? This removes the Workspace for every member. The server keeps a
          final operational backup for governed recovery.
        </p>
        <TextField
          label="Type the Workspace name"
          value={typedName}
          onChange={setTypedName}
          isDisabled={deleteWorkspace.isPending}
          description={`Enter ${workspace.name} exactly.`}
        />
        {errorForWorkspace ? (
          <LifecycleFailure
            error={errorForWorkspace}
            operation="delete"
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

/** Result and exact recovery entry for one deletion command issued from this screen. */
function WorkspaceDeletionOutcome({
  deletion,
  deleteVariables,
  disconnected,
  recoverWorkspace,
  onDone,
}: {
  deletion: WorkspaceDeletionState;
  deleteVariables: {
    workspaceId: string;
    workspaceName: string;
  };
  disconnected: boolean;
  recoverWorkspace: ReturnType<typeof useRecoverDeletedWorkspace>;
  onDone: () => void;
}) {
  const recovery: WorkspaceSnapshotReport | null =
    recoverWorkspace.data?.workspaceId === deletion.workspaceId ? recoverWorkspace.data : null;
  const recovered =
    recovery?.disposition === 'restored' &&
    recovery.nextAction === 'none' &&
    !recoverWorkspace.isError;
  const blocked = deletion.status === 'active' && deletion.phase === 'blocked';
  const deleted = deletion.status === 'deleted';

  const recoverInFlight = useRef(false);

  function recover() {
    if (disconnected || recoverWorkspace.isPending || recoverInFlight.current) return;
    recoverInFlight.current = true;
    const prior = recoverWorkspace.variables;
    const sameRequest =
      prior?.workspaceId === deletion.workspaceId && prior.deletionRequestId === deletion.requestId;
    recoverWorkspace.mutate(
      {
        workspaceId: deletion.workspaceId,
        deletionRequestId: deletion.requestId,
        requestId: sameRequest ? prior.requestId : createRequestId(),
      },
      {
        onSettled: () => {
          recoverInFlight.current = false;
        },
      }
    );
  }

  const title = recovered
    ? 'Workspace recovered'
    : blocked
      ? 'Deletion blocked'
      : deleted
        ? recovery?.nextAction === 'finish'
          ? 'Recovery pending'
          : 'Workspace deleted'
        : 'Deletion in progress';
  const message = recovered
    ? `${deleteVariables.workspaceName} is available again.`
    : blocked
      ? `${deleteVariables.workspaceName} was not deleted. Resolve the blocker before starting a new deletion request.`
      : deleted
        ? recovery?.nextAction === 'finish'
          ? 'The server proved the recovery candidate but has not finished activation. Finish the exact recovery request.'
          : `${deleteVariables.workspaceName} was deleted. The final operational backup can restore the original Workspace.`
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
        {recoverWorkspace.isError ? (
          <LifecycleFailure error={recoverWorkspace.error} operation="recover" onRetry={recover} />
        ) : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onPress={onDone}>
            Done
          </Button>
          {!recovered && deleted ? (
            <Button isDisabled={disconnected || recoverWorkspace.isPending} onPress={recover}>
              {recovery?.nextAction === 'finish' ? 'Finish recovery' : 'Recover Workspace'}
            </Button>
          ) : null}
        </div>
      </Card>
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
  operation,
  onRefresh,
  onRetry,
}: {
  error: unknown;
  operation: 'archive' | 'delete' | 'recover' | 'unarchive';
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
    return (
      <InlineAlert
        message={
          operation === 'delete'
            ? 'Deletion conflicts with the current Workspace state.'
            : operation === 'recover'
              ? 'Recovery conflicts with the current Workspace state.'
              : operation === 'archive'
                ? 'Archive conflicts with the current Workspace state.'
                : 'Unarchive conflicts with the current Workspace state.'
        }
      />
    );
  }
  return (
    <InlineAlert
      message={
        operation === 'delete'
          ? "Couldn't delete that Workspace."
          : operation === 'recover'
            ? "Couldn't recover that Workspace."
            : operation === 'archive'
              ? "Couldn't archive that Workspace."
              : "Couldn't unarchive that Workspace."
      }
      onRetry={onRetry}
    />
  );
}
