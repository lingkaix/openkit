import type { ChannelRequest, ChannelResponse } from '@openkit/protocol/channel';
import type { ChannelFiles } from './files.js';
import type { Incoming } from './incoming.js';
import { failure } from './program-request.js';
import type { Selection, Sessions } from './sessions.js';

export interface ProgramServices {
  files: ChannelFiles;
  sessions: Sessions;
  incoming: Incoming;
  /** During a management change only the outstanding result may complete. */
  stopping?: ReadonlyMap<string, () => void>;
  observe?(connection: string, now: number, problem?: string | null): void;
  reconcile?(): Promise<void>;
  /** Polling and the final release check are separate from admission to the poll. */
  next(connection: string, session: string, signal: AbortSignal): Promise<Selection>;
}

/** Dispatch one parsed request. Only the authenticating transport supplies the connection. */
export async function programRequest(
  connection: string,
  request: ChannelRequest,
  now: number,
  { files, sessions, incoming, next, stopping, observe, reconcile }: ProgramServices,
  assigned?: string,
  requestSignal?: AbortSignal
): Promise<ChannelResponse> {
  const {
    id,
    params: { session },
  } = request;
  const response = { jsonrpc: '2.0', id } as const;
  const source = files.configuration.connections.find((c) => c.id === connection);
  const drain = stopping?.get(connection);
  if (drain || !source?.enabled || source.held !== null) {
    const current = files.history.last.get(connection);
    // Management accepts a last result over either transport. A held child keeps only its own pipe.
    const finishing = drain ? current?.open : assigned === session;
    if (source && finishing && current?.start.session === session && !current.end) {
      if (request.method === 'status' && request.params.state === 'stopped') {
        const error = sessions.status(connection, request.params, now);
        if (error) return failure(id, error);
        sessions.end(connection, now);
        drain?.();
        return { ...response, result: {} };
      }
      if (request.method === 'next' && request.params.after > 0) {
        const result = sessions.poll(connection, request.params, now);
        if ('code' in result) return failure(id, result);
        if (!current.open) drain?.();
        return { ...response, result: { send: null } };
      }
    }
    if (drain)
      return failure(id, { code: -32004, message: 'later', data: { retryAfterSeconds: 1 } });
    if (assigned === undefined) sessions.end(connection, now);
    return failure(id, { code: -32006, message: 'connection_off' });
  }
  if (request.method === 'initialize') {
    // A fresh child cannot know which earlier process it replaces. Its supervisor knows.
    const previous = files.history.last.get(connection);
    const params =
      assigned && previous?.end && request.params.replaces === null
        ? { ...request.params, replaces: previous.start.session }
        : request.params;
    const agreed = sessions.initialize(connection, params, now, assigned);
    if ('code' in agreed) return failure(id, agreed);
    observe?.(connection, now);
    const { protocolVersion, ...capabilities } = agreed;
    return { ...response, result: { protocolVersion, capabilities, settings: {}, secrets: {} } };
  }
  if (request.method === 'status') {
    const error = sessions.status(connection, request.params, now);
    if (error) return failure(id, error);
    const params = request.params;
    observe?.(
      connection,
      now,
      params.state === 'problem' ? params.text : params.state === 'ready' ? null : undefined
    );
    if (params.state === 'ready' && params.account.id !== source.account) await reconcile?.();
    return { ...response, result: {} };
  }
  const current =
    request.method === 'next'
      ? sessions.poll(connection, request.params, now)
      : sessions.current(connection, session, now);
  if ('code' in current) return failure(id, current);
  observe?.(connection, now);
  // A connection's saved account is not proof that the current copy logged into it.
  if (request.method === 'next') {
    if (current.report?.state === 'stopped') return { ...response, result: { send: null } };
    const send = await sessions.waitForOffer(
      session,
      async (signal) => {
        const live = files.configuration.connections.find((c) => c.id === connection);
        if (!live || stopping?.has(connection) || !sessions.availability(live, now).ready)
          return null;
        const report = current.report;
        const selected = await next(connection, session, signal);
        return current.report === report ? selected : null;
      },
      requestSignal
    );
    if (send === 'later')
      return failure(id, { code: -32004, message: 'later', data: { retryAfterSeconds: 1 } });
    const stillCurrent =
      !stopping?.has(connection) && !current.end && files.history.last.get(connection) === current;
    return { ...response, result: { send: stillCurrent ? send : null } };
  }
  if (current.report?.state === 'stopped')
    return failure(id, { code: -32001, message: 'session_ended', data: { replaced: false } });
  if (!current.start.agreed.input) return failure(id, { code: -32600, message: 'Invalid Request' });
  if (!sessions.availability(source, now).ready)
    return failure(id, { code: -32004, message: 'later', data: { retryAfterSeconds: 1 } });
  const result = await incoming.receive(connection, request.params, now);
  sessions.offer(connection);
  return result.code === undefined ? { ...response, result: {} } : failure(id, result);
}
