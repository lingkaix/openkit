import { ApiCallError, type CoreClient } from '@openkit/core-client';

type Operations = CoreClient['operations'];
export type ChannelList = Awaited<ReturnType<Operations['channel.list']>>;
export type Channel = ChannelList['channels'][number];
export type Connection = ChannelList['connections'][number];
export type Owner = ChannelList['connectionOwners'][number];
type Inside = Channel['inside'];
export type Workspace = { readonly id: string; readonly name: string };

/** One action of the page and the row that it concerns. */
export type Target =
  | { readonly kind: 'add' }
  | { readonly kind: 'open' }
  | {
      readonly kind: 'edit' | 'key' | 'account' | 'remove' | 'retry';
      readonly connection: string;
    }
  | {
      readonly kind: 'move' | 'inside' | 'code' | 'accept' | 'pause' | 'resume' | 'renew' | 'close';
      readonly channel: string;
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
}

/** The one open dialog: its action, the facts it was opened on, and what the person entered. */
export interface Draft {
  readonly target: Target;
  readonly basis: string;
  readonly entered: Entered;
  readonly refusal: string | null;
}

/** The newest list together with the numbers that keep equal names apart. */
export interface View {
  readonly list: ChannelList;
  readonly workspaces: readonly Workspace[];
  /** "1 of 2" by Channel, connection or Workspace ID; absent when there is nothing to tell apart. */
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

export function viewOf(list: ChannelList, workspaces: readonly Workspace[]): View {
  const seen = new Set(list.connections.map(({ id }) => id));
  return {
    list,
    workspaces,
    counts: new Map([
      ...count(workspaces, ({ name }) => nameKey(name)),
      ...count(list.connections, ({ name }) => nameKey(name)),
      // Connections that the person cannot see read alike, so their Channels are one group.
      ...count(list.channels, ({ connection }) => (seen.has(connection) ? connection : '')),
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

/** The list belongs to somebody else when it holds a personal connection of another person. */
export const isListOf = (list: ChannelList, user: string) =>
  [...list.connections.map(({ owner }) => owner), ...list.connectionOwners].every(
    (owner) => owner.kind !== 'user' || owner.id === user
  );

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

/** The complete content of a dialog: the entries of the person over the values of the newest list. */
export function valuesOf(target: Target, entered: Entered, view: View) {
  const { list } = view;
  const channel =
    'channel' in target ? list.channels.find(({ id }) => id === target.channel) : undefined;
  const edited =
    'connection' in target
      ? list.connections.find(({ id }) => id === target.connection)
      : undefined;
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
export interface Request {
  readonly done: string;
  readonly run: (
    operations: Operations,
    options: Options
  ) => Promise<Secret | { readonly id: string } | null>;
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

/** The sentence of a refusal, or null when the outcome is unknown. */
export const refusalOf = (error: unknown) =>
  error instanceof ApiCallError && error.status >= 400 && error.status < 500 && error.status !== 408
    ? error.message.trim() || 'The server refused this change.'
    : null;

export function when(iso: string) {
  return new Date(iso).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
