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
import type { OperationInvocationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { PolicyInterception } from '../policy/interception.js';
import {
  OPENKIT_GENERATIVE_CATALOG_DIGEST,
  OPENKIT_GENERATIVE_MCP_ID,
  OPENKIT_GENERATIVE_TOOL_OPERATIONS,
  OPENKIT_GENERATIVE_TOOLS,
} from './openkit-generative-supply.js';
import { MCP_RESULT_MAX_BYTES, MCP_RESULT_TOO_LARGE_MESSAGE } from './worker-mcp-gateway.js';
import {
  type ToolResult,
  type ToolServer,
  type ToolUse,
  UnknownToolOutcomeError,
} from './worker-tool-server.js';

/*
 * The Tools with which a running Worker builds Light Apps, publishes pages, looks for Actions and asks
 * for the use of a credential. Each Tool is one public operation, admitted for the Worker as for a
 * person: this file only says who calls, and from which Turn.
 */

/** Core has no way to run an Action yet. These Tools are not offered, so no agent plans with them. */
const NOT_BUILT: ReadonlySet<string> = new Set(['action.read', 'action.call']);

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
export function createOpenkitGenerativeTools({
  admission,
  invoke,
  runtimeConfig,
}: CoreServices): (environment: AgentEnvironmentPackage) => ToolServer {
  /** The Tools whose group no administrator turned off. */
  async function offered(): Promise<readonly Tool[]> {
    const policy = runtimeConfig.current().openKitConfig.policy?.mediation;
    const groups = new Map<string, Promise<boolean>>();
    const isAvailable = ({ exposure }: OperationDefinition): Promise<boolean> => {
      const key = JSON.stringify(exposure);
      const known = groups.get(key);
      if (known) return known;
      const read = PolicyInterception.isExposureAvailableOffMain({
        coreDb: admission,
        policy,
        exposure,
      });
      groups.set(key, read);
      return read;
    };
    const all = [...tools.values()];
    const available = await Promise.all(
      all.map((tool) => isAvailable(OPERATION_DEFINITIONS[operationOf(tool)]))
    );
    return all.filter((_, index) => available[index]);
  }

  return (environment) => {
    const { workspaceId, threadId, turnId, launchId, triggerActor } = environment.scope;
    const allowed = new Set(
      environment.supply.mcpServers.find(({ id }) => id === OPENKIT_GENERATIVE_MCP_ID)?.allowedTools
    );
    const supplies = (toolName: string) => allowed.has(toolName) && tools.has(toolName);

    /** The Worker as the caller of one operation. What the model sends never names its place. */
    function entryFor(
      definition: OperationDefinition,
      requestId: string,
      { authorize, signal }: ToolUse
    ): OperationInvocationContext {
      const place = { workspaceId, threadId, turnId };
      const bindings = definition.mutating ? { ...place, requestId } : place;
      return {
        kind: 'worker',
        actor: triggerActor,
        lineage: { ...place, launchId, packageSnapshotId: environment.snapshotId },
        connectors: environment.supply.connectors,
        requestId,
        bindings: Object.fromEntries(
          Object.entries(bindings).filter(([field]) =>
            Object.hasOwn(definition.inputSchema.shape, field)
          )
        ),
        delivery: 'model',
        signal,
        recheckEntry: async () => {
          await authorize();
        },
      };
    }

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
          // The number inside the name of a call is a UUID, so it also names the request of the call.
          const requestId = callId.slice(callId.indexOf('_') + 1);
          try {
            const output = await invoke(id, input, entryFor(definition, requestId, use));
            return resultOf(definition, output);
          } catch (error) {
            const mayHaveChanged =
              definition.mutating &&
              error instanceof OperationError &&
              AFTER_THE_EFFECT.has(error.code);
            throw mayHaveChanged ? new UnknownToolOutcomeError(error) : error;
          }
        };
        return {
          schemaSnapshotId: null,
          check: (_worker, input) => {
            // Nobody may be asked to approve a call that its operation would refuse. The request of the
            // call has no name yet, and the model cannot know one.
            parseOperationInput(definition, input, entryFor(definition, randomUUID(), use));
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
