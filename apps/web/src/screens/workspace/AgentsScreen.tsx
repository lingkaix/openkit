import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ChangeStatus } from '../../app/ChangeStatus';
import { defineForm, readProjection } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { currentList, useSentChanges } from '../../app/sent-change';
import {
  Avatar,
  Button,
  Card,
  EmptyState,
  Eyebrow,
  InlineAlert,
  ObservedState,
  Page,
  PageHeader,
  Skeleton,
  StatusLight,
} from '../../primitives';
import { useAccountCredentials } from '../account/session';
import {
  type AgentEntry,
  agentHue,
  agentInitials,
  agentLane,
  readinessLabel,
  threadPath,
  useAgent,
  useAgents,
  useCurrentWorkspaceId,
  useWorkspaces,
  useWorkspaceWorkers,
  type WorkspaceWorkerRow,
  workspaceKeys,
} from './data';

const WORKER_OBSERVATION_STALE_AFTER_MS = 60_000;
const AGENT_OBSERVATION_STALE_AFTER_MS = 5 * 60_000;

const health = defineForm<string, Record<string, never>, null>()({
  id: 'agent.health-refresh',
  operation: 'agent.health-refresh',
  labels: {},
  identity: (w) => [w],
  things: (w) => [['health', w]],
  words: 'Worker health was refreshed',
  input: (workspaceId) => ({ workspaceId }),
  refresh: (cache, w) => {
    const key = workspaceKeys.agents(w);
    void cache.invalidateQueries({
      queryKey: key,
      predicate: (q) => q.queryKey.length > key.length,
    });
    return readProjection(cache, key);
  },
});

/**
 * Agents surface (WP-6, board 08).
 *
 * Current Workers come from `client.operations['worker.list']` for the selected Workspace and sit above the configured catalog. Catalog health refresh stays on `client.operations['agent.health-refresh']` and does not refill a failed Worker read. Worker rows use the server Thread key, recorded status, Last recorded timestamp, exact known Goal/Task assignment, and the existing Task conversation route. Package preference, last-used model, MCP policy, and bounded policy counts stay behind native details. Empty Worker success is only an empty `items` list for a selected Workspace. An absent selection is not an empty inventory.
 */
export function AgentsScreen() {
  const workspaceId = useCurrentWorkspaceId();
  const workspaces = useWorkspaces();
  const changes = useSentChanges(useCoreClient());
  const cache = useQueryClient();
  const refresh = workspaceId
    ? changes.forms.bind(health, workspaceId, { revision: null, values: {} }, cache)
    : undefined;
  const state = refresh?.state;
  const refreshError =
    state &&
    ((state.phase === 'unknown' && !state.looked) ||
      (state.phase === 'refused' && state.status !== 403 && state.status !== 401))
      ? new Error("Couldn't refresh agent health.")
      : null;
  const agents = useAgents(workspaceId, refreshError);
  const workers = useWorkspaceWorkers(workspaceId);
  const { checking, failed: disconnected } = useConnection();
  const healthRefreshBlocked =
    checking || disconnected || !workspaceId || !refresh?.send || agents.isFetching;
  const workersRefreshBlocked = checking || disconnected || !workspaceId || workers.isFetching;
  const workerItems = workers.kind === 'observed' ? workers.data.items : undefined;
  const { current: credentials } = useAccountCredentials(workerItems?.length === 0);
  const agentItems = agents.kind === 'observed' ? agents.data : undefined;
  const agentsRetained = agents.kind === 'observed' && agents.retained;

  /** Refetches the selected Workspace Worker read without touching catalog health. */
  function refreshWorkers() {
    if (!workspaceId || checking || disconnected || workers.isFetching) {
      return;
    }
    void workers.refetch();
  }

  function refreshHealth() {
    if (!healthRefreshBlocked) void refresh?.send?.();
  }
  return (
    <Page>
      <PageHeader
        title="Agents"
        subtitle="Your team of workers — who they are and what they're doing."
        actions={
          <>
            <Button size="sm" isDisabled={workersRefreshBlocked} onPress={refreshWorkers}>
              Refresh workers
            </Button>
            <Button
              size="sm"
              isDisabled={healthRefreshBlocked}
              onPress={() => void refreshHealth()}
            >
              Refresh health
            </Button>
            {disconnected ? (
              <StatusLight tone="notice">Worker read may be stale</StatusLight>
            ) : null}
            {disconnected ? <StatusLight tone="notice">Readiness may be stale</StatusLight> : null}
          </>
        }
      />

      <ChangeStatus
        changes={changes}
        state={state}
        refresh={agents.refetch}
        current={state?.looked && currentList}
        refused={
          <fieldset disabled={healthRefreshBlocked} className="contents">
            <InlineAlert message="Couldn't refresh agent health." onRetry={refreshHealth} />
          </fieldset>
        }
      />
      {workspaces.isLoading ? (
        <Skeleton lines={5} />
      ) : (
        <>
          <section className="flex flex-col gap-3" aria-label="Workers">
            <div className="flex flex-wrap items-center gap-2">
              <Eyebrow>Workers</Eyebrow>
              {workerItems ? (
                <ObservedState
                  observedAt={workers.kind === 'observed' ? workers.observedAt : null}
                  retained={workers.kind === 'observed' && workers.retained}
                  staleAfterMs={WORKER_OBSERVATION_STALE_AFTER_MS}
                  label="Workers observed"
                />
              ) : null}
            </div>
            {workspaceId != null && workers.kind === 'observed' && workers.retained ? (
              <InlineAlert
                message="Couldn't refresh workers. Retained values stay visible below."
                onRetry={() => void workers.refetch()}
              />
            ) : null}
            {workspaceId == null ? (
              <p className="text-sm text-fg-muted">Select a Workspace to see current workers.</p>
            ) : workers.kind === 'loading' ? (
              <Skeleton lines={3} />
            ) : workers.kind === 'denied' ? (
              <InlineAlert
                message="Access denied. Current workers stay hidden until authority is restored."
                onRetry={() => void workers.refetch()}
              />
            ) : workers.kind === 'failed' ? (
              <fieldset disabled={workersRefreshBlocked} className="contents">
                <InlineAlert
                  message="Couldn't load workers."
                  onRetry={() => void workers.refetch()}
                />
              </fieldset>
            ) : (workerItems?.length ?? 0) === 0 ? (
              <div className="text-sm text-fg-muted">
                <p>No current workers</p>
                <p>
                  Freshness tells you when the list was checked. If a Task is waiting,{' '}
                  {credentials?.canManageServerCredentials ? (
                    <>
                      <Link to="/settings/hosts" className="text-accent-content underline">
                        check Hosts
                      </Link>{' '}
                      and refresh agent health here.
                    </>
                  ) : (
                    'ask a server administrator to check Hosts and agent health.'
                  )}
                </p>
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {workerItems?.map((worker, index) => (
                  <WorkerCard
                    key={worker.threadId}
                    hueIndex={index}
                    worker={worker}
                    workspaceId={workspaceId}
                  />
                ))}
              </div>
            )}
          </section>

          <section className="flex flex-col gap-3" aria-label="Configured agents">
            <div className="flex flex-wrap items-center gap-2">
              <Eyebrow>Configured agents</Eyebrow>
              {agentItems ? (
                <ObservedState
                  observedAt={agents.kind === 'observed' ? agents.observedAt : null}
                  retained={agentsRetained}
                  staleAfterMs={AGENT_OBSERVATION_STALE_AFTER_MS}
                  label="Agents observed"
                />
              ) : null}
            </div>
            {agents.kind === 'observed' &&
            agents.retained &&
            agents.refreshError !== refreshError ? (
              <InlineAlert
                message="Couldn't refresh agents. Retained values stay visible below."
                onRetry={() => void agents.refetch()}
              />
            ) : null}
            {agents.kind === 'loading' ? (
              <Skeleton lines={5} />
            ) : agents.kind === 'denied' ? (
              <InlineAlert
                message="Access denied. Configured agents stay hidden until authority is restored."
                onRetry={() => void agents.refetch()}
              />
            ) : agents.kind === 'failed' ? (
              <InlineAlert message="Couldn't load agents." onRetry={() => void agents.refetch()} />
            ) : (agentItems?.length ?? 0) === 0 ? (
              <EmptyState
                icon="agents"
                title="No agents yet"
                hint="When agents are configured for this runtime, they will show up here."
              />
            ) : (
              <div className="grid gap-3 sm:grid-cols-2">
                {agentItems?.map((agent, index) => (
                  <AgentCard
                    key={agent.id}
                    agent={agent}
                    hueIndex={index}
                    workspaceId={workspaceId}
                    parentRetained={agentsRetained}
                  />
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </Page>
  );
}

/** Displays recorded Worker state and progressively disclosed package details for one Thread. */
function WorkerCard({
  hueIndex,
  worker,
  workspaceId,
}: {
  hueIndex: number;
  worker: WorkspaceWorkerRow;
  workspaceId: string | null;
}) {
  const conversationHref = workspaceId ? threadPath(workspaceId, worker.threadId) : null;
  return (
    <Card>
      <div className="flex min-w-0 items-start gap-3">
        <Avatar
          hue={agentHue(hueIndex)}
          initials={agentInitials(worker.agentName)}
          name={worker.agentName}
        />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <p className="min-w-0 break-words text-sm font-bold text-fg-strong">
              {worker.agentName}
            </p>
            <StatusLight
              tone={
                worker.participantState === 'closing'
                  ? 'notice'
                  : worker.turnOccupied
                    ? 'informative'
                    : 'neutral'
              }
            >
              {worker.participantState === 'closing'
                ? 'Closing'
                : worker.turnOccupied
                  ? 'Running'
                  : 'Claimed'}
            </StatusLight>
          </div>
          <p className="mt-0.5 min-w-0 break-words text-xs text-fg-muted">{worker.threadTitle}</p>
          <p className="mt-2 min-w-0 break-words text-sm text-fg">{workAssignmentLabel(worker)}</p>
          <p className="mt-1 text-xs text-fg-muted">
            Last recorded{' '}
            <time dateTime={worker.recordUpdatedAt} title={worker.recordUpdatedAt}>
              {new Date(worker.recordUpdatedAt).toLocaleString(undefined, {
                timeZoneName: 'short',
              })}
            </time>
          </p>
          {conversationHref ? (
            <Link
              to={conversationHref}
              aria-label={`Open conversation ${worker.threadTitle}`}
              className="mt-2 inline-flex h-7 max-w-full items-center rounded-full border border-border bg-card px-3 text-xs font-bold text-fg outline-none hover:bg-sunken focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus"
            >
              Open conversation
            </Link>
          ) : null}
        </div>
      </div>

      <details className="mt-3">
        <summary className="cursor-pointer text-xs font-bold text-accent outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus">
          View details
        </summary>
        <dl className="mt-2 space-y-2 text-xs text-fg-muted">
          <div className="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:gap-2">
            <dt className="shrink-0 font-bold text-fg">Package preference</dt>
            <dd className="min-w-0 break-words">{packagePreferenceLabel(worker)}</dd>
          </div>
          <div className="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:gap-2">
            <dt className="shrink-0 font-bold text-fg">Last-used model</dt>
            <dd className="min-w-0 break-words">{lastUsedModelLabel(worker)}</dd>
          </div>
        </dl>
        <details className="mt-2">
          <summary className="cursor-pointer text-xs font-bold text-accent outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus">
            MCP and tool policy
          </summary>
          <div className="mt-2 min-w-0 text-xs text-fg-muted">{mcpPolicySummary(worker)}</div>
        </details>
        <details className="mt-2">
          <summary className="cursor-pointer text-xs font-bold text-accent outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus">
            Policy summary
          </summary>
          <div className="mt-2 min-w-0 text-xs text-fg-muted">{policySummary(worker)}</div>
        </details>
      </details>
    </Card>
  );
}

function AgentCard({
  agent,
  hueIndex,
  workspaceId,
  parentRetained = false,
}: {
  agent: AgentEntry;
  hueIndex: number;
  workspaceId: string | null;
  parentRetained?: boolean;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detail = useAgent(workspaceId, agent.id, detailsOpen);
  const detailData = detail.kind === 'observed' ? detail.data : undefined;
  const shown = detailData ?? agent;
  const readiness = readinessLabel(agent);
  return (
    <Card>
      <div className="flex min-w-0 items-start gap-3">
        <Avatar hue={agentHue(hueIndex)} initials={agentInitials(agent.name)} name={agent.name} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <p className="min-w-0 break-words text-sm font-bold text-fg-strong">{agent.name}</p>
            <StatusLight tone={readiness.tone}>{readiness.label}</StatusLight>
          </div>
          <p className="mt-0.5 min-w-0 break-words text-xs text-fg-muted">
            {agentLane(agent.kind)}
          </p>
          <p className="mt-2 min-w-0 break-words text-sm text-fg">
            {agent.status === 'disabled'
              ? 'This agent is disabled and cannot start work.'
              : (agent.health.message ??
                (readiness.label === 'Working'
                  ? 'In progress'
                  : readiness.label === 'Ready'
                    ? '—'
                    : readiness.label))}
          </p>
        </div>
      </div>

      <details
        className="mt-3"
        onToggle={(event) => {
          setDetailsOpen(event.currentTarget.open);
        }}
      >
        <summary className="cursor-pointer text-xs font-bold text-accent outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus">
          View details
        </summary>
        {detailsOpen && (detail.kind === 'failed' || detail.kind === 'denied') ? (
          <div className="mt-2">
            <InlineAlert
              message={
                detail.kind === 'denied'
                  ? 'Access denied. Agent details stay hidden until authority is restored.'
                  : "Couldn't load agent details."
              }
              onRetry={() => void detail.refetch()}
            />
          </div>
        ) : null}
        {detail.kind === 'failed' || detail.kind === 'denied' ? null : (
          <dl className="mt-2 space-y-1 text-xs text-fg-muted">
            <div className="flex min-w-0 gap-2">
              <dt className="shrink-0 font-bold text-fg">Health</dt>
              <dd className="min-w-0 break-words">
                {shown.health.status}
                {shown.health.message ? ` — ${shown.health.message}` : ''}
              </dd>
            </div>
            <div className="flex min-w-0 gap-2">
              <dt className="font-bold text-fg">Model</dt>
              <dd className="min-w-0 break-words">{shown.modelId ?? 'None'}</dd>
            </div>
            {shown.capabilities.length > 0 ? (
              <div className="flex min-w-0 gap-2">
                <dt className="font-bold text-fg">Capabilities</dt>
                <dd className="min-w-0 break-words">
                  {shown.capabilities.map((cap) => cap.label).join(', ')}
                </dd>
              </div>
            ) : null}
            {shown.sandboxSummary?.summary ? (
              <div className="flex min-w-0 gap-2">
                <dt className="font-bold text-fg">Sandbox</dt>
                <dd className="min-w-0 break-words">{shown.sandboxSummary.summary}</dd>
              </div>
            ) : null}
            {shown.health.checkedAt ? (
              <div className="flex min-w-0 gap-2">
                <dt className="font-bold text-fg">Checked</dt>
                <dd className="min-w-0 break-words">
                  <ObservedState
                    observedAt={
                      detail.kind === 'observed' ? detail.observedAt : shown.health.checkedAt
                    }
                    retained={parentRetained || (detail.kind === 'observed' && detail.retained)}
                    staleAfterMs={AGENT_OBSERVATION_STALE_AFTER_MS}
                    label="Agent health checked"
                  />
                </dd>
              </div>
            ) : null}
          </dl>
        )}
      </details>
    </Card>
  );
}

/** Renders the exact known current assignment without inferring later Goal state. */
function workAssignmentLabel(worker: WorkspaceWorkerRow): string {
  if (worker.work.kind === 'none') {
    return 'No current assignment';
  }
  if (worker.work.kind === 'unavailable') {
    return 'Current assignment unavailable';
  }
  if (worker.work.kind === 'task') {
    return 'Task';
  }
  return `Goal ${worker.work.goalId} · Task ${worker.work.taskId}`;
}

/** Renders the package preferred logical model, or an explicit unavailable label. */
function packagePreferenceLabel(worker: WorkspaceWorkerRow): string {
  return worker.packageDetails.kind === 'available'
    ? worker.packageDetails.preferredLogicalModelId
    : 'Unavailable';
}

/** Renders last-used model identity, Restricted, or Unavailable from the Worker row. */
function lastUsedModelLabel(worker: WorkspaceWorkerRow): string {
  if (worker.lastUsedModel.kind === 'restricted') {
    return 'Restricted';
  }
  if (worker.lastUsedModel.kind === 'unavailable') {
    return 'Unavailable';
  }
  return `${worker.lastUsedModel.modelId} · ${new Date(worker.lastUsedModel.recordedAt).toLocaleString(undefined, { timeZoneName: 'short' })}`;
}

/** Renders package-selected MCP ids and tool names, or an explicit unavailable label. */
function mcpPolicySummary(worker: WorkspaceWorkerRow) {
  if (worker.packageDetails.kind !== 'available') {
    return <p>Unavailable</p>;
  }
  if (worker.packageDetails.mcpServers.length === 0) {
    return <p>No selected MCP servers</p>;
  }
  return (
    <ul className="space-y-2">
      {worker.packageDetails.mcpServers.map((server) => (
        <li key={server.id} className="min-w-0 break-words">
          <p className="font-bold text-fg">{server.id}</p>
          <p>Configured tools: {namedList(server.allowedTools)}</p>
        </li>
      ))}
    </ul>
  );
}

/** Renders allowlisted filesystem, network, and process policy counts. */
function policySummary(worker: WorkspaceWorkerRow) {
  if (worker.packageDetails.kind !== 'available') {
    return <p>Unavailable</p>;
  }
  const details = worker.packageDetails;
  return (
    <ul className="space-y-1">
      <li className="min-w-0 break-words">
        {policyDimensionLabel('Filesystem', details.filesystem)}
      </li>
      <li className="min-w-0 break-words">{policyDimensionLabel('Network', details.network)}</li>
      <li className="min-w-0 break-words">{policyDimensionLabel('Process', details.process)}</li>
    </ul>
  );
}

/** Formats one allowlisted policy dimension; null is Not recorded, unknown labels are Not reported. */
function policyDimensionLabel(
  name: string,
  dimension: Extract<WorkspaceWorkerRow['packageDetails'], { kind: 'available' }>['filesystem']
): string {
  if (!dimension) {
    return `${name}: Not recorded`;
  }
  const defaultLabel = dimension.default ?? 'Not reported';
  const enforcement = dimension.enforcement ?? 'Not reported';
  const rules = `${dimension.ruleCount} ${dimension.ruleCount === 1 ? 'rule' : 'rules'}`;
  return `${name}: default ${defaultLabel}, enforcement ${enforcement}, ${rules}`;
}

/** Joins tool names, or None when the allowlist is empty. */
function namedList(names: string[]): string {
  return names.length > 0 ? names.join(', ') : 'None';
}
