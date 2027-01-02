import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ChangeStatus } from '../../app/ChangeStatus';
import { useConnection } from '../../app/core-client';
import { useChangeResult } from '../../app/sent-change';
import { Button, Card, EmptyState, Page, PageHeader, TextField } from '../../primitives';
import { useWorkspaceStore } from '../workspace-store';
import { useCreateWorkspace, useWorkspaces } from './data';

/** Creates through `workspace.create`, selects the new Workspace and opens its overview. */
export function NewWorkspaceScreen() {
  const navigate = useNavigate();
  const { changes, form } = useCreateWorkspace();
  const setCurrentWorkspaceId = useWorkspaceStore((s) => s.setCurrentWorkspaceId);
  const { failed: disconnected } = useConnection();
  const { name } = form.values;
  const workspaces = useWorkspaces();
  const [created, setCreated] = useState<{ change: number; workspaceId: string }>();
  useChangeResult(changes, form.key, 'workspace.create', (state, workspace) => {
    if (workspace) setCreated({ change: state.id, workspaceId: workspace.id });
  });
  // The switcher drops any selection missing from discovery. Only the live creation can open it.
  useEffect(() => {
    if (!created || form.state?.id !== created.change || form.state.awaitingRead) return;
    if (!workspaces.data?.some((row) => row.id === created.workspaceId)) return;
    setCurrentWorkspaceId(created.workspaceId);
    navigate('/needs-you', { state: { createdWorkspaceId: created.workspaceId } });
  }, [created, form.state, navigate, setCurrentWorkspaceId, workspaces.data]);
  if (disconnected && !form.locked) {
    return (
      <Page>
        <PageHeader title="New workspace" />
        <EmptyState
          icon="folder"
          title="Runtime unreachable"
          hint="Reconnect to create a Workspace, or head back to Needs you."
          action={
            <Link
              to="/needs-you"
              className="inline-flex items-center rounded-full border border-border bg-card px-4 text-sm font-bold text-fg outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
            >
              Needs you
            </Link>
          }
        />
      </Page>
    );
  }

  return (
    <Page>
      <PageHeader
        title="New workspace"
        subtitle="A workspace holds the threads, files, and knowledge for one area of work."
      />
      <Card data-held={form.locked} className="flex max-w-md flex-col gap-3">
        <TextField
          label="Name"
          value={name}
          isReadOnly={form.locked}
          onChange={(name) => {
            setCreated(undefined);
            form.edit({ name });
          }}
          placeholder="e.g. Market research"
        />
        <ChangeStatus changes={changes} state={form.state} />
        <div className="flex gap-2">
          <Button
            size="sm"
            isDisabled={!form.send || !name.trim()}
            onPress={() => void form.send?.()}
          >
            Create workspace
          </Button>
          <Link
            to="/"
            className="inline-flex h-7 items-center rounded-full px-3 text-xs font-bold text-fg-muted outline-none hover:text-fg focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
          >
            Cancel
          </Link>
        </div>
      </Card>
    </Page>
  );
}
