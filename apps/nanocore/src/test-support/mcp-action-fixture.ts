import { randomUUID } from 'node:crypto';
import type { ConfigReadSet } from '@openkit/app-api-schemas';
import { type Caller, type Core, ok, type seedTeam } from './core-process.js';

const ECHO_SCHEMA = {
  type: 'object' as const,
  properties: { message: { type: 'string' as const } },
  required: ['message'],
};

/** One public address that a test configures, and the loopback stand-in that answers for it. */
interface LocalRoute {
  readonly endpoint: string;
  readonly url: string;
}

/**
 * The environment of a Core whose requests to these addresses reach their stand-ins.
 * Only the process of that Core sees the stand-ins. Every other destination outside this machine is refused.
 */
export function localRouteEnv(routes: readonly LocalRoute[]): Readonly<Record<string, string>> {
  const source = `const fetchLocal = globalThis.fetch;
  const routes = ${JSON.stringify(routes)};
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const route = routes.find(({endpoint}) => request.url === endpoint || request.url.startsWith(endpoint + '/'));
    if (!route) {
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') throw new Error('Unexpected fixture destination.');
      return fetchLocal(request, {redirect: 'error'});
    }
    if (request.redirect !== 'error') throw new Error('An outside call must refuse redirects.');
    const target = route.url + request.url.slice(route.endpoint.length);
    const response = await fetchLocal(new Request(target, request), {redirect: 'error'});
    if (response.redirected || response.url !== target || (response.status >= 300 && response.status < 400)) {
      throw new Error('Unexpected fixture redirect.');
    }
    // The answer must not carry the loopback address of the stand-in.
    return new Response(response.body, response);
  };`;
  return { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(source)}` };
}

// Keep the selected destination stable across Core restarts. Only the child transport sees the stub.
export function localMcp(...stubs: { readonly url: string }[]) {
  const routes = stubs.map(({ url }) => {
    const local = new URL(url);
    if (local.origin !== `http://127.0.0.1:${local.port}` || url !== `${local.origin}/mcp`) {
      throw new Error('Expected a loopback MCP stub.');
    }
    return { endpoint: `https://mcp-${randomUUID()}.test/mcp`, url };
  });
  return {
    env: localRouteEnv(routes),
    endpoint(stub: { readonly url: string }) {
      const route = routes.find(({ url }) => url === stub.url);
      if (!route) throw new Error('Missing MCP stub mapping.');
      return route.endpoint;
    },
  };
}

interface OpenedMcpServer {
  readonly mcpId: string;
  readonly workerGrantId: string;
  readonly personGrantId: string;
  readonly personReferenceId: string;
  readonly versionDigest: string;
  readonly readSet: ConfigReadSet;
  readonly bindingRevision: number;
}

export function mcpToolDef(name: string) {
  return {
    name,
    inputSchema: ECHO_SCHEMA,
  };
}

/** Registers a Workspace HTTP MCP server and opens selected tools to people with separate Vault grants. */
export function workspaceMcpSetup(team: Awaited<ReturnType<typeof seedTeam>>) {
  return async function setupWorkspaceMcpServer(
    core: Core,
    operator: Caller,
    options: {
      readonly mcpId: string;
      readonly endpoint: string;
      readonly workerSecret?: string;
      readonly personSecret?: string;
      readonly allowedTools: readonly string[];
      readonly personTools?: readonly {
        readonly name: string;
        readonly effect: 'read' | 'write';
        readonly description?: string;
      }[];
    }
  ): Promise<OpenedMcpServer> {
    const { workspaceId, administrator } = team;
    const { readSet } = ok(await core.call('catalog.read', { workspaceId }, operator));
    const created = ok(
      await core.call(
        'catalog.mcp-create',
        {
          workspaceId,
          id: options.mcpId,
          expectedReadSet: readSet,
          displayName: `MCP ${options.mcpId}`,
          allowedTools: [],
          declaration: { kind: 'http', endpoint: options.endpoint },
        },
        operator
      )
    );

    const workerSecret = options.workerSecret ?? `fixture-worker-secret-${randomUUID()}`;
    const personSecret = options.personSecret ?? `fixture-person-secret-${randomUUID()}`;

    const { referenceId: workerRef } = ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'api-key', material: workerSecret },
        administrator.session
      )
    );
    const { grantId: workerGrantId } = ok(
      await core.call(
        'vault.grant-create',
        { workspaceId, referenceId: workerRef, destination: new URL(options.endpoint).origin },
        administrator.session
      )
    );

    const { referenceId: personReferenceId } = ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'api-key', material: personSecret },
        administrator.session
      )
    );
    const { grantId: personGrantId } = ok(
      await core.call(
        'vault.grant-create',
        {
          workspaceId,
          referenceId: personReferenceId,
          actionMcpTarget: {
            serverId: options.mcpId,
            endpoint: options.endpoint,
            slot: 'token',
          },
        },
        administrator.session
      )
    );

    const bindingInput: Record<string, unknown> = {
      workspaceId,
      mcpId: options.mcpId,
      expectedReadSet: ok(await core.call('catalog.read', { workspaceId }, operator)).readSet,
      bindingRevision: 0,
      allowedTools: [...options.allowedTools],
      enabled: true,
      schemaPolicy: 'tracking',
      timeoutMs: 10_000,
      credentialBindings: [
        {
          slot: 'token',
          vaultGrantId: workerGrantId,
          sink: { kind: 'header', name: 'Authorization' },
          presentation: 'bearer',
        },
      ],
    };
    if (options.personTools && options.personTools.length > 0) {
      bindingInput.personActions = {
        tools: options.personTools.map((tool) => ({
          name: tool.name,
          effect: tool.effect,
          definition: mcpToolDef(tool.name),
        })),
        credentialBindings: [
          {
            slot: 'token',
            vaultGrantId: personGrantId,
            sink: { kind: 'header', name: 'Authorization' },
            presentation: 'bearer',
          },
        ],
      };
    }
    ok(await core.call('catalog.mcp-binding', bindingInput, operator));
    return {
      mcpId: options.mcpId,
      workerGrantId,
      personGrantId,
      personReferenceId,
      versionDigest: created.versionDigest,
      readSet: ok(await core.call('catalog.read', { workspaceId }, operator)).readSet,
      bindingRevision: 1,
    };
  };
}
