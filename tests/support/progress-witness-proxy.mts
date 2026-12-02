import assert from 'node:assert/strict';
import {
  type ClientHttp2Session,
  connect,
  constants,
  createSecureServer,
  createServer,
  type Http2Session,
  type IncomingHttpHeaders,
  type SecureClientSessionOptions,
  type SecureServerOptions,
  type ServerHttp2Stream,
} from 'node:http2';

const { NGHTTP2_CANCEL, NGHTTP2_INTERNAL_ERROR } = constants;
const observedBodyLimit = 1024 * 1024;

type ProxyReply = {
  headers: IncomingHttpHeaders & { ':status'?: number };
  body: Buffer;
  trailers: IncomingHttpHeaders | undefined;
};

type ProxyConnection = {
  upstream: ClientHttp2Session;
  generation?: number;
  physicalEpoch?: string;
  cut: () => void;
};

type ObservedExchange = (input: {
  path: string;
  body: Buffer;
  connection: ProxyConnection;
  dropReply: () => void;
  forward: () => Promise<ProxyReply>;
}) => Promise<ProxyReply | undefined>;

/** Read one selected unary exchange with a hard cap. Other streams retain backpressure. */
async function readBody(stream: AsyncIterable<Buffer>): Promise<Buffer> {
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    bytes += chunk.length;
    assert.ok(bytes <= observedBodyLimit, 'Witness unary message exceeded its observation bound');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

/** Send unchanged status, data and gRPC trailers across the fixture boundary. */
function writeReply(stream: ServerHttp2Stream, reply: ProxyReply) {
  if (stream.destroyed || stream.closed) return;
  stream.respond(reply.headers, { waitForTrailers: reply.trailers !== undefined });
  if (reply.trailers) {
    const trailers = reply.trailers;
    stream.once('wantTrailers', () => stream.sendTrailers(trailers));
  }
  stream.end(reply.body);
}

/** Relay HTTP/2 with one upstream connection per downstream connection. Only selected unary routes are observed. */
export async function listenWitnessProxy(options: {
  port: number;
  destination: string;
  tls?: { inbound: SecureServerOptions; outbound: SecureClientSessionOptions };
  observedPaths: readonly string[];
  observe: ObservedExchange;
  onError: (message: string) => void;
}) {
  const server = options.tls ? createSecureServer(options.tls.inbound) : createServer();
  const sessions = new Map<Http2Session, ProxyConnection>();
  let paused = false;
  server.on('session', (downstream) => {
    downstream.on('error', () => {});
    if (paused) {
      downstream.destroy();
      return;
    }
    const upstream = connect(options.destination, options.tls?.outbound ?? {});
    const cut = () => {
      downstream.destroy();
      upstream.destroy();
    };
    sessions.set(downstream, { upstream, cut });
    downstream.once('close', () => {
      sessions.delete(downstream);
      upstream.destroy();
    });
    upstream.on('error', cut);
    upstream.once('close', cut);
  });
  server.on('stream', (serverStream, headers) => {
    const stream = serverStream as ServerHttp2Stream;
    const connection = stream.session && sessions.get(stream.session);
    const path = headers[':path'];
    stream.on('error', () => {});
    if (!connection || !path) {
      stream.close(NGHTTP2_CANCEL);
      return;
    }
    const { upstream } = connection;
    if (!options.observedPaths.includes(path)) {
      try {
        const target = upstream.request(headers);
        target.on('error', () => stream.close(NGHTTP2_INTERNAL_ERROR));
        stream.once('aborted', () => target.close(NGHTTP2_CANCEL));
        stream.once('close', () => target.close(NGHTTP2_CANCEL));
        let trailers: IncomingHttpHeaders = {};
        target.once('trailers', (value) => {
          trailers = value;
        });
        target.once('response', (response) => {
          if (stream.destroyed || stream.closed) return;
          stream.respond(response, { waitForTrailers: true });
          stream.once('wantTrailers', () => stream.sendTrailers(trailers));
          target.pipe(stream);
        });
        stream.pipe(target);
      } catch {
        stream.close(NGHTTP2_INTERNAL_ERROR);
      }
      return;
    }

    void (async () => {
      const body = await readBody(stream);
      const reply = await options.observe({
        path,
        body,
        connection,
        dropReply: () => stream.close(NGHTTP2_CANCEL),
        forward: async () => {
          const target = upstream.request(headers, { endStream: false });
          const response = Promise.withResolvers<IncomingHttpHeaders>();
          let trailers: IncomingHttpHeaders | undefined;
          target.once('response', response.resolve);
          target.once('error', response.reject);
          target.once('close', () => response.reject(Error('Upstream closed before headers')));
          target.once('trailers', (value) => {
            trailers = value;
          });
          stream.once('aborted', () => target.close(NGHTTP2_CANCEL));
          const bytes = readBody(target);
          target.end(body);
          const [responseHeaders, responseBody] = await Promise.all([response.promise, bytes]);
          return { headers: responseHeaders, body: responseBody, trailers };
        },
      });
      if (reply) writeReply(stream, reply);
    })().catch((error: unknown) => {
      if (!stream.destroyed && !stream.closed) {
        options.onError(`${path}: ${error instanceof Error ? error.message : String(error)}`);
        stream.close(NGHTTP2_INTERNAL_ERROR);
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', resolve);
  });
  return {
    port: (server.address() as { port: number }).port,
    pause() {
      paused = true;
      for (const session of sessions.values()) session.cut();
    },
    resume() {
      paused = false;
    },
    close() {
      for (const session of sessions.values()) session.cut();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
