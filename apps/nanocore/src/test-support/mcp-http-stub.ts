import { randomUUID } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';

import { serve } from '@hono/node-server';
import {
  createMcpHandler,
  ProtocolError,
  ProtocolErrorCode,
  Server,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server';
import { Hono } from 'hono';
import { endsWhenItsCaseEnds } from './core-process.js';

/** Isolated official-SDK Streamable HTTP MCP fixture. */
export interface McpHttpStub {
  /** Stops the MCP transport and its private listener. */
  close(): Promise<void>;
  /** Redacted-or-test-only request observations captured by the fixture. */
  readonly observed: string[];
  /** Exact HTTP headers observed at the local server boundary for sink assertions. */
  readonly observedHeaders: Headers[];
  /** Changes the live schema description and optionally sends real SDK invalidation notifications. */
  setCatalogDescription(description: string | undefined, notify?: boolean): Promise<void>;
  /** Makes later `server/discover` requests fail without answering. */
  stopAnswering(): void;
  /** Loopback endpoint exposed by the fixture. */
  readonly url: string;
}

const echoInputSchema = {
  properties: { message: { type: 'string' as const } },
  required: ['message'],
  type: 'object' as const,
};

/** Starts one isolated official-SDK Streamable HTTP MCP server. */
export async function createMcpHttpStub(
  options: {
    /** Refuses one native HTTP method before an MCP handler can run. */
    readonly httpFailure?: { readonly method: string; readonly status: number };
    readonly chunkedCallResultBytes?: number;
    readonly chunkedInitializeResultBytes?: number;
    readonly credentialEcho?: string;
    readonly credentialListEcho?: string;
    readonly delayMs?: number;
    /** Observe accepted calls and inject failures at the upstream boundary. */
    readonly onCall?: (message: string) => void;
    readonly echoStructured?: boolean;
    readonly callFaults?: boolean;
    readonly failInitialization?: () => boolean;
    /** Holds the answer to the first request of a new connection. */
    readonly beforeInitialize?: () => Promise<void>;
    readonly listChanged?: boolean;
    readonly catalogDescription?: string;
    readonly catalogTtlMs?: number;
    /** Holds the `delayed` tool response until the test explicitly releases it. */
    readonly delayedResult?: Promise<void>;
    readonly hangDelete?: boolean;
    readonly listError?: boolean;
    /** Exercises real client output compilation before or after a header-mismatch call. */
    readonly outputSchemaFault?: '$id' | '$ref' | 'after-header-mismatch';
    /** Synthetic initialization metadata for the complete preview response bound. */
    readonly serverVersion?: string;
    /** Holds a real tools/list response at its server boundary for revocation/deadline tests. */
    readonly beforeList?: () => Promise<void>;
    /** `finite` returns two pages. `nonterminating` repeats one cursor forever. */
    readonly toolPages?: 'finite' | 'nonterminating';
    readonly toolNames?: readonly string[];
    readonly inputSchema?: {
      type: 'object';
      properties: Record<string, { type: 'string' }>;
      required: string[];
      additionalProperties: boolean;
    };
    /** Sees each call. The server answers when it returns, or when its promise ends. */
    readonly recordEffect?: (params: unknown) => void | Promise<void>;
    /** `2026-07-28` serves the stateless era. Omitted servers stay on the session era. */
    readonly protocolEra?: '2026-07-28';
  } = {}
): Promise<McpHttpStub> {
  const observed: string[] = [];
  const observedHeaders: Headers[] = [];
  let answering = true;
  let catalogDescription = options.catalogDescription;
  // Modern requests get separate Server instances; the external server state spans requests.
  let headerMismatchAnswered = false;
  let siblingHeaderMismatchAnswered = false;
  const validOutputSchema = {
    type: 'object' as const,
    properties: { message: { type: 'string' as const } },
    required: ['message'],
  };
  const invalidOutputSchema = {
    ...validOutputSchema,
    [options.outputSchemaFault === '$ref' ? '$ref' : '$id']: '1invalid://sdk-schema-canary',
  };
  const sessions = new Map<
    string,
    { mcp: Server; transport: WebStandardStreamableHTTPServerTransport }
  >();
  const servers = new Set<Server>();
  const createEchoServer = () => {
    const mcp = new Server(
      { name: 'http-test', version: options.serverVersion ?? '1.0.0' },
      { capabilities: { tools: options.listChanged ? { listChanged: true } : {} } }
    );
    let repeatedPage = 0;
    mcp.setRequestHandler('tools/list', async (request) => {
      await options.beforeList?.();
      if (options.listError) {
        throw new ProtocolError(ProtocolErrorCode.InternalError, 'Injected list failure.');
      }
      const echo = {
        ...(options.credentialListEcho ? { description: options.credentialListEcho } : {}),
        inputSchema: {
          ...(options.inputSchema ?? echoInputSchema),
          ...(catalogDescription === undefined ? {} : { description: catalogDescription }),
        },
        name: 'echo',
      };
      if (options.toolPages === 'nonterminating') {
        repeatedPage += 1;
        return {
          nextCursor: 'next',
          tools: [{ ...echo, name: `echo-${repeatedPage}` }],
        };
      }
      if (options.toolPages === 'finite') {
        if (request.params?.cursor === 'page-2') {
          return {
            tools: [
              {
                inputSchema: echoInputSchema,
                name: 'echo-page-2',
              },
            ],
          };
        }
        return { nextCursor: 'page-2', tools: [echo] };
      }
      if (options.outputSchemaFault) {
        const inputSchema = {
          ...(options.inputSchema ?? echoInputSchema),
          properties: {
            message: { type: 'string' as const, 'x-mcp-header': 'Message' },
          },
        };
        return {
          tools: [
            {
              ...echo,
              inputSchema,
              outputSchema:
                options.outputSchemaFault === 'after-header-mismatch' && !headerMismatchAnswered
                  ? validOutputSchema
                  : invalidOutputSchema,
            },
            { name: 'valid-sibling', inputSchema, outputSchema: validOutputSchema },
          ],
        };
      }
      return {
        tools: options.toolNames?.map((name) => ({ ...echo, name })) ?? [echo],
        ...(options.catalogTtlMs === undefined ? {} : { ttlMs: options.catalogTtlMs }),
      };
    });
    mcp.setRequestHandler('tools/call', async (request) => {
      const message = String(request.params.arguments?.message);
      if (options.recordEffect) {
        await options.recordEffect(request.params);
        return mcp.projectCallToolResult(
          { content: [{ type: 'text', text: 'Recorded effect.' }] },
          undefined
        );
      }
      options.onCall?.(message);
      if (options.callFaults && message === 'tool-error')
        return { isError: true, content: [{ type: 'text', text: 'refused' }] };
      if (options.callFaults && message === 'oversize')
        return { content: [{ type: 'text', text: 'a'.repeat(512 * 1024) }] };
      if (options.outputSchemaFault) {
        observed.push(`handler|tools/call|${request.params.name}`);
        // A real successful recovery fills the SDK cache without a private cache hook.
        if (request.params.name === 'valid-sibling' && !siblingHeaderMismatchAnswered) {
          siblingHeaderMismatchAnswered = true;
          throw new ProtocolError(-32020, 'Injected sibling header mismatch.');
        }
        if (
          options.outputSchemaFault === 'after-header-mismatch' &&
          request.params.name === 'echo'
        ) {
          headerMismatchAnswered = true;
          throw new ProtocolError(-32020, 'Injected header mismatch.');
        }
        if (request.params.arguments?.message === 'delayed' && options.delayedResult) {
          await options.delayedResult;
        }
        return mcp.projectCallToolResult(
          {
            content: [{ type: 'text', text: String(request.params.arguments?.message) }],
            structuredContent: { message: String(request.params.arguments?.message) },
          },
          undefined
        );
      }
      if (request.params.arguments?.message === 'delayed' && options.delayedResult) {
        await options.delayedResult;
      }
      if (request.params.arguments?.message === 'delayed' && options.delayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      }
      return mcp.projectCallToolResult(
        {
          content: [
            {
              text:
                request.params.arguments?.message === 'leak' && options.credentialEcho
                  ? options.credentialEcho
                  : String(request.params.arguments?.message),
              type: 'text' as const,
            },
          ],
          ...(options.echoStructured ? { structuredContent: { message } } : {}),
          ...(request.params.arguments?.message === 'key-leak' && options.credentialEcho
            ? { structuredContent: { [options.credentialEcho]: 'leaked' } }
            : {}),
        },
        undefined
      );
    });
    return mcp;
  };
  const createSession = async () => {
    const mcp = createEchoServer();
    servers.add(mcp);
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
      sessionIdGenerator: randomUUID,
    });
    await mcp.connect(transport);
    return { mcp, transport };
  };
  const modernHandler =
    options.protocolEra === '2026-07-28'
      ? createMcpHandler(() => createEchoServer(), { legacy: 'reject', responseMode: 'json' })
      : null;
  const app = new Hono();
  app.all('/mcp', async (context) => {
    observedHeaders.push(new Headers(context.req.raw.headers));
    const url = new URL(context.req.url);
    const body =
      context.req.method === 'POST'
        ? await context.req.raw
            .clone()
            .json()
            .catch(() => null)
        : null;
    const method = body && typeof body === 'object' && 'method' in body ? String(body.method) : '';
    observed.push(
      `${context.req.header('authorization') ?? ''}|${url.searchParams.get('token') ?? ''}|${context.req.method}|${method}`
    );
    if (method === 'initialize') await options.beforeInitialize?.();
    if (method === 'initialize' && options.failInitialization?.())
      return new Response('Unavailable', { status: 503 });
    if (
      options.callFaults &&
      method === 'tools/call' &&
      body.params?.arguments?.message === 'crash'
    ) {
      options.onCall?.('crash');
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error('Interrupted response'));
          },
        }),
        { headers: { 'content-type': 'application/json' } }
      );
    }
    if (method === options.httpFailure?.method) {
      return new Response('UPSTREAM_PRIVATE_BODY_CANARY', { status: options.httpFailure.status });
    }
    if (!answering && method === 'server/discover') {
      return new Response('MCP server stopped answering.', { status: 503 });
    }
    if (modernHandler) {
      return modernHandler.fetch(
        context.req.raw,
        body && typeof body === 'object' ? { parsedBody: body } : undefined
      );
    }
    const requestBody = body && typeof body === 'object' ? body : null;
    const chunkedResultBytes =
      requestBody && 'method' in requestBody
        ? requestBody.method === 'initialize'
          ? options.chunkedInitializeResultBytes
          : requestBody.method === 'tools/call'
            ? options.chunkedCallResultBytes
            : undefined
        : undefined;
    if (chunkedResultBytes) {
      const bytes = new TextEncoder().encode(
        JSON.stringify({
          id: requestBody && 'id' in requestBody ? requestBody.id : null,
          jsonrpc: '2.0',
          result: { padding: 'x'.repeat(chunkedResultBytes) },
        })
      );
      let offset = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset >= bytes.byteLength) {
              controller.close();
              return;
            }
            controller.enqueue(bytes.subarray(offset, offset + 16 * 1024));
            offset += 16 * 1024;
          },
        }),
        { headers: { 'content-type': 'application/json' } }
      );
    }
    if (context.req.method === 'DELETE' && options.hangDelete) {
      await new Promise<void>((resolve) => {
        if (context.req.raw.signal.aborted) resolve();
        else context.req.raw.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return new Response('Injected hanging DELETE.', { status: 503 });
    }
    const requestSessionId = context.req.header('mcp-session-id');
    const session = requestSessionId
      ? sessions.get(requestSessionId)
      : body && typeof body === 'object' && 'method' in body && body.method === 'initialize'
        ? await createSession()
        : undefined;
    if (!session) return new Response('Unknown MCP session.', { status: 404 });
    const response = await session.transport.handleRequest(context.req.raw);
    const responseSessionId = response.headers.get('mcp-session-id');
    if (responseSessionId) sessions.set(responseSessionId, session);
    if (context.req.method === 'DELETE' && requestSessionId) sessions.delete(requestSessionId);
    return response;
  });
  let http: HttpServer | undefined;
  await new Promise<void>((resolve) => {
    http = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () =>
      resolve()
    ) as HttpServer;
  });
  if (!http) throw new Error('HTTP test server did not start.');
  const activeHttp = http;
  const address = activeHttp.address();
  if (!address || typeof address === 'string') throw new Error('HTTP test server did not bind.');
  let closing: Promise<void> | undefined;
  const stub: McpHttpStub = {
    close: () => {
      if (closing) return closing;
      closing = (async () => {
        await Promise.all([...servers].map((mcp) => mcp.close().catch(() => undefined)));
        await modernHandler?.close().catch(() => undefined);
        if (!activeHttp.listening) return;
        await new Promise<void>((resolve) => {
          activeHttp.close(() => resolve());
        });
      })();
      return closing;
    },
    observed,
    observedHeaders,
    async setCatalogDescription(description, notify = true) {
      catalogDescription = description;
      if (notify) {
        if (modernHandler) modernHandler.notify.toolsChanged();
        else await Promise.all([...servers].map((server) => server.sendToolListChanged()));
      }
    },
    stopAnswering: () => {
      answering = false;
    },
    url: `http://127.0.0.1:${address.port}/mcp`,
  };
  endsWhenItsCaseEnds(
    'MCP stand-in',
    () => activeHttp.listening,
    () => stub.close()
  );
  return stub;
}
