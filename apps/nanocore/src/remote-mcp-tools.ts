import { ToolSchema } from '@modelcontextprotocol/core';
import {
  assertOperationNames,
  type JsonOperationId,
  OPERATION_DEFINITIONS,
  type OperationDefinition,
  operationMcpEligible,
  operationToolName,
} from '@openkit/app-api-schemas';
import { compareCodeUnits, RequestIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import { OperationError } from './operation-error.js';
import { REMOTE_MCP_INSTRUCTIONS } from './remote-mcp-guide.js';
import { compactInputContract } from './remote-mcp-input-contract.js';

/*
 * What an outside agent sees of the operation catalog.
 *
 * A few operations are Tools of their own. The agent finds each other one by search and calls it
 * through one read Tool or one change Tool. Everything here comes from the operation definitions. Its
 * caller tells which of them a connection may call now, and the rest stays out of every answer.
 */

const RESULTS_SHOWN = 20;
/** The Tool list goes into the context of every agent that connects, so it stays short. */
const NATIVE_LIMIT = 10;

const definitions: Readonly<Record<string, OperationDefinition>> = OPERATION_DEFINITIONS;

export const searchInput = z
  .strictObject({
    query: z.string().max(500),
    kind: z.enum(['operation', 'skill']).optional(),
    workspaceId: WorkspaceIdSchema.optional(),
  })
  .refine(({ kind, workspaceId }) => workspaceId === undefined || kind === 'skill', {
    message: 'workspaceId applies to kind "skill" only.',
  });
export const describeInput = z.strictObject({ operation: z.string() });
export const guideInput = z.strictObject({ workspaceId: WorkspaceIdSchema.optional() });
const operationInput = z.record(z.string(), z.unknown());
export const readInput = z.strictObject({ operation: z.string(), input: operationInput });
export const callInput = readInput.extend({ requestId: RequestIdSchema.optional() });

const toolInput = (schema: z.ZodObject) =>
  ToolSchema.shape.inputSchema.parse(z.toJSONSchema(schema, { io: 'input' }));

const effectOf = (mutating: boolean) => ({
  readOnlyHint: !mutating,
  destructiveHint: mutating,
  ...(mutating ? { idempotentHint: false, openWorldHint: true } : {}),
});

const FIXED_TOOLS = [
  {
    name: 'openkit_search',
    description: `${REMOTE_MCP_INSTRUCTIONS} Use kind "skill" to find Skills, with workspaceId when you know it. Leave kind out to find operations. A result is not a permission.`,
    inputSchema: toolInput(searchInput),
    annotations: effectOf(false),
  },
  {
    name: 'openkit_describe',
    description: 'Read the full contract of one operation that openkit_search found.',
    inputSchema: toolInput(describeInput),
    annotations: effectOf(false),
  },
  {
    name: 'openkit_guide',
    description:
      'Read how to work with OpenKit, which decisions belong to a person, and what the Workspace of your work holds now. Give its workspaceId when you know it.',
    inputSchema: toolInput(guideInput),
    annotations: effectOf(false),
  },
  {
    name: 'openkit_read',
    description: 'Run one operation that changes nothing, by its id, as the owner of the Token.',
    inputSchema: toolInput(readInput),
    annotations: effectOf(false),
  },
  {
    name: 'openkit_call',
    description:
      'Run one operation that changes something, by its id, as the owner of the Token. Give each new change a new UUID as requestId; the same requestId with the same input returns the first result.',
    inputSchema: toolInput(callInput),
    annotations: effectOf(true),
  },
];

const nativeOperations = Object.entries(definitions).filter(
  ([, { remoteMcp }]) => remoteMcp === 'native'
);
if (nativeOperations.length > NATIVE_LIMIT)
  throw new Error('Too many operations have a remote MCP Tool of their own.');
assertOperationNames([
  ...FIXED_TOOLS.map(({ name }) => name.replace('_', '.')),
  ...nativeOperations.map(([id]) => id),
]);

const nativeTools = nativeOperations.map(([id, definition]) => {
  if (!operationMcpEligible(definition))
    throw new Error(`Remote MCP cannot offer the operation ${id}.`);
  return {
    operation: { id: id as JsonOperationId, definition },
    tool: {
      name: operationToolName(id),
      description: definition.description,
      inputSchema: toolInput(definition.inputSchema),
      annotations: effectOf(definition.mutating),
    },
  };
});

/** Tells whether this connection may call an operation now. */
export type IsCallable = (operation: OfferedOperation) => boolean;

/** The Tools of one connection. A Tool that runs others is there while it has something to run. */
export function toolsFor(isCallable: IsCallable) {
  const runs = (isChange: boolean) =>
    searchable.some(({ row }) => row.definition.mutating === isChange && isCallable(row));
  return [
    ...FIXED_TOOLS.filter(({ name }) =>
      name === 'openkit_read' ? runs(false) : name === 'openkit_call' ? runs(true) : true
    ),
    ...nativeTools.flatMap(({ operation, tool }) => (isCallable(operation) ? [tool] : [])),
  ];
}

const operationByTool = new Map(nativeOperations.map(([id]) => [operationToolName(id), id]));

/** The operation that has this Tool of its own. */
export const nativeOperation = (toolName: string): string | undefined =>
  operationByTool.get(toolName);

export interface OfferedOperation {
  readonly id: JsonOperationId;
  readonly definition: OperationDefinition;
}

const unsupported = (message: string) => new OperationError('unsupported_operation', message, 400);

/** The same words for an operation that does not exist and for one that this connection may not call. */
const notHere = () =>
  unsupported('There is no such operation, or this connection cannot call it now.');

/** Finds an operation of the catalog, also one that remote MCP does not offer. */
export function knownOperation(id: string): OfferedOperation {
  const definition = Object.hasOwn(definitions, id) ? definitions[id] : undefined;
  if (!definition) throw notHere();
  return { id: id as JsonOperationId, definition };
}

/** The refusal for an operation that no outside bearer Token of a person may use. */
const personOnlyOperation = () =>
  new OperationError(
    'mcp_person_only_operation',
    'Only a signed-in person can use this operation, so it is not available over MCP.',
    400
  );

/** Refuses an operation whose result or whose caller does not fit an outside agent. */
export function requireOffered({ definition }: OfferedOperation): void {
  if (operationMcpEligible(definition)) return;
  if (definition.returnsOneTimeSecret)
    throw new OperationError(
      'mcp_secret_returning_operation',
      'This operation returns a secret once, so it is not available over MCP.',
      400
    );
  if (definition.binding !== 'json') {
    if (!definition.credentials.some((credential) => credential === 'user-bearer'))
      throw personOnlyOperation();
    throw new OperationError(
      'mcp_streaming_operation',
      'This operation carries files as a stream, so it is not available over MCP. Use the published App API for this operation; the API operations are described at /api/openapi.json.',
      400
    );
  }
  throw personOnlyOperation();
}

/** Refuses an operation that has a Tool of its own, so that each one has a single way in. */
export function requireFallback({ id, definition }: OfferedOperation): void {
  if (definition.remoteMcp === 'native')
    throw unsupported(`Use the Tool ${operationToolName(id)} for this operation.`);
}

/** Refuses a change through the read Tool and a read through the change Tool. */
export function requireEffect({ definition }: OfferedOperation, isChange: boolean): void {
  if (definition.mutating !== isChange)
    throw unsupported(
      `Use ${definition.mutating ? 'openkit_call' : 'openkit_read'} for this operation.`
    );
}

/** Keeps an operation that this connection may not call out of its answers. */
export function requireCallable(operation: OfferedOperation, isCallable: IsCallable): void {
  if (!isCallable(operation)) throw notHere();
}

/** The full contract of one operation. */
export const describeOperation = ({ id, definition }: OfferedOperation) => ({
  id,
  description: definition.description,
  stability: definition.stability,
  mutating: definition.mutating,
  credentials: definition.credentials,
  annotations: effectOf(definition.mutating),
  inputSchema: z.toJSONSchema(definition.inputSchema, { io: 'input' }),
  outputSchema: z.toJSONSchema(definition.outputSchema),
});

/** Splits an id or a text into its words. */
const wordsOf = (value: string): string[] => [
  ...new Set(
    value
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean)
  ),
];

interface Candidate<T> {
  readonly id: string;
  readonly text: string;
  readonly row: T;
}

/** Orders what matches by how many words of the query it has. An exact id always comes first. */
export function rank<T>(query: string, candidates: readonly Candidate<T>[]) {
  const wanted = wordsOf(query);
  const exact = query.trim().toLowerCase();
  const matches = candidates
    .map((candidate) => {
      const words = wordsOf(`${candidate.id} ${candidate.text}`);
      const score =
        candidate.id === exact
          ? wanted.length + 1
          : wanted.filter((word) => words.some((known) => known.startsWith(word))).length;
      return { ...candidate, score };
    })
    .filter(({ score }) => wanted.length === 0 || score > 0)
    .sort((a, b) => b.score - a.score || compareCodeUnits(a.id, b.id));
  return {
    items: matches.slice(0, RESULTS_SHOWN).map(({ row }) => row),
    total: matches.length,
    hasMore: matches.length > RESULTS_SHOWN,
  };
}

const searchable = Object.entries(definitions)
  .filter(([, definition]) => operationMcpEligible(definition) && definition.remoteMcp !== 'native')
  .map(([id, definition]) => ({ id: id as JsonOperationId, definition }))
  .map((row) => ({ id: row.id, text: row.definition.description, row }));

/**
 * Finds operations that have no Tool of their own, each with a short form of its input. What this
 * connection may not call counts nowhere, also not in the total.
 */
export function searchOperations(query: string, isCallable: IsCallable) {
  const found = rank(
    query,
    searchable.filter(({ row }) => isCallable(row))
  );
  return {
    ...found,
    items: found.items.map(({ id, definition }) => ({
      id,
      description: definition.description,
      stability: definition.stability,
      mutating: definition.mutating,
      inputContract: compactInputContract(
        z.toJSONSchema(definition.inputSchema, { target: 'draft-7', io: 'input' })
      ),
    })),
  };
}
