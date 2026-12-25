import { OPERATION_REGISTRY } from '@openkit/app-api-schemas';
import { WorkspaceMcpServerIdSchema } from '@openkit/config-schema';
import { z } from 'zod';
import { formatToolInputError, modelToolInputSchema } from '../tool-input.js';
import type { ToolDescription, ToolServer } from './worker-tool-server.js';

/*
 * The fixed Tools with which a Worker finds and uses the servers of its package.
 *
 * A harness keeps the definitions of its native Tools for the whole conversation. So it gets only these
 * three, and the Agent reads the definitions of a server as text when it needs them. Finding a Tool
 * permits nothing: a call goes the same way as a call of the server itself.
 */

/** The name of this server in the route. It is no id that a tool server can have. */
export const DISCOVERY_MCP_ID = '_discovery';
/** The Tool here that runs a call of another server. */
export const DISCOVERY_CALL = 'mcp.call-tool';

const TOOLS = {
  'mcp.list-servers': {
    description:
      'List the tool servers that you can use, and what each is for. Then read the Tools of one server with mcp.list-tools.',
    input: z.strictObject({}),
  },
  'mcp.list-tools': {
    description:
      'Read the exact Tool names and argument schemas of one server. Use them as reference, and call a Tool with mcp.call-tool.',
    input: z.strictObject({ serverId: WorkspaceMcpServerIdSchema }),
  },
  'mcp.call-tool': {
    description:
      'Call one Tool of a server with its exact arguments. Finding a Tool does not permit its use: each call is checked again.',
    input: OPERATION_REGISTRY['mcp.call-tool'].inputSchema,
  },
};

export const DISCOVERY_TOOLS: readonly ToolDescription[] = Object.entries(TOOLS).map(
  ([name, { description, input }]) => ({
    name,
    description,
    inputSchema: modelToolInputSchema(input),
  })
);

export type DiscoveryRequest =
  | { readonly kind: 'servers' }
  | { readonly kind: 'tools'; readonly serverId: string }
  | {
      readonly kind: 'call';
      readonly serverId: string;
      readonly toolName: string;
      readonly arguments: Readonly<Record<string, unknown>>;
    };

export type DiscoveryParseResult =
  | { readonly ok: true; readonly request: DiscoveryRequest }
  | { readonly ok: false; readonly message: string };

/** Reads one use of these Tools, or returns bounded input feedback when arguments are wrong. */
export function readDiscoveryRequest(name: string, input: unknown): DiscoveryParseResult {
  switch (name) {
    case 'mcp.list-servers': {
      const parsed = TOOLS[name].input.safeParse(input);
      return parsed.success
        ? { ok: true, request: { kind: 'servers' } }
        : { ok: false, message: formatToolInputError(parsed.error) };
    }
    case 'mcp.list-tools': {
      const parsed = TOOLS[name].input.safeParse(input);
      return parsed.success
        ? { ok: true, request: { kind: 'tools', serverId: parsed.data.serverId } }
        : { ok: false, message: formatToolInputError(parsed.error) };
    }
    case 'mcp.call-tool': {
      const parsed = TOOLS[name].input.safeParse(input);
      return parsed.success
        ? { ok: true, request: { kind: 'call', ...parsed.data } }
        : { ok: false, message: formatToolInputError(parsed.error) };
    }
    default:
      return {
        ok: false,
        message: 'Unknown discovery Tool. Use mcp.list-servers, mcp.list-tools, or mcp.call-tool.',
      };
  }
}

/**
 * The number of a call that came through these Tools. The harness counts its requests to each server
 * alone, so the same number also names another call that it made to the server itself. No client can
 * send a list as a number, so the two never meet.
 */
export const discoveryNumber = (id: string | number) => [DISCOVERY_MCP_ID, id] as const;

/** Stands for the server of a call that names none of this Turn, so that the refusal is recorded. */
export const refusingServer = (code: string, message: string): ToolServer => ({
  id: DISCOVERY_MCP_ID,
  catalogRevision: '',
  needsRunningTurn: true,
  givesMcpResults: false,
  refusal: { code, message },
  supplies: () => false,
  describe: async () => null,
  list: async () => [],
  find: async () => null,
});
