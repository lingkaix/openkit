import { randomUUID } from 'node:crypto';
import {
  OPERATION_DEFINITIONS,
  type OperationDefinition,
  type PublishGenerativePresentationResponse,
  PublishGenerativePresentationResponseSchema,
} from '@openkit/app-api-schemas';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import type { CoreServices } from '../composition/core-module.js';
import { presentationResource } from '../generative-ui/commands.js';
import { parseOperationInput } from '../operation-admission.js';
import { OperationError } from '../operation-error.js';
import { OPENKIT_GENERATIVE_MCP_ID } from './built-in-tool-servers.js';
import {
  OPENKIT_GENERATIVE_CATALOG_DIGEST,
  OPENKIT_GENERATIVE_TOOL_OPERATIONS,
  OPENKIT_GENERATIVE_TOOLS,
} from './openkit-generative-supply.js';
import { MCP_RESULT_MAX_BYTES, MCP_RESULT_TOO_LARGE_MESSAGE } from './worker-mcp-gateway.js';
import { availableOperations, requestOfCall, workerEntry } from './worker-operation-entry.js';
import { type ToolResult, type ToolServer, UnknownToolOutcomeError } from './worker-tool-server.js';

/*
 * The Tools with which a running Worker builds Light Apps, publishes pages, runs Actions, asks
 * for the use of a credential, and reads which secrets were planned for its own launch. Each Tool
 * is one public operation, admitted for the Worker as for a person: this file only says who calls,
 * and from which Turn.
 */

/** An App exports changes only, so no Action reads. The Tool is not offered, so no agent plans with it. */
const NOT_BUILT: ReadonlySet<string> = new Set(['action.read']);

/** The errors after which a change can have been stored. */
const AFTER_THE_EFFECT: ReadonlySet<string> = new Set([
  'invalid_operation_output',
  'recovery_required',
]);

type Tool = (typeof OPENKIT_GENERATIVE_TOOLS)[number];

const operationOf = ({ name }: Pick<Tool, 'name'>) => OPENKIT_GENERATIVE_TOOL_OPERATIONS[name]!;

const tools: ReadonlyMap<string, Tool> = new Map(
  OPENKIT_GENERATIVE_TOOLS.filter((tool) => !NOT_BUILT.has(operationOf(tool))).map((tool) => [
    tool.name,
    tool,
  ])
);

/** Opens the Tools for Light Apps and pages for the package of one Worker. */
export function createOpenkitGenerativeTools(
  services: CoreServices
): (environment: AgentEnvironmentPackage) => ToolServer {
  /** The Tools whose group no administrator turned off. */
  async function offered(): Promise<readonly Tool[]> {
    const all = [...tools.values()];
    const available = await availableOperations(services, all.map(operationOf));
    return all.filter((tool) => available.has(operationOf(tool)));
  }

  return (environment) => {
    const allowed = new Set(
      environment.supply.mcpServers.find(({ id }) => id === OPENKIT_GENERATIVE_MCP_ID)?.allowedTools
    );
    const supplies = (toolName: string) => allowed.has(toolName) && tools.has(toolName);

    return {
      id: OPENKIT_GENERATIVE_MCP_ID,
      catalogRevision: OPENKIT_GENERATIVE_CATALOG_DIGEST,
      needsRunningTurn: true,
      givesMcpResults: true,
      supplies,
      describe: async () => ({
        transport: 'builtin',
        health: 'ready',
        toolNames: (await offered()).map(({ name }) => name).filter(supplies),
      }),
      list: async () => (await offered()).filter(({ name }) => supplies(name)),
      find: async (toolName, use) => {
        const tool = supplies(toolName) && tools.get(toolName);
        if (!tool) return null;
        const id = operationOf(tool);
        const definition: OperationDefinition = OPERATION_DEFINITIONS[id];
        const run = async (callId: string, input: unknown): Promise<ToolResult> => {
          const requestId = requestOfCall(callId);
          try {
            const output = await services.invoke(
              id,
              input,
              workerEntry(environment, definition, requestId, use)
            );
            return resultOf(definition, output);
          } catch (error) {
            const mayHaveChanged =
              definition.mutating &&
              error instanceof OperationError &&
              AFTER_THE_EFFECT.has(error.code);
            if (mayHaveChanged) throw new UnknownToolOutcomeError({ cause: error });
            throw error;
          }
        };
        return {
          schemaSnapshotId: null,
          check: (_worker, input) => {
            // Nobody may be asked to approve a call that its operation would refuse. The request of the
            // call has no name yet, and the model cannot know one.
            parseOperationInput(
              definition,
              input,
              workerEntry(environment, definition, randomUUID(), use)
            );
            return { run: (callId) => run(callId, input) };
          },
        };
      },
    };
  };
}

/** What the agent gets. A page comes with its content, so that a client that can show it does. */
function resultOf({ mutating, outputSchema }: OperationDefinition, output: unknown): ToolResult {
  const result =
    outputSchema === PublishGenerativePresentationResponseSchema
      ? pageResult(output as PublishGenerativePresentationResponse)
      : textResult(output);
  if (Buffer.byteLength(JSON.stringify(result)) <= MCP_RESULT_MAX_BYTES) return result;
  if (!mutating)
    throw new OperationError('mcp-result-too-large', MCP_RESULT_TOO_LARGE_MESSAGE, 413);
  return textResult({
    code: 'result_too_large',
    message: 'This call took effect, but its result is too long to be shown. Read what it changed.',
  });
}

const textResult = (value: unknown): ToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  structuredContent: value,
});

function pageResult(page: PublishGenerativePresentationResponse): ToolResult {
  const resource = presentationResource(page);
  return {
    content: [
      { type: 'text', text: page.fallbackText },
      { type: 'resource', resource },
    ],
    structuredContent: page,
    _meta: { ui: { resourceUri: resource.uri } },
  };
}
