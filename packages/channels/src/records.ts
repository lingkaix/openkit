import { randomUUID } from 'node:crypto';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { z } from 'zod';

const id = z.string().min(1);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const instant = z.iso.datetime();
const owner = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('server') }),
  z.strictObject({ kind: z.literal('workspace'), id }),
  z.strictObject({ kind: z.literal('user'), id }),
]);

export const ConnectionSchema = z.strictObject({
  id,
  program: id,
  name: id,
  owner,
  settings: z.record(z.string(), z.json()),
  account: id.nullable(),
  keyHash: digest.optional(),
  by: id,
  /** The stay of `by` in the Workspace that owns the connection. Without it Core refuses such a connection. */
  membership: id.optional(),
  enabled: z.boolean(),
  held: z.string().nullable(),
});

export const OutsideSchema = z.strictObject({ place: id, sender: id });
const program = z.strictObject({
  kind: z.literal('program'),
  connection: id,
  outside: OutsideSchema.nullable(),
});
const inside = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('inbox'), workspaces: z.array(id).min(1).nullable() }),
  z.strictObject({ kind: z.literal('agent'), workspace: id, thread: id, target: id }),
]);
const desktop = z.strictObject({
  kind: z.literal('desktop'),
  workspace: id,
  user: id,
  membership: id,
  grant: id,
});
const pair = z.strictObject({
  id,
  binding: id,
  owner: id,
  since: instant,
});
const programChannel = pair.extend({
  state: z.enum(['waiting', 'open', 'paused']),
  ends: z.tuple([program, inside]),
});
const desktopPair = pair
  .extend({
    ends: z.tuple([desktop, desktop]),
    sendLimit: z.int().positive(),
    pausedBy: z.enum(['neither', 'first', 'second', 'both']),
  })
  .refine(
    ({ owner, ends: [a, b] }) =>
      a.user === owner &&
      a.user !== b.user &&
      a.membership !== b.membership &&
      a.grant !== b.grant &&
      a.workspace === b.workspace,
    'Invalid desktop Channel ends'
  );
export const ChannelSchema = z.union([programChannel, desktopPair]);
export type ProgramChannel = z.infer<typeof programChannel>;
export type DesktopPair = z.infer<typeof desktopPair>;
export const isProgramChannel = (channel: Channel): channel is ProgramChannel =>
  channel.ends[0].kind === 'program';

export const ConfigurationSchema = z
  .strictObject({
    version: z.literal(2),
    set: id,
    connections: z.array(ConnectionSchema),
    channels: z.array(ChannelSchema),
  })
  .superRefine(({ connections, channels }, ctx) => {
    const owners = new Map(connections.map((c) => [c.id, c.owner]));
    if (
      owners.size !== connections.length ||
      new Set(channels.map((c) => c.id)).size !== channels.length
    ) {
      ctx.addIssue({ code: 'custom', message: 'Duplicate Channel or connection identity' });
    }
    const places = new Set<string>();
    for (const channel of channels) {
      if (!isProgramChannel(channel)) continue;
      const {
        ends: [{ connection, outside }, inside],
        state,
      } = channel;
      const source = owners.get(connection);
      if (
        !source ||
        (source.kind === 'user' && channel.owner !== source.id) ||
        (source.kind === 'workspace' &&
          (inside.kind === 'agent'
            ? inside.workspace !== source.id
            : inside.workspaces?.length !== 1 || inside.workspaces[0] !== source.id))
      ) {
        ctx.addIssue({ code: 'custom', message: 'Channel outside connection ownership' });
      }
      if (state !== 'waiting' && !outside) {
        ctx.addIssue({ code: 'custom', message: 'Channel has no confirmed outside end' });
      }
      if (state !== 'open' || inside.kind !== 'agent' || !outside) continue;
      const place = JSON.stringify([connection, outside.place]);
      if (places.has(place))
        ctx.addIssue({ code: 'custom', message: 'Ambiguous Channel destination' });
      places.add(place);
    }
  });

export type Configuration = z.infer<typeof ConfigurationSchema>;
export type Connection = z.infer<typeof ConnectionSchema>;
export type Channel = z.infer<typeof ChannelSchema>;

export const HistoryHeaderSchema = z.strictObject({
  version: z.literal(2),
  set: id,
  workAfter: instant.nullable(),
});

const session = z.uuid();
const number = z.int().positive();
const at = instant;
const incoming = z.string().regex(/^[^/]+\/sha256:[a-f0-9]{64}$/u);
const out = z.string().refine((value) => {
  const [origin, attempt, extra] = value.split('/');
  return (
    extra === undefined &&
    session.safeParse(origin).success &&
    number.safeParse(Number(attempt)).success &&
    String(Number(attempt)) === attempt
  );
});
const channel = id;
const binding = id;
const inboxSource = z.strictObject({
  workspace: id,
  generation: number,
  id: z.string().regex(/^(approval|question):.+$/u),
});
export type InboxItem = z.infer<typeof inboxSource>;

/** A restore changes the release condition, never the identity used for duplicate suppression. */
export function occurrence({ workspace, id }: InboxItem) {
  return `attention:${sha256CanonicalJson({ workspace, id })}`;
}

// No request text, platform message ID, raw account, key or display diagnostic belongs here.
export const HistoryEntrySchema = z.union([
  // The waiting receipt is also the charge against this binding's shared allowance.
  z.strictObject({
    message: digest,
    channel,
    binding,
    generation: z.int().nonnegative(),
    sender: z.enum(['first', 'second']),
    senderUser: id,
    senderGrant: id,
    digest,
    state: z.literal('waiting'),
    at,
  }),
  z.strictObject({ message: digest, page: digest, state: z.literal('claimed'), at }),
  z.strictObject({ message: digest, state: z.enum(['received', 'refused']), at }),
  z.strictObject({
    session,
    connection: id,
    replaces: session.nullable(),
    digest,
    agreed: z.strictObject({
      protocolVersion: z.literal(1),
      input: z.boolean(),
      textLimit: z.int().min(160).max(4000),
    }),
    at,
  }),
  z.strictObject({
    session,
    report: number,
    digest,
    state: z.enum(['ready', 'problem', 'stopped']),
    at,
  }),
  z.strictObject({ session, ended: z.literal(true), at }),
  z.strictObject({
    in: incoming,
    digest,
    do: z.literal('work'),
    channel,
    binding,
    generation: z.int().nonnegative(),
    request: id,
    state: z.literal('arrived'),
    at,
  }),
  z.strictObject({
    in: incoming,
    digest,
    do: z.enum(['link', 'fixed']),
    state: z.literal('arrived'),
    at,
  }),
  z.strictObject({
    in: incoming,
    digest,
    do: z.literal('work'),
    state: z.enum(['started', 'refused', 'unknown']),
    at,
  }),
  z.strictObject({ in: incoming, state: z.literal('started'), answer: id, at }),
  // For a fixed input, refused means no reply is owed; it says nothing about any send outcome.
  z.strictObject({ in: incoming, state: z.enum(['refused', 'unknown']), at }),
  z
    .strictObject({
      out,
      for: id,
      channel,
      binding,
      source: inboxSource,
      state: z.literal('sending'),
      at,
    })
    .refine((claim) => claim.for === occurrence(claim.source)),
  z.strictObject({
    out,
    for: id.refine((item) => !item.startsWith('attention:')),
    channel: channel.nullable(),
    binding: binding.nullable(),
    state: z.literal('sending'),
    at,
  }),
  z.strictObject({ out, state: z.enum(['sent', 'not-sent', 'refused', 'unknown']), digest, at }),
  z.strictObject({ out, state: z.enum(['withheld', 'unknown', 'not-sent']), at }),
]);

export type HistoryEntry = z.infer<typeof HistoryEntrySchema>;
export type HistoryHeader = z.infer<typeof HistoryHeaderSchema>;
export type AgentMessage = Extract<HistoryEntry, { state: 'waiting' }>;

/** The start of the present state. It never goes back, also when the clock does. */
export const sinceNow = ({ since }: Channel, now: number) =>
  new Date(Math.max(now, Date.parse(since))).toISOString();

/**
 * Starts the confirmation of a Channel again. While a Channel waits, `since` stands for this one
 * confirmation, so it is always later than every earlier start of this Channel.
 */
export function waitAgain(
  channel: ProgramChannel,
  now: number,
  connection = channel.ends[0].connection
): ProgramChannel {
  const since = sinceNow(channel, Math.max(now, Date.parse(channel.since) + 1));
  return {
    ...channel,
    binding: randomUUID(),
    ends: [{ kind: 'program', connection, outside: null }, channel.ends[1]],
    state: 'waiting',
    since,
  };
}
