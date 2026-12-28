import { randomBytes, randomUUID } from 'node:crypto';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { channelList, keyIdOf } from './channel-list.js';
import type { Confirmations } from './confirmation.js';
import { type DesktopCalls, desktopCommands, PairOffers } from './desktop.js';
import type { ChannelFiles } from './files.js';
import {
  type ProgramChannel as Channel,
  type Connection,
  isProgramChannel,
  type Channel as Pair,
  sinceNow,
  waitAgain,
} from './records.js';
import type { Sessions } from './sessions.js';

type Inside = Channel['ends'][1];
type Outside = NonNullable<Channel['ends'][0]['outside']>;
/** The caller proved the right to this record. A Channel is found only together with its owner. */
type Owned = { id: string; owner: string };
type Started = { channel: string; code: string | null };

/** Why the extension did not make a change. Core gives each one its sentence. */
export type Refusal = {
  refused:
    | 'not-found'
    | 'changed'
    | 'not-ready'
    | 'send-only'
    | 'needs-place'
    | 'names-place'
    | 'place-taken'
    | 'wrong-answer'
    | 'too-many-codes'
    | 'waiting';
};

/**
 * A change that gives a Channel authority has two steps, because Core stores the Token before the
 * extension stores the record. `prepared` changes nothing. `commit` takes effect only if the Channel
 * and the account of its connection are still the ones that the first step read.
 */
type Prepared = { current: Channel; next: Channel; connection: Connection };

/** The commands of the extension worker. Every value can be cloned, and none is a credential of Core. */
export interface ManagementCalls extends DesktopCalls {
  configuration: {
    input: null;
    /** Each connection names its present program key, without the hash of the key. */
    output: {
      connections: (Omit<Connection, 'keyHash'> & { keyId: string | null })[];
      channels: Pair[];
    };
  };
  /** What the records and the programs say at this moment. Core decides what the caller sees of it. */
  list: { input: { user: string }; output: ReturnType<typeof channelList> };
  open: {
    input: { owner: string; connection: string; inside: Inside; place?: string | undefined };
    output: Started | Refusal;
  };
  confirm: { input: Owned & { answer: Outside | string }; output: Prepared | Refusal };
  prepare: {
    input: Owned & {
      change: { kind: 'resume' } | { kind: 'renew' } | { kind: 'inside'; inside: Inside };
    };
    output: Prepared | Refusal;
  };
  commit: {
    input: Omit<Prepared, 'connection'> & { account: string | null };
    output: true | Refusal;
  };
  move: {
    input: Owned & { connection: string; place?: string | undefined };
    output: Started | Refusal;
  };
  pause: { input: Owned; output: true | Refusal };
  close: { input: Owned; output: true | Refusal };
  'connection-add': {
    input: Pick<Connection, 'name' | 'owner' | 'program' | 'by' | 'membership'>;
    output: { connection: string; key: string | null };
  };
  /**
   * Hands nothing more out, waits for an open result and ends the session. The program gets no new
   * session before `connection-go`, so Core can check the rights after the wait and then store.
   */
  'connection-stop': { input: { id: string }; output: true | Refusal };
  'connection-go': { input: { id: string }; output: true };
  'connection-settings': {
    input: Pick<Connection, 'id' | 'name' | 'enabled'>;
    output: true | Refusal;
  };
  /** The connection will speak through another account, so each of its Channels is confirmed again. */
  'connection-account': { input: { id: string }; output: true | Refusal };
  'connection-key': {
    input: Pick<Connection, 'id' | 'by' | 'membership'>;
    output: { key: string } | Refusal;
  };
  /** Ends exactly the named key. The connection and its Channels stay, and wait for a new key. */
  'connection-key-end': { input: { id: string; keyId: string }; output: true | Refusal };
  'connection-retry': { input: { id: string }; output: true | Refusal };
  'connection-remove': { input: { id: string }; output: true | Refusal };
}

export type Manage = <K extends keyof ManagementCalls>(
  op: K,
  input: ManagementCalls[K]['input']
) => Promise<ManagementCalls[K]['output']>;

/** What the extension worker lends to a command. */
export interface ManagementContext {
  readonly files: ChannelFiles;
  readonly confirmations: Confirmations;
  readonly sessions: Sessions;
  readonly offers?: PairOffers | undefined;
  /** Hands nothing more out, waits for an open result, and ends the session and an own process. */
  stop(connection: string): Promise<void>;
  isStopped(connection: string): boolean;
  go(connection: string): void;
  /** What the person who runs the connection sees about its program. */
  observe(connection: string): { problem: string | null; lastRequestAt: string | null };
  now(): number;
}

type Commands = {
  [K in keyof ManagementCalls]: (
    context: ManagementContext,
    input: ManagementCalls[K]['input']
  ) => ManagementCalls[K]['output'] | Promise<ManagementCalls[K]['output']>;
};

const refuse = (refused: Refusal['refused']): Refusal => ({ refused });
const same = (a: unknown, b: unknown) => sha256CanonicalJson(a) === sha256CanonicalJson(b);
const timestamp = (now: number) => new Date(now).toISOString();
const channelOf = ({ files }: ManagementContext, { id, owner }: Owned) =>
  files.configuration.channels.find(
    (c): c is Channel => isProgramChannel(c) && c.id === id && c.owner === owner
  );
const connectionOf = ({ files }: ManagementContext, id: string) =>
  files.configuration.connections.find((c) => c.id === id);
const withoutKey = ({ keyHash: _, ...connection }: Connection): Connection => connection;

/** The key of a person's own program. Only its hash is stored. */
function newKey() {
  const key = `okk_${randomBytes(32).toString('base64url')}`;
  return { key, keyHash: `sha256:${sha256Hex(key)}` };
}

/** One place leads to at most one open agent, so it is always clear where a message goes. */
function isTaken(
  { files }: ManagementContext,
  { id, state, ends: [{ connection, outside }, inside] }: Channel
) {
  return (
    state === 'open' &&
    inside.kind === 'agent' &&
    files.configuration.channels.some(
      (c) =>
        c.id !== id &&
        isProgramChannel(c) &&
        c.state === 'open' &&
        c.ends[1].kind === 'agent' &&
        c.ends[0].connection === connection &&
        c.ends[0].outside?.place === outside?.place
    )
  );
}

function replaceChannel({ files, now }: ManagementContext, next: Channel) {
  const config = files.configuration;
  const channels = config.channels.map((c) => (c.id === next.id ? next : c));
  files.configure({ ...config, channels }, now());
}

function replaceConnection({ files, now }: ManagementContext, next: Connection) {
  const config = files.configuration;
  const connections = config.connections.map((c) => (c.id === next.id ? next : c));
  files.configure({ ...config, connections }, now());
}

/** A program that hands messages in receives the code from the person. Any other one delivers it. */
function start(
  context: ManagementContext,
  channel: Channel,
  place: string | undefined,
  store: () => void
): Started | Refusal {
  const { confirmations, sessions, now } = context;
  const connection = connectionOf(context, channel.ends[0].connection);
  if (!connection) return refuse('not-found');
  const { ready, input } = sessions.availability(connection, now());
  if (!ready || input === null) return refuse('not-ready');
  if (input && place !== undefined) return refuse('names-place');
  if (!input && place === undefined) return refuse('needs-place');
  if (!input && channel.ends[1].kind === 'agent') return refuse('send-only');
  let code: string | null;
  try {
    code = confirmations.issue(channel, now(), place);
  } catch {
    // The Channel waits and the destination is there, so only the limit for one hour is left.
    return refuse('too-many-codes');
  }
  try {
    store();
  } catch (error) {
    confirmations.cancel(channel.id);
    throw error;
  }
  if (!input) sessions.offer(connection.id);
  return { channel: channel.id, code };
}

function prepared(context: ManagementContext, current: Channel, next: Channel) {
  const connection = connectionOf(context, current.ends[0].connection);
  if (!connection) return refuse('not-found');
  if (isTaken(context, next)) return refuse('place-taken');
  return { current, next, connection: withoutKey(connection) };
}

/** Changes a connection whose session has ended. Core has waited for this before it came here. */
function change(
  context: ManagementContext,
  id: string,
  next: (connection: Connection) => Connection
): true | Refusal {
  const connection = connectionOf(context, id);
  if (!connection) return refuse('not-found');
  if (!context.isStopped(id)) return refuse('changed');
  replaceConnection(context, next(connection));
  return true;
}

const defaultOffers = new WeakMap<ChannelFiles, PairOffers>();
function offersOf(context: ManagementContext): PairOffers {
  if (context.offers) return context.offers;
  let offers = defaultOffers.get(context.files);
  if (!offers) {
    offers = new PairOffers();
    defaultOffers.set(context.files, offers);
  }
  return offers;
}

const commands: Commands = {
  'pair-offer-propose': (context, input) =>
    desktopCommands['pair-offer-propose'](
      { files: context.files, offers: offersOf(context), now: context.now },
      input
    ),
  'pair-offer-accept': (context, input) =>
    desktopCommands['pair-offer-accept'](
      { files: context.files, offers: offersOf(context), now: context.now },
      input
    ),
  'pair-offer-prepare-confirm': (context, input) =>
    desktopCommands['pair-offer-prepare-confirm'](
      { files: context.files, offers: offersOf(context), now: context.now },
      input
    ),
  'pair-offer-list': (context, input) =>
    desktopCommands['pair-offer-list'](
      { files: context.files, offers: offersOf(context), now: context.now },
      input
    ),
  'pair-offer-cancel': (context, input) =>
    desktopCommands['pair-offer-cancel'](
      { files: context.files, offers: offersOf(context), now: context.now },
      input
    ),
  'pair-change': (context, input) =>
    desktopCommands['pair-change'](
      { files: context.files, offers: offersOf(context), now: context.now },
      input
    ),
  'pair-usage': (context, input) =>
    desktopCommands['pair-usage'](
      { files: context.files, offers: offersOf(context), now: context.now },
      input
    ),
  'message-check': (context, input) =>
    desktopCommands['message-check'](
      { files: context.files, offers: offersOf(context), now: context.now },
      input
    ),
  'message-accept': (context, input) =>
    desktopCommands['message-accept'](
      { files: context.files, offers: offersOf(context), now: context.now },
      input
    ),
  'message-peek': (context, input) =>
    desktopCommands['message-peek'](
      { files: context.files, offers: offersOf(context), now: context.now },
      input
    ),
  'message-claim': (context, input) =>
    desktopCommands['message-claim'](
      { files: context.files, offers: offersOf(context), now: context.now },
      input
    ),
  'message-refuse': (context, input) =>
    desktopCommands['message-refuse'](
      { files: context.files, offers: offersOf(context), now: context.now },
      input
    ),
  'message-received': (context, input) =>
    desktopCommands['message-received'](
      { files: context.files, offers: offersOf(context), now: context.now },
      input
    ),
  'message-retained': (context, input) =>
    desktopCommands['message-retained'](
      { files: context.files, offers: offersOf(context), now: context.now },
      input
    ),
  configuration: ({ files }) => ({
    connections: files.configuration.connections.map((connection) => ({
      ...withoutKey(connection),
      keyId: keyIdOf(connection),
    })),
    channels: files.configuration.channels,
  }),
  list: ({ files, confirmations, sessions, observe, now }, { user }) =>
    channelList(files.configuration, confirmations, { user, sessions, observe }, now()),
  open: (context, { owner, connection, inside, place }) => {
    const { files, now } = context;
    const channel: Channel = {
      id: randomUUID(),
      binding: randomUUID(),
      owner,
      ends: [{ kind: 'program', connection, outside: null }, inside],
      state: 'waiting',
      since: timestamp(now()),
    };
    return start(context, channel, place, () => {
      const config = files.configuration;
      files.configure({ ...config, channels: [...config.channels, channel] }, now());
    });
  },
  confirm: (context, { answer, ...owned }) => {
    const { confirmations, now } = context;
    const channel = channelOf(context, owned);
    if (!channel) return refuse('not-found');
    const next = (outside: Outside): Channel => ({
      ...channel,
      binding: randomUUID(),
      ends: [{ ...channel.ends[0], outside }, channel.ends[1]],
      state: 'open',
      since: sinceNow(channel, now()),
    });
    // A place that is taken does not use the code up, so the person can close the other Channel first.
    const candidate = confirmations.candidate(channel, now());
    if (candidate && isTaken(context, next(candidate))) return refuse('place-taken');
    const outside = confirmations.confirm(channel, owned.owner, answer, now());
    return outside ? prepared(context, channel, next(outside)) : refuse('wrong-answer');
  },
  prepare: (context, { change: { kind, ...change }, ...owned }) => {
    const { sessions, now } = context;
    const channel = channelOf(context, owned);
    if (!channel) return refuse('not-found');
    const since = sinceNow(channel, now());
    if (!('inside' in change)) {
      if (channel.state === 'waiting') return refuse('waiting');
      // A renewal changes no end, so what is owed at this end stays owed.
      const next: Channel =
        kind === 'resume' && channel.state === 'paused'
          ? { ...channel, state: 'open', since }
          : channel;
      return prepared(context, channel, next);
    }
    const connection = connectionOf(context, channel.ends[0].connection);
    if (!connection) return refuse('not-found');
    if (change.inside.kind === 'agent' && sessions.availability(connection, now()).input === false)
      return refuse('send-only');
    // Nothing is confirmed yet while a Channel waits, so the same confirmation goes on.
    const begun = channel.state === 'waiting' ? {} : { binding: randomUUID(), since };
    return prepared(context, channel, {
      ...channel,
      ends: [channel.ends[0], change.inside],
      ...begun,
    });
  },
  commit: (context, { current, next, account }) => {
    const { files } = context;
    const stored = files.configuration.channels.find((c) => c.id === current.id);
    const connection = connectionOf(context, current.ends[0].connection);
    if (!stored || !same(stored, current) || connection?.account !== account)
      return refuse('changed');
    if (isTaken(context, next)) return refuse('place-taken');
    if (!same(current, next)) replaceChannel(context, next);
    return true;
  },
  move: (context, { connection, place, ...owned }) => {
    const channel = channelOf(context, owned);
    if (!channel) return refuse('not-found');
    const next = waitAgain(channel, context.now(), connection);
    return start(context, next, place, () => replaceChannel(context, next));
  },
  pause: (context, owned) => {
    const channel = channelOf(context, owned);
    if (!channel) return refuse('not-found');
    if (channel.state === 'waiting') return refuse('waiting');
    if (channel.state === 'open') replaceChannel(context, { ...channel, state: 'paused' });
    return true;
  },
  close: (context, owned) => {
    const { files, confirmations, now } = context;
    if (!channelOf(context, owned)) return refuse('not-found');
    const config = files.configuration;
    files.configure(
      { ...config, channels: config.channels.filter((c) => c.id !== owned.id) },
      now()
    );
    confirmations.cancel(owned.id);
    return true;
  },
  'connection-add': ({ files, now }, { name, owner, program, by, membership }) => {
    const id = randomUUID();
    const own = program === 'own' ? newKey() : null;
    const connection: Connection = {
      id,
      name,
      owner,
      program,
      by,
      ...(membership && { membership }),
      settings: {},
      account: null,
      ...(own && { keyHash: own.keyHash }),
      enabled: true,
      held: null,
    };
    const config = files.configuration;
    files.configure({ ...config, connections: [...config.connections, connection] }, now());
    return { connection: id, key: own?.key ?? null };
  },
  'connection-stop': async (context, { id }) => {
    if (!connectionOf(context, id)) return refuse('not-found');
    await context.stop(id);
    return true;
  },
  'connection-go': (context, { id }) => {
    context.go(id);
    return true;
  },
  'connection-settings': (context, { id, name, enabled }) => {
    const connection = connectionOf(context, id);
    if (!connection) return refuse('not-found');
    if (connection.enabled !== enabled)
      return change(context, id, (current) => ({ ...current, name, enabled }));
    if (connection.name !== name) replaceConnection(context, { ...connection, name });
    return true;
  },
  'connection-account': (context, { id }) => {
    if (!connectionOf(context, id)) return refuse('not-found');
    if (!context.isStopped(id)) return refuse('changed');
    const { files, confirmations, now } = context;
    const config = files.configuration;
    files.configure(
      {
        ...config,
        connections: config.connections.map((c) =>
          c.id === id ? { ...c, account: null, held: null } : c
        ),
        channels: config.channels.map((c) => {
          if (!isProgramChannel(c) || c.ends[0].connection !== id) return c;
          confirmations.cancel(c.id);
          return waitAgain(c, now());
        }),
      },
      now(),
      id
    );
    return true;
  },
  'connection-key': (context, { id, by, membership }) => {
    if (connectionOf(context, id)?.program !== 'own') return refuse('not-found');
    const { key, keyHash } = newKey();
    const changed = change(context, id, (current) => ({
      ...current,
      keyHash,
      by,
      membership,
    }));
    return changed === true ? { key } : changed;
  },
  'connection-key-end': (context, { id, keyId }) => {
    const connection = connectionOf(context, id);
    if (connection?.program !== 'own') return refuse('not-found');
    // An answer can be lost. A repeat succeeds, and it never ends the key that came after.
    return keyIdOf(connection) !== keyId || change(context, id, withoutKey);
  },
  'connection-retry': (context, { id }) => {
    const connection = connectionOf(context, id);
    if (!connection) return refuse('not-found');
    if (connection.held === null) return true;
    return change(context, id, (current) => ({ ...current, held: null }));
  },
  'connection-remove': (context, { id }) => {
    if (!connectionOf(context, id)) return refuse('not-found');
    if (!context.isStopped(id)) return refuse('changed');
    const { files, confirmations, now } = context;
    const { channels, connections, ...config } = files.configuration;
    files.configure(
      {
        ...config,
        connections: connections.filter((c) => c.id !== id),
        channels: channels.filter((c) => {
          if (!isProgramChannel(c) || c.ends[0].connection !== id) return true;
          confirmations.cancel(c.id);
          return false;
        }),
      },
      now()
    );
    return true;
  },
};

/** Runs one command in the extension worker. Core sends them one after the other. */
export async function runManagement<K extends keyof ManagementCalls>(
  context: ManagementContext,
  op: K,
  input: ManagementCalls[K]['input']
): Promise<ManagementCalls[K]['output']> {
  return await commands[op](context, input);
}
