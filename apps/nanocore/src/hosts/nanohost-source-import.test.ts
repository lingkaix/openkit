import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { connect, constants, createServer } from 'node:http2';
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { afterEach, expect, it, vi } from 'vitest';
import type { AuthVariables } from '../auth/middleware.js';
import type {
  HostTransferImportSource,
  NanoHostObjectExchange,
} from './nanohost-object-exchange.js';
import { registerNanoHostTransportObjectRoutes } from './nanohost-transport-objects.js';
import type { NanoHostTransportSessionAuthority } from './nanohost-transport-session.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

/** Tests raw object-byte import carriage below the separately tested object exchange, using a real HTTP/2 connection and fixed route. */
async function carriage(source: HostTransferImportSource, byteLength: number, sha256: string) {
  const objectId = 'a'.repeat(64);
  const spec = {
    operation: 'import' as const,
    entryKind: 'file' as const,
    executable: false,
    byteLength,
    sha256,
    relativePath: 'session/context/original',
    sandboxId: 'sbxi_00000000-0000-7000-8000-000000000001',
    incarnationId: 'sbxi_00000000-0000-7000-8000-000000000001',
    attachmentGeneration: 1,
    slot: 'context',
  };
  const fetchTransferImportBytes = vi.fn<NanoHostObjectExchange['fetchTransferImportBytes']>(
    async (_physicalConnection, request, _recheckAdmission, send) => {
      const body = (await request.json()) as { objectId?: string };
      expect(body.objectId).toBe(objectId);
      const sent = await send(
        {
          objectId,
          spec,
          payload: {
            entryKind: 'file',
            executable: false,
            byteLength,
            sha256,
            source,
          },
        },
        async (write) => {
          write();
          return true;
        },
        request.signal
      );
      if (!sent) throw new Error('Transfer import byte stream did not complete.');
    }
  );
  const app = new Hono<{ Variables: AuthVariables }>();
  registerNanoHostTransportObjectRoutes({
    app,
    sessionAuthority: { mayCarryWork: () => true } as unknown as NanoHostTransportSessionAuthority,
    objectExchange: { fetchTransferImportBytes } as unknown as NanoHostObjectExchange,
  });
  const listener = getRequestListener(app.fetch);
  const server = createServer((request, response) => {
    void listener(request, response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing source carriage address.');
  const client = connect(`http://127.0.0.1:${address.port}`);
  await once(client, 'connect');
  cleanups.push(async () => {
    client.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const open = async () => {
    const request = client.request({
      ':method': 'POST',
      ':path': '/api/nanohost/transport/objects/bytes/import',
      'content-type': 'application/json',
    });
    // Stream failures are expected observations in the fail-closed cases.
    request.on('error', () => {});
    const headers = once(request, 'response');
    request.end(JSON.stringify({ objectId }));
    const [responseHeaders] = await headers;
    return { request, headers: responseHeaders };
  };
  return { open, fetchTransferImportBytes };
}

it('streams a large original through the fixed route without eager buffering and with its exact digest', async () => {
  const total = 20 * 1024 * 1024 + 3;
  const oracle = createHash('sha256');
  for (let offset = 0; offset < total; offset += 1024)
    oracle.update('x'.repeat(Math.min(1024, total - offset)));
  const expected = `sha256:${oracle.digest('hex')}`;
  let produced = 0;
  let closed = false;
  let markFirstYield!: () => void;
  const firstYield = new Promise<void>((resolve) => {
    markFirstYield = resolve;
  });
  const source: HostTransferImportSource = {
    async *open(signal) {
      try {
        while (produced < total) {
          signal.throwIfAborted();
          const bytes = Buffer.alloc(Math.min(65_536, total - produced), 120);
          produced += bytes.length;
          markFirstYield();
          yield bytes;
        }
      } finally {
        closed = true;
      }
    },
  };
  const port = await carriage(source, total, expected);
  expect(produced).toBe(0);
  const { request, headers } = await port.open();
  expect(headers[':status']).toBe(200);
  expect(headers['x-openkit-object-id']).toBe('a'.repeat(64));
  expect(headers['x-openkit-entry-kind']).toBe('file');
  expect(headers['x-openkit-executable']).toBe('false');
  expect(headers['x-openkit-byte-length']).toBe(String(total));
  expect(headers['x-openkit-sha256']).toBe(expected);
  // The peer's H2 receive window prevents the producer from materializing the complete original.
  await firstYield;
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  expect(produced).toBeGreaterThan(0);
  expect(produced).toBeLessThan(total);
  const actual = createHash('sha256');
  let received = 0;
  for await (const chunk of request) {
    received += chunk.length;
    actual.update(chunk);
  }
  expect(received).toBe(total);
  expect(`sha256:${actual.digest('hex')}`).toBe(expected);
  expect(closed).toBe(true);
  expect(port.fetchTransferImportBytes).toHaveBeenCalledOnce();
});

it.each(['short', 'long', 'digest', 'chunk', 'read'] as const)(
  'refuses %s source failure instead of completing exact carriage',
  async (kind) => {
    let closed = false;
    const chunkSize = kind === 'chunk' ? 65_537 : kind === 'short' ? 2 : 4;
    const source: HostTransferImportSource = {
      async *open() {
        try {
          if (kind === 'read') throw new Error('Private source failure.');
          yield Buffer.alloc(chunkSize, 120);
        } finally {
          closed = true;
        }
      },
    };
    const declaredLength = kind === 'chunk' ? chunkSize : kind === 'digest' ? 4 : 3;
    const expected = `sha256:${createHash('sha256')
      .update(kind === 'chunk' ? Buffer.alloc(chunkSize, 120) : 'xxx')
      .digest('hex')}`;
    const { open } = await carriage(source, declaredLength, expected);
    const { request, headers } = await open();
    if (kind === 'short' || kind === 'digest') {
      expect(headers[':status']).toBe(200);
      await expect(
        (async () => {
          for await (const _chunk of request) {
            /* The content is never accepted without clean EOF. */
          }
        })()
      ).rejects.toMatchObject({ code: 'ERR_HTTP2_STREAM_ERROR' });
      expect(request.rstCode).toBe(constants.NGHTTP2_INTERNAL_ERROR);
    } else {
      const expectedStatus = kind === 'read' ? 500 : 409;
      const expectedCode =
        kind === 'read' ? 'nanohost_transfer_bytes_unavailable' : 'nanohost_transfer_bytes_invalid';
      expect(headers[':status']).toBe(expectedStatus);
      const bodyChunks: Buffer[] = [];
      for await (const chunk of request) bodyChunks.push(Buffer.from(chunk));
      expect(JSON.parse(Buffer.concat(bodyChunks).toString('utf8'))).toMatchObject({
        code: expectedCode,
      });
    }
    expect(closed).toBe(true);
  }
);

it('cancels the private producer and releases carriage after an actual H2 reset', async () => {
  const attempts: Array<{ closed: boolean; produced: number }> = [];
  const source: HostTransferImportSource = {
    async *open(signal) {
      const state = { closed: false, produced: 0 };
      attempts.push(state);
      try {
        while (true) {
          signal.throwIfAborted();
          state.produced += 65_536;
          yield Buffer.alloc(65_536, 120);
        }
      } finally {
        state.closed = true;
      }
    },
  };
  const { open } = await carriage(source, 100_000_000, `sha256:${'a'.repeat(64)}`);
  // Exhaust and exceed all 8 active file-data carriage slots to prove each H2 reset releases its slot.
  for (let i = 0; i < 9; i += 1) {
    const { request, headers } = await open();
    expect(headers[':status']).toBe(200);
    request.close(constants.NGHTTP2_CANCEL);
    await vi.waitFor(() => expect(attempts[i]?.closed).toBe(true));
    expect(attempts[i]?.produced).toBeLessThan(100_000_000);
  }
});
