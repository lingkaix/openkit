import { randomBytes } from 'node:crypto';
import { type ProgramChannel as Channel, OutsideSchema } from './records.js';

type Outside = NonNullable<Channel['ends'][0]['outside']>;

export function isLinkCode(text: string) {
  return /^okc_[\w-]{22}$/u.test(text);
}
type Proof = {
  channel: string;
  binding: string;
  owner: string;
  connection: string;
  code: string;
  expires: number;
  direction: 'incoming' | 'outgoing';
  outside: Outside | null;
};

/** Challenges belong to one signed-in owner and one waiting binding. A restart forgets them all. */
export class Confirmations {
  private readonly pending = new Map<string, Proof>();
  private readonly sent = new Map<string, number[]>();

  issue(channel: Channel, now: number, destination?: string) {
    if (channel.state !== 'waiting') throw new Error('Channel is not waiting for confirmation');
    if (destination !== undefined) {
      if (!destination) throw new Error('A send-only confirmation needs a destination.');
      const recent = (this.sent.get(channel.owner) ?? []).filter((at) => at > now - 3_600_000);
      if (recent.length >= 5) throw new Error('Too many confirmation messages this hour');
      this.sent.set(channel.owner, [...recent, now]);
    }
    const proof: Proof = {
      channel: channel.id,
      binding: channel.binding,
      owner: channel.owner,
      connection: channel.ends[0].connection,
      code: `okc_${randomBytes(16).toString('base64url')}`,
      expires: now + 600_000,
      direction: destination === undefined ? 'incoming' : 'outgoing',
      // A send-only program has one recipient identity, not a separate inbound sender.
      outside: destination === undefined ? null : { place: destination, sender: destination },
    };
    this.pending.set(channel.id, proof);
    return proof.direction === 'incoming' ? proof.code : null;
  }

  /** An incoming code records a candidate, never authority. Its first sender cannot be replaced. */
  receive(connection: string, outside: Outside, text: string, now: number) {
    for (const proof of this.pending.values()) {
      if (
        proof.connection !== connection ||
        proof.direction !== 'incoming' ||
        proof.expires <= now ||
        proof.outside ||
        proof.code !== text
      )
        continue;
      // Only a pair that can become the stored end may occupy the first sender's place.
      const candidate = OutsideSchema.safeParse(outside);
      if (!candidate.success) return false;
      proof.outside = candidate.data;
      return true;
    }
    return false;
  }

  private current(channel: Channel, now: number) {
    const proof = this.pending.get(channel.id);
    if (proof && proof.expires <= now) this.pending.delete(channel.id);
    else if (
      proof &&
      channel.state === 'waiting' &&
      proof.binding === channel.binding &&
      proof.owner === channel.owner &&
      proof.connection === channel.ends[0].connection
    )
      return proof;
    return undefined;
  }

  /** A code can be live before any sender has presented it. Never expose the code in a view. */
  waitingEnd(channel: Channel, now: number) {
    const proof = this.current(channel, now);
    return {
      outside: proof?.outside ? { ...proof.outside } : null,
      expiresAt: proof ? new Date(proof.expires).toISOString() : null,
    };
  }

  candidate(channel: Channel, now: number) {
    return this.waitingEnd(channel, now).outside;
  }

  /** Read again on release so an expired, cancelled or replaced code cannot leave a waiting poll. */
  outgoing(channel: Channel, now: number) {
    const proof = this.current(channel, now);
    if (proof?.direction !== 'outgoing' || !proof.outside) return null;
    return { place: proof.outside.place, text: `Your OpenKit confirmation code is ${proof.code}.` };
  }

  confirm(channel: Channel, owner: string, answer: Outside | string, now: number): Outside | null {
    const proof = this.current(channel, now);
    if (!proof?.outside || proof.owner !== owner) return null;
    if (
      proof.direction === 'outgoing'
        ? answer !== proof.code
        : typeof answer === 'string' ||
          answer.place !== proof.outside.place ||
          answer.sender !== proof.outside.sender
    )
      return null;
    this.pending.delete(channel.id);
    return proof.outside;
  }

  /** A new session must not ask a person for the wrong kind of answer. */
  acceptDirection(connection: string, input: boolean) {
    const direction = input ? 'incoming' : 'outgoing';
    for (const [id, proof] of this.pending) {
      if (proof.connection === connection && proof.direction !== direction) this.pending.delete(id);
    }
  }

  cancel(channel: string) {
    this.pending.delete(channel);
  }
}
