import { isDeepStrictEqual } from 'node:util';
import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import type { ProgramChannel as Channel, Connection, InboxItem, Manage } from '@openkit/channels';
import { readChannelTokens } from '../auth/channel-token-storage.js';
import { resolveWorkspaceMembershipSnapshot } from '../auth/workspace-membership-context.js';
import {
  authorityActorFromActor,
  withWorkerWorkspaceMembership,
} from '../auth/workspace-membership-worker-read.js';
import type { CoreServices } from '../composition/core-module.js';
import { policyVersion } from '../composition/history.js';
import { readInboxWitness } from '../history/gate.js';
import { mayUseThread, policyAuthorFacts } from '../history/thread-access.js';
import { isLoopbackHost } from '../lib/loopback-host.js';
import { prepareOperation } from '../operation-admission.js';
import { stillReadableWorkspaces } from '../operation-contract.js';
import {
  OperationError,
  projectOperationError,
  WORKSPACE_ACCESS_DENIED,
} from '../operation-error.js';
import { authorizeWorkspace, currentMembershipId } from '../policy/operation-authorizer.js';
import { requireRouteStillOn } from '../route-exposure.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { channelActor } from './channel-principal.js';

function unavailable(): never {
  const { code, message, status } = WORKSPACE_ACCESS_DENIED;
  throw new OperationError(code, message, status);
}

/** The App anchors the timeline to this request. Never use a request header as the public origin. */
function requestLink(
  base: string | undefined,
  workspace: string,
  thread: string,
  kind: 'question' | 'approval',
  request: string
) {
  if (!base || !URL.canParse(base)) return null;
  const url = new URL(base);
  if (
    url.username ||
    url.password ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname)))
  )
    return null;
  const link = new URL(
    `/w/${encodeURIComponent(workspace)}/t/${encodeURIComponent(thread)}`,
    url.origin
  );
  link.searchParams.set(kind === 'approval' ? 'approvalRequest' : 'userInputRequest', request);
  return link.href;
}

/** Discovery gives the extension occurrence identities, never the contents of a request or a Token. */
export function createInboxReader(
  { dataRoot, admission, invoke, runtimeConfig, shutdown }: CoreServices,
  manage: Manage,
  allowed: (connection: Connection) => Promise<boolean>
) {
  async function entry(channel: Channel, workspace: string | null, signal: AbortSignal) {
    const [{ outside, connection }, inside] = channel.ends;
    if (!outside || inside.kind !== 'inbox' || channel.state !== 'open') return unavailable();
    if (workspace !== null && inside.workspaces && !inside.workspaces.includes(workspace))
      return unavailable();
    const at = {
      connection,
      place: outside.place,
      operation: workspace === null ? ('workspace.list' as const) : ('attention.list' as const),
    };
    const check = async () => {
      signal.throwIfAborted();
      shutdown.throwIfAborted();
      if (workspace !== null && runtimeConfig.refusesChannels(workspace)) return unavailable();
      const records = await manage('configuration', null);
      const current = records.channels.find((c) => c.id === channel.id);
      const source = records.connections.find((c) => c.id === connection);
      if (!current || !source || !isDeepStrictEqual(current, channel) || !(await allowed(source)))
        return unavailable();
      const tokens = await readChannelTokens(dataRoot, {
        owner: channel.owner,
        channel: channel.id,
      });
      const actor = channelActor(current, source, at, tokens, new Date());
      if (
        !actor ||
        actor.kind !== 'token' ||
        (workspace !== null && runtimeConfig.refusesChannels(workspace))
      )
        return unavailable();
      signal.throwIfAborted();
      shutdown.throwIfAborted();
      return { actor, source };
    };
    const { actor, source } = await check();
    const caller = {
      kind: 'public' as const,
      actor,
      signal,
      recheckEntry: async () => {
        if ((await check()).actor.tokenId !== actor.tokenId) return unavailable();
      },
    };
    return { caller, source, at };
  }
  return {
    async workspaces(channel: Channel, signal: AbortSignal) {
      if (channel.ends[1].kind !== 'inbox' || channel.state !== 'open') return unavailable();
      // A selection supplies candidates, never authority. Each one still needs attention.list.
      if (channel.ends[1].workspaces) return channel.ends[1].workspaces;
      const { caller } = await entry(channel, null, signal);
      const list = await prepareOperation(
        admission,
        OPERATION_DEFINITIONS['workspace.list'],
        {},
        caller
      );
      return list.run(async ({ context }) => {
        if (context.kind === 'bootstrap') return unavailable();
        return [...(await stillReadableWorkspaces(context))];
      });
    },
    async attention(channel: Channel, workspaceId: string, signal: AbortSignal) {
      const { caller } = await entry(channel, workspaceId, signal);
      const target = () => workspaceTarget(dataRoot, workspaceId, { signal });
      const { generation } = await target();
      const { items } = await invoke('attention.list', { workspaceId }, caller);
      if ((await target()).generation !== generation || runtimeConfig.refusesChannels(workspaceId))
        return unavailable();
      return items.flatMap((item) => {
        if (item.kind !== 'question' && item.kind !== 'approval') return [];
        return [{ id: item.id, generation, workspace: workspaceId }];
      });
    },
    async release(channel: Channel, item: InboxItem, signal: AbortSignal) {
      try {
        return await checkRelease(channel, item, signal);
      } catch (error) {
        // A definite denial closes a repeat. A blocked or unreadable store does not.
        if (projectOperationError(error)?.status === 403) return null;
        throw error;
      }
    },
  };

  /** A-COM-8: check the pending request once and refresh both Policy heads before release. */
  async function checkRelease(channel: Channel, item: InboxItem, signal: AbortSignal) {
    const { workspace: workspaceId, generation, id } = item;
    const { caller, source, at } = await entry(channel, workspaceId, signal);
    const tokenId = caller.actor.tokenId;
    if (!tokenId) return null;
    const target = await workspaceTarget(dataRoot, workspaceId, { signal });
    if (target.generation !== generation) return null;
    const selector = { mode: 'workspace', workspaceId } as const;
    const { policy, authors } = await withWorkerWorkspaceMembership(admission, selector, () => ({
      policy: policyVersion(dataRoot, workspaceId),
      authors: policyAuthorFacts(admission, workspaceId),
    }));
    const { items } = await invoke('attention.list', { workspaceId }, caller);
    const row = items.find((candidate) => candidate.id === id);
    if (
      !row ||
      (row.kind !== 'approval' && row.kind !== 'question') ||
      row.workspaceId !== workspaceId ||
      !row.threadId ||
      !row.itemId ||
      !id.startsWith(`${row.kind}:`)
    )
      return null;
    const { kind, threadId, itemId } = row;
    const requestId = id.slice(kind.length + 1);
    const shared = source.owner.kind === 'workspace' ? source.owner : null;
    if (shared && (shared.id !== workspaceId || !source.membership)) return null;
    const people = {
      ...authors,
      extraUserIds: [...(authors.extraUserIds ?? []), ...(shared ? [source.by] : [])],
    };
    const facts = await readInboxWitness(
      dataRoot,
      target,
      {
        owner: channel.owner,
        channel: channel.id,
        tokenId,
        workspaceId,
        threadId,
        itemId,
        requestId,
        kind,
        ...people,
      },
      signal
    );
    if (!facts) return null;
    signal.throwIfAborted();
    shutdown.throwIfAborted();
    // A publication can commit while the witness is returning. Do not reuse its admission snapshot.
    return withWorkerWorkspaceMembership(
      admission,
      { ...selector, ...people, actor: authorityActorFromActor(caller.actor) },
      () => {
        signal.throwIfAborted();
        shutdown.throwIfAborted();
        const config = runtimeConfig.current();
        if (
          runtimeConfig.refusesChannels(workspaceId) ||
          policyVersion(dataRoot, workspaceId) !== policy ||
          !resolveWorkspaceMembershipSnapshot(dataRoot, workspaceId, generation)
        )
          return null;
        requireRouteStillOn(admission, 'POST /api/channels/program');
        const actor = channelActor(channel, source, at, facts.tokens, new Date());
        if (
          !actor ||
          actor.tokenId !== tokenId ||
          (shared &&
            currentMembershipId(admission, workspaceId, source.by) !== source.membership) ||
          !authorizeWorkspace(
            admission,
            actor,
            workspaceId,
            OPERATION_DEFINITIONS['attention.list']
          ) ||
          !mayUseThread(admission, { kind: 'public', actor }, workspaceId, facts.audience)
        )
          return null;
        return {
          link: requestLink(
            config.openKitConfig.server?.publicBaseUrl,
            workspaceId,
            threadId,
            kind,
            requestId
          ),
        };
      }
    );
  }
}
