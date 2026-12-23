import {
  type JsonOperationId,
  OPERATION_DEFINITIONS,
  type OperationDefinition,
  type OperationInput,
  type OperationOutput,
} from '@openkit/app-api-schemas';
import { withMainLoopOperation } from './main-loop-observer.js';
import {
  type AdmittedOperation,
  type OperationAdmissionOwner,
  prepareOperation,
} from './operation-admission.js';
import type {
  AdmittedOperationContext,
  AdmittedOperationScope,
  InternalOperationDefinition,
  OperationImplementations,
  OperationInvocationContext,
} from './operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from './operation-error.js';

/** Runs one JSON operation in the context of a trusted entry. */
export type OperationInvoker<Ids extends JsonOperationId = JsonOperationId> = <K extends Ids>(
  id: K,
  value: unknown,
  entry: OperationInvocationContext
) => Promise<OperationOutput<K>>;

/** The invoker that HTTP, tools, coordinators and Workers share. It admits every call. */
export type EntryPort = OperationInvoker;

/** Lists the JSON operations that have no implementation. Each of them answers 503. */
export function unavailableOperations(
  implementations: Partial<OperationImplementations>
): JsonOperationId[] {
  return (Object.keys(OPERATION_DEFINITIONS) as JsonOperationId[]).filter(
    (id) => OPERATION_DEFINITIONS[id].binding === 'json' && !Object.hasOwn(implementations, id)
  );
}

/**
 * Builds the invoker over the composed operations.
 *
 * A call is admitted against current authority facts and runs with those facts in place. A read of
 * one Workspace is admitted again after its data is collected, so access that ended meanwhile
 * discloses nothing.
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
      return await admission.run(async ({ input, context: admitted }) => {
        // Only a caller who may use the operation learns that this server does not run it.
        if (!Object.hasOwn(implementations, id))
          throw new OperationError(
            'operation_unavailable',
            'This operation is not available.',
            503
          );
        const implementation = implementations[id] as OperationImplementations[K];
        const context: { scope?: AdmittedOperationScope } & AdmittedOperation['context'] = {
          ...admitted,
        };
        const recheckAdmission = (): Promise<void> =>
          admission.run((current) => {
            if ('scope' in current.context) {
              const { scope, approvalRequirement } = current.context as AdmittedOperationContext;
              Object.assign(context, { scope, approvalRequirement });
            }
          });
        if (admitted.kind !== 'bootstrap') Object.assign(context, { recheckAdmission });
        const reads = !definition.mutating;
        const readScope = context.scope;
        /** Admits a finished read again. What it read from a set of Workspaces needs each of them. */
        const recheckRead = async () => {
          await recheckAdmission();
          if (readScope?.kind !== 'authorized-workspace-set') return;
          const { workspaceIds } = context.scope as typeof readScope;
          if (readScope.workspaceIds.every((read) => workspaceIds.includes(read))) return;
          const { code, message, status } = WORKSPACE_ACCESS_DENIED;
          throw new OperationError(code, message, status);
        };
        const execute = async () =>
          (await runDefined(definition, async () => {
            const output = await implementation(
              input as OperationInput<K>,
              context as Parameters<OperationImplementations[K]>[1]
            );
            if (reads && readScope?.kind === 'workspace') await recheckAdmission();
            if (reads) entry.observeRead?.(recheckRead);
            return output;
          })) as OperationOutput<K>;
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
