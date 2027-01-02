import type {
  AgentEnvironmentPackage,
  ResolvedWorkspaceMcpServer,
  WorkspaceMcpServerCatalog,
} from '@openkit/config-schema';
import { resolveWorkspaceMcpServer } from '@openkit/config-schema';
import { McpDiscoveryToolsSchema } from '@openkit/config-schema/mcp-credentials';
import { allocateEntityId, compareCodeUnits, deriveEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { z } from 'zod';
import { agentToolServers } from '../agents/setup-resolver.js';
import {
  canonicalMcpToolSchemas,
  finishCapabilityCallOffMain,
  type McpToolDefinitionAdmission,
  readMcpToolSchemaSnapshotOffMain,
  recordMcpToolSchemaSnapshotOffMain,
  startCapabilityCallOffMain,
} from '../capability/gateway-storage.js';
import {
  mcpDeliveryRecorder,
  type WorkerMcpGateway,
  WorkerMcpGatewayCallError,
  type WorkerMcpGatewayServerInput,
} from '../capability/worker-mcp-gateway.js';
import { readToolServersOffMain } from '../catalog/supply-storage.js';
import type { CoreServices } from '../composition/core-module.js';
import { projectedWorkspaceSettings } from '../config/workspace-config-lookup.js';
import { OperationError } from '../operation-error.js';
import { storageGaveNoAnswer } from '../storage/control-store-errors.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { boundErrorText } from '../tool-input.js';
import {
  AgentEnvironmentSnapshotReadError,
  findAgentEnvironmentPackageSnapshotOffMain,
} from './aep-snapshot-store.js';
import { readEffectiveLaunchOffMain } from './execution-turn-storage-ops.js';
import { connectWorker } from './openkit-work-tools.js';
import { openToolCredentials, type ToolServerOperation } from './team-tool-credentials.js';
import {
  definitionSnapshotId,
  readDefinitionReview,
  type ServerToolDefinitions,
  type ToolServerGrant,
  toolDefinitionDigest,
} from './tool-definition-review.js';
import { workerToolOperations } from './worker-tool-operations.js';
import type { ToolDescription, ToolServer, ToolUse } from './worker-tool-server.js';

/*
 * The tool servers that a team registered, for the Workers of the Agents that name them.
 *
 * The package of a Turn fixes which servers and Tools it has, and the write that starts the Turn fixes
 * which of their definitions were accepted. Everything after that only narrows it, in one place
 * (`usable`), whichever way the Worker comes: a definition that changed, that is not accepted any more
 * or that the server no longer has is not offered. The definitions are read when the Turn uses the
 * server first, and they stay the same until it ends. Each call reads the catalog again, so a server
 * that was removed, turned off or changed is refused and its earlier credential is not used. Core
 * makes every connection itself, so no address and no credential reaches a Worker.
 */

/** Reads what a running Turn may use of a server at most, or null when this Core did not start it. */
export type ReadToolGrant = (
  environment: AgentEnvironmentPackage,
  serverId: string
) => ToolServerGrant | null;

type SuppliedServer = AgentEnvironmentPackage['supply']['mcpServers'][number];
type Snapshot = Pick<McpToolDefinitionAdmission, 'schemaSnapshotId' | 'tools'>;

/** What the team's tool servers give one Turn, and which of them its Agent does not name. */
export interface TeamToolSupply {
  readonly supplied: SuppliedServer[];
  /**
   * The servers that are on in the Workspace and that this Agent does not name; null when that is
   * unknown.
   */
  readonly notSupplied: readonly string[] | null;
}

/** Resolves the tool servers that an Agent names into what its package fixes for one Turn. */
export async function readTeamToolSupply(
  dataRoot: string,
  workspaceId: string,
  serverIds: readonly string[],
  signal: AbortSignal
): Promise<TeamToolSupply> {
  let catalog: WorkspaceMcpServerCatalog;
  try {
    catalog = await readToolServersOffMain(dataRoot, workspaceId, CORE_CALLER, signal);
  } catch (error) {
    // A catalog that cannot be proved stops only a Turn that needs something of it.
    if (serverIds.length > 0 || signal.aborted || storageGaveNoAnswer(error)) throw error;
    return { supplied: [], notSupplied: null };
  }
  const supplied = supplyOf(catalog, serverIds);
  const notSupplied = catalog.servers
    .filter(({ id, enabled }) => enabled && !serverIds.includes(id))
    .map(({ id }) => id)
    .sort(compareCodeUnits);
  return { supplied, notSupplied };
}

const NotSuppliedSchema = z.array(z.string().min(1));

/** Reads back what a package says about the servers that its Agent did not name; null when it does not say. */
export function toolServersNotSupplied({
  extensions,
}: Pick<AgentEnvironmentPackage, 'extensions'>): string[] | null {
  const { openkit } = extensions;
  if (typeof openkit !== 'object' || openkit === null || !('toolServersNotSupplied' in openkit))
    return null;
  return NotSuppliedSchema.safeParse(openkit.toolServersNotSupplied).data ?? null;
}

/**
 * Reads from the package of a Turn which servers its Agent did not have. Null when no Worker started,
 * and when its package does not say it or cannot be read.
 */
export async function readToolServersNotSupplied(
  dataRoot: string,
  turn: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string },
  signal?: AbortSignal
): Promise<string[] | null> {
  const launch = await readEffectiveLaunchOffMain(dataRoot, turn, signal);
  if (!launch?.launchId || !launch.inputRef) return null;
  const { workspaceId } = turn;
  const { dbPath: databasePath } = await workspaceTarget(dataRoot, workspaceId, {
    access: 'read',
    signal,
  });
  const kept = await findAgentEnvironmentPackageSnapshotOffMain(
    { workspaceId, databasePath },
    { launchId: launch.launchId, snapshotId: launch.inputRef },
    signal
  ).catch((error: unknown) => {
    if (error instanceof AgentEnvironmentSnapshotReadError) return null;
    throw error;
  });
  return kept?.turnId === turn.turnId && kept.threadId === turn.threadId
    ? toolServersNotSupplied(kept.snapshot)
    : null;
}

function supplyOf(
  catalog: WorkspaceMcpServerCatalog,
  serverIds: readonly string[]
): SuppliedServer[] {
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

/** The definitions that a server gave last in this Workspace, and those that were accepted last. */
export const readToolDefinitions = async (
  dataRoot: string,
  workspaceId: string,
  serverId: string
): Promise<McpToolDefinitionAdmission | null> =>
  (await readMcpToolSchemaSnapshotOffMain(dataRoot, {
    kind: 'admission',
    workspaceId,
    catalogEntryId: serverId,
  })) as McpToolDefinitionAdmission | null;

/** Refuses a review whose server changed after the request, or whose definitions are not the last. */
export async function requireCurrentDefinitionReview(
  dataRoot: string,
  workspaceId: string,
  intent: Readonly<Record<string, unknown>> | null
): Promise<void> {
  const review = readDefinitionReview(intent);
  if (!review) throw new OperationError('invalid_request', 'This is no review of Tools.', 400);
  const { catalogEntryId: serverId, catalogDigest, schemaSnapshotId, acceptedDigest } = review;
  const [catalog, definitions] = await Promise.all([
    readToolServersOffMain(dataRoot, workspaceId, CORE_CALLER),
    readToolDefinitions(dataRoot, workspaceId, serverId),
  ]);
  if (
    !catalog.servers.some(({ id, enabled }) => id === serverId && enabled) ||
    resolveWorkspaceMcpServer({ catalog, serverId }).catalogDigest !== catalogDigest ||
    definitions?.schemaSnapshotId !== schemaSnapshotId ||
    definitions.approvedSchemaDigest !== acceptedDigest ||
    definitions.approvedSchemaDigest === definitions.contentDigest
  )
    throw new OperationError(
      'approval_preview_unavailable',
      'The tool server or its Tools changed after this request. The next use of the server asks again.',
      409
    );
}

/** Opens the tool servers of the team for the package of one Worker. */
export function createTeamToolServers(
  { dataRoot, runtimeConfig, vault }: Pick<CoreServices, 'dataRoot' | 'runtimeConfig' | 'vault'>,
  gateway: Pick<WorkerMcpGateway, 'listTools' | 'callTool' | 'getServerHealth'>,
  grantOf: ReadToolGrant
): (environment: AgentEnvironmentPackage, supplied: SuppliedServer) => ToolServer {
  return (environment, supplied) => {
    const { workspaceId, threadId, turnId, launchId, triggerActor } = environment.scope;
    const { agentId, profileId } = environment.agent;
    const { id: serverId, schemaPolicy, pinnedSchemaSnapshotId } = supplied;
    const owner = { scope: 'workspace', dataRoot, workspaceId } as const;
    const place = { workspaceId, catalogEntryId: serverId };

    /** Whether the Agent still has the server, with the profile that its Turn was started with. */
    const isNamed = () => {
      const snapshot = runtimeConfig.current();
      const agent = snapshot.agentManifests.find(({ id }) => id === agentId);
      const workspaceConfig = projectedWorkspaceSettings(snapshot, workspaceId)?.config;
      return (
        agent !== undefined &&
        agentToolServers(agent, profileId, workspaceConfig).some(({ id }) => id === serverId)
      );
    };

    /** The server as the catalog has it now. The Turn keeps what it was given, or it gets nothing. */
    const requireCurrent = async ({
      signal,
      approvedBy,
    }: ToolUse): Promise<ResolvedWorkspaceMcpServer> => {
      const catalog = await readToolServersOffMain(dataRoot, workspaceId, CORE_CALLER, signal);
      // A running Turn keeps its servers. A call that runs later needs an Agent that still has it.
      const has = !approvedBy || isNamed();
      if (!has || !catalog.servers.some(({ id, enabled }) => id === serverId && enabled))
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
      act: (connection: WorkerMcpGatewayServerInput) => Promise<T>,
      recheck: () => Promise<void> = async () => {}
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
        await recheck();
        await credentials.check();
      };
      // The first request of a new connection carries the credentials already.
      await recheckAdmission();
      const recordDelivery = mcpDeliveryRecorder(credentials.delivered);
      let result: T;
      try {
        result = await act({
          server,
          workspaceId,
          signal: use.signal,
          sessionPartition: 'worker',
          credentialGrantIds: credentials.grantIds,
          credentialVersions: credentials.credentialVersions,
          recheckAdmission,
          ...(credentials.material
            ? {
                credentials: credentials.material,
                recheckCredentials: credentials.recheckCredentials,
              }
            : {}),
        });
      } catch (error) {
        if (error instanceof WorkerMcpGatewayCallError && error.credentialsMaterialized)
          await recordDelivery(error);
        throw error;
      }
      // A list from memory sent nothing.
      if (!('credentialsMaterialized' in result && result.credentialsMaterialized === false))
        await recordDelivery();
      return result;
    }

    /** Reads the definitions of the server and binds this Turn to them. */
    async function observe(use: ToolUse): Promise<string> {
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
        await recordMcpToolSchemaSnapshotOffMain(dataRoot, {
          workspaceId,
          serverId,
          schemaSnapshotId: definitionSnapshotId(serverId, sha256CanonicalJson(tools)),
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
      return callId;
    }

    /** Asks an administrator about changed definitions. Core knows then whether they need it. */
    async function requestReview(callId: string, use: ToolUse): Promise<void> {
      const worker = await use.authorize();
      const { client, target, request } = await connectWorker(dataRoot, worker, use.signal);
      const requestId = `ap_${callId}`;
      await client.write(
        target,
        workerToolOperations.ops.requestDefinitionReview,
        {
          ...request,
          requestId,
          requestItemId: deriveEntityId('it', [requestId, 'request']),
          responsibleUserId: worker.userId,
          serverId,
          catalogDigest: supplied.catalogDigest,
        },
        { signal: use.signal }
      );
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
          throw new OperationError(
            'mcp-schema-drift',
            'The Tools of this server are not the ones that its administrator fixed.',
            409,
            { cause: error }
          );
        throw error;
      }
    }

    /** What this server has now, what is accepted now, and what was accepted first. */
    const readDefinitions = async ({ signal }: ToolUse): Promise<ServerToolDefinitions | null> =>
      getCoreStorageClient(dataRoot).read(
        await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal }),
        workerToolOperations.ops.toolDefinitions,
        { workspaceId, threadId, caller: CORE_CALLER, serverId },
        { signal }
      );

    /**
     * What the start of this Turn allows. A server that nobody had used by then gets its first
     * definitions, which count as accepted: storage proves that no review came before them.
     */
    const allowedByStart = ({ firstTools }: ServerToolDefinitions) => {
      const grant = grantOf(environment, serverId);
      if (!grant)
        throw new OperationError(
          'mcp-server-unavailable',
          'It is not known which Tools this Turn was given.',
          409
        );
      return (tool: Snapshot['tools'][number]) => {
        const first = firstTools?.find(({ name }) => name === tool.name);
        const digest = grant.wasObserved
          ? grant.tools[tool.name]
          : first && toolDefinitionDigest(first);
        return digest === toolDefinitionDigest(tool);
      };
    };

    /**
     * The Tools of these definitions that this Turn can use now. An approved call that runs later has
     * the definition that its Worker saw, so only what is accepted now can still take it away.
     */
    const usable = (
      { schemaSnapshotId, tools }: Snapshot,
      latest: ServerToolDefinitions,
      { approvedBy }: ToolUse
    ): Snapshot['tools'] => {
      if (schemaPolicy === 'pinned' && latest.schemaSnapshotId !== schemaSnapshotId)
        throw drifted();
      const isAllowed = approvedBy ? () => true : allowedByStart(latest);
      const isIn = (from: Snapshot['tools'] | null, tool: Snapshot['tools'][number]) =>
        from?.some(
          (other) =>
            other.name === tool.name && toolDefinitionDigest(other) === toolDefinitionDigest(tool)
        ) ?? false;
      return tools.filter(
        (tool) =>
          supplied.allowedTools.includes(tool.name) &&
          isAllowed(tool) &&
          isIn(latest.approvedTools, tool) &&
          isIn(latest.tools, tool)
      );
    };

    /** The Tools that this Turn can use. Its first use of the server reads them. */
    async function offered(use: ToolUse): Promise<Snapshot> {
      await requireCurrent(use);
      let bound = await readBound();
      let observation: string | null = null;
      if (!bound && !use.approvedBy) {
        observation = await observe(use);
        bound = await readBound();
      }
      const latest = await readDefinitions(use);
      if (!bound || !latest) return { schemaSnapshotId: '', tools: [] };
      if (observation) await requestReview(observation, use);
      return { schemaSnapshotId: bound.schemaSnapshotId, tools: usable(bound, latest, use) };
    }

    return {
      id: serverId,
      catalogRevision: supplied.catalogDigest,
      needsRunningTurn: false,
      givesMcpResults: true,
      supplies: (toolName) => supplied.allowedTools.includes(toolName),
      describe: async (use) => {
        try {
          const server = await requireCurrent(use);
          const latest = await readDefinitions(use);
          return {
            transport: server.transport.kind,
            health: gateway.getServerHealth({ server, workspaceId }),
            // Before anybody used the server, only what the Agent was given is known.
            toolNames: latest
              ? usable((await readBound()) ?? latest, latest, use).map(({ name }) => name)
              : supplied.allowedTools,
          };
        } catch (error) {
          // One server that does not work now does not hide the others.
          if (
            error instanceof OperationError &&
            (error.code === 'mcp-server-unavailable' || error.code === 'mcp-schema-drift')
          )
            return null;
          throw error;
        }
      },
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
                contact(
                  'mcp.call-tool',
                  callId,
                  use,
                  (connection) =>
                    gateway.callTool({ ...connection, toolName, arguments: arguments_ }),
                  async () => {
                    const now = (await offered(use)).tools.find(({ name }) => name === toolName);
                    if (!now || toolDefinitionDigest(now) !== toolDefinitionDigest(tool))
                      throw new OperationError(
                        'tool_unavailable',
                        'This Tool changed before the call was sent, so nothing was sent.',
                        409
                      );
                  }
                ),
            };
          },
        };
      },
    };
  };
}

const codeOf = (error: unknown) =>
  error instanceof WorkerMcpGatewayCallError ? error.code : 'mcp-server-unavailable';

const drifted = (cause?: unknown) =>
  new OperationError(
    'mcp-schema-drift',
    'The Tools of this server are not the ones that its administrator fixed.',
    409,
    { cause }
  );

/** Checks the arguments with the accepted tool definition before anybody is asked or contacted. */
export function requireMcpToolArguments(
  schema: Readonly<Record<string, unknown>>,
  input: unknown
): Record<string, unknown> {
  return requireArguments(schema, input);
}

/** Checks the arguments with the definition that the Worker saw, before anybody is asked or contacted. */
function requireArguments(
  schema: Readonly<Record<string, unknown>>,
  input: unknown
): Record<string, unknown> {
  // The dialect that a server names does not matter: only the common keywords are read.
  const { $schema: _dialect, ...rules } = schema;
  const ajv = new Ajv2020({ allErrors: false, strict: false });
  let validate: ReturnType<Ajv2020['compile']>;
  try {
    validate = ajv.compile(rules);
  } catch (cause) {
    throw new OperationError(
      'mcp-server-unavailable',
      'This server describes the arguments of the Tool in a way that cannot be checked.',
      503,
      { cause }
    );
  }
  const isObject = Boolean(input) && typeof input === 'object' && !Array.isArray(input);
  if (!isObject || validate(input) !== true)
    throw new OperationError(
      'mcp-invalid-arguments',
      isObject
        ? boundErrorText(ajv.errorsText(validate.errors, { dataVar: 'input' }))
        : 'input must be object',
      400
    );
  return input as Record<string, unknown>;
}
