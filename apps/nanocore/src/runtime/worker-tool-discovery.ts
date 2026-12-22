import { OPERATION_REGISTRY } from '@openkit/app-api-schemas';
import { WorkspaceMcpServerIdSchema } from '@openkit/config-schema';
import { z } from 'zod';
import type { ToolDescription } from './worker-tool-server.js';

/*
 * The fixed Tools with which a Worker finds and uses the servers of its package.
 *
 * A harness keeps the definitions of its native Tools for the whole conversation. So it gets only these
 * three, and the Agent reads the definitions of a server as text when it needs them. Finding a Tool
 * permits nothing: a call goes the same way as a call of the server itself.
 */

/** The name of this server in the route. It is no id that a tool server can have. */
export const DISCOVERY_MCP_ID = '_discovery';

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
  ([name, { description, input }]) => {
    const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(input, { io: 'input' });
    return { name, description, inputSchema };
  }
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

/** Reads one use of these Tools, or answers null when the Tool or its arguments are wrong. */
export function readDiscoveryRequest(name: string, input: unknown): DiscoveryRequest | null {
  switch (name) {
    case 'mcp.list-servers':
      return TOOLS[name].input.safeParse(input).success ? { kind: 'servers' } : null;
    case 'mcp.list-tools': {
      const { data } = TOOLS[name].input.safeParse(input);
      return data ? { kind: 'tools', serverId: data.serverId } : null;
    }
    case 'mcp.call-tool': {
      const { data } = TOOLS[name].input.safeParse(input);
      return data ? { kind: 'call', ...data } : null;
    }
    default:
      return null;
  }
}

/**
 * The number of a call that came through these Tools. The harness counts its requests to each server
 * alone, so the same number also names another call that it made to the server itself.
 */
export const discoveryNumber = (id: string | number) => `discovery:${typeof id}:${id}`;
