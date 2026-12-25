import {
  type JsonOperationId,
  OPERATION_DEFINITIONS,
  type OperationDefinition,
  type OperationInput,
  type OperationOutput,
} from '@openkit/app-api-schemas';
import { withMainLoopOperation } from './main-loop-observer.js';
import { type OperationAdmissionOwner, prepareOperation } from './operation-admission.js';
import type {
  InternalOperationDefinition,
  OperationImplementations,
  OperationInvocationContext,
} from './operation-contract.js';
import { OperationError } from './operation-error.js';

/** Runs one JSON operation in the context of a trusted entry. */
export type OperationInvoker<Ids extends JsonOperationId = JsonOperationId> = <K extends Ids>(
  id: K,
  value: unknown,
  entry: OperationInvocationContext
) => Promise<OperationOutput<K>>;

/** The invoker that HTTP, tools, coordinators and Workers share. It admits every call. */
export type EntryPort = OperationInvoker;

/**
 * JSON operations that intentionally have no server implementation yet, with the reason for each.
 * Every other JSON operation in `OPERATION_DEFINITIONS` must have an owner implementation.
 */
export const INTENTIONALLY_UNWIRED_OPERATIONS: Readonly<Partial<Record<JsonOperationId, string>>> =
  {
    'action.read': 'An App exports changes only, so no Action reads.',
  };

/** Returns whether a JSON operation is on the named list of intentional omissions. */
export function isIntentionallyUnwiredOperation(id: JsonOperationId): boolean {
  return Object.hasOwn(INTENTIONALLY_UNWIRED_OPERATIONS, id);
}

/** Lists the JSON operations that have no implementation. Each of them answers 503. */
export function unavailableOperations(
  implementations: Partial<OperationImplementations>
): JsonOperationId[] {
  return (Object.keys(OPERATION_DEFINITIONS) as JsonOperationId[]).filter(
    (id) => OPERATION_DEFINITIONS[id].binding === 'json' && !Object.hasOwn(implementations, id)
  );
}

/** Lists unwired JSON operations outside the named list of intentional omissions. */
export function unexpectedUnavailableOperations(
  unavailable: readonly JsonOperationId[]
): JsonOperationId[] {
  return unavailable.filter((id) => !isIntentionallyUnwiredOperation(id));
}

/**
 * Builds the invoker over the composed operations.
 *
 * Each call is admitted against current authority facts and runs with those facts in place.
 */
export function createOperationEngine<const T extends Partial<OperationImplementations>>(
  implementations: T,
  owner: OperationAdmissionOwner,
  options?: {
    /** Wraps every admitted mutating command execution so live in-flight work is observable. */
    readonly trackMutating?: <R>(id: JsonOperationId, run: () => Promise<R>) => Promise<R>;
  }
): OperationInvoker<Extract<keyof T, JsonOperationId>> {
  return async <K extends Extract<keyof T, JsonOperationId>>(
    id: K,
    value: unknown,
    entry: OperationInvocationContext
  ): Promise<OperationOutput<K>> => {
    const definition: OperationDefinition | undefined = Object.hasOwn(OPERATION_DEFINITIONS, id)
      ? OPERATION_DEFINITIONS[id]
      : undefined;
    if (definition?.binding !== 'json')
      throw new OperationError('unsupported_operation', 'Unknown operation.', 400);
    return await withMainLoopOperation(id, async () => {
      const admission = await prepareOperation(owner, definition, value, entry);
      return await admission.run(async ({ input, context }) => {
        // Only a caller who may use the operation learns that this server does not run it.
        if (!Object.hasOwn(implementations, id))
          throw new OperationError(
            'operation_unavailable',
            'This operation is not available.',
            503
          );
        const implementation = implementations[id] as OperationImplementations[K];
        const execute = async () =>
          (await runDefined(definition, () =>
            implementation(
              input as OperationInput<K>,
              context as Parameters<OperationImplementations[K]>[1]
            )
          )) as OperationOutput<K>;
        return definition.mutating && options?.trackMutating
          ? await options.trackMutating(id, execute)
          : await execute();
      });
    });
  };
}

/** Runs an admitted handler and validates what it returns against the declared output. */
export async function runDefined(
  definition: Pick<InternalOperationDefinition, 'outputSchema'> & { readonly mutating: boolean },
  run: () => unknown | Promise<unknown>,
  signal?: AbortSignal
): Promise<unknown> {
  signal?.throwIfAborted();
  const output = await run();
  signal?.throwIfAborted();
  const validated = definition.outputSchema.safeParse(output);
  if (!validated.success)
    throw new OperationError(
      'invalid_operation_output',
      definition.mutating
        ? 'Operation output is invalid. Inspect the effect outcome; output validation does not undo committed effects.'
        : 'Operation output is invalid.',
      500
    );
  return validated.data;
}
