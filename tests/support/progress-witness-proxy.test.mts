import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, createServer, type ServerHttp2Stream } from 'node:http2';
import { test } from 'node:test';
import { createRequestLineage } from './progress-witness-gateway.mts';
import { listenWitnessProxy } from './progress-witness-proxy.mts';

/** Encode only small fixture wire fields so the actual request decoder sees gRPC frame bytes. */
function field(tag: number, value: string | Buffer): Buffer {
  const body = Buffer.from(value);
  assert.ok(body.length < 128);
  return Buffer.concat([Buffer.from([(tag << 3) | 2, body.length]), body]);
}

/** Wrap one fixture message in the pinned unary gRPC envelope. */
function frame(...fields: Buffer[]): Buffer {
  const body = Buffer.concat(fields);
  const prefix = Buffer.alloc(5);
  prefix.writeUInt32BE(body.length, 1);
  return Buffer.concat([prefix, body]);
}

test('projects the original provider address, incarnation and Epoch from Create RPC bytes', () => {
  const address = field(2, 'nh-biicm7hbov4woaj3');
  const incarnation = field(
    3,
    Buffer.concat([field(1, 'openkit.dev/sbxi'), field(2, 'sbxi_original')])
  );
  const epoch = field(
    3,
    Buffer.concat([field(1, 'openkit.dev/hepoch'), field(2, 'hepoch_original')])
  );
  const request = frame(address, incarnation, epoch);
  assert.deepEqual(createRequestLineage(request), {
    providerAddress: 'nh-biicm7hbov4woaj3',
    incarnation: 'sbxi_original',
    physicalEpoch: 'hepoch_original',
  });
  assert.throws(() => createRequestLineage(request.subarray(0, -1)));
  assert.throws(() => createRequestLineage(frame(address, incarnation)));
  assert.throws(() => createRequestLineage(frame(address, address, incarnation, epoch)));
});

test('holds a request outside its consumer and drops one real reply across connection successors', async () => {
  const upstream = createServer();
  const observed = Promise.withResolvers<void>();
  let arrivals = 0;
  let forwarded = 0;
  let connectionCount = 0;
  upstream.on('session', () => {
    connectionCount++;
  });
  upstream.on('stream', (incoming) => {
    const stream = incoming as ServerHttp2Stream;
    forwarded++;
    stream.resume();
    stream.once('end', () => {
      stream.respond({ ':status': 200 }, { waitForTrailers: true });
      stream.once('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
      stream.end('upstream result');
    });
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const errors: string[] = [];
  const proxy = await listenWitnessProxy({
    port: 0,
    destination: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
    observedPaths: ['/observed'],
    onError: (error) => errors.push(error),
    async observe({ body, connection, dropReply, forward }) {
      assert.deepEqual(body, Buffer.from('original'));
      arrivals++;
      if (arrivals === 1) {
        observed.resolve();
        return;
      }
      const reply = await forward();
      assert.equal(reply.trailers?.['grpc-status'], '0');
      if (arrivals === 2) {
        connection.cut();
        return;
      }
      if (arrivals === 3) {
        dropReply();
        return;
      }
      return reply;
    },
  });
  const sessions: ReturnType<typeof connect>[] = [];
  const open = () => {
    const client = connect(`http://127.0.0.1:${proxy.port}`);
    sessions.push(client);
    client.on('error', () => {});
    return client;
  };
  const request = (path: string, client = open()) => {
    const stream = client.request({ ':method': 'POST', ':path': path });
    const response = Promise.withResolvers<string | undefined>();
    let body = '';
    let status: string | string[] | undefined;
    stream.on('data', (bytes) => {
      body += bytes;
    });
    stream.on('trailers', (trailers) => {
      status = trailers['grpc-status'];
    });
    stream.once('error', () => response.resolve(undefined));
    stream.once('response', () => {
      stream.once('end', () => response.resolve(`${body}/${status}`));
    });
    stream.once('close', () => response.resolve(undefined));
    stream.end('original');
    return response.promise;
  };
  try {
    const held = request('/observed');
    await observed.promise;
    assert.equal(forwarded, 0);
    proxy.pause();
    assert.equal(await held, undefined);
    proxy.resume();
    assert.equal(await request('/observed'), undefined);
    assert.equal(forwarded, 1);
    const surviving = open();
    assert.equal(await request('/observed', surviving), undefined);
    assert.equal(await request('/observed', surviving), 'upstream result/0');
    assert.equal(await request('/untouched'), 'upstream result/0');
    assert.equal(connectionCount, 4);
    assert.deepEqual(errors, []);
  } finally {
    for (const session of sessions) session.destroy();
    await proxy.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
