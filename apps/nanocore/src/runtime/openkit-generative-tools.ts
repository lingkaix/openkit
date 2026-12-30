import { randomUUID } from 'node:crypto';
import {
  OPERATION_DEFINITIONS,
  type OperationDefinition,
  type OperationInput,
  type PublishGenerativePresentationResponse,
  PublishGenerativePresentationResponseSchema,
} from '@openkit/app-api-schemas';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import type { CoreServices } from '../composition/core-module.js';
import {
  actionApprovalWords,
  actionNotFound,
  connectorActionApprovalWords,
  mcpActionApprovalWords,
} from '../generative-kernel/action-calls.js';
import { presentationResource } from '../generative-ui/commands.js';
import { parseOperationInput } from '../operation-admission.js';
import { ActionLoginRequiredError, OperationError } from '../operation-error.js';
import { isIntentionallyUnwiredOperation } from '../operation-invocation.js';
import { OPENKIT_GENERATIVE_MCP_ID, toolCallNeedsRunningTurn } from './built-in-tool-servers.js';
import {
  OPENKIT_GENERATIVE_CATALOG_DIGEST,
  OPENKIT_GENERATIVE_TOOL_OPERATIONS,
  OPENKIT_GENERATIVE_TOOLS,
} from './openkit-generative-supply.js';
import { availableOperations, requestOfCall, workerEntry } from './worker-operation-entry.js';
import {
  type ApprovalWords,
  resultTooLong,
  type ToolResult,
  type ToolServer,
  UnknownToolOutcomeError,
} from './worker-tool-server.js';

/*
 * The Tools with which a running Worker builds Light Apps, publishes pages, runs Actions, asks
 * for the use of a credential, and reads which secrets were planned for its own launch. Each Tool
 * is one public operation, admitted for the Worker as for a person: this file only says who calls,
 * and from which Turn.
 */

/** The errors after which a change can have been stored. */
const AFTER_THE_EFFECT: ReadonlySet<string> = new Set([
  'invalid_operation_output',
  'recovery_required',
]);

/**
 * Operations that exist for people but offer a Worker zero callable targets today.
 * Workers now receive all four Action operations (`action_search`, `action_describe`,
 * `action_read`, `action_call`) for pinned connectors and Light Apps (`Design §11`).
 */
const WORKER_UNOFFERED_OPERATIONS: ReadonlySet<string> = new Set(['action.connector-check']);
type Tool = (typeof OPENKIT_GENERATIVE_TOOLS)[number];

const operationOf = ({ name }: Pick<Tool, 'name'>) => OPENKIT_GENERATIVE_TOOL_OPERATIONS[name]!;

const tools: ReadonlyMap<string, Tool> = new Map(
  OPENKIT_GENERATIVE_TOOLS.filter((tool) => {
    const operation = operationOf(tool);
    return (
      !isIntentionallyUnwiredOperation(operation) && !WORKER_UNOFFERED_OPERATIONS.has(operation)
    );
  }).map((tool) => [tool.name, tool])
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
      worksAfterTurn: (toolName) =>
        tools.has(toolName) && !toolCallNeedsRunningTurn(OPENKIT_GENERATIVE_MCP_ID, toolName),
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
        /** The name of the App and what it says about its Action, which the values name only by ids. */
        const wordsOf = async (
          input: Pick<
            OperationInput<'action.call'>,
            'workspaceId' | 'key' | 'version' | 'bindingRevision'
          >
        ): Promise<ApprovalWords> => {
          const { workspaceId, key, version, bindingRevision } = input;
          const read = <Id extends 'action.describe' | 'kernel.apps.get'>(
            operation: Id,
            about: OperationInput<Id>
          ) =>
            services.invoke(
              operation,
              about,
              workerEntry(environment, OPERATION_DEFINITIONS[operation], randomUUID(), use)
            );
          const { purpose } = await read('action.describe', {
            workspaceId,
            key,
            version,
            bindingRevision,
          });
          if (key.origin === 'app') {
            const { title } = await read('kernel.apps.get', { workspaceId, appId: key.appId });
            return actionApprovalWords(title, key.actionId, purpose);
          }
          if (key.origin === 'connector') {
            return connectorActionApprovalWords({
              entryId: key.entryId,
              actionId: key.actionId,
              purpose,
              effect: id === 'action.read' ? 'read' : 'write',
            });
          }
          if (key.origin === 'mcp') {
            return mcpActionApprovalWords(key.serverId, key.toolName, purpose);
          }
          throw actionNotFound();
        };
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
            if (
              mayHaveChanged ||
              (error instanceof OperationError && error.code === 'outcome_unknown')
            )
              throw new UnknownToolOutcomeError({
                login: error instanceof ActionLoginRequiredError ? error : undefined,
                cause: error,
              });
            throw error;
          }
        };
        return {
          schemaSnapshotId: null,
          check: (_worker, input) => {
            // Nobody may be asked to approve a call that its operation would refuse. The request of the
            // call has no name yet, and the model cannot know one.
            const parsed = parseOperationInput(
              definition,
              input,
              workerEntry(environment, definition, randomUUID(), use)
            );
            return {
              run: (callId) => run(callId, input),
              ...(id === 'action.call' || id === 'action.read'
                ? { approvalWords: () => wordsOf(parsed as OperationInput<'action.read'>) }
                : {}),
              ...(definition.mutating ? {} : { tooLong: resultTooLong }),
            };
          },
        };
      },
    };
  };
}

/** What the agent gets. A page comes with its content, so that a client that can show it does. */
const resultOf = ({ outputSchema }: OperationDefinition, output: unknown): ToolResult =>
  outputSchema === PublishGenerativePresentationResponseSchema
    ? pageResult(output as PublishGenerativePresentationResponse)
    : textResult(output);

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
