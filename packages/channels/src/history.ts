import type { AgentMessage, HistoryEntry } from './records.js';

export type AgentDelivery = {
  receipt: AgentMessage;
  claim?: Extract<HistoryEntry, { state: 'claimed' }>;
  result?: Extract<HistoryEntry, { message: string; state: 'received' | 'refused' }>;
};

const MAX_PAGE_MESSAGES = 20;

type Start = Extract<HistoryEntry, { connection: string }>;
type Report = Extract<HistoryEntry, { report: number }>;
type End = Extract<HistoryEntry, { ended: true }>;
type Claim = Extract<HistoryEntry, { state: 'sending' }>;
type Result = Exclude<Extract<HistoryEntry, { out: string }>, Claim>;
type Receipt = Extract<HistoryEntry, { in: string; digest: string }>;
type Settlement = Exclude<Extract<HistoryEntry, { in: string }>, Receipt>;

export type Session = {
  start: Start;
  report?: Report;
  end?: End;
  sends: Map<number, Send>;
  highest: number;
  reported: number;
  open?: Claim;
};
export type Send = { claim: Claim; result?: Result };
export type Input = { receipt: Receipt; settlement?: Settlement };

function requireFact(condition: unknown): asserts condition {
  if (!condition) throw new Error('Inconsistent Channel message history');
}

/** Rebuild the extension's indexes from durable facts, without attempting any effect. */
export class History {
  readonly sessions = new Map<string, Session>();
  readonly last = new Map<string, Session>();
  readonly inputs = new Map<string, Input>();
  readonly attempts = new Map<string, Send[]>();
  readonly messages = new Map<string, AgentDelivery>();
  readonly pages = new Map<string, AgentDelivery[]>();
  readonly usage = new Map<string, number>();

  apply(entry: HistoryEntry) {
    if ('message' in entry) {
      const prior = this.messages.get(entry.message);
      if (entry.state === 'waiting') {
        requireFact(!prior);
        this.messages.set(entry.message, { receipt: entry });
        this.usage.set(entry.binding, (this.usage.get(entry.binding) ?? 0) + 1);
      } else {
        requireFact(prior && !prior.result);
        if (entry.state === 'claimed') {
          requireFact(!prior.claim);
          const group = this.pages.get(entry.page);
          if (group) {
            const first = group[0];
            requireFact(
              first &&
                group.length < MAX_PAGE_MESSAGES &&
                first.receipt.channel === prior.receipt.channel &&
                first.receipt.binding === prior.receipt.binding &&
                first.receipt.sender === prior.receipt.sender &&
                group.every((delivery) => !delivery.result)
            );
            group.push(prior);
          } else {
            this.pages.set(entry.page, [prior]);
          }
          prior.claim = entry;
        } else {
          requireFact(entry.state === 'refused' || prior.claim);
          prior.result = entry;
        }
      }
      return;
    }
    if ('in' in entry) {
      const input = this.inputs.get(entry.in);
      if ('digest' in entry) {
        requireFact(!input);
        this.inputs.set(entry.in, { receipt: entry });
      } else {
        requireFact(input && !input.settlement && input.receipt.state === 'arrived');
        input.settlement = entry;
      }
      return;
    }
    if ('out' in entry) {
      const [sessionId = '', serial] = entry.out.split('/');
      const session = this.sessions.get(sessionId);
      const number = Number(serial);
      requireFact(session && !session.end);
      if (entry.state === 'sending') {
        requireFact(
          !session.open &&
            number > session.highest &&
            (entry.channel === null) === (entry.binding === null)
        );
        session.highest = number;
        session.open = entry;
        const send = { claim: entry };
        session.sends.set(number, send);
        const attempts = this.attempts.get(entry.for) ?? [];
        attempts.push(send);
        this.attempts.set(entry.for, attempts);
      } else {
        const send = session.sends.get(number);
        requireFact(
          send &&
            (!send.result ||
              (send.result.state === 'unknown' && !('digest' in send.result) && 'digest' in entry))
        );
        if ('digest' in entry) {
          requireFact(number > session.reported);
          session.reported = number;
        }
        send.result = entry;
        if (session.open?.out === entry.out) delete session.open;
      }
      return;
    }
    if ('connection' in entry) {
      const prior = this.last.get(entry.connection);
      requireFact(
        !this.sessions.has(entry.session) &&
          (!prior || prior.end) &&
          entry.replaces === (prior?.start.session ?? null)
      );
      const next: Session = { start: entry, sends: new Map(), highest: 0, reported: 0 };
      this.sessions.set(entry.session, next);
      this.last.set(entry.connection, next);
      return;
    }
    const session = this.sessions.get(entry.session);
    requireFact(session && !session.end);
    if ('ended' in entry) {
      requireFact(!session.open);
      session.end = entry;
    } else {
      requireFact(
        entry.report > (session.report?.report ?? 0) && session.report?.state !== 'stopped'
      );
      session.report = entry;
    }
  }

  /** Keep the recovery proof of live sessions even when the seven-day display history expires. */
  *retained(
    now: number,
    connections: ReadonlySet<string>,
    waiting: ReadonlySet<string>
  ): Generator<HistoryEntry> {
    // Closing or changing a pair does not make an occurrence new or prove a lost response.
    for (const { receipt, claim } of this.messages.values()) {
      yield receipt;
      if (claim) yield claim;
    }
    // Replay must see the whole page before any of its members can be settled.
    for (const { result } of this.messages.values()) if (result) yield result;
    const threshold = now - 7 * 24 * 60 * 60_000;
    for (const { receipt, settlement } of this.inputs.values()) {
      if (!connections.has(receipt.in.slice(0, receipt.in.indexOf('/')))) continue;
      if (Date.parse((settlement ?? receipt).at) >= threshold || waiting.has(receipt.in)) {
        yield receipt;
        if (settlement) yield settlement;
      } else if (receipt.do === 'work') {
        // A compact work receipt still detects changed input on another binding or session.
        yield settlement
          ? {
              in: receipt.in,
              digest: receipt.digest,
              do: 'work',
              state: settlement.state,
              at: settlement.at,
            }
          : receipt;
      }
    }
    for (const session of this.sessions.values()) {
      if (!connections.has(session.start.connection)) continue;
      yield session.start;
      if (session.report && (!session.end || Date.parse(session.report.at) >= threshold))
        yield session.report;
      for (const [number, send] of session.sends) {
        const reportable =
          send.result?.state === 'unknown' &&
          !('digest' in send.result) &&
          number > session.reported;
        const current =
          !session.end &&
          (number === session.highest || number === session.reported || !send.result || reportable);
        if (
          !current &&
          !waiting.has(send.claim.for) &&
          Date.parse((send.result ?? send.claim).at) < threshold
        )
          continue;
        yield send.claim;
        if (send.result) yield send.result;
      }
      if (session.end) yield session.end;
    }
  }
}
