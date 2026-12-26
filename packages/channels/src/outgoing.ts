import type { ChannelFiles } from './files.js';
import type { History, Session } from './history.js';
import type { Sessions } from './sessions.js';

type Claim = NonNullable<Session['open']>;
type Destination = { id: string; binding: string } | null;
type Release = 'released' | 'refused' | 'undecided';
const pauses = [60_000, 300_000, 1_800_000];

/** An item is scoped to its Channel. A new binding never makes a possibly delivered item safe to resend. */
function available(history: History, item: string, target: Destination, now: number) {
  let failures = 0;
  let retryAt = 0;
  for (const { claim, result } of history.attempts.get(item) ?? []) {
    if (claim.channel !== (target?.id ?? null)) continue;
    if (result?.state === 'withheld') continue;
    if (result?.state !== 'not-sent') return false;
    // An orderly stop returns an unconsumed send without charging a retry.
    if (!('digest' in result)) continue;
    const pause = pauses[failures++];
    if (pause === undefined) return false;
    retryAt = Date.parse(result.at) + pause;
  }
  return now >= retryAt;
}

/** One connection. Each Workspace offers its own results without waiting for the others. */
export class Outgoing {
  private readonly waiting = new Map<string, { item: string; target: Destination }>();
  private checking: string | undefined;
  private deferred: string | undefined;
  constructor(
    private readonly connection: string,
    private readonly files: ChannelFiles,
    private readonly sessions: Sessions
  ) {}

  offer(item: string, target: Destination) {
    this.waiting.set(JSON.stringify([target?.id, item]), { item, target });
  }

  withdraw(item: string, channel: string | null) {
    this.waiting.delete(JSON.stringify([channel, item]));
  }

  /** The queue can outlive a change of account. Re-read the original receipt after the claim. */
  private closedReply(item: string, now: number): boolean {
    const input = this.files.history.inputs.get(item);
    if (!input) return false;
    const { receipt, settlement } = input;
    if (!item.startsWith(`${this.connection}/`)) return true;
    if (receipt.do === 'fixed')
      return settlement !== undefined || now - Date.parse(receipt.at) > 300_000;
    if (receipt.do !== 'work' || receipt.state !== 'arrived') return false;
    return !this.files.configuration.channels.some(
      (c) =>
        c.connection === this.connection &&
        c.id === receipt.channel &&
        c.binding === receipt.binding &&
        c.state === 'open'
    );
  }

  /** The caller has checked the outcome with Sessions.poll. Only Core may perform the final release. */
  async attempt(session: string, now: number, release: (claim: Claim) => Promise<Release>) {
    const current = this.sessions.current(this.connection, session, now);
    if ('code' in current || current.report?.state === 'stopped') return false;
    if (this.checking === session) return 'later';
    const repeated = !!current.open;
    let claim = current.open;
    if (!claim) {
      // Rotate at selection time: another Workspace may have answered since the held check.
      if (this.deferred) {
        const held = this.waiting.get(this.deferred);
        if (held) {
          this.waiting.delete(this.deferred);
          this.waiting.set(this.deferred, held);
        }
        this.deferred = undefined;
      }
      for (const { item, target } of this.waiting.values()) {
        if (!available(this.files.history, item, target, now)) continue;
        const next = this.sessions.claim(this.connection, session, item, target, now);
        if (!next || 'code' in next) return false;
        claim = next;
        break;
      }
    }
    if (!claim) return false;
    this.checking = session;
    let decision: Release;
    try {
      decision = this.closedReply(claim.for, now) ? 'refused' : await release(claim);
    } finally {
      if (this.checking === session) this.checking = undefined;
    }
    if (decision === 'released') return true;
    // A change of session, stop, report or another poll can already have closed this claim.
    if (this.files.history.last.get(this.connection)?.open?.out !== claim.out) return false;
    if (repeated && decision === 'undecided') return false;
    this.files.append({
      out: claim.out,
      state: repeated ? 'unknown' : 'withheld',
      at: new Date(now).toISOString(),
    });
    if (decision === 'refused') this.withdraw(claim.for, claim.channel);
    else this.deferred = JSON.stringify([claim.channel, claim.for]);
    return false;
  }
}
