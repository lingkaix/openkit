import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChannelRequest, ChannelResponse } from '@openkit/protocol/channel';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { ChannelFiles } from '../../src/files.js';
import { Outgoing } from '../../src/outgoing.js';
import { failure, parseProgramRequest } from '../../src/program-request.js';
import { Sessions } from '../../src/sessions.js';

const CONNECTION = 'connection';
const PATH = '/api/channels/program';

type Received = Extract<ChannelRequest, { method: 'message' }>['params'];
type Reply = { readonly result: object } | { readonly error: { readonly code: number } };
/** What a test does to one exchange: loses the answer after the effect, or answers by itself. */
type Fault = 'answer lost' | { readonly status: number } | Reply;

/**
 * The address for programs of others, with the request reader and the sessions of the extension. It has
 * no Core behind it: every place counts as confirmed, and whoever owns it takes the messages.
 */
export async function imitateEndpoint({
  port = 0,
  key = `invented-key-${randomUUID()}`,
  hold = 25_000,
  note = (_line: string) => {},
  receive = (_message: Received) => {},
} = {}) {
  const files = new ChannelFiles(mkdtempSync(join(tmpdir(), 'channel-endpoint-')), Date.now());
  files.configure({
    ...files.configuration,
    connections: [
      {
        id: CONNECTION,
        program: 'own',
        name: 'imitation',
        owner: { kind: 'server' },
        settings: {},
        account: null,
        by: 'operator',
        enabled: true,
        held: null,
      },
    ],
  });
  const sessions = new Sessions(files, Date.now());
  const waiting = new Map<string, { place: string; text: string; link: string | null }>();
  const outgoing = new Outgoing(CONNECTION, files, sessions, function* () {
    for (const item of waiting.keys()) yield { item, target: null };
  });
  const received = new Map<string, string>();
  /** The session that has named its account last. Without a name in any session, none is asked for. */
  let named: string | null = null;
  let changed = Promise.withResolvers<void>();
  const change = () => {
    changed.resolve();
    changed = Promise.withResolvers();
  };
  const later = { code: -32004, message: 'later', data: { retryAfterSeconds: 1 } } as const;

  async function next(request: Extract<ChannelRequest, { method: 'next' }>) {
    const { session } = request.params;
    const until = Date.now() + hold;
    const polled = sessions.poll(CONNECTION, request.params, Date.now());
    if ('code' in polled) return { error: polled };
    if (request.params.outcome)
      note(`OUT ${request.params.after}: the program reports "${request.params.outcome.result}"`);
    for (;;) {
      const present = sessions.current(CONNECTION, session, Date.now());
      if ('code' in present) return { error: present };
      if (present.report?.state === 'stopped') return { result: { send: null } };
      if (named === null || named === session) {
        const isOut = await outgoing.attempt(session, Date.now, async () => 'released');
        const open = files.history.last.get(CONNECTION)?.open;
        const message = open && waiting.get(open.for);
        if (isOut === true && open && message) {
          const number = Number(open.out.split('/')[1]);
          note(`OUT ${number}: to place ${message.place}: ${message.text}`);
          return { result: { send: { number, ...message } } };
        }
      }
      const left = until - Date.now();
      if (left <= 0) return { result: { send: null } };
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        changed.promise,
        new Promise((resolve) => {
          timer = setTimeout(resolve, left);
        }),
      ]);
      clearTimeout(timer);
    }
  }

  async function handle(request: ChannelRequest) {
    const now = Date.now();
    if (request.method === 'next') return next(request);
    if (request.method === 'initialize') {
      const agreed = sessions.initialize(CONNECTION, request.params, now);
      if ('code' in agreed) return { error: agreed };
      const { protocolVersion, ...capabilities } = agreed;
      note(`START session ${request.params.session}`);
      change();
      return { result: { protocolVersion, capabilities, settings: {}, secrets: {} } };
    }
    if (request.method === 'status') {
      const { session, state } = request.params;
      const error = sessions.status(CONNECTION, request.params, now);
      if (error) return { error };
      if (state === 'ready') named = session;
      note(`STATUS ${state}${state === 'problem' ? `: ${request.params.text}` : ''}`);
      change();
      return { result: {} };
    }
    const { session, ...message } = request.params;
    const present = sessions.current(CONNECTION, session, now);
    if ('code' in present) return { error: present };
    if (!present.start.agreed?.input)
      return { error: { code: -32601, message: 'Method not found' } as const };
    if (named !== null && named !== session) return { error: later };
    const digest = sha256CanonicalJson(message);
    const known = received.get(message.id);
    if (known && known !== digest)
      return {
        error: { code: -32005, message: 'id_conflict', data: { field: 'id' } } as const,
      };
    if (!known) {
      received.set(message.id, digest);
      note(`IN  from ${message.sender} at place ${message.place}: ${message.text}`);
      receive(request.params);
    }
    return { result: {} };
  }

  const endpoint = {
    url: '',
    key,
    files,
    requests: [] as ChannelRequest[],
    /** A test can put a fault on an exchange. The effect of a lost answer stays. */
    fault: (_request: ChannelRequest): Fault | null => null,
    /** Waits until a request fits, also one that already came. */
    async request<Method extends ChannelRequest['method']>(
      method: Method,
      fits: (params: Extract<ChannelRequest, { method: Method }>['params']) => boolean = () => true
    ): Promise<Extract<ChannelRequest, { method: Method }>['params']> {
      for (;;) {
        for (const request of endpoint.requests)
          if (request.method === method) {
            const { params } = request as Extract<ChannelRequest, { method: Method }>;
            if (fits(params)) return params;
          }
        await changed.promise;
      }
    },
    /** Offers one message. It goes out with the next question of the program. */
    offer(place: string, text: string, link: string | null = null) {
      const item = randomUUID();
      waiting.set(item, { place, text, link });
      change();
    },
    /** Another copy, or a change of the connection, ends the session. */
    end() {
      sessions.end(CONNECTION, Date.now());
      change();
    },
    async [Symbol.asyncDispose]() {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };

  const server = createServer(async (incoming, response) => {
    if (incoming.method !== 'POST' || incoming.url !== PATH) {
      note(`REFUSED with status 404: only POST ${PATH} exists`);
      return response.writeHead(404).end();
    }
    if (incoming.headers.authorization !== `Bearer ${endpoint.key}`) {
      note('REFUSED with status 401: no key, or a wrong one');
      return response.writeHead(401).end();
    }
    const answer = (value: object) =>
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    const refuse = (method: string, error: object) => {
      note(`REFUSED ${method}: ${JSON.stringify(error)}`);
    };
    const read = parseProgramRequest(Buffer.concat(await incoming.toArray()), Date.now());
    if ('error' in read) {
      refuse('a request', read.error);
      return answer(read);
    }
    endpoint.requests.push(read);
    change();
    const fault = endpoint.fault(read);
    if (fault && fault !== 'answer lost') {
      if ('status' in fault) return response.writeHead(fault.status).end();
      return answer({ jsonrpc: '2.0', id: read.id, ...fault });
    }
    const decided = await handle(read);
    if (fault) return incoming.socket.destroy();
    if ('error' in decided && decided.error) {
      refuse(read.method, decided.error);
      return answer(failure(read.id, decided.error));
    }
    return answer({ jsonrpc: '2.0', id: read.id, result: decided.result } as ChannelResponse);
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  endpoint.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return endpoint;
}
