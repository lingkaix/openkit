import { OPERATION_DEFINITIONS, type OperationOutput } from '@openkit/app-api-schemas';
import type { Channel, Connection, Manage, ManagementCalls } from '@openkit/channels';
import { evaluateOpenKitAccessTokenUsability } from '../auth/access-token.js';
import {
  DeploymentAdminRequiredError,
  type OpenKitAccessTokenRecord,
} from '../auth/access-token-store.js';
import {
  grantChannelToken,
  readChannelTokens,
  settleChannelTokens,
} from '../auth/channel-token-storage.js';
import type { Actor } from '../auth/identity.js';
import {
  authorizedWorkspaceSet,
  authorizeWorkspace,
  evaluateOwnedUserOperation,
  evaluateProductAuthorization,
  isWorkspaceMember,
} from '../auth/operation-authorizer.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { workspaceAuthority } from '../operation-admission.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { readAdmittedServerPolicy } from '../policy/admitted-document.js';
import { closedThreadsOf, requireThreadAccess } from '../runtime/thread-access.js';
import { channelBinding } from './channel-principal.js';
import type { CoreModule, CoreServices } from './core-module.js';

type Inside = Channel['inside'];
type Records = ManagementCalls['configuration']['output'];
type Owner = Connection['owner'];
type Refusal = Exclude<Extract<ManagementCalls['open']['output'], { refused: unknown }>, never>;
type Prepared = Exclude<ManagementCalls['prepare']['output'], Refusal>;
type Inventory = OperationOutput<'channel.list'>;

/** The one program that a person can add now. OpenKit starts no process for it. */
const PROGRAMS: Inventory['programs'] = [{ id: 'own', name: 'Your own program', fields: [] }];

const UNFINISHED =
  'The last change was not finished. Resume the Channel, or make the change again.';
const EXPIRED = 'Your approval of this Channel has expired. Renew it to use the Channel again.';
const ENDED = 'The access of this Channel was ended. Resume the Channel to use it again.';
const REFUSED = 'This Workspace does not allow Channels.';
const NO_ACCESS = 'You have no access to the Workspace of this Channel now.';
const HOLDER_LEFT =
  'The person who received the key of this connection has left the Workspace. A present member must make a new key.';

/** What the extension did not do, in words for the person. Only a real conflict asks for a new look. */
const REFUSALS: Record<Refusal['refused'], [status: 400 | 404 | 409, message: string]> = {
  'not-found': [404, 'This Channel or connection does not exist.'],
  changed: [409, 'The Channel or its connection changed meanwhile. Look at it and try again.'],
  'not-ready': [400, 'The program of this connection does not run now. Start it and try again.'],
  'send-only': [400, 'This program only sends messages, so it cannot lead to an agent.'],
  'needs-place': [400, 'This program needs the outside place that gets the messages.'],
  'names-place': [400, 'Do not enter a place. The program names it when your code arrives there.'],
  'place-taken': [
    400,
    'Another Channel already leads from this outside place to an agent. Close it first.',
  ],
  'wrong-answer': [400, 'This confirmation is not right, or its time is over.'],
  'too-many-codes': [400, 'OpenKit sent enough codes for this hour. Try again later.'],
  waiting: [400, 'This Channel still waits for its confirmation.'],
};

const invalid = (message: string) => new OperationError('invalid_request', message, 400);
const denied = () =>
  new OperationError(
    WORKSPACE_ACCESS_DENIED.code,
    WORKSPACE_ACCESS_DENIED.message,
    WORKSPACE_ACCESS_DENIED.status
  );
function refusal(refused: Refusal['refused']): OperationError {
  const [status, message] = REFUSALS[refused];
  const code = { 400: 'invalid_request', 404: 'not_found', 409: 'channel_changed' }[status];
  return new OperationError(code, message, status);
}
function accepted<T extends object | true>(result: T | Refusal): T {
  if (typeof result === 'object' && 'refused' in result) throw refusal(result.refused);
  return result as T;
}

const workspacesOf = (inside: Inside) =>
  inside.kind === 'agent' ? [inside.workspace] : inside.workspaces;

/** The least that the inside end needs. A Channel never gets administrator rights. */
function tokenScope(inside: Inside) {
  if (inside.kind === 'agent')
    return { scope: 'workspace' as const, workspaceIds: [inside.workspace] };
  return inside.workspaces
    ? { scope: 'workspace-readonly' as const, workspaceIds: inside.workspaces }
    : { scope: 'user' as const, workspaceIds: [] };
}

/** The ends that a Token may stand for now. */
function liveEnds({ channels, connections }: Records) {
  return channels.flatMap((channel) => {
    const connection = connections.find(({ id }) => id === channel.connection);
    return connection && channel.outside && channel.state !== 'waiting'
      ? [channelBinding(channel, connection)]
      : [];
  });
}

/** Finds the Token of exactly the present ends, or says why the Channel cannot act. */
function authorityOf(
  channel: Channel,
  connection: Connection,
  tokens: readonly OpenKitAccessTokenRecord[]
): { readonly isUsable: boolean; readonly expiresAt: string | null; problem: string | null } {
  const { ends } = channelBinding(channel, connection);
  const token = tokens.find(({ principalRef }) => principalRef?.channel?.ends === ends);
  const state = token && evaluateOpenKitAccessTokenUsability(token);
  if (state?.usable) return { isUsable: true, expiresAt: token!.expiresAt, problem: null };
  const isLast = token !== undefined && token === tokens[0];
  if (isLast && state?.usable === false && state.reason === 'expired')
    return { isUsable: false, expiresAt: token.expiresAt, problem: EXPIRED };
  return { isUsable: false, expiresAt: null, problem: isLast ? ENDED : UNFINISHED };
}

/**
 * Channels: how a person manages the ways between OpenKit and outside places.
 *
 * The extension keeps the records and Core keeps the authority. Every change runs alone and in this
 * order: the rights of this moment, then the Token, then the record. A Token acts only while the
 * record has exactly its ends, so a stop between the two leaves nothing that can act.
 */
export function createChannelManagementModule(
  { admission, dataRoot, invoke, runtimeConfig }: CoreServices,
  manage: Manage
): CoreModule & { reconcile(): Promise<void> } {
  let last: Promise<unknown> = Promise.resolve();
  /** Whether Core has compared every Token with the records, and no later ending has failed. */
  let isSettled = false;

  function inTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = last.then(work);
    last = result.catch(() => undefined);
    return result;
  }

  /** The cause can quote an outside account, so neither the answer nor the log shows it. */
  async function ask<K extends keyof ManagementCalls>(
    op: K,
    input: ManagementCalls[K]['input']
  ): Promise<ManagementCalls[K]['output']> {
    try {
      return await manage(op, input);
    } catch {
      throw new OperationError(
        'channels_unavailable',
        'Channels are not available, because their records cannot be used now. Everything else in OpenKit goes on.',
        503
      );
    }
  }

  /** Ends what the records do not carry. `null` compares every Channel, in the name of Core. */
  async function settle(
    actor: Actor | null,
    channels: string[] | null,
    live?: ReturnType<typeof liveEnds>
  ): Promise<void> {
    const before = isSettled;
    isSettled = false;
    const present = live ?? liveEnds(await ask('configuration', null));
    await settleChannelTokens(dataRoot, { actor, channels, live: present });
    isSettled = before || channels === null;
  }

  /** The first call after a failed comparison repeats it, so that nothing acts before it is done. */
  const settled = async () => {
    if (!isSettled) await settle(null, null);
  };

  function change<T>(
    context: AdmittedOperationContext,
    work: (actor: Actor) => Promise<T>
  ): Promise<T> {
    return inTurn(async () => {
      await settled();
      await context.recheckAdmission?.();
      return work(publicOperationActor(context));
    });
  }

  /** Reads the records and, after them, what the person may do with them now. */
  async function withRights<T>(
    context: AdmittedOperationContext,
    use: (rights: ReturnType<typeof rightsOf>) => Promise<T> | T
  ): Promise<T> {
    const records = await ask('configuration', null);
    const actor = publicOperationActor(context);
    const authority = workspaceAuthority(admission, actor);
    const holders = records.connections.flatMap(({ owner, by }) =>
      owner.kind === 'workspace' ? [by] : []
    );
    return await withWorkerWorkspaceMembership(
      admission,
      {
        ...authority,
        mode: 'all',
        memberUserIds: [...new Set([...(authority.memberUserIds ?? []), ...holders])],
      },
      () => use(rightsOf(context, actor, records))
    );
  }

  /** Every answer comes from the ordinary evaluation, on the facts of this moment. */
  function rightsOf(context: AdmittedOperationContext, actor: Actor, records: Records) {
    const { userId } = actor;
    const readable = new Set(
      authorizedWorkspaceSet(admission, actor, {
        policyOperation: 'workspace.read',
        mutating: false,
      }).filter((id) => isWorkspaceMember(admission, id, userId))
    );

    function isAdministrator(): boolean {
      try {
        const server = { kind: 'server' } as const;
        return (
          evaluateProductAuthorization(admission, actor, server, 'api.call', true).effect ===
          'allow'
        );
      } catch (error) {
        if (error instanceof DeploymentAdminRequiredError) return false;
        throw error;
      }
    }

    function mayManage(owner: Owner): boolean {
      switch (owner.kind) {
        case 'user':
          return (
            owner.id === userId &&
            evaluateOwnedUserOperation(admission, actor, userId, 'api.call', true).effect ===
              'allow'
          );
        case 'workspace':
          return (
            authorizeWorkspace(admission, actor, owner.id, {
              policyOperation: 'workspace.configure',
              mutating: true,
            }) !== null
          );
        case 'server':
          return isAdministrator();
      }
    }

    /** Who gets the key of a Workspace connection must be one of its members. */
    const mayHoldKey = (owner: Owner) =>
      mayManage(owner) && (owner.kind !== 'workspace' || readable.has(owner.id));
    const isHolderPresent = ({ owner, by }: Connection) =>
      owner.kind !== 'workspace' || isWorkspaceMember(admission, owner.id, by);
    const accessTo = ({ owner }: Connection): 'manage' | 'use' | null => {
      if (mayManage(owner)) return 'manage';
      if (owner.kind === 'server') return 'use';
      return owner.kind === 'workspace' && readable.has(owner.id) ? 'use' : null;
    };
    const connectionOf = (id: string) => records.connections.find((c) => c.id === id);

    return {
      records,
      accessTo,
      isHolderPresent,

      ownChannel(id: string): Channel {
        const channel = records.channels.find((c) => c.id === id && c.owner === userId);
        if (!channel) throw refusal('not-found');
        return channel;
      },

      /** The owners for which this person can add a connection. */
      connectionOwners: (): Owner[] =>
        [
          { kind: 'user', id: userId } as const,
          ...[...readable].map((id) => ({ kind: 'workspace', id }) as const),
          { kind: 'server' } as const,
        ].filter((owner) => actor.kind !== 'token' && mayHoldKey(owner)),

      requireKeyHolder(owner: Owner): void {
        if (!mayHoldKey(owner)) throw denied();
      },

      /** A connection of somebody else does not exist for this person. */
      managed(id: string): Connection {
        const connection = connectionOf(id);
        const access = connection && accessTo(connection);
        if (!access) throw refusal('not-found');
        if (access !== 'manage') throw denied();
        return connection!;
      },

      insideProblem(inside: Inside): string | null {
        const ids = workspacesOf(inside);
        if (!ids) return null;
        const mine = ids.filter((id) => readable.has(id));
        if (mine.length === 0) return NO_ACCESS;
        return mine.every(runtimeConfig.refusesChannels) ? REFUSED : null;
      },

      /** Both ends of a Channel must be open to its owner now. */
      async requireRoute(connectionId: string, inside: Inside): Promise<void> {
        const connection = connectionOf(connectionId);
        if (!connection || !accessTo(connection)) throw refusal('not-found');
        if (!isHolderPresent(connection)) throw invalid(HOLDER_LEFT);
        const { owner } = connection;
        const ids = workspacesOf(inside);
        if (owner.kind === 'workspace' && (ids?.length !== 1 || ids[0] !== owner.id))
          throw invalid('A connection of a Workspace can only lead into this Workspace.');
        if (ids?.some((id) => !readable.has(id))) throw denied();
        if (ids?.some(runtimeConfig.refusesChannels)) throw invalid(REFUSED);
        if (inside.kind === 'agent') await requireAgent(owner, inside);
      },
    };

    /** The person may write to this agent, and nobody reads the Thread through a shared connection. */
    async function requireAgent(owner: Owner, inside: Extract<Inside, { kind: 'agent' }>) {
      const { workspace: workspaceId, thread: threadId, target } = inside;
      const { policyOperation, mutating } = OPERATION_DEFINITIONS['conversation.submit'];
      if (!authorizeWorkspace(admission, actor, workspaceId, { policyOperation, mutating }))
        throw denied();
      const entry = {
        kind: 'public',
        actor,
        ...(context.signal ? { signal: context.signal } : {}),
      } as const;
      const { thread } = await requireThreadAccess(admission, entry, workspaceId, threadId);
      if (owner.kind !== 'user') {
        const closed = await closedThreadsOf(admission, entry, [workspaceId]);
        const isRestricted =
          closed?.workspaceIds.includes(workspaceId) ||
          closed?.restrictedThreadIds.includes(threadId);
        if (isRestricted || (owner.kind === 'workspace' && thread.visibility !== 'workspace'))
          throw invalid(
            'Only a Thread that every member can read can use a connection of the Workspace or the server.'
          );
      }
      const { targets } = await invoke('conversation.targets', { workspaceId, threadId }, entry);
      // A new Task answers in a Thread of its own, which the Channel does not read.
      if (!targets.some((t) => t.targetRef === target && t.kind !== 'new-task-worker'))
        throw invalid('This agent does not answer in this Thread. Choose another one.');
    }
  }

  /** Lists for one person. `isUnfinished` can also mean that another change runs at this moment. */
  function read(
    context: AdmittedOperationContext
  ): Promise<{ readonly inventory: Inventory; readonly isUnfinished: boolean }> {
    return withRights(context, async (rights) => {
      const { userId } = publicOperationActor(context);
      const { channels, connections } = rights.records;
      const access: Record<string, 'manage' | 'use'> = {};
      const orphaned = new Set<string>();
      for (const connection of connections) {
        const kind = rights.accessTo(connection);
        if (kind) access[connection.id] = kind;
        if (!rights.isHolderPresent(connection)) orphaned.add(connection.id);
      }
      const stopped = new Set<string>();
      let isUnfinished = false;
      const status: ManagementCalls['list']['input']['status'] = {};
      const own = channels.filter(({ owner }) => owner === userId);
      await Promise.all(
        own.map(async (channel) => {
          const connection = connections.find(({ id }) => id === channel.connection)!;
          const blocked =
            rights.insideProblem(channel.inside) ??
            (orphaned.has(connection.id) ? HOLDER_LEFT : null) ??
            (connection.enabled ? null : 'The connection of this Channel is turned off.') ??
            (connection.held === null
              ? null
              : 'The connection of this Channel has stopped. The person who manages it sees why.');
          if (channel.state === 'waiting') {
            status[channel.id] = { expiresAt: null, problem: blocked };
            return;
          }
          const tokens = await readChannelTokens(dataRoot, { owner: userId, channel: channel.id });
          const { isUsable, expiresAt, problem } = authorityOf(channel, connection, tokens);
          if (!isUsable) stopped.add(channel.id);
          if (problem === UNFINISHED) isUnfinished = true;
          status[channel.id] = { expiresAt, problem: problem ?? blocked };
        })
      );
      const listed = await ask('list', {
        user: userId,
        owners: rights.connectionOwners(),
        access,
        status,
      });
      const inventory: Inventory = {
        ...listed,
        // Without a Token the Channel cannot act, whatever its record says.
        channels: listed.channels.map((channel) =>
          channel.state === 'open' && stopped.has(channel.id)
            ? { ...channel, state: 'paused' }
            : channel
        ),
        connections: listed.connections.map((connection) =>
          connection.canManage && orphaned.has(connection.id)
            ? { ...connection, problem: HOLDER_LEFT }
            : connection
        ),
        programs: PROGRAMS,
      };
      return { inventory, isUnfinished };
    });
  }

  async function channelView(context: AdmittedOperationContext, id: string) {
    const { inventory } = await read(context);
    const channel = inventory.channels.find((c) => c.id === id);
    if (!channel) throw refusal('not-found');
    return channel;
  }

  async function connectionView(context: AdmittedOperationContext, id: string) {
    const { inventory } = await read(context);
    const connection = inventory.connections.find((c) => c.id === id);
    if (!connection) throw refusal('not-found');
    return connection;
  }

  /** Gives the changed Channel its Token and then stores the change. */
  async function commit(
    context: AdmittedOperationContext,
    operation: 'channel.confirm' | 'channel.update',
    { current, next, connection }: Prepared,
    keepsToken = false
  ): Promise<void> {
    const actor = publicOperationActor(context);
    await context.recheckAdmission?.();
    const isGranted = await withRights(context, async (rights) => {
      await rights.requireRoute(next.connection, next.inside);
      if (keepsToken || next.state === 'waiting') return false;
      const token = await grantChannelToken(dataRoot, {
        actor,
        operation,
        channel: channelBinding(next, connection),
        ...tokenScope(next.inside),
        serverPolicy: readAdmittedServerPolicy(admission),
      });
      if (!token) throw denied();
      return true;
    });
    try {
      accepted(await ask('commit', { current, next, account: connection.account }));
    } catch (error) {
      // The earlier Token has ended already, and the new one stands for ends that are not stored.
      if (isGranted) await settle(actor, [current.id], []).catch(() => undefined);
      throw error;
    }
  }

  const channelsOn = ({ channels }: Records, connection: string) =>
    channels.flatMap((channel) => (channel.connection === connection ? [channel.id] : []));

  const operations: FamilyImplementations<
    typeof import('@openkit/app-api-schemas').CHANNEL_MANAGEMENT_OPERATIONS
  > = {
    'channel.list': async (_input, context) => {
      if (!isSettled) await inTurn(settled);
      const { inventory, isUnfinished } = await read(context);
      // Between the Token and the record of a running change, a Channel looks unfinished.
      return isUnfinished ? (await inTurn(() => read(context))).inventory : inventory;
    },

    'channel.open': ({ connection, place, ...input }, context) =>
      change(context, async ({ userId }) => {
        const inside = distinct(input.inside);
        await withRights(context, (rights) => rights.requireRoute(connection, inside));
        const { channel, code } = accepted(
          await ask('open', { owner: userId, connection, inside, place })
        );
        return { channel: await channelView(context, channel), code };
      }),

    'channel.confirm': ({ id, answer }, context) =>
      change(context, async ({ userId }) => {
        await withRights(context, (rights) => {
          const { connection, inside } = rights.ownChannel(id);
          return rights.requireRoute(connection, inside);
        });
        await commit(
          context,
          'channel.confirm',
          accepted(await ask('confirm', { id, owner: userId, answer }))
        );
        return channelView(context, id);
      }),

    'channel.update': ({ id, change: wanted }, context) =>
      change(context, async (actor) => {
        const owned = { id, owner: actor.userId };
        let code: string | null = null;
        switch (wanted.kind) {
          case 'pause':
            accepted(await ask('pause', owned));
            break;
          case 'outside': {
            const { connection, place } = wanted;
            await withRights(context, (rights) =>
              rights.requireRoute(connection, rights.ownChannel(id).inside)
            );
            ({ code } = accepted(await ask('move', { ...owned, connection, place })));
            await settle(actor, [id]);
            break;
          }
          default: {
            const next =
              wanted.kind === 'inside' ? { ...wanted, inside: distinct(wanted.inside) } : wanted;
            await withRights(context, (rights) => {
              const { connection, inside } = rights.ownChannel(id);
              return rights.requireRoute(connection, 'inside' in next ? next.inside : inside);
            });
            const prepared = accepted(await ask('prepare', { ...owned, change: next }));
            const keepsToken =
              next.kind === 'resume' &&
              authorityOf(
                prepared.next,
                prepared.connection,
                await readChannelTokens(dataRoot, { owner: actor.userId, channel: id })
              ).isUsable;
            await commit(context, 'channel.update', prepared, keepsToken);
          }
        }
        return { channel: await channelView(context, id), code };
      }),

    'channel.close': ({ id }, context) =>
      change(context, async (actor) => {
        accepted(await ask('close', { id, owner: actor.userId }));
        await settle(actor, [id]);
        return { id };
      }),

    'channel.connection-add': ({ name, owner, program }, context) =>
      change(context, async ({ userId }) => {
        await withRights(context, (rights) => rights.requireKeyHolder(owner));
        if (!PROGRAMS.some(({ id }) => id === program))
          throw invalid('This server does not offer this program.');
        const added = await ask('connection-add', { name, owner, program, by: userId });
        return { connection: await connectionView(context, added.connection), key: added.key };
      }),

    'channel.connection-update': ({ id, change: wanted }, context) =>
      change(context, async (actor) => {
        const { connection, records } = await withRights(context, (rights) => {
          const connection = rights.managed(id);
          if (wanted.kind === 'key') rights.requireKeyHolder(connection.owner);
          return { connection, records: rights.records };
        });
        let key: string | null = null;
        switch (wanted.kind) {
          case 'settings': {
            const { name, enabled } = wanted;
            accepted(await ask('connection-settings', { id, name, enabled }));
            break;
          }
          case 'account':
            accepted(await ask('connection-account', { id }));
            await settle(actor, channelsOn(records, id));
            break;
          case 'key':
            if (connection.program !== 'own')
              throw invalid('OpenKit runs this program itself, so it has no key.');
            ({ key } = accepted(await ask('connection-key', { id, by: actor.userId })));
        }
        return { connection: await connectionView(context, id), key };
      }),

    'channel.connection-retry': ({ id }, context) =>
      change(context, async () => {
        await withRights(context, (rights) => rights.managed(id));
        accepted(await ask('connection-retry', { id }));
        return connectionView(context, id);
      }),

    'channel.connection-remove': ({ id }, context) =>
      change(context, async (actor) => {
        const channels = await withRights(context, (rights) => {
          rights.managed(id);
          return channelsOn(rights.records, id);
        });
        accepted(await ask('connection-remove', { id }));
        await settle(actor, channels);
        return { id };
      }),
  };

  const reconcile = () => inTurn(() => settle(null, null));
  return {
    owner: 'Channels',
    operations,
    reconcile,
    // Sign-in and work go on without Channels. Every later call tries again and tells the reason.
    recover: () => reconcile().catch(() => console.error('channels_reconcile_failed')),
  };
}

function distinct(inside: Inside): Inside {
  return inside.kind === 'inbox' && inside.workspaces
    ? { ...inside, workspaces: [...new Set(inside.workspaces)] }
    : inside;
}
