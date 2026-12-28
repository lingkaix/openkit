import {
  CHANNEL_PROTOCOL_VERSION,
  CHANNEL_TEXT_LIMIT,
  type ChannelError,
  type ChannelRequest,
  type ChannelSend,
} from '@openkit/protocol/channel';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { Confirmations } from './confirmation.js';
import type { ChannelFiles } from './files.js';
import type { Session } from './history.js';
import { terminalProblem } from './programs/terminal-problem.js';
import { type Connection, type InboxItem, isProgramChannel, waitAgain } from './records.js';

export type Selection = ChannelSend | { retryAt: number } | null;

type Params<M extends ChannelRequest['method']> = Extract<ChannelRequest, { method: M }>['params'];
const timestamp = (now: number) => new Date(now).toISOString();
const digest = (value: unknown) => `sha256:${sha256CanonicalJson(value)}`;
const conflict = (field: string): ChannelError => ({
  code: -32005,
  message: 'id_conflict',
  data: { field },
});

/** The first report is authoritative. An earlier release may still have a late, truthful result. */
function recordResult(
  files: ChannelFiles,
  session: Session,
  { after, outcome }: Params<'next'>,
  now: number
): ChannelError | undefined {
  if (after === 0) return session.reported === 0 ? undefined : conflict('after');
  const send = session.sends.get(after);
  if (after < session.reported || !send || !outcome) return conflict('after');
  const proof = digest(outcome);
  if (send.result && 'digest' in send.result) {
    return send.result.digest === proof ? undefined : conflict('outcome');
  }
  if (send.result && send.result.state !== 'unknown') return conflict('after');
  files.append({ out: send.claim.out, state: outcome.result, digest: proof, at: timestamp(now) });
  return undefined;
}

export class Sessions {
  readonly confirmations = new Confirmations();
  private readonly seen = new Map<string, number>();
  private readonly waiting = new Map<string, { cancel(): void; offer(): void }>();

  constructor(
    private readonly files: ChannelFiles,
    now: number
  ) {
    const official = new Set(
      files.configuration.connections.filter((c) => c.program !== 'own').map((c) => c.id)
    );
    for (const [connection, session] of files.history.last) {
      if (session.end) continue;
      if (session.report?.state === 'stopped') this.closeUnreported(session, now);
      if (official.has(connection)) this.end(connection, now);
      else this.seen.set(session.start.session, now);
    }
  }

  private closeUnreported(session: Session, now: number) {
    if (session.open)
      this.files.append({
        out: session.open.out,
        state: session.report?.state === 'stopped' ? 'not-sent' : 'unknown',
        at: timestamp(now),
      });
  }

  end(connection: string, now: number) {
    const current = this.files.history.last.get(connection);
    if (!current || current.end) return;
    this.closeUnreported(current, now);
    const { session } = current.start;
    this.files.append({ session, ended: true, at: timestamp(now) });
    this.waiting.get(session)?.cancel();
    this.seen.delete(session);
  }

  private active(session: Session, now: number) {
    const id = session.start.session;
    return (
      !session.end &&
      session.report?.state !== 'stopped' &&
      (this.waiting.has(id) || now - (this.seen.get(id) ?? now) < 90_000)
    );
  }

  /** A last agreement describes the form even when no current session can accept a code. */
  availability(connection: Connection, now: number) {
    const last = this.files.history.last.get(connection.id);
    const ready =
      connection.enabled &&
      connection.held === null &&
      !!last &&
      this.active(last, now) &&
      (last.report?.state === 'ready' ||
        (connection.program === 'own' && connection.account === null && last.report === undefined));
    return { ready, input: last?.start.agreed.input ?? null };
  }

  initialize(connection: string, params: Params<'initialize'>, now: number, assigned?: string) {
    const { session, replaces, capabilities } = params;
    if (assigned !== undefined && assigned !== session)
      return { code: -32602, message: 'Invalid params', data: { field: 'session' } } as const;
    const known = this.files.history.sessions.get(session);
    const previous = this.files.history.last.get(connection);
    const proof = digest(params);
    if (known) {
      const checked = this.current(connection, session, now);
      if ('code' in checked) return checked;
      if (assigned !== undefined) return { code: -32600, message: 'Invalid Request' } as const;
      if (known.start.digest !== proof) return conflict('session');
      return known.start.agreed;
    }
    if (replaces !== (previous?.start.session ?? null)) {
      if (!previous)
        return {
          code: -32002,
          message: 'session_exists',
          data: { session: null, active: false },
        } as const;
      const last = previous.start.session;
      const active = this.active(previous, now);
      return { code: -32002, message: 'session_exists', data: { session: last, active } } as const;
    }
    const agreed = {
      protocolVersion: CHANNEL_PROTOCOL_VERSION,
      input: capabilities.input,
      textLimit: Math.min(CHANNEL_TEXT_LIMIT, capabilities.textLimit),
    } as const;
    this.end(connection, now);
    this.files.append({ session, connection, replaces, digest: proof, agreed, at: timestamp(now) });
    if (previous && previous.start.agreed.input !== agreed.input)
      this.confirmations.acceptDirection(connection, agreed.input);
    this.seen.set(session, now);
    return agreed;
  }

  current(connection: string, session: string, now: number): Session | ChannelError {
    const last = this.files.history.last.get(connection);
    if (!last || last.end || last.start.session !== session) {
      const known = this.files.history.sessions.get(session);
      const replaced = known?.start.connection === connection && last !== known;
      return { code: -32001, message: 'session_ended', data: { replaced } };
    }
    this.seen.set(session, now);
    return last;
  }

  status(connection: string, params: Params<'status'>, now: number): ChannelError | undefined {
    const { session, report, state } = params;
    const current = this.current(connection, session, now);
    if ('code' in current) return current;
    const proof = digest(params);
    if (current.report?.report === report && current.report.digest === proof) return undefined;
    if (current.report?.state === 'stopped' || report <= (current.report?.report ?? 0))
      return conflict('report');
    if (params.state === 'problem') {
      const config = this.files.configuration;
      const source = config.connections.find((c) => c.id === connection);
      if (source && terminalProblem(source.program, params.text)) {
        // The final report can overwrite this status. Persist the hold before acknowledging it.
        this.files.configure(
          {
            ...config,
            connections: config.connections.map((c) =>
              c.id === connection ? { ...c, held: params.text } : c
            ),
          },
          now
        );
      }
    }
    if (params.state === 'ready') {
      if (!params.account.id)
        return { code: -32602, message: 'Invalid params', data: { field: 'account.id' } };
      this.bindAccount(current, params.account.id, now);
    }
    if (state === 'stopped') {
      const error = recordResult(this.files, current, params, now);
      if (error) return error;
    }
    this.files.append({ session, report, state, digest: proof, at: timestamp(now) });
    if (state === 'stopped') {
      this.waiting.get(session)?.cancel();
      this.closeUnreported(current, now);
    } else this.offer(connection);
    return undefined;
  }

  /** Invalidate the old ends before recording ready. A repeat after an interrupted write is safe. */
  private bindAccount(session: Session, account: string, now: number) {
    const config = this.files.configuration;
    const id = session.start.connection;
    const connection = config.connections.find((c) => c.id === id);
    if (!connection) throw new Error('Channel session has no connection');
    if (connection.account === account) return;
    this.closeUnreported(session, now);
    this.files.configure(
      {
        ...config,
        connections: config.connections.map((c) => (c.id === id ? { ...c, account } : c)),
        channels: config.channels.map((c) =>
          isProgramChannel(c) && c.ends[0].connection === id ? waitAgain(c, now) : c
        ),
      },
      now
    );
  }

  poll(connection: string, params: Params<'next'>, now: number): Session | ChannelError {
    const current = this.current(connection, params.session, now);
    if ('code' in current || current.report?.state === 'stopped') return current;
    return recordResult(this.files, current, params, now) ?? current;
  }

  /** Commit before the release check. A concurrent poll observes this same open claim. */
  claim(
    connection: string,
    session: string,
    item: string,
    target: { id: string; binding: string; source?: InboxItem } | null,
    now: number
  ) {
    const current = this.current(connection, session, now);
    if ('code' in current) return current;
    if (current.report?.state === 'stopped') return null;
    if (current.open) return current.open;
    const claim = {
      out: `${session}/${current.highest + 1}`,
      for: item,
      ...(target?.source
        ? { channel: target.id, binding: target.binding, source: target.source }
        : { channel: target?.id ?? null, binding: target?.binding ?? null }),
      state: 'sending',
      at: timestamp(now),
    } as const;
    this.files.append(claim);
    return claim;
  }

  /** A new offer calls for another selection, not an empty response or a new deadline. */
  offer(connection: string) {
    const current = this.files.history.last.get(connection);
    if (current) this.waiting.get(current.start.session)?.offer();
  }

  /** Only a message, the poll deadline or a stop can finish an admitted poll. */
  async waitForOffer(
    session: string,
    next: (signal: AbortSignal) => Promise<Selection>,
    request?: AbortSignal
  ): Promise<ChannelSend | null | 'later'> {
    if (request?.aborted) return null;
    if (this.waiting.has(session)) return 'later';
    const wait = new AbortController();
    let wake: () => void;
    const cancel = () => {
      wait.abort();
      wake();
    };
    request?.addEventListener('abort', cancel, { once: true });
    this.waiting.set(session, { cancel, offer: () => wake() });
    const timeout = setTimeout(cancel, 25_000);
    try {
      while (!wait.signal.aborted) {
        // Arm before selection so an offer during a read cannot be lost.
        const ready = new Promise<void>((resolve) => {
          wake = resolve;
        });
        const result = await new Promise<Selection>((resolve, reject) => {
          const stopped = () => resolve(null);
          wait.signal.addEventListener('abort', stopped, { once: true });
          next(wait.signal)
            .then(resolve, reject)
            .finally(() => wait.signal.removeEventListener('abort', stopped));
        });
        if (wait.signal.aborted) break;
        if (result && 'number' in result) return result;
        const retry = result
          ? setTimeout(wake!, Math.max(0, result.retryAt - Date.now()))
          : undefined;
        await ready;
        clearTimeout(retry);
      }
      return null;
    } finally {
      clearTimeout(timeout);
      request?.removeEventListener('abort', cancel);
      this.waiting.delete(session);
    }
  }
}
