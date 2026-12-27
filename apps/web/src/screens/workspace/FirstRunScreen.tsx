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
} from '../../primitives';
import { useAccountCredentials } from '../account/session';
import { useWorkspaces } from './data';

/** The connection probe establishes reachability, not whether a Worker can run. */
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
        <PageHeader eyebrow="Welcome" title="Set up OpenKit" />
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
      <PageHeader eyebrow="Welcome" title="Set up OpenKit" subtitle="OpenKit is reachable." />
      <SetupSteps />
    </Page>
  );
}

const administratorSteps = [
  {
    title: 'Connect an AI provider',
    help: 'Choose a provider and save its API key to use its models.',
    to: '/settings/gateway',
    link: 'Models and providers',
  },
  {
    title: 'Connect a Host',
    help: 'Enroll a Host, then ask the operator to connect it so Workers can run there.',
    to: '/settings/hosts',
    link: 'Hosts',
  },
  {
    title: 'Prepare and activate the Worker environment',
    help: 'Start the private conversation in Administration. In Server Agent configuration, choose agents/pi.agent.jsonc and select Prepare candidate. When preparation succeeds, select Review activation. Check the change before you select Activate candidate. If New Task has no default Worker, open Settings → Configuration, set defaults.defaultAgentId to agent_pi in server.jsonc, then save and apply the configuration.',
    to: '/settings/administration',
    link: 'Open Administration',
  },
];

const workspaceStep = {
  title: 'Create your first workspace',
  help: 'Give the Workspace a name. You can start a Task from its menu.',
  to: '/settings/workspaces/new',
  link: 'Create workspace',
};

function SetupSteps() {
  const { inventory } = useAccountCredentials(true);
  if (inventory.isPending) return <Skeleton lines={4} />;
  const steps =
    !inventory.isError && inventory.data?.canManageServerCredentials
      ? [...administratorSteps, workspaceStep]
      : [workspaceStep];
  return (
    <>
      {inventory.isError ? (
        <InlineAlert
          message="Couldn't check your access to server settings."
          onRetry={() => void inventory.refetch()}
        />
      ) : null}
      <Card>
        <ol>
          {steps.map(({ title, help, to, link }, index) => (
            <li
              key={to}
              className="flex items-start gap-3 border-b border-separator py-3 first:pt-0 last:border-b-0 last:pb-0"
            >
              <span
                aria-hidden="true"
                className="flex size-7 shrink-0 items-center justify-center rounded-full bg-sunken text-xs font-bold text-fg-muted"
              >
                {index + 1}
              </span>
              <div className="flex min-w-0 flex-1 flex-col items-start gap-3 min-[800px]:flex-row min-[800px]:items-center">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-bold text-fg-strong">{title}</p>
                  <p className="text-xs text-fg-muted">{help}</p>
                </div>
                <Link
                  to={to}
                  className="inline-flex h-7 shrink-0 items-center rounded-full border border-border bg-card px-3 text-xs font-bold text-fg outline-none hover:bg-sunken focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
                >
                  {link}
                </Link>
              </div>
            </li>
          ))}
        </ol>
      </Card>
    </>
  );
}
