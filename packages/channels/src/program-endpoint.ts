import type { ChannelRequest, ChannelResponse, ChannelSend } from '@openkit/protocol/channel';
import type { ChannelFiles } from './files.js';
import type { Incoming } from './incoming.js';
import { failure } from './program-request.js';
import type { Sessions } from './sessions.js';

export interface ProgramServices {
  files: ChannelFiles;
  sessions: Sessions;
  incoming: Incoming;
  /** Polling and the final release check are separate from admission to the poll. */
  next(connection: string, session: string): Promise<ChannelSend | null>;
}

/** Dispatch one parsed request. Only the authenticating transport supplies the connection. */
export async function programRequest(
  connection: string,
  request: ChannelRequest,
  now: number,
  { files, sessions, incoming, next }: ProgramServices,
  assigned?: string
): Promise<ChannelResponse> {
  const {
    id,
    params: { session },
  } = request;
  const response = { jsonrpc: '2.0', id } as const;
  const source = files.configuration.connections.find((c) => c.id === connection);
  if (!source?.enabled || source.held !== null) {
    const current = files.history.last.get(connection);
    // A held process may finish its open send. It cannot acquire another one or restart.
    if (source && assigned === session && current?.start.session === session && !current.end) {
      if (request.method === 'status' && request.params.state === 'stopped') {
        const error = sessions.status(connection, request.params, now);
        if (error) return failure(id, error);
        sessions.end(connection, now);
        return { ...response, result: {} };
      }
      if (request.method === 'next' && request.params.after > 0) {
        const result = sessions.poll(connection, request.params, now);
        if ('code' in result) return failure(id, result);
        return { ...response, result: { send: null } };
      }
    } else if (assigned === undefined) sessions.end(connection, now);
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
    const { protocolVersion, ...capabilities } = agreed;
    return { ...response, result: { protocolVersion, capabilities, settings: {}, secrets: {} } };
  }
  if (request.method === 'status') {
    const error = sessions.status(connection, request.params, now);
    return error ? failure(id, error) : { ...response, result: {} };
  }
  const current =
    request.method === 'next'
      ? sessions.poll(connection, request.params, now)
      : sessions.current(connection, session, now);
  if ('code' in current) return failure(id, current);
  // A connection's saved account is not proof that the current copy logged into it.
  const { ready } = sessions.availability(source, now);
  if (request.method === 'next') {
    if (!ready) return { ...response, result: { send: null } };
    const report = current.report;
    const send = await next(connection, session);
    // A stop, takeover or a new account report may have overtaken this poll during the wait.
    const stillCurrent =
      !current.end && current.report === report && files.history.last.get(connection) === current;
    return { ...response, result: { send: stillCurrent ? send : null } };
  }
  if (current.report?.state === 'stopped')
    return failure(id, { code: -32001, message: 'session_ended', data: { replaced: false } });
  if (!current.start.agreed.input) return failure(id, { code: -32600, message: 'Invalid Request' });
  if (!ready)
    return failure(id, { code: -32004, message: 'later', data: { retryAfterSeconds: 1 } });
  const result = await incoming.receive(connection, request.params, now);
  return result.code === undefined ? { ...response, result: {} } : failure(id, result);
}
