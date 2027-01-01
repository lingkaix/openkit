import { ApiCallError, type CoreClient } from '@openkit/core-client';

type Operations = CoreClient['operations'];
export type ChannelList = Awaited<ReturnType<Operations['channel.list']>>;
export type PairList = Awaited<ReturnType<Operations['channel.pair-list']>>;
export type ChannelsSnapshot = ChannelList & PairList;
export type Channel = ChannelList['channels'][number];
export type Connection = ChannelList['connections'][number];
export type Owner = ChannelList['connectionOwners'][number];
export type DesktopPair = PairList['pairs'][number];
export type DesktopOffer = PairList['offers'][number];
export type CredentialList = Awaited<ReturnType<Operations['credential.list']>>;
export type CredentialItem = CredentialList['items'][number];
export type AccessTokenItem = Extract<CredentialItem, { readonly kind: 'access-token' }>;
export type WorkspaceMemberList = Awaited<ReturnType<Operations['workspace.member-list']>>;
export type WorkspaceMember = WorkspaceMemberList['items'][number];
type Inside = Channel['inside'];
export type Workspace = { readonly id: string; readonly name: string };

/** One active personal desktop agent grant eligible to bind to a Channel pair. */
export interface DesktopGrant {
  readonly id: string;
  readonly scope: AccessTokenItem['record']['scope'];
  readonly workspaceIds: readonly string[];
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly lastUsedSource: string | null;
}

export type PairDialogTarget =
  | { readonly kind: 'pair-propose' }
  | {
      readonly kind: 'pair-accept' | 'pair-confirm' | 'pair-cancel';
      readonly offer: string;
    }
  | {
      readonly kind: 'pair-renew' | 'pair-close' | 'pair-restore-authority';
      readonly pair: string;
    };

/** One action of the page and the row that it concerns. */
export type Target =
  | { readonly kind: 'add' }
  | { readonly kind: 'open' }
  | PairDialogTarget
  | {
      readonly kind: 'edit' | 'key' | 'account' | 'remove' | 'retry';
      readonly connection: string;
    }
  | {
      readonly kind: 'move' | 'inside' | 'code' | 'accept' | 'pause' | 'resume' | 'renew' | 'close';
      readonly channel: string;
    }
  | {
      readonly kind: 'pair-pause' | 'pair-resume';
      readonly pair: string;
    };

/** What the person typed or chose in a dialog. Everything that is absent comes from the list. */
export interface Entered {
  readonly name?: string;
  readonly owner?: string;
  readonly program?: string;
  readonly enabled?: boolean;
  readonly connection?: string;
  readonly place?: string;
  readonly scope?: 'all' | 'selected';
  readonly workspaces?: readonly string[];
  readonly code?: string;
  readonly workspaceId?: string;
  readonly peerUserId?: string;
  readonly grantId?: string;
  readonly sendLimit?: string;
}

/** Structured 409 channel_messages_pending refusal when renewal is blocked by remaining messages. */
export interface PendingMessagesBlock {
  readonly uncollected: number;
  readonly unknown: number;
  readonly message: string;
}

/** Carried into pair-close -> pair-propose after "Close and set up again". Both people still confirm. */
export interface ReSetupPrefill {
  readonly workspaceId: string;
  readonly peerUserId: string;
  readonly grantId: string;
  readonly previousPeerGrantId: string;
  readonly sendLimit: string;
}

/** The one open dialog: its action, the facts it was opened on, and what the person entered. */
export interface Draft {
  readonly target: Target;
  readonly basis: string;
  readonly entered: Entered;
  readonly refusal: string | null;
  readonly pendingMessages?: PendingMessagesBlock | null;
  readonly reSetup?: ReSetupPrefill | null;
}

/** The newest list together with the numbers that keep equal names apart. */
export interface View {
  readonly list: ChannelsSnapshot;
  readonly user: string;
  readonly workspaces: readonly Workspace[];
  readonly grants: readonly DesktopGrant[];
  /** "1 of 2" by Channel, connection, pair, offer or Workspace ID; absent when unique. */
  readonly counts: ReadonlyMap<string, string>;
}

/** Names that a person can hardly tell apart have the same key. */
const nameKey = (name: string) =>
  name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{White_Space}\p{Cf}\p{Cc}]+/gu, '');

function count<T extends { readonly id: string }>(items: readonly T[], keyOf: (item: T) => string) {
  return items.flatMap((item): [string, string][] => {
    const equal = items.filter((other) => keyOf(other) === keyOf(item));
    return equal.length > 1 ? [[item.id, `${equal.indexOf(item) + 1} of ${equal.length}`]] : [];
  });
}

export function eligibleDesktopGrants(
  items: readonly CredentialItem[],
  user: string,
  now = Date.now()
): DesktopGrant[] {
  return items
    .filter(
      (item): item is AccessTokenItem =>
        item.kind === 'access-token' &&
        item.record.ownerUserId === user &&
        item.integrationId === null &&
        item.record.scope !== 'server-admin' &&
        item.record.status === 'active' &&
        Date.parse(item.record.expiresAt) > now
    )
    .map((item) => ({
      id: item.record.tokenId,
      scope: item.record.scope,
      workspaceIds: item.record.workspaceIds,
      issuedAt: item.record.issuedAt,
      expiresAt: item.record.expiresAt,
      lastUsedSource: item.record.lastUsedSource,
    }))
    .sort((a, b) => b.issuedAt.localeCompare(a.issuedAt) || a.id.localeCompare(b.id));
}

export function grantsForWorkspace(
  grants: readonly DesktopGrant[],
  workspaceId: string
): DesktopGrant[] {
  return grants.filter(
    (grant) => grant.scope === 'user' || grant.workspaceIds.includes(workspaceId)
  );
}

export function grantScopeLabel(scope: DesktopGrant['scope']): string {
  switch (scope) {
    case 'user':
      return 'All your Workspaces';
    case 'workspace':
      return 'Read and write';
    case 'workspace-readonly':
      return 'Read only';
    case 'server-admin':
      return 'Server administration';
  }
}

export function grantLabel(grant: DesktopGrant): string {
  const parts = [grantScopeLabel(grant.scope)];
  if (grant.lastUsedSource) parts.push(grant.lastUsedSource);
  parts.push(`issued ${when(grant.issuedAt)}`);
  parts.push(grant.id);
  return parts.join(' · ');
}

/** Parses a person-entered send limit strictly as a positive integer. No preset is supplied. */
export function parseSendLimit(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/u.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

export const pairMyEnd = (pair: DesktopPair, user: string) =>
  pair.ends[0].user === user ? pair.ends[0] : pair.ends[1];

export const pairOtherEnd = (pair: DesktopPair, user: string) =>
  pair.ends[0].user === user ? pair.ends[1] : pair.ends[0];

export const offerOtherUser = (offer: DesktopOffer, user: string) =>
  offer.owner === user ? offer.peerUser : offer.owner;

/** Formats one person's identity with their authorized display name first when Core supplied one. */
export function formatPersonLabel(userId: string, displayName?: string | null): string {
  const trimmed = displayName?.trim();
  return trimmed ? `${trimmed} (${userId})` : userId;
}

/** Numbers active Workspace members whose normalized display names look alike ("1 of N"). */
export function memberNameCounts(
  members: readonly { readonly userId: string; readonly displayName?: string | null }[]
): ReadonlyMap<string, string> {
  const namedMembers = members.flatMap((member) => {
    const trimmed = member.displayName?.trim();
    return trimmed ? [{ id: member.userId, key: nameKey(trimmed) }] : [];
  });
  return new Map(count(namedMembers, (entry) => entry.key));
}

/** Whether either member currently holds a pause on this pair. */
export const hasMemberPause = (pair: DesktopPair) => pair.pausedBy !== 'neither';

export const isPairPaused = (pair: DesktopPair) =>
  pair.state === 'paused' || pair.pausedBy !== 'neither';

/** Either member can add their own pause whenever they have not already paused the pair. */
export const canPausePair = (pair: DesktopPair) =>
  pair.pausedBy === 'neither' || pair.pausedBy === 'peer';

/** Either member can lift only their own pause (`you` or `both`). Clearing a pause never grants authority. */
export const canResumePair = (pair: DesktopPair) =>
  pair.pausedBy === 'you' || pair.pausedBy === 'both';

/** Only the owner can explicitly restore ended or expired access for a pair without changing pauses or limits. */
export const canRestorePairAuthority = (pair: DesktopPair, user: string) =>
  pair.owner === user &&
  (pair.problem !== null || (pair.pausedBy === 'neither' && pair.state === 'paused'));

export function viewOf(
  list: ChannelsSnapshot,
  workspaces: readonly Workspace[],
  user = '',
  grants: readonly DesktopGrant[] = []
): View {
  const normalized: ChannelsSnapshot = {
    ...list,
    pairs: list.pairs ?? [],
    offers: list.offers ?? [],
  };
  const seen = new Set(normalized.connections.map(({ id }) => id));
  return {
    list: normalized,
    user,
    workspaces,
    grants,
    counts: new Map([
      ...count(workspaces, ({ name }) => nameKey(name)),
      ...count(normalized.connections, ({ name }) => nameKey(name)),
      // Connections that the person cannot see read alike, so their Channels are one group.
      ...count(normalized.channels, ({ connection }) => (seen.has(connection) ? connection : '')),
      ...count(
        normalized.pairs,
        (pair) => `pair:${pair.workspaceId}:${pairOtherEnd(pair, user).user}`
      ).map(([id, n]): [string, string] => [`pair:${id}`, n]),
      ...count(
        normalized.offers,
        (offer) => `offer:${offer.workspaceId}:${offerOtherUser(offer, user)}`
      ).map(([id, n]): [string, string] => [`offer:${id}`, n]),
    ]),
  };
}

/** A label whose fixed words and number stand before the free name, so that no name can imitate it. */
export const named = (kind: string, number: string | undefined, name: string) =>
  `${kind}${number ? ` ${number}` : ''} named ${name}`;

export const connectionOf = (channel: Channel, { list }: View) =>
  list.connections.find(({ id }) => id === channel.connection);

export const connectionLabel = (connection: Connection | undefined, { counts }: View) =>
  connection
    ? named('connection', counts.get(connection.id), connection.name)
    : 'a connection that is not available to you';

export const channelLabel = (channel: Channel, view: View) => {
  const number = view.counts.get(channel.id);
  return `channel ${number ? `${number} ` : ''}on ${connectionLabel(connectionOf(channel, view), view)}`;
};

export function workspaceLabel(id: string, { workspaces, counts }: View) {
  const workspace = workspaces.find((item) => item.id === id);
  return workspace
    ? named('Workspace', counts.get(id), workspace.name)
    : 'Workspace that you can no longer see';
}

export const pairLabel = (pair: DesktopPair, view: View) => {
  const number = view.counts.get(`pair:${pair.id}`);
  const otherEnd = pairOtherEnd(pair, view.user);
  const other = formatPersonLabel(otherEnd.user, otherEnd.displayName);
  return `desktop pair ${number ? `${number} ` : ''}with ${other} in ${workspaceLabel(pair.workspaceId, view)}`;
};

export const offerLabel = (offer: DesktopOffer, view: View) => {
  const number = view.counts.get(`offer:${offer.id}`);
  const other =
    offer.owner === view.user
      ? formatPersonLabel(offer.peerUser, offer.second?.displayName ?? offer.peerDisplayName)
      : formatPersonLabel(offer.owner, offer.first.displayName);
  return `desktop pair proposal ${number ? `${number} ` : ''}with ${other} in ${workspaceLabel(offer.workspaceId, view)}`;
};

export const ownerLabel = (owner: Owner, view: View) =>
  owner.kind === 'server'
    ? 'Server (shared)'
    : owner.kind === 'user'
      ? 'Personal (only you)'
      : workspaceLabel(owner.id, view);

export const ownerKey = (owner: Owner) =>
  owner.kind === 'server' ? 'server' : `${owner.kind}:${owner.id}`;

export const programName = (id: string, { list }: View) =>
  list.programs.find((program) => program.id === id)?.name ?? id;

/** Owners that the person can choose for a new connection: all whose name the page knows. */
export const namedOwners = ({ list, workspaces }: View) =>
  list.connectionOwners.filter(
    (owner) => owner.kind !== 'workspace' || workspaces.some(({ id }) => id === owner.id)
  );

/** Programs that the person can add here: none of them needs a credential of a service. */
export const addablePrograms = ({ list }: View) =>
  list.programs.filter(({ fields }) => !fields.some(({ required }) => required));

/** Connections on which a Channel can be confirmed now; a Workspace connection serves only its own. */
export const usableConnections = ({ list }: View, inside?: Inside) =>
  list.connections.filter(
    ({ enabled, ready, input, owner }) =>
      enabled &&
      ready &&
      input !== null &&
      (inside === undefined ||
        owner.kind !== 'workspace' ||
        (inside.kind === 'inbox' &&
          inside.workspaces?.length === 1 &&
          inside.workspaces[0] === owner.id))
  );

/**
 * The complete sequence of characters of a sender or place that does not show itself exactly: it
 * holds anything but printable ASCII, or a space that is easily missed. Null for any other value.
 */
export const spelledOut = (value: string) =>
  /^ | $| {2}|[^ -~]/.test(value)
    ? Array.from(value, (character) =>
        character === ' '
          ? 'space'
          : /[!-~]/.test(character)
            ? character
            : `U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`
      ).join(' ')
    : null;

/** The list belongs to somebody else when it holds a personal connection, pair or offer of another person. */
export const isListOf = (list: ChannelsSnapshot, user: string) =>
  [...list.connections.map(({ owner }) => owner), ...list.connectionOwners].every(
    (owner) => owner.kind !== 'user' || owner.id === user
  ) &&
  (list.pairs ?? []).every((pair) => pair.ends[0].user === user || pair.ends[1].user === user) &&
  (list.offers ?? []).every((offer) => offer.owner === user || offer.peerUser === user);

/**
 * The facts on which an action rests, as one comparable text; null when the action is not possible.
 * Facts that change by themselves, such as the last request or a problem, are not among them.
 */
export function basisOf(target: Target, view: View): string | null {
  const { list } = view;
  const session = (connection: Connection) => {
    const { problem: _, lastRequestAt: __, ...facts } = connection;
    return {
      ...facts,
      label: connectionLabel(connection, view),
      of: ownerLabel(facts.owner, view),
    };
  };
  const steady = (connection: Connection) => {
    const { ready: _, account: __, ...facts } = session(connection);
    return facts;
  };
  const row = (channel: Channel) => {
    const { problem: _, expiresAt: __, ...facts } = channel;
    const { inside } = channel;
    const covered = inside.kind === 'inbox' ? (inside.workspaces ?? []) : [];
    return {
      ...facts,
      label: channelLabel(channel, view),
      covers: covered.map((id) => workspaceLabel(id, view)),
    };
  };
  const pairRow = (pair: DesktopPair) => {
    const { problem: _, expiresAt: __, ...facts } = pair;
    return {
      ...facts,
      label: pairLabel(pair, view),
      workspace: workspaceLabel(pair.workspaceId, view),
    };
  };
  const offerRow = (offer: DesktopOffer) => ({
    ...offer,
    label: offerLabel(offer, view),
    workspace: workspaceLabel(offer.workspaceId, view),
  });
  const choice = () => view.workspaces.map(({ id }) => [id, workspaceLabel(id, view)]);

  if (target.kind === 'add') {
    const owners = namedOwners(view).map((owner) => [ownerKey(owner), ownerLabel(owner, view)]);
    const programs = addablePrograms(view);
    return owners.length && programs.length ? JSON.stringify([owners, programs]) : null;
  }
  if (target.kind === 'open') {
    const usable = usableConnections(view);
    return usable.length ? JSON.stringify([usable.map(session), choice()]) : null;
  }
  if (target.kind === 'pair-propose') {
    return JSON.stringify(['pair-propose', choice()]);
  }
  if ('offer' in target) {
    const offer = list.offers.find(({ id }) => id === target.offer);
    if (!offer) return null;
    if (target.kind === 'pair-accept') {
      return offer.peerUser === view.user && offer.second === null
        ? JSON.stringify(offerRow(offer))
        : null;
    }
    if (target.kind === 'pair-confirm') {
      return offer.owner === view.user && offer.second !== null
        ? JSON.stringify(offerRow(offer))
        : null;
    }
    return offer.owner === view.user || offer.peerUser === view.user
      ? JSON.stringify(offerRow(offer))
      : null;
  }
  if ('pair' in target) {
    const pair = list.pairs.find(({ id }) => id === target.pair);
    if (!pair) return null;
    switch (target.kind) {
      case 'pair-close':
        return JSON.stringify(pairRow(pair));
      case 'pair-pause':
        return canPausePair(pair) ? JSON.stringify(pairRow(pair)) : null;
      case 'pair-resume':
        return canResumePair(pair) ? JSON.stringify(pairRow(pair)) : null;
      case 'pair-restore-authority':
        return canRestorePairAuthority(pair, view.user) ? JSON.stringify(pairRow(pair)) : null;
      case 'pair-renew':
        return !hasMemberPause(pair) && pair.owner === view.user
          ? JSON.stringify(pairRow(pair))
          : null;
    }
  }
  if ('connection' in target) {
    const connection = list.connections.find(({ id }) => id === target.connection);
    if (!connection?.canManage) return null;
    if (target.kind === 'key' && connection.program !== 'own') return null;
    const affected =
      target.kind === 'account' || target.kind === 'remove'
        ? list.channels.filter((channel) => channel.connection === connection.id).map(row)
        : null;
    return JSON.stringify([steady(connection), affected]);
  }

  const channel = list.channels.find(({ id }) => id === target.channel);
  if (!channel) return null;
  if (target.kind === 'close') return JSON.stringify(row(channel));
  const connection = connectionOf(channel, view);
  if (!connection || channel.inside.kind !== 'inbox') return null;
  const { state, outside, expiresAt } = channel;
  const live = state === 'waiting' && expiresAt !== null;
  switch (target.kind) {
    case 'move':
      return JSON.stringify([row(channel), usableConnections(view, channel.inside).map(session)]);
    case 'inside':
      return JSON.stringify([row(channel), steady(connection), choice()]);
    case 'code':
      return live && connection.input === false
        ? JSON.stringify([row(channel), steady(connection)])
        : null;
    case 'accept':
      return live && connection.input === true && outside
        ? JSON.stringify([row(channel), steady(connection)])
        : null;
    case 'pause':
      return state === 'open' ? JSON.stringify(row(channel)) : null;
    case 'resume':
      return state === 'paused' ? JSON.stringify(row(channel)) : null;
    case 'renew':
      return state === 'waiting' ? null : JSON.stringify(row(channel));
  }
}

/** Computes the eligible local desktop grants and initial default for a desktop pair dialog target. */
export function defaultDesktopGrantId(target: Target, view: View, workspaceId: string): string {
  const { list } = view;
  const pair = 'pair' in target ? list.pairs.find(({ id }) => id === target.pair) : undefined;
  const offer = 'offer' in target ? list.offers.find(({ id }) => id === target.offer) : undefined;
  const rawEligibleGrants = workspaceId ? grantsForWorkspace(view.grants, workspaceId) : [];
  const eligibleGrants = offer
    ? rawEligibleGrants.filter((grant) => grant.id !== offer.first.grant)
    : rawEligibleGrants;
  if (pair && eligibleGrants.some((grant) => grant.id === pairMyEnd(pair, view.user).grant)) {
    return pairMyEnd(pair, view.user).grant;
  }
  return eligibleGrants.length === 1 ? eligibleGrants[0]!.id : '';
}

/**
 * Pins the reviewed desktop grant (and lone Workspace on propose) into `entered` when opening a
 * desktop pair dialog so a later credential refresh can never silently swap to a different grant.
 */
export function initialEntered(target: Target, view: View, credentialsReady = true): Entered {
  if (target.kind === 'pair-accept') {
    const offer = view.list.offers.find(({ id }) => id === target.offer);
    if (!offer || !credentialsReady) return {};
    return { grantId: defaultDesktopGrantId(target, view, offer.workspaceId) };
  }
  if (target.kind === 'pair-renew') {
    const pair = view.list.pairs.find(({ id }) => id === target.pair);
    if (!pair || !credentialsReady) return {};
    return { grantId: defaultDesktopGrantId(target, view, pair.workspaceId) };
  }
  if (target.kind === 'pair-propose') {
    const workspaceId = view.workspaces.length === 1 ? view.workspaces[0]!.id : '';
    if (!workspaceId) return {};
    return credentialsReady
      ? { workspaceId, grantId: defaultDesktopGrantId(target, view, workspaceId) }
      : { workspaceId };
  }
  return {};
}

/** The complete content of a dialog: the entries of the person over the values of the newest list. */
export function valuesOf(target: Target, entered: Entered, view: View) {
  const { list } = view;
  const channel =
    'channel' in target ? list.channels.find(({ id }) => id === target.channel) : undefined;
  const edited =
    'connection' in target
      ? list.connections.find(({ id }) => id === target.connection)
      : undefined;
  const pair = 'pair' in target ? list.pairs.find(({ id }) => id === target.pair) : undefined;
  const offer = 'offer' in target ? list.offers.find(({ id }) => id === target.offer) : undefined;
  const programs = addablePrograms(view);
  const owners = namedOwners(view);
  const offered = usableConnections(view, channel?.inside);
  const covered = channel?.inside.kind === 'inbox' ? channel.inside.workspaces : null;
  const chosen =
    entered.connection ?? channel?.connection ?? (offered.length === 1 ? offered[0]!.id : '');
  const connection =
    target.kind === 'inside'
      ? channel && connectionOf(channel, view)
      : offered.find(({ id }) => id === chosen);
  const chosenOwner =
    entered.owner ??
    ownerKey(owners.find(({ kind }) => kind === 'user') ?? owners[0] ?? { kind: 'server' });

  const workspaceId =
    pair?.workspaceId ??
    offer?.workspaceId ??
    (entered.workspaceId !== undefined
      ? entered.workspaceId
      : view.workspaces.length === 1
        ? view.workspaces[0]!.id
        : '');
  const peerUserId = pair ? pairOtherEnd(pair, view.user).user : (entered.peerUserId ?? '');
  const rawEligibleGrants = workspaceId ? grantsForWorkspace(view.grants, workspaceId) : [];
  const eligibleGrants = offer
    ? rawEligibleGrants.filter((grant) => grant.id !== offer.first.grant)
    : rawEligibleGrants;
  const defaultGrantId = defaultDesktopGrantId(target, view, workspaceId);
  const chosenGrantId = entered.grantId ?? '';
  const grantId = eligibleGrants.some((grant) => grant.id === chosenGrantId) ? chosenGrantId : '';
  const grantUnavailable = Boolean(entered.grantId) && grantId === '';

  return {
    name: entered.name ?? edited?.name ?? '',
    enabled: entered.enabled ?? edited?.enabled ?? true,
    program: programs.find(
      ({ id }) => id === (entered.program ?? (programs.length === 1 ? programs[0]!.id : null))
    ),
    owner: owners.find((owner) => ownerKey(owner) === chosenOwner),
    /** The connection that the Channel gets, or on which it is when only the inside changes. */
    connection,
    place: entered.place ?? '',
    scope: entered.scope ?? (covered ? 'selected' : 'all'),
    workspaces: entered.workspaces ?? covered ?? [],
    code: entered.code ?? '',
    workspaceId,
    peerUserId,
    eligibleGrants,
    defaultGrantId,
    grantId,
    grantUnavailable,
    // Never pre-fill a send limit; the person always types it explicitly.
    sendLimit: entered.sendLimit ?? '',
  };
}

export type Secret = { readonly value: string; readonly shown?: true } & (
  | { readonly channel: string; readonly connection: string; readonly since: string }
  | { readonly channel?: undefined; readonly connection: string }
);

/** Whether the person still sees the row for which a code or key was issued, unchanged and usable. */
export const belongs = (secret: Secret, { channels, connections }: ChannelList) =>
  secret.channel === undefined
    ? connections.some(({ id, canManage }) => id === secret.connection && canManage)
    : channels.some(
        ({ id, connection, since, state, outside, expiresAt }) =>
          id === secret.channel &&
          connection === secret.connection &&
          since === secret.since &&
          state === 'waiting' &&
          outside === null &&
          expiresAt !== null &&
          connections.some((visible) => visible.id === connection)
      );

type Options = { readonly signal: AbortSignal };
export type RequestAnswer =
  | Secret
  | { readonly id: string }
  | { readonly offer: DesktopOffer }
  | { readonly pair: DesktopPair }
  | null;
export interface Request {
  readonly done: string | ((answer: RequestAnswer) => string);
  readonly run: (operations: Operations, options: Options) => Promise<RequestAnswer>;
}

const opened = async (call: ReturnType<Operations['channel.open']>): Promise<Secret | null> => {
  const { channel, code } = await call;
  const { id, connection, since } = channel;
  return code === null ? null : { value: code, channel: id, connection, since };
};
const keyed = async (
  call: ReturnType<Operations['channel.connection-add']>
): Promise<Secret | null> => {
  const { connection, key } = await call;
  return key === null ? null : { value: key, connection: connection.id };
};

/** The request of an action, or null while its input is not complete. A code or key is its result. */
export function requestOf(target: Target, entered: Entered, view: View): Request | null {
  const values = valuesOf(target, entered, view);
  const { connection, owner, program, enabled, scope } = values;
  const settings = {};
  const name = entered.name === undefined ? values.name : entered.name.trim();
  const covered =
    connection?.owner.kind === 'workspace'
      ? [connection.owner.id]
      : scope === 'all'
        ? null
        : [...values.workspaces];
  const inside = { kind: 'inbox' as const, workspaces: covered };
  const place = connection?.input === false ? { place: values.place } : {};
  const placed = !('place' in place) || (values.place !== '' && !hasOuterSpace(values.place));

  if (target.kind === 'add') {
    if (!name || !owner || !program) return null;
    const input = { name, owner, program: program.id, settings };
    return {
      done: 'Connection added.',
      run: (operations, options) => keyed(operations['channel.connection-add'](input, options)),
    };
  }
  if (target.kind === 'open') {
    if (!connection || !placed || covered?.length === 0) return null;
    const input = { connection: connection.id, inside, ...place };
    return {
      done: 'Confirmation started.',
      run: (operations, options) => opened(operations['channel.open'](input, options)),
    };
  }
  if (target.kind === 'pair-propose') {
    const sendLimit = parseSendLimit(values.sendLimit);
    const hasWorkspace = view.workspaces.some(({ id }) => id === values.workspaceId);
    if (
      !hasWorkspace ||
      !values.peerUserId ||
      values.peerUserId === view.user ||
      !values.grantId ||
      sendLimit === null
    ) {
      return null;
    }
    const input = {
      workspaceId: values.workspaceId,
      grantId: values.grantId,
      peerUserId: values.peerUserId,
      sendLimit,
    };
    return {
      done: 'Pair proposal sent. Waiting for the other member to accept.',
      run: (operations, options) => operations['channel.pair-propose'](input, options),
    };
  }

  if ('offer' in target) {
    const offer = view.list.offers.find(({ id }) => id === target.offer);
    if (!offer) return null;
    switch (target.kind) {
      case 'pair-cancel':
        return {
          done: 'Proposal cancelled.',
          run: (operations, options) =>
            operations['channel.pair-close'](
              { id: offer.id, offerBinding: offer.binding },
              options
            ),
        };
      case 'pair-accept': {
        if (offer.peerUser !== view.user || offer.second !== null || !values.grantId) return null;
        const input = {
          id: offer.id,
          binding: offer.binding,
          workspaceId: offer.workspaceId,
          ownerUserId: offer.owner,
          ownerGrantId: offer.first.grant,
          grantId: values.grantId,
          sendLimit: offer.sendLimit,
        };
        return {
          done: 'Pair accepted. Waiting for the other member to confirm.',
          run: (operations, options) => operations['channel.pair-accept'](input, options),
        };
      }
      case 'pair-confirm': {
        if (offer.owner !== view.user || offer.second === null) return null;
        const input = {
          id: offer.id,
          binding: offer.binding,
          workspaceId: offer.workspaceId,
          grantId: offer.first.grant,
          peerUserId: offer.peerUser,
          peerGrantId: offer.second.grant,
          sendLimit: offer.sendLimit,
        };
        return {
          done: 'Pair confirmed. Both desktop agents can now exchange messages.',
          run: (operations, options) => operations['channel.pair-confirm'](input, options),
        };
      }
    }
  }

  if ('pair' in target) {
    const pair = view.list.pairs.find(({ id }) => id === target.pair);
    if (!pair) return null;
    switch (target.kind) {
      case 'pair-pause':
        if (!canPausePair(pair)) return null;
        return {
          done: 'Pair paused.',
          run: (operations, options) =>
            operations['channel.pair-update'](
              { id: pair.id, binding: pair.binding, change: { kind: 'pause' } },
              options
            ),
        };
      case 'pair-resume':
        if (!canResumePair(pair)) return null;
        return {
          done: (answer) => {
            const updated = answer && 'pair' in answer ? answer.pair : null;
            if (!updated) return 'Your pause was lifted.';
            if (updated.pausedBy === 'peer' || updated.pausedBy === 'both') {
              return 'Your pause was lifted. The other member still has this pair paused.';
            }
            if (updated.state !== 'open') {
              return 'Your pause was lifted. Access still needs to be restored before the pair can be used.';
            }
            if (updated.problem !== null) return 'Your pause was lifted.';
            return 'Pair resumed.';
          },
          run: (operations, options) =>
            operations['channel.pair-update'](
              { id: pair.id, binding: pair.binding, change: { kind: 'resume' } },
              options
            ),
        };
      case 'pair-restore-authority':
        if (!canRestorePairAuthority(pair, view.user)) return null;
        return {
          done: 'Access restored.',
          run: (operations, options) =>
            operations['channel.pair-update'](
              { id: pair.id, binding: pair.binding, change: { kind: 'restore-authority' } },
              options
            ),
        };
      case 'pair-close':
        return {
          done: 'Pair closed.',
          run: (operations, options) =>
            operations['channel.pair-close']({ id: pair.id, binding: pair.binding }, options),
        };
      case 'pair-renew': {
        const sendLimit = parseSendLimit(values.sendLimit);
        if (
          hasMemberPause(pair) ||
          pair.owner !== view.user ||
          !values.grantId ||
          sendLimit === null
        )
          return null;
        const input = {
          workspaceId: pair.workspaceId,
          grantId: values.grantId,
          peerUserId: pairOtherEnd(pair, view.user).user,
          sendLimit,
          replacesId: pair.id,
          replacesBinding: pair.binding,
        };
        return {
          done: 'Renewal proposed. Waiting for the other member to accept.',
          run: (operations, options) => operations['channel.pair-propose'](input, options),
        };
      }
    }
  }

  if ('connection' in target) {
    const id = target.connection;
    type Change = Parameters<Operations['channel.connection-update']>[0]['change'];
    const update = (done: string, change: Change): Request => ({
      done,
      run: (operations, options) =>
        keyed(operations['channel.connection-update']({ id, change }, options)),
    });
    switch (target.kind) {
      case 'edit':
        return name
          ? update('Connection settings saved.', { kind: 'settings', name, settings, enabled })
          : null;
      case 'key':
        return update('Connection key replaced.', { kind: 'key' });
      case 'account':
        return update('Account change recorded. Confirm the affected channels again.', {
          kind: 'account',
        });
      case 'remove':
        return {
          done: 'Connection removed.',
          run: (operations, options) => operations['channel.connection-remove']({ id }, options),
        };
      case 'retry':
        return {
          done: 'The connection is tried again.',
          run: (operations, options) => operations['channel.connection-retry']({ id }, options),
        };
    }
  }

  const id = target.channel;
  type Change = Parameters<Operations['channel.update']>[0]['change'];
  const update = (done: string, change: Change): Request => ({
    done,
    run: (operations, options) => opened(operations['channel.update']({ id, change }, options)),
  });
  type Answer = Parameters<Operations['channel.confirm']>[0]['answer'];
  const confirm = (answer: Answer): Request => ({
    done: 'Confirmed. The channel is open.',
    run: (operations, options) => operations['channel.confirm']({ id, answer }, options),
  });
  switch (target.kind) {
    case 'move':
      return connection && placed
        ? update('Confirmation started again.', {
            kind: 'outside',
            connection: connection.id,
            ...place,
          })
        : null;
    case 'inside':
      return covered?.length === 0 ? null : update('Workspaces saved.', { kind: 'inside', inside });
    case 'pause':
      return update('Channel paused.', { kind: 'pause' });
    case 'resume':
      return update('Channel resumed.', { kind: 'resume' });
    case 'renew':
      return update('Access renewed.', { kind: 'renew' });
    case 'code': {
      const answer = values.code.trim();
      return answer ? confirm(answer) : null;
    }
    case 'accept': {
      const outside = view.list.channels.find((channel) => channel.id === id)?.outside;
      return outside ? confirm(outside) : null;
    }
    case 'close':
      return {
        done: 'Channel closed.',
        run: (operations, options) => operations['channel.close']({ id }, options),
      };
  }
}

export const hasOuterSpace = (value: string) => value !== value.trim();

export const isCloseAction = (kind: Target['kind']) =>
  kind === 'close' || kind === 'pair-close' || kind === 'pair-cancel';

/** The sentence of a refusal, or null when the outcome is unknown. */
export const refusalOf = (error: unknown) =>
  error instanceof ApiCallError && error.status >= 400 && error.status < 500 && error.status !== 408
    ? error.message.trim() || 'The server refused this change.'
    : null;

/** Extracts structured 409 channel_messages_pending counts when renewal is blocked by pending messages. */
export function pendingMessagesOf(error: unknown): PendingMessagesBlock | null {
  if (
    !(error instanceof ApiCallError) ||
    error.status !== 409 ||
    error.code !== 'channel_messages_pending'
  ) {
    return null;
  }
  const details =
    typeof error.details === 'object' && error.details !== null
      ? (error.details as { readonly uncollected?: unknown; readonly unknown?: unknown })
      : null;
  const uncollected =
    typeof details?.uncollected === 'number' &&
    Number.isSafeInteger(details.uncollected) &&
    details.uncollected >= 0
      ? details.uncollected
      : null;
  const unknown =
    typeof details?.unknown === 'number' &&
    Number.isSafeInteger(details.unknown) &&
    details.unknown >= 0
      ? details.unknown
      : null;
  if (uncollected === null || unknown === null) {
    return {
      uncollected: 0,
      unknown: 0,
      message:
        error.message.trim() ||
        'Collect and acknowledge the remaining messages, or close this pair and set it up again.',
    };
  }
  return {
    uncollected,
    unknown,
    message: `Messages not collected: ${uncollected}. Deliveries with unknown outcomes: ${unknown}. Collect and acknowledge the messages, or close this pair and set it up again.`,
  };
}

/** Preserves Core's explicit unknown-outcome sentence on 503 channel_text_removal_unknown. */
export function unknownOutcomeOf(error: unknown, fallback: string): string {
  if (error instanceof ApiCallError && error.code === 'channel_text_removal_unknown') {
    return (
      error.message.trim() || 'It is not known whether all remaining message text was removed.'
    );
  }
  return fallback;
}

export function when(iso: string) {
  return new Date(iso).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
