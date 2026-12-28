import { isDeepStrictEqual } from 'node:util';
import { parentPort, workerData } from 'node:worker_threads';
import type { ChannelSend } from '@openkit/protocol/channel';
import { ChannelFiles } from './files.js';
import type { Session } from './history.js';
import { Inbox, type InboxItem } from './inbox.js';
import { Incoming } from './incoming.js';
import { Outgoing } from './outgoing.js';
import { notice } from './outgoing-text.js';
import { ProgramRuntime } from './program-runtime.js';
import { type Connection, isProgramChannel, occurrence, type ProgramChannel } from './records.js';
import { type Selection, Sessions } from './sessions.js';
import { answer, ask, type Call, type Cancel, type Command } from './worker-link.js';

if (!parentPort || typeof workerData !== 'string') throw new Error('Missing Channel worker owner');
const core = parentPort;
const files = new ChannelFiles(workerData, Date.now());
const sessions = new Sessions(files, Date.now());
const { confirmations } = sessions;
// Inbox connections cannot submit work, even if an agent record is present in the files.
const incoming = new Incoming(
  files,
  confirmations,
  async () => null,
  async () => 'refused'
);

function allowed({ keyHash: _, ...connection }: Connection, timeout = 5000) {
  return ask<boolean>(core, { op: 'allowed', connection }, timeout);
}

const proofItem = (binding: string) => `confirmation:${binding}`;

/** Only a live challenge or the exact recent input can authorize a Token-free reply. */
function fixedText(connection: string, claim: NonNullable<Session['open']>, now: number) {
  if (claim.channel !== null) {
    const channel = files.configuration.channels.find(
      (c): c is ProgramChannel =>
        isProgramChannel(c) &&
        c.id === claim.channel &&
        c.ends[0].connection === connection &&
        c.binding === claim.binding
    );
    if (!channel || claim.for !== proofItem(channel.binding)) return null;
    return confirmations.outgoing(channel, now);
  }
  const reply = incoming.replies.get(claim.for);
  const input = files.history.inputs.get(claim.for);
  if (
    !reply ||
    reply.connection !== connection ||
    reply.channel ||
    reply.until < now ||
    input?.receipt.do !== 'fixed' ||
    input.settlement
  )
    return null;
  return { place: reply.place, text: reply.text };
}

function* candidates(connection: string, now: number) {
  incoming.expire(now);
  for (const channel of files.configuration.channels) {
    if (!isProgramChannel(channel) || channel.ends[0].connection !== connection) continue;
    const target = { id: channel.id, binding: channel.binding };
    if (confirmations.outgoing(channel, now)) yield { item: proofItem(channel.binding), target };
    if (channel.state === 'open' && channel.ends[1].kind === 'inbox')
      for (const source of inbox.items(channel))
        yield { item: occurrence(source), target: { ...target, source } };
  }
  for (const [item, reply] of incoming.replies) {
    if (reply.connection === connection && !reply.channel) yield { item, target: null };
  }
}

const deliveries = new Map<string, Outgoing>();
const checked = new WeakSet<AbortSignal>();

async function next(connection: string, session: string, signal: AbortSignal): Promise<Selection> {
  let outgoing = deliveries.get(connection);
  if (!outgoing) {
    outgoing = new Outgoing(connection, files, sessions, (now) => candidates(connection, now));
    deliveries.set(connection, outgoing);
  }
  let send: ChannelSend | null = null;
  // Disconnect stops the poll, not the bounded check that still owns this connection.
  const result = await outgoing.attempt(session, Date.now, async (claim, timeout) => {
    const source = files.configuration.connections.find((c) => c.id === connection);
    if (!source) return 'refused';
    const item = 'source' in claim ? claim.source : null;
    const channel = item
      ? files.configuration.channels.find(
          (c): c is ProgramChannel =>
            isProgramChannel(c) &&
            c.ends[0].connection === connection &&
            c.id === claim.channel &&
            c.binding === claim.binding &&
            c.state === 'open' &&
            c.ends[1].kind === 'inbox'
        )
      : undefined;
    if (item && !channel) return 'refused';
    let permission: { link: string | null } | null;
    try {
      if (channel && item) {
        if (inbox.superseded(channel, item)) return 'refused';
        permission = await ask<{ link: string | null } | null>(
          core,
          { op: 'release', channel, item },
          timeout
        );
      } else {
        if (!fixedText(connection, claim, Date.now())) return 'refused';
        permission = (await allowed(source, timeout)) ? { link: null } : null;
      }
    } catch {
      return 'undecided';
    }
    const live = files.configuration.connections.find((c) => c.id === connection);
    const current = files.history.last.get(connection);
    if (
      !permission ||
      !live?.enabled ||
      live.held !== null ||
      // A display name does not change where the program can send this claim.
      !isDeepStrictEqual({ ...live, name: source.name }, source) ||
      current?.start.session !== session ||
      current.end ||
      current.report?.state === 'stopped' ||
      current.open?.out !== claim.out
    )
      return 'refused';
    if (channel && item) {
      const active = files.configuration.channels.find((c) => c.id === channel.id);
      if (
        !channel.ends[0].outside ||
        !isDeepStrictEqual(active, channel) ||
        inbox.superseded(channel, item)
      )
        return 'refused';
      if (signal.aborted) return 'cancelled';
      send = {
        number: current.highest,
        place: channel.ends[0].outside.place,
        ...notice('OpenKit needs your attention.', permission.link, current.start.agreed.textLimit),
      };
      return 'released';
    }
    const message = fixedText(connection, claim, Date.now());
    if (!message) return 'refused';
    if (signal.aborted) return 'cancelled';
    send = { number: current.highest, ...message, link: null };
    return 'released';
  });
  if (signal.aborted || result === 'later') return null;
  if (send) return send;
  if (!checked.has(signal)) {
    checked.add(signal);
    void inbox.wake(connection);
  }
  return Number.isFinite(outgoing.retryAt) ? { retryAt: outgoing.retryAt } : null;
}

const runtime = new ProgramRuntime(
  {
    files,
    sessions,
    incoming,
    next,
    reconcile: () => ask<void>(core, { op: 'reconcile' }, 20_000),
  },
  allowed
);

const inbox = new Inbox(
  () => files.configuration,
  {
    workspaces: (channel, signal) =>
      ask<string[]>(core, { op: 'workspaces', channel }, 5000, signal),
    attention: (channel, workspace, signal) =>
      ask<InboxItem[]>(core, { op: 'attention', channel, workspace }, 5000, signal),
  },
  (connection) => sessions.offer(connection)
);
const wake = () => {
  void inbox.wake();
};
const configured = files.onConfigured;
files.onConfigured = () => {
  configured?.();
  for (const id of deliveries.keys())
    if (!files.configuration.connections.some((c) => c.id === id)) deliveries.delete(id);
  wake();
};
setInterval(wake, 60_000).unref();
wake();

const requests = new Map<number, AbortController>();
core.on('message', (command: Call<Command> | Cancel | { op: 'wake' }) => {
  if (command.op === 'wake') return wake();
  if (command.op === 'cancel') {
    requests.get(command.id)?.abort();
    return;
  }
  void answer(command.reply, async () => {
    switch (command.op) {
      case 'authenticate':
        return (await runtime.authenticate(command.key)) !== null;
      case 'request': {
        const request = new AbortController();
        requests.set(command.id, request);
        command.reply.once('close', () => request.abort());
        try {
          return await runtime.request(command.key, command.frame, request.signal);
        } finally {
          requests.delete(command.id);
        }
      }
      case 'manage':
        return runtime.manage(command.name, command.input);
    }
  });
});
