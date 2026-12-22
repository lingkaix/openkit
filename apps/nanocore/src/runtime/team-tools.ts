import type { AgentEnvironmentPackage, ResolvedWorkspaceMcpServer } from '@openkit/config-schema';
import { resolveWorkspaceMcpServer } from '@openkit/config-schema';
import { McpDiscoveryToolsSchema } from '@openkit/config-schema/mcp-credentials';
import { allocateEntityId, canonicalJsonText } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { Ajv2020 } from 'ajv/dist/2020.js';
import {
  canonicalMcpToolSchemas,
  finishCapabilityCallOffMain,
  type McpToolDefinitionAdmission,
  readMcpToolSchemaSnapshotOffMain,
  recordMcpToolSchemaSnapshotOffMain,
  startCapabilityCallOffMain,
} from '../capability/gateway-storage.js';
import { readToolServersOffMain } from '../catalog/supply-storage.js';
import type { CoreServices } from '../composition/core-module.js';
import { OperationError } from '../operation-error.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { openToolCredentials, type ToolServerOperation } from './team-tool-credentials.js';
import {
  type WorkerMcpGateway,
  WorkerMcpGatewayCallError,
  type WorkerMcpGatewayServerInput,
} from './worker-mcp-gateway.js';
import type { ToolDescription, ToolServer, ToolUse } from './worker-tool-server.js';

/*
 * The tool servers that a team registered, for the Workers of the Agents that name them.
 *
 * The package of a Turn fixes which servers and Tools it has. The definitions of a server are read
 * when the Turn uses it first, and they stay the same until the Turn ends. A definition that changed
 * since an administrator last accepted it is not offered, and neither is one that the server no longer
 * has. Core makes every connection itself, so no address and no credential reaches a Worker.
 */

type SuppliedServer = AgentEnvironmentPackage['supply']['mcpServers'][number];
type Snapshot = Pick<McpToolDefinitionAdmission, 'schemaSnapshotId' | 'tools'>;

/** Resolves the tool servers that an Agent names into what its package fixes for one Turn. */
export async function readTeamToolSupply(
  dataRoot: string,
  workspaceId: string,
  serverIds: readonly string[],
  signal: AbortSignal
): Promise<SuppliedServer[]> {
  if (serverIds.length === 0) return [];
  const catalog = await readToolServersOffMain(dataRoot, workspaceId, CORE_CALLER, signal);
  return serverIds.map((serverId) => {
    const server = catalog.servers.find(({ id }) => id === serverId);
    if (
      !server?.enabled ||
      server.componentVersionDigest === undefined ||
      server.bindingRevision === undefined ||
      server.lineage === undefined
    )
      throw new OperationError(
        'mcp-server-unavailable',
        `This Agent uses the tool server ${serverId}, which is not available in this Workspace.`,
        409
      );
    return {
      id: server.id,
      catalogDigest: resolveWorkspaceMcpServer({ catalog, serverId }).catalogDigest,
      componentVersionDigest: server.componentVersionDigest,
      bindingRevision: server.bindingRevision,
      bindingScope: server.scope ?? 'workspace',
      lineage: server.lineage,
      allowedTools: [...server.allowedTools],
      schemaPolicy: server.schemaPolicy,
      pinnedSchemaSnapshotId: server.pinnedSchemaSnapshotId,
    };
  });
}

/** Opens the tool servers of the team for the package of one Worker. */
export function createTeamToolServers(
  { dataRoot, runtimeConfig, vault }: Pick<CoreServices, 'dataRoot' | 'runtimeConfig' | 'vault'>,
  gateway: Pick<WorkerMcpGateway, 'listTools' | 'callTool'>
): (environment: AgentEnvironmentPackage, supplied: SuppliedServer) => ToolServer {
  return (environment, supplied) => {
    const { workspaceId, threadId, turnId, launchId, triggerActor } = environment.scope;
    const { agentId } = environment.agent;
    const { id: serverId, schemaPolicy, pinnedSchemaSnapshotId } = supplied;
    const owner = { scope: 'workspace', dataRoot, workspaceId } as const;
    const place = { workspaceId, catalogEntryId: serverId };

    /** The server as the catalog has it now. The Turn keeps what it was given, or it gets nothing. */
    const requireCurrent = async ({
      signal,
      approvedBy,
    }: ToolUse): Promise<ResolvedWorkspaceMcpServer> => {
      const catalog = await readToolServersOffMain(dataRoot, workspaceId, CORE_CALLER, signal);
      const isNamed =
        // A running Turn keeps its servers. A call that runs later needs an Agent that still has it.
        !approvedBy ||
        runtimeConfig
          .current()
          .agentManifests.find(({ id }) => id === agentId)
          ?.mcp?.some(({ id }) => id === serverId);
      if (!isNamed || !catalog.servers.some(({ id, enabled }) => id === serverId && enabled))
        throw new OperationError(
          approvedBy ? 'tool-left-supply' : 'mcp-server-unavailable',
          'This tool server is not available any more.',
          409
        );
      const server = resolveWorkspaceMcpServer({ catalog, serverId });
      if (server.catalogDigest !== supplied.catalogDigest)
        throw new OperationError(
          'mcp-server-unavailable',
          'This tool server was changed. A later Turn gets it as it is then.',
          409
        );
      return server;
    };

    /** Connects to the server with its credentials, and proves all authority again right before. */
    async function contact<T extends object>(
      operation: ToolServerOperation,
      callId: string,
      use: ToolUse,
      act: (connection: WorkerMcpGatewayServerInput) => Promise<T>
    ): Promise<T> {
      const server = await requireCurrent(use);
      const needs = server.credentialBindings.length > 0 ? 'vault.use' : 'tool.use';
      await use.authorize(needs);
      const actor = use.approvedBy ?? triggerActor;
      const credentials = await openToolCredentials(dataRoot, vault, {
        server,
        environment,
        operation,
        callId,
        actor,
      });
      const recheckAdmission = async () => {
        await use.authorize();
        if (needs === 'vault.use') await use.authorize(needs);
        await requireCurrent(use);
        await credentials.check();
      };
      // The first request of a new connection carries the credentials already.
      await recheckAdmission();
      /** Without its record, nobody can say who had the credential, so the use has no known end. */
      const recordDelivery = () =>
        credentials.delivered().catch((cause: unknown) => {
          throw new WorkerMcpGatewayCallError(
            'outcome_unknown',
            'The use of a credential could not be recorded.',
            503,
            'unknown',
            false,
            true,
            {},
            { cause }
          );
        });
      let result: T;
      try {
        result = await act({
          server,
          workspaceId,
          signal: use.signal,
          credentialGrantIds: credentials.grantIds,
          recheckAdmission,
          ...(credentials.material ? { credentials: credentials.material } : {}),
        });
      } catch (error) {
        if (error instanceof WorkerMcpGatewayCallError && error.credentialsMaterialized)
          await recordDelivery();
        throw error;
      }
      // A list from memory sent nothing.
      if (!('credentialsMaterialized' in result && result.credentialsMaterialized === false))
        await recordDelivery();
      return result;
    }

    /** Reads the definitions of the server and binds this Turn to them. */
    async function observe(use: ToolUse): Promise<void> {
      const { id: callId } = await startCapabilityCallOffMain(owner, {
        callId: allocateEntityId('cap'),
        context: {
          workspaceId,
          authorityActor: triggerActor,
          threadId,
          turnId,
          agentId,
          launchId,
          packageSnapshotId: environment.snapshotId,
          family: 'mcp',
          operation: 'tools/list',
          capabilityId: `mcp.${serverId}`,
          serviceRef: serverId,
          redactionClass: 'metadata-only',
        },
      });
      try {
        const live = await contact('mcp.list-tools', callId, use, (connection) =>
          gateway.listTools(connection)
        );
        const read = McpDiscoveryToolsSchema.safeParse(live.tools);
        if (!read.success)
          throw new OperationError(
            'mcp-server-unavailable',
            'The list of Tools of this server is not valid.',
            503,
            { cause: read.error }
          );
        const tools = canonicalMcpToolSchemas(read.data);
        const digest = sha256CanonicalJson(tools).slice('sha256:'.length);
        await recordMcpToolSchemaSnapshotOffMain(dataRoot, {
          workspaceId,
          serverId,
          schemaSnapshotId: `mcpsnap_${serverId}_${digest}`,
          serverVersion: live.serverVersion,
          source: 'live',
          capabilityCallId: callId,
          tools,
          environmentPackage: {
            snapshotId: environment.snapshotId,
            scope: { workspaceId, threadId, turnId, launchId, triggerActor },
            agent: { agentId },
            supply: { mcpServers: [{ id: serverId, schemaPolicy, pinnedSchemaSnapshotId }] },
          },
        });
      } catch (error) {
        const errorCode = error instanceof OperationError ? error.code : codeOf(error);
        await finishCapabilityCallOffMain(owner, { callId, status: 'failed', errorCode });
        throw error;
      }
      await finishCapabilityCallOffMain(owner, { callId, status: 'succeeded', errorCode: null });
    }

    /** The definitions that this Turn is bound to, or null before its first use of the server. */
    async function readBound(): Promise<Snapshot | null> {
      try {
        return (await readMcpToolSchemaSnapshotOffMain(dataRoot, {
          ...place,
          kind: 'turn',
          threadId,
          turnId,
          launchId,
          packageSnapshotId: environment.snapshotId,
          schemaPolicy,
          pinnedSchemaSnapshotId,
        })) as Snapshot | null;
      } catch (error) {
        if (error instanceof OperationError && error.code === 'mcp_schema_snapshot_conflict')
          throw drifted(error);
        throw error;
      }
    }

    /** The Tools of this Turn that the server still has, as an administrator accepted them. */
    async function offered(use: ToolUse): Promise<Snapshot> {
      await requireCurrent(use);
      let bound = await readBound();
      if (!bound && !use.approvedBy) {
        await observe(use);
        bound = await readBound();
      }
      const latest = (await readMcpToolSchemaSnapshotOffMain(dataRoot, {
        ...place,
        kind: 'admission',
      })) as McpToolDefinitionAdmission | null;
      if (!bound || !latest) return { schemaSnapshotId: '', tools: [] };
      if (schemaPolicy === 'pinned' && latest.schemaSnapshotId !== bound.schemaSnapshotId)
        throw drifted();
      const named = (tools: Snapshot['tools'] | null, name: string) =>
        tools?.find((tool) => tool.name === name);
      return {
        schemaSnapshotId: bound.schemaSnapshotId,
        tools: bound.tools.filter((tool) => {
          const accepted = named(latest.approvedTools, tool.name);
          const current = named(latest.tools, tool.name);
          return (
            supplied.allowedTools.includes(tool.name) &&
            accepted !== undefined &&
            current !== undefined &&
            isEqual(canonicalMcpToolSchemas([accepted]), canonicalMcpToolSchemas([tool])) &&
            isEqual(current.inputSchema, tool.inputSchema)
          );
        }),
      };
    }

    return {
      id: serverId,
      catalogRevision: supplied.catalogDigest,
      needsRunningTurn: false,
      givesMcpResults: true,
      supplies: (toolName) => supplied.allowedTools.includes(toolName),
      list: async (use): Promise<readonly ToolDescription[]> => (await offered(use)).tools,
      find: async (toolName, use) => {
        const { schemaSnapshotId, tools } = await offered(use);
        const tool = tools.find(({ name }) => name === toolName);
        if (!tool) return null;
        return {
          schemaSnapshotId,
          check: (_worker, input) => {
            const arguments_ = requireArguments(tool.inputSchema, input);
            return {
              run: (callId) =>
                contact('mcp.call-tool', callId, use, (connection) =>
                  gateway.callTool({ ...connection, toolName, arguments: arguments_ })
                ),
            };
          },
        };
      },
    };
  };
}

const isEqual = (left: unknown, right: unknown) =>
  canonicalJsonText(left) === canonicalJsonText(right);

const codeOf = (error: unknown) =>
  error instanceof WorkerMcpGatewayCallError ? error.code : 'mcp-server-unavailable';

const drifted = (cause?: unknown) =>
  new OperationError(
    'mcp-schema-drift',
    'The Tools of this server are not the ones that its administrator fixed.',
    409,
    { cause }
  );

/** Checks the arguments with the definition that the Worker saw, before anybody is asked or contacted. */
function requireArguments(
  schema: Readonly<Record<string, unknown>>,
  input: unknown
): Record<string, unknown> {
  // The dialect that a server names does not matter: only the common keywords are read.
  const { $schema: _dialect, ...rules } = schema;
  let isValid: boolean;
  try {
    isValid = new Ajv2020({ allErrors: false, strict: false }).validate(rules, input) === true;
  } catch (cause) {
    throw new OperationError(
      'mcp-server-unavailable',
      'This server describes the arguments of the Tool in a way that cannot be checked.',
      503,
      { cause }
    );
  }
  if (!isValid || !input || typeof input !== 'object' || Array.isArray(input))
    throw new OperationError(
      'mcp-invalid-arguments',
      'These arguments do not fit the definition of the Tool.',
      400
    );
  return input as Record<string, unknown>;
}
