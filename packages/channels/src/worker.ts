import { isDeepStrictEqual } from 'node:util';
import { parentPort, workerData } from 'node:worker_threads';
import type { ChannelSend } from '@openkit/protocol/channel';
import { ChannelFiles } from './files.js';
import type { Session } from './history.js';
import { Incoming } from './incoming.js';
import { Outgoing } from './outgoing.js';
import { ProgramRuntime } from './program-runtime.js';
import type { Connection } from './records.js';
import { Sessions } from './sessions.js';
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

function allowed({ keyHash: _, ...connection }: Connection, signal?: AbortSignal) {
  return ask<boolean>(core, { op: 'allowed', connection }, 5000, signal);
}

const proofItem = (binding: string) => `confirmation:${binding}`;

/** Only a live challenge or the exact recent input can authorize a Token-free reply. */
function fixedText(connection: string, claim: NonNullable<Session['open']>, now: number) {
  if (claim.channel !== null) {
    const channel = files.configuration.channels.find(
      (c) => c.id === claim.channel && c.connection === connection && c.binding === claim.binding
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

async function next(
  connection: string,
  session: string,
  signal: AbortSignal
): Promise<ChannelSend | null | 'wait'> {
  const now = Date.now();
  incoming.expire(now);
  const outgoing = new Outgoing(connection, files, sessions);
  for (const channel of files.configuration.channels) {
    if (channel.connection === connection && confirmations.outgoing(channel, now)) {
      outgoing.offer(proofItem(channel.binding), { id: channel.id, binding: channel.binding });
    }
  }
  for (const [item, reply] of incoming.replies) {
    if (reply.connection === connection && !reply.channel) outgoing.offer(item, null);
  }
  let send: ChannelSend | null | 'wait' = 'wait';
  await outgoing.attempt(session, now, async (claim) => {
    // A refused release answers this poll. Only a genuinely idle session waits for an offer.
    send = null;
    const source = files.configuration.connections.find((c) => c.id === connection);
    if (!source || !fixedText(connection, claim, Date.now())) return 'refused';
    let permitted: boolean;
    try {
      permitted = await allowed(source, signal);
    } catch {
      return 'undecided';
    }
    const live = files.configuration.connections.find((c) => c.id === connection);
    const current = files.history.last.get(connection);
    if (
      !permitted ||
      !live?.enabled ||
      live.held !== null ||
      // A display name does not change where the program can send this claim.
      !isDeepStrictEqual({ ...live, name: source.name }, source) ||
      current?.start.session !== session ||
      current.open?.out !== claim.out
    )
      return 'refused';
    if (signal.aborted) return 'undecided';
    const message = fixedText(connection, claim, Date.now());
    if (!message) return 'refused';
    send = { number: current.highest, ...message, link: null };
    return 'released';
  });
  return send;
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

const requests = new Map<number, AbortController>();
core.on('message', (command: Call<Command> | Cancel) => {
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
