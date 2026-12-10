import { type JsonOperationId, OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { observeOperationalReadiness } from './diagnostics/readiness.js';
import { createDiagnosticsSnapshot } from './diagnostics/snapshot.js';
import {
  bindEntryPort,
  type EntryOperationSummary,
  type EntryPort,
  type EntryRefusalCode,
} from './entry-port.js';
import type { OperationInvocationDependencies } from './operation-composition.js';
import type {
  AssistantOperationInvocationContext,
  InternalOperationDefinition,
  InternalOperationImplementations,
  OperationImplementations,
} from './operation-contract.js';
import { WORKSPACE_ACCESS_DENIED } from './operation-error.js';
import { ConvergenceRemovedError, OperationError } from './operation-error-core.js';
import { createInternalOperationEngine, createOperationEngine } from './operation-invocation.js';
import type { OperationAdmissionDependencies } from './operation-resolvers.js';
import { registerRemoteMcpRoutes } from './remote-mcp-routes.js';
import { ControlStoreWorkerError } from './storage/control-store-worker-client.js';

/** Optional transient internal-operation engine configuration for P20 `EntryPort`. */
export interface ProductionEntryInternalConfig<
  T extends Readonly<Record<string, InternalOperationDefinition>> = Readonly<
    Record<string, InternalOperationDefinition>
  >,
> {
  readonly definitions: T;
  readonly implementations: InternalOperationImplementations<T>;
  readonly binding: AssistantOperationInvocationContext;
}

/** Composition wiring inputs for NanoCore's production P20 `EntryPort`. */
export interface ProductionEntryPortOptions {
  readonly implementations: OperationImplementations;
  readonly admissionDependencies: OperationAdmissionDependencies;
  readonly operationDependencies: OperationInvocationDependencies;
  readonly internal?: ProductionEntryInternalConfig;
}

function classifyEntryError(error: unknown): {
  readonly status: 'refused-before-post' | 'unknown-after-post';
  readonly code: EntryRefusalCode;
  readonly message: string;
} {
  if (error instanceof ControlStoreWorkerError) {
    return {
      status: error.commit === 'unknown' ? 'unknown-after-post' : 'refused-before-post',
      code: 'storage_unavailable',
      message: error.message,
    };
  }
  if (error instanceof ConvergenceRemovedError) {
    return {
      status: 'refused-before-post',
      code: 'convergence_removed',
      message: error.message,
    };
  }
  if (error instanceof OperationError) {
    if (error.code === 'core.auth.unauthenticated' || error.status === 401) {
      return { status: 'refused-before-post', code: 'unauthenticated', message: error.message };
    }
    if (
      error.code === WORKSPACE_ACCESS_DENIED.code ||
      error.code === 'deployment_admin_required' ||
      error.code === 'coordinator_authority_denied' ||
      error.status === 403
    ) {
      if (error.code === 'route_group_unavailable') {
        return {
          status: 'refused-before-post',
          code: 'route_group_unavailable',
          message: error.message,
        };
      }
      return { status: 'refused-before-post', code: 'access_denied', message: error.message };
    }
    if (error.code === 'unsupported_operation') {
      return {
        status: 'refused-before-post',
        code: 'unsupported_operation',
        message: error.message,
      };
    }
    if (error.code === 'not_found' || error.status === 404) {
      return { status: 'refused-before-post', code: 'not_found', message: error.message };
    }
    if (error.code === 'operation_storage_unavailable' || error.status === 503) {
      return { status: 'refused-before-post', code: 'storage_unavailable', message: error.message };
    }
    return { status: 'refused-before-post', code: 'invalid_request', message: error.message };
  }
  return {
    status: 'refused-before-post',
    code: 'invalid_request',
    message: error instanceof Error ? error.message : 'Entry invocation failed.',
  };
}

/** Creates the production P20 `EntryPort` bound to `createOperationEngine`, `/mcp`, and readiness/diagnostics owners. */
export function createProductionEntryPort(options: ProductionEntryPortOptions): EntryPort {
  const engine = createOperationEngine(options.implementations, options.admissionDependencies);
  const internalEngine = options.internal
    ? createInternalOperationEngine(
        options.internal.definitions,
        options.internal.implementations,
        options.admissionDependencies,
        options.internal.binding
      )
    : undefined;

  const jsonSummaries: EntryOperationSummary[] = (
    Object.keys(OPERATION_DEFINITIONS) as Array<keyof typeof OPERATION_DEFINITIONS>
  )
    .filter((key): key is JsonOperationId => OPERATION_DEFINITIONS[key].binding === 'json')
    .map((id) => {
      const def = OPERATION_DEFINITIONS[id];
      return {
        id,
        binding: def.binding,
        scopeKind: def.scope.kind,
        mutating: Boolean(def.mutating),
      };
    });

  return bindEntryPort({
    listOperations: () => jsonSummaries,
    isMutatingOperation: (id) => Boolean(OPERATION_DEFINITIONS[id]?.mutating),
    invokePublic: (id, value, context) => engine(id, value, context),
    ...(internalEngine !== undefined
      ? {
          invokeInternal: (id, value, context) => internalEngine(id, value, context),
        }
      : {}),
    registerMcp: (input) =>
      registerRemoteMcpRoutes({
        ...options.operationDependencies,
        ...input,
      }),
    observeReadiness: (boot, now, signal) =>
      observeOperationalReadiness(options.operationDependencies, boot, now, signal),
    createDiagnostics: (input) => createDiagnosticsSnapshot(input),
    classifyFailure: classifyEntryError,
  });
}
