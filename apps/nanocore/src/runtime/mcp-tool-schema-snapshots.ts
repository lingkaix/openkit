import { canonicalJsonText } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import type { z } from 'zod';
import {
  approveMcpDefinitionOffMain,
  canonicalMcpToolSchemas,
  type ExportableMcpToolSchemaSnapshot,
  importMcpToolSchemaSnapshotsOffMain,
  type McpToolDefinitionAdmission,
  type McpToolSchemaEnvironment,
  readMcpToolSchemaSnapshotOffMain,
  recordMcpToolSchemaSnapshotOffMain,
} from '../capability/gateway-storage.js';
import { OperationError, WorkerControlGatewayError } from '../operation-error.js';
import type { WorkerCapabilityMcpToolSchema } from '../storage/control-store-input.js';

export { WorkerCapabilityMcpToolSchema } from '../storage/control-store-input.js';
export type {
  ExportableMcpToolSchemaSnapshot,
  McpToolDefinitionAdmission,
  McpToolSchemaEnvironment,
};
export {
  approveMcpDefinitionOffMain,
  canonicalMcpToolSchemas,
  importMcpToolSchemaSnapshotsOffMain,
};

/** Workspace data-root owner accepted by off-Main MCP tool schema snapshot helpers. */
export interface McpSchemaWorkspaceOwner {
  readonly dataRoot: string;
  readonly workspaceId?: string | undefined;
}

/** Input for publishing an observed live MCP tool schema snapshot off Main. */
export type RecordMcpToolSchemaSnapshotInput = {
  capabilityCallId?: string | undefined;
  environmentPackage: McpToolSchemaEnvironment;
  schemaSnapshotId: string;
  serverVersion?: string | null | undefined;
  serverId: string;
  source: 'live';
  tools: z.infer<typeof WorkerCapabilityMcpToolSchema>[];
  workspaceDb: McpSchemaWorkspaceOwner;
  workspaceId: string;
};

/** Publishes an exact selected-server observation off Main through the Gateway storage owner. */
export async function recordMcpToolSchemaSnapshot(
  input: RecordMcpToolSchemaSnapshotInput
): Promise<string> {
  const server = input.environmentPackage.supply.mcpServers.find(
    (candidate) => candidate.id === input.serverId
  );
  if (!server) {
    throw new WorkerControlGatewayError(
      'mcp-server-unavailable',
      `MCP server is not enabled for this worker session: ${input.serverId}`,
      404
    );
  }
  const { workspaceId, threadId, turnId, launchId, triggerActor } = input.environmentPackage.scope;
  return recordMcpToolSchemaSnapshotOffMain(input.workspaceDb.dataRoot, {
    workspaceId: input.workspaceId,
    serverId: server.id,
    schemaSnapshotId: input.schemaSnapshotId,
    ...(input.serverVersion !== undefined ? { serverVersion: input.serverVersion } : {}),
    source: 'live',
    ...(input.capabilityCallId !== undefined ? { capabilityCallId: input.capabilityCallId } : {}),
    tools: input.tools,
    environmentPackage: {
      snapshotId: input.environmentPackage.snapshotId,
      scope: { workspaceId, threadId, turnId, launchId, triggerActor },
      agent: { agentId: input.environmentPackage.agent.agentId },
      supply: {
        mcpServers: [
          {
            id: server.id,
            schemaPolicy: server.schemaPolicy,
            pinnedSchemaSnapshotId: server.pinnedSchemaSnapshotId,
          },
        ],
      },
    },
  });
}

/** Computes the stable content digest for one product-safe MCP tool schema list. */
export function mcpToolSchemaContentDigest(
  tools: z.infer<typeof WorkerCapabilityMcpToolSchema>[]
): string {
  return sha256Hex(canonicalJsonText(canonicalMcpToolSchemas(tools)));
}

/** Computes the canonical digest for captured MCP tool arguments. */
export function mcpToolArgumentsContentDigest(argumentsValue: Record<string, unknown>): string {
  return `sha256:${sha256Hex(canonicalJsonText(argumentsValue))}`;
}

/** Reads exact retained approval evidence off Main. */
export async function readRetainedMcpToolSchemaSnapshotOffMain(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly catalogEntryId: string;
  readonly schemaSnapshotId: string;
}): Promise<Pick<ExportableMcpToolSchemaSnapshot, 'schemaSnapshotId' | 'tools'> | null> {
  return (await readMcpToolSchemaSnapshotOffMain(input.dataRoot, {
    kind: 'retained',
    workspaceId: input.workspaceId,
    catalogEntryId: input.catalogEntryId,
    schemaSnapshotId: input.schemaSnapshotId,
  })) as Pick<ExportableMcpToolSchemaSnapshot, 'schemaSnapshotId' | 'tools'> | null;
}

/** Reads the current durable schema snapshot off Main. */
export async function readCurrentMcpToolSchemaSnapshotOffMain(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly catalogEntryId: string;
  readonly pinnedSchemaSnapshotId: string | null;
}): Promise<Pick<ExportableMcpToolSchemaSnapshot, 'schemaSnapshotId' | 'tools'> | null> {
  return (await readMcpToolSchemaSnapshotOffMain(input.dataRoot, {
    kind: 'current',
    workspaceId: input.workspaceId,
    catalogEntryId: input.catalogEntryId,
    pinnedSchemaSnapshotId: input.pinnedSchemaSnapshotId,
  })) as Pick<ExportableMcpToolSchemaSnapshot, 'schemaSnapshotId' | 'tools'> | null;
}

/** Reads observed/approved MCP definition admission facts off Main. */
export async function readMcpToolDefinitionAdmissionOffMain(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly catalogEntryId: string;
}): Promise<McpToolDefinitionAdmission | null> {
  return (await readMcpToolSchemaSnapshotOffMain(input.dataRoot, {
    kind: 'admission',
    workspaceId: input.workspaceId,
    catalogEntryId: input.catalogEntryId,
  })) as McpToolDefinitionAdmission | null;
}

/** Filters tool definitions against the approved candidate off Main. */
export async function admittedMcpToolDefinitionsOffMain<
  T extends z.infer<typeof WorkerCapabilityMcpToolSchema>,
>(
  input: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly catalogEntryId: string;
  },
  tools: readonly T[]
): Promise<T[]> {
  const admission = await readMcpToolDefinitionAdmissionOffMain(input);
  if (!admission?.approvedTools) return [];
  const approved = new Map(
    admission.approvedTools.map((tool) => [
      tool.name,
      canonicalJsonText(canonicalMcpToolSchemas([tool])[0]),
    ])
  );
  return tools.filter((tool) => {
    const definition = canonicalJsonText(canonicalMcpToolSchemas([tool])[0]);
    return approved.get(tool.name) === definition;
  });
}

/** Reads the exact live schema already bound to one Turn off Main. */
export async function readTurnMcpToolSchemaSnapshotOffMain(input: {
  readonly dataRoot: string;
  readonly environmentPackage: Pick<McpToolSchemaEnvironment, 'scope' | 'snapshotId'>;
  readonly selected: McpToolSchemaEnvironment['supply']['mcpServers'][number];
}): Promise<Pick<ExportableMcpToolSchemaSnapshot, 'schemaSnapshotId' | 'tools'> | null> {
  const scope = input.environmentPackage.scope;
  try {
    return (await readMcpToolSchemaSnapshotOffMain(input.dataRoot, {
      kind: 'turn',
      workspaceId: scope.workspaceId,
      threadId: scope.threadId,
      turnId: scope.turnId,
      launchId: scope.launchId,
      packageSnapshotId: input.environmentPackage.snapshotId,
      catalogEntryId: input.selected.id,
      schemaPolicy: input.selected.schemaPolicy,
      pinnedSchemaSnapshotId: input.selected.pinnedSchemaSnapshotId,
    })) as Pick<ExportableMcpToolSchemaSnapshot, 'schemaSnapshotId' | 'tools'> | null;
  } catch (error) {
    if (error instanceof OperationError && error.code === 'mcp_schema_snapshot_conflict') {
      throw new WorkerControlGatewayError(
        'mcp-schema-drift',
        'MCP Turn tool schema is unavailable.',
        409,
        { cause: error }
      );
    }
    throw error;
  }
}

/** Lists all product-safe MCP tool schema snapshots for workspace export off Main. */
export async function listExportableMcpToolSchemaSnapshotsOffMain(
  dataRoot: string,
  workspaceId: string
): Promise<ExportableMcpToolSchemaSnapshot[]> {
  return (await readMcpToolSchemaSnapshotOffMain(dataRoot, {
    kind: 'exportable',
    workspaceId,
  })) as ExportableMcpToolSchemaSnapshot[];
}

function retiredSyncMcpSchemaRead(name: string): never {
  throw new OperationError(
    'storage_unavailable',
    `Synchronous Main MCP schema read (${name}) is retired; use the off-Main Gateway helper.`,
    503
  );
}

/** Retired sync helper: callers must use `listExportableMcpToolSchemaSnapshotsOffMain`. */
export function listExportableMcpToolSchemaSnapshots(
  _workspaceDb: McpSchemaWorkspaceOwner,
  _workspaceId: string
): ExportableMcpToolSchemaSnapshot[] {
  retiredSyncMcpSchemaRead('listExportableMcpToolSchemaSnapshots');
}

/** Retired sync helper: callers must use `readRetainedMcpToolSchemaSnapshotOffMain`. */
export function readRetainedMcpToolSchemaSnapshot(_input: {
  readonly catalogEntryId: string;
  readonly schemaSnapshotId: string;
  readonly workspaceDb: McpSchemaWorkspaceOwner;
  readonly workspaceId: string;
}): Pick<ExportableMcpToolSchemaSnapshot, 'schemaSnapshotId' | 'tools'> | null {
  retiredSyncMcpSchemaRead('readRetainedMcpToolSchemaSnapshot');
}

/** Retired sync helper: callers must use `readCurrentMcpToolSchemaSnapshotOffMain`. */
export function readCurrentMcpToolSchemaSnapshot(_input: {
  readonly catalogEntryId: string;
  readonly pinnedSchemaSnapshotId: string | null;
  readonly workspaceDb: McpSchemaWorkspaceOwner;
  readonly workspaceId: string;
}): Pick<ExportableMcpToolSchemaSnapshot, 'schemaSnapshotId' | 'tools'> | null {
  retiredSyncMcpSchemaRead('readCurrentMcpToolSchemaSnapshot');
}

/** Retired sync helper: callers must use `readMcpToolDefinitionAdmissionOffMain`. */
export function readMcpToolDefinitionAdmission(_input: {
  readonly catalogEntryId: string;
  readonly workspaceDb: McpSchemaWorkspaceOwner;
  readonly workspaceId: string;
}): McpToolDefinitionAdmission | null {
  retiredSyncMcpSchemaRead('readMcpToolDefinitionAdmission');
}

/** Retired sync helper: callers must use `admittedMcpToolDefinitionsOffMain`. */
export function admittedMcpToolDefinitions<T extends z.infer<typeof WorkerCapabilityMcpToolSchema>>(
  _input: {
    readonly catalogEntryId: string;
    readonly workspaceDb: McpSchemaWorkspaceOwner;
    readonly workspaceId: string;
  },
  _tools: readonly T[]
): T[] {
  retiredSyncMcpSchemaRead('admittedMcpToolDefinitions');
}

/** Retired sync helper: callers must use `readTurnMcpToolSchemaSnapshotOffMain`. */
export function readTurnMcpToolSchemaSnapshot(_input: {
  readonly environmentPackage: Pick<McpToolSchemaEnvironment, 'scope' | 'snapshotId'>;
  readonly selected: McpToolSchemaEnvironment['supply']['mcpServers'][number];
  readonly workspaceDb: McpSchemaWorkspaceOwner;
}): Pick<ExportableMcpToolSchemaSnapshot, 'schemaSnapshotId' | 'tools'> | null {
  retiredSyncMcpSchemaRead('readTurnMcpToolSchemaSnapshot');
}
