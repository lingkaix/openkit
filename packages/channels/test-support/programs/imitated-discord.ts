import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

type Frame = { readonly op: number; readonly d?: any; readonly s?: number; readonly t?: string };

/** One connection of a program to the imitated Gateway. RFC 6455, with text frames up to 64 KiB. */
export class GatewayConnection {
  readonly received: Frame[] = [];
  /** The code with which the program closed. 1006 when it ended without one. */
  readonly closed: Promise<number>;
  private buffered = Buffer.alloc(0);
  private changed = Promise.withResolvers<void>();

  constructor(
    private readonly socket: Duplex,
    /** The address that the program chose. */
    readonly path: string
  ) {
    const closed = Promise.withResolvers<number>();
    this.closed = closed.promise;
    socket.on('error', () => {});
    socket.on('close', () => closed.resolve(1006));
    socket.on('data', (chunk: Buffer) => {
      this.buffered = Buffer.concat([this.buffered, chunk]);
      for (let frame = this.take(); frame; frame = this.take()) {
        if (frame.opcode === 8) {
          closed.resolve(frame.payload.length >= 2 ? frame.payload.readUInt16BE() : 1005);
          socket.end(Buffer.from([0x88, 0]));
        } else if (frame.opcode === 1) {
          this.received.push(JSON.parse(frame.payload.toString()));
          this.changed.resolve();
          this.changed = Promise.withResolvers();
        }
      }
    });
  }

  private take() {
    const data = this.buffered;
    if (data.length < 6) return null;
    const short = data[1]! & 0x7f;
    const start = short === 126 ? 8 : 6;
    if (data.length < start) return null;
    const length = short === 126 ? data.readUInt16BE(2) : short;
    if (data.length < start + length) return null;
    const mask = data.subarray(start - 4, start);
    const payload = Buffer.from(
      data.subarray(start, start + length).map((b, i) => b ^ mask[i % 4]!)
    );
    this.buffered = data.subarray(start + length);
    return { opcode: data[0]! & 0x0f, payload };
  }

  private write(opcode: number, payload: Buffer) {
    const header =
      payload.length < 126
        ? Buffer.from([0x80 | opcode, payload.length])
        : Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff]);
    this.socket.write(Buffer.concat([header, payload]));
  }

  say(frame: Frame) {
    this.write(1, Buffer.from(JSON.stringify(frame)));
  }

  close(code: number) {
    this.write(8, Buffer.from([code >> 8, code & 0xff]));
  }

  /** Ends the connection without a close frame, which the program sees as code 1006. */
  drop() {
    this.socket.destroy();
  }

  /** The first frame with this operation, or the one after `skip` earlier ones. */
  async frame(op: number, skip = 0): Promise<any> {
    for (;;) {
      const found = this.received.filter((frame) => frame.op === op)[skip];
      if (found) return found.d;
      await this.changed.promise;
    }
  }
}

type Answer = { readonly status: number; readonly body?: object; readonly headers?: object };
type Post = { readonly path: string; readonly authorization: string; readonly body: any };

/** The part of Discord that a bot for direct messages uses, on the loopback address. */
export async function imitateDiscord({ interval = 60_000 } = {}) {
  const posts: Post[] = [];
  const connections: GatewayConnection[] = [];
  const awaited: ((connection: GatewayConnection) => void)[] = [];
  const discord = {
    token: 'invented-token',
    remaining: 1000,
    resetAfter: 0,
    posts,
    api: '',
    /** The address that Discord gives for a new login. */
    gateway: '',
    /** How many connections to the Gateway were opened. */
    opened: () => sockets.size,
    /** Answers one message of the bot. Null closes the connection after Discord has the request. */
    answer: (_post: Post): Answer | null | Promise<Answer | null> => ({
      status: 200,
      body: { id: '900' },
    }),
    /** The next connection that the program opens to the Gateway. */
    async connection(): Promise<GatewayConnection> {
      return (
        connections.shift() ?? new Promise<GatewayConnection>((resolve) => awaited.push(resolve))
      );
    },
    async [Symbol.asyncDispose]() {
      server.closeAllConnections();
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, 'close');
    },
  };
  const sockets = new Set<Duplex>();
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const reply = ({ status, body = {}, headers = {} }: Answer) =>
      response
        .writeHead(status, { 'Content-Type': 'application/json', ...headers })
        .end(JSON.stringify(body));
    const { authorization = '' } = request.headers;
    if (authorization !== `Bot ${discord.token}`) return reply({ status: 401 });
    if (request.url === '/api/applications/@me')
      return reply({ status: 200, body: { id: '100', name: 'Test application' } });
    if (request.url === '/api/gateway/bot') {
      const session_start_limit = {
        total: 1000,
        remaining: discord.remaining,
        reset_after: discord.resetAfter,
        max_concurrency: 1,
      };
      return reply({ status: 200, body: { url: discord.gateway, session_start_limit } });
    }
    const post = {
      path: request.url!,
      authorization,
      body: JSON.parse(Buffer.concat(await request.toArray()).toString()),
    };
    posts.push(post);
    const answer = await discord.answer(post);
    if (answer) reply(answer);
    else request.socket.destroy();
  });
  server.on('upgrade', (request, socket) => {
    sockets.add(socket);
    const accept = createHash('sha1')
      .update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    const connection = new GatewayConnection(socket, request.url!);
    connection.say({ op: 10, d: { heartbeat_interval: interval } });
    const next = awaited.shift();
    if (next) next(connection);
    else connections.push(connection);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  discord.api = `http://127.0.0.1:${port}/api`;
  discord.gateway = `ws://127.0.0.1:${port}/first`;
  return discord;
}
