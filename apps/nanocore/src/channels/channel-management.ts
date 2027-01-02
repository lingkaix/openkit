import { isDeepStrictEqual } from 'node:util';
import type { OperationOutput } from '@openkit/app-api-schemas';
import {
  type ProgramChannel as Channel,
  type Connection,
  isProgramChannel,
  type Manage,
  type ManagementCalls,
} from '@openkit/channels';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { recordServerAuditEvent } from '../audit-events.js';
import { evaluateOpenKitAccessTokenUsability } from '../auth/access-token.js';
import {
  DeploymentAdminRequiredError,
  type OpenKitAccessTokenRecord,
} from '../auth/access-token-store.js';
import { auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import {
  grantChannelToken,
  readChannelTokens,
  settleChannelTokens,
} from '../auth/channel-token-storage.js';
import type { ExtensionKeys } from '../auth/credential-operations.js';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreModule, CoreServices } from '../composition/core-module.js';
import { workspaceAuthority } from '../operation-admission.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { readAdmittedServerPolicy } from '../policy/admitted-document.js';
import {
  authorizedWorkspaceSet,
  authorizeWorkspace,
  currentMembershipId,
  evaluateOwnedUserOperation,
  evaluateProductAuthorization,
  isCanonicalUserActive,
  isCurrentDeploymentAdministrator,
  isWorkspaceMember,
} from '../policy/operation-authorizer.js';
import { createDesktopPairOperations } from './channel-desktop-pairs.js';
import { pruneChannelMessageSources } from './channel-message-sources.js';
import { channelBinding } from './channel-principal.js';

type Inside = Channel['ends'][1];
type Records = ManagementCalls['configuration']['output'];
type KnownConnection = Records['connections'][number];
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
const ONLY_INBOX = 'A Channel can lead to your inbox. It cannot lead to an agent yet.';
const REFUSED = 'This Workspace does not allow Channels.';
const NO_ACCESS = 'You have no access to the Workspace of this Channel now.';
const NEEDS_KEY =
  'This connection needs a new key. The member who received the last one has left the Workspace, or a restore could not confirm their membership. A present member who may change the Workspace must make the new key.';
const KEY_ENDED = 'The key of this connection was ended. The connection waits for a new key.';
const NO_STAY =
  'OpenKit cannot confirm your membership in this Workspace, so it made no key. Nothing has changed.';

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

/** OpenKit starts every other program itself, so only an own program has a key. */
const isKeyEnded = ({ program, keyId }: KnownConnection) => program === 'own' && keyId === null;

/** The public name of one issued key. The connection is found with it also after the key has ended. */
const keySelector = (connection: string, keyId: string) => `${connection}.${keyId}`;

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
    if (!isProgramChannel(channel)) return [channelBinding(channel)];
    if (channel.state === 'waiting') return [];
    const connection = connections.find(({ id }) => id === channel.ends[0].connection);
    return connection && channel.ends[0].outside ? [channelBinding(channel, connection)] : [];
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
  { admission, dataRoot, runtimeConfig }: CoreServices,
  manage: Manage
): CoreModule & {
  reconcile(): Promise<void>;
  /** Whether the owner of the connection still stands behind it. Without readable facts it rejects. */
  allowed(connection: Connection): Promise<boolean>;
  /** The keys of own programs, for the one list of all credentials. */
  readonly keys: ExtensionKeys;
} {
  let last: Promise<unknown> = Promise.resolve();
  /** Whether Core has compared every Token with the records, and no later ending has failed. */
  let isSettled = false;
  let inspectedSources = false;

  function inTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = last.then(work);
    last = result.catch(() => undefined);
    return result;
  }

  /** The cause can quote an outside account. The answer leaves it out, and the log redacts its text. */
  async function ask<K extends keyof ManagementCalls>(
    op: K,
    input: ManagementCalls[K]['input']
  ): Promise<ManagementCalls[K]['output']> {
    try {
      return await manage(op, input);
    } catch (cause) {
      throw new OperationError(
        'channels_unavailable',
        'Channels are not available, because their records cannot be used now. Everything else in OpenKit goes on.',
        503,
        { cause }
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
    // Only startup is quiescent. A later program account change can overlap a staged send.
    if (channels === null && !inspectedSources) {
      const retained = await ask('message-retained', null);
      await pruneChannelMessageSources(
        dataRoot,
        retained.map(({ message }) => message)
      ).catch((cause) => logRedactedErrorCause('channel_source_prune_failed', cause));
      inspectedSources = true;
    }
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

  /** A-COM-40: the access of a Workspace connection ends with the stay of the member who got its key. */
  function hasOwner({ owner, by, membership }: Connection): boolean {
    switch (owner.kind) {
      case 'user':
        return isCanonicalUserActive(admission, owner.id);
      case 'workspace':
        return (
          membership !== undefined && membership === currentMembershipId(admission, owner.id, by)
        );
      case 'server':
        return true;
    }
  }

  /** Reads the records and, after them, what the person may do with them now. */
  async function withRights<T>(
    context: AdmittedOperationContext,
    use: (rights: ReturnType<typeof rightsOf>) => Promise<T> | T
  ): Promise<T> {
    return withRightsTo(await ask('configuration', null), context, use);
  }

  /** Reads what the person may do now with records that Core has already. */
  async function withRightsTo<T>(
    records: Records,
    context: AdmittedOperationContext,
    use: (rights: ReturnType<typeof rightsOf>) => Promise<T> | T
  ): Promise<T> {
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
        extraUserIds: [...new Set(holders)],
      },
      () => use(rightsOf(actor, records))
    );
  }

  /** Every answer comes from the ordinary evaluation, on the facts of this moment. */
  function rightsOf(actor: Actor, records: Records) {
    const { userId } = actor;
    const readable = new Set(
      authorizedWorkspaceSet(admission, actor, {
        policyOperation: 'workspace.read',
        mutating: false,
      }).filter((id) => isWorkspaceMember(admission, id, userId))
    );

    function isAdministrator(): boolean {
      if (!isCurrentDeploymentAdministrator(admission, actor)) return false;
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
    /** Names the stay in the Workspace for which this person gets a key, or says why there is none. */
    function holderOf(owner: Owner): Pick<Connection, 'by' | 'membership'> | OperationError {
      if (!mayHoldKey(owner)) return denied();
      if (owner.kind !== 'workspace') return { by: userId };
      const membership = currentMembershipId(admission, owner.id, userId);
      // Such a key could never work, so nothing is stored and an earlier key stays as it is.
      return membership ? { by: userId, membership } : invalid(NO_STAY);
    }

    const accessTo = ({ owner }: Pick<Connection, 'owner'>): 'manage' | 'use' | null => {
      if (mayManage(owner)) return 'manage';
      if (owner.kind === 'server') return 'use';
      return owner.kind === 'workspace' && readable.has(owner.id) ? 'use' : null;
    };
    const connectionOf = (id: string) => records.connections.find((c) => c.id === id);

    return {
      records,
      accessTo,

      ownChannel(id: string): Channel {
        const channel = records.channels.find(
          (c): c is Channel => isProgramChannel(c) && c.id === id && c.owner === userId
        );
        if (!channel) throw refusal('not-found');
        return channel;
      },

      /** The owners for which this person can add a connection. */
      connectionOwners: (): Owner[] =>
        [
          { kind: 'user', id: userId } as const,
          ...[...readable].map((id) => ({ kind: 'workspace', id }) as const),
          { kind: 'server' } as const,
        ].filter((owner) => actor.kind !== 'token' && !(holderOf(owner) instanceof OperationError)),

      keyHolder(owner: Owner): Pick<Connection, 'by' | 'membership'> {
        const holder = holderOf(owner);
        if (holder instanceof OperationError) throw holder;
        return holder;
      },

      /** A connection of somebody else does not exist for this person. */
      managed(id: string): KnownConnection {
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

      /** What stops a connection, in words for a person who can only use it. */
      connectionProblem(connection: KnownConnection): string | null {
        if (accessTo(connection) && !hasOwner(connection)) return NEEDS_KEY;
        if (isKeyEnded(connection)) return KEY_ENDED;
        if (!connection.enabled) return 'The connection of this Channel is turned off.';
        return connection.held === null
          ? null
          : 'The connection of this Channel has stopped. The person who manages it sees why.';
      },

      /** Both ends of a Channel must be open to its owner now. */
      requireRoute(connectionId: string, inside: Inside): void {
        if (inside.kind === 'agent') throw invalid(ONLY_INBOX);
        const connection = connectionOf(connectionId);
        if (!connection || !accessTo(connection)) throw refusal('not-found');
        if (!hasOwner(connection)) throw invalid(NEEDS_KEY);
        const { owner } = connection;
        const ids = inside.workspaces;
        if (owner.kind === 'workspace' && (ids?.length !== 1 || ids[0] !== owner.id))
          throw invalid('A connection of a Workspace can only lead into this Workspace.');
        if (ids?.some((id) => !readable.has(id))) throw denied();
        if (ids?.some(runtimeConfig.refusesChannels)) throw invalid(REFUSED);
      },
    };
  }

  /**
   * Lists for one person: first every fact, then the rights of that moment, and then the answer
   * without another wait. The records are read before and after the Tokens. If they differ, the
   * facts can belong to different ends. `isUnfinished` then asks for a read between the changes.
   */
  async function read(
    context: AdmittedOperationContext
  ): Promise<{ readonly inventory: Inventory; readonly isUnfinished: boolean }> {
    const { userId } = publicOperationActor(context);
    const records = await ask('configuration', null);
    const authority = new Map(
      await Promise.all(
        records.channels.filter(isProgramChannel).flatMap((channel) => {
          const connection = records.connections.find(
            ({ id }) => id === channel.ends[0].connection
          )!;
          if (channel.owner !== userId || channel.state === 'waiting') return [];
          return [
            readChannelTokens(dataRoot, { owner: userId, channel: channel.id }).then(
              (tokens) => [channel.id, authorityOf(channel, connection, tokens)] as const
            ),
          ];
        })
      )
    );
    const listed = await ask('list', { user: userId });
    return withRights(context, (rights) => {
      const { connections: known } = rights.records;
      let isUnfinished = !isDeepStrictEqual(records, rights.records);
      const connections = listed.connections.flatMap(
        ({ account, problem, lastRequestAt, keyId: _, ...shown }) => {
          const connection = known.find(({ id }) => id === shown.id);
          const access = connection && rights.accessTo(connection);
          if (!access) return [];
          const canManage = access === 'manage';
          // A program can still run with the key of a member who has left. It cannot take a code.
          const hasHolder = hasOwner(connection);
          const seen = !hasHolder ? NEEDS_KEY : isKeyEnded(connection) ? KEY_ENDED : problem;
          const forManager = { account, problem: seen, lastRequestAt };
          return [
            {
              ...{ ...shown, ready: shown.ready && hasHolder, canManage },
              ...(canManage ? forManager : { account: null, problem: null, lastRequestAt: null }),
            },
          ];
        }
      );
      const channels = listed.channels.flatMap((shown) => {
        const connection = known.find(({ id }) => id === shown.connection);
        if (!connection) return [];
        const token = shown.state === 'waiting' ? undefined : authority.get(shown.id);
        if (token?.problem === UNFINISHED) isUnfinished = true;
        const problem =
          token?.problem ??
          rights.insideProblem(shown.inside) ??
          rights.connectionProblem(connection);
        // Without a Token the Channel cannot act, whatever its record says.
        const state = shown.state === 'open' && !token?.isUsable ? 'paused' : shown.state;
        return [{ ...shown, state, expiresAt: token?.expiresAt ?? shown.expiresAt, problem }];
      });
      const connectionOwners = rights.connectionOwners();
      return {
        inventory: { channels, connections, connectionOwners, programs: PROGRAMS },
        isUnfinished,
      };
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
      rights.requireRoute(next.ends[0].connection, next.ends[1]);
      if (keepsToken || next.state === 'waiting') return false;
      const token = await grantChannelToken(dataRoot, {
        actor,
        operation,
        channel: channelBinding(next, connection),
        ...tokenScope(next.ends[1]),
        serverPolicy: readAdmittedServerPolicy(admission),
      });
      if (!token) throw denied();
      return true;
    });
    try {
      accepted(await ask('commit', { current, next, account: connection.account }));
    } catch (error) {
      // The earlier Token has ended already, and the new one stands for ends that are not stored.
      if (isGranted)
        await settle(actor, [current.id], []).catch((cause) =>
          logRedactedErrorCause('channel_token_not_ended', cause)
        );
      throw error;
    }
  }

  /** The key leaves Core only for a person who still manages the connection. */
  async function withKey(context: AdmittedOperationContext, id: string, key: string | null) {
    const connection = await connectionView(context, id);
    if (key !== null && !connection.canManage) throw denied();
    return { connection, key };
  }

  /**
   * Every change of a connection has one order: its program stops if `check` says so, which can wait
   * for an open message; then Core reads the rights of that moment; then `store` runs. If the rights
   * ended during the wait, nothing has changed and the program goes on with its key. `endsKey` says
   * why the change ends the present key, for the Audit.
   */
  async function changeConnection<T>(
    context: AdmittedOperationContext,
    id: string,
    check: (rights: ReturnType<typeof rightsOf>, connection: KnownConnection) => boolean,
    store: (rights: ReturnType<typeof rightsOf>, connection: KnownConnection) => Promise<T>,
    endsKey?: string
  ): Promise<T> {
    const { stops, keyId } = await withRights(context, (rights) => {
      const connection = rights.managed(id);
      return { stops: check(rights, connection), keyId: connection.keyId };
    });
    const act = async () => {
      await context.recheckAdmission?.();
      return withRights(context, (rights) => store(rights, rights.managed(id)));
    };
    if (!stops) return act();
    const run = async () => {
      accepted(await ask('connection-stop', { id }));
      try {
        return await act();
      } finally {
        await ask('connection-go', { id }).catch((cause) =>
          logRedactedErrorCause('channel_connection_not_released', cause)
        );
      }
    };
    return endsKey && keyId ? recordKeyEnd(context, keySelector(id, keyId), endsKey, run) : run();
  }

  /**
   * A-EVD-1: the Audit names who ended a key. Core and the extension share no transaction, so the
   * record of the unknown outcome comes first. It is the last word if no answer comes, or if Core
   * stops before the answer.
   */
  async function recordKeyEnd<T>(
    context: AdmittedOperationContext,
    selector: string,
    why: string,
    run: () => Promise<T>
  ): Promise<T> {
    const record = (outcome: 'unknown' | 'succeeded' | 'failed', summary: string) =>
      recordServerAuditEvent(dataRoot, {
        action: 'auth.program-key.revoke',
        resource: `program-key:${selector}`,
        actor: context.actorRef,
        ...(context.delegatedBy && { delegatedBy: context.delegatedBy }),
        authentication:
          context.authentication ?? auditAuthenticationFromActor(publicOperationActor(context)),
        outcome,
        summary: `Program key ${selector} ${summary}`,
      });
    const recordAnswer = (...answer: Parameters<typeof record>) =>
      record(...answer).catch((cause) =>
        logRedactedErrorCause('program_key_end_answer_not_recorded', cause)
      );
    await record('unknown', `is to end ${why}. OpenKit has no answer yet.`);
    let result: T;
    try {
      result = await run();
    } catch (error) {
      if (error instanceof OperationError && error.status < 500)
        await recordAnswer('failed', 'was not ended.');
      throw error;
    }
    await recordAnswer('succeeded', `ended ${why}.`);
    return result;
  }

  const channelsOn = ({ channels }: Records, connection: string) =>
    channels.flatMap((channel) =>
      isProgramChannel(channel) && channel.ends[0].connection === connection ? [channel.id] : []
    );

  const desktopOperations = createDesktopPairOperations({
    services: { admission, dataRoot, runtimeConfig } as CoreServices,
    ask,
    settled: () => (isSettled ? Promise.resolve() : inTurn(settled)),
    change,
    settle,
  });

  const operations: FamilyImplementations<
    typeof import('@openkit/app-api-schemas').CHANNEL_MANAGEMENT_OPERATIONS
  > = {
    ...desktopOperations,
    'channel.list': async (_input, context) => {
      if (!isSettled) await inTurn(settled);
      const { inventory, isUnfinished } = await read(context);
      // Between the Token and the record of a running change, a Channel looks unfinished.
      return isUnfinished ? (await inTurn(() => read(context))).inventory : inventory;
    },

    'channel.open': ({ connection, place, ...input }, context) =>
      change(context, async ({ userId }) => {
        const inside = distinct(input.inside);
        const { channel, code } = await withRights(context, async (rights) => {
          rights.requireRoute(connection, inside);
          return accepted(await ask('open', { owner: userId, connection, inside, place }));
        });
        return { channel: await channelView(context, channel), code };
      }),

    'channel.confirm': ({ id, answer }, context) =>
      change(context, async ({ userId }) => {
        await withRights(context, (rights) => {
          const [{ connection }, inside] = rights.ownChannel(id).ends;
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
            ({ code } = await withRights(context, async (rights) => {
              rights.requireRoute(connection, rights.ownChannel(id).ends[1]);
              return accepted(await ask('move', { ...owned, connection, place }));
            }));
            await settle(actor, [id]);
            break;
          }
          default: {
            const next =
              wanted.kind === 'inside' ? { ...wanted, inside: distinct(wanted.inside) } : wanted;
            await withRights(context, (rights) => {
              const [{ connection }, inside] = rights.ownChannel(id).ends;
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
      change(context, async () => {
        if (!PROGRAMS.some(({ id }) => id === program))
          throw invalid('This server does not offer this program.');
        const added = await withRights(context, (rights) =>
          ask('connection-add', { name, owner, program, ...rights.keyHolder(owner) })
        );
        return withKey(context, added.connection, added.key);
      }),

    'channel.connection-update': ({ id, change: wanted }, context) =>
      change(context, async (actor) => {
        let key: string | null = null;
        switch (wanted.kind) {
          case 'settings': {
            const { name, enabled } = wanted;
            await changeConnection(
              context,
              id,
              (_rights, connection) => connection.enabled !== enabled,
              async () => accepted(await ask('connection-settings', { id, name, enabled }))
            );
            break;
          }
          case 'account': {
            const channels = await changeConnection(
              context,
              id,
              () => true,
              async ({ records }) => {
                accepted(await ask('connection-account', { id }));
                return channelsOn(records, id);
              }
            );
            await settle(actor, channels);
            break;
          }
          case 'key':
            ({ key } = await changeConnection(
              context,
              id,
              (rights, { owner, program }) => {
                rights.keyHolder(owner);
                if (program !== 'own')
                  throw invalid('OpenKit runs this program itself, so it has no key.');
                return true;
              },
              async (rights, { owner }) =>
                accepted(await ask('connection-key', { id, ...rights.keyHolder(owner) })),
              'because a new key replaced it'
            ));
        }
        return withKey(context, id, key);
      }),

    'channel.connection-retry': ({ id }, context) =>
      change(context, async () => {
        await changeConnection(
          context,
          id,
          (_rights, { held }) => held !== null,
          async () => accepted(await ask('connection-retry', { id }))
        );
        return connectionView(context, id);
      }),

    'channel.connection-remove': ({ id }, context) =>
      change(context, async (actor) => {
        const channels = await changeConnection(
          context,
          id,
          () => true,
          async ({ records }) => {
            accepted(await ask('connection-remove', { id }));
            return channelsOn(records, id);
          },
          'with its connection'
        );
        await settle(actor, channels);
        return { id };
      }),
  };

  const allowed = (connection: Connection) => {
    const { owner, by } = connection;
    const users = owner.kind === 'user' ? [owner.id] : [by];
    const facts = { memberUserIds: users, extraUserIds: users };
    return withWorkerWorkspaceMembership(
      admission,
      owner.kind === 'workspace'
        ? { mode: 'workspace', workspaceId: owner.id, ...facts }
        : { mode: 'none', ...facts },
      () => hasOwner(connection)
    );
  };

  const keys: ExtensionKeys = {
    read: async (context) => {
      const { userId } = publicOperationActor(context);
      const listed = await ask('list', { user: userId });
      const records = await ask('configuration', null);
      return () =>
        withRightsTo(records, context, ({ accessTo }) =>
          listed.connections.flatMap(({ id, name, owner, keyId, lastRequestAt }) =>
            keyId && accessTo({ owner }) === 'manage'
              ? [{ id: keySelector(id, keyId), name, lastUsedAt: lastRequestAt }]
              : []
          )
        );
    },
    end: (selector, context) =>
      change(context, async () => {
        const [id = '', keyId = ''] = selector.split('.');
        await changeConnection(
          context,
          id,
          (_rights, connection) => {
            if (connection.program !== 'own') throw refusal('not-found');
            // A key that has ended already needs no stop, so the program with a later key goes on.
            return connection.keyId === keyId;
          },
          async () => accepted(await ask('connection-key-end', { id, keyId })),
          'by request'
        );
      }),
  };

  const reconcile = () => inTurn(() => settle(null, null));
  return {
    owner: 'Channels',
    operations,
    reconcile,
    allowed,
    keys,
    // Sign-in and work go on without Channels. Every later call tries again and tells the reason.
    recover: () =>
      reconcile().catch((error) => logRedactedErrorCause('channels_reconcile_failed', error)),
  };
}

function distinct(inside: Inside): Inside {
  return inside.kind === 'inbox' && inside.workspaces
    ? { ...inside, workspaces: [...new Set(inside.workspaces)] }
    : inside;
}
