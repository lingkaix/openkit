import { useQuery } from '@tanstack/react-query';
import { Fragment, useId, useRef } from 'react';
import { Link } from 'react-router-dom';
import { useCoreClient } from '../../../app/core-client';
import { type Output, useSentChanges } from '../../../app/sent-change';
import { InlineAlert } from '../../../primitives';
import {
  AgentServerNotices,
  AgentServerUse,
  serverOn,
  unknownAddition,
} from '../../workspace/AgentServerUse';
import { useSharedMcp, useWorkspaceCatalog } from '../../workspace/data';
import { isDeniedRead } from './degraded';
import { TurnChangesPanel } from './TurnChangesPanel';

type Scope = { workspaceId: string; threadId: string; turnId: string };

/** Only the admitted run record establishes delivery or which servers the worker lacked. */
export function TurnFacts({
  workspaceId,
  threadId,
  turnId,
  actorName,
  status,
}: Scope & { actorName?: string; status?: string }) {
  const client = useCoreClient();
  const scope = { workspaceId, threadId, turnId };
  const changes = useRef<HTMLDivElement>(null);
  const changesId = useId();
  const read = useQuery({
    queryKey: ['run-facts', workspaceId, threadId, turnId, status],
    enabled: typeof client.operations['turn.read'] === 'function',
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const turn = await client.operations['turn.read'](scope, { signal });
      if (
        turn.id !== turnId ||
        turn.threadId !== threadId ||
        turn.owner.kind !== 'workspace' ||
        turn.owner.workspaceId !== workspaceId
      )
        throw new Error('Run details unavailable.');
      return turn;
    },
  });
  const run = read.isSuccess ? read.data : undefined;
  const files = run?.deliveredFiles;
  const changed = files?.changedByTurn;
  return (
    <>
      {read.isError && !isDeniedRead(read.error) && (
        <InlineAlert
          message="Couldn't read the details of this run."
          onRetry={() => void read.refetch()}
        />
      )}
      {files?.submitted?.length ? (
        <p className="ok-meta break-words">
          Files delivered:{' '}
          {files.submitted.map(({ artifactId, artifactVersion, title }, index) => {
            const params = new URLSearchParams({
              workspaceId,
              artifact: artifactId,
              version: String(artifactVersion),
            });
            return (
              <Fragment key={`${artifactId}:${artifactVersion}`}>
                {index ? ', ' : null}
                <Link className="text-accent-content underline" to={`/artifacts?${params}`}>
                  {title || 'Untitled file'}
                </Link>
              </Fragment>
            );
          })}
          .
        </p>
      ) : null}
      {changed?.status === 'changed' && changed.count !== null ? (
        <p className="ok-meta">
          <a
            href={`#${changesId}`}
            className="text-accent-content underline"
            onClick={(event) => {
              event.preventDefault();
              changes.current?.focus();
            }}
          >
            This run changed {changed.count} {changed.count === 1 ? 'file' : 'files'} in the folder
            of this work.
          </a>
        </p>
      ) : changed?.status === 'unavailable' ? (
        <p className="ok-meta">We can't tell which files this run changed.</p>
      ) : run?.status === 'completed' &&
        files?.submitted?.length === 0 &&
        (changed?.status === 'none' || changed?.status === 'unchanged') ? (
        <p className="ok-meta">No delivery was recorded for this run.</p>
      ) : null}
      <div id={changesId} ref={changes} tabIndex={-1}>
        <TurnChangesPanel {...scope} hideWhenEmpty={changed?.status !== 'changed'} />
      </div>
      {run?.toolServersNotSupplied?.length ? (
        <RunServers workspaceId={workspaceId} run={run} actorName={actorName} />
      ) : null}
    </>
  );
}

/** Current names and actions are separate from the historical observation. */
function RunServers({
  workspaceId,
  run,
  actorName,
}: {
  workspaceId: string;
  run: Output<'turn.read'>;
  actorName?: string;
}) {
  const changes = useSentChanges(useCoreClient());
  const local = useWorkspaceCatalog(workspaceId);
  const shared = useSharedMcp(workspaceId);
  return run.toolServersNotSupplied?.map((id) => {
    const own = local.isSuccess ? local.data.mcp.find((server) => server.id === id) : undefined;
    const supplied =
      !own && shared.isSuccess
        ? shared.data.items.find(
            (server) => server.id === id && !server.shadowed && server.availability !== 'removed'
          )
        : undefined;
    const server = own ?? supplied;
    const current = own ? local : shared;
    const pendingShared = unknownAddition(changes, workspaceId, true, id);
    const unanswered = pendingShared || unknownAddition(changes, workspaceId, false, id);
    return (
      <div key={id} className="mt-3 flex min-w-0 flex-col gap-2 text-sm">
        <p className="break-words">
          {server?.displayName ?? id} was on in this Workspace when this run started, but{' '}
          {actorName ?? 'the Agent'} did not have it.
        </p>
        <AgentServerNotices
          workspaceId={workspaceId}
          shared={unanswered ? pendingShared : !!supplied}
          serverId={id}
          servers={server ? [server] : undefined}
        />
        {unanswered ? null : server ? (
          !serverOn(server) ? (
            <p>Switch it on first in Workspace connections.</p>
          ) : run.agentId ? (
            <AgentServerUse
              workspaceId={workspaceId}
              server={server}
              shared={!!supplied}
              forAgent={run.agentId}
              blocked={current.isFetching}
            />
          ) : null
        ) : local.isError || shared.isError ? (
          isDeniedRead(local.error) || isDeniedRead(shared.error) ? (
            <p>Ask a person who may configure this Workspace.</p>
          ) : (
            <InlineAlert
              message="Couldn't check current connections."
              onRetry={() => {
                void local.refetch();
                void shared.refetch();
              }}
            />
          )
        ) : null}
      </div>
    );
  });
}
