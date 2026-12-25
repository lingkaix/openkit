import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { describe, expect, it, vi } from 'vitest';
import { loadPiMcpInternals, OpenKitMcpGate } from './capability-mcp.ts';

it('extends only managed Knowledge HTTP calls and preserves their cancellation signal', async () => {
  const piMcp = await loadPiMcpInternals();
  const entry = {
    name: 'openkit-work',
    config: { url: 'http://127.0.0.1/mcp/openkit-work' },
    scope: 'extension' as const,
    source: 'OpenKit',
  };
  const gate = new OpenKitMcpGate({
    managed: [entry],
    agentDir: '/tmp/agent',
    cwd: '/tmp/work',
    secrets: [],
    ...piMcp,
  });
  expect(gate.knowledgeToolTimeoutMs('openkit-work', 'knowledge_ask')).toBe(315_000);
  expect(gate.knowledgeToolTimeoutMs('openkit-work', 'knowledge_tell')).toBe(315_000);
  expect(gate.knowledgeToolTimeoutMs('openkit-work', 'echo')).toBeUndefined();
  expect(gate.knowledgeToolTimeoutMs('other-server', 'knowledge_ask')).toBeUndefined();
  const fetchProbe = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    const { id } = JSON.parse(String(init?.body));
    return Response.json({ jsonrpc: '2.0', id, result: {} });
  });
  const transport = gate.createTransport(entry, '/tmp/work', undefined);
  try {
    await transport.start();
    const ask = new AbortController();
    const tell = new AbortController();
    await Promise.all([
      transport.send(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'knowledge_ask' } },
        { signal: ask.signal }
      ),
      transport.send(
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'knowledge_tell' } },
        { signal: tell.signal }
      ),
      transport.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo' } }),
      transport.send({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
    ]);
    const request = (id: number) =>
      fetchProbe.mock.calls.find(([, init]) => JSON.parse(String(init?.body)).id === id)?.[1];
    expect(request(1)).toHaveProperty('dispatcher');
    expect(request(2)).toHaveProperty('dispatcher');
    expect(request(3)).not.toHaveProperty('dispatcher');
    expect(request(4)).not.toHaveProperty('dispatcher');
    ask.abort();
    expect(request(1)?.signal?.aborted).toBe(true);
    expect(request(2)?.signal?.aborted).toBe(false);
    expect(request(3)?.signal?.aborted).toBe(false);
  } finally {
    await transport.close();
    fetchProbe.mockRestore();
  }
});

it('waits past Node default fetch headersTimeout only when OpenKitMcpGate supplies its undici Agent dispatcher', async () => {
  const piMcp = await loadPiMcpInternals();
  // Undici fast timers tick at ~500 ms (1 s resolution); 1600 ms reliably exceeds a 100 ms limit.
  const slowDelayMs = 1_600;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const server = createServer((req, res) => {
    if (req.url === '/ready') {
      res.writeHead(200, { connection: 'close', 'content-type': 'text/plain' });
      res.end('ok');
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const { id } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number };
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { connection: 'close', 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { delayed: true } }));
      }, slowDelayMs);
      timers.add(timer);
      res.on('close', () => {
        clearTimeout(timer);
        timers.delete(timer);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  // Prime Node's built-in fetch so its global dispatcher is initialized before swapping.
  const ready = await globalThis.fetch(`${baseUrl}/ready`);
  await ready.text();
  const originalDispatcher = getGlobalDispatcher();
  const shortGlobalDispatcher = new Agent({ headersTimeout: 100, bodyTimeout: 100 });
  const entry = {
    name: 'openkit-work',
    config: { url: `${baseUrl}/mcp/openkit-work` },
    scope: 'extension' as const,
    source: 'OpenKit',
  };
  const gate = new OpenKitMcpGate({
    managed: [entry],
    agentDir: '/tmp/agent',
    cwd: '/tmp/work',
    secrets: [],
    ...piMcp,
  });
  const transport = gate.createTransport(entry, '/tmp/work', undefined);
  const received: unknown[] = [];
  transport.onMessage((message) => {
    received.push(message);
  });
  setGlobalDispatcher(shortGlobalDispatcher);
  try {
    await transport.start();
    const [knowledgeResult, echoResult] = await Promise.allSettled([
      transport.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'knowledge_ask' },
      }),
      transport.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'echo' },
      }),
    ]);
    expect(knowledgeResult.status).toBe('fulfilled');
    expect(received).toEqual([{ jsonrpc: '2.0', id: 1, result: { delayed: true } }]);
    expect(echoResult.status).toBe('rejected');
    const cause =
      echoResult.status === 'rejected' && echoResult.reason instanceof Error
        ? (echoResult.reason.cause as { code?: string } | undefined)
        : undefined;
    expect(cause?.code).toBe('UND_ERR_HEADERS_TIMEOUT');
  } finally {
    setGlobalDispatcher(originalDispatcher);
    await transport.close();
    for (const timer of timers) clearTimeout(timer);
    await shortGlobalDispatcher.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/** Exercises the native message hook and Pi's binary resource conversion together. */
describe('OpenKit MCP binary resource redaction', () => {
  it.each([
    ['credential', true, 'ff00805b72656461637465645dfe01'],
    ['no credential', false, 'ff0080fe01'],
  ])('preserves exact binary bytes with %s', async (_case, includeCredential, expected) => {
    const credential = 'a'.repeat(43);
    let receive: (message: unknown) => void = () => {};
    const transport = {
      close: async () => {},
      onError: () => {},
      onMessage: (listener: (message: unknown) => void) => {
        receive = listener;
      },
      send: async () => {},
    };
    const gate = new OpenKitMcpGate({
      managed: [
        {
          name: 'openkit-work',
          config: { url: 'http://127.0.0.1/mcp/openkit-work' },
          scope: 'extension',
          source: 'OpenKit',
        },
      ],
      agentDir: '/tmp/agent',
      createDefaultTransport: (() => transport) as never,
      cwd: '/tmp/work',
      loadMcpConfig: (() => ({ servers: [] })) as never,
      secrets: [credential],
    });
    const wrapped = gate.createTransport(
      { name: 'openkit-work' } as never,
      '/tmp/work',
      undefined as never
    );
    let delivered: unknown;
    wrapped.onMessage((message) => {
      delivered = message;
    });
    const bytes = Buffer.concat([
      Buffer.from('ff0080', 'hex'),
      ...(includeCredential ? [Buffer.from(credential)] : []),
      Buffer.from('fe01', 'hex'),
    ]);
    receive({
      content: [
        {
          type: 'resource',
          resource: {
            uri: 'test://binary.bin',
            mimeType: 'application/octet-stream',
            blob: bytes.toString('base64'),
          },
        },
      ],
    });
    const entry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
    const tools = await import(pathToFileURL(join(dirname(entry), 'extensions/mcp/tools.js')).href);
    let saved: Buffer | undefined;
    await tools.convertMcpResult('openkit-work', 'echo', delivered, {
      saveOutput: async (data: Buffer) => {
        saved = data;
        return '/tmp/binary.bin';
      },
    });
    expect(saved?.toString('hex')).toBe(expected);
  });
});
