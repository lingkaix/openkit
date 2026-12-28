import type { ChannelFiles } from './files.js';
import type { History, Session } from './history.js';
import { type InboxItem, isProgramChannel } from './records.js';
import type { Sessions } from './sessions.js';

type Claim = NonNullable<Session['open']>;
type Candidate = {
  item: string;
  target: { id: string; binding: string; source?: InboxItem } | null;
};
type Release = 'released' | 'refused' | 'undecided' | 'cancelled';
const pauses = [60_000, 300_000, 1_800_000];

/** Neither a new binding nor a restored generation makes a possible delivery safe to repeat. */
function availableAt(history: History, { item, target }: Candidate) {
  let failures = 0;
  let retryAt = 0;
  for (const { claim, result } of history.attempts.get(item) ?? []) {
    if (claim.channel !== (target?.id ?? null)) continue;
    if (result?.state === 'withheld') {
      retryAt = Math.max(retryAt, Date.parse(result.at) + 60_000);
      continue;
    }
    if (result?.state !== 'not-sent') return Infinity;
    // An orderly stop returns an unconsumed send without charging a retry.
    if (!('digest' in result)) continue;
    retryAt = Math.max(retryAt, Date.parse(result.at) + (pauses[failures++] ?? Infinity));
  }
  return retryAt;
}

/** One connection. Only the order of ready Workspaces survives a selection, never a candidate list. */
export class Outgoing {
  private readonly turns = new Set<string | null>();
  private checking = false;
  private pause: { out: string; until: number } | undefined;
  retryAt = Infinity;

  constructor(
    private readonly connection: string,
    private readonly files: ChannelFiles,
    private readonly sessions: Sessions,
    private readonly candidates: (now: number) => Iterable<Candidate>
  ) {}

  private refresh(now: number, tried?: string | null) {
    const ready = new Map<string | null, Candidate>();
    this.retryAt = Infinity;
    for (const candidate of this.candidates(now)) {
      const group = candidate.target?.source?.workspace ?? null;
      if (ready.has(group)) continue;
      const when = availableAt(this.files.history, candidate);
      if (when <= now) ready.set(group, candidate);
      else this.retryAt = Math.min(this.retryAt, when);
    }
    for (const group of this.turns)
      if (!ready.has(group) || group === tried) this.turns.delete(group);
    for (const group of ready.keys()) if (group !== tried) this.turns.add(group);
    if (tried !== undefined && ready.has(tried)) this.turns.add(tried);
    for (const group of this.turns) return ready.get(group);
  }

  /** A queued fixed reply can outlive its account. Check its receipt after the claim. */
  private closedReply(item: string, now: number) {
    const input = this.files.history.inputs.get(item);
    if (!input) return false;
    const { receipt, settlement } = input;
    if (!item.startsWith(`${this.connection}/`)) return true;
    if (receipt.do === 'fixed') return !!settlement || now - Date.parse(receipt.at) > 300_000;
    if (receipt.do !== 'work' || receipt.state !== 'arrived') return false;
    return !this.files.configuration.channels.some(
      (c) =>
        isProgramChannel(c) &&
        c.ends[0].connection === this.connection &&
        c.id === receipt.channel &&
        c.binding === receipt.binding &&
        c.state === 'open'
    );
  }

  /** Sessions owns the poll deadline. Completing a check wakes the current poll, even after cancellation. */
  async attempt(
    session: string,
    clock: () => number,
    release: (claim: Claim, timeout: number) => Promise<Release>
  ) {
    if (this.checking) return 'later';
    this.retryAt = Infinity;
    const now = clock();
    const current = this.sessions.current(this.connection, session, now);
    if ('code' in current || current.report?.state === 'stopped') return false;
    const repeated = current.open;
    let claim = repeated;
    if (!claim) {
      const candidate = this.refresh(now);
      if (!candidate) return false;
      const next = this.sessions.claim(
        this.connection,
        session,
        candidate.item,
        candidate.target,
        now
      );
      if (!next || 'code' in next) return false;
      claim = next;
    }
    const limit = Date.parse(claim.at) + 300_000;
    const paused = this.pause?.out === claim.out ? this.pause : undefined;
    if (paused && now < paused.until) {
      this.retryAt = paused.until;
      return false;
    }
    this.checking = true;
    try {
      let decision: Release;
      if (paused && now >= limit) decision = 'undecided';
      else if (this.closedReply(claim.for, now)) decision = 'refused';
      else
        decision = await release(
          claim,
          repeated && now < limit ? Math.min(5000, limit - now) : 5000
        );
      if (this.files.history.last.get(this.connection)?.open?.out !== claim.out) return false;
      const end = clock();
      this.pause = undefined;
      if (decision === 'released') return true;
      if (repeated && decision === 'cancelled') return false;
      if (repeated && decision === 'undecided' && end < limit) {
        this.pause = { out: claim.out, until: Math.min(end + 5000, limit) };
        return false;
      }
      this.files.append({
        out: claim.out,
        state: repeated ? 'unknown' : 'withheld',
        at: new Date(end).toISOString(),
      });
      return false;
    } finally {
      this.checking = false;
      this.refresh(clock(), 'source' in claim ? claim.source.workspace : null);
      this.sessions.offer(this.connection);
    }
  }
}
