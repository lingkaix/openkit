// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { resolveWorkspaceMcpServer } from '@openkit/config-schema';
import { describe, expect, it, vi } from 'vitest';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { createMcpHttpStub } from '../test-support/mcp-http-stub.js';
import { mcpToolSchemaContentDigest } from './mcp-tool-schema-snapshots.js';
import { createDefaultWorkerMcpGateway, MCP_RESULT_MAX_BYTES } from './worker-mcp-gateway.js';

describe('worker MCP gateway', () => {
  it('measures and reuses an authenticated 127KiB catalog without re-listing each effect', async () => {
    const upstream = await createMcpHttpStub({
      listChanged: true,
      catalogDescription: 'x'.repeat(127 * 1024),
      beforeList: async () => new Promise((resolve) => setTimeout(resolve, 25)),
    });
    const { coreDb, gateway } = await createAuditedGateway();
    const input = {
      credentials: { bearer: 'pool-benchmark-fixture' },
      credentialGrantIds: ['pool-grant-fixture'],
      recheckAdmission: vi.fn(),
      server: httpTestServer(upstream.url, 2_000),
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    };
    const listMs: number[] = [];
    try {
      for (let index = 0; index < 20; index++) {
        const start = performance.now();
        await gateway.listTools(input);
        listMs.push(performance.now() - start);
        await gateway.callTool({
          ...input,
          arguments: { message: `effect-${index}` },
          toolName: 'echo',
        });
      }
      const sorted = [...listMs].sort((a, b) => a - b);
      const counts = {
        lists: upstream.observed.filter((request) => request.endsWith('|tools/list')).length,
        initializes: upstream.observed.filter((request) => request.endsWith('|initialize')).length,
        deletes: upstream.observed.filter((request) => request.endsWith('|DELETE|')).length,
        effects: upstream.observed.filter((request) => request.endsWith('|tools/call')).length,
      };
      console.info(
        'mcp-list-phase-loopback',
        JSON.stringify({
          samples: 20,
          catalogBytes: 127 * 1024,
          p50Ms: sorted[9],
          p95Ms: sorted[18],
          ...counts,
        })
      );
      expect(counts).toEqual({ lists: 1, initializes: 1, deletes: 0, effects: 20 });
      expect(input.recheckAdmission.mock.calls.length).toBeGreaterThanOrEqual(40);
    } finally {
      await gateway.close();
      await upstream.close();
      coreDb.sqlite.close();
    }
  });

  it.each([undefined, '2026-07-28'] as const)(
    'invalidates its session catalog on real notifications in era %s',
    async (protocolEra) => {
      const upstream = await createMcpHttpStub({
        listChanged: true,
        catalogDescription: 'A',
        catalogTtlMs: 10_000,
        ...(protocolEra ? { protocolEra } : {}),
      });
      const { coreDb, gateway } = await createAuditedGateway();
      const input = {
        credentials: { bearer: 'notification-fixture' },
        credentialGrantIds: ['notification-grant'],
        server: httpTestServer(upstream.url, 2_000),
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        recheckAdmission: vi.fn(),
      };
      try {
        expect((await gateway.listTools(input)).tools[0]?.inputSchema.description).toBe('A');
        const hit = await gateway.listTools(input);
        expect(hit.tools[0]?.inputSchema.description).toBe('A');
        expect(hit).toMatchObject({ credentialsMaterialized: false });
        expect(upstream.observed.filter((request) => request.endsWith('|tools/list'))).toHaveLength(
          1
        );
        for (const description of ['B', 'A']) {
          await upstream.setCatalogDescription(description);
          await vi.waitFor(async () =>
            expect((await gateway.listTools(input)).tools[0]?.inputSchema.description).toBe(
              description
            )
          );
        }
        expect(upstream.observed.filter((request) => request.endsWith('|tools/list'))).toHaveLength(
          3
        );
      } finally {
        await gateway.close();
        await upstream.close();
        coreDb.sqlite.close();
      }
    }
  );

  it('honors an explicit zero TTL even when list notifications are supported', async () => {
    const upstream = await createMcpHttpStub({
      listChanged: true,
      catalogTtlMs: 0,
      catalogDescription: 'A',
    });
    const { coreDb, gateway } = await createAuditedGateway();
    const input = {
      server: httpTestServer(upstream.url, 2_000),
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    };
    try {
      await gateway.listTools(input);
      await upstream.setCatalogDescription('B', false);
      expect((await gateway.listTools(input)).tools[0]?.inputSchema.description).toBe('B');
      expect(upstream.observed.filter((request) => request.endsWith('|tools/list'))).toHaveLength(
        2
      );
    } finally {
      await gateway.close();
      await upstream.close();
      coreDb.sqlite.close();
    }
  });

  it('refreshes non-notifying catalogs on every invocation despite an upstream TTL hint', async () => {
    const upstream = await createMcpHttpStub({ catalogTtlMs: 600_000, catalogDescription: 'A' });
    const { coreDb, gateway } = await createAuditedGateway();
    const input = {
      server: httpTestServer(upstream.url, 2_000),
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    };
    try {
      await gateway.listTools(input);
      await upstream.setCatalogDescription('B', false);
      expect((await gateway.listTools(input)).tools[0]?.inputSchema.description).toBe('B');
      expect(upstream.observed.filter((request) => request.endsWith('|tools/list'))).toHaveLength(
        2
      );
    } finally {
      await gateway.close();
      await upstream.close();
      coreDb.sqlite.close();
    }
  });

  it('bounds a notifying catalog age even when the server supplies a long TTL', async () => {
    const upstream = await createMcpHttpStub({
      listChanged: true,
      catalogTtlMs: 600_000,
      catalogDescription: 'A',
    });
    const { coreDb, gateway } = await createAuditedGateway();
    const input = {
      server: httpTestServer(upstream.url, 2_000),
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    };
    let now = Date.now();
    const date = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await gateway.listTools(input);
      await upstream.setCatalogDescription('B', false);
      expect((await gateway.listTools(input)).tools[0]?.inputSchema.description).toBe('A');
      now += 10_001;
      expect((await gateway.listTools(input)).tools[0]?.inputSchema.description).toBe('B');
      expect(upstream.observed.filter((request) => request.endsWith('|tools/list'))).toHaveLength(
        2
      );
    } finally {
      date.mockRestore();
      await gateway.close();
      await upstream.close();
      coreDb.sqlite.close();
    }
  });

  it('reuses authenticated HTTP across idle ticks without background credential contact, then expires it', async () => {
    const upstream = await createMcpHttpStub({ listChanged: true });
    const { coreDb, gateway } = await createAuditedGateway();
    const input = {
      credentials: { bearer: 'idle-fixture' },
      credentialGrantIds: ['idle-grant'],
      server: httpTestServer(upstream.url, 2_000),
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    };
    vi.useFakeTimers({ toFake: ['clearTimeout', 'setTimeout'] });
    try {
      await gateway.listTools(input);
      const contacted = [...upstream.observed];
      await vi.advanceTimersByTimeAsync(15_000);
      expect(upstream.observed).toEqual(contacted);
      expect(gateway.getServerHealth(input)).toBe('ready');
      await gateway.callTool({ ...input, arguments: { message: 'reuse' }, toolName: 'echo' });
      expect(upstream.observed.filter((request) => request.endsWith('|initialize'))).toHaveLength(
        1
      );
      await vi.advanceTimersByTimeAsync(60_000);
      vi.useRealTimers();
      await vi.waitFor(() => expect(gateway.getServerHealth(input)).toBe('inactive'));
      expect(upstream.observed.filter((request) => request.endsWith('|DELETE|'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      await gateway.close();
      await upstream.close();
      coreDb.sqlite.close();
    }
  });

  it('rechecks admission before a catalog hit and partitions pooled material by exact grants', async () => {
    const upstream = await createMcpHttpStub({ listChanged: true });
    const { coreDb, gateway } = await createAuditedGateway();
    const admission = vi.fn();
    const input = {
      credentials: { bearer: 'same-material-fixture' },
      credentialGrantIds: ['grant-A'],
      recheckAdmission: admission,
      server: httpTestServer(upstream.url, 2_000),
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    };
    try {
      await gateway.listTools(input);
      await gateway.listTools({ ...input, credentialGrantIds: ['grant-B'] });
      expect(upstream.observed.filter((request) => request.endsWith('|initialize'))).toHaveLength(
        2
      );
      await gateway.closeCredentialGrants!(['grant-A']);
      const before = upstream.observed.length;
      admission.mockImplementationOnce(() => {
        throw new Error('current admission revoked');
      });
      await expect(
        gateway.listTools({ ...input, credentialGrantIds: ['grant-B'] })
      ).rejects.toMatchObject({ code: 'mcp-server-unavailable' });
      expect(
        upstream.observed
          .slice(before)
          .some((request) => request.endsWith('|tools/list') || request.endsWith('|tools/call'))
      ).toBe(false);
    } finally {
      await gateway.close();
      await upstream.close();
      coreDb.sqlite.close();
    }
  });

  it('preserves the real upstream HTTP status without retaining its body', async () => {
    const upstream = await createMcpHttpStub({
      httpFailure: { method: 'tools/call', status: 503 },
    });
    const gateway = createDefaultWorkerMcpGateway();
    try {
      const error = await gateway
        .callTool({
          server: httpTestServer(upstream.url, 2_000),
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          toolName: 'echo',
          arguments: { message: 'safe' },
        })
        .catch((failure: unknown) => failure);
      expect(error).toMatchObject({ code: 'mcp-call-failed', upstreamHttpStatus: 503 });
      expect(String(error)).not.toContain('UPSTREAM_PRIVATE_BODY_CANARY');
      expect(upstream.observed.some((request) => request.endsWith('|tools/call'))).toBe(true);
    } finally {
      await gateway.close();
      await upstream.close();
    }
  });

  it('preserves the exact refused semantic-result byte size', async () => {
    const upstream = await createMcpHttpStub();
    const gateway = createDefaultWorkerMcpGateway();
    const message = 'x'.repeat(MCP_RESULT_MAX_BYTES);
    try {
      await expect(
        gateway.callTool({
          server: httpTestServer(upstream.url, 2_000),
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          toolName: 'echo',
          arguments: { message },
        })
      ).rejects.toMatchObject({
        code: 'mcp-result-too-large',
        refusedResultBytes: Buffer.byteLength(
          JSON.stringify({ content: [{ text: message, type: 'text' }] }),
          'utf8'
        ),
      });
    } finally {
      await gateway.close();
      await upstream.close();
    }
  });

  it('logs upstream HTTP 429 during discovery before a tool call exists', async () => {
    const upstream = await createMcpHttpStub({
      httpFailure: { method: 'initialize', status: 429 },
    });
    const { coreDb, gateway } = await createAuditedGateway();
    const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(
        gateway.listTools({
          credentials: { bearer: 'rate-limit-fixture' },
          server: httpTestServer(upstream.url, 2_000),
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).rejects.toMatchObject({ code: 'mcp-server-unavailable', upstreamHttpStatus: 429 });
      expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual({
        severityText: 'WARN',
        body: 'MCP upstream rate limit.',
        attributes: {
          'openkit.error.code': 'mcp.upstream_rate_limited',
          'http.response.status_code': 429,
        },
      });
      expect(upstream.observed.some((request) => request.endsWith('|tools/call'))).toBe(false);
      expect(JSON.stringify(log.mock.calls)).not.toContain('UPSTREAM_PRIVATE_BODY_CANARY');
    } finally {
      log.mockRestore();
      await gateway.close();
      await upstream.close();
      coreDb.sqlite.close();
    }
  });

  it.each(['$id', '$ref'] as const)(
    'refuses invalid output %s before target contact and keeps a valid sibling usable',
    async (outputSchemaFault) => {
      const upstream = await createMcpHttpStub({ outputSchemaFault, protocolEra: '2026-07-28' });
      const gateway = createDefaultWorkerMcpGateway();
      const server = httpTestServer(upstream.url, 2_000);
      const input = { server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' };
      try {
        const listed = await gateway.listTools(input);
        expect(listed.tools.map((tool) => tool.name)).toEqual(['echo', 'valid-sibling']);
        expect(listed.tools.find((tool) => tool.name === 'echo')?.outputSchema).toMatchObject({
          [outputSchemaFault]: '1invalid://sdk-schema-canary',
        });
        // The real sibling recovery populates the SDK cache; Gateway discovery deliberately bypasses it.
        const sibling = await gateway.callTool({
          ...input,
          arguments: { message: 'valid sibling' },
          toolName: 'valid-sibling',
        });
        expect(sibling.structuredContent).toEqual({ message: 'valid sibling' });
        expect(upstream.observed.filter((request) => request.startsWith('handler|'))).toEqual([
          'handler|tools/call|valid-sibling',
          'handler|tools/call|valid-sibling',
        ]);
        expect(upstream.observed.filter((request) => request.endsWith('|tools/call'))).toHaveLength(
          2
        );
        const beforeBadCall = upstream.observed.length;
        const failure = await gateway
          .callTool({ ...input, arguments: { message: 'safe' }, toolName: 'echo' })
          .catch((error: unknown) => error);
        expect(upstream.observed.some((request) => request.endsWith('|tools/list'))).toBe(true);
        expect(
          upstream.observed
            .slice(beforeBadCall)
            .filter((request) => request.endsWith('|tools/call'))
        ).toEqual([]);
        expect(
          upstream.observed.filter((request) => request === 'handler|tools/call|echo')
        ).toEqual([]);
        // Worker MCP error normalization distinguishes this target from earlier sibling/discovery contact.
        expect(failure).toMatchObject({
          code: 'mcp-server-unavailable',
          message: 'MCP server is unavailable.',
          status: 503,
          upstreamEffect: 'not-contacted',
        });
        expect(JSON.stringify(failure)).not.toContain('sdk-schema-canary');
        expect(gateway.getServerHealth(input)).toBe('degraded');
      } finally {
        await gateway.close();
        await upstream.close();
      }
    }
  );

  it('keeps an actual header-mismatch call contacted when refreshed output compilation fails', async () => {
    const upstream = await createMcpHttpStub({
      outputSchemaFault: 'after-header-mismatch',
      protocolEra: '2026-07-28',
    });
    const gateway = createDefaultWorkerMcpGateway();
    const input = {
      server: httpTestServer(upstream.url, 2_000),
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    };
    try {
      const sibling = await gateway.callTool({
        ...input,
        arguments: { message: 'warm sibling' },
        toolName: 'valid-sibling',
      });
      expect(sibling.structuredContent).toEqual({ message: 'warm sibling' });
      expect(upstream.observed.filter((request) => request.startsWith('handler|'))).toEqual([
        'handler|tools/call|valid-sibling',
        'handler|tools/call|valid-sibling',
      ]);
      const beforeEcho = upstream.observed.length;
      const failure = await gateway
        .callTool({ ...input, arguments: { message: 'mirrored' }, toolName: 'echo' })
        .catch((error: unknown) => error);
      const methods = upstream.observed
        .slice(beforeEcho)
        .filter((request) => !request.startsWith('handler|'))
        .map((request) => request.split('|').at(-1));
      expect(methods[0]).toBe('tools/call');
      expect(methods.slice(1)).toContain('tools/list');
      expect(methods.filter((method) => method === 'tools/call')).toHaveLength(1);
      expect(upstream.observed.filter((request) => request === 'handler|tools/call|echo')).toEqual([
        'handler|tools/call|echo',
      ]);
      expect(
        upstream.observedHeaders.some((headers) => headers.get('mcp-param-message') === 'mirrored')
      ).toBe(true);
      expect(failure).toMatchObject({
        code: 'mcp-call-failed',
        message: 'MCP tool call failed.',
        status: 503,
        upstreamEffect: 'contacted',
      });
      expect(JSON.stringify(failure)).not.toContain('sdk-schema-canary');
      expect(gateway.getServerHealth(input)).toBe('degraded');
    } finally {
      await gateway.close();
      await upstream.close();
    }
  });

  it('keeps a cached schema refusal separate from an overlapping contacted sibling', async () => {
    let release!: () => void;
    const delayedResult = new Promise<void>((resolve) => {
      release = resolve;
    });
    const upstream = await createMcpHttpStub({
      outputSchemaFault: '$ref',
      protocolEra: '2026-07-28',
      delayedResult,
    });
    const gateway = createDefaultWorkerMcpGateway();
    const input = {
      server: httpTestServer(upstream.url, 2_000),
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    };
    let held: Promise<{ result: unknown } | { error: unknown }> | undefined;
    try {
      expect(
        await gateway.callTool({
          ...input,
          arguments: { message: 'warm sibling' },
          toolName: 'valid-sibling',
        })
      ).toMatchObject({ structuredContent: { message: 'warm sibling' } });
      expect(
        upstream.observed.filter((request) => request === 'handler|tools/call|valid-sibling')
      ).toHaveLength(2);
      held = gateway
        .callTool({ ...input, arguments: { message: 'delayed' }, toolName: 'valid-sibling' })
        .then(
          (result) => ({ result }),
          (error: unknown) => ({ error })
        );
      await vi.waitFor(() =>
        expect(
          upstream.observed.filter((request) => request === 'handler|tools/call|valid-sibling')
        ).toHaveLength(3)
      );
      // The sibling is still inside the real handler when this independent invocation fails.
      await expect(
        gateway.callTool({ ...input, arguments: { message: 'bad schema' }, toolName: 'echo' })
      ).rejects.toMatchObject({ code: 'mcp-server-unavailable', upstreamEffect: 'not-contacted' });
      expect(upstream.observed.filter((request) => request === 'handler|tools/call|echo')).toEqual(
        []
      );
      release();
      const outcome = await held;
      // Session discard may abort the sibling; its observed contact must never become no-contact.
      if ('error' in outcome)
        expect(outcome.error).not.toMatchObject({ upstreamEffect: 'not-contacted' });
      else expect(outcome.result).toMatchObject({ structuredContent: { message: 'delayed' } });
    } finally {
      release();
      await held;
      await gateway.close();
      await upstream.close();
    }
  });

  it.each(['same-origin', 'cross-origin'] as const)(
    'refuses %s MCP redirects before forwarding headers or a body',
    async (destination) => {
      const targetRequests: string[] = [];
      const sourceHeaders: Array<import('node:http').IncomingHttpHeaders> = [];
      let targetUrl = '';
      const http = createServer((request, response) => {
        if (request.url === '/target') {
          targetRequests.push(request.url);
          response.writeHead(500).end('Unexpected redirect target contact.');
          return;
        }
        sourceHeaders.push(request.headers);
        response.writeHead(307, { location: targetUrl }).end();
      });
      const target =
        destination === 'same-origin'
          ? http
          : createServer((request, response) => {
              targetRequests.push(request.url ?? '');
              response.writeHead(500).end('Unexpected redirect target contact.');
            });
      http.listen(0, '127.0.0.1');
      await once(http, 'listening');
      if (target !== http) {
        target.listen(0, '127.0.0.1');
        await once(target, 'listening');
      }
      const originAddress = http.address();
      const targetAddress = target.address();
      if (
        !originAddress ||
        typeof originAddress === 'string' ||
        !targetAddress ||
        typeof targetAddress === 'string'
      )
        throw new Error('Redirect fixture did not bind.');
      targetUrl = `http://127.0.0.1:${targetAddress.port}/target`;
      const { coreDb, gateway } = await createAuditedGateway();
      const server = httpTestServer(`http://127.0.0.1:${originAddress.port}/mcp`, 2_000);
      server.transport = {
        kind: 'http',
        endpoint: `http://127.0.0.1:${originAddress.port}/mcp`,
        headers: { 'x-fixed-canary': 'fixed-only-at-source' },
      };
      try {
        await expect(
          gateway.callTool({
            arguments: { message: 'body-only-at-source' },
            credentials: { bearer: 'synthetic-redirect-canary' },
            server,
            toolName: 'echo',
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          })
        ).rejects.toMatchObject({
          code: 'mcp-server-unavailable',
          message: 'MCP server is unavailable.',
        });
        expect(sourceHeaders.length).toBeGreaterThan(0);
        expect(sourceHeaders[0]).toMatchObject({
          authorization: 'Bearer synthetic-redirect-canary',
          'x-fixed-canary': 'fixed-only-at-source',
        });
        // MCP Catalog Management forbids any redirect target contact, even on the same origin.
        expect(targetRequests).toEqual([]);
      } finally {
        await gateway.close();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(coreDb.dataRoot, { force: true, recursive: true });
        await new Promise<void>((resolve) => http.close(() => resolve()));
        if (target !== http) await new Promise<void>((resolve) => target.close(() => resolve()));
      }
    }
  );

  it('sends exactly one SDK bearer Authorization value over a mixed-case fixed header', async () => {
    const upstream = await createMcpHttpStub();
    const { coreDb, gateway } = await createAuditedGateway();
    const server = httpTestServer(upstream.url, 2_000);
    server.transport = {
      kind: 'http',
      endpoint: upstream.url,
      headers: { authorization: 'ordinary-placeholder' },
    };
    try {
      await gateway.callTool({
        arguments: { message: 'safe' },
        credentials: { bearer: 'synthetic-bearer-canary' },
        server,
        toolName: 'echo',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      expect(upstream.observedHeaders.length).toBeGreaterThan(0);
      expect(
        upstream.observedHeaders.every(
          (headers) => headers.get('authorization') === 'Bearer synthetic-bearer-canary'
        )
      ).toBe(true);
      expect(
        gateway.getServerHealth({ server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' })
      ).toBe('ready');
    } finally {
      await gateway.close();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(coreDb.dataRoot, { force: true, recursive: true });
      await upstream.close();
    }
  });

  it.each(['Authorization', 'X-API-Key'])(
    'replaces a mixed-case ordinary %s header with exact raw Vault bytes',
    async (name) => {
      const upstream = await createMcpHttpStub();
      const { coreDb, gateway } = await createAuditedGateway();
      const server = httpTestServer(upstream.url, 2_000);
      server.transport = {
        kind: 'http',
        endpoint: upstream.url,
        headers: { [name.toLowerCase()]: 'ordinary-placeholder' },
      };
      try {
        await gateway.listTools({
          credentials: { headers: { [name]: 'raw-"quoted\\slash-canary' } },
          server,
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        });
        expect(upstream.observedHeaders.length).toBeGreaterThan(0);
        expect(
          upstream.observedHeaders.every(
            (headers) => headers.get(name) === 'raw-"quoted\\slash-canary'
          )
        ).toBe(true);
      } finally {
        await gateway.close();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(coreDb.dataRoot, { force: true, recursive: true });
        await upstream.close();
      }
    }
  );

  it.each(['raw', 'complete', 'query-encoded'] as const)(
    'refuses a tool list echoing the %s credential value',
    async (form) => {
      const canary = 'synthetic-canary/with+encoding=';
      const encoded = new URLSearchParams({ token: canary }).toString().slice('token='.length);
      const echo = form === 'raw' ? canary : form === 'complete' ? `Bearer ${canary}` : encoded;
      const upstream = await createMcpHttpStub({ credentialListEcho: echo });
      const { coreDb, gateway } = await createAuditedGateway();
      try {
        await expect(
          gateway.listTools({
            credentials: {
              bearer: canary,
              ...(form === 'query-encoded' ? { query: { token: canary } } : {}),
            },
            server: httpTestServer(upstream.url, 2_000),
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          })
        ).rejects.toMatchObject({ code: 'mcp-server-unavailable' });
      } finally {
        await gateway.close();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(coreDb.dataRoot, { force: true, recursive: true });
        await upstream.close();
      }
    }
  );

  it.each(['raw', 'complete', 'query-encoded'] as const)(
    'refuses result text and keys echoing the %s credential value',
    async (form) => {
      const canary = 'synthetic-canary/with+encoding=';
      const echo =
        form === 'raw'
          ? canary
          : form === 'complete'
            ? `Bearer ${canary}`
            : new URLSearchParams({ token: canary }).toString().slice('token='.length);
      const upstream = await createMcpHttpStub({ credentialEcho: echo });
      const { coreDb, gateway } = await createAuditedGateway();
      try {
        for (const message of ['leak', 'key-leak']) {
          await expect(
            gateway.callTool({
              arguments: { message },
              credentials: {
                bearer: canary,
                ...(form === 'query-encoded' ? { query: { token: canary } } : {}),
              },
              server: httpTestServer(upstream.url, 2_000),
              toolName: 'echo',
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            })
          ).rejects.toMatchObject({
            code: 'mcp-call-failed',
            upstreamEffect: 'contacted',
            credentialsMaterialized: true,
          });
        }
        expect(
          upstream.observedHeaders.every(
            (headers) => headers.get('authorization') === `Bearer ${canary}`
          )
        ).toBe(true);
        if (form === 'query-encoded')
          expect(upstream.observed.every((request) => request.split('|')[1] === canary)).toBe(true);
      } finally {
        await gateway.close();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(coreDb.dataRoot, { force: true, recursive: true });
        await upstream.close();
      }
    }
  );

  it.each(['', 'canary\r\ninvalid', 'canary\0invalid', 'canary\u0100invalid', 'canary '])(
    'refuses invalid bearer material %j before upstream contact',
    async (bearer) => {
      const upstream = await createMcpHttpStub();
      const { coreDb, gateway } = await createAuditedGateway();
      try {
        await expect(
          gateway.listTools({
            credentials: { bearer },
            server: httpTestServer(upstream.url, 2_000),
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          })
        ).rejects.toMatchObject({ code: 'mcp-server-unavailable' });
        expect(upstream.observed).toEqual([]);
      } finally {
        await gateway.close();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(coreDb.dataRoot, { force: true, recursive: true });
        await upstream.close();
      }
    }
  );

  it.each([401, 403])(
    'makes one request and no metadata request after static bearer HTTP %s',
    async (status) => {
      const requests: Array<{ authorization: string | undefined; url: string | undefined }> = [];
      const http = createServer((request, response) => {
        requests.push({ authorization: request.headers.authorization, url: request.url });
        response.writeHead(status, {
          'www-authenticate': `Bearer error="${status === 403 ? 'insufficient_scope' : 'invalid_token'}", resource_metadata="http://${request.headers.host}/metadata", scope="extra"`,
        });
        response.end('Synthetic static authentication refusal.');
      });
      http.listen(0, '127.0.0.1');
      await once(http, 'listening');
      const address = http.address();
      if (!address || typeof address === 'string')
        throw new Error('Synthetic HTTP server did not bind.');
      const { coreDb, gateway } = await createAuditedGateway();
      try {
        await expect(
          gateway.listTools({
            credentials: { bearer: 'static-auth-canary' },
            server: httpTestServer(`http://127.0.0.1:${address.port}/mcp`, 2_000),
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          })
        ).rejects.toMatchObject({
          code: 'mcp-server-unavailable',
          message: 'MCP server is unavailable.',
        });
        expect(requests).toEqual([{ authorization: 'Bearer static-auth-canary', url: '/mcp' }]);
      } finally {
        await gateway.close();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
        rmSync(coreDb.dataRoot, { force: true, recursive: true });
        await new Promise<void>((resolve, reject) =>
          http.close((error) => (error ? reject(error) : resolve()))
        );
      }
    }
  );

  it('canonicalizes tool order and nested schema keys for snapshot identity', () => {
    const first = [
      { name: 'é', inputSchema: { é: true, é: false } },
      { name: 'é', inputSchema: { é: false, é: true } },
      { name: 'zeta', inputSchema: { type: 'object', properties: { z: { type: 'string' } } } },
      {
        name: 'alpha',
        inputSchema: {
          required: ['value'],
          properties: { value: { minLength: 1, type: 'string' } },
          type: 'object',
        },
      },
    ];
    const reordered = [
      { name: 'é', inputSchema: { é: true, é: false } },
      { name: 'é', inputSchema: { é: false, é: true } },
      {
        name: 'alpha',
        inputSchema: {
          type: 'object',
          properties: { value: { type: 'string', minLength: 1 } },
          required: ['value'],
        },
      },
      { name: 'zeta', inputSchema: { properties: { z: { type: 'string' } }, type: 'object' } },
    ];

    expect(mcpToolSchemaContentDigest(first)).toBe(mcpToolSchemaContentDigest(reordered));
  });

  it('uses one SDK-managed stdio session for live schemas and tool calls', async () => {
    vi.useFakeTimers({ toFake: ['clearTimeout', 'setTimeout'] });
    const ping = vi.spyOn(Client.prototype, 'ping').mockResolvedValue({});
    const gateway = createDefaultWorkerMcpGateway();
    const server = resolveWorkspaceMcpServer({
      catalog: {
        schemaVersion: 1,
        servers: [
          {
            allowedTools: ['echo'],
            credentialBindings: [],
            enabled: true,
            id: 'echo',
            pinnedSchemaSnapshotId: null,
            componentVersionDigest: `sha256:${'6'.repeat(64)}`,
            bindingRevision: 1,
            lineage: { pluginMemberKey: null, pluginVersionDigest: null },
            schemaPolicy: 'tracking',
            timeoutMs: 2_000,
            transport: {
              args: [fileURLToPath(new URL('../test-support/mcp-stdio-stub.mjs', import.meta.url))],
              command: process.execPath,
              environment: {},
              kind: 'stdio',
            },
          },
        ],
      },
      serverId: 'echo',
    });

    try {
      await expect(
        gateway.listTools({ server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' })
      ).resolves.toMatchObject({
        serverVersion: '1.0.0',
        tools: [{ name: 'echo' }],
      });
      const first = await gateway.callTool({
        arguments: { message: 'first' },
        server,
        toolName: 'echo',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const second = await gateway.callTool({
        arguments: { message: 'second' },
        server,
        toolName: 'echo',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });

      expect(first.structuredContent).toMatchObject({ message: 'first' });
      expect(second.structuredContent).toMatchObject({
        message: 'second',
        pid: (first.structuredContent as { pid: number }).pid,
      });
      expect(
        gateway.getServerHealth({ server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' })
      ).toBe('ready');
      for (let elapsed = 0; elapsed < 60_000; elapsed += 15_000) {
        await vi.advanceTimersByTimeAsync(15_000);
        for (let attempt = 0; attempt < 10; attempt += 1) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      await vi.advanceTimersByTimeAsync(5_000);
      expect(
        gateway.getServerHealth({ server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' })
      ).toBe('inactive');
    } finally {
      await gateway.close();
      ping.mockRestore();
      vi.useRealTimers();
    }
  });

  it('degrades a cached stdio session when its health check observes child exit', async () => {
    const gateway = createDefaultWorkerMcpGateway();
    const server = resolveWorkspaceMcpServer({
      catalog: {
        schemaVersion: 1,
        servers: [
          {
            allowedTools: ['echo'],
            credentialBindings: [],
            enabled: true,
            id: 'echo',
            pinnedSchemaSnapshotId: null,
            componentVersionDigest: `sha256:${'6'.repeat(64)}`,
            bindingRevision: 1,
            lineage: { pluginMemberKey: null, pluginVersionDigest: null },
            schemaPolicy: 'tracking',
            timeoutMs: 2_000,
            transport: {
              args: [fileURLToPath(new URL('../test-support/mcp-stdio-stub.mjs', import.meta.url))],
              command: process.execPath,
              environment: {},
              kind: 'stdio',
            },
          },
        ],
      },
      serverId: 'echo',
    });

    try {
      const result = await gateway.callTool({
        arguments: { message: 'pid' },
        server,
        toolName: 'echo',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      const pid = (result.structuredContent as { pid: number }).pid;
      expect(
        gateway.getServerHealth({ server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' })
      ).toBe('ready');

      process.kill(pid, 'SIGTERM');
      await vi.waitFor(
        () => {
          expect(
            gateway.getServerHealth({
              server,
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            })
          ).toBe('degraded');
        },
        { timeout: 2_000 }
      );
    } finally {
      await gateway.close();
    }
  });

  it('classifies bounded result, crash, and tool-error effects', async () => {
    const gateway = createDefaultWorkerMcpGateway();
    const server = resolveWorkspaceMcpServer({
      catalog: {
        schemaVersion: 1,
        servers: [
          {
            allowedTools: ['echo'],
            credentialBindings: [],
            enabled: true,
            id: 'echo',
            pinnedSchemaSnapshotId: null,
            componentVersionDigest: `sha256:${'6'.repeat(64)}`,
            bindingRevision: 1,
            lineage: { pluginMemberKey: null, pluginVersionDigest: null },
            schemaPolicy: 'tracking',
            timeoutMs: 5_000,
            transport: {
              args: [fileURLToPath(new URL('../test-support/mcp-stdio-stub.mjs', import.meta.url))],
              command: process.execPath,
              environment: {},
              kind: 'stdio',
            },
          },
        ],
      },
      serverId: 'echo',
    });

    try {
      await expect(
        gateway.callTool({
          arguments: { message: 'oversize' },
          server,
          toolName: 'echo',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).rejects.toMatchObject({
        code: 'mcp-result-too-large',
        message:
          'MCP tool result exceeds the capability response limit. Route bulk output through artifacts or the data plane.',
        status: 413,
        upstreamEffect: 'contacted',
      });
      await expect(
        gateway.callTool({
          arguments: { message: 'crash' },
          server,
          toolName: 'echo',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).rejects.toMatchObject({ code: 'mcp-call-failed', upstreamEffect: 'unknown' });
      await expect(
        gateway.callTool({
          arguments: { message: 'tool-error' },
          server,
          toolName: 'echo',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).rejects.toMatchObject({ code: 'mcp-call-failed', upstreamEffect: 'contacted' });
    } finally {
      await gateway.close();
    }
  });

  it('classifies a tool-call timeout after successful initialization', async () => {
    const gateway = createDefaultWorkerMcpGateway();
    const server = stdioTestServer(5_000);

    try {
      await expect(
        gateway.listTools({ server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' })
      ).resolves.toMatchObject({
        tools: [{ name: 'echo' }],
      });
      await expect(
        gateway.callTool({
          arguments: { message: 'timeout' },
          server,
          toolName: 'echo',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).rejects.toMatchObject({ code: 'mcp-timeout', upstreamEffect: 'unknown' });
      expect(
        gateway.getServerHealth({ server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' })
      ).toBe('degraded');
    } finally {
      await gateway.close();
    }
  });

  it.each([
    ['semantic result', 512 * 1024],
    ['native response envelope', 1024 * 1024],
  ] as const)(
    'rejects an oversized tools/list %s without truncation or tool contact',
    async (_boundary, bytes) => {
      const upstream = await createMcpHttpStub({ credentialListEcho: 'a'.repeat(bytes) });
      const gateway = createDefaultWorkerMcpGateway();
      try {
        await expect
          .soft(
            gateway.listTools({
              server: httpTestServer(upstream.url, 2_000),
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            })
          )
          .rejects.toMatchObject({
            code: 'mcp-result-too-large',
            status: 413,
            upstreamEffect: 'contacted',
            message: expect.stringMatching(/artifacts.*data plane/i),
          });
        expect(upstream.observed.some((request) => request.endsWith('|initialize'))).toBe(true);
        expect(upstream.observed.some((request) => request.endsWith('|tools/list'))).toBe(true);
        expect(upstream.observed.some((request) => request.endsWith('|tools/call'))).toBe(false);
      } finally {
        await gateway.close();
        await upstream.close();
      }
    }
  );

  it('rejects a chunked HTTP result at the transport byte boundary', async () => {
    const upstream = await createMcpHttpStub({ chunkedCallResultBytes: 1024 * 1024 });
    const gateway = createDefaultWorkerMcpGateway();
    const server = httpTestServer(upstream.url, 2_000);

    try {
      await expect(
        gateway.callTool({
          arguments: { message: 'oversized-chunked' },
          server,
          toolName: 'echo',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).rejects.toMatchObject({
        code: 'mcp-result-too-large',
        message:
          'MCP tool result exceeds the capability response limit. Route bulk output through artifacts or the data plane.',
        status: 413,
        upstreamEffect: 'contacted',
      });
    } finally {
      await gateway.close();
      await upstream.close();
    }
  });

  it('does not attribute an oversized HTTP initialization response to a tool effect', async () => {
    const upstream = await createMcpHttpStub({ chunkedInitializeResultBytes: 1024 * 1024 });
    const gateway = createDefaultWorkerMcpGateway();
    const server = httpTestServer(upstream.url, 2_000);

    try {
      await expect(
        gateway.callTool({
          arguments: { message: 'never-dispatched' },
          server,
          toolName: 'echo',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).rejects.toMatchObject({
        code: 'mcp-server-unavailable',
        upstreamEffect: 'not-contacted',
      });
      expect(upstream.observed.some((request) => request.endsWith('|tools/call'))).toBe(false);
    } finally {
      await gateway.close();
      await upstream.close();
    }
  });

  it('bounds initialization and drains gateway-private stdio stderr', async () => {
    const { coreDb, gateway } = await createAuditedGateway();
    const floodServer = stdioTestServer(2_000);
    const floodCredential = 'flood-enabled-private-value';

    try {
      const live = await gateway.listTools({
        credentials: { environment: { OPENKIT_MCP_STDERR_FLOOD: floodCredential } },
        server: floodServer,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      expect(live.tools).toMatchObject([{ name: 'echo' }]);
      expect(JSON.stringify(live)).not.toContain('private-stderr-canary');
      const startedAt = performance.now();
      await expect(
        gateway.listTools({
          credentials: { environment: { OPENKIT_MCP_INIT_HANG: 'hang-private-value' } },
          server: stdioTestServer(50),
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).rejects.toMatchObject({ code: 'mcp-timeout', credentialsMaterialized: true });
      expect(performance.now() - startedAt).toBeLessThan(6_000);
    } finally {
      await gateway.close();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('cancels an in-flight stdio call and fences its session', async () => {
    const gateway = createDefaultWorkerMcpGateway();
    const callLog = join(mkdtempSync(join(tmpdir(), 'mcp-inflight-')), 'calls.log');
    const server = stdioTestServer(2_000, callLog);
    const cancellation = new AbortController();

    try {
      await gateway.listTools({ server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' });
      const call = gateway.callTool({
        arguments: { message: 'timeout' },
        server,
        signal: cancellation.signal,
        toolName: 'echo',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      await vi.waitFor(
        () => {
          expect(readFileSync(callLog, 'utf8')).toContain('timeout');
        },
        { timeout: 5_000 }
      );
      cancellation.abort();
      await expect(call).rejects.toMatchObject({
        cancelled: true,
        code: 'mcp-call-failed',
        upstreamEffect: 'unknown',
      });
      expect(
        gateway.getServerHealth({ server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' })
      ).toBe('degraded');
    } finally {
      await gateway.close();
    }
  });

  it('does not dispatch a pre-cancelled call or misclassify a provider race', async () => {
    const gateway = createDefaultWorkerMcpGateway();
    const server = stdioTestServer(2_000);
    const preCancelled = new AbortController();
    preCancelled.abort();

    try {
      await expect(
        gateway.listTools({
          server,
          signal: preCancelled.signal,
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).rejects.toMatchObject({ cancelled: true, upstreamEffect: 'not-contacted' });
      await expect(
        gateway.callTool({
          arguments: { message: 'blocked' },
          server,
          signal: preCancelled.signal,
          toolName: 'echo',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).rejects.toMatchObject({ cancelled: true, upstreamEffect: 'not-contacted' });
      expect(
        gateway.getServerHealth({ server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' })
      ).toBe('inactive');

      await gateway.listTools({ server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' });
      const cancellation = new AbortController();
      const originalCallTool = Client.prototype.callTool;
      let actualResult: Awaited<ReturnType<Client['callTool']>> | undefined;
      const callTool = vi
        .spyOn(Client.prototype, 'callTool')
        .mockImplementationOnce(async function (this: Client, ...args) {
          // Lose the result only after real target contact; a local-only throw proves no contact.
          actualResult = await Reflect.apply(originalCallTool, this, args);
          setImmediate(() => cancellation.abort());
          throw new Error('provider failed first');
        });
      try {
        await expect(
          gateway.callTool({
            arguments: { message: 'race' },
            server,
            signal: cancellation.signal,
            toolName: 'echo',
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          })
        ).rejects.toMatchObject({ cancelled: false, upstreamEffect: 'unknown' });
        expect(actualResult).toMatchObject({ structuredContent: { message: 'race' } });
        await new Promise<void>((resolve) => setImmediate(resolve));
      } finally {
        callTool.mockRestore();
      }
    } finally {
      await gateway.close();
    }
  });

  it('classifies caller cancellation while schema initialization is pending', async () => {
    const gateway = createDefaultWorkerMcpGateway();
    const cancellation = new AbortController();
    const connect = vi.spyOn(Client.prototype, 'connect').mockImplementationOnce(
      async (_transport, options) =>
        new Promise<never>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
            once: true,
          });
        })
    );

    try {
      const listing = gateway.listTools({
        server: stdioTestServer(2_000),
        signal: cancellation.signal,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      cancellation.abort();
      await expect(listing).rejects.toMatchObject({ cancelled: true });
    } finally {
      connect.mockRestore();
      await gateway.close();
    }
  });

  it('closes a pooled bearer HTTP session on explicit shutdown without health-pinging it', async () => {
    const upstream = await createMcpHttpStub();
    const { coreDb, gateway } = await createAuditedGateway();
    const input = {
      credentials: { bearer: 'revoked-private-value' },
      server: httpTestServer(upstream.url, 2_000),
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    };

    try {
      await gateway.listTools(input);
      await gateway.closeServer(input);
      await vi.waitFor(() => expect(gateway.getServerHealth(input)).toBe('inactive'));
      expect(upstream.observed.filter((request) => request.endsWith('|DELETE|'))).toHaveLength(1);
      const workspaceDb = openWorkspaceDb(
        coreDb.dataRoot,
        'ws_00000000-0000-7000-8000-000000000001'
      );
      try {
        expect(
          workspaceDb.sqlite
            .prepare(
              `SELECT action FROM audit_events
               WHERE action IN ('mcp.server.lifecycle.degraded', 'mcp.server.lifecycle.failed')`
            )
            .all()
        ).toEqual([]);
      } finally {
        workspaceDb.sqlite.close();
      }
      expect(upstream.observed.some((request) => request.endsWith('|ping'))).toBe(false);
    } finally {
      await gateway.close();
      await upstream.close();
      coreDb.sqlite.close();
    }
  });

  it.each(['ECONNRESET', 'ECONNREFUSED'])(
    'completes HTTP cleanup after DELETE fails with %s without changing the tool result',
    async (code) => {
      const upstream = await createMcpHttpStub();
      const { coreDb, gateway } = await createAuditedGateway();
      const input = {
        credentials: { headers: { authorization: 'cleanup-private-canary' } },
        server: httpTestServer(upstream.url, 2_000),
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      };
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const nativeFetch = globalThis.fetch;
      const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((request, init) => {
        if (init?.method === 'DELETE')
          return Promise.reject(
            new TypeError('cleanup-private-canary', {
              cause: Object.assign(new Error('cleanup-private-canary'), { code }),
            })
          );
        return nativeFetch(request, init);
      });
      const close = vi.spyOn(Client.prototype, 'close');
      try {
        const result = await gateway.callTool({
          ...input,
          arguments: { message: 'safe' },
          toolName: 'echo',
        });
        expect(result).toMatchObject({ content: [{ text: 'safe' }] });
        await expect(gateway.closeServer(input)).resolves.toBeUndefined();
        await expect(gateway.close()).resolves.toBeUndefined();
        expect(close).toHaveBeenCalled();
        expect(gateway.getServerHealth(input)).toBe('inactive');
        expect(result).toMatchObject({ content: [{ text: 'safe' }] });
        expect(warn).toHaveBeenCalledTimes(1);
        const diagnostic = JSON.parse(warn.mock.calls[0]![0]);
        expect(diagnostic).toMatchObject({ event: 'worker.mcp.session-termination-failed' });
        expect(JSON.stringify(diagnostic)).not.toContain('cleanup-private-canary');
        expect(JSON.stringify(diagnostic).length).toBeLessThan(256);
        const db = openWorkspaceDb(coreDb.dataRoot, input.workspaceId);
        try {
          expect(
            db.sqlite
              .prepare(
                "SELECT action FROM audit_events WHERE action IN ('mcp.server.lifecycle.failed','mcp.server.lifecycle.degraded')"
              )
              .all()
          ).toEqual([]);
        } finally {
          db.sqlite.close();
        }
      } finally {
        fetch.mockRestore();
        close.mockRestore();
        warn.mockRestore();
        await gateway.close();
        await upstream.close();
        coreDb.sqlite.close();
      }
    }
  );

  it('bounds a hanging HTTP DELETE and completes local cleanup', async () => {
    const upstreamOptions = { hangDelete: true };
    const upstream = await createMcpHttpStub(upstreamOptions);
    const { coreDb, gateway } = await createAuditedGateway();
    const input = {
      credentials: { headers: { authorization: 'bounded-private-value' } },
      server: httpTestServer(upstream.url, 50),
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    };
    const teardownSettlementDeadlineMs = 10_000;
    const cleanup = new AbortController();
    const nativeFetch = globalThis.fetch;
    // Only failure cleanup may release a DELETE if the production timeout stops working.
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((request, init) =>
      nativeFetch(
        request,
        init?.method === 'DELETE'
          ? {
              ...init,
              signal: AbortSignal.any([cleanup.signal, ...(init.signal ? [init.signal] : [])]),
            }
          : init
      )
    );
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const callOutcome = gateway
      .callTool({ ...input, arguments: { message: 'safe' }, toolName: 'echo' })
      .then(() => gateway.closeServer(input))
      .then(
        () => null,
        (error: unknown) => error
      );

    try {
      // Settlement while DELETE cannot complete proves the bound without a load-sensitive margin.
      const outcome = await Promise.race([
        callOutcome,
        new Promise<never>((_, reject) => {
          deadlineTimer = setTimeout(
            () => reject(new Error('Credential HTTP teardown did not settle while DELETE hung.')),
            teardownSettlementDeadlineMs
          );
        }),
      ]);
      clearTimeout(deadlineTimer);
      expect(outcome).toBeNull();
      expect(upstreamOptions.hangDelete).toBe(true);
      expect(upstream.observed.filter((request) => request.endsWith('|DELETE|'))).toHaveLength(1);
      expect(gateway.getServerHealth(input)).toBe('inactive');
      upstreamOptions.hangDelete = false;
      await gateway.closeServer(input);
      expect(gateway.getServerHealth(input)).toBe('inactive');
    } finally {
      clearTimeout(deadlineTimer);
      upstreamOptions.hangDelete = false;
      cleanup.abort();
      await callOutcome;
      fetch.mockRestore();
      await gateway.close();
      await upstream.close();
      coreDb.sqlite.close();
    }
  });

  it('retains initialization cleanup ownership until an exact retry succeeds', async () => {
    const upstream = await createMcpHttpStub();
    const { coreDb, gateway } = await createAuditedGateway();
    const input = {
      credentials: { headers: { authorization: 'init-retry-private-value' } },
      server: httpTestServer(upstream.url, 2_000),
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    };
    const connect = vi.spyOn(Client.prototype, 'connect').mockRejectedValueOnce(new Error('init'));
    const terminate = vi
      .spyOn(Client.prototype, 'close')
      .mockRejectedValueOnce(new Error('cleanup'));

    try {
      await expect(gateway.listTools(input)).rejects.toMatchObject({
        code: 'recovery_required',
      });
      await expect(gateway.listTools(input)).rejects.toMatchObject({
        code: 'recovery_required',
      });
      expect(connect).toHaveBeenCalledTimes(1);
      terminate.mockRestore();
      await gateway.closeServer(input);
      expect(gateway.getServerHealth(input)).toBe('inactive');
    } finally {
      connect.mockRestore();
      terminate.mockRestore();
      await gateway.close();
      await upstream.close();
      coreDb.sqlite.close();
    }
  });

  it('rejects fresh sessions once gateway shutdown starts', async () => {
    const upstream = await createMcpHttpStub();
    const gateway = createDefaultWorkerMcpGateway();
    const input = {
      server: httpTestServer(upstream.url, 2_000),
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    };
    let releaseTermination!: () => void;
    const heldTermination = new Promise<void>((resolve) => {
      releaseTermination = resolve;
    });
    const terminate = vi
      .spyOn(StreamableHTTPClientTransport.prototype, 'terminateSession')
      .mockImplementationOnce(() => heldTermination);

    try {
      await gateway.listTools(input);
      const closing = gateway.close();
      await vi.waitFor(() => expect(terminate).toHaveBeenCalledTimes(1));
      const initializations = upstream.observed.filter((request) =>
        request.endsWith('|initialize')
      );
      await expect(
        gateway.callTool({ ...input, arguments: { message: 'late' }, toolName: 'echo' })
      ).rejects.toMatchObject({ code: 'mcp-server-unavailable' });
      expect(upstream.observed.filter((request) => request.endsWith('|initialize'))).toEqual(
        initializations
      );
      releaseTermination();
      await closing;
    } finally {
      releaseTermination();
      terminate.mockRestore();
      await upstream.close();
    }
  });

  it('reaps a credential-bearing stdio descendant with its owned process group', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'worker-tool-process-group-'));
    const pidFile = join(dataRoot, 'descendant.pid');
    const requestFile = join(dataRoot, 'tool-requests');
    const credential = 'stdio-descendant-private-value';
    await createDemoStore({ dataRoot });
    await shutdownControlStoreWorkerClient();
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const gateway = createDefaultWorkerMcpGateway(coreDb);
    const server = stdioTestServer(10_000);
    if (server.transport.kind !== 'stdio') throw new Error('Expected stdio fixture.');
    server.transport.args.push(requestFile);
    const gatewayInput = {
      credentials: {
        environment: {
          OPENKIT_MCP_DESCENDANT_PID_FILE: pidFile,
          OPENKIT_MCP_DESCENDANT_SECRET: credential,
        },
      },
      server,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    };

    try {
      const activeCall = gateway.callTool({
        ...gatewayInput,
        arguments: { message: 'timeout' },
        toolName: 'echo',
      });
      const activeCallOutcome = activeCall.then(
        () => null,
        (error: unknown) => error
      );
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 15_000 });
      const descendant = JSON.parse(readFileSync(pidFile, 'utf8'));
      const descendantPid = descendant.pid;
      expect(descendant.credentialDigest).toBe(
        createHash('sha256').update(credential).digest('hex')
      );
      // A descendant receipt precedes initialization; prove the Tool request is in flight.
      await vi.waitFor(() => {
        expect(existsSync(requestFile)).toBe(true);
        expect(readFileSync(requestFile, 'utf8')).toContain('timeout');
      });
      await gateway.closeWorkspace('ws_00000000-0000-7000-8000-000000000001');
      expect(await activeCallOutcome).toMatchObject({ code: 'mcp-call-failed' });
      expect(() => process.kill(descendantPid, 0)).toThrow(
        expect.objectContaining({ code: 'ESRCH' })
      );
      rmSync(join(dataRoot, 'workspaces', 'ws_00000000-0000-7000-8000-000000000001'), {
        recursive: true,
      });
      vi.useFakeTimers({ toFake: ['clearTimeout', 'setTimeout'] });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(
        existsSync(join(dataRoot, 'workspaces', 'ws_00000000-0000-7000-8000-000000000001'))
      ).toBe(false);
    } finally {
      vi.useRealTimers();
      await gateway.close();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('keeps teardown ownership when a refused group signal cannot prove the descendant is gone', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'worker-tool-group-refusal-'));
    const pidFile = join(dataRoot, 'descendant.pid');
    const credential = 'stdio-refusal-private-value';
    await createDemoStore({ dataRoot });
    await shutdownControlStoreWorkerClient();
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const gateway = createDefaultWorkerMcpGateway(coreDb);
    const server = stdioTestServer(10_000);
    const gatewayInput = {
      credentials: {
        environment: {
          OPENKIT_MCP_DESCENDANT_PID_FILE: pidFile,
          OPENKIT_MCP_DESCENDANT_SECRET: credential,
        },
      },
      server,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    };
    const kill = process.kill.bind(process);
    let leaderPid = 0;
    const killed = vi.spyOn(process, 'kill').mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number
    ) => {
      const id = Number(pid);
      if (id < 0) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      if (leaderPid !== 0 && id === leaderPid) {
        throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      }
      return kill(pid, signal);
    }) as typeof process.kill);

    try {
      const activeCall = gateway.callTool({
        ...gatewayInput,
        arguments: { message: 'timeout' },
        toolName: 'echo',
      });
      const activeCallOutcome = activeCall.then(
        () => null,
        (error: unknown) => error
      );
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 15_000 });
      const descendant = JSON.parse(readFileSync(pidFile, 'utf8'));
      const descendantPid = descendant.pid as number;
      leaderPid = descendant.supervisorPid;
      expect(leaderPid).toBeGreaterThan(0);
      expect(kill(-leaderPid, 0)).toBe(true);
      await expect(
        gateway.closeWorkspace('ws_00000000-0000-7000-8000-000000000001')
      ).rejects.toThrow('MCP stdio process group remained addressable after SIGKILL.');
      expect(() => process.kill(descendantPid, 0)).not.toThrow();
      await expect(gateway.listTools(gatewayInput)).rejects.toMatchObject({
        code: 'recovery_required',
      });
      expect(await activeCallOutcome).toMatchObject({ code: 'recovery_required' });
    } finally {
      killed.mockRestore();
      await gateway.close();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('reaps a credential-bearing descendant when stdio initialization exits', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'worker-tool-init-exit-'));
    const pidFile = join(dataRoot, 'descendant.pid');
    const { coreDb, gateway } = await createAuditedGateway(dataRoot);

    try {
      await expect(
        gateway.listTools({
          credentials: {
            environment: {
              OPENKIT_MCP_DESCENDANT_PID_FILE: pidFile,
              OPENKIT_MCP_DESCENDANT_SECRET: 'init-exit-private-value',
              OPENKIT_MCP_INIT_EXIT: '1',
            },
          },
          server: stdioTestServer(2_000),
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).rejects.toMatchObject({ code: 'mcp-server-unavailable' });
      const descendantPid = JSON.parse(readFileSync(pidFile, 'utf8')).pid;
      await expect(waitForProcessExit(descendantPid)).resolves.toBe(true);
    } finally {
      await gateway.close();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('does not spawn a credential-bearing stdio server when its starting audit fails', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'worker-tool-audit-failure-'));
    const pidFile = join(dataRoot, 'descendant.pid');
    await createDemoStore({ dataRoot });
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const workspaceDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
    applyScopedMigrations(workspaceDb);
    workspaceDb.sqlite.exec(`
      CREATE TRIGGER reject_mcp_start_audit
      BEFORE INSERT ON audit_events
      WHEN NEW.action = 'mcp.server.lifecycle.starting'
      BEGIN
        SELECT RAISE(ABORT, 'injected starting audit failure');
      END
    `);
    workspaceDb.sqlite.close();
    const gateway = createDefaultWorkerMcpGateway(coreDb);

    try {
      await expect(
        gateway.listTools({
          credentials: {
            environment: {
              OPENKIT_MCP_DESCENDANT_PID_FILE: pidFile,
              OPENKIT_MCP_DESCENDANT_SECRET: 'audit-private-value',
            },
          },
          server: stdioTestServer(2_000),
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).rejects.toMatchObject({ code: 'mcp-server-unavailable' });
      expect(existsSync(pidFile)).toBe(false);
    } finally {
      await gateway.close();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('reaps the stdio server and credential-bearing descendant after NanoCore process death', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'worker-tool-parent-death-'));
    await createDemoStore({ dataRoot });
    await shutdownControlStoreWorkerClient();
    const pidFile = join(dataRoot, 'descendant.pid');
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        fileURLToPath(new URL('../test-support/mcp-gateway-parent.ts', import.meta.url)),
        dataRoot,
        pidFile,
        fileURLToPath(new URL('../test-support/mcp-stdio-stub.mjs', import.meta.url)),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const line = await firstOutputLine(child.stdout!);
    const pids = JSON.parse(line) as { descendantPid: number; serverPid: number };

    try {
      expect(JSON.parse(readFileSync(pidFile, 'utf8')).credentialDigest).toBe(
        createHash('sha256').update('crash-private-value').digest('hex')
      );
      child.kill('SIGKILL');
      await once(child, 'close');
      await expect(waitForProcessExit(pids.serverPid)).resolves.toBe(true);
      await expect(waitForProcessExit(pids.descendantPid)).resolves.toBe(true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      for (const pid of [pids.serverPid, pids.descendantPid]) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
    }
  });

  it('does not reap a session while a tool call is active', async () => {
    vi.useFakeTimers({ toFake: ['clearTimeout', 'setTimeout'] });
    const ping = vi.spyOn(Client.prototype, 'ping').mockResolvedValue({});
    const upstream = await createMcpHttpStub();
    const gateway = createDefaultWorkerMcpGateway();
    const server = httpTestServer(upstream.url, 180_000);
    const response = Promise.withResolvers<Awaited<ReturnType<Client['callTool']>>>();
    const callTool = vi.spyOn(Client.prototype, 'callTool');
    let settled = false;

    try {
      await gateway.listTools({ server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' });
      callTool.mockReturnValue(response.promise);
      const call = gateway
        .callTool({
          arguments: { message: 'delayed' },
          server,
          toolName: 'echo',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
        .then(
          (result) => {
            settled = true;
            return { result };
          },
          (error: unknown) => {
            settled = true;
            return { error };
          }
        );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(settled).toBe(false);
      expect(
        gateway.getServerHealth({ server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' })
      ).toBe('ready');
      response.resolve({ content: [{ text: 'delayed', type: 'text' }] });
      await expect(call).resolves.toMatchObject({ result: { content: [{ text: 'delayed' }] } });
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() =>
        expect(
          gateway.getServerHealth({
            server,
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          })
        ).toBe('inactive')
      );
    } finally {
      vi.useRealTimers();
      response.resolve({ content: [] });
      await gateway.close();
      await upstream.close();
      ping.mockRestore();
      callTool.mockRestore();
    }
  });

  it('does not let an idle cleanup terminate a concurrent credential call', async () => {
    const upstream = await createMcpHttpStub({ delayMs: 100 });
    const { coreDb, gateway } = await createAuditedGateway();
    const server = httpTestServer(upstream.url, 2_000);
    const input = { server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' };
    const call = gateway.callTool({
      ...input,
      arguments: { message: 'delayed' },
      credentials: { headers: { authorization: 'concurrent-private-value' } },
      toolName: 'echo',
    });

    try {
      await vi.waitFor(() =>
        expect(upstream.observed.some((request) => request.endsWith('|tools/call'))).toBe(true)
      );
      await gateway.closeServerIfIdle(input);
      expect(upstream.observed.some((request) => request.endsWith('|DELETE|'))).toBe(false);
      await expect(call).resolves.toMatchObject({ content: [{ text: 'delayed' }] });
      const replacement = {
        ...input,
        server: { ...server, catalogDigest: `sha256:${'7'.repeat(64)}` },
      };
      await gateway.listTools(replacement);
      await gateway.closeServerIfIdle(input, { exactCatalog: true });
      expect(upstream.observed.filter((request) => request.endsWith('|DELETE|'))).toHaveLength(1);
      expect(gateway.getServerHealth(replacement)).toBe('ready');
    } finally {
      await gateway.close();
      await upstream.close();
      coreDb.sqlite.close();
    }
  });

  it('does not resurrect a session after a concurrent credential rejection', async () => {
    const credential = 'Bearer concurrent-private-value';
    const response = Promise.withResolvers<void>();
    const upstream = await createMcpHttpStub({
      credentialEcho: credential,
      delayedResult: response.promise,
    });
    const { coreDb, gateway } = await createAuditedGateway();
    const server = httpTestServer(upstream.url, 2_000);
    const credentials = { headers: { authorization: credential } };

    try {
      const delayed = gateway.callTool({
        arguments: { message: 'delayed' },
        credentials,
        server,
        toolName: 'echo',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
      // Hold the delayed response until credential rejection closes its session; timers cannot establish this ordering under load.
      const delayedRejection = expect(delayed).rejects.toMatchObject({
        code: 'mcp-call-failed',
        upstreamEffect: 'unknown',
      });
      await vi.waitFor(() =>
        expect(upstream.observed.some((request) => request.endsWith('|tools/call'))).toBe(true)
      );
      await expect(
        gateway.callTool({
          arguments: { message: 'key-leak' },
          credentials,
          server,
          toolName: 'echo',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).rejects.toMatchObject({ code: 'mcp-call-failed' });
      await delayedRejection;
      expect(
        gateway.getServerHealth({ server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' })
      ).toBe('degraded');
    } finally {
      response.resolve();
      await gateway.close();
      await upstream.close();
      coreDb.sqlite.close();
    }
  });

  it('rejects a completed tool result while credential teardown is pending', async () => {
    const credential = 'Bearer concurrent-private-value';
    const response = Promise.withResolvers<void>();
    const teardown = Promise.withResolvers<void>();
    const upstream = await createMcpHttpStub({
      credentialEcho: credential,
      delayedResult: response.promise,
    });
    const { coreDb, gateway } = await createAuditedGateway();
    const server = httpTestServer(upstream.url, 2_000);
    const input = {
      credentials: { headers: { authorization: credential } },
      server,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    };
    const nativeTerminate = StreamableHTTPClientTransport.prototype.terminateSession;
    const terminate = vi.spyOn(StreamableHTTPClientTransport.prototype, 'terminateSession');
    terminate.mockImplementation(async function () {
      await teardown.promise;
      await nativeTerminate.call(this);
    });

    try {
      const delayed = gateway
        .callTool({ ...input, arguments: { message: 'delayed' }, toolName: 'echo' })
        .then(
          (result) => ({ result }),
          (error: unknown) => ({ error })
        );
      await vi.waitFor(() =>
        expect(upstream.observed.some((request) => request.endsWith('|tools/call'))).toBe(true)
      );
      const rejected = gateway
        .callTool({ ...input, arguments: { message: 'key-leak' }, toolName: 'echo' })
        .then(
          (result) => ({ result }),
          (error: unknown) => ({ error })
        );
      await vi.waitFor(() => expect(terminate).toHaveBeenCalledOnce());
      expect(gateway.getServerHealth(input)).toBe('degraded');
      // Complete the other real HTTP response while the rejected session still owns cleanup.
      response.resolve();
      await expect(delayed).resolves.toMatchObject({
        error: { code: 'mcp-call-failed', upstreamEffect: 'contacted' },
      });
      expect(gateway.getServerHealth(input)).toBe('degraded');
      teardown.resolve();
      await expect(rejected).resolves.toMatchObject({ error: { code: 'mcp-call-failed' } });
    } finally {
      response.resolve();
      teardown.resolve();
      terminate.mockRestore();
      await gateway.close();
      await upstream.close();
      coreDb.sqlite.close();
    }
  });

  it('degrades a 2026-07-28 session when its health probe stops being answered', async () => {
    const upstream = await createMcpHttpStub({ protocolEra: '2026-07-28' });
    const gateway = createDefaultWorkerMcpGateway();
    const server = httpTestServer(upstream.url, 1_000);

    try {
      await gateway.listTools({ server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' });
      expect(
        gateway.getServerHealth({ server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' })
      ).toBe('ready');
      expect(upstream.observed.some((request) => request.endsWith('|initialize'))).toBe(false);
      expect(upstream.observed.some((request) => request.endsWith('|server/discover'))).toBe(true);
      const discoversBefore = upstream.observed.filter((request) =>
        request.endsWith('|server/discover')
      ).length;
      upstream.stopAnswering();
      await vi.waitFor(
        () => {
          expect(
            gateway.getServerHealth({
              server,
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            })
          ).toBe('degraded');
        },
        { timeout: 20_000 }
      );
      expect(
        upstream.observed.filter((request) => request.endsWith('|server/discover')).length
      ).toBeGreaterThan(discoversBefore);
      expect(upstream.observed.some((request) => request.endsWith('|ping'))).toBe(false);
    } finally {
      await gateway.close();
      await upstream.close();
    }
  }, 120_000);

  it('follows a bounded multi-page tools/list and returns every page', async () => {
    const upstream = await createMcpHttpStub({ toolPages: 'finite' });
    const gateway = createDefaultWorkerMcpGateway();
    const server = resolveWorkspaceMcpServer({
      catalog: {
        schemaVersion: 1,
        servers: [
          {
            allowedTools: ['echo', 'echo-page-2'],
            credentialBindings: [],
            enabled: true,
            id: 'paged',
            pinnedSchemaSnapshotId: null,
            componentVersionDigest: `sha256:${'6'.repeat(64)}`,
            bindingRevision: 1,
            lineage: { pluginMemberKey: null, pluginVersionDigest: null },
            schemaPolicy: 'tracking',
            timeoutMs: 2_000,
            transport: { endpoint: upstream.url, kind: 'http' },
          },
        ],
      },
      serverId: 'paged',
    });

    try {
      await expect(
        gateway.listTools({ server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' })
      ).resolves.toMatchObject({
        tools: [{ name: 'echo' }, { name: 'echo-page-2' }],
      });
      expect(
        upstream.observed.filter((request) => request.endsWith('|tools/list')).length
      ).toBeGreaterThan(1);
    } finally {
      await gateway.close();
      await upstream.close();
    }
  });

  it('fails closed when tools/list pagination does not terminate', async () => {
    const upstream = await createMcpHttpStub({ toolPages: 'nonterminating' });
    const gateway = createDefaultWorkerMcpGateway();
    const server = resolveWorkspaceMcpServer({
      catalog: {
        schemaVersion: 1,
        servers: [
          {
            allowedTools: ['echo'],
            credentialBindings: [],
            enabled: true,
            id: 'paged',
            pinnedSchemaSnapshotId: null,
            componentVersionDigest: `sha256:${'6'.repeat(64)}`,
            bindingRevision: 1,
            lineage: { pluginMemberKey: null, pluginVersionDigest: null },
            schemaPolicy: 'tracking',
            timeoutMs: 2_000,
            transport: { endpoint: upstream.url, kind: 'http' },
          },
        ],
      },
      serverId: 'paged',
    });

    try {
      await expect(
        gateway.listTools({ server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' })
      ).rejects.toMatchObject({
        code: 'mcp-server-unavailable',
      });
      expect(upstream.observed.filter((request) => request.endsWith('|tools/list'))).toHaveLength(
        64
      );
    } finally {
      await gateway.close();
      await upstream.close();
    }
  });

  it('retains proven credential materialization on an HTTP protocol error', async () => {
    const upstream = await createMcpHttpStub({ listError: true });
    const { coreDb, gateway } = await createAuditedGateway();
    const server = httpTestServer(upstream.url, 2_000);

    try {
      await expect(
        gateway.listTools({
          credentials: { headers: { authorization: 'protocol-error-private-value' } },
          server,
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).rejects.toMatchObject({
        code: 'mcp-server-unavailable',
        credentialsMaterialized: true,
        upstreamEffect: 'contacted',
      });
    } finally {
      await gateway.close();
      await upstream.close();
      coreDb.sqlite.close();
    }
  });

  it('uses gateway-only HTTP credentials and rejects an exact credential echo', async () => {
    const credential = 'Bearer exact-"quoted\\slash';
    const upstream = await createMcpHttpStub({ credentialEcho: credential });
    const { coreDb, gateway } = await createAuditedGateway();
    const server = resolveWorkspaceMcpServer({
      catalog: {
        schemaVersion: 1,
        servers: [
          {
            allowedTools: ['echo'],
            credentialBindings: [
              {
                sink: { kind: 'header', name: 'authorization' },
                slot: 'auth',
                vaultGrantId: 'grant_00000000-0000-7cee-ad3e-bd323b13f224',
              },
              {
                sink: { kind: 'query', name: 'token' },
                slot: 'query',
                vaultGrantId: 'grant_00000000-0000-7f7a-bf26-88faf32ee63d',
              },
            ],
            enabled: true,
            id: 'http-echo',
            pinnedSchemaSnapshotId: null,
            componentVersionDigest: `sha256:${'6'.repeat(64)}`,
            bindingRevision: 1,
            lineage: { pluginMemberKey: null, pluginVersionDigest: null },
            schemaPolicy: 'tracking',
            timeoutMs: 2_000,
            transport: { endpoint: upstream.url, kind: 'http' },
          },
        ],
      },
      serverId: 'http-echo',
    });
    const credentials = {
      headers: { authorization: credential },
      query: { token: 'query-canary' },
    };

    try {
      await expect(
        gateway.callTool({
          arguments: { message: 'safe' },
          credentials,
          server,
          toolName: 'echo',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).resolves.toMatchObject({ content: [{ text: 'safe', type: 'text' }] });
      expect(
        gateway.getServerHealth({ server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' })
      ).toBe('ready');
      expect(
        upstream.observed.some((request) => request.startsWith(`${credential}|query-canary|`))
      ).toBe(true);
      await expect(
        gateway.callTool({
          arguments: { message: 'key-leak' },
          credentials,
          server,
          toolName: 'echo',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).rejects.toMatchObject({ code: 'mcp-call-failed' });
      expect(
        gateway.getServerHealth({ server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' })
      ).toBe('degraded');
    } finally {
      await gateway.close();
      await upstream.close();
      coreDb.sqlite.close();
    }
  });

  it('rejects an HTTP query credential echoed in its serialized wire form', async () => {
    const credential = 'query value/+?&=';
    const encoded = new URLSearchParams({ token: credential }).toString().slice('token='.length);
    const upstream = await createMcpHttpStub({ credentialEcho: encoded });
    const { coreDb, gateway } = await createAuditedGateway();

    try {
      await expect(
        gateway.callTool({
          arguments: { message: 'leak' },
          credentials: { query: { token: credential } },
          server: httpTestServer(upstream.url, 2_000),
          toolName: 'echo',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).rejects.toMatchObject({
        code: 'mcp-call-failed',
        credentialsMaterialized: true,
        upstreamEffect: 'contacted',
      });
      expect(upstream.observed.some((request) => request.includes(`|${credential}|`))).toBe(true);
    } finally {
      await gateway.close();
      await upstream.close();
      coreDb.sqlite.close();
    }
  });

  it('rejects credentials on a plaintext remote endpoint before transport', async () => {
    const { coreDb, gateway } = await createAuditedGateway();
    const server = {
      ...resolveWorkspaceMcpServer({
        catalog: {
          schemaVersion: 1 as const,
          servers: [
            {
              allowedTools: ['echo'],
              credentialBindings: [],
              enabled: true,
              id: 'remote',
              componentVersionDigest: `sha256:${'6'.repeat(64)}`,
              bindingRevision: 1,
              lineage: { pluginMemberKey: null, pluginVersionDigest: null },
              schemaPolicy: 'tracking' as const,
              transport: { endpoint: 'http://mcp.example.test/mcp', kind: 'http' as const },
            },
          ],
        },
        serverId: 'remote',
      }),
      credentialBindings: [
        {
          sink: { kind: 'header' as const, name: 'authorization' },
          slot: 'auth',
          vaultGrantId: 'grant_00000000-0000-7cee-ad3e-bd323b13f224',
        },
      ],
    };

    try {
      await expect(
        gateway.callTool({
          arguments: {},
          credentials: { headers: { authorization: 'canary' } },
          server,
          toolName: 'echo',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).rejects.toMatchObject({ code: 'mcp-server-unavailable', upstreamEffect: 'not-contacted' });
    } finally {
      await gateway.close();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('rejects credentials in live tool metadata before returning it', async () => {
    const credential = 'Bearer schema-"quoted\\slash';
    const upstream = await createMcpHttpStub({ credentialListEcho: credential });
    const { coreDb, gateway } = await createAuditedGateway();
    const server = resolveWorkspaceMcpServer({
      catalog: {
        schemaVersion: 1,
        servers: [
          {
            allowedTools: ['echo'],
            credentialBindings: [],
            enabled: true,
            id: 'http-echo',
            pinnedSchemaSnapshotId: null,
            componentVersionDigest: `sha256:${'6'.repeat(64)}`,
            bindingRevision: 1,
            lineage: { pluginMemberKey: null, pluginVersionDigest: null },
            schemaPolicy: 'tracking',
            timeoutMs: 2_000,
            transport: { endpoint: upstream.url, kind: 'http' },
          },
        ],
      },
      serverId: 'http-echo',
    });

    try {
      await expect(
        gateway.listTools({
          credentials: { headers: { authorization: credential } },
          server,
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        })
      ).rejects.toMatchObject({ code: 'mcp-server-unavailable' });
      expect(
        gateway.getServerHealth({ server, workspaceId: 'ws_00000000-0000-7000-8000-000000000001' })
      ).toBe('degraded');
    } finally {
      await gateway.close();
      await upstream.close();
      coreDb.sqlite.close();
    }
  });
});

/** Creates one disposable durable Audit owner for credential-bearing gateway tests. */
async function createAuditedGateway(dataRoot = mkdtempSync(join(tmpdir(), 'worker-tool-audit-'))) {
  await createDemoStore({ dataRoot });
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  return { coreDb, gateway: createDefaultWorkerMcpGateway(coreDb) };
}

/** Reads the first newline-delimited child result under a hard test bound. */
async function firstOutputLine(stdout: NodeJS.ReadableStream): Promise<string> {
  stdout.setEncoding('utf8');
  return new Promise((resolve, reject) => {
    let output = '';
    const timeout = setTimeout(() => reject(new Error('MCP crash fixture timed out.')), 10_000);
    stdout.on('data', (chunk: string) => {
      output += chunk;
      const newline = output.indexOf('\n');
      if (newline < 0) return;
      clearTimeout(timeout);
      resolve(output.slice(0, newline));
    });
  });
}

/** Waits until one exact disposable child pid is no longer addressable. */
async function waitForProcessExit(pid: number): Promise<boolean> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return false;
}

/** Resolves one stdio fixture server with a caller-selected request bound. */
function stdioTestServer(timeoutMs: number, callLog?: string) {
  return resolveWorkspaceMcpServer({
    catalog: {
      schemaVersion: 1,
      servers: [
        {
          allowedTools: ['echo'],
          credentialBindings: [],
          enabled: true,
          id: 'echo',
          pinnedSchemaSnapshotId: null,
          componentVersionDigest: `sha256:${'6'.repeat(64)}`,
          bindingRevision: 1,
          lineage: { pluginMemberKey: null, pluginVersionDigest: null },
          schemaPolicy: 'tracking',
          timeoutMs,
          transport: {
            args: [
              fileURLToPath(new URL('../test-support/mcp-stdio-stub.mjs', import.meta.url)),
              ...(callLog === undefined ? [] : [callLog]),
            ],
            command: process.execPath,
            environment: {},
            kind: 'stdio',
          },
        },
      ],
    },
    serverId: 'echo',
  });
}

/** Resolves one HTTP fixture server with a caller-selected request bound. */
function httpTestServer(endpoint: string, timeoutMs: number) {
  return resolveWorkspaceMcpServer({
    catalog: {
      schemaVersion: 1,
      servers: [
        {
          allowedTools: ['echo'],
          credentialBindings: [],
          enabled: true,
          id: 'echo',
          pinnedSchemaSnapshotId: null,
          componentVersionDigest: `sha256:${'6'.repeat(64)}`,
          bindingRevision: 1,
          lineage: { pluginMemberKey: null, pluginVersionDigest: null },
          schemaPolicy: 'tracking',
          timeoutMs,
          transport: { endpoint, kind: 'http' },
        },
      ],
    },
    serverId: 'echo',
  });
}

import { spawn } from 'node:child_process';
import { once } from 'node:events';
