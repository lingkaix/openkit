import { randomBytes } from 'node:crypto';
import type { OperationInput, OperationOutput } from '@openkit/app-api-schemas';
import {
  type AgentMessage,
  type DesktopDirection,
  type DesktopEnd,
  type DesktopPair,
  type DesktopProblem,
  isProgramChannel,
  type ManagementCalls,
  type PendingDesktopOffer,
} from '@openkit/channels';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { evaluateOpenKitAccessTokenUsability } from '../auth/access-token.js';
import type { OpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import { grantChannelToken, readChannelTokens } from '../auth/channel-token-storage.js';
import type { Actor } from '../auth/identity.js';
import {
  lookupActiveDisplayNamesOffMain,
  resolveWorkspaceAuthoritySnapshot,
} from '../auth/identity-port.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { workspaceAuthority } from '../operation-admission.js';
import { type AdmittedOperationContext, publicOperationActor } from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { readAdmittedServerPolicy } from '../policy/admitted-document.js';
import {
  authorizeWorkspace,
  currentMembershipId,
  isCanonicalUserActive,
} from '../policy/operation-authorizer.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  deleteChannelMessageSources,
  deleteChannelMessageSourcesForPair,
  hasChannelMessageSourcesForPair,
  readChannelMessageSources,
  stageChannelMessageSource,
} from './channel-message-sources.js';
import { channelBinding } from './channel-principal.js';
import type { CoreServices } from './core-module.js';

type Ask = <K extends keyof ManagementCalls>(
  op: K,
  input: ManagementCalls[K]['input']
) => Promise<ManagementCalls[K]['output']>;

type DesktopPairView = OperationOutput<'channel.pair-list'>['pairs'][number];
type DesktopOfferView = OperationOutput<'channel.pair-list'>['offers'][number];

const REFUSED_WORKSPACE = 'This Workspace does not allow Channels.';
const EXPIRED_OWNER =
  'Access for this pair has expired. Use Restore access to restore it without changing active pauses or the remaining send limit.';
const EXPIRED_OTHER =
  'Access for this pair has expired. The pair owner must use Restore access to restore it without changing active pauses or the remaining send limit.';
const ENDED_OWNER =
  'Access for this pair was ended. Use Restore access to restore it without changing active pauses or the remaining send limit.';
const ENDED_OTHER =
  'Access for this pair was ended. The pair owner must use Restore access to restore it without changing active pauses or the remaining send limit.';
const UNFINISHED_OWNER =
  'The last access change was not finished. Use Restore access to restore it without changing active pauses or the remaining send limit.';
const UNFINISHED_OTHER =
  'The last access change was not finished. The pair owner must use Restore access to restore it without changing active pauses or the remaining send limit.';
const LIMIT_REACHED =
  'The agents have used all the sends. Both members must confirm a new limit to continue.';

const invalid = (message: string) => new OperationError('invalid_request', message, 400);
const denied = (message: string = WORKSPACE_ACCESS_DENIED.message) =>
  new OperationError(WORKSPACE_ACCESS_DENIED.code, message, WORKSPACE_ACCESS_DENIED.status);
const notFound = (message = 'This Channel pair does not exist.') =>
  new OperationError('not_found', message, 404);
const changed = (message = 'This Channel pair changed meanwhile. Look at it and try again.') =>
  new OperationError('channel_changed', message, 409);

function mapDesktopProblem(problem: DesktopProblem): OperationError {
  switch (problem.refused) {
    case 'paused':
      return new OperationError(
        'channel_pair_paused',
        'A member has paused this pair. Each member who paused it must resume it before either end or the send limit can change.',
        409
      );
    case 'pending': {
      const { uncollected, unknown } = problem;
      return new OperationError(
        'channel_messages_pending',
        `Messages not collected: ${uncollected}. Deliveries with unknown outcomes: ${unknown}. Collect and acknowledge the messages, or close this pair and set it up again.`,
        409,
        { details: { uncollected, unknown } }
      );
    }
    case 'not-found':
      return notFound();
    case 'waiting':
      return invalid('Waiting for both members to confirm.');
    case 'limit':
      return new OperationError('channel_send_limit_reached', LIMIT_REACHED, 409);
    case 'conflict':
      return new OperationError(
        'idempotency_key_conflict',
        'This requestId was already used for a different message, target or binding.',
        409
      );
    case 'cursor':
      return invalid('This receipt cursor is not valid for this Channel binding.');
    case 'changed':
      return changed();
  }
}

function unwrapDesktop<T>(result: T | DesktopProblem): T {
  if (typeof result === 'object' && result !== null && 'refused' in result) {
    throw mapDesktopProblem(result);
  }
  return result;
}

function offerDisplayUserIds(offer: PendingDesktopOffer): readonly string[] {
  return [offer.first.user, offer.peerUser, ...(offer.second ? [offer.second.user] : [])];
}

function formatOfferView(
  offer: PendingDesktopOffer,
  names: ReadonlyMap<string, string | null>
): DesktopOfferView {
  return {
    id: offer.id,
    binding: offer.binding,
    owner: offer.owner,
    workspaceId: offer.workspace,
    first: {
      user: offer.first.user,
      displayName: names.get(offer.first.user) ?? null,
      grant: offer.first.grant,
    },
    peerUser: offer.peerUser,
    peerDisplayName: names.get(offer.peerUser) ?? null,
    second: offer.second
      ? {
          user: offer.second.user,
          displayName: names.get(offer.second.user) ?? null,
          grant: offer.second.grant,
        }
      : null,
    sendLimit: offer.sendLimit,
    replacesId: offer.replacesId,
    expiresAt: offer.expiresAt,
  };
}

async function projectOffer(
  dataRoot: string,
  offer: PendingDesktopOffer
): Promise<DesktopOfferView> {
  const names = await lookupActiveDisplayNamesOffMain(dataRoot, offerDisplayUserIds(offer));
  return formatOfferView(offer, names);
}

function desktopTokenAuthority(
  pair: DesktopPair,
  tokens: readonly OpenKitAccessTokenRecord[],
  now = new Date(),
  isOwner = false
): {
  readonly isUsable: boolean;
  readonly expiresAt: string | null;
  readonly problem: string | null;
} {
  const { id, ends } = channelBinding(pair);
  const matching = tokens.filter(
    (record) =>
      record.principalRef?.channel?.id === id &&
      record.principalRef?.channel?.ends === ends &&
      record.ownerUserId === pair.owner &&
      record.scope !== 'server-admin'
  );
  const usable = matching.filter(
    (record) =>
      record.status === 'active' && evaluateOpenKitAccessTokenUsability(record, now).usable
  );
  if (usable.length === 1) {
    return { isUsable: true, expiresAt: usable[0]!.expiresAt, problem: null };
  }
  const latest = matching[0];
  const isLast = latest !== undefined && latest === tokens[0];
  const state = latest && evaluateOpenKitAccessTokenUsability(latest, now);
  if (isLast && state?.usable === false && state.reason === 'expired') {
    return {
      isUsable: false,
      expiresAt: latest.expiresAt,
      problem: isOwner ? EXPIRED_OWNER : EXPIRED_OTHER,
    };
  }
  return {
    isUsable: false,
    expiresAt: null,
    problem: isLast
      ? isOwner
        ? ENDED_OWNER
        : ENDED_OTHER
      : isOwner
        ? UNFINISHED_OWNER
        : UNFINISHED_OTHER,
  };
}

type EndCheck =
  | { readonly ok: true; readonly token: OpenKitAccessTokenRecord; readonly actor: Actor }
  | { readonly ok: false; readonly definitive: boolean; readonly message: string };

interface DesktopPairDeps {
  readonly services: CoreServices;
  readonly ask: Ask;
  readonly settled: () => Promise<void>;
  readonly change: <T>(
    context: AdmittedOperationContext,
    work: (actor: Actor) => Promise<T>
  ) => Promise<T>;
  readonly settle: (
    actor: Actor | null,
    channels: string[] | null,
    live?: ReturnType<typeof channelBinding>[]
  ) => Promise<void>;
}

/**
 * Signed-in management and `/mcp` text exchange for confirmed two-agent desktop Channel pairs.
 */
export function createDesktopPairOperations({
  services: { admission, dataRoot, runtimeConfig },
  ask,
  settled,
  change,
  settle,
}: DesktopPairDeps) {
  const sendLocks = new Map<string, Promise<unknown>>();
  // Keep the confirmed binding stable from the pending-message check through Token and file publication.
  const pairQueues = new Map<string, Promise<unknown>>();
  function changePair<T>(
    id: string,
    context: AdmittedOperationContext,
    work: (actor: Actor) => Promise<T>
  ) {
    return serialize(pairQueues, id, () => change(context, work));
  }

  function serialize<T>(map: Map<string, Promise<unknown>>, key: string, work: () => Promise<T>) {
    const prev = map.get(key) ?? Promise.resolve();
    const next = prev.then(work, work);
    const tail = next.then(
      () => {
        if (map.get(key) === tail) map.delete(key);
      },
      () => {
        if (map.get(key) === tail) map.delete(key);
      }
    );
    map.set(key, tail);
    return next;
  }

  /** Evaluates one desktop end inside a freshly loaded Workspace membership + token snapshot. */
  function evaluateDesktopEnd(end: DesktopEnd, mode: 'read' | 'write', now: Date): EndCheck {
    if (!isCanonicalUserActive(admission, end.user)) {
      return {
        ok: false,
        definitive: true,
        message: 'A member of this Channel pair is no longer active.',
      };
    }
    if (currentMembershipId(admission, end.workspace, end.user) !== end.membership) {
      return {
        ok: false,
        definitive: true,
        message:
          'A member of this Channel pair no longer holds their confirmed Workspace membership.',
      };
    }
    const token = resolveWorkspaceAuthoritySnapshot(admission.dataRoot)?.tokensById[end.grant];
    if (
      !token ||
      token.ownerUserId !== end.user ||
      token.principalRef !== null ||
      token.runSubject !== null ||
      token.scope === 'server-admin'
    ) {
      return {
        ok: false,
        definitive: true,
        message: 'A bound desktop agent grant for this Channel pair is not valid.',
      };
    }
    if (!evaluateOpenKitAccessTokenUsability(token, now).usable) {
      return {
        ok: false,
        definitive: true,
        message: 'A bound desktop agent grant for this Channel pair has ended.',
      };
    }
    if (token.scope !== 'user' && !token.workspaceIds.includes(end.workspace)) {
      return {
        ok: false,
        definitive: true,
        message: 'A bound desktop agent grant does not cover this Workspace.',
      };
    }
    if (runtimeConfig.refusesChannels(end.workspace)) {
      return { ok: false, definitive: false, message: REFUSED_WORKSPACE };
    }
    const tokenActor: Actor = {
      kind: 'token',
      userId: end.user,
      tokenId: token.tokenId,
      tokenScope: token.scope,
      tokenWorkspaceIds: token.workspaceIds,
    };
    const permitted =
      authorizeWorkspace(admission, tokenActor, end.workspace, {
        policyOperation: mode === 'write' ? 'workspace.write' : 'workspace.read',
        mutating: mode === 'write',
      }) !== null;
    if (!permitted) {
      return {
        ok: false,
        definitive: false,
        message: 'Current Policy does not allow this desktop agent to access the Workspace.',
      };
    }
    return { ok: true, token, actor: tokenActor };
  }

  function requirePairMembership(actor: Actor, workspaceId: string) {
    if (!isCanonicalUserActive(admission, actor.userId)) throw denied();
    const membership = currentMembershipId(admission, workspaceId, actor.userId);
    if (!membership) throw denied();
    if (
      authorizeWorkspace(admission, actor, workspaceId, {
        policyOperation: 'workspace.read',
        mutating: false,
      }) === null
    )
      throw denied();
    return membership;
  }

  /** Loads fresh membership + grant facts for a Workspace and verifies one candidate end. */
  async function verifyCandidateEnd(
    actor: Actor,
    input: OperationInput<'channel.pair-propose'> | OperationInput<'channel.pair-accept'>
  ): Promise<{ end: DesktopEnd; peerMembership: string | null }> {
    const { workspaceId, grantId } = input;
    const peerUserId = 'peerUserId' in input ? input.peerUserId : undefined;
    const memberUserIds = peerUserId ? [actor.userId, peerUserId] : [actor.userId];
    return withWorkerWorkspaceMembership(
      admission,
      {
        ...workspaceAuthority(admission, actor),
        mode: 'workspace',
        workspaceId,
        memberUserIds,
        extraUserIds: memberUserIds,
        extraTokenIds: [grantId],
      },
      () => {
        const membership = requirePairMembership(actor, workspaceId);
        if ('ownerUserId' in input) {
          if (input.ownerUserId === actor.userId)
            throw invalid('The other Workspace member must accept the pair.');
          if (grantId === input.ownerGrantId)
            throw invalid('Each member must choose their own distinct desktop agent grant.');
        }
        if (runtimeConfig.refusesChannels(workspaceId)) throw invalid(REFUSED_WORKSPACE);
        if (peerUserId !== undefined) {
          if (peerUserId === actor.userId)
            throw invalid('A desktop Channel pair requires two different Workspace members.');
          if (
            !isCanonicalUserActive(admission, peerUserId) ||
            !currentMembershipId(admission, workspaceId, peerUserId)
          ) {
            throw invalid('The other person is not an active member of this Workspace.');
          }
        }
        const candidate: DesktopEnd = {
          kind: 'desktop',
          workspace: workspaceId,
          user: actor.userId,
          membership,
          grant: grantId,
        };
        const check = evaluateDesktopEnd(candidate, 'read', new Date());
        if (!check.ok) throw invalid(check.message);
        return {
          end: candidate,
          peerMembership: peerUserId
            ? (currentMembershipId(admission, workspaceId, peerUserId) ?? null)
            : null,
        };
      }
    );
  }

  /** Checks both ends, Policy, Workspace refusal, integration Token and active DB generation. */
  async function checkPairLiveAuthority(
    pair: DesktopPair,
    actor: Actor,
    senderIndex: 0 | 1 | null,
    access: 'read' | 'write',
    signal?: AbortSignal
  ): Promise<
    | { readonly ok: true; readonly generation: number }
    | {
        readonly ok: false;
        readonly definitive: boolean;
        readonly status: 403 | 409;
        readonly message: string;
      }
  > {
    const workspaceId = pair.ends[0].workspace;
    if (runtimeConfig.refusesChannels(workspaceId)) {
      return { ok: false, definitive: false, status: 403, message: REFUSED_WORKSPACE };
    }
    const [end0, end1] = pair.ends;
    const target = await workspaceTarget(dataRoot, workspaceId, { access, signal });
    const tokens = await readChannelTokens(dataRoot, { owner: pair.owner, channel: pair.id });
    const now = new Date();
    const tokenAuth = desktopTokenAuthority(pair, tokens, now, false);
    if (!tokenAuth.isUsable) {
      return {
        ok: false,
        definitive: false,
        status: 403,
        message: tokenAuth.problem ?? ENDED_OTHER,
      };
    }

    const memberUserIds = [end0.user, end1.user];
    const extraTokenIds = [end0.grant, end1.grant];
    const endResult = await withWorkerWorkspaceMembership(
      admission,
      {
        ...workspaceAuthority(admission, actor),
        mode: 'workspace',
        workspaceId,
        memberUserIds,
        extraUserIds: memberUserIds,
        extraTokenIds,
      },
      () => {
        const check0 = evaluateDesktopEnd(end0, senderIndex === 0 ? 'write' : 'read', now);
        if (!check0.ok) return check0;
        const check1 = evaluateDesktopEnd(end1, senderIndex === 1 ? 'write' : 'read', now);
        if (!check1.ok) return check1;
        return { ok: true as const };
      }
    );
    if (!endResult.ok) {
      return {
        ok: false,
        definitive: endResult.definitive,
        status: 403,
        message: endResult.message,
      };
    }

    signal?.throwIfAborted();
    return { ok: true, generation: target.generation };
  }

  async function memberEnd(pair: DesktopPair, actor: Actor) {
    const end = pair.ends.find((e) => e.user === actor.userId);
    if (!end) return null;
    return withWorkerWorkspaceMembership(
      admission,
      {
        ...workspaceAuthority(admission, actor),
        mode: 'workspace',
        workspaceId: end.workspace,
        memberUserIds: [end.user],
      },
      () => {
        if (currentMembershipId(admission, end.workspace, end.user) !== end.membership) return null;
        return end === pair.ends[0] ? ('first' as const) : ('second' as const);
      }
    );
  }

  async function currentOffers(actor: Actor) {
    const offers = await ask('pair-offer-list', { user: actor.userId });
    const current: PendingDesktopOffer[] = [];
    for (const offer of offers) {
      const valid = await withWorkerWorkspaceMembership(
        admission,
        {
          ...workspaceAuthority(admission, actor),
          mode: 'workspace',
          workspaceId: offer.workspace,
          memberUserIds: [offer.owner, offer.peerUser],
          extraUserIds: [offer.owner, offer.peerUser],
        },
        () =>
          currentMembershipId(admission, offer.workspace, offer.owner) === offer.first.membership &&
          currentMembershipId(admission, offer.workspace, offer.peerUser) === offer.peerMembership
      );
      if (valid) current.push(offer);
    }
    return current;
  }

  async function preparePairProjection(pair: DesktopPair, actor: Actor) {
    const [end0, end1] = pair.ends;
    const workspaceId = end0.workspace;
    const [tokens, usageRaw] = await Promise.all([
      readChannelTokens(dataRoot, { owner: pair.owner, channel: pair.id }),
      ask('pair-usage', { id: pair.id, binding: pair.binding }),
    ]);
    const usage = unwrapDesktop(usageRaw);
    const now = new Date();
    const tokenAuth = desktopTokenAuthority(pair, tokens, now, pair.owner === actor.userId);
    const { endProblem, visibleUserIds } = await withWorkerWorkspaceMembership(
      admission,
      {
        ...workspaceAuthority(admission, actor),
        mode: 'workspace',
        workspaceId,
        memberUserIds: [end0.user, end1.user],
        extraUserIds: [end0.user, end1.user],
        extraTokenIds: [end0.grant, end1.grant],
      },
      () => {
        const visible = new Set<string>();
        for (const end of [end0, end1]) {
          if (
            end.user === actor.userId ||
            (isCanonicalUserActive(admission, end.user) &&
              currentMembershipId(admission, workspaceId, end.user) !== null)
          ) {
            visible.add(end.user);
          }
        }
        if (runtimeConfig.refusesChannels(workspaceId)) {
          return { endProblem: REFUSED_WORKSPACE, visibleUserIds: visible };
        }
        const c0 = evaluateDesktopEnd(end0, 'read', now);
        if (!c0.ok) return { endProblem: c0.message, visibleUserIds: visible };
        const c1 = evaluateDesktopEnd(end1, 'read', now);
        if (!c1.ok) return { endProblem: c1.message, visibleUserIds: visible };
        return { endProblem: null, visibleUserIds: visible };
      }
    );
    return { pair, actor, workspaceId, usage, tokenAuth, endProblem, visibleUserIds };
  }

  function formatPairView(
    prepared: Awaited<ReturnType<typeof preparePairProjection>>,
    names: ReadonlyMap<string, string | null>
  ): DesktopPairView {
    const { pair, actor, workspaceId, usage, tokenAuth, endProblem, visibleUserIds } = prepared;
    const [end0, end1] = pair.ends;
    const problem = tokenAuth.problem ?? endProblem;
    const mine = pair.owner === actor.userId ? 'first' : 'second';
    const pausedBy: DesktopPairView['pausedBy'] =
      pair.pausedBy === 'neither' || pair.pausedBy === 'both'
        ? pair.pausedBy
        : pair.pausedBy === mine
          ? 'you'
          : 'peer';
    const state = pausedBy === 'neither' && tokenAuth.isUsable ? 'open' : 'paused';
    return {
      id: pair.id,
      binding: pair.binding,
      owner: pair.owner,
      workspaceId,
      ends: [
        {
          user: end0.user,
          displayName: visibleUserIds.has(end0.user) ? (names.get(end0.user) ?? null) : null,
          grant: end0.grant,
        },
        {
          user: end1.user,
          displayName: visibleUserIds.has(end1.user) ? (names.get(end1.user) ?? null) : null,
          grant: end1.grant,
        },
      ],
      state,
      pausedBy,
      sendLimit: pair.sendLimit,
      used: usage.used,
      remaining: Math.max(0, pair.sendLimit - usage.used),
      uncertain: usage.uncertain,
      since: pair.since,
      expiresAt: tokenAuth.expiresAt,
      problem,
    };
  }

  async function projectPair(pair: DesktopPair, actor: Actor): Promise<DesktopPairView> {
    const prepared = await preparePairProjection(pair, actor);
    const names = await lookupActiveDisplayNamesOffMain(dataRoot, prepared.visibleUserIds);
    return formatPairView(prepared, names);
  }

  async function findUserPairs(userId: string): Promise<DesktopPair[]> {
    const records = await ask('configuration', null);
    return records.channels.filter(
      (c): c is DesktopPair =>
        !isProgramChannel(c) && (c.ends[0].user === userId || c.ends[1].user === userId)
    );
  }

  async function findDesktopPairById(id: string): Promise<DesktopPair | null> {
    const records = await ask('configuration', null);
    return (
      records.channels.find((c): c is DesktopPair => !isProgramChannel(c) && c.id === id) ?? null
    );
  }

  function findBoundEnd(
    pair: DesktopPair,
    actor: Actor
  ): { readonly index: 0 | 1; readonly end: DesktopEnd; readonly otherEnd: DesktopEnd } | null {
    if (actor.kind !== 'token' || !actor.tokenId) return null;
    if (pair.ends[0].user === actor.userId && pair.ends[0].grant === actor.tokenId) {
      return { index: 0, end: pair.ends[0], otherEnd: pair.ends[1] };
    }
    if (pair.ends[1].user === actor.userId && pair.ends[1].grant === actor.tokenId) {
      return { index: 1, end: pair.ends[1], otherEnd: pair.ends[0] };
    }
    return null;
  }

  async function removeSettledText(pair: DesktopPair, ids: string[]) {
    try {
      await deleteChannelMessageSources(dataRoot, {
        workspaceId: pair.ends[0].workspace,
        channelId: pair.id,
        bindingId: pair.binding,
        sourceIds: ids,
      });
    } catch (cause) {
      throw new OperationError(
        'channel_text_removal_unknown',
        'The delivery outcome was recorded. It is not known whether all remaining message text was removed.',
        503,
        { cause }
      );
    }
  }

  async function refuseMessages(
    pair: DesktopPair,
    sender: DesktopDirection,
    ids: string[],
    page?: string
  ): Promise<void> {
    await workspaceTarget(dataRoot, pair.ends[0].workspace, { access: 'write' });
    // A missing reply cannot authorize deleting the only copy of an unsettled message.
    unwrapDesktop(
      await ask('message-refuse', {
        id: pair.id,
        binding: pair.binding,
        sender,
        messages: ids,
        page,
      })
    );
    await removeSettledText(pair, ids);
  }

  async function refusePendingWaiting(
    pair: DesktopPair,
    sender: DesktopDirection,
    signal?: AbortSignal
  ) {
    for (;;) {
      signal?.throwIfAborted();
      const { messages } = unwrapDesktop(
        await ask('message-peek', { id: pair.id, binding: pair.binding, sender, limit: 20 })
      );
      if (!messages.length) return;
      await refuseMessages(
        pair,
        sender,
        messages.map((m) => m.message)
      );
    }
  }

  return {
    'channel.pair-list': async (
      _input: OperationInput<'channel.pair-list'>,
      context: AdmittedOperationContext
    ): Promise<OperationOutput<'channel.pair-list'>> => {
      await settled();
      const actor = publicOperationActor(context);
      const [pairs, offers] = await Promise.all([
        findUserPairs(actor.userId),
        currentOffers(actor),
      ]);
      const preparedPairs = (
        await Promise.all(
          pairs.map(async (pair) =>
            (await memberEnd(pair, actor)) ? preparePairProjection(pair, actor) : null
          )
        )
      ).filter((entry): entry is NonNullable<typeof entry> => entry !== null);
      const names = await lookupActiveDisplayNamesOffMain(dataRoot, [
        ...preparedPairs.flatMap((entry) => [...entry.visibleUserIds]),
        ...offers.flatMap((offer) => offerDisplayUserIds(offer)),
      ]);
      const projectedPairs = preparedPairs.map((entry) => formatPairView(entry, names));
      const projectedOffers = offers.map((offer) => formatOfferView(offer, names));
      await context.recheckAdmission?.();
      return {
        pairs: projectedPairs,
        offers: projectedOffers,
      };
    },

    'channel.pair-propose': (
      input: OperationInput<'channel.pair-propose'>,
      context: AdmittedOperationContext
    ): Promise<OperationOutput<'channel.pair-propose'>> =>
      change(context, async (actor) => {
        const { end: first, peerMembership } = await verifyCandidateEnd(actor, input);
        if (!peerMembership) throw denied();
        const offer = unwrapDesktop(
          await ask('pair-offer-propose', {
            peerMembership,
            replacesBinding: input.replacesBinding,
            owner: actor.userId,
            workspace: input.workspaceId,
            first,
            peerUser: input.peerUserId,
            sendLimit: input.sendLimit,
            replacesId: input.replacesId,
          })
        );
        return { offer: await projectOffer(dataRoot, offer) };
      }),

    'channel.pair-accept': (
      input: OperationInput<'channel.pair-accept'>,
      context: AdmittedOperationContext
    ): Promise<OperationOutput<'channel.pair-accept'>> =>
      change(context, async (actor) => {
        const { end: second } = await verifyCandidateEnd(actor, input);
        if (
          !(await currentOffers(actor)).some(
            (o) => o.id === input.id && o.binding === input.binding
          )
        )
          throw notFound();
        const offer = unwrapDesktop(
          await ask('pair-offer-accept', {
            id: input.id,
            binding: input.binding,
            workspace: input.workspaceId,
            owner: input.ownerUserId,
            ownerGrant: input.ownerGrantId,
            second,
            sendLimit: input.sendLimit,
          })
        );
        return { offer: await projectOffer(dataRoot, offer) };
      }),

    'channel.pair-confirm': (
      input: OperationInput<'channel.pair-confirm'>,
      context: AdmittedOperationContext
    ): Promise<OperationOutput<'channel.pair-confirm'>> =>
      changePair(input.id, context, async (actor) => {
        const memberUserIds = [actor.userId, input.peerUserId];
        const extraTokenIds = [input.grantId, input.peerGrantId];
        const { firstMembership, peerMembership } = await withWorkerWorkspaceMembership(
          admission,
          {
            ...workspaceAuthority(admission, actor),
            mode: 'workspace',
            workspaceId: input.workspaceId,
            memberUserIds,
            extraUserIds: memberUserIds,
            extraTokenIds,
          },
          () => {
            const mA = requirePairMembership(actor, input.workspaceId);
            if (runtimeConfig.refusesChannels(input.workspaceId)) throw invalid(REFUSED_WORKSPACE);
            const mB = currentMembershipId(admission, input.workspaceId, input.peerUserId);
            if (!mB) throw denied();
            const first: DesktopEnd = {
              kind: 'desktop',
              workspace: input.workspaceId,
              user: actor.userId,
              membership: mA,
              grant: input.grantId,
            };
            const second: DesktopEnd = {
              kind: 'desktop',
              workspace: input.workspaceId,
              user: input.peerUserId,
              membership: mB,
              grant: input.peerGrantId,
            };
            const checkA = evaluateDesktopEnd(first, 'read', new Date());
            if (!checkA.ok) throw invalid(checkA.message);
            const checkB = evaluateDesktopEnd(second, 'read', new Date());
            if (!checkB.ok) throw invalid(checkB.message);
            return { firstMembership: mA, peerMembership: mB };
          }
        );

        const prepared = unwrapDesktop(
          await ask('pair-offer-prepare-confirm', {
            id: input.id,
            binding: input.binding,
            owner: actor.userId,
            workspace: input.workspaceId,
            firstGrant: input.grantId,
            firstMembership,
            peerUser: input.peerUserId,
            peerGrant: input.peerGrantId,
            peerMembership,
            sendLimit: input.sendLimit,
          })
        );

        await context.recheckAdmission?.();
        const token = await grantChannelToken(dataRoot, {
          actor,
          operation: prepared.current ? 'channel.update' : 'channel.confirm',
          channel: channelBinding(prepared.next),
          scope: 'workspace-readonly',
          workspaceIds: [input.workspaceId],
          serverPolicy: readAdmittedServerPolicy(admission),
        });
        if (!token) throw denied();

        try {
          unwrapDesktop(await ask('pair-change', prepared));
        } catch (error) {
          await settle(
            actor,
            [prepared.next.id],
            prepared.current ? [channelBinding(prepared.current)] : []
          ).catch((cause) => logRedactedErrorCause('channel_token_not_ended', cause));
          throw error;
        }

        return { pair: await projectPair(prepared.next, actor) };
      }),

    'channel.pair-update': (
      input: OperationInput<'channel.pair-update'>,
      context: AdmittedOperationContext
    ): Promise<OperationOutput<'channel.pair-update'>> =>
      changePair(input.id, context, async (actor) => {
        const current = await findDesktopPairById(input.id);
        if (!current || current.binding !== input.binding) throw notFound();
        const mine = await memberEnd(current, actor);
        if (!mine) throw notFound();
        if (input.change.kind !== 'restore-authority') {
          const other = mine === 'first' ? 'second' : 'first';
          const pause = input.change.kind === 'pause';
          const heldByOther = current.pausedBy === other || current.pausedBy === 'both';
          const pausedBy = pause ? (heldByOther ? 'both' : mine) : heldByOther ? other : 'neither';
          if (pausedBy !== current.pausedBy) {
            const next: DesktopPair = { ...current, pausedBy };
            unwrapDesktop(await ask('pair-change', { current, next }));
            return { pair: await projectPair(next, actor) };
          }
          return { pair: await projectPair(current, actor) };
        }
        if (current.owner !== actor.userId) throw denied();
        const workspaceId = current.ends[0].workspace;
        if (runtimeConfig.refusesChannels(workspaceId)) throw invalid(REFUSED_WORKSPACE);
        await withWorkerWorkspaceMembership(
          admission,
          {
            ...workspaceAuthority(admission, actor),
            mode: 'workspace',
            workspaceId,
            memberUserIds: [current.ends[0].user, current.ends[1].user],
            extraUserIds: [current.ends[0].user, current.ends[1].user],
            extraTokenIds: [current.ends[0].grant, current.ends[1].grant],
          },
          () => {
            const c0 = evaluateDesktopEnd(current.ends[0], 'read', new Date());
            if (!c0.ok) throw invalid(c0.message);
            const c1 = evaluateDesktopEnd(current.ends[1], 'read', new Date());
            if (!c1.ok) throw invalid(c1.message);
          }
        );

        const existingTokens = await readChannelTokens(dataRoot, {
          owner: current.owner,
          channel: current.id,
        });
        const keepsToken = desktopTokenAuthority(current, existingTokens).isUsable;
        if (!keepsToken) {
          const token = await grantChannelToken(dataRoot, {
            actor,
            operation: 'channel.update',
            channel: channelBinding(current),
            scope: 'workspace-readonly',
            workspaceIds: [workspaceId],
            serverPolicy: readAdmittedServerPolicy(admission),
          });
          if (!token) throw denied();
        }
        return { pair: await projectPair(current, actor) };
      }),

    'channel.pair-close': (
      input: OperationInput<'channel.pair-close'>,
      context: AdmittedOperationContext
    ): Promise<OperationOutput<'channel.pair-close'>> =>
      changePair(input.id, context, async (actor) => {
        if (input.offerBinding !== undefined) {
          if (
            !(await currentOffers(actor)).some(
              (o) => o.id === input.id && o.binding === input.offerBinding
            )
          )
            throw notFound();
          unwrapDesktop(
            await ask('pair-offer-cancel', {
              id: input.id,
              user: actor.userId,
              offerBinding: input.offerBinding,
            })
          );
          return { id: input.id };
        }
        const current = await findDesktopPairById(input.id);
        if (current && current.binding === input.binding) {
          if (!(await memberEnd(current, actor))) throw notFound();
          const source = { workspaceId: current.ends[0].workspace, channelId: current.id };
          const retained = await hasChannelMessageSourcesForPair(dataRoot, source, context.signal);
          if (retained) {
            try {
              await workspaceTarget(dataRoot, source.workspaceId, {
                access: 'write',
                signal: context.signal,
              });
            } catch (error) {
              if (error instanceof OperationError && error.code === 'workspace_frozen')
                throw new OperationError(
                  'channel_text_archived',
                  'This Workspace is archived and still holds message text. Open the Workspace again, then close the pair.',
                  409,
                  { cause: error }
                );
              throw error;
            }
          }
          unwrapDesktop(await ask('pair-change', { current, next: null }));
          await settle(actor, [current.id]);
          if (retained) {
            try {
              await deleteChannelMessageSourcesForPair(dataRoot, source, context.signal);
            } catch (cause) {
              throw new OperationError(
                'channel_text_removal_unknown',
                'It is not known whether all remaining message text was removed.',
                503,
                { cause }
              );
            }
          }
          return { id: input.id };
        }
        throw notFound();
      }),

    'channel.send': async (
      input: OperationInput<'channel.send'>,
      context: AdmittedOperationContext
    ): Promise<OperationOutput<'channel.send'>> => {
      await settled();
      const actor = publicOperationActor(context);
      const initial = await findDesktopPairById(input.channelId);
      const bound = initial && findBoundEnd(initial, actor);
      if (!initial || !bound) {
        throw notFound('This Channel pair does not exist, or this agent is not bound to it.');
      }
      if (initial.binding !== input.binding)
        throw changed('Look up your current pairs with channel_receive and list: true.');
      if (initial.pausedBy !== 'neither') {
        throw new OperationError('channel_paused', 'This Channel pair is paused.', 409);
      }

      const direction: DesktopDirection = bound.index === 0 ? 'first' : 'second';
      const sourceId = `sha256:${sha256CanonicalJson({ grant: bound.end.grant, requestId: input.requestId })}`;
      const contentDigest = `sha256:${sha256Hex(input.text)}`;

      return serialize(sendLocks, sourceId, () =>
        serialize(pairQueues, initial.id, async () => {
          const pair = await findDesktopPairById(input.channelId);
          const liveBound = pair && findBoundEnd(pair, actor);
          if (!pair || !liveBound || pair.binding !== initial.binding) throw changed();
          if (pair.pausedBy !== 'neither') {
            throw new OperationError('channel_paused', 'This Channel pair is paused.', 409);
          }

          await context.recheckAdmission?.();
          const auth = await checkPairLiveAuthority(
            pair,
            actor,
            liveBound.index,
            'write',
            context.signal
          );
          if (!auth.ok)
            throw new OperationError(WORKSPACE_ACCESS_DENIED.code, auth.message, auth.status);

          const messageInput = {
            message: sourceId,
            channel: pair.id,
            binding: pair.binding,
            generation: auth.generation,
            sender: direction,
            digest: contentDigest,
          };

          const existing = await ask('message-check', messageInput);
          if (existing !== null) {
            const receipt = unwrapDesktop(existing);
            return {
              messageId: receipt.message,
              channelId: pair.id,
              binding: pair.binding,
              state: receipt.state,
              used: receipt.used,
              sendLimit: pair.sendLimit,
              remaining: Math.max(0, pair.sendLimit - receipt.used),
            };
          }

          const workspaceId = pair.ends[0].workspace;
          await stageChannelMessageSource(
            dataRoot,
            {
              workspaceId,
              sourceId,
              channelId: pair.id,
              bindingId: pair.binding,
              generation: auth.generation,
              contentDigest,
              bodyText: input.text,
            },
            context.signal
          );

          const cleanupStaged = async () => {
            await deleteChannelMessageSources(
              dataRoot,
              { workspaceId, channelId: pair.id, bindingId: pair.binding, sourceIds: [sourceId] },
              context.signal
            ).catch((cause) => logRedactedErrorCause('channel_source_delete_failed', cause));
          };

          let attempted = false;
          try {
            await context.recheckAdmission?.();
            const preAcceptAuth = await checkPairLiveAuthority(
              pair,
              actor,
              liveBound.index,
              'write',
              context.signal
            );
            if (!preAcceptAuth.ok) {
              throw new OperationError(
                WORKSPACE_ACCESS_DENIED.code,
                preAcceptAuth.message,
                preAcceptAuth.status
              );
            }
            if (preAcceptAuth.generation !== auth.generation) throw changed();

            attempted = true;
            const acceptedRaw = await ask('message-accept', messageInput);
            if ('refused' in acceptedRaw) {
              await cleanupStaged();
              throw mapDesktopProblem(acceptedRaw);
            }
            return {
              messageId: acceptedRaw.message,
              channelId: pair.id,
              binding: pair.binding,
              state: acceptedRaw.state,
              used: acceptedRaw.used,
              sendLimit: pair.sendLimit,
              remaining: Math.max(0, pair.sendLimit - acceptedRaw.used),
            };
          } catch (error) {
            // A lost worker reply does not prove that the acceptance failed.
            if (!attempted) await cleanupStaged();
            throw error;
          }
        })
      );
    },

    'channel.receive': async (
      input: OperationInput<'channel.receive'>,
      context: AdmittedOperationContext
    ): Promise<OperationOutput<'channel.receive'>> => {
      await settled();
      const actor = publicOperationActor(context);
      if (input.list) {
        const pairs = [];
        for (const pair of await findUserPairs(actor.userId)) {
          const bound = findBoundEnd(pair, actor);
          if (!bound) continue;
          const usage = await ask('pair-usage', { id: pair.id, binding: pair.binding });
          if ('refused' in usage) continue;
          await context.recheckAdmission?.();
          let auth: Awaited<ReturnType<typeof checkPairLiveAuthority>>;
          try {
            auth = await checkPairLiveAuthority(pair, actor, null, 'read', context.signal);
          } catch (error) {
            if (error instanceof OperationError && (error.status === 403 || error.status === 404))
              continue;
            throw error;
          }
          if (!auth.ok) continue;
          pairs.push({
            channelId: pair.id,
            binding: pair.binding,
            workspaceId: bound.end.workspace,
            peerUserId: bound.otherEnd.user,
            remaining: Math.max(0, pair.sendLimit - usage.used),
            state: pair.pausedBy === 'neither' ? ('open' as const) : ('paused' as const),
          });
        }
        return { pairs };
      }
      const channelId = input.channelId;
      if (!channelId || !input.binding) throw invalid('Supply the Channel pair and binding.');
      const initial = await findDesktopPairById(channelId);
      const bound = initial && findBoundEnd(initial, actor);
      if (!initial || !bound) {
        throw notFound('This Channel pair does not exist, or this agent is not bound to it.');
      }
      if (initial.binding !== input.binding)
        throw changed('Look up your current pairs with channel_receive and list: true.');
      if (initial.pausedBy !== 'neither') {
        throw new OperationError('channel_paused', 'This Channel pair is paused.', 409);
      }

      return serialize(pairQueues, initial.id, async () => {
        const pair = await findDesktopPairById(channelId);
        const liveBound = pair && findBoundEnd(pair, actor);
        if (!pair || !liveBound || pair.binding !== initial.binding) throw changed();
        if (pair.pausedBy !== 'neither') {
          throw new OperationError('channel_paused', 'This Channel pair is paused.', 409);
        }

        const senderIndex: 0 | 1 = liveBound.index === 0 ? 1 : 0;
        const senderDirection: DesktopDirection = senderIndex === 0 ? 'first' : 'second';
        const workspaceId = pair.ends[0].workspace;

        await context.recheckAdmission?.();
        const auth = await checkPairLiveAuthority(pair, actor, senderIndex, 'read', context.signal);
        if (!auth.ok) {
          if (auth.definitive) await refusePendingWaiting(pair, senderDirection, context.signal);
          throw new OperationError(WORKSPACE_ACCESS_DENIED.code, auth.message, auth.status);
        }

        let acknowledged: string[] = [];
        if (input.ackCursor !== undefined) {
          const ackPage = `sha256:${sha256CanonicalJson({
            channel: pair.id,
            binding: pair.binding,
            recipient: liveBound.end.user,
            cursor: input.ackCursor,
          })}`;
          // A known freeze must not make the receipt terminal while the only copy remains.
          const writable = await workspaceTarget(dataRoot, workspaceId, {
            access: 'write',
            signal: context.signal,
          });
          if (writable.generation !== auth.generation) throw changed();
          const acked = unwrapDesktop(
            await ask('message-received', {
              id: pair.id,
              binding: pair.binding,
              sender: senderDirection,
              page: ackPage,
            })
          );
          acknowledged = acked.messages;
          await removeSettledText(pair, acknowledged);
        }

        const wantedLimit = input.limit ?? 10;
        let uncertain = 0;
        let candidates: AgentMessage[] = [];

        if (wantedLimit > 0) {
          for (;;) {
            context.signal?.throwIfAborted();
            const peeked = unwrapDesktop(
              await ask('message-peek', {
                id: pair.id,
                binding: pair.binding,
                sender: senderDirection,
                limit: wantedLimit,
              })
            );
            uncertain = peeked.uncertain;
            const staleGen = peeked.messages.filter((m) => m.generation !== auth.generation);
            if (staleGen.length > 0) {
              const staleIds = staleGen.map((m) => m.message);
              await refuseMessages(pair, senderDirection, staleIds);
              const valid = peeked.messages.filter((m) => m.generation === auth.generation);
              if (valid.length > 0) {
                candidates = valid;
                break;
              }
              continue;
            }
            candidates = peeked.messages;
            break;
          }
        } else {
          const usage = unwrapDesktop(
            await ask('pair-usage', { id: pair.id, binding: pair.binding })
          );
          uncertain = usage.uncertain;
        }

        if (candidates.length === 0) {
          const usage = unwrapDesktop(
            await ask('pair-usage', { id: pair.id, binding: pair.binding })
          );
          return {
            channelId: pair.id,
            binding: pair.binding,
            acknowledged,
            cursor: null,
            messages: [],
            uncertain,
            remaining: Math.max(0, pair.sendLimit - usage.used),
            sendLimit: pair.sendLimit,
          };
        }

        const loaded = await readChannelMessageSources(
          dataRoot,
          {
            workspaceId,
            channelId: pair.id,
            bindingId: pair.binding,
            generation: auth.generation,
            items: candidates.map((m) => ({ sourceId: m.message, contentDigest: m.digest })),
          },
          context.signal
        );
        if (loaded.missingOrInvalid.length > 0) {
          throw new OperationError(
            'recovery_required',
            'Pending Channel message text is missing or invalid.',
            503
          );
        }

        await context.recheckAdmission?.();
        const preClaimAuth = await checkPairLiveAuthority(
          pair,
          actor,
          senderIndex,
          'read',
          context.signal
        );
        if (!preClaimAuth.ok) {
          if (preClaimAuth.definitive) {
            const ids = candidates.map((m) => m.message);
            await refuseMessages(pair, senderDirection, ids);
          }
          throw new OperationError(
            WORKSPACE_ACCESS_DENIED.code,
            preClaimAuth.message,
            preClaimAuth.status
          );
        }
        if (preClaimAuth.generation !== auth.generation) throw changed();

        const cursor = `okp_${randomBytes(24).toString('base64url')}`;
        const page = `sha256:${sha256CanonicalJson({
          channel: pair.id,
          binding: pair.binding,
          recipient: liveBound.end.user,
          cursor,
        })}`;
        const claimedIds = candidates.map((m) => m.message);
        unwrapDesktop(
          await ask('message-claim', {
            id: pair.id,
            binding: pair.binding,
            sender: senderDirection,
            messages: claimedIds,
            page,
          })
        );

        const usage = unwrapDesktop(
          await ask('pair-usage', { id: pair.id, binding: pair.binding })
        );
        // A-COM-8: final live check after claim and before any bytes leave Core.
        const refuseClaimedBeforeDisclosure = () =>
          refuseMessages(pair, senderDirection, claimedIds, page);
        await context.recheckAdmission?.();
        const postPair = await findDesktopPairById(channelId);
        if (
          !postPair ||
          postPair.binding !== pair.binding ||
          postPair.pausedBy !== 'neither' ||
          !findBoundEnd(postPair, actor)
        ) {
          await refuseClaimedBeforeDisclosure();
          throw changed();
        }
        const postClaimAuth = await checkPairLiveAuthority(
          postPair,
          actor,
          senderIndex,
          'read',
          context.signal
        );
        if (!postClaimAuth.ok) {
          if (postClaimAuth.definitive) await refuseClaimedBeforeDisclosure();
          throw new OperationError(
            WORKSPACE_ACCESS_DENIED.code,
            postClaimAuth.message,
            postClaimAuth.status
          );
        }
        if (postClaimAuth.generation !== auth.generation) {
          await refuseClaimedBeforeDisclosure();
          throw changed();
        }

        const bodiesById = new Map(loaded.items.map((item) => [item.sourceId, item]));
        return {
          channelId: pair.id,
          binding: pair.binding,
          acknowledged,
          cursor,
          messages: candidates.map((receipt) => {
            const body = bodiesById.get(receipt.message)!;
            return {
              messageId: receipt.message,
              fromUserId: receipt.senderUser,
              fromGrantId: receipt.senderGrant,
              digest: receipt.digest,
              text: body.bodyText,
              sentAt: receipt.at,
              trust: 'untrusted-channel-text' as const,
            };
          }),
          uncertain,
          remaining: Math.max(0, pair.sendLimit - usage.used),
          sendLimit: pair.sendLimit,
        };
      });
    },
  };
}
