import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useConnection } from '../../app/core-client';
import {
  Button,
  Card,
  EmptyState,
  InlineAlert,
  Page,
  PageHeader,
  Skeleton,
  StatusLight,
} from '../../primitives';
import { useWorkspaces } from './data';

/**
 * First-run welcome (WP-6, board 18) — the app-level empty / onboarding state.
 *
 * Surfaces connect/runtime readiness with retry, then workspace creation. When a
 * workspace already exists, offers a short "you're set" path back to Needs you.
 */
export function FirstRunScreen() {
  const { connected, checking, failed, retry } = useConnection();
  const workspaces = useWorkspaces();

  if (checking || workspaces.isLoading) {
    return (
      <Page>
        <Skeleton lines={4} />
      </Page>
    );
  }

  if (failed || !connected) {
    return (
      <Page>
        <PageHeader eyebrow="Welcome" title="Connect this OpenKit deployment" />
        <EmptyState
          icon="connect"
          title="OpenKit is not connected"
          hint="Start OpenKit, then retry the connection."
          action={
            <Button size="sm" onPress={retry}>
              Retry
            </Button>
          }
        />
      </Page>
    );
  }

  if (workspaces.isError) {
    return (
      <Page>
        <PageHeader eyebrow="Welcome" title="Your agent team, ready for real work" />
        <InlineAlert
          message="Couldn't load workspaces."
          onRetry={() => void workspaces.refetch()}
        />
      </Page>
    );
  }

  const hasProjectWorkspace = (workspaces.data ?? []).some(
    (workspace) => workspace.kind !== 'personal'
  );

  if (hasProjectWorkspace) {
    return (
      <Page>
        <PageHeader
          eyebrow="Welcome"
          title="You're set"
          subtitle="A Workspace is ready. Open Needs you to see what is waiting for you."
        />
        <EmptyState
          icon="home"
          title="Go to Needs you"
          hint="Needs you lists the decisions waiting for you and the work in progress."
          action={
            <Link
              to="/needs-you"
              className="inline-flex items-center rounded-full bg-accent px-4 text-sm font-bold text-on-accent outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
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
        eyebrow="Welcome"
        title="Your agent team, ready for real work"
        subtitle="Delegate work, watch it move, step in when it matters. A few small things first."
      />

      <Card className="flex flex-col gap-0 p-0">
        <SetupRow
          done
          title="Agent runtime connected"
          help="Local NanoCore is reachable."
          trailing={<StatusLight tone="positive">Ready</StatusLight>}
        />
        <SetupRow
          step={2}
          title="Create your first workspace"
          help="A workspace holds the threads, files, and knowledge for one area of work."
          trailing={
            <Link
              to="/settings/workspaces/new"
              className="inline-flex h-7 items-center rounded-full border border-border bg-card px-3 text-xs font-bold text-fg outline-none hover:bg-sunken focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
            >
              Create workspace
            </Link>
          }
        />
        <SetupRow
          step={3}
          title="Create a Worker agent"
          help="In the private administration conversation, create the Agent manifest with runtime.file-create, prepare that exact file revision, then activate the Worker agent in Administration."
          trailing={
            <Link
              to="/settings/administration"
              className="inline-flex h-7 items-center rounded-full border border-border bg-card px-3 text-xs font-bold text-fg outline-none hover:bg-sunken focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
            >
              Open Administration
            </Link>
          }
        />
        <SetupRow
          step={4}
          title="Activate owner-direct Policy"
          help="Ask the private administration conversation to read current server Policy and propose the unchanged document. Review the resulting presets, apply the candidate, then verify reload: applied."
          trailing={
            <Link
              to="/settings/administration"
              className="inline-flex h-7 items-center rounded-full border border-border bg-card px-3 text-xs font-bold text-fg outline-none hover:bg-sunken focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
            >
              Open Administration
            </Link>
          }
        />
      </Card>
    </Page>
  );
}

function SetupRow({
  step,
  done,
  title,
  help,
  trailing,
}: {
  step?: number;
  done?: boolean;
  title: string;
  help: string;
  trailing: ReactNode;
}) {
  return (
    <div className="flex items-center gap-3 border-b border-separator px-4 py-3 last:border-b-0">
      <span
        className={`flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
          done ? 'bg-positive-bg text-positive-fg' : 'bg-sunken text-fg-muted'
        }`}
      >
        {done ? '✓' : step}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-bold text-fg-strong">{title}</p>
        <p className="text-xs text-fg-muted">{help}</p>
      </div>
      {trailing}
    </div>
  );
}
