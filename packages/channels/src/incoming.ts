import { randomUUID } from 'node:crypto';
import {
  CHANNEL_TEXT_LIMIT,
  type ChannelError,
  type ChannelRequest,
} from '@openkit/protocol/channel';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { type Confirmations, isLinkCode } from './confirmation.js';
import type { ChannelFiles } from './files.js';
import { type ProgramChannel as Channel, isProgramChannel } from './records.js';

type Message = Extract<ChannelRequest, { method: 'message' }>['params'];
type Outcome = { started: string } | 'refused' | 'busy' | 'later' | 'unknown';
type Submission = {
  channel: Channel;
  generation: number;
  request: string;
  message: string;
  place: string;
  sender: string;
  text: string;
};
const later: ChannelError = { code: -32004, message: 'later', data: { retryAfterSeconds: 1 } };
const conflict: ChannelError = { code: -32005, message: 'id_conflict', data: { field: 'id' } };
const completed: { code?: never } = {};

/** Only the short-lived reply is in memory. All sends, including these replies, need a claim. */
export type FixedReply = {
  connection: string;
  place: string;
  text: string;
  until: number;
  channel?: string;
  binding?: string;
};

export class Incoming {
  readonly replies = new Map<string, FixedReply>();
  private readonly recent = new Map<string, number>();
  private readonly pending = new Map<
    string,
    { digest: string; result: Promise<ChannelError | typeof completed> }
  >();

  constructor(
    private readonly files: ChannelFiles,
    private readonly confirmations: Confirmations,
    private readonly generation: (channel: Channel) => Promise<number | null>,
    private readonly submit: (work: Submission) => Promise<Outcome>
  ) {}

  expire(now: number) {
    for (const [key, reply] of this.replies) if (reply.until < now) this.replies.delete(key);
    for (const [route, until] of this.recent) if (until <= now) this.recent.delete(route);
  }

  /** The caller authenticated the current session. Arrival identity outlives every such session. */
  receive(connection: string, message: Message, now: number) {
    const { id, place, sender, text, time } = message;
    const key = `${connection}/sha256:${sha256Hex(id)}`;
    const digest = `sha256:${sha256CanonicalJson({ place, sender, text, time })}`;
    const active = this.pending.get(key);
    if (active) return active.digest === digest ? active.result : Promise.resolve(conflict);
    const result = this.handle(connection, message, key, digest, now).finally(() =>
      this.pending.delete(key)
    );
    this.pending.set(key, { digest, result });
    return result;
  }

  private async handle(
    connection: string,
    message: Message,
    key: string,
    digest: string,
    now: number
  ) {
    const { place, sender, text, time } = message;
    const at = new Date(now).toISOString();
    const input = this.files.history.inputs.get(key);
    const original = input?.receipt;
    if (original && original.digest !== digest) return conflict;
    if (input?.settlement || (original && original.state !== 'arrived')) return completed;
    const arrival = original ? Date.parse(original.at) : now;
    if (original && original.do !== 'work') {
      if (now - arrival > 300_000 || this.replies.has(key)) return completed;
      if (this.files.history.attempts.has(key)) return completed;
    }
    const channels = this.files.configuration.channels
      .filter(isProgramChannel)
      .filter(
        (c) =>
          c.state === 'open' &&
          c.ends[0].connection === connection &&
          c.ends[0].outside?.place === place &&
          c.ends[0].outside.sender === sender
      );
    const target = channels.find((c) => c.ends[1].kind === 'agent');
    const reply = (sentence: string, route?: Channel) => {
      this.replies.set(key, {
        connection,
        place,
        text: sentence,
        until: arrival + 300_000,
        ...(route && { channel: route.id, binding: route.binding }),
      });
    };
    const unknown = () => {
      this.files.append({ in: key, state: 'unknown', at });
      reply('OpenKit cannot confirm what happened. Check the Thread in the App.');
      return completed;
    };
    if (
      original?.do === 'work' &&
      (!target ||
        target.id !== original.channel ||
        target.binding !== original.binding ||
        now - Date.parse(original.at) > 300_000)
    )
      return unknown();
    if (original?.do === 'link' || (!original && isLinkCode(text))) {
      if (!original) this.files.append({ in: key, digest, do: 'link', state: 'arrived', at });
      this.confirmations.receive(connection, { place, sender }, text, now);
      return completed;
    }
    const textProblem =
      Array.from(text).length > CHANNEL_TEXT_LIMIT
        ? 'Your message is too long. Send at most 4,000 characters.'
        : text.trim() === ''
          ? 'OpenKit reads only text. Send a message with words.'
          : null;
    const written = Date.parse(time);
    const recovery = this.files.workAfter;
    const beforeRecovery = recovery !== null && written < Date.parse(recovery);
    if (
      (original && original.do !== 'work') ||
      !target ||
      textProblem !== null ||
      beforeRecovery ||
      written < Date.parse(target.since)
    ) {
      if (original?.do === 'work') return unknown();
      if (!original) this.files.append({ in: key, digest, do: 'fixed', state: 'arrived', at });
      const route = `${connection}/${place}`;
      if (textProblem && channels.length > 0) {
        reply(textProblem);
      } else if ((this.recent.get(route) ?? 0) <= now) {
        this.recent.set(route, now + 3_600_000);
        if (!target) reply('This place is not connected to an agent. Open My channels in the App.');
        else if (beforeRecovery) reply(`Please send this again after ${recovery}.`);
        else reply('This message predates the current Channel. Send it again to start work.');
      }
      return completed;
    }
    const generation = await this.generation(target);
    if (generation === null) return later;
    const current = this.files.configuration.channels.find((c) => c.id === target.id);
    if (
      !current ||
      !isProgramChannel(current) ||
      current.state !== 'open' ||
      current.binding !== target.binding ||
      current.since !== target.since
    )
      return original ? unknown() : later;
    if (original && generation !== original.generation) return unknown();
    const request = original?.request ?? randomUUID();
    if (!original)
      this.files.append({
        in: key,
        digest,
        do: 'work',
        channel: target.id,
        binding: target.binding,
        generation,
        request,
        state: 'arrived',
        at,
      });
    const result = await this.submit({
      channel: target,
      generation,
      request,
      message: message.id,
      place,
      sender,
      text,
    });
    if (result === 'later') return later;
    if (result === 'unknown') return unknown();
    if (typeof result === 'object')
      this.files.append({ in: key, state: 'started', answer: result.started, at });
    else {
      this.files.append({ in: key, state: 'refused', at });
      reply(
        result === 'busy'
          ? 'The agent is still working on your last message. Please send this again later.'
          : 'OpenKit refused this message. Check the Channel in the App.',
        target
      );
    }
    return completed;
  }
}
